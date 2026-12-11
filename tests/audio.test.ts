// Audio: MP3 (ID3v2, ID3v1, APE, Lyrics3), FLAC (Vorbis comments, pictures), WAV (RIFF chunks) and
// M4A. The sound must come out byte for byte the same; ffmpeg checks it independently.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { clean, detectFormat, PRESETS, verify, type Analysis, type CleanOptions } from '../src/core';
import { analyzeBytes, containsAscii, field, load } from './helpers';

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((t) => spawnSync(t, ['-version'], { stdio: 'ignore' }).status === 0);
const dir = mkdtempSync(join(tmpdir(), 'lookr-audio-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const enc = new TextEncoder();
const personal = (a: Analysis) => a.fields.filter((f) => f.kind !== 'technical');

function cat(...parts: Array<Uint8Array | number[] | string>): Uint8Array {
  const list = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p instanceof Uint8Array ? p : new Uint8Array(p)));
  const out = new Uint8Array(list.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of list) out.set(p, o), (o += p.length);
  return out;
}

const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const syncsafe = (n: number) => [(n >> 21) & 127, (n >> 14) & 127, (n >> 7) & 127, n & 127];

function frame(id: string, data: Uint8Array, v4: boolean): Uint8Array {
  return cat(id, v4 ? syncsafe(data.length) : be32(data.length), [0, 0], data);
}
const text = (id: string, value: string, v4 = false) => frame(id, cat([3], value), v4);
function id3(version: 3 | 4, frames: Uint8Array[], opts: { flags?: number; footer?: boolean } = {}): Uint8Array {
  const body = cat(...frames);
  const flags = (opts.flags ?? 0) | (opts.footer ? 0x10 : 0);
  const head = cat('ID3', [version, 0, flags], syncsafe(body.length));
  return opts.footer ? cat(head, body, '3DI', [version, 0, flags], syncsafe(body.length)) : cat(head, body);
}

function ape(items: Record<string, string>): Uint8Array {
  const body = cat(...Object.entries(items).map(([k, v]) => cat(le32(enc.encode(v).length), le32(0), k, [0], v)));
  return cat(body, 'APETAGEX', le32(2000), le32(body.length + 32), le32(Object.keys(items).length), le32(0), new Uint8Array(8));
}

function chunk(id: string, data: Uint8Array): Uint8Array {
  return cat(id, le32(data.length), data, data.length & 1 ? [0] : []);
}
const riff = (...chunks: Uint8Array[]) => {
  const body = cat('WAVE', ...chunks);
  return cat('RIFF', le32(body.length), body);
};

/** The chunks of a WAV file. */
function chunksOf(b: Uint8Array): Map<string, Uint8Array> {
  const map = new Map<string, Uint8Array>();
  for (let p = 12; p + 8 <= b.length; ) {
    const id = String.fromCharCode(...b.subarray(p, p + 4));
    const len = b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24);
    map.set(id, b.subarray(p + 8, p + 8 + len));
    p += 8 + len + (len & 1);
  }
  return map;
}

/** MPEG audio of the song fixture, without its tags. */
function mp3Sound(): Uint8Array {
  const song = load('other/song.mp3');
  const tag = 10 + syncsafe(0).length + ((song[6] << 21) | (song[7] << 14) | (song[8] << 7) | song[9]) - 4;
  return song.subarray(tag, song.length - 128);
}

async function cleaned(bytes: Uint8Array, options: CleanOptions) {
  const before = await analyzeBytes(bytes);
  const result = clean(before, options);
  const after = await analyzeBytes(result.bytes);
  return { before, result, after, check: verify(before, after) };
}

/** What ffmpeg hears: the MD5 of the decoded sound. */
function soundMd5(bytes: Uint8Array, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a', '-f', 'md5', '-'], { encoding: 'utf8' });
  return r.stdout.trim();
}

function ffprobeTags(bytes: Uint8Array, name: string): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags:stream_tags:stream=codec_type', '-of', 'compact', path], { encoding: 'utf8' }).stdout;
}

