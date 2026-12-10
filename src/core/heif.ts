// HEIF (HEIC) and AVIF still images. The `meta` box lists items: the coded image (or its tiles),
// Exif, XMP, thumbnails… Cleaning rebuilds `meta` and puts the data of the items that stay into
// one `mdat`: the coded image data is copied byte for byte and only its position changes, which
// is written into `iloc`.

import { asciiBytes, ByteWriter, concat, decodeText, putU32 } from './bytes';
import { boxAt, boxesIn, makeBox, Region, UUID_C2PA, UUID_XMP, type Box } from './bmff';
import { c2paField, summarizeC2pa, type C2paDetails } from './c2pa';
import { exifFields, gpsCoordinates, parseExif, rewriteExif, type ParsedExif } from './exif';
import { compositeField, removedFn, type ParsedFile } from './format';
import { iccDescription } from './icc';
import { findSecrets } from './secrets';
import { NS, labelXmp, parseXmp, rewriteXmp, xmpFields, type XmpDoc } from './xmp';
import { CorruptFileError, type Field, type Format, type WarningCode, type WriteContext } from './types';

export interface Extent {
  offset: number;
  length: number;
  index?: number;
}

export interface Item {
  id: number;
  type: string;
  name: string;
  contentType?: string;
  hidden: boolean;
  infe?: Box;
  method: number;
  dataRef: number;
  extents: Extent[];
}

interface Ref {
  type: string;
  from: number;
  to: number[];
}

interface Assoc {
  index: number;
  essential: boolean;
}

export interface HeifMeta {
  meta: Box;
  children: Box[];
  handler: string;
  primary?: number;
  items: Map<number, Item>;
  refs: Ref[];
  ipco: Box[];
  ipma: Map<number, Assoc[]>;
  ipmaBoxes: Array<{ box: Box; version: number; flags: number; order: number[] }>;
  idat?: Box;
  ilocVersion: number;
  ilocIndexSize: number;
  iinfVersion: number;
  irefVersion: number;
  /** Things this reader could not follow: the file is then only read, never rebuilt. */
  unsupported?: string;
}

function fullBox(r: Region, b: Box): { version: number; flags: number; p: number } {
  return { version: r.u8(b.body), flags: (r.u8(b.body + 1) << 16) | r.u16(b.body + 2), p: b.body + 4 };
}

