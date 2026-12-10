// EXIF (TIFF structure): parsing, description and rebuilding without the removed tags.

import { ascii, cleanString, decodeText, decodeUtf16, hasAscii, printableRatio, putU16, putU32, u16, u32 } from './bytes';
import { detectAiTool, detectGenerationText } from './ai';
import {
  OFFSET_TAGS,
  TAG_EXIF_IFD,
  TAG_GPS_IFD,
  TAG_INTEROP_IFD,
  TAG_MAKERNOTE,
  TAG_ORIENTATION,
  TAG_THUMB_LENGTH,
  TAG_THUMB_OFFSET,
  tagInfo,
  type IfdName,
} from './exif-tags';
import { findSecrets } from './secrets';
import type { Field, Group, NoteCode } from './types';

export type { IfdName };

const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];

export interface ExifEntry {
  tag: number;
  type: number;
  count: number;
  raw: Uint8Array;
}

export interface ParsedExif {
  little: boolean;
  ifds: Partial<Record<IfdName, ExifEntry[]>>;
  thumbnail?: Uint8Array;
  thumbnailIsTiff: boolean;
  /** Problems found while reading (the readable part is still used). */
  damaged: boolean;
}

/** Strips the `Exif\0\0` header some writers put before the TIFF data. */
export function stripExifHeader(b: Uint8Array): Uint8Array {
  if (hasAscii(b, 'Exif') && b[4] === 0 && (b[5] === 0 || b[5] === 0xff)) return b.subarray(6);
  return b;
}

export function parseExif(input: Uint8Array): ParsedExif {
  const b = stripExifHeader(input);
  if (b.length < 8) throw new Error('EXIF too short');
  let little: boolean;
  if (b[0] === 0x49 && b[1] === 0x49) little = true;
  else if (b[0] === 0x4d && b[1] === 0x4d) little = false;
  else throw new Error('Bad TIFF byte order');
  if (u16(b, 2, little) !== 42) throw new Error('Bad TIFF magic');

  const result: ParsedExif = { little, ifds: {}, thumbnailIsTiff: false, damaged: false };
  const visited = new Set<number>();

  const readIfd = (offset: number): { entries: ExifEntry[]; next: number } | undefined => {
    if (offset < 8 || offset + 2 > b.length || visited.has(offset)) return undefined;
    visited.add(offset);
    const count = u16(b, offset, little);
    if (count === 0 || count > 2000 || offset + 2 + count * 12 > b.length) {
      if (count !== 0) result.damaged = true;
      return { entries: [], next: 0 };
    }
    const entries: ExifEntry[] = [];
    for (let i = 0; i < count; i++) {
      const eo = offset + 2 + i * 12;
      const tag = u16(b, eo, little);
      const type = u16(b, eo + 2, little);
      const n = u32(b, eo + 4, little);
      const size = (TYPE_SIZE[type] ?? 0) * n;
      if (!TYPE_SIZE[type] || n > 0x4000000) {
        result.damaged = true;
        continue;
      }
      let raw: Uint8Array;
      if (size <= 4) raw = b.slice(eo + 8, eo + 8 + size);
      else {
        const vo = u32(b, eo + 8, little);
        if (vo + size > b.length) {
          result.damaged = true;
          continue;
        }
        raw = b.slice(vo, vo + size);
      }
      entries.push({ tag, type, count: n, raw });
    }
    const nextPos = offset + 2 + count * 12;
    const next = nextPos + 4 <= b.length ? u32(b, nextPos, little) : 0;
    return { entries, next };
  };

  const pointer = (entries: ExifEntry[], tag: number): number | undefined => {
    const e = entries.find((x) => x.tag === tag);
    if (!e || e.raw.length < 4) return undefined;
    return u32(e.raw, 0, little);
  };

  const ifd0 = readIfd(u32(b, 4, little));
  if (!ifd0) throw new Error('No IFD0');
  result.ifds.ifd0 = ifd0.entries;

  const exifOff = pointer(ifd0.entries, TAG_EXIF_IFD);
  if (exifOff !== undefined) {
    const exif = readIfd(exifOff);
    if (exif) {
      result.ifds.exif = exif.entries;
      const interopOff = pointer(exif.entries, TAG_INTEROP_IFD);
      if (interopOff !== undefined) {
        const interop = readIfd(interopOff);
        if (interop) result.ifds.interop = interop.entries;
      }
    } else result.damaged = true;
  }
  const gpsOff = pointer(ifd0.entries, TAG_GPS_IFD);
  if (gpsOff !== undefined) {
    const gps = readIfd(gpsOff);
    if (gps) result.ifds.gps = gps.entries;
    else result.damaged = true;
  }
  if (ifd0.next) {
    const ifd1 = readIfd(ifd0.next);
    if (ifd1 && ifd1.entries.length) {
      result.ifds.ifd1 = ifd1.entries;
      const tOff = pointer(ifd1.entries, TAG_THUMB_OFFSET);
      const tLen = pointer(ifd1.entries, TAG_THUMB_LENGTH);
      if (tOff !== undefined && tLen !== undefined && tLen > 0 && tOff + tLen <= b.length) {
        result.thumbnail = b.slice(tOff, tOff + tLen);
      } else if (ifd1.entries.some((e) => e.tag === 0x0111)) {
        result.thumbnailIsTiff = true;
      }
    }
  }
  return result;
}

