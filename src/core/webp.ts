// WebP (RIFF): describes EXIF/XMP/C2PA chunks and rewrites the file without the removed ones.
// Image chunks (VP8, VP8L, ALPH, ANIM, ANMF, ICCP) are copied unchanged.

import { ascii, asciiBytes, ByteWriter, concat, decodeText, u32le, u32leBytes } from './bytes';
import { c2paField, summarizeC2pa, type C2paDetails } from './c2pa';
import { exifFields, gpsCoordinates, orientation, parseExif, rewriteExif, stripExifHeader, type ParsedExif } from './exif';
import { removedFn, type ParsedFile } from './format';
import { iccDescription } from './icc';
import { findSecrets } from './secrets';
import { labelXmp, parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { CorruptFileError, type Field, type WarningCode, type WriteContext } from './types';

const IMAGE_CHUNKS = new Set(['VP8 ', 'VP8L', 'ALPH', 'ANIM', 'ANMF', 'ICCP']);
const FLAG_ICC = 0x20;
const FLAG_ALPHA = 0x10;
const FLAG_EXIF = 0x08;
const FLAG_XMP = 0x04;
const FLAG_ANIM = 0x02;

type Role =
  | { r: 'keep' }
  | { r: 'vp8x' }
  | { r: 'field'; id: string }
  | { r: 'exif'; prefix: string; parsed: ParsedExif }
  | { r: 'xmp'; doc: XmpDoc };

interface Chunk {
  fourcc: string;
  start: number;
  end: number; // including padding
  data: Uint8Array;
  role: Role;
}

export function makeRiffChunk(fourcc: string, data: Uint8Array): Uint8Array {
  const parts = [asciiBytes(fourcc), u32leBytes(data.length), data];
  if (data.length % 2) parts.push(new Uint8Array(1));
  return concat(parts);
}

function dimensions(chunks: Chunk[]): { width?: number; height?: number; alpha: boolean } {
  const vp8x = chunks.find((c) => c.fourcc === 'VP8X');
  if (vp8x && vp8x.data.length >= 10) {
    const d = vp8x.data;
    return {
      width: 1 + (d[4] | (d[5] << 8) | (d[6] << 16)),
      height: 1 + (d[7] | (d[8] << 8) | (d[9] << 16)),
      alpha: !!(d[0] & FLAG_ALPHA),
    };
  }
  const vp8 = chunks.find((c) => c.fourcc === 'VP8 ');
  if (vp8 && vp8.data.length >= 10 && vp8.data[3] === 0x9d && vp8.data[4] === 0x01 && vp8.data[5] === 0x2a) {
    const d = vp8.data;
    return { width: (d[6] | (d[7] << 8)) & 0x3fff, height: (d[8] | (d[9] << 8)) & 0x3fff, alpha: chunks.some((c) => c.fourcc === 'ALPH') };
  }
  const vp8l = chunks.find((c) => c.fourcc === 'VP8L');
  if (vp8l && vp8l.data.length >= 5 && vp8l.data[0] === 0x2f) {
    const bits = u32le(vp8l.data, 1);
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, alpha: !!((bits >>> 28) & 1) };
  }
  return { alpha: false };
}

