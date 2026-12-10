// Interface implemented by each file format (JPEG, PNG, WebP).

import type { C2paDetails } from './c2pa';
import type { Field, Format, WarningCode, WriteContext } from './types';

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
  /** Writes the file applying the decisions. Image data is copied byte for byte. */
  write(ctx: WriteContext): Uint8Array;
  /** The parts that define what the image looks like (pixels, color profile, animation). */
  essence(): Uint8Array[];
}

export function removedFn(ctx: WriteContext): (id: string) => boolean {
  return (id) => ctx.decisions.get(id) === 'remove';
}

export function anyRemoval(ctx: WriteContext): boolean {
  if (ctx.aiLabel) return true;
  for (const d of ctx.decisions.values()) if (d === 'remove') return true;
  return false;
}
