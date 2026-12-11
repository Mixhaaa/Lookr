// Tags in audio files, read only: ID3 (MP3), FLAC and Ogg comments, WAV and AIFF chunks.

import { ascii, decodeLatin1, decodeUtf16, u16le, u32be, u32le } from './bytes';
import type { Kind } from './types';
import type { Source } from './source';

export interface Tag {
  key: string;
  value: string;
  kind: Kind;
  /** Where in the file: `ID3v2.3`, `Vorbis`, `LIST INFO`… */
  where: string;
  picture?: { mime: string; bytes: Uint8Array };
}

const MAX_TAG = 16 * 1024 * 1024;

// ---------- ID3 ----------

const ID3_V22: Record<string, string> = {
  TT1: 'TIT1', TT2: 'TIT2', TT3: 'TIT3', TP1: 'TPE1', TP2: 'TPE2', TP3: 'TPE3', TP4: 'TPE4', TCM: 'TCOM', TXT: 'TEXT', TAL: 'TALB', TYE: 'TYER',
  TDA: 'TDAT', TIM: 'TIME', TRK: 'TRCK', TPA: 'TPOS', TCO: 'TCON', TEN: 'TENC', TSS: 'TSSE', TCR: 'TCOP', TPB: 'TPUB', COM: 'COMM', ULT: 'USLT',
  TXX: 'TXXX', WXX: 'WXXX', PIC: 'APIC', POP: 'POPM', UFI: 'UFID', GEO: 'GEOB', TOA: 'TOPE', TOL: 'TOLY', TOR: 'TORY', TBP: 'TBPM', TKE: 'TKEY',
  TLA: 'TLAN', TLE: 'TLEN', TMT: 'TMED', TFT: 'TFLT', TRC: 'TSRC', TOF: 'TOFN', TOT: 'TOAL',
};

const ID3_KIND: Array<[RegExp, Kind]> = [
  [/^(TIT[123]|TALB|TCON|TRCK|TPOS|COMM|USLT|SYLT|TSST|TMOO|TOAL|TOFN|TSO[ACT2]?)$/, 'description'],
  [/^(TPE[1-4]|TCOM|TEXT|TOLY|TOPE|TOWN|TPUB|TCOP|TIPL|TMCL|TPRO|TENC|IPLS|POPM|TRSN|TRSO)$/, 'author'],
  [/^(TYER|TDAT|TIME|TDRC|TDRL|TDEN|TDTG|TORY|TDOR|TRDA)$/, 'dates'],
  [/^TSSE$/, 'software'],
  [/^APIC$/, 'thumbnail'],
  [/^(PRIV|GEOB|NCON|XRVA)$/, 'hidden'],
  [/^(TLEN|TFLT|TBPM|TKEY|TMED|TDLY|RVA2|RVAD|EQU2|MLLT|SEEK|ASPI|ETCO)$/, 'technical'],
];

export function id3Kind(id: string): Kind {
  for (const [re, k] of ID3_KIND) if (re.test(id)) return k;
  return 'other';
}

const syncsafe = (b: Uint8Array, o: number) => ((b[o] & 127) << 21) | ((b[o + 1] & 127) << 14) | ((b[o + 2] & 127) << 7) | (b[o + 3] & 127);

/** Undoes "unsynchronisation": FF 00 → FF. */
function unsync(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(b.length);
  let o = 0;
  for (let i = 0; i < b.length; i++) {
    out[o++] = b[i];
    if (b[i] === 0xff && b[i + 1] === 0) i++;
  }
  return out.subarray(0, o);
}

function id3Text(b: Uint8Array, enc: number): string {
  let s: string;
  if (enc === 1 || enc === 2) {
    let little = enc === 1;
    let body = b;
    if (b[0] === 0xff && b[1] === 0xfe) (little = true), (body = b.subarray(2));
    else if (b[0] === 0xfe && b[1] === 0xff) (little = false), (body = b.subarray(2));
    else if (enc === 2) little = false;
    s = decodeUtf16(body.subarray(0, body.length - (body.length % 2)), little);
    // Each value of a list may start with its own byte order mark.
    s = s.replace(/﻿|￾/g, '');
  } else if (enc === 3) s = new TextDecoder().decode(b);
  else s = decodeLatin1(b);
  return s.replace(/\0+$/, '');
}

