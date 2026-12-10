// XMP: reading properties, classifying them and rewriting the packet without the removed ones.

import { decodeText, decodeUtf16, utf8Encoder } from './bytes';
import { detectAiTool, detectGenerationText, IPTC_DST_PREFIX, isSyntheticSourceType } from './ai';
import { decodeEntities, elements, encodeText, parseXml, serializeXml, textContent, type XAttr, type XElement, type XNode } from './xml';
import { findSecrets } from './secrets';
import type { Field, Group, Kind } from './types';

export const NS = {
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  x: 'adobe:ns:meta/',
  dc: 'http://purl.org/dc/elements/1.1/',
  dcterms: 'http://purl.org/dc/terms/',
  xmp: 'http://ns.adobe.com/xap/1.0/',
  xmpMM: 'http://ns.adobe.com/xap/1.0/mm/',
  xmpRights: 'http://ns.adobe.com/xap/1.0/rights/',
  xmpNote: 'http://ns.adobe.com/xmp/note/',
  photoshop: 'http://ns.adobe.com/photoshop/1.0/',
  tiff: 'http://ns.adobe.com/tiff/1.0/',
  exif: 'http://ns.adobe.com/exif/1.0/',
  exifEX: 'http://cipa.jp/exif/1.0/',
  aux: 'http://ns.adobe.com/exif/1.0/aux/',
  crs: 'http://ns.adobe.com/camera-raw-settings/1.0/',
  iptcCore: 'http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/',
  iptcExt: 'http://iptc.org/std/Iptc4xmpExt/2008-02-29/',
  plus: 'http://ns.useplus.org/ldf/xmp/1.0/',
  mwgRs: 'http://www.metadataworkinggroup.com/schemas/regions/',
  msPhoto: 'http://ns.microsoft.com/photo/1.0/',
  msPhoto12: 'http://ns.microsoft.com/photo/1.2/',
  gCamera: 'http://ns.google.com/photos/1.0/camera/',
  gContainer: 'http://ns.google.com/photos/1.0/container/',
  gContainerItem: 'http://ns.google.com/photos/1.0/container/item/',
  gDepth: 'http://ns.google.com/photos/1.0/depthmap/',
  gImage: 'http://ns.google.com/photos/1.0/image/',
  gAudio: 'http://ns.google.com/photos/1.0/audio/',
  gFocus: 'http://ns.google.com/photos/1.0/focus/',
  gPano: 'http://ns.google.com/photos/1.0/panorama/',
  hdrgm: 'http://ns.adobe.com/hdr-gain-map/1.0/',
  apdi: 'http://ns.apple.com/pixeldatainfo/1.0/',
  appleHdr: 'http://ns.apple.com/HDRGainMap/1.0/',
  pdf: 'http://ns.adobe.com/pdf/1.3/',
  xmpDM: 'http://ns.adobe.com/xmp/1.0/DynamicMedia/',
  xml: 'http://www.w3.org/XML/1998/namespace',
};

const BY_NS: Record<string, Kind> = {
  [NS.xmpMM]: 'software',
  [NS.xmpRights]: 'author',
  [NS.xmpNote]: 'hidden',
  [NS.crs]: 'software',
  [NS.aux]: 'device',
  [NS.plus]: 'author',
  [NS.mwgRs]: 'description',
  [NS.gCamera]: 'hidden',
  [NS.gContainer]: 'hidden',
  [NS.gContainerItem]: 'hidden',
  [NS.gDepth]: 'hidden',
  [NS.gImage]: 'hidden',
  [NS.gAudio]: 'hidden',
  [NS.gFocus]: 'hidden',
  [NS.hdrgm]: 'hidden',
  [NS.apdi]: 'hidden',
  [NS.appleHdr]: 'hidden',
  [NS.gPano]: 'other',
  [NS.xmpDM]: 'other',
};

