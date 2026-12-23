// PDF, read only: the document information, XMP, who wrote the comments, attached files, scripts,
// and the photos inside (a JPEG often keeps its EXIF, GPS included, when it is put in a PDF).

import { decodeUtf16 } from './bytes';
import { inflateBounded } from './zipread';

export interface PdfReport {
  version?: string;
  encrypted: boolean;
  /**
   * Document information entries: the current dictionary first, then older ones that earlier
   * saves left behind (`obj` names them).
   */
  info: Array<{ key: string; value: string; obj?: number }>;
  xmp: Uint8Array[];
  comments: Array<{ author?: string; text?: string; date?: string }>;
  attachments: string[];
  /** Content Credentials (C2PA) attached to the document: an embedded file marked as such. */
  c2pa: boolean;
  javascript: boolean;
  /** JPEG images that carry EXIF or XMP. */
  photos: Uint8Array[];
}

const MAX_INFLATED = 64 * 1024 * 1024;
const MAX_STREAM = 16 * 1024 * 1024;
const MAX_PHOTOS = 40;
const ANNOT_SUBTYPES = /\/Subtype\s*\/(Text|FreeText|Highlight|Underline|Squiggly|StrikeOut|Ink|Stamp|Caret|FileAttachment|Sound|Line|Square|Circle|Polygon|PolyLine|Redact)\b/;
const INFO_KEYS = /\/(Producer|Creator|Author|CreationDate|ModDate)\b/;

function latin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return s;
}

function decodePdfBytes(bytes: number[]): string {
  const b = Uint8Array.from(bytes);
  if (b[0] === 0xfe && b[1] === 0xff) return decodeUtf16(b.subarray(2), false);
  if (b[0] === 0xff && b[1] === 0xfe) return decodeUtf16(b.subarray(2), true);
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder().decode(b.subarray(3));
  // PDFDocEncoding: Latin-1 for everything that matters here.
  return latin1(b);
}

/** Reads the string, name, number or reference at `at`. */
function readValue(s: string, at: number, objects: Map<number, string>, depth = 0): string | undefined {
  let i = at;
  while (i < s.length && /\s/.test(s[i])) i++;
  const c = s[i];
  if (c === '(') {
    const out: number[] = [];
    let level = 1;
    for (i++; i < s.length && out.length < 100_000; i++) {
      const ch = s.charCodeAt(i);
      if (ch === 0x5c) {
        const n = s[++i];
        const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
        if (n in map) out.push(map[n]);
        else if (n >= '0' && n <= '7') {
          let oct = n;
          while (oct.length < 3 && s[i + 1] >= '0' && s[i + 1] <= '7') oct += s[++i];
          out.push(parseInt(oct, 8) & 255);
        } else if (n === '\r') {
          if (s[i + 1] === '\n') i++;
        } else if (n !== '\n') out.push(n.charCodeAt(0));
        continue;
      }
      if (ch === 0x28) level++;
      if (ch === 0x29 && --level === 0) break;
      out.push(ch & 255);
    }
    return decodePdfBytes(out);
  }
  if (c === '<' && s[i + 1] !== '<') {
    const end = s.indexOf('>', i);
    if (end < 0) return undefined;
    const hex = s.slice(i + 1, end).replace(/[^0-9a-fA-F]/g, '');
    const out: number[] = [];
    for (let k = 0; k < hex.length; k += 2) out.push(parseInt(hex.slice(k, k + 2).padEnd(2, '0'), 16));
    return decodePdfBytes(out);
  }
  if (c === '/') return /^\/([^\s/<>[\]()]*)/.exec(s.slice(i, i + 200))?.[1];
  const ref = /^(\d+)\s+\d+\s+R\b/.exec(s.slice(i, i + 40));
  if (ref && depth < 2) {
    const body = objects.get(Number(ref[1]));
    return body === undefined ? undefined : readValue(body, 0, objects, depth + 1);
  }
  const num = /^[-+]?[\d.]+/.exec(s.slice(i, i + 40));
  return num?.[0];
}

