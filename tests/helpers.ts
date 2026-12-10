import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeFile, bytesSource, type Analysis, type Field, type Kind } from '../src/core';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'generated');

export const FIXTURE_NAMES = readdirSync(FIXTURES).filter((n) => /\.(jpe?g|png|webp|gif|svgz?|heic|avif|mp4|mov)$/i.test(n)).sort();

/** Fixtures Pillow can open, for the independent checks. */
export const PILLOW_NAMES = FIXTURE_NAMES.filter((n) => /\.(jpe?g|png|webp|gif)$/i.test(n));

/** HEIF/AVIF images and videos, checked with ffmpeg, Pillow and libheif. */
export const MEDIA_NAMES = FIXTURE_NAMES.filter((n) => /\.(heic|avif|mp4|mov)$/i.test(n));

/** Analyzes any fixture, videos included (they are read the way the app reads them). */
export function analyzeBytes(bytes: Uint8Array, keepBytes = true): Promise<Analysis> {
  return analyzeFile(bytesSource(bytes), { keepBytes });
}

export function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES, name)));
}

export function field(a: Analysis, key: string): Field | undefined {
  return a.fields.find((f) => f.key === key);
}

export function kinds(a: Analysis): Set<Kind> {
  return new Set(a.fields.map((f) => f.kind));
}

export function containsAscii(bytes: Uint8Array, text: string): boolean {
  const needle = new TextEncoder().encode(text);
  outer: for (let i = 0; i + needle.length <= bytes.length; i++) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/** Deterministic pseudo-random numbers (mulberry32), so fuzz failures can be reproduced. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
