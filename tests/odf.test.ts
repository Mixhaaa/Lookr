// OpenDocument files (LibreOffice and others): the parts with metadata are edited, every other
// part is copied as it is. Python checks the package of each clean file, and LibreOffice shows it
// exactly as it shows the original.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterAll, describe, expect, it } from 'vitest';
import {
  bytesSource,
  clean,
  CorruptFileError,
  inspectFile,
  PRESETS,
  ProtectedFileError,
  UnsupportedFormatError,
  verify,
  type Analysis,
  type CleanOptions,
} from '../src/core';
import { analyzeBytes, field, load } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'lookr-odf-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runs = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const hasPython = runs('python3', ['-I', '-c', 'import PIL']);
const hasOffice = hasPython && runs('soffice', ['--version']) && runs('pdftoppm', ['-v']);

const personal = (a: Analysis) => a.fields.filter((f) => f.kind !== 'technical');

async function cleaned(bytes: Uint8Array, options: CleanOptions) {
  const before = await analyzeBytes(bytes);
  const result = clean(before, options);
  const after = await analyzeBytes(result.bytes);
  return { before, result, after, check: verify(before, after) };
}

const decoder = new TextDecoder();
const part = (b: Uint8Array, name: string) => decoder.decode(unzipSync(b)[name]);
const names = (b: Uint8Array) => Object.keys(unzipSync(b));

let files = 0;
function save(bytes: Uint8Array, name: string): string {
  const sub = join(dir, String(++files));
  mkdirSync(sub);
  const path = join(sub, name);
  writeFileSync(path, bytes);
  return path;
}

/**
 * What Python reads in both packages: every part (zipfile), every XML part, the manifest against
 * the parts, the text of the document and of its comments; then LibreOffice turns both into PDF
 * and pdftoppm draws every page, which must be the same.
 */
const CHECK = `
import json, subprocess, sys, zipfile
from pathlib import Path
import xml.etree.ElementTree as ET
from PIL import Image, ImageChops

OFFICE = '{urn:oasis:names:tc:opendocument:xmlns:office:1.0}'
MANIFEST = '{urn:oasis:names:tc:opendocument:xmlns:manifest:1.0}'
DC = '{http://purl.org/dc/elements/1.1/}'
META = '{urn:oasis:names:tc:opendocument:xmlns:meta:1.0}'
WHO = {DC + 'creator', DC + 'date', META + 'creator-initials', META + 'date-string'}

def read(path):
    z = zipfile.ZipFile(path)
    assert z.testzip() is None
    first = z.infolist()[0]
    names = set(z.namelist())
    out = {'first': [first.filename, first.compress_type, len(first.extra), z.read(first.filename).decode()], 'badXml': []}
    for n in sorted(names):
        if n.endswith(('.xml', '.rdf')):
            try:
                ET.fromstring(z.read(n))
            except ET.ParseError:
                out['badXml'].append(n)
    listed = {e.get(MANIFEST + 'full-path') for e in ET.fromstring(z.read('META-INF/manifest.xml')).iter(MANIFEST + 'file-entry')}
    out['missing'] = sorted(p for p in listed if p != '/' and not p.endswith('/') and p not in names)
    out['unlisted'] = sorted(n for n in names if not n.endswith('/') and n != 'mimetype' and not n.startswith('META-INF/') and n not in listed)
    text, notes = [], []
    for n in sorted(names):
        if n == 'content.xml' or n.endswith('/content.xml'):
            body = ET.fromstring(z.read(n)).find(OFFICE + 'body')
            # The text people see: everything but who wrote a comment or a change, and when.
            skip = {id(e) for w in WHO for e in body.iter(w)}
            text.append(''.join((e.text or '') + (e.tail or '') for e in body.iter() if id(e) not in skip))
            for a in body.iter():
                if a.tag.endswith('}annotation'):
                    notes.append([a.findtext(DC + 'creator'), ' '.join(t for c in a if c.tag not in WHO for t in c.itertext())])
    out['text'] = text
    out['notes'] = notes
    return out

def pages(path, work, i):
    out = work / f'out{i}'
    subprocess.run(['soffice', '-env:UserInstallation=' + (work / 'profile').as_uri(), '--headless', '--convert-to', 'pdf', '--outdir', str(out), path],
                   check=True, capture_output=True, timeout=240)
    pdf = next(out.glob('*.pdf'))
    subprocess.run(['pdftoppm', '-r', '50', '-png', str(pdf), str(out / 'page')], check=True)
    return sorted(out.glob('page*.png'))

work, a, b, render = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4] == 'render'
result = {'before': read(a), 'after': read(b)}
if render:
    pa, pb = pages(a, work, 0), pages(b, work, 1)
    result['pages'] = len(pa)
    result['same'] = len(pa) == len(pb) and all(ImageChops.difference(Image.open(x).convert('RGB'), Image.open(y).convert('RGB')).getbbox() is None for x, y in zip(pa, pb))
print(json.dumps(result, ensure_ascii=False))
`;

