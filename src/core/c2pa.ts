// C2PA (Content Credentials): reads the JUMBF manifest store and summarizes it.
// This is a reader for display only. It does not validate signatures.

import { ascii, concat, decodeUtf8, u16be, u32be } from './bytes';
import { decodeCbor, get, str, untag, type CborValue } from './cbor';
import { certificateNames } from './der';
import { detectAiTool, isCaptureSourceType, strongestSourceType } from './ai';
import { findSecrets } from './secrets';
import type { C2paAction, C2paManifest, C2paSummary, Field, Kind, Preview, SecretMatch } from './types';

export interface JBox {
  type: string;
  label?: string;
  uuid?: string;
  children: JBox[];
  data?: Uint8Array;
}

function parseBoxes(b: Uint8Array, start: number, end: number, depth: number): JBox[] {
  const out: JBox[] = [];
  let o = start;
  while (o + 8 <= end) {
    let size = u32be(b, o);
    const type = ascii(b, o + 4, o + 8);
    let header = 8;
    if (size === 1) {
      if (o + 16 > end) break;
      size = u32be(b, o + 8) * 2 ** 32 + u32be(b, o + 12);
      header = 16;
    } else if (size === 0) size = end - o;
    if (size < header || o + size > end) break;
    const cs = o + header;
    const ce = o + size;
    if (type === 'jumb' && depth < 16) {
      const box: JBox = { type, children: [] };
      const inner = parseBoxes(b, cs, ce, depth + 1);
      for (const c of inner) {
        if (c.type === 'jumd' && c.data) {
          const d = c.data;
          if (d.length >= 17) {
            box.uuid = Array.from(d.subarray(0, 16), (x) => x.toString(16).padStart(2, '0')).join('');
            const toggles = d[16];
            if (toggles & 0x02) {
              let e = 17;
              while (e < d.length && d[e] !== 0) e++;
              box.label = decodeUtf8(d.subarray(17, e));
            }
          }
        } else box.children.push(c);
      }
      out.push(box);
    } else {
      out.push({ type, children: [], data: b.subarray(cs, ce) });
    }
    o = ce;
  }
  return out;
}

export function parseJumbf(b: Uint8Array): JBox[] {
  return parseBoxes(b, 0, b.length, 0);
}

export function isC2paStore(boxes: JBox[]): boolean {
  return boxes.some((x) => x.type === 'jumb' && (x.label === 'c2pa' || x.uuid?.startsWith('63327061')));
}

/** Reassembles the JUMBF boxes split across JPEG APP11 segments (payloads start with "JP"). */
export function joinApp11(payloads: Uint8Array[]): Uint8Array[] {
  const groups = new Map<number, Array<{ seq: number; data: Uint8Array }>>();
  for (const p of payloads) {
    if (p.length < 16 || p[0] !== 0x4a || p[1] !== 0x50) continue;
    const en = u16be(p, 2);
    const seq = u32be(p, 4);
    const list = groups.get(en) ?? [];
    list.push({ seq, data: p.subarray(8) });
    groups.set(en, list);
  }
  const out: Uint8Array[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => a.seq - b.seq);
    const parts = list.map((x, i) => {
      if (i === 0) return x.data;
      const header = u32be(x.data, 0) === 1 ? 16 : 8;
      return x.data.subarray(header);
    });
    out.push(concat(parts));
  }
  return out;
}

const child = (box: JBox | undefined, pred: (label: string) => boolean): JBox | undefined =>
  box?.children.find((c) => c.type === 'jumb' && !!c.label && pred(c.label));

function content(box: JBox | undefined, type: string): Uint8Array | undefined {
  return box?.children.find((c) => c.type === type)?.data;
}

function cborOf(box: JBox | undefined, strings: string[]): CborValue {
  const data = content(box, 'cbor');
  if (!data) return undefined;
  try {
    return decodeCbor(data, (s) => strings.push(s));
  } catch {
    return undefined;
  }
}

