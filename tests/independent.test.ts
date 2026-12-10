// Checks Lookr's output with independent tools: Pillow (Python) and ImageMagick.
// Each block is skipped when its tool is not installed.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { analyze, clean, PRESETS } from '../src/core';
import { FIXTURE_NAMES, load } from './helpers';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const hasPillow = spawnSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0;
const hasMagick = spawnSync('identify', ['-version'], { stdio: 'ignore' }).status === 0;

const dir = mkdtempSync(join(tmpdir(), 'lookr-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Preset = keyof typeof PRESETS;
const PRESET_IDS = Object.keys(PRESETS) as Preset[];

/** Writes every fixture and its cleaned versions to the temp folder. */
function writeAll(): Array<{ name: string; preset: Preset; original: string; cleaned: string }> {
  const out = [];
  for (const name of FIXTURE_NAMES) {
    const bytes = load(name);
    const original = join(dir, name);
    writeFileSync(original, bytes);
    for (const preset of PRESET_IDS) {
      const cleaned = join(dir, `${preset}-${name}`);
      writeFileSync(cleaned, clean(analyze(bytes), PRESETS[preset]).bytes);
      out.push({ name, preset, original, cleaned });
    }
  }
  return out;
}

interface PillowReport {
  size: number[];
  pixels: string;
  frames: number;
  exif_tags: number[];
  exif_sub_tags: number[];
  gps_tags: number[];
  orientation: number | null;
  icc: string | null;
  xmp: number;
  comment: boolean;
  photoshop: boolean;
  text_keys: string[];
}

// EXIF tags allowed after cleaning: what is needed to display the image correctly.
const IFD0_TECHNICAL = [0x0112, 0x011a, 0x011b, 0x0128, 0x0213, 0x8769];
const EXIF_TECHNICAL = [0x9000, 0x9101, 0xa000, 0xa001, 0xa002, 0xa003, 0xa005];

describe.skipIf(!hasPillow)('Pillow', () => {
  const files = writeAll();
  const result = spawnSync('python3', ['-I', join(ROOT, 'scripts', 'check_image.py'), ...files.flatMap((f) => [f.original, f.cleaned])], {
    encoding: 'utf8',
  });
  const reports: PillowReport[] = (result.stdout ?? '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

  it('reads every file', () => {
    expect(result.stderr).toBe('');
    expect(reports).toHaveLength(files.length * 2);
  });

  files.forEach((f, i) => {
    it(`${f.name} · ${f.preset}: same pixels, profile and orientation; metadata gone`, () => {
      const a = reports[i * 2];
      const b = reports[i * 2 + 1];
      expect(b.size).toEqual(a.size);
      expect(b.frames).toBe(a.frames);
      expect(b.pixels).toBe(a.pixels);
      expect(b.icc).toBe(a.icc);
      expect(b.orientation).toBe(a.orientation);
      if (f.preset === 'prompt') {
        for (const k of ['parameters', 'prompt', 'workflow', 'Comment', 'Description']) expect(b.text_keys).not.toContain(k);
        return;
      }
      expect(b.gps_tags).toEqual([]);
      expect(b.exif_tags.filter((t) => !IFD0_TECHNICAL.includes(t))).toEqual([]);
      expect(b.exif_sub_tags.filter((t) => !EXIF_TECHNICAL.includes(t))).toEqual([]);
      expect(b.comment).toBe(false);
      expect(b.photoshop).toBe(false);
      // Privacy may keep the AI label (a small XMP packet); "everything" keeps no XMP.
      expect(b.text_keys.filter((k) => k !== 'XML:com.adobe.xmp')).toEqual([]);
      if (f.preset === 'everything') expect(b.xmp).toBe(0);
      else expect(b.xmp).toBeLessThan(700);
    });
  });
});

describe.skipIf(!hasMagick)('ImageMagick', () => {
  const files = writeAll();
  const identify = (...args: string[]) => spawnSync('identify', args, { encoding: 'utf8' }).stdout;

  it('computes the same pixel signature before and after', () => {
    for (const f of files) {
      const [a, b] = identify('-format', '%#\n', f.original, f.cleaned).trim().split('\n');
      expect(b, `${f.preset}-${f.name}`).toBe(a);
    }
  });

  it('camera.jpg with the privacy preset: no GPS, IPTC, XMP or Photoshop data; ICC and orientation kept', () => {
    const f = files.find((x) => x.name === 'camera.jpg' && x.preset === 'privacy')!;
    const v = identify('-verbose', f.cleaned);
    for (const gone of ['exif:GPS', 'Profile-iptc', 'Profile-xmp', 'Profile-8bim', 'exif:SerialNumber', 'exif:Artist', 'comment:']) {
      expect(v, gone).not.toContain(gone);
    }
    expect(v).toContain('Profile-icc');
    expect(v).toContain('Orientation: RightTop');
  });
});
