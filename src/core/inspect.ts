// Files Lookr cannot clean are still inspected, read only: what they really are (whatever their
// name says), and the personal data, keys and paths inside them.

import { Gunzip } from 'fflate';
import { detectAiTool, detectGenerationText } from './ai';
import { parseId3v1, parseId3v2, readFlacTags, readOggTags, readRiffTags, type Tag } from './audiotags';
import { iso6709 } from './bmff';
import { ascii, concat, decodeLatin1, decodeUtf16, decodeUtf8, u16be, u16le, u32be, u32le } from './bytes';
import { readMatroskaTags } from './ebml';
import { exifFields, gpsCoordinates, parseExif } from './exif';
import {
  detectFileType,
  extensionMismatch,
  extensionOf,
  fileType,
  isRunnable,
  misleadingName,
  typeOfExtension,
  type FileType,
} from './filetype';
import { strongestKind } from './format';
import { openOle, readMsgProperties, readPropertySet, type OleProperty } from './ole';
import { parsePdf, pdfDate } from './pdf';
import { findSecrets } from './secrets';
import { bytesSource, type Source } from './source';
import type { Analysis, ContentFinding, Field, Group, Kind } from './types';
import { decodeEntities } from './xml';
import { parseXmp, xmpFields } from './xmp';
import { openZip, type ZipArchive, type ZipEntry } from './zipread';

export type InspectWarning =
  /** The name says one type, the content is another. */
  | 'extension-mismatch'
  /** The name hides a program. */
  | 'disguised-program'
  /** A double extension (`factura.pdf.exe`) or a mark that reverses the end of the name. */
  | 'misleading-name'
  /** Opening it runs code. */
  | 'runnable'
  | 'macros'
  | 'pdf-javascript'
  | 'encrypted'
  /** Hidden macOS files (`__MACOSX`, `.DS_Store`) in an archive. */
  | 'mac-metadata'
  /** The file is too big: only parts of it were read. */
  | 'partial';

export type { ContentFinding };

export interface Inspection {
  name: string;
  size: number;
  /** Extension of the name, lowercase, without the dot. */
  ext: string;
  type: FileType;
  /** What the extension claims, when it is something else. */
  claimed?: FileType;
  /** Metadata found, by kind (as for the files Lookr cleans). */
  fields: Field[];
  /** Keys, personal paths and addresses found in the content. */
  content: ContentFinding[];
  warnings: InspectWarning[];
  location?: { lat: number; lon: number };
  ai: { detected: boolean; tools: string[] };
}

/** Analyzes a photo found inside the file, with the engine used for the files Lookr cleans. */
export type EmbeddedAnalyzer = (bytes: Uint8Array) => Analysis | undefined;

const READ_WHOLE = 200 * 1024 * 1024;
const PDF_WHOLE = 64 * 1024 * 1024;
const TEXT_SCAN = 8 * 1024 * 1024;
const BINARY_SCAN = 16 * 1024 * 1024;
const MAX_PHOTOS = 40;
const PHOTO_LIMIT = 32 * 1024 * 1024;
const PREVIEW_LIMIT = 2 * 1024 * 1024;

class Report {
  fields: Field[] = [];
  content: ContentFinding[] = [];
  warnings = new Set<InspectWarning>();
  location?: { lat: number; lon: number };
  tools = new Set<string>();
  ai = false;
  photos = 0;
  private n = 0;

  constructor(readonly embedded: EmbeddedAnalyzer) {}

  id(): string {
    return `i${this.n++}`;
  }

  add(group: Group, key: string, value: string, kind: Kind, extra: Partial<Field> = {}): Field | undefined {
    const v = value.trim();
    if (!v && !extra.preview && !extra.size) return undefined;
    const f: Field = { id: this.id(), group, key, value: v, kind, secrets: findSecrets(v), ...extra };
    if (kind === 'software') {
      const tool = detectAiTool(v);
      if (tool) f.ai = { source: 'software', tool };
    } else if (kind === 'description' || kind === 'other') {
      const gen = detectGenerationText('comment', v);
      if (gen) {
        f.kind = 'ai-params';
        f.ai = gen;
      }
    }
    if (f.ai) {
      this.ai = true;
      if (f.ai.tool) this.tools.add(f.ai.tool);
    }
    if (kind === 'location' && !this.location) this.location = iso6709(v);
    this.fields.push(f);
    return f;
  }

  addFields(list: Field[]): void {
    for (const f of list) {
      this.fields.push({ ...f, id: this.id() });
      if (f.ai?.tool) this.tools.add(f.ai.tool);
      if (f.ai) this.ai = true;
    }
  }

  scan(where: string, text: string, all: boolean): void {
    const secrets = findSecrets(text).filter((s) => all || s.severity !== 'low');
    if (secrets.length) this.content.push({ where, secrets });
  }

  /** What was found in the content, without what a field already shows. */
  findings(): ContentFinding[] {
    const shown = new Set(this.fields.flatMap((f) => f.secrets.map((s) => `${s.type}\0${s.masked}`)));
    return this.content
      .map((c) => ({ where: c.where, secrets: c.secrets.filter((s) => !shown.has(`${s.type}\0${s.masked}`)) }))
      .filter((c) => c.secrets.length);
  }

  xmp(packet: Uint8Array, where: string): void {
    try {
      this.addFields(xmpFields(parseXmp(packet, this.id()), 'XMP', where));
    } catch {
      // Not XML after all.
    }
  }

  /** A photo inside the file: what it reveals, summed up in one field. */
  photo(bytes: Uint8Array, group: Group, key: string): void {
    if (this.photos >= MAX_PHOTOS || bytes.length > PHOTO_LIMIT) return;
    this.photos++;
    const a = this.embedded(bytes);
    if (!a) return;
    const personal = a.fields.filter((f) => f.kind !== 'technical');
    if (a.ai.detected) {
      this.ai = true;
      for (const t of a.ai.tools) this.tools.add(t);
    }
    if (!personal.length) return;
    if (a.location && !this.location) this.location = a.location;
    const kinds = [...new Set(personal.map((f) => f.kind))];
    const pick = (k: Kind) => personal.find((f) => f.kind === k);
    const parts: string[] = [];
    if (a.location) parts.push(`GPS ${a.location.lat.toFixed(5)}, ${a.location.lon.toFixed(5)}`);
    for (const k of ['ai-params', 'c2pa', 'device', 'author', 'dates', 'software'] as Kind[]) {
      const f = pick(k);
      if (f) parts.push(`${f.key}: ${f.value.slice(0, 80)}`);
    }
    const mime = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' }[a.format as string];
    this.fields.push({
      id: this.id(),
      group,
      key,
      kind: strongestKind(kinds),
      value: parts.join(' · '),
      where: a.format.toUpperCase(),
      secrets: personal.flatMap((f) => f.secrets),
      contains: kinds,
      ai: personal.find((f) => f.ai)?.ai,
      preview: mime && bytes.length <= PREVIEW_LIMIT ? { mime, bytes } : undefined,
    });
  }
}

