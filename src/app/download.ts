// Saving files: one at a time, or several in a ZIP (made in the browser with fflate).

import { zipSync } from 'fflate';

export function saveBytes(bytes: Uint8Array, name: string, type: string): void {
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** `foto.jpg` → `foto-limpia.jpg` */
export function cleanName(name: string, suffix: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}${suffix}${name.slice(dot)}` : `${name}${suffix}`;
}

export function saveZip(files: Array<{ name: string; bytes: Uint8Array }>, zipName: string): void {
  const entries: Record<string, [Uint8Array, { level: 0 }]> = {};
  for (const f of files) {
    let name = f.name.replace(/[\\/]/g, '_');
    // Two files with the same name get a number.
    for (let n = 2; entries[name]; n++) name = cleanName(f.name.replace(/[\\/]/g, '_'), ` (${n})`);
    entries[name] = [f.bytes, { level: 0 }]; // images are already compressed
  }
  saveBytes(zipSync(entries), zipName, 'application/zip');
}