/** Splits at the first terminator of the encoding (one zero byte, or two aligned for UTF-16). */
function splitTerm(b: Uint8Array, enc: number): [Uint8Array, Uint8Array] {
  if (enc === 1 || enc === 2) {
    for (let i = 0; i + 1 < b.length; i += 2) if (b[i] === 0 && b[i + 1] === 0) return [b.subarray(0, i), b.subarray(i + 2)];
    return [b, b.subarray(b.length)];
  }
  const i = b.indexOf(0);
  return i < 0 ? [b, b.subarray(b.length)] : [b.subarray(0, i), b.subarray(i + 1)];
}

/** One frame of an ID3v2 tag: where it is in the tag (header included) and what it says. */
export interface Id3Frame {
  id: string;
  start: number;
  end: number;
  /** Absent for frames that say nothing readable (empty, compressed or encrypted). */
  tag?: Tag;
}

export interface Id3Walk {
  version: number;
  /** Whole size of the tag, header (and footer) included. */
  size: number;
  frames: Id3Frame[];
  /**
   * Frames can be removed one by one: a v2.3 or v2.4 tag without whole-tag unsynchronisation or
   * an extended header. Otherwise the tag is kept or removed as a whole.
   */
  perFrame: boolean;
}

/** Reads the frames of an ID3v2 tag (the bytes start with `ID3`). */
export function walkId3v2(b: Uint8Array): Id3Walk | undefined {
  if (b.length < 10 || ascii(b, 0, 3) !== 'ID3') return undefined;
  const ver = b[3];
  const where = `ID3v2.${ver}`;
  const flags = b[5];
  const tagSize = syncsafe(b, 6);
  const size = 10 + tagSize + (ver === 4 && flags & 0x10 ? 10 : 0);
  const unsynced = !!(flags & 0x80) && ver < 4;
  const extended = !!(flags & 0x40);
  let body = b.subarray(10, 10 + tagSize);
  if (unsynced) body = unsync(body);
  let p = 0;
  if (extended) p = ver === 3 ? 4 + u32be(body, 0) : ver === 4 ? syncsafe(body, 0) : 0;
  const hdr = ver === 2 ? 6 : 10;
  const frames: Id3Frame[] = [];
  while (p + hdr <= body.length && frames.length < 2000) {
    const rawId = ascii(body, p, p + (ver === 2 ? 3 : 4));
    if (!/^[A-Z0-9]{3,4}$/.test(rawId)) break;
    let fsize = ver === 2 ? (body[p + 3] << 16) | (body[p + 4] << 8) | body[p + 5] : ver === 4 ? syncsafe(body, p + 4) : u32be(body, p + 4);
    // Some writers put plain sizes in v2.4 tags: use them when the syncsafe one leads nowhere.
    if (ver === 4 && fsize > 127) {
      const plain = u32be(body, p + 4);
      const next = (n: number) => /^([A-Z0-9]{4}|\0\0\0\0)$/.test(ascii(body, p + hdr + n, p + hdr + n + 4)) || p + hdr + n === body.length;
      if (!next(fsize) && next(plain)) fsize = plain;
    }
    const start = p;
    let data = body.subarray(p + hdr, p + hdr + fsize);
    p += hdr + fsize;
    const id = ver === 2 ? ID3_V22[rawId] ?? rawId : rawId;
    const frame: Id3Frame = { id, start: 10 + start, end: 10 + Math.min(p, body.length) };
    frames.push(frame);
    if (ver === 4) {
      const ff = body[start + 9];
      if (ff & 0x0c) continue; // compressed or encrypted frame
      if (ff & 0x02) data = unsync(data);
      if (ff & 0x01) data = data.subarray(4);
    } else if (ver === 3 && body[start + 9] & 0xc0) continue;
    if (data.length) frame.tag = describeFrame(id, data, ver, where);
  }
  return { version: ver, size, frames, perFrame: !unsynced && !extended && ver >= 3 };
}

