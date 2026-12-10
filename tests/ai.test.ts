import { describe, expect, it } from 'vitest';
import { detectGenerationText } from '../src/core/ai';

// Shortened versions of what each tool writes into the image. Prompts and values are made up.
const tool = (key: string, text: string) => detectGenerationText(key, text)?.tool;

describe('detectGenerationText', () => {
  it('recognises Stable Diffusion WebUI and Forge parameters', () => {
    const a1111 = 'a cat in a hat\nNegative prompt: blurry\nSteps: 20, Sampler: Euler a, CFG scale: 7, Seed: 1, Size: 512x512, Model: sd15';
    expect(tool('parameters', a1111)).toBe('Stable Diffusion WebUI');
    expect(tool('parameters', `${a1111}, Version: f2.0.1v1.10.1-previous-313`)).toBe('Stable Diffusion WebUI Forge');
    // The same text in an EXIF comment (JPEG and WebP exports).
    expect(tool('UserComment', a1111)).toBe('Stable Diffusion WebUI');
  });

  it('recognises ComfyUI prompts and workflows', () => {
    expect(tool('prompt', '{"3": {"class_type": "KSampler", "inputs": {"seed": 1}}}')).toBe('ComfyUI');
    expect(tool('workflow', '{"last_node_id": 9, "nodes": [], "links": []}')).toBe('ComfyUI');
  });

  it('recognises SwarmUI, Fooocus and InvokeAI', () => {
    expect(tool('parameters', '{"sui_image_params": {"prompt": "a cat", "seed": 1}, "sui_extra_data": {}}')).toBe('SwarmUI');
    expect(tool('parameters', '{"prompt": "a cat", "steps": 30, "version": "Fooocus v2.5.5"}')).toBe('Fooocus');
    expect(tool('fooocus_scheme', 'fooocus')).toBe('Fooocus');
    expect(tool('invokeai_metadata', '{"positive_prompt": "a cat", "seed": 1}')).toBe('InvokeAI');
    expect(tool('sd-metadata', '{"model": "stable diffusion", "image": {"prompt": [{"prompt": "a cat"}]}}')).toBe('InvokeAI');
  });

  it('tells Draw Things and NovelAI apart', () => {
    expect(tool('exif:UserComment', '{"c": "a cat", "uc": "blurry", "sampler": "DPM++ 2M Karras", "seed": 1, "steps": 20}')).toBe('Draw Things');
    expect(tool('Comment', '{"prompt": "a cat", "steps": 28, "seed": 1, "uc": "lowres", "sampler": "k_euler"}')).toBe('NovelAI');
    expect(tool('Software', 'NovelAI')).toBe('NovelAI');
  });

  it('recognises Midjourney descriptions', () => {
    expect(tool('Description', 'a cat in a hat --ar 16:9 --v 7 Job ID: 0f6b6c1e-1234-4abc-9def-0123456789ab')).toBe('Midjourney');
  });

  it('labels every match as trained AI media', () => {
    expect(detectGenerationText('parameters', 'a cat\nSteps: 20, Sampler: Euler, Seed: 1')?.digitalSourceType).toBe(
      'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
    );
  });

  it('leaves ordinary text alone', () => {
    for (const [key, text] of [
      ['Comment', 'Cumpleaños de Lucía'],
      ['Description', 'Sunset over Madrid, shot on a tripod'],
      ['UserComment', '{"rating": 5, "album": "Vacaciones"}'],
      ['Software', 'Adobe Photoshop 26.0 (Windows)'],
      ['Title', 'Steps: 20 to the beach'],
    ]) {
      expect(detectGenerationText(key, text), `${key}: ${text}`).toBeUndefined();
    }
  });
});
