// Office documents: Word, Excel and PowerPoint files (docx, xlsx, pptx and their macro-enabled,
// template and slide show variants). They are ZIP archives of XML parts. What they say about the
// people who made them is in a few of those parts: the document properties (author, company,
// dates, program), the names and accounts of who commented or changed the text, paths of the
// computer it was saved on, a picture of the first page. Those parts are edited; every other part
// is copied as it is, still compressed. Photos inside, and the workbooks inside charts, are cleaned
// with the same code as any other file.

import { deflateSync } from 'fflate';
import { concat, decodeUtf16, decodeUtf8, isValidUtf8, u16le, u32le, utf8Encoder } from './bytes';
import { crc32 } from './crc32';
import { removedFn, type ParsedFile } from './format';
import { OFFICE_APP, OFFICE_CORE, pictureLabel } from './inspect';
import { findSecrets } from './secrets';
import { bytesSource, materialize, type OutputPart, type Patched, type Source } from './source';
import { CorruptFileError, type ContentFinding, type Field, type Group, type Kind, type WarningCode, type WriteContext } from './types';
import { decodeEntities } from './xml';
import { openZip, type ZipEntry } from './zipread';

/** Parses a photo found inside: the engine's own parser, passed in (it lives in index.ts). */
export type PhotoParser = (b: Uint8Array) => ParsedFile | undefined;

interface Variant {
  format: 'docx' | 'xlsx' | 'pptx';
  ext: string;
  mime: string;
}

const OOXML = 'application/vnd.openxmlformats-officedocument.';
const variant = (format: Variant['format'], ext: string, mime: string): Variant => ({ format, ext, mime });

/** The content type of the main part says which kind of Office file it is. */
const MAIN_TYPES: Record<string, Variant> = {
  [`${OOXML}wordprocessingml.document.main+xml`]: variant('docx', 'docx', `${OOXML}wordprocessingml.document`),
  'application/vnd.ms-word.document.macroEnabled.main+xml': variant('docx', 'docm', 'application/vnd.ms-word.document.macroEnabled.12'),
  [`${OOXML}wordprocessingml.template.main+xml`]: variant('docx', 'dotx', `${OOXML}wordprocessingml.template`),
  'application/vnd.ms-word.template.macroEnabledTemplate.main+xml': variant('docx', 'dotm', 'application/vnd.ms-word.template.macroEnabled.12'),
  [`${OOXML}spreadsheetml.sheet.main+xml`]: variant('xlsx', 'xlsx', `${OOXML}spreadsheetml.sheet`),
  'application/vnd.ms-excel.sheet.macroEnabled.main+xml': variant('xlsx', 'xlsm', 'application/vnd.ms-excel.sheet.macroEnabled.12'),
  [`${OOXML}spreadsheetml.template.main+xml`]: variant('xlsx', 'xltx', `${OOXML}spreadsheetml.template`),
  'application/vnd.ms-excel.template.macroEnabled.main+xml': variant('xlsx', 'xltm', 'application/vnd.ms-excel.template.macroEnabled.12'),
  [`${OOXML}presentationml.presentation.main+xml`]: variant('pptx', 'pptx', `${OOXML}presentationml.presentation`),
  'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml': variant('pptx', 'pptm', 'application/vnd.ms-powerpoint.presentation.macroEnabled.12'),
  [`${OOXML}presentationml.slideshow.main+xml`]: variant('pptx', 'ppsx', `${OOXML}presentationml.slideshow`),
  'application/vnd.ms-powerpoint.slideshow.macroEnabled.main+xml': variant('pptx', 'ppsm', 'application/vnd.ms-powerpoint.slideshow.macroEnabled.12'),
  [`${OOXML}presentationml.template.main+xml`]: variant('pptx', 'potx', `${OOXML}presentationml.template`),
  'application/vnd.ms-powerpoint.template.macroEnabled.main+xml': variant('pptx', 'potm', 'application/vnd.ms-powerpoint.template.macroEnabled.12'),
};

const GROUP: Group = 'Office';
/** Who commented or changed the text becomes this, as in Office's own "remove personal information". */
export const ANON = 'Author';
const ANON_INITIALS = 'A';
/** For a date Office needs: the date ZIP files use for "no date". Dates that can be left out are. */
export const NO_DATE = '1980-01-01T00:00:00Z';
export const isNoDate = (v: string) => v.startsWith('1980-01-01T00:00:00');
/** DOS date of 1980-01-01, and time 00:00, in ZIP headers. */
export const ZIP_NO_DATE = 0x21;

export const PART_LIMIT = 128 * 1024 * 1024;
export const XML_BUDGET = 256 * 1024 * 1024;
export const PHOTO_BUDGET = 200 * 1024 * 1024;
export const SCAN_BUDGET = 32 * 1024 * 1024;
export const PREVIEW_LIMIT = 2 * 1024 * 1024;
/** A workbook inside a chart inside a presentation is as deep as it goes. */
const MAX_DEPTH = 2;

export const PHOTO = /\.(jpe?g|png|webp|gif)$/i;
const PACKAGE = /\.(docx|docm|xlsx|xlsm|pptx|pptm)$/i;
export const IMAGE_MIME: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

// ---------- XML, read and edited as text ----------

export type Encoding = 'utf8' | 'utf8-bom' | 'utf16le' | 'utf16be';

export function decodeXml(b: Uint8Array): { text: string; enc: Encoding } {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return { text: decodeStrict(b.subarray(3)), enc: 'utf8-bom' };
  if (b[0] === 0xff && b[1] === 0xfe) return { text: decodeUtf16(b.subarray(2, b.length - (b.length % 2)), true), enc: 'utf16le' };
  if (b[0] === 0xfe && b[1] === 0xff) return { text: decodeUtf16(b.subarray(2, b.length - (b.length % 2)), false), enc: 'utf16be' };
  return { text: decodeStrict(b), enc: 'utf8' };
}

/** XML parts are UTF-8: text that is not would not come back the same once rewritten. */
function decodeStrict(b: Uint8Array): string {
  if (!isValidUtf8(b)) throw new CorruptFileError('A part is not valid UTF-8');
  return decodeUtf8(b);
}

export function encodeXml(text: string, enc: Encoding): Uint8Array {
  if (enc === 'utf8') return utf8Encoder.encode(text);
  if (enc === 'utf8-bom') return concat([new Uint8Array([0xef, 0xbb, 0xbf]), utf8Encoder.encode(text)]);
  const le = enc === 'utf16le';
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = le ? 0xff : 0xfe;
  out[1] = le ? 0xfe : 0xff;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out[2 + 2 * i] = le ? c & 255 : c >> 8;
    out[3 + 2 * i] = le ? c >> 8 : c & 255;
  }
  return out;
}

export interface Attr {
  name: string;
  value: string;
  /** ` name="value"`, with the space before it. */
  from: number;
  to: number;
  valueFrom: number;
  valueTo: number;
}

export interface Tag {
  name: string;
  from: number;
  to: number;
  selfClosing: boolean;
  attrs: Attr[];
}

