// Public API of the engine: analyze a file, plan what to remove, clean it and verify the result.

import { ascii, bytesEqual, hasAscii } from './bytes';
import { isAiSourceType, strongestSourceType } from './ai';
import type { ParsedFile } from './format';
import { loadAudio, looksLikeMpeg } from './audio';
import { parseGif } from './gif';
import { inspectOther, type Inspection } from './inspect';
import { isHeifStill, parseHeif } from './heif';
import { parseJpeg } from './jpeg';
import { loadBmff } from './mp4';
import { loadOffice } from './office';
import { loadOdf } from './odf';
import { parsePdfDocument } from './pdfclean';
import { parsePng } from './png';
import { materialize, type OutputPart, type Source } from './source';
import { looksLikeSvg, parseSvg } from './svg';
import { parseWebp } from './webp';
import {
  CorruptFileError,
  IncompleteFileError,
  REMOVABLE_KINDS,
  UnsupportedFormatError,
  type Analysis,
  type CleanOptions,
  type CleanResult,
  type Decisions,
  type Field,
  type Format,
  type Kind,
  type Media,
  type NoteCode,
  type Plan,
  type PresetId,
  type WarningCode,
} from './types';

export * from './types';
export { findSecrets, maskSecrets } from './secrets';
export { formatBytes } from './bytes';
export { crc32 } from './crc32';
export { isAiSourceType, isCaptureSourceType, sourceTypeTerm } from './ai';
export { blobSource, bytesSource, materialize, outputBlob, type OutputPart, type Patched, type Source } from './source';
export {
  detectFileType,
  extensionMismatch,
  extensionOf,
  fileType,
  misleadingName,
  typeOfExtension,
  type FileFamily,
  type FileType,
} from './filetype';
export type { ContentFinding, Inspection, InspectWarning } from './inspect';

export type DetectedFormat = Format | 'tiff' | 'pdf' | 'zip' | 'cr3' | 'unknown';

const HEIF_BRANDS = /^(heic|heix|hevc|hevx|heim|heis|hevm|hevs)$/;
const AVIF_BRANDS = /^(avif|avis)$/;

/** The kind of ISO media file, from its `ftyp` brands. */
function brandFormat(b: Uint8Array): DetectedFormat {
  const size = Math.min(b.length, ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0);
  const major = ascii(b, 8, 12);
  const compatible: string[] = [];
  for (let o = 16; o + 4 <= size; o += 4) compatible.push(ascii(b, o, o + 4));
  if (major === 'crx ') return 'cr3';
  if (major === 'qt  ') return 'mov';
  if (AVIF_BRANDS.test(major)) return 'avif';
  if (HEIF_BRANDS.test(major)) return 'heic';
  if (major === 'mif1' || major === 'msf1' || major === 'miaf') {
    if (compatible.some((c) => AVIF_BRANDS.test(c))) return 'avif';
    return 'heic';
  }
  if (compatible.includes('qt  ') && !compatible.some((c) => /^(isom|iso\d|mp4\d|avc1|dash)$/.test(c))) return 'mov';
  return 'mp4';
}

export function detectFormat(b: Uint8Array): DetectedFormat {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b.length >= 8 && b[0] === 0x89 && hasAscii(b, 'PNG', 1)) return 'png';
  if (b.length >= 12 && hasAscii(b, 'RIFF') && hasAscii(b, 'WEBP', 8)) return 'webp';
  if (b.length >= 12 && hasAscii(b, 'RIFF') && hasAscii(b, 'WAVE', 8)) return 'wav';
  if (hasAscii(b, 'fLaC')) return 'flac';
  // An ID3 tag starts most MP3 files (and a few FLAC ones: see loadAudio). Without it, the first frame.
  if (hasAscii(b, 'ID3') && b[3] >= 2 && b[3] <= 4) return 'mp3';
  if (looksLikeMpeg(b)) return 'mp3';
  if (hasAscii(b, 'GIF8')) return 'gif';
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a) || (b[0] === 0x4d && b[1] === 0x4d && b[3] === 0x2a)) return 'tiff';
  if (hasAscii(b, '%PDF')) return 'pdf';
  if (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'zip';
  if (hasAscii(b, 'ftyp', 4)) return brandFormat(b);
  // Old QuickTime files start with the movie or its data, without `ftyp`.
  if (b.length >= 8 && /^(moov|mdat|wide|free|skip|pnot)$/.test(ascii(b, 4, 8))) return 'mov';
  if (looksLikeSvg(b)) return 'svg';
  return 'unknown';
}

