// Small helpers for reading and writing binary data.

const utf8Decoder = new TextDecoder('utf-8');
const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const latin1Decoder = new TextDecoder('latin1');
const utf16le = new TextDecoder('utf-16le');
const utf16be = new TextDecoder('utf-16be');
export const utf8Encoder = new TextEncoder();

export function ascii(b: Uint8Array, start = 0, end = b.length): string {
  let s = '';
  const stop = Math.min(end, b.length);
  for (let i = start; i < stop; i++) s += String.fromCharCode(b[i]);
  return s;
}

/** True if `b` contains the ASCII string `prefix` at offset `at`. */
export function hasAscii(b: Uint8Array, prefix: string, at = 0): boolean {
  if (at < 0 || at + prefix.length > b.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (b[at + i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

export function u16be(b: Uint8Array, o: number): number {
  return (b[o] << 8) | b[o + 1];
}
export function u16le(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
export function u32be(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
export function u32le(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
export function u16(b: Uint8Array, o: number, little: boolean): number {
  return little ? u16le(b, o) : u16be(b, o);
}
export function u32(b: Uint8Array, o: number, little: boolean): number {
  return little ? u32le(b, o) : u32be(b, o);
}

export function putU16(b: Uint8Array, o: number, v: number, little: boolean): void {
  if (little) {
    b[o] = v & 0xff;
    b[o + 1] = (v >>> 8) & 0xff;
  } else {
    b[o] = (v >>> 8) & 0xff;
    b[o + 1] = v & 0xff;
  }
}
export function putU32(b: Uint8Array, o: number, v: number, little: boolean): void {
  if (little) {
    b[o] = v & 0xff;
    b[o + 1] = (v >>> 8) & 0xff;
    b[o + 2] = (v >>> 16) & 0xff;
    b[o + 3] = (v >>> 24) & 0xff;
  } else {
    b[o] = (v >>> 24) & 0xff;
    b[o + 1] = (v >>> 16) & 0xff;
    b[o + 2] = (v >>> 8) & 0xff;
    b[o + 3] = v & 0xff;
  }
}

export function u32beBytes(v: number): Uint8Array {
  const b = new Uint8Array(4);
  putU32(b, 0, v, false);
  return b;
}
export function u32leBytes(v: number): Uint8Array {
  const b = new Uint8Array(4);
  putU32(b, 0, v, true);
  return b;
}

export function asciiBytes(s: string): Uint8Array {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  if (needle.length === 0) return from;
  const first = needle[0];
  const last = hay.length - needle.length;
  outer: for (let i = from; i <= last; i++) {
    if (hay[i] !== first) continue;
    for (let j = 1; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

export function isValidUtf8(b: Uint8Array): boolean {
  try {
    utf8Strict.decode(b);
    return true;
  } catch {
    return false;
  }
}

export function decodeUtf8(b: Uint8Array): string {
  return utf8Decoder.decode(b);
}

export function decodeLatin1(b: Uint8Array): string {
  return latin1Decoder.decode(b);
}

/** Decodes text whose encoding is unknown: UTF-8 when valid, Latin-1 otherwise. */
export function decodeText(b: Uint8Array): string {
  return isValidUtf8(b) ? utf8Decoder.decode(b) : latin1Decoder.decode(b);
}

export function decodeUtf16(b: Uint8Array, little: boolean): string {
  return (little ? utf16le : utf16be).decode(b);
}

/** Removes trailing NUL characters and surrounding whitespace. */
export function cleanString(s: string): string {
  return s.replace(/\u0000+$/g, '').replace(/\u0000/g, ' ').trim();
}

/** Share of characters that are printable (letters, digits, punctuation, whitespace). */
export function printableRatio(s: string): number {
  if (!s.length) return 1;
  let ok = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x20 && c !== 0x7f && c < 0xfffd) || c === 0x09 || c === 0x0a || c === 0x0d) ok++;
  }
  return ok / s.length;
}

/** Growable byte buffer used by the writers. */
export class ByteWriter {
  private parts: Uint8Array[] = [];
  length = 0;
  push(b: Uint8Array): void {
    this.parts.push(b);
    this.length += b.length;
  }
  pushAscii(s: string): void {
    this.push(asciiBytes(s));
  }
  toBytes(): Uint8Array {
    return concat(this.parts);
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
