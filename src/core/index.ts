// Public API of the engine: analyze a file, plan what to remove, clean it and verify the result.

import { ascii, bytesEqual, hasAscii } from './bytes';
import { isAiSourceType, strongestSourceType } from './ai';
import type { ParsedFile } from './format';
import { parseJpeg } from './jpeg';
import { parsePng } from './png';
import { parseWebp } from './webp';
import {
  REMOVABLE_KINDS,
  UnsupportedFormatError,
  type Analysis,
  type CleanOptions,
  type CleanResult,
  type Decisions,
  type Field,
  type Format,
  type Kind,
  type NoteCode,
  type Plan,
  type PresetId,
  type WarningCode,
} from './types';

export * from './types';
export { findSecrets, maskSecrets } from './secrets';
export { formatBytes } from './bytes';
export { isAiSourceType, isCaptureSourceType, sourceTypeTerm } from './ai';

export type DetectedFormat = Format | 'gif' | 'heic' | 'avif' | 'tiff' | 'pdf' | 'zip' | 'mp4' | 'svg' | 'unknown';

export function detectFormat(b: Uint8Array): DetectedFormat {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b[0] === 0x89 && hasAscii(b, 'PNG', 1)) return 'png';
  if (b.length >= 12 && hasAscii(b, 'RIFF') && hasAscii(b, 'WEBP', 8)) return 'webp';
  if (hasAscii(b, 'GIF8')) return 'gif';
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 0x2a)) return 'tiff';
  if (hasAscii(b, '%PDF')) return 'pdf';
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'zip';
  if (hasAscii(b, 'ftyp', 4)) {
    const brand = ascii(b, 8, 12);
    if (/^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(brand)) return 'heic';
    if (/^avi[fs]$/.test(brand)) return 'avif';
    return 'mp4';
  }
  const head = ascii(b, 0, Math.min(b.length, 256)).trimStart();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
  return 'unknown';
}

function parse(b: Uint8Array): ParsedFile {
  const f = detectFormat(b);
  switch (f) {
    case 'jpeg':
      return parseJpeg(b);
    case 'png':
      return parsePng(b);
    case 'webp':
      return parseWebp(b);
    default:
      throw new UnsupportedFormatError(f);
  }
}

