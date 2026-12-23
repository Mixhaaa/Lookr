// PDF, cleaned without changing what it looks like. The file is written again with the objects its
// current version uses, each copied byte for byte, and a new cross-reference table: what earlier saves
// left behind (older properties, text that was deleted), objects nothing uses and data after the end
// go. In the objects that stay, only metadata is edited: the document information, XMP, page
// thumbnails, private data of the program that made it, who wrote each comment and when, the dates of
// attached files, paths of the computer it was made on, and the EXIF and XMP of the photos inside.
// Content Credentials (C2PA), attached to the document as a file, are read and removed with
// everything that points to them.
// Encrypted and signed files are only inspected: cleaning them needs the password, or breaks the signature.

import { detectAiTool, detectGenerationText } from './ai';
import { zlibSync } from 'fflate';
import { concat, decodeUtf16 } from './bytes';
import { c2paField, summarizeC2pa, type C2paDetails } from './c2pa';
import { crc32 } from './crc32';
import { compositeField, removedFn, type ParsedFile } from './format';
import { pdfDate } from './pdf';
import { findSecrets } from './secrets';
import type { OutputPart, Patched } from './source';
import { CorruptFileError, ProtectedFileError, type ContentFinding, type Field, type Kind, type WarningCode, type WriteContext } from './types';
import { labelXmp, NS, parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { inflateBounded } from './zipread';

export type PhotoParser = (b: Uint8Array) => ParsedFile | undefined;

/** Nesting of arrays and dictionaries. */
const MAX_DEPTH = 100;
/** Decoded size of a cross-reference stream, an object stream or XMP. */
const STREAM_LIMIT = 64 * 1024 * 1024;
/** Page contents read to look for keys in the text. */
const TEXT_BUDGET = 32 * 1024 * 1024;
const TEXT_STREAM_LIMIT = 8 * 1024 * 1024;
/** Objects in each object stream Lookr writes (pdfTeX and Acrobat use about as many). */
const OBJECTS_PER_STREAM = 100;
const ANON = 'Author';
/** Put in place of a date that the file needs to keep (see `LastModified`). */
const NO_DATE = 'D:19800101000000Z';

/** Annotations that people write (comments, highlights, drawings…), and their pop-ups. */
const MARKUP = new Set(['Text', 'FreeText', 'Line', 'Square', 'Circle', 'Polygon', 'PolyLine', 'Highlight', 'Underline', 'Squiggly', 'StrikeOut', 'Caret', 'Ink', 'Stamp', 'FileAttachment', 'Sound', 'Redact', 'Popup']);

const INFO_KIND: Record<string, Kind> = {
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

/** XMP that says which standard the file follows (PDF/A, PDF/UA, PDF/X…): needed, so it stays. */
const STANDARD_NS = new Set([
  'http://www.aiim.org/pdfa/ns/id/',
  'http://www.aiim.org/pdfua/ns/id/',
  'http://www.aiim.org/pdfa/ns/extension/',
  'http://www.aiim.org/pdfa/ns/schema#',
  'http://www.aiim.org/pdfa/ns/property#',
  'http://www.aiim.org/pdfa/ns/type#',
  'http://www.aiim.org/pdfa/ns/field#',
  'http://www.npes.org/pdfx/ns/id/',
  'http://www.aiim.org/pdfe/ns/id/',
  'http://www.npes.org/pdfvt/ns/id/',
]);

/** A path of the computer the file was made on: `C:\Users\…`, `/C/Users/…` (PDF syntax), `/home/…`. */
const LOCAL_PATH = /^(file:|[a-z]:[\\/]|\\\\|\/[a-z]\/|\/(users|home|volumes)\/|~\/)/i;

// ---------- reading ----------

const SPACE = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) SPACE[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;

type Value =
  | { t: 'num'; v: number; from: number; to: number }
  | { t: 'name'; v: string; from: number; to: number }
  | { t: 'str'; v: Uint8Array; from: number; to: number }
  | { t: 'bool' | 'null' | 'kw'; v: string; from: number; to: number }
  | { t: 'ref'; num: number; gen: number; from: number; to: number }
  | { t: 'arr'; items: Value[]; from: number; to: number }
  | { t: 'dict'; entries: Entry[]; from: number; to: number };
type Dict = Extract<Value, { t: 'dict' }>;
interface Entry {
  key: string;
  /** Where `/Key` starts. */
  from: number;
  value: Value;
}

const isDigits = (s: string) => /^\d+$/.test(s);

function chars(b: Uint8Array, from = 0, to = b.length): string {
  let s = '';
  for (let i = from; i < to; i += 0x2000) s += String.fromCharCode(...b.subarray(i, Math.min(to, i + 0x2000)));
  return s;
}

function hexDigit(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x37;
  if (c >= 0x61 && c <= 0x66) return c - 0x57;
  return -1;
}

const LITERAL_ESCAPES: Record<number, number> = { 0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };

/** Reads PDF values (numbers, names, strings, arrays, dictionaries, references) from bytes. */
class Parser {
  constructor(
    readonly b: Uint8Array,
    public pos: number,
    readonly end = b.length,
  ) {}

  /** Skips white space and comments. */
  skip(): void {
    const { b, end } = this;
    let p = this.pos;
    while (p < end) {
      const c = b[p];
      if (SPACE[c]) p++;
      else if (c === 0x25) while (p < end && b[p] !== 10 && b[p] !== 13) p++;
      else break;
    }
    this.pos = p;
  }

  /** A run of regular characters: a number or a keyword. */
  word(): string {
    const { b, end } = this;
    const from = this.pos;
    let p = from;
    while (p < end && !SPACE[b[p]] && !DELIM[b[p]] && p - from < 256) p++;
    this.pos = p;
    return chars(b, from, p);
  }

  value(depth = 0): Value {
    if (depth > MAX_DEPTH) throw new CorruptFileError('PDF nested too deep');
    this.skip();
    const { b } = this;
    const from = this.pos;
    if (from >= this.end) throw new CorruptFileError('PDF ends early');
    const c = b[from];
    if (c === 0x3c) return b[from + 1] === 0x3c ? this.dict(depth) : this.hex();
    if (c === 0x5b) {
      this.pos++;
      const items: Value[] = [];
      for (;;) {
        this.skip();
        if (this.pos >= this.end) throw new CorruptFileError('PDF array not closed');
        if (b[this.pos] === 0x5d) {
          this.pos++;
          return { t: 'arr', items, from, to: this.pos };
        }
        items.push(this.value(depth + 1));
      }
    }
    if (c === 0x28) return this.literal();
    if (c === 0x2f) return this.name();
    if (DELIM[c]) throw new CorruptFileError('Unexpected delimiter in PDF');
    const w = this.word();
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) {
      // An integer may start a reference: `12 0 R`.
      if (isDigits(w)) {
        const save = this.pos;
        this.skip();
        const g = this.word();
        if (isDigits(g)) {
          this.skip();
          if (this.word() === 'R') return { t: 'ref', num: Number(w), gen: Number(g), from, to: this.pos };
        }
        this.pos = save;
      }
      return { t: 'num', v: Number(w), from, to: this.pos };
    }
    if (w === 'true' || w === 'false') return { t: 'bool', v: w, from, to: this.pos };
    if (w === 'null') return { t: 'null', v: w, from, to: this.pos };
    return { t: 'kw', v: w, from, to: this.pos };
  }

  private dict(depth: number): Value {
    const { b } = this;
    const from = this.pos;
    this.pos += 2;
    const entries: Entry[] = [];
    for (;;) {
      this.skip();
      if (this.pos >= this.end) throw new CorruptFileError('PDF dictionary not closed');
      if (b[this.pos] === 0x3e && b[this.pos + 1] === 0x3e) {
        this.pos += 2;
        return { t: 'dict', entries, from, to: this.pos };
      }
      if (b[this.pos] !== 0x2f) throw new CorruptFileError('Bad PDF dictionary key');
      const keyFrom = this.pos;
      const key = this.name() as { v: string };
      this.skip();
      // A key without a value at the end (seen in damaged files) is read as null.
      const value: Value = b[this.pos] === 0x3e && b[this.pos + 1] === 0x3e ? { t: 'null', v: 'null', from: this.pos, to: this.pos } : this.value(depth + 1);
      entries.push({ key: key.v, from: keyFrom, value });
    }
  }

  private name(): Value {
    const { b, end } = this;
    const from = this.pos;
    let p = from + 1;
    let s = '';
    while (p < end && !SPACE[b[p]] && !DELIM[b[p]]) {
      if (b[p] === 0x23 && p + 2 < end && hexDigit(b[p + 1]) >= 0 && hexDigit(b[p + 2]) >= 0) {
        s += String.fromCharCode(hexDigit(b[p + 1]) * 16 + hexDigit(b[p + 2]));
        p += 3;
      } else s += String.fromCharCode(b[p++]);
    }
    this.pos = p;
    return { t: 'name', v: s, from, to: p };
  }

  private literal(): Value {
    const { b, end } = this;
    const from = this.pos;
    const out: number[] = [];
    let level = 1;
    let p = from + 1;
    while (p < end) {
      const c = b[p++];
      if (c === 0x5c) {
        if (p >= end) break;
        const n = b[p++];
        if (n in LITERAL_ESCAPES) out.push(LITERAL_ESCAPES[n]);
        else if (n >= 0x30 && n <= 0x37) {
          let v = n - 0x30;
          for (let k = 0; k < 2 && p < end && b[p] >= 0x30 && b[p] <= 0x37; k++) v = v * 8 + (b[p++] - 0x30);
          out.push(v & 0xff);
        } else if (n === 13) {
          if (b[p] === 10) p++;
        } else if (n !== 10) out.push(n);
        continue;
      }
      if (c === 0x28) level++;
      else if (c === 0x29 && --level === 0) {
        this.pos = p;
        return { t: 'str', v: Uint8Array.from(out), from, to: p };
      } else if (c === 13) {
        // A line end inside a string is read as one LF.
        if (b[p] === 10) p++;
        out.push(10);
        continue;
      }
      out.push(c);
    }
    throw new CorruptFileError('PDF string not closed');
  }

  private hex(): Value {
    const { b, end } = this;
    const from = this.pos;
    const out: number[] = [];
    let hi = -1;
    for (let p = from + 1; p < end; p++) {
      const c = b[p];
      if (c === 0x3e) {
        if (hi >= 0) out.push(hi << 4);
        this.pos = p + 1;
        return { t: 'str', v: Uint8Array.from(out), from, to: p + 1 };
      }
      const d = hexDigit(c);
      if (d < 0) {
        if (SPACE[c]) continue;
        throw new CorruptFileError('Bad PDF hex string');
      }
      if (hi < 0) hi = d;
      else {
        out.push((hi << 4) | d);
        hi = -1;
      }
    }
    throw new CorruptFileError('PDF hex string not closed');
  }
}

function keywordAt(b: Uint8Array, at: number, word: string): boolean {
  if (at < 0 || at + word.length > b.length) return false;
  for (let i = 0; i < word.length; i++) if (b[at + i] !== word.charCodeAt(i)) return false;
  const after = at + word.length;
  return after === b.length || !!SPACE[b[after]] || !!DELIM[b[after]];
}

/** Where `word` is, as a keyword (not inside another word), from `from` on. */
function findKeyword(b: Uint8Array, word: string, from: number, to = b.length, ownStart = true): number {
  const first = word.charCodeAt(0);
  for (let i = b.indexOf(first, Math.max(0, from)); i >= 0 && i < to; i = b.indexOf(first, i + 1)) {
    if (keywordAt(b, i, word) && (!ownStart || i === 0 || SPACE[b[i - 1]] || DELIM[b[i - 1]])) return i;
  }
  return -1;
}

/** The last `word` that starts after `after`. */
function findLastKeyword(b: Uint8Array, word: string, after = 0): number {
  const first = word.charCodeAt(0);
  for (let i = b.lastIndexOf(first, b.length - word.length); i >= after && i >= 0; i = b.lastIndexOf(first, i - 1)) {
    if (keywordAt(b, i, word)) return i;
    if (i === 0) break;
  }
  return -1;
}

function entryOf(d: Dict, key: string): Entry | undefined {
  return d.entries.find((e) => e.key === key);
}

function valueOf(d: Dict | undefined, key: string): Value | undefined {
  return d ? entryOf(d, key)?.value : undefined;
}

const nameOf = (v: Value | undefined) => (v?.t === 'name' ? v.v : undefined);
const intOf = (v: Value | undefined) => (v?.t === 'num' && Number.isInteger(v.v) ? v.v : undefined);

/** An indirect object: in the file, or in an object stream. */
interface Obj {
  num: number;
  gen: number;
  /** The bytes it was read from: the file, or the decoded object stream that holds it. */
  buf: Uint8Array;
  /** In the file: from `num gen obj` to `endobj`. In an object stream: the value. */
  from: number;
  to: number;
  value: Value;
  /** Where the data of a stream is, in the file. */
  stream?: { from: number; to: number };
  /** The object stream that holds it. */
  container?: number;
  /** The file has no `endobj` after it. */
  open?: boolean;
}

class BadObject extends Error {}
/** The cross-reference table cannot be trusted: the objects are found by reading the whole file. */
class BadXref extends Error {}

function readObject(b: Uint8Array, at: number, lengthOf: (v: Value | undefined) => number | undefined): Obj {
  const p = new Parser(b, at);
  p.skip();
  const from = p.pos;
  const n = p.word();
  p.skip();
  const g = p.word();
  p.skip();
  if (!isDigits(n) || !isDigits(g) || p.word() !== 'obj') throw new BadObject();
  const value = p.value();
  p.skip();
  const kw = p.word();
  if (kw === 'stream') {
    if (value.t !== 'dict') throw new BadObject();
    let start = p.pos;
    if (b[start] === 13 && b[start + 1] === 10) start += 2;
    else if (b[start] === 10 || b[start] === 13) start++;
    let end = -1;
    let endKw = -1;
    const len = lengthOf(valueOf(value, 'Length'));
    if (len !== undefined && Number.isInteger(len) && len >= 0 && start + len <= b.length) {
      let q = start + len;
      while (q < b.length && q < start + len + 8 && SPACE[b[q]]) q++;
      if (keywordAt(b, q, 'endstream')) {
        end = start + len;
        endKw = q;
      }
    }
    if (end < 0) {
      // A wrong length: the data ends where `endstream` is.
      endKw = findKeyword(b, 'endstream', start, b.length, false);
      if (endKw < 0) throw new BadObject();
      end = endKw;
      if (end > start && b[end - 1] === 10) end--;
      if (end > start && b[end - 1] === 13) end--;
    }
    p.pos = endKw + 9;
    p.skip();
    const closed = p.word() === 'endobj';
    return { num: Number(n), gen: Number(g), buf: b, from, to: closed ? p.pos : endKw + 9, value, stream: { from: start, to: end }, open: !closed };
  }
  const closed = kw === 'endobj';
  return { num: Number(n), gen: Number(g), buf: b, from, to: closed ? p.pos : value.to, value, open: !closed };
}

function listOf(v: Value | undefined): Value[] {
  if (!v) return [];
  return v.t === 'arr' ? v.items : [v];
}

/** Undoes the PNG predictors of FlateDecode (cross-reference streams use them). */
function unpredict(data: Uint8Array, columns: number, colors: number, bpc: number): Uint8Array {
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((columns * colors * bpc) / 8);
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowLen + 1)];
    const row = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1));
    const cur = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const up = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      let x = row[i];
      if (type === 1) x += a;
      else if (type === 2) x += up;
      else if (type === 3) x += (a + up) >> 1;
      else if (type === 4) {
        const pa = Math.abs(up - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + up - 2 * c);
        x += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      cur[i] = x & 0xff;
    }
    prev = cur;
  }
  return out;
}

