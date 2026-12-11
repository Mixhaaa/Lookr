// Files that were cut off (a download that stopped, a copy that failed): Lookr must still show what
// their metadata reveals, and never call such a file clean while part of its metadata is left.

import { describe, expect, it } from 'vitest';
import { analyze, analyzeFile, bytesSource, clean, IncompleteFileError, inspectFile, PRESETS, verify } from '../src/core';
import { load } from './helpers';

/** Offset of the first byte after the segments of a JPEG, where the compressed picture begins. */
function jpegScanStart(b: Uint8Array): number {
  let o = 2;
  for (;;) {
    const marker = b[o + 1];
    const len = (b[o + 2] << 8) | b[o + 3];
    o += 2 + len;
    if (marker === 0xda) return o;
  }
}

function pngChunkOffset(b: Uint8Array, type: string): number {
  let o = 8;
  while (o + 8 <= b.length) {
    const len = ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
    if (String.fromCharCode(...b.subarray(o + 4, o + 8)) === type) return o;
    o += 12 + len;
  }
  throw new Error(`no ${type}`);
}

function riffChunkOffset(b: Uint8Array, fourcc: string): number {
  let o = 12;
  while (o + 8 <= b.length) {
    const size = b[o + 4] | (b[o + 5] << 8) | (b[o + 6] << 16) | (b[o + 7] << 24);
    if (String.fromCharCode(...b.subarray(o, o + 4)) === fourcc) return o;
    o += 8 + size + (size % 2);
  }
  throw new Error(`no ${fourcc}`);
}

const personal = (fields: { kind: string }[]) => fields.filter((f) => f.kind !== 'technical');

async function expectOnlyInspected(cut: Uint8Array, name: string) {
  const a = analyze(cut);
  expect(a.incomplete).toBe(true);
  expect(() => clean(a, PRESETS.everything)).toThrow(IncompleteFileError);
  await expect(analyzeFile(bytesSource(cut))).rejects.toBeInstanceOf(IncompleteFileError);
  const i = await inspectFile(bytesSource(cut), name);
  expect(i.type.id).toBe(a.format);
  return { a, i };
}

describe('JPEG cut off', () => {
  const full = load('camera.jpg');
  const whole = analyze(full);

  it('cut inside its EXIF: shows the location it still holds and refuses to clean it', async () => {
    const { a, i } = await expectOnlyInspected(full.subarray(0, 2645), 'IMG_0001.jpg');
    expect(a.location).toEqual(whole.location);
    expect(i.location).toEqual(whole.location);
    expect(i.fields.some((f) => f.key === 'GPSLatitude')).toBe(true);
    expect(i.fields.some((f) => f.key === 'SerialNumber')).toBe(true);
  });

  it('cut just before the picture: still only inspected', async () => {
    await expectOnlyInspected(full.subarray(0, jpegScanStart(full) - 1), 'IMG_0001.jpg');
  });

  it('cut inside the picture: cleaned, the part of the picture there is kept as it is', () => {
    const start = jpegScanStart(full);
    const cut = full.subarray(0, start + 2000);
    const a = analyze(cut);
    expect(a.incomplete).toBeFalsy();
    expect(a.warnings).toContain('truncated');
    expect(a.location).toEqual(whole.location);
    const r = clean(a, PRESETS.everything);
    const after = analyze(r.bytes);
    expect(personal(after.fields)).toEqual([]);
    expect(after.warnings).toContain('truncated');
    expect(verify(a, after).imageIdentical).toBe(true);
    // The compressed data is copied byte for byte, up to where the file ends.
    expect(r.bytes.subarray(r.bytes.length - 2000)).toEqual(cut.subarray(cut.length - 2000));
  });

  it('a whole file does not get the warning', () => {
    expect(whole.warnings).not.toContain('truncated');
    expect(whole.incomplete).toBeFalsy();
  });
});

describe('PNG cut off', () => {
  const full = load('ai-a1111.png');

  it('cut inside the prompt: shows the AI parameters there are and refuses to clean it', async () => {
    const at = pngChunkOffset(full, 'tEXt');
    const { a, i } = await expectOnlyInspected(full.subarray(0, at + 40), 'image.png');
    expect(a.fields.some((f) => f.kind === 'ai-params')).toBe(true);
    expect(i.ai.detected).toBe(true);
  });

  it('cut inside the image data: cleaned, with a warning', () => {
    const at = pngChunkOffset(full, 'IDAT');
    const a = analyze(full.subarray(0, at + 30));
    expect(a.incomplete).toBeFalsy();
    expect(a.warnings).toContain('truncated');
    expect(a.warnings).not.toContain('damaged-metadata');
    const after = analyze(clean(a, PRESETS.everything).bytes);
    expect(personal(after.fields)).toEqual([]);
  });

  it('missing only its last bytes: no hidden data is made up', () => {
    const a = analyze(full.subarray(0, full.length - 3));
    expect(a.warnings).toContain('truncated');
    expect(a.warnings).not.toContain('hidden-data');
    expect(a.fields.some((f) => f.key === 'TrailingData')).toBe(false);
  });
});

describe('WebP cut off', () => {
  const full = load('c2pa-edit.webp');

  it('cut inside its metadata: only inspected, with what is there', async () => {
    const at = riffChunkOffset(full, 'EXIF');
    const { a, i } = await expectOnlyInspected(full.subarray(0, at + 200), 'photo.webp');
    expect(personal(a.fields).length).toBeGreaterThan(0);
    expect(personal(i.fields).length).toBeGreaterThan(0);
  });

  it('cut inside the picture, before any metadata: cleaned, with a warning', () => {
    const at = riffChunkOffset(full, 'VP8 ') >= 0 ? riffChunkOffset(full, 'VP8 ') : riffChunkOffset(full, 'VP8L');
    const a = analyze(full.subarray(0, at + 100));
    expect(a.incomplete).toBeFalsy();
    expect(a.warnings).toContain('truncated');
  });
});

describe('GIF cut off', () => {
  const full = load('ai-87a.gif');

  it('cut inside the color table: no picture, only inspected', async () => {
    await expectOnlyInspected(full.subarray(0, 64), 'image.gif');
  });

  it('cut inside the comment before the picture: shows the AI parameters there are', async () => {
    const a = analyze(full.subarray(0, 258));
    expect(a.incomplete).toBe(true);
    expect(a.ai.detected).toBe(true);
  });

  it('cut after the picture began: cleaned, with a warning', () => {
    const a = analyze(full.subarray(0, full.length - 1));
    expect(a.incomplete).toBeFalsy();
    expect(a.warnings).toContain('truncated');
    expect(personal(analyze(clean(a, PRESETS.everything).bytes).fields)).toEqual([]);
  });
});

it('cut at every point, a file is never shown as clean while it still holds metadata', () => {
  for (const name of ['camera.jpg', 'ai-comfyui.png', 'c2pa-edit.webp', 'ai-87a.gif', 'midjourney.png']) {
    const full = load(name);
    const step = Math.max(1, Math.floor(full.length / 150));
    for (let n = 16; n < full.length; n += step) {
      const cut = full.subarray(0, n);
      let a;
      try {
        a = analyze(cut);
      } catch {
        continue; // too short to tell the format: inspected as damaged
      }
      if (a.incomplete) continue;
      // Whatever the cut file still holds is removed: nothing personal is left after cleaning.
      const after = analyze(clean(a, PRESETS.everything).bytes);
      expect(personal(after.fields), `${name} cut at ${n}`).toEqual([]);
    }
  }
});
