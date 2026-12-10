// Files Lookr cannot clean are inspected, read only: what they really are, and the personal data,
// keys and paths inside them. The fixtures are made by scripts/make_fixtures.py (folder `other`).

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { bytesSource, extensionMismatch, fileType, inspectFile, misleadingName, typeOfExtension, type Inspection, type Kind } from '../src/core';
import { FIXTURES, rng } from './helpers';

const OTHER = join(FIXTURES, 'other');
const OTHER_NAMES = readdirSync(OTHER).sort();

function inspect(name: string, bytes?: Uint8Array): Promise<Inspection> {
  return inspectFile(bytesSource(bytes ?? new Uint8Array(readFileSync(join(OTHER, name)))), name);
}

function value(r: Inspection, key: string, where?: string): string | undefined {
  return r.fields.find((f) => f.key === key && (where === undefined || f.where === where))?.value;
}

function kindOf(r: Inspection, key: string): Kind | undefined {
  return r.fields.find((f) => f.key === key)?.kind;
}

/** Every secret found, in fields and in the content, as `type`. */
function secretTypes(r: Inspection): Set<string> {
  return new Set([...r.fields.flatMap((f) => f.secrets), ...r.content.flatMap((c) => c.secrets)].map((s) => s.type));
}

const text = (s: string) => new TextEncoder().encode(s);