// ---------- value formatting ----------

function numbers(e: ExifEntry, little: boolean): number[] {
  const out: number[] = [];
  const n = Math.min(e.count, 64);
  const r = e.raw;
  for (let i = 0; i < n; i++) {
    switch (e.type) {
      case 1:
      case 7:
        out.push(r[i]);
        break;
      case 6:
        out.push((r[i] << 24) >> 24);
        break;
      case 3:
        out.push(u16(r, i * 2, little));
        break;
      case 8:
        out.push((u16(r, i * 2, little) << 16) >> 16);
        break;
      case 4:
      case 13:
        out.push(u32(r, i * 4, little));
        break;
      case 9:
        out.push(u32(r, i * 4, little) | 0);
        break;
      case 5: {
        const d = u32(r, i * 8 + 4, little);
        out.push(d ? u32(r, i * 8, little) / d : 0);
        break;
      }
      case 10: {
        const d = u32(r, i * 8 + 4, little) | 0;
        out.push(d ? (u32(r, i * 8, little) | 0) / d : 0);
        break;
      }
      case 11:
        out.push(new DataView(r.buffer, r.byteOffset + i * 4, 4).getFloat32(0, little));
        break;
      case 12:
        out.push(new DataView(r.buffer, r.byteOffset + i * 8, 8).getFloat64(0, little));
        break;
    }
  }
  return out;
}

function round(n: number, digits = 4): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(digits)));
}

/** Decodes an EXIF "comment" value (UserComment, GPSProcessingMethod…) with its 8-byte charset prefix. */
function decodeComment(raw: Uint8Array, little: boolean): string {
  if (raw.length < 8) return cleanString(decodeText(raw));
  const code = ascii(raw, 0, 8);
  const body = raw.subarray(8);
  if (code.startsWith('UNICODE')) {
    if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) return cleanString(decodeUtf16(body.subarray(2), true));
    if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) return cleanString(decodeUtf16(body.subarray(2), false));
    const be = cleanString(decodeUtf16(body, false));
    const le = cleanString(decodeUtf16(body, true));
    const asciiShare = (s: string) => (s.match(/[\x20-\x7e]/g)?.length ?? 0) / Math.max(1, s.length);
    const pick = asciiShare(be) >= asciiShare(le) ? be : le;
    return pick || (little ? le : be);
  }
  if (code.startsWith('JIS')) {
    try {
      return cleanString(new TextDecoder('shift_jis').decode(body));
    } catch {
      return cleanString(decodeText(body));
    }
  }
  return cleanString(decodeText(code.startsWith('ASCII') || code === '\0\0\0\0\0\0\0\0' ? body : raw));
}

function dms(values: number[], ref: string | undefined): string {
  if (values.length < 3) return values.map((v) => round(v, 6)).join(', ');
  const [d, m, s] = values;
  const dec = d + m / 60 + s / 3600;
  const sign = ref === 'S' || ref === 'W' ? -1 : 1;
  return `${Math.floor(d)}° ${Math.floor(m)}′ ${round(s, 2)}″ ${ref ?? ''} (${round(dec * sign, 6)})`.replace('  ', ' ');
}