function latin1(b: Uint8Array): string {
  return decodeLatin1(b);
}

/** Readable text inside a binary file: runs of ASCII and of UTF-16 characters. */
export function printableText(b: Uint8Array, min = 6, max = TEXT_SCAN): string {
  const parts: string[] = [];
  let total = 0;
  const push = (s: string) => {
    if (total < max) {
      parts.push(s);
      total += s.length;
    }
  };
  let start = -1;
  for (let i = 0; i <= b.length; i++) {
    const c = i < b.length ? b[i] : 0;
    if ((c >= 0x20 && c < 0x7f) || c === 9) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      if (i - start >= min) push(latin1(b.subarray(start, i)));
      start = -1;
    }
  }
  for (const align of [0, 1]) {
    let run = '';
    for (let i = align; i + 1 < b.length; i += 2) {
      const c = b[i];
      if (b[i + 1] === 0 && ((c >= 0x20 && c < 0x7f) || c === 9)) run += String.fromCharCode(c);
      else {
        if (run.length >= min) push(run);
        run = '';
      }
    }
    if (run.length >= min) push(run);
  }
  return parts.join('\n');
}

/** `JPEG · 600×600` for a picture kept inside a file (a cover, a thumbnail). */
export function pictureLabel(b: Uint8Array): string {
  let format = '';
  let w = 0;
  let h = 0;
  if (b[0] === 0xff && b[1] === 0xd8) {
    format = 'JPEG';
    for (let p = 2; p + 9 < b.length && b[p] === 0xff; ) {
      const m = b[p + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        h = u16be(b, p + 5);
        w = u16be(b, p + 7);
        break;
      }
      p += 2 + u16be(b, p + 2);
    }
  } else if (ascii(b, 1, 4) === 'PNG') {
    format = 'PNG';
    w = u32be(b, 16);
    h = u32be(b, 20);
  } else if (ascii(b, 0, 3) === 'GIF') {
    format = 'GIF';
    w = u16le(b, 6);
    h = u16le(b, 8);
  } else if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') {
    format = 'WebP';
    const chunk = ascii(b, 12, 16);
    if (chunk === 'VP8X') {
      w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
      h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
    } else if (chunk === 'VP8 ') {
      w = u16le(b, 26) & 0x3fff;
      h = u16le(b, 28) & 0x3fff;
    } else if (chunk === 'VP8L') {
      const bits = u32le(b, 21);
      w = (bits & 0x3fff) + 1;
      h = ((bits >> 14) & 0x3fff) + 1;
    }
  }
  return [format, w && h ? `${w}×${h}` : ''].filter(Boolean).join(' · ');
}

function decodeText(b: Uint8Array): string {
  if (b[0] === 0xff && b[1] === 0xfe) return decodeUtf16(b.subarray(2, b.length - (b.length % 2)), true);
  if (b[0] === 0xfe && b[1] === 0xff) return decodeUtf16(b.subarray(2, b.length - (b.length % 2)), false);
  return decodeUtf8(b);
}

/** Simple XML elements `<prefix:Name attr="…">text</prefix:Name>` with their text. */
function xmlElements(xml: string): Array<{ name: string; local: string; attrs: string; text: string }> {
  const out: Array<{ name: string; local: string; attrs: string; text: string }> = [];
  const re = /<(([\w.-]+:)?([\w.-]+))(\s[^>]*)?>([^<]*)<\/\1>/g;
  for (let m = re.exec(xml); m && out.length < 5000; m = re.exec(xml)) out.push({ name: m[1], local: m[3], attrs: m[4] ?? '', text: decodeEntities(m[5]).trim() });
  return out;
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name.replace(':', '\\:')}="([^"]*)"`).exec(attrs);
  return m ? decodeEntities(m[1]) : undefined;
}

/** Names with how many times each appears: `María López (3), Juan (1)`. */
function countNames(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) if (n.trim()) counts.set(n.trim(), (counts.get(n.trim()) ?? 0) + 1);
  return [...counts].map(([n, c]) => (c > 1 ? `${n} (${c})` : n)).join(', ');
}

// ---------- ZIP, Office, OpenDocument, EPUB ----------

export const OFFICE_CORE: Record<string, Kind> = {
  creator: 'author',
  lastModifiedBy: 'author',
  created: 'dates',
  modified: 'dates',
  lastPrinted: 'dates',
  title: 'description',
  subject: 'description',
  description: 'description',
  keywords: 'description',
  category: 'description',
  contentStatus: 'other',
  revision: 'other',
  identifier: 'other',
  version: 'other',
  language: 'technical',
};
export const OFFICE_APP: Record<string, Kind> = {
  Application: 'software',
  AppVersion: 'software',
  Company: 'author',
  Manager: 'author',
  Template: 'other',
  TotalTime: 'other',
  HyperlinkBase: 'other',
  Pages: 'technical',
  Words: 'technical',
  Characters: 'technical',
  CharactersWithSpaces: 'technical',
  Lines: 'technical',
  Paragraphs: 'technical',
  Slides: 'technical',
  Notes: 'technical',
  HiddenSlides: 'technical',
  MMClips: 'technical',
  PresentationFormat: 'technical',
  DocSecurity: 'technical',
};
export const ODF_META: Record<string, Kind> = {
  'meta:initial-creator': 'author',
  'dc:creator': 'author',
  'meta:printed-by': 'author',
  'meta:creation-date': 'dates',
  'dc:date': 'dates',
  'meta:print-date': 'dates',
  'meta:generator': 'software',
  'dc:title': 'description',
  'dc:description': 'description',
  'dc:subject': 'description',
  'meta:keyword': 'description',
  'meta:editing-duration': 'other',
  'meta:editing-cycles': 'other',
  'dc:language': 'technical',
};

