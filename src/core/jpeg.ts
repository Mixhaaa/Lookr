// JPEG: walks the marker segments, describes metadata segments and rewrites the file
// without the removed ones. Compressed image data is copied unchanged.

import { ascii, ByteWriter, cleanString, concat, decodeText, decodeUtf16, hasAscii, indexOfBytes, asciiBytes, u16be, u32be } from './bytes';
import { detectGenerationText } from './ai';
import { c2paField, isC2paStore, joinApp11, parseJumbf, summarizeC2pa, type C2paDetails } from './c2pa';
import { exifFields, gpsCoordinates, orientation, parseExif, rewriteExif, type ParsedExif } from './exif';
import { removedFn, type ParsedFile } from './format';
import { iccDescription } from './icc';
import { parsePhotoshop, photoshopFields, rewritePhotoshop, PHOTOSHOP_HEADER, type ParsedPhotoshop } from './iptc';
import { findSecrets } from './secrets';
import { labelXmp, parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { CorruptFileError, type Field, type WarningCode, type WriteContext } from './types';

const XMP_HEADER = 'http://ns.adobe.com/xap/1.0/\0';
const XMP_EXT_HEADER = 'http://ns.adobe.com/xmp/extension/\0';

type Role =
  | { r: 'keep' }
  | { r: 'field'; id: string }
  | { r: 'exif'; prefix: string; parsed: ParsedExif }
  | { r: 'xmp'; doc: XmpDoc }
  | { r: 'photoshop'; prefix: string; parsed: ParsedPhotoshop };

interface Part {
  kind: 'seg' | 'data';
  marker: number;
  start: number;
  end: number;
  payload?: Uint8Array;
  role: Role;
}

function segment(marker: number, payload: Uint8Array): Uint8Array {
  const len = payload.length + 2;
  if (len > 0xffff) throw new Error('Segment too large');
  return concat([new Uint8Array([0xff, marker, (len >>> 8) & 0xff, len & 0xff]), payload]);
}

/** Photoshop "Save for Web" block (APP12 "Ducky"): quality, comment and copyright. */
function ducky(pl: Uint8Array): { value: string; copyright: boolean } {
  const parts: string[] = [];
  let copyright = false;
  let o = 5;
  while (o + 4 <= pl.length) {
    const tag = u16be(pl, o);
    if (tag === 0) break;
    const len = u16be(pl, o + 2);
    const d = pl.subarray(o + 4, Math.min(pl.length, o + 4 + len));
    if (tag === 1 && d.length >= 4) parts.push(`Quality: ${u32be(d, 0)}`);
    else if ((tag === 2 || tag === 3) && d.length > 4) {
      const text = cleanString(decodeUtf16(d.subarray(4), false));
      if (text) parts.push(text);
      if (tag === 3 && text) copyright = true;
    }
    o += 4 + len;
  }
  return { value: parts.join(' · '), copyright };
}

function identifier(payload: Uint8Array): string {
  let e = 0;
  while (e < payload.length && e < 24 && payload[e] >= 0x20 && payload[e] < 0x7f) e++;
  return ascii(payload, 0, e);
}

export function parseJpeg(b: Uint8Array): ParsedFile {
  if (b[0] !== 0xff || b[1] !== 0xd8) throw new CorruptFileError('Not a JPEG');
  const parts: Part[] = [{ kind: 'data', marker: 0xd8, start: 0, end: 2, role: { r: 'keep' } }];
  let o = 2;
  let eoi = false;
  let damaged = false;
  let cut: Part | undefined;
  while (o < b.length) {
    if (b[o] !== 0xff) {
      // Stray bytes between segments: keep them as they are.
      let p = o;
      while (p < b.length && b[p] !== 0xff) p++;
      parts.push({ kind: 'data', marker: 0, start: o, end: p, role: { r: 'keep' } });
      damaged = true;
      o = p;
      continue;
    }
    let m = o;
    while (m + 1 < b.length && b[m + 1] === 0xff) m++;
    if (m + 1 >= b.length) break;
    const marker = b[m + 1];
    if (marker === 0xd9) {
      parts.push({ kind: 'data', marker, start: o, end: m + 2, role: { r: 'keep' } });
      o = m + 2;
      eoi = true;
      break;
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0x00) {
      parts.push({ kind: 'data', marker, start: o, end: m + 2, role: { r: 'keep' } });
      o = m + 2;
      continue;
    }
    if (m + 4 > b.length) break;
    const len = u16be(b, m + 2);
    const end = m + 2 + len;
    if (len >= 2 && end > b.length) {
      // The file ends inside this segment: what is left of it is still read (and shown).
      cut = { kind: 'seg', marker, start: o, end: b.length, payload: b.subarray(m + 4), role: { r: 'keep' } };
      parts.push(cut);
      o = b.length;
      break;
    }
    if (len < 2) {
      parts.push({ kind: 'data', marker: 0, start: o, end: b.length, role: { r: 'keep' } });
      o = b.length;
      damaged = true;
      break;
    }
    parts.push({ kind: 'seg', marker, start: o, end, payload: b.subarray(m + 4, end), role: { r: 'keep' } });
    o = end;
    if (marker === 0xda) {
      let p = o;
      while (p + 1 < b.length) {
        if (b[p] === 0xff) {
          const nx = b[p + 1];
          if (nx === 0x00 || (nx >= 0xd0 && nx <= 0xd7)) {
            p += 2;
            continue;
          }
          if (nx === 0xff) {
            p += 1;
            continue;
          }
          break;
        }
        p++;
      }
      const stop = p + 1 >= b.length ? b.length : p;
      parts.push({ kind: 'data', marker: 0, start: o, end: stop, role: { r: 'keep' } });
      o = stop;
    }
  }
  const trailer = eoi && o < b.length ? b.subarray(o) : undefined;

  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  let width: number | undefined;
  let height: number | undefined;
  let exifParsed: ParsedExif | undefined;
  const app11: Part[] = [];
  const xmpExt: Part[] = [];
  const icc: Part[] = [];
  let exifN = 0;
  let xmpN = 0;
  let psN = 0;

  const describe = (part: Part, i: number) => {
    if (part.kind !== 'seg' || !part.payload) return;
    const pl = part.payload;
    const mk = part.marker;
    if ((mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) && pl.length >= 5 && width === undefined) {
      height = u16be(pl, 1);
      width = u16be(pl, 3);
    }
    if (mk === 0xfe) {
      const text = decodeText(pl).replace(/\u0000+$/, '');
      const id = `com${i}`;
      const gen = detectGenerationText('comment', text);
      fields.push({ id, kind: gen ? 'ai-params' : 'description', group: 'JPEG', key: 'Comment', where: 'COM', value: text, secrets: findSecrets(text), ai: gen });
      part.role = { r: 'field', id };
      return;
    }
    if (mk < 0xe0 || mk > 0xef) return;
    const app = mk - 0xe0;
    const where = `APP${app}`;
    if (app === 0) {
      if (hasAscii(pl, 'JFIF\0')) return;
      const id = `app${i}`;
      if (hasAscii(pl, 'JFXX\0')) {
        fields.push({ id, kind: 'thumbnail', group: 'JPEG', key: 'JFXX', where, value: 'Thumbnail', size: pl.length, secrets: [] });
      } else {
        fields.push({ id, kind: 'other', group: 'JPEG', key: identifier(pl) || where, where, value: '', size: pl.length, secrets: [] });
      }
      part.role = { r: 'field', id };
      return;
    }
    if (app === 1) {
      if (hasAscii(pl, 'Exif\0')) {
        const prefix = `exif${exifN++}`;
        try {
          const parsed = parseExif(pl);
          if (!exifParsed) exifParsed = parsed;
          if (parsed.damaged) warnings.push('damaged-metadata');
          fields.push(...exifFields(parsed, prefix));
          part.role = { r: 'exif', prefix, parsed };
        } catch {
          const id = `${prefix}:raw`;
          fields.push({ id, kind: 'other', group: 'EXIF', key: 'EXIF', where, value: '', size: pl.length, secrets: [] });
          warnings.push('damaged-metadata');
          part.role = { r: 'field', id };
        }
        return;
      }
      if (hasAscii(pl, XMP_HEADER)) {
        const prefix = `xmp${xmpN++}`;
        const doc = parseXmp(pl.subarray(XMP_HEADER.length), prefix);
        if (doc.rdf) {
          fields.push(...xmpFields(doc));
          part.role = { r: 'xmp', doc };
        } else {
          const id = `${prefix}:raw`;
          fields.push({ id, kind: 'other', group: 'XMP', key: 'XMP', where, value: '', size: pl.length, secrets: findSecrets(decodeText(pl)) });
          warnings.push('damaged-metadata');
          part.role = { r: 'field', id };
        }
        return;
      }
      if (hasAscii(pl, XMP_EXT_HEADER)) {
        xmpExt.push(part);
        part.role = { r: 'field', id: 'xmpext' };
        return;
      }
    }
    if (app === 2 && hasAscii(pl, 'ICC_PROFILE\0')) {
      icc.push(part);
      return;
    }
    if (app === 11 && hasAscii(pl, 'JP')) {
      app11.push(part);
      part.role = { r: 'field', id: 'c2pa' };
      return;
    }
    if (app === 13 && hasAscii(pl, PHOTOSHOP_HEADER)) {
      const prefix = `ps${psN++}`;
      const parsed = parsePhotoshop(pl);
      fields.push(...photoshopFields(parsed, prefix));
      part.role = { r: 'photoshop', prefix, parsed };
      return;
    }
    if (app === 14 && hasAscii(pl, 'Adobe')) return; // needed to decode colors correctly
    const id = `app${i}`;
    const name = identifier(pl);
    let kind: Field['kind'] = 'other';
    let value = '';
    if (app === 2 && hasAscii(pl, 'MPF\0')) kind = 'hidden';
    else if (app === 12 && hasAscii(pl, 'Ducky')) {
      const d = ducky(pl);
      kind = d.copyright ? 'author' : 'software';
      value = d.value;
    }
    const text = decodeText(pl);
    fields.push({ id, kind, group: 'JPEG', key: name || where, where, value, size: pl.length, secrets: findSecrets(text) });
    part.role = { r: 'field', id };
  };
  parts.forEach((part, i) => {
    if (part !== cut) return describe(part, i);
    // What is left of a cut segment is read as far as it goes; if that says nothing, it is shown as is.
    const before = fields.length;
    try {
      describe(part, i);
    } catch {
      /* shown below */
    }
    const metadata = (part.marker >= 0xe0 && part.marker <= 0xef) || part.marker === 0xfe;
    if (metadata && !fields.slice(before).some((f) => f.kind !== 'technical')) {
      const pl = part.payload!;
      fields.push({ id: `cut${i}`, kind: 'other', group: 'JPEG', key: identifier(pl) || `APP${part.marker - 0xe0}`, where: 'JPEG', value: '', size: pl.length, secrets: findSecrets(decodeText(pl)) });
    }
  });
  // Without compressed data (a scan) there is no picture at all. A cut metadata segment cannot be
  // cleaned either: the file can only be inspected.
  const scanned = parts.some((p) => p.kind === 'seg' && p.marker === 0xda && p !== cut);
  const metadataCut = !!cut && ((cut.marker >= 0xe0 && cut.marker <= 0xef) || cut.marker === 0xfe);
  const incomplete = !scanned || metadataCut;
  if (scanned && !eoi && !incomplete) warnings.push('truncated');

  if (icc.length) {
    const data = concat(icc.sort((a, z) => (a.payload![12] ?? 0) - (z.payload![12] ?? 0)).map((p) => p.payload!.subarray(14)));
    fields.push({ id: 'icc', kind: 'technical', group: 'ICC', key: 'ICC_Profile', where: 'APP2', value: iccDescription(data) ?? '', size: data.length, secrets: [] });
  }

  if (xmpExt.length) {
    const size = xmpExt.reduce((n, p) => n + (p.payload?.length ?? 0), 0);
    fields.push({ id: 'xmpext', kind: 'hidden', group: 'XMP', key: 'ExtendedXMP', where: 'APP1', value: '', size, secrets: [] });
  }

  let c2pa: C2paDetails | undefined;
  if (app11.length) {
    const boxes = joinApp11(app11.map((p) => p.payload!));
    const c2paBoxes = boxes.filter((x) => isC2paStore(parseJumbf(x)));
    if (c2paBoxes.length) {
      c2pa = summarizeC2pa(c2paBoxes);
      fields.push(c2paField('c2pa', c2pa, 'APP11'));
    } else {
      fields.push({ id: 'c2pa', kind: 'other', group: 'JPEG', key: 'JUMBF', where: 'APP11', value: '', secrets: [] });
    }
  }

  if (trailer) {
    const video = indexOfBytes(trailer.subarray(0, Math.min(trailer.length, 4096)), asciiBytes('ftyp')) >= 0;
    const jpeg = trailer[0] === 0xff && trailer[1] === 0xd8;
    fields.push({
      id: 'trailer',
      kind: 'hidden',
      group: 'JPEG',
      key: 'TrailingData',
      where: 'EOI',
      value: video ? 'video' : jpeg ? 'image' : 'data',
      size: trailer.length,
      secrets: [],
    });
    warnings.push(video ? 'hidden-video' : 'hidden-data');
  }
  if (damaged) warnings.push('damaged-metadata');

  const hasXmp = parts.some((p) => p.role.r === 'xmp');

  const write = (ctx: WriteContext): Uint8Array => {
    const removed = removedFn(ctx);
    const out = new ByteWriter();
    // A new XMP segment goes after the leading APP0/APP1 segments.
    let insertAt = parts.findIndex((p, i) => i > 0 && !(p.kind === 'seg' && (p.marker === 0xe0 || p.marker === 0xe1)));
    if (insertAt < 0) insertAt = parts.length;
    const needNewXmp = !!ctx.aiLabel && !hasXmp;
    parts.forEach((p, i) => {
      if (i === insertAt && needNewXmp && ctx.aiLabel) {
        out.push(segment(0xe1, concat([asciiBytes(XMP_HEADER), labelXmp(ctx.aiLabel)])));
      }
      const raw = b.subarray(p.start, p.end);
      const role = p.role;
      switch (role.r) {
        case 'keep':
          out.push(raw);
          break;
        case 'field':
          if (!removed(role.id)) out.push(raw);
          break;
        case 'exif': {
          const r = rewriteExif(role.parsed, role.prefix, removed, ctx.notes);
          if (r === undefined) out.push(raw);
          else if (r !== null) out.push(segment(0xe1, concat([asciiBytes('Exif\0\0'), r])));
          break;
        }
        case 'xmp': {
          const r = rewriteXmp(role.doc, removed, ctx.aiLabel);
          if (r === undefined) out.push(raw);
          else if (r !== null) out.push(segment(0xe1, concat([asciiBytes(XMP_HEADER), r])));
          break;
        }
        case 'photoshop': {
          const r = rewritePhotoshop(role.parsed, role.prefix, removed, ctx.notes);
          if (r === undefined) out.push(raw);
          else if (r !== null) out.push(segment(0xed, r));
          break;
        }
      }
    });
    if (insertAt >= parts.length && needNewXmp && ctx.aiLabel) {
      out.push(segment(0xe1, concat([asciiBytes(XMP_HEADER), labelXmp(ctx.aiLabel)])));
    }
    if (trailer && !removed('trailer')) out.push(trailer);
    return out.toBytes();
  };

  const essence = (): Uint8Array[] => {
    const list: Uint8Array[] = [];
    for (const p of parts) {
      if (p.kind === 'seg') {
        const isApp = p.marker >= 0xe0 && p.marker <= 0xef;
        const keepApp = (p.marker === 0xe2 && p.payload && hasAscii(p.payload, 'ICC_PROFILE\0')) || (p.marker === 0xee && p.payload && hasAscii(p.payload, 'Adobe'));
        if ((isApp && !keepApp) || p.marker === 0xfe) continue;
      }
      list.push(b.subarray(p.start, p.end));
    }
    return list;
  };

  return {
    format: 'jpeg',
    fields,
    warnings: [...new Set(warnings)],
    width,
    height,
    c2pa,
    location: exifParsed ? gpsCoordinates(exifParsed) : undefined,
    orientation: exifParsed ? orientation(exifParsed) : 1,
    write,
    essence,
    incomplete,
  };
}
