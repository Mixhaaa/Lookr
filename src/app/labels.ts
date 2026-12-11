// Display helpers: friendly names for metadata keys, icons per kind and per type of file, values.

import type { FunctionComponent } from 'preact';
import { sourceTypeTerm, type Field, type FileFamily, type Kind } from '../core';
import { formatSize, t, type Strings } from '../i18n';
import {
  IconAperture,
  IconArchive,
  IconCamera,
  IconClock,
  IconEyeOff,
  IconFile,
  IconFileText,
  IconFilm,
  IconImage,
  IconMail,
  IconMusic,
  IconPin,
  IconPresentation,
  IconQuestion,
  IconShield,
  IconSliders,
  IconSparkle,
  IconTable,
  IconTag,
  IconTerminal,
  IconText,
  IconType,
  IconUser,
  IconWindow,
} from './icons';

type IconC = FunctionComponent<{ size?: number }>;

export const KIND_ICONS: Record<Kind, IconC> = {
  location: IconPin,
  device: IconCamera,
  author: IconUser,
  dates: IconClock,
  software: IconWindow,
  description: IconText,
  camera: IconAperture,
  thumbnail: IconImage,
  'ai-params': IconSparkle,
  c2pa: IconShield,
  'ai-label': IconTag,
  hidden: IconEyeOff,
  other: IconQuestion,
  technical: IconSliders,
};

export const FAMILY_ICONS: Record<FileFamily, IconC> = {
  image: IconImage,
  raw: IconCamera,
  video: IconFilm,
  audio: IconMusic,
  document: IconFileText,
  spreadsheet: IconTable,
  presentation: IconPresentation,
  archive: IconArchive,
  program: IconTerminal,
  email: IconMail,
  text: IconText,
  font: IconType,
  ebook: IconFileText,
  data: IconTable,
  other: IconFile,
};

/** Order of kinds inside the "personal data" section. */
export const PRIVACY_KINDS: Kind[] = ['location', 'device', 'author', 'dates', 'description', 'software', 'camera', 'thumbnail', 'hidden', 'other'];
export const AI_KINDS: Kind[] = ['c2pa', 'ai-params', 'ai-label'];

const ODF_KEYS: Record<string, string> = { 'dc:creator': 'LastAuthor', 'dc:subject': 'Subject' };

let indexFor: Strings | undefined;
let lowerKeys = new Map<string, string>();

/** The friendly name of a key, in the current language (Vorbis and Matroska keys in any case). */
export function fieldLabel(f: Field): string {
  if (f.key.startsWith('TXXX:')) return f.key.slice(5);
  // Microsoft's sensitivity labels: MSIP_Label_<id>_Owner, _SetDate, _Name…
  const msip = /^MSIP_Label_[\w-]+?_(Enabled|SetDate|Method|Name|SiteId|ActionId|ContentBits|Owner|Application|Extended_MSFT_Method)$/.exec(f.key);
  if (msip) return `${t.keys['LabelInfo']} · ${msip[1]}`;
  // In OpenDocument, dc:creator is whoever saved it last (the first author is meta:initial-creator),
  // and dc:subject is the subject (elsewhere, in XMP, it holds the keywords).
  if (f.group === 'OpenDocument' && ODF_KEYS[f.key]) return t.keys[ODF_KEYS[f.key]];
  const exact = t.keys[f.key];
  if (exact) return exact;
  if (indexFor !== t) {
    indexFor = t;
    lowerKeys = new Map(Object.entries(t.keys).map(([k, v]) => [k.toLowerCase(), v]));
  }
  return lowerKeys.get(f.key.toLowerCase()) ?? f.key;
}

/** Fields people recognise first (latitude before GPSVersionID); otherwise the order in the file. */
function fieldRank(f: Field): number {
  if (/^(?:exif:)?GPS(?:Latitude|Longitude)$/.test(f.key)) return 0;
  if (/Ref$|^GPSVersionID$|^GPSMapDatum$/.test(f.key)) return 3;
  return fieldLabel(f) !== f.key ? 1 : 2;
}

export function sortFields(fields: Field[]): Field[] {
  return fields
    .map((f, i) => ({ f, i, r: fieldRank(f) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.f);
}

export function sourceTypeLabel(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  const term = sourceTypeTerm(uri);
  return t.sourceTypes[term] ?? term;
}

/** The value as shown: binary data shows its size; the AI label shows its meaning. */
export function displayValue(f: Field): string {
  if (isSourceTypeField(f)) return sourceTypeLabel(f.value) ?? f.value;
  if (f.key === 'TrailingData') {
    const what = t.field.trailing[f.value] ?? t.field.trailing.data;
    return f.size ? `${what} · ${formatSize(f.size)}` : what;
  }
  if (f.value) return f.size && f.kind === 'thumbnail' ? `${f.value} · ${formatSize(f.size)}` : f.value;
  if (f.preview) return f.size ? `JPEG · ${formatSize(f.size)}` : 'JPEG';
  if (f.size) return t.field.binary(formatSize(f.size));
  return '—';
}

export function isSourceTypeField(f: Field): boolean {
  return f.key.endsWith('DigitalSourceType');
}

/** "EXIF · GPS", "PNG · zTXt"; a WebP EXIF chunk is just "EXIF", not "EXIF · EXIF". */
export function whereLabel(f: Field): string {
  return f.where && f.where !== f.group ? `${f.group} · ${f.where}` : f.group;
}

/** Where in a file Lookr only inspects something was found: an entry of an archive, or the file's text. */
export function contentWhere(where: string): string {
  return t.inspect.where[where] ?? where;
}

export function mapUrl(lat: number, lon: number): string {
  const la = lat.toFixed(5);
  const lo = lon.toFixed(5);
  return `https://www.openstreetmap.org/?mlat=${la}&mlon=${lo}#map=16/${la}/${lo}`;
}