// ---------- archives ----------

interface ArchiveItem {
  name: string;
  size: number;
  /** `YYYY-MM-DD HH:MM` */
  modified?: string;
  encrypted?: boolean;
  read(limit: number): Promise<Uint8Array | undefined>;
}

/** What macOS adds to archives: `__MACOSX/`, `.DS_Store` and `._name` (AppleDouble) files. */
const MAC_ENTRY = /(^|\/)(__MACOSX\/|\.DS_Store$|\._[^/]+$)/;
const TEXT_ENTRY = /(^|\/)(\.[\w.-]+|[^/]+\.(txt|md|json|jsonl|env|ya?ml|xml|rels|csv|tsv|ini|cfg|conf|config|properties|js|mjs|cjs|ts|py|sh|bat|ps1|rb|php|go|java|kt|swift|html?|plist|ipynb|log|pem|key|toml|sql|gradle|tf|tfvars|npmrc|gitconfig|netrc))$/i;
const PHOTO_ENTRY = /\.(jpe?g|png|webp|gif|heic|heif|avif|tiff?)$/i;

/** What any archive reveals: dates, hidden system files, and the files inside that keep data. */
async function archiveContents(items: ArchiveItem[], r: Report, group: Group, opts: { dates: boolean; all: boolean }): Promise<void> {
  if (opts.dates) {
    const dates = items.map((e) => e.modified).filter((d): d is string => !!d).sort();
    if (dates.length) r.add(group, 'Modified', dates[0] === dates[dates.length - 1] ? dates[0] : `${dates[0]} – ${dates[dates.length - 1]}`, 'dates');
  }
  const mac = items.filter((e) => MAC_ENTRY.test(e.name));
  if (mac.length) {
    r.warnings.add('mac-metadata');
    r.add(group, '__MACOSX', mac.slice(0, 5).map((e) => e.name).join(', ') + (mac.length > 5 ? ', …' : ''), 'hidden', { size: mac.reduce((a, e) => a + e.size, 0) });
  }
  const thumbsDb = items.filter((e) => /(^|\/)Thumbs\.db$/i.test(e.name));
  if (thumbsDb.length) r.add(group, 'Thumbs.db', thumbsDb.map((e) => e.name).join(', '), 'thumbnail');
  if (items.some((e) => e.encrypted)) r.warnings.add('encrypted');
  r.scan('names', items.map((e) => `/${e.name}`).join('\n'), true);

  // Text inside: keys in a config file, paths in Office's XML…
  let budget = 32 * 1024 * 1024;
  for (const e of items) {
    if (budget <= 0) break;
    if (!TEXT_ENTRY.test(e.name) || MAC_ENTRY.test(e.name) || e.encrypted || e.size === 0) continue;
    const b = await e.read(Math.min(4 * 1024 * 1024, budget));
    if (!b) continue;
    budget -= b.length;
    r.scan(e.name, decodeText(b), opts.all);
  }
  // macOS keeps where each file was downloaded from in these hidden files.
  for (const e of mac.slice(0, 200)) {
    if (e.size > 1024 * 1024 || e.encrypted) continue;
    const b = await e.read(1024 * 1024);
    if (b) r.scan(e.name, printableText(b, 6), true);
  }
  for (const e of items) {
    if (r.photos >= MAX_PHOTOS) break;
    if (!PHOTO_ENTRY.test(e.name) || e.encrypted || e.size === 0 || e.size > PHOTO_LIMIT || MAC_ENTRY.test(e.name)) continue;
    const b = await e.read(PHOTO_LIMIT);
    if (b) r.photo(b, group, e.name);
  }
}

