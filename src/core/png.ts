// PNG: walks the chunks, describes text/EXIF/XMP/C2PA chunks and rewrites the file
// without the removed ones. Image chunks (IHDR, PLTE, IDAT, …) are copied unchanged.

import { unzlibSync } from 'fflate';
import { ascii, asciiBytes, ByteWriter, concat, decodeLatin1, decodeText, decodeUtf8, isValidUtf8, u32be, u32beBytes } from './bytes';
import { crc32 } from './crc32';
import { detectAiTool, detectGenerationText } from './ai';
import { c2paField, summarizeC2pa, type C2paDetails } from './c2pa';
import { exifFields, gpsCoordinates, orientation, parseExif, rewriteExif, type ParsedExif } from './exif';
import { kindOfTagName } from './exif-tags';
import { anyRemoval, removedFn, type ParsedFile } from './format';
import { iccDescription } from './icc';
import { findSecrets } from './secrets';
import { labelXmp, parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { CorruptFileError, type Field, type Kind, type WarningCode, type WriteContext } from './types';

const SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Chunks that define how the image looks. They are always kept. */
const IMAGE_CHUNKS = new Set([
  'IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'cICP', 'mDCv', 'cLLi', 'mDCV', 'cLLI',
  'pHYs', 'bKGD', 'hIST', 'sPLT', 'acTL', 'fcTL', 'fdAT', 'oFFs', 'pCAL', 'sCAL', 'sTER',
]);

const TEXT_KINDS: Record<string, Kind> = {
  title: 'description',
  author: 'author',
  description: 'description',
  copyright: 'author',
  'creation time': 'dates',
  software: 'software',
  disclaimer: 'other',
  warning: 'other',
  source: 'device',
  comment: 'description',
  url: 'author',
  label: 'description',
  'date:create': 'dates',
  'date:modify': 'dates',
  'date:timestamp': 'dates',
  parameters: 'ai-params',
  prompt: 'ai-params',
  workflow: 'ai-params',
  'generation time': 'ai-params',
  invokeai_metadata: 'ai-params',
  invokeai_graph: 'ai-params',
  invokeai_workflow: 'ai-params',
  'sd-metadata': 'ai-params',
  dream: 'ai-params',
  fooocus_scheme: 'ai-params',
  postprocessing: 'ai-params',
  extras: 'ai-params',
};

type Role =
  | { r: 'keep' }
  | { r: 'idot' }
  | { r: 'field'; id: string }
  | { r: 'exif'; prefix: string; parsed: ParsedExif; raw: boolean }
  | { r: 'xmp'; doc: XmpDoc };

interface Chunk {
  type: string;
  start: number;
  end: number;
  data: Uint8Array;
  role: Role;
}

export function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = asciiBytes(type);
  const body = concat([typeBytes, data]);
  return concat([u32beBytes(data.length), body, u32beBytes(crc32(body))]);
}

function makeXmpChunk(xmp: Uint8Array): Uint8Array {
  // iTXt: keyword \0, compression flag 0, method 0, language \0, translated keyword \0, text
  return makeChunk('iTXt', concat([asciiBytes('XML:com.adobe.xmp'), new Uint8Array([0, 0, 0, 0, 0]), xmp]));
}

interface TextChunk {
  keyword: string;
  text: string;
  bytes?: Uint8Array;
}

function inflate(b: Uint8Array): Uint8Array | undefined {
  try {
    return unzlibSync(b);
  } catch {
    return undefined;
  }
}