describe('song.mp3 (ID3v2.3 with a cover, a token and a place, and ID3v1)', () => {
  const bytes = load('other/song.mp3');

  it('finds every frame, the cover and the ID3v1 values', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('mp3');
    expect(a.media).toBe('audio');
    expect(field(a, 'TPE1')?.kind).toBe('author');
    expect(field(a, 'TXXX:Lugar')?.kind).toBe('location');
    expect(field(a, 'COMM')?.secrets.map((s) => s.type)).toContain('huggingface-token');
    expect(field(a, 'APIC')?.preview?.mime).toBe('image/jpeg');
    expect(field(a, 'PRIV')?.kind).toBe('hidden');
    expect(a.fields.filter((f) => f.where === 'ID3v1').map((f) => f.key)).toEqual(['Title', 'Artist', 'Album', 'Year', 'Comment']);
    // A cover is not an older version of a picture.
    expect(a.warnings).not.toContain('thumbnail-may-differ');
  });

  it.each(Object.keys(PRESETS) as Array<keyof typeof PRESETS>)('%s: the sound is the same, byte for byte', async (preset) => {
    const { result, after, check } = await cleaned(bytes, PRESETS[preset]);
    expect(check.imageIdentical).toBe(true);
    expect(containsAscii(result.bytes, 'hf_Fake')).toBe(false);
    if (preset === 'privacy' || preset === 'everything') expect(personal(after)).toEqual([]);
  });

  it('only location: the place goes, the rest stays', async () => {
    const { after } = await cleaned(bytes, PRESETS.location);
    expect(field(after, 'TXXX:Lugar')).toBeUndefined();
    expect(field(after, 'TPE1')?.value).toBe('María López');
    expect(field(after, 'APIC')).toBeDefined();
    expect(after.fields.filter((f) => f.where === 'ID3v1')).toHaveLength(5);
  });

  it('an ID3v1 tag is blanked value by value', async () => {
    const { result, after } = await cleaned(bytes, { remove: ['dates'], removeSensitive: false });
    expect(after.fields.filter((f) => f.where === 'ID3v1').map((f) => f.key)).toEqual(['Title', 'Artist', 'Album', 'Comment']);
    expect(result.bytes.subarray(result.bytes.length - 128, result.bytes.length - 125)).toEqual(enc.encode('TAG'));
  });

  it.runIf(hasFfmpeg)('ffmpeg hears the same sound and finds no tags', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    expect(soundMd5(result.bytes, 'clean.mp3')).toBe(soundMd5(bytes, 'song.mp3'));
    expect(ffprobeTags(result.bytes, 'clean.mp3')).not.toMatch(/tag:|codec_type=video/);
  });
});

describe('MP3 tags of other kinds', () => {
  const sound = mp3Sound();

  it('ID3v2.4 with a footer: frames go one by one, and the rest is still a valid tag', async () => {
    const tag = id3(4, [text('TIT2', 'Demo', true), text('TPE1', 'María López', true), text('TDRC', '2026-05-01', true)], { footer: true });
    const { before, result, after, check } = await cleaned(cat(tag, sound), { remove: ['author'], removeSensitive: false });
    expect(before.fields.map((f) => f.key)).toEqual(['TIT2', 'TPE1', 'TDRC']);
    expect(after.fields.map((f) => f.key)).toEqual(['TIT2', 'TDRC']);
    expect(check.imageIdentical).toBe(true);
    expect(containsAscii(result.bytes, '3DI')).toBe(false);
    if (hasFfmpeg) expect(ffprobeTags(result.bytes, 'v24.mp3')).toMatch(/tag:title=Demo/);
  });

  it('an unsynchronised tag is kept or removed as a whole', async () => {
    const tag = id3(3, [text('TIT2', 'Demo'), text('TPE1', 'María López')], { flags: 0x80 });
    const a = await analyzeBytes(cat(tag, sound));
    expect(a.fields).toHaveLength(1);
    expect(a.fields[0].kind).toBe('author');
    expect(a.fields[0].contains).toContain('description');
    const kept = await cleaned(cat(tag, sound), PRESETS.location);
    expect(kept.result.changed).toBe(false);
    const gone = await cleaned(cat(tag, sound), PRESETS.privacy);
    expect(gone.result.bytes).toEqual(sound);
  });

  it('two ID3v2 tags in a row, an APE tag and Lyrics3 before ID3v1: all read, all removable', async () => {
    const body = cat('LYRICSBEGIN', 'IND00003010', 'LYR00012', 'Hola, María');
    const lyrics = cat(body, String(body.length).padStart(6, '0'), 'LYRICS200');
    const v1 = load('other/song.mp3').subarray(-128);
    const file = cat(id3(3, [text('TIT2', 'Uno')]), id3(3, [text('TPE1', 'María López')]), sound, ape({ Artist: 'María López', Year: '2026' }), lyrics, v1);
    const { before, result, after, check } = await cleaned(file, PRESETS.everything);
    expect(before.fields.map((f) => f.key)).toEqual(expect.arrayContaining(['TIT2', 'TPE1', 'APEv2', 'Lyrics3', 'Title']));
    expect(field(before, 'APEv2')?.kind).toBe('author');
    expect(personal(after)).toEqual([]);
    expect(result.bytes).toEqual(sound);
    expect(check.imageIdentical).toBe(true);
  });

  it('MPEG audio without tags is told apart from files that start the same by chance', () => {
    expect(detectFormat(sound.subarray(0, 4096))).toBe('mp3');
    // A UTF-16 text starts with FF FE, which reads like an MPEG header.
    const utf16 = cat([0xff, 0xfe], ...[...'<svg xmlns="http://www.w3.org/2000/svg"/>'].map((c) => [c.charCodeAt(0), 0]));
    expect(detectFormat(utf16)).not.toBe('mp3');
    // One valid header with no second frame after it.
    const lone = cat(sound.subarray(0, 4), new Uint8Array(4000).fill(0x41));
    expect(detectFormat(lone)).toBe('unknown');
  });

  it('a file without tags has nothing to remove', async () => {
    const a = await analyzeBytes(sound);
    expect(a.format).toBe('mp3');
    expect(a.fields).toEqual([]);
    expect(clean(a, PRESETS.everything).changed).toBe(false);
  });

  it('a tag cut off before the sound: only inspected', async () => {
    const tag = id3(3, [text('TPE1', 'María López'), frame('APIC', new Uint8Array(3000), false)]);
    await expect(analyzeBytes(tag.subarray(0, 200))).rejects.toThrow();
  });

  it('music made with Suno is flagged as AI', async () => {
    const a = await analyzeBytes(cat(id3(3, [frame('COMM', cat([3], 'eng', [0], 'Made with Suno'), false)]), sound));
    expect(a.ai.detected).toBe(true);
    expect(a.ai.tools).toEqual(['Suno']);
  });
});