/** `D:20260501102030+02'00'` → `2026-05-01 10:20:30 +02:00` */
export function pdfDate(v: string): string {
  const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?([Z+-])?(\d{2})?'?(\d{2})?/.exec(v.trim());
  if (!m) return v;
  const [, y, mo = '01', d = '01', h, mi, se, z, zh, zm] = m;
  let out = `${y}-${mo}-${d}`;
  if (h) out += ` ${h}:${mi ?? '00'}${se ? `:${se}` : ''}`;
  if (z === 'Z') out += ' UTC';
  else if (z && zh) out += ` ${z}${zh}:${zm ?? '00'}`;
  return out;
}

function valueOf(dict: string, key: string, objects: Map<number, string>): string | undefined {
  const re = new RegExp(`/${key}(?![A-Za-z0-9])`, 'g');
  const m = re.exec(dict);
  return m ? readValue(dict, m.index + m[0].length, objects) : undefined;
}

/** The keys of a dictionary that hold text (custom document information). */
function textKeys(dict: string): string[] {
  const keys: string[] = [];
  const re = /\/([A-Za-z][\w.:-]{0,60})\s*(\(|<(?!<))/g;
  for (let m = re.exec(dict); m; m = re.exec(dict)) keys.push(m[1]);
  return keys;
}

export function parsePdf(b: Uint8Array): PdfReport {
  const s = latin1(b);
  const report: PdfReport = {
    version: /%PDF-(\d\.\d)/.exec(s.slice(0, 1024))?.[1],
    encrypted: /\/Encrypt\s+(\d+\s+\d+\s+R|<<)/.test(s.slice(Math.max(0, s.length - 4096))) || /trailer[\s\S]{0,2000}?\/Encrypt\b/.test(s),
    info: [],
    xmp: [],
    comments: [],
    attachments: [],
    c2pa: false,
    javascript: /\/(JavaScript|JS)\b/.test(s),
    photos: [],
  };
  const objects = new Map<number, string>();
  const dicts: Array<{ num: number; body: string }> = [];
  let inflated = 0;

  const streamData = (dict: string, data: Uint8Array): Uint8Array | undefined => {
    if (/\/Filter\s*(\[\s*)?\/FlateDecode\s*\]?/.test(dict) && !/\/DecodeParms[\s\S]*\/Predictor\s*1[0-5]/.test(dict)) {
      if (inflated > MAX_INFLATED) return undefined;
      const out = inflateBounded(data, MAX_STREAM, { zlib: true });
      inflated += out?.length ?? 0;
      return out;
    }
    return /\/Filter/.test(dict) ? undefined : data;
  };

  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  const streamRe = />>\s*stream(?:\r\n|\n|\r)/g;
  for (let m = objRe.exec(s); m; m = objRe.exec(s)) {
    const num = Number(m[1]);
    const start = m.index + m[0].length;
    const endObj = s.indexOf('endobj', start);
    if (endObj < 0) break;
    streamRe.lastIndex = start;
    const sm = streamRe.exec(s);
    const streamAt = sm && sm.index < endObj ? sm.index + sm[0].indexOf('stream') : -1;
    if (streamAt < 0) {
      const body = s.slice(start, endObj);
      if (body.length < 65_536) objects.set(num, body);
      dicts.push({ num, body });
      objRe.lastIndex = endObj + 6;
      continue;
    }
    const dict = s.slice(start, streamAt);
    let dataStart = streamAt + 6;
    if (s[dataStart] === '\r') dataStart++;
    if (s[dataStart] === '\n') dataStart++;
    const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    let dataEnd = len ? dataStart + Number(len[1]) : -1;
    if (dataEnd < 0 || dataEnd > s.length || !/^\s*endstream/.test(s.slice(dataEnd, dataEnd + 32))) dataEnd = s.indexOf('endstream', dataStart);
    if (dataEnd < 0) break;
    objRe.lastIndex = dataEnd;
    dicts.push({ num, body: dict });
    const raw = b.subarray(dataStart, dataEnd);

    if (/\/Type\s*\/ObjStm/.test(dict)) {
      const data = streamData(dict, raw);
      if (!data) continue;
      const text = latin1(data);
      const n = Number(/\/N\s+(\d+)/.exec(dict)?.[1] ?? 0);
      const first = Number(/\/First\s+(\d+)/.exec(dict)?.[1] ?? 0);
      const head = text.slice(0, first).trim().split(/\s+/).map(Number);
      for (let k = 0; k < n && 2 * k + 1 < head.length; k++) {
        const from = first + head[2 * k + 1];
        const to = 2 * k + 3 < head.length ? first + head[2 * k + 3] : text.length;
        const body = text.slice(from, to);
        if (body.length < 65_536) objects.set(head[2 * k], body);
        dicts.push({ num: head[2 * k], body });
      }
    } else if (/\/Type\s*\/Metadata/.test(dict) || /\/Subtype\s*\/XML/.test(dict)) {
      const data = streamData(dict, raw);
      if (data && /<x:xmpmeta|<rdf:RDF/.test(latin1(data.subarray(0, 4096)))) report.xmp.push(data);
    } else if (/\/DCTDecode/.test(dict) && report.photos.length < MAX_PHOTOS) {
      // Only photos with metadata are worth a look: EXIF or XMP sit near the start.
      const head = latin1(raw.subarray(0, 64 * 1024));
      if (raw[0] === 0xff && raw[1] === 0xd8 && /Exif\0|http:\/\/ns\.adobe\.com\/xap/.test(head)) report.photos.push(raw.slice());
    }
  }

  // With a cross-reference stream, the trailer is the dictionary of that stream.
  if (dicts.some((d) => /\/Type\s*\/XRef/.test(d.body) && /\/Encrypt\b/.test(d.body))) report.encrypted = true;
  // Encrypted text cannot be read without the password: only XMP, often left readable, is kept.
  if (report.encrypted) return report;

  // The last trailer (or cross-reference stream) names the current information dictionary.
  const infoRefs = [...s.matchAll(/\/Info\s+(\d+)\s+\d+\s+R/g)];
  const current = infoRefs.length ? Number(infoRefs[infoRefs.length - 1][1]) : undefined;
  const older: PdfReport['info'] = [];
  const isC2pa = (dict: string) => /\/AFRelationship\s*\/C2PA_Manifest\b/.test(dict) || /\/Subtype\s*\/application#2[Ff]c2pa\b/.test(dict);
  for (const { num, body: dict } of dicts) {
    if (INFO_KEYS.test(dict) && !/\/Parent\b|\/Subtype\b|\/Type\s*\/(Annot|Catalog|Page|Font|XObject)/.test(dict)) {
      const list = current === undefined || num === current ? report.info : older;
      const obj = list === older ? num : undefined;
      const keys = new Set(textKeys(dict));
      for (const key of keys) {
        const value = valueOf(dict, key, objects);
        if (value !== undefined && value.trim()) list.push({ key, value: value.trim(), obj });
      }
      // Values kept in other objects (`/Producer 13 0 R`).
      for (const key of ['Producer', 'Creator', 'Author', 'CreationDate', 'ModDate', 'Title', 'Subject', 'Keywords']) {
        if (keys.has(key)) continue;
        const v = valueOf(dict, key, objects);
        if (v?.trim()) list.push({ key, value: v.trim(), obj });
      }
    }
    // The annotation that holds Content Credentials is not a comment.
    const attached = /\/Subtype\s*\/FileAttachment\b/.test(dict);
    const fs = attached ? /\/FS\s+(\d+)\s+\d+\s+R/.exec(dict) : null;
    const credentials = attached && (isC2pa(dict) || (!!fs && isC2pa(objects.get(Number(fs[1])) ?? '')));
    if (ANNOT_SUBTYPES.test(dict) && !credentials && report.comments.length < 500) {
      const author = valueOf(dict, 'T', objects);
      const text = valueOf(dict, 'Contents', objects);
      if (author || text) report.comments.push({ author: author?.trim() || undefined, text: text?.trim() || undefined, date: valueOf(dict, 'M', objects) });
    }
    // The file specification of Content Credentials, or their stream: not an attachment.
    if (isC2pa(dict)) {
      report.c2pa = true;
      continue;
    }
    if (/\/EF\s*<</.test(dict) || /\/Type\s*\/Filespec/.test(dict)) {
      const name = valueOf(dict, 'UF', objects) ?? valueOf(dict, 'F', objects);
      if (name && /\/EF\b/.test(dict) && !report.attachments.includes(name)) report.attachments.push(name);
    }
  }
  report.info.push(...older);
  return report;
}
