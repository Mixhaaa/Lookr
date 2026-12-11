// Properties that must hold for every test image and preset, plus damaged-file robustness.

import { describe, expect, it } from 'vitest';
import { analyze, clean, CorruptFileError, PRESETS, UnsupportedFormatError, verify, type Kind } from '../src/core';
import { analyzeBytes, FIXTURE_NAMES, load, rng } from './helpers';

const PRESET_IDS = Object.keys(PRESETS) as Array<keyof typeof PRESETS>;

/** Kinds that may remain after each preset, or the one kind that must be gone. */
const ALLOWED_AFTER: Record<keyof typeof PRESETS, Kind[] | { gone: Kind }> = {
  privacy: ['technical', 'ai-label', 'c2pa'],
  location: { gone: 'location' },
  prompt: { gone: 'ai-params' },
  everything: ['technical'],
};

describe.each(FIXTURE_NAMES)('%s', (name) => {
  const bytes = load(name);

  it.each(PRESET_IDS)('%s: image unchanged, nothing removed is left, cleaning again changes nothing', async (preset) => {
    const before = await analyzeBytes(bytes);
    const options = PRESETS[preset];
    const first = clean(before, options);
    expect(first.bytes.length).toBe(first.size);
    const after = await analyzeBytes(first.bytes);

    expect(verify(before, after)).toEqual({ imageIdentical: true, orientationKept: true });
    const allowed = ALLOWED_AFTER[preset];
    const left = after.fields.map((f) => f.kind);
    if (Array.isArray(allowed)) expect(left.filter((k) => !allowed.includes(k))).toEqual([]);
    else expect(left).not.toContain(allowed.gone);
    expect(after.fields.flatMap((f) => f.secrets).filter((s) => s.severity !== 'low')).toEqual([]);

    // Idempotent: the cleaned file has nothing more to remove with the same preset.
    expect(clean(after, options).changed).toBe(false);
  });

  it('cleaning does not change the analysis it starts from', async () => {
    const a = await analyzeBytes(bytes);
    const copy = a.bytes.slice();
    const runs = [...PRESET_IDS, ...PRESET_IDS].map((p) => clean(a, PRESETS[p]).bytes);
    expect(a.bytes).toEqual(copy);
    for (let i = 0; i < PRESET_IDS.length; i++) expect(runs[i + PRESET_IDS.length]).toEqual(runs[i]);
  });

  it('survives truncated and corrupted copies', async () => {
    const random = rng(name.length * 7919);
    const variants: Uint8Array[] = [];
    for (const cut of [0.05, 0.2, 0.5, 0.8, 0.95]) variants.push(bytes.slice(0, Math.floor(bytes.length * cut)));
    for (let n = 0; n < 60; n++) {
      const v = bytes.slice();
      // Corrupt a few bytes, mostly near the start where the metadata is.
      const count = 1 + Math.floor(random() * 8);
      for (let k = 0; k < count; k++) {
        const pos = Math.floor((random() < 0.7 ? random() * Math.min(v.length, 40_000) : random() * v.length));
        v[pos] = Math.floor(random() * 256);
      }
      variants.push(v);
    }
    for (const v of variants) {
      let a;
      try {
        a = await analyzeBytes(v);
      } catch (e) {
        expect(e instanceof CorruptFileError || e instanceof UnsupportedFormatError, String(e)).toBe(true);
        continue;
      }
      for (const preset of PRESET_IDS) {
        const r = clean(a, PRESETS[preset]);
        expect(r.bytes.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('formats', () => {
  it('rejects files it does not handle, naming the format', () => {
    const tiff = new Uint8Array([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 0, 0]);
    expect(() => analyze(tiff)).toThrow(UnsupportedFormatError);
    try {
      analyze(tiff);
    } catch (e) {
      expect((e as UnsupportedFormatError).detected).toBe('tiff');
    }
    expect(() => analyze(new Uint8Array([1, 2, 3]))).toThrow(UnsupportedFormatError);
  });

  it('calls a PDF with no document in it damaged', () => {
    const pdf = new TextEncoder().encode('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n');
    expect(() => analyze(pdf)).toThrow(CorruptFileError);
  });
});
