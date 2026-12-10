// HEIF/AVIF photos and MP4/MOV videos: what they reveal, and that cleaning leaves pictures, frames and sound untouched.

import { describe, expect, it } from 'vitest';
import { clean, CorruptFileError, detectFormat, materialize, PRESETS, UnsupportedFormatError, verify, type CleanOptions } from '../src/core';
import { analyzeBytes, containsAscii, field, kinds, load } from './helpers';

async function run(bytes: Uint8Array, options: CleanOptions) {
  const before = await analyzeBytes(bytes);
  const result = clean(before, options);
  const after = await analyzeBytes(result.bytes);
  return { before, result, after, check: verify(before, after) };
}

function containsBytes(b: Uint8Array, hex: string): boolean {
  const needle = Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)));
  outer: for (let i = 0; i + needle.length <= b.length; i++) {
    for (let j = 0; j < needle.length; j++) if (b[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

function indexOf(b: Uint8Array, bytes: number[], from = 0): number {
  outer: for (let i = from; i + bytes.length <= b.length; i++) {
    for (let j = 0; j < bytes.length; j++) if (b[i + j] !== bytes[j]) continue outer;
    return i;
  }
  return -1;
}

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const C2PA_UUID = 'd8fec3d61b0e483c92975828877ec481';
// Split so that the fake token in the fixtures is not written whole in the sources.
const TOKEN_PART = 'FakeToken' + 'ForLookr';

function ftyp(major: string, ...compatible: string[]): Uint8Array {
  const size = 16 + 4 * compatible.length;
  const b = new Uint8Array(size + 8);
  new DataView(b.buffer).setUint32(0, size);
  b.set(ascii('ftyp' + major + '\0\0\0\0' + compatible.join('')), 4);
  b.set(ascii('\0\0\0\x08free'), size);
  return b;
}

describe('ISO media brands', () => {
  it('tells photos, videos and raw files apart', () => {
    expect(detectFormat(ftyp('heic', 'mif1', 'heic'))).toBe('heic');
    expect(detectFormat(ftyp('heix', 'mif1'))).toBe('heic');
    expect(detectFormat(ftyp('avif', 'mif1', 'miaf'))).toBe('avif');
    expect(detectFormat(ftyp('mif1', 'avif', 'miaf'))).toBe('avif');
    expect(detectFormat(ftyp('mif1', 'heic'))).toBe('heic');
    expect(detectFormat(ftyp('msf1', 'avis'))).toBe('avif');
    expect(detectFormat(ftyp('qt  ', 'qt  '))).toBe('mov');
    expect(detectFormat(ftyp('isom', 'iso2', 'avc1', 'mp41'))).toBe('mp4');
    expect(detectFormat(ftyp('mp42', 'isom'))).toBe('mp4');
    expect(detectFormat(ftyp('M4A ', 'M4A ', 'mp42', 'isom'))).toBe('mp4');
    expect(detectFormat(ftyp('3gp5', '3gp5', 'isom'))).toBe('mp4');
    expect(detectFormat(ftyp('crx ', 'crx ', 'isom'))).toBe('cr3');
    // Old QuickTime files start with the movie itself.
    expect(detectFormat(Uint8Array.from([0, 0, 0, 8, ...ascii('moov')]))).toBe('mov');
  });

  it('rejects ISO files that are not photos or videos it can read', async () => {
    await expect(analyzeBytes(ftyp('crx ', 'crx ', 'isom'))).rejects.toBeInstanceOf(UnsupportedFormatError);
    for (const b of [ftyp('isom', 'mp41'), ftyp('heic', 'mif1'), Uint8Array.from([0, 0, 0, 8, ...ascii('free')])]) {
      const e = await analyzeBytes(b).catch((x: unknown) => x);
      expect(e instanceof CorruptFileError || e instanceof UnsupportedFormatError, String(e)).toBe(true);
    }
  });
});

describe('photo.heic (Exif and XMP items, a thumbnail, rotation, Content Credentials from a camera)', () => {
  const bytes = load('photo.heic');

  it('finds what the photo reveals', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('heic');
    // 128×96 turned a quarter turn by the file itself.
    expect([a.width, a.height]).toEqual([96, 128]);
    expect(field(a, 'Artist')).toMatchObject({ kind: 'author', value: 'María López', group: 'EXIF' });
    expect(field(a, 'GPSLatitude')?.kind).toBe('location');
    expect(field(a, 'photoshop:City')).toMatchObject({ kind: 'location', value: 'Madrid', group: 'XMP' });
    expect(field(a, 'Thumbnail')).toMatchObject({ kind: 'thumbnail', value: 'HEVC · 64×48' });
    expect(field(a, 'Codec')).toMatchObject({ kind: 'technical', value: 'HEVC' });
    expect(field(a, 'Content Credentials')?.kind).toBe('c2pa');
    expect(a.ai.cameraCapture).toBe(true);
    expect(a.warnings).toEqual(expect.arrayContaining(['camera-credentials', 'thumbnail-may-differ']));
    expect(a.location?.lat).toBeCloseTo(40.418833, 5);
  });

  it('privacy: the picture and its rotation stay; personal data, thumbnail and credentials go', async () => {
    const { result, after, check } = await run(bytes, PRESETS.privacy);
    expect(check).toEqual({ imageIdentical: true, orientationKept: true });
    expect(result.bytes.length).toBeLessThan(bytes.length / 2);
    expect([...kinds(after)]).toEqual(['technical']);
    for (const gone of ['María', 'Lucía', 'Madrid', 'casa1234', 'Canon EOS R6', 'IMG_2041']) expect(containsAscii(result.bytes, gone), gone).toBe(false);
    expect(containsBytes(result.bytes, C2PA_UUID)).toBe(false);
    expect(field(after, 'Thumbnail')).toBeUndefined();
    expect([after.width, after.height]).toEqual([96, 128]);
  });

  it('protect my prompt: a photo without AI parameters is left as it is', async () => {
    const { result } = await run(bytes, PRESETS.prompt);
    expect(result.changed).toBe(false);
    expect(result.bytes).toEqual(bytes);
  });
});

describe('AVIF', () => {
  it('photo.avif: Exif and XMP removed, the picture kept', async () => {
    const { result, after, check } = await run(load('photo.avif'), PRESETS.everything);
    expect(check.imageIdentical).toBe(true);
    expect(after.format).toBe('avif');
    expect([...kinds(after)]).toEqual(['technical']);
    expect(field(after, 'Codec')?.value).toBe('AV1');
    for (const gone of ['María', 'Madrid', 'Canon']) expect(containsAscii(result.bytes, gone), gone).toBe(false);
  });

  it('c2pa-ai.avif: Content Credentials of an AI generator become a plain AI label', async () => {
    const bytes = load('c2pa-ai.avif');
    const { before, result, after, check } = await run(bytes, PRESETS.privacy);
    expect(before.ai.detected).toBe(true);
    expect(check.imageIdentical).toBe(true);
    expect(result.notes).toEqual(expect.arrayContaining(['c2pa-invalidated', 'ai-label-written']));
    expect(containsBytes(result.bytes, C2PA_UUID)).toBe(false);
    const label = after.fields.filter((f) => f.kind === 'ai-label');
    expect(label).toHaveLength(1);
    expect(label[0].value).toContain('trainedAlgorithmicMedia');
    expect(after.ai.labelValue).toBe(before.ai.labelValue);
    expect([...kinds(after)].sort()).toEqual(['ai-label', 'technical']);

    const all = await run(bytes, PRESETS.everything);
    expect([...kinds(all.after)]).toEqual(['technical']);
    expect(all.result.aiLabel).toBeUndefined();
  });
});

describe('video.mp4 (iTunes tags, a place, dates, a GPS track, XMP and AI Content Credentials)', () => {
  const bytes = load('video.mp4');

  it('finds what the video reveals', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('mp4');
    expect([a.width, a.height]).toEqual([160, 120]);
    expect(field(a, '©nam')).toMatchObject({ kind: 'description', value: 'Cumpleaños de Lucía', group: 'MP4' });
    expect(field(a, '©ART')).toMatchObject({ kind: 'author', value: 'María López' });
    expect(field(a, '©too')?.kind).toBe('software');
    expect(field(a, '©cmt')?.secrets.map((s) => s.type)).toEqual(['huggingface-token']);
    expect(field(a, 'loci')?.kind).toBe('location');
    expect(field(a, 'CreateDate')).toMatchObject({ kind: 'dates', value: '2026-05-01 10:20:30 UTC' });
    expect(field(a, 'MetadataTrack')).toMatchObject({ kind: 'location', value: 'gpmd · GoPro MET' });
    expect(field(a, 'XMP')).toMatchObject({ kind: 'location', contains: expect.arrayContaining(['software', 'author']) });
    expect(field(a, 'Content Credentials')?.ai?.source).toBe('c2pa');
    expect(a.fields.filter((f) => f.kind === 'technical').map((f) => f.key)).toEqual(['Duration', 'Video', 'Audio']);
    expect(a.ai.detected).toBe(true);
    expect(a.location?.lat).toBeCloseTo(40.4168, 3);
  });

  it('privacy: same size, same frames and sound; only the AI label is added', async () => {
    const { before, result, after, check } = await run(bytes, PRESETS.privacy);
    expect(check).toEqual({ imageIdentical: true, orientationKept: true });
    expect(result.size).toBe(bytes.length);
    expect(result.notes).toEqual(expect.arrayContaining(['c2pa-invalidated', 'ai-label-written']));
    expect([...kinds(after)].sort()).toEqual(['ai-label', 'technical']);
    expect(after.ai.labelValue).toBe(before.ai.labelValue);
    for (const gone of ['Lucía', 'María', TOKEN_PART, 'lat=40.4168', 'Video Generator', 'Video Editor']) {
      expect(containsAscii(result.bytes, gone), gone).toBe(false);
    }
    expect(containsBytes(result.bytes, C2PA_UUID)).toBe(false);
    expect(field(after, 'CreateDate')).toBeUndefined();
    expect(field(after, 'MetadataTrack')).toBeUndefined();
  });

  it('protect my prompt: removes the token and keeps title, author and place', async () => {
    const { result, after } = await run(bytes, PRESETS.prompt);
    expect(containsAscii(result.bytes, TOKEN_PART)).toBe(false);
    for (const key of ['©nam', '©ART', 'loci', 'CreateDate', 'MetadataTrack']) expect(field(after, key), key).toBeDefined();
    expect(after.fields.flatMap((f) => f.secrets)).toEqual([]);
  });

  it('everything: no label, nothing personal left', async () => {
    const { result, after } = await run(bytes, PRESETS.everything);
    expect(result.size).toBe(bytes.length);
    expect(result.aiLabel).toBeUndefined();
    expect([...kinds(after)]).toEqual(['technical']);
  });

  it('a damaged index that points into the metadata: that metadata is kept, not overwritten', async () => {
    const b = bytes.slice();
    const cmt = indexOf(b, [0xa9, ...ascii('cmt')]) - 4;
    const stco = indexOf(b, ascii('stco'));
    expect(cmt).toBeGreaterThan(0);
    new DataView(b.buffer).setUint32(stco + 12, cmt);
    const a = await analyzeBytes(b);
    expect(a.warnings).toContain('damaged-metadata');
    expect(field(a, '©cmt')?.kind).toBe('technical');
    const r = clean(a, PRESETS.everything);
    expect(r.bytes.subarray(cmt, cmt + 64)).toEqual(b.subarray(cmt, cmt + 64));
  });
});

describe('iphone.mov (QuickTime keys, place and phone, XMP, hidden notes, data after the end)', () => {
  const bytes = load('iphone.mov');

  it('finds what the video reveals', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('mov');
    expect(field(a, 'com.apple.quicktime.location.ISO6709')).toMatchObject({ kind: 'location', value: '+40.4168-003.7038+650.000/' });
    expect(field(a, 'com.apple.quicktime.model')).toMatchObject({ kind: 'device', value: 'iPhone 15 Pro' });
    expect(field(a, 'com.apple.quicktime.creationdate')?.kind).toBe('dates');
    expect(field(a, 'com.apple.quicktime.software')?.kind).toBe('software');
    expect(field(a, 'com.apple.quicktime.content.identifier')?.kind).toBe('other');
    expect(field(a, 'com.android.capture.fps')).toMatchObject({ kind: 'technical', value: '30.000' });
    expect(field(a, '©xyz')?.kind).toBe('location');
    expect(field(a, '©mak')).toMatchObject({ kind: 'device', value: 'Apple' });
    expect(field(a, 'free')?.kind).toBe('hidden');
    expect(field(a, 'TrailingData')?.kind).toBe('hidden');
    expect(a.warnings).toContain('hidden-data');
    expect(a.location).toEqual({ lat: 40.4168, lon: -3.7038 });
  });

  it('privacy: the data after the end is cut; the keys that only say how to play it stay', async () => {
    const { result, after, check } = await run(bytes, PRESETS.privacy);
    expect(check.imageIdentical).toBe(true);
    expect(result.size).toBe(32955);
    expect(result.bytes).toEqual(materialize(result, bytes));
    expect([...kinds(after)]).toEqual(['technical']);
    expect(field(after, 'com.android.capture.fps')?.value).toBe('30.000');
    for (const gone of ['iPhone 15 Pro', '+40.4168', 'DNPX1234567', 'Casa de Mar', '5F1C2D3E', 'quicktime.make', 'creationdate']) {
      expect(containsAscii(result.bytes, gone), gone).toBe(false);
    }
  });
});