/** Reads the item structure of a `meta` box (HEIF). Throws on damaged structure. */
export function parseHeifMeta(r: Region, meta: Box, fileSize: number): HeifMeta {
  const kids = boxesIn(r, meta.body + 4, meta.end);
  if (!kids.ok) throw new CorruptFileError('Damaged meta box');
  const m: HeifMeta = {
    meta,
    children: kids.boxes,
    handler: '',
    items: new Map(),
    refs: [],
    ipco: [],
    ipma: new Map(),
    ipmaBoxes: [],
    ilocVersion: 0,
    ilocIndexSize: 0,
    iinfVersion: 0,
    irefVersion: 0,
  };
  const item = (id: number): Item => {
    let it = m.items.get(id);
    if (!it) {
      it = { id, type: '', name: '', hidden: false, method: 0, dataRef: 0, extents: [] };
      m.items.set(id, it);
    }
    return it;
  };
  let ilocBox: Box | undefined;
  for (const b of kids.boxes) {
    switch (b.type) {
      case 'hdlr':
        m.handler = r.fourcc(b.body + 8);
        break;
      case 'pitm': {
        const f = fullBox(r, b);
        m.primary = f.version === 0 ? r.u16(f.p) : r.u32(f.p);
        break;
      }
      case 'iinf': {
        const f = fullBox(r, b);
        m.iinfVersion = f.version;
        const start = f.p + (f.version === 0 ? 2 : 4);
        const list = boxesIn(r, start, b.end);
        if (!list.ok) throw new CorruptFileError('Damaged iinf');
        for (const e of list.boxes) {
          if (e.type !== 'infe') continue;
          const ef = fullBox(r, e);
          if (ef.version < 2) {
            m.unsupported = 'infe';
            continue;
          }
          let p = ef.p;
          const id = ef.version === 2 ? r.u16(p) : r.u32(p);
          p += ef.version === 2 ? 2 : 4;
          p += 2; // protection index
          const it = item(id);
          it.type = r.fourcc(p);
          p += 4;
          const name = r.cstring(p, e.end);
          it.name = name.text;
          if (it.type === 'mime' && name.next < e.end) it.contentType = r.cstring(name.next, e.end).text;
          if (it.type === 'uri ' && name.next < e.end) it.contentType = r.cstring(name.next, e.end).text;
          it.hidden = (ef.flags & 1) === 1;
          it.infe = e;
        }
        break;
      }
      case 'iloc':
        ilocBox = b;
        break;
      case 'iref': {
        const f = fullBox(r, b);
        m.irefVersion = f.version;
        const list = boxesIn(r, f.p, b.end);
        if (!list.ok) throw new CorruptFileError('Damaged iref');
        const w = f.version === 0 ? 2 : 4;
        for (const e of list.boxes) {
          let p = e.body;
          const from = r.uint(p, w);
          p += w;
          const n = r.u16(p);
          p += 2;
          const to: number[] = [];
          for (let i = 0; i < n && p + w <= e.end; i++, p += w) to.push(r.uint(p, w));
          m.refs.push({ type: e.type, from, to });
        }
        break;
      }
      case 'iprp': {
        const list = boxesIn(r, b.body, b.end);
        if (!list.ok) throw new CorruptFileError('Damaged iprp');
        for (const e of list.boxes) {
          if (e.type === 'ipco') {
            const props = boxesIn(r, e.body, e.end);
            if (!props.ok) throw new CorruptFileError('Damaged ipco');
            m.ipco = props.boxes;
          } else if (e.type === 'ipma') {
            const f = fullBox(r, e);
            let p = f.p;
            const n = r.u32(p);
            p += 4;
            const order: number[] = [];
            for (let i = 0; i < n; i++) {
              if (p >= e.end) throw new CorruptFileError('Damaged ipma');
              const id = f.version < 1 ? r.u16(p) : r.u32(p);
              p += f.version < 1 ? 2 : 4;
              const count = r.u8(p++);
              const list: Assoc[] = m.ipma.get(id) ?? [];
              for (let k = 0; k < count; k++) {
                if (f.flags & 1) {
                  const v = r.u16(p);
                  p += 2;
                  list.push({ index: v & 0x7fff, essential: (v & 0x8000) !== 0 });
                } else {
                  const v = r.u8(p++);
                  list.push({ index: v & 0x7f, essential: (v & 0x80) !== 0 });
                }
              }
              m.ipma.set(id, list);
              order.push(id);
            }
            if (p > e.end) throw new CorruptFileError('Damaged ipma');
            m.ipmaBoxes.push({ box: e, version: f.version, flags: f.flags, order });
          }
        }
        break;
      }
      case 'idat':
        m.idat = b;
        break;
    }
  }
  if (ilocBox) {
    const f = fullBox(r, ilocBox);
    m.ilocVersion = f.version;
    let p = f.p;
    const offsetSize = r.u8(p) >> 4;
    const lengthSize = r.u8(p) & 15;
    const baseSize = r.u8(p + 1) >> 4;
    const indexSize = f.version === 1 || f.version === 2 ? r.u8(p + 1) & 15 : 0;
    m.ilocIndexSize = indexSize;
    p += 2;
    const count = f.version < 2 ? r.u16(p) : r.u32(p);
    p += f.version < 2 ? 2 : 4;
    for (let i = 0; i < count; i++) {
      if (p > ilocBox.end) throw new CorruptFileError('Damaged iloc');
      const id = f.version < 2 ? r.u16(p) : r.u32(p);
      p += f.version < 2 ? 2 : 4;
      const it = item(id);
      if (f.version === 1 || f.version === 2) {
        it.method = r.u16(p) & 15;
        p += 2;
      }
      it.dataRef = r.u16(p);
      p += 2;
      const base = r.uint(p, baseSize);
      p += baseSize;
      const n = r.u16(p);
      p += 2;
      for (let k = 0; k < n; k++) {
        const index = indexSize ? r.uint(p, indexSize) : undefined;
        p += indexSize;
        const offset = base + r.uint(p, offsetSize);
        p += offsetSize;
        let length = r.uint(p, lengthSize);
        p += lengthSize;
        // A length of 0 means "up to the end of the data source".
        if (length === 0 && n === 1) {
          if (it.method === 0) length = Math.max(0, fileSize - offset);
          else if (it.method === 1 && m.idat) length = Math.max(0, m.idat.end - m.idat.body - offset);
        }
        it.extents.push({ offset, length, index });
      }
    }
    if (p > ilocBox.end) throw new CorruptFileError('Damaged iloc');
  }
  for (const it of m.items.values()) {
    if (it.method === 2 || it.dataRef !== 0) m.unsupported ??= 'iloc';
    for (const e of it.extents) if (it.method === 0 && e.offset + e.length > fileSize) throw new CorruptFileError('Item data outside the file');
  }
  return m;
}