describe('documents', () => {
  it('PDF: information, older information, XMP, comments, attachments, script and photos', async () => {
    const r = await inspect('document.pdf');
    expect(r.type.id).toBe('pdf');
    expect(value(r, 'Title', 'Info')).toBe('Cumpleaños de Lucía'); // octal escapes
    expect(value(r, 'Author', 'Info')).toBe('María López'); // UTF-16 hex string
    expect(value(r, 'Producer', 'Info')).toBe('Microsoft® Word para Microsoft 365'); // indirect reference
    expect(value(r, 'CreationDate', 'Info')).toBe('2026-05-01 10:20:30 +02:00');
    expect(value(r, 'Company', 'Info')).toBe('Fotos María SL'); // custom key
    // An earlier save left another author behind, inside a compressed object stream.
    expect(value(r, 'Author', 'Info · obj 12')).toBe('Lucía Gómez');
    expect(value(r, 'Producer', 'Info · obj 12')).toBe('Old Producer 1.0');
    expect(r.fields.find((f) => f.group === 'XMP' && f.key === 'dc:creator')?.value).toBe('María López');
    expect(value(r, 'CommentAuthors')).toBe('Juan Pérez');
    const comments = r.fields.find((f) => f.key === 'Comments');
    expect(comments?.value).toContain('factura.pdf');
    expect(comments?.secrets.map((s) => s.type)).toContain('home-path');
    expect(value(r, 'Attachments')).toBe('notas.txt');
    expect(kindOf(r, 'Attachments')).toBe('hidden');
    expect(r.warnings).toContain('pdf-javascript');
    // The photo inside keeps its GPS position.
    const photo = r.fields.find((f) => f.key === 'Image 1');
    expect(photo?.kind).toBe('location');
    expect(photo?.contains).toEqual(expect.arrayContaining(['location', 'author', 'device']));
    expect(photo?.preview?.mime).toBe('image/jpeg');
    expect(r.location?.lat).toBeCloseTo(40.41883, 4);
    expect(r.location?.lon).toBeCloseTo(-3.7035, 4);
  });

  it('Word: properties, people, accounts, template path, thumbnail and photo', async () => {
    const r = await inspect('report.docx');
    expect(r.type.id).toBe('docx');
    expect(value(r, 'dc:creator')).toBe('María López');
    expect(value(r, 'cp:lastModifiedBy')).toBe('Juan Pérez');
    expect(value(r, 'dcterms:created')).toBe('2026-05-01 08:20:30 UTC');
    expect(value(r, 'Company')).toBe('Fotos María SL');
    expect(kindOf(r, 'Company')).toBe('author');
    expect(value(r, 'TotalTime')).toBe('42 min');
    expect(value(r, 'Cliente', 'custom.xml')).toBe('Lucía Gómez');
    expect(value(r, 'CommentAuthors')).toBe('María López (2)');
    expect(value(r, 'RevisionAuthors')).toBe('Juan Pérez');
    expect(value(r, 'Accounts')).toContain('maria.lopez@empresa.invalid');
    expect(value(r, 'AttachedTemplate')).toContain('C:\\Users\\maria\\');
    expect(r.fields.find((f) => f.key === 'AttachedTemplate')?.secrets.map((s) => s.type)).toContain('home-path');
    const thumb = r.fields.find((f) => f.key === 'Thumbnail');
    expect(thumb?.kind).toBe('thumbnail');
    expect(thumb?.value).toBe('JPEG · 48×36');
    expect(thumb?.preview?.mime).toBe('image/jpeg');
    expect(r.fields.find((f) => f.key === 'word/media/image1.jpeg')?.kind).toBe('location');
    expect(r.warnings).toEqual([]);
  });

  it('Excel with macros: saved path, external link, key in a cell', async () => {
    const r = await inspect('budget.xlsm');
    expect(r.type.family).toBe('spreadsheet');
    expect(r.warnings).toContain('macros');
    expect(value(r, 'absPath')).toBe('C:\\Users\\maria\\Documents\\Presupuestos\\');
    expect(value(r, 'ExternalLink')).toContain('Ventas%202026.xlsx');
    expect(value(r, 'CommentAuthors')).toBe('María López');
    expect(r.content.find((c) => c.where === 'xl/sharedStrings.xml')?.secrets.map((s) => s.type)).toEqual(['google-api-key']);
  });

  it('OpenDocument: metadata, template, comment authors, macros and thumbnail', async () => {
    const r = await inspect('notes.odt');
    expect(r.type.id).toBe('odt');
    expect(value(r, 'meta:initial-creator')).toBe('María López');
    expect(value(r, 'meta:printed-by')).toBe('María López');
    expect(value(r, 'meta:generator')).toMatch(/^LibreOffice/);
    expect(value(r, 'Cliente')).toBe('Lucía Gómez');
    expect(value(r, 'meta:template')).toBe('file:///home/maria/Plantillas/Carta.ott');
    expect(value(r, 'CommentAuthors')).toBe('María López, Juan Pérez');
    expect(value(r, 'Thumbnail')).toMatch(/^PNG · \d+×\d+$/);
    expect(r.warnings).toContain('macros');
  });

  it('Word 97–2003: summary information, company, macros and paths in the text', async () => {
    const r = await inspect('legacy.doc');
    expect(r.type.id).toBe('doc');
    expect(value(r, 'Author')).toBe('María López');
    expect(value(r, 'LastAuthor')).toBe('Juan Pérez');
    expect(value(r, 'Title')).toBe('Cumpleaños de Lucía');
    expect(value(r, 'Company')).toBe('Fotos María SL');
    expect(value(r, 'Manager')).toBe('Lucía Gómez');
    expect(value(r, 'CreateDate')).toBe('2026-05-01 08:20:30 UTC');
    expect(kindOf(r, 'Pages')).toBe('technical');
    expect(r.warnings).toContain('macros');
    expect(r.content.find((c) => c.where === 'strings')?.secrets.map((s) => s.type)).toContain('home-path');
  });

  it('email: decoded senders and subject, the route it took, a key in the body', async () => {
    const r = await inspect('mail.eml');
    expect(r.type.id).toBe('eml');
    expect(value(r, 'From')).toBe('María López <maria.lopez@fotos-maria.invalid>');
    expect(value(r, 'Subject')).toBe('Cumpleaños de Lucía');
    expect(kindOf(r, 'Received')).toBe('hidden');
    expect(value(r, 'X-Mailer')).toBe('Apple Mail (2.3774.600.62)');
    const body = r.content.find((c) => c.where === 'text')?.secrets.map((s) => s.type);
    expect(body).toEqual(expect.arrayContaining(['google-api-key', 'home-path']));
    // What the headers already show is not repeated in the content.
    expect(body).not.toContain('email');
  });

  it('settings file: keys and paths', async () => {
    const r = await inspect('settings.env');
    expect(r.type.family).toBe('text');
    expect(r.fields).toEqual([]);
    expect([...secretTypes(r)].sort()).toEqual(['google-api-key', 'home-path', 'openai-key']);
    // Keys are never shown whole.
    for (const s of r.content[0].secrets) expect(s.masked).toContain('…');
  });
});