async function inspectZip(src: Source, r: Report): Promise<string> {
  const zip = await openZip(src);
  if (!zip) return 'zip';
  const names = new Set(zip.entries.map((e) => e.name));
  const entry = (name: string) => zip.entries.find((e) => e.name === name);
  const text = async (e: ZipEntry | undefined, limit = 4 * 1024 * 1024) => {
    const b = e && (await zip.read(e, limit));
    return b ? decodeText(b) : undefined;
  };

  let type = 'zip';
  const mimetype = await text(entry('mimetype'), 200);
  if (names.has('[Content_Types].xml')) {
    const dirs = [...names].map((n) => n.split('/')[0]);
    type = dirs.includes('word') ? 'docx' : dirs.includes('xl') ? 'xlsx' : dirs.includes('ppt') ? 'pptx' : 'zip';
  } else if (mimetype?.startsWith('application/vnd.oasis.opendocument.')) {
    const sub = mimetype.slice('application/vnd.oasis.opendocument.'.length);
    type = sub.startsWith('text') ? 'odt' : sub.startsWith('spreadsheet') ? 'ods' : sub.startsWith('presentation') ? 'odp' : 'odg';
  } else if (mimetype === 'application/epub+zip') type = 'epub';
  else if (names.has('AndroidManifest.xml') && [...names].some((n) => /^classes\d*\.dex$/.test(n))) type = 'apk';
  else if ([...names].some((n) => /^Payload\/[^/]+\.app\//.test(n))) type = 'ipa';
  else if (names.has('META-INF/MANIFEST.MF')) type = 'jar';

  const office = type === 'docx' || type === 'xlsx' || type === 'pptx';
  const odf = /^od[tspg]$/.test(type);
  const group: Group = office ? 'Office' : odf ? 'OpenDocument' : type === 'epub' ? 'EPUB' : 'ZIP';

  if (office) {
    const core = await text(entry('docProps/core.xml'));
    for (const el of core ? xmlElements(core) : []) {
      const kind = OFFICE_CORE[el.local];
      if (kind && el.text) r.add('Office', el.name, kind === 'dates' ? el.text.replace('T', ' ').replace(/Z$/, ' UTC') : el.text, kind, { where: 'core.xml' });
    }
    const app = await text(entry('docProps/app.xml'));
    if (app) {
      for (const el of xmlElements(app)) {
        const kind = OFFICE_APP[el.local];
        if (kind && el.text) r.add('Office', el.local, el.local === 'TotalTime' ? `${el.text} min` : el.text, kind, { where: 'app.xml' });
      }
      const parts = /<TitlesOfParts>([\s\S]*?)<\/TitlesOfParts>/.exec(app)?.[1];
      if (parts) {
        const titles = [...parts.matchAll(/<vt:lpstr>([^<]*)<\/vt:lpstr>/g)].map((m) => decodeEntities(m[1]));
        r.add('Office', 'TitlesOfParts', titles.join(', '), 'description', { where: 'app.xml' });
      }
    }
    const custom = await text(entry('docProps/custom.xml'));
    for (const m of custom?.matchAll(/<property\b([^>]*)>([\s\S]*?)<\/property>/g) ?? []) {
      const name = attr(m[1], 'name') ?? '';
      r.add('Office', name, decodeEntities(m[2].replace(/<[^>]+>/g, '')), 'other', { where: 'custom.xml' });
    }
    // People: who wrote comments and tracked changes, and the accounts behind them.
    const authors: string[] = [];
    const revisions: string[] = [];
    const accounts: string[] = [];
    for (const e of zip.entries) {
      const n = e.name;
      const changes = /^word\/(document|footnotes|endnotes|header\d*|footer\d*)\.xml$/.test(n);
      const comments = /^(word\/comments\w*|xl\/comments\d*|ppt\/commentAuthors)\.xml$/.test(n);
      const people = /^(word\/people|xl\/persons\/person|ppt\/authors)\.xml$/.test(n);
      if (!changes && !comments && !people) continue;
      const xml = await text(e, 16 * 1024 * 1024);
      if (!xml) continue;
      if (changes) for (const m of xml.matchAll(/<w:(?:ins|del|moveFrom|moveTo|rPrChange|pPrChange)\b[^>]*\bw:author="([^"]*)"/g)) revisions.push(decodeEntities(m[1]));
      if (comments) {
        for (const m of xml.matchAll(/<w:comment\b[^>]*\bw:author="([^"]*)"/g)) authors.push(decodeEntities(m[1]));
        for (const m of xml.matchAll(/<author>([^<]*)<\/author>/g)) authors.push(decodeEntities(m[1]));
        for (const m of xml.matchAll(/<p:cmAuthor\b[^>]*\bname="([^"]*)"/g)) authors.push(decodeEntities(m[1]));
      }
      if (people) {
        for (const m of xml.matchAll(/<(?:w15:person|person|p188:author)\b([^>]*)>([\s\S]*?)(?=<(?:w15:person|person|p188:author)\b|$)/g)) {
          const a = m[1] + m[2];
          const who = attr(a, 'w15:author') ?? attr(a, 'displayName') ?? attr(a, 'name') ?? '';
          const id = attr(a, 'w15:userId') ?? attr(a, 'userId') ?? '';
          if (who || id) accounts.push(id && id !== who ? `${who} (${id})` : who);
        }
      }
    }
    r.add('Office', 'CommentAuthors', countNames(authors), 'author');
    r.add('Office', 'RevisionAuthors', countNames(revisions), 'author');
    r.add('Office', 'Accounts', [...new Set(accounts)].join(', '), 'author');
    // Where the file was saved, and the template it came from: often C:\Users\<name>\…
    const wb = await text(entry('xl/workbook.xml'));
    const absPath = wb && /<x15ac:absPath\b[^>]*\burl="([^"]*)"/.exec(wb)?.[1];
    if (absPath) r.add('Office', 'absPath', decodeEntities(absPath), 'other', { where: 'workbook.xml' });
    const settingsRels = await text(entry('word/_rels/settings.xml.rels'));
    const template = settingsRels && /Target="([^"]*)"[^>]*TargetMode="External"/.exec(settingsRels)?.[1];
    if (template) r.add('Office', 'AttachedTemplate', decodeEntities(template), 'other', { where: 'settings.xml.rels' });
    for (const e of zip.entries) if (/(^|\/)externalLinks\/_rels\/[^/]+\.rels$/.test(e.name)) {
      const rel = await text(e);
      for (const m of rel?.matchAll(/Target="([^"]*)"/g) ?? []) r.add('Office', 'ExternalLink', decodeEntities(m[1]), 'other', { where: e.name });
    }
    if ([...names].some((n) => /vbaProject\.bin$/i.test(n))) r.warnings.add('macros');
    const thumb = zip.entries.find((e) => /^docProps\/thumbnail\.\w+$/i.test(e.name));
    if (thumb) await thumbnailField(zip, thumb, r, 'Office');
  }

  if (odf) {
    const meta = await text(entry('meta.xml'));
    if (meta) {
      for (const el of xmlElements(meta)) {
        const kind = ODF_META[el.name];
        if (kind && el.text) r.add('OpenDocument', el.name, kind === 'dates' ? el.text.replace('T', ' ') : el.text, kind, { where: 'meta.xml' });
        if (el.name === 'meta:user-defined') r.add('OpenDocument', attr(el.attrs, 'meta:name') ?? el.name, el.text, 'other', { where: 'meta.xml' });
      }
      const tpl = /<meta:template\b([^>]*)\/?>/.exec(meta)?.[1];
      if (tpl) r.add('OpenDocument', 'meta:template', attr(tpl, 'xlink:href') ?? attr(tpl, 'xlink:title') ?? '', 'other', { where: 'meta.xml' });
    }
    const content = await text(entry('content.xml'), 16 * 1024 * 1024);
    if (content) {
      const people = [...content.matchAll(/<(?:office:annotation|office:change-info)\b[\s\S]*?<dc:creator>([^<]*)<\/dc:creator>/g)].map((m) => decodeEntities(m[1]));
      r.add('OpenDocument', 'CommentAuthors', countNames(people), 'author', { where: 'content.xml' });
    }
    if ([...names].some((n) => /^(Basic|Scripts)\//.test(n) && !/\/(dialog|script)-lc\.xml$/.test(n))) r.warnings.add('macros');
    const thumb = entry('Thumbnails/thumbnail.png');
    if (thumb) await thumbnailField(zip, thumb, r, 'OpenDocument');
  }

  if (type === 'epub') {
    const container = await text(entry('META-INF/container.xml'));
    const opfPath = container && /full-path="([^"]+)"/.exec(container)?.[1];
    const opf = opfPath ? await text(entry(opfPath)) : undefined;
    const kinds: Record<string, Kind> = { creator: 'author', contributor: 'author', publisher: 'author', rights: 'author', date: 'dates', title: 'description', description: 'description', subject: 'description', identifier: 'other' };
    for (const m of opf?.matchAll(/<dc:(\w+)\b[^>]*>([^<]*)<\/dc:\1>/g) ?? []) {
      const kind = kinds[m[1]];
      if (kind) r.add('EPUB', `dc:${m[1]}`, decodeEntities(m[2]), kind, { where: opfPath });
    }
  }

  // Any archive: comments, then what it holds.
  if (zip.comment.trim()) r.add(group, 'Comment', zip.comment, 'description');
  for (const e of zip.entries.filter((x) => x.comment.trim()).slice(0, 50)) r.add(group, 'Comment', e.comment, 'description', { where: e.name });
  const items = zip.entries.map((e): ArchiveItem => ({ name: e.name, size: e.size, modified: e.modified, encrypted: e.encrypted, read: (limit) => zip.read(e, limit) }));
  await archiveContents(items, r, group, { dates: !office && !odf && type !== 'epub', all: !office && !odf });
  return type;
}

