// File names: what they can reveal, and the names the clean copies are saved with.

import type { Format } from '../core';
import { t } from '../i18n';

/** A date in the name: IMG_20260501_102030, Screenshot 2026-05-01 at 10.20.30, WhatsApp Image 2026-05-01… */
const DATE = /(?:^|\D)(?:19[89]\d|20\d{2})([-_.]?)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:\D|$)/;

export function nameRevealsDate(name: string): boolean {
  return DATE.test(name);
}

export const EXTENSIONS: Record<Format, string> = {
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
  gif: 'gif',
  svg: 'svg',
  heic: 'heic',
  avif: 'avif',
  mp4: 'mp4',
  mov: 'mov',
};

export const MIME: Record<Format, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  avif: 'image/avif',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
};

export function isVideo(format: Format): boolean {
  return format === 'mp4' || format === 'mov';
}

/** `foto.jpg` → `foto-limpia.jpg` */
export function suffixed(name: string, suffix: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
}

/**
 * The name of a clean copy: the original one with a suffix, or a neutral one (`foto-3.jpg`) that
 * says nothing about when it was taken or who took it. `n` numbers the files of the list.
 */
export function outputName(original: string, format: Format, n: number, neutral: boolean, changed: boolean): string {
  if (neutral) return `${isVideo(format) ? t.names.video : t.names.image}-${n}.${EXTENSIONS[format]}`;
  return changed ? suffixed(original, t.suffix) : original;
}