describe('archives', () => {
  it('ZIP made on a Mac: hidden files, download link, key in a project, photo, comment', async () => {
    const r = await inspect('archive.zip');
    expect(r.type.id).toBe('zip');
    expect(value(r, 'Comment')).toBe('Fotos del cumpleaños de María');
    expect(value(r, 'Modified')).toBe('2026-05-01 10:20 – 2026-05-03 18:02');
    expect(r.warnings).toContain('mac-metadata');
    expect(kindOf(r, '__MACOSX')).toBe('hidden');
    const where = (type: string) => r.content.filter((c) => c.secrets.some((s) => s.type === type)).map((c) => c.where);
    expect(where('private-link')).toEqual(['__MACOSX/Users/maria/Desktop/fotos/._IMG_2041.jpg']);
    expect(where('anthropic-key')).toEqual(['proyecto/.env']);
    expect(where('home-path')).toEqual(['proyecto/notas.txt']);
    expect(r.fields.find((f) => f.key === 'Users/maria/Desktop/fotos/IMG_2041.jpg')?.kind).toBe('location');
    expect(r.location).toBeDefined();
  });

  it('tar made on a Mac: owners, dates, where a file was downloaded from, a key, a photo', async () => {
    const r = await inspect('archive.tar');
    expect(r.type.id).toBe('tar');
    expect(value(r, 'Owner')).toBe('maria, staff');
    expect(value(r, 'Modified')).toBe('2026-05-01 08:20 – 2026-05-03 08:22');
    expect(value(r, 'xattr')).toBe('com.apple.metadata:kMDItemWhereFroms, com.apple.quarantine');
    expect(r.warnings).toContain('mac-metadata');
    expect(r.content.find((c) => c.where === 'xattr')?.secrets.map((s) => s.type)).toEqual(['private-link']);
    expect(r.content.find((c) => c.where === 'cumple/.env')?.secrets.map((s) => s.type)).toEqual(['huggingface-token']);
    expect(r.fields.find((f) => f.key === 'cumple/fotos/IMG_2041.jpg')?.kind).toBe('location');
  });

  it('tar.gz: the gzip header, then the same as the tar inside', async () => {
    const r = await inspect('archive.tar.gz');
    const tar = await inspect('archive.tar');
    expect(r.type.id).toBe('gzip');
    expect(value(r, 'OriginalName')).toBe('archive.tar');
    expect(value(r, 'Modified', undefined)).toBe('2026-05-01 08:20:30 UTC');
    const inner = (x: Inspection) => x.fields.filter((f) => f.group === 'TAR').map((f) => [f.key, f.value]);
    expect(inner(r)).toEqual(inner(tar));
    expect(r.content).toEqual(tar.content);
    expect(r.warnings).not.toContain('partial');
  });

  it('a gzip bomb is read up to a limit, quickly', async () => {
    const bomb = gzipSync(new Uint8Array(100 * 1024 * 1024), { level: 6 });
    const t0 = performance.now();
    const r = await inspect('bomb.gz', bomb);
    expect(r.warnings).toContain('partial');
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe('audio, video and images', () => {
  it('MP3: ID3v2 and ID3v1, cover, private frames, an email and a token', async () => {
    const r = await inspect('song.mp3');
    expect(r.type.id).toBe('mp3');
    expect(value(r, 'TPE1')).toBe('María López');
    expect(value(r, 'TXXX:Lugar')).toBe('Casa de María, Madrid');
    expect(value(r, 'Artist', 'ID3v1')).toBe('María López');
    const cover = r.fields.find((f) => f.key === 'APIC');
    expect(cover?.value).toBe('JPEG · 48×36');
    expect(cover?.preview?.mime).toBe('image/jpeg');
    expect(kindOf(r, 'PRIV')).toBe('hidden');
    expect(value(r, 'POPM')).toBe('maria.lopez@fotos-maria.invalid');
    expect(r.fields.find((f) => f.key === 'COMM')?.secrets.map((s) => s.type)).toEqual(['huggingface-token']);
    // Already shown in the comment: not repeated.
    expect(r.content).toEqual([]);
  });

  it('FLAC: Vorbis comments, picture, and a position written as text', async () => {
    const r = await inspect('audio.flac');
    expect(value(r, 'artist')).toBe('María López');
    expect(value(r, 'Vendor')).toBe('Lavf60.16.100');
    expect(value(r, 'Picture')).toBe('JPEG · 48×36');
    expect(r.location).toEqual({ lat: 40.4168, lon: -3.7038 });
  });

  it('Ogg Opus, WAV and Matroska tags', async () => {
    const ogg = await inspect('voice.ogg');
    expect(ogg.type.id).toBe('ogg');
    expect(value(ogg, 'artist')).toBe('María López');
    expect(value(ogg, 'encoder')).toContain('libopus');
    const wav = await inspect('recording.wav');
    expect(value(wav, 'Originator', 'bext')).toBe('ZOOM H6');
    expect(kindOf(wav, 'Originator')).toBe('device');
    expect(value(wav, 'OriginationDate')).toBe('2026-05-01 10:20:30');
    expect(value(wav, 'Artist', 'LIST INFO')).toBe('María López');
    const mkv = await inspect('screen.mkv');
    expect(mkv.type.id).toBe('mkv');
    expect(value(mkv, 'Title')).toBe('Pantalla de María');
    expect(value(mkv, 'DateUTC')).toBe('2026-05-01 10:20:30 UTC');
    expect(value(mkv, 'TrackName')).toBe('Cámara de María');
    expect(value(mkv, 'ARTIST')).toBe('María López');
    expect(value(mkv, 'Attachment')).toBe('cover.jpg · image/jpeg');
    expect(kindOf(mkv, 'DURATION')).toBe('technical');
  });

  it('TIFF: camera, author, date and GPS; the image structure is technical', async () => {
    const r = await inspect('scan.tif');
    expect(r.type.id).toBe('tiff');
    expect(value(r, 'Model')).toBe('Canon EOS R6');
    expect(value(r, 'Artist')).toBe('María López');
    expect(kindOf(r, 'ImageWidth')).toBe('technical');
    expect(kindOf(r, 'RowsPerStrip')).toBe('technical');
    expect(r.location?.lat).toBeCloseTo(40.418833, 5);
    expect(r.location?.lon).toBeCloseTo(-3.7035, 5);
  });
});

describe('what a file really is', () => {
  it('a program named like a photo', async () => {
    const r = await inspect('holiday.jpg');
    expect(r.type.id).toBe('exe');
    expect(r.claimed?.id).toBe('jpeg');
    expect(r.warnings).toEqual(expect.arrayContaining(['disguised-program', 'runnable']));
    expect(r.content.find((c) => c.where === 'strings')?.secrets.map((s) => s.type)).toContain('home-path');
  });

  it('names that hide what they are', async () => {
    expect(misleadingName('factura.pdf.exe')).toBe(true);
    expect(misleadingName('foto\u202Egpj.exe')).toBe(true);
    expect(misleadingName('foto.jpg')).toBe(false);
    expect(misleadingName('copia.tar.gz')).toBe(false);
    expect(misleadingName('instalar.exe')).toBe(false);
    const r = await inspect('factura.pdf.exe', text('MZ'));
    expect(r.warnings).toEqual(expect.arrayContaining(['misleading-name', 'runnable']));
  });

  it('extensions: containers and their documents agree, other types do not', () => {
    expect(extensionMismatch('docx', fileType('zip'))).toBe(false);
    expect(extensionMismatch('xlsm', fileType('xlsx'))).toBe(false);
    expect(extensionMismatch('mov', fileType('mp4'))).toBe(false);
    expect(extensionMismatch('txt', fileType('json'))).toBe(false);
    expect(extensionMismatch('pdf', fileType('zip'))).toBe(true);
    expect(extensionMismatch('jpg', fileType('png'))).toBe(true);
    expect(typeOfExtension('jpg')?.id).toBe('jpeg');
  });

  it('a renamed archive', async () => {
    const zip = readFileSync(join(OTHER, 'archive.zip'));
    const r = await inspect('informe.pdf', new Uint8Array(zip));
    expect(r.type.id).toBe('zip');
    expect(r.claimed?.id).toBe('pdf');
    expect(r.warnings).toContain('extension-mismatch');
  });

  it('a ComfyUI workflow and an HTML page made with AI', async () => {
    const workflow = JSON.stringify({ '3': { class_type: 'KSampler', inputs: { seed: 1, steps: 20, cfg: 7 } }, '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat' } } });
    const w = await inspect('workflow.json', text(workflow));
    expect(w.ai).toEqual({ detected: true, tools: ['ComfyUI'] });
    expect(w.fields[0].kind).toBe('ai-params');
    const page = await inspect('page.html', text('<html><head><meta name="generator" content="Midjourney"><meta name="author" content="María López"></head></html>'));
    expect(page.ai.tools).toEqual(['Midjourney']);
    expect(value(page, 'author')).toBe('María López');
  });

  it('empty and unknown files', async () => {
    const empty = await inspect('vacío', new Uint8Array(0));
    expect(empty.type.id).toBe('unknown');
    expect(empty.fields).toEqual([]);
    const plain = await inspect('notas.txt', text('Nada que ver aquí.\n'));
    expect(plain.fields).toEqual([]);
    expect(plain.content).toEqual([]);
    expect(plain.warnings).toEqual([]);
  });
});

describe('damaged files', () => {
  // Cut short or with random bytes changed, a file is still inspected: never an error.
  it.each(OTHER_NAMES)('%s', async (name) => {
    const original = new Uint8Array(readFileSync(join(OTHER, name)));
    const random = rng(name.length * 7919);
    for (let i = 0; i < 24; i++) {
      const b = original.slice(0, i % 2 ? original.length : Math.floor(random() * original.length));
      for (let k = 0; k < 1 + Math.floor(random() * 8); k++) b[Math.floor(random() * b.length)] = Math.floor(random() * 256);
      const r = await inspect(name, b);
      expect(r.size).toBe(b.length);
    }
  });
});
