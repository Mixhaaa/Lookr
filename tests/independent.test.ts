// Checks Lookr's output with independent tools: Pillow (Python), ImageMagick and ffmpeg.
// Each block is skipped when its tool is not installed.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyze, clean, PRESETS } from '../src/core';
import { analyzeBytes, load, MEDIA_NAMES, PILLOW_NAMES } from './helpers';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const hasPillow = spawnSync('python3', ['-c', 'import PIL'], { stdio: 'ignore' }).status === 0;
const hasMagick = spawnSync('identify', ['-version'], { stdio: 'ignore' }).status === 0;
const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((t) => spawnSync(t, ['-version'], { stdio: 'ignore' }).status === 0);

const dir = mkdtempSync(join(tmpdir(), 'lookr-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Preset = keyof typeof PRESETS;
const PRESET_IDS = Object.keys(PRESETS) as Preset[];

/** Writes every fixture and its cleaned versions to the temp folder. */
function writeAll(): Array<{ name: string; preset: Preset; original: string; cleaned: string }> {
  const out = [];
  for (const name of PILLOW_NAMES) {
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
  durations: Array<number | null>;
  loop: number | null;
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
      expect(b.durations).toEqual(a.durations);
      expect(b.loop).toBe(a.loop);
      expect(b.pixels).toBe(a.pixels);
      expect(b.icc).toBe(a.icc);
      expect(b.orientation).toBe(a.orientation);
      if (f.preset === 'prompt') {
        for (const k of ['parameters', 'prompt', 'workflow', 'Comment', 'Description']) expect(b.text_keys).not.toContain(k);
        return;
      }
      expect(b.gps_tags).toEqual([]);
      // Only the location goes; the camera data stays.
      if (f.preset === 'location') return;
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

  it('computes the same pixel signature before and after, frame by frame', () => {
    for (const f of files) {
      const a = identify('-format', '%#\n', f.original).trim();
      const b = identify('-format', '%#\n', f.cleaned).trim();
      expect(a.length, f.name).toBeGreaterThan(0);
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

interface HeifReport {
  kind: 'heif';
  top: string[];
  items: Record<string, string>;
  primary_type: string;
  primary_data: string;
  primary_props: Record<string, string>;
  exif_items: number;
  xmp_items: number;
  thumbnails: number;
  has_c2pa: boolean;
  text: string[];
  gps_tags: number[];
  decoded: string[];
  decode_errors: string;
  libheif_size: string;
  libheif_errors: string;
}

interface VideoReport {
  kind: 'video';
  streams: unknown[];
  tags: Record<string, string>;
  frames: string;
  frame_count: number;
  errors: string;
}

// Tags ffprobe may still show after cleaning: how the file and its streams are to be played.
const VIDEO_TAGS_KEPT = /^(major_brand|minor_version|compatible_brands|com\.android\.capture\.fps|stream\d+:(language|handler_name|vendor_id|encoder))$/;

describe.skipIf(!hasFfmpeg || !hasPillow || !hasMagick)('ffmpeg, Pillow and libheif: HEIF, AVIF and video', () => {
  const files = MEDIA_NAMES.flatMap((name) => PRESET_IDS.map((preset) => ({ name, preset, original: join(dir, name), cleaned: join(dir, `${preset}-${name}`) })));
  let reports: Array<HeifReport | VideoReport> = [];
  let stderr = '';

  beforeAll(async () => {
    for (const name of MEDIA_NAMES) {
      const bytes = load(name);
      writeFileSync(join(dir, name), bytes);
      const a = await analyzeBytes(bytes);
      for (const preset of PRESET_IDS) writeFileSync(join(dir, `${preset}-${name}`), clean(a, PRESETS[preset]).bytes);
    }
    const result = spawnSync('python3', ['-I', join(ROOT, 'scripts', 'check_media.py'), ...files.flatMap((f) => [f.original, f.cleaned])], {
      encoding: 'utf8',
      maxBuffer: 64 << 20,
    });
    stderr = result.stderr ?? '';
    reports = (result.stdout ?? '').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }, 120_000);

  it('reads every file', () => {
    expect(stderr).toBe('');
    expect(reports).toHaveLength(files.length * 2);
  });

  files.forEach((f, i) => {
    it(`${f.name} · ${f.preset}: same picture, frames and sound; metadata gone`, () => {
      const a = reports[i * 2];
      const b = reports[i * 2 + 1];
      expect(b.kind).toBe(a.kind);
      if (a.kind === 'heif' && b.kind === 'heif') {
        // The coded picture, its properties (size, rotation, color) and what decoders make of it.
        expect(b.primary_type).toBe(a.primary_type);
        expect(b.primary_data).toBe(a.primary_data);
        expect(b.primary_props).toEqual(a.primary_props);
        expect(a.decoded.length).toBeGreaterThan(0);
        expect(b.decoded).toEqual(a.decoded);
        expect(b.decode_errors).toBe('');
        expect(b.libheif_size).toBe(a.libheif_size);
        expect(b.libheif_errors).toBe('');
        if (f.preset === 'prompt') return;
        expect(b.gps_tags).toEqual([]);
        // The place in XMP goes too (the author's own contact address is not a location: it stays).
        for (const t of b.text) expect(t).not.toMatch(/photoshop:(City|State|Country)|Iptc4xmpCore:Location|exif:GPS/);
        if (f.preset === 'location') return;
        expect(b.thumbnails).toBe(0);
        expect(b.has_c2pa).toBe(false);
        expect(b.exif_items).toBeLessThanOrEqual(1);
        for (const t of b.text) for (const gone of ['Canon', 'Madrid', 'L\u00f3pez', 'casa1234', '2026:05:01']) expect(t, gone).not.toContain(gone);
        // Privacy keeps the AI label of an AI picture as a small XMP item; "everything" keeps none.
        if (f.preset === 'everything') expect(b.xmp_items).toBe(0);
        else expect(b.xmp_items).toBeLessThanOrEqual(1);
        return;
      }
      if (a.kind === 'video' && b.kind === 'video') {
        expect(a.frame_count).toBeGreaterThan(0);
        expect(b.streams).toEqual(a.streams);
        expect(b.frame_count).toBe(a.frame_count);
        expect(b.frames).toBe(a.frames);
        expect(a.errors).toBe('');
        expect(b.errors).toBe('');
        if (f.preset === 'prompt') {
          for (const v of Object.values(b.tags)) expect(v).not.toMatch(/hf_|Steps: \d+/);
          return;
        }
        if (f.preset === 'location') {
          expect(Object.keys(b.tags).filter((k) => /location/i.test(k))).toEqual([]);
          for (const v of Object.values(b.tags)) expect(v).not.toMatch(/[+-]\d{2}\.\d+[+-]\d{3}\.\d+/);
          return;
        }
        expect(Object.keys(b.tags).filter((k) => !VIDEO_TAGS_KEPT.test(k))).toEqual([]);
      }
    });
  });
});
