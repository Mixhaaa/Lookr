import { describe, expect, it } from 'vitest';
import { setLang } from '../src/i18n';
import { nameRevealsDate, outputName, suffixed } from '../src/app/names';

describe('file names', () => {
  it('notices dates in the names phones and apps give', () => {
    for (const name of ['IMG_20260501_102030.jpg', 'PXL_20260501_102030123.jpg', 'Screenshot 2026-05-01 at 10.20.30.png', 'WhatsApp Image 2026-05-01 at 10.20.30.jpeg', 'VID-20260501-WA0001.mp4', 'photo_2026.05.01.jpg'])
      expect(nameRevealsDate(name), name).toBe(true);
    for (const name of ['IMG_4512.jpg', 'foto.jpg', 'DSC01234.JPG', '2026-13-45.png', 'v1.20260.jpg'])
      expect(nameRevealsDate(name), name).toBe(false);
  });

  it('adds the suffix before the extension', () => {
    expect(suffixed('foto.jpg', '-limpia')).toBe('foto-limpia.jpg');
    expect(suffixed('archivo', '-limpia')).toBe('archivo-limpia');
    expect(suffixed('.hidden', '-limpia')).toBe('.hidden-limpia');
  });

  it('neutral names say nothing but the kind of file and its number', () => {
    setLang('es', false);
    expect(outputName('IMG_20260501_102030.jpg', 'jpeg', 3, true, true)).toBe('foto-3.jpg');
    expect(outputName('VID_20260501.MOV', 'mov', 1, true, false)).toBe('video-1.mov');
    expect(outputName('IMG_20260501_102030.jpg', 'jpeg', 3, false, true)).toBe('IMG_20260501_102030-limpia.jpg');
    expect(outputName('limpia.jpg', 'jpeg', 1, false, false)).toBe('limpia.jpg');
    setLang('en', false);
    expect(outputName('IMG_1.heic', 'heic', 2, true, true)).toBe('photo-2.heic');
    expect(outputName('IMG_1.heic', 'heic', 2, false, true)).toBe('IMG_1-clean.heic');
  });
});
