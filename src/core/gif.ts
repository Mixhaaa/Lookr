// GIF: walks the blocks (frames and extensions), describes comments, XMP, IPTC and other
// application data, and rewrites the file without the removed blocks. Palettes, frames, timing,
// loop count and color profile are copied byte for byte.

import { ascii, asciiBytes, ByteWriter, concat, decodeText, u16le } from './bytes';
import { detectAiTool, detectGenerationText } from './ai';
import { removedFn, type ParsedFile } from './format';
import { iccDescription } from './icc';
import { parsePhotoshop, photoshopFields, PHOTOSHOP_HEADER, rewritePhotoshop, type ParsedPhotoshop } from './iptc';
import { findSecrets } from './secrets';
import { labelXmp, parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { CorruptFileError, type Field, type Kind, type WarningCode, type WriteContext } from './types';

type Role =
  | { r: 'essence' }
  | { r: 'field'; id: string }
  | { r: 'xmp'; doc: XmpDoc }
  | { r: 'iptc'; prefix: string; parsed: ParsedPhotoshop };

interface Block {
  start: number;
  end: number;
  role: Role;
  /** A frame, or what draws or times one: new metadata goes before the first of these. */
  frame: boolean;
}

/**
 * XMP is stored as raw bytes followed by this "magic trailer", which makes GIF readers that
 * walk sub-blocks land on the terminator whatever the length of the XMP (XMP spec, part 3).
 */
const XMP_TRAILER = (() => {
  const t = new Uint8Array(258);
  t[0] = 1;
  for (let i = 0; i < 256; i++) t[1 + i] = 255 - i;
  t[257] = 0;
  return t;
})();

const XMP_APP = 'XMP DataXMP';

/** Follows a chain of sub-blocks (length byte + data) up to the 0 terminator. */
function subBlocks(b: Uint8Array, o: number): { end: number; parts: Uint8Array[] } | undefined {
  const parts: Uint8Array[] = [];
  while (o < b.length) {
    const n = b[o];
    if (n === 0) return { end: o + 1, parts };
    if (o + 1 + n > b.length) return undefined;
    parts.push(b.subarray(o + 1, o + 1 + n));
    o += 1 + n;
  }
  return undefined;
}

/** The sub-blocks of a block the file ends inside: as many as there are. */
function partialSubBlocks(b: Uint8Array, o: number): { end: number; parts: Uint8Array[] } {
  const parts: Uint8Array[] = [];
  while (o < b.length && b[o] !== 0) {
    parts.push(b.subarray(o + 1, Math.min(b.length, o + 1 + b[o])));
    o += 1 + b[o];
  }
  return { end: b.length, parts };
}

/** Splits data into sub-blocks of up to 255 bytes, with the terminator. */
function toSubBlocks(data: Uint8Array): Uint8Array {
  const out = new ByteWriter();
  for (let i = 0; i < data.length; i += 255) {
    const part = data.subarray(i, i + 255);
    out.push(new Uint8Array([part.length]));
    out.push(part);
  }
  out.push(new Uint8Array([0]));
  return out.toBytes();
}

function appExtension(id: string, payload: Uint8Array): Uint8Array {
  return concat([new Uint8Array([0x21, 0xff, 11]), asciiBytes(id), toSubBlocks(payload)]);
}

function xmpExtension(xmp: Uint8Array): Uint8Array {
  return concat([new Uint8Array([0x21, 0xff, 11]), asciiBytes(XMP_APP), xmp, XMP_TRAILER]);
}

function endsWithTrailer(b: Uint8Array, end: number): boolean {
  if (end < XMP_TRAILER.length) return false;
  const s = end - XMP_TRAILER.length;
  for (let i = 0; i < XMP_TRAILER.length; i++) if (b[s + i] !== XMP_TRAILER[i]) return false;
  return true;
}

const SOFTWARE_COMMENT = /\b(created|made|generated|edited|optimi[sz]ed)\s+(with|by|in|using)\b|gimp|imagemagick|graphicsmagick|photoshop|ezgif|giphy|ulead|animation shop|paint\.net|krita/i;

export function parseGif(b: Uint8Array): ParsedFile {
  const version = ascii(b, 0, 6);
  if (version !== 'GIF87a' && version !== 'GIF89a') throw new CorruptFileError('Not a GIF');
  if (b.length < 13) throw new CorruptFileError('GIF too short');
  const width = u16le(b, 6);
  const height = u16le(b, 8);
  const packed = b[10];
  let o = 13 + (packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0);
  // A file that ends inside its color table has no picture: it is incomplete (see below).
  if (o > b.length) o = b.length;
  const screenEnd = o;

  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  const blocks: Block[] = [];
  let frames = 0;
  let damaged = false;
  /** The file ends inside a frame, or inside the extension block with this label. */
  let frameCut = false;
  let cutLabel: number | undefined;
  let trailerEnd = -1;
  let n = 0;

  const text = (parts: Uint8Array[]) => decodeText(concat(parts));

  while (o < b.length) {
    const start = o;
    const intro = b[o];
    if (intro === 0x3b) {
      trailerEnd = o + 1;
      break;
    }
    if (intro === 0x2c) {
      // Image descriptor, local color table, LZW code size and data.
      if (o + 10 > b.length) {
        frameCut = true;
        break;
      }
      const ip = b[o + 9];
      let p = o + 10 + (ip & 0x80 ? 3 * 2 ** ((ip & 7) + 1) : 0) + 1;
      const data = p <= b.length ? subBlocks(b, p) : undefined;
      if (!data) {
        frameCut = true;
        break;
      }
      p = data.end;
      blocks.push({ start, end: p, role: { r: 'essence' }, frame: true });
      frames++;
      o = p;
      continue;
    }
    if (intro !== 0x21 || o + 2 > b.length) {
      damaged = true;
      break;
    }
    const label = b[o + 1];
    // When the file ends inside the block, what is left of it is still read (and shown).
    const whole = subBlocks(b, o + 2);
    const data = whole ?? partialSubBlocks(b, o + 2);
    if (!whole) cutLabel = label;
    const end = data.end;
    const id = `block${n++}`;
    if (label === 0xf9 || label === 0x01) {
      // Graphic control (frame delay, transparency) and plain text (drawn on the image).
      blocks.push({ start, end, role: { r: 'essence' }, frame: true });
    } else if (label === 0xfe) {
      const value = text(data.parts);
      const gen = detectGenerationText('comment', value);
      const tool = gen ? undefined : detectAiTool(value);
      const kind: Kind = gen ? 'ai-params' : SOFTWARE_COMMENT.test(value) || tool ? 'software' : 'description';
      fields.push({ id, kind, group: 'GIF', key: 'Comment', where: 'Comment', value, secrets: findSecrets(value), ai: gen ?? (tool ? { source: 'software', tool } : undefined) });
      blocks.push({ start, end, role: { r: 'field', id }, frame: false });
    } else if (label === 0xff && data.parts[0]?.length === 11) {
      const app = ascii(data.parts[0]);
      const payload = concat(data.parts.slice(1));
      if (app === 'NETSCAPE2.0' || app === 'ANIMEXTS1.0') {
        const loops = payload.length >= 3 && payload[0] === 1 ? u16le(payload, 1) : undefined;
        fields.push({ id, kind: 'technical', group: 'GIF', key: 'Animation', where: app, value: loops === undefined ? app : loops === 0 ? '∞' : String(loops), secrets: [] });
        blocks.push({ start, end, role: { r: 'essence' }, frame: false });
      } else if (app === 'ICCRGBG1012') {
        fields.push({ id, kind: 'technical', group: 'ICC', key: 'ICC_Profile', where: 'GIF', value: iccDescription(payload) ?? '', size: payload.length, secrets: [] });
        blocks.push({ start, end, role: { r: 'essence' }, frame: false });
      } else if (app === XMP_APP) {
        // Raw packet + magic trailer; some writers use ordinary sub-blocks instead.
        // A cut packet is read as raw bytes too, as far as it goes.
        const raw = endsWithTrailer(b, end) ? b.subarray(start + 14, end - XMP_TRAILER.length) : cutLabel !== undefined ? b.subarray(start + 14, end) : payload;
        const doc = parseXmp(raw, `xmp${n}`);
        if (doc.rdf) {
          fields.push(...xmpFields(doc, 'XMP', 'GIF'));
          blocks.push({ start, end, role: { r: 'xmp', doc }, frame: false });
        } else {
          fields.push({ id, kind: 'other', group: 'XMP', key: 'XMP', where: 'GIF', value: '', size: raw.length, secrets: findSecrets(decodeText(raw)) });
          blocks.push({ start, end, role: { r: 'field', id }, frame: false });
        }
      } else if (app === 'MGK8BIM0000') {
        // ImageMagick keeps Photoshop resources (IPTC) here.
        const prefix = `ps${n}`;
        const parsed = parsePhotoshop(payload);
        const own = photoshopFields(parsed, prefix);
        if (own.length) {
          fields.push(...own.map((f) => ({ ...f, where: f.where ? `${f.where} · GIF` : 'GIF' })));
          blocks.push({ start, end, role: { r: 'iptc', prefix, parsed }, frame: false });
        } else {
          fields.push({ id, kind: 'other', group: 'Photoshop', key: app, where: 'GIF', value: '', size: payload.length, secrets: [] });
          blocks.push({ start, end, role: { r: 'field', id }, frame: false });
        }
      } else {
        const value = text(data.parts.slice(1));
        fields.push({ id, kind: 'other', group: 'GIF', key: app.replace(/\0/g, '').trim() || 'Application', where: 'Application', value: '', size: payload.length, secrets: findSecrets(value) });
        blocks.push({ start, end, role: { r: 'field', id }, frame: false });
      }
    } else {
      // An extension no standard reader uses.
      const payload = concat(data.parts);
      fields.push({ id, kind: 'other', group: 'GIF', key: `Extension 0x${label.toString(16).padStart(2, '0')}`, where: 'Extension', value: '', size: payload.length, secrets: findSecrets(decodeText(payload)) });
      blocks.push({ start, end, role: { r: 'field', id }, frame: false });
    }
    o = end;
    if (cutLabel !== undefined) break;
  }

  if (frames > 1) fields.push({ id: 'frames', kind: 'technical', group: 'GIF', key: 'Frames', where: 'GIF', value: String(frames), secrets: [] });
  // Bytes we could not walk are copied as they are, so a damaged GIF is not made worse.
  const rest = trailerEnd < 0 ? b.subarray(o) : undefined;
  const tail = trailerEnd >= 0 && trailerEnd < b.length ? b.subarray(trailerEnd) : undefined;
  if (tail) {
    const zip = tail.length >= 4 && tail[0] === 0x50 && tail[1] === 0x4b;
    fields.push({ id: 'trailer', kind: 'hidden', group: 'GIF', key: 'TrailingData', where: 'Trailer', value: zip ? 'zip' : 'data', size: tail.length, secrets: findSecrets(decodeText(tail.subarray(0, 65536))) });
    warnings.push('hidden-data');
  }
  // Without a frame there is no picture at all; a cut metadata block cannot be cleaned either.
  const cut = frameCut || cutLabel !== undefined || (trailerEnd < 0 && !damaged);
  const metadataCut = cutLabel !== undefined && cutLabel !== 0xf9 && cutLabel !== 0x01;
  const incomplete = (frames === 0 && !frameCut) || metadataCut;
  if (cut && !incomplete) warnings.push('truncated');
  if (damaged) warnings.push('damaged-metadata');

  const hasXmp = blocks.some((x) => x.role.r === 'xmp');

  const write = (ctx: WriteContext): Uint8Array => {
    const removed = removedFn(ctx);
    const out = new ByteWriter();
    let labelDone = hasXmp || !ctx.aiLabel;
    // XMP needs the GIF89a format.
    out.push(asciiBytes(!labelDone && version === 'GIF87a' ? 'GIF89a' : version));
    out.push(b.subarray(6, screenEnd));
    for (const blk of blocks) {
      if (!labelDone && blk.frame && ctx.aiLabel) {
        out.push(xmpExtension(labelXmp(ctx.aiLabel)));
        labelDone = true;
      }
      const raw = b.subarray(blk.start, blk.end);
      const role = blk.role;
      switch (role.r) {
        case 'essence':
          out.push(raw);
          break;
        case 'field':
          if (!removed(role.id)) out.push(raw);
          break;
        case 'xmp': {
          const r = rewriteXmp(role.doc, removed, ctx.aiLabel);
          if (r === undefined) out.push(raw);
          else if (r !== null) out.push(xmpExtension(r));
          break;
        }
        case 'iptc': {
          const r = rewritePhotoshop(role.parsed, role.prefix, removed, ctx.notes);
          if (r === undefined) out.push(raw);
          else if (r !== null) out.push(appExtension('MGK8BIM0000', r.subarray(PHOTOSHOP_HEADER.length)));
          break;
        }
      }
    }
    if (!labelDone && ctx.aiLabel) out.push(xmpExtension(labelXmp(ctx.aiLabel)));
    if (rest) out.push(rest);
    else {
      out.push(new Uint8Array([0x3b]));
      if (tail && !removed('trailer')) out.push(tail);
    }
    return out.toBytes();
  };

  const essence = (): Uint8Array[] => {
    // The version number is left out: adding XMP to a GIF87a makes it a GIF89a.
    const list = [b.subarray(6, screenEnd)];
    for (const blk of blocks) if (blk.role.r === 'essence') list.push(b.subarray(blk.start, blk.end));
    if (rest) list.push(rest);
    return list;
  };

  return {
    format: 'gif',
    fields,
    warnings: [...new Set(warnings)],
    width,
    height,
    orientation: 1,
    write,
    essence,
    incomplete,
  };
}