describe('ai-prompt.mp4 (an image generator prompt in the comment)', () => {
  const bytes = load('ai-prompt.mp4');

  it('reads the prompt as AI parameters', async () => {
    const a = await analyzeBytes(bytes);
    expect(field(a, '©cmt')).toMatchObject({ kind: 'ai-params', ai: { tool: 'Stable Diffusion WebUI' } });
    expect(a.ai.tools).toEqual(['Stable Diffusion WebUI']);
  });

  it('privacy: the prompt goes and an AI label is added after the end', async () => {
    const { result, after } = await run(bytes, PRESETS.privacy);
    expect(result.size).toBeGreaterThan(bytes.length);
    expect(result.bytes.subarray(0, 64)).toEqual(bytes.subarray(0, 64));
    expect(containsAscii(result.bytes, 'cat astronaut')).toBe(false);
    expect([...kinds(after)].sort()).toEqual(['ai-label', 'technical']);
  });

  it('everything: same size, no label', async () => {
    const { result, after } = await run(bytes, PRESETS.everything);
    expect(result.size).toBe(bytes.length);
    expect(containsAscii(result.bytes, 'cat astronaut')).toBe(false);
    expect([...kinds(after)]).toEqual(['technical']);
  });
});

describe.each(['video.mp4', 'iphone.mov', 'ai-prompt.mp4'])('%s read in parts', (name) => {
  const bytes = load(name);

  it.each(Object.keys(PRESETS) as Array<keyof typeof PRESETS>)('%s: the pieces make the same file as in memory', async (preset) => {
    const whole = clean(await analyzeBytes(bytes), PRESETS[preset]);
    const streamed = await analyzeBytes(bytes, false);
    expect(streamed.bytes.length).toBe(0);
    const parts = clean(streamed, PRESETS[preset]);
    expect(parts.bytes.length).toBe(0);
    expect(parts.size).toBe(whole.size);
    expect(parts.changed).toBe(whole.changed);
    expect(materialize(parts, bytes)).toEqual(whole.bytes);
    // Most of the file is referenced from the original, not copied.
    const copied = parts.parts.reduce((n, p) => n + (p instanceof Uint8Array ? p.length : 0), 0);
    expect(copied).toBeLessThan(bytes.length / 4);
  });
});