/** The data of an item, when it is inside the given region. */
export function itemData(r: Region, m: HeifMeta, it: Item): Uint8Array | undefined {
  const parts: Uint8Array[] = [];
  for (const e of it.extents) {
    let start: number;
    if (it.method === 0) start = e.offset;
    else if (it.method === 1 && m.idat) start = m.idat.body + e.offset;
    else return undefined;
    if (!r.has(start, start + e.length)) return undefined;
    parts.push(r.sub(start, start + e.length));
  }
  return parts.length === 1 ? parts[0] : concat(parts);
}

/** Exif items start with the offset of the TIFF header ("Exif\0\0" usually comes first). */
export function splitExifItem(data: Uint8Array): { head: Uint8Array; tiff: Uint8Array } | undefined {
  if (data.length < 4) return undefined;
  const off = ((data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3]) >>> 0;
  if (4 + off > data.length) return undefined;
  return { head: data.subarray(0, 4 + off), tiff: data.subarray(4 + off) };
}

const ICC_TYPES = new Set(['prof', 'rICC']);
const CODECS: Record<string, string> = {
  hvc1: 'HEVC',
  hev1: 'HEVC',
  av01: 'AV1',
  jpeg: 'JPEG',
  avc1: 'AVC',
  vvc1: 'VVC',
  j2k1: 'JPEG 2000',
  unci: 'sin comprimir',
};
const XMP_TYPE = 'application/rdf+xml';
/** XMP that only describes an HDR gain map: needed to show the image in HDR. */
const HDR_NS = new Set([NS.hdrgm, NS.appleHdr, NS.apdi]);

type Role =
  | { r: 'exif'; parsed: ParsedExif; prefix: string; head: Uint8Array }
  | { r: 'xmp'; doc: XmpDoc }
  | { r: 'field'; id: string };

/** Rotation (irot) and mirror (imir) of the primary image, as an EXIF orientation value. */
function orientationOf(r: Region, m: HeifMeta): number {
  if (m.primary === undefined) return 1;
  let angle = 0;
  let mirror: number | undefined;
  for (const a of m.ipma.get(m.primary) ?? []) {
    const p = m.ipco[a.index - 1];
    if (!p) continue;
    if (p.type === 'irot') angle = (r.u8(p.body) & 3) * 90;
    if (p.type === 'imir') mirror = r.u8(p.body) & 1;
  }
  // irot is anticlockwise; EXIF values follow TIFF.
  if (mirror === undefined) return { 0: 1, 90: 8, 180: 3, 270: 6 }[angle] ?? 1;
  // imir axis 0: vertical axis (left-right flip); 1: horizontal axis (top-bottom flip).
  const flipH = mirror === 0;
  if (angle === 0) return flipH ? 2 : 4;
  if (angle === 180) return flipH ? 4 : 2;
  if (angle === 90) return flipH ? 7 : 5;
  return flipH ? 5 : 7;
}

function propertiesOf(m: HeifMeta, id: number): Box[] {
  const out: Box[] = [];
  for (const a of m.ipma.get(id) ?? []) {
    const p = m.ipco[a.index - 1];
    if (p) out.push(p);
  }
  return out;
}

