// Analysis and cleaning of the generated test images (see scripts/make_fixtures.py).

import { describe, expect, it } from 'vitest';
import { analyze, clean, plan, PRESETS, verify, type Analysis, type CleanOptions } from '../src/core';
import { containsAscii, field, kinds, load } from './helpers';

const TRAINED = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia';
const COMPOSITE = 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia';

function run(name: string, options: CleanOptions) {
  const before = analyze(load(name));
  const result = clean(before, options);
  const after = analyze(result.bytes);
  return { before, result, after, check: verify(before, after) };
}

function only(...remove: CleanOptions['remove']): CleanOptions {
  return { remove, removeSensitive: false };
}

function label(a: Analysis): string | undefined {
  return a.fields.find((f) => f.key.endsWith('DigitalSourceType'))?.value;
}

describe('camera.jpg (photo with GPS, serial numbers, author, thumbnail and a hidden video)', () => {
  const a = analyze(load('camera.jpg'));

  it('finds what the photo reveals', () => {
    expect(a.format).toBe('jpeg');
    expect([a.width, a.height]).toEqual([320, 240]);
    expect(a.location?.lat).toBeCloseTo(40.41883, 4);
    expect(a.location?.lon).toBeCloseTo(-3.7035, 4);
    expect(field(a, 'SerialNumber')).toMatchObject({ kind: 'device', value: '032021001234' });
    expect(field(a, 'LensSerialNumber')?.kind).toBe('device');
    expect(field(a, 'OwnerName')).toMatchObject({ kind: 'author', value: 'María López' });
    expect(field(a, 'XPAuthor')?.value).toBe('María López');
    expect(field(a, 'UserComment')?.value).toBe('Contraseña del wifi: casa1234');
    expect(field(a, 'photoshop:City')).toMatchObject({ kind: 'location', value: 'Madrid' });
    expect(field(a, 'City')).toMatchObject({ kind: 'location', group: 'IPTC', value: 'Madrid' });
    expect(field(a, 'Caption-Abstract')?.value).toBe('Cumpleaños de Lucía en casa');
    expect(field(a, 'Comment')?.value).toBe('Editado en el PC de MARIA-PC');
    expect(field(a, 'Ducky')?.value).toBe('Quality: 80');
    expect(field(a, 'Iptc4xmpCore:CreatorContactInfo')?.secrets.map((s) => s.type)).toEqual(['email']);
    expect(field(a, 'ICC_Profile')?.kind).toBe('technical');
    expect(field(a, 'Orientation')).toMatchObject({ kind: 'technical', value: '6' });
  });

  it('shows the EXIF thumbnail and the video appended after the image', () => {
    const thumb = field(a, 'Thumbnail');
    expect(thumb?.preview?.mime).toBe('image/jpeg');
    expect(thumb?.preview?.bytes[0]).toBe(0xff);
    expect(field(a, 'TrailingData')).toMatchObject({ kind: 'hidden', value: 'video' });
    expect(a.warnings).toEqual(expect.arrayContaining(['hidden-video', 'thumbnail-may-differ']));
    expect(a.ai.detected).toBe(false);
  });

  it('privacy: keeps only what is needed to show the photo', () => {
    const { result, after, check } = run('camera.jpg', PRESETS.privacy);
    expect(check).toEqual({ imageIdentical: true, orientationKept: true });
    expect([...kinds(after)]).toEqual(['technical']);
    expect(field(after, 'Orientation')?.value).toBe('6');
    expect(field(after, 'ICC_Profile')).toBeDefined();
    expect(after.location).toBeUndefined();
    expect(after.warnings).toEqual([]);
    expect(result.bytes.length).toBeLessThan(a.size - 2000);
    for (const text of ['María', 'MARIA-PC', '032021001234', 'ftypmp42', 'Photoshop 3.0', 'Ducky']) {
      expect(containsAscii(result.bytes, text), text).toBe(false);
    }
  });

  it('removing only the location keeps the rest, and drops the MakerNote that cannot be moved safely', () => {
    const { result, after, check } = run('camera.jpg', only('location'));
    expect(check.imageIdentical).toBe(true);
    expect(after.location).toBeUndefined();
    expect(after.fields.filter((f) => f.kind === 'location')).toEqual([]);
    expect(field(after, 'SerialNumber')?.value).toBe('032021001234');
    expect(field(after, 'By-line')?.value).toBe('María López');
    expect(field(after, 'Thumbnail')?.preview).toBeDefined();
    expect(field(after, 'TrailingData')).toBeDefined();
    expect(field(after, 'MakerNote')).toBeUndefined();
    expect(result.notes).toEqual(expect.arrayContaining(['makernote-dropped', 'iptc-digest-dropped']));
  });

  it('the location preset: no position, camera data kept, keys and paths gone', () => {
    const { after, check } = run('camera.jpg', PRESETS.location);
    expect(check.imageIdentical).toBe(true);
    expect(after.location).toBeUndefined();
    expect(after.fields.filter((f) => f.kind === 'location')).toEqual([]);
    expect(field(after, 'Model')).toBeDefined();
    expect(field(after, 'SerialNumber')?.value).toBe('032021001234');
    expect(field(after, 'DateTimeOriginal')).toBeDefined();
    expect(after.fields.filter((f) => f.secrets.some((s) => s.severity !== 'low'))).toEqual([]);
  });

  it('the prompt preset leaves a photo without AI data untouched', () => {
    const result = clean(a, PRESETS.prompt);
    expect(result.changed).toBe(false);
    expect(result.notes).toEqual(['nothing-to-remove']);
    expect(result.bytes).toBe(a.bytes);
  });
});