const BY_PROP: Record<string, Kind> = {
  // Dublin Core
  [`${NS.dc}creator`]: 'author',
  [`${NS.dc}rights`]: 'author',
  [`${NS.dc}publisher`]: 'author',
  [`${NS.dc}contributor`]: 'author',
  [`${NS.dc}title`]: 'description',
  [`${NS.dc}description`]: 'description',
  [`${NS.dc}subject`]: 'description',
  // Link to the Content Credentials (C2PA manifest) of the file, embedded or online.
  [`${NS.dcterms}provenance`]: 'c2pa',
  // XMP basic
  [`${NS.xmp}CreatorTool`]: 'software',
  [`${NS.xmp}CreateDate`]: 'dates',
  [`${NS.xmp}ModifyDate`]: 'dates',
  [`${NS.xmp}MetadataDate`]: 'dates',
  [`${NS.xmp}Nickname`]: 'author',
  // Photoshop
  [`${NS.photoshop}City`]: 'location',
  [`${NS.photoshop}State`]: 'location',
  [`${NS.photoshop}Country`]: 'location',
  [`${NS.photoshop}AuthorsPosition`]: 'author',
  [`${NS.photoshop}CaptionWriter`]: 'author',
  [`${NS.photoshop}Credit`]: 'author',
  [`${NS.photoshop}Source`]: 'author',
  [`${NS.photoshop}DateCreated`]: 'dates',
  [`${NS.photoshop}History`]: 'software',
  [`${NS.photoshop}DocumentAncestors`]: 'software',
  [`${NS.photoshop}Headline`]: 'description',
  [`${NS.photoshop}Instructions`]: 'description',
  [`${NS.photoshop}Category`]: 'description',
  [`${NS.photoshop}SupplementalCategories`]: 'description',
  [`${NS.photoshop}TextLayers`]: 'description',
  // IPTC
  [`${NS.iptcCore}Location`]: 'location',
  [`${NS.iptcCore}CountryCode`]: 'location',
  [`${NS.iptcCore}CreatorContactInfo`]: 'author',
  [`${NS.iptcCore}Scene`]: 'description',
  [`${NS.iptcCore}SubjectCode`]: 'description',
  [`${NS.iptcCore}IntellectualGenre`]: 'description',
  [`${NS.iptcCore}AltTextAccessibility`]: 'description',
  [`${NS.iptcCore}ExtDescrAccessibility`]: 'description',
  [`${NS.iptcExt}DigitalSourceType`]: 'ai-label',
  [`${NS.iptcExt}LocationCreated`]: 'location',
  [`${NS.iptcExt}LocationShown`]: 'location',
  [`${NS.iptcExt}PersonInImage`]: 'description',
  [`${NS.iptcExt}PersonInImageWDetails`]: 'description',
  [`${NS.iptcExt}Event`]: 'description',
  [`${NS.iptcExt}DigImageGUID`]: 'software',
  [`${NS.iptcExt}ImageCreator`]: 'author',
  [`${NS.iptcExt}CopyrightOwner`]: 'author',
  [`${NS.iptcExt}Contributor`]: 'author',
  [`${NS.iptcExt}AOCreator`]: 'author',
  // TIFF / EXIF mirrors
  [`${NS.tiff}Make`]: 'device',
  [`${NS.tiff}Model`]: 'device',
  [`${NS.tiff}Artist`]: 'author',
  [`${NS.tiff}Copyright`]: 'author',
  [`${NS.tiff}ImageDescription`]: 'description',
  [`${NS.tiff}DateTime`]: 'dates',
  [`${NS.tiff}Software`]: 'software',
  [`${NS.exif}DateTimeOriginal`]: 'dates',
  [`${NS.exif}DateTimeDigitized`]: 'dates',
  [`${NS.exif}UserComment`]: 'description',
  [`${NS.exif}ImageUniqueID`]: 'device',
  [`${NS.exifEX}BodySerialNumber`]: 'device',
  [`${NS.exifEX}LensSerialNumber`]: 'device',
  [`${NS.exifEX}LensModel`]: 'device',
  [`${NS.exifEX}LensMake`]: 'device',
  [`${NS.exifEX}LensSpecification`]: 'device',
  [`${NS.exifEX}CameraOwnerName`]: 'author',
  [`${NS.exifEX}ImageUniqueID`]: 'device',
  [`${NS.aux}OwnerName`]: 'author',
  [`${NS.msPhoto}LastKeywordXMP`]: 'description',
  [`${NS.msPhoto}DateAcquired`]: 'dates',
  [`${NS.pdf}Producer`]: 'software',
  [`${NS.pdf}Keywords`]: 'description',
  [`${NS.xmpDM}shotLocation`]: 'location',
  [`${NS.xmpDM}artist`]: 'author',
  [`${NS.xmpDM}director`]: 'author',
  [`${NS.xmpDM}cameraModel`]: 'device',
  [`${NS.xmpDM}cameraLabel`]: 'device',
  [`${NS.xmpDM}shotDate`]: 'dates',
  [`${NS.xmpDM}logComment`]: 'description',
};