interface XrefEntry {
  /** 0: free; 1: in the file (`a` = offset, `b` = generation); 2: in object stream `a`, at index `b`. */
  type: 0 | 1 | 2;
  a: number;
  b: number;
}

interface ObjectStream {
  buf: Uint8Array;
  first: number;
  /** Object number → offset after `first`. */
  offsets: Map<number, number>;
}

/** The objects of a PDF, found through its cross-reference tables (or by reading the whole file). */
class PdfFile {
  entries = new Map<number, XrefEntry>();
  /** Trailer dictionaries, the newest first. */
  trailers: Dict[] = [];
  sections = 0;
  scanned = false;
  private cache = new Map<number, Obj | null>();
  private streams = new Map<number, ObjectStream | null>();

  constructor(readonly b: Uint8Array) {}

  get trailer(): Dict {
    return this.trailers[0];
  }

  /** The object with that number, or null when the file does not have it (a reference to it means null). */
  get(num: number): Obj | null {
    const have = this.cache.get(num);
    if (have !== undefined) return have;
    this.cache.set(num, null);
    const e = this.entries.get(num);
    let o: Obj | null = null;
    if (e?.type === 1) o = this.readAt(e.a, num);
    else if (e?.type === 2) o = this.fromStream(e.a, num);
    if (!o && e && e.type !== 0 && !this.scanned) throw new BadXref();
    this.cache.set(num, o);
    return o;
  }

  resolve(v: Value | undefined): Value | undefined {
    for (let i = 0; v?.t === 'ref' && i < 32; i++) v = this.get(v.num)?.value;
    return v?.t === 'ref' ? undefined : v;
  }

  dict(v: Value | undefined): Dict | undefined {
    const r = this.resolve(v);
    return r?.t === 'dict' ? r : undefined;
  }

  lengthOf(v: Value | undefined): number | undefined {
    if (v?.t === 'num') return v.v;
    if (v?.t !== 'ref') return undefined;
    try {
      const o = this.get(v.num);
      return o?.value.t === 'num' ? o.value.v : undefined;
    } catch {
      return undefined;
    }
  }

  private readAt(off: number, num: number): Obj | null {
    const b = this.b;
    const at = (x: number): Obj | null => {
      try {
        const o = readObject(b, x, (v) => this.lengthOf(v));
        return o.num === num ? o : null;
      } catch {
        return null;
      }
    };
    if (off >= 0 && off < b.length) {
      const o = at(off);
      if (o) return o;
    }
    // Offsets a few bytes off are common: look for the object around.
    const from = Math.max(0, off - 1024);
    const to = Math.min(b.length, off + 1024);
    const header = new TextEncoder().encode(`${num} `);
    for (let i = b.indexOf(header[0], from); i >= 0 && i < to; i = b.indexOf(header[0], i + 1)) {
      if (i > 0 && !SPACE[b[i - 1]] && !DELIM[b[i - 1]]) continue;
      let k = 0;
      while (k < header.length && b[i + k] === header[k]) k++;
      if (k < header.length) continue;
      const o = at(i);
      if (o) return o;
    }
    return null;
  }

  objectStream(num: number): ObjectStream | null {
    const have = this.streams.get(num);
    if (have !== undefined) return have;
    this.streams.set(num, null);
    const o = this.get(num);
    let r: ObjectStream | null = null;
    if (o?.stream && o.value.t === 'dict' && nameOf(this.resolve(valueOf(o.value, 'Type'))) === 'ObjStm') r = readObjectStream(o, this);
    this.streams.set(num, r);
    return r;
  }

  private fromStream(stm: number, num: number): Obj | null {
    const s = this.objectStream(stm);
    const off = s?.offsets.get(num);
    if (!s || off === undefined) return null;
    try {
      const value = new Parser(s.buf, s.first + off).value();
      return { num, gen: 0, buf: s.buf, from: value.from, to: value.to, value, container: stm };
    } catch {
      return null;
    }
  }

  /** Reads the cross-reference sections, from the last one (`startxref`) back. */
  readXref(): void {
    const b = this.b;
    const sx = findLastKeyword(b, 'startxref', Math.max(0, b.length - 1024 * 1024));
    if (sx < 0) throw new BadXref();
    const p = new Parser(b, sx + 9);
    p.skip();
    const w = p.word();
    if (!isDigits(w)) throw new BadXref();
    let off: number | undefined = Number(w);
    const seen = new Set<number>();
    while (off !== undefined && !seen.has(off) && this.sections < 4096) {
      seen.add(off);
      const { entries, trailer } = this.section(off);
      this.sections++;
      this.trailers.push(trailer);
      for (const [n, e] of entries) if (!this.entries.has(n)) this.entries.set(n, e);
      const prev = valueOf(trailer, 'Prev');
      off = prev?.t === 'num' ? prev.v : undefined;
    }
    if (!this.trailers.length) throw new BadXref();
  }

  private section(off: number): { entries: Map<number, XrefEntry>; trailer: Dict } {
    const b = this.b;
    const p = new Parser(b, off);
    p.skip();
    if (keywordAt(b, p.pos, 'xref')) return this.table(p.pos);
    try {
      return this.xrefStream(off);
    } catch {
      const near = findKeyword(b, 'xref', Math.max(0, off - 64), Math.min(b.length, off + 64));
      if (near >= 0) return this.table(near);
      throw new BadXref();
    }
  }

  private table(at: number): { entries: Map<number, XrefEntry>; trailer: Dict } {
    const b = this.b;
    const p = new Parser(b, at + 4);
    const entries = new Map<number, XrefEntry>();
    try {
      for (;;) {
        p.skip();
        if (keywordAt(b, p.pos, 'trailer')) {
          p.pos += 7;
          break;
        }
        const f = p.word();
        p.skip();
        const c = p.word();
        if (!isDigits(f) || !isDigits(c)) throw new BadXref();
        let first = Number(f);
        const count = Number(c);
        for (let i = 0; i < count; i++) {
          p.skip();
          const o = p.word();
          p.skip();
          const g = p.word();
          p.skip();
          const t = p.word();
          if (!isDigits(o) || !isDigits(g) || (t !== 'n' && t !== 'f')) throw new BadXref();
          // Some programs number the first section from 1 although it starts with the free object 0.
          if (i === 0 && first === 1 && t === 'f' && Number(o) === 0 && Number(g) === 65535) first = 0;
          const n = first + i;
          if (!entries.has(n)) entries.set(n, t === 'n' ? { type: 1, a: Number(o), b: Number(g) } : { type: 0, a: 0, b: Number(g) });
        }
      }
      const trailer = p.value();
      if (trailer.t !== 'dict') throw new BadXref();
      // A hybrid file: objects in object streams are listed in a cross-reference stream too.
      const stm = valueOf(trailer, 'XRefStm');
      if (stm?.t === 'num') {
        try {
          for (const [n, e] of this.xrefStream(stm.v).entries) {
            const have = entries.get(n);
            if (!have || have.type === 0) entries.set(n, e);
          }
        } catch {
          /* the table alone */
        }
      }
      return { entries, trailer };
    } catch (e) {
      throw e instanceof BadXref ? e : new BadXref();
    }
  }