describe('ai-a1111.png (Stable Diffusion WebUI parameters)', () => {
  const a = analyze(load('ai-a1111.png'));

  it('detects the generator and its parameters', () => {
    expect(a.ai).toMatchObject({ detected: true, tools: ['Stable Diffusion WebUI'], labelValue: TRAINED });
    expect(field(a, 'parameters')?.kind).toBe('ai-params');
    expect(field(a, 'ModifyDate')?.kind).toBe('dates');
    expect(a.warnings).toContain('invisible-watermark');
  });

  it('prompt preset: removes the parameters and keeps the AI label as IPTC XMP', () => {
    const { result, after, check } = run('ai-a1111.png', PRESETS.prompt);
    expect(check.imageIdentical).toBe(true);
    expect(result.aiLabel).toBe(TRAINED);
    expect(result.notes).toContain('ai-label-written');
    expect(field(after, 'parameters')).toBeUndefined();
    expect(field(after, 'ModifyDate')).toBeDefined();
    expect(label(after)).toBe(TRAINED);
    expect(after.ai.detected).toBe(true);
    expect(containsAscii(result.bytes, 'astronaut')).toBe(false);
  });

  it('everything: removes the label too', () => {
    const { result, after } = run('ai-a1111.png', PRESETS.everything);
    expect(result.aiLabel).toBeUndefined();
    expect(after.fields.map((f) => f.key)).toEqual(['ICC_Profile']);
    expect(after.ai.detected).toBe(false);
  });
});

describe('ai-comfyui.png (ComfyUI workflow with leaked keys)', () => {
  const a = analyze(load('ai-comfyui.png'));

  it('finds the keys, the webhook and the home folder inside the workflow', () => {
    expect(a.ai.tools).toEqual(['ComfyUI']);
    const workflow = field(a, 'workflow');
    expect(workflow?.where).toBe('zTXt');
    expect(workflow?.secrets.map((s) => s.type).sort()).toEqual(
      ['anthropic-key', 'discord-webhook', 'google-api-key', 'home-path', 'huggingface-token'].sort(),
    );
    expect(field(a, 'prompt')?.secrets.map((s) => s.type)).toEqual(['google-api-key']);
  });

  it('removes fields with leaked keys even when no kind is selected', () => {
    const { result, after } = run('ai-comfyui.png', { remove: [], removeSensitive: true });
    expect(result.removed.map((f) => f.key).sort()).toEqual(['prompt', 'workflow']);
    expect(after.fields.flatMap((f) => f.secrets)).toEqual([]);
    expect(containsAscii(result.bytes, 'AIzaSy')).toBe(false);
    expect(label(after)).toBe(TRAINED);
  });
});

describe('ai-novelai.png', () => {
  it('treats the Description as the prompt it is', () => {
    const a = analyze(load('ai-novelai.png'));
    expect(a.ai.tools).toEqual(['NovelAI']);
    expect(field(a, 'Description')?.kind).toBe('ai-params');
    const { after } = run('ai-novelai.png', PRESETS.prompt);
    expect(after.fields.map((f) => f.key).sort()).toEqual(['Iptc4xmpExt:DigitalSourceType', 'Software', 'Title']);
  });
});

describe('midjourney.png (XMP with IPTC label and the prompt in the description)', () => {
  it('keeps the existing label instead of writing a new one', () => {
    const a = analyze(load('midjourney.png'));
    expect(a.ai.tools).toEqual(['Midjourney']);
    expect(field(a, 'dc:description')?.kind).toBe('ai-params');
    expect(field(a, 'Iptc4xmpExt:DigitalSourceType')?.ai?.source).toBe('xmp-label');

    const { result, after } = run('midjourney.png', PRESETS.privacy);
    expect(result.aiLabel).toBeUndefined();
    expect(after.fields.map((f) => f.key)).toEqual(['Iptc4xmpExt:DigitalSourceType']);
    expect(containsAscii(result.bytes, 'xmptk')).toBe(false);
    expect(containsAscii(result.bytes, 'pablo_mj')).toBe(false);
  });

  it('prompt preset: removes only the prompt', () => {
    const { after } = run('midjourney.png', PRESETS.prompt);
    expect(after.fields.map((f) => f.key).sort()).toEqual(['Iptc4xmpExt:DigImageGUID', 'Iptc4xmpExt:DigitalSourceType', 'dc:creator', 'xmp:CreateDate']);
  });
});

