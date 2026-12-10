// Minimal CBOR (RFC 8949) decoder, enough to read C2PA manifests.

export interface CborTag {
  tag: number;
  value: CborValue;
}

export type CborValue =
  | number
  | string
  | boolean
  | null
  | undefined
  | Uint8Array
  | CborValue[]
  | Map<CborValue, CborValue>
  | CborTag;

const MAX_DEPTH = 64;
const MAX_ITEMS = 200_000;

export function decodeCbor(b: Uint8Array, onString?: (s: string) => void): CborValue {
  let pos = 0;
  let items = 0;
  const dec = new TextDecoder('utf-8');

  const need = (n: number) => {
    if (pos + n > b.length) throw new Error('CBOR: unexpected end');
  };

  const readLength = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) {
      need(1);
      return b[pos++];
    }
    if (info === 25) {
      need(2);
      const v = (b[pos] << 8) | b[pos + 1];
      pos += 2;
      return v;
    }
    if (info === 26) {
      need(4);
      const v = ((b[pos] << 24) | (b[pos + 1] << 16) | (b[pos + 2] << 8) | b[pos + 3]) >>> 0;
      pos += 4;
      return v;
    }
    if (info === 27) {
      need(8);
      let v = 0;
      for (let i = 0; i < 8; i++) v = v * 256 + b[pos + i];
      pos += 8;
      return v;
    }
    if (info === 31) return -1; // indefinite
    throw new Error('CBOR: bad length');
  };

  const half = (h: number): number => {
    const s = h & 0x8000 ? -1 : 1;
    const e = (h >> 10) & 0x1f;
    const f = h & 0x3ff;
    if (e === 0) return s * 2 ** -14 * (f / 1024);
    if (e === 31) return f ? NaN : s * Infinity;
    return s * 2 ** (e - 15) * (1 + f / 1024);
  };

  const item = (depth: number): CborValue => {
    if (depth > MAX_DEPTH || ++items > MAX_ITEMS) throw new Error('CBOR: too complex');
    need(1);
    const ib = b[pos++];
    const major = ib >> 5;
    const info = ib & 0x1f;
    switch (major) {
      case 0:
        return readLength(info);
      case 1:
        return -1 - readLength(info);
      case 2:
      case 3: {
        const len = readLength(info);
        let bytes: Uint8Array;
        if (len < 0) {
          const chunks: Uint8Array[] = [];
          while (true) {
            need(1);
            if (b[pos] === 0xff) {
              pos++;
              break;
            }
            const c = item(depth + 1);
            if (c instanceof Uint8Array) chunks.push(c);
            else if (typeof c === 'string') chunks.push(new TextEncoder().encode(c));
          }
          let total = 0;
          for (const c of chunks) total += c.length;
          bytes = new Uint8Array(total);
          let o = 0;
          for (const c of chunks) {
            bytes.set(c, o);
            o += c.length;
          }
        } else {
          need(len);
          bytes = b.subarray(pos, pos + len);
          pos += len;
        }
        if (major === 2) return bytes;
        const s = dec.decode(bytes);
        onString?.(s);
        return s;
      }
      case 4: {
        const len = readLength(info);
        const arr: CborValue[] = [];
        if (len < 0) {
          while (true) {
            need(1);
            if (b[pos] === 0xff) {
              pos++;
              break;
            }
            arr.push(item(depth + 1));
          }
        } else for (let i = 0; i < len; i++) arr.push(item(depth + 1));
        return arr;
      }
      case 5: {
        const len = readLength(info);
        const map = new Map<CborValue, CborValue>();
        if (len < 0) {
          while (true) {
            need(1);
            if (b[pos] === 0xff) {
              pos++;
              break;
            }
            const k = item(depth + 1);
            map.set(k, item(depth + 1));
          }
        } else
          for (let i = 0; i < len; i++) {
            const k = item(depth + 1);
            map.set(k, item(depth + 1));
          }
        return map;
      }
      case 6: {
        const tag = readLength(info);
        return { tag, value: item(depth + 1) };
      }
      default: {
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        if (info === 24) {
          need(1);
          pos++;
          return undefined;
        }
        if (info === 25) {
          need(2);
          const v = half((b[pos] << 8) | b[pos + 1]);
          pos += 2;
          return v;
        }
        if (info === 26) {
          need(4);
          const v = new DataView(b.buffer, b.byteOffset + pos, 4).getFloat32(0);
          pos += 4;
          return v;
        }
        if (info === 27) {
          need(8);
          const v = new DataView(b.buffer, b.byteOffset + pos, 8).getFloat64(0);
          pos += 8;
          return v;
        }
        if (info < 20) return undefined;
        throw new Error('CBOR: bad simple value');
      }
    }
  };

  return item(0);
}

export function isMap(v: CborValue): v is Map<CborValue, CborValue> {
  return v instanceof Map;
}

export function get(v: CborValue, key: CborValue): CborValue {
  return v instanceof Map ? v.get(key) : undefined;
}

export function str(v: CborValue): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export function untag(v: CborValue): CborValue {
  while (v && typeof v === 'object' && !(v instanceof Uint8Array) && !(v instanceof Map) && !Array.isArray(v) && 'tag' in v) {
    v = v.value;
  }
  return v;
}
