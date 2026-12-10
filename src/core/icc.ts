// Reads the description of an ICC color profile (for display only).

import { ascii, decodeLatin1, u32be } from './bytes';

export function iccDescription(p: Uint8Array): string | undefined {
  if (p.length < 132) return undefined;
  const count = u32be(p, 128);
  for (let i = 0; i < Math.min(count, 100); i++) {
    const e = 132 + i * 12;
    if (e + 12 > p.length) break;
    if (ascii(p, e, e + 4) !== 'desc') continue;
    const off = u32be(p, e + 4);
    const size = u32be(p, e + 8);
    if (off + size > p.length || size < 12) return undefined;
    const type = ascii(p, off, off + 4);
    if (type === 'desc') {
      const n = u32be(p, off + 8);
      return decodeLatin1(p.subarray(off + 12, off + 12 + Math.max(0, n - 1))).trim() || undefined;
    }
    if (type === 'mluc') {
      const records = u32be(p, off + 8);
      if (!records) return undefined;
      const len = u32be(p, off + 16 + 4);
      const start = u32be(p, off + 16 + 8);
      const s = off + start;
      if (s + len > p.length) return undefined;
      return new TextDecoder('utf-16be').decode(p.subarray(s, s + len)).replace(/\u0000/g, '').trim() || undefined;
    }
    return undefined;
  }
  return undefined;
}
