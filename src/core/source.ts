// Where the engine reads a file from, and how a cleaned file is described.
// Images are read whole. Videos can be many gigabytes: only the boxes around the media data
// are read, and the cleaned file is described as pieces of the original plus new bytes.

export interface Source {
  readonly size: number;
  read(offset: number, length: number): Promise<Uint8Array>;
}

export function bytesSource(b: Uint8Array): Source {
  return { size: b.length, read: async (o, n) => b.subarray(o, Math.min(b.length, o + n)) };
}

export function blobSource(blob: Blob): Source {
  return {
    size: blob.size,
    read: async (o, n) => new Uint8Array(await blob.slice(o, Math.min(blob.size, o + n)).arrayBuffer()),
  };
}

/** A piece of the cleaned file: new bytes, or a range [from, to) of the original file. */
export type OutputPart = Uint8Array | { from: number; to: number };

/** A cleaned file built from the original by replacing some ranges (same length) and maybe appending. */
export interface Patched {
  parts: OutputPart[];
  size: number;
}

export interface Patch {
  at: number;
  data?: Uint8Array;
  /** Number of zero bytes to write (instead of `data`). */
  zeros?: number;
}

export function patchLength(p: Patch): number {
  return p.data ? p.data.length : p.zeros ?? 0;
}

const ZERO = new Uint8Array(1 << 20);

/** Builds the output from patches over a file of `size` bytes. Patches must not overlap. */
export function applyPatches(size: number, patches: Patch[], opts: { truncate?: number; append?: Uint8Array } = {}): Patched {
  const end = opts.truncate ?? size;
  const list = patches.filter((p) => patchLength(p) > 0 && p.at < end).sort((a, b) => a.at - b.at);
  const parts: OutputPart[] = [];
  let pos = 0;
  for (const p of list) {
    if (p.at < pos) throw new Error('Overlapping patches');
    if (p.at > pos) parts.push({ from: pos, to: p.at });
    const len = Math.min(patchLength(p), end - p.at);
    if (p.data) parts.push(p.data.subarray(0, len));
    else for (let left = len; left > 0; left -= ZERO.length) parts.push(ZERO.subarray(0, Math.min(left, ZERO.length)));
    pos = p.at + len;
  }
  if (pos < end) parts.push({ from: pos, to: end });
  if (opts.append) parts.push(opts.append);
  return { parts, size: end + (opts.append?.length ?? 0) };
}

/** The whole output in memory (for files that are in memory anyway, and for tests). */
export function materialize(out: Patched, original: Uint8Array): Uint8Array {
  const b = new Uint8Array(out.size);
  let o = 0;
  for (const p of out.parts) {
    if (p instanceof Uint8Array) {
      b.set(p, o);
      o += p.length;
    } else {
      b.set(original.subarray(p.from, p.to), o);
      o += p.to - p.from;
    }
  }
  return b;
}

/** A Blob of the output: ranges are slices of the original file, so nothing big is copied. */
export function outputBlob(out: Patched, original: Blob, type: string): Blob {
  const pieces = out.parts.map((p) => (p instanceof Uint8Array ? (p as Uint8Array<ArrayBuffer>) : original.slice(p.from, p.to)));
  return new Blob(pieces, { type });
}