function describeFrame(id: string, data: Uint8Array, ver: number, where: string): Tag | undefined {
  const kind = id3Kind(id);
  const enc = data[0];
  let tag: Tag | undefined;
  if (id === 'TXXX' || id === 'WXXX') {
    const [desc, rest] = splitTerm(data.subarray(1), enc);
    const value = id === 'WXXX' ? decodeLatin1(rest).replace(/\0+$/, '') : id3Text(rest, enc);
    tag = { key: `${id}:${id3Text(desc, enc)}`, value, kind, where };
  } else if (id[0] === 'T') {
    tag = { key: id, value: id3Text(data.subarray(1), enc).split('\0').filter(Boolean).join(' / '), kind, where };
  } else if (id === 'COMM' || id === 'USLT') {
    const [desc, text] = splitTerm(data.subarray(4), enc);
    const d = id3Text(desc, enc);
    tag = { key: d ? `${id}:${d}` : id, value: id3Text(text, enc), kind, where };
  } else if (id === 'APIC') {
    let rest = data.subarray(1);
    let mime: string;
    if (ver === 2) {
      mime = { JPG: 'image/jpeg', PNG: 'image/png' }[ascii(rest, 0, 3).toUpperCase()] ?? 'image/jpeg';
      rest = rest.subarray(3);
    } else {
      const [m, r] = splitTerm(rest, 0);
      mime = decodeLatin1(m) || 'image/jpeg';
      rest = r;
    }
    const [desc, pic] = splitTerm(rest.subarray(1), enc);
    tag = { key: id, value: id3Text(desc, enc), kind, where, picture: { mime: mime.includes('/') ? mime : `image/${mime}`, bytes: pic } };
  } else if (id === 'PRIV' || id === 'UFID' || id === 'POPM') {
    const [owner, rest] = splitTerm(data, 0);
    const printable = [...rest].every((c) => c >= 0x20 && c < 0x7f);
    const value = id === 'POPM' ? decodeLatin1(owner) : `${decodeLatin1(owner)}${rest.length ? (printable ? `: ${decodeLatin1(rest)}` : ` (${rest.length} B)`) : ''}`;
    tag = { key: id, value, kind, where };
  } else if (id === 'GEOB') {
    const [, r1] = splitTerm(data.subarray(1), 0);
    const [file, r2] = splitTerm(r1, enc);
    const [desc, obj] = splitTerm(r2, enc);
    tag = { key: id, value: [id3Text(file, enc), id3Text(desc, enc), `${obj.length} B`].filter(Boolean).join(' · '), kind, where };
  } else if (id[0] === 'W') {
    tag = { key: id, value: decodeLatin1(data).replace(/\0+$/, ''), kind, where };
  } else if (kind !== 'technical') {
    tag = { key: id, value: `${data.length} B`, kind, where };
  }
  return tag && (tag.value || tag.picture) ? tag : undefined;
}

/** Parses an ID3v2 tag (the bytes start with `ID3`). */
export function parseId3v2(b: Uint8Array): Tag[] {
  return (walkId3v2(b)?.frames ?? []).flatMap((f) => (f.tag ? [f.tag] : []));
}

export function parseId3v1(b: Uint8Array): Tag[] {
  if (b.length !== 128 || ascii(b, 0, 3) !== 'TAG') return [];
  const s = (from: number, to: number) => decodeLatin1(b.subarray(from, to)).replace(/[\0 ]+$/, '');
  const where = 'ID3v1';
  const comment = b[125] === 0 && b[126] !== 0 ? s(97, 125) : s(97, 127);
  return [
    { key: 'Title', value: s(3, 33), kind: 'description' as Kind, where },
    { key: 'Artist', value: s(33, 63), kind: 'author' as Kind, where },
    { key: 'Album', value: s(63, 93), kind: 'description' as Kind, where },
    { key: 'Year', value: s(93, 97), kind: 'dates' as Kind, where },
    { key: 'Comment', value: comment, kind: 'description' as Kind, where },
  ].filter((t) => t.value);
}

// ---------- Vorbis comments (FLAC, Ogg Vorbis, Opus) ----------