async function thumbnailField(zip: ZipArchive, e: ZipEntry, r: Report, group: Group): Promise<void> {
  const b = e.size <= PREVIEW_LIMIT ? await zip.read(e, PREVIEW_LIMIT) : undefined;
  const mime = /\.jpe?g$/i.test(e.name) ? 'image/jpeg' : /\.png$/i.test(e.name) ? 'image/png' : undefined;
  r.add(group, 'Thumbnail', b ? pictureLabel(b) : '', 'thumbnail', { where: e.name, size: e.size, preview: b && mime ? { mime, bytes: b } : undefined });
}

// ---------- PDF ----------

const PDF_INFO: Record<string, Kind> = {
  Author: 'author',
  Creator: 'software',
  Producer: 'software',
  CreationDate: 'dates',
  ModDate: 'dates',
  Title: 'description',
  Subject: 'description',
  Keywords: 'description',
  Trapped: 'technical',
};

async function inspectPdf(src: Source, r: Report): Promise<void> {
  let b: Uint8Array;
  if (src.size <= PDF_WHOLE) b = await src.read(0, src.size);
  else {
    r.warnings.add('partial');
    const half = PDF_WHOLE / 2;
    const head = await src.read(0, half);
    const tail = await src.read(src.size - half, half);
    b = new Uint8Array(head.length + tail.length);
    b.set(head);
    b.set(tail, head.length);
  }
  const pdf = parsePdf(b);
  if (pdf.version) r.add('PDF', 'PDFVersion', pdf.version, 'technical');
  if (pdf.encrypted) r.warnings.add('encrypted');
  if (pdf.javascript) r.warnings.add('pdf-javascript');
  const seen = new Set<string>();
  for (const { key, value, obj } of pdf.info) {
    if (seen.has(`${key}\0${value}`)) continue;
    seen.add(`${key}\0${value}`);
    const kind = PDF_INFO[key] ?? 'other';
    r.add('PDF', key, kind === 'dates' ? pdfDate(value) : value, kind, { where: obj === undefined ? 'Info' : `Info · obj ${obj}` });
  }
  pdf.xmp.forEach((x) => r.xmp(x, 'PDF'));
  r.add('PDF', 'CommentAuthors', countNames(pdf.comments.map((c) => c.author ?? '')), 'author');
  const texts = pdf.comments.map((c) => c.text).filter((t): t is string => !!t);
  r.add('PDF', 'Comments', texts.slice(0, 30).join('\n'), 'description');
  r.add('PDF', 'Attachments', pdf.attachments.join(', '), 'hidden');
  if (pdf.c2pa) r.add('C2PA', 'Content Credentials', 'C2PA', 'c2pa', { where: 'AF' });
  pdf.photos.forEach((p, i) => r.photo(p, 'PDF', `Image ${i + 1}`));
}

// ---------- compound files (doc, xls, ppt, msg, msi) ----------

const OLE_KIND: Record<string, Kind> = {
  Author: 'author',
  LastAuthor: 'author',
  Manager: 'author',
  Company: 'author',
  Title: 'description',
  Subject: 'description',
  Keywords: 'description',
  Comments: 'description',
  Category: 'description',
  TitlesOfParts: 'description',
  CreateDate: 'dates',
  ModifyDate: 'dates',
  LastPrinted: 'dates',
  Application: 'software',
  Template: 'other',
  RevisionNumber: 'other',
  TotalEditTime: 'other',
  Thumbnail: 'thumbnail',
  SenderName: 'author',
  SenderEmail: 'author',
  SenderSmtpAddress: 'author',
  SentRepresentingName: 'author',
  SentRepresentingEmail: 'author',
  LastModifierName: 'author',
  DisplayTo: 'author',
  DisplayCc: 'author',
  DisplayBcc: 'author',
  TransportHeaders: 'hidden',
};
const OLE_TECHNICAL = /^(Pages|Words|Characters|Security|Bytes|Lines|Paragraphs|Slides|Notes|HiddenSlides|MMClips|Language|DocVersion|ContentType|ContentStatus|PresentationFormat)$/;

function oleFields(props: OleProperty[], r: Report, where: string): void {
  for (const p of props) {
    if (p.name === 'Body') continue;
    const kind: Kind = OLE_TECHNICAL.test(p.name) ? 'technical' : (OLE_KIND[p.name] ?? 'other');
    if (p.bytes) r.add('Office', p.name, '', kind, { where, size: p.bytes.length });
    else r.add('Office', p.name, p.value, kind, { where });
  }
}

