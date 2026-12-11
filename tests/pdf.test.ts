// PDF documents: the document information, XMP, comment authors and dates, page thumbnails,
// programs' private data, earlier versions kept in the file and the metadata of the photos inside
// are removed. The pages, their text, links, comments and attached files stay as they are:
// poppler, pypdf and pdfminer read the clean files on their own, and poppler draws every page
// pixel for pixel as it draws the original.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  analyze,
  bytesSource,
  clean,
  CorruptFileError,
  IncompleteFileError,
  inspectFile,
  PRESETS,
  ProtectedFileError,
  verify,
  type Analysis,
  type CleanOptions,
} from '../src/core';
import { analyzeBytes, containsAscii, field, load } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'lookr-pdf-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runs = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const hasTools = runs('pdftoppm', ['-v']) && runs('pdfimages', ['-v']) && runs('python3', ['-I', '-c', 'import pypdf, pdfminer, PIL']);

const personal = (a: Analysis) => a.fields.filter((f) => f.kind !== 'technical');

function cleaned(bytes: Uint8Array, options: CleanOptions) {
  const before = analyze(bytes);
  const result = clean(before, options);
  const after = analyze(result.bytes);
  return { before, result, after, check: verify(before, after) };
}

let files = 0;
function save(bytes: Uint8Array, name: string): string {
  const sub = join(dir, String(++files));
  mkdirSync(sub);
  const path = join(sub, name);
  writeFileSync(path, bytes);
  return path;
}

/**
 * What poppler, pypdf, pdfminer and Pillow see in the original and in the clean file: the pages
 * drawn, the text, the attachments, the comments, the document information and the photos.
 */
const COMPARE = `
import io, json, os, subprocess, sys, tempfile
from PIL import Image
from pypdf import PdfReader
from pdfminer.high_level import extract_text

def run(*args):
    return subprocess.run(args, capture_output=True, check=False)

def pages(path, tmp, tag):
    run('pdftoppm', '-r', '40', path, os.path.join(tmp, tag))
    return [open(os.path.join(tmp, f), 'rb').read() for f in sorted(os.listdir(tmp)) if f.startswith(tag + '-')]

def photos(path, tmp, tag):
    d = os.path.join(tmp, tag + '-img')
    os.mkdir(d)
    run('pdfimages', '-j', path, os.path.join(d, 'i'))
    out = []
    for f in sorted(os.listdir(d)):
        if not f.endswith('.jpg'):
            continue
        im = Image.open(os.path.join(d, f))
        exif = im.getexif()
        out.append({'tags': sorted(exif.keys()), 'gps': bool(exif.get_ifd(0x8825)), 'exif': sorted(exif.get_ifd(0x8769).keys()),
                    'xmp': 'xmp' in im.info or 'XML:com.adobe.xmp' in im.info, 'pixels': im.tobytes().hex()[:4096] + str(len(im.tobytes()))})
    return out

def read(path):
    r = PdfReader(path, strict=True)
    annots = []
    for p in r.pages:
        for a in p.get('/Annots', []) or []:
            a = a.get_object()
            annots.append({k[1:]: str(a[k]) for k in ('/Subtype', '/T', '/M', '/Contents') if k in a})
    meta = {k: str(v) for k, v in (r.metadata or {}).items()}
    xmp = r.xmp_metadata.stream.get_data().decode('utf-8', 'replace') if r.xmp_metadata else ''
    return {'pages': len(r.pages), 'text': [p.extract_text() for p in r.pages], 'meta': meta, 'xmp': xmp,
            'attachments': sorted(r.attachments.keys()), 'annots': annots}

orig, clean = sys.argv[1], sys.argv[2]
with tempfile.TemporaryDirectory() as tmp:
    a, b = read(orig), read(clean)
    info = run('pdfinfo', clean)
    out = {
        'pagesSame': pages(orig, tmp, 'a') == pages(clean, tmp, 'b'),
        'textSame': run('pdftotext', '-layout', orig, '-').stdout == run('pdftotext', '-layout', clean, '-').stdout,
        'minerSame': extract_text(orig) == extract_text(clean),
        'pypdfTextSame': a['text'] == b['text'],
        'pageCount': [a['pages'], b['pages']],
        'detach': [run('pdfdetach', '-list', orig).stdout.decode(), run('pdfdetach', '-list', clean).stdout.decode()],
        'pdfinfo': info.stdout.decode('utf-8', 'replace'),
        'pdfinfoErrors': info.stderr.decode('utf-8', 'replace'),
        'pdfinfoErrorsBefore': run('pdfinfo', orig).stderr.decode('utf-8', 'replace'),
        'before': a,
        'after': b,
        'photosBefore': photos(orig, tmp, 'a'),
        'photosAfter': photos(clean, tmp, 'b'),
    }
print(json.dumps(out))
`;

