// SVG: finds metadata blocks, comments, titles, editor data (Inkscape, Illustrator, Sketch…) and
// photos embedded as data: URIs, and removes them by cutting their exact text out of the file.
// Everything else (shapes, styles, scripts, formatting) is copied character for character, so the
// drawing looks the same. Compressed .svgz files are unpacked and packed again.

import { gunzipSync, gzipSync } from 'fflate';
import { asciiBytes, decodeLatin1, decodeUtf16, decodeUtf8, utf8Encoder } from './bytes';
import { detectAiTool } from './ai';
import { removedFn, strongestKind, type ParsedFile } from './format';
import { findSecrets } from './secrets';
import { labelXmp, parseXmp, xmpFields, NS } from './xmp';
import { decodeEntities } from './xml';
import { CorruptFileError, type Field, type Kind, type NoteCode, type WarningCode, type WriteContext } from './types';

// ---------- a tokenizer that remembers where everything is ----------

interface SAttr {
  name: string;
  /** Raw value, entities not decoded. */
  value: string;
  /** From the whitespace before the name to the closing quote. */
  start: number;
  end: number;
  valueStart: number;
  valueEnd: number;
}

interface SEl {
  type: 'el';
  name: string;
  start: number;
  /** End of the start tag. */
  openEnd: number;
  /** End of the end tag (or of the start tag when self-closing). */
  end: number;
  attrs: SAttr[];
  children: SNode[];
  parent?: SEl;
}

interface SOther {
  type: 'comment' | 'text' | 'pi' | 'cdata' | 'doctype';
  start: number;
  end: number;
}

type SNode = SEl | SOther;

const WS = /\s/;

function tokenize(src: string): { roots: SNode[]; doctype?: string } {
  const root: SEl = { type: 'el', name: '#root', start: 0, openEnd: 0, end: src.length, attrs: [], children: [] };
  const stack: SEl[] = [root];
  const top = () => stack[stack.length - 1];
  const n = src.length;
  let doctype: string | undefined;
  let i = 0;
  while (i < n) {
    const lt = src.indexOf('<', i);
    if (lt < 0) {
      top().children.push({ type: 'text', start: i, end: n });
      break;
    }
    if (lt > i) top().children.push({ type: 'text', start: i, end: lt });
    i = lt;
    const other = (type: SOther['type'], close: string, from: number) => {
      const e = src.indexOf(close, from);
      const stop = e < 0 ? n : e + close.length;
      top().children.push({ type, start: i, end: stop });
      i = stop;
    };
    if (src.startsWith('<!--', i)) other('comment', '-->', i + 4);
    else if (src.startsWith('<![CDATA[', i)) other('cdata', ']]>', i + 9);
    else if (src.startsWith('<?', i)) other('pi', '?>', i + 2);
    else if (src.startsWith('<!', i)) {
      // <!DOCTYPE …> with an optional internal subset [ … ] that can define entities.
      const bracket = src.indexOf('[', i);
      const close = src.indexOf('>', i);
      let stop: number;
      if (bracket >= 0 && close >= 0 && bracket < close) {
        const m = /\]\s*>/g;
        m.lastIndex = bracket;
        const r = m.exec(src);
        stop = r ? r.index + r[0].length : n;
      } else stop = close < 0 ? n : close + 1;
      doctype = src.slice(i, stop);
      top().children.push({ type: 'doctype', start: i, end: stop });
      i = stop;
    } else if (src.startsWith('</', i)) {
      const close = src.indexOf('>', i);
      const stop = close < 0 ? n : close + 1;
      const name = src.slice(i + 2, close < 0 ? n : close).trim();
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].name === name) {
          for (let k = stack.length - 1; k >= s; k--) stack[k].end = stop;
          stack.length = s;
          break;
        }
      }
      i = stop;
    } else {
      let j = i + 1;
      while (j < n && !WS.test(src[j]) && src[j] !== '>' && src[j] !== '/') j++;
      const el: SEl = { type: 'el', name: src.slice(i + 1, j), start: i, openEnd: n, end: n, attrs: [], children: [], parent: top() };
      let selfClosing = false;
      while (j < n) {
        const attrStart = j;
        while (j < n && WS.test(src[j])) j++;
        if (src[j] === '>') {
          j++;
          break;
        }
        if (src[j] === '/' && src[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          break;
        }
        const nameStart = j;
        while (j < n && !WS.test(src[j]) && src[j] !== '=' && src[j] !== '>' && src[j] !== '/') j++;
        const name = src.slice(nameStart, j);
        while (j < n && WS.test(src[j])) j++;
        if (src[j] !== '=') {
          if (j === nameStart) j++;
          continue;
        }
        j++;
        while (j < n && WS.test(src[j])) j++;
        const q = src[j];
        let vs: number;
        let ve: number;
        if (q === '"' || q === "'") {
          const e = src.indexOf(q, j + 1);
          vs = j + 1;
          ve = e < 0 ? n : e;
          j = ve + 1;
        } else {
          vs = j;
          while (j < n && !WS.test(src[j]) && src[j] !== '>') j++;
          ve = j;
        }
        el.attrs.push({ name, value: src.slice(vs, ve), start: attrStart, end: Math.min(j, n), valueStart: vs, valueEnd: ve });
      }
      el.openEnd = Math.min(j, n);
      top().children.push(el);
      if (selfClosing) el.end = el.openEnd;
      else stack.push(el);
      i = el.openEnd;
    }
  }
  for (const c of root.children) if (c.type === 'el') c.parent = undefined;
  return { roots: root.children, doctype };
}

