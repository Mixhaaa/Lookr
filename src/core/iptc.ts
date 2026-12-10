// Photoshop image resources (JPEG APP13) and the IPTC-IIM records inside them.

import { ascii, concat, decodeLatin1, decodeText, hasAscii, isValidUtf8, u16be, u32be } from './bytes';
import { detectGenerationText } from './ai';
import { findSecrets } from './secrets';
import type { Field, Kind, NoteCode } from './types';

export const PHOTOSHOP_HEADER = 'Photoshop 3.0\0';

interface Resource {
  sig: string;
  id: number;
  name: Uint8Array; // raw Pascal string incl. length byte and padding
  data: Uint8Array;
}

interface Dataset {
  record: number;
  dataset: number;
  data: Uint8Array;
}

export interface ParsedPhotoshop {
  resources: Resource[];
  iptc?: Dataset[];
  utf8: boolean;
}

export function parsePhotoshop(payload: Uint8Array): ParsedPhotoshop {
  let o = hasAscii(payload, PHOTOSHOP_HEADER) ? PHOTOSHOP_HEADER.length : 0;
  const resources: Resource[] = [];
  while (o + 12 <= payload.length) {
    const sig = ascii(payload, o, o + 4);
    if (!/^(8BIM|PHUT|AgHg|DCSR|MeSa)$/.test(sig)) break;
    const id = u16be(payload, o + 4);
    const nameLen = payload[o + 6];
    let nameTotal = 1 + nameLen;
    if (nameTotal % 2) nameTotal++;
    const name = payload.slice(o + 6, o + 6 + nameTotal);
    const sizePos = o + 6 + nameTotal;
    if (sizePos + 4 > payload.length) break;
    const size = u32be(payload, sizePos);
    const dataPos = sizePos + 4;
    if (dataPos + size > payload.length) break;
    resources.push({ sig, id, name, data: payload.slice(dataPos, dataPos + size) });
    o = dataPos + size + (size % 2);
  }
  const result: ParsedPhotoshop = { resources, utf8: false };
  const iptcRes = resources.find((r) => r.id === 0x0404);
  if (iptcRes) {
    result.iptc = parseIim(iptcRes.data);
    const charset = result.iptc.find((d) => d.record === 1 && d.dataset === 90);
    result.utf8 = !!charset && charset.data.length >= 3 && charset.data[0] === 0x1b && charset.data[1] === 0x25 && charset.data[2] === 0x47;
  }
  return result;
}

function parseIim(b: Uint8Array): Dataset[] {
  const out: Dataset[] = [];
  let o = 0;
  while (o + 5 <= b.length && b[o] === 0x1c) {
    const record = b[o + 1];
    const dataset = b[o + 2];
    let size = u16be(b, o + 3);
    let pos = o + 5;
    if (size & 0x8000) {
      const n = size & 0x7fff;
      if (n > 4 || pos + n > b.length) break;
      size = 0;
      for (let i = 0; i < n; i++) size = size * 256 + b[pos + i];
      pos += n;
    }
    if (pos + size > b.length) break;
    out.push({ record, dataset, data: b.slice(pos, pos + size) });
    o = pos + size;
  }
  return out;
}

const IIM: Record<number, [string, Kind]> = {
  0: ['RecordVersion', 'other'],
  5: ['ObjectName', 'description'],
  7: ['EditStatus', 'other'],
  10: ['Urgency', 'other'],
  12: ['SubjectReference', 'description'],
  15: ['Category', 'description'],
  20: ['SupplementalCategories', 'description'],
  22: ['FixtureIdentifier', 'other'],
  25: ['Keywords', 'description'],
  26: ['ContentLocationCode', 'location'],
  27: ['ContentLocationName', 'location'],
  30: ['ReleaseDate', 'dates'],
  35: ['ReleaseTime', 'dates'],
  37: ['ExpirationDate', 'dates'],
  38: ['ExpirationTime', 'dates'],
  40: ['SpecialInstructions', 'description'],
  55: ['DateCreated', 'dates'],
  60: ['TimeCreated', 'dates'],
  62: ['DigitalCreationDate', 'dates'],
  63: ['DigitalCreationTime', 'dates'],
  65: ['OriginatingProgram', 'software'],
  70: ['ProgramVersion', 'software'],
  75: ['ObjectCycle', 'other'],
  80: ['By-line', 'author'],
  85: ['By-lineTitle', 'author'],
  90: ['City', 'location'],
  92: ['Sub-location', 'location'],
  95: ['Province-State', 'location'],
  100: ['Country-PrimaryLocationCode', 'location'],
  101: ['Country-PrimaryLocationName', 'location'],
  103: ['OriginalTransmissionReference', 'other'],
  105: ['Headline', 'description'],
  110: ['Credit', 'author'],
  115: ['Source', 'author'],
  116: ['CopyrightNotice', 'author'],
  118: ['Contact', 'author'],
  120: ['Caption-Abstract', 'description'],
  122: ['Writer-Editor', 'author'],
  130: ['ImageType', 'other'],
  131: ['ImageOrientation', 'other'],
  135: ['LanguageIdentifier', 'other'],
};

