// Audio files Lookr cleans: MP3 (ID3 and APE tags), FLAC (Vorbis comments and pictures) and WAV
// (RIFF chunks). The sound is never read whole: the clean file copies it from the original as it is,
// so it can be as long as it likes. Only the tags around it are read and rewritten.

import { detectAiTool, detectGenerationText } from './ai';
import { base64, flacPicture, parseInfoList, parseIxml, vorbisKind, walkId3v2, zText, type Id3Walk, type Tag } from './audiotags';
import { ascii, asciiBytes, ByteWriter, decodeLatin1, decodeText, decodeUtf8, u32le, u32leBytes } from './bytes';
import { compositeField, removedFn, type ParsedFile } from './format';
import { findSecrets } from './secrets';
import type { OutputPart, Patched, Source } from './source';
import { parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { CorruptFileError, type Field, type Group, type Kind, type WarningCode, type WriteContext } from './types';

export type AudioFormat = 'mp3' | 'flac' | 'wav';

/** Tags and chunks bigger than this are not read (a cover can be large, not that large). */
const MAX_META = 64 * 1024 * 1024;
/** How much of the sound is compared to tell that the clean copy has the same one. */
const SAMPLE = 64 * 1024;

const MUSIC_TOOLS = /\b(suno|udio)\b|eleven\s?labs|stable audio|musicgen|audiocraft/i;
/** Free-form tags (TXXX, Vorbis comments…) whose name says they hold a place. */
const PLACE_KEY = /(^|[^a-z])(location|gps|geo|lugar|ubicaci[oó]n|place|coordinates|latitude|longitude)([^a-z]|$)/i;

// ---------- MPEG audio frames ----------

const MPEG1_KBPS = [
  [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
];
const MPEG2_KBPS = [
  [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
];

/** The length of the MPEG audio frame whose header is at o; 0 when there is no valid header there. */
export function mpegFrameLength(b: Uint8Array, o: number): number {
  if (o + 4 > b.length || b[o] !== 0xff || (b[o + 1] & 0xe0) !== 0xe0) return 0;
  const version = (b[o + 1] >> 3) & 3; // 3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5
  const layer = 4 - ((b[o + 1] >> 1) & 3);
  const rate = b[o + 2] >> 4;
  const hzIndex = (b[o + 2] >> 2) & 3;
  // Reserved values, and the free bitrate, which a file does not start with in practice.
  if (version === 1 || layer === 4 || rate === 0 || rate === 15 || hzIndex === 3 || (b[o + 3] & 3) === 2) return 0;
  const mpeg1 = version === 3;
  const kbps = mpeg1 ? MPEG1_KBPS[layer - 1][rate] : MPEG2_KBPS[layer === 1 ? 0 : 1][rate];
  const hz = [44100, 48000, 32000][hzIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const pad = (b[o + 2] >> 1) & 1;
  if (layer === 1) return (Math.floor((12 * kbps * 1000) / hz) + pad) * 4;
  return Math.floor(((layer === 3 && !mpeg1 ? 72 : 144) * kbps * 1000) / hz) + pad;
}

/**
 * Whether the bytes start with MPEG audio. One header is four bytes that many files can start
 * with by chance (a UTF-16 text does), so the frame after it has to be there too, or the end of the
 * file, or the tags that end MP3 files.
 */
export function looksLikeMpeg(b: Uint8Array): boolean {
  const n = mpegFrameLength(b, 0);
  if (!n) return false;
  if (n + 4 > b.length) return b.length >= n;
  const next = ascii(b, n, Math.min(b.length, n + 8));
  if (next.startsWith('TAG') || next === 'APETAGEX' || next.startsWith('LYRICS')) return true;
  // The next frame: same version, layer and sample rate.
  return mpegFrameLength(b, n) > 0 && (b[n + 1] & 0xfe) === (b[1] & 0xfe) && (b[n + 2] & 0x0c) === (b[2] & 0x0c);
}

/** A tag as a field, with what it says about AI. */
function tagField(id: string, group: Group, t: Tag, size?: number): Field {
  const kind = t.kind === 'other' && PLACE_KEY.test(t.key) ? 'location' : t.kind;
  const f: Field = { id, kind, group, key: t.key, where: t.where, value: t.value, secrets: findSecrets(t.value) };
  if (t.picture) {
    f.preview = t.picture;
    f.size = t.picture.bytes.length;
  } else if (size !== undefined) f.size = size;
  if (t.kind === 'software') {
    const tool = detectAiTool(t.value);
    if (tool) f.ai = { source: 'software', tool };
  } else if (t.kind === 'description' || t.kind === 'other') {
    const gen = detectGenerationText(t.key, t.value);
    if (gen) {
      f.kind = 'ai-params';
      f.ai = gen;
    } else if (MUSIC_TOOLS.test(t.value)) f.ai = { source: 'description', tool: detectAiTool(t.value) };
  }
  return f;
}

/** Builds the clean file from ranges of the original and new bytes. */
class Output {
  parts: OutputPart[] = [];
  size = 0;
  range(from: number, to: number): void {
    if (to <= from) return;
    const last = this.parts[this.parts.length - 1];
    if (last && !(last instanceof Uint8Array) && last.to === from) last.to = to;
    else this.parts.push({ from, to });
    this.size += to - from;
  }
  bytes(b: Uint8Array): void {
    if (!b.length) return;
    this.parts.push(b);
    this.size += b.length;
  }
  done(): Patched {
    return { parts: this.parts, size: this.size };
  }
}

/** What identifies the sound: its length and its first and last bytes. */
async function soundSample(src: Source, from: number, to: number): Promise<Uint8Array[]> {
  const n = Math.max(0, to - from);
  const length = new Uint8Array(8);
  new DataView(length.buffer).setFloat64(0, n);
  const head = await src.read(from, Math.min(n, SAMPLE));
  const tail = n > SAMPLE ? await src.read(Math.max(from + SAMPLE, to - SAMPLE), Math.min(SAMPLE, n - SAMPLE)) : new Uint8Array(0);
  return [length, head, tail];
}

const syncsafe = (b: Uint8Array, o: number) => ((b[o] & 127) << 21) | ((b[o + 1] & 127) << 14) | ((b[o + 2] & 127) << 7) | (b[o + 3] & 127);
const syncsafeBytes = (n: number) => new Uint8Array([(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127]);

// ---------- ID3v2 ----------

/** An ID3v2 tag, at `start` in the file (or in a WAV chunk). */
interface Id3Block {
  start: number;
  bytes: Uint8Array;
  walk: Id3Walk;
  /** Field of each frame (none for the frames that always stay: empty or technical). */
  ids: Array<string | undefined>;
  /** When the tag can only be removed as a whole. */
  whole?: string;
}

function id3Block(bytes: Uint8Array, start: number, prefix: string, fields: Field[]): Id3Block {
  const walk = walkId3v2(bytes);
  if (!walk) throw new CorruptFileError('Not an ID3 tag');
  const own: Field[] = [];
  const ids = walk.frames.map((fr, i) => {
    const id = `${prefix}:f${i}`;
    if (fr.tag) own.push(tagField(id, 'ID3', fr.tag, fr.end - fr.start));
    else if (fr.end - fr.start > 10 && /^[A-Z]/.test(fr.id) && !/^(TLEN|TFLT|TBPM|TKEY|TMED|TDLY|RVA2|RVAD|EQU2|MLLT|SEEK|ASPI|ETCO)$/.test(fr.id)) {
      // Compressed, encrypted or unknown: shown by its name and size, and removable.
      own.push({ id, kind: 'other', group: 'ID3', key: fr.id, where: `ID3v2.${walk.version}`, value: '', size: fr.end - fr.start, secrets: [] });
    } else return undefined;
    return id;
  });
  if (walk.perFrame) {
    fields.push(...own);
    return { start, bytes, walk, ids };
  }
  // Unsynchronised or with an extended header: kept or removed as a whole.
  const whole = `${prefix}:tag`;
  if (own.length) fields.push(compositeField(whole, 'ID3', `ID3v2.${walk.version}`, `ID3v2.${walk.version}`, own, walk.size));
  return { start, bytes, walk, ids, whole };
}

/** Writes an ID3v2 tag without the removed frames; nothing when none is left. */
function writeId3(blk: Id3Block, removed: (id: string) => boolean): Uint8Array | 'same' | null {
  if (blk.whole) return removed(blk.whole) ? null : 'same';
  const kept = blk.walk.frames.filter((_, i) => !blk.ids[i] || !removed(blk.ids[i]!));
  if (kept.length === blk.walk.frames.length) return 'same';
  if (!kept.some((_, i) => blk.ids[blk.walk.frames.indexOf(kept[i])])) {
    // Only frames that say nothing (lengths, gains…) would be left: the tag goes.
    return null;
  }
  const out = new ByteWriter();
  const body = kept.reduce((n, f) => n + f.end - f.start, 0);
  out.push(new Uint8Array([0x49, 0x44, 0x33, blk.walk.version, 0, 0]));
  out.push(syncsafeBytes(body));
  for (const f of kept) out.push(blk.bytes.subarray(f.start, f.end));
  return out.toBytes();
}

// ---------- ID3v1, APE, Lyrics3 (at the end of MP3 files) ----------

const V1: Array<[string, Kind, number, number]> = [
  ['Title', 'description', 3, 33],
  ['Artist', 'author', 33, 63],
  ['Album', 'description', 63, 93],
  ['Year', 'dates', 93, 97],
  ['Comment', 'description', 97, 127],
];

interface Id3v1 {
  start: number;
  bytes: Uint8Array;
  ids: Array<[string, number, number]>;
}

function readId3v1(bytes: Uint8Array, start: number, fields: Field[]): Id3v1 {
  const ids: Id3v1['ids'] = [];
  const v11 = bytes[125] === 0 && bytes[126] !== 0;
  for (const [key, kind, from, to0] of V1) {
    const to = key === 'Comment' && v11 ? 125 : to0;
    const value = decodeLatin1(bytes.subarray(from, to)).replace(/[\0 ]+$/, '').replace(/\0.*$/s, '');
    if (!value) continue;
    const id = `v1:${key}`;
    fields.push(tagField(id, 'ID3', { key, value, kind, where: 'ID3v1' }));
    ids.push([id, from, to]);
  }
  return { start, bytes, ids };
}

/** The ID3v1 tag with the removed values blanked; nothing when none is left. */
function writeId3v1(v1: Id3v1, removed: (id: string) => boolean): Uint8Array | 'same' | null {
  const gone = v1.ids.filter(([id]) => removed(id));
  if (!gone.length) return 'same';
  if (gone.length === v1.ids.length) return null;
  const b = v1.bytes.slice();
  for (const [, from, to] of gone) b.fill(0, from, to);
  return b;
}

const APE_KINDS: Record<string, Kind> = {
  title: 'description', subtitle: 'description', album: 'description', comment: 'description', genre: 'description', track: 'description',
  artist: 'author', 'album artist': 'author', composer: 'author', conductor: 'author', publisher: 'author', copyright: 'author',
  year: 'dates', 'record date': 'dates', 'record location': 'location', tool: 'software', 'tool name': 'software', encodedby: 'author',
};

/** APEv2 items, for showing them (the tag is kept or removed as a whole). */
function apeTags(b: Uint8Array, count: number): Tag[] {
  const tags: Tag[] = [];
  let p = ascii(b, 0, 8) === 'APETAGEX' ? 32 : 0;
  for (let i = 0; i < count && i < 1000 && p + 8 < b.length; i++) {
    const len = u32le(b, p);
    const flags = u32le(b, p + 4);
    let q = p + 8;
    while (q < b.length && b[q] !== 0) q++;
    const key = decodeLatin1(b.subarray(p + 8, q));
    const data = b.subarray(q + 1, Math.min(b.length, q + 1 + len));
    p = q + 1 + len;
    const kind: Kind = /^cover art/i.test(key) ? 'thumbnail' : APE_KINDS[key.toLowerCase()] ?? 'other';
    if (((flags >> 1) & 3) === 0) tags.push({ key, value: decodeUtf8(data).replace(/\0/g, ' / '), kind, where: 'APEv2' });
    else tags.push({ key, value: '', kind, where: 'APEv2' });
  }
  return tags;
}

// ---------- MP3 ----------

/** Leading ID3v2 tags (some files have more than one). Returns where the rest of the file starts. */
async function leadingId3(src: Source, fields: Field[]): Promise<{ blocks: Id3Block[]; end: number; cut: boolean }> {
  const blocks: Id3Block[] = [];
  let p = 0;
  for (let n = 0; n < 8; n++) {
    const head = await src.read(p, 10);
    if (head.length < 10 || ascii(head, 0, 3) !== 'ID3') break;
    const size = 10 + syncsafe(head, 6) + (head[3] === 4 && head[5] & 0x10 ? 10 : 0);
    if (size > MAX_META) throw new CorruptFileError('ID3 tag too big');
    const bytes = await src.read(p, size);
    const cut = bytes.length < size;
    blocks.push(id3Block(bytes, p, `id3${n}`, fields));
    if (cut) return { blocks, end: src.size, cut };
    p += size;
  }
  return { blocks, end: p, cut: false };
}

async function loadMp3(src: Source, fields: Field[], lead: Id3Block[], start: number): Promise<ParsedFile> {
  const warnings: WarningCode[] = [];
  let end = src.size;
  let v1: Id3v1 | undefined;
  if (end - start >= 128) {
    const t = await src.read(end - 128, 128);
    if (ascii(t, 0, 3) === 'TAG') {
      v1 = readId3v1(t, end - 128, fields);
      end -= 128;
    }
  }
  let lyrics: { start: number; end: number } | undefined;
  if (end - start >= 26) {
    const t = await src.read(end - 15, 15);
    const n = Number(ascii(t, 0, 6));
    if (ascii(t, 6, 15) === 'LYRICS200' && n > 0 && end - 15 - n >= start && ascii(await src.read(end - 15 - n, 11), 0, 11) === 'LYRICSBEGIN') {
      const from = end - 15 - n;
      const text = decodeLatin1(await src.read(from, Math.min(n, 65536)));
      fields.push({ id: 'lyrics3', kind: 'description', group: 'ID3', key: 'Lyrics3', where: 'Lyrics3v2', value: text.slice(11, 300), size: n + 15, secrets: findSecrets(text) });
      lyrics = { start: from, end };
      end = from;
    }
  }
  let ape: { start: number; end: number } | undefined;
  if (end - start >= 32) {
    const f = await src.read(end - 32, 32);
    if (ascii(f, 0, 8) === 'APETAGEX') {
      const size = u32le(f, 12);
      const header = (u32le(f, 20) & 0x80000000) !== 0;
      const from = end - size - (header ? 32 : 0);
      if (size >= 32 && from >= start && size <= MAX_META) {
        const tags = apeTags(await src.read(from, end - from - 32), u32le(f, 16));
        const own = tags.map((t, i) => tagField(`ape:${i}`, 'ID3', t));
        fields.push(compositeField('ape', 'ID3', 'APEv2', 'APEv2', own.length ? own : [{ id: 'ape:0', kind: 'other', group: 'ID3', key: 'APEv2', value: '', secrets: [] }], end - from));
        ape = { start: from, end };
        end = from;
      }
    }
  }
  // Only tags, no sound: there is nothing that could be cleaned.
  const incomplete = end <= start;
  const sound = await soundSample(src, start, end);

  const write = (ctx: WriteContext): Patched => {
    const removed = removedFn(ctx);
    if (ctx.aiLabel) ctx.notes.add('ai-label-unsupported');
    const out = new Output();
    for (const blk of lead) {
      const r = writeId3(blk, removed);
      if (r === 'same') out.range(blk.start, blk.start + blk.walk.size);
      else if (r) out.bytes(r);
    }
    out.range(start, end);
    if (ape && !removed('ape')) out.range(ape.start, ape.end);
    if (lyrics && !removed('lyrics3')) out.range(lyrics.start, lyrics.end);
    if (v1) {
      const r = writeId3v1(v1, removed);
      if (r === 'same') out.range(v1.start, v1.start + 128);
      else if (r) out.bytes(r);
    }
    return out.done();
  };

  return { format: 'mp3', fields, warnings, orientation: 1, write, essence: () => sound, incomplete };
}

// ---------- FLAC ----------

interface FlacBlock {
  type: number;
  start: number;
  end: number;
  data?: Uint8Array;
  /** Field of the whole block (pictures, applications…). */
  id?: string;
  comments?: VorbisComments;
}

interface VorbisComments {
  vendor: string;
  vendorId?: string;
  entries: Array<{ raw: Uint8Array; id?: string }>;
}

function readVorbisComments(b: Uint8Array, fields: Field[]): VorbisComments {
  const vendorLen = u32le(b, 0);
  const vendor = decodeUtf8(b.subarray(4, 4 + vendorLen));
  const vc: VorbisComments = { vendor, entries: [] };
  if (vendor) {
    vc.vendorId = 'vc:vendor';
    fields.push(tagField('vc:vendor', 'Vorbis', { key: 'Vendor', value: vendor, kind: 'software', where: 'Vorbis' }));
  }
  let p = 4 + vendorLen;
  const n = p + 4 <= b.length ? u32le(b, p) : 0;
  p += 4;
  for (let i = 0; i < n && p + 4 <= b.length && i < 10_000; i++) {
    const len = u32le(b, p);
    const raw = b.subarray(p + 4, Math.min(b.length, p + 4 + len));
    p += 4 + len;
    const text = decodeUtf8(raw);
    const eq = text.indexOf('=');
    const key = eq > 0 ? text.slice(0, eq) : text;
    const value = eq > 0 ? text.slice(eq + 1) : '';
    const kind = vorbisKind(key);
    const id = `vc:${i}`;
    if (kind === 'technical') {
      fields.push({ id, kind, group: 'Vorbis', key, where: 'Vorbis', value, secrets: [] });
      vc.entries.push({ raw });
      continue;
    }
    if (kind === 'thumbnail') {
      const bin = base64(value);
      const picture = bin && (key.toUpperCase() === 'COVERART' ? { mime: 'image/jpeg', bytes: bin } : flacPicture(bin));
      fields.push(tagField(id, 'Vorbis', { key, value: '', kind, where: 'Vorbis', picture }, raw.length));
    } else fields.push(tagField(id, 'Vorbis', { key, value, kind, where: 'Vorbis' }));
    vc.entries.push({ raw, id });
  }
  return vc;
}

function writeVorbisComments(vc: VorbisComments, removed: (id: string) => boolean): Uint8Array | 'same' | null {
  const vendorGone = !!vc.vendorId && removed(vc.vendorId);
  const kept = vc.entries.filter((e) => !e.id || !removed(e.id));
  if (!vendorGone && kept.length === vc.entries.length) return 'same';
  if (!kept.length && (vendorGone || !vc.vendor)) return null;
  const out = new ByteWriter();
  const vendor = asciiBytes('');
  const v = vendorGone ? vendor : new TextEncoder().encode(vc.vendor);
  out.push(u32leBytes(v.length));
  out.push(v);
  out.push(u32leBytes(kept.length));
  for (const e of kept) {
    out.push(u32leBytes(e.raw.length));
    out.push(e.raw);
  }
  return out.toBytes();
}

const FLAC_KEEP = new Set([0, 1, 3, 5]); // stream info, padding, seek table, cue sheet

async function loadFlac(src: Source, fields: Field[], lead: Id3Block[], start: number): Promise<ParsedFile> {
  const warnings: WarningCode[] = [];
  if (ascii(await src.read(start, 4), 0, 4) !== 'fLaC') throw new CorruptFileError('Not a FLAC file');
  const blocks: FlacBlock[] = [];
  let p = start + 4;
  let incomplete = false;
  let pictures = 0;
  for (let guard = 0; guard < 10_000; guard++) {
    const h = await src.read(p, 4);
    if (h.length < 4) {
      incomplete = true;
      break;
    }
    const type = h[0] & 0x7f;
    const len = (h[1] << 16) | (h[2] << 8) | h[3];
    const blk: FlacBlock = { type, start: p, end: p + 4 + len };
    if (blk.end > src.size) {
      incomplete = true;
      blk.end = src.size;
    }
    if (type === 0 || type === 2 || type === 4 || type === 6) blk.data = await src.read(p + 4, Math.min(len, MAX_META));
    if (type === 4 && blk.data) blk.comments = readVorbisComments(blk.data, fields);
    else if (type === 6 && blk.data) {
      blk.id = `pic${pictures++}`;
      fields.push(tagField(blk.id, 'FLAC', { key: 'Picture', value: '', kind: 'thumbnail', where: 'FLAC', picture: flacPicture(blk.data) }, len));
    } else if (type === 2 && blk.data) {
      blk.id = `app${blocks.length}`;
      const app = ascii(blk.data, 0, 4);
      fields.push({ id: blk.id, kind: 'hidden', group: 'FLAC', key: 'Application', where: app, value: app, size: len, secrets: findSecrets(decodeText(blk.data.subarray(4, 65536))) });
    } else if (!FLAC_KEEP.has(type)) {
      blk.id = `block${blocks.length}`;
      fields.push({ id: blk.id, kind: 'other', group: 'FLAC', key: `Block ${type}`, where: 'FLAC', value: '', size: len, secrets: [] });
    }
    blocks.push(blk);
    p = blk.end;
    if (h[0] & 0x80 || incomplete) break;
  }
  const info = blocks[0]?.type === 0 ? blocks[0].data : undefined;
  if (!info) throw new CorruptFileError('FLAC without stream info');
  let end = src.size;
  let v1: Id3v1 | undefined;
  if (end - p >= 128) {
    const t = await src.read(end - 128, 128);
    if (ascii(t, 0, 3) === 'TAG') {
      v1 = readId3v1(t, end - 128, fields);
      end -= 128;
    }
  }
  if (p >= end) incomplete = true;
  const sound = incomplete ? [] : [info, ...(await soundSample(src, p, end))];
  const audioStart = p;

  const write = (ctx: WriteContext): Patched => {
    const removed = removedFn(ctx);
    if (ctx.aiLabel) ctx.notes.add('ai-label-unsupported');
    const out = new Output();
    for (const blk of lead) {
      const r = writeId3(blk, removed);
      if (r === 'same') out.range(blk.start, blk.start + blk.walk.size);
      else if (r) out.bytes(r);
    }
    out.bytes(asciiBytes('fLaC'));
    // Each block that stays, rewritten or as it was; the last one is marked as the last.
    const kept: Array<{ type: number; data?: Uint8Array; from?: number; to?: number }> = [];
    for (const blk of blocks) {
      if (blk.id && removed(blk.id)) continue;
      if (blk.comments) {
        const r = writeVorbisComments(blk.comments, removed);
        if (r === null) continue;
        if (r !== 'same') {
          kept.push({ type: 4, data: r });
          continue;
        }
      }
      kept.push({ type: blk.type, from: blk.start + 4, to: blk.end });
    }
    kept.forEach((k, i) => {
      const len = k.data ? k.data.length : k.to! - k.from!;
      out.bytes(new Uint8Array([k.type | (i === kept.length - 1 ? 0x80 : 0), (len >> 16) & 0xff, (len >> 8) & 0xff, len & 0xff]));
      if (k.data) out.bytes(k.data);
      else out.range(k.from!, k.to!);
    });
    out.range(audioStart, end);
    if (v1) {
      const r = writeId3v1(v1, removed);
      if (r === 'same') out.range(v1.start, v1.start + 128);
      else if (r) out.bytes(r);
    }
    return out.done();
  };

  return { format: 'flac', fields, warnings, orientation: 1, write, essence: () => sound, incomplete };
}

// ---------- WAV ----------

/** Chunks that hold the sound or describe how to play it: always kept as they are. */
const WAV_KEEP = new Set(['fmt ', 'data', 'fact', 'cue ', 'plst', 'smpl', 'inst', 'PEAK', 'acid', 'levl', 'chna', 'dbmd', 'ds64', 'wavl', 'slnt', 'JUNK', 'junk', 'PAD ', 'FLLR', 'pad ', 'filr']);

const BEXT_TEXT: Array<[string, Kind, number, number]> = [
  ['Description', 'description', 0, 256],
  ['Originator', 'device', 256, 288],
  ['OriginatorReference', 'device', 288, 320],
  ['OriginationDate', 'dates', 320, 330],
  ['OriginationTime', 'dates', 330, 338],
];

const CART_TEXT: Array<[string, Kind, number, number]> = [
  ['Title', 'description', 4, 68],
  ['Artist', 'author', 68, 132],
  ['CutID', 'other', 132, 196],
  ['ClientID', 'author', 196, 260],
  ['Category', 'description', 260, 324],
  ['Classification', 'description', 324, 388],
  ['OutCue', 'description', 388, 452],
  ['StartDate', 'dates', 452, 462],
  ['StartTime', 'dates', 462, 470],
  ['EndDate', 'dates', 470, 480],
  ['EndTime', 'dates', 480, 488],
  ['ProducerAppID', 'software', 488, 552],
  ['ProducerAppVersion', 'software', 552, 616],
  ['UserDef', 'other', 616, 680],
];

type WavRole =
  | { r: 'keep' }
  | { r: 'field'; id: string }
  | { r: 'info'; items: Array<{ raw: Uint8Array; id?: string }> }
  | { r: 'bext'; ids: Array<[string, number, number]>; history?: string; umid?: string }
  | { r: 'xmp'; doc: XmpDoc }
  | { r: 'id3'; blk: Id3Block };

interface WavChunk {
  id: string;
  start: number;
  /** End of the data, without the padding byte. */
  end: number;
  data?: Uint8Array;
  role: WavRole;
}

function infoItems(list: Uint8Array, prefix: string, fields: Field[]): Array<{ raw: Uint8Array; id?: string }> {
  const items: Array<{ raw: Uint8Array; id?: string }> = [];
  const tags = parseInfoList(list, 'LIST INFO');
  let t = 0;
  for (let p = 4; p + 8 <= list.length; ) {
    const len = u32le(list, p + 4);
    const raw = list.subarray(p, Math.min(list.length, p + 8 + len + (len & 1)));
    const value = zText(list.subarray(p + 8, p + 8 + len));
    p += 8 + len + (len & 1);
    if (!value) {
      items.push({ raw });
      continue;
    }
    const tag = tags[t++];
    const id = `${prefix}:${items.length}`;
    if (!tag || tag.kind === 'technical') {
      if (tag) fields.push({ id, kind: 'technical', group: 'RIFF', key: tag.key, where: 'LIST INFO', value: tag.value, secrets: [] });
      items.push({ raw });
      continue;
    }
    fields.push(tagField(id, 'RIFF', tag));
    items.push({ raw, id });
  }
  return items;
}

function chunkBytes(id: string, data: Uint8Array): Uint8Array {
  const out = new ByteWriter();
  out.pushAscii(id);
  out.push(u32leBytes(data.length));
  out.push(data);
  if (data.length & 1) out.push(new Uint8Array(1));
  return out.toBytes();
}

async function loadWav(src: Source): Promise<ParsedFile> {
  const head = await src.read(0, 12);
  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  const declared = 8 + u32le(head, 4);
  // Some recorders never write the final sizes: then the file goes on to its end.
  const end = declared > 12 && declared <= src.size ? declared : src.size;
  const tail = declared > 12 && declared < src.size ? { start: declared, end: src.size } : undefined;
  const chunks: WavChunk[] = [];
  let incomplete = false;
  let cutSound = false;
  let n = 0;
  for (let p = 12, guard = 0; p + 8 <= end && guard < 10_000; guard++) {
    const h = await src.read(p, 8);
    const id = ascii(h, 0, 4);
    const len = u32le(h, 4);
    let dataEnd = p + 8 + len;
    if (!/^[\x20-\x7e]{4}$/.test(id)) {
      // Not a chunk: whatever is left is kept as it is.
      chunks.push({ id: '????', start: p, end, role: { r: 'keep' } });
      warnings.push('damaged-metadata');
      break;
    }
    if (dataEnd > end || (id === 'data' && (len === 0 || len === 0xffffffff) && dataEnd + 8 > end)) {
      if (id === 'data') {
        if (dataEnd > src.size) cutSound = true;
        dataEnd = end;
      } else {
        incomplete = true;
        dataEnd = end;
      }
    }
    const chunk: WavChunk = { id, start: p, end: dataEnd, role: { r: 'keep' } };
    chunks.push(chunk);
    const prefix = `c${n++}`;
    const read = async () => (chunk.data = await src.read(p + 8, Math.min(dataEnd - p - 8, MAX_META)));
    const sub = id === 'LIST' ? ascii(await src.read(p + 8, 4), 0, 4) : '';
    if (WAV_KEEP.has(id)) {
      if (id === 'fmt ') await read();
    } else if (id === 'LIST' && sub === 'INFO') {
      const items = infoItems(await read(), prefix, fields);
      chunk.role = { r: 'info', items };
    } else if (id === 'bext') {
      const b = await read();
      const ids: Array<[string, number, number]> = [];
      for (const [key, kind, from, to] of BEXT_TEXT) {
        const value = zText(b.subarray(from, to));
        if (!value) continue;
        const fid = `${prefix}:${key}`;
        fields.push(tagField(fid, 'RIFF', { key, value, kind, where: 'bext' }));
        ids.push([fid, from, to]);
      }
      const role: WavRole = { r: 'bext', ids };
      // The unique material identifier (UMID) can name the recorder and when it recorded.
      if (b.length >= 412 && b.subarray(348, 412).some((x) => x !== 0)) {
        role.umid = `${prefix}:UMID`;
        fields.push({ id: role.umid, kind: 'device', group: 'RIFF', key: 'UMID', where: 'bext', value: '', size: 64, secrets: [] });
      }
      const history = b.length > 602 ? zText(b.subarray(602)) : '';
      if (history) {
        role.history = `${prefix}:CodingHistory`;
        fields.push(tagField(role.history, 'RIFF', { key: 'CodingHistory', value: history, kind: 'software', where: 'bext' }));
      }
      chunk.role = role;
    } else if (id === '_PMX') {
      const doc = parseXmp(await read(), prefix);
      if (doc.rdf) {
        fields.push(...xmpFields(doc, 'XMP', '_PMX'));
        chunk.role = { r: 'xmp', doc };
      } else {
        fields.push({ id: prefix, kind: 'other', group: 'XMP', key: 'XMP', where: '_PMX', value: '', size: len, secrets: findSecrets(decodeText(chunk.data!)) });
        chunk.role = { r: 'field', id: prefix };
      }
    } else if ((id === 'id3 ' || id === 'ID3 ') && len <= MAX_META) {
      const b = await read();
      try {
        chunk.role = { r: 'id3', blk: id3Block(b, 0, prefix, fields) };
      } catch {
        fields.push({ id: prefix, kind: 'other', group: 'ID3', key: 'ID3', where: id.trim(), value: '', size: len, secrets: [] });
        chunk.role = { r: 'field', id: prefix };
      }
    } else {
      // Anything else is metadata Lookr does not need: shown, and removable as a whole.
      const small = len <= 4 * 1024 * 1024;
      const b = small ? await read() : undefined;
      let parts: Field[] = [];
      let key = id.trim() || 'chunk';
      let kind: Kind = 'other';
      if (b && id === 'iXML') parts = parseIxml(b).map((t, i) => tagField(`${prefix}:${i}`, 'RIFF', t));
      else if (b && id === 'cart') {
        parts = CART_TEXT.map(([k, kd, from, to]) => tagField(`${prefix}:${k}`, 'RIFF', { key: k, value: zText(b.subarray(from, to)), kind: kd, where: 'cart' })).filter((f) => f.value);
      } else if (b && id === 'LIST' && sub === 'adtl') {
        key = 'Labels';
        kind = 'description';
        const texts: string[] = [];
        for (let q = 4; q + 12 <= b.length; ) {
          const l = u32le(b, q + 4);
          const t = zText(b.subarray(q + 12 + (ascii(b, q, q + 4) === 'ltxt' ? 16 : 0), q + 8 + l));
          if (t) texts.push(t);
          q += 8 + l + (l & 1);
        }
        parts = texts.length ? [tagField(`${prefix}:0`, 'RIFF', { key, value: texts.join(' · '), kind, where: 'LIST adtl' })] : [];
      } else if (b && id === 'DISP' && u32le(b, 0) === 1) {
        parts = [tagField(`${prefix}:0`, 'RIFF', { key: 'Title', value: zText(b.subarray(4)), kind: 'description', where: 'DISP' })].filter((f) => f.value);
      } else if (id === 'umid') kind = 'device';
      if (id === 'LIST') key = `LIST ${sub}`;
      const text = b ? decodeText(b.subarray(0, 65536)) : '';
      const field: Field = parts.length
        ? compositeField(prefix, 'RIFF', key, id.trim(), parts, len)
        : { id: prefix, kind, group: 'RIFF', key, where: id.trim(), value: '', size: len, secrets: findSecrets(text) };
      if (!parts.length && b && id === 'axml') field.value = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
      fields.push(field);
      chunk.role = { r: 'field', id: prefix };
    }
    if (dataEnd >= end) break;
    p = dataEnd + (len & 1);
  }
  const fmt = chunks.find((c) => c.id === 'fmt ');
  const data = chunks.find((c) => c.id === 'data');
  if (!fmt?.data || !data) incomplete = true;
  if (cutSound && !incomplete) warnings.push('truncated');
  const sound = incomplete || !data || !fmt?.data ? [] : [fmt.data, ...(await soundSample(src, data.start + 8, data.end))];
  if (tail) {
    fields.push({ id: 'trailer', kind: 'hidden', group: 'RIFF', key: 'TrailingData', where: 'RIFF', value: 'data', size: tail.end - tail.start, secrets: [] });
    warnings.push('hidden-data');
  }

  const write = (ctx: WriteContext): Patched => {
    const removed = removedFn(ctx);
    if (ctx.aiLabel && !chunks.some((c) => c.role.r === 'xmp')) ctx.notes.add('ai-label-unsupported');
    const body = new Output();
    for (const c of chunks) {
      const role = c.role;
      const withPad = Math.min(end, c.end + ((c.end - c.start - 8) & 1));
      switch (role.r) {
        case 'keep':
          body.range(c.start, withPad);
          break;
        case 'field':
          if (!removed(role.id)) body.range(c.start, withPad);
          break;
        case 'info': {
          const kept = role.items.filter((x) => !x.id || !removed(x.id));
          if (kept.length === role.items.length) body.range(c.start, withPad);
          else if (kept.some((x) => x.id)) body.bytes(chunkBytes('LIST', concatAll([asciiBytes('INFO'), ...kept.map((x) => x.raw)])));
          break;
        }
        case 'bext': {
          const gone = role.ids.filter(([id]) => removed(id));
          const umid = !!role.umid && removed(role.umid);
          const history = !!role.history && removed(role.history);
          if (!gone.length && !umid && !history) {
            body.range(c.start, withPad);
            break;
          }
          // The time reference, version and loudness stay: editors need them to place the sound.
          const b = (history ? c.data!.slice(0, 602) : c.data!.slice()) as Uint8Array;
          for (const [, from, to] of gone) b.fill(0, from, to);
          if (umid) b.fill(0, 348, 412);
          body.bytes(chunkBytes('bext', b));
          break;
        }
        case 'xmp': {
          const r = rewriteXmp(role.doc, removed, ctx.aiLabel);
          if (r === undefined) body.range(c.start, withPad);
          else if (r !== null) body.bytes(chunkBytes('_PMX', r));
          break;
        }
        case 'id3': {
          const r = writeId3(role.blk, removed);
          if (r === 'same') body.range(c.start, withPad);
          else if (r) body.bytes(chunkBytes(c.id, r));
          break;
        }
      }
    }
    const out = new Output();
    const header = new ByteWriter();
    header.pushAscii('RIFF');
    header.push(u32leBytes(4 + body.size));
    header.pushAscii('WAVE');
    out.bytes(header.toBytes());
    for (const part of body.parts) {
      if (part instanceof Uint8Array) out.bytes(part);
      else out.range(part.from, part.to);
    }
    if (tail && !removed('trailer')) out.range(tail.start, tail.end);
    return out.done();
  };

  return { format: 'wav', fields, warnings, orientation: 1, write, essence: () => sound, incomplete };
}

function concatAll(list: Uint8Array[]): Uint8Array {
  const out = new ByteWriter();
  for (const b of list) out.push(b);
  return out.toBytes();
}

// ---------- entry ----------

/** Reads the tags of an MP3, FLAC or WAV file (FLAC files can start with an ID3 tag too). */
export async function loadAudio(src: Source, format: AudioFormat): Promise<ParsedFile> {
  if (format === 'wav') return loadWav(src);
  const fields: Field[] = [];
  const { blocks, end, cut } = await leadingId3(src, fields);
  if (cut) return { format, fields, warnings: [], orientation: 1, write: () => ({ parts: [], size: 0 }), essence: () => [], incomplete: true };
  const flac = format === 'flac' || ascii(await src.read(end, 4), 0, 4) === 'fLaC';
  return flac ? loadFlac(src, fields, blocks, end) : loadMp3(src, fields, blocks, end);
}