function* walk(nodes: SNode[]): Generator<SNode> {
  for (const node of nodes) {
    yield node;
    if (node.type === 'el') yield* walk(node.children);
  }
}

// ---------- namespaces ----------

/** Editors that leave their own data in the SVG. Matched against namespace URIs. */
const EDITORS: Array<[RegExp, string]> = [
  [/inkscape\.org\/namespaces\/inkscape|sodipodi/i, 'Inkscape'],
  [/ns\.adobe\.com\/(?:AdobeIllustrator|AdobeSVGViewerExtensions|Extensibility|Graphs|Variables|ImageReplacement|SaveForWeb|Flows|GenericCustomNamespace|XPath)/i, 'Adobe Illustrator'],
  [/bohemiancoding\.com\/sketch/i, 'Sketch'],
  [/serif\.com/i, 'Affinity'],
  [/boxy-svg\.com/i, 'Boxy SVG'],
  [/vectornator\.io|linearity\.io/i, 'Vectornator'],
  [/corel\.com\/coreldraw/i, 'CorelDRAW'],
  [/schemas\.microsoft\.com\/visio/i, 'Microsoft Visio'],
  [/svg-edit|svgedit/i, 'SVG-Edit'],
  [/figma\.com/i, 'Figma'],
  [/designer\.io|gravit\.io/i, 'Gravit Designer'],
  [/xara\.com/i, 'Xara'],
  [/karbon|calligra|koffice/i, 'Karbon'],
  [/openoffice\.org|libreoffice/i, 'LibreOffice'],
];

/** Namespaces used only inside <metadata>: their declarations go when nothing uses them. */
const METADATA_NS = new Set([NS.rdf, NS.dc, NS.dcterms, NS.xmp, NS.x, 'http://creativecommons.org/ns#', 'http://web.resource.org/cc/']);

const SVG_NS = 'http://www.w3.org/2000/svg';

function editorOf(uri: string | undefined): string | undefined {
  if (!uri) return undefined;
  for (const [re, name] of EDITORS) if (re.test(uri)) return name;
  return undefined;
}

function entitiesOf(doctype: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!doctype) return out;
  const re = /<!ENTITY\s+([\w.-]+)\s+(?:"([^"]*)"|'([^']*)')/g;
  for (let m = re.exec(doctype); m; m = re.exec(doctype)) out[m[1]] = m[2] ?? m[3] ?? '';
  return out;
}

const prefixOf = (name: string) => (name.includes(':') ? name.slice(0, name.indexOf(':')) : '');

// ---------- the parsed file ----------

