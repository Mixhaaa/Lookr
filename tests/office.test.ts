// Word, Excel and PowerPoint files: the parts with metadata are edited, every other part is copied
// as it is. python-docx, openpyxl and python-pptx read the clean files on their own, and
// LibreOffice shows them exactly as it shows the originals.

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { afterAll, describe, expect, it } from 'vitest';
import { clean, CorruptFileError, PRESETS, UnsupportedFormatError, verify, type Analysis, type CleanOptions } from '../src/core';
import { analyzeBytes, field, load } from './helpers';

const dir = mkdtempSync(join(tmpdir(), 'lookr-office-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const runs = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const hasPython = runs('python3', ['-I', '-c', 'import docx, openpyxl, pptx, PIL']);
const hasOffice = hasPython && runs('soffice', ['--version']) && runs('pdftoppm', ['-v']);

const personal = (a: Analysis) => a.fields.filter((f) => f.kind !== 'technical');
const keys = (a: Analysis) => a.fields.map((f) => f.key);

async function cleaned(bytes: Uint8Array, options: CleanOptions) {
  const before = await analyzeBytes(bytes);
  const result = clean(before, options);
  const after = await analyzeBytes(result.bytes);
  return { before, result, after, check: verify(before, after) };
}

const decoder = new TextDecoder();
const part = (b: Uint8Array, name: string) => decoder.decode(unzipSync(b)[name]);

let files = 0;
function save(bytes: Uint8Array, name: string): string {
  const sub = join(dir, String(++files));
  mkdirSync(sub);
  const path = join(sub, name);
  writeFileSync(path, bytes);
  return path;
}

/** What python-docx, openpyxl or python-pptx read in a file (after zipfile checks every part). */
const READ = `
import json, sys, zipfile
kind, path = sys.argv[1], sys.argv[2]
assert zipfile.ZipFile(path).testzip() is None
out = {}
if kind == 'docx':
    import docx
    d = docx.Document(path)
    out['text'] = [p.text for p in d.paragraphs]
    out['images'] = len(d.inline_shapes)
    out['comments'] = [[c.author, c.text] for c in d.comments]
    cp = d.core_properties
    out['props'] = [cp.author, cp.last_modified_by, cp.title, cp.comments]
elif kind == 'xlsx':
    import openpyxl
    wb = openpyxl.load_workbook(path)
    out['cells'] = {ws.title: [[c.value for c in row] for row in ws.iter_rows()] for ws in wb}
    c = wb['Gastos']['B2'].comment
    out['comments'] = [[c.author, c.text]]
    out['images'] = len(wb['Gastos']._images)
    out['props'] = [wb.properties.creator, wb.properties.lastModifiedBy, wb.properties.title]
else:
    import pptx
    p = pptx.Presentation(path)
    out['text'] = [[sh.text_frame.text for sh in s.shapes if sh.has_text_frame] for s in p.slides]
    out['images'] = sum(1 for s in p.slides for sh in s.shapes if sh.shape_type == 13)
    cp = p.core_properties
    out['props'] = [cp.author, cp.last_modified_by, cp.title]
print(json.dumps(out, default=str))
`;

function pythonRead(bytes: Uint8Array, kind: 'docx' | 'xlsx' | 'pptx') {
  const r = spawnSync('python3', ['-I', '-c', READ, kind, save(bytes, `file.${kind}`)], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

/** LibreOffice turns both files into PDF; pdftoppm draws every page; the pictures must be the same. */
const RENDER = `
import json, subprocess, sys
from pathlib import Path
from PIL import Image, ImageChops
work = Path(sys.argv[1])
profile = (work / 'profile').as_uri()
pages = []
for i, f in enumerate(sys.argv[2:]):
    out = work / f'out{i}'
    subprocess.run(['soffice', f'-env:UserInstallation={profile}', '--headless', '--convert-to', 'pdf', '--outdir', str(out), f], check=True, capture_output=True, timeout=240)
    pdf = next(out.glob('*.pdf'))
    subprocess.run(['pdftoppm', '-r', '50', '-png', str(pdf), str(out / 'page')], check=True)
    pages.append(sorted(out.glob('page*.png')))
a, b = pages
same = len(a) == len(b) and all(ImageChops.difference(Image.open(x).convert('RGB'), Image.open(y).convert('RGB')).getbbox() is None for x, y in zip(a, b))
print(json.dumps({'pages': len(a), 'same': same}))
`;

function renderSame(original: Uint8Array, clean: Uint8Array, name: string) {
  const work = join(dir, `render${++files}`);
  mkdirSync(work);
  const r = spawnSync('python3', ['-I', '-c', RENDER, work, save(original, name), save(clean, name)], { encoding: 'utf8', timeout: 300_000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as { pages: number; same: boolean };
}

describe('letter.docx (Word: comments, tracked changes, a template, photos and a chart workbook)', () => {
  const bytes = load('other/letter.docx');

  it('finds the properties, the people, the paths, the photos and what is hidden inside', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('docx');
    expect(a.media).toBe('document');
    expect(field(a, 'dc:creator')?.value).toBe('María López');
    expect(field(a, 'cp:lastModifiedBy')?.value).toBe('Juan Pérez');
    expect(field(a, 'Company')?.value).toBe('Fotos María SL');
    expect(field(a, 'Cliente')?.value).toBe('Lucía Gómez');
    expect(field(a, 'CommentAuthors')?.value).toBe('María López');
    expect(field(a, 'RevisionAuthors')?.value).toBe('Juan Pérez (2)');
    expect(field(a, 'RevisionDates')?.kind).toBe('dates');
    expect(field(a, 'Accounts')?.secrets.map((s) => s.type)).toContain('email');
    expect(field(a, 'AttachedTemplate')?.secrets.map((s) => s.type)).toContain('home-path');
    expect(field(a, 'Thumbnail')?.preview?.mime).toBe('image/jpeg');
    // The photo in the text, the workbook of the chart, and a photo deleted from the text but left in the file.
    expect(a.location).toBeDefined();
    expect(a.fields.some((f) => f.id.startsWith('word/embeddings/') && f.key === 'dc:creator')).toBe(true);
    const unused = field(a, 'UnusedPart')!;
    expect(unused.value).toBe('word/media/borrada.jpeg');
    expect(unused.contains).toContain('location');
    expect(unused.preview?.mime).toBe('image/jpeg');
  });

  it('privacy: nothing personal is left, and the content is the same', async () => {
    const { result, after, check } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(check.imageIdentical).toBe(true);
    const out = unzipSync(result.bytes);
    expect(Object.keys(out)).not.toContain('word/media/borrada.jpeg');
    expect(Object.keys(out)).not.toContain('docProps/thumbnail.jpeg');
    expect(part(result.bytes, '_rels/.rels')).not.toContain('thumbnail');
    expect(part(result.bytes, 'word/document.xml')).not.toMatch(/Juan|2026-05/);
    expect(part(result.bytes, 'word/people.xml')).not.toMatch(/María|empresa|presenceInfo/);
    expect(part(result.bytes, 'word/settings.xml')).not.toContain('attachedTemplate');
    expect(part(result.bytes, 'word/_rels/settings.xml.rels')).not.toContain('Users');
  });

  it('cleaning a clean file changes nothing', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const again = clean(await analyzeBytes(result.bytes), PRESETS.everything);
    expect(again.changed).toBe(false);
  });

  it('only location: the photos lose their place, the deleted photo goes, the authors stay', async () => {
    const { after, result } = await cleaned(bytes, PRESETS.location);
    expect(after.fields.filter((f) => f.kind === 'location')).toEqual([]);
    expect(field(after, 'UnusedPart')).toBeUndefined();
    expect(field(after, 'dc:creator')?.value).toBe('María López');
    expect(field(after, 'CommentAuthors')?.value).toBe('María López');
    expect(part(result.bytes, 'word/comments.xml')).toContain('María López');
  });

  it('removing the dates but not the names: the comments keep who wrote them', async () => {
    const { after, result } = await cleaned(bytes, { remove: ['dates'], removeSensitive: false });
    expect(field(after, 'CommentAuthors')?.value).toBe('María López');
    expect(field(after, 'RevisionAuthors')?.value).toBe('Juan Pérez (2)');
    expect(field(after, 'CommentDates')).toBeUndefined();
    expect(field(after, 'RevisionDates')).toBeUndefined();
    expect(field(after, 'Modified')).toBeUndefined();
    // The people part keeps the names still used, and their accounts.
    expect(part(result.bytes, 'word/people.xml')).toContain('empresa.invalid');
  });

  it('removing the accounts but not the names', async () => {
    const before = await analyzeBytes(bytes);
    const options = { remove: [], removeSensitive: false };
    const r = clean(before, options);
    expect(r.changed).toBe(false);
    const accounts = field(before, 'Accounts')!;
    // As the app does it in "custom": everything kept but the accounts.
    const p = clean({ ...before, fields: before.fields.map((f) => (f.id === accounts.id ? { ...f, kind: 'location' as const } : f)) }, { remove: ['location'], removeSensitive: false });
    expect(part(p.bytes, 'word/people.xml')).not.toContain('presenceInfo');
    expect(part(p.bytes, 'word/people.xml')).toContain('María López');
    expect(part(p.bytes, 'word/comments.xml')).toContain('María López');
  });

  it.runIf(hasPython)('python-docx reads the same text, comments and picture, and no properties', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const a = pythonRead(bytes, 'docx');
    const b = pythonRead(result.bytes, 'docx');
    expect(b.text).toEqual(a.text);
    expect(b.images).toBe(a.images);
    expect(b.comments).toEqual([['Author', '¿Seguro que el sábado?']]);
    expect(b.props).toEqual(['', '', '', '']);
  });

  it.runIf(hasOffice)('LibreOffice shows the same pages', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    expect(renderSame(bytes, result.bytes, 'letter.docx')).toEqual({ pages: 1, same: true });
  }, 300_000);
});

describe('accounts.xlsx (Excel: legacy and threaded comments, accounts, the folder it was saved in)', () => {
  const bytes = load('other/accounts.xlsx');

  it('finds the people, the folder and the label', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('xlsx');
    expect(field(a, 'CommentAuthors')?.value).toBe('María López (2)');
    expect(field(a, 'CommentDates')?.value).toContain('2026-05-01');
    expect(field(a, 'Accounts')?.value).toContain('maria.lopez@empresa.invalid');
    expect(field(a, 'absPath')?.value).toBe('C:\\Users\\maria\\Documents\\Fiesta\\');
    expect(field(a, 'fileSharing')?.value).toBe('María López');
    expect(field(a, 'MSIP_Label_0f1e2d3c_Owner')?.secrets.map((s) => s.type)).toEqual(['email']);
    // A path written in a cell is content: shown, not removed.
    expect(a.content?.map((c) => c.where)).toEqual(['xl/worksheets/sheet2.xml']);
  });

  it('privacy: nothing personal is left; the cells and the comment text stay', async () => {
    const { result, after, check } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(check.imageIdentical).toBe(true);
    const wb = part(result.bytes, 'xl/workbook.xml');
    expect(wb).not.toMatch(/absPath|María/);
    expect(part(result.bytes, 'xl/persons/person.xml')).not.toMatch(/María|userId|providerId/);
    expect(part(result.bytes, 'xl/threadedComments/threadedComment1.xml')).toContain('dT="1980-01-01T00:00:00Z"');
    expect(after.content?.length).toBe(1);
  });

  it.runIf(hasPython)('openpyxl reads the same cells; the comment starts with "Author:"', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const a = pythonRead(bytes, 'xlsx');
    const b = pythonRead(result.bytes, 'xlsx');
    expect(b.cells).toEqual(a.cells);
    expect(b.images).toBe(1);
    expect(b.comments).toEqual([['Author', 'Author:\nRevisar el precio']]);
    // openpyxl gives its own name when a file has no creator.
    expect(b.props).toEqual(['openpyxl', null, null]);
    expect(part(result.bytes, 'docProps/core.xml')).not.toMatch(/creator|lastModifiedBy|María/);
  });

  it.runIf(hasOffice)('LibreOffice shows the same pages', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const r = renderSame(bytes, result.bytes, 'accounts.xlsx');
    expect(r.same).toBe(true);
    expect(r.pages).toBeGreaterThan(0);
  }, 300_000);
});

