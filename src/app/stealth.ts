// NovelAI-style "stealth" metadata: generation data hidden in the least significant bits of
// the pixels, read column by column. It survives metadata cleaning, so Lookr only warns about it.

import { gunzipSync, strFromU8 } from 'fflate';
import { findSecrets, type SecretMatch } from '../core';

export interface StealthInfo {
  mode: 'alpha' | 'rgb';
  compressed: boolean;
  text: string;
  secrets: SecretMatch[];
}

const SIGNATURES: Record<string, [StealthInfo['mode'], boolean]> = {
  stealth_pnginfo: ['alpha', false],
  stealth_pngcomp: ['alpha', true],
  stealth_rgbinfo: ['rgb', false],
  stealth_rgbcomp: ['rgb', true],
};
const SIG_BITS = 15 * 8;
const MAX_BYTES = 4 * 1024 * 1024;

/**
 * Reads hidden data from RGBA pixels (as returned by `getImageData`).
 * Returns undefined when there is no stealth signature.
 */
export function readStealth(rgba: ArrayLike<number>, width: number, height: number): StealthInfo | undefined {
  const pixels = width * height;
  if (pixels < SIG_BITS || rgba.length < pixels * 4) return undefined;
  // Bit n of each stream, walking the image column by column.
  const alphaBit = (n: number) => rgba[(((n % height) * width + Math.floor(n / height)) << 2) + 3] & 1;
  const rgbBit = (n: number) => {
    const p = Math.floor(n / 3);
    return rgba[(((p % height) * width + Math.floor(p / height)) << 2) + (n % 3)] & 1;
  };
  const streams: Array<[StealthInfo['mode'], (n: number) => number, number]> = [
    ['alpha', alphaBit, pixels],
    ['rgb', rgbBit, pixels * 3],
  ];
  for (const [mode, bit, total] of streams) {
    const sig = readBytes(bit, 0, SIG_BITS / 8);
    const found = SIGNATURES[String.fromCharCode(...sig)];
    if (!found || found[0] !== mode) continue;
    let length = 0;
    for (let i = 0; i < 32; i++) length = length * 2 + bit(SIG_BITS + i);
    const start = SIG_BITS + 32;
    const bytes = Math.min(Math.floor(length / 8), Math.floor((total - start) / 8), MAX_BYTES);
    if (bytes <= 0) continue;
    const data = readBytes(bit, start, bytes);
    let text: string;
    try {
      text = found[1] ? strFromU8(gunzipSync(data)) : strFromU8(data);
    } catch {
      continue;
    }
    return { mode, compressed: found[1], text, secrets: findSecrets(text) };
  }
  return undefined;
}

function readBytes(bit: (n: number) => number, start: number, count: number): Uint8Array {
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bit(start + i * 8 + j);
    out[i] = v;
  }
  return out;
}

/** Decodes the image in the browser and looks for stealth data. Only for PNG, the format NovelAI uses. */
export async function detectStealth(bytes: Uint8Array, type: string): Promise<StealthInfo | undefined> {
  if (type !== 'image/png' || typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') return undefined;
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
    const { width, height } = bitmap;
    if (width * height > 40_000_000) return undefined;
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    ctx.drawImage(bitmap, 0, 0);
    return readStealth(ctx.getImageData(0, 0, width, height).data, width, height);
  } catch {
    return undefined;
  } finally {
    bitmap?.close();
  }
}
