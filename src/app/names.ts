// File names: what they can reveal, and the names the clean copies are saved with.

import type { Analysis, Format } from '../core';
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
  mp3: 'mp3',
  flac: 'flac',
  wav: 'wav',
  docx: 'docx',
  xlsx: 'xlsx',
  pptx: 'pptx',
  pdf: 'pdf',
  odt: 'odt',
  ods: 'ods',
  odp: 'odp',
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
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  wav: 'audio/wav',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
};

type Described = Pick<Analysis, 'format' | 'media' | 'mime' | 'ext' | 'label'>;

/** The type of a file as the browser and the share sheet need it (an MP4 with only sound is audio/mp4). */
export function mimeOf(a: Described): string {
  if (a.mime) return a.mime;
  return a.format === 'mp4' && a.media === 'audio' ? 'audio/mp4' : MIME[a.format];
}

export function extensionFor(a: Described): string {
  if (a.ext) return a.ext;
  return a.format === 'mp4' && a.media === 'audio' ? 'm4a' : EXTENSIONS[a.format];
}

/** The format as people know it: JPEG, M4A, Word… */
export function formatLabel(a: Described): string {
  return a.label ?? (extensionFor(a) === 'm4a' ? 'M4A' : a.format.toUpperCase());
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
export function outputName(original: string, a: Described, n: number, neutral: boolean, changed: boolean): string {
  if (neutral) return `${t.names[a.media]}-${n}.${extensionFor(a)}`;
  return changed ? suffixed(original, t.suffix) : original;
}