const RESOURCES: Record<number, [string, Kind]> = {
  0x03e8: ['Photoshop2Info', 'other'],
  0x03ee: ['AlphaChannelNames', 'other'],
  0x03ef: ['DisplayInfo', 'other'],
  0x03f0: ['Caption', 'description'],
  0x03f1: ['BorderInfo', 'other'],
  0x03f2: ['BackgroundColor', 'other'],
  0x03f3: ['PrintFlags', 'other'],
  0x03f4: ['GrayscaleHalftoningInfo', 'other'],
  0x03f5: ['ColorHalftoningInfo', 'other'],
  0x03f6: ['DuotoneHalftoningInfo', 'other'],
  0x03f7: ['GrayscaleTransferFunc', 'other'],
  0x03f8: ['ColorTransferFuncs', 'other'],
  0x03fd: ['EPSOptions', 'other'],
  0x0400: ['TargetLayerID', 'other'],
  0x0402: ['LayersGroupInfo', 'other'],
  0x040d: ['GlobalAngle', 'other'],
  0x040f: ['ICC_Profile', 'other'],
  0x0410: ['Watermark', 'other'],
  0x0411: ['ICC_Untagged', 'other'],
  0x0412: ['EffectsVisible', 'other'],
  0x0413: ['SpotHalftone', 'other'],
  0x0415: ['UnicodeAlphaNames', 'other'],
  0x0416: ['IndexedColorTableCount', 'other'],
  0x0417: ['TransparentIndex', 'other'],
  0x0419: ['GlobalAltitude', 'other'],
  0x041b: ['WorkflowURL', 'author'],
  0x041d: ['AlphaIdentifiers', 'other'],
  0x0429: ['LayerComps', 'other'],
  0x042d: ['LayerSelectionIDs', 'other'],
  0x0430: ['LayerGroupsEnabledID', 'other'],
  0x0433: ['TimelineInfo', 'other'],
  0x0434: ['SheetDisclosure', 'other'],
  0x0436: ['OnionSkins', 'other'],
  0x0438: ['CountInfo', 'other'],
  0x043c: ['PathSelectionState', 'other'],
  0x1b58: ['ImageReadyVariables', 'other'],
  0x1b59: ['ImageReadyDataSets', 'other'],
  0x2710: ['PrintFlagsInfo', 'other'],
  0x03ed: ['ResolutionInfo', 'other'],
  0x0406: ['JPEG_Quality', 'software'],
  0x0408: ['GridGuidesInfo', 'other'],
  0x0409: ['PhotoshopThumbnail', 'thumbnail'],
  0x040a: ['CopyrightFlag', 'author'],
  0x040b: ['URL', 'author'],
  0x040c: ['PhotoshopThumbnail', 'thumbnail'],
  0x0414: ['DocumentSpecificIDs', 'software'],
  0x041a: ['Slices', 'other'],
  0x041e: ['URL_List', 'author'],
  0x0421: ['VersionInfo', 'software'],
  0x0422: ['EXIFInfo', 'other'],
  0x0424: ['XMP', 'other'],
  0x0425: ['IPTCDigest', 'other'],
  0x0426: ['PrintScale', 'other'],
  0x0428: ['PixelInfo', 'other'],
  0x043a: ['PrintInfo', 'other'],
  0x043b: ['PrintStyle', 'other'],
};

export function iimFieldId(prefix: string, index: number): string {
  return `${prefix}:iim${index}`;
}
export function resourceFieldId(prefix: string, index: number): string {
  return `${prefix}:res${index}`;
}

function iimText(d: Dataset, utf8: boolean): string {
  if (d.record === 2 && d.dataset === 0 && d.data.length === 2) return String(u16be(d.data, 0));
  return (utf8 || isValidUtf8(d.data) ? decodeText(d.data) : decodeLatin1(d.data)).replace(/\u0000+$/, '');
}

