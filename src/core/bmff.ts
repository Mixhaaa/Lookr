// ISO base media file format (MP4, MOV, 3GP, HEIF, AVIF): reading boxes.
// Every offset here is absolute (from the start of the file). A `Region` holds the bytes of a
// part of the file, so that a long video never has to be read whole.

import { ascii } from './bytes';

/** XMP in a top-level `uuid` box (XMP specification, part 3). */
export const UUID_XMP = 'be7acfcb97a942e89c71999491e3afac';
/** C2PA manifest store in a top-level `uuid` box (C2PA specification, BMFF embedding). */
export const UUID_C2PA = 'd8fec3d61b0e483c92975828877ec481';

export interface Box {
  type: string;
  start: number;
  end: number;
  /** Where the payload starts (after size, type, 64-bit size and uuid). */
  body: number;
  /** Lowercase hex, for `uuid` boxes. */
  uuid?: string;
  /** The size field is 0: the box runs to the end of the file. */
  open?: boolean;
}

export class Region {
  constructor(
    readonly base: number,
    readonly bytes: Uint8Array,
  ) {}

  get end(): number {
    return this.base + this.bytes.length;
  }

  has(start: number, end: number): boolean {
    return start >= this.base && end <= this.end && start <= end;
  }

  sub(start: number, end: number): Uint8Array {
    return this.bytes.subarray(start - this.base, end - this.base);
  }

  u8(o: number): number {
    return this.bytes[o - this.base];
  }

  u16(o: number): number {
    const i = o - this.base;
    return (this.bytes[i] << 8) | this.bytes[i + 1];
  }

  u32(o: number): number {
    const b = this.bytes;
    const i = o - this.base;
    return ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
  }

  u64(o: number): number {
    return this.u32(o) * 0x100000000 + this.u32(o + 4);
  }

  /** Unsigned big-endian number of `n` bytes (0, 2, 4 or 8). */
  uint(o: number, n: number): number {
    if (n === 0) return 0;
    if (n === 2) return this.u16(o);
    if (n === 4) return this.u32(o);
    if (n === 8) return this.u64(o);
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + this.u8(o + i);
    return v;
  }

  fourcc(o: number): string {
    return ascii(this.bytes, o - this.base, o - this.base + 4);
  }

  /** Null-terminated UTF-8 string starting at `o`; returns the text and the offset after the terminator. */
  cstring(o: number, end: number): { text: string; next: number } {
    let e = o;
    while (e < end && this.u8(e) !== 0) e++;
    const text = new TextDecoder('utf-8').decode(this.sub(o, e));
    return { text, next: Math.min(end, e + 1) };
  }
}

/** Reads one box header at `at`. `limit` is the end of the enclosing box (or of the file). */
export function boxAt(r: Region, at: number, limit: number): Box | undefined {
  if (at + 8 > limit || !r.has(at, at + 8)) return undefined;
  let size = r.u32(at);
  const type = r.fourcc(at + 4);
  let header = 8;
  let open = false;
  if (size === 1) {
    if (at + 16 > limit || !r.has(at, at + 16)) return undefined;
    size = r.u64(at + 8);
    header = 16;
  } else if (size === 0) {
    size = limit - at;
    open = true;
  }
  if (size < header || at + size > limit) return undefined;
  let uuid: string | undefined;
  if (type === 'uuid') {
    if (header + 16 > size || !r.has(at, at + header + 16)) return undefined;
    uuid = hex(r.sub(at + header, at + header + 16));
    header += 16;
  }
  return { type, start: at, end: at + size, body: at + header, uuid, open: open || undefined };
}

export interface BoxList {
  boxes: Box[];
  /** False when the range did not end exactly at a box boundary. */
  ok: boolean;
}

/** The boxes in [start, end), all inside the region. */
export function boxesIn(r: Region, start: number, end: number): BoxList {
  const boxes: Box[] = [];
  let o = start;
  while (o < end) {
    // QuickTime ends some atom lists with a 32-bit zero.
    if (end - o === 4 && r.has(o, o + 4) && r.u32(o) === 0) return { boxes, ok: true };
    const b = boxAt(r, o, end);
    if (!b) return { boxes, ok: false };
    boxes.push(b);
    o = b.end;
  }
  return { boxes, ok: true };
}

export function hex(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += x.toString(16).padStart(2, '0');
  return s;
}

/** Characters that make a four-character code look like a real box type. */
export function plausibleType(t: string): boolean {
  return /^[\x20-\x7e\xa9]{4}$/.test(t);
}

/** Seconds between 1904-01-01 (QuickTime and MP4 epoch) and 1970-01-01. */
const EPOCH_1904 = 2082844800;

export function macTime(seconds: number): string | undefined {
  if (!seconds) return undefined;
  const ms = (seconds - EPOCH_1904) * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1971 || d.getUTCFullYear() > 2200) return undefined;
  return d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
}

/** A box made of a header and a payload. */
export function makeBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  out.set(payload, 8);
  return out;
}

export function uuidBytes(uuid: string): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(uuid.substr(i * 2, 2), 16);
  return out;
}

/** ISO 6709 position ("+40.4168-003.7038+650.000/") to decimal degrees. */
export function iso6709(s: string): { lat: number; lon: number } | undefined {
  const m = /^\s*([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)/.exec(s);
  if (!m) return undefined;
  const conv = (v: string, degDigits: number): number => {
    // ±DD.DDD, ±DDMM.MMM or ±DDMMSS.SSS
    const sign = v[0] === '-' ? -1 : 1;
    const [int, frac = ''] = v.slice(1).split('.');
    const f = frac ? Number(`0.${frac}`) : 0;
    if (int.length <= degDigits) return sign * (Number(int) + f);
    if (int.length <= degDigits + 2) return sign * (Number(int.slice(0, degDigits)) + (Number(int.slice(degDigits)) + f) / 60);
    return sign * (Number(int.slice(0, degDigits)) + Number(int.slice(degDigits, degDigits + 2)) / 60 + (Number(int.slice(degDigits + 2)) + f) / 3600);
  };
  const lat = conv(m[1], 2);
  const lon = conv(m[2], 3);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return undefined;
  return { lat, lon };
}