const VORBIS_KIND: Array<[RegExp, Kind]> = [
  [/^(TITLE|ALBUM|DESCRIPTION|COMMENT|GENRE|TRACKNUMBER|TRACKTOTAL|DISCNUMBER|DISCTOTAL|LYRICS|UNSYNCEDLYRICS|VERSION|PART|SUBTITLE|GROUPING)$/, 'description'],
  [/^(ARTIST|ALBUMARTIST|ALBUM ARTIST|PERFORMER|COMPOSER|LYRICIST|CONDUCTOR|ARRANGER|CONTACT|COPYRIGHT|ORGANIZATION|PUBLISHER|LABEL|ENCODED-?BY|ENCODEDBY|PRODUCER|ENGINEER|REMIXER|LICENSE)$/, 'author'],
  [/^(DATE|YEAR|ORIGINALDATE|ORIGINALYEAR|CREATION_TIME|RELEASEDATE|ENCODINGTIME)$/, 'dates'],
  [/^(ENCODER|ENCODER_OPTIONS|ENCODING|TOOL|SOFTWARE|ENCODERSETTINGS)$/, 'software'],
  [/^(LOCATION|GEO_LOCATION|GPS)$/, 'location'],
  [/^(METADATA_BLOCK_PICTURE|COVERART)$/, 'thumbnail'],
  [/^(REPLAYGAIN_.*|R128_.*|BPM|DURATION|WAVEFORMATEXTENSIBLE_CHANNEL_MASK)$/, 'technical'],
];

export function vorbisKind(key: string): Kind {
  const k = key.toUpperCase();
  for (const [re, kind] of VORBIS_KIND) if (re.test(k)) return kind;
  return 'other';
}

/** A FLAC PICTURE block (also used, base64-encoded, in Ogg comments). */
export function flacPicture(b: Uint8Array): Tag['picture'] | undefined {
  if (b.length < 32) return undefined;
  let p = 4;
  const mimeLen = u32be(b, p);
  const mime = decodeLatin1(b.subarray(p + 4, p + 4 + mimeLen));
  p += 4 + mimeLen;
  p += 4 + u32be(b, p) + 16;
  const len = u32be(b, p);
  return { mime, bytes: b.subarray(p + 4, p + 4 + len) };
}