export function analyze(bytes: Uint8Array): Analysis {
  const parsed = parse(bytes);
  const fields = parsed.fields;
  const tools = new Set<string>();
  for (const f of fields) if (f.ai?.tool) tools.add(f.ai.tool);
  for (const t of parsed.c2pa?.tools ?? []) tools.add(t);
  // The label to keep: an explicit XMP label first, then Content Credentials, then what the other metadata implies.
  const labelValue =
    strongestSourceType(fields.filter((f) => f.ai?.source === 'xmp-label').map((f) => f.ai?.digitalSourceType)) ??
    strongestSourceType([parsed.c2pa?.sourceType]) ??
    strongestSourceType(fields.map((f) => f.ai?.digitalSourceType));
  const detected = tools.size > 0 || isAiSourceType(labelValue) || fields.some((f) => isAiSourceType(f.ai?.digitalSourceType));
  const warnings = new Set<WarningCode>(parsed.warnings);
  if (detected) warnings.add('invisible-watermark');
  if (fields.some((f) => f.kind === 'c2pa' && f.group === 'XMP' && /^https?:\/\//i.test(f.value.trim()))) warnings.add('remote-credentials');
  const manifests = parsed.c2pa?.summary.manifests ?? [];
  if (manifests.some((m) => m.hasSoftBinding || /adobe/i.test(m.signer ?? '') || /adobe/i.test(m.generator ?? ''))) warnings.add('durable-credentials');
  if (parsed.c2pa?.capture) warnings.add('camera-credentials');
  if (fields.some((f) => f.kind === 'thumbnail') || parsed.c2pa?.personal.includes('thumbnail')) warnings.add('thumbnail-may-differ');
  return {
    format: parsed.format,
    size: bytes.length,
    width: parsed.width,
    height: parsed.height,
    fields,
    c2pa: parsed.c2pa?.summary,
    ai: { detected, tools: [...tools], labelValue, cameraCapture: !!parsed.c2pa?.capture },
    warnings: [...warnings],
    location: parsed.location,
    internal: parsed,
    bytes,
  };
}

// ---------- presets ----------

const ALL: Kind[] = REMOVABLE_KINDS;

export const PRESETS: Record<Exclude<PresetId, 'custom'>, CleanOptions> = {
  /** Personal data goes; the AI label (and C2PA without personal data) stays when possible. */
  privacy: { remove: ALL.filter((k) => k !== 'ai-label' && k !== 'c2pa'), removeSensitive: true },
  /** Only prompts, generation settings, workflows and secrets. */
  prompt: { remove: ['ai-params'], removeSensitive: true },
  /** Everything that is not needed to show the image. */
  everything: { remove: [...ALL], removeSensitive: true },
};

function shouldRemove(f: Field, remove: Set<Kind>, sensitive: boolean): boolean {
  if (f.kind === 'technical') return false;
  // Keys, tokens, home paths… always go. Emails and private IPs are shown but follow their kind.
  if (sensitive && f.secrets.some((s) => s.severity !== 'low')) return true;
  if (remove.has(f.kind)) return true;
  return !!f.contains?.some((k) => remove.has(k));
}

/** Works out what cleaning with `options` would do, without writing anything. */
export function plan(a: Analysis, options: CleanOptions): Plan {
  const remove = new Set(options.remove.filter((k) => k !== 'technical'));
  const decisions: Decisions = new Map();
  for (const f of a.fields) decisions.set(f.id, shouldRemove(f, remove, options.removeSensitive) ? 'remove' : 'keep');

  const keepLabel = !remove.has('ai-label');
  const xmpLabelKept = a.fields.some((f) => f.ai?.source === 'xmp-label' && decisions.get(f.id) === 'keep');
  // The embedded manifest and any XMP link to it (dcterms:provenance) stand or fall together.
  const c2pa = a.fields.filter((f) => f.kind === 'c2pa');
  const othersChange = a.fields.some((f) => f.kind !== 'c2pa' && decisions.get(f.id) === 'remove');

  let aiLabel: string | undefined;
  const sourcesRemoved = a.fields.some((f) => f.ai?.digitalSourceType && f.ai.source !== 'xmp-label' && decisions.get(f.id) === 'remove');
  if (keepLabel && a.ai.labelValue && !xmpLabelKept && sourcesRemoved) aiLabel = a.ai.labelValue;

  // Any change breaks the C2PA signature (it covers the whole file), so a kept manifest would be invalid.
  let c2paInvalidated = false;
  const c2paKept = c2pa.filter((f) => decisions.get(f.id) === 'keep');
  if (c2paKept.length && (othersChange || aiLabel || c2paKept.length < c2pa.length)) {
    c2paInvalidated = c2paKept.length === c2pa.length;
    for (const f of c2paKept) decisions.set(f.id, 'remove');
  }
  if (c2pa.some((f) => decisions.get(f.id) === 'remove') && keepLabel && a.ai.labelValue && !xmpLabelKept) aiLabel = a.ai.labelValue;

  const unchanged = !aiLabel && ![...decisions.values()].includes('remove');
  return { decisions, aiLabel, c2paInvalidated, unchanged };
}

export function clean(a: Analysis, options: CleanOptions): CleanResult {
  const p = plan(a, options);
  const removed = a.fields.filter((f) => p.decisions.get(f.id) === 'remove');
  const kept = a.fields.filter((f) => p.decisions.get(f.id) !== 'remove');
  if (p.unchanged) return { bytes: a.bytes, changed: false, removed: [], kept, notes: ['nothing-to-remove'] };
  const notes = new Set<NoteCode>();
  if (p.c2paInvalidated) notes.add('c2pa-invalidated');
  const parsed = a.internal as ParsedFile;
  const bytes = parsed.write({ decisions: p.decisions, aiLabel: p.aiLabel, notes });
  if (p.aiLabel) notes.add('ai-label-written');
  return { bytes, changed: !bytesEqual(bytes, a.bytes), removed, kept, notes: [...notes], aiLabel: p.aiLabel };
}

export interface Verification {
  /** The image data (pixels, color profile, animation) is byte-for-byte the same. */
  imageIdentical: boolean;
  orientationKept: boolean;
}

export function verify(original: Analysis, cleaned: Analysis): Verification {
  const a = (original.internal as ParsedFile).essence();
  const b = (cleaned.internal as ParsedFile).essence();
  const imageIdentical = a.length === b.length && a.every((x, i) => bytesEqual(x, b[i]));
  const orientationKept = (original.internal as ParsedFile).orientation === (cleaned.internal as ParsedFile).orientation;
  return { imageIdentical, orientationKept };
}
