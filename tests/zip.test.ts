// The ZIP of clean files is written by Lookr itself: check it with fflate and, when Python is
// installed, with Python's zipfile (an independent reader).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { uniqueName, zipBlobs } from '../src/app/zip';

const enc = new TextEncoder();

async function zipOf(files: Array<[string, string | Uint8Array]>): Promise<Uint8Array> {
  const blob = await zipBlobs(files.map(([name, data]) => ({ name, blob: new Blob([typeof data === 'string' ? enc.encode(data) : (data as Uint8Array<ArrayBuffer>)]) })));
  return new Uint8Array(await blob.arrayBuffer());
}

const hasPython = spawnSync('python3', ['-c', 'import zipfile'], { stdio: 'ignore' }).status === 0;

describe('zipBlobs', () => {
  it('stores every file unchanged, with unique UTF-8 names', async () => {
    const big = new Uint8Array(300_000).map((_, i) => (i * 7919) & 0xff);
    const zip = await zipOf([
      ['foto.jpg', 'uno'],
      ['foto.jpg', 'dos'],
      ['cumpleaños.jpg', big],
      ['vacío.txt', ''],
    ]);
    const files = unzipSync(zip);
    expect(Object.keys(files)).toEqual(['foto.jpg', 'foto (2).jpg', 'cumpleaños.jpg', 'vacío.txt']);
    expect(new TextDecoder().decode(files['foto.jpg'])).toBe('uno');
    expect(new TextDecoder().decode(files['foto (2).jpg'])).toBe('dos');
    expect(files['cumpleaños.jpg']).toEqual(big);
    expect(files['vacío.txt'].length).toBe(0);
  });

  it('says nothing about when it was made: every entry is dated 1 January 1980', async () => {
    const zip = await zipOf([['a.txt', 'a']]);
    const v = new DataView(zip.buffer);
    expect(v.getUint32(0, true)).toBe(0x04034b50);
    expect(v.getUint16(10, true)).toBe(0); // time
    expect(v.getUint16(12, true)).toBe(0x21); // 1980-01-01
  });

  it('an empty list is a valid, empty ZIP', async () => {
    expect(Object.keys(unzipSync(await zipOf([])))).toEqual([]);
  });

  it.skipIf(!hasPython)("Python's zipfile reads it and finds no errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lookr-zip-'));
    try {
      const path = join(dir, 'test.zip');
      writeFileSync(path, await zipOf([['foto.jpg', 'uno'], ['foto.jpg', 'dos'], ['cumpleaños.jpg', 'tres']]));
      const script = [
        'import sys, zipfile',
        'z = zipfile.ZipFile(sys.argv[1])',
        'assert z.testzip() is None',
        'print("|".join(f"{i.filename}={z.read(i).decode()}={i.date_time[0]}" for i in z.infolist()))',
      ].join('\n');
      const out = spawnSync('python3', ['-I', '-c', script, path], { encoding: 'utf8' });
      expect(out.stderr).toBe('');
      expect(out.stdout.trim()).toBe('foto.jpg=uno=1980|foto (2).jpg=dos=1980|cumpleaños.jpg=tres=1980');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('uniqueName', () => {
  it('makes names safe for any system', () => {
    const used = new Set<string>();
    // No folders and no hidden files: an entry cannot land outside the folder it is unzipped in.
    const evil = uniqueName('../../etc/passwd', used);
    expect(evil).not.toMatch(/[\\/]|^\./);
    expect(evil).toBe('__.._etc_passwd');
    expect(uniqueName('a:b*c?.jpg', used)).toBe('a_b_c_.jpg');
    expect(uniqueName('', used)).toBe('file');
  });

  it('numbers repeated names without caring about case', () => {
    const used = new Set<string>();
    expect(['IMG.jpg', 'img.JPG', 'img.jpg', 'notes'].map((n) => uniqueName(n, used))).toEqual(['IMG.jpg', 'img (2).JPG', 'img (3).jpg', 'notes']);
  });
});