describe('slides.pptx (PowerPoint: old and new comments)', () => {
  const bytes = load('other/slides.pptx');

  it('finds who commented, with their accounts', async () => {
    const a = await analyzeBytes(bytes);
    expect(a.format).toBe('pptx');
    expect(field(a, 'CommentAuthors')?.value).toBe('María López, Juan Pérez');
    expect(field(a, 'Accounts')?.secrets.filter((s) => s.type === 'email')).toHaveLength(2);
    expect(field(a, 'CommentDates')?.value).toBe('2026-05-01 10:40:00 – 2026-05-02 08:15:00');
  });

  it('privacy: names become "Author", accounts and dates go, the slides stay', async () => {
    const { result, after, check } = await cleaned(bytes, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(check.imageIdentical).toBe(true);
    expect(part(result.bytes, 'ppt/commentAuthors.xml')).toMatch(/name="Author" initials="A"/);
    expect(part(result.bytes, 'ppt/commentAuthors.xml')).not.toContain('presenceInfo');
    expect(part(result.bytes, 'ppt/authors.xml')).toMatch(/name="Author" initials="A" userId="Author" providerId="None"/);
    expect(part(result.bytes, 'ppt/comments/comment1.xml')).toContain('Cambiar la foto');
  });

  it.runIf(hasPython)('python-pptx reads the same slides', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    const a = pythonRead(bytes, 'pptx');
    const b = pythonRead(result.bytes, 'pptx');
    expect(b.text).toEqual(a.text);
    expect(b.images).toBe(1);
    expect(b.props).toEqual(['', '', '']);
  });

  it.runIf(hasOffice)('LibreOffice shows the same slides', async () => {
    const { result } = await cleaned(bytes, PRESETS.everything);
    expect(renderSame(bytes, result.bytes, 'slides.pptx')).toEqual({ pages: 1, same: true });
  }, 300_000);
});

