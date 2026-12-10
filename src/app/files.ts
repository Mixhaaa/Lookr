// The list of files the user added, and what Lookr did with each one.

import {
  analyze,
  clean,
  CorruptFileError,
  UnsupportedFormatError,
  verify,
  type Analysis,
  type CleanOptions,
  type CleanResult,
  type Verification,
} from '../core';
import { t } from '../i18n';
import { detectStealth, type StealthInfo } from './stealth';

export const MAX_SIZE = 200 * 1024 * 1024;

export interface Output {
  /** Options the output was made with: when they change, the output is out of date. */
  key: string;
  result: CleanResult;
  /** Re-analysis of the cleaned file (absent when nothing changed). */
  after?: Analysis;
  check?: Verification;
}

export interface FileItem {
  id: string;
  name: string;
  type: string;
  size: number;
  previewUrl?: string;
  status: 'reading' | 'ready' | 'error';
  error?: string;
  analysis?: Analysis;
  stealth?: StealthInfo;
  output?: Output;
}

const MIME: Record<string, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

let counter = 0;

export function newItem(file: File): FileItem {
  return { id: `f${++counter}`, name: file.name || 'imagen', type: file.type, size: file.size, status: 'reading' };
}

export function optionsKey(o: CleanOptions): string {
  return JSON.stringify([[...o.remove].sort(), o.removeSensitive]);
}

export function mimeOf(item: FileItem): string {
  return (item.analysis && MIME[item.analysis.format]) || item.type || 'application/octet-stream';
}

/** Reads and analyzes a file. Never throws: errors end up in the item. */
export async function loadFile(item: FileItem, file: File): Promise<FileItem> {
  if (file.size > MAX_SIZE) return { ...item, status: 'error', error: t.file.errors.tooBig };
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const analysis = analyze(bytes);
    const type = MIME[analysis.format];
    const previewUrl = URL.createObjectURL(new Blob([bytes], { type }));
    const stealth = analysis.format === 'png' ? await detectStealth(bytes, type) : undefined;
    return { ...item, status: 'ready', analysis, previewUrl, stealth, type };
  } catch (e) {
    let error: string = t.file.errors.unknown;
    if (e instanceof UnsupportedFormatError) error = t.file.errors.unsupported(e.detected);
    else if (e instanceof CorruptFileError) error = t.file.errors.corrupt;
    else console.error(e);
    return { ...item, status: 'error', error };
  }
}

export function cleanItem(item: FileItem, options: CleanOptions): Output {
  const a = item.analysis!;
  const key = optionsKey(options);
  const result = clean(a, options);
  if (!result.changed) return { key, result };
  const after = analyze(result.bytes);
  return { key, result, after, check: verify(a, after) };
}

export function currentOutput(item: FileItem, options: CleanOptions): Output | undefined {
  return item.output && item.output.key === optionsKey(options) ? item.output : undefined;
}