/** Formats read in parts, without loading the whole file. */
export function isStreamed(f: DetectedFormat): boolean {
  return f === 'mp4' || f === 'mov' || isAudio(f);
}

function isAudio(f: DetectedFormat): f is 'mp3' | 'flac' | 'wav' {
  return f === 'mp3' || f === 'flac' || f === 'wav';
}

const MEDIA: Record<Format, Media> = {
  jpeg: 'image', png: 'image', webp: 'image', gif: 'image', svg: 'image', heic: 'image', avif: 'image',
  mp4: 'video', mov: 'video', mp3: 'audio', flac: 'audio', wav: 'audio', docx: 'document', xlsx: 'document', pptx: 'document', pdf: 'document', odt: 'document', ods: 'document', odp: 'document',
};

/** Photos embedded in an SVG are parsed with the same code (raster formats only). */
function parseEmbedded(b: Uint8Array): ParsedFile | undefined {
  try {
    const f = detectFormat(b);
    return f === 'jpeg' || f === 'png' || f === 'webp' || f === 'gif' ? parse(b) : undefined;
  } catch {
    return undefined;
  }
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
    case 'gif':
      return parseGif(b);
    case 'svg':
      return parseSvg(b, { parseEmbedded });
    case 'heic':
    case 'avif':
      if (isHeifStill(b)) return parseHeif(b, f);
      throw new StreamedFormatError(f);
    case 'mp4':
    case 'mov':
    case 'mp3':
    case 'flac':
    case 'wav':
      throw new StreamedFormatError(f);
    case 'pdf':
      return parsePdfDocument(b, parseEmbedded);
    default:
      throw new UnsupportedFormatError(f);
  }
}

/** Thrown by `analyze` for formats that are read with `analyzeFile`. */
class StreamedFormatError extends Error {
  constructor(readonly detected: DetectedFormat) {
    super(`Use analyzeFile for ${detected}`);
  }
}

/** Analyzes a file that is in memory (any format but video). */
export function analyze(bytes: Uint8Array): Analysis {
  return summarize(parse(bytes), bytes, bytes.length);
}

/** Bytes read to tell the format. */
const HEAD = 4096;
/** Images are read whole; videos only around their media data. */
export const MAX_IMAGE_SIZE = 200 * 1024 * 1024;

export interface AnalyzeOptions {
  /**
   * For files read in parts (videos): also keep all their bytes, so that `clean` returns the cleaned
   * file whole in `bytes`. Default: when the file is at most MAX_IMAGE_SIZE. Without them, the cleaned
   * file is only described by `parts` (see `outputBlob`).
   */
  keepBytes?: boolean;
}

/**
 * Analyzes any supported file, reading videos in parts. A file that was cut off before its image
 * (see `Analysis.incomplete`) throws IncompleteFileError: it can only be inspected.
 */
export async function analyzeFile(src: Source, options: AnalyzeOptions = {}): Promise<Analysis> {
  const a = await analyzeWhole(src, options);
  if (a.incomplete) throw new IncompleteFileError();
  return a;
}

async function analyzeWhole(src: Source, options: AnalyzeOptions): Promise<Analysis> {
  const head = await src.read(0, Math.min(src.size, HEAD));
  let f = detectFormat(head);
  if (f === 'zip') {
    // Word, Excel, PowerPoint and OpenDocument files are ZIP archives: only their parts with metadata are read.
    const office = (await loadOffice(src, parseEmbedded, MAX_IMAGE_SIZE)) ?? (await loadOdf(src, parseEmbedded, MAX_IMAGE_SIZE));
    if (!office) throw new UnsupportedFormatError(f);
    const keep = (options.keepBytes ?? true) && src.size <= MAX_IMAGE_SIZE;
    return summarize(office, keep ? await src.read(0, src.size) : new Uint8Array(0), src.size);
  }
  if (f === 'unknown' && src.size <= MAX_IMAGE_SIZE && src.size > HEAD) f = detectFormat(await src.read(0, src.size));
  const streamed = isStreamed(f) || ((f === 'heic' || f === 'avif') && src.size > MAX_IMAGE_SIZE);
  if (!streamed) {
    if (src.size > MAX_IMAGE_SIZE) throw new CorruptFileError('File too big');
    const bytes = await src.read(0, src.size);
    try {
      return analyze(bytes);
    } catch (e) {
      if (!(e instanceof StreamedFormatError)) throw e;
    }
  }
  if (f !== 'mp4' && f !== 'mov' && f !== 'heic' && f !== 'avif' && !isAudio(f)) throw new UnsupportedFormatError(f);
  const parsed = isAudio(f) ? await loadAudio(src, f) : await loadBmff(src, f);
  const keep = (options.keepBytes ?? true) && src.size <= MAX_IMAGE_SIZE;
  const bytes = keep ? await src.read(0, src.size) : new Uint8Array(0);
  return summarize(parsed, bytes, src.size);
}