function jsonOf(box: JBox | undefined, strings: string[]): unknown {
  const data = content(box, 'json');
  if (!data) return undefined;
  const text = decodeUtf8(data);
  strings.push(text);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function agentName(v: CborValue): string | undefined {
  if (typeof v === 'string') return v;
  const name = str(get(v, 'name'));
  const version = str(get(v, 'version'));
  return name ? (version ? `${name} ${version}` : name) : undefined;
}

function generatorOf(claim: CborValue): string | undefined {
  const info = get(claim, 'claim_generator_info');
  if (Array.isArray(info) && info.length) return agentName(info[0]);
  if (info instanceof Map) return agentName(info);
  return str(get(claim, 'claim_generator'))?.split(/\s+/)[0]?.replace(/\//g, ' ');
}

function signerOf(sig: CborValue): { signer?: string; issuer?: string } {
  const cose = untag(sig);
  if (!Array.isArray(cose) || cose.length < 2) return {};
  const headers: CborValue[] = [];
  if (cose[0] instanceof Uint8Array && cose[0].length) {
    try {
      headers.push(decodeCbor(cose[0]));
    } catch {
      /* ignore */
    }
  }
  headers.push(cose[1]);
  for (const h of headers) {
    const chain = get(h, 33) ?? get(h, 'x5chain');
    const first = Array.isArray(chain) ? chain[0] : chain;
    if (first instanceof Uint8Array) {
      const names = certificateNames(first);
      if (names) {
        return {
          signer: names.subject.O ?? names.subject.CN,
          issuer: names.issuer.O ?? names.issuer.CN,
        };
      }
    }
  }
  return {};
}

function previewOf(box: JBox): Preview | undefined {
  const desc = content(box, 'bfdb');
  const data = content(box, 'bidb');
  if (!data) return undefined;
  let mime = 'image/jpeg';
  if (desc && desc.length > 1) {
    let e = 1;
    while (e < desc.length && desc[e] !== 0) e++;
    mime = decodeUtf8(desc.subarray(1, e)) || mime;
  } else if (box.label?.endsWith('.png')) mime = 'image/png';
  if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) return undefined;
  return { mime, bytes: data };
}

const LOCATION_KEYS = /"?(?:exif:)?GPS(?:Latitude|Longitude)|LocationCreated|LocationShown|"latitude"|"longitude"/i;

export interface C2paDetails {
  summary: C2paSummary;
  sourceType?: string;
  capture: boolean;
  tools: string[];
  secrets: SecretMatch[];
  /** Kinds of personal data inside the manifests (identity, location, source files…). */
  personal: Kind[];
}

export function summarizeC2pa(jumbf: Uint8Array[]): C2paDetails {
  const summary: C2paSummary = { manifests: [], thumbnails: [], size: jumbf.reduce((n, x) => n + x.length, 0) };
  const strings: string[] = [];
  // Digital source types per manifest: the active (last) manifest describes this file.
  const dsts: string[][] = [];
  const tools = new Set<string>();
  const personal = new Set<Kind>();
  let capture = false;
  try {
    for (const raw of jumbf) {
      const boxes = parseJumbf(raw);
      const store = boxes.find((x) => x.type === 'jumb' && (x.label === 'c2pa' || x.uuid?.startsWith('63327061')));
      if (!store) continue;
      for (const m of store.children) {
        if (m.type !== 'jumb') continue;
        const manifest: C2paManifest = {
          label: m.label ?? '',
          actions: [],
          ingredients: [],
          assertions: [],
          hasThumbnail: false,
          hasIdentity: false,
          hasLocation: false,
          hasSoftBinding: false,
        };
        const own: string[] = [];
        dsts.push(own);
        const claim = cborOf(child(m, (l) => l.startsWith('c2pa.claim')), strings);
        manifest.generator = generatorOf(claim);
        manifest.title = str(get(claim, 'dc:title'));
        manifest.format = str(get(claim, 'dc:format'));
        Object.assign(manifest, signerOf(cborOf(child(m, (l) => l === 'c2pa.signature'), strings)));
        const assertions = child(m, (l) => l === 'c2pa.assertions');
        for (const a of assertions?.children ?? []) {
          if (a.type !== 'jumb' || !a.label) continue;
          const label = a.label;
          manifest.assertions.push(label);
          if (label.startsWith('c2pa.actions')) {
            const list = get(cborOf(a, strings), 'actions');
            if (Array.isArray(list)) {
              for (const it of list) {
                const action: C2paAction = { action: str(get(it, 'action')) ?? '?' };
                const dst = str(get(it, 'digitalSourceType'));
                if (dst) {
                  action.digitalSourceType = dst;
                  own.push(dst);
                  if (action.action === 'c2pa.created' && isCaptureSourceType(dst)) capture = true;
                }
                action.softwareAgent = agentName(get(it, 'softwareAgent'));
                action.when = str(get(it, 'when'));
                manifest.actions.push(action);
              }
            }
          } else if (label.startsWith('c2pa.ingredient')) {
            const ing = cborOf(a, strings);
            let title = str(get(ing, 'dc:title')) ?? str(get(ing, 'title'));
            if (!title && ing === undefined) {
              const json = jsonOf(a, strings) as Record<string, unknown> | undefined;
              const t = json?.['dc:title'] ?? json?.title;
              if (typeof t === 'string') title = t;
            }
            if (title) manifest.ingredients.push(title);
          } else if (label.startsWith('c2pa.thumbnail')) {
            manifest.hasThumbnail = true;
            // A thumbnail of a source file can show the image before it was edited.
            if (label.startsWith('c2pa.thumbnail.ingredient')) personal.add('thumbnail');
            const p = previewOf(a);
            if (p) summary.thumbnails.push(p);
          } else if (label.startsWith('cawg.identity') || label.startsWith('stds.identity')) {
            manifest.hasIdentity = true;
          } else if (label.startsWith('c2pa.soft-binding')) {
            manifest.hasSoftBinding = true;
          } else if (/^(stds\.exif|c2pa\.metadata|stds\.iptc|stds\.schema-org|cawg\.metadata)/.test(label)) {
            const before = strings.length;
            const json = jsonOf(a, strings);
            if (json === undefined) cborOf(a, strings);
            const text = strings.slice(before).join(' ');
            if (LOCATION_KEYS.test(text)) manifest.hasLocation = true;
          }
        }
        if (manifest.hasIdentity) personal.add('author');
        if (manifest.hasLocation) personal.add('location');
        if (manifest.ingredients.length) personal.add('description');
        for (const name of [manifest.generator, manifest.signer, ...manifest.actions.map((x) => x.softwareAgent)]) {
          const tool = name ? detectAiTool(name) : undefined;
          if (tool) tools.add(tool);
        }
        summary.manifests.push(manifest);
      }
    }
  } catch (e) {
    summary.error = e instanceof Error ? e.message : String(e);
  }
  summary.active = summary.manifests[summary.manifests.length - 1]?.label;
  // An edit of an AI image without a new source type still contains AI content: fall back to the ingredients.
  const sourceType = strongestSourceType(dsts[dsts.length - 1] ?? []) ?? strongestSourceType(dsts.flat());
  const secrets = findSecrets(strings.join('\n')).filter((s) => s.type !== 'email' || !/@(?:adobe|openai|google|microsoft)\./i.test(s.masked));
  return { summary, sourceType, capture: capture && !sourceType, tools: [...tools], secrets, personal: [...personal] };
}

export function c2paField(id: string, details: C2paDetails, where: string): Field {
  const active = details.summary.manifests[details.summary.manifests.length - 1];
  const parts = [active?.signer, active?.generator, details.sourceType?.split('/').pop()].filter(Boolean);
  return {
    id,
    kind: 'c2pa',
    group: 'C2PA',
    key: 'Content Credentials',
    value: parts.join(' · ') || 'C2PA',
    where,
    secrets: details.secrets,
    size: details.summary.size,
    contains: details.personal.length ? details.personal : undefined,
    ai: details.sourceType || details.tools.length ? { source: 'c2pa', tool: details.tools[0], digitalSourceType: details.sourceType } : undefined,
  };
}