interface Read {
  pages: number;
  text: string[];
  meta: Record<string, string>;
  xmp: string;
  attachments: string[];
  annots: Array<Record<string, string>>;
}
interface Photo {
  tags: number[];
  gps: boolean;
  exif: number[];
  xmp: boolean;
  pixels: string;
}
interface Compared {
  pagesSame: boolean;
  textSame: boolean;
  minerSame: boolean;
  pypdfTextSame: boolean;
  pageCount: number[];
  detach: string[];
  pdfinfo: string;
  pdfinfoErrors: string;
  pdfinfoErrorsBefore: string;
  before: Read;
  after: Read;
  photosBefore: Photo[];
  photosAfter: Photo[];
}

function compare(original: Uint8Array, clean: Uint8Array): Compared {
  const r = spawnSync('python3', ['-I', '-c', COMPARE, save(original, 'original.pdf'), save(clean, 'clean.pdf')], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

/** EXIF tags that only say how to show a photo: orientation, resolution, color, sizes. */
const TECHNICAL_TAGS = new Set([0x0112, 0x011a, 0x011b, 0x0128, 0x0213, 0x8769, 0xa001, 0xa002, 0xa003, 0x9000, 0x9101, 0xa000, 0xa005]);

const PDFS = ['report.pdf', 'compressed.pdf', 'letter-pdfa.pdf', 'document.pdf'];

describe('what a PDF reveals', () => {
  it('reads a report saved twice: information, XMP, comments, links, attachments and the photo', () => {
    const a = analyze(load('other/report.pdf'));
    expect(a.format).toBe('pdf');
    expect(field(a, 'Author')?.value).toBe('María López');
    expect(field(a, 'Title')?.value).toBe('Informe de gastos (final)');
    expect(field(a, 'Company')?.value).toBe('Fotos María SL');
    expect(field(a, 'dc:creator')?.value).toBe('María López');
    expect(field(a, 'xmpMM:DocumentID')).toBeDefined();
    expect(field(a, 'CommentAuthors')?.value).toBe('Juan Pérez');
    expect(field(a, 'CommentDates')?.value).toContain('2026-05-02');
    expect(field(a, 'AttachmentDates')?.value).toContain('2026-04-30');
    expect(field(a, 'FilePaths')?.secrets.map((s) => s.type)).toContain('home-path');
    expect(field(a, 'PieceInfo')?.kind).toBe('hidden');
    expect(field(a, 'LastModified')?.kind).toBe('dates');
    expect(field(a, 'Thumbnail')?.where).toBe('p. 1');
    // The first save: the title it had, and the comment deleted afterwards.
    const previous = field(a, 'PreviousVersions')!;
    expect(previous.kind).toBe('hidden');
    expect(previous.contains).toContain('author');
    expect(field(a, 'GPSLatitude')?.where).toBe('p. 1 · img 1 · GPS');
    expect(a.location?.lat).toBeCloseTo(40.4188, 3);
    expect(field(a, 'FileID')).toBeDefined();
    expect(a.warnings).toContain('attachments');
    // A key written in the text of a page.
    expect(a.content?.find((c) => c.where === 'text')?.secrets.map((s) => s.type)).toContain('openai-key');
  });

  it('reads compressed objects, cross-reference streams and the information an update replaced', () => {
    const a = analyze(load('other/compressed.pdf'));
    expect(field(a, 'Author')?.value).toBe('María López');
    expect(field(a, 'Producer')?.value).toBe('Adobe PDF Library 17.0');
    expect(field(a, 'UnusedData')?.value).toContain('Lucía Gómez');
    expect(field(a, 'CommentAuthors')?.value).toBe('Juan Pérez (2)');
    expect(field(a, 'FilePaths')?.value).toContain('plano-piso.dwg');
    expect(field(a, 'Make')?.value).toBe('Canon');
    expect(a.content?.find((c) => c.where === 'text')?.secrets.map((s) => s.type)).toContain('huggingface-token');
    expect(field(a, 'Pages')?.value).toBe('1');
    expect(field(a, 'PDFVersion')?.value).toBe('1.5');
  });

  it('keeps what makes a PDF/A a PDF/A as technical', () => {
    const a = analyze(load('other/letter-pdfa.pdf'));
    expect(field(a, 'pdfaid:part')?.kind).toBe('technical');
    expect(field(a, 'pdfaid:conformance')?.value).toBe('B');
    expect(field(a, 'dc:creator')?.value).toBe('María López');
    expect(field(a, 'CommentAuthors')?.kind).toBe('author');
    // LibreOffice writes comments without a date (all zeros): there is none to show.
    expect(field(a, 'CommentDates')).toBeUndefined();
  });

  it('writes compressed objects back into object streams', () => {
    const original = load('other/compressed.pdf');
    const out = clean(analyze(original), PRESETS.privacy).bytes;
    expect(containsAscii(out, '/Type /ObjStm')).toBe(true);
    expect(containsAscii(out, '/Type /XRef')).toBe(true);
    expect(containsAscii(out, '\nxref\n')).toBe(false);
  });

  it('warns about JavaScript', () => {
    const a = analyze(load('other/document.pdf'));
    expect(a.warnings).toContain('javascript');
    expect(field(a, 'UnusedData')?.value).toContain('Lucía Gómez');
  });
});

describe('cleaning a PDF', () => {
  for (const name of PDFS) {
    it(`leaves nothing personal in ${name}, and the pages as they were`, () => {
      const original = load(`other/${name}`);
      const { before, result, after, check } = cleaned(original, PRESETS.privacy);
      expect(result.changed).toBe(true);
      expect(check.imageIdentical).toBe(true);
      // Never larger: objects the original compressed are compressed again.
      expect(result.size).toBeLessThan(original.length);
      expect(personal(after)).toEqual([]);
      expect(result.removed.length).toBe(personal(before).length);
      expect(clean(after, PRESETS.privacy).changed).toBe(false);
      // The same options always write the same bytes.
      expect(clean(analyze(original), PRESETS.privacy).bytes).toEqual(result.bytes);
      for (const text of ['Lucía Gómez', 'Ana Ruiz', 'Microsoft', 'Illustrator', 'AIPrivateData', 'Canon', 'Photoshop', 'LibreOffice']) {
        expect(containsAscii(result.bytes, text), text).toBe(false);
      }
    });
  }

  it.skipIf(!hasTools)('draws the same pages, with the same text, attachments and comments (poppler, pypdf, pdfminer)', () => {
    for (const name of PDFS) {
      const original = load(`other/${name}`);
      const out = compare(original, clean(analyze(original), PRESETS.privacy).bytes);
      expect(out.pagesSame, name).toBe(true);
      expect(out.textSame, name).toBe(true);
      expect(out.minerSame, name).toBe(true);
      expect(out.pypdfTextSame, name).toBe(true);
      expect(out.pageCount[1], name).toBe(out.pageCount[0]);
      // The attachments stay, under the same names; only the folders in front of a name go
      // (C:\Users\maría\Desktop\plano-piso.dwg becomes plano-piso.dwg).
      const fileNames = (list: string) => list.replace(/^(\d+: ).*[\\/]/gm, '$1');
      expect(fileNames(out.detach[1]), name).toBe(fileNames(out.detach[0]));
      expect(out.detach[1], name).not.toMatch(/Users|Desktop/);
      expect(out.after.attachments, name).toEqual(out.before.attachments);
      expect(out.pdfinfo, name).not.toMatch(/^(Author|Title|Creator|Producer|CreationDate|ModDate|Subject|Keywords):/m);
      // poppler finds nothing wrong that it did not find in the original. (LibreOffice's PDF/A has a comment
      // with a bad box; how poppler words that depends on its version.)
      const complaints = (s: string) => s.split('\n').filter(Boolean);
      expect(complaints(out.pdfinfoErrors).filter((line) => !complaints(out.pdfinfoErrorsBefore).includes(line)), name).toEqual([]);
      // Comments stay, with their text, signed `Author` and without dates.
      expect(out.after.annots.length, name).toBe(out.before.annots.length);
      for (const [i, x] of out.after.annots.entries()) {
        expect(x.Contents, name).toBe(out.before.annots[i].Contents);
        if (x.T !== undefined) expect(x.T, name).toBe('Author');
        // A date made of zeros (LibreOffice) says nothing and may stay.
        if (x.M !== undefined) expect(x.M, name).toMatch(/^D:0+Z?$/);
      }
      // The photos: the same pixels, without what the camera and the editor wrote.
      expect(out.photosAfter.map((p) => p.pixels), name).toEqual(out.photosBefore.map((p) => p.pixels));
      for (const p of out.photosAfter) {
        expect(p.gps, name).toBe(false);
        expect(p.xmp, name).toBe(false);
        expect(p.tags.every((t) => TECHNICAL_TAGS.has(t)), `${name}: ${p.tags}`).toBe(true);
        expect(p.exif.every((t) => TECHNICAL_TAGS.has(t)), `${name}: ${p.exif}`).toBe(true);
      }
    }
  });

  it.skipIf(!hasTools)('keeps a PDF/A a PDF/A, and links working with the name of the file', () => {
    const pdfa = load('other/letter-pdfa.pdf');
    const out = compare(pdfa, clean(analyze(pdfa), PRESETS.privacy).bytes);
    expect(out.after.xmp).toContain('<pdfaid:part>2</pdfaid:part>');
    expect(out.after.xmp).toContain('<pdfaid:conformance>B</pdfaid:conformance>');
    expect(out.after.xmp).not.toContain('María');
    expect(out.after.meta).toEqual({});

    const report = load('other/report.pdf');
    const clean1 = clean(analyze(report), PRESETS.privacy).bytes;
    expect(containsAscii(clean1, '(facturas-mayo.pdf)')).toBe(true);
    expect(containsAscii(clean1, 'Users')).toBe(false);
  });

  it.skipIf(!hasTools)('removes only the place with the location preset', () => {
    const original = load('other/compressed.pdf');
    const { before, result, after, check } = cleaned(original, PRESETS.location);
    expect(check.imageIdentical).toBe(true);
    // The place, and keys or home paths (the preset removes those wherever they are).
    const sensitive = (f: Analysis['fields'][number]) => f.secrets.some((x) => x.severity !== 'low');
    expect(result.removed.every((f) => f.kind === 'location' || sensitive(f))).toBe(true);
    expect(result.removed.length).toBe(before.fields.filter((f) => f.kind === 'location' || sensitive(f)).length);
    expect(field(after, 'Author')?.value).toBe('María López');
    expect(field(after, 'Make')?.value).toBe('Canon');
    const out = compare(original, result.bytes);
    expect(out.pagesSame).toBe(true);
    expect(out.photosAfter[0].gps).toBe(false);
    expect(out.photosAfter[0].tags).toContain(0x010f);
  });

  it('keeps what the options keep', () => {
    const { result, after } = cleaned(load('other/report.pdf'), { remove: ['author'], removeSensitive: false });
    // Earlier versions go too: they hold the author.
    expect(result.removed.every((f) => f.kind === 'author' || f.contains?.includes('author'))).toBe(true);
    expect(field(after, 'PreviousVersions')).toBeUndefined();
    expect(field(after, 'Author')).toBeUndefined();
    expect(field(after, 'CommentAuthors')).toBeUndefined();
    expect(field(after, 'Title')?.value).toBe('Informe de gastos (final)');
    expect(field(after, 'CommentDates')).toBeDefined();
    expect(field(after, 'GPSLatitude')).toBeDefined();
  });

  it('reads the clean file the way the app reads it', async () => {
    const original = load('other/report.pdf');
    const before = await analyzeBytes(original, false);
    const result = clean(before, PRESETS.privacy);
    const after = await analyzeBytes(result.bytes, false);
    expect(verify(before, after).imageIdentical).toBe(true);
    expect(personal(after)).toEqual([]);
  });
});

describe('PDFs Lookr only inspects', () => {
  it('does not clean encrypted or signed files', async () => {
    for (const [name, reason] of [
      ['other/protected.pdf', 'encrypted'],
      ['other/signed.pdf', 'signed'],
    ] as const) {
      const bytes = load(name);
      let error: unknown;
      try {
        analyze(bytes);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ProtectedFileError);
      expect((error as ProtectedFileError).reason).toBe(reason);
      await expect(analyzeBytes(bytes)).rejects.toBeInstanceOf(ProtectedFileError);
      // What can be read is still shown.
      const inspection = await inspectFile(bytesSource(bytes), name);
      expect(inspection.type.id).toBe('pdf');
    }
    const signed = await inspectFile(bytesSource(load('other/signed.pdf')), 'signed.pdf');
    expect(signed.fields.find((f) => f.key === 'Author')?.value).toBe('María López');
  });

  it('does not clean a file that was cut off', async () => {
    const report = load('other/report.pdf');
    for (const at of [0.3, 0.6, 0.9]) {
      const cut = report.subarray(0, Math.floor(report.length * at));
      await expect(analyzeBytes(cut)).rejects.toBeInstanceOf(CorruptFileError);
      expect((await inspectFile(bytesSource(cut), 'cut.pdf')).type.id).toBe('pdf');
    }
    await expect(analyzeBytes(report.subarray(0, Math.floor(report.length * 0.6)))).rejects.toBeInstanceOf(IncompleteFileError);
  });
});

describe('damaged PDFs', () => {
  const encoder = new TextEncoder();
  const insert = (b: Uint8Array, at: number, text: string) => {
    const extra = encoder.encode(text);
    const out = new Uint8Array(b.length + extra.length);
    out.set(b.subarray(0, at));
    out.set(extra, at);
    out.set(b.subarray(at), at + extra.length);
    return out;
  };

  it.skipIf(!hasTools)('cleans a file whose cross-reference table points to the wrong places', () => {
    const original = load('other/report.pdf');
    // A comment after the header moves every object: the offsets in the table are all wrong.
    const shifted = insert(original, 15, '% moved by a careless editor\n');
    const { result, after, check } = cleaned(shifted, PRESETS.privacy);
    expect(check.imageIdentical).toBe(true);
    expect(personal(after)).toEqual([]);
    expect(compare(original, result.bytes).pagesSame).toBe(true);
  });

  it.skipIf(!hasTools)('cleans a file without a cross-reference table, reading every object', () => {
    for (const name of ['report.pdf', 'compressed.pdf']) {
      const original = load(`other/${name}`);
      const broken = original.slice();
      // `startxref` no longer says where the tables are.
      for (let i = 0; i + 9 <= broken.length; i++) {
        if (String.fromCharCode(...broken.subarray(i, i + 9)) === 'startxref') broken[i + 8] = 0x78;
      }
      const { result, after, check } = cleaned(broken, PRESETS.privacy);
      expect(check.imageIdentical, name).toBe(true);
      expect(personal(after), name).toEqual([]);
      const out = compare(original, result.bytes);
      expect(out.pagesSame, name).toBe(true);
      expect(out.textSame, name).toBe(true);
      expect(containsAscii(result.bytes, 'Lucía Gómez'), name).toBe(false);
    }
  });

  it('finds and removes data after the end of the file', () => {
    const original = load('other/compressed.pdf');
    const hidden = new Uint8Array([...original, ...encoder.encode('secret notes appended after the end')]);
    const a = analyze(hidden);
    expect(a.fields.find((f) => f.id === 'trailing')?.size).toBe(35);
    expect(a.warnings).toContain('hidden-data');
    const { result, check } = cleaned(hidden, PRESETS.privacy);
    expect(check.imageIdentical).toBe(true);
    expect(containsAscii(result.bytes, 'secret notes')).toBe(false);
    // Kept when the options keep hidden data.
    const kept = clean(a, { remove: ['author'], removeSensitive: false });
    expect(containsAscii(kept.bytes, 'secret notes')).toBe(true);
  });

  it('never throws anything but its own errors on random damage', () => {
    const original = load('other/compressed.pdf');
    let seed = 7;
    const next = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
    for (let n = 0; n < 60; n++) {
      const b = original.slice();
      for (let k = 0; k < 8; k++) b[next() % b.length] = next() & 0xff;
      try {
        const a = analyze(b);
        const r = clean(a, PRESETS.privacy);
        expect(r.bytes.length).toBeGreaterThan(0);
      } catch (e) {
        expect(e instanceof CorruptFileError || e instanceof ProtectedFileError, String(e)).toBe(true);
      }
    }
  });
});
