// Older Office files (doc, xls, ppt), Outlook messages (msg) and installers (msi) are "compound files":
// a small file system inside the file. Only the streams with document properties are read.

import { decodeLatin1, decodeUtf16, u16le, u32le } from './bytes';

export interface OleFile {
  /** Names of the streams in the root storage. */
  names: string[];
  rootClsid: string;
  read(name: string, limit?: number): Uint8Array | undefined;
}

const FREE = 0xffffffff;
const END = 0xfffffffe;

export function openOle(b: Uint8Array): OleFile | undefined {
  if (b.length < 512 || u32le(b, 0) !== 0xe011cfd0 || u32le(b, 4) !== 0xe11ab1a1) return undefined;
  const shift = u16le(b, 30);
  if (shift !== 9 && shift !== 12) return undefined;
  const size = 1 << shift;
  const sector = (n: number) => 512 + n * size;
  // A file cannot have more FAT sectors than sectors: damaged counts are cut there.
  const maxSectors = Math.ceil(b.length / size);
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) {
    const s = u32le(b, 76 + i * 4);
    if (s !== FREE && s !== END) fatSectors.push(s);
  }
  // More FAT sectors are listed in a chain of DIFAT sectors.
  let difat = u32le(b, 68);
  for (let guard = 0; difat !== END && difat !== FREE && guard < 10_000 && fatSectors.length < maxSectors; guard++) {
    const at = sector(difat);
    if (at + size > b.length) break;
    for (let i = 0; i < size / 4 - 1; i++) {
      const s = u32le(b, at + i * 4);
      if (s !== FREE && s !== END) fatSectors.push(s);
    }
    difat = u32le(b, at + size - 4);
  }
  fatSectors.length = Math.min(fatSectors.length, maxSectors);
  const fat = new Uint32Array(fatSectors.length * (size / 4));
  fatSectors.forEach((s, i) => {
    const at = sector(s);
    for (let k = 0; k < size / 4 && at + k * 4 + 4 <= b.length; k++) fat[i * (size / 4) + k] = u32le(b, at + k * 4);
  });

  const chain = (start: number, table: Uint32Array, max: number): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (let s = start; s !== END && s < table.length && !seen.has(s) && out.length < max; s = table[s]) {
      seen.add(s);
      out.push(s);
    }
    return out;
  };
  const readChain = (start: number, length: number): Uint8Array => {
    const out = new Uint8Array(Math.max(0, Math.min(length, b.length)));
    let o = 0;
    for (const s of chain(start, fat, Math.ceil(length / size) + 1)) {
      const at = sector(s);
      const n = Math.min(size, out.length - o, b.length - at);
      if (n <= 0) break;
      out.set(b.subarray(at, at + n), o);
      o += n;
    }
    return out.subarray(0, o);
  };

  // The directory: 128-byte entries.
  const dirSectors = chain(u32le(b, 48), fat, 100_000);
  const dir: Array<{ name: string; type: number; start: number; size: number; child: number; left: number; right: number; clsid: string }> = [];
  for (const s of dirSectors) {
    const at = sector(s);
    for (let k = 0; k < size / 128 && at + (k + 1) * 128 <= b.length; k++) {
      const e = at + k * 128;
      const nameLen = Math.min(64, u16le(b, e + 64));
      const clsid = [...b.subarray(e + 80, e + 96)].map((x) => x.toString(16).padStart(2, '0')).join('');
      dir.push({
        name: nameLen > 2 ? decodeUtf16(b.subarray(e, e + nameLen - 2), true) : '',
        type: b[e + 66],
        left: u32le(b, e + 68),
        right: u32le(b, e + 72),
        child: u32le(b, e + 76),
        clsid,
        start: u32le(b, e + 116),
        size: u32le(b, e + 120),
      });
    }
  }
  const root = dir[0];
  if (!root || root.type !== 5) return undefined;

  // Small streams live in the "mini stream", in 64-byte pieces with their own table.
  const cutoff = u32le(b, 56) || 4096;
  const miniStream = readChain(root.start, Math.min(root.size, b.length));
  const miniFatBytes = readChain(u32le(b, 60), u32le(b, 64) * size);
  const miniFat = new Uint32Array(miniFatBytes.length / 4);
  for (let i = 0; i < miniFat.length; i++) miniFat[i] = u32le(miniFatBytes, i * 4);

  // Entries of the root storage: a tree reached from the root's child.
  const names = new Map<string, number>();
  const stack = [root.child];
  for (let guard = 0; stack.length && guard < 100_000; guard++) {
    const i = stack.pop()!;
    if (i === FREE || i >= dir.length || names.size > 10_000) continue;
    const e = dir[i];
    if (!names.has(e.name)) names.set(e.name, i);
    stack.push(e.left, e.right);
  }

  const read = (name: string, limit = 16 * 1024 * 1024): Uint8Array | undefined => {
    const i = names.get(name);
    if (i === undefined) return undefined;
    const e = dir[i];
    if (e.type !== 2) return undefined;
    const length = Math.min(e.size, limit);
    if (e.size >= cutoff) return readChain(e.start, length);
    const out = new Uint8Array(Math.min(length, miniStream.length));
    let o = 0;
    for (const s of chain(e.start, miniFat, Math.ceil(out.length / 64) + 1)) {
      const n = Math.min(64, out.length - o, miniStream.length - s * 64);
      if (n <= 0) break;
      out.set(miniStream.subarray(s * 64, s * 64 + n), o);
      o += n;
    }
    return out.subarray(0, o);
  };

  return { names: [...names.keys()], rootClsid: root.clsid, read };
}