export function parseHeif(b: Uint8Array, format: Format): ParsedFile {
  const r = new Region(0, b);
  const top = boxesIn(r, 0, b.length);
  const boxes = top.boxes;
  // Everything after the last readable box.
  const lastEnd = boxes.length ? boxes[boxes.length - 1].end : 0;
  const metaBox = boxes.find((x) => x.type === 'meta');
  if (!metaBox || boxes[0]?.type !== 'ftyp') throw new CorruptFileError('HEIF without meta');
  const m = parseHeifMeta(r, metaBox, b.length);
  if (m.handler !== 'pict') throw new CorruptFileError('HEIF meta is not an image');
  // Data shared between items or kept in other files: not rebuilt (rare; never seen from cameras or phones).
  if (m.unsupported) throw new CorruptFileError(`Unsupported HEIF structure (${m.unsupported})`);
  if (m.primary === undefined || !m.items.has(m.primary)) throw new CorruptFileError('HEIF without primary image');

  const fields: Field[] = [];
  const warnings: WarningCode[] = [];
  const roles = new Map<number, Role>();
  const topRoles = new Map<Box, string>();
  let c2pa: C2paDetails | undefined;
  let firstExif: ParsedExif | undefined;

  const refsFrom = (type: string, from: number): number[] => m.refs.filter((x) => x.type === type && x.from === from).flatMap((x) => x.to);
  const thumbs = new Set(m.refs.filter((x) => x.type === 'thmb').map((x) => x.from));
  const aux = new Set(m.refs.filter((x) => x.type === 'auxl').map((x) => x.from));
  // Removing a thumbnail removes what only describes it.
  const describes = (id: number): number[] => refsFrom('cdsc', id);

  const ids = [...m.items.keys()].sort((x, y) => x - y);
  for (const id of ids) {
    const it = m.items.get(id)!;
    const where = `item ${id}`;
    if (it.type === 'Exif') {
      const data = itemData(r, m, it);
      const split = data && splitExifItem(data);
      const prefix = `exif${id}`;
      try {
        if (!split) throw new Error('Exif item');
        const parsed = parseExif(split.tiff);
        firstExif ??= parsed;
        fields.push(...exifFields(parsed, prefix, 'EXIF', where));
        roles.set(id, { r: 'exif', parsed, prefix, head: split.head });
      } catch {
        const fid = `${prefix}:raw`;
        fields.push({ id: fid, kind: 'other', group: 'EXIF', key: 'EXIF', where, value: '', size: data?.length, secrets: [] });
        roles.set(id, { r: 'field', id: fid });
        warnings.push('damaged-metadata');
      }
      continue;
    }
    if (it.type === 'mime' && it.contentType?.split(';')[0].trim().toLowerCase() === XMP_TYPE) {
      const data = itemData(r, m, it);
      const doc = data ? parseXmp(data, `xmp${id}`) : undefined;
      const targets = describes(id);
      const forAux = targets.length > 0 && targets.every((t) => aux.has(t) || thumbs.has(t));
      if (doc?.rdf && forAux && doc.props.every((p) => HDR_NS.has(p.ns))) {
        fields.push({ id: `xmp${id}`, kind: 'technical', group: 'XMP', key: 'HDRGainMap', where, value: 'HDR', size: data?.length, secrets: [] });
        continue;
      }
      if (doc?.rdf) {
        fields.push(...xmpFields(doc, 'XMP', where));
        roles.set(id, { r: 'xmp', doc });
        continue;
      }
      const fid = `item${id}`;
      fields.push({ id: fid, kind: 'other', group: 'XMP', key: 'XMP', where, value: '', size: data?.length, secrets: [] });
      roles.set(id, { r: 'field', id: fid });
      continue;
    }
    if (it.type === 'mime' || it.type === 'uri ') {
      const data = itemData(r, m, it);
      const text = data ? decodeText(data.subarray(0, 65536)) : '';
      const fid = `item${id}`;
      const printable = /^[\x09\x0a\x0d\x20-\x7e -￿]*$/.test(text.slice(0, 200));
      fields.push({
        id: fid,
        kind: 'other',
        group: 'HEIF',
        key: it.type === 'mime' ? it.contentType || 'mime' : it.contentType || 'uri',
        where,
        value: printable ? text.slice(0, 2000) : '',
        size: data?.length,
        secrets: findSecrets(text),
      });
      roles.set(id, { r: 'field', id: fid });
      continue;
    }
    if (thumbs.has(id) && id !== m.primary) {
      const fid = `thumb${id}`;
      const ispe = propertiesOf(m, id).find((p) => p.type === 'ispe');
      const dims = ispe ? `${r.u32(ispe.body + 4)}×${r.u32(ispe.body + 8)}` : '';
      const data = itemData(r, m, it);
      fields.push({
        id: fid,
        kind: 'thumbnail',
        group: 'HEIF',
        key: 'Thumbnail',
        where,
        value: [CODECS[it.type] ?? it.type, dims].filter(Boolean).join(' · '),
        size: it.extents.reduce((n, e) => n + e.length, 0),
        secrets: [],
        preview: it.type === 'jpeg' && data ? { mime: 'image/jpeg', bytes: data } : undefined,
      });
      roles.set(id, { r: 'field', id: fid });
    }
  }

  // Technical description of the image.
  let width: number | undefined;
  let height: number | undefined;
  const primary = m.primary !== undefined ? m.items.get(m.primary) : undefined;
  if (primary) {
    const props = propertiesOf(m, primary.id);
    const ispe = props.find((p) => p.type === 'ispe');
    if (ispe) {
      width = r.u32(ispe.body + 4);
      height = r.u32(ispe.body + 8);
      const rot = props.find((p) => p.type === 'irot');
      if (rot && (r.u8(rot.body) & 1) === 1) [width, height] = [height, width];
    }
    let codec = CODECS[primary.type] ?? primary.type;
    if (primary.type === 'grid') {
      const tiles = refsFrom('dimg', primary.id);
      const t = m.items.get(tiles[0]);
      codec = `${t ? CODECS[t.type] ?? t.type : '?'} · ${tiles.length} tiles`;
    }
    fields.push({ id: 'codec', kind: 'technical', group: 'HEIF', key: 'Codec', where: 'iinf', value: codec, secrets: [] });
    for (const p of props) {
      if (p.type === 'colr' && ICC_TYPES.has(r.fourcc(p.body))) {
        const icc = r.sub(p.body + 4, p.end);
        fields.push({ id: 'icc', kind: 'technical', group: 'ICC', key: 'ICC_Profile', where: 'colr', value: iccDescription(icc) ?? '', size: icc.length, secrets: [] });
      }
    }
    if (aux.size) {
      const kinds = [...aux].map((id) => {
        const c = propertiesOf(m, id).find((p) => p.type === 'auxC');
        const urn = c ? r.cstring(c.body + 4, c.end).text : '';
        if (/alpha/i.test(urn)) return 'alpha';
        if (/depth|disparity/i.test(urn)) return 'depth';
        if (/hdrgainmap|gainmap/i.test(urn)) return 'HDR';
        return urn.split(/[:/]/).pop() || 'aux';
      });
      fields.push({ id: 'aux', kind: 'technical', group: 'HEIF', key: 'AuxiliaryImages', where: 'auxl', value: [...new Set(kinds)].join(', '), secrets: [] });
    }
  }

  // Top-level boxes other than ftyp, meta and mdat.
  boxes.forEach((x, i) => {
    if (x.type === 'ftyp' || x.type === 'meta' || x.type === 'mdat') return;
    if (x.type === 'uuid' && x.uuid === UUID_C2PA) {
      const store = c2paStore(r, x);
      c2pa = summarizeC2pa(store ? [store] : []);
      fields.push(c2paField(`box${i}`, c2pa, 'uuid'));
      topRoles.set(x, `box${i}`);
      return;
    }
    if (x.type === 'uuid' && x.uuid === UUID_XMP) {
      // XMP is normally an item; a top-level box is unusual but readable.
      const id = `box${i}`;
      const doc = parseXmp(r.sub(x.body, x.end), id);
      fields.push(compositeField(id, 'XMP', 'XMP', 'uuid', xmpFields(doc), x.end - x.start));
      topRoles.set(x, id);
      return;
    }
    const content = r.sub(x.body, x.end);
    if ((x.type === 'free' || x.type === 'skip') && content.every((v) => v === 0)) return;
    const id = `box${i}`;
    fields.push({ id, kind: 'hidden', group: 'HEIF', key: x.type === 'uuid' ? `uuid ${x.uuid?.slice(0, 8)}` : x.type, where: 'top level', value: '', size: x.end - x.start, secrets: findSecrets(decodeText(content.subarray(0, 65536))) });
    topRoles.set(x, id);
    warnings.push('hidden-data');
  });
  const tail = lastEnd < b.length ? b.subarray(lastEnd) : undefined;
  if (tail) {
    fields.push({ id: 'trailer', kind: 'hidden', group: 'HEIF', key: 'TrailingData', where: 'EOF', value: '', size: tail.length, secrets: findSecrets(decodeText(tail.subarray(0, 65536))) });
    warnings.push('hidden-data');
  }
  if (!top.ok) warnings.push('damaged-metadata');

  // Items needed to show the image: everything except metadata and thumbnails.
  const essential = ids.filter((id) => !roles.has(id) && !(thumbs.has(id) && id !== m.primary) && !isMetaItem(m.items.get(id)!));

  const essence = (): Uint8Array[] => {
    const list: Uint8Array[] = [new Uint8Array([0, 0, 0, m.primary ?? 0])];
    for (const id of essential) {
      const it = m.items.get(id)!;
      const data = itemData(r, m, it) ?? new Uint8Array(0);
      const props = (m.ipma.get(id) ?? []).map((a) => concat([new Uint8Array([a.essential ? 1 : 0]), r.sub(m.ipco[a.index - 1]?.start ?? 0, m.ipco[a.index - 1]?.end ?? 0)]));
      const refs = m.refs.filter((x) => x.from === id && x.type !== 'cdsc').map((x) => asciiBytes(`${x.type}>${x.to.filter((t) => essential.includes(t)).join(',')}`));
      list.push(concat([asciiBytes(`${id}:${it.type}:${it.hidden ? 1 : 0}`), data, ...props, ...refs]));
    }
    return list;
  };

  const write = (ctx: WriteContext): Uint8Array => {
    const removed = removedFn(ctx);
    const drop = new Set<number>();
    const replace = new Map<number, Uint8Array>();
    let labelDone = !ctx.aiLabel;
    for (const [id, role] of roles) {
      if (role.r === 'field') {
        if (removed(role.id)) drop.add(id);
      } else if (role.r === 'exif') {
        const out = rewriteExif(role.parsed, role.prefix, removed, ctx.notes);
        if (out === null) drop.add(id);
        else if (out) replace.set(id, concat([role.head, out]));
      } else {
        const out = rewriteXmp(role.doc, removed, labelDone ? undefined : ctx.aiLabel);
        if (!labelDone && out) labelDone = true;
        if (out === null) drop.add(id);
        else if (out) replace.set(id, out);
      }
    }
    // What only describes a removed thumbnail goes with it (its Exif, its alpha…).
    for (const id of ids) {
      if (drop.has(id) || id === m.primary) continue;
      const targets = [...refsFrom('cdsc', id), ...refsFrom('auxl', id)];
      if (targets.length && targets.every((t) => drop.has(t))) drop.add(id);
    }
    if (m.primary !== undefined && drop.has(m.primary)) throw new CorruptFileError('Primary image removed');

    let labelId: number | undefined;
    const labelData = !labelDone && ctx.aiLabel ? labelXmp(ctx.aiLabel) : undefined;
    if (labelData) labelId = Math.max(0, ...ids) + 1;

    return rebuild(r, boxes, m, { drop, replace, labelId, labelData, removedTop: (x) => !!topRoles.get(x) && removed(topRoles.get(x)!), tail: tail && !removed('trailer') ? tail : undefined });
  };

  return {
    format,
    fields,
    warnings: [...new Set(warnings)],
    width,
    height,
    c2pa,
    location: firstExif ? gpsCoordinates(firstExif) : undefined,
    orientation: orientationOf(r, m),
    write,
    essence,
  };
}