async function inspectOle(src: Source, r: Report): Promise<string> {
  if (src.size > READ_WHOLE) {
    r.warnings.add('partial');
    return 'ole';
  }
  const b = await src.read(0, src.size);
  const ole = openOle(b);
  if (!ole) return 'ole';
  const names = new Set(ole.names);
  let type = 'ole';
  if (names.has('WordDocument')) type = 'doc';
  else if (names.has('Workbook') || names.has('Book')) type = 'xls';
  else if (names.has('PowerPoint Document')) type = 'ppt';
  else if (names.has('__properties_version1.0') || ole.names.some((n) => n.startsWith('__substg1.0_'))) type = 'msg';
  else if (ole.rootClsid === '84100c0000000000c000000000000046') type = 'msi';
  if (names.has('EncryptedPackage') || names.has('EncryptionInfo')) r.warnings.add('encrypted');
  if (names.has('Macros') || names.has('_VBA_PROJECT_CUR') || names.has('VBA')) r.warnings.add('macros');
  const summary = ole.read('\u0005SummaryInformation');
  if (summary) oleFields(readPropertySet(summary, true), r, 'SummaryInformation');
  const doc = ole.read('\u0005DocumentSummaryInformation');
  if (doc) oleFields(readPropertySet(doc, false), r, 'DocumentSummaryInformation');
  if (type === 'msg') {
    const props = readMsgProperties(ole);
    oleFields(props, r, 'Outlook');
    const body = props.find((p) => p.name === 'Body');
    if (body) r.scan('Body', body.value, true);
  }
  r.scan('strings', printableText(b.subarray(0, BINARY_SCAN)), false);
  return type;
}

// ---------- audio and video tags ----------

function tagGroup(where: string): Group {
  if (where.startsWith('ID3')) return 'ID3';
  if (/^(Vorbis|Opus|Theora|Speex)$/.test(where)) return 'Vorbis';
  if (where === 'FLAC') return 'FLAC';
  if (where === 'AIFF') return 'AIFF';
  if (where === 'Matroska') return 'Matroska';
  return 'RIFF';
}

function addTags(tags: Tag[], r: Report): void {
  for (const t of tags) {
    const pic = t.picture;
    const preview = pic && pic.bytes.length <= PREVIEW_LIMIT && /^image\/(jpeg|png|webp|gif)$/.test(pic.mime) ? { mime: pic.mime, bytes: pic.bytes } : undefined;
    const value = pic ? [pictureLabel(pic.bytes) || pic.mime, t.value].filter(Boolean).join(' · ') : t.value;
    r.add(tagGroup(t.where), t.key, value, t.kind, { where: t.where, preview, size: pic?.bytes.length });
  }
}

async function inspectAudio(src: Source, type: string, r: Report): Promise<void> {
  const head = await src.read(0, 10);
  let start = 0;
  if (ascii(head, 0, 3) === 'ID3') {
    const size = ((head[6] & 127) << 21) | ((head[7] & 127) << 14) | ((head[8] & 127) << 7) | (head[9] & 127);
    addTags(parseId3v2(await src.read(0, Math.min(10 + size, 16 * 1024 * 1024))), r);
    start = 10 + size + (head[5] & 0x10 ? 10 : 0);
  }
  if (type === 'mp3' || type === 'aac') {
    if (src.size >= 128) addTags(parseId3v1(await src.read(src.size - 128, 128)), r);
  } else if (type === 'flac') {
    const at = ascii(await src.read(start, 4)) === 'fLaC' ? start : 0;
    addTags(await readFlacTags(src, at), r);
  } else if (type === 'ogg') addTags(await readOggTags(src), r);
  else if (type === 'wav' || type === 'avi' || type === 'aiff') {
    const riff = await readRiffTags(src);
    addTags(riff.tags, r);
    riff.xmp.forEach((x) => r.xmp(x, 'RIFF'));
  } else if (type === 'mkv' || type === 'webm') addTags(await readMatroskaTags(src), r);
}

// ---------- other formats ----------

function emailFields(text: string, r: Report): void {
  const end = text.search(/\r?\n\r?\n/);
  const head = (end < 0 ? text : text.slice(0, end)).replace(/\r?\n[ \t]+/g, ' ');
  const kinds: Record<string, Kind> = {
    from: 'author', to: 'author', cc: 'author', bcc: 'author', 'reply-to': 'author', sender: 'author', 'return-path': 'author',
    date: 'dates', subject: 'description', 'x-mailer': 'software', 'user-agent': 'software',
    received: 'hidden', 'x-originating-ip': 'hidden', 'x-sender-ip': 'hidden', 'message-id': 'other',
  };
  for (const line of head.split(/\r?\n/).slice(0, 500)) {
    const m = /^([\w-]+):\s*(.*)$/.exec(line);
    const kind = m && kinds[m[1].toLowerCase()];
    if (m && kind) r.add('Email', m[1], decodeMime(m[2]), kind);
  }
}

/** `=?UTF-8?B?…?=` and `=?ISO-8859-1?Q?…?=` words in email headers. */
function decodeMime(s: string): string {
  return s.replace(/=\?([\w-]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, cs: string, enc: string, data: string) => {
    try {
      let bytes: Uint8Array;
      if (enc.toUpperCase() === 'B') bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      else bytes = Uint8Array.from(data.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (_x, h: string) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0));
      return new TextDecoder(cs).decode(bytes);
    } catch {
      return data;
    }
  });
}

