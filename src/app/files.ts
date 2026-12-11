// The list of files the user added, and what Lookr did with each one. Files are read from the File
// itself (a video is never loaded whole), and clean copies are Blobs made from pieces of it.

import {
  analyzeFile,
  blobSource,
  clean,
  IncompleteFileError,
  ProtectedFileError,
  inspectFile,
  MAX_IMAGE_SIZE,
  outputBlob,
  UnsupportedFormatError,
  verify,
  type Analysis,
  type CleanOptions,
  type CleanResult,
  type Inspection,
  type Preview,
  type Verification,
} from '../core';
import { mimeOf } from './names';
import { detectStealth, type StealthInfo } from './stealth';

export interface Output {
  /** Options the output was made with: when they change, the output is out of date. */
  key: string;
  result: CleanResult;
  /** The clean file. */
  blob: Blob;
  /** True while the clean file is read back and compared with the original. */
  checking: boolean;
  /** Analysis of the clean file (absent when nothing changed, or when it could not be read). */
  after?: Analysis;
  check?: Verification;
}

export interface FileItem {
  id: string;
  name: string;
  size: number;
  file: File;
  status: 'reading' | 'ready' | 'error';
  error?: string;
  /** A file Lookr can clean. */
  analysis?: Analysis;
  /** Any other file, inspected read only. */
  inspection?: Inspection;
  /** Why a file of a type Lookr cleans could only be inspected. */
  inspectReason?: 'damaged' | 'incomplete' | 'too-big' | 'encrypted' | 'signed';
  /** Picture for the card: the file itself, or an image found inside it (a cover, a thumbnail). */
  previewUrl?: string;
  previewKind?: 'image' | 'video';
  stealth?: StealthInfo;
  output?: Output;
}

let counter = 0;

export function newItem(file: File): FileItem {
  return { id: `f${++counter}`, name: file.name || 'archivo', size: file.size, file, status: 'reading' };
}

export function optionsKey(o: CleanOptions): string {
  return JSON.stringify([[...o.remove].sort(), o.removeSensitive]);
}

/** Pictures a browser can show, for files that are only inspected. */
const SHOWABLE: Record<string, string> = { bmp: 'image/bmp', ico: 'image/x-icon', jxl: 'image/jxl', apng: 'image/apng' };

function previewOf(inspection: Inspection, file: File): Pick<FileItem, 'previewUrl' | 'previewKind'> {
  const mime = SHOWABLE[inspection.type.id];
  if (mime) return { previewUrl: URL.createObjectURL(new Blob([file], { type: mime })), previewKind: 'image' };
  const inner: Preview | undefined = inspection.fields.find((f) => f.preview && (f.kind === 'thumbnail' || f.kind === 'location'))?.preview;
  if (inner) return { previewUrl: URL.createObjectURL(new Blob([inner.bytes as Uint8Array<ArrayBuffer>], { type: inner.mime })), previewKind: 'image' };
  return {};
}

/** Picture for the card of a file Lookr cleans: the file itself, or the cover of a song. */
function cleanPreview(a: Analysis, file: File, type: string): Pick<FileItem, 'previewUrl' | 'previewKind'> {
  if (a.media === 'image' || a.media === 'video') return { previewUrl: URL.createObjectURL(new Blob([file], { type })), previewKind: a.media };
  const cover = a.fields.find((f) => f.preview && f.kind === 'thumbnail')?.preview;
  if (cover) return { previewUrl: URL.createObjectURL(new Blob([cover.bytes as Uint8Array<ArrayBuffer>], { type: cover.mime })), previewKind: 'image' };
  return {};
}

/** Reads a file: analysis if Lookr can clean it, inspection otherwise. Never throws. */
export async function loadFile(item: FileItem): Promise<FileItem> {
  const src = blobSource(item.file);
  let reason: FileItem['inspectReason'];
  try {
    const analysis = await analyzeFile(src, { keepBytes: false });
    const type = mimeOf(analysis);
    const stealth = analysis.format === 'png' ? await detectStealth(analysis.bytes, type) : undefined;
    return { ...item, status: 'ready', analysis, stealth, ...cleanPreview(analysis, item.file, type) };
  } catch (e) {
    if (!(e instanceof UnsupportedFormatError)) {
      if (item.size <= MAX_IMAGE_SIZE) console.warn(e);
      reason =
        item.size > MAX_IMAGE_SIZE ? 'too-big' : e instanceof ProtectedFileError ? e.reason : e instanceof IncompleteFileError ? 'incomplete' : 'damaged';
    }
  }
  // Any other file, or one that cannot be cleaned: what it is and what it reveals, read only.
  try {
    const inspection = await inspectFile(src, item.name);
    return { ...item, status: 'ready', inspection, inspectReason: reason, ...previewOf(inspection, item.file) };
  } catch (e) {
    console.error(e);
    return { ...item, status: 'error', error: 'unknown' };
  }
}

/** Cleans a file. Synchronous, so that the share sheet can open in the same click. */
export function cleanItem(item: FileItem, options: CleanOptions): Output {
  const a = item.analysis!;
  const key = optionsKey(options);
  const result = clean(a, options);
  const type = mimeOf(a);
  let blob: Blob;
  if (!result.changed) blob = new Blob([item.file], { type });
  else if (result.bytes.length === result.size) blob = new Blob([result.bytes as Uint8Array<ArrayBuffer>], { type });
  else blob = outputBlob(result, item.file, type);
  return { key, result, blob, checking: result.changed };
}

/** Reads the clean file back: what is left in it, and whether the picture (and sound) are identical. */
export async function checkOutput(item: FileItem, out: Output): Promise<Output> {
  if (!out.result.changed) return { ...out, checking: false };
  try {
    const after = await analyzeFile(blobSource(out.blob), { keepBytes: false });
    return { ...out, checking: false, after, check: verify(item.analysis!, after) };
  } catch (e) {
    console.error(e);
    return { ...out, checking: false };
  }
}

export function currentOutput(item: FileItem, options: CleanOptions): Output | undefined {
  return item.output && item.output.key === optionsKey(options) ? item.output : undefined;
}

export function releaseItem(item: FileItem): void {
  if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
}