describe('audio.flac (Vorbis comments with a place, and a cover)', () => {
  const bytes = load('other/audio.flac');

  it('finds the comments, the place and the cover', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('flac');
    expect(field(a, 'location')?.kind).toBe('location');
    expect(field(a, 'artist')?.value).toBe('María López');
    expect(field(a, 'Vendor')?.kind).toBe('software');
    expect(field(a, 'Picture')?.preview?.mime).toBe('image/jpeg');
  });

  it('only location: the other comments and the cover stay', async () => {
    const { after, check } = await cleaned(bytes, PRESETS.location);
    expect(check.imageIdentical).toBe(true);
    expect(field(after, 'location')).toBeUndefined();
    expect(field(after, 'artist')).toBeDefined();
    expect(field(after, 'Picture')).toBeDefined();
  });

  it('everything: no comments, no vendor, no picture; the stream info stays', async () => {
    const { result, after, check } = await cleaned(bytes, PRESETS.everything);
    expect(personal(after)).toEqual([]);
    expect(check.imageIdentical).toBe(true);
    expect(containsAscii(result.bytes, 'Lavf')).toBe(false);
    // Only the stream info and the padding are left, and the padding is marked as the last block.
    const blocks: string[] = [];
    for (let p = 4; p < result.bytes.length; ) {
      const b = result.bytes;
      const len = (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3];
      blocks.push(`${b[p] & 0x7f}${b[p] & 0x80 ? ' last' : ''}`);
      if (b[p] & 0x80) break;
      p += 4 + len;
    }
    expect(blocks).toEqual(['0', '1 last']);
  });

  it('an ID3 tag in front of a FLAC file is read and removed too', async () => {
    const { before, result, after } = await cleaned(cat(id3(3, [text('TPE1', 'María López')]), bytes), PRESETS.everything);
    expect(before.format).toBe('flac');
    expect(field(before, 'TPE1')).toBeDefined();
    expect(personal(after)).toEqual([]);
    expect(String.fromCharCode(...result.bytes.subarray(0, 4))).toBe('fLaC');
  });

  it.runIf(hasFfmpeg)('ffmpeg hears the same sound and finds no tags or cover', async () => {
    for (const preset of ['location', 'privacy', 'everything'] as const) {
      const { result } = await cleaned(bytes, PRESETS[preset]);
      expect(soundMd5(result.bytes, `${preset}.flac`), preset).toBe(soundMd5(bytes, 'audio.flac'));
    }
    const { result } = await cleaned(bytes, PRESETS.privacy);
    expect(ffprobeTags(result.bytes, 'privacy.flac')).not.toMatch(/tag:|codec_type=video/);
  });
});