// ---------- property sets (\u0005SummaryInformation, \u0005DocumentSummaryInformation) ----------

export interface OleProperty {
  /** Property name, as in the specification (`Author`, `LastAuthor`…) or a custom name. */
  name: string;
  value: string;
  /** For the thumbnail. */
  bytes?: Uint8Array;
}

const SUMMARY: Record<number, string> = {
  2: 'Title', 3: 'Subject', 4: 'Author', 5: 'Keywords', 6: 'Comments', 7: 'Template', 8: 'LastAuthor', 9: 'RevisionNumber', 10: 'TotalEditTime',
  11: 'LastPrinted', 12: 'CreateDate', 13: 'ModifyDate', 14: 'Pages', 15: 'Words', 16: 'Characters', 17: 'Thumbnail', 18: 'Application', 19: 'Security',
};
const DOC_SUMMARY: Record<number, string> = {
  2: 'Category', 3: 'PresentationFormat', 4: 'Bytes', 5: 'Lines', 6: 'Paragraphs', 7: 'Slides', 8: 'Notes', 9: 'HiddenSlides', 10: 'MMClips',
  12: 'HeadingPairs', 13: 'TitlesOfParts', 14: 'Manager', 15: 'Company', 26: 'ContentType', 27: 'ContentStatus', 28: 'Language', 29: 'DocVersion',
};

function decoder(codepage: number): (b: Uint8Array) => string {
  if (codepage === 1200) return (b) => decodeUtf16(b, true);
  if (codepage === 65001) return (b) => new TextDecoder().decode(b);
  try {
    const d = new TextDecoder(codepage === 10000 ? 'macintosh' : `windows-${codepage}`);
    return (b) => d.decode(b);
  } catch {
    return decodeLatin1;
  }
}

function filetime(lo: number, hi: number): Date | undefined {
  const ms = (hi * 2 ** 32 + lo) / 10_000 - 11_644_473_600_000;
  return ms > 0 && ms < 4e12 ? new Date(ms) : undefined;
}