export function parseWebp(b: Uint8Array): ParsedFile {
  if (ascii(b, 0, 4) !== 'RIFF' || ascii(b, 8, 12) !== 'WEBP') throw new CorruptFileError('Not a WebP');
  const riffEnd = Math.min(b.length, 8 + u32le(b, 4));
  const chunks: Chunk[] = [];
  let o = 12;
  // A file shorter than its RIFF size says was cut off.
  const short = riffEnd < 8 + u32le(b, 4);
  let damaged = false;
  let cut: Chunk | undefined;
  while (o + 8 <= riffEnd) {
    const fourcc = ascii(b, o, o + 4);
    const size = u32le(b, o + 4);
    const dataEnd = o + 8 + size;
    if (dataEnd > riffEnd) {
      if (short && riffEnd === b.length) {
        // The file ends inside this chunk: what is left of it is still read (and shown).
        cut = { fourcc, start: o, end: riffEnd, data: b.subarray(o + 8, riffEnd), role: { r: 'keep' } };
        chunks.push(cut);
        o = riffEnd;
      } else damaged = true;
      break;
    }
    const end = Math.min(riffEnd, dataEnd + (size % 2));
    chunks.push({ fourcc, start: o, end, data: b.subarray(o + 8, dataEnd), role: { r: 'keep' } });
    o = end;
  }
  const tail = riffEnd < b.length ? b.subarray(riffEnd) : undefined;
  const dims = dimensions(chunks);

  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  let exifParsed: ParsedExif | undefined;
  let c2pa: C2paDetails | undefined;
  let exifN = 0;
  let xmpN = 0;

  const describe = (c: Chunk, i: number) => {
    const f = c.fourcc;
    if (f === 'VP8X') {
      c.role = { r: 'vp8x' };
      return;
    }
    if (f === 'ICCP') {
      fields.push({ id: `chunk${i}`, kind: 'technical', group: 'ICC', key: 'ICC_Profile', where: 'ICCP', value: iccDescription(c.data) ?? '', size: c.data.length, secrets: [] });
      return;
    }
    if (f === 'ANIM') {
      fields.push({ id: `chunk${i}`, kind: 'technical', group: 'WebP', key: 'Animation', where: 'ANIM', value: String(chunks.filter((x) => x.fourcc === 'ANMF').length), secrets: [] });
      return;
    }
    if (IMAGE_CHUNKS.has(f)) return;
    if (f === 'EXIF') {
      const prefix = `exif${exifN++}`;
      try {
        const parsed = parseExif(stripExifHeader(c.data));
        if (!exifParsed) exifParsed = parsed;
        fields.push(...exifFields(parsed, prefix, 'EXIF', 'EXIF'));
        c.role = { r: 'exif', prefix, parsed };
      } catch {
        const id = `${prefix}:raw`;
        fields.push({ id, kind: 'other', group: 'EXIF', key: 'EXIF', where: 'EXIF', value: '', size: c.data.length, secrets: [] });
        warnings.push('damaged-metadata');
        c.role = { r: 'field', id };
      }
      return;
    }
    if (f === 'XMP ') {
      const prefix = `xmp${xmpN++}`;
      const doc = parseXmp(c.data, prefix);
      if (doc.rdf) {
        fields.push(...xmpFields(doc, 'XMP', 'XMP'));
        c.role = { r: 'xmp', doc };
      } else {
        const id = `${prefix}:raw`;
        fields.push({ id, kind: 'other', group: 'XMP', key: 'XMP', where: 'XMP', value: '', size: c.data.length, secrets: findSecrets(decodeText(c.data)) });
        warnings.push('damaged-metadata');
        c.role = { r: 'field', id };
      }
      return;
    }
    if (f === 'C2PA') {
      c2pa = summarizeC2pa([c.data]);
      fields.push(c2paField('c2pa', c2pa, 'C2PA'));
      c.role = { r: 'field', id: 'c2pa' };
      return;
    }
    const id = `chunk${i}`;
    fields.push({ id, kind: 'other', group: 'WebP', key: f.trim() || 'chunk', where: f, value: '', size: c.data.length, secrets: findSecrets(decodeText(c.data.subarray(0, 65536))) });
    c.role = { r: 'field', id };
  };
  chunks.forEach((c, i) => {
    if (c !== cut) return describe(c, i);
    // What is left of a cut chunk is read as far as it goes; if that says nothing, it is shown as is.
    const before = fields.length;
    try {
      describe(c, i);
    } catch {
      /* shown below */
    }
    if (!IMAGE_CHUNKS.has(c.fourcc) && c.fourcc !== 'VP8X' && !fields.slice(before).some((f) => f.kind !== 'technical')) {
      fields.push({ id: `chunk${i}`, kind: 'other', group: 'WebP', key: c.fourcc.trim() || 'chunk', where: c.fourcc, value: '', size: c.data.length, secrets: findSecrets(decodeText(c.data.subarray(0, 65536))) });
    }
  });
  // Without image data there is no picture at all; a cut metadata chunk cannot be cleaned either.
  const pixels = chunks.some((c) => c.fourcc === 'VP8 ' || c.fourcc === 'VP8L' || c.fourcc === 'ANMF');
  const incomplete = !pixels || (!!cut && !IMAGE_CHUNKS.has(cut.fourcc));
  if (short && !incomplete) warnings.push('truncated');
  if (short && !cut && !damaged && o < riffEnd) damaged = true;

  if (tail && tail.length) {
    fields.push({ id: 'trailer', kind: 'hidden', group: 'WebP', key: 'TrailingData', where: 'RIFF', value: 'data', size: tail.length, secrets: findSecrets(decodeText(tail.subarray(0, 65536))) });
    warnings.push('hidden-data');
  }
  if (damaged) warnings.push('damaged-metadata');

  const hasXmp = chunks.some((c) => c.role.r === 'xmp');
  const vp8x = chunks.find((c) => c.fourcc === 'VP8X');

  const write = (ctx: WriteContext): Uint8Array => {
    const removed = removedFn(ctx);
    const body: Array<{ fourcc: string; bytes: Uint8Array }> = [];
    for (const c of chunks) {
      const raw = b.subarray(c.start, c.end);
      const role = c.role;
      switch (role.r) {
        case 'keep':
        case 'vp8x':
          body.push({ fourcc: c.fourcc, bytes: raw.length % 2 && c.data.length % 2 ? concat([raw, new Uint8Array(1)]) : raw });
          break;
        case 'field':
          if (!removed(role.id)) body.push({ fourcc: c.fourcc, bytes: raw });
          break;
        case 'exif': {
          const r = rewriteExif(role.parsed, role.prefix, removed, ctx.notes);
          if (r === undefined) body.push({ fourcc: 'EXIF', bytes: raw });
          else if (r !== null) body.push({ fourcc: 'EXIF', bytes: makeRiffChunk('EXIF', r) });
          break;
        }
        case 'xmp': {
          const r = rewriteXmp(role.doc, removed, ctx.aiLabel);
          if (r === undefined) body.push({ fourcc: 'XMP ', bytes: raw });
          else if (r !== null) body.push({ fourcc: 'XMP ', bytes: makeRiffChunk('XMP ', r) });
          break;
        }
      }
    }
    if (ctx.aiLabel && !hasXmp) body.push({ fourcc: 'XMP ', bytes: makeRiffChunk('XMP ', labelXmp(ctx.aiLabel)) });

    const has = (f: string) => body.some((x) => x.fourcc === f);
    const needVp8x = has('EXIF') || has('XMP ') || has('ICCP');
    let flags = vp8x ? vp8x.data[0] : dims.alpha ? FLAG_ALPHA : 0;
    flags = (flags & ~(FLAG_ICC | FLAG_EXIF | FLAG_XMP)) | (has('ICCP') ? FLAG_ICC : 0) | (has('EXIF') ? FLAG_EXIF : 0) | (has('XMP ') ? FLAG_XMP : 0);
    if (vp8x) {
      const data = vp8x.data.slice();
      data[0] = flags;
      const i = body.findIndex((x) => x.fourcc === 'VP8X');
      if (i >= 0) body[i] = { fourcc: 'VP8X', bytes: makeRiffChunk('VP8X', data) };
    } else if (needVp8x && dims.width && dims.height) {
      const data = new Uint8Array(10);
      data[0] = flags & ~FLAG_ANIM;
      const w = dims.width - 1;
      const h = dims.height - 1;
      data.set([w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, h & 0xff, (h >>> 8) & 0xff, (h >>> 16) & 0xff], 4);
      body.unshift({ fourcc: 'VP8X', bytes: makeRiffChunk('VP8X', data) });
    }

    const out = new ByteWriter();
    const payload = concat(body.map((x) => x.bytes));
    out.pushAscii('RIFF');
    out.push(u32leBytes(4 + payload.length));
    out.pushAscii('WEBP');
    out.push(payload);
    if (tail && !removed('trailer')) out.push(tail);
    return out.toBytes();
  };

  const essence = (): Uint8Array[] => {
    const list: Uint8Array[] = [];
    if (vp8x) list.push(concat([new Uint8Array([vp8x.data[0] & (FLAG_ALPHA | FLAG_ANIM)]), vp8x.data.subarray(4, 10)]));
    for (const c of chunks) if (IMAGE_CHUNKS.has(c.fourcc)) list.push(concat([asciiBytes(c.fourcc), c.data]));
    return list;
  };

  return {
    format: 'webp',
    fields,
    warnings: [...new Set(warnings)],
    width: dims.width,
    height: dims.height,
    c2pa,
    location: exifParsed ? gpsCoordinates(exifParsed) : undefined,
    orientation: exifParsed ? orientation(exifParsed) : 1,
    write,
    essence,
    incomplete,
  };
}