describe('WAV', () => {
  const original = load('other/recording.wav');
  const parts = chunksOf(original);
  const fmt = parts.get('fmt ')!;
  const data = parts.get('data')!;

  it('recording.wav: the broadcast extension and LIST INFO', async () => {
    const a = await analyzeBytes(original);
    expect(a.format).toBe('wav');
    expect(field(a, 'Originator')?.value).toBe('ZOOM H6');
    expect(field(a, 'Artist')?.kind).toBe('author');
    const { after, check } = await cleaned(original, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(check.imageIdentical).toBe(true);
  });

  const xmp = enc.encode(
    '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="40,25.0N">' +
      '<dc:creator><rdf:Seq><rdf:li>María López</rdf:li></rdf:Seq></dc:creator></rdf:Description></rdf:RDF></x:xmpmeta>',
  );
  const bext = new Uint8Array(602);
  bext.set(enc.encode('Ensayo'), 0);
  bext.set(enc.encode('ZOOM H6'), 256);
  bext.set(le32(480000), 338); // time reference: 10 s at 48 kHz
  bext.set(new Uint8Array(64).fill(7), 348); // UMID
  const info = cat('INFO', chunk('IART', enc.encode('María López\0')), chunk('ISFT', enc.encode('Lavf\0')));
  const adtl = cat('adtl', chunk('labl', cat(le32(1), 'Toma buena\0')));
  const cart = new Uint8Array(2048);
  cart.set(enc.encode('0101'), 0);
  cart.set(enc.encode('Cuña de radio'), 4);
  cart.set(enc.encode('María López'), 68);
  const rich = riff(
    chunk('fmt ', fmt),
    chunk('bext', bext),
    chunk('LIST', info),
    chunk('iXML', enc.encode('<BWFXML><PROJECT>Boda</PROJECT><LOCATION><LOCATION_GPS>40.4168, -3.7038</LOCATION_GPS></LOCATION></BWFXML>')),
    chunk('_PMX', xmp),
    chunk('id3 ', id3(3, [text('TIT2', 'Toma 3'), text('TPE1', 'María López')])),
    chunk('cart', cart),
    chunk('LIST', adtl),
    chunk('xyz1', enc.encode('odd')),
    chunk('data', data),
  );

  it('a WAV with every kind of metadata: all of it is found', async () => {
    const a = await analyzeBytes(rich);
    const keys = a.fields.map((f) => f.key);
    expect(keys).toEqual(expect.arrayContaining(['Description', 'Originator', 'UMID', 'Artist', 'iXML', 'dc:creator', 'exif:GPSLatitude', 'TIT2', 'cart', 'LIST adtl', 'xyz1']));
    expect(field(a, 'iXML')?.kind).toBe('location');
    expect(field(a, 'Software')?.kind).toBe('software');
  });

  it('privacy: nothing personal is left, the sound and the time reference stay', async () => {
    const { result, after, check } = await cleaned(rich, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(check.imageIdentical).toBe(true);
    const out = chunksOf(result.bytes);
    expect([...out.keys()]).toEqual(['fmt ', 'bext', 'data']);
    expect(out.get('data')).toEqual(data);
    const b = out.get('bext')!;
    expect([...b.subarray(338, 342)]).toEqual(le32(480000));
    expect(b.subarray(0, 338).every((x) => x === 0)).toBe(true);
    expect(b.subarray(348, 412).every((x) => x === 0)).toBe(true);
    // The RIFF size matches the new length.
    const size = result.bytes[4] | (result.bytes[5] << 8) | (result.bytes[6] << 16) | (result.bytes[7] << 24);
    expect(size + 8).toBe(result.bytes.length);
  });

  it('only location: only the chunks with a place go', async () => {
    const { after } = await cleaned(rich, PRESETS.location);
    expect(field(after, 'iXML')).toBeUndefined();
    expect(field(after, 'exif:GPSLatitude')).toBeUndefined();
    expect(field(after, 'dc:creator')).toBeDefined();
    expect(field(after, 'TPE1')).toBeDefined();
    expect(field(after, 'Originator')).toBeDefined();
  });

  it('a WAV cut inside its sound is cleaned, with a warning', async () => {
    const cut = original.subarray(0, original.length - 50);
    const { before, after } = await cleaned(cut, PRESETS.privacy);
    expect(before.warnings).toContain('truncated');
    expect(personal(after)).toEqual([]);
  });

  it.runIf(hasFfmpeg)('ffmpeg hears the same sound and reads the same time reference', async () => {
    const { result } = await cleaned(rich, PRESETS.privacy);
    expect(soundMd5(result.bytes, 'rich-clean.wav')).toBe(soundMd5(rich, 'rich.wav'));
    const tags = ffprobeTags(result.bytes, 'rich-clean.wav');
    expect(tags).toMatch(/time_reference=480000/);
    expect(tags).not.toMatch(/Mar|ZOOM|Ensayo|Boda/);
  });
});

describe('voice.m4a (an MP4 with only sound)', () => {
  const bytes = load('voice.m4a');

  it('is audio, and its place and author are found', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('mp4');
    expect(a.media).toBe('audio');
    expect(a.location).toBeDefined();
    expect(a.fields.some((f) => f.kind === 'author')).toBe(true);
  });

  it.runIf(hasFfmpeg)('privacy: nothing personal left, and ffmpeg hears the same sound', async () => {
    const { result, after } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(soundMd5(result.bytes, 'voice-clean.m4a')).toBe(soundMd5(bytes, 'voice.m4a'));
    expect(ffprobeTags(result.bytes, 'voice-clean.m4a')).not.toMatch(/Mar|location|title/);
  });
});
