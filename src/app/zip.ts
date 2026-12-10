// A ZIP of the clean files, made in the browser. Nothing is compressed (photos and videos already
// are) and nothing is copied: the archive is a Blob that points at the clean files, so a batch of
// large videos does not need memory for them. Files of 4 GB or more use ZIP64.

import { crc32 } from '../core';

export interface ZipFile {
  name: string;
  blob: Blob;
}

const MAX32 = 0xffffffff;
const CHUNK = 4 * 1024 * 1024;

/** Every entry has the same date (1 Jan 1980, the first a ZIP can hold): it says nothing about you. */
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

async function blobCrc(blob: Blob): Promise<number> {
  let crc = 0;
  for (let at = 0; at < blob.size; at += CHUNK) crc = crc32(new Uint8Array(await blob.slice(at, at + CHUNK).arrayBuffer()), crc);
  return crc;
}

/** A name that is safe inside a ZIP and unique in it: `foto.jpg`, `foto (2).jpg`… */
export function uniqueName(name: string, used: Set<string>): string {
  const safe = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_') || 'file';
  let out = safe;
  const dot = safe.lastIndexOf('.');
  for (let n = 2; used.has(out.toLowerCase()); n++) out = dot > 0 ? `${safe.slice(0, dot)} (${n})${safe.slice(dot)}` : `${safe} (${n})`;
  used.add(out.toLowerCase());
  return out;
}

class Writer {
  private b: Uint8Array;
  private v: DataView;
  private o = 0;
  constructor(size: number) {
    this.b = new Uint8Array(size);
    this.v = new DataView(this.b.buffer);
  }
  u16(x: number): this {
    this.v.setUint16(this.o, x, true);
    this.o += 2;
    return this;
  }
  u32(x: number): this {
    this.v.setUint32(this.o, x >>> 0, true);
    this.o += 4;
    return this;
  }
  u64(x: number): this {
    this.v.setUint32(this.o, x % 0x100000000, true);
    this.v.setUint32(this.o + 4, Math.floor(x / 0x100000000), true);
    this.o += 8;
    return this;
  }
  bytes(x: Uint8Array): this {
    this.b.set(x, this.o);
    this.o += x.length;
    return this;
  }
  done(): Uint8Array<ArrayBuffer> {
    return this.b as Uint8Array<ArrayBuffer>;
  }
}

export async function zipBlobs(files: ZipFile[]): Promise<Blob> {
  const parts: BlobPart[] = [];
  const central: Uint8Array<ArrayBuffer>[] = [];
  const used = new Set<string>();
  const enc = new TextEncoder();
  let offset = 0;

  for (const f of files) {
    const name = enc.encode(uniqueName(f.name, used));
    const size = f.blob.size;
    const crc = await blobCrc(f.blob);
    const big = size >= MAX32;
    const far = offset >= MAX32;
    // Local header: with ZIP64 both sizes go in the extra field.
    const local = new Writer(30 + name.length + (big ? 20 : 0))
      .u32(0x04034b50)
      .u16(big ? 45 : 10)
      .u16(0x0800) // names in UTF-8
      .u16(0) // stored
      .u16(DOS_TIME)
      .u16(DOS_DATE)
      .u32(crc)
      .u32(big ? MAX32 : size)
      .u32(big ? MAX32 : size)
      .u16(name.length)
      .u16(big ? 20 : 0)
      .bytes(name);
    if (big) local.u16(1).u16(16).u64(size).u64(size);
    parts.push(local.done(), f.blob);

    const extra = (big ? 16 : 0) + (far ? 8 : 0);
    const entry = new Writer(46 + name.length + (extra ? 4 + extra : 0))
      .u32(0x02014b50)
      .u16(45)
      .u16(big || far ? 45 : 10)
      .u16(0x0800)
      .u16(0)
      .u16(DOS_TIME)
      .u16(DOS_DATE)
      .u32(crc)
      .u32(big ? MAX32 : size)
      .u32(big ? MAX32 : size)
      .u16(name.length)
      .u16(extra ? 4 + extra : 0)
      .u16(0) // comment
      .u16(0) // disk
      .u16(0) // internal attributes
      .u32(0) // external attributes
      .u32(far ? MAX32 : offset)
      .bytes(name);
    if (extra) {
      entry.u16(1).u16(extra);
      if (big) entry.u64(size).u64(size);
      if (far) entry.u64(offset);
    }
    central.push(entry.done());
    offset += local.done().length + size;
  }

  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const cdStart = offset;
  parts.push(...central);
  const zip64 = files.length >= 0xffff || cdStart >= MAX32 || cdSize >= MAX32;
  if (zip64) {
    parts.push(
      new Writer(56)
        .u32(0x06064b50)
        .u64(44)
        .u16(45)
        .u16(45)
        .u32(0)
        .u32(0)
        .u64(files.length)
        .u64(files.length)
        .u64(cdSize)
        .u64(cdStart)
        .done(),
      new Writer(20).u32(0x07064b50).u32(0).u64(cdStart + cdSize).u32(1).done(),
    );
  }
  parts.push(
    new Writer(22)
      .u32(0x06054b50)
      .u16(0)
      .u16(0)
      .u16(zip64 ? 0xffff : files.length)
      .u16(zip64 ? 0xffff : files.length)
      .u32(zip64 ? MAX32 : cdSize)
      .u32(zip64 ? MAX32 : cdStart)
      .u16(0)
      .done(),
  );
  return new Blob(parts, { type: 'application/zip' });
}