interface Item {
  id: string;
  /** Ranges cut out when the field is removed. */
  ranges: Array<[number, number]>;
}

interface Embedded {
  id: string;
  attr: SAttr;
  /** "data:image/png;base64," */
  head: string;
  parsed: ParsedFile;
  prefix: string;
}

export interface SvgOptions {
  /** Parses an embedded photo (provided by the caller to avoid a circular import). */
  parseEmbedded?: (bytes: Uint8Array) => ParsedFile | undefined;
}

type Encoding = 'utf-8' | 'utf-8-bom' | 'utf-16le' | 'utf-16be' | 'latin1';

function decodeSvg(b: Uint8Array): { text: string; encoding: Encoding } {
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return { text: decodeUtf8(b.subarray(3)), encoding: 'utf-8-bom' };
  if (b[0] === 0xff && b[1] === 0xfe) return { text: decodeUtf16(b.subarray(2), true), encoding: 'utf-16le' };
  if (b[0] === 0xfe && b[1] === 0xff) return { text: decodeUtf16(b.subarray(2), false), encoding: 'utf-16be' };
  const head = decodeLatin1(b.subarray(0, 200));
  const declared = /^<\?xml[^>]*encoding\s*=\s*["']([\w.-]+)["']/i.exec(head)?.[1]?.toLowerCase();
  if (declared && /^(iso-8859-1|latin-?1|windows-1252|cp1252|us-ascii)$/.test(declared)) return { text: decodeLatin1(b), encoding: 'latin1' };
  return { text: decodeUtf8(b), encoding: 'utf-8' };
}

function encodeSvg(text: string, encoding: Encoding): Uint8Array {
  switch (encoding) {
    case 'utf-8':
      return utf8Encoder.encode(text);
    case 'utf-8-bom': {
      const body = utf8Encoder.encode(text);
      const out = new Uint8Array(body.length + 3);
      out.set([0xef, 0xbb, 0xbf]);
      out.set(body, 3);
      return out;
    }
    case 'latin1':
      return asciiBytes(text);
    default: {
      const little = encoding === 'utf-16le';
      const out = new Uint8Array(2 + text.length * 2);
      out.set(little ? [0xff, 0xfe] : [0xfe, 0xff]);
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        out[2 + i * 2 + (little ? 0 : 1)] = c & 0xff;
        out[2 + i * 2 + (little ? 1 : 0)] = c >> 8;
      }
      return out;
    }
  }
}

/** True for a .svgz file (gzip) or an SVG/XML document whose root element is <svg>. */
export function looksLikeSvg(b: Uint8Array): boolean {
  if (b[0] === 0x1f && b[1] === 0x8b) {
    try {
      return looksLikeSvg(gunzipSync(b));
    } catch {
      return false;
    }
  }
  const { text } = decodeSvg(b.subarray(0, 4096));
  const s = text.replace(/^﻿/, '').replace(/<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^[>]*(\[[\s\S]*?\]\s*)?>/gi, '').trimStart();
  return /^<(?:[\w.-]+:)?svg[\s>/]/.test(s);
}

const GENERATOR_COMMENT = /generator|created (?:with|by)|creator:|exported (?:from|by)|illustrator|inkscape|sketch|coreldraw|affinity|figma|svgo|vectornator|boxy svg|svg-edit|draw\.io/i;

const RDF_KINDS: Array<[RegExp, Kind]> = [
  [/^(creator|publisher|contributor|rights|license|owner|agent|attributionName|attributionURL)$/i, 'author'],
  [/^(date|created|modified|issued|CreateDate|ModifyDate|MetadataDate)$/i, 'dates'],
  [/^(title|description|subject|keywords?|language|coverage)$/i, 'description'],
  [/^(CreatorTool|generator|software)$/i, 'software'],
  [/^(location|City|Country|State|GPS.*)$/i, 'location'],
];

const strongest = strongestKind;