  private xrefStream(off: number): { entries: Map<number, XrefEntry>; trailer: Dict } {
    const o = readObject(this.b, off, (v) => (v?.t === 'num' ? v.v : undefined));
    const d = o.value;
    if (d.t !== 'dict' || nameOf(valueOf(d, 'Type')) !== 'XRef') throw new BadXref();
    const data = decodeStream(o, this);
    const w = listOf(valueOf(d, 'W')).map(intOf);
    if (!data || w.length < 3 || w.some((x) => x === undefined || x < 0 || x > 8)) throw new BadXref();
    const [w0, w1, w2] = w as number[];
    const size = intOf(valueOf(d, 'Size')) ?? 0;
    const index = valueOf(d, 'Index') ? listOf(valueOf(d, 'Index')).map((x) => intOf(x) ?? 0) : [0, size];
    const read = (at: number, n: number) => {
      let v = 0;
      for (let i = 0; i < n; i++) v = v * 256 + data[at + i];
      return v;
    };
    const entries = new Map<number, XrefEntry>();
    const row = w0 + w1 + w2;
    let pos = 0;
    for (let k = 0; k + 1 < index.length; k += 2) {
      for (let i = 0; i < index[k + 1] && pos + row <= data.length; i++, pos += row) {
        const type = w0 ? read(pos, w0) : 1;
        const a = read(pos + w0, w1);
        const c = read(pos + w0 + w1, w2);
        const n = index[k] + i;
        if (entries.has(n)) continue;
        if (type === 0) entries.set(n, { type: 0, a: 0, b: c });
        else if (type === 1) entries.set(n, { type: 1, a, b: c });
        else if (type === 2) entries.set(n, { type: 2, a, b: c });
      }
    }
    return { entries, trailer: d };
  }

  /** Finds the objects by reading the whole file, as PDF readers do when the table is damaged. */
  reconstruct(): void {
    const b = this.b;
    this.scanned = true;
    this.entries.clear();
    this.cache.clear();
    this.streams.clear();
    const trailers: Array<{ at: number; dict: Dict }> = [];
    const objectStreams: Array<{ num: number; at: number }> = [];
    for (const { num, at, obj } of scanObjects(b)) {
      this.entries.set(num, { type: 1, a: at, b: obj.gen });
      if (obj.value.t !== 'dict') continue;
      const type = nameOf(valueOf(obj.value, 'Type'));
      if (type === 'XRef') trailers.push({ at, dict: obj.value });
      if (type === 'ObjStm' && obj.stream) objectStreams.push({ num, at });
    }
    for (let at = findKeyword(b, 'trailer', 0); at >= 0; at = findKeyword(b, 'trailer', at + 7)) {
      try {
        const d = new Parser(b, at + 7).value();
        if (d.t === 'dict') trailers.push({ at, dict: d });
      } catch {
        /* not a trailer */
      }
    }
    // Objects in object streams, unless the file has a later version of them.
    for (const s of objectStreams) {
      const e = this.entries.get(s.num);
      if (e?.type !== 1 || e.a !== s.at) continue;
      const st = this.objectStream(s.num);
      for (const n of st?.offsets.keys() ?? []) {
        const have = this.entries.get(n);
        if (!have || have.type === 2 || have.a < s.at) this.entries.set(n, { type: 2, a: s.num, b: 0 });
      }
    }
    trailers.sort((x, y) => y.at - x.at);
    this.trailers = trailers.map((t) => t.dict);
    if (!this.trailers.some((t) => valueOf(t, 'Root')?.t === 'ref')) {
      // No trailer: the last catalog in the file.
      let root: Obj | undefined;
      for (const [n, e] of this.entries) {
        if (e.type !== 1) continue;
        const o = this.get(n);
        if (o?.value.t === 'dict' && nameOf(valueOf(o.value, 'Type')) === 'Catalog' && (!root || o.from > root.from)) root = o;
      }
      if (!root) throw new CorruptFileError('PDF without a catalog');
      const ref: Value = { t: 'ref', num: root.num, gen: root.gen, from: 0, to: 0 };
      this.trailers.unshift({ t: 'dict', entries: [{ key: 'Root', from: 0, value: ref }], from: 0, to: 0 });
    } else {
      const i = this.trailers.findIndex((t) => valueOf(t, 'Root')?.t === 'ref');
      if (i > 0) this.trailers.unshift(...this.trailers.splice(i, 1));
    }
  }
}

/**
 * Every `num gen obj … endobj` in the file, in order. Stream data is skipped, not searched: `known`
 * gives where objects already read end.
 */
function* scanObjects(b: Uint8Array, lengthOf: (v: Value | undefined) => number | undefined = (v) => (v?.t === 'num' ? v.v : undefined), known?: Map<number, number>): Generator<{ num: number; at: number; obj: Obj }> {
  let pos = 0;
  while (pos < b.length) {
    const k = findKeyword(b, 'obj', pos, b.length, false);
    if (k < 0) return;
    pos = k + 3;
    // Back over `num gen `.
    let q = k - 1;
    if (q < 0 || !SPACE[b[q]]) continue;
    while (q >= 0 && SPACE[b[q]]) q--;
    const genEnd = q + 1;
    while (q >= 0 && b[q] >= 0x30 && b[q] <= 0x39) q--;
    if (q + 1 === genEnd || q < 0 || !SPACE[b[q]]) continue;
    while (q >= 0 && SPACE[b[q]]) q--;
    const numEnd = q + 1;
    while (q >= 0 && b[q] >= 0x30 && b[q] <= 0x39) q--;
    if (q + 1 === numEnd || (q >= 0 && !SPACE[b[q]] && !DELIM[b[q]])) continue;
    const at = q + 1;
    const end = known?.get(at);
    if (end !== undefined) {
      pos = Math.max(pos, end);
      continue;
    }
    let obj: Obj;
    try {
      obj = readObject(b, at, lengthOf);
    } catch {
      continue;
    }
    yield { num: obj.num, at, obj };
    pos = Math.max(pos, obj.to);
  }
}

function readObjectStream(o: Obj, file: PdfFile): ObjectStream | null {
  const d = o.value as Dict;
  const data = decodeStream(o, file);
  const n = intOf(file.resolve(valueOf(d, 'N')));
  const first = intOf(file.resolve(valueOf(d, 'First')));
  if (!data || n === undefined || first === undefined || first > data.length) return null;
  const p = new Parser(data, 0, first);
  const offsets = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    p.skip();
    const a = p.word();
    p.skip();
    const c = p.word();
    if (!isDigits(a) || !isDigits(c)) break;
    if (!offsets.has(Number(a))) offsets.set(Number(a), Number(c));
  }
  return { buf: data, first, offsets };
}

/** A small value written out in full, with what it refers to in place of the references. */
function inline(v: Value | undefined, file: PdfFile, depth = 0): string {
  if (!v || depth > 8) return 'null';
  switch (v.t) {
    case 'ref':
      return inline(file.resolve(v), file, depth + 1);
    case 'num':
      return String(v.v);
    case 'name':
      return `/${v.v}`;
    case 'str':
      return `<${toHex(v.v)}>`;
    case 'arr':
      return `[${v.items.map((x) => inline(x, file, depth + 1)).join(' ')}]`;
    case 'dict':
      return `<<${v.entries.map((e) => `/${e.key} ${inline(e.value, file, depth + 1)}`).join(' ')}>>`;
    default:
      return v.v;
  }
}

/** ASCII85 (`<~ … ~>`), as some programs write streams to keep the file in plain text. */
function ascii85(data: Uint8Array): Uint8Array | undefined {
  const out = new Uint8Array(Math.ceil((data.length * 4) / 5) + 4);
  let n = 0;
  let group = 0;
  let count = 0;
  let i = data[0] === 0x3c && data[1] === 0x7e ? 2 : 0;
  for (; i < data.length; i++) {
    const c = data[i];
    if (c === 0x7e) break; // `~>`: the end.
    if (c <= 0x20) continue;
    if (c === 0x7a && count === 0) {
      n += 4; // `z`: four zero bytes.
      continue;
    }
    if (c < 0x21 || c > 0x75) return undefined;
    group = group * 85 + (c - 0x21);
    if (++count === 5) {
      if (group > 0xffffffff) return undefined;
      out[n++] = group >>> 24;
      out[n++] = (group >>> 16) & 0xff;
      out[n++] = (group >>> 8) & 0xff;
      out[n++] = group & 0xff;
      group = 0;
      count = 0;
    }
  }
  if (count === 1) return undefined;
  if (count) {
    for (let k = count; k < 5; k++) group = group * 85 + 84;
    for (let k = 0; k < count - 1; k++) out[n++] = (group >>> (24 - 8 * k)) & 0xff;
  }
  return out.subarray(0, n);
}

/** ASCIIHex (`0A1B… >`). */
function asciiHex(data: Uint8Array): Uint8Array | undefined {
  const out = new Uint8Array(Math.ceil(data.length / 2));
  let n = 0;
  let high = -1;
  for (const c of data) {
    if (c === 0x3e) break;
    if (c <= 0x20) continue;
    const d = c >= 0x30 && c <= 0x39 ? c - 0x30 : c >= 0x41 && c <= 0x46 ? c - 0x37 : c >= 0x61 && c <= 0x66 ? c - 0x57 : -1;
    if (d < 0) return undefined;
    if (high < 0) high = d;
    else {
      out[n++] = (high << 4) | d;
      high = -1;
    }
  }
  if (high >= 0) out[n++] = high << 4;
  return out.subarray(0, n);
}

const FLATE = new Set(['FlateDecode', 'Fl']);
const A85 = new Set(['ASCII85Decode', 'A85']);
const AHX = new Set(['ASCIIHexDecode', 'AHx']);
const DCT = new Set(['DCTDecode', 'DCT']);
/** Filters undone here: the others (images, fonts) are kept as they are. */
const DECODED = new Set([...FLATE, ...A85, ...AHX]);

function filtersOf(o: Obj, file: PdfFile): { names: string[]; parms: Value[] } {
  const d = o.value as Dict;
  return {
    names: listOf(file.resolve(valueOf(d, 'Filter'))).map((v) => nameOf(file.resolve(v)) ?? ''),
    parms: listOf(file.resolve(valueOf(d, 'DecodeParms') ?? valueOf(d, 'DP'))),
  };
}

/** Undoes the filters `names` (Flate, ASCII85 and ASCIIHex), in order. Undefined for any other. */
function undo(data: Uint8Array, names: string[], parms: Value[], file: PdfFile, limit: number): Uint8Array | undefined {
  for (let i = 0; i < names.length; i++) {
    let out: Uint8Array | undefined;
    if (A85.has(names[i])) out = ascii85(data);
    else if (AHX.has(names[i])) out = asciiHex(data);
    else if (FLATE.has(names[i])) {
      out = inflateBounded(data, limit, { zlib: true }) ?? (data.length > 2 ? inflateBounded(data.subarray(2), limit) : undefined);
      const pr = file.dict(parms[i]);
      const predictor = intOf(file.resolve(valueOf(pr, 'Predictor'))) ?? 1;
      if (out && predictor >= 10) {
        const num = (k: string, d: number) => intOf(file.resolve(valueOf(pr, k))) ?? d;
        out = unpredict(out, num('Columns', 1), num('Colors', 1), num('BitsPerComponent', 8));
      } else if (predictor !== 1) return undefined;
    }
    if (!out || out.length > limit) return undefined;
    data = out;
  }
  return data;
}