function readText(type: string, d: Uint8Array): TextChunk | undefined {
  const nul = d.indexOf(0);
  if (nul < 0) return { keyword: decodeLatin1(d), text: '' };
  const keyword = decodeLatin1(d.subarray(0, nul));
  if (type === 'tEXt') {
    const raw = d.subarray(nul + 1);
    return { keyword, text: isValidUtf8(raw) ? decodeUtf8(raw) : decodeLatin1(raw), bytes: raw };
  }
  if (type === 'zTXt') {
    const raw = inflate(d.subarray(nul + 2));
    if (!raw) return { keyword, text: '' };
    return { keyword, text: isValidUtf8(raw) ? decodeUtf8(raw) : decodeLatin1(raw), bytes: raw };
  }
  // iTXt
  const compressed = d[nul + 1] === 1;
  let p = nul + 3;
  const langEnd = d.indexOf(0, p);
  if (langEnd < 0) return { keyword, text: '' };
  p = langEnd + 1;
  const transEnd = d.indexOf(0, p);
  if (transEnd < 0) return { keyword, text: '' };
  p = transEnd + 1;
  const body = compressed ? inflate(d.subarray(p)) : d.subarray(p);
  if (!body) return { keyword, text: '' };
  return { keyword, text: decodeUtf8(body), bytes: body };
}