interface Package {
  first: [string, number, number, string];
  badXml: string[];
  missing: string[];
  unlisted: string[];
  text: string[];
  notes: [string | null, string][];
}

function check(original: Uint8Array, clean: Uint8Array, name: string, render: boolean) {
  const work = join(dir, `check${++files}`);
  mkdirSync(work);
  const r = spawnSync('python3', ['-I', '-c', CHECK, work, save(original, name), save(clean, name), render ? 'render' : 'read'], { encoding: 'utf8', timeout: 300_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as { before: Package; after: Package; pages?: number; same?: boolean };
}

/** The clean package is as sound as the original, with the same text and comments. */
function expectSamePackage(r: ReturnType<typeof check>, mime: string) {
  expect(r.after.first).toEqual(['mimetype', 0, 0, mime]);
  expect(r.after.badXml).toEqual([]);
  expect(r.after.missing).toEqual([]);
  expect(r.after.unlisted).toEqual([]);
  expect(r.after.text).toEqual(r.before.text);
  expect(r.after.notes.map((n) => n[1])).toEqual(r.before.notes.map((n) => n[1]));
}

describe('letter.odt (Writer: comments, tracked changes, a printer, a signature, photos)', () => {
  const bytes = load('other/letter.odt');

  it('finds the properties, the people, the printer, the signature and the photos', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('odt');
    expect(a.media).toBe('document');
    expect(a.mime).toBe('application/vnd.oasis.opendocument.text');
    expect(a.label).toBe('ODT');
    expect(field(a, 'meta:initial-creator')?.value).toBe('María López');
    expect(field(a, 'dc:creator')?.value).toBe('Juan Pérez');
    expect(field(a, 'Company')?.value).toBe('Fotos María SL');
    expect(field(a, 'Cliente')?.value).toBe('Lucía Gómez');
    expect(field(a, 'meta:editing-duration')?.value).toBe('42 min');
    expect(field(a, 'CommentAuthors')?.value).toBe('María López');
    expect(field(a, 'CommentDates')?.value).toBe('2026-05-01 10:30:00');
    expect(field(a, 'RevisionAuthors')?.value).toBe('Juan Pérez (2)');
    expect(field(a, 'RevisionDates')?.kind).toBe('dates');
    expect(field(a, 'PrinterName')).toMatchObject({ kind: 'device', value: '\\\\MARIA-PC\\HP LaserJet Pro M404' });
    expect(field(a, 'DigitalSignature')).toMatchObject({ kind: 'author', value: 'XML-DSig (1)' });
    expect(field(a, 'Thumbnail')?.preview?.mime).toBe('image/png');
    // The photo in the text says where it was taken.
    expect(a.location).toBeDefined();
    expect(a.fields.some((f) => f.id.startsWith('Pictures/') && f.key === 'GPSLatitude')).toBe(true);
    // A photo taken out of the text but left in the file.
    const unused = field(a, 'UnusedPart')!;
    expect(unused.value).toBe('Pictures/borrada.jpg');
    expect(unused.contains).toContain('location');
    expect(unused.preview?.mime).toBe('image/jpeg');
    expect(a.warnings).toEqual([]);
  });

  it('privacy: nothing personal is left, and the content is the same', async () => {
    const { result, after, check: v } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(v.imageIdentical).toBe(true);
    const out = names(result.bytes);
    expect(out).not.toContain('Pictures/borrada.jpg');
    expect(out).not.toContain('Thumbnails/thumbnail.png');
    expect(out).not.toContain('META-INF/documentsignatures.xml');
    expect(part(result.bytes, 'META-INF/manifest.xml')).not.toMatch(/borrada|Thumbnails/);
    const content = part(result.bytes, 'content.xml');
    expect(content).toContain('<dc:creator>Author</dc:creator>');
    expect(content).not.toMatch(/María|Juan|creator-initials|2026-05/);
    expect(content).toContain('<dc:date>1980-01-01T00:00:00</dc:date>');
    expect(content).toContain('¿Seguro que el sábado?');
    expect(part(result.bytes, 'settings.xml')).not.toMatch(/PrinterName|PrinterSetup|MARIA-PC/);
    expect(part(result.bytes, 'meta.xml')).not.toMatch(/María|Juan|Lucía|Fotos|LibreOffice|2026/);
  });

  it('cleaning a clean file changes nothing, and the same file always gives the same bytes', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    expect(clean(await analyzeBytes(result.bytes), PRESETS.everything).changed).toBe(false);
    expect(clean(await analyzeBytes(bytes), PRESETS.everything).bytes).toEqual(result.bytes);
  });

  it('only location: the photos lose their place, the deleted photo goes, the authors stay', async () => {
    const { after, result } = await cleaned(bytes, PRESETS.location);
    expect(after.fields.filter((f) => f.kind === 'location')).toEqual([]);
    expect(after.location).toBeUndefined();
    expect(field(after, 'UnusedPart')).toBeUndefined();
    expect(field(after, 'meta:initial-creator')?.value).toBe('María López');
    expect(field(after, 'CommentAuthors')?.value).toBe('María López');
    expect(field(after, 'PrinterName')?.value).toContain('MARIA-PC');
    expect(names(result.bytes)).toContain('META-INF/documentsignatures.xml');
  });

  it('removing the dates but not the names: comments and changes keep who wrote them', async () => {
    const { after, result } = await cleaned(bytes, { remove: ['dates'], removeSensitive: false });
    expect(field(after, 'CommentAuthors')?.value).toBe('María López');
    expect(field(after, 'RevisionAuthors')?.value).toBe('Juan Pérez (2)');
    expect(field(after, 'CommentDates')).toBeUndefined();
    expect(field(after, 'RevisionDates')).toBeUndefined();
    expect(field(after, 'meta:creation-date')).toBeUndefined();
    expect(field(after, 'Modified')).toBeUndefined();
    expect(part(result.bytes, 'content.xml')).toContain('<meta:creator-initials>ML</meta:creator-initials>');
  });

  it.runIf(hasOffice)('Python reads a sound package with the same text, and LibreOffice shows the same page', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const r = check(bytes, result.bytes, 'letter.odt', true);
    expectSamePackage(r, 'application/vnd.oasis.opendocument.text');
    expect(r.after.notes).toEqual([['Author', '¿Seguro que el sábado?']]);
    expect(r.after.text.join('')).toContain('Lucía');
    expect({ pages: r.pages, same: r.same }).toEqual({ pages: 1, same: true });
  }, 300_000);
});