/** The data of a stream, decoded. Undefined for filters other than Flate, ASCII85 and ASCIIHex (images, fonts…). */
function decodeStream(o: Obj, file: PdfFile, limit = STREAM_LIMIT): Uint8Array | undefined {
  if (!o.stream || o.value.t !== 'dict') return undefined;
  const { names, parms } = filtersOf(o, file);
  return undo(o.buf.subarray(o.stream.from, o.stream.to), names, parms, file, limit);
}

// ---------- text ----------

const PDF_DOC_HIGH = '•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž\ufffd€';

/** A text string: UTF-16 or UTF-8 with a byte order mark, or PDFDocEncoding. */
function textOf(b: Uint8Array): string {
  if (b[0] === 0xfe && b[1] === 0xff) return decodeUtf16(b.subarray(2), false);
  if (b[0] === 0xff && b[1] === 0xfe) return decodeUtf16(b.subarray(2), true);
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder().decode(b.subarray(3));
  let s = '';
  for (const c of b) s += c >= 0x80 && c <= 0xa0 ? PDF_DOC_HIGH[c - 0x80] : String.fromCharCode(c);
  return s;
}

/** A text string as written in a file: `(Author)`, or UTF-16 in hex for other characters. */
function encodeText(s: string): string {
  if (/^[\x20-\x7e]*$/.test(s)) return `(${s.replace(/[\\()]/g, (c) => `\\${c}`)})`;
  let hex = 'FEFF';
  for (let i = 0; i < s.length; i++) hex += s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return `<${hex}>`;
}

const toHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('').toUpperCase();

const baseName = (path: string) => path.replace(/[\\/:]+$/, '').split(/[\\/]/).pop() ?? '';

function countNames(names: string[]): string {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts].map(([n, c]) => (c > 1 ? `${n} (${c})` : n)).join(', ');
}

function dateRange(dates: string[]): string {
  // Dates made of zeros (as some programs write a comment without one) say nothing.
  const sorted = dates.map((d) => d.trim()).filter((d) => d && d !== NO_DATE && !/^(D:)?0000/.test(d)).map(pdfDate).sort();
  if (!sorted.length) return '';
  return sorted[0] === sorted[sorted.length - 1] ? sorted[0] : `${sorted[0]} – ${sorted[sorted.length - 1]}`;
}

/** `p. 1, 3` for things found on pages 1 and 3. */
function pagesLabel(pages: Array<number | undefined>): string | undefined {
  const list = [...new Set(pages.filter((p): p is number => p !== undefined))].sort((a, b) => a - b);
  if (!list.length) return undefined;
  return `p. ${list.slice(0, 6).map((p) => p + 1).join(', ')}${list.length > 6 ? '…' : ''}`;
}

/** A 128-bit identifier made from the content, written in place of the original one. */
function contentId(parts: Uint8Array[]): string {
  return [0x2f6b1a9d, 0x9e3779b9, 0x85ebca6b, 0x6a09e667]
    .map((seed) => {
      let h = seed;
      for (const p of parts) {
        for (let i = 0; i < p.length; i++) {
          h = Math.imul(h ^ p[i], 0x01000193);
          h ^= h >>> 15;
        }
      }
      h ^= h >>> 16;
      h = Math.imul(h, 0x85ebca6b);
      h ^= h >>> 13;
      h = Math.imul(h, 0xc2b2ae35);
      h ^= h >>> 16;
      return (h >>> 0).toString(16).padStart(8, '0');
    })
    .join('')
    .toUpperCase();
}