/** Reads the properties of a property set stream. */
export function readPropertySet(b: Uint8Array, summary: boolean): OleProperty[] {
  const out: OleProperty[] = [];
  if (b.length < 48 || u16le(b, 0) !== 0xfffe) return out;
  const sets = Math.min(2, u32le(b, 24));
  for (let si = 0; si < sets; si++) {
    const sec = u32le(b, 44 + si * 20);
    if (sec + 8 > b.length) break;
    const count = Math.min(u32le(b, sec + 4), 1000);
    const offsets = new Map<number, number>();
    for (let i = 0; i < count && sec + 16 + i * 8 <= b.length; i++) offsets.set(u32le(b, sec + 8 + i * 8), sec + u32le(b, sec + 12 + i * 8));
    const cpAt = offsets.get(1);
    const codepage = cpAt !== undefined && cpAt + 6 <= b.length ? u16le(b, cpAt + 4) : 1252;
    const text = decoder(codepage);
    // The second set of DocumentSummaryInformation holds custom properties, named in property 0.
    const names = new Map<number, string>();
    const dictAt = offsets.get(0);
    if (si === 1 && dictAt !== undefined) {
      let p = dictAt + 4;
      const n = Math.min(u32le(b, dictAt), 1000);
      for (let i = 0; i < n && p + 8 <= b.length; i++) {
        const id = u32le(b, p);
        const len = u32le(b, p + 4);
        const bytes = codepage === 1200 ? len * 2 : len;
        names.set(id, text(b.subarray(p + 8, p + 8 + bytes)).replace(/\0+$/, ''));
        p += 8 + bytes;
        if (codepage === 1200) p += (4 - (bytes % 4)) % 4;
      }
    }
    for (const [id, at] of offsets) {
      if (id < 2 || at + 8 > b.length) continue;
      const name = si === 1 ? names.get(id) : (summary ? SUMMARY : DOC_SUMMARY)[id];
      if (!name || name === 'HeadingPairs') continue;
      const type = u32le(b, at) & 0xffff;
      const vector = (u32le(b, at) & 0x1000) !== 0;
      const readOne = (p: number, t: number): [string, number] | undefined => {
        if (t === 0x1e) {
          const len = Math.min(u32le(b, p), b.length - p - 4);
          return [text(b.subarray(p + 4, p + 4 + len)).replace(/\0+$/, ''), p + 4 + len + ((4 - (len % 4)) % 4)];
        }
        if (t === 0x1f) {
          const len = Math.min(u32le(b, p) * 2, b.length - p - 4);
          return [decodeUtf16(b.subarray(p + 4, p + 4 + len), true).replace(/\0+$/, ''), p + 4 + len + ((4 - (len % 4)) % 4)];
        }
        if (t === 2) return [String(u16le(b, p) << 16 >> 16), p + 4];
        if (t === 3) return [String(u32le(b, p) | 0), p + 4];
        if (t === 0x0b) return [u16le(b, p) ? 'true' : 'false', p + 4];
        if (t === 0x40) {
          const lo = u32le(b, p);
          const hi = u32le(b, p + 4);
          if (name === 'TotalEditTime') return [`${Math.round((hi * 2 ** 32 + lo) / 600_000_000)} min`, p + 8];
          const d = filetime(lo, hi);
          return [d ? d.toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC') : '', p + 8];
        }
        return undefined;
      };
      if (type === 0x47) {
        const len = u32le(b, at + 4);
        out.push({ name, value: '', bytes: b.subarray(at + 8, Math.min(b.length, at + 8 + len)) });
      } else if (vector) {
        const n = Math.min(u32le(b, at + 4), 200);
        const parts: string[] = [];
        let p = at + 8;
        for (let i = 0; i < n && p < b.length; i++) {
          const t = type === 0x0c ? u32le(b, p) & 0xffff : type;
          const r = readOne(type === 0x0c ? p + 4 : p, t);
          if (!r) break;
          if (r[0]) parts.push(r[0]);
          p = r[1];
        }
        if (parts.length) out.push({ name, value: parts.join(', ') });
      } else {
        const r = readOne(at + 4, type);
        if (r && r[0]) out.push({ name, value: r[0] });
      }
    }
  }
  return out;
}

// ---------- Outlook messages ----------

/** Message properties stored as streams `__substg1.0_<tag><type>`. */
const MSG_PROPS: Record<string, string> = {
  '0037': 'Subject',
  '0C1A': 'SenderName',
  '0C1F': 'SenderEmail',
  '5D01': 'SenderSmtpAddress',
  '0042': 'SentRepresentingName',
  '0065': 'SentRepresentingEmail',
  '0E04': 'DisplayTo',
  '0E03': 'DisplayCc',
  '0E02': 'DisplayBcc',
  '007D': 'TransportHeaders',
  '1000': 'Body',
  '3FFA': 'LastModifierName',
};

export function readMsgProperties(ole: OleFile): OleProperty[] {
  const out: OleProperty[] = [];
  for (const name of ole.names) {
    const m = /^__substg1\.0_([0-9A-F]{4})(001F|001E)$/i.exec(name);
    if (!m) continue;
    const key = MSG_PROPS[m[1].toUpperCase()];
    if (!key) continue;
    const data = ole.read(name, key === 'Body' ? 1024 * 1024 : 256 * 1024);
    if (!data) continue;
    const value = (m[2].toUpperCase() === '001F' ? decodeUtf16(data, true) : decodeLatin1(data)).replace(/\0+$/, '').trim();
    if (value) out.push({ name: key, value });
  }
  return out;
}