export function formatEntry(ifd: IfdName, e: ExifEntry, little: boolean, all?: ExifEntry[]): string {
  const [name] = tagInfo(ifd, e.tag);
  if (e.type === 2) return cleanString(decodeText(e.raw));
  if (name.startsWith('XP') && (e.type === 1 || e.type === 7)) return cleanString(decodeUtf16(e.raw, true));
  if (e.tag === 0x9286 || (ifd === 'gps' && (e.tag === 0x1b || e.tag === 0x1c))) return decodeComment(e.raw, little);
  if (e.type === 7) {
    if (e.raw.length === 4 && /^\d{4}$/.test(ascii(e.raw))) return ascii(e.raw);
    if (e.tag === TAG_MAKERNOTE || e.raw.length > 16) {
      const text = decodeText(e.raw);
      if (e.tag !== TAG_MAKERNOTE && printableRatio(text) > 0.95) return cleanString(text);
      return ''; // binary: the UI shows the size
    }
  }
  const nums = numbers(e, little);
  if (ifd === 'gps' && (e.tag === 0x02 || e.tag === 0x04) && all) {
    const refEntry = all.find((x) => x.tag === e.tag - 1);
    const ref = refEntry ? cleanString(ascii(refEntry.raw)) : undefined;
    return dms(nums, ref);
  }
  if (ifd === 'gps' && e.tag === 0x07 && nums.length === 3) {
    return nums.map((v) => String(Math.floor(v)).padStart(2, '0')).join(':') + ' UTC';
  }
  if (e.tag === 0x829a && nums[0] > 0 && nums[0] < 1) return `1/${Math.round(1 / nums[0])} s`;
  const text = nums.map((v) => round(v)).join(', ');
  return e.count > 64 ? `${text}, … ×${e.count}` : text;
}

/** Decimal GPS coordinates, if the GPS IFD has them. */
export function gpsCoordinates(p: ParsedExif): { lat: number; lon: number } | undefined {
  const gps = p.ifds.gps;
  if (!gps) return undefined;
  const get = (tag: number) => gps.find((e) => e.tag === tag);
  const lat = get(0x02);
  const lon = get(0x04);
  if (!lat || !lon || lat.type !== 5 || lon.type !== 5) return undefined;
  const conv = (e: ExifEntry, refTag: number) => {
    const [d = 0, m = 0, s = 0] = numbers(e, p.little);
    const ref = get(refTag);
    const r = ref ? cleanString(ascii(ref.raw)) : '';
    return (d + m / 60 + s / 3600) * (r === 'S' || r === 'W' ? -1 : 1);
  };
  const out = { lat: conv(lat, 0x01), lon: conv(lon, 0x03) };
  if (!Number.isFinite(out.lat) || !Number.isFinite(out.lon) || (out.lat === 0 && out.lon === 0)) return undefined;
  return out;
}

export function orientation(p: ParsedExif): number {
  const e = p.ifds.ifd0?.find((x) => x.tag === TAG_ORIENTATION);
  return e && e.type === 3 ? u16(e.raw, 0, p.little) : 1;
}

const TEXT_TAGS = new Set([0x010e, 0x010d, 0x9286, 0x9c9b, 0x9c9c, 0x9c9d, 0x9c9e, 0x9c9f, 0x013b, 0x8298, 0xa436, 0x02bc]);
const SOFTWARE_TAGS = new Set([0x0131, 0x000b, 0xa43a, 0xa43b, 0xa43c, 0x013c]);

export function fieldId(prefix: string, ifd: IfdName, tag: number): string {
  return `${prefix}:${ifd}:${tag.toString(16)}`;
}
export function thumbnailFieldId(prefix: string): string {
  return `${prefix}:ifd1`;
}