export function base64(s: string): Uint8Array | undefined {
  try {
    const bin = atob(s.replace(/\s+/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return undefined;
  }
}

export function parseVorbisComment(b: Uint8Array, where: string): Tag[] {
  const tags: Tag[] = [];
  if (b.length < 8) return tags;
  const vendorLen = u32le(b, 0);
  const vendor = new TextDecoder().decode(b.subarray(4, 4 + vendorLen));
  if (vendor) tags.push({ key: 'Vendor', value: vendor, kind: 'software', where });
  let p = 4 + vendorLen;
  const n = p + 4 <= b.length ? u32le(b, p) : 0;
  p += 4;
  for (let i = 0; i < n && p + 4 <= b.length && i < 5000; i++) {
    const len = u32le(b, p);
    const text = new TextDecoder().decode(b.subarray(p + 4, Math.min(b.length, p + 4 + len)));
    p += 4 + len;
    const eq = text.indexOf('=');
    if (eq <= 0) continue;
    const key = text.slice(0, eq);
    const value = text.slice(eq + 1);
    const kind = vorbisKind(key);
    if (kind === 'thumbnail') {
      const raw = base64(value);
      const picture = raw && (key.toUpperCase() === 'COVERART' ? { mime: 'image/jpeg', bytes: raw } : flacPicture(raw));
      tags.push({ key, value: '', kind, where, picture });
    } else tags.push({ key, value, kind, where });
  }
  return tags;
}

export async function readFlacTags(src: Source, start: number): Promise<Tag[]> {
  const tags: Tag[] = [];
  let p = start + 4;
  for (let guard = 0; guard < 1000 && p + 4 <= src.size; guard++) {
    const h = await src.read(p, 4);
    const type = h[0] & 0x7f;
    const len = (h[1] << 16) | (h[2] << 8) | h[3];
    if (type === 4 && len <= MAX_TAG) tags.push(...parseVorbisComment(await src.read(p + 4, len), 'Vorbis'));
    else if (type === 6 && len <= MAX_TAG) {
      const picture = flacPicture(await src.read(p + 4, len));
      tags.push({ key: 'Picture', value: '', kind: 'thumbnail', where: 'FLAC', picture });
    } else if (type === 2) {
      const id = ascii(await src.read(p + 4, 4));
      tags.push({ key: 'Application', value: `${id} (${len} B)`, kind: 'hidden', where: 'FLAC' });
    }
    p += 4 + len;
    if (h[0] & 0x80) break;
  }
  return tags;
}

/** Ogg: the comments are the second packet of the first stream. */
export async function readOggTags(src: Source): Promise<Tag[]> {
  const packets: Uint8Array[] = [];
  let current: Uint8Array[] = [];
  let p = 0;
  let serial: number | undefined;
  let total = 0;
  while (packets.length < 2 && p + 27 <= src.size && total < MAX_TAG) {
    const h = await src.read(p, 27);
    if (ascii(h, 0, 4) !== 'OggS') break;
    const n = h[26];
    const table = await src.read(p + 27, n);
    const size = table.reduce((a, x) => a + x, 0);
    const data = await src.read(p + 27 + n, size);
    const s = u32le(h, 14);
    p += 27 + n + size;
    total += size;
    if (serial === undefined) serial = s;
    if (s !== serial) continue;
    let o = 0;
    for (const seg of table) {
      current.push(data.subarray(o, o + seg));
      o += seg;
      if (seg < 255) {
        const len = current.reduce((a, x) => a + x.length, 0);
        const packet = new Uint8Array(len);
        let q = 0;
        for (const c of current) packet.set(c, q), (q += c.length);
        packets.push(packet);
        current = [];
        if (packets.length === 2) break;
      }
    }
  }
  const c = packets[1];
  if (!c) return [];
  if (ascii(c, 0, 8) === 'OpusTags') return parseVorbisComment(c.subarray(8), 'Opus');
  if (c[0] === 3 && ascii(c, 1, 7) === 'vorbis') return parseVorbisComment(c.subarray(7), 'Vorbis');
  if (c[0] === 0x81 && ascii(c, 1, 7) === 'theora') return parseVorbisComment(c.subarray(7), 'Theora');
  if ((c[0] & 0x7f) === 4) return parseVorbisComment(c.subarray(4), 'Vorbis'); // FLAC in Ogg
  return parseVorbisComment(c, 'Speex');
}

// ---------- RIFF (WAV, AVI) and AIFF ----------

export const INFO: Record<string, [string, Kind]> = {
  INAM: ['Title', 'description'], IART: ['Artist', 'author'], ICMT: ['Comment', 'description'], ICRD: ['DateCreated', 'dates'],
  ISFT: ['Software', 'software'], ICOP: ['Copyright', 'author'], IENG: ['Engineer', 'author'], ITCH: ['Technician', 'author'],
  IKEY: ['Keywords', 'description'], ISBJ: ['Subject', 'description'], IPRD: ['Product', 'description'], IGNR: ['Genre', 'description'],
  ICMS: ['Commissioned', 'author'], ISRC: ['Source', 'other'], ISRF: ['SourceForm', 'other'], ITRK: ['Track', 'description'],
  IPRT: ['Part', 'description'], IARL: ['ArchivalLocation', 'other'], ILNG: ['Language', 'other'], IDIT: ['DateTimeOriginal', 'dates'],
  ICNT: ['Country', 'location'], ICAS: ['Cast', 'author'], IDIR: ['Director', 'author'], IPRO: ['Producer', 'author'], ISTD: ['Studio', 'author'],
  IWRI: ['WrittenBy', 'author'], ICNM: ['Cinematographer', 'author'], IEDT: ['EditedBy', 'author'], ISMP: ['SMPTE', 'technical'],
};

export function zText(b: Uint8Array): string {
  const end = b.indexOf(0);
  const s = b.subarray(0, end < 0 ? b.length : end);
  return (/[\x80-\xff]/.test(decodeLatin1(s)) && isUtf8(s) ? new TextDecoder().decode(s) : decodeLatin1(s)).trim();
}

function isUtf8(b: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
}

export function parseInfoList(b: Uint8Array, where: string): Tag[] {
  const tags: Tag[] = [];
  for (let p = 4; p + 8 <= b.length; ) {
    const id = ascii(b, p, p + 4);
    const len = u32le(b, p + 4);
    const value = zText(b.subarray(p + 8, p + 8 + len));
    const [key, kind] = INFO[id] ?? [id, 'other' as Kind];
    if (value) tags.push({ key, value, kind, where });
    p += 8 + len + (len & 1);
  }
  return tags;
}

function parseBext(b: Uint8Array): Tag[] {
  const where = 'bext';
  const s = (from: number, to: number) => zText(b.subarray(from, to));
  const tags: Tag[] = [
    { key: 'Description', value: s(0, 256), kind: 'description', where },
    { key: 'Originator', value: s(256, 288), kind: 'device', where },
    { key: 'OriginatorReference', value: s(288, 320), kind: 'other', where },
    { key: 'OriginationDate', value: `${s(320, 330)} ${s(330, 338)}`.trim(), kind: 'dates', where },
    { key: 'CodingHistory', value: b.length > 602 ? s(602, b.length) : '', kind: 'software', where },
  ];
  return tags.filter((t) => t.value);
}

export function parseIxml(b: Uint8Array): Tag[] {
  const text = new TextDecoder().decode(b);
  const tags: Tag[] = [];
  const kinds: Record<string, Kind> = {
    PROJECT: 'description', SCENE: 'description', TAKE: 'description', TAPE: 'description', NOTE: 'description', USER: 'author',
    LOCATION_NAME: 'location', LOCATION_GPS: 'location', LOCATION_ALTITUDE: 'location', FILE_UID: 'other',
  };
  const re = /<(PROJECT|SCENE|TAKE|TAPE|NOTE|USER|LOCATION_NAME|LOCATION_GPS|LOCATION_ALTITUDE|FILE_UID)>([^<]{1,2000})<\//g;
  for (let m = re.exec(text); m; m = re.exec(text)) if (m[2].trim()) tags.push({ key: m[1], value: m[2].trim(), kind: kinds[m[1]], where: 'iXML' });
  return tags;
}

export interface RiffResult {
  tags: Tag[];
  xmp: Uint8Array[];
}

/** WAV, AVI (little-endian chunks) and AIFF (big-endian). */
export async function readRiffTags(src: Source): Promise<RiffResult> {
  const head = await src.read(0, 12);
  const aiff = ascii(head, 0, 4) === 'FORM';
  const u32 = aiff ? u32be : u32le;
  const result: RiffResult = { tags: [], xmp: [] };
  const end = Math.min(src.size, 8 + u32(head, 4));
  for (let p = 12, guard = 0; p + 8 <= end && guard < 10_000; guard++) {
    const h = await src.read(p, 12);
    const id = ascii(h, 0, 4);
    const len = u32(h, 4);
    const small = len <= 4 * 1024 * 1024;
    if (!aiff && id === 'LIST' && ascii(h, 8, 12) === 'INFO' && small) result.tags.push(...parseInfoList(await src.read(p + 8, len), 'LIST INFO'));
    else if (!aiff && id === 'LIST' && ascii(h, 8, 12) === 'hdrl' && small) {
      // AVI: the recording date sits inside the header list.
      const list = await src.read(p + 8, len);
      const at = list.findIndex((_, i) => ascii(list, i, i + 4) === 'IDIT');
      if (at > 0) result.tags.push({ key: 'DateTimeOriginal', value: zText(list.subarray(at + 8, at + 8 + u16le(list, at + 4))), kind: 'dates', where: 'AVI' });
    } else if (id === 'bext' && small) result.tags.push(...parseBext(await src.read(p + 8, len)));
    else if (id === 'iXML' && small) result.tags.push(...parseIxml(await src.read(p + 8, len)));
    else if (id === '_PMX' && small) result.xmp.push(await src.read(p + 8, len));
    else if ((id === 'id3 ' || id === 'ID3 ') && len <= MAX_TAG) result.tags.push(...parseId3v2(await src.read(p + 8, len)));
    else if (aiff && (id === 'NAME' || id === 'AUTH' || id === '(c) ' || id === 'ANNO') && small) {
      const kind: Kind = id === 'NAME' || id === 'ANNO' ? 'description' : 'author';
      const value = zText(await src.read(p + 8, len));
      if (value) result.tags.push({ key: { NAME: 'Name', AUTH: 'Author', '(c) ': 'Copyright', ANNO: 'Annotation' }[id]!, value, kind, where: 'AIFF' });
    } else if (aiff && id === 'APPL' && small) result.tags.push({ key: 'Application', value: `${ascii(h, 8, 12)} (${len} B)`, kind: 'hidden', where: 'AIFF' });
    if (len === 0xffffffff) break;
    p += 8 + len + (len & 1);
  }
  return result;
}

