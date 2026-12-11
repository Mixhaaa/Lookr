// GIF and SVG: what they reveal, and that cleaning leaves frames and drawings untouched.

import { gunzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { analyze, clean, PRESETS, verify, type CleanOptions } from '../src/core';
import { containsAscii, field, kinds, load } from './helpers';

const text = (b: Uint8Array) => new TextDecoder().decode(b);

function run(bytes: Uint8Array, options: CleanOptions) {
  const before = analyze(bytes);
  const result = clean(before, options);
  const after = analyze(result.bytes);
  return { before, result, after, check: verify(before, after) };
}

describe('animated.gif (XMP, IPTC, comments, a token in an application block, a ZIP after the end)', () => {
  const bytes = load('animated.gif');
  const a = analyze(bytes);

  it('finds what the GIF reveals', () => {
    expect(a.format).toBe('gif');
    expect([a.width, a.height]).toEqual([120, 90]);
    expect(field(a, 'dc:creator')).toMatchObject({ kind: 'author', value: 'María López', group: 'XMP' });
    expect(field(a, 'exif:GPSLatitude')?.kind).toBe('location');
    expect(field(a, 'By-line')).toMatchObject({ kind: 'author', group: 'IPTC' });
    expect(field(a, 'City')).toMatchObject({ kind: 'location', value: 'Madrid' });
    const comments = a.fields.filter((f) => f.key === 'Comment');
    expect(comments.map((c) => [c.kind, c.value])).toEqual([
      ['description', 'Para el cumpleaños de Lucía, en casa de María'],
      ['software', 'Created with Lookr Test GIF Maker 2.0'],
    ]);
    expect(field(a, 'LOOKRTST1.0')?.secrets.map((s) => s.type)).toEqual(['huggingface-token']);
    expect(field(a, 'TrailingData')).toMatchObject({ kind: 'hidden', value: 'zip' });
    expect(field(a, 'Animation')).toMatchObject({ kind: 'technical', value: '∞' });
    expect(field(a, 'Frames')).toMatchObject({ kind: 'technical', value: '3' });
    expect(a.warnings).toContain('hidden-data');
  });

  it('privacy: only the frames, the palette and the loop stay', () => {
    const { result, after, check } = run(bytes, PRESETS.privacy);
    expect(check.imageIdentical).toBe(true);
    expect([...kinds(after)]).toEqual(['technical']);
    for (const gone of ['XMP DataXMP', 'MGK8BIM0000', 'LOOKRTST1.0', 'María', 'PK']) expect(containsAscii(result.bytes, gone), gone).toBe(false);
    expect(containsAscii(result.bytes, 'NETSCAPE2.0')).toBe(true);
    expect(result.bytes[result.bytes.length - 1]).toBe(0x3b);
  });

  it('protect my prompt: removes only the block with a token', () => {
    const { result, after } = run(bytes, PRESETS.prompt);
    expect(containsAscii(result.bytes, 'LOOKRTST1.0')).toBe(false);
    expect(after.fields).toHaveLength(a.fields.length - 1);
  });

  it('a GIF cut inside its XMP is read as far as possible, and only inspected', () => {
    const d = analyze(bytes.slice(0, 900));
    expect(d.incomplete).toBe(true);
    expect(d.fields.some((f) => f.kind === 'location')).toBe(true);
    expect(field(d, 'dc:creator')).toBeDefined();
    expect(() => clean(d, PRESETS.everything)).toThrow();
  });

  it('a GIF cut inside its frames is cleaned, and the rest is kept', () => {
    const cut = bytes.slice(0, 1900);
    const d = analyze(cut);
    expect(d.warnings).toContain('truncated');
    const r = clean(d, PRESETS.everything);
    expect(r.bytes.length).toBeLessThanOrEqual(cut.length + 1);
    expect(analyze(r.bytes).fields.filter((f) => f.kind !== 'technical')).toEqual([]);
  });
});

describe('ai-87a.gif (an A1111 prompt in a comment of a GIF87a)', () => {
  const bytes = load('ai-87a.gif');

  it('detects the generator and writes the AI label as XMP, upgrading the file to GIF89a', () => {
    const { before, result, after, check } = run(bytes, PRESETS.privacy);
    expect(before.ai.tools).toEqual(['Stable Diffusion WebUI']);
    expect(field(before, 'Comment')?.kind).toBe('ai-params');
    expect(check.imageIdentical).toBe(true);
    expect(text(result.bytes.subarray(0, 6))).toBe('GIF89a');
    expect(result.notes).toContain('ai-label-written');
    expect(field(after, 'Iptc4xmpExt:DigitalSourceType')?.value).toMatch(/trainedAlgorithmicMedia$/);
    expect(containsAscii(result.bytes, 'Negative prompt')).toBe(false);
  });

  it('everything: no label, still a GIF87a', () => {
    const { result, after } = run(bytes, PRESETS.everything);
    expect(text(result.bytes.subarray(0, 6))).toBe('GIF87a');
    expect(after.fields).toEqual([]);
  });
});

describe('inkscape.svg (RDF metadata, editor data with a home folder, comments, a photo with GPS inside)', () => {
  const bytes = load('inkscape.svg');
  const a = analyze(bytes);

  it('finds what the drawing reveals, including the EXIF of the embedded photo', () => {
    expect(a.format).toBe('svg');
    expect([a.width, a.height]).toEqual([200, 120]);
    const meta = field(a, '<metadata>');
    expect(meta?.value).toContain('dc:creator: María López');
    expect(meta?.kind).toBe('dates');
    const editor = field(a, 'Inkscape');
    expect(editor?.kind).toBe('software');
    expect(editor?.value).toContain('sodipodi:docname=logo-cliente-secreto.svg');
    expect(editor?.secrets.map((s) => s.type)).toContain('home-path');
    expect(field(a, '<title>')?.value).toBe('Logo de la empresa');
    expect(a.fields.filter((f) => f.key === 'Comment')).toHaveLength(2);
    const gps = a.fields.find((f) => f.key === 'GPSLatitude');
    expect(gps?.where).toMatch(/^<image> 1/);
    expect(a.location?.lat).toBeCloseTo(40.41883, 4);
  });

  it('privacy: cuts metadata, comments, titles and editor data; the drawing and photo pixels stay', () => {
    const { result, after, check } = run(bytes, PRESETS.privacy);
    expect(check.imageIdentical).toBe(true);
    expect(after.fields.filter((f) => f.kind !== 'technical')).toEqual([]);
    const out = text(result.bytes);
    for (const gone of ['inkscape:', 'sodipodi:', '<metadata', '<title', '<desc', '<!--', 'María', 'xmlns:rdf', 'xmlns:dc', 'xmlns:cc']) expect(out, gone).not.toContain(gone);
    for (const kept of ['d="m 40,90 30,-60 30,60 z"', 'linearGradient', '<tspan', 'xmlns:xlink', 'xml:space="preserve"', 'rx="12"']) expect(out, kept).toContain(kept);
    // The embedded JPEG lost its EXIF but kept its pixels.
    const uri = /xlink:href="data:image\/jpeg;base64,([^"]+)"/.exec(out)![1];
    const photo = analyze(Uint8Array.from(atob(uri), (c) => c.charCodeAt(0)));
    expect(photo.fields.filter((f) => f.kind !== 'technical')).toEqual([]);
  });

  it('protect my prompt: removes only the editor data, because it names a home folder', () => {
    const { before, after } = run(bytes, PRESETS.prompt);
    expect(before.fields.length - after.fields.length).toBe(1);
    expect(field(after, 'Inkscape')).toBeUndefined();
  });

  it('keeps the indentation tidy where things were cut', () => {
    const out = text(clean(a, PRESETS.everything).bytes);
    expect(out).not.toMatch(/\n[ \t]*\n[ \t]*\n/);
    expect(out).toContain('<svg\n   width="200"');
  });
});

