// Interface implemented by each file format (JPEG, PNG, WebP, GIF, SVG, HEIF, MP4…).

import type { C2paDetails } from './c2pa';
import type { Patched } from './source';
import type { ContentFinding, Field, Format, Group, Kind, Media, SecretMatch, WarningCode, WriteContext } from './types';

export interface ParsedFile {
  format: Format;
  fields: Field[];
  warnings: WarningCode[];
  width?: number;
  height?: number;
  c2pa?: C2paDetails;
  location?: { lat: number; lon: number };
  /** EXIF orientation (1 = normal). */
  orientation: number;
  /**
   * Writes the file applying the decisions. Image data is copied byte for byte.
   * Videos are described as pieces of the original file plus new bytes (`Patched`).
   */
  write(ctx: WriteContext): Uint8Array | Patched;
  /** The parts that define what the image looks like (pixels, color profile, animation). */
  essence(): Uint8Array[];
  /** The file ends before its image data, or inside its metadata (see `Analysis.incomplete`). */
  incomplete?: boolean;
  /** When the format does not say it: an MP4 with only sound is audio (M4A). */
  media?: Media;
  /** Keys and personal paths in the content itself (a document's text), which cleaning leaves. */
  content?: ContentFinding[];
  /** See `Analysis.mime`. */
  mime?: string;
  ext?: string;
  label?: string;
}

export function removedFn(ctx: WriteContext): (id: string) => boolean {
  return (id) => ctx.decisions.get(id) === 'remove';
}

export function anyRemoval(ctx: WriteContext): boolean {
  if (ctx.aiLabel) return true;
  for (const d of ctx.decisions.values()) if (d === 'remove') return true;
  return false;
}

/** Order used to pick the kind of a block that holds several kinds of data. */
const KIND_ORDER: Kind[] = ['location', 'author', 'device', 'dates', 'ai-params', 'description', 'camera', 'software', 'thumbnail', 'hidden', 'other', 'ai-label'];

export function strongestKind(kinds: Iterable<Kind>): Kind {
  const set = new Set(kinds);
  return KIND_ORDER.find((k) => set.has(k)) ?? 'other';
}

/** One field for a block that is kept or removed as a whole (XMP in a video, SVG metadata…). */
export function compositeField(id: string, group: Group, key: string, where: string, parts: Field[], size?: number): Field {
  const kinds = new Set(parts.map((p) => p.kind).filter((k) => k !== 'technical'));
  if (!kinds.size) kinds.add('other');
  const kind = strongestKind(kinds);
  const secrets: SecretMatch[] = parts.flatMap((p) => p.secrets);
  const ai = parts.find((p) => p.ai?.source === 'xmp-label')?.ai ?? parts.find((p) => p.ai)?.ai;
  return {
    id,
    kind,
    group,
    key,
    where,
    value: parts.map((p) => `${p.key}: ${p.value}`).join('; '),
    secrets,
    size,
    contains: kinds.size > 1 ? [...kinds].filter((k) => k !== kind) : undefined,
    ai,
  };
}