export function parseSvg(input: Uint8Array, options: SvgOptions = {}): ParsedFile {
  const gzipped = input[0] === 0x1f && input[1] === 0x8b;
  let raw = input;
  if (gzipped) {
    try {
      raw = gunzipSync(input);
    } catch {
      throw new CorruptFileError('Damaged .svgz');
    }
  }
  const { text: src, encoding } = decodeSvg(raw);
  const { roots, doctype } = tokenize(src);
  const svg = roots.find((r): r is SEl => r.type === 'el' && (r.name === 'svg' || r.name.endsWith(':svg')));
  if (!svg) throw new CorruptFileError('No <svg> element');
  const entities = entitiesOf(doctype);

  // Namespace declarations in scope for each element.
  const scopes = new Map<SEl, Record<string, string>>();
  const declOf = (el: SEl): Record<string, string> => {
    const cached = scopes.get(el);
    if (cached) return cached;
    const parent = el.parent ? declOf(el.parent) : { xml: NS.xml };
    let scope = parent;
    for (const a of el.attrs) {
      if (a.name === 'xmlns' || a.name.startsWith('xmlns:')) {
        if (scope === parent) scope = { ...parent };
        const uri = decodeEntities(a.value.replace(/&([\w.-]+);/g, (m, e: string) => entities[e] ?? m));
        scope[a.name === 'xmlns' ? '' : a.name.slice(6)] = uri;
      }
    }
    scopes.set(el, scope);
    return scope;
  };
  const nsOfName = (el: SEl, name: string, isAttr: boolean): string | undefined => {
    const p = prefixOf(name);
    if (!p) return isAttr ? undefined : declOf(el)[''] ?? SVG_NS;
    return declOf(el)[p];
  };

  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  const items: Item[] = [];
  const embedded: Embedded[] = [];
  /** Elements whose whole text a field removes; nothing inside them is listed again. */
  const owned = new Set<SEl>();
  let n = 0;

  const inside = (node: SNode): boolean => {
    let p = node.type === 'el' ? node.parent : undefined;
    while (p) {
      if (owned.has(p)) return true;
      p = p.parent;
    }
    return false;
  };
  const textOf = (el: SEl) => src.slice(el.openEnd, Math.max(el.openEnd, el.end - el.name.length - 3));

  // Comments are found while walking; their parent is not stored, so track it.
  const commentParents = new Map<SOther, SEl | undefined>();
  const visit = (nodes: SNode[], parent: SEl | undefined) => {
    for (const node of nodes) {
      if (node.type === 'comment') commentParents.set(node, parent);
      if (node.type === 'el') visit(node.children, node);
    }
  };
  visit(roots, undefined);
  const commentInside = (c: SOther) => {
    let p = commentParents.get(c);
    while (p) {
      if (owned.has(p)) return true;
      p = p.parent;
    }
    return false;
  };

  // 1. <metadata> blocks (RDF from Inkscape, XMP from Illustrator…), as one field each.
  for (const node of walk(roots)) {
    if (node.type !== 'el' || node.name.replace(/^[\w.-]+:/, '') !== 'metadata' || inside(node)) continue;
    if (nsOfName(node, node.name, false) !== SVG_NS) continue;
    const inner = textOf(node);
    const id = `meta${n++}`;
    const kinds = new Set<Kind>();
    const parts: string[] = [];
    let ai: Field['ai'];
    if (/<(?:[\w.-]+:)?xmpmeta[\s>]|<(?:[\w.-]+:)?RDF[\s>]/.test(inner)) {
      const doc = parseXmp(utf8Encoder.encode(inner), id);
      for (const f of xmpFields(doc, 'XMP')) {
        kinds.add(f.kind === 'technical' ? 'other' : f.kind);
        if (f.value) parts.push(`${f.key}: ${f.value}`);
        if (f.ai?.source === 'xmp-label' || (f.ai && !ai)) ai = f.ai;
      }
      // Inkscape writes <cc:Work> instead of <rdf:Description>: read its leaves directly.
      if (!doc.props.length) {
        for (const leaf of walk(node.children)) {
          if (leaf.type !== 'el') continue;
          const resource = leaf.attrs.find((a) => /(^|:)resource$/.test(a.name))?.value;
          const value = (leaf.children.every((c) => c.type !== 'el') ? decodeEntities(textOf(leaf).trim()) : '') || (resource ? decodeEntities(resource) : '');
          if (!value) continue;
          const local = leaf.name.replace(/^[\w.-]+:/, '');
          if (/^(format|type)$/.test(local)) continue; // "image/svg+xml", "StillImage"
          const kind = RDF_KINDS.find(([re]) => re.test(local))?.[1] ?? 'other';
          kinds.add(kind);
          const holder = leaf.parent && /Agent$/.test(leaf.parent.name) ? leaf.parent.parent : undefined;
          parts.push(`${holder ? holder.name : leaf.name}: ${value}`);
        }
      }
    } else if (inner.trim()) {
      kinds.add('other');
      parts.push(decodeEntities(inner.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()));
    }
    if (!parts.length && !kinds.size) kinds.add('other');
    const kind = strongest(kinds);
    fields.push({
      id,
      kind,
      group: 'SVG',
      key: '<metadata>',
      where: 'metadata',
      value: parts.join('; '),
      secrets: findSecrets(inner),
      contains: kinds.size > 1 ? [...kinds].filter((k) => k !== kind) : undefined,
      ai,
    });
    items.push({ id, ranges: [[node.start, node.end]] });
    owned.add(node);
  }

  // 2. Editor data: elements and attributes in the namespaces of drawing programs.
  const editors = new Map<string, { id: string; ranges: Array<[number, number]>; attrs: string[]; values: string[]; elements: number; decls: SAttr[] }>();
  const editor = (name: string) => {
    let e = editors.get(name);
    if (!e) {
      e = { id: `editor${n++}`, ranges: [], attrs: [], values: [], elements: 0, decls: [] };
      editors.set(name, e);
    }
    return e;
  };
  for (const node of walk(roots)) {
    if (node.type !== 'el' || inside(node) || owned.has(node)) continue;
    const elNs = nsOfName(node, node.name, false);
    const elEditor = editorOf(elNs);
    if (elEditor) {
      const local = node.name.replace(/^[\w.-]+:/, '');
      if (elEditor === 'Adobe Illustrator' && /^(?:ai)?pgf$/.test(local)) {
        // "Preserve Illustrator editing capabilities": the whole editable document, compressed.
        const id = `pgf${n++}`;
        fields.push({ id, kind: 'hidden', group: 'SVG', key: 'i:pgf', where: 'Adobe Illustrator', value: '', size: node.end - node.start, secrets: [] });
        items.push({ id, ranges: [[node.start, node.end]] });
      } else {
        const e = editor(elEditor);
        e.elements++;
        e.ranges.push([node.start, node.end]);
        e.values.push(...node.attrs.map((a) => `${a.name}=${decodeEntities(a.value)}`));
      }
      owned.add(node);
      continue;
    }
    for (const a of node.attrs) {
      if (a.name === 'xmlns' || a.name.startsWith('xmlns:')) {
        const uri = declOf(node)[a.name.slice(6)];
        const name = editorOf(uri);
        if (name) editor(name).decls.push(a);
        continue;
      }
      const name = editorOf(nsOfName(node, a.name, true));
      if (!name) continue;
      const e = editor(name);
      e.attrs.push(a.name);
      e.values.push(`${a.name}=${decodeEntities(a.value)}`);
      e.ranges.push([a.start, a.end]);
    }
  }

  // 3. Comments (generator stamps, notes).
  for (const node of walk(roots)) {
    if (node.type !== 'comment' || commentInside(node)) continue;
    const value = src.slice(node.start + 4, Math.max(node.start + 4, node.end - 3)).trim();
    const id = `comment${n++}`;
    const tool = detectAiTool(value);
    fields.push({
      id,
      kind: GENERATOR_COMMENT.test(value) || tool ? 'software' : 'description',
      group: 'SVG',
      key: 'Comment',
      where: 'comment',
      value,
      secrets: findSecrets(value),
      ai: tool ? { source: 'software', tool } : undefined,
    });
    items.push({ id, ranges: [[node.start, node.end]] });
  }

  // 4. <title> and <desc> (Sketch writes "Created with Sketch." here).
  for (const node of walk(roots)) {
    if (node.type !== 'el' || inside(node) || owned.has(node)) continue;
    const local = node.name.replace(/^[\w.-]+:/, '');
    if ((local !== 'title' && local !== 'desc') || nsOfName(node, node.name, false) !== SVG_NS) continue;
    const value = decodeEntities(textOf(node).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
    const id = `${local}${n++}`;
    fields.push({ id, kind: GENERATOR_COMMENT.test(value) ? 'software' : 'description', group: 'SVG', key: `<${local}>`, where: local, value, secrets: findSecrets(value) });
    items.push({ id, ranges: [[node.start, node.end]] });
    owned.add(node);
  }

  for (const [name, e] of editors) {
    if (!e.ranges.length) continue;
    const notable = e.values.filter((v) => /docname|version|export-filename|absref|filename|path|file/i.test(v));
    const shown = [...notable, ...e.values.filter((v) => !notable.includes(v))].slice(0, 6);
    const more = e.values.length - shown.length;
    fields.push({
      id: e.id,
      kind: 'software',
      group: 'SVG',
      key: name,
      where: 'editor',
      value: shown.join('\n') + (more > 0 ? `\n… +${more}` : ''),
      secrets: findSecrets(e.values.join('\n')),
    });
    items.push({ id: e.id, ranges: e.ranges });
  }

  // 5. Photos embedded as data: URIs can carry their own EXIF (GPS, camera…).
  let k = 0;
  for (const node of walk(roots)) {
    if (node.type !== 'el' || inside(node) || owned.has(node) || node.name.replace(/^[\w.-]+:/, '') !== 'image') continue;
    const attr = node.attrs.find((a) => a.name === 'href' || a.name === 'xlink:href' || a.name.endsWith(':href'));
    const m = attr && /^\s*(data:image\/[\w.+-]+(?:;[\w-]+=[^;,]*)*;base64,)([\s\S]*)$/i.exec(attr.value);
    if (!attr || !m || !options.parseEmbedded) continue;
    let bytes: Uint8Array;
    try {
      const bin = atob(m[2].replace(/\s+|&#x?[0-9a-f]+;/gi, ''));
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } catch {
      continue;
    }
    const parsed = options.parseEmbedded(bytes);
    if (!parsed) continue;
    k++;
    const prefix = `img${k}/`;
    for (const f of parsed.fields) {
      if (f.kind === 'technical') continue;
      fields.push({ ...f, id: prefix + f.id, where: `<image> ${k}${f.where ? ` · ${f.where}` : ''}` });
    }
    embedded.push({ id: `img${k}`, attr, head: m[1].trim(), parsed, prefix });
    warnings.push(...parsed.warnings.filter((w) => w === 'hidden-video' || w === 'hidden-data'));
  }

  // Namespace declarations left unused once their data is gone.
  const declRanges = (removedRanges: Array<[number, number]>): Array<[number, number]> => {
    const gone = (s: number, e: number) => removedRanges.some(([a, b]) => a <= s && e <= b);
    const used = new Set<string>();
    for (const node of walk(roots)) {
      if (node.type !== 'el' || gone(node.start, node.end)) continue;
      used.add(prefixOf(node.name));
      for (const a of node.attrs) if (!a.name.startsWith('xmlns') && !gone(a.start, a.end)) used.add(prefixOf(a.name));
    }
    const out: Array<[number, number]> = [];
    for (const node of walk(roots)) {
      if (node.type !== 'el' || gone(node.start, node.end)) continue;
      for (const a of node.attrs) {
        if (!a.name.startsWith('xmlns:')) continue;
        const p = a.name.slice(6);
        const uri = declOf(node)[p];
        if (used.has(p) || !uri) continue;
        if (editorOf(uri) || METADATA_NS.has(uri)) out.push([a.start, a.end]);
      }
    }
    return out;
  };

  /** Applies cuts and replacements to the source text. Cuts that fall inside a bigger cut are dropped. */
  const apply = (cuts: Array<[number, number]>, replace: Array<[number, number, string]>, insertAfterRoot?: string): string => {
    const all: Array<[number, number, string]> = [...cuts.map(([s, e]): [number, number, string] => [s, e, '']), ...replace];
    all.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
    let out = '';
    let pos = 0;
    let lastEnd = -1;
    for (const [s0, e, rep] of all) {
      if (s0 < lastEnd) continue; // inside the previous cut
      let s = s0;
      if (!rep) {
        // Take the line's indentation along when the cut starts a line.
        let w = s;
        while (w > pos && /[ \t]/.test(src[w - 1])) w--;
        if (w > pos && src[w - 1] === '\n') s = w - 1 - (w - 2 >= pos && src[w - 2] === '\r' ? 1 : 0);
        else if (w === pos && w < s) s = w;
      }
      out += src.slice(pos, s) + rep;
      pos = e;
      lastEnd = e;
    }
    out += src.slice(pos);
    if (insertAfterRoot) {
      // Positions are in the original text; recompute where the root start tag now ends.
      const shift = all.filter(([s, , rep]) => s < svg.openEnd && !rep).reduce((acc, [s, e]) => acc + Math.min(e, svg.openEnd) - s, 0);
      const at = svg.openEnd - shift;
      out = out.slice(0, at) + insertAfterRoot + out.slice(at);
    }
    return out;
  };

  const encode = (text: string): Uint8Array => {
    const bytes = encodeSvg(text, encoding);
    return gzipped ? gzipSync(bytes, { level: 9, mtime: 0 }) : bytes;
  };

  const write = (ctx: WriteContext): Uint8Array => {
    const removed = removedFn(ctx);
    const cuts: Array<[number, number]> = [];
    for (const it of items) if (removed(it.id)) cuts.push(...it.ranges);
    const replace: Array<[number, number, string]> = [];
    for (const e of embedded) {
      const sub = new Map<string, 'remove' | 'keep'>();
      for (const [id, d] of ctx.decisions) if (id.startsWith(e.prefix)) sub.set(id.slice(e.prefix.length), d);
      if (![...sub.values()].includes('remove')) continue;
      // Embedded photos are raster images: they are always written in memory.
      const bytes = e.parsed.write({ decisions: sub, notes: ctx.notes as Set<NoteCode> }) as Uint8Array;
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      replace.push([e.attr.valueStart, e.attr.valueEnd, e.head + btoa(bin)]);
    }
    cuts.push(...declRanges(cuts));
    let label: string | undefined;
    const labelKept = fields.some((f) => f.ai?.source === 'xmp-label' && !removed(f.id));
    if (ctx.aiLabel && !labelKept) {
      const xmp = new TextDecoder().decode(labelXmp(ctx.aiLabel));
      label = `\n<metadata>${xmp}</metadata>`;
    }
    return encode(apply(cuts, replace, label));
  };

  const essence = (): Uint8Array[] => {
    // The drawing without anything Lookr can remove, and the pixels of each embedded photo.
    const cuts: Array<[number, number]> = items.flatMap((it) => it.ranges);
    cuts.push(...declRanges(cuts));
    const replace: Array<[number, number, string]> = embedded.map((e) => [e.attr.valueStart, e.attr.valueEnd, e.head]);
    const list: Uint8Array[] = [utf8Encoder.encode(apply(cuts, replace))];
    for (const e of embedded) list.push(...e.parsed.essence());
    return list;
  };

  const size = (name: string) => {
    const a = svg.attrs.find((x) => x.name === name)?.value;
    const v = a ? parseFloat(a) : NaN;
    return Number.isFinite(v) && v > 0 && !/%/.test(a ?? '') ? Math.round(v) : undefined;
  };
  let width = size('width');
  let height = size('height');
  if (!width || !height) {
    const vb = svg.attrs.find((x) => x.name === 'viewBox')?.value.trim().split(/[\s,]+/).map(Number);
    if (vb && vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
      width = Math.round(vb[2]);
      height = Math.round(vb[3]);
    }
  }

  return {
    format: 'svg',
    fields,
    warnings: [...new Set(warnings)],
    width,
    height,
    location: embedded.map((e) => e.parsed.location).find(Boolean),
    orientation: 1,
    write,
    essence,
  };
}