/** ImageMagick stores profiles as hex text: "\nexif\n   1234\n4578696600…". */
function decodeRawProfile(text: string): Uint8Array | undefined {
  const m = /^\s*\S*\s+(\d+)\s+([0-9a-fA-F\s]+)$/s.exec(text);
  if (!m) return undefined;
  const hex = m[2].replace(/\s+/g, '');
  const n = Math.min(Number(m[1]), hex.length >> 1);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function parsePng(b: Uint8Array): ParsedFile {
  for (let i = 0; i < 8; i++) if (b[i] !== SIGNATURE[i]) throw new CorruptFileError('Not a PNG');
  const chunks: Chunk[] = [];
  let o = 8;
  let iend = false;
  let damaged = false;
  let cut: Chunk | undefined;
  while (o + 8 <= b.length) {
    const len = u32be(b, o);
    const type = ascii(b, o + 4, o + 8);
    const end = o + 12 + len;
    if (!/^[A-Za-z]{4}$/.test(type)) {
      damaged = true;
      break;
    }
    if (end > b.length) {
      // The file ends inside this chunk: what is left of it is still read (and shown).
      cut = { type, start: o, end: b.length, data: b.subarray(o + 8, Math.min(b.length, o + 8 + len)), role: { r: 'keep' } };
      chunks.push(cut);
      o = b.length;
      break;
    }
    chunks.push({ type, start: o, end, data: b.subarray(o + 8, o + 8 + len), role: { r: 'keep' } });
    o = end;
    if (type === 'IEND') {
      iend = true;
      break;
    }
  }
  if (!chunks.length || chunks[0].type !== 'IHDR') throw new CorruptFileError('PNG without IHDR');
  // Fewer than 8 bytes after the last chunk, and no IEND: the start of a chunk the file ends inside.
  const stub = !iend && !damaged && b.length - o < 8;
  const tail = o < b.length && !stub ? b.subarray(o) : undefined;

  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  let exifParsed: ParsedExif | undefined;
  let c2pa: C2paDetails | undefined;
  let exifN = 0;
  let xmpN = 0;
  const ihdr = chunks[0].data;
  const width = u32be(ihdr, 0);
  const height = u32be(ihdr, 4);

  const describe = (c: Chunk, i: number) => {
    const t = c.type;
    if (t === 'iCCP') {
      const nul = c.data.indexOf(0);
      const profile = nul > 0 ? inflate(c.data.subarray(nul + 2)) : undefined;
      const name = profile ? iccDescription(profile) : undefined;
      fields.push({ id: `chunk${i}`, kind: 'technical', group: 'ICC', key: 'ICC_Profile', where: 'iCCP', value: name ?? decodeLatin1(c.data.subarray(0, Math.max(0, nul))), size: c.data.length, secrets: [] });
      return;
    }
    if (t === 'sRGB' || t === 'cICP') {
      fields.push({ id: `chunk${i}`, kind: 'technical', group: 'PNG', key: t, where: t, value: t === 'sRGB' ? 'sRGB' : 'HDR', secrets: [] });
      return;
    }
    if (t === 'acTL') {
      fields.push({ id: `chunk${i}`, kind: 'technical', group: 'PNG', key: 'Animation', where: t, value: String(u32be(c.data, 0)), secrets: [] });
      return;
    }
    if (IMAGE_CHUNKS.has(t)) return;
    if (t === 'iDOT') {
      c.role = { r: 'idot' };
      return;
    }
    if (t === 'eXIf') {
      const prefix = `exif${exifN++}`;
      try {
        const parsed = parseExif(c.data);
        if (!exifParsed) exifParsed = parsed;
        fields.push(...exifFields(parsed, prefix, 'EXIF', 'eXIf'));
        c.role = { r: 'exif', prefix, parsed, raw: false };
      } catch {
        const id = `${prefix}:raw`;
        fields.push({ id, kind: 'other', group: 'EXIF', key: 'EXIF', where: 'eXIf', value: '', size: c.data.length, secrets: [] });
        warnings.push('damaged-metadata');
        c.role = { r: 'field', id };
      }
      return;
    }
    if (t === 'caBX') {
      c2pa = summarizeC2pa([c.data]);
      fields.push(c2paField('c2pa', c2pa, 'caBX'));
      c.role = { r: 'field', id: 'c2pa' };
      return;
    }
    if (t === 'tIME') {
      const d = c.data;
      const value = d.length >= 7 ? `${(d[0] << 8) | d[1]}-${String(d[2]).padStart(2, '0')}-${String(d[3]).padStart(2, '0')} ${String(d[4]).padStart(2, '0')}:${String(d[5]).padStart(2, '0')}:${String(d[6]).padStart(2, '0')} UTC` : '';
      fields.push({ id: `chunk${i}`, kind: 'dates', group: 'PNG', key: 'ModifyDate', where: 'tIME', value, secrets: [] });
      c.role = { r: 'field', id: `chunk${i}` };
      return;
    }
    if (t === 'tEXt' || t === 'zTXt' || t === 'iTXt') {
      const tc = readText(t, c.data);
      if (!tc) return;
      if (tc.keyword === 'XML:com.adobe.xmp' && tc.bytes) {
        const prefix = `xmp${xmpN++}`;
        const doc = parseXmp(tc.bytes, prefix);
        if (doc.rdf) {
          fields.push(...xmpFields(doc, 'XMP', t));
          c.role = { r: 'xmp', doc };
          return;
        }
      }
      const kw = tc.keyword.toLowerCase();
      if (kw.startsWith('raw profile type ')) {
        const profile = kw.slice(17);
        const data = decodeRawProfile(tc.text);
        if ((profile === 'exif' || profile === 'app1') && data) {
          const prefix = `exif${exifN++}`;
          try {
            const parsed = parseExif(data);
            if (!exifParsed) exifParsed = parsed;
            fields.push(...exifFields(parsed, prefix, 'EXIF', tc.keyword));
            c.role = { r: 'exif', prefix, parsed, raw: true };
            return;
          } catch {
            /* fall through: treat as opaque text */
          }
        }
        const id = `chunk${i}`;
        const kind: Kind = profile === 'icc' || profile === 'icm' ? 'technical' : 'other';
        fields.push({ id, kind, group: 'PNG', key: tc.keyword, where: t, value: '', size: data?.length ?? c.data.length, secrets: [] });
        if (kind !== 'technical') c.role = { r: 'field', id };
        return;
      }
      const id = `chunk${i}`;
      // ImageMagick copies each EXIF tag into its own text chunk ("exif:BodySerialNumber").
      let kind: Kind = TEXT_KINDS[kw] ?? (kw.startsWith('exif:') ? (kindOfTagName(tc.keyword.slice(5)) ?? 'other') : 'other');
      if (kind === 'technical') kind = 'other'; // a text copy is never needed to show the image
      const gen = detectGenerationText(tc.keyword, tc.text);
      const field: Field = { id, kind, group: 'PNG', key: tc.keyword, where: t, value: tc.text, secrets: findSecrets(tc.text) };
      if (gen) {
        field.ai = gen;
        if (kw !== 'software') kind = 'ai-params';
      } else if (kw === 'software' || kw === 'source') {
        const tool = detectAiTool(tc.text);
        if (tool) field.ai = { source: 'software', tool };
      }
      field.kind = kind;
      fields.push(field);
      c.role = { r: 'field', id };
      return;
    }
    const id = `chunk${i}`;
    const critical = t[0] >= 'A' && t[0] <= 'Z';
    if (critical) {
      warnings.push('unknown-critical-chunk');
      return;
    }
    fields.push({ id, kind: 'other', group: 'PNG', key: t, where: t, value: '', size: c.data.length, secrets: findSecrets(decodeText(c.data.subarray(0, 65536))) });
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
    if (!IMAGE_CHUNKS.has(c.type) && !fields.slice(before).some((f) => f.kind !== 'technical')) {
      fields.push({ id: `chunk${i}`, kind: 'other', group: 'PNG', key: c.type, where: c.type, value: '', size: c.data.length, secrets: findSecrets(decodeText(c.data.subarray(0, 65536))) });
    }
  });
  // Without image data there is no picture at all; a cut metadata chunk cannot be cleaned either.
  const pixels = chunks.some((c) => c.type === 'IDAT' || c.type === 'fdAT');
  const incomplete = !pixels || (!!cut && !IMAGE_CHUNKS.has(cut.type));
  if ((cut || stub) && !incomplete) warnings.push('truncated');

  // NovelAI writes the prompt again as the "Description".
  const novelai = fields.find((f) => f.ai?.tool === 'NovelAI');
  if (novelai) {
    for (const f of fields) {
      if (f.group === 'PNG' && f.key.toLowerCase() === 'description' && f.kind === 'description') {
        f.kind = 'ai-params';
        f.ai = { source: 'params', tool: 'NovelAI', digitalSourceType: novelai.ai?.digitalSourceType };
      }
    }
  }

  if (tail && tail.length) {
    fields.push({ id: 'trailer', kind: 'hidden', group: 'PNG', key: 'TrailingData', where: 'IEND', value: 'data', size: tail.length, secrets: findSecrets(decodeText(tail.subarray(0, 65536))) });
    warnings.push('hidden-data');
  }
  if (damaged) warnings.push('damaged-metadata');

  const hasXmp = chunks.some((c) => c.role.r === 'xmp');
  const hasRealExif = chunks.some((c) => c.role.r === 'exif' && !c.role.raw);

  const write = (ctx: WriteContext): Uint8Array => {
    const removed = removedFn(ctx);
    const changing = anyRemoval(ctx);
    const out = new ByteWriter();
    out.push(SIGNATURE);
    let labelDone = hasXmp || !ctx.aiLabel;
    for (const c of chunks) {
      if (!labelDone && (c.type === 'IDAT' || c.type === 'IEND') && ctx.aiLabel) {
        out.push(makeXmpChunk(labelXmp(ctx.aiLabel)));
        labelDone = true;
      }
      const raw = b.subarray(c.start, c.end);
      const role = c.role;
      switch (role.r) {
        case 'keep':
          out.push(raw);
          break;
        case 'idot':
          // Apple's decoding hint stores offsets that break when other chunks change.
          if (changing) ctx.notes.add('apple-idot-dropped');
          else out.push(raw);
          break;
        case 'field':
          if (!removed(role.id)) out.push(raw);
          break;
        case 'exif': {
          const r = rewriteExif(role.parsed, role.prefix, removed, ctx.notes);
          if (r === undefined) out.push(raw);
          // ImageMagick's hex "raw profile" becomes a standard eXIf chunk (only one is allowed).
          else if (r !== null && !(role.raw && hasRealExif)) out.push(makeChunk('eXIf', r));
          break;
        }
        case 'xmp': {
          const r = rewriteXmp(role.doc, removed, ctx.aiLabel);
          if (r === undefined) out.push(raw);
          else if (r !== null) out.push(makeXmpChunk(r));
          break;
        }
      }
    }
    if (tail && !removed('trailer')) out.push(tail);
    return out.toBytes();
  };

  const essence = (): Uint8Array[] => {
    const list: Uint8Array[] = [];
    for (const c of chunks) {
      if (IMAGE_CHUNKS.has(c.type) && c.type !== 'pHYs' && c.type !== 'oFFs') list.push(concat([asciiBytes(c.type), c.data]));
    }
    return list;
  };

  return {
    format: 'png',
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