/** The text shown on a page, as far as it can be read without the fonts (enough to find keys). */
function pageText(data: Uint8Array): string {
  const p = new Parser(data, 0);
  const lines: string[] = [];
  let line = '';
  const flush = () => {
    if (line) lines.push(line);
    line = '';
  };
  while (p.pos < data.length) {
    let v: Value;
    try {
      v = p.value();
    } catch {
      p.pos++;
      continue;
    }
    if (v.t === 'str') line += chars(v.v);
    else if (v.t === 'arr') {
      for (const x of v.items) {
        if (x.t === 'str') line += chars(x.v);
        else if (x.t === 'num' && x.v < -250) line += ' ';
      }
    } else if (v.t === 'kw') {
      if (v.v === 'ID') {
        // Inline image data, up to `EI`.
        const ei = findKeyword(data, 'EI', p.pos);
        p.pos = ei < 0 ? data.length : ei + 2;
      } else if (/^(ET|Td|TD|T\*|Tm|'|")$/.test(v.v)) flush();
    }
  }
  flush();
  return lines.join('\n');
}

// ---------- the document ----------

class Edits {
  splices = new Map<number, Array<{ from: number; to: number; data: Uint8Array }>>();
  /** Values that are gone: what they refer to is no longer used through them. */
  skip = new Set<Value>();
  /** New data of streams. */
  data = new Map<number, Uint8Array>();

  private add(o: Obj, from: number, to: number, text: string | Uint8Array): void {
    const data = typeof text === 'string' ? new TextEncoder().encode(text) : text;
    let list = this.splices.get(o.num);
    if (!list) this.splices.set(o.num, (list = []));
    list.push({ from, to, data });
  }

  drop(o: Obj, e: Entry): void {
    this.add(o, e.from, e.value.to, '');
    this.skip.add(e.value);
  }

  set(o: Obj, v: Value, text: string): void {
    this.add(o, v.from, v.to, text);
    this.skip.add(v);
  }

  insert(o: Obj, d: Dict, text: string): void {
    this.add(o, d.to - 2, d.to - 2, ` ${text} `);
  }

  /**
   * New data for a stream: `raw` with no filter, `same` with the filters it had, or with one filter
   * in place of the ones it had (with its parameters, or none).
   */
  stream(o: Obj, data: Uint8Array, filter: 'raw' | 'same' | { name: string; parms?: string }): void {
    const d = o.value as Dict;
    this.data.set(o.num, data);
    const len = d.entries.filter((e) => e.key === 'Length');
    if (len.length) {
      this.set(o, len[0].value, String(data.length));
      for (const e of len.slice(1)) this.drop(o, e);
    } else this.insert(o, d, `/Length ${data.length}`);
    if (filter === 'same') return;
    for (const e of d.entries) {
      if (e.key === 'DL' || ((e.key === 'Filter' || e.key === 'DecodeParms' || e.key === 'DP') && filter === 'raw')) this.drop(o, e);
    }
    if (filter === 'raw') return;
    const one = (key: string, alias: string) => d.entries.filter((e) => e.key === key || e.key === alias);
    const [f, ...moreF] = one('Filter', 'Filter');
    if (f) this.set(o, f.value, `/${filter.name}`);
    else this.insert(o, d, `/Filter /${filter.name}`);
    for (const e of moreF) this.drop(o, e);
    const [p, ...moreP] = one('DecodeParms', 'DP');
    for (const e of moreP) this.drop(o, e);
    if (p && filter.parms) {
      this.add(o, p.value.from, p.value.to, filter.parms);
      this.skip.add(p.value);
    } else if (p) this.drop(o, p);
    else if (filter.parms) this.insert(o, d, `/DecodeParms ${filter.parms}`);
  }
}

type Editor = (removed: (id: string) => boolean, ed: Edits, ctx: WriteContext) => void;

/** How each dictionary is cleaned, used to compare the content before and after. */
interface Roles {
  /** Keys that cleaning may remove or change, left out of the comparison. */
  ignore: Map<Dict, Set<string>>;
  /** Comments: their author is compared as `Author`. */
  anonymous: Set<Dict>;
  /** Paths compared by their last part, as cleaning leaves them. */
  paths: Set<Value>;
  /** Items cleaning takes out of arrays (Content Credentials, and what points to them): left out. */
  omit: Set<Value>;
}

function addIgnore(roles: Roles, d: Dict, ...keys: string[]): void {
  let set = roles.ignore.get(d);
  if (!set) roles.ignore.set(d, (set = new Set()));
  for (const k of keys) set.add(k);
}

/** Objects reachable from `roots`, without following the values in `skip` (nor entries `skipEntry` names). */
function reachable(file: PdfFile, roots: Value[], skip?: Set<Value>, skipEntry?: (d: Dict, e: Entry) => boolean): Map<number, Obj> {
  const seen = new Map<number, Obj>();
  const stack = [...roots];
  while (stack.length) {
    const v = stack.pop()!;
    if (skip?.has(v)) continue;
    if (v.t === 'ref') {
      if (seen.has(v.num)) continue;
      const o = file.get(v.num);
      if (!o) continue;
      seen.set(v.num, o);
      stack.push(o.value);
    } else if (v.t === 'arr') for (const x of v.items) stack.push(x);
    else if (v.t === 'dict') for (const e of v.entries) if (!skipEntry?.(v, e)) stack.push(e.value);
  }
  return seen;
}

/** Entries cleaning may remove from any dictionary: they are left out when the content is compared. */
const METADATA_KEYS = new Set(['Metadata', 'PieceInfo', 'LastModified']);

function objectSize(o: Obj): number {
  return o.to - o.from;
}

/** The header every cleaned file starts with: the version, and the bytes that say it is binary. */
function header(version: string): Uint8Array {
  return Uint8Array.from([...new TextEncoder().encode(`%PDF-${version}\n`), 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]);
}

function opens(b: Uint8Array): { file: PdfFile; used: Map<number, Obj>; incomplete?: boolean } {
  const walk = (file: PdfFile) => {
    // Encrypted strings and streams cannot be edited without the key.
    if (file.trailers.some((t) => valueOf(t, 'Encrypt'))) throw new ProtectedFileError('encrypted');
    const root = valueOf(file.trailer, 'Root');
    const info = valueOf(file.trailer, 'Info');
    if (root?.t !== 'ref' || !file.dict(root)) throw new CorruptFileError('PDF without a catalog');
    return reachable(file, info ? [root, info] : [root]);
  };
  const file = new PdfFile(b);
  try {
    file.readXref();
    return { file, used: walk(file) };
  } catch (e) {
    if (!(e instanceof BadXref)) throw e;
  }
  const whole = new PdfFile(b);
  whole.reconstruct();
  const used = walk(whole);
  return { file: whole, used, incomplete: cutOff(b, whole, used) };
}

/**
 * Whether a file read without its cross-reference table was cut off: it does not end with
 * `%%EOF`, and objects it refers to are not in it, or the last one it uses has no end. (A file
 * that ends properly but misses objects was damaged when it was written: cleaning leaves it as
 * it is, missing objects included.)
 */
function cutOff(b: Uint8Array, file: PdfFile, used: Map<number, Obj>): boolean {
  const eof = findLastKeyword(b, '%%EOF');
  if (eof >= 0 && b.subarray(eof + 5).every((c) => SPACE[c])) return false;
  let missing = false;
  const visit = (v: Value, depth: number) => {
    if (missing || depth > MAX_DEPTH) return;
    if (v.t === 'ref') missing = !file.get(v.num);
    else if (v.t === 'arr') for (const x of v.items) visit(x, depth + 1);
    else if (v.t === 'dict') for (const e of v.entries) visit(e.value, depth + 1);
  };
  for (const o of used.values()) {
    if (o.open && !o.container && eof < o.from) return true;
    visit(o.value, 0);
    if (missing) return true;
  }
  return false;
}

/** Reads a PDF that Lookr can clean. Encrypted and signed files throw ProtectedFileError. */
export function parsePdfDocument(b: Uint8Array, parsePhoto: PhotoParser): ParsedFile {
  const version = /^%PDF-(\d\.\d)/.exec(chars(b, 0, 16))?.[1] ?? '1.7';
  const { file, used, incomplete } = opens(b);
  const trailer = file.trailer;
  const rootRef = valueOf(trailer, 'Root') as Extract<Value, { t: 'ref' }>;
  const rootObj = file.get(rootRef.num)!;
  const root = rootObj.value as Dict;
  if (valueOf(root, 'Perms')) throw new ProtectedFileError('signed');

  const fields: Field[] = [];
  const warnings = new Set<WarningCode>();
  const editors: Editor[] = [];
  const roles: Roles = { ignore: new Map(), anonymous: new Set(), paths: new Set(), omit: new Set() };
  const add = (f: Omit<Field, 'group' | 'secrets'> & Partial<Pick<Field, 'group' | 'secrets'>>) => {
    const field: Field = { group: 'PDF', secrets: findSecrets(f.value), ...f };
    fields.push(field);
    return field;
  };
  fields.push({ id: 'version', kind: 'technical', group: 'PDF', key: 'PDFVersion', value: version, secrets: [] });

  // ----- pages: where each comment and photo is -----
  const pages: Dict[] = [];
  const pageOf = new Map<Dict | number, number>();
  const walkPages = (v: Value | undefined, depth: number, seen: Set<number>, inherited?: Value) => {
    if (!v || depth > 64 || pages.length >= 100_000) return;
    if (v.t === 'ref') {
      if (seen.has(v.num)) return;
      seen.add(v.num);
    }
    const d = file.dict(v);
    if (!d) return;
    const resources = valueOf(d, 'Resources') ?? inherited;
    const kids = file.resolve(valueOf(d, 'Kids'));
    if (kids?.t === 'arr' && nameOf(file.resolve(valueOf(d, 'Type'))) !== 'Page') {
      for (const k of kids.items) walkPages(k, depth + 1, seen, resources);
      return;
    }
    const index = pages.length;
    pages.push(d);
    pageOf.set(d, index);
    for (const a of listOf(file.resolve(valueOf(d, 'Annots')))) {
      if (a.t === 'ref' && !pageOf.has(a.num)) pageOf.set(a.num, index);
      const ad = file.dict(a);
      if (ad && !pageOf.has(ad)) pageOf.set(ad, index);
    }
    // Pictures drawn on the page, also inside forms (up to a few levels).
    const pictures = (res: Value | undefined, level: number) => {
      const xobjects = file.dict(valueOf(file.dict(res), 'XObject'));
      for (const e of xobjects?.entries ?? []) {
        if (e.value.t !== 'ref' || pageOf.has(e.value.num)) continue;
        pageOf.set(e.value.num, index);
        const x = file.get(e.value.num);
        if (level < 4 && x?.value.t === 'dict' && nameOf(file.resolve(valueOf(x.value, 'Subtype'))) === 'Form') pictures(valueOf(x.value, 'Resources'), level + 1);
      }
    };
    pictures(resources, 0);
  };
  walkPages(valueOf(root, 'Pages'), 0, new Set());
  // Without a page tree, viewers look for pages anywhere in the file; cleaning would drop them as
  // unused, so such a file is only inspected.
  if (!pages.length) throw new CorruptFileError('PDF without pages');
  fields.push({ id: 'pages', kind: 'technical', group: 'PDF', key: 'Pages', value: String(pages.length), secrets: [] });

  // ----- the document information -----
  const infoValue = valueOf(trailer, 'Info');
  const infoObj = infoValue?.t === 'ref' ? file.get(infoValue.num) : null;
  const info = infoObj ? (infoObj.value.t === 'dict' ? infoObj.value : undefined) : infoValue?.t === 'dict' ? infoValue : undefined;
  // Some programs point /Info at a dictionary of the document itself (the page tree, the form):
  // its entries are then compared without the ones cleaning removes.
  const sharedInfo = infoValue?.t === 'ref' && !!info && reachable(file, [rootRef]).has(infoValue.num);
  info?.entries.forEach((e, i) => {
    const v = file.resolve(e.value);
    const id = `info:${i}`;
    // Of the names, only /Trapped is information (and technical); others belong to the document.
    if (v?.t === 'name') {
      if (e.key === 'Trapped') add({ id, kind: 'technical', key: e.key, value: v.v, where: 'Info' });
      return;
    }
    if (v?.t !== 'str') return;
    const text = textOf(v.v).replace(/\u0000+$/, '').trim();
    if (!text) return;
    let kind: Kind = INFO_KIND[e.key] ?? 'other';
    const field = add({ id, kind, key: e.key, value: kind === 'dates' ? pdfDate(text) : text, where: 'Info' });
    if (sharedInfo) addIgnore(roles, info!, e.key);
    if (e.key === 'Creator' || e.key === 'Producer') {
      const tool = detectAiTool(text);
      if (tool) field.ai = { source: 'software', tool };
    } else if (kind === 'description') {
      const gen = detectGenerationText(e.key, text);
      if (gen) {
        field.kind = kind = 'ai-params';
        field.ai = gen;
      }
    }
  });
  // Removed entries leave the dictionary; with none left it goes (see `write`).
  const infoKept = (removed: (id: string) => boolean) => (info?.entries ?? []).filter((_, i) => !removed(`info:${i}`));
  if (infoObj) editors.push((removed, ed) => info!.entries.forEach((e, i) => removed(`info:${i}`) && ed.drop(infoObj, e)));

  // ----- everything else, read from each dictionary of the document -----
  const objectXmp: Array<{ o: Obj; e: Entry; size: number; fields: Field[] }> = [];
  let docXmp = undefined as { o: Obj; meta: Obj; e: Entry; doc?: XmpDoc } | undefined;
  const pieces: Array<{ o: Obj; d: Dict; e: Entry }> = [];
  const lastModified: Array<{ o: Obj; d: Dict; e: Entry }> = [];
  const thumbs: Array<{ o: Obj; e: Entry; page?: number }> = [];
  const annots: Array<{ o: Obj; d: Dict; page?: number }> = [];
  const params: Array<{ o: Obj; d: Dict }> = [];
  const paths: Array<{ o: Obj; v: Extract<Value, { t: 'str' }>; text: string; base: string }> = [];
  const texts: Record<'Comments' | 'Links' | 'Form' | 'Bookmarks', string[]> = { Comments: [], Links: [], Form: [], Bookmarks: [] };
  let signed = false as boolean;
  let attachments = 0;
  const embedded: Array<{ o: Obj; holder?: Obj; params?: Dict }> = [];
  /** Associated files (`/AF`), of the document or of any object, and the comments of each page. */
  const associated: Array<{ o: Obj; d: Dict; e: Entry }> = [];
  const pageAnnots: Array<{ o: Obj; e: Entry }> = [];

  const onDict = (o: Obj, d: Dict) => {
    const type = nameOf(file.resolve(valueOf(d, 'Type')));
    const subtype = nameOf(file.resolve(valueOf(d, 'Subtype')));
    const meta = entryOf(d, 'Metadata');
    if (meta?.value.t === 'ref') {
      const m = file.get(meta.value.num);
      if (m?.stream) {
        if (d === root) docXmp = { o, meta: m, e: meta };
        else objectXmp.push({ o, e: meta, size: m.stream.to - m.stream.from, fields: [] });
      }
    }
    const piece = entryOf(d, 'PieceInfo');
    if (piece) pieces.push({ o, d, e: piece });
    for (const e of d.entries) if (e.key === 'LastModified') lastModified.push({ o, d, e });
    if (type === 'Page') {
      addIgnore(roles, d, 'Thumb');
      const th = entryOf(d, 'Thumb');
      if (th) thumbs.push({ o, e: th, page: pageOf.get(d) });
      for (const e of d.entries) if (e.key === 'Annots') pageAnnots.push({ o, e });
    }
    for (const e of d.entries) if (e.key === 'AF') associated.push({ o, d, e });
    if (subtype && MARKUP.has(subtype) && (type === 'Annot' || entryOf(d, 'Rect'))) {
      annots.push({ o, d, page: pageOf.get(d) ?? (d === o.value ? pageOf.get(o.num) : undefined) });
      addIgnore(roles, d, 'M', 'CreationDate');
      roles.anonymous.add(d);
      const text = file.resolve(valueOf(d, 'Contents'));
      if (text?.t === 'str') texts.Comments.push(textOf(text.v));
    }
    if (type === 'EmbeddedFile' && d === o.value && o.stream) {
      const pv = valueOf(d, 'Params');
      const pd = file.dict(pv);
      const holder = pv?.t === 'ref' ? file.get(pv.num) : o;
      embedded.push({ o, holder: holder ?? undefined, params: pd });
      if (pd) addIgnore(roles, pd, 'CreationDate', 'ModDate');
    }
    const s = nameOf(file.resolve(valueOf(d, 'S')));
    const fileKeys = type === 'Filespec' || entryOf(d, 'EF') ? ['F', 'UF', 'DOS', 'Mac', 'Unix'] : s === 'GoToR' || s === 'Launch' || s === 'GoToE' ? ['F'] : [];
    for (const key of fileKeys) {
      for (const e of d.entries) {
        if (e.key !== key || e.value.t !== 'str') continue;
        roles.paths.add(e.value);
        const text = textOf(e.value.v);
        const base = baseName(text);
        if (LOCAL_PATH.test(text) && base && base !== text) paths.push({ o, v: e.value, text, base });
      }
    }
    if (s === 'JavaScript' || entryOf(d, 'JS')) warnings.add('javascript');
    if (s === 'URI') {
      const uri = file.resolve(valueOf(d, 'URI'));
      if (uri?.t === 'str') texts.Links.push(textOf(uri.v));
    }
    if (entryOf(d, 'FT') || (entryOf(d, 'T') && entryOf(d, 'V') && !subtype)) {
      const v = file.resolve(valueOf(d, 'V'));
      if (v?.t === 'str') texts.Form.push(textOf(v.v));
    }
    if (entryOf(d, 'Title') && entryOf(d, 'Parent') && (entryOf(d, 'Dest') || entryOf(d, 'A') || entryOf(d, 'Next') || entryOf(d, 'Prev') || entryOf(d, 'First'))) {
      const v = file.resolve(valueOf(d, 'Title'));
      if (v?.t === 'str') texts.Bookmarks.push(textOf(v.v));
    }
    // A signature: any change to the file would break it.
    if (entryOf(d, 'ByteRange') && entryOf(d, 'Contents') && (type === 'Sig' || type === 'DocTimeStamp' || entryOf(d, 'Filter'))) signed = true;
    if (o.stream && d === o.value) addIgnore(roles, d, 'Length');
  };
  const visit = (o: Obj, v: Value, depth: number) => {
    if (depth > MAX_DEPTH) return;
    if (v.t === 'dict') {
      onDict(o, v);
      for (const e of v.entries) visit(o, e.value, depth + 1);
    } else if (v.t === 'arr') for (const x of v.items) visit(o, x, depth + 1);
  };
  const ordered = [...used.values()].sort((x, y) => x.num - y.num);
  for (const o of ordered) if (o !== infoObj) visit(o, o.value, 0);
  if (signed) throw new ProtectedFileError('signed');

  // ----- Content Credentials (C2PA) -----
  // The manifest store is an embedded file whose file specification says /AFRelationship
  // /C2PA_Manifest (and /Subtype /application#2Fc2pa). The catalog lists it in /AF, and also in the
  // EmbeddedFiles name tree or in a FileAttachment annotation; objects can have their own (C2PA,
  // appendix A.4). Removing them takes it out of every one of those places.
  const isC2paSpec = (d: Dict | undefined): boolean => {
    if (!d) return false;
    if (nameOf(file.resolve(valueOf(d, 'AFRelationship'))) === 'C2PA_Manifest') return true;
    if (nameOf(file.resolve(valueOf(d, 'Subtype'))) === 'application/c2pa') return true;
    return (file.dict(valueOf(d, 'EF'))?.entries ?? []).some((e) => {
      const s = e.value.t === 'ref' ? file.get(e.value.num) : undefined;
      return !!s?.stream && s.value.t === 'dict' && nameOf(file.resolve(valueOf(s.value, 'Subtype'))) === 'application/c2pa';
    });
  };
  /** The object an array or dictionary is written in: its own, when it is a reference, or `o`. */
  const holderOf = (v: Value, o: Obj): { o: Obj; v: Value } | undefined => {
    if (v.t !== 'ref') return { o, v };
    const h = file.get(v.num);
    return h ? { o: h, v: h.value } : undefined;
  };
  const specs = new Set<Dict>();
  const manifests: Obj[] = [];
  const noteSpec = (v: Value): boolean => {
    const d = file.dict(v);
    if (!d || !isC2paSpec(d)) return false;
    if (!specs.has(d)) {
      specs.add(d);
      for (const e of file.dict(valueOf(d, 'EF'))?.entries ?? []) {
        const s = e.value.t === 'ref' ? file.get(e.value.num) : undefined;
        if (s?.stream && !manifests.includes(s)) manifests.push(s);
      }
    }
    return true;
  };
  /** Items to take out of an array, and `/AF` entries that had nothing else. */
  const cuts: Array<{ o: Obj; v: Value }> = [];
  const afDrops: Array<{ o: Obj; e: Entry }> = [];
  const cut = (o: Obj, ...items: Value[]) => {
    for (const v of items) {
      cuts.push({ o, v });
      roles.omit.add(v);
    }
  };
  for (const { o, d, e } of associated) {
    const h = holderOf(e.value, o);
    if (h?.v.t !== 'arr') continue;
    const hits = h.v.items.filter((x) => noteSpec(x));
    if (!hits.length) continue;
    // An empty /AF is not allowed: it goes whole.
    if (hits.length === h.v.items.length) {
      afDrops.push({ o, e });
      addIgnore(roles, d, 'AF');
    } else cut(h.o, ...hits);
  }
  /** `/Limits` of name tree nodes written again without Content Credentials, and an EmbeddedFiles left with nothing. */
  const limits: Array<{ o: Obj; v: Value; text: string }> = [];
  let treeDrop: { o: Obj; e: Entry } | undefined;
  /**
   * Takes the Content Credentials out of a node of the EmbeddedFiles name tree, and nodes they leave
   * empty out of their parent. Returns the least and greatest names left (none: empty), and whether
   * anything was taken out; undefined for a node it cannot read, which stays as it is.
   */
  type Keys = { first?: Extract<Value, { t: 'str' }>; last?: Extract<Value, { t: 'str' }>; known: boolean; cut: boolean };
  const walkNames = (v: Value | undefined, o: Obj, depth: number, seen: Set<number>): Keys | undefined => {
    if (!v || depth > 32) return undefined;
    if (v.t === 'ref') {
      if (seen.has(v.num)) return undefined;
      seen.add(v.num);
    }
    const node = holderOf(v, o);
    if (node?.v.t !== 'dict') return undefined;
    const out: Keys = { known: true, cut: false };
    const note = (key: Value | undefined) => {
      const s = file.resolve(key);
      if (s?.t !== 'str') out.known = false;
      else {
        out.first ??= s;
        out.last = s;
      }
    };
    const kids = valueOf(node.v, 'Kids');
    const hk = kids && holderOf(kids, node.o);
    if (hk?.v.t === 'arr') {
      for (const k of hk.v.items) {
        const r = walkNames(k, hk.o, depth + 1, seen);
        if (!r) out.known = false;
        else if (r.cut && !r.first && r.known) {
          cut(hk.o, k);
          out.cut = true;
        } else {
          out.cut ||= r.cut;
          out.known &&= r.known;
          if (r.first) note(r.first);
          if (r.last) note(r.last);
        }
      }
    }
    const list = valueOf(node.v, 'Names');
    const h = list && holderOf(list, node.o);
    if (h?.v.t === 'arr') {
      for (let i = 0; i + 1 < h.v.items.length; i += 2) {
        if (noteSpec(h.v.items[i + 1])) {
          cut(h.o, h.v.items[i], h.v.items[i + 1]);
          out.cut = true;
        } else note(h.v.items[i]);
      }
    }
    // The least and greatest names of the node, without those of Content Credentials.
    const lim = out.cut && out.known && out.first ? valueOf(node.v, 'Limits') : undefined;
    const hl = lim && holderOf(lim, node.o);
    if (hl && out.first && out.last) {
      limits.push({ o: hl.o, v: hl.v, text: `[<${toHex(out.first.v)}> <${toHex(out.last.v)}>]` });
      addIgnore(roles, node.v, 'Limits');
    }
    return out;
  };
  const names = valueOf(root, 'Names');
  const namesNode = names && holderOf(names, rootObj);
  const tree = namesNode?.v.t === 'dict' ? entryOf(namesNode.v, 'EmbeddedFiles') : undefined;
  if (namesNode?.v.t === 'dict' && tree) {
    const r = walkNames(tree.value, namesNode.o, 0, new Set());
    // Nothing else was attached: the tree goes, and /Names with it if it had nothing else.
    const namesEntry = entryOf(root, 'Names');
    if (r?.cut && r.known && !r.first) {
      if (namesEntry && namesNode.v.entries.every((e) => e.key === 'EmbeddedFiles')) {
        treeDrop = { o: rootObj, e: namesEntry };
        addIgnore(roles, root, 'Names');
      } else {
        treeDrop = { o: namesNode.o, e: tree };
        addIgnore(roles, namesNode.v, 'EmbeddedFiles');
      }
    }
  }
  const c2paAnnots = new Set<Dict>();
  for (const { o, e } of pageAnnots) {
    const h = holderOf(e.value, o);
    if (h?.v.t !== 'arr') continue;
    for (const x of h.v.items) {
      const ad = file.dict(x);
      const fs = ad && nameOf(file.resolve(valueOf(ad, 'Subtype'))) === 'FileAttachment' ? valueOf(ad, 'FS') : undefined;
      if (!fs || !noteSpec(fs)) continue;
      cut(h.o, x);
      c2paAnnots.add(ad!);
    }
  }
  // Content Credentials are not an attachment of the person who made the file, nor a comment.
  const c2paStreams = new Set(manifests.map((s) => s.num));
  for (const x of embedded) {
    if (c2paStreams.has(x.o.num)) continue;
    attachments++;
    if (x.params && x.holder) params.push({ o: x.holder, d: x.params });
  }
  for (let i = annots.length - 1; i >= 0; i--) if (c2paAnnots.has(annots[i].d)) annots.splice(i, 1);
  let c2pa: C2paDetails | undefined;
  if (specs.size) {
    const stores = manifests.map((s) => decodeStream(s, file)).filter((x): x is Uint8Array => !!x);
    c2pa = summarizeC2pa(stores);
    fields.push(c2paField('c2pa', c2pa, 'AF'));
    editors.push((removed, ed) => {
      if (!removed('c2pa')) return;
      for (const x of afDrops) ed.drop(x.o, x.e);
      for (const x of cuts) ed.set(x.o, x.v, '');
      for (const x of limits) ed.set(x.o, x.v, x.text);
      if (treeDrop) ed.drop(treeDrop.o, treeDrop.e);
    });
  }

  // ----- XMP of the document -----
  if (docXmp) {
    const data = decodeStream(docXmp.meta, file);
    const doc = data ? parseXmp(data, 'xmp') : undefined;
    const x = docXmp;
    if (doc?.rdf) {
      x.doc = doc;
      for (const f of xmpFields(doc)) {
        const p = doc.props.find((q) => q.id === f.id);
        if (p && (STANDARD_NS.has(p.ns) || (p.ns === NS.dc && p.local === 'format') || (p.ns === NS.pdf && (p.local === 'Trapped' || p.local === 'PDFVersion')))) f.kind = 'technical';
        fields.push(f);
      }
      editors.push((removed, ed, ctx) => {
        const out = rewriteXmp(doc, removed, ctx.aiLabel);
        if (out === null) ed.drop(x.o, x.e);
        else if (out) ed.stream(x.meta, out, 'raw');
      });
    } else {
      add({ id: 'xmp:raw', kind: 'other', group: 'XMP', key: 'XMP', value: '', size: docXmp.meta.stream!.to - docXmp.meta.stream!.from });
      warnings.add('damaged-metadata');
      editors.push((removed, ed) => removed('xmp:raw') && ed.drop(x.o, x.e));
    }
  }

  // ----- XMP of pages, pictures and fonts -----
  if (objectXmp.length) {
    const parts: Field[] = [];
    let size = 0;
    objectXmp.forEach((x, i) => {
      size += x.size;
      const m = file.get((x.e.value as { num: number }).num)!;
      const data = decodeStream(m, file);
      const doc = data ? parseXmp(data, `oxmp${i}`) : undefined;
      if (doc?.rdf) parts.push(...xmpFields(doc).filter((f) => f.value.trim()));
    });
    const seen = new Set<string>();
    const unique = parts.filter((f) => !seen.has(`${f.key}\0${f.value}`) && !!seen.add(`${f.key}\0${f.value}`));
    fields.push(compositeField('objxmp', 'XMP', 'ObjectXMP', '', unique.length ? unique : [{ id: '', kind: 'other', group: 'XMP', key: 'XMP', value: '', secrets: [] }], size));
    editors.push((removed, ed) => {
      if (removed('objxmp')) for (const x of objectXmp) ed.drop(x.o, x.e);
    });
  }

  // ----- private data of the program that made it (Illustrator keeps a whole copy of its file here) -----
  const sizeOf = (values: Value[]) => {
    let n = 0;
    for (const o of reachable(file, values).values()) n += objectSize(o);
    return n;
  };
  if (pieces.length) {
    const apps = new Set<string>();
    for (const p of pieces) for (const e of file.dict(p.e.value)?.entries ?? []) apps.add(e.key);
    add({ id: 'pieceinfo', kind: 'hidden', key: 'PieceInfo', value: [...apps].join(', '), size: sizeOf(pieces.map((p) => p.e.value)) || undefined });
    editors.push((removed, ed) => {
      if (!removed('pieceinfo')) return;
      for (const p of pieces) {
        ed.drop(p.o, p.e);
        // The date that goes with it says when that data was saved.
        for (const e of p.d.entries) if (e.key === 'LastModified') ed.drop(p.o, e);
      }
    });
  }
  const dated = lastModified.filter((x) => {
    const v = file.resolve(x.e.value);
    return v?.t === 'str' && textOf(v.v).trim() !== NO_DATE;
  });
  if (dated.length) {
    const dates = dated.map((x) => textOf((file.resolve(x.e.value) as { v: Uint8Array }).v));
    add({ id: 'lastmodified', kind: 'dates', key: 'LastModified', value: dateRange(dates) });
    editors.push((removed, ed) => {
      if (!removed('lastmodified')) return;
      for (const x of dated) {
        const withPiece = !!entryOf(x.d, 'PieceInfo') || !!entryOf(x.d, 'Private');
        if (withPiece && removed('pieceinfo') && entryOf(x.d, 'PieceInfo')) continue;
        // Data of a program must keep a date: a neutral one.
        if (withPiece) ed.set(x.o, x.e.value, `(${NO_DATE})`);
        else ed.drop(x.o, x.e);
      }
    });
  }

  // ----- thumbnails of the pages -----
  if (thumbs.length) {
    add({ id: 'thumbs', kind: 'thumbnail', key: 'Thumbnail', value: '', where: pagesLabel(thumbs.map((x) => x.page)), size: sizeOf(thumbs.map((x) => x.e.value)) || undefined });
    editors.push((removed, ed) => {
      if (removed('thumbs')) for (const x of thumbs) ed.drop(x.o, x.e);
    });
  }

  // ----- who wrote each comment, and when -----
  const authors: Array<{ o: Obj; v: Value; name: string; page?: number }> = [];
  const commentDates: Array<{ o: Obj; e: Entry; date: string; page?: number }> = [];
  for (const a of annots) {
    for (const e of a.d.entries) {
      const v = file.resolve(e.value);
      if (e.key === 'T' && v?.t === 'str') {
        const name = textOf(v.v).trim();
        if (name && name !== ANON) authors.push({ o: a.o, v: e.value, name, page: a.page });
      }
      if ((e.key === 'M' || e.key === 'CreationDate') && v?.t === 'str') commentDates.push({ o: a.o, e, date: textOf(v.v), page: a.page });
    }
  }
  if (authors.length) {
    add({ id: 'comment-authors', kind: 'author', key: 'CommentAuthors', value: countNames(authors.map((x) => x.name)), where: pagesLabel(authors.map((x) => x.page)) });
    editors.push((removed, ed) => {
      if (removed('comment-authors')) for (const x of authors) ed.set(x.o, x.v, encodeText(ANON));
    });
  }
  const commentRange = dateRange(commentDates.map((x) => x.date));
  if (commentRange) {
    add({ id: 'comment-dates', kind: 'dates', key: 'CommentDates', value: commentRange, where: pagesLabel(commentDates.map((x) => x.page)) });
    editors.push((removed, ed) => {
      if (removed('comment-dates')) for (const x of commentDates) ed.drop(x.o, x.e);
    });
  }

  // ----- attached files: they stay, without the dates of the computer they came from -----
  const attachmentDates: Array<{ o: Obj; e: Entry; date: string }> = [];
  for (const p of params) {
    for (const e of p.d.entries) {
      const v = file.resolve(e.value);
      if ((e.key === 'CreationDate' || e.key === 'ModDate') && v?.t === 'str') attachmentDates.push({ o: p.o, e, date: textOf(v.v) });
    }
  }
  const attachmentRange = dateRange(attachmentDates.map((x) => x.date));
  if (attachmentRange) {
    add({ id: 'attachment-dates', kind: 'dates', key: 'AttachmentDates', value: attachmentRange });
    editors.push((removed, ed) => {
      if (removed('attachment-dates')) for (const x of attachmentDates) ed.drop(x.o, x.e);
    });
  }
  if (attachments) warnings.add('attachments');
  if (paths.length) {
    add({ id: 'file-paths', kind: 'other', key: 'FilePaths', value: [...new Set(paths.map((x) => x.text))].join(', ') });
    // Only the name of the file stays: a link still works with the file next to this one.
    editors.push((removed, ed) => {
      if (removed('file-paths')) for (const x of paths) ed.set(x.o, x.v, encodeText(x.base));
    });
  }

  // ----- photos inside: their EXIF and XMP (GPS included) -----
  const photos = new Map<number, { o: Obj; parsed: ParsedFile; prefix: string; filter: 'same' | { name: string; parms?: string } }>();
  let location: { lat: number; lon: number } | undefined;
  let photoN = 0;
  for (const o of ordered) {
    if (!o.stream || o.value.t !== 'dict' || nameOf(file.resolve(valueOf(o.value, 'Subtype'))) !== 'Image') continue;
    // A JPEG photo: the DCT filter alone, or after ASCII85, ASCIIHex or Flate.
    const { names, parms } = filtersOf(o, file);
    if (!names.length || !DCT.has(names[names.length - 1]) || !names.slice(0, -1).every((n) => DECODED.has(n))) continue;
    const wrapped = names.length > 1;
    const raw = wrapped ? undo(b.subarray(o.stream.from, o.stream.to), names.slice(0, -1), parms, file, STREAM_LIMIT) : b.subarray(o.stream.from, o.stream.to);
    if (!raw || raw[0] !== 0xff || raw[1] !== 0xd8) continue;
    let parsed: ParsedFile | undefined;
    try {
      parsed = parsePhoto(raw);
    } catch {
      parsed = undefined;
    }
    if (!parsed || parsed.incomplete || parsed.format !== 'jpeg') continue;
    const prefix = `img${o.num}#`;
    // Written again with the DCT filter alone: the filters before it only wrapped the same bytes.
    const dctParms = file.resolve(parms[names.length - 1]);
    const filter = wrapped ? { name: 'DCTDecode', parms: dctParms?.t === 'dict' ? inline(dctParms, file) : undefined } : ('same' as const);
    // The photo's own content is compared, whatever filters wrap it.
    addIgnore(roles, o.value as Dict, 'Filter', 'DecodeParms', 'DP', 'DL');
    photos.set(o.num, { o, parsed, prefix, filter });
    if (!parsed.fields.some((f) => f.kind !== 'technical')) continue;
    photoN++;
    const page = pageOf.get(o.num);
    const label = page === undefined ? `img ${photoN}` : `p. ${page + 1} · img ${photoN}`;
    location ??= parsed.location;
    for (const f of parsed.fields) fields.push({ ...f, id: prefix + f.id, where: f.where && f.where !== f.group ? `${label} · ${f.where}` : label });
  }
  editors.push((removed, ed) => {
    for (const { o, parsed, prefix, filter } of photos.values()) {
      if (!parsed.fields.some((f) => removed(prefix + f.id))) continue;
      const decisions = new Map(parsed.fields.map((f) => [f.id, removed(prefix + f.id) ? ('remove' as const) : ('keep' as const)]));
      const out = parsed.write({ decisions, notes: new Set() });
      if (out instanceof Uint8Array) ed.stream(o, out, filter);
    }
  });

  // ----- what the current version does not use: earlier versions, deleted objects -----
  const linearized = new Set<number>();
  const firstObj = /\d+\s+\d+\s+obj/.exec(chars(b, 0, Math.min(b.length, 2048)));
  if (firstObj) {
    try {
      const o = readObject(b, firstObj.index, (v) => (v?.t === 'num' ? v.v : undefined));
      const h = o.value.t === 'dict' && valueOf(o.value, 'Linearized') ? listOf(valueOf(o.value, 'H')).map(intOf) : undefined;
      if (h) {
        linearized.add(o.from);
        if (h[0] !== undefined) linearized.add(h[0]);
      }
    } catch {
      /* not linearized */
    }
  }
  const usedAt = new Set<number>();
  for (const o of used.values()) if (o.container === undefined) usedAt.add(o.from);
  const unused: Array<{ from: number; to: number }> = [];
  let unusedSize = 0;
  const oldInfo: string[] = [];
  const oldKinds = new Set<Kind>();
  const noteOld = (v: Value) => {
    if (v.t !== 'dict') return;
    // Content Credentials an earlier save attached: removing them removes these too.
    if (nameOf(valueOf(v, 'AFRelationship')) === 'C2PA_Manifest' || nameOf(valueOf(v, 'Subtype')) === 'application/c2pa') {
      oldInfo.push('Content Credentials');
      oldKinds.add('c2pa');
      return;
    }
    if (valueOf(v, 'Type') || valueOf(v, 'Subtype') || valueOf(v, 'Parent')) return;
    for (const e of v.entries) {
      const kind = INFO_KIND[e.key];
      if (!kind || kind === 'technical' || e.value.t !== 'str') continue;
      const text = textOf(e.value.v).trim();
      if (!text) continue;
      oldInfo.push(`${e.key}: ${kind === 'dates' ? pdfDate(text) : text}`);
      oldKinds.add(kind);
    }
  };
  const known = new Map<number, number>();
  for (const o of used.values()) if (o.container === undefined) known.set(o.from, o.to);
  for (const { num, at, obj: o } of scanObjects(b, (v) => file.lengthOf(v), known)) {
    if (usedAt.has(at) || linearized.has(at)) continue;
    const type = o.value.t === 'dict' ? nameOf(valueOf(o.value, 'Type')) : undefined;
    if (type === 'XRef') continue;
    if (type === 'ObjStm') {
      // An object stream holds objects in use and maybe older ones: only the older ones count.
      const st = readObjectStream(o, file);
      const current = file.entries.get(num);
      const isCurrent = current?.type === 1 && current.a === at;
      let old = 0;
      for (const [n, off] of st?.offsets ?? []) {
        if (isCurrent && used.get(n)?.container === num) continue;
        try {
          const v = new Parser(st!.buf, st!.first + off).value();
          old += v.to - v.from;
          noteOld(v);
        } catch {
          /* damaged */
        }
      }
      if (old) {
        unusedSize += old;
        unused.push({ from: o.from, to: o.to });
      }
      continue;
    }
    unused.push({ from: o.from, to: o.to });
    unusedSize += o.to - o.from;
    noteOld(o.value);
  }
  if (unusedSize > 0) {
    const versions = file.scanned ? 0 : file.sections - 1 - (linearized.size ? 1 : 0);
    const value = [...new Set(oldInfo)].join('; ');
    add({
      id: 'unused',
      kind: 'hidden',
      key: versions > 0 ? 'PreviousVersions' : 'UnusedData',
      value,
      size: unusedSize,
      contains: oldKinds.size ? [...oldKinds] : undefined,
    });
  }

  // ----- data after the end -----
  const eof = findLastKeyword(b, '%%EOF');
  let end = eof >= 0 ? eof + 5 : b.length;
  while (end < b.length && SPACE[b[end]]) end++;
  const trailing = end < b.length ? end : undefined;
  if (trailing !== undefined) {
    add({ id: 'trailing', kind: 'hidden', key: 'TrailingData', value: 'data', size: b.length - trailing });
    warnings.add('hidden-data');
  }

  // ----- the identifier of the file -----
  const idValue = file.resolve(valueOf(trailer, 'ID'));
  const ids = idValue?.t === 'arr' ? idValue.items.map((x) => file.resolve(x)).filter((x): x is Extract<Value, { t: 'str' }> => x?.t === 'str') : [];

  // ----- what cleaning compares: every object of the document, as cleaning leaves it -----
  let essenceCache: Uint8Array[] | undefined;
  const essence = (): Uint8Array[] => {
    if (essenceCache) return essenceCache;
    const ignored = (d: Dict, e: Entry) => METADATA_KEYS.has(e.key) || !!roles.ignore.get(d)?.has(e.key);
    const content = reachable(file, [rootRef], roles.omit, ignored);
    const enc = new TextEncoder();
    const out: Uint8Array[] = [];
    const canon = (v: Value, depth: number): string => {
      if (depth > MAX_DEPTH) return '';
      switch (v.t) {
        case 'num':
          return String(v.v);
        case 'name':
          return `/${v.v}`;
        case 'str':
          return roles.paths.has(v) ? `(${baseName(textOf(v.v))})` : `<${toHex(v.v)}>`;
        case 'ref':
          return `${v.num} ${v.gen} R`;
        case 'arr':
          return `[${v.items
            .filter((x) => !roles.omit.has(x))
            .map((x) => canon(x, depth + 1))
            .join(' ')}]`;
        case 'dict': {
          const ignore = roles.ignore.get(v);
          const anon = roles.anonymous.has(v);
          const parts: string[] = [];
          for (const e of v.entries) {
            if (METADATA_KEYS.has(e.key) || ignore?.has(e.key)) continue;
            parts.push(`/${e.key} ${anon && e.key === 'T' ? `(${ANON})` : canon(e.value, depth + 1)}`);
          }
          return `<<${parts.join(' ')}>>`;
        }
        default:
          return v.v;
      }
    };
    for (const o of [...content.values()].sort((x, y) => x.num - y.num)) {
      let data = '';
      if (o.stream) {
        const photo = photos.get(o.num);
        const bytes = photo ? photo.parsed.essence() : [b.subarray(o.stream.from, o.stream.to)];
        let crc = 0;
        let length = 0;
        for (const x of bytes) {
          crc = crc32(x, crc);
          length += x.length;
        }
        data = ` stream ${length} ${crc}`;
      }
      out.push(enc.encode(`${o.num} ${canon(o.value, 0)}${data}`));
    }
    return (essenceCache = out);
  };
  // An identifier Lookr wrote says nothing about where the file came from: it is not shown.
  const ownId = ids.length === 2 && toHex(ids[0].v) === toHex(ids[1].v) && ids[0].v.length === 16 && toHex(ids[0].v) === contentId(essence());
  if (ids.length && !ownId) add({ id: 'file-id', kind: 'software', key: 'FileID', value: toHex(ids[0].v) });

  // ----- keys and paths in the content: comments, links, forms, bookmarks, and the text of the pages -----
  const content: ContentFinding[] = [];
  for (const [where, list] of Object.entries(texts)) {
    const secrets = findSecrets(list.join('\n')).filter((s) => s.severity !== 'low');
    if (secrets.length) content.push({ where, secrets });
  }
  let budget = TEXT_BUDGET;
  const pageTexts: string[] = [];
  for (const page of pages) {
    // `Contents` is one stream, or an array of them (written in place or as an object of its own).
    const value = valueOf(page, 'Contents');
    const target = value?.t === 'ref' ? file.get(value.num) : undefined;
    const list = target?.stream ? [value!] : listOf(file.resolve(value));
    for (const c of list) {
      if (budget <= 0 || c.t !== 'ref') continue;
      const o = file.get(c.num);
      if (!o?.stream) continue;
      const data = decodeStream(o, file, Math.min(budget, TEXT_STREAM_LIMIT));
      if (!data) continue;
      budget -= data.length;
      pageTexts.push(pageText(data));
    }
  }
  const textSecrets = findSecrets(pageTexts.join('\n')).filter((s) => s.severity !== 'low');
  if (textSecrets.length) content.push({ where: 'text', secrets: textSecrets });
  for (const { parsed } of photos.values()) content.push(...(parsed.content ?? []));

  // ----- writing -----
  const write = (ctx: WriteContext): Patched => {
    const removed = removedFn(ctx);
    const ed = new Edits();
    for (const e of editors) e(removed, ed, ctx);
    // The AI label, in an XMP of its own when the document has none (damaged XMP is not replaced).
    let labelObj: { num: number; data: Uint8Array } | undefined;
    if (ctx.aiLabel && !docXmp) {
      // A number no object of the file has, nor had in an earlier version.
      let last = (intOf(valueOf(file.trailer, 'Size')) ?? 1) - 1;
      for (const n of file.entries.keys()) last = Math.max(last, n);
      for (const n of used.keys()) last = Math.max(last, n);
      labelObj = { num: last + 1, data: labelXmp(ctx.aiLabel) };
      // A /Metadata that leads to no stream is replaced.
      const old = entryOf(root, 'Metadata');
      if (old) ed.set(rootObj, old.value, `${labelObj.num} 0 R`);
      else ed.insert(rootObj, root, `/Metadata ${labelObj.num} 0 R`);
    } else if (ctx.aiLabel && !docXmp?.doc) ctx.notes.add('ai-label-unsupported');
    const kept = infoKept(removed);
    const roots: Value[] = [rootRef];
    if (infoValue?.t === 'ref' && kept.length) roots.push(infoValue);
    if (infoValue?.t === 'dict') roots.push(...kept.map((e) => e.value));
    const keep = reachable(file, roots, ed.skip);
    // Content Credentials still used from somewhere else (a structure tree pointing at the annotation)
    // keep their place, but not their content.
    if (removed('c2pa')) for (const s of manifests) if (keep.has(s.num)) ed.stream(s, new Uint8Array(0), 'raw');

    const parts: OutputPart[] = [];
    let size = 0;
    const put = (p: OutputPart) => {
      const n = p instanceof Uint8Array ? p.length : p.to - p.from;
      if (n <= 0) return;
      parts.push(p);
      size += n;
    };
    const enc = new TextEncoder();
    const NL = enc.encode('\n');
    put(header(version));
    if (!removed('unused')) {
      for (const u of unused) {
        put(u);
        put(NL);
      }
    }
    const offsets = new Map<number, { at: number; gen: number }>();
    const objects = [...keep.values()];
    const inFile = objects.filter((o) => o.container === undefined).sort((x, y) => x.from - y.from);
    const packed = objects.filter((o) => o.container !== undefined).sort((x, y) => x.num - y.num);
    /** An object as cleaning leaves it, without its `N G obj` (in place for objects of the file). */
    const bodyOf = (o: Obj): OutputPart[] => {
      const splices = (ed.splices.get(o.num) ?? []).sort((x, y) => x.from - y.from || x.to - y.to);
      const data = ed.data.get(o.num);
      const end = data && o.stream ? o.value.to : o.to;
      const pieces: OutputPart[] = [];
      let at = o.from;
      let last = -1;
      for (const s of splices) {
        // A change inside a part that goes anyway (a date inside private data that is removed).
        if (s.from < last) continue;
        if (s.from > at) pieces.push(o.container === undefined ? { from: at, to: s.from } : o.buf.slice(at, s.from));
        pieces.push(s.data);
        at = Math.max(at, s.to);
        last = s.to;
      }
      if (end > at) pieces.push(o.container === undefined ? { from: at, to: end } : o.buf.slice(at, end));
      return pieces;
    };
    for (const o of inFile) {
      offsets.set(o.num, { at: size, gen: o.gen });
      for (const p of bodyOf(o)) put(p);
      const data = ed.data.get(o.num);
      if (data && o.stream) {
        put(enc.encode('\nstream\n'));
        put(data);
        put(enc.encode('\nendstream\nendobj'));
      } else if (o.open) put(enc.encode('\nendobj'));
      put(NL);
    }
    if (labelObj) {
      offsets.set(labelObj.num, { at: size, gen: 0 });
      put(enc.encode(`${labelObj.num} 0 obj\n<< /Type /Metadata /Subtype /XML /Length ${labelObj.data.length} >>\nstream\n`));
      put(labelObj.data);
      put(enc.encode('\nendstream\nendobj\n'));
    }

    // What the trailer says: the catalog, the information left, and the identifier.
    let t = `/Root ${rootRef.num} ${rootRef.gen} R`;
    if (infoValue?.t === 'ref' && kept.length) t += ` /Info ${infoValue.num} ${infoValue.gen} R`;
    if (infoValue?.t === 'dict' && kept.length) t += ` /Info << ${kept.map((e) => chars(b, e.from, e.value.to)).join(' ')} >>`;
    if (ids.length) {
      if (removed('file-id')) {
        const id = contentId(essence());
        t += ` /ID [<${id}><${id}>]`;
      } else t += ` /ID [${ids.map((x) => `<${toHex(x.v)}>`).join('')}]`;
    }

    let count = labelObj ? labelObj.num + 1 : 1;
    for (const o of objects) count = Math.max(count, o.num + 1);
    if (!packed.length) {
      const xrefAt = size;
      const xref = new Uint8Array(20 * count);
      const entry = (n: number, a: number, g: number, type: string) => {
        const line = `${String(a).padStart(10, '0')} ${String(g).padStart(5, '0')} ${type} \n`;
        for (let i = 0; i < 20; i++) xref[n * 20 + i] = line.charCodeAt(i);
      };
      // Free numbers make a list: 0 → the first free one → … → 0.
      let nextFree = 0;
      for (let n = count - 1; n >= 0; n--) {
        const o = offsets.get(n);
        if (o && n !== 0) entry(n, o.at, o.gen, 'n');
        else {
          entry(n, nextFree, n === 0 ? 65535 : 0, 'f');
          nextFree = n;
        }
      }
      put(enc.encode(`xref\n0 ${count}\n`));
      put(xref);
      put(enc.encode(`trailer\n<< /Size ${count} ${t} >>\nstartxref\n${xrefAt}\n%%EOF\n`));
    } else {
      // Objects the original kept compressed in object streams go back into new ones, and the
      // cross-reference table is a stream too (the only kind that can point inside them).
      const inside = new Map<number, { stm: number; index: number }>();
      for (let i = 0; i < packed.length; i += OBJECTS_PER_STREAM) {
        const group = packed.slice(i, i + OBJECTS_PER_STREAM);
        const num = count++;
        const head: string[] = [];
        const bodies: Uint8Array[] = [];
        let off = 0;
        group.forEach((o, index) => {
          const body = concat(bodyOf(o) as Uint8Array[]);
          head.push(`${o.num} ${off}`);
          bodies.push(body, NL);
          off += body.length + 1;
          inside.set(o.num, { stm: num, index });
        });
        const first = enc.encode(`${head.join(' ')}\n`);
        const data = zlibSync(concat([first, ...bodies]), { level: 6 });
        offsets.set(num, { at: size, gen: 0 });
        put(enc.encode(`${num} 0 obj\n<< /Type /ObjStm /N ${group.length} /First ${first.length} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`));
        put(data);
        put(enc.encode('\nendstream\nendobj\n'));
      }
      const xrefNum = count++;
      const xrefAt = size;
      offsets.set(xrefNum, { at: xrefAt, gen: 0 });
      let width = 1;
      while (Math.max(xrefAt, count) >= 2 ** (8 * width)) width++;
      const row = 1 + width + 2;
      const table = new Uint8Array(row * count);
      const entry = (n: number, type: number, f2: number, f3: number) => {
        const at = n * row;
        table[at] = type;
        for (let k = 0; k < width; k++) table[at + width - k] = Math.floor(f2 / 2 ** (8 * k)) & 0xff;
        table[at + width + 1] = (f3 >> 8) & 0xff;
        table[at + width + 2] = f3 & 0xff;
      };
      let nextFree = 0;
      for (let n = count - 1; n >= 0; n--) {
        const o = offsets.get(n);
        const p = inside.get(n);
        if (n !== 0 && o) entry(n, 1, o.at, o.gen);
        else if (n !== 0 && p) entry(n, 2, p.stm, p.index);
        else {
          entry(n, 0, nextFree, n === 0 ? 65535 : 0);
          nextFree = n;
        }
      }
      const data = zlibSync(table, { level: 6 });
      put(enc.encode(`${xrefNum} 0 obj\n<< /Type /XRef /Size ${count} /W [1 ${width} 2] /Index [0 ${count}] ${t} /Filter /FlateDecode /Length ${data.length} >>\nstream\n`));
      put(data);
      put(enc.encode(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`));
    }
    if (trailing !== undefined && !removed('trailing')) put({ from: trailing, to: b.length });
    return { parts, size };
  };

  return {
    format: 'pdf',
    media: 'document',
    mime: 'application/pdf',
    ext: 'pdf',
    label: 'PDF',
    fields,
    warnings: [...warnings],
    location,
    orientation: 1,
    content,
    c2pa,
    write,
    essence,
    incomplete,
  };
}