function classify(ns: string, local: string): Kind {
  const byProp = BY_PROP[ns + local];
  if (byProp) return byProp;
  if (ns === NS.exif) {
    if (local.startsWith('GPS')) return 'location';
    if (/^(Pixel[XY]Dimension|ColorSpace|ExifVersion|FlashpixVersion|ComponentsConfiguration)$/.test(local)) return 'other';
    return 'camera';
  }
  if (ns === NS.exifEX) return 'camera';
  if (ns === NS.tiff) return 'other';
  if (ns === NS.photoshop) return 'other';
  return BY_NS[ns] ?? 'other';
}

interface Scope {
  [prefix: string]: string;
}

function withDecls(el: XElement, parent: Scope): Scope {
  let scope = parent;
  for (const a of el.attrs) {
    if (a.name === 'xmlns' || a.name.startsWith('xmlns:')) {
      if (scope === parent) scope = { ...parent };
      scope[a.name === 'xmlns' ? '' : a.name.slice(6)] = decodeEntities(a.value);
    }
  }
  return scope;
}

function resolve(name: string, scope: Scope): { ns: string; local: string; prefix: string } {
  const c = name.indexOf(':');
  const prefix = c < 0 ? '' : name.slice(0, c);
  const local = c < 0 ? name : name.slice(c + 1);
  const ns = prefix === 'xml' ? NS.xml : scope[prefix] ?? '';
  return { ns, local, prefix };
}

export interface XmpProp {
  id: string;
  ns: string;
  local: string;
  prefix: string;
  kind: Kind;
  value: string;
  fullText: string;
  desc: XElement;
  attr?: XAttr;
  el?: XElement;
}

export interface XmpDoc {
  /** The packet as read, so that rewriting never changes this parsed copy. */
  source: Uint8Array;
  idPrefix: string;
  nodes: XNode[];
  xmpmeta?: XElement;
  rdf?: XElement;
  descs: Array<{ el: XElement; scope: Scope }>;
  props: XmpProp[];
}

const SKIP_ATTRS = new Set(['rdf:about', 'rdf:ID', 'rdf:nodeID', 'rdf:parseType', 'xml:lang']);

function summarize(el: XElement, scope: Scope, depth = 0): string {
  const s = withDecls(el, scope);
  const res = el.attrs.find((a) => resolve(a.name, s).ns === NS.rdf && resolve(a.name, s).local === 'resource');
  if (res) return decodeEntities(res.value);
  const kids = elements(el.children);
  if (!kids.length) {
    const structAttrs = el.attrs.filter((a) => !a.name.startsWith('xmlns') && !SKIP_ATTRS.has(a.name));
    const text = textContent(el).trim();
    if (text || !structAttrs.length) return text;
    return structAttrs.map((a) => `${resolve(a.name, s).local}=${decodeEntities(a.value)}`).join(', ');
  }
  if (depth > 6) return '…';
  const parts: string[] = [];
  for (const k of kids) {
    const r = resolve(k.name, s);
    if (r.ns === NS.rdf && (r.local === 'Alt' || r.local === 'Seq' || r.local === 'Bag')) {
      for (const li of elements(k.children)) parts.push(summarize(li, withDecls(k, s), depth + 1));
    } else if (r.ns === NS.rdf && r.local === 'Description') {
      parts.push(summarize(k, s, depth + 1));
    } else if (r.ns === NS.rdf && r.local === 'li') {
      parts.push(summarize(k, s, depth + 1));
    } else {
      const v = summarize(k, s, depth + 1);
      if (v) parts.push(`${r.local}: ${v}`);
    }
  }
  for (const a of el.attrs) {
    if (a.name.startsWith('xmlns') || SKIP_ATTRS.has(a.name)) continue;
    parts.push(`${resolve(a.name, s).local}: ${decodeEntities(a.value)}`);
  }
  return parts.filter(Boolean).join(depth === 0 ? '; ' : ', ');
}