describe('accounts.ods (Calc: a comment, a sensitivity label, a path in a cell)', () => {
  const bytes = load('other/accounts.ods');

  it('finds the people, the label owner and the path in a cell', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('ods');
    expect(a.label).toBe('ODS');
    expect(field(a, 'meta:initial-creator')?.value).toBe('María López');
    expect(field(a, 'MSIP_Label_0f1e2d3c_Owner')?.secrets.map((s) => s.type)).toEqual(['email']);
    expect(field(a, 'CommentDates')?.kind).toBe('dates');
    // A path written in a cell is content: shown, not removed.
    expect(a.content?.map((c) => c.where)).toEqual(['content.xml']);
  });

  it('privacy: nothing personal is left; the cells and the path in them stay', async () => {
    const { result, after, check: v } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(v.imageIdentical).toBe(true);
    expect(after.content?.map((c) => c.where)).toEqual(['content.xml']);
    expect(part(result.bytes, 'meta.xml')).not.toMatch(/María|empresa|MSIP/);
  });

  it.runIf(hasOffice)('Python reads a sound package with the same cells, and LibreOffice shows the same pages', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const r = check(bytes, result.bytes, 'accounts.ods', true);
    expectSamePackage(r, 'application/vnd.oasis.opendocument.spreadsheet');
    expect(r.after.notes.map((n) => n[0])).toEqual(['Author']);
    expect(r.same).toBe(true);
    expect(r.pages).toBeGreaterThan(0);
  }, 300_000);
});