describe('Office files of other kinds', () => {
  const letter = load('other/letter.docx');

  /** The letter with some parts changed or added. */
  function variant(edit: (parts: Record<string, Uint8Array>) => void): Uint8Array {
    const parts = unzipSync(letter);
    edit(parts);
    return zipSync(parts);
  }

  it('a Word file with macros: its own type and extension, and a warning', async () => {
    const docm = variant((p) => {
      const types = decoder.decode(p['[Content_Types].xml']).replace('wordprocessingml.document.main+xml', 'DUMMY');
      p['[Content_Types].xml'] = strToU8(types.replace('application/vnd.openxmlformats-officedocument.DUMMY', 'application/vnd.ms-word.document.macroEnabled.main+xml'));
      p['word/vbaProject.bin'] = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0, 0, 0, 0]);
      const rels = decoder.decode(p['word/_rels/document.xml.rels']);
      p['word/_rels/document.xml.rels'] = strToU8(rels.replace('</Relationships>', '<Relationship Id="rIdVba" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>'));
    });
    const a = await analyzeBytes(docm);
    expect(a.ext).toBe('docm');
    expect(a.mime).toBe('application/vnd.ms-word.document.macroEnabled.12');
    expect(a.label).toBe('DOCM');
    expect(a.warnings).toContain('macros');
    // The macros are kept: cleaning does not change what the document does.
    const r = clean(a, PRESETS.everything);
    expect(Object.keys(unzipSync(r.bytes))).toContain('word/vbaProject.bin');
  });

  it('a link to a workbook on the author’s computer keeps only the file name', async () => {
    const withLink = variant((p) => {
      const rels = decoder.decode(p['word/_rels/document.xml.rels']);
      p['word/_rels/document.xml.rels'] = strToU8(
        rels.replace('</Relationships>', '<Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/oleObject" Target="file:///C:\\Users\\maria\\Documents\\Ventas%202026.xlsx" TargetMode="External"/></Relationships>'),
      );
    });
    const { before, result, after } = await cleaned(withLink, PRESETS.privacy);
    expect(field(before, 'ExternalLink')?.value).toBe('C:\\Users\\maria\\Documents\\Ventas 2026.xlsx');
    expect(field(after, 'ExternalLink')).toBeUndefined();
    expect(part(result.bytes, 'word/_rels/document.xml.rels')).toContain('Target="Ventas%202026.xlsx" TargetMode="External"');
  });

  it.runIf(hasPython)('data descriptors and ZIP64 records (as Python writes to a pipe) are read and written plainly', async () => {
    const script = `
import sys, zipfile
src = zipfile.ZipFile(sys.argv[1])
with zipfile.ZipFile(sys.stdout.buffer, 'w', zipfile.ZIP_DEFLATED) as z:
    for i in src.infolist():
        info = zipfile.ZipInfo(i.filename, date_time=i.date_time)
        info.compress_type = zipfile.ZIP_DEFLATED
        with z.open(info, 'w', force_zip64=True) as w:
            w.write(src.read(i.filename))
`;
    const r = spawnSync('python3', ['-I', '-c', script, save(letter, 'letter.docx')], { maxBuffer: 64 * 1024 * 1024 });
    expect(r.status, String(r.stderr)).toBe(0);
    const streamed = new Uint8Array(r.stdout);
    expect(streamed[6] & 0x08).toBe(0x08); // a data descriptor follows the first part
    const { result, after, check } = await cleaned(streamed, PRESETS.privacy);
    expect(personal(after)).toEqual([]);
    expect(check.imageIdentical).toBe(true);
    expect(result.bytes[6] & 0x08).toBe(0);
    expect(pythonRead(result.bytes, 'docx').text).toEqual(pythonRead(letter, 'docx').text);
  });

  it('data after the archive is found and removed', async () => {
    const tail = strToU8('hidden after the end of the ZIP');
    const withTail = new Uint8Array([...letter, ...tail]);
    const { before, result } = await cleaned(withTail, PRESETS.privacy);
    // (A photo inside has data after its end too: that one is its own field.)
    expect(before.fields.find((f) => f.id === 'trailing')?.size).toBe(tail.length);
    expect(field(await analyzeBytes(letter), 'TrailingData')?.id).not.toBe('trailing');
    expect(result.bytes.length).toBeLessThan(letter.length);
    const kept = clean(before, { remove: ['author'], removeSensitive: false });
    expect(decoder.decode(kept.bytes.subarray(-tail.length))).toBe('hidden after the end of the ZIP');
  });

  it('the dates of the ZIP entries become 1980-01-01, the date that means none', async () => {
    const { before, result } = await cleaned(letter, PRESETS.privacy);
    expect(field(before, 'Modified')?.value).toBe('2026-05-01 10:20');
    // Local header of the first entry: time 0, date 1980-01-01.
    expect([result.bytes[10], result.bytes[11], result.bytes[12], result.bytes[13]]).toEqual([0, 0, 0x21, 0]);
  });

  it('the same file cleaned twice gives the same bytes', async () => {
    const a = clean(await analyzeBytes(letter), PRESETS.privacy).bytes;
    const b = clean(await analyzeBytes(letter), PRESETS.privacy).bytes;
    expect(a).toEqual(b);
  });

  it.runIf(hasPython)('two parts with the same name: only inspected (which one Office reads is not certain)', async () => {
    const script = `
import sys, zipfile, warnings
warnings.simplefilter('ignore')
src = zipfile.ZipFile(sys.argv[1])
with zipfile.ZipFile(sys.stdout.buffer, 'w') as z:
    for i in src.infolist():
        z.writestr(i.filename, src.read(i.filename))
    z.writestr('word/document.xml', b'<w:document/>')
`;
    const r = spawnSync('python3', ['-I', '-c', script, save(letter, 'letter.docx')], { maxBuffer: 64 * 1024 * 1024 });
    expect(r.status, String(r.stderr)).toBe(0);
    await expect(analyzeBytes(new Uint8Array(r.stdout))).rejects.toBeInstanceOf(CorruptFileError);
  });

  it('a ZIP that is not an Office file is not cleaned', async () => {
    const zip = zipSync({ 'notes.txt': strToU8('hello'), 'word/document.xml': strToU8('<x/>') });
    await expect(analyzeBytes(zip)).rejects.toBeInstanceOf(UnsupportedFormatError);
  });

  it('the names of the parts are in order and none is lost', async () => {
    const before = Object.keys(unzipSync(letter));
    const { result } = await cleaned(letter, PRESETS.everything);
    const after = Object.keys(unzipSync(result.bytes));
    expect(after).toEqual(before.filter((n) => n !== 'docProps/thumbnail.jpeg' && n !== 'word/media/borrada.jpeg'));
    expect(keys(await analyzeBytes(result.bytes))).not.toContain('Thumbnail');
  });
});

it('the fixtures directory has the three Office documents', () => {
  const names = readdirSync(join(__dirname, 'fixtures', 'generated', 'other'));
  expect(names).toEqual(expect.arrayContaining(['letter.docx', 'accounts.xlsx', 'slides.pptx']));
});