function allText(el: XElement): string {
  const attrs = el.attrs.filter((a) => !a.name.startsWith('xmlns')).map((a) => decodeEntities(a.value));
  const kids = el.children.map((c) => (c.type === 'el' ? allText(c) : textContent(c)));
  return [...attrs, ...kids].join(' ');
}

function decodePacket(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return decodeUtf16(bytes.subarray(2), false);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return decodeUtf16(bytes.subarray(2), true);
  return decodeText(bytes).replace(/^﻿/, '');
}

export function parseXmp(bytes: Uint8Array, idPrefix: string): XmpDoc {
  const text = decodePacket(bytes).replace(/\u0000+$/, '');
  const nodes = parseXml(text);
  const doc: XmpDoc = { source: bytes, idPrefix, nodes, descs: [], props: [] };

  const find = (list: XNode[], scope: Scope): void => {
    for (const el of elements(list)) {
      const s = withDecls(el, scope);
      const r = resolve(el.name, s);
      if (r.ns === NS.x && r.local === 'xmpmeta') doc.xmpmeta = el;
      if (r.ns === NS.rdf && r.local === 'RDF') {
        doc.rdf = el;
        for (const d of elements(el.children)) {
          const ds = withDecls(d, s);
          const dr = resolve(d.name, ds);
          if (dr.ns === NS.rdf && dr.local === 'Description') doc.descs.push({ el: d, scope: ds });
        }
        return;
      }
      find(el.children, s);
      if (doc.rdf) return;
    }
  };
  find(nodes, { xml: NS.xml });

  let n = 0;
  for (const { el, scope } of doc.descs) {
    for (const a of el.attrs) {
      if (a.name === 'xmlns' || a.name.startsWith('xmlns:') || SKIP_ATTRS.has(a.name)) continue;
      const r = resolve(a.name, scope);
      if (r.ns === NS.rdf) continue;
      const value = decodeEntities(a.value);
      doc.props.push({ id: `${idPrefix}:p${n++}`, ...r, kind: classify(r.ns, r.local), value, fullText: value, desc: el, attr: a });
    }
    for (const child of elements(el.children)) {
      const cs = withDecls(child, scope);
      const r = resolve(child.name, cs);
      doc.props.push({
        id: `${idPrefix}:p${n++}`,
        ...r,
        kind: classify(r.ns, r.local),
        value: summarize(child, scope),
        fullText: allText(child),
        desc: el,
        el: child,
      });
    }
  }
  return doc;
}

const DESCRIPTION_KEYS = new Set([`${NS.dc}description`, `${NS.exif}UserComment`, `${NS.tiff}ImageDescription`, `${NS.dc}title`]);
const TOOL_KEYS = new Set([`${NS.xmp}CreatorTool`, `${NS.tiff}Software`, `${NS.xmpMM}History`, `${NS.photoshop}History`, `${NS.pdf}Producer`]);

export function xmpFields(doc: XmpDoc, group: Group = 'XMP', where?: string): Field[] {
  return doc.props.map((p) => {
    const key = p.prefix ? `${p.prefix}:${p.local}` : p.local;
    const field: Field = { id: p.id, kind: p.kind, group, key, value: p.value, where, secrets: findSecrets(p.fullText) };
    const full = p.ns + p.local;
    if (full === `${NS.iptcExt}DigitalSourceType`) {
      field.ai = isSyntheticSourceType(p.value) ? { source: 'xmp-label', digitalSourceType: p.value.trim() } : undefined;
    } else if (DESCRIPTION_KEYS.has(full)) {
      const gen = detectGenerationText(key, p.fullText);
      if (gen) {
        field.kind = 'ai-params';
        field.ai = gen;
      }
    } else if (TOOL_KEYS.has(full)) {
      const tool = detectAiTool(p.fullText);
      if (tool) field.ai = { source: 'software', tool };
    }
    return field;
  });
}

const PACKET_BEGIN = '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>';
const PACKET_END = '<?xpacket end="w"?>';

export function labelXmp(digitalSourceType: string): Uint8Array {
  const xml =
    `${PACKET_BEGIN}\n<x:xmpmeta xmlns:x="adobe:ns:meta/">\n <rdf:RDF xmlns:rdf="${NS.rdf}">\n` +
    `  <rdf:Description rdf:about="" xmlns:Iptc4xmpExt="${NS.iptcExt}">\n` +
    `   <Iptc4xmpExt:DigitalSourceType>${encodeText(digitalSourceType)}</Iptc4xmpExt:DigitalSourceType>\n` +
    `  </rdf:Description>\n </rdf:RDF>\n</x:xmpmeta>\n${PACKET_END}`;
  return utf8Encoder.encode(xml);
}