function isMetaItem(it: Item): boolean {
  return it.type === 'Exif' || it.type === 'mime' || it.type === 'uri ';
}

/** The JUMBF manifest store inside a C2PA `uuid` box. */
export function c2paStore(r: Region, x: Box): Uint8Array | undefined {
  // FullBox header, purpose string, then (for "manifest") a 64-bit merkle offset.
  const purpose = r.cstring(x.body + 4, x.end);
  let p = purpose.next;
  if (purpose.text === 'manifest' || purpose.text === 'update') p += 8;
  return p < x.end ? r.sub(p, x.end) : undefined;
}

interface RebuildPlan {
  drop: Set<number>;
  replace: Map<number, Uint8Array>;
  labelId?: number;
  labelData?: Uint8Array;
  removedTop: (b: Box) => boolean;
  tail?: Uint8Array;
}

function fullBoxBytes(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array {
  const head = new Uint8Array([version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]);
  return makeBox(type, concat([head, payload]));
}

class Writer extends ByteWriter {
  u8(v: number): void {
    this.push(new Uint8Array([v & 255]));
  }
  u16(v: number): void {
    this.push(new Uint8Array([(v >> 8) & 255, v & 255]));
  }
  u32(v: number): void {
    const b = new Uint8Array(4);
    putU32(b, 0, v >>> 0, false);
    this.push(b);
  }
  uint(v: number, n: number): void {
    if (n === 2) this.u16(v);
    else if (n === 4) this.u32(v);
    else if (n === 8) {
      this.u32(Math.floor(v / 0x100000000));
      this.u32(v % 0x100000000);
    }
  }
}

function rebuild(r: Region, top: Box[], m: HeifMeta, plan: RebuildPlan): Uint8Array {
  const kept = [...m.items.values()].filter((it) => !plan.drop.has(it.id));
  const idatBytes = m.idat ? r.sub(m.idat.body, m.idat.end) : new Uint8Array(0);
  const hasMdat = top.some((x) => x.type === 'mdat');

  // New data stores: each kept item's data goes into the new mdat (method 0) or idat (method 1).
  interface Placed {
    method: number;
    extents: Extent[];
  }
  const placed = new Map<number, Placed>();
  const mdatParts: Uint8Array[] = [];
  const idatParts: Uint8Array[] = [];
  let mdatLen = 0;
  let idatLen = 0;
  const seen = new Map<string, number>();
  const put = (method: number, data: Uint8Array, key?: string): number => {
    if (key && seen.has(key)) return seen.get(key)!;
    let at: number;
    if (method === 0) {
      at = mdatLen;
      mdatParts.push(data);
      mdatLen += data.length;
    } else {
      at = idatLen;
      idatParts.push(data);
      idatLen += data.length;
    }
    if (key) seen.set(key, at);
    return at;
  };
  // Keep the original order of the data (it helps progressive loading).
  const order = kept
    .filter((it) => !plan.replace.has(it.id))
    .flatMap((it) => it.extents.map((e, k) => ({ it, e, k })))
    .sort((a, b) => a.it.method - b.it.method || a.e.offset - b.e.offset);
  for (const it of kept) placed.set(it.id, { method: it.method, extents: [] });
  const tmp = new Map<number, Extent[]>();
  for (const { it, e, k } of order) {
    const src = it.method === 0 ? r.sub(e.offset, e.offset + e.length) : idatBytes.subarray(e.offset, e.offset + e.length);
    const at = put(it.method, src, `${it.method}:${e.offset}:${e.length}`);
    const list = tmp.get(it.id) ?? [];
    list[k] = { offset: at, length: e.length };
    tmp.set(it.id, list);
  }
  for (const [id, list] of tmp) placed.get(id)!.extents = list;
  for (const [id, data] of plan.replace) {
    const it = m.items.get(id)!;
    placed.get(id)!.extents = [{ offset: put(it.method, data), length: data.length }];
  }
  let labelMethod = 0;
  if (plan.labelId !== undefined && plan.labelData) {
    labelMethod = hasMdat ? 0 : 1;
    placed.set(plan.labelId, { method: labelMethod, extents: [{ offset: put(labelMethod, plan.labelData), length: plan.labelData.length }] });
  }

  const maxId = Math.max(0, ...kept.map((it) => it.id), plan.labelId ?? 0);
  const anyMethod = [...placed.values()].some((p) => p.method !== 0);

  const buildIloc = (mdatStart: number): Uint8Array => {
    const version = maxId > 0xffff ? 2 : anyMethod || m.ilocVersion >= 1 ? 1 : 0;
    const big = mdatStart + mdatLen > 0xffffffff;
    const offSize = big ? 8 : 4;
    const lenSize = 4;
    const w = new Writer();
    w.u8((offSize << 4) | lenSize);
    w.u8(0); // base offset size 0, index size 0
    const entries = [...placed.entries()].sort((a, b) => a[0] - b[0]);
    if (version < 2) w.u16(entries.length);
    else w.u32(entries.length);
    for (const [id, p] of entries) {
      if (version < 2) w.u16(id);
      else w.u32(id);
      if (version >= 1) w.u16(p.method);
      w.u16(0); // data reference index: this file
      w.u16(p.extents.length);
      for (const e of p.extents) {
        w.uint(p.method === 0 ? mdatStart + e.offset : e.offset, offSize);
        w.uint(e.length, lenSize);
      }
    }
    return fullBoxBytes('iloc', version, 0, w.toBytes());
  };

  const buildIinf = (): Uint8Array => {
    const infes = kept.filter((it) => it.infe).map((it) => r.sub(it.infe!.start, it.infe!.end));
    if (plan.labelId !== undefined) {
      const w = new Writer();
      const v3 = plan.labelId > 0xffff;
      if (v3) w.u32(plan.labelId);
      else w.u16(plan.labelId);
      w.u16(0);
      w.push(asciiBytes('mime'));
      w.push(asciiBytes('XMP\0application/rdf+xml\0'));
      infes.push(fullBoxBytes('infe', v3 ? 3 : 2, 0, w.toBytes()));
    }
    const version = infes.length > 0xffff ? 1 : m.iinfVersion;
    const w = new Writer();
    if (version === 0) w.u16(infes.length);
    else w.u32(infes.length);
    for (const x of infes) w.push(x);
    return fullBoxBytes('iinf', version, 0, w.toBytes());
  };

  const buildIref = (): Uint8Array | undefined => {
    const refs = m.refs
      .filter((x) => !plan.drop.has(x.from))
      .map((x) => ({ ...x, to: x.to.filter((t) => !plan.drop.has(t)) }))
      .filter((x) => x.to.length);
    if (plan.labelId !== undefined && m.primary !== undefined) refs.push({ type: 'cdsc', from: plan.labelId, to: [m.primary] });
    if (!refs.length) return undefined;
    const version = maxId > 0xffff ? 1 : m.irefVersion;
    const n = version === 0 ? 2 : 4;
    const w = new Writer();
    for (const x of refs) {
      const body = new Writer();
      body.uint(x.from, n);
      body.u16(x.to.length);
      for (const t of x.to) body.uint(t, n);
      w.push(makeBox(x.type, body.toBytes()));
    }
    return fullBoxBytes('iref', version, 0, w.toBytes());
  };

  const buildIprp = (box: Box): Uint8Array => {
    const kids = boxesIn(r, box.body, box.end).boxes;
    const out: Uint8Array[] = [];
    let k = 0;
    for (const x of kids) {
      if (x.type !== 'ipma') {
        out.push(r.sub(x.start, x.end));
        continue;
      }
      const info = m.ipmaBoxes[k++];
      const ids = info.order.filter((id) => !plan.drop.has(id));
      const w = new Writer();
      w.u32(ids.length);
      // Re-read this box's own entries (an item can appear in several ipma boxes).
      const own = readIpmaEntries(r, info.box, info.version, info.flags);
      for (const id of ids) {
        const assoc = own.get(id) ?? [];
        if (info.version < 1) w.u16(id);
        else w.u32(id);
        w.u8(assoc.length);
        for (const a of assoc) {
          if (info.flags & 1) w.u16((a.essential ? 0x8000 : 0) | a.index);
          else w.u8((a.essential ? 0x80 : 0) | a.index);
        }
      }
      out.push(fullBoxBytes('ipma', info.version, info.flags, w.toBytes()));
    }
    return makeBox('iprp', concat(out));
  };

  const buildMeta = (mdatStart: number): Uint8Array => {
    const out: Uint8Array[] = [];
    let irefDone = false;
    for (const x of m.children) {
      switch (x.type) {
        case 'iinf':
          out.push(buildIinf());
          if (!m.children.some((c) => c.type === 'iref')) {
            const iref = buildIref();
            if (iref) out.push(iref);
            irefDone = true;
          }
          break;
        case 'iloc':
          out.push(buildIloc(mdatStart));
          break;
        case 'iref': {
          const iref = buildIref();
          if (iref) out.push(iref);
          irefDone = true;
          break;
        }
        case 'iprp':
          out.push(buildIprp(x));
          break;
        case 'idat':
          if (idatLen) out.push(makeBox('idat', concat(idatParts)));
          break;
        default:
          out.push(r.sub(x.start, x.end));
      }
    }
    if (!irefDone) {
      const iref = buildIref();
      if (iref) out.push(iref);
    }
    if (!m.idat && idatLen) out.push(makeBox('idat', concat(idatParts)));
    if (!m.children.some((c) => c.type === 'iloc')) out.push(buildIloc(mdatStart));
    return fullBoxBytes('meta', 0, 0, concat(out));
  };

  const mdatHeader = mdatLen + 8 > 0xffffffff ? 16 : 8;
  const mdatBox = (): Uint8Array => {
    const head = new Uint8Array(mdatHeader);
    const v = new DataView(head.buffer);
    if (mdatHeader === 8) v.setUint32(0, mdatLen + 8);
    else {
      v.setUint32(0, 1);
      v.setUint32(8, Math.floor((mdatLen + 16) / 0x100000000));
      v.setUint32(12, (mdatLen + 16) % 0x100000000);
    }
    head.set(asciiBytes('mdat'), 4);
    return concat([head, ...mdatParts]);
  };

  // Lay out the top level with a provisional meta to find where the new mdat starts.
  const layout = (meta: Uint8Array): { pieces: Array<Uint8Array | 'mdat'>; mdatStart: number } => {
    const pieces: Array<Uint8Array | 'mdat'> = [];
    let pos = 0;
    let mdatStart = 0;
    let mdatDone = false;
    for (const x of top) {
      if (x.type === 'meta') {
        pieces.push(meta);
        pos += meta.length;
      } else if (x.type === 'mdat') {
        if (mdatDone) continue;
        mdatDone = true;
        mdatStart = pos + mdatHeader;
        pieces.push('mdat');
        pos += mdatHeader + mdatLen;
      } else if (x.type === 'ftyp' || !plan.removedTop(x)) {
        // Empty padding is not copied.
        if ((x.type === 'free' || x.type === 'skip') && r.sub(x.body, x.end).every((v) => v === 0)) continue;
        const raw = r.sub(x.start, x.end);
        pieces.push(raw);
        pos += raw.length;
      }
    }
    return { pieces, mdatStart };
  };
  const first = layout(buildMeta(0));
  const meta = buildMeta(first.mdatStart);
  const final = layout(meta);
  if (final.mdatStart !== first.mdatStart) throw new Error('HEIF layout changed');
  const out = final.pieces.map((p) => (p === 'mdat' ? mdatBox() : p));
  if (plan.tail) out.push(plan.tail);
  return concat(out);
}

function readIpmaEntries(r: Region, box: Box, version: number, flags: number): Map<number, Assoc[]> {
  const map = new Map<number, Assoc[]>();
  let p = box.body + 4;
  const n = r.u32(p);
  p += 4;
  for (let i = 0; i < n; i++) {
    const id = version < 1 ? r.u16(p) : r.u32(p);
    p += version < 1 ? 2 : 4;
    const count = r.u8(p++);
    const list: Assoc[] = [];
    for (let k = 0; k < count; k++) {
      if (flags & 1) {
        const v = r.u16(p);
        p += 2;
        list.push({ index: v & 0x7fff, essential: (v & 0x8000) !== 0 });
      } else {
        const v = r.u8(p++);
        list.push({ index: v & 0x7f, essential: (v & 0x80) !== 0 });
      }
    }
    map.set(id, list);
  }
  return map;
}

/** True when the file is a still image (an image sequence also has a `moov` box). */
export function isHeifStill(b: Uint8Array): boolean {
  const r = new Region(0, b);
  let o = 0;
  let meta = false;
  while (o < b.length) {
    const x = boxAt(r, o, b.length);
    if (!x) break;
    if (x.type === 'moov') return false;
    if (x.type === 'meta') meta = true;
    o = x.end;
  }
  return meta;
}
