// OpenDocument files: the text documents, spreadsheets and presentations of LibreOffice and other
// programs (odt, ods, odp and their templates). Like Word files, they are ZIP archives of XML parts.
// What they say about the people who made them is in meta.xml (authors, dates, editing time,
// program, template, properties brought from Office), in the comments and tracked changes of the
// content (names, initials and dates), in settings.xml (the printer) and in a picture of the first
// page. Those parts are edited; every other part is copied as it is, still compressed. Photos inside
// are cleaned with the same code as any other file.

import { deflateSync } from 'fflate';
import { concat, decodeUtf8, u16le, u32le, utf8Encoder } from './bytes';
import { crc32 } from './crc32';
import { removedFn, type ParsedFile } from './format';
import { ODF_META, pictureLabel } from './inspect';
import {
  ALL,
  ANON,
  applySplices,
  attrOf,
  baseOf,
  buildZip,
  childElements,
  closeStart,
  decodePath,
  decodeXml,
  elementEnd,
  encodeXml,
  escapeText,
  extraIds,
  IMAGE_MIME,
  innerText,
  keepExtras,
  localName,
  PART_LIMIT,
  People,
  PHOTO,
  PHOTO_BUDGET,
  PREVIEW_LIMIT,
  remove,
  SCAN_BUDGET,
  showDate,
  tagsNamed,
  TIME_EXTRAS,
  u32,
  XML_BUDGET,
  ZIP_NO_DATE,
  type Inner,
  type OutEntry,
  type PhotoParser,
  type Removed,
  type Splice,
  type Tag,
  type XmlPart,
  type Editor,
} from './office';
import { findSecrets } from './secrets';
import { materialize, type OutputPart, type Patched, type Source } from './source';
import { CorruptFileError, ProtectedFileError, type ContentFinding, type Field, type Group, type Kind, type WarningCode, type WriteContext } from './types';
import { openZip, type ZipEntry } from './zipread';

interface Variant {
  format: 'odt' | 'ods' | 'odp';
  ext: string;
  mime: string;
}

const ODF = 'application/vnd.oasis.opendocument.';
const variant = (format: Variant['format'], ext: string, sub: string): Variant => ({ format, ext, mime: ODF + sub });

/** The `mimetype` entry (or the manifest) says which kind of file it is. */
const VARIANTS: Record<string, Variant> = {
  [`${ODF}text`]: variant('odt', 'odt', 'text'),
  [`${ODF}text-template`]: variant('odt', 'ott', 'text-template'),
  [`${ODF}spreadsheet`]: variant('ods', 'ods', 'spreadsheet'),
  [`${ODF}spreadsheet-template`]: variant('ods', 'ots', 'spreadsheet-template'),
  [`${ODF}presentation`]: variant('odp', 'odp', 'presentation'),
  [`${ODF}presentation-template`]: variant('odp', 'otp', 'presentation-template'),
};

const GROUP: Group = 'OpenDocument';
/** The date a tracked change needs (it cannot go): the one ZIP files use for "no date". */
const NO_DATE = '1980-01-01T00:00:00';

/** Kinds of the elements of meta.xml, by local name, whatever their prefix. */
const META_LOCAL: Record<string, Kind> = {
  'initial-creator': 'author',
  creator: 'author',
  'printed-by': 'author',
  'creation-date': 'dates',
  date: 'dates',
  'print-date': 'dates',
  generator: 'software',
  title: 'description',
  description: 'description',
  subject: 'description',
  'editing-duration': 'other',
  'editing-cycles': 'other',
  language: 'technical',
};

/** Properties a file brought from Office keeps as user-defined ones. */
const USER_DEFINED: Record<string, Kind> = {
  Company: 'author',
  Manager: 'author',
  AppVersion: 'software',
  Category: 'description',
  OOXMLCorePropertyCategory: 'description',
};

/** Signatures of the content, of the macros, and of the whole package. */
const SIGNATURES = ['META-INF/documentsignatures.xml', 'META-INF/macrosignatures.xml', 'META-INF/packagesignatures.xml'];