describe('slides.odp (Impress: a comment on a slide)', () => {
  const bytes = load('other/slides.odp');

  it('finds who commented, and when', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('odp');
    expect(a.label).toBe('ODP');
    expect(field(a, 'CommentAuthors')?.value).toBe('María López');
    expect(field(a, 'CommentDates')?.value).toBe('2026-05-01 10:40:00');
  });

  it('privacy: nothing personal is left', async () => {
    const { after, check: v } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(v.imageIdentical).toBe(true);
  });

  it.runIf(hasOffice)('Python reads a sound package with the same slides, and LibreOffice shows the same slide', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const r = check(bytes, result.bytes, 'slides.odp', true);
    expectSamePackage(r, 'application/vnd.oasis.opendocument.presentation');
    expect(r.after.notes).toEqual([['Author', 'Cambiar la foto']]);
    expect({ pages: r.pages, same: r.same }).toEqual({ pages: 1, same: true });
  }, 300_000);
});

describe('chart.ods (a chart, kept as a document of its own inside)', () => {
  const bytes = load('other/chart.ods');

  it('finds the properties of the chart too, and keeps the chart', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.fields.some((f) => f.where === 'Object 1/meta.xml' && f.key === 'meta:generator')).toBe(true);
    const { result, after, check: v } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(v.imageIdentical).toBe(true);
    expect(names(result.bytes)).toEqual(expect.arrayContaining(['Object 1/content.xml', 'Object 1/styles.xml', 'Object 1/meta.xml', 'ObjectReplacements/Object 1']));
    expect(part(result.bytes, 'Object 1/meta.xml')).not.toContain('LibreOffice');
  });

  it.runIf(hasOffice)('LibreOffice draws the same chart', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const r = check(bytes, result.bytes, 'chart.ods', true);
    expectSamePackage(r, 'application/vnd.oasis.opendocument.spreadsheet');
    expect(r.same).toBe(true);
  }, 300_000);
});