describe('illustrator.svg (DOCTYPE entities, XMP, the editable Illustrator document)', () => {
  const a = analyze(load('illustrator.svg'));

  it('finds the XMP metadata and the editable document', () => {
    expect(field(a, '<metadata>')).toMatchObject({ kind: 'author', contains: ['software', 'dates'] });
    expect(field(a, 'i:pgf')).toMatchObject({ kind: 'hidden' });
    expect(field(a, 'Comment')?.value).toMatch(/^Generator: Adobe Illustrator/);
  });

  it('everything: keeps the DOCTYPE and the <switch> that draws the artwork', () => {
    const { result, check } = run(load('illustrator.svg'), PRESETS.everything);
    expect(check.imageIdentical).toBe(true);
    const out = text(result.bytes);
    for (const gone of ['aipgf', 'i:extraneous', 'xmlns:i=', 'xmlns:x=', '<metadata', 'Generator']) expect(out, gone).not.toContain(gone);
    for (const kept of ['<!DOCTYPE svg', '<switch>', 'requiredExtensions="&ns_ai;"', '<circle']) expect(out, kept).toContain(kept);
  });
});

describe('sketch.svgz (compressed)', () => {
  it('unpacks, cleans and packs again', () => {
    const { result, check } = run(load('sketch.svgz'), PRESETS.everything);
    expect(check.imageIdentical).toBe(true);
    expect(result.bytes[0]).toBe(0x1f);
    const out = text(gunzipSync(result.bytes));
    for (const gone of ['sketch:type', 'xmlns:sketch', '<title>', 'Created with Sketch', 'Generator']) expect(out, gone).not.toContain(gone);
    expect(out).toContain('<circle id="Oval" fill="#0E7A69"');
  });
});