async function inspectText(src: Source, type: string, r: Report): Promise<void> {
  const b = await src.read(0, Math.min(src.size, TEXT_SCAN));
  if (src.size > TEXT_SCAN) r.warnings.add('partial');
  const text = decodeText(b);
  if (type === 'eml') emailFields(text, r);
  if (type === 'html') {
    for (const m of text.slice(0, 200_000).matchAll(/<meta\b[^>]*>/gi)) {
      const name = (/\bname\s*=\s*["']?([\w:.-]+)/i.exec(m[0])?.[1] ?? '').toLowerCase();
      const content = /\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i.exec(m[0]);
      const value = decodeEntities(content?.[1] ?? content?.[2] ?? '');
      const kind: Kind | undefined = name === 'author' ? 'author' : name === 'generator' ? 'software' : name === 'description' ? 'description' : undefined;
      if (kind) r.add('HTML', name, value, kind);
    }
  }
  if (type === 'json') {
    const gen = detectGenerationText('workflow', text.slice(0, 2_000_000));
    if (gen?.tool) r.add('File', 'Workflow', gen.tool, 'ai-params', { ai: gen });
  }
  if (/<x:xmpmeta/.test(text.slice(0, 100_000))) r.xmp(b, 'XMP');
  r.scan('text', text, true);
}

async function inspectTiff(src: Source, type: string, r: Report): Promise<void> {
  const whole = src.size <= READ_WHOLE;
  if (!whole) r.warnings.add('partial');
  const b = await src.read(0, whole ? src.size : BINARY_SCAN);
  if (type === 'raf') {
    // Fujifilm RAW: the camera's metadata is in the JPEG preview at the start.
    const at = u32be(b, 84);
    const len = u32be(b, 88);
    if (at > 0 && at + len <= b.length) {
      const a = r.embedded(b.subarray(at, at + len));
      if (a) {
        r.addFields(a.fields);
        r.location ??= a.location;
      }
    }
    return;
  }
  const tiff = type === 'raw' && !(b[0] === 0x49 || b[0] === 0x4d) ? undefined : b;
  if (!tiff) return;
  try {
    const p = parseExif(tiff);
    const structure = /^(ImageWidth|ImageHeight|BitsPerSample|Compression|PhotometricInterpretation|SamplesPerPixel|PlanarConfiguration|RowsPerStrip|SubfileType|NewSubfileType|FillOrder|Predictor|SampleFormat|ExtraSamples|TileWidth|TileLength)$/;
    r.addFields(exifFields(p, r.id(), 'EXIF', type === 'raw' ? 'RAW' : 'TIFF').map((f) => (structure.test(f.key) ? { ...f, kind: 'technical' as Kind } : f)));
    r.location ??= gpsCoordinates(p);
  } catch {
    // Olympus and Panasonic RAW use another magic number: only text is searched.
  }
}

/** Photoshop: XMP and EXIF in the image resources. */
function inspectPsd(b: Uint8Array, r: Report): void {
  if (b.length < 30) return;
  let p = 26;
  p += 4 + u32be(b, p);
  const end = Math.min(b.length, p + 4 + u32be(b, p));
  p += 4;
  while (p + 12 <= end && ascii(b, p, p + 4) === '8BIM') {
    const id = (b[p + 4] << 8) | b[p + 5];
    const nameLen = b[p + 6];
    let q = p + 6 + 1 + nameLen;
    if ((q - p) % 2) q++;
    const size = u32be(b, q);
    const data = b.subarray(q + 4, q + 4 + size);
    if (id === 1060) r.xmp(data, 'Photoshop');
    if (id === 1058) {
      try {
        const x = parseExif(data);
        r.addFields(exifFields(x, r.id(), 'EXIF', 'Photoshop'));
        r.location ??= gpsCoordinates(x);
      } catch {
        // Damaged EXIF: skipped.
      }
    }
    p = q + 4 + size + (size % 2);
  }
}

const GUNZIP_LIMIT = 64 * 1024 * 1024;

/** The start of what a gzip file holds, at most `limit` bytes (a small file can inflate to gigabytes). */
async function gunzipStart(src: Source, limit: number): Promise<{ data: Uint8Array; whole: boolean } | undefined> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let dropped = false;
  let ended = false;
  const g = new Gunzip((chunk, final) => {
    const room = limit - total;
    if (chunk.length > room) dropped = true;
    if (room > 0) {
      const part = chunk.subarray(0, room);
      chunks.push(part.slice());
      total += part.length;
    }
    if (final) ended = true;
  });
  try {
    // Small steps: one step of a bomb cannot inflate past ~16 MB.
    for (let at = 0; at < src.size && total < limit && !ended; ) {
      const block = await src.read(at, Math.min(1024 * 1024, src.size - at));
      for (let i = 0; i < block.length && total < limit; i += 16 * 1024) {
        const end = Math.min(i + 16 * 1024, block.length);
        g.push(block.subarray(i, end), at + end >= src.size);
      }
      at += block.length;
    }
  } catch {
    // Damaged or cut short: what was read so far is still useful.
  }
  return total ? { data: concat(chunks), whole: ended && !dropped } : undefined;
}

async function inspectGzip(src: Source, r: Report): Promise<void> {
  const h = await src.read(0, Math.min(src.size, 4096));
  const flags = h[3];
  const mtime = u32le(h, 4);
  if (mtime) r.add('GZIP', 'Modified', new Date(mtime * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'), 'dates');
  let p = 10;
  if (flags & 4) p += 2 + (h[10] | (h[11] << 8));
  if (flags & 8) {
    const end = h.indexOf(0, p);
    if (end > p) r.add('GZIP', 'OriginalName', decodeLatin1(h.subarray(p, end)), 'other');
    p = end + 1;
  }
  if (flags & 16) {
    const end = h.indexOf(0, p);
    if (end > p) r.add('GZIP', 'Comment', decodeLatin1(h.subarray(p, end)), 'description');
  }
  // What it holds: a tar archive (.tar.gz, .tgz), text, or anything else.
  const inner = await gunzipStart(src, GUNZIP_LIMIT);
  if (!inner) return;
  if (!inner.whole) r.warnings.add('partial');
  const type = detectFileType(inner.data.subarray(0, 64 * 1024));
  if (type.id === 'tar') await inspectTar(bytesSource(inner.data), r);
  else if (type.family === 'text' || type.family === 'email') r.scan('text', decodeText(inner.data.subarray(0, TEXT_SCAN)), true);
  else r.scan('strings', printableText(inner.data.subarray(0, BINARY_SCAN)), false);
}

/** `key=value` records of a pax extended header. */
function paxRecords(b: Uint8Array): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (let p = 0; p < b.length; ) {
    let q = p;
    while (q < b.length && b[q] !== 0x20) q++;
    const len = Number(ascii(b, p, q));
    if (!len || p + len > b.length) break;
    const rec = b.subarray(q + 1, p + len - 1);
    const eq = rec.indexOf(0x3d);
    if (eq > 0) out.set(decodeUtf8(rec.subarray(0, eq)), rec.subarray(eq + 1));
    p += len;
  }
  return out;
}

function base64Bytes(s: string): Uint8Array | undefined {
  try {
    return Uint8Array.from(atob(s.trim()), (c) => c.charCodeAt(0));
  } catch {
    return undefined;
  }
}

async function inspectTar(src: Source, r: Report): Promise<void> {
  const users = new Set<string>();
  const items: ArchiveItem[] = [];
  const attrs = new Set<string>();
  const attrText: string[] = [];
  let longName: string | undefined;
  let pax = new Map<string, Uint8Array>();
  const global = new Map<string, Uint8Array>();
  let p = 0;
  for (let i = 0; i < 100_000 && p + 512 <= src.size; i++) {
    const h = await src.read(p, 512);
    if (h.every((x) => x === 0)) break;
    const str = (a: number, n: number) => decodeUtf8(h.subarray(a, a + n)).replace(/\0[\s\S]*$/, '');
    // Numbers are octal text, or big-endian binary when the first bit is set.
    const num = (a: number, n: number) => {
      if (h[a] & 0x80) {
        let v = h[a] & 0x7f;
        for (let k = 1; k < n; k++) v = v * 256 + h[a + k];
        return v;
      }
      return parseInt(str(a, n).trim() || '0', 8);
    };
    const size = num(124, 12);
    if (!Number.isFinite(size) || size < 0) break;
    const flag = String.fromCharCode(h[156] || 0x30);
    const at = p + 512;
    p = at + Math.ceil(size / 512) * 512;
    if (flag === 'L') {
      longName = decodeUtf8(await src.read(at, Math.min(size, 4096))).replace(/\0[\s\S]*$/, '');
      continue;
    }
    if (flag === 'x' || flag === 'g') {
      const records = paxRecords(await src.read(at, Math.min(size, 1024 * 1024)));
      if (flag === 'g') records.forEach((v, k) => global.set(k, v));
      else pax = records;
      // Extended attributes: on a Mac, where the file was downloaded from and with which app.
      for (const [k, v] of records) {
        const m = /^(?:LIBARCHIVE|SCHILY)\.xattr\.(.+)$/.exec(k);
        if (!m) continue;
        attrs.add(m[1]);
        const raw = k.startsWith('LIBARCHIVE') ? base64Bytes(decodeLatin1(v)) : v;
        if (raw) attrText.push(printableText(raw, 6));
      }
      continue;
    }
    const field = (key: string) => {
      const v = pax.get(key) ?? global.get(key);
      return v && decodeUtf8(v);
    };
    const prefix = ascii(h, 257, 262) === 'ustar' ? str(345, 155) : '';
    const name = field('path') ?? longName ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    for (const u of [field('uname') ?? str(265, 32), field('gname') ?? str(297, 32)]) if (u) users.add(u);
    const mtime = Number(field('mtime') ?? num(136, 12));
    const modified = mtime > 0 && mtime < 253_402_300_800 ? new Date(mtime * 1000).toISOString().slice(0, 16).replace('T', ' ') : undefined;
    const regular = flag === '0' || flag === '7' || h[156] === 0;
    const length = regular ? size : 0;
    items.push({ name, size: length, modified, read: (limit) => src.read(at, Math.min(length, limit)) });
    longName = undefined;
    pax = new Map();
  }
  r.add('TAR', 'Owner', [...users].join(', '), 'author');
  if (attrs.size) {
    if ([...attrs].some((a) => a.startsWith('com.apple.'))) r.warnings.add('mac-metadata');
    r.add('TAR', 'xattr', [...attrs].join(', '), 'hidden');
    r.scan('xattr', attrText.join('\n'), true);
  }
  await archiveContents(items, r, 'TAR', { dates: true, all: true });
}

/** XMP written as plain text in an unknown file (JPEG 2000, JPEG XL, Illustrator, InDesign…). */
function findXmp(b: Uint8Array, r: Report): void {
  const s = latin1(b);
  const start = s.indexOf('<x:xmpmeta');
  if (start < 0) return;
  const end = s.indexOf('</x:xmpmeta>', start);
  if (end > start) r.xmp(b.subarray(start, end + 12), 'XMP');
}

// ---------- entry point ----------

/** A photo that cannot be cleaned (it was cut off, say): what its metadata says, as far as it goes. */
async function inspectImage(src: Source, r: Report): Promise<void> {
  if (src.size > PHOTO_LIMIT) return;
  const a = r.embedded(await src.read(0, src.size));
  if (!a) return;
  r.addFields(a.fields);
  if (a.location && !r.location) r.location = a.location;
}

export async function inspectOther(src: Source, name: string, embedded: EmbeddedAnalyzer): Promise<Inspection> {
  const head = await src.read(0, Math.min(src.size, 64 * 1024));
  let type = detectFileType(head);
  const ext = extensionOf(name);
  const r = new Report(embedded);
  const family = type.family;

  switch (type.id) {
    case 'zip':
      type = fileType(await inspectZip(src, r));
      break;
    case 'pdf':
      await inspectPdf(src, r);
      break;
    case 'ole':
      type = fileType(await inspectOle(src, r));
      break;
    case 'mp3':
    case 'aac':
    case 'flac':
    case 'ogg':
    case 'wav':
    case 'avi':
    case 'aiff':
    case 'mkv':
    case 'webm':
      await inspectAudio(src, type.id, r);
      break;
    case 'tiff':
    case 'raw':
    case 'raf':
      await inspectTiff(src, type.id, r);
      break;
    case 'jpeg':
    case 'png':
    case 'webp':
    case 'gif':
      await inspectImage(src, r);
      break;
    case 'gzip':
      await inspectGzip(src, r);
      break;
    case 'tar':
      await inspectTar(src, r);
      break;
    default:
      if (family === 'text' || family === 'email' || type.id === 'rtf') await inspectText(src, type.id, r);
  }

  // Everything else that is binary: readable strings and XMP packets.
  const binaryScan = !['zip', 'pdf', 'ole', 'doc', 'xls', 'ppt', 'msg', 'msi', 'tar', 'gzip'].includes(type.id) && type.family !== 'text' && type.family !== 'email' && type.id !== 'rtf';
  if (binaryScan) {
    const b = src.size <= BINARY_SCAN ? await src.read(0, src.size) : await src.read(0, BINARY_SCAN);
    if (type.id === 'psd') inspectPsd(b, r);
    else if (!r.fields.some((f) => f.group === 'XMP')) findXmp(b, r);
    r.scan('strings', printableText(b), false);
    if (src.size > BINARY_SCAN && type.family !== 'video' && type.family !== 'audio') r.warnings.add('partial');
  }

  const claimed = extensionMismatch(ext, type) ? typeOfExtension(ext) : undefined;
  if (claimed) r.warnings.add(type.family === 'program' ? 'disguised-program' : 'extension-mismatch');
  if (misleadingName(name)) r.warnings.add('misleading-name');
  if (isRunnable(ext, type)) r.warnings.add('runnable');

  return {
    name,
    size: src.size,
    ext,
    type,
    claimed,
    fields: r.fields,
    content: r.findings(),
    warnings: [...r.warnings],
    location: r.location,
    ai: { detected: r.ai, tools: [...r.tools] },
  };
}