/** `PT1H5M30S` → `1 h 5 min 30 s`. */
function duration(v: string): string {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)(?:[.,]\d+)?S)?)?$/.exec(v.trim());
  if (!m || !m.slice(1).some(Boolean)) return v;
  const [, d, h, min, s] = m;
  return [d && `${d} d`, h && `${h} h`, min && `${min} min`, s && `${s} s`].filter(Boolean).join(' ');
}

/** Replaces the text of an element (`<dc:creator>María</dc:creator>` → `…>Author<…`). */
function setText(xml: string, t: Tag, text: string): Splice[] {
  const close = closeStart(xml, t);
  return close < t.to ? [] : [{ from: t.to, to: close, text: escapeText(text) }];
}

/** Opens an OpenDocument file. Undefined when it is another kind of ZIP. */
export async function loadOdf(src: Source, parsePhoto: PhotoParser, maxSize: number): Promise<ParsedFile | undefined> {
  const zip = await openZip(src);
  if (!zip) return undefined;
  // Names in an OpenDocument package are case-sensitive.
  const byName = new Map<string, ZipEntry>();
  let duplicate = false;
  for (const e of zip.entries) {
    if (byName.has(e.name)) duplicate = true;
    byName.set(e.name, e);
  }
  const manifestEntry = byName.get('META-INF/manifest.xml');
  if (!manifestEntry) return undefined;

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
    const entry = byName.get(k);
    if (!entry) return undefined;
    xmlBudget -= entry.size;
    if (xmlBudget < 0) throw new CorruptFileError('File too big');
    const part: XmlPart = { entry, ...decodeXml(await readBytes(entry)), editors: [] };
    xml.set(k, part);
    return part;
  };

  let manifest: XmlPart | undefined;
  let mimetype: string | undefined;
  try {
    manifest = await readXml('META-INF/manifest.xml');
    const m = byName.get('mimetype');
    mimetype = m && m.size < 200 ? decodeUtf8(await readBytes(m)).trim() : undefined;
  } catch {
    return undefined;
  }
  const fileEntries = tagsNamed(manifest!.text, 'file-entry');
  const rootType = fileEntries.find((t) => attrOf(t, 'full-path')?.value === '/');
  const kind = VARIANTS[mimetype ?? ''] ?? VARIANTS[(rootType && attrOf(rootType, 'media-type')?.value) ?? ''];
  if (!kind) return undefined;
  // From here on it is an OpenDocument file: what cannot be read safely makes it one Lookr only inspects.
  if (tagsNamed(manifest!.text, 'encryption-data').length) throw new ProtectedFileError('encrypted');
  if (duplicate) throw new CorruptFileError('Two parts have the same name');
  if (zip.entries.some((e) => e.encrypted)) throw new CorruptFileError('Encrypted parts');
  if (src.size > maxSize) throw new CorruptFileError('File too big');

  // What the manifest lists: files, and folders whose files come with them.
  const listed = new Set<string>();
  const folders: string[] = [];
  for (const t of fileEntries) {
    const path = attrOf(t, 'full-path')?.value;
    if (!path || path === '/') continue;
    if (path.endsWith('/')) folders.push(path);
    else listed.add(path);
  }
  const isListed = (name: string) => listed.has(name) || folders.some((f) => name.startsWith(f));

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

  const fields: Field[] = [];
  const warnings = new Set<WarningCode>();
  /** Fields whose removal drops whole entries. */
  const drops = new Map<string, string[]>();
  const add = (f: Omit<Field, 'group' | 'secrets'> & { group?: Group }) => {
    const field: Field = { group: GROUP, secrets: findSecrets(f.value), ...f };
    fields.push(field);
    return field;
  };
  const editor = (k: string, e: Editor) => xml.get(k)?.editors.push(e);
  const dropField = (id: string, name: string, f: Omit<Field, 'id' | 'group' | 'secrets'>) => {
    add({ id, ...f });
    drops.set(id, [name]);
  };

  // ----- meta.xml: of the document, and of the charts and objects inside it -----
  const metaParts = zip.entries.map((e) => e.name).filter((n) => baseOf(n) === 'meta.xml' && (n === 'meta.xml' || isListed(n)));
  for (const k of metaParts) {
    const p = await readXml(k);
    const root = p && tagsNamed(p.text, 'meta')[0];
    if (!p || !root) continue;
    const sub = k === 'meta.xml' ? '' : `${k}:`;
    const keywords: Tag[] = [];
    childElements(p.text, root).forEach((t, i) => {
      const local = localName(t.name);
      const id = `meta:${sub}${i}`;
      if (local === 'keyword') {
        keywords.push(t);
        return;
      }
      if (local === 'document-statistic' || local === 'hyperlink-behaviour' || local === 'auto-reload') return;
      if (local === 'template') {
        // The template it was made from: often a path of the computer (`file:///home/<name>/…`).
        const href = attrOf(t, 'href')?.value ?? '';
        const value = href ? decodePath(href.replace(/^file:\/\//i, '')) : (attrOf(t, 'title')?.value ?? '');
        if (!value) return;
        add({ id, kind: 'other', key: 'meta:template', value, where: k });
        editor(k, (x, removed) => (removed(id) ? [remove(t.from, elementEnd(x, t))] : []));
        return;
      }
      const value = innerText(p.text, t);
      if (!value) return;
      let key = t.name;
      let fieldKind: Kind;
      if (local === 'user-defined') {
        key = attrOf(t, 'name')?.value || t.name;
        fieldKind = USER_DEFINED[key] ?? 'other';
      } else fieldKind = ODF_META[t.name] ?? META_LOCAL[local] ?? 'other';
      const shown = fieldKind === 'dates' ? showDate(value) : local === 'editing-duration' ? duration(value) : value;
      add({ id, kind: fieldKind, key, value: shown, where: k });
      if (fieldKind !== 'technical') editor(k, (x, removed) => (removed(id) ? [remove(t.from, elementEnd(x, t))] : []));
    });
    if (keywords.length) {
      const id = `meta:${sub}keywords`;
      const value = keywords.map((t) => innerText(p.text, t)).filter(Boolean).join(', ');
      if (value) {
        add({ id, kind: 'description', key: 'meta:keyword', value, where: k });
        editor(k, (x, removed) => (removed(id) ? keywords.map((t) => remove(t.from, elementEnd(x, t))) : []));
      }
    }
  }

  // ----- who commented or changed it, and when -----
  const people = new People();
  for (const e of zip.entries) {
    if (!/(^|\/)(content|styles)\.xml$/.test(e.name) || (e.name.includes('/') && !isListed(e.name))) continue;
    const k = e.name;
    const p = await readXml(k);
    if (!p) continue;
    const ranges = (local: string) => tagsNamed(p.text, local).map((t) => [t.from, elementEnd(p.text, t)] as const);
    const comments = ranges('annotation');
    const changes = ranges('change-info');
    const inside = (list: ReadonlyArray<readonly [number, number]>, t: Tag) => list.some(([a, b]) => t.from > a && t.from < b);
    const creators = tagsNamed(p.text, 'creator').filter((t) => t.name === 'dc:creator');
    const dates = tagsNamed(p.text, 'date').filter((t) => t.name === 'dc:date');
    const commentCreators = creators.filter((t) => inside(comments, t));
    const commentDates = [...dates.filter((t) => inside(comments, t)), ...tagsNamed(p.text, 'date-string').filter((t) => inside(comments, t))];
    const initials = tagsNamed(p.text, 'creator-initials').filter((t) => inside(comments, t));
    const changeCreators = creators.filter((t) => inside(changes, t) && !inside(comments, t));
    const changeDates = dates.filter((t) => inside(changes, t) && !inside(comments, t));
    for (const t of commentCreators) people.commentNames.push(innerText(p.text, t));
    for (const t of commentDates) people.commentDates.push(innerText(p.text, t));
    for (const t of changeCreators) people.revisionNames.push(innerText(p.text, t));
    for (const t of changeDates) people.revisionDates.push(innerText(p.text, t));
    if (commentCreators.length || commentDates.length) people.commentParts.push(k);
    if (changeCreators.length || changeDates.length) people.revisionParts.push(k);
    editor(k, (x, removed) => {
      const out: Splice[] = [];
      // Comments stay, signed `Author` and without a date (both may be left out of a comment).
      if (removed('comment-authors')) {
        for (const t of commentCreators) out.push(...setText(x, t, ANON));
        for (const t of initials) out.push(remove(t.from, elementEnd(x, t)));
      }
      if (removed('comment-dates')) for (const t of commentDates) out.push(remove(t.from, elementEnd(x, t)));
      // A tracked change needs both: the name becomes `Author`, the date that of "no date".
      if (removed('revision-authors')) for (const t of changeCreators) out.push(...setText(x, t, ANON));
      if (removed('revision-dates')) for (const t of changeDates) out.push(...setText(x, t, NO_DATE));
      return out;
    });
  }
  people.fields(add);

  // ----- the printer it was set up for -----
  const settings = byName.has('settings.xml') ? await readXml('settings.xml') : undefined;
  if (settings) {
    const items = tagsNamed(settings.text, 'config-item');
    const named = (n: string) => items.filter((t) => attrOf(t, 'name')?.value === n);
    const printers = named('PrinterName');
    const name = printers.map((t) => innerText(settings.text, t)).find((v) => v && v !== 'Generic Printer');
    if (name) {
      // Old documents lay out their pages with the printer's measures: there the printer stays.
      const dependent = named('PrinterIndependentLayout').some((t) => innerText(settings.text, t) === 'disabled');
      add({ id: 'printer', kind: dependent ? 'technical' : 'device', key: 'PrinterName', value: name, where: 'settings.xml' });
      const setup = [...printers, ...named('PrinterSetup')];
      if (!dependent) editor('settings.xml', (x, removed) => (removed('printer') ? setup.map((t) => remove(t.from, elementEnd(x, t))) : []));
    }
  }

  // ----- entries that can go whole: the picture of the first page, signatures -----
  const thumbs = zip.entries.filter((e) => e.name.startsWith('Thumbnails/') && !e.name.endsWith('/'));
  for (const e of thumbs) {
    const ext = e.name.slice(e.name.lastIndexOf('.') + 1).toLowerCase();
    const mime = IMAGE_MIME[ext];
    const b = mime && e.size <= PREVIEW_LIMIT ? await readBytes(e) : undefined;
    dropField(`thumb:${e.name}`, e.name, { kind: 'thumbnail', key: 'Thumbnail', value: b ? pictureLabel(b) : ext.toUpperCase(), where: e.name, size: e.size, preview: b && mime ? { mime, bytes: b } : undefined });
  }
  for (const name of SIGNATURES) {
    if (!byName.has(name)) continue;
    const p = await readXml(name);
    // As in Word: how many signatures (each one carries the signer's certificate and when they signed).
    const count = p ? tagsNamed(p.text, 'Signature').length : 0;
    dropField(`signature:${name}`, name, { kind: 'author', key: 'DigitalSignature', value: `XML-DSig (${count})`, where: name });
  }

  // ----- pictures nothing refers to: no program shows them, but they are there (a deleted photo…) -----
  const xmlNames = zip.entries.map((e) => e.name).filter((n) => /\.xml$/i.test(n) && !n.startsWith('META-INF/'));
  const referenced = new Set<string>();
  const pictures = zip.entries.filter((e) => e.name.startsWith('Pictures/') && !e.name.endsWith('/'));
  if (pictures.length) {
    for (const n of xmlNames) {
      const p = await readXml(n);
      if (!p) continue;
      for (const e of pictures) if (p.text.includes(e.name) || p.text.includes(encodeURI(e.name))) referenced.add(e.name);
    }
  }
  const unused = new Set(pictures.filter((e) => !referenced.has(e.name)).map((e) => e.name));
  let photoBudget = PHOTO_BUDGET;
  for (const e of pictures) {
    if (!unused.has(e.name)) continue;
    const ext = e.name.slice(e.name.lastIndexOf('.') + 1).toLowerCase();
    const mime = IMAGE_MIME[ext];
    let b: Uint8Array | undefined;
    if (PHOTO.test(e.name) && e.size <= photoBudget) {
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
    dropField(`unused:${e.name}`, e.name, { kind: 'hidden', key: 'UnusedPart', value: e.name, where: e.name, size: e.size, preview, contains: contains?.length ? contains : undefined });
  }

  // ----- photos inside -----
  const inner: Inner[] = [];
  let location: { lat: number; lon: number } | undefined;
  for (const e of zip.entries) {
    if (!PHOTO.test(e.name) || unused.has(e.name) || e.name.startsWith('Thumbnails/') || e.size === 0) continue;
    photoBudget -= e.size;
    if (photoBudget < 0) throw new CorruptFileError('File too big');
    const bytes = await readBytes(e);
    let parsed: ParsedFile | undefined;
    try {
      parsed = parsePhoto(bytes);
    } catch {
      parsed = undefined;
    }
    // A photo cut short is left as it is.
    if (!parsed || parsed.incomplete) continue;
    const prefix = `${e.name}#`;
    inner.push({ entry: e, bytes, parsed, prefix });
    location ??= parsed.location;
    for (const f of parsed.fields) {
      const where = f.where && f.where !== f.group ? `${baseOf(e.name)} · ${f.where}` : baseOf(e.name);
      fields.push({ ...f, id: prefix + f.id, where });
    }
  }

  // Basic or script modules (the empty library lists LibreOffice writes are not macros).
  if (zip.entries.some((e) => /^(Basic|Scripts)\/.+[^/]$/.test(e.name) && !/(^|\/)(script|dialog)-l[bc]\.xml$/.test(e.name))) warnings.add('macros');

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

  // ----- dropping entries: they leave the manifest too -----
  const droppedBy = (removed: Removed): Set<string> => {
    const out = new Set<string>();
    for (const [id, names] of drops) if (removed(id)) for (const n of names) out.add(n);
    return out;
  };
  editor('META-INF/manifest.xml', (x, _removed, dropped) =>
    tagsNamed(x, 'file-entry')
      .filter((t) => dropped.has(attrOf(t, 'full-path')?.value ?? ''))
      .map((t) => remove(t.from, elementEnd(x, t))),
  );

  // ----- what the content itself holds: keys and paths that cleaning does not touch -----
  const everything = droppedBy(ALL);
  const normalized = (p: XmlPart) => applySplices(p.text, p.editors.flatMap((ed) => ed(p.text, ALL, everything)));
  const isMeta = (n: string) => baseOf(n) === 'meta.xml' || SIGNATURES.includes(n) || n.startsWith('Thumbnails/');
  const content: ContentFinding[] = [];
  let scanBudget = SCAN_BUDGET;
  for (const e of zip.entries) {
    const n = e.name;
    if (scanBudget <= 0) break;
    if (!/\.(xml|rdf)$/i.test(n) || everything.has(n) || isMeta(n) || n.startsWith('META-INF/') || e.size === 0) continue;
    const p = xml.get(n);
    let text: string;
    if (p) text = normalized(p);
    else {
      if (e.size > Math.min(4 * 1024 * 1024, scanBudget) || (e.method !== 0 && e.method !== 8)) continue;
      const b = await zip.read(e, e.size);
      if (!b) continue;
      text = decodeUtf8(b);
    }
    scanBudget -= text.length;
    const secrets = findSecrets(text).filter((s) => s.severity !== 'low');
    if (secrets.length) content.push({ where: n, secrets });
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
      if (dropped.has(e.name)) continue;
      let data: Uint8Array | undefined;
      const p = xml.get(e.name);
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
        // `mimetype` must stay stored, as must anything that was.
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

  // What must not change: every entry but the metadata, with what cleaning edits taken out.
  const essence = (): Uint8Array[] => {
    const out: Uint8Array[] = [];
    const names = zip.entries
      .map((e) => e.name)
      .filter((n) => !everything.has(n) && !isMeta(n))
      .sort();
    for (const n of names) {
      const e = byName.get(n)!;
      const x = inner.find((i) => i.entry === e);
      const p = xml.get(n);
      let payload: Uint8Array;
      if (x) payload = concat(x.parsed.essence());
      // The CRC of the part with all the edits made: the CRC of the clean part, when it was edited.
      else if (p?.editors.length) payload = u32(crc32(encodeXml(normalized(p), p.enc)));
      else payload = u32(e.raw.crc);
      out.push(concat([utf8Encoder.encode(n), new Uint8Array(1), payload]));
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