describe('SVG edge cases', () => {
  const svg = (s: string) => new TextEncoder().encode(s);

  it('re-adds the AI label when the metadata that held it goes', () => {
    const src = svg(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><metadata><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"><dc:creator><rdf:Seq><rdf:li>Ana</rdf:li></rdf:Seq></dc:creator><Iptc4xmpExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType></rdf:Description></rdf:RDF></x:xmpmeta></metadata><rect width="10" height="10"/></svg>`);
    const { before, result, after, check } = run(src, PRESETS.privacy);
    expect(before.ai.detected).toBe(true);
    expect(check.imageIdentical).toBe(true);
    expect(text(result.bytes)).not.toContain('Ana');
    expect(field(after, '<metadata>')?.ai?.source).toBe('xmp-label');
  });

  it('reads UTF-16 files and writes them back in UTF-16', () => {
    const s = '<?xml version="1.0" encoding="UTF-16"?><svg xmlns="http://www.w3.org/2000/svg"><!-- hecho por Ana --><circle r="4"/></svg>';
    const b = new Uint8Array(2 + s.length * 2);
    b.set([0xff, 0xfe]);
    for (let i = 0; i < s.length; i++) b[2 + i * 2] = s.charCodeAt(i);
    const { result, check } = run(b, PRESETS.everything);
    expect(check.imageIdentical).toBe(true);
    expect([result.bytes[0], result.bytes[1]]).toEqual([0xff, 0xfe]);
    expect(new TextDecoder('utf-16le').decode(result.bytes.subarray(2))).toBe('<?xml version="1.0" encoding="UTF-16"?><svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>');
  });

  it('does not touch <title> in another namespace, styles or scripts', () => {
    const src = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:o="urn:other"><o:title>keep</o:title><style>/* a comment in CSS */ rect{fill:red}</style><rect width="1" height="1"/></svg>';
    expect(analyze(svg(src)).fields).toEqual([]);
  });
});