/** Turns parsed EXIF into fields. */
export function exifFields(p: ParsedExif, prefix: string, group: Group = 'EXIF', where?: string): Field[] {
  const fields: Field[] = [];
  const order: IfdName[] = ['ifd0', 'exif', 'gps', 'interop'];
  for (const ifd of order) {
    const entries = p.ifds[ifd];
    if (!entries) continue;
    for (const e of entries) {
      if (e.tag === TAG_EXIF_IFD || e.tag === TAG_GPS_IFD || e.tag === TAG_INTEROP_IFD) continue;
      if (OFFSET_TAGS.has(e.tag)) continue;
      const [name, baseKind] = tagInfo(ifd, e.tag);
      const value = formatEntry(ifd, e, p.little, entries);
      let kind = baseKind;
      const field: Field = {
        id: fieldId(prefix, ifd, e.tag),
        kind,
        group,
        key: name,
        value,
        where: ifd === 'gps' ? 'GPS' : ifd === 'interop' ? 'Interop' : where,
        secrets: [],
      };
      if (!value) field.size = e.raw.length;
      if (TEXT_TAGS.has(e.tag) || e.type === 2) {
        field.secrets = findSecrets(value);
        const gen = TEXT_TAGS.has(e.tag) ? detectGenerationText(name, value) : undefined;
        if (gen) {
          kind = 'ai-params';
          field.ai = gen;
        }
      }
      if (SOFTWARE_TAGS.has(e.tag)) {
        const tool = detectAiTool(value);
        if (tool) field.ai = { source: 'software', tool };
      }
      field.kind = kind;
      fields.push(field);
    }
  }
  if (p.ifds.ifd1) {
    fields.push({
      id: thumbnailFieldId(prefix),
      kind: 'thumbnail',
      group,
      key: 'Thumbnail',
      value: p.thumbnail ? 'JPEG' : p.thumbnailIsTiff ? 'TIFF' : '',
      where: 'IFD1',
      secrets: [],
      size: p.thumbnail?.length,
      preview: p.thumbnail && p.thumbnail[0] === 0xff && p.thumbnail[1] === 0xd8 ? { mime: 'image/jpeg', bytes: p.thumbnail } : undefined,
    });
  }
  return fields;
}

// ---------- rebuilding ----------

interface OutEntry {
  tag: number;
  type: number;
  count: number;
  raw?: Uint8Array;
  ptr?: 'exif' | 'gps' | 'interop' | 'thumb';
}

function ifdSize(entries: OutEntry[]): number {
  let size = 2 + entries.length * 12 + 4;
  for (const e of entries) {
    const len = e.raw ? e.raw.length : 4;
    if (len > 4) size += len + (len & 1);
  }
  return size;
}

function writeIfd(
  buf: Uint8Array,
  off: number,
  entries: OutEntry[],
  little: boolean,
  next: number,
  ptrs: Record<string, number>,
): void {
  putU16(buf, off, entries.length, little);
  let dataOff = off + 2 + entries.length * 12 + 4;
  entries.forEach((e, i) => {
    const eo = off + 2 + i * 12;
    putU16(buf, eo, e.tag, little);
    putU16(buf, eo + 2, e.type, little);
    putU32(buf, eo + 4, e.count, little);
    if (e.ptr) {
      putU32(buf, eo + 8, ptrs[e.ptr] ?? 0, little);
      return;
    }
    const raw = e.raw ?? new Uint8Array(0);
    if (raw.length <= 4) buf.set(raw, eo + 8);
    else {
      putU32(buf, eo + 8, dataOff, little);
      buf.set(raw, dataOff);
      dataOff += raw.length + (raw.length & 1);
    }
  });
  putU32(buf, off + 2 + entries.length * 12, next, little);
}

/**
 * Builds a new TIFF block with only the entries for which `keep` returns true.
 * Returns null when nothing is left.
 */