describe('OpenDocument files of other kinds', () => {
  const letter = load('other/letter.odt');

  /** The letter with some parts changed or added (the mimetype stays first and stored). */
  function variant(edit: (parts: Record<string, Uint8Array>) => void): Uint8Array {
    const parts = unzipSync(letter);
    edit(parts);
    const { mimetype, ...rest } = parts;
    return zipSync({ mimetype: [mimetype, { level: 0 }], ...rest });
  }

  it('a file saved with a password is only inspected', async () => {
    const bytes = load('other/protected.odt');
    const error = await analyzeBytes(bytes).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProtectedFileError);
    expect((error as ProtectedFileError).reason).toBe('encrypted');
    // What can be read is still shown.
    const inspection = await inspectFile(bytesSource(bytes), 'protected.odt');
    expect(inspection.type.id).toBe('odt');
  });

  it('a file with macros keeps them, with a warning; a template in a home folder is flagged', async () => {
    const notes = load('other/notes.odt');
    const a = await analyzeBytes(notes);
    expect(a.warnings).toContain('macros');
    expect(field(a, 'meta:template')?.secrets.map((s) => s.type)).toContain('home-path');
    const { result, after } = await cleaned(notes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(after.warnings).toContain('macros');
    expect(names(result.bytes)).toContain('Basic/Standard/Module1.xml');
  });

  it('a template keeps its own type and extension', async () => {
    const ott = variant((p) => {
      p.mimetype = strToU8('application/vnd.oasis.opendocument.text-template');
      p['META-INF/manifest.xml'] = strToU8(part(letter, 'META-INF/manifest.xml').replace('opendocument.text"', 'opendocument.text-template"'));
    });
    const a = await analyzeBytes(ott);
    expect(a.format).toBe('odt');
    expect(a.ext).toBe('ott');
    expect(a.label).toBe('OTT');
    expect(a.mime).toBe('application/vnd.oasis.opendocument.text-template');
    const { after } = await cleaned(ott, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
  });

  it('a drawing (not cleaned yet) is only inspected', async () => {
    const odg = variant((p) => {
      p.mimetype = strToU8('application/vnd.oasis.opendocument.graphics');
      p['META-INF/manifest.xml'] = strToU8(part(letter, 'META-INF/manifest.xml').replace('opendocument.text"', 'opendocument.graphics"'));
    });
    await expect(analyzeBytes(odg)).rejects.toBeInstanceOf(UnsupportedFormatError);
  });

  it('two parts with the same name: only inspected (which one a program reads is not certain)', async () => {
    const parts = unzipSync(letter);
    const once = zipSync(parts);
    // The same archive with content.xml twice: a second copy appended under the same name.
    const twice = zipSync({ ...parts, 'content.xmm': parts['content.xml'] });
    const at = (b: Uint8Array, text: string) => {
      const needle = strToU8(text);
      const found: number[] = [];
      outer: for (let i = 0; i + needle.length <= b.length; i++) {
        for (let j = 0; j < needle.length; j++) if (b[i + j] !== needle[j]) continue outer;
        found.push(i);
      }
      return found;
    };
    for (const i of at(twice, 'content.xmm')) twice[i + 10] = 0x6c; // 'content.xmm' → 'content.xml'
    expect(at(twice, 'content.xml').length).toBe(at(once, 'content.xml').length * 2);
    await expect(analyzeBytes(twice)).rejects.toBeInstanceOf(CorruptFileError);
  });

  it('data after the archive is found and removed', async () => {
    const tail = strToU8('hidden after the end of the ZIP');
    const withTail = new Uint8Array([...letter, ...tail]);
    const { before, result } = await cleaned(withTail, PRESETS.privacy);
    expect(before.fields.find((f) => f.id === 'trailing')?.size).toBe(tail.length);
    expect(decoder.decode(result.bytes.subarray(-tail.length))).not.toBe('hidden after the end of the ZIP');
  });

  it('the names of the parts are in order and none is lost', async () => {
    const before = names(letter);
    const { result } = await cleaned(letter, PRESETS.everything);
    expect(names(result.bytes)).toEqual(before.filter((n) => !['Pictures/borrada.jpg', 'Thumbnails/thumbnail.png', 'META-INF/documentsignatures.xml'].includes(n)));
    // The mimetype stays the first part, stored as it is, as the format asks.
    expect(decoder.decode(result.bytes.subarray(30, 38))).toBe('mimetype');
    expect(result.bytes[8]).toBe(0);
  });
});