describe('WebP', () => {
  function vp8xFlags(b: Uint8Array): number | undefined {
    return String.fromCharCode(...b.subarray(12, 16)) === 'VP8X' ? b[20] : undefined;
  }

  it('photo.webp: reads little-endian EXIF and XMP, and updates the VP8X flags', () => {
    const a = analyze(load('photo.webp'));
    expect(a.location?.lat).toBeCloseTo(40.41883, 4);
    expect(field(a, 'GPSLatitude')?.where).toBe('GPS');
    expect(vp8xFlags(a.bytes)! & 0x2c).toBe(0x2c); // ICC + EXIF + XMP

    const { result, after, check } = run('photo.webp', PRESETS.privacy);
    expect(check.imageIdentical).toBe(true);
    expect(vp8xFlags(result.bytes)! & 0x2c).toBe(0x28); // XMP gone; EXIF keeps the orientation
    expect(new DataView(result.bytes.buffer, result.bytes.byteOffset).getUint32(4, true)).toBe(result.bytes.length - 8);
    expect(field(after, 'ICC_Profile')).toBeDefined();
    expect(field(after, 'Orientation')?.value).toBe('6');
  });

  it('simple.webp: nothing to remove', () => {
    const a = analyze(load('simple.webp'));
    expect(a.fields).toEqual([]);
    expect(clean(a, PRESETS.everything).changed).toBe(false);
  });
});

describe('Content Credentials (C2PA)', () => {
  it('c2pa-ai.png: reads the manifest, the signer and the AI source type', () => {
    const a = analyze(load('c2pa-ai.png'));
    const m = a.c2pa!.manifests[0];
    expect(m).toMatchObject({ signer: 'Lookr Test AI Inc.', issuer: 'Lookr Test CA', generator: 'Lookr Test Generator 1.0', hasThumbnail: true });
    expect(m.actions).toEqual([{ action: 'c2pa.created', digitalSourceType: TRAINED, softwareAgent: 'Lookr Test Model' }]);
    expect(a.c2pa!.thumbnails[0].mime).toBe('image/jpeg');
    expect(a.ai).toMatchObject({ detected: true, labelValue: TRAINED });
  });

  it('privacy keeps a valid manifest without personal data, untouched', () => {
    const a = analyze(load('c2pa-ai.png'));
    const p = plan(a, PRESETS.privacy);
    expect(p.unchanged).toBe(true);
    expect(clean(a, PRESETS.privacy).bytes).toBe(a.bytes);
  });

  it('removing the manifest writes the AI label in XMP', () => {
    const { result, after } = run('c2pa-ai.png', only('c2pa'));
    expect(result.notes).toEqual(['ai-label-written']);
    expect(after.c2pa).toBeUndefined();
    expect(label(after)).toBe(TRAINED);
  });

  it('c2pa-camera.jpg: a camera manifest with location and identity goes with the privacy preset', () => {
    const a = analyze(load('c2pa-camera.jpg'));
    expect(a.ai.cameraCapture).toBe(true);
    expect(a.warnings).toContain('camera-credentials');
    expect(field(a, 'Content Credentials')?.contains?.sort()).toEqual(['author', 'location']);
    const { result, after } = run('c2pa-camera.jpg', PRESETS.privacy);
    expect(after.c2pa).toBeUndefined();
    expect(result.aiLabel).toBeUndefined();
    expect(result.notes).not.toContain('c2pa-invalidated');
  });

  it('any other change invalidates the signature, so the manifest is removed and the user is told', () => {
    const a = analyze(load('c2pa-camera.jpg'));
    const p = plan(a, only('camera'));
    expect(p.c2paInvalidated).toBe(true);
    const r = clean(a, only('camera'));
    expect(r.notes).toContain('c2pa-invalidated');
    expect(analyze(r.bytes).c2pa).toBeUndefined();
  });

  it('c2pa-edit.webp: an AI edit keeps the composite label when the manifest goes', () => {
    const a = analyze(load('c2pa-edit.webp'));
    expect(a.ai.labelValue).toBe(COMPOSITE);
    expect(a.c2pa!.manifests[0].ingredients).toEqual(['IMG_2041.jpg']);
    expect(a.warnings).toEqual(expect.arrayContaining(['durable-credentials', 'thumbnail-may-differ', 'invisible-watermark']));
    const { result, after, check } = run('c2pa-edit.webp', PRESETS.privacy);
    expect(check.imageIdentical).toBe(true);
    expect(result.aiLabel).toBe(COMPOSITE);
    expect(label(after)).toBe(COMPOSITE);
    expect(after.c2pa).toBeUndefined();
  });
});