function usedPrefixes(el: XElement, out: Set<string>): void {
  const c = el.name.indexOf(':');
  if (c > 0) out.add(el.name.slice(0, c));
  for (const a of el.attrs) {
    if (a.name.startsWith('xmlns')) continue;
    const ac = a.name.indexOf(':');
    if (ac > 0) out.add(a.name.slice(0, ac));
  }
  for (const k of el.children) if (k.type === 'el') usedPrefixes(k, out);
}

function hasProperties(desc: XElement): boolean {
  if (elements(desc.children).length) return true;
  return desc.attrs.some((a) => !a.name.startsWith('xmlns') && !SKIP_ATTRS.has(a.name) && !a.name.startsWith('rdf:'));
}

/**
 * Removes properties and optionally adds the AI label.
 * Returns `undefined` if nothing changes and `null` if nothing is left.
 */
export function rewriteXmp(parsed: XmpDoc, removed: (id: string) => boolean, addLabel?: string): Uint8Array | null | undefined {
  const keptLabel = parsed.props.some((p) => !removed(p.id) && p.ns === NS.iptcExt && p.local === 'DigitalSourceType');
  const needLabel = !!addLabel && !keptLabel;
  if (!parsed.props.some((p) => removed(p.id)) && !needLabel) return undefined;
  // Edit a fresh copy (same ids, since parsing is deterministic) so the analysis stays intact.
  const doc = parseXmp(parsed.source, parsed.idPrefix);
  const toRemove = doc.props.filter((p) => removed(p.id));
  if (!doc.rdf) return needLabel && addLabel ? labelXmp(addLabel) : null;

  for (const p of toRemove) {
    if (p.attr) p.desc.attrs = p.desc.attrs.filter((a) => a !== p.attr);
    if (p.el) p.desc.children = p.desc.children.filter((c) => c !== p.el);
  }

  if (needLabel && addLabel) {
    const target = doc.descs[0]?.el;
    if (!target) return labelXmp(addLabel);
    let prefix = Object.entries(doc.descs[0].scope).find(([, uri]) => uri === NS.iptcExt)?.[0];
    if (!prefix) {
      prefix = 'Iptc4xmpExt';
      target.attrs.push({ name: `xmlns:${prefix}`, value: NS.iptcExt, quote: '"' });
    }
    target.children.push({ type: 'raw', text: '\n   ' });
    target.children.push({
      type: 'el',
      name: `${prefix}:DigitalSourceType`,
      attrs: [],
      children: [{ type: 'raw', text: encodeText(addLabel) }],
    });
    target.children.push({ type: 'raw', text: '\n  ' });
  }

  // Drop empty descriptions and namespace declarations that are no longer used.
  const rdf = doc.rdf;
  rdf.children = rdf.children.filter((c) => c.type !== 'el' || !doc.descs.some((d) => d.el === c) || hasProperties(c));
  for (const d of elements(rdf.children)) {
    const used = new Set<string>();
    usedPrefixes(d, used);
    d.attrs = d.attrs.filter((a) => !a.name.startsWith('xmlns:') || used.has(a.name.slice(6)) || a.name === 'xmlns:rdf');
    if (!elements(d.children).length) d.children = d.children.filter((c) => c.type === 'el' || c.text.trim());
  }
  if (!elements(rdf.children).length) return null;

  // The toolkit attribute names the program that wrote the XMP.
  const meta = doc.xmpmeta;
  if (meta) meta.attrs = meta.attrs.filter((a) => a.name !== 'x:xmptk' && !a.name.endsWith(':xmptk'));
  const body = serializeXml(meta ? [meta] : [rdf]).replace(/\n[ \t]*(?=\n)/g, '').replace(/\n{2,}/g, '\n');
  return utf8Encoder.encode(`${PACKET_BEGIN}\n${body}\n${PACKET_END}`);
}

export function xmpHasLabel(doc: XmpDoc): string | undefined {
  const p = doc.props.find((x) => x.ns === NS.iptcExt && x.local === 'DigitalSourceType');
  return p?.value.trim();
}

export { IPTC_DST_PREFIX };
