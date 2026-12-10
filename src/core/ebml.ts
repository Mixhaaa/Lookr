// Matroska and WebM videos, read only: title, the apps that wrote the file, its date, tags,
// track names and attached files. Only the elements that hold them are read.

import type { Source } from './source';
import type { Tag } from './audiotags';
import type { Kind } from './types';

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  SeekHead: 0x114d9b74,
  Seek: 0x4dbb,
  SeekID: 0x53ab,
  SeekPosition: 0x53ac,
  Info: 0x1549a966,
  Title: 0x7ba9,
  MuxingApp: 0x4d80,
  WritingApp: 0x5741,
  DateUTC: 0x4461,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  Name: 0x536e,
  Tags: 0x1254c367,
  Tag: 0x7373,
  SimpleTag: 0x67c8,
  TagName: 0x45a3,
  TagString: 0x4487,
  Attachments: 0x1941a469,
  AttachedFile: 0x61a7,
  FileName: 0x466e,
  FileMimeType: 0x4660,
  FileDescription: 0x467e,
  Cluster: 0x1f43b675,
};

interface El {
  id: number;
  start: number;
  /** Start of the data. */
  data: number;
  /** End of the data (Infinity when the size is unknown). */
  end: number;
}

function vint(b: Uint8Array, p: number, keepMarker: boolean): [number, number] | undefined {
  const first = b[p];
  if (first === undefined || first === 0) return undefined;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || p + len > b.length) return undefined;
  let v = keepMarker ? first : first & (0xff >> len);
  let allOnes = v === (0xff >> len);
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return [allOnes && !keepMarker ? Infinity : v, len];
}

function children(b: Uint8Array, base: number, from: number, to: number): El[] {
  const out: El[] = [];
  let p = from;
  while (p < Math.min(to, b.length) && out.length < 10_000) {
    const id = vint(b, p, true);
    if (!id || id[1] > 4) break;
    const size = vint(b, p + id[1], false);
    if (!size) break;
    const data = p + id[1] + size[1];
    out.push({ id: id[0], start: base + p, data: base + data, end: base + data + size[0] });
    if (size[0] === Infinity) break;
    p = data + size[0];
  }
  return out;
}

const uint = (b: Uint8Array) => b.reduce((v, x) => v * 256 + x, 0);
const utf8 = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0+$/, '');

const TAG_KIND: Array<[RegExp, Kind]> = [
  [/^(TITLE|SUBTITLE|COMMENT|DESCRIPTION|SYNOPSIS|SUMMARY|KEYWORDS|GENRE|PART_NUMBER|SHOW|EPISODE)$/, 'description'],
  [/^(ARTIST|LEAD_PERFORMER|DIRECTOR|PRODUCER|COMPOSER|WRITTEN_BY|COPYRIGHT|PUBLISHER|ENCODED_BY|AUTHOR|ACTOR|CONDUCTOR|EDITED_BY)$/, 'author'],
  [/^(DATE_RECORDED|DATE_RELEASED|DATE_ENCODED|DATE_TAGGED|DATE_DIGITIZED|DATE_WRITTEN|DATE|CREATION_TIME)$/, 'dates'],
  [/^(ENCODER|ENCODER_SETTINGS|WRITING_APP|MUXING_APP|SOFTWARE)$/, 'software'],
  [/^(RECORDING_LOCATION|COMPOSITION_LOCATION|LOCATION|LOCATION-ENG)$/, 'location'],
  [/^(DURATION|BPS|NUMBER_OF_FRAMES|NUMBER_OF_BYTES|_STATISTICS_.*|HANDLER_NAME|VENDOR_ID|LANGUAGE)$/, 'technical'],
];

function tagKind(name: string): Kind {
  for (const [re, k] of TAG_KIND) if (re.test(name.toUpperCase())) return k;
  return 'other';
}

const MAX = 4 * 1024 * 1024;