function summarize(parsed: ParsedFile, bytes: Uint8Array, size: number): Analysis {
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
  const media = parsed.media ?? MEDIA[parsed.format];
  // A thumbnail can show the picture before it was edited; the cover of a song cannot.
  if ((media === 'image' || media === 'video') && (fields.some((f) => f.kind === 'thumbnail') || parsed.c2pa?.personal.includes('thumbnail'))) warnings.add('thumbnail-may-differ');
  return {
    format: parsed.format,
    media,
    mime: parsed.mime,
    ext: parsed.ext,
    label: parsed.label,
    size,
    width: parsed.width,
    height: parsed.height,
    fields,
    content: parsed.content,
    c2pa: parsed.c2pa?.summary,
    ai: { detected, tools: [...tools], labelValue, cameraCapture: !!parsed.c2pa?.capture },
    warnings: [...warnings],
    location: parsed.location,
    internal: parsed,
    bytes,
    incomplete: parsed.incomplete,
  };
}

// ---------- presets ----------

const ALL: Kind[] = REMOVABLE_KINDS;

export const PRESETS: Record<Exclude<PresetId, 'custom'>, CleanOptions> = {
  /** Personal data goes; the AI label (and C2PA without personal data) stays when possible. */
  privacy: { remove: ALL.filter((k) => k !== 'ai-label' && k !== 'c2pa'), removeSensitive: true },
  /** Only where it was made (for photographers who keep camera data); secrets go too. */
  location: { remove: ['location'], removeSensitive: true },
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
  // A source of the label that goes: AI parameters, C2PA… or a block that held the label among other data (SVG metadata).
  const sourcesRemoved = a.fields.some(
    (f) => f.ai?.digitalSourceType && (f.ai.source !== 'xmp-label' || f.kind !== 'ai-label') && decisions.get(f.id) === 'remove',
  );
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
  if (a.incomplete) throw new IncompleteFileError();
  const p = plan(a, options);
  const removed = a.fields.filter((f) => p.decisions.get(f.id) === 'remove');
  const kept = a.fields.filter((f) => p.decisions.get(f.id) !== 'remove');
  const whole: OutputPart[] = [a.bytes.length === a.size ? a.bytes : { from: 0, to: a.size }];
  if (p.unchanged) return { bytes: a.bytes, parts: whole, size: a.size, changed: false, removed: [], kept, notes: ['nothing-to-remove'] };
  const notes = new Set<NoteCode>();
  if (p.c2paInvalidated) notes.add('c2pa-invalidated');
  const parsed = a.internal as ParsedFile;
  const out = parsed.write({ decisions: p.decisions, aiLabel: p.aiLabel, notes });
  const aiLabel = notes.has('ai-label-skipped') || notes.has('ai-label-unsupported') ? undefined : p.aiLabel;
  if (aiLabel) notes.add('ai-label-written');
  if (out instanceof Uint8Array) {
    return { bytes: out, parts: [out], size: out.length, changed: !bytesEqual(out, a.bytes), removed, kept, notes: [...notes], aiLabel };
  }
  // Videos: the cleaned file is pieces of the original plus new bytes.
  const inMemory = a.bytes.length === a.size;
  const bytes = inMemory ? materialize(out, a.bytes) : new Uint8Array(0);
  const changed = inMemory ? !bytesEqual(bytes, a.bytes) : out.size !== a.size || out.parts.some((x) => x instanceof Uint8Array);
  return { bytes, parts: out.parts, size: out.size, changed, removed, kept, notes: [...notes], aiLabel };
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

/**
 * Inspects a file Lookr cannot clean, read only: its real type, its metadata, and the keys and
 * personal paths inside. Photos found inside it are read with the same engine as the others.
 */
export function inspectFile(src: Source, name: string): Promise<Inspection> {
  return inspectOther(src, name, (b) => {
    try {
      return analyze(b);
    } catch {
      return undefined;
    }
  });
}