export function buildExif(
  p: ParsedExif,
  keep: (ifd: IfdName, tag: number) => boolean,
  keepThumbnail: boolean,
  notes: Set<NoteCode>,
): Uint8Array | null {
  const pick = (ifd: IfdName): OutEntry[] => {
    const src = p.ifds[ifd] ?? [];
    const out: OutEntry[] = [];
    for (const e of src) {
      if (OFFSET_TAGS.has(e.tag)) continue;
      if (!keep(ifd, e.tag)) continue;
      if (e.tag === TAG_MAKERNOTE) {
        // Maker notes often hold internal offsets that break when moved.
        notes.add('makernote-dropped');
        continue;
      }
      out.push({ tag: e.tag, type: e.type, count: e.count, raw: e.raw });
    }
    return out;
  };

  const interop = pick('interop');
  const exif = pick('exif');
  if (interop.length) exif.push({ tag: TAG_INTEROP_IFD, type: 4, count: 1, ptr: 'interop' });
  const gps = pick('gps');
  const ifd0 = pick('ifd0');
  if (exif.length) ifd0.push({ tag: TAG_EXIF_IFD, type: 4, count: 1, ptr: 'exif' });
  if (gps.length) ifd0.push({ tag: TAG_GPS_IFD, type: 4, count: 1, ptr: 'gps' });

  let ifd1: OutEntry[] = [];
  let thumb: Uint8Array | undefined;
  if (keepThumbnail && p.ifds.ifd1) {
    if (p.thumbnail) {
      thumb = p.thumbnail;
      ifd1 = p.ifds.ifd1
        .filter((e) => !OFFSET_TAGS.has(e.tag))
        .map((e) => ({ tag: e.tag, type: e.type, count: e.count, raw: e.raw }));
      ifd1.push({ tag: TAG_THUMB_OFFSET, type: 4, count: 1, ptr: 'thumb' });
      const len = new Uint8Array(4);
      putU32(len, 0, thumb.length, p.little);
      ifd1.push({ tag: TAG_THUMB_LENGTH, type: 4, count: 1, raw: len });
    } else if (p.thumbnailIsTiff) {
      notes.add('tiff-thumbnail-dropped');
    }
  }

  if (!ifd0.length && !ifd1.length) return null;

  for (const list of [ifd0, exif, interop, gps, ifd1]) list.sort((a, b) => a.tag - b.tag);

  const offsets: Record<string, number> = {};
  let pos = 8;
  offsets.ifd0 = pos;
  pos += ifdSize(ifd0);
  if (exif.length) {
    offsets.exif = pos;
    pos += ifdSize(exif);
  }
  if (interop.length) {
    offsets.interop = pos;
    pos += ifdSize(interop);
  }
  if (gps.length) {
    offsets.gps = pos;
    pos += ifdSize(gps);
  }
  if (ifd1.length) {
    offsets.ifd1 = pos;
    pos += ifdSize(ifd1);
  }
  if (thumb) {
    offsets.thumb = pos;
    pos += thumb.length;
  }

  const buf = new Uint8Array(pos);
  const little = p.little;
  buf[0] = buf[1] = little ? 0x49 : 0x4d;
  putU16(buf, 2, 42, little);
  putU32(buf, 4, 8, little);
  writeIfd(buf, offsets.ifd0, ifd0, little, ifd1.length ? offsets.ifd1 : 0, offsets);
  if (exif.length) writeIfd(buf, offsets.exif, exif, little, 0, offsets);
  if (interop.length) writeIfd(buf, offsets.interop, interop, little, 0, offsets);
  if (gps.length) writeIfd(buf, offsets.gps, gps, little, 0, offsets);
  if (ifd1.length) writeIfd(buf, offsets.ifd1, ifd1, little, 0, offsets);
  if (thumb) buf.set(thumb, offsets.thumb);
  return buf;
}

/** Applies field decisions to parsed EXIF. Returns `undefined` if nothing changes, `null` to drop the block. */
export function rewriteExif(
  p: ParsedExif,
  prefix: string,
  removed: (fieldId: string) => boolean,
  notes: Set<NoteCode>,
): Uint8Array | null | undefined {
  const order: IfdName[] = ['ifd0', 'exif', 'gps', 'interop'];
  let changed = false;
  for (const ifd of order) {
    for (const e of p.ifds[ifd] ?? []) {
      if (removed(fieldId(prefix, ifd, e.tag))) changed = true;
    }
  }
  const dropThumb = !!p.ifds.ifd1 && removed(thumbnailFieldId(prefix));
  if (!changed && !dropThumb) return undefined;
  return buildExif(p, (ifd, tag) => !removed(fieldId(prefix, ifd, tag)), !dropThumb, notes);
}