export async function readMatroskaTags(src: Source): Promise<Tag[]> {
  const tags: Tag[] = [];
  const where = 'Matroska';
  const head = await src.read(0, Math.min(src.size, 64 * 1024));
  const top = children(head, 0, 0, head.length);
  const seg = top.find((e) => e.id === ID.Segment);
  if (!seg) return tags;
  const segData = seg.data;

  // Positions of the elements, from the seek index and from what follows the segment start.
  const found = new Map<number, number>();
  for (const e of children(head, 0, segData, head.length)) {
    if (!found.has(e.id)) found.set(e.id, e.start);
    if (e.id === ID.SeekHead && e.end <= head.length) {
      for (const s of children(head, 0, e.data, e.end).filter((x) => x.id === ID.Seek)) {
        const kids = children(head, 0, s.data, s.end);
        const sid = kids.find((k) => k.id === ID.SeekID);
        const pos = kids.find((k) => k.id === ID.SeekPosition);
        if (sid && pos) {
          const target = uint(head.subarray(sid.data, sid.end));
          if (!found.has(target)) found.set(target, segData + uint(head.subarray(pos.data, pos.end)));
        }
      }
    }
    if (e.id === ID.Cluster) break;
  }

  const element = async (id: number): Promise<{ b: Uint8Array; el: El } | undefined> => {
    const at = found.get(id);
    if (at === undefined || at >= src.size) return undefined;
    const h = await src.read(at, 16);
    const el = children(h, at, 0, h.length)[0];
    if (!el || el.id !== id) return undefined;
    const len = Math.min(el.end === Infinity ? MAX : el.end - el.data, MAX);
    return { b: await src.read(el.data, len), el };
  };

  const info = await element(ID.Info);
  if (info) {
    for (const e of children(info.b, 0, 0, info.b.length)) {
      const v = info.b.subarray(e.data, Math.min(e.end, info.b.length));
      if (e.id === ID.Title) tags.push({ key: 'Title', value: utf8(v), kind: 'description', where });
      else if (e.id === ID.MuxingApp) tags.push({ key: 'MuxingApp', value: utf8(v), kind: 'software', where });
      else if (e.id === ID.WritingApp) tags.push({ key: 'WritingApp', value: utf8(v), kind: 'software', where });
      else if (e.id === ID.DateUTC && v.length === 8) {
        // Nanoseconds since 2001-01-01, signed.
        const view = new DataView(v.buffer, v.byteOffset, 8);
        const ms = Number(view.getBigInt64(0) / 1_000_000n) + Date.UTC(2001, 0, 1);
        tags.push({ key: 'DateUTC', value: new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'), kind: 'dates', where });
      }
    }
  }

  const tracks = await element(ID.Tracks);
  if (tracks) {
    for (const t of children(tracks.b, 0, 0, tracks.b.length).filter((e) => e.id === ID.TrackEntry)) {
      const name = children(tracks.b, 0, t.data, Math.min(t.end, tracks.b.length)).find((e) => e.id === ID.Name);
      if (name) tags.push({ key: 'TrackName', value: utf8(tracks.b.subarray(name.data, name.end)), kind: 'other', where });
    }
  }

  const tagsEl = await element(ID.Tags);
  if (tagsEl) {
    const b = tagsEl.b;
    const simple = (from: number, to: number) => {
      for (const s of children(b, 0, from, to).filter((e) => e.id === ID.SimpleTag)) {
        const kids = children(b, 0, s.data, Math.min(s.end, b.length));
        const name = kids.find((k) => k.id === ID.TagName);
        const value = kids.find((k) => k.id === ID.TagString);
        if (name && value) {
          const key = utf8(b.subarray(name.data, name.end));
          tags.push({ key, value: utf8(b.subarray(value.data, Math.min(value.end, b.length))), kind: tagKind(key), where });
        }
        simple(s.data, Math.min(s.end, b.length));
      }
    };
    for (const t of children(b, 0, 0, b.length).filter((e) => e.id === ID.Tag)) simple(t.data, Math.min(t.end, b.length));
  }

  const att = await element(ID.Attachments);
  if (att) {
    for (const f of children(att.b, 0, 0, att.b.length).filter((e) => e.id === ID.AttachedFile)) {
      const kids = children(att.b, 0, f.data, Math.min(f.end, att.b.length));
      const get = (id: number) => {
        const k = kids.find((x) => x.id === id);
        return k ? utf8(att.b.subarray(k.data, Math.min(k.end, att.b.length))) : '';
      };
      const mime = get(ID.FileMimeType);
      const kind: Kind = /^image\//.test(mime) ? 'thumbnail' : /font|truetype|opentype/.test(mime) ? 'technical' : 'hidden';
      tags.push({ key: 'Attachment', value: [get(ID.FileName), mime, get(ID.FileDescription)].filter(Boolean).join(' · '), kind, where });
    }
  }
  return tags.filter((t) => t.value);
}