const TAG = /<([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/y;
const ATTR = /\s+([\w.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export const localName = (n: string) => n.slice(n.indexOf(':') + 1);

function tagAt(xml: string, at: number): Tag | undefined {
  TAG.lastIndex = at;
  const m = TAG.exec(xml);
  if (!m) return undefined;
  const attrs: Attr[] = [];
  const base = at + 1 + m[1].length;
  ATTR.lastIndex = 0;
  for (let a = ATTR.exec(m[2]); a; a = ATTR.exec(m[2])) {
    const raw = a[2] ?? a[3];
    const from = base + a.index;
    const to = from + a[0].length;
    attrs.push({ name: a[1], value: decodeEntities(raw), from, to, valueFrom: to - 1 - raw.length, valueTo: to - 1 });
  }
  return { name: m[1], from: at, to: at + m[0].length, selfClosing: m[3] === '/', attrs };
}

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 13;

/** Start tags with this local name, whatever their prefix (`<comment`, `<w:comment`, `<x:comment`). */
export function tagsNamed(xml: string, local: string): Tag[] {
  const out: Tag[] = [];
  const re = new RegExp(`<(?:[\\w.-]+:)?${local}(?=[\\s/>])`, 'g');
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const t = tagAt(xml, m.index);
    if (t) out.push(t);
  }
  return out;
}

/** Start tags that have an attribute with this local name (`w:author`, `author`). */
function tagsWith(xml: string, local: string): Tag[] {
  const out: Tag[] = [];
  const needle = `${local}=`;
  let last = -1;
  for (let i = xml.indexOf(needle); i >= 0; i = xml.indexOf(needle, i + 1)) {
    const before = xml.charCodeAt(i - 1);
    if (before !== 58 /* : */ && !isSpace(before)) continue;
    const start = xml.lastIndexOf('<', i);
    if (start <= last) continue;
    const t = tagAt(xml, start);
    if (t && t.to > i) {
      out.push(t);
      last = start;
    }
  }
  return out;
}

export const attrOf = (t: Tag, local: string) => t.attrs.find((a) => localName(a.name) === local);

/** Where an element ends, after its closing tag: elements of the same name inside it are skipped. */
export function elementEnd(xml: string, t: Tag): number {
  if (t.selfClosing) return t.to;
  let depth = 1;
  for (let i = xml.indexOf(t.name, t.to); i >= 0; i = xml.indexOf(t.name, i + t.name.length)) {
    const after = xml.charCodeAt(i + t.name.length);
    if (after !== 62 /* > */ && after !== 47 /* / */ && !isSpace(after)) continue; // a longer name
    if (xml.charCodeAt(i - 1) === 47 && xml.charCodeAt(i - 2) === 60) {
      if (--depth === 0) {
        const gt = xml.indexOf('>', i);
        return gt < 0 ? xml.length : gt + 1;
      }
    } else if (xml.charCodeAt(i - 1) === 60) {
      const inner = tagAt(xml, i - 1);
      if (inner && !inner.selfClosing) depth++;
    }
  }
  return t.to;
}

/** Where the closing tag of an element starts (its own, not its parent's right after it). */
export function closeStart(xml: string, t: Tag): number {
  return t.selfClosing ? -1 : xml.lastIndexOf('</', elementEnd(xml, t) - 1);
}

export function innerText(xml: string, t: Tag): string {
  if (t.selfClosing) return '';
  const close = closeStart(xml, t);
  if (close < t.to) return '';
  return decodeEntities(xml.slice(t.to, close).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ')).trim();
}

export interface Splice {
  from: number;
  to: number;
  text: string;
}

/** Applies splices made on the same text; one inside another that is applied is left out. */
export function applySplices(s: string, list: Splice[]): string {
  if (!list.length) return s;
  const sorted = [...list].sort((a, b) => a.from - b.from || b.to - a.to);
  let out = '';
  let at = 0;
  for (const sp of sorted) {
    if (sp.from < at) continue;
    out += s.slice(at, sp.from) + sp.text;
    at = sp.to;
  }
  return out + s.slice(at);
}

export const remove = (from: number, to: number): Splice => ({ from, to, text: '' });
export const setValue = (a: Attr, text: string): Splice => ({ from: a.valueFrom, to: a.valueTo, text });

// ---------- parts and relationships ----------

export const dirOf = (p: string) => p.slice(0, p.lastIndexOf('/') + 1);
export const baseOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const relsOf = (part: string) => `${dirOf(part)}_rels/${baseOf(part)}.rels`;

/** The part a relationships file belongs to: `word/_rels/document.xml.rels` → `word/document.xml`. */
function sourceOfRels(rels: string): string | undefined {
  const m = /^(.*?)_rels\/([^/]*)\.rels$/i.exec(rels);
  return m ? m[1] + m[2] : undefined;
}

function normalizePath(path: string): string {
  const out: string[] = [];
  for (const p of path.split('/')) {
    if (p === '..') out.pop();
    else if (p !== '.' && p !== '') out.push(p);
  }
  return out.join('/');
}

export function decodePath(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Where a relationship points to, as an entry name (lowercase, for lookups). */
function resolveTarget(source: string, target: string): string[] {
  const t = target.split('#')[0].replace(/\\/g, '/');
  const join = (x: string) => normalizePath(x.startsWith('/') ? x : dirOf(source) + x).toLowerCase();
  const raw = join(t);
  const decoded = join(decodePath(t));
  return raw === decoded ? [raw] : [decoded, raw];
}

interface Rel {
  id: string;
  type: string;
  target: string;
  external: boolean;
  /** For an internal one, the entry it points to (lowercase name). */
  part?: string;
  from: number;
  to: number;
  targetAttr?: Attr;
}

/** A target that is a file on someone's computer: `file:///C:/Users/…`, `\\server\…`, `/Users/…`. */
export const LOCAL_PATH = /^(file:|[a-z]:[\\/]|\\\\|\/(users|home|volumes)\/|~\/)/i;

/** Dates as shown: `2026-05-01 10:30 UTC`. */
export const showDate = (v: string) => v.replace('T', ' ').replace(/(:\d\d)(\.\d+)?Z$/, '$1 UTC').replace(/(:\d\d)\.\d+$/, '$1');

export function dateRange(dates: string[]): string {
  const sorted = dates.filter((d) => d && !isNoDate(d)).sort();
  if (!sorted.length) return '';
  const a = showDate(sorted[0]);
  const b = showDate(sorted[sorted.length - 1]);
  return a === b ? a : `${a} – ${b}`;
}

/** Names with how many times each appears: `María López (3), Juan (1)`. */
export function countNames(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) if (n.trim()) counts.set(n.trim(), (counts.get(n.trim()) ?? 0) + 1);
  return [...counts].map(([n, c]) => (c > 1 ? `${n} (${c})` : n)).join(', ');
}

export const isPerson = (name: string) => !!name.trim() && name !== ANON && !/^tc=\{[0-9a-f-]+\}$/i.test(name);

// ---------- the document ----------

export type Removed = (id: string) => boolean;
/** Edits of one part: splices on its original text, for the fields that are removed. */
export type Editor = (xml: string, removed: Removed, dropped: Set<string>) => Splice[];

export interface XmlPart {
  entry: ZipEntry;
  text: string;
  enc: Encoding;
  editors: Editor[];
}

export interface Inner {
  entry: ZipEntry;
  bytes: Uint8Array;
  parsed: ParsedFile;
  /** Prefix of its fields' ids in this document. */
  prefix: string;
}

export const ALL: Removed = () => true;

/** Opens an Office file. Undefined when it is another kind of ZIP (or an Office file it cannot clean). */
export async function loadOffice(src: Source, parsePhoto: PhotoParser, maxSize: number, depth = 0): Promise<ParsedFile | undefined> {
  const zip = await openZip(src);
  if (!zip) return undefined;
  const byKey = new Map<string, ZipEntry>();
  let duplicate = false;
  for (const e of zip.entries) {
    const k = e.name.toLowerCase();
    if (byKey.has(k)) duplicate = true;
    byKey.set(k, e);
  }
  const typesEntry = byKey.get('[content_types].xml');
  const rootRelsEntry = byKey.get('_rels/.rels');
  if (!typesEntry || !rootRelsEntry) return undefined;

  let xmlBudget = XML_BUDGET;
  const readBytes = async (e: ZipEntry): Promise<Uint8Array> => {
    if (e.encrypted || (e.method !== 0 && e.method !== 8)) throw new CorruptFileError('A part cannot be read');
    if (e.size > PART_LIMIT) throw new CorruptFileError('A part is too big');
    const b = await zip.read(e, e.size);
    if (!b || b.length !== e.size) throw new CorruptFileError('A part is damaged');
    return b;
  };
  const xml = new Map<string, XmlPart>();
  const readXml = async (k: string): Promise<XmlPart | undefined> => {
    const have = xml.get(k);
    if (have) return have;
    const entry = byKey.get(k);
    if (!entry) return undefined;
    xmlBudget -= entry.size;
    if (xmlBudget < 0) throw new CorruptFileError('File too big');
    const part = { entry, ...decodeXml(await readBytes(entry)), editors: [] };
    xml.set(k, part);
    return part;
  };

  const types = (await readXml('[content_types].xml'))!;
  const rootRels = (await readXml('_rels/.rels'))!;
  const typeOf = (k: string): string | undefined => {
    for (const t of tagsNamed(types.text, 'Override')) if (attrOf(t, 'PartName')?.value.replace(/^\//, '').toLowerCase() === k) return attrOf(t, 'ContentType')?.value;
    const ext = k.slice(k.lastIndexOf('.') + 1);
    for (const t of tagsNamed(types.text, 'Default')) if (attrOf(t, 'Extension')?.value.toLowerCase() === ext) return attrOf(t, 'ContentType')?.value;
    return undefined;
  };

  // Every relationships file, to know which parts are used, and to drop the links to removed ones.
  const rels = new Map<string, Rel[]>();
  const parseRels = (k: string, part: XmlPart) => {
    const source = sourceOfRels(k) ?? '';
    const list: Rel[] = [];
    for (const t of tagsNamed(part.text, 'Relationship')) {
      const target = attrOf(t, 'Target');
      const external = attrOf(t, 'TargetMode')?.value === 'External';
      const r: Rel = { id: attrOf(t, 'Id')?.value ?? '', type: attrOf(t, 'Type')?.value ?? '', target: target?.value ?? '', external, from: t.from, to: elementEnd(part.text, t), targetAttr: target };
      if (!external && target) r.part = resolveTarget(source, target.value).find((x) => byKey.has(x));
      list.push(r);
    }
    rels.set(k, list);
  };
  parseRels('_rels/.rels', rootRels);
  const main = rels.get('_rels/.rels')!.find((r) => /\/officeDocument$/.test(r.type) && r.part);
  const kind = main?.part ? MAIN_TYPES[typeOf(main.part) ?? ''] : undefined;
  if (!main?.part || !kind) return undefined;
  // From here on it is an Office file: what cannot be read safely makes it one Lookr only inspects.
  if (duplicate) throw new CorruptFileError('Two parts have the same name');
  if (zip.entries.some((e) => e.encrypted)) throw new CorruptFileError('Encrypted parts');
  if (src.size > maxSize) throw new CorruptFileError('File too big');
  for (const e of zip.entries) {
    const k = e.name.toLowerCase();
    if (k.endsWith('.rels') && k !== '_rels/.rels') parseRels(k, (await readXml(k))!);
  }

  // Where the data of each entry starts, to copy it as it is.
  const dataStart = new Map<ZipEntry, number>();
  for (let i = 0; i < zip.entries.length; i += 64) {
    await Promise.all(
      zip.entries.slice(i, i + 64).map(async (e) => {
        const h = await src.read(e.offset, 30);
        if (h.length < 30 || u32le(h, 0) !== 0x04034b50 || u16le(h, 26) !== e.raw.name.length) throw new CorruptFileError('Damaged ZIP');
        const start = e.offset + 30 + u16le(h, 26) + u16le(h, 28);
        if (start + e.compressedSize > src.size) throw new CorruptFileError('Damaged ZIP');
        dataStart.set(e, start);
      }),
    );
  }

  /** Parts reached from the package through relationships, without the dropped ones. */
  const reachable = (dropped: Set<string>): Set<string> => {
    const seen = new Set<string>();
    const queue = [''];
    while (queue.length) {
      const source = queue.pop()!;
      for (const r of rels.get(source ? relsOf(source).toLowerCase() : '_rels/.rels') ?? []) {
        if (!r.part || dropped.has(r.part) || seen.has(r.part)) continue;
        seen.add(r.part);
        queue.push(r.part);
      }
    }
    return seen;
  };
  const used = reachable(new Set());

  const fields: Field[] = [];
  const warnings = new Set<WarningCode>();
  /** Fields whose removal drops whole parts. */
  const drops = new Map<string, string[]>();
  const add = (f: Omit<Field, 'group' | 'secrets'> & { group?: Group }) => {
    const field: Field = { group: GROUP, secrets: findSecrets(f.value), ...f };
    fields.push(field);
    return field;
  };
  const editor = (k: string, e: Editor) => xml.get(k)?.editors.push(e);

  // ----- document properties -----
  const propsPart = async (suffix: RegExp, fallback: string) => {
    const r = rels.get('_rels/.rels')!.find((x) => suffix.test(x.type) && x.part);
    return readXml(r?.part ?? fallback).then((p) => (p ? { k: r?.part ?? fallback, p } : undefined));
  };
  const core = await propsPart(/\/metadata\/core-properties$/i, 'docprops/core.xml');
  if (core) {
    const root = tagsNamed(core.p.text, 'coreProperties')[0];
    const children = root ? childElements(core.p.text, root) : [];
    children.forEach((t, i) => {
      const value = innerText(core.p.text, t);
      if (!value) return;
      const local = localName(t.name);
      const fieldKind: Kind = OFFICE_CORE[local] ?? 'other';
      const id = `core:${i}`;
      add({ id, kind: fieldKind, key: t.name, value: fieldKind === 'dates' ? showDate(value) : value, where: baseOf(core.k) });
      editor(core.k, (x, removed) => (removed(id) ? [remove(t.from, elementEnd(x, t))] : []));
    });
  }
  const app = await propsPart(/\/extended-?properties$/i, 'docprops/app.xml');
  if (app) {
    const root = tagsNamed(app.p.text, 'Properties')[0];
    for (const t of root ? childElements(app.p.text, root) : []) {
      const local = localName(t.name);
      if (local === 'TitlesOfParts' || local === 'HeadingPairs') continue;
      const fieldKind = OFFICE_APP[local];
      const value = innerText(app.p.text, t);
      if (!fieldKind || !value) continue;
      const id = `app:${local}`;
      add({ id, kind: fieldKind, key: local, value: local === 'TotalTime' ? `${value} min` : value, where: baseOf(app.k) });
      if (fieldKind !== 'technical') editor(app.k, (x, removed) => (removed(id) ? [remove(t.from, elementEnd(x, t))] : []));
    }
    // Names of the sheets, slides and headings: they come with how many of each there are.
    const titles = tagsNamed(app.p.text, 'TitlesOfParts')[0];
    if (titles) {
      const names = innerTexts(app.p.text, titles, 'lpstr');
      if (names.length) add({ id: 'app:titles', kind: 'description', key: 'TitlesOfParts', value: names.join(', '), where: baseOf(app.k) });
      editor(app.k, (x, removed) => {
        if (!removed('app:titles')) return [];
        return [titles, ...tagsNamed(x, 'HeadingPairs')].map((t) => remove(t.from, elementEnd(x, t)));
      });
    }
  }
  const custom = await propsPart(/\/custom-?properties$/i, 'docprops/custom.xml');
  if (custom) {
    tagsNamed(custom.p.text, 'property').forEach((t, i) => {
      const id = `custom:${i}`;
      add({ id, kind: 'other', key: attrOf(t, 'name')?.value ?? 'property', value: innerText(custom.p.text, t), where: baseOf(custom.k) });
      editor(custom.k, (x, removed) => (removed(id) ? [remove(t.from, elementEnd(x, t))] : []));
    });
  }

  // ----- parts that can go whole: the picture of the first page, labels, signatures, custom data -----
  const dropField = (id: string, part: string, f: Omit<Field, 'id' | 'group' | 'secrets'>) => {
    add({ id, ...f });
    drops.set(id, [part]);
  };
  const rootRel = (type: RegExp) => rels.get('_rels/.rels')!.filter((r) => type.test(r.type) && r.part).map((r) => r.part!);
  const thumbs = rootRel(/\/metadata\/thumbnail$/);
  for (const k of thumbs) {
    const e = byKey.get(k)!;
    const ext = k.slice(k.lastIndexOf('.') + 1);
    const mime = IMAGE_MIME[ext];
    const b = mime && e.size <= PREVIEW_LIMIT ? await readBytes(e) : undefined;
    dropField(`thumb:${k}`, k, { kind: 'thumbnail', key: 'Thumbnail', value: b ? pictureLabel(b) : ext.toUpperCase(), where: e.name, size: e.size, preview: b && mime ? { mime, bytes: b } : undefined });
  }
  for (const k of rootRel(/classificationlabels$/i)) {
    const p = await readXml(k);
    const labels = p ? tagsNamed(p.text, 'label').map((t) => [attrOf(t, 'id')?.value, attrOf(t, 'siteId')?.value].filter(Boolean).join(' · ')) : [];
    dropField(`labels:${k}`, k, { kind: 'other', key: 'LabelInfo', value: labels.join(', '), where: byKey.get(k)!.name });
  }
  for (const k of rootRel(/\/digital-signature\/origin$/)) {
    const sigs = (rels.get(relsOf(k).toLowerCase()) ?? []).filter((r) => r.part);
    dropField(`signature:${k}`, k, { kind: 'author', key: 'DigitalSignature', value: `XML-DSig (${sigs.length})`, where: byKey.get(k)!.name });
  }
  for (const e of zip.entries) {
    const k = e.name.toLowerCase();
    if (!/^customxml\/item\d+\.xml$/.test(k) || !used.has(k)) continue;
    const p = await readXml(k);
    // A Word file always has an empty list of sources for citations: that is not personal.
    if (!p || /^\s*(<\?[^>]*\?>\s*)?<(\w+:)?Sources\b/.test(p.text)) continue;
    const value = decodeEntities(p.text.replace(/<\?[^>]*\?>/g, '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (value) dropField(`customxml:${k}`, k, { kind: 'other', key: 'customXml', value: value.slice(0, 300), where: e.name });
  }

  // ----- who commented or changed it, and when -----
  const people = new People();
  if (kind.format === 'docx') await wordPeople(byKey, readXml, editor, people);
  if (kind.format === 'xlsx') await excelPeople(byKey, readXml, editor, people);
  if (kind.format === 'pptx') await powerPointPeople(byKey, readXml, editor, people);
  people.fields(add);

  // ----- paths of the computer it was saved on -----
  if (kind.format === 'xlsx') {
    const wb = main.part;
    const p = await readXml(wb);
    if (p) {
      const paths = tagsNamed(p.text, 'absPath');
      const url = paths.map((t) => attrOf(t, 'url')?.value).find(Boolean);
      if (url) add({ id: 'abspath', kind: 'other', key: 'absPath', value: url, where: baseOf(wb) });
      editor(wb, (x, removed) => {
        if (!removed('abspath')) return [];
        return tagsNamed(x, 'absPath').map((abs) => {
          // It sits alone in an mc:AlternateContent block: the block goes with it.
          const ac = x.lastIndexOf('<mc:AlternateContent', abs.from);
          const acClose = x.indexOf('</mc:AlternateContent>', abs.to);
          if (ac >= 0 && acClose >= 0 && x.lastIndexOf('</mc:AlternateContent>', abs.from) < ac) return remove(ac, acClose + '</mc:AlternateContent>'.length);
          return remove(abs.from, elementEnd(x, abs));
        });
      });
      const users = tagsNamed(p.text, 'fileSharing').map((t) => attrOf(t, 'userName')?.value ?? '').filter(isPerson);
      if (users.length) add({ id: 'file-sharing', kind: 'author', key: 'fileSharing', value: [...new Set(users)].join(', '), where: baseOf(wb) });
      editor(wb, (x, removed) =>
        removed('file-sharing') ? tagsNamed(x, 'fileSharing').flatMap((t) => t.attrs.filter((a) => a.name === 'userName' && isPerson(a.value)).map((a) => remove(a.from, a.to))) : [],
      );
    }
  }
  for (const [k, list] of rels) {
    for (const r of list) {
      if (!r.external || !r.targetAttr || /\/hyperlink$/.test(r.type)) continue;
      const target = r.targetAttr;
      if (/\/attachedTemplate$/.test(r.type)) {
        // The template a Word file was made from: often in C:\Users\<name>\AppData\…
        const id = `template:${k}:${r.id}`;
        add({ id, kind: 'other', key: 'AttachedTemplate', value: decodePath(r.target), where: baseOf(k) });
        editor(k, (_x, removed) => (removed(id) ? [remove(r.from, r.to)] : []));
        const settings = sourceOfRels(k)?.toLowerCase();
        const sp = settings ? await readXml(settings) : undefined;
        if (sp && settings) {
          editor(settings, (x, removed) => {
            if (!removed(id)) return [];
            return tagsNamed(x, 'attachedTemplate')
              .filter((t) => attrOf(t, 'id')?.value === r.id)
              .map((t) => remove(t.from, elementEnd(x, t)));
          });
        }
        continue;
      }
      const path = r.target.replace(/\\/g, '/');
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (!LOCAL_PATH.test(r.target) || !name || name === r.target) continue;
      const id = `link:${k}:${r.id}`;
      // Only the name of the file is kept: the link still works with the file next to this one.
      add({ id, kind: 'other', key: 'ExternalLink', value: decodePath(r.target.replace(/^file:\/*/i, '')), where: baseOf(k) });
      editor(k, (_x, removed) => (removed(id) ? [setValue(target, escapeText(name).replace(/"/g, '&quot;'))] : []));
    }
  }

  // ----- photos inside, and workbooks inside charts -----
  const inner: Inner[] = [];
  let photoBudget = PHOTO_BUDGET;
  let location: { lat: number; lon: number } | undefined;
  for (const e of zip.entries) {
    const k = e.name.toLowerCase();
    if (!used.has(k) || thumbs.includes(k) || e.size === 0) continue;
    const photo = PHOTO.test(k);
    if (!photo && !(PACKAGE.test(k) && depth < MAX_DEPTH)) continue;
    photoBudget -= e.size;
    if (photoBudget < 0) throw new CorruptFileError('File too big');
    const bytes = await readBytes(e);
    let parsed: ParsedFile | undefined;
    try {
      parsed = photo ? parsePhoto(bytes) : await loadOffice(bytesSource(bytes), parsePhoto, maxSize, depth + 1);
    } catch {
      parsed = undefined;
    }
    // A photo cut short (or a broken workbook) is left as it is.
    if (!parsed || parsed.incomplete) continue;
    const prefix = `${k}#`;
    inner.push({ entry: e, bytes, parsed, prefix });
    location ??= parsed.location;
    for (const f of parsed.fields) {
      const where = f.where && f.where !== f.group ? `${baseOf(e.name)} · ${f.where}` : baseOf(e.name);
      fields.push({ ...f, id: prefix + f.id, where });
    }
    if (parsed.warnings.includes('macros')) warnings.add('macros');
  }

  // ----- parts nothing uses: Office does not show them, but they are there (a deleted photo…) -----
  const unused = zip.entries.filter((e) => {
    const k = e.name.toLowerCase();
    return !used.has(k) && k !== '[content_types].xml' && !k.endsWith('.rels') && !k.endsWith('/') && !METADATA_PART.test(k);
  });
  // If most parts look unused, the relationships were not understood: better to leave them.
  if (unused.length && unused.length <= zip.entries.length / 2) {
    for (const e of unused) {
      const k = e.name.toLowerCase();
      const mime = IMAGE_MIME[k.slice(k.lastIndexOf('.') + 1)];
      // A photo is read to say what it holds: one with a place goes with the place.
      let b: Uint8Array | undefined;
      if (PHOTO.test(k) && e.size <= photoBudget) {
        photoBudget -= e.size;
        b = await readBytes(e).catch(() => undefined);
      }
      let contains: Kind[] | undefined;
      try {
        const photo = b ? parsePhoto(b) : undefined;
        contains = photo ? [...new Set(photo.fields.map((f) => f.kind).filter((x) => x !== 'technical'))] : undefined;
      } catch {
        contains = undefined;
      }
      const preview = b && mime && b.length <= PREVIEW_LIMIT ? { mime, bytes: b } : undefined;
      dropField(`unused:${k}`, k, { kind: 'hidden', key: 'UnusedPart', value: e.name, where: e.name, size: e.size, preview, contains: contains?.length ? contains : undefined });
    }
  }

  // ----- the ZIP archive itself -----
  const timeExtras = (x: Uint8Array) => extraIds(x).some((id) => TIME_EXTRAS.has(id));
  const dated = zip.entries.filter((e) => e.raw.date !== ZIP_NO_DATE || e.raw.time !== 0 || timeExtras(e.raw.extra));
  if (dated.length) {
    const ds = dated.map((e) => e.modified).filter((d): d is string => !!d).sort();
    const value = ds.length ? (ds[0] === ds[ds.length - 1] ? ds[0] : `${ds[0]} – ${ds[ds.length - 1]}`) : '';
    add({ id: 'zip-dates', kind: 'dates', key: 'Modified', value, where: 'ZIP' });
  }
  if (zip.comment.trim()) add({ id: 'zip-comment', kind: 'description', key: 'Comment', value: zip.comment, where: 'ZIP' });
  const commented = zip.entries.filter((e) => e.comment.trim());
  if (commented.length) add({ id: 'entry-comments', kind: 'description', key: 'Comment', value: commented.slice(0, 5).map((e) => e.comment).join(' · '), where: 'ZIP' });
  const first = zip.entries.reduce((m, e) => Math.min(m, e.offset), zip.cdOffset);
  const extra = first + (src.size - zip.end);
  if (extra > 0) add({ id: 'trailing', kind: 'hidden', key: 'TrailingData', value: 'data', size: extra });

  if (byKey.has('word/vbaproject.bin') || [...byKey.keys()].some((k) => /(^|\/)vbaproject\.bin$/.test(k) || k.startsWith('xl/macrosheets/'))) warnings.add('macros');

  // ----- dropping parts: the links to them, their own links, and what only they used -----
  const droppedBy = (removed: Removed): Set<string> => {
    const out = new Set<string>();
    for (const [id, parts] of drops) if (removed(id)) for (const p of parts) out.add(p);
    if (!out.size) return out;
    const still = reachable(out);
    for (const k of used) if (!still.has(k)) out.add(k);
    for (const k of [...out]) out.add(relsOf(k).toLowerCase());
    return out;
  };
  for (const [k] of rels) {
    editor(k, (_x, _removed, dropped) => (rels.get(k) ?? []).filter((r) => r.part && dropped.has(r.part)).map((r) => remove(r.from, r.to)));
  }
  editor('[content_types].xml', (x, _removed, dropped) =>
    tagsNamed(x, 'Override')
      .filter((t) => dropped.has((attrOf(t, 'PartName')?.value ?? '').replace(/^\//, '').toLowerCase()))
      .map((t) => remove(t.from, elementEnd(x, t))),
  );

  // ----- what the content itself holds: keys and paths that cleaning does not touch -----
  const everything = droppedBy(ALL);
  const normalized = (p: XmlPart) => applySplices(p.text, p.editors.flatMap((ed) => ed(p.text, ALL, everything)));
  const content: ContentFinding[] = [];
  let scanBudget = SCAN_BUDGET;
  for (const e of zip.entries) {
    const k = e.name.toLowerCase();
    if (scanBudget <= 0) break;
    if (!/\.(xml|rels|vml)$/.test(k) || everything.has(k) || METADATA_PART.test(k) || k === '[content_types].xml' || e.size === 0) continue;
    if (!used.has(k) && !k.endsWith('.rels')) continue;
    const p = xml.get(k);
    let text: string;
    if (p) text = normalized(p);
    else {
      if (e.size > Math.min(4 * 1024 * 1024, scanBudget) || e.method !== 0 && e.method !== 8) continue;
      const b = await zip.read(e, e.size);
      if (!b) continue;
      text = decodeUtf8(b);
    }
    scanBudget -= text.length;
    const secrets = findSecrets(text).filter((s) => s.severity !== 'low');
    if (secrets.length) content.push({ where: e.name, secrets });
  }
  for (const x of inner) content.push(...(x.parsed.content ?? []).map((c) => ({ ...c, where: `${baseOf(x.entry.name)} · ${c.where}` })));

  // ----- writing -----
  const write = (ctx: WriteContext): Patched => {
    const removed = removedFn(ctx);
    if (ctx.aiLabel) ctx.notes.add('ai-label-unsupported');
    const dropped = droppedBy(removed);
    const datesGo = removed('zip-dates');
    const entries: OutEntry[] = [];
    for (const e of zip.entries) {
      const k = e.name.toLowerCase();
      if (dropped.has(k)) continue;
      let data: Uint8Array | undefined;
      const p = xml.get(k);
      if (p?.editors.length) {
        const text = applySplices(p.text, p.editors.flatMap((ed) => ed(p.text, removed, dropped)));
        if (text !== p.text) data = encodeXml(text, p.enc);
      }
      const x = inner.find((i) => i.entry === e);
      if (x && x.parsed.fields.some((f) => removed(x.prefix + f.id))) {
        const decisions = new Map(x.parsed.fields.map((f) => [f.id, removed(x.prefix + f.id) ? ('remove' as const) : ('keep' as const)]));
        const out = x.parsed.write({ decisions, notes: new Set() });
        data = out instanceof Uint8Array ? out : materialize(out, x.bytes);
      }
      const time = datesGo ? 0 : e.raw.time;
      const date = datesGo ? ZIP_NO_DATE : e.raw.date;
      const extraFields = keepExtras(e.raw.extra, datesGo);
      const comment = removed('entry-comments') ? new Uint8Array(0) : e.raw.comment;
      const start = dataStart.get(e)!;
      if (data) {
        const method = e.method === 0 ? 0 : 8;
        const packed = method === 8 ? deflateSync(data, { level: 6 }) : data;
        entries.push({ e, data: packed, method, flags: e.raw.flags & 0x0800, crc: crc32(data), csize: packed.length, usize: data.length, time, date, extra: extraFields, comment });
      } else {
        entries.push({ e, data: { from: start, to: start + e.compressedSize }, method: e.method, flags: e.raw.flags & ~0x0008, crc: e.raw.crc, csize: e.compressedSize, usize: e.size, time, date, extra: extraFields, comment });
      }
    }
    const keepTrailing = !removed('trailing');
    const prefix: OutputPart[] = keepTrailing && first > 0 ? [{ from: 0, to: first }] : [];
    const suffix: OutputPart[] = keepTrailing && zip.end < src.size ? [{ from: zip.end, to: src.size }] : [];
    return buildZip(entries, removed('zip-comment') ? new Uint8Array(0) : zip.commentRaw, prefix, suffix);
  };

  // What must not change: every part but the metadata, with what cleaning edits taken out.
  const essence = (): Uint8Array[] => {
    const out: Uint8Array[] = [];
    const names = zip.entries.map((e) => e.name.toLowerCase()).filter((k) => !everything.has(k) && !METADATA_PART.test(k) && k !== '[content_types].xml' && k !== '_rels/.rels').sort();
    for (const k of names) {
      const e = byKey.get(k)!;
      const x = inner.find((i) => i.entry === e);
      const p = xml.get(k);
      let payload: Uint8Array;
      if (x) payload = concat(x.parsed.essence());
      // The CRC of the part with all the edits made: the CRC of the clean part, when it was edited.
      else if (p?.editors.length) payload = u32(crc32(encodeXml(normalized(p), p.enc)));
      else payload = u32(e.raw.crc);
      out.push(concat([utf8Encoder.encode(k), new Uint8Array(1), payload]));
    }
    return out;
  };

  return {
    format: kind.format,
    media: 'document',
    mime: kind.mime,
    ext: kind.ext,
    label: kind.ext.toUpperCase(),
    fields,
    warnings: [...warnings],
    location,
    orientation: 1,
    content,
    write,
    essence,
  };
}

/** Parts that are only metadata: not part of what the document looks like. */
const METADATA_PART = /^(docprops\/|docmetadata\/|_xmlsignatures\/|word\/people\.xml$|xl\/persons\/|ppt\/(authors|commentauthors)\.xml$)/;

/** Elements directly inside an element. */
export function childElements(xml: string, parent: Tag): Tag[] {
  const end = elementEnd(xml, parent);
  const out: Tag[] = [];
  let at = parent.to;
  while (at < end) {
    const lt = xml.indexOf('<', at);
    if (lt < 0 || lt >= end) break;
    if (xml.startsWith('</', lt) || xml.startsWith('<!--', lt) || xml.startsWith('<?', lt)) {
      at = xml.indexOf('>', lt) + 1 || end;
      continue;
    }
    const t = tagAt(xml, lt);
    if (!t) break;
    out.push(t);
    at = elementEnd(xml, t);
  }
  return out;
}

function innerTexts(xml: string, parent: Tag, local: string): string[] {
  const inside = xml.slice(parent.to, elementEnd(xml, parent));
  return tagsNamed(inside, local).map((t) => innerText(inside, t)).filter(Boolean);
}

// ---------- people ----------

/** Names and dates of comments and changes, gathered from all the parts that hold them. */
export class People {
  commentNames: string[] = [];
  commentDates: string[] = [];
  commentParts: string[] = [];
  revisionNames: string[] = [];
  revisionDates: string[] = [];
  revisionParts: string[] = [];
  accounts: string[] = [];
  accountParts: string[] = [];

  fields(add: (f: Omit<Field, 'group' | 'secrets'>) => Field): void {
    const where = (parts: string[]) => [...new Set(parts.map(baseOf))].slice(0, 3).join(', ');
    const names = (list: string[]) => countNames(list.filter(isPerson));
    if (names(this.commentNames)) add({ id: 'comment-authors', kind: 'author', key: 'CommentAuthors', value: names(this.commentNames), where: where(this.commentParts) });
    if (dateRange(this.commentDates)) add({ id: 'comment-dates', kind: 'dates', key: 'CommentDates', value: dateRange(this.commentDates), where: where(this.commentParts) });
    if (names(this.revisionNames)) add({ id: 'revision-authors', kind: 'author', key: 'RevisionAuthors', value: names(this.revisionNames), where: where(this.revisionParts) });
    if (dateRange(this.revisionDates)) add({ id: 'revision-dates', kind: 'dates', key: 'RevisionDates', value: dateRange(this.revisionDates), where: where(this.revisionParts) });
    const accounts = [...new Set(this.accounts.filter(Boolean))];
    if (accounts.length) add({ id: 'accounts', kind: 'author', key: 'Accounts', value: accounts.join(', '), where: where(this.accountParts) });
  }
}

type ReadXml = (k: string) => Promise<XmlPart | undefined>;
type AddEditor = (k: string, e: Editor) => void;

const dateAttr = (a: Attr) => localName(a.name) === 'date' || localName(a.name) === 'dateUtc';

async function wordPeople(byKey: Map<string, ZipEntry>, readXml: ReadXml, editor: AddEditor, people: People): Promise<void> {
  for (const k of byKey.keys()) {
    if (!/^word\/(glossary\/)?[^/]+\.xml$/.test(k)) continue;
    const p = await readXml(k);
    if (!p) continue;
    const base = baseOf(k);
    if (base === 'people.xml') {
      for (const t of tagsNamed(p.text, 'person')) {
        const who = attrOf(t, 'author')?.value ?? '';
        const info = tagsNamed(p.text.slice(t.to, elementEnd(p.text, t)), 'presenceInfo')[0];
        const user = info && attrOf(info, 'userId')?.value;
        if (user && isPerson(who)) {
          people.accounts.push(user !== who ? `${who} (${user})` : who);
          people.accountParts.push(k);
        }
      }
      editor(k, (x, removed) => {
        // Names still used by what is kept: their person entries stay.
        const kept = new Set<string>();
        if (!removed('comment-authors')) people.commentNames.forEach((n) => kept.add(n));
        if (!removed('revision-authors')) people.revisionNames.forEach((n) => kept.add(n));
        const out: Splice[] = [];
        const seen = new Set<string>();
        for (const t of tagsNamed(x, 'person')) {
          const a = attrOf(t, 'author');
          const who = a?.value ?? '';
          const anon = !kept.has(who);
          const name = anon ? ANON : who;
          const end = elementEnd(x, t);
          if (seen.has(name)) {
            out.push(remove(t.from, end));
            continue;
          }
          seen.add(name);
          if (anon && a && who !== ANON) out.push(setValue(a, ANON));
          if (anon || removed('accounts')) {
            const inside = x.slice(t.to, end);
            for (const info of tagsNamed(inside, 'presenceInfo')) out.push(remove(t.to + info.from, t.to + elementEnd(inside, info)));
          }
        }
        return out;
      });
      continue;
    }
    if (base === 'commentsextensible.xml') {
      for (const t of tagsWith(p.text, 'dateUtc')) {
        const d = attrOf(t, 'dateUtc');
        if (d) people.commentDates.push(d.value);
      }
      editor(k, (x, removed) => (removed('comment-dates') ? tagsWith(x, 'dateUtc').flatMap((t) => t.attrs.filter((a) => localName(a.name) === 'dateUtc' && !isNoDate(a.value)).map((a) => setValue(a, NO_DATE))) : []));
      continue;
    }
    // Tracked changes, and comments: `w:author`, `w:initials`, `w:date` (and `w16du:dateUtc`).
    const tags = tagsWith(p.text, 'author');
    if (!tags.length) continue;
    for (const t of tags) {
      const comment = localName(t.name) === 'comment';
      const who = attrOf(t, 'author')?.value ?? '';
      (comment ? people.commentNames : people.revisionNames).push(who);
      (comment ? people.commentParts : people.revisionParts).push(k);
      for (const a of t.attrs) if (dateAttr(a)) (comment ? people.commentDates : people.revisionDates).push(a.value);
    }
    editor(k, (x, removed) => {
      const out: Splice[] = [];
      for (const t of tagsWith(x, 'author')) {
        const comment = localName(t.name) === 'comment';
        const names = removed(comment ? 'comment-authors' : 'revision-authors');
        const dates = removed(comment ? 'comment-dates' : 'revision-dates');
        for (const a of t.attrs) {
          const local = localName(a.name);
          if (local === 'author' && names && a.value !== ANON) out.push(setValue(a, ANON));
          else if (local === 'initials' && names) out.push(remove(a.from, a.to));
          else if (dateAttr(a) && dates) out.push(remove(a.from, a.to));
        }
      }
      return out;
    });
  }
}

async function excelPeople(byKey: Map<string, ZipEntry>, readXml: ReadXml, editor: AddEditor, people: People): Promise<void> {
  // Even parts nothing links to: they are still in the file.
  for (const k of byKey.keys()) {
    if (/^xl\/(comments\/comment\d*|comments\d*)\.xml$/.test(k)) {
      const p = (await readXml(k))!;
      const authors = tagsNamed(p.text, 'author').map((t) => innerText(p.text, t));
      people.commentNames.push(...authors);
      people.commentParts.push(k);
      editor(k, (x, removed) => {
        if (!removed('comment-authors')) return [];
        const out: Splice[] = [];
        const list = tagsNamed(x, 'author');
        const names = list.map((t) => innerText(x, t));
        list.forEach((t, i) => {
          const close = closeStart(x, t);
          if (isPerson(names[i]) && close >= t.to) out.push({ from: t.to, to: close, text: ANON });
        });
        // Excel starts each comment with its author's name in bold: "María López:".
        for (const c of tagsNamed(x, 'comment')) {
          const name = names[Number(attrOf(c, 'authorId')?.value ?? -1)];
          if (!name || !isPerson(name)) continue;
          const body = x.slice(c.to, elementEnd(x, c));
          const tt = tagsNamed(body, 't')[0];
          if (!tt || tt.selfClosing) continue;
          const close = body.indexOf('</', tt.to);
          const text = decodeEntities(body.slice(tt.to, close));
          if (text.startsWith(`${name}:`)) out.push({ from: c.to + tt.to, to: c.to + close, text: `${ANON}:${escapeText(text.slice(name.length + 1))}` });
        }
        return out;
      });
    } else if (/^xl\/threadedcomments\/[^/]+\.xml$/.test(k)) {
      const p = (await readXml(k))!;
      for (const t of tagsWith(p.text, 'dT')) people.commentDates.push(attrOf(t, 'dT')?.value ?? '');
      people.commentParts.push(k);
      editor(k, (x, removed) => (removed('comment-dates') ? tagsWith(x, 'dT').flatMap((t) => t.attrs.filter((a) => a.name === 'dT' && !isNoDate(a.value)).map((a) => setValue(a, NO_DATE))) : []));
    } else if (/^xl\/persons\/[^/]+\.xml$/.test(k)) {
      const p = (await readXml(k))!;
      for (const t of tagsNamed(p.text, 'person')) {
        const who = attrOf(t, 'displayName')?.value ?? '';
        const user = attrOf(t, 'userId')?.value;
        people.commentNames.push(who);
        if (user && isPerson(who)) {
          people.accounts.push(user !== who ? `${who} (${user})` : who);
          people.accountParts.push(k);
        }
      }
      editor(k, (x, removed) => {
        const names = removed('comment-authors');
        const out: Splice[] = [];
        for (const t of tagsNamed(x, 'person')) {
          for (const a of t.attrs) {
            if (a.name === 'displayName' && names && a.value !== ANON) out.push(setValue(a, ANON));
            if ((a.name === 'userId' || a.name === 'providerId') && (names || removed('accounts'))) out.push(remove(a.from, a.to));
          }
        }
        return out;
      });
    } else if (/^xl\/revisions\/(revisionheaders|usernames)\.xml$/.test(k)) {
      // A shared workbook keeps who changed what, and when.
      const p = (await readXml(k))!;
      for (const t of [...tagsWith(p.text, 'userName'), ...tagsNamed(p.text, 'userInfo')]) {
        const who = attrOf(t, 'userName')?.value ?? attrOf(t, 'name')?.value ?? '';
        people.revisionNames.push(who);
        const d = attrOf(t, 'dateTime')?.value;
        if (d) people.revisionDates.push(d);
      }
      people.revisionParts.push(k);
      editor(k, (x, removed) => {
        const out: Splice[] = [];
        for (const t of [...tagsWith(x, 'userName'), ...tagsNamed(x, 'userInfo')]) {
          for (const a of t.attrs) {
            if ((a.name === 'userName' || (a.name === 'name' && localName(t.name) === 'userInfo')) && removed('revision-authors') && a.value !== ANON) out.push(setValue(a, ANON));
            if (a.name === 'dateTime' && removed('revision-dates') && !isNoDate(a.value)) out.push(setValue(a, NO_DATE));
          }
        }
        return out;
      });
    }
  }
}

async function powerPointPeople(byKey: Map<string, ZipEntry>, readXml: ReadXml, editor: AddEditor, people: People): Promise<void> {
  for (const k of byKey.keys()) {
    if (k === 'ppt/commentauthors.xml' || k === 'ppt/authors.xml') {
      const p = (await readXml(k))!;
      const modern = k === 'ppt/authors.xml';
      for (const t of tagsNamed(p.text, modern ? 'author' : 'cmAuthor')) {
        const who = attrOf(t, 'name')?.value ?? '';
        people.commentNames.push(who);
        people.commentParts.push(k);
        const inside = p.text.slice(t.to, elementEnd(p.text, t));
        const user = modern ? attrOf(t, 'userId')?.value : (tagsNamed(inside, 'presenceInfo')[0] && attrOf(tagsNamed(inside, 'presenceInfo')[0], 'userId')?.value);
        if (user && isPerson(who)) {
          people.accounts.push(user !== who ? `${who} (${user})` : who);
          people.accountParts.push(k);
        }
      }
      editor(k, (x, removed) => {
        const names = removed('comment-authors');
        const accounts = names || removed('accounts');
        const out: Splice[] = [];
        for (const t of tagsNamed(x, modern ? 'author' : 'cmAuthor')) {
          for (const a of t.attrs) {
            if (a.name === 'name' && names && a.value !== ANON) out.push(setValue(a, ANON));
            if (a.name === 'initials' && names && a.value !== ANON_INITIALS) out.push(setValue(a, ANON_INITIALS));
            // PowerPoint needs these two: they become what it writes for an account that is not online.
            if (modern && a.name === 'userId' && accounts && a.value !== ANON) out.push(setValue(a, ANON));
            if (modern && a.name === 'providerId' && accounts && a.value !== 'None') out.push(setValue(a, 'None'));
          }
          if (!modern && accounts) {
            const end = elementEnd(x, t);
            const inside = x.slice(t.to, end);
            // The account is in an extension of its own (`p:ext`), which goes whole.
            for (const ext of tagsNamed(inside, 'ext')) {
              const extEnd = elementEnd(inside, ext);
              if (tagsNamed(inside.slice(ext.to, extEnd), 'presenceInfo').length) out.push(remove(t.to + ext.from, t.to + extEnd));
            }
          }
        }
        return out;
      });
    } else if (/^ppt\/comments\/[^/]+\.xml$/.test(k)) {
      const p = (await readXml(k))!;
      const attr = (t: Tag) => attrOf(t, 'created') ?? attrOf(t, 'dt');
      for (const t of [...tagsWith(p.text, 'dt'), ...tagsWith(p.text, 'created')]) people.commentDates.push(attr(t)?.value ?? '');
      people.commentParts.push(k);
      editor(k, (x, removed) => {
        if (!removed('comment-dates')) return [];
        return [...tagsWith(x, 'dt'), ...tagsWith(x, 'created')].flatMap((t) => t.attrs.filter((a) => (a.name === 'dt' || a.name === 'created') && !isNoDate(a.value)).map((a) => setValue(a, NO_DATE)));
      });
    }
  }
}

export function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ---------- writing the ZIP archive ----------

export interface OutEntry {
  e: ZipEntry;
  /** The compressed data: new bytes, or the original ones (a range of the original file). */
  data: OutputPart;
  method: number;
  flags: number;
  crc: number;
  csize: number;
  usize: number;
  time: number;
  date: number;
  extra: Uint8Array;
  comment: Uint8Array;
}

/** Extra fields with dates (extended timestamps, NTFS times, Unix times and owner). */
export const TIME_EXTRAS = new Set([0x5455, 0x000a, 0x5855, 0x7855, 0x7875, 0x000d]);

export function extraIds(x: Uint8Array): number[] {
  const ids: number[] = [];
  for (let p = 0; p + 4 <= x.length; p += 4 + u16le(x, p + 2)) ids.push(u16le(x, p));
  return ids;
}

/** The extra fields to write again: never the ZIP64 one (written anew when needed), nor dates when they go. */
export function keepExtras(x: Uint8Array, datesGo: boolean): Uint8Array {
  const parts: Uint8Array[] = [];
  for (let p = 0; p + 4 <= x.length; ) {
    const id = u16le(x, p);
    const len = u16le(x, p + 2);
    if (p + 4 + len > x.length) break;
    if (id !== 0x0001 && !(datesGo && TIME_EXTRAS.has(id))) parts.push(x.subarray(p, p + 4 + len));
    p += 4 + len;
  }
  return concat(parts);
}

export const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, true);
  return b;
};

function zip64Extra(values: number[]): Uint8Array {
  const b = new Uint8Array(4 + 8 * values.length);
  const v = new DataView(b.buffer);
  v.setUint16(0, 1, true);
  v.setUint16(2, 8 * values.length, true);
  values.forEach((n, i) => {
    v.setUint32(4 + 8 * i, n % 2 ** 32, true);
    v.setUint32(8 + 8 * i, Math.floor(n / 2 ** 32), true);
  });
  return b;
}

const MAX32 = 0xffffffff;

export function buildZip(list: OutEntry[], comment: Uint8Array, prefix: OutputPart[], suffix: OutputPart[]): Patched {
  const parts: OutputPart[] = [];
  let pos = 0;
  const push = (p: OutputPart) => {
    parts.push(p);
    pos += p instanceof Uint8Array ? p.length : p.to - p.from;
  };
  prefix.forEach(push);
  const central: Uint8Array[] = [];
  for (const x of list) {
    const offset = pos;
    const name = x.e.raw.name;
    const big = x.csize >= MAX32 || x.usize >= MAX32;
    const localExtra = big ? concat([zip64Extra([x.usize, x.csize]), x.extra]) : x.extra;
    const h = new Uint8Array(30 + name.length + localExtra.length);
    const v = new DataView(h.buffer);
    v.setUint32(0, 0x04034b50, true);
    v.setUint16(4, big ? 45 : 20, true);
    v.setUint16(6, x.flags, true);
    v.setUint16(8, x.method, true);
    v.setUint16(10, x.time, true);
    v.setUint16(12, x.date, true);
    v.setUint32(14, x.crc, true);
    v.setUint32(18, big ? MAX32 : x.csize, true);
    v.setUint32(22, big ? MAX32 : x.usize, true);
    v.setUint16(26, name.length, true);
    v.setUint16(28, localExtra.length, true);
    h.set(name, 30);
    h.set(localExtra, 30 + name.length);
    push(h);
    push(x.data);

    const z64: number[] = [];
    if (x.usize >= MAX32) z64.push(x.usize);
    if (x.csize >= MAX32) z64.push(x.csize);
    if (offset >= MAX32) z64.push(offset);
    const cdExtra = z64.length ? concat([zip64Extra(z64), x.extra]) : x.extra;
    const c = new Uint8Array(46 + name.length + cdExtra.length + x.comment.length);
    const w = new DataView(c.buffer);
    w.setUint32(0, 0x02014b50, true);
    w.setUint16(4, x.e.raw.madeBy, true);
    w.setUint16(6, z64.length ? 45 : 20, true);
    w.setUint16(8, x.flags, true);
    w.setUint16(10, x.method, true);
    w.setUint16(12, x.time, true);
    w.setUint16(14, x.date, true);
    w.setUint32(16, x.crc, true);
    w.setUint32(20, x.csize >= MAX32 ? MAX32 : x.csize, true);
    w.setUint32(24, x.usize >= MAX32 ? MAX32 : x.usize, true);
    w.setUint16(28, name.length, true);
    w.setUint16(30, cdExtra.length, true);
    w.setUint16(32, x.comment.length, true);
    w.setUint16(36, x.e.raw.internal, true);
    w.setUint32(38, x.e.raw.external, true);
    w.setUint32(42, offset >= MAX32 ? MAX32 : offset, true);
    c.set(name, 46);
    c.set(cdExtra, 46 + name.length);
    c.set(x.comment, 46 + name.length + cdExtra.length);
    central.push(c);
  }
  const cdStart = pos;
  central.forEach(push);
  const cdSize = pos - cdStart;
  const count = list.length;
  if (count >= 0xffff || cdStart >= MAX32 || cdSize >= MAX32) {
    const at = pos;
    const r = new Uint8Array(56 + 20);
    const v = new DataView(r.buffer);
    const put64 = (o: number, n: number) => {
      v.setUint32(o, n % 2 ** 32, true);
      v.setUint32(o + 4, Math.floor(n / 2 ** 32), true);
    };
    v.setUint32(0, 0x06064b50, true);
    put64(4, 44);
    v.setUint16(12, 45, true);
    v.setUint16(14, 45, true);
    put64(24, count);
    put64(32, count);
    put64(40, cdSize);
    put64(48, cdStart);
    v.setUint32(56, 0x07064b50, true);
    put64(64, at);
    v.setUint32(72, 1, true);
    push(r);
  }
  const end = new Uint8Array(22 + comment.length);
  const v = new DataView(end.buffer);
  v.setUint32(0, 0x06054b50, true);
  v.setUint16(8, Math.min(count, 0xffff), true);
  v.setUint16(10, Math.min(count, 0xffff), true);
  v.setUint32(12, Math.min(cdSize, MAX32), true);
  v.setUint32(16, Math.min(cdStart, MAX32), true);
  v.setUint16(20, comment.length, true);
  end.set(comment, 22);
  push(end);
  suffix.forEach(push);
  return { parts, size: pos };
}