export function photoshopFields(p: ParsedPhotoshop, prefix: string): Field[] {
  const fields: Field[] = [];
  p.iptc?.forEach((d, i) => {
    if (d.record !== 2) return; // the envelope record (1:xx) follows the application record
    const [name, kind] = IIM[d.dataset] ?? [`IIM2:${d.dataset}`, 'other' as Kind];
    const value = iimText(d, p.utf8);
    const field: Field = { id: iimFieldId(prefix, i), kind, group: 'IPTC', key: name, value, secrets: findSecrets(value) };
    if (d.dataset === 120 || d.dataset === 5 || d.dataset === 105) {
      const gen = detectGenerationText('description', value);
      if (gen) {
        field.kind = 'ai-params';
        field.ai = gen;
      }
    }
    fields.push(field);
  });
  p.resources.forEach((r, i) => {
    if (r.id === 0x0404) return;
    if (r.id === 0x0425) return; // digest, handled automatically
    const [name, kind] = RESOURCES[r.id] ?? [`Resource0x${r.id.toString(16).padStart(4, '0')}`, 'other' as Kind];
    const field: Field = {
      id: resourceFieldId(prefix, i),
      kind,
      group: 'Photoshop',
      key: name,
      value: '',
      secrets: [],
      size: r.data.length,
    };
    if (r.id === 0x0421 && r.data.length > 9) {
      // version (4), hasRealMergedData (1), writer name (unicode string)…
      const len = u32be(r.data, 5);
      const start = 9;
      const bytes = r.data.subarray(start, Math.min(r.data.length, start + len * 2));
      field.value = new TextDecoder('utf-16be').decode(bytes).replace(/\u0000/g, '');
    } else if ((r.id === 0x040c || r.id === 0x0409) && r.data.length > 28) {
      const jpeg = r.data.subarray(28);
      if (jpeg[0] === 0xff && jpeg[1] === 0xd8) field.preview = { mime: 'image/jpeg', bytes: jpeg };
      field.value = 'JPEG';
    } else if (r.id === 0x040b || r.id === 0x041e || r.id === 0x041b || r.id === 0x03f0) {
      field.value = decodeText(r.data).replace(/[\u0000-\u001f]/g, '').trim();
      field.secrets = findSecrets(field.value);
    } else if (r.id === 0x040a && r.data.length >= 1) {
      field.value = r.data[0] ? 'true' : 'false';
    } else if (r.id >= 0x07d0 && r.id <= 0x0bb6) {
      // Saved paths (clipping paths): named outlines of what is in the picture.
      field.key = r.name[0] ? `Path: ${decodeLatin1(r.name.subarray(1, 1 + r.name[0]))}` : 'Path';
      field.kind = 'other';
    }
    fields.push(field);
  });
  return fields;
}

function encodeIim(list: Dataset[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const d of list) {
    if (d.data.length > 0x7fff) {
      const head = new Uint8Array([0x1c, d.record, d.dataset, 0x80, 0x04, 0, 0, 0, 0]);
      const n = d.data.length;
      head[5] = (n >>> 24) & 0xff;
      head[6] = (n >>> 16) & 0xff;
      head[7] = (n >>> 8) & 0xff;
      head[8] = n & 0xff;
      parts.push(head, d.data);
    } else {
      parts.push(new Uint8Array([0x1c, d.record, d.dataset, (d.data.length >>> 8) & 0xff, d.data.length & 0xff]), d.data);
    }
  }
  return concat(parts);
}

function encodeResources(list: Resource[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const r of list) {
    const head = new Uint8Array(4 + 2);
    for (let i = 0; i < 4; i++) head[i] = r.sig.charCodeAt(i);
    head[4] = (r.id >>> 8) & 0xff;
    head[5] = r.id & 0xff;
    const size = new Uint8Array(4);
    const n = r.data.length;
    size[0] = (n >>> 24) & 0xff;
    size[1] = (n >>> 16) & 0xff;
    size[2] = (n >>> 8) & 0xff;
    size[3] = n & 0xff;
    parts.push(head, r.name, size, r.data);
    if (n % 2) parts.push(new Uint8Array(1));
  }
  return concat(parts);
}

/**
 * Rebuilds the APP13 payload without removed fields.
 * Returns `undefined` if nothing changes and `null` if nothing is left.
 */
export function rewritePhotoshop(
  p: ParsedPhotoshop,
  prefix: string,
  removed: (id: string) => boolean,
  notes: Set<NoteCode>,
): Uint8Array | null | undefined {
  let iptcChanged = false;
  let iptc = p.iptc;
  if (iptc) {
    const kept = iptc.filter((d, i) => d.record !== 2 || !removed(iimFieldId(prefix, i)));
    // Keep the envelope (charset) only if application records remain.
    const finalList = kept.some((d) => d.record === 2) ? kept : [];
    iptcChanged = finalList.length !== iptc.length;
    iptc = finalList;
  }
  let changed = iptcChanged;
  const resources: Resource[] = [];
  p.resources.forEach((r, i) => {
    if (r.id === 0x0404) {
      if (iptc && iptc.length) resources.push(iptcChanged ? { ...r, data: encodeIim(iptc) } : r);
      return;
    }
    if (r.id === 0x0425) {
      // The digest is a hash of the IPTC block: it is only valid if that block is unchanged.
      if (!iptcChanged && iptc && iptc.length) resources.push(r);
      else if (iptcChanged && iptc && iptc.length) notes.add('iptc-digest-dropped');
      return;
    }
    if (removed(resourceFieldId(prefix, i))) {
      changed = true;
      return;
    }
    resources.push(r);
  });
  if (!changed) return undefined;
  if (!resources.length) return null;
  return concat([new Uint8Array([...PHOTOSHOP_HEADER].map((c) => c.charCodeAt(0))), encodeResources(resources)]);
}
