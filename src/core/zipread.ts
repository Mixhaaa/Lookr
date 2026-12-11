// ZIP archives, read without loading them whole: the central directory, then only the entries needed.
// Office (docx, xlsx, pptx), OpenDocument and EPUB files are ZIP archives too.

import { inflateSync, unzlibSync } from 'fflate';
import { decodeLatin1, decodeUtf8, isValidUtf8, u16le, u32le } from './bytes';
import type { Source } from './source';

/**
 * Decompresses at most `limit` bytes: a few kilobytes can expand to gigabytes. Returns undefined
 * for data that is not DEFLATE.
 */
export function inflateBounded(data: Uint8Array, limit: number, opts: { zlib?: boolean; expected?: number } = {}): Uint8Array | undefined {
  let size = Math.max(1024, Math.min(limit, opts.expected ?? data.length * 4));
  for (;;) {
    let out: Uint8Array;
    try {
      out = (opts.zlib ? unzlibSync : inflateSync)(data, { out: new Uint8Array(size) });
    } catch {
      return undefined;
    }
    if (out.length < size || size >= limit) return out;
    size = Math.min(limit, size * 4);
  }
}

export interface ZipEntry {
  name: string;
  /** 0 = stored, 8 = DEFLATE; others cannot be read here. */
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
  encrypted: boolean;
  /** Modification time as written in the archive (local time of whoever made it). */
  modified?: string;
  comment: string;
  /** The entry as written in the central directory, for rewriting the archive. */
  raw: {
    name: Uint8Array;
    comment: Uint8Array;
    extra: Uint8Array;
    flags: number;
    crc: number;
    madeBy: number;
    time: number;
    date: number;
    internal: number;
    external: number;
  };
}

export interface ZipArchive {
  entries: ZipEntry[];
  comment: string;
  /** Raw bytes of the archive comment. */
  commentRaw: Uint8Array;
  /** Where the central directory starts, and where the end record (with its comment) ends. */
  cdOffset: number;
  end: number;
  /** Reads an entry, at most `limit` bytes of it. */
  read(entry: ZipEntry, limit: number): Promise<Uint8Array | undefined>;
}

const u64le = (b: Uint8Array, o: number) => u32le(b, o) + u32le(b, o + 4) * 2 ** 32;

function decodeName(b: Uint8Array, utf8Flag: boolean): string {
  return utf8Flag || isValidUtf8(b) ? decodeUtf8(b) : decodeLatin1(b);
}

function dosTime(date: number, time: number): string | undefined {
  if (!date) return undefined;
  const y = 1980 + (date >> 9);
  const mo = (date >> 5) & 15;
  const d = date & 31;
  if (mo < 1 || mo > 12 || d < 1) return undefined;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${y}-${p(mo)}-${p(d)} ${p(time >> 11)}:${p((time >> 5) & 63)}`;
}

/** Opens a ZIP archive, or returns undefined when its directory cannot be read. */
export async function openZip(src: Source): Promise<ZipArchive | undefined> {
  const tailLen = Math.min(src.size, 65_557);
  const tail = await src.read(src.size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 5 && tail[i + 3] === 6) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return undefined;
  let count = u16le(tail, eocd + 10);
  let cdSize = u32le(tail, eocd + 12);
  let cdOffset = u32le(tail, eocd + 16);
  const commentLen = u16le(tail, eocd + 20);
  const commentRaw = tail.slice(eocd + 22, eocd + 22 + commentLen);
  const comment = decodeName(commentRaw, false);
  const end = src.size - tailLen + Math.min(tail.length, eocd + 22 + commentLen);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // ZIP64: the real values are in another record, found through a locator just before.
    const loc = eocd - 20;
    if (loc >= 0 && u32le(tail, loc) === 0x07064b50) {
      const at = u64le(tail, loc + 8);
      const rec = await src.read(at, 56);
      if (rec.length === 56 && u32le(rec, 0) === 0x06064b50) {
        count = u64le(rec, 32);
        cdSize = u64le(rec, 40);
        cdOffset = u64le(rec, 48);
      }
    }
  }
  if (cdOffset + cdSize > src.size || cdSize > 64 * 1024 * 1024) return undefined;
  const cd = await src.read(cdOffset, cdSize);
  const entries: ZipEntry[] = [];
  let p = 0;
  while (p + 46 <= cd.length && u32le(cd, p) === 0x02014b50 && entries.length < Math.max(count, 1) * 2 && entries.length < 200_000) {
    const flags = u16le(cd, p + 8);
    const n = u16le(cd, p + 28);
    const m = u16le(cd, p + 30);
    const k = u16le(cd, p + 32);
    let compressedSize = u32le(cd, p + 20);
    let size = u32le(cd, p + 24);
    let offset = u32le(cd, p + 42);
    const extra = cd.subarray(p + 46 + n, p + 46 + n + m);
    for (let e = 0; e + 4 <= extra.length; ) {
      const id = u16le(extra, e);
      const len = u16le(extra, e + 2);
      if (id === 1) {
        let q = e + 4;
        if (size === 0xffffffff && q + 8 <= e + 4 + len) (size = u64le(extra, q)), (q += 8);
        if (compressedSize === 0xffffffff && q + 8 <= e + 4 + len) (compressedSize = u64le(extra, q)), (q += 8);
        if (offset === 0xffffffff && q + 8 <= e + 4 + len) offset = u64le(extra, q);
      }
      e += 4 + len;
    }
    const nameRaw = cd.slice(p + 46, p + 46 + n);
    const commentRaw = cd.slice(p + 46 + n + m, p + 46 + n + m + k);
    entries.push({
      name: decodeName(nameRaw, (flags & 0x800) !== 0),
      method: u16le(cd, p + 10),
      compressedSize,
      size,
      offset,
      encrypted: (flags & 1) !== 0,
      modified: dosTime(u16le(cd, p + 14), u16le(cd, p + 12)),
      comment: decodeName(commentRaw, (flags & 0x800) !== 0),
      raw: {
        name: nameRaw,
        comment: commentRaw,
        extra: extra.slice(),
        flags,
        crc: u32le(cd, p + 16),
        madeBy: u16le(cd, p + 4),
        time: u16le(cd, p + 12),
        date: u16le(cd, p + 14),
        internal: u16le(cd, p + 36),
        external: u32le(cd, p + 38),
      },
    });
    p += 46 + n + m + k;
  }
  if (!entries.length && count) return undefined;

  const read = async (entry: ZipEntry, limit: number): Promise<Uint8Array | undefined> => {
    if (entry.encrypted || (entry.method !== 0 && entry.method !== 8)) return undefined;
    const head = await src.read(entry.offset, 30);
    if (head.length < 30 || u32le(head, 0) !== 0x04034b50) return undefined;
    const start = entry.offset + 30 + u16le(head, 26) + u16le(head, 28);
    if (entry.method === 0) return src.read(start, Math.min(entry.size, limit));
    // Compressed data is at most ~1032 times smaller than the output: no need to read more.
    const want = Math.min(entry.compressedSize, Math.ceil(limit / 2) + 65_536);
    const data = await src.read(start, want);
    return inflateBounded(data, limit, { expected: Math.min(entry.size, limit) });
  };

  return { entries, comment, commentRaw, cdOffset, end, read };
}
