// MP4, MOV, 3GP, M4A/M4V and HEIF/AVIF image sequences.
// Only the boxes around the media are read (moov, uuid, udta…), never the audio and video samples,
// so long videos work. Cleaning moves nothing: a removed box becomes a `free` box of the same size
// with its content zeroed, dates are zeroed where they are, and the samples of metadata tracks
// (GPS, motion sensors) are zeroed. Audio and video samples are never touched: every change is
// checked against their byte ranges before anything is written.

import { asciiBytes, concat, decodeLatin1, decodeText, decodeUtf16, decodeUtf8, isValidUtf8, utf8Encoder } from './bytes';
import { detectAiTool, detectGenerationText } from './ai';
import { boxAt, boxesIn, iso6709, macTime, plausibleType, Region, uuidBytes, UUID_C2PA, UUID_XMP, type Box } from './bmff';
import { c2paField, summarizeC2pa, type C2paDetails } from './c2pa';
import { exifFields, gpsCoordinates, parseExif } from './exif';
import { compositeField, removedFn, type ParsedFile } from './format';
import { c2paStore, itemData, parseHeifMeta, splitExifItem, type HeifMeta } from './heif';
import { findSecrets } from './secrets';
import { applyPatches, patchLength, type Patch, type Patched, type Source } from './source';
import { labelXmp, parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { CorruptFileError, type Field, type Format, type Group, type Kind, type WarningCode, type WriteContext } from './types';

/** Boxes bigger than this are never read whole. */
const MOOV_LIMIT = 256 << 20;
const SMALL_LIMIT = 16 << 20;
const PADDING_LIMIT = 1 << 20;

/** Top-level boxes that are part of the file structure (never shown as hidden data). */
const STRUCTURE = new Set(['ftyp', 'moov', 'mdat', 'free', 'skip', 'wide', 'moof', 'mfra', 'sidx', 'ssix', 'styp', 'prft', 'emsg', 'pdin', 'meco', 'meta', 'uuid', 'udta', 'pnot', 'junk']);

/** 3GPP asset boxes (full boxes with a language code). */
const ASSETS = new Set(['titl', 'dscp', 'cprt', 'perf', 'auth', 'gnre', 'albm', 'yrrc', 'loci', 'kywd', 'rtng', 'clsf']);

const KINDS: Record<string, Kind> = {
  '©xyz': 'location',
  loci: 'location',
  '©mak': 'device',
  '©mod': 'device',
  manu: 'device',
  modl: 'device',
  CAME: 'device',
  FIRM: 'device',
  LENS: 'device',
  MUID: 'device',
  GUMI: 'device',
  smta: 'device',
  CNMN: 'device',
  '©swr': 'software',
  '©too': 'software',
  '©enc': 'software',
  '©day': 'dates',
  date: 'dates',
  yrrc: 'dates',
  '©ART': 'author',
  '©aut': 'author',
  '©wrt': 'author',
  '©prd': 'author',
  '©dir': 'author',
  '©prf': 'author',
  '©cpy': 'author',
  aART: 'author',
  auth: 'author',
  perf: 'author',
  cprt: 'author',
  '©nam': 'description',
  '©cmt': 'description',
  '©des': 'description',
  '©inf': 'description',
  '©key': 'description',
  '©gen': 'description',
  '©alb': 'description',
  '©grp': 'description',
  '©lyr': 'description',
  titl: 'description',
  desc: 'description',
  ldes: 'description',
  dscp: 'description',
  kywd: 'description',
  gnre: 'description',
  albm: 'description',
  name: 'description',
  chpl: 'description',
  covr: 'thumbnail',
};

/** Description fields that can hold a prompt, with the name the AI detector knows them by. */
const TEXT_KEYS: Record<string, string> = {
  '©cmt': 'comment',
  '©des': 'description',
  '©inf': 'description',
  desc: 'description',
  ldes: 'description',
  dscp: 'description',
  '©nam': 'title',
  titl: 'title',
  '©key': 'keywords',
  kywd: 'keywords',
};
const TOOL_KEYS = new Set(['©swr', '©too', '©enc']);
/** iTunes keys needed to play audio correctly (gapless playback, volume). */
const TECHNICAL_FREEFORM = /:(iTunSMPB|iTunNORM|Encoding Params)$/;

/** Kind of an Apple/Android `mdta` key ("com.apple.quicktime.location.ISO6709"…). */
export function mdtaKind(key: string): Kind {
  // "com.apple.quicktime." would match "time": classify what comes after the vendor prefix.
  const k = key.toLowerCase().replace(/^com\.apple\.quicktime\.|^com\.apple\.|^com\.android\.|^com\.[a-z0-9-]+\./, '');
  if (/capture\.fps|full-frame-rate|video-orientation|rotation|playback/.test(k)) return 'technical';
  if (/location|gps|iso6709/.test(k)) return 'location';
  if (/(^|\.)(make|model)$|lens|serial|device|camera\.identifier/.test(k)) return 'device';
  if (/software|encoder|version/.test(k)) return 'software';
  if (/date|time/.test(k)) return 'dates';
  if (/author|artist|copyright|publisher|producer|director|performer|owner|creator/.test(k)) return 'author';
  if (/title|description|comment|keyword|information|name|album|genre/.test(k)) return 'description';
  if (/camera|focal|exposure|aperture|iso/.test(k)) return 'camera';
  return 'other';
}

interface Track {
  trak: Box;
  id: number;
  handler: string;
  handlerName: string;
  entry: string;
  entryKeys: string[];
  width?: number;
  height?: number;
  timescale: number;
  duration: number;
  /** Byte ranges of the samples, merged. */
  ranges: Array<[number, number]>;
  first?: [number, number];
  firstBytes?: Uint8Array;
  /** Structure that defines how the track plays, with dates masked. */
  essence: Uint8Array[];
}

interface Op {
  frees: Box[];
  zeros: Array<[number, number]>;
}

/** A metadata box whose items can all go: then the box itself goes. */
interface Group2 {
  box: Box;
  ids: string[];
  /** Items that always stay (technical): then the box never goes as a whole. */
  fixed: boolean;
}

function fullVersion(r: Region, b: Box): number {
  return r.u8(b.body);
}

/** Positions of the creation and modification times in mvhd, tkhd and mdhd. */
function timeRange(r: Region, b: Box): [number, number] {
  return fullVersion(r, b) === 1 ? [b.body + 4, b.body + 20] : [b.body + 4, b.body + 12];
}

function times(r: Region, b: Box): { created: number; modified: number } {
  if (fullVersion(r, b) === 1) return { created: r.u64(b.body + 4), modified: r.u64(b.body + 12) };
  return { created: r.u32(b.body + 4), modified: r.u32(b.body + 8) };
}

function masked(r: Region, b: Box): Uint8Array {
  const copy = r.sub(b.start, b.end).slice();
  const [s, e] = timeRange(r, b);
  copy.fill(0, s - b.start, e - b.start);
  return copy;
}

function child(r: Region, b: Box, type: string, offset = 0): Box | undefined {
  return boxesIn(r, b.body + offset, b.end).boxes.find((x) => x.type === type);
}

function path(r: Region, b: Box, types: string[]): Box | undefined {
  let cur: Box | undefined = b;
  for (const t of types) {
    if (!cur) return undefined;
    cur = child(r, cur, t);
  }
  return cur;
}

/** Children of a `meta` box: a full box in MP4, a plain container in QuickTime. */
function metaChildren(r: Region, m: Box): Box[] | undefined {
  for (const start of [m.body + 4, m.body]) {
    if (start >= m.end) continue;
    const kids = boxesIn(r, start, m.end);
    if (kids.ok && kids.boxes.length && kids.boxes.every((k) => plausibleType(k.type))) return kids.boxes;
  }
  return undefined;
}

function stripNul(s: string): string {
  return s.replace(/\u0000+$/, '').replace(/\u0000/g, ' ');
}

function text(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return stripNul(decodeUtf16(bytes.subarray(2), false));
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return stripNul(decodeUtf16(bytes.subarray(2), true));
  return stripNul(isValidUtf8(bytes) ? decodeUtf8(bytes) : decodeLatin1(bytes));
}

function printable(s: string): boolean {
  if (!s) return false;
  let ok = 0;
  for (const ch of s.slice(0, 400)) if (/[\p{L}\p{N}\p{P}\p{Zs}\n\r\t+\-=<>|^`~$]/u.test(ch)) ok++;
  return ok / Math.min(s.length, 400) > 0.85;
}

interface DataValue {
  text: string;
  image?: { mime: string; bytes: Uint8Array };
  size: number;
}

/** The value of an iTunes-style `data` box. */
function dataValue(r: Region, d: Box): DataValue {
  const type = r.u32(d.body) & 0xffffff;
  const v = r.sub(d.body + 8, d.end);
  const num = (signed: boolean): string => {
    let x = 0;
    for (const byte of v) x = x * 256 + byte;
    if (signed && v.length && v[0] & 0x80) x -= 2 ** (8 * v.length);
    return String(x);
  };
  switch (type) {
    case 1:
    case 4:
      return { text: stripNul(decodeUtf8(v)), size: v.length };
    case 2:
    case 5:
      return { text: stripNul(decodeUtf16(v, false)), size: v.length };
    case 13:
      return { text: 'JPEG', image: { mime: 'image/jpeg', bytes: v }, size: v.length };
    case 14:
      return { text: 'PNG', image: { mime: 'image/png', bytes: v }, size: v.length };
    case 21:
      return { text: v.length <= 8 ? num(true) : '', size: v.length };
    case 22:
      return { text: v.length <= 8 ? num(false) : '', size: v.length };
    case 23:
      return { text: v.length === 4 ? String(new DataView(v.buffer, v.byteOffset, 4).getFloat32(0)) : '', size: v.length };
    case 24:
      return { text: v.length === 8 ? String(new DataView(v.buffer, v.byteOffset, 8).getFloat64(0)) : '', size: v.length };
    default: {
      const s = text(v);
      return { text: printable(s) ? s : '', size: v.length };
    }
  }
}

/** QuickTime text atom (©nam…): a list of [size, language, text]; sometimes an iTunes `data` box. */
function qtValue(r: Region, a: Box): DataValue {
  const len = a.end - a.body;
  if (len >= 4) {
    const n = r.u16(a.body);
    if (n > 0 && 4 + n <= len) {
      const lang = r.u16(a.body + 2);
      const bytes = r.sub(a.body + 4, a.body + 4 + n);
      return { text: lang < 0x400 && !isValidUtf8(bytes) ? stripNul(decodeLatin1(bytes)) : stripNul(decodeUtf8(bytes)), size: len };
    }
  }
  const kids = boxesIn(r, a.body, a.end);
  const d = kids.ok ? kids.boxes.find((k) => k.type === 'data') : undefined;
  if (d) return dataValue(r, d);
  const s = text(r.sub(a.body, a.end));
  return { text: printable(s) ? s : '', size: len };
}

/** 3GPP asset (titl, loci…): full box, language, then text. */
function assetValue(r: Region, a: Box): { text: string; location?: { lat: number; lon: number } } {
  let p = a.body + 4;
  if (a.type === 'yrrc') return { text: String(r.u16(p)) };
  if (a.type === 'rtng' || a.type === 'clsf') p += a.type === 'rtng' ? 8 : 6;
  if (a.type === 'kywd') {
    p += 2;
    const n = r.u8(p++);
    const words: string[] = [];
    for (let i = 0; i < n && p < a.end; i++) {
      const size = r.u8(p++);
      words.push(text(r.sub(p, Math.min(a.end, p + size))));
      p += size;
    }
    return { text: words.join(', ') };
  }
  p += 2; // language
  if (a.type === 'loci') {
    const name = r.cstring(p, a.end);
    p = name.next + 1; // role
    if (p + 12 > a.end) return { text: name.text };
    const fixed = (o: number): number => (r.u32(o) | 0) / 65536;
    const lon = fixed(p);
    const lat = fixed(p + 4);
    const location = Math.abs(lat) <= 90 && Math.abs(lon) <= 180 && (lat || lon) ? { lat, lon } : undefined;
    return { text: [name.text, location ? `${lat.toFixed(5)}, ${lon.toFixed(5)}` : ''].filter(Boolean).join(' · '), location };
  }
  return { text: text(r.sub(p, a.end)) };
}

function uniqueBy<T>(list: T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return list.filter((x) => {
    const k = key(x);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function merge(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = ranges.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** Byte ranges of a track's samples, from its sample table (one range per chunk). */
function sampleRanges(r: Region, stbl: Box): { ranges: Array<[number, number]>; first?: [number, number] } {
  const kids = boxesIn(r, stbl.body, stbl.end).boxes;
  const stsz = kids.find((k) => k.type === 'stsz');
  const stz2 = kids.find((k) => k.type === 'stz2');
  const stsc = kids.find((k) => k.type === 'stsc');
  const stco = kids.find((k) => k.type === 'stco');
  const co64 = kids.find((k) => k.type === 'co64');
  if ((!stsz && !stz2) || !stsc || (!stco && !co64)) return { ranges: [] };
  // Sample sizes.
  let sizeOf: (i: number) => number;
  let count: number;
  if (stsz) {
    const fixed = r.u32(stsz.body + 4);
    count = r.u32(stsz.body + 8);
    if (!fixed && stsz.body + 12 + count * 4 > stsz.end) throw new CorruptFileError('Damaged stsz');
    sizeOf = fixed ? () => fixed : (i) => r.u32(stsz.body + 12 + i * 4);
  } else {
    const field = r.u8(stz2!.body + 7);
    count = r.u32(stz2!.body + 8);
    const base = stz2!.body + 12;
    if (![4, 8, 16].includes(field) || base + Math.ceil((count * field) / 8) > stz2!.end) throw new CorruptFileError('Damaged stz2');
    sizeOf = (i) => (field === 16 ? r.u16(base + i * 2) : field === 8 ? r.u8(base + i) : (r.u8(base + (i >> 1)) >> ((i & 1) ? 0 : 4)) & 15);
  }
  const fixedSize = stsz && r.u32(stsz.body + 4) ? r.u32(stsz.body + 4) : 0;
  // Chunk offsets.
  const co = (stco ?? co64)!;
  const chunks = r.u32(co.body + 4);
  const wide = !!co64;
  if (co.body + 8 + chunks * (wide ? 8 : 4) > co.end) throw new CorruptFileError('Damaged chunk offsets');
  const offsetOf = (c: number): number => (wide ? r.u64(co.body + 8 + c * 8) : r.u32(co.body + 8 + c * 4));
  // Samples per chunk.
  const entries = r.u32(stsc.body + 4);
  if (stsc.body + 8 + entries * 12 > stsc.end) throw new CorruptFileError('Damaged stsc');
  const stscAt = (i: number) => ({ first: r.u32(stsc.body + 8 + i * 12), per: r.u32(stsc.body + 12 + i * 12) });
  const ranges: Array<[number, number]> = [];
  let sample = 0;
  let first: [number, number] | undefined;
  for (let e = 0; e < entries && sample < count; e++) {
    const { first: firstChunk, per } = stscAt(e);
    const nextFirst = e + 1 < entries ? stscAt(e + 1).first : chunks + 1;
    for (let c = Math.max(1, firstChunk); c < nextFirst && c <= chunks && sample < count; c++) {
      const start = offsetOf(c - 1);
      let len = 0;
      if (fixedSize) {
        // Same size for every sample: no need to walk them one by one.
        const n = Math.min(per, count - sample);
        if (!first && n) first = [start, fixedSize];
        len = n * fixedSize;
        sample += n;
      } else {
        for (let k = 0; k < per && sample < count; k++, sample++) {
          const s = sizeOf(sample);
          if (!first) first = [start, s];
          len += s;
        }
      }
      if (!per) break;
      ranges.push([start, start + len]);
    }
  }
  return { ranges: merge(ranges), first };
}

async function scanTop(src: Source): Promise<{ boxes: Box[]; end: number }> {
  const boxes: Box[] = [];
  let o = 0;
  while (o + 8 <= src.size) {
    const head = await src.read(o, 32);
    const x = boxAt(new Region(o, head), o, src.size);
    if (!x || !plausibleType(x.type)) break;
    boxes.push(x);
    o = x.end;
  }
  return { boxes, end: o };
}

export async function loadBmff(src: Source, format: Format): Promise<ParsedFile> {
  const { boxes: top, end } = await scanTop(src);
  if (!top.length) throw new CorruptFileError('No boxes');
  if (!top.some((x) => x.type === 'moov' || x.type === 'meta')) throw new CorruptFileError('No movie header');
  const regions = new Map<Box, Region>();
  for (const x of top) {
    const size = x.end - x.start;
    const want =
      x.type === 'moov' ||
      x.type === 'meta' ||
      x.type === 'uuid' ||
      x.type === 'udta' ||
      x.type === 'ftyp' ||
      ((x.type === 'free' || x.type === 'skip') && size <= PADDING_LIMIT) ||
      (!STRUCTURE.has(x.type) && size <= SMALL_LIMIT);
    if (!want) continue;
    if (size > MOOV_LIMIT) throw new CorruptFileError('Movie header too big');
    regions.set(x, new Region(x.start, await src.read(x.start, size)));
  }

  const group: Group = format === 'mov' ? 'QuickTime' : format === 'heic' || format === 'avif' ? 'HEIF' : 'MP4';
  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  const ops = new Map<string, Op>();
  const inPlace = new Map<string, Patch[]>();
  const xmpBlocks: Array<{ id: string; start: number; end: number; doc: XmpDoc }> = [];
  const groups: Group2[] = [];
  /** Boxes that must keep their exact bytes (the essence). */
  const essence: Uint8Array[] = [];
  let location: { lat: number; lon: number } | undefined;
  let c2pa: C2paDetails | undefined;
  let width: number | undefined;
  let height: number | undefined;
  const tracks: Track[] = [];
  let fragmented = false;
  let dateOp: Op | undefined;
  let created: number | undefined;
  /** Ranges that may be changed (everything but `mdat` and the samples). */
  const add = (f: Field, op: Op): void => {
    fields.push(f);
    ops.set(f.id, op);
  };
  const freeOp = (b: Box): Op => ({ frees: [b], zeros: [] });

  const valueField = (a: Box, key: string, where: string, value: DataValue, kindHint?: Kind): Field => {
    let kind: Kind = kindHint ?? KINDS[key] ?? 'other';
    const f: Field = { id: `a${a.start}`, kind, group, key, where, value: value.text, secrets: findSecrets(value.text), size: value.size };
    if (value.image) f.preview = value.image;
    const semantic = TEXT_KEYS[key] ?? (kindHint === 'description' ? key.split('.').pop() ?? key : undefined);
    if (semantic) {
      const gen = detectGenerationText(semantic, value.text);
      if (gen) {
        kind = 'ai-params';
        f.ai = gen;
      }
    } else if (TOOL_KEYS.has(key) || kind === 'other') {
      const tool = detectAiTool(value.text);
      if (tool) f.ai = { source: 'software', tool };
    }
    if (kind === 'location' && !location) location = iso6709(value.text);
    f.kind = kind;
    return f;
  };

  const xmpField = (r: Region, b: Box, start: number, where: string): Field => {
    const id = `a${b.start}`;
    const doc = parseXmp(r.sub(start, b.end), id);
    xmpBlocks.push({ id, start, end: b.end, doc });
    const parts = xmpFields(doc, 'XMP', where);
    const f = compositeField(id, 'XMP', 'XMP', where, parts, b.end - b.start);
    if (!parts.length) f.secrets = findSecrets(decodeText(r.sub(start, b.end)));
    return f;
  };

  const hiddenIfData = (r: Region, b: Box, where: string): void => {
    const content = r.sub(b.body, b.end);
    if (content.every((v) => v === 0)) return;
    add({ id: `a${b.start}`, kind: 'hidden', group, key: b.type, where, value: '', size: b.end - b.start, secrets: findSecrets(decodeText(content.subarray(0, 65536))) }, freeOp(b));
    warnings.push('hidden-data');
  };

  // ---------- metadata lists (udta, meta/ilst, keys) ----------

  const ilstMeta = (r: Region, m: Box, where: string): void => {
    const kids = metaChildren(r, m);
    if (!kids) return;
    const hdlr = kids.find((k) => k.type === 'hdlr');
    const handler = hdlr ? r.fourcc(hdlr.body + 8) : '';
    const ilst = kids.find((k) => k.type === 'ilst');
    const keysBox = kids.find((k) => k.type === 'keys');
    const ids: string[] = [];
    let fixed = false;
    for (const k of kids) {
      if (k.type === 'free' || k.type === 'skip') hiddenIfData(r, k, where);
    }
    if (handler === 'mdta' && keysBox) {
      // Key names, numbered from 1; each `ilst` item is named by its key number.
      const keys: Array<{ name: string; entry: Box }> = [];
      const n = r.u32(keysBox.body + 4);
      let p = keysBox.body + 8;
      for (let i = 0; i < n && p + 8 <= keysBox.end; i++) {
        const size = r.u32(p);
        if (size < 8 || p + size > keysBox.end) break;
        // A removed key keeps its size and namespace and has its name zeroed (an empty name).
        const name = r.fourcc(p + 4) === 'mdta' ? decodeUtf8(r.sub(p + 8, p + size)).replace(/\u0000+$/, '') : '';
        keys.push({ name, entry: { type: r.fourcc(p + 4), start: p, end: p + size, body: p + 8 } });
        p += size;
      }
      const used = new Set<number>();
      for (const item of ilst ? boxesIn(r, ilst.body, ilst.end).boxes : []) {
        const index = r.u32(item.start + 4);
        const key = keys[index - 1];
        if (!key?.name) continue;
        used.add(index);
        const d = boxesIn(r, item.body, item.end).boxes.find((x) => x.type === 'data');
        const value = d ? dataValue(r, d) : { text: '', size: item.end - item.body };
        const kind = mdtaKind(key.name);
        const f = valueField(item, key.name, 'keys', value, kind);
        if (kind === 'location' && !location) location = iso6709(value.text);
        // The key name goes too: zeroed, keeping its size and namespace (ffmpeg rejects other namespaces).
        const op: Op = { frees: [item], zeros: [[key.entry.body, key.entry.end]] };
        if (f.kind === 'technical') {
          fields.push(f);
          fixed = true;
        } else {
          add(f, op);
          ids.push(f.id);
        }
      }
      // Keys without a value still name what was recorded.
      keys.forEach((k, i) => {
        if (!k.name || used.has(i + 1) || mdtaKind(k.name) === 'technical') return;
        const f: Field = { id: `a${k.entry.start}`, kind: 'other', group, key: k.name, where: 'keys', value: '', secrets: [] };
        add(f, { frees: [], zeros: [[k.entry.body, k.entry.end]] });
        ids.push(f.id);
      });
    } else if (ilst) {
      for (const item of boxesIn(r, ilst.body, ilst.end).boxes) {
        if (item.type === 'free' || item.type === 'skip') {
          hiddenIfData(r, item, where);
          continue;
        }
        let key = item.type;
        const inner = boxesIn(r, item.body, item.end).boxes;
        if (key === '----') {
          const mean = inner.find((x) => x.type === 'mean');
          const name = inner.find((x) => x.type === 'name');
          key = [mean && r.cstring(mean.body + 4, mean.end).text, name && decodeUtf8(r.sub(name.body + 4, name.end))].filter(Boolean).join(':');
        }
        const d = inner.find((x) => x.type === 'data');
        const value = d ? dataValue(r, d) : { text: '', size: item.end - item.body };
        if (TECHNICAL_FREEFORM.test(key) || key === 'pgap') {
          fields.push({ id: `a${item.start}`, kind: 'technical', group, key, where: 'ilst', value: value.text, secrets: [] });
          fixed = true;
          continue;
        }
        const f = valueField(item, key, 'ilst', value);
        add(f, freeOp(item));
        ids.push(f.id);
      }
    } else if (handler && handler !== 'pict') {
      // Other metadata (ID3, vendor data…): one block.
      const raw = r.sub(m.body, m.end);
      const s = text(raw);
      add({ id: `a${m.start}`, kind: 'other', group, key: `meta ${handler}`, where, value: printable(s) ? s.slice(0, 2000) : '', size: m.end - m.start, secrets: findSecrets(decodeText(raw.subarray(0, 65536))) }, freeOp(m));
      return;
    }
    if (ids.length) groups.push({ box: m, ids, fixed });
  };

  const udta = (r: Region, u: Box, where: string): void => {
    const kids = boxesIn(r, u.body, u.end);
    if (!kids.ok) warnings.push('damaged-metadata');
    for (const a of kids.boxes) {
      const t = a.type;
      if (t === 'meta') {
        ilstMeta(r, a, `${where}/meta`);
        continue;
      }
      if (t === 'free' || t === 'skip' || t === 'wide') {
        hiddenIfData(r, a, where);
        continue;
      }
      if (t === 'hnti' || t === 'hinf' || t === '\0\0\0\0') continue;
      if (t === 'XMP_') {
        add(xmpField(r, a, a.body, `${where}/XMP_`), freeOp(a));
        continue;
      }
      if (t === 'uuid' && a.uuid === UUID_XMP) {
        add(xmpField(r, a, a.body, `${where}/uuid`), freeOp(a));
        continue;
      }
      if (ASSETS.has(t)) {
        const v = assetValue(r, a);
        if (v.location && !location) location = v.location;
        add(valueField(a, t, where, { text: v.text, size: a.end - a.body }), freeOp(a));
        continue;
      }
      const v = qtValue(r, a);
      add(valueField(a, t, where, v), freeOp(a));
    }
  };

  // ---------- movie header ----------

  const moov = top.find((x) => x.type === 'moov');
  if (moov) {
    const r = regions.get(moov)!;
    const kids = boxesIn(r, moov.body, moov.end);
    if (!kids.ok) warnings.push('damaged-metadata');
    if (kids.boxes.some((k) => k.type === 'cmov')) throw new CorruptFileError('Compressed movie header');
    const zeros: Array<[number, number]> = [];
    const noteTime = (b: Box): void => {
      const t = times(r, b);
      if (t.created || t.modified) {
        zeros.push(timeRange(r, b));
        created ??= t.created || t.modified;
      }
    };
    for (const k of kids.boxes) {
      if (k.type === 'mvhd') {
        noteTime(k);
        essence.push(masked(r, k));
      } else if (k.type === 'mvex') {
        fragmented = true;
        essence.push(r.sub(k.start, k.end));
      } else if (k.type === 'udta') udta(r, k, 'moov/udta');
      else if (k.type === 'meta') ilstMeta(r, k, 'moov/meta');
      else if (k.type === 'uuid' && k.uuid === UUID_XMP) add(xmpField(r, k, k.body, 'moov/uuid'), freeOp(k));
      else if (k.type === 'free' || k.type === 'skip') hiddenIfData(r, k, 'moov');
      else if (k.type !== 'trak') essence.push(r.sub(k.start, k.end));
    }
    for (const trak of kids.boxes.filter((k) => k.type === 'trak')) {
      const tk = boxesIn(r, trak.body, trak.end).boxes;
      const tkhd = tk.find((x) => x.type === 'tkhd');
      const mdia = tk.find((x) => x.type === 'mdia');
      const mdhd = mdia && child(r, mdia, 'mdhd');
      const hdlr = mdia && child(r, mdia, 'hdlr');
      const stbl = mdia && path(r, mdia, ['minf', 'stbl']);
      const stsd = stbl && child(r, stbl, 'stsd');
      const entryBox = stsd ? boxesIn(r, stsd.body + 8, stsd.end).boxes[0] : undefined;
      const track: Track = {
        trak,
        id: tkhd ? (fullVersion(r, tkhd) === 1 ? r.u32(tkhd.body + 20) : r.u32(tkhd.body + 12)) : 0,
        handler: hdlr ? r.fourcc(hdlr.body + 8) : '',
        handlerName: hdlr ? text(r.sub(hdlr.body + 24, hdlr.end)).replace(/^[\x00-\x1f]/, '') : '',
        entry: entryBox?.type ?? '',
        entryKeys: [],
        timescale: mdhd ? r.u32(mdhd.body + (fullVersion(r, mdhd) === 1 ? 20 : 12)) : 0,
        duration: mdhd ? (fullVersion(r, mdhd) === 1 ? r.u64(mdhd.body + 24) : r.u32(mdhd.body + 16)) : 0,
        ranges: [],
        essence: [],
      };
      if (tkhd) {
        noteTime(tkhd);
        track.essence.push(masked(r, tkhd));
        const w = r.u32(tkhd.end - 8) / 65536;
        const h = r.u32(tkhd.end - 4) / 65536;
        if (w && h) [track.width, track.height] = [Math.round(w), Math.round(h)];
      }
      if (mdhd) {
        noteTime(mdhd);
        track.essence.push(masked(r, mdhd));
      }
      track.essence.push(asciiBytes(track.handler));
      for (const x of tk) if (x.type === 'edts' || x.type === 'tref') track.essence.push(r.sub(x.start, x.end));
      if (stbl) {
        track.essence.push(r.sub(stbl.start, stbl.end));
        const s = sampleRanges(r, stbl);
        track.ranges = s.ranges;
        track.first = s.first;
      }
      if (entryBox?.type === 'mebx') {
        const keys = child(r, entryBox, 'keys', 8);
        for (const k of keys ? boxesIn(r, keys.body, keys.end).boxes : []) {
          const keyd = child(r, k, 'keyd');
          if (keyd) track.entryKeys.push(decodeUtf8(r.sub(keyd.body + 4, keyd.end)));
        }
      }
      for (const x of tk) {
        if (x.type === 'udta') udta(r, x, `trak ${track.id}/udta`);
        else if (x.type === 'meta') ilstMeta(r, x, `trak ${track.id}/meta`);
      }
      tracks.push(track);
    }
    if (zeros.length) dateOp = { frees: [], zeros };
  }

  // Metadata tracks: GPS and motion sensors recorded along the video.
  const metaTracks = tracks.filter((t) => t.handler === 'meta' || t.handler === 'camm' || ['gpmd', 'camm', 'mebx', 'djmd', 'dbgi'].includes(t.entry));
  for (const t of metaTracks) {
    if (t.first && t.first[1] > 0) t.firstBytes = await src.read(t.first[0], Math.min(t.first[1], 65536));
  }

  // ---------- fields for the movie ----------

  const video = tracks.find((t) => t.handler === 'vide' && t.width);
  const pict = tracks.find((t) => t.handler === 'pict' && t.width);
  const main = video ?? pict;
  if (main) [width, height] = [main.width, main.height];
  const mvhdBox = moov && boxesIn(regions.get(moov)!, moov.body, moov.end).boxes.find((x) => x.type === 'mvhd');
  if (mvhdBox) {
    const r = regions.get(moov!)!;
    const scale = r.u32(mvhdBox.body + (fullVersion(r, mvhdBox) === 1 ? 20 : 12));
    const dur = fullVersion(r, mvhdBox) === 1 ? r.u64(mvhdBox.body + 24) : r.u32(mvhdBox.body + 16);
    if (scale && dur) {
      const s = Math.round(dur / scale);
      fields.push({ id: 'duration', kind: 'technical', group, key: 'Duration', where: 'mvhd', value: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, secrets: [] });
    }
  }
  for (const t of tracks) {
    if (t.handler === 'vide' || t.handler === 'soun' || t.handler === 'pict') {
      const dims = t.width && t.handler !== 'soun' ? ` ${t.width}×${t.height}` : '';
      fields.push({ id: `track${t.id}`, kind: 'technical', group, key: t.handler === 'soun' ? 'Audio' : 'Video', where: `trak ${t.id}`, value: `${t.entry.trim()}${dims}`, secrets: [] });
    }
  }
  if (dateOp && created) {
    add({ id: 'dates', kind: 'dates', group, key: 'CreateDate', where: 'mvhd', value: macTime(created) ?? String(created), secrets: [] }, dateOp);
  }
  for (const t of metaTracks) {
    if (fragmented || !t.ranges.length) continue;
    // Samples that are all zero were cleaned before.
    if (t.firstBytes && t.firstBytes.every((v) => v === 0)) continue;
    const head = t.firstBytes ? decodeLatin1(t.firstBytes) : '';
    const gps =
      (t.entry === 'gpmd' && /GPS[59U]/.test(head)) ||
      t.entry === 'camm' ||
      t.entry === 'djmd' ||
      t.entryKeys.some((k) => /location|gps/i.test(k));
    const desc = [t.entry.trim(), t.handlerName.trim(), ...t.entryKeys.map((k) => k.replace(/^com\.apple\.quicktime\./, ''))].filter(Boolean);
    add(
      { id: `track${t.id}`, kind: gps ? 'location' : 'hidden', group, key: 'MetadataTrack', where: `trak ${t.id}`, value: uniqueBy(desc, (x) => x).join(' · '), size: t.ranges.reduce((n, [a, b]) => n + b - a, 0), secrets: [] },
      { frees: [], zeros: t.ranges },
    );
  }
  const mediaRanges = merge(tracks.filter((t) => !metaTracks.includes(t)).flatMap((t) => t.ranges));

  // ---------- other top-level boxes ----------

  let heif: { m: HeifMeta; r: Region } | undefined;
  for (const x of top) {
    const r = regions.get(x);
    if (x.type === 'ftyp') {
      essence.push(r!.sub(x.start, x.end));
      continue;
    }
    if (x.type === 'moov' || x.type === 'mdat' || x.type === 'moof' || x.type === 'mfra' || x.type === 'sidx' || x.type === 'styp' || x.type === 'wide') continue;
    if (!r) continue;
    if (x.type === 'uuid' && x.uuid === UUID_C2PA) {
      const store = c2paStore(r, x);
      c2pa = summarizeC2pa(store ? [store] : []);
      add(c2paField(`a${x.start}`, c2pa, 'uuid'), freeOp(x));
      continue;
    }
    if (x.type === 'uuid' && x.uuid === UUID_XMP) {
      add(xmpField(r, x, x.body, 'uuid'), freeOp(x));
      continue;
    }
    if (x.type === 'meta') {
      const kids = metaChildren(r, x);
      const hdlr = kids?.find((k) => k.type === 'hdlr');
      if (hdlr && r.fourcc(hdlr.body + 8) === 'pict') {
        heif = { m: parseHeifMeta(r, x, src.size), r };
        essence.push(r.sub(x.start, x.end));
      } else ilstMeta(r, x, 'meta');
      continue;
    }
    if (x.type === 'udta') {
      udta(r, x, 'udta');
      continue;
    }
    if (x.type === 'free' || x.type === 'skip') {
      hiddenIfData(r, x, 'top level');
      continue;
    }
    const content = r.sub(x.body, x.end);
    const s = text(content.subarray(0, 4096));
    add({ id: `a${x.start}`, kind: x.type === 'uuid' ? 'other' : 'hidden', group, key: x.type === 'uuid' ? `uuid ${x.uuid}` : x.type, where: 'top level', value: printable(s) ? s.slice(0, 500) : '', size: x.end - x.start, secrets: findSecrets(decodeText(content.subarray(0, 65536))) }, freeOp(x));
  }

  // Exif and XMP items of an image sequence (HEIF/AVIF with a movie): replaced in place.
  if (heif) {
    const { m, r } = heif;
    for (const it of m.items.values()) {
      const isXmp = it.type === 'mime' && /^application\/rdf\+xml/i.test(it.contentType ?? '');
      if (it.type !== 'Exif' && !isXmp) continue;
      if (it.method === 2 || it.dataRef !== 0) continue;
      const span = it.method === 0 ? it.extents.map((e): [number, number] => [e.offset, e.offset + e.length]) : it.extents.map((e): [number, number] => [m.idat!.body + e.offset, m.idat!.body + e.offset + e.length]);
      const data = it.method === 1 ? itemData(r, m, it) : concat(await Promise.all(span.map(([a, b]) => src.read(a, b - a))));
      if (!data) continue;
      const id = `item${it.id}`;
      let parts: Field[] = [];
      let blank: Uint8Array;
      if (it.type === 'Exif') {
        const split = splitExifItem(data);
        try {
          const parsed = split ? parseExif(split.tiff) : undefined;
          parts = parsed ? exifFields(parsed, id, 'EXIF', `item ${it.id}`) : [];
          if (parsed && !location) location = gpsCoordinates(parsed);
        } catch {
          parts = [];
        }
        const head = split?.head ?? new Uint8Array(4);
        blank = concat([head, new Uint8Array([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0])]);
      } else {
        parts = xmpFields(parseXmp(data, id), 'XMP', `item ${it.id}`);
        blank = utf8Encoder.encode('<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"/><?xpacket end="w"?>');
      }
      if (!parts.some((p) => p.kind !== 'technical')) continue;
      const f = compositeField(id, it.type === 'Exif' ? 'EXIF' : 'XMP', it.type === 'Exif' ? 'EXIF' : 'XMP', `item ${it.id}`, parts, data.length);
      // Write the blank block over the start of the item and zero the rest.
      const pad = blank.length <= data.length ? blank : new Uint8Array(0);
      const filler = isXmp ? 0x20 : 0;
      const full = new Uint8Array(data.length).fill(filler);
      full.set(pad);
      inPlace.set(f.id, splitOver(span, full));
      add(f, { frees: [], zeros: [] });
    }
  }

  const tailStart = end;
  if (tailStart < src.size) {
    const tail = await src.read(tailStart, Math.min(65536, src.size - tailStart));
    add({ id: 'trailer', kind: 'hidden', group, key: 'TrailingData', where: 'EOF', value: '', size: src.size - tailStart, secrets: findSecrets(decodeText(tail)) }, { frees: [], zeros: [] });
    warnings.push('hidden-data');
  }

  // A field whose removal would touch audio or video data (a damaged file) cannot be removed.
  for (const f of fields) {
    const op = ops.get(f.id);
    if (!op) continue;
    const spans: Array<[number, number]> = [...op.frees.map((b): [number, number] => [b.start, b.end]), ...op.zeros, ...(inPlace.get(f.id) ?? []).map((p): [number, number] => [p.at, p.at + patchLength(p)])];
    if (spans.some(([a, b]) => mediaRanges.some(([s, e]) => a < e && b > s))) {
      f.kind = 'technical';
      ops.delete(f.id);
      warnings.push('damaged-metadata');
    }
  }

  // ---------- writing ----------

  const write = (ctx: WriteContext): Patched => {
    const removed = removedFn(ctx);
    const frees: Box[] = [];
    const zeros: Array<[number, number]> = [];
    const own: Patch[] = [];
    const whole = new Set<string>();
    for (const g of groups) {
      if (!g.fixed && g.ids.every((id) => removed(id))) {
        frees.push(g.box);
        for (const id of g.ids) whole.add(id);
      }
    }
    for (const [id, op] of ops) {
      if (!removed(id) || whole.has(id)) continue;
      frees.push(...op.frees);
      zeros.push(...op.zeros);
      own.push(...(inPlace.get(id) ?? []));
    }
    // A box that goes takes everything inside it.
    const outer = uniqueBy(
      frees.filter((b) => !frees.some((o) => o.start <= b.start && o.end >= b.end && (o.start !== b.start || o.end !== b.end))),
      (b) => `${b.start}:${b.end}`,
    );
    const inside = (a: number, b: number): boolean => outer.some((f) => a >= f.start && b <= f.end);
    const patches: Patch[] = [];
    for (const [a, b] of merge(zeros)) if (!inside(a, b)) patches.push({ at: a, zeros: b - a });
    for (const p of own) if (!inside(p.at, p.at + patchLength(p))) patches.push(p);

    // The AI label: into an XMP block that stays when it fits (XMP packets have room for edits),
    // else in the space of a removed top-level box, else in a new box at the end.
    let label: Uint8Array | undefined;
    let labelHost: Box | undefined;
    let labelDone = false;
    if (ctx.aiLabel) {
      for (const x of xmpBlocks) {
        if (removed(x.id) || inside(x.start, x.end)) continue;
        const xmp = rewriteXmp(x.doc, () => false, ctx.aiLabel);
        if (xmp && xmp.length <= x.end - x.start) {
          const data = new Uint8Array(x.end - x.start).fill(0x20);
          data.set(xmp);
          patches.push({ at: x.start, data });
          labelDone = true;
          break;
        }
      }
    }
    if (ctx.aiLabel && !labelDone) {
      label = uuidBox(UUID_XMP, labelXmp(ctx.aiLabel));
      const fits = (b: Box): boolean => b.end - b.start === label!.length || b.end - b.start >= label!.length + 8;
      labelHost = outer
        .filter((b) => top.includes(b) && fits(b))
        .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
    }
    for (const b of outer) {
      if (b === labelHost && label) {
        patches.push({ at: b.start, data: label });
        const rest = b.end - b.start - label.length;
        if (rest >= 8) patches.push({ at: b.start + label.length, data: freeHeader(rest) }, { at: b.start + label.length + 8, zeros: rest - 8 });
      } else patches.push(...freePatches(b));
    }

    // Never write over audio or video samples.
    for (const p of patches) {
      const a = p.at;
      const b = a + patchLength(p);
      if (mediaRanges.some(([s, e]) => a < e && b > s)) throw new CorruptFileError('A change would touch the audio or video data');
    }

    const truncate = removed('trailer') && tailStart < src.size ? tailStart : undefined;
    let append: Uint8Array | undefined;
    if (label && !labelHost) {
      const last = top[top.length - 1];
      const dataAfter = tailStart < src.size && truncate === undefined;
      // A last box without a size runs to the end of the file: a box added after it would be inside it.
      if (!dataAfter && !sizeIsZero(last)) append = label;
      else ctx.notes.add('ai-label-skipped');
    }
    return applyPatches(src.size, patches, { truncate, append });
  };

  return {
    format,
    fields,
    warnings: [...new Set(warnings)],
    width,
    height,
    c2pa,
    location,
    orientation: 1,
    // An MP4 with only sound (M4A, a voice memo) is audio.
    media: format === 'heic' || format === 'avif' ? 'image' : !video && !pict && tracks.some((t) => t.handler === 'soun') ? 'audio' : 'video',
    write,
    essence: () => [...essence, ...tracks.flatMap((t) => t.essence), ...top.filter((x) => x.type === 'mdat').map((x) => asciiBytes(`mdat ${x.start}-${x.end}`))],
  };
}

/** Spreads `data` over the byte ranges of an item. */
function splitOver(span: Array<[number, number]>, data: Uint8Array): Patch[] {
  const out: Patch[] = [];
  let o = 0;
  for (const [a, b] of span) {
    out.push({ at: a, data: data.subarray(o, o + (b - a)) });
    o += b - a;
  }
  return out;
}

function headerEnd(b: Box): number {
  return b.uuid ? b.body - 16 : b.body;
}

function freeHeader(size: number): Uint8Array {
  const h = new Uint8Array(8);
  new DataView(h.buffer).setUint32(0, size);
  h.set(asciiBytes('free'), 4);
  return h;
}

/** A removed box becomes `free`: its size stays, its type changes and its content is zeroed. */
function freePatches(b: Box): Patch[] {
  const he = headerEnd(b);
  return [
    { at: b.start + 4, data: asciiBytes('free') },
    { at: he, zeros: b.end - he },
  ];
}

function uuidBox(uuid: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(24 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set(asciiBytes('uuid'), 4);
  out.set(uuidBytes(uuid), 8);
  out.set(payload, 24);
  return out;
}

function sizeIsZero(b: Box | undefined): boolean {
  return !!b?.open;
}
