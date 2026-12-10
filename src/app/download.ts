// Saving clean files: downloading them, or opening the system's share sheet (Save Image, WhatsApp…).

export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.append(a);
  a.click();
  a.remove();
  // Large files are read by the download after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 120_000);
}

/** Whether this browser can share files at all (phones, and some desktop browsers). */
export const canShareFiles: boolean = (() => {
  try {
    return typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] });
  } catch {
    return false;
  }
})();

/** On a touch screen, sharing is the main way to save (to Photos, to a chat…); on a computer, downloading. */
export function prefersShare(): boolean {
  return canShareFiles && typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
}

export type ShareOutcome = 'shared' | 'cancelled' | 'unsupported' | 'failed';

/**
 * Opens the share sheet. Call it straight from a click, before any `await`: Safari only opens it
 * while the click is fresh.
 */
export async function shareFiles(files: File[]): Promise<ShareOutcome> {
  if (!canShareFiles || !navigator.canShare({ files })) return 'unsupported';
  try {
    await navigator.share({ files });
    return 'shared';
  } catch (e) {
    const name = (e as DOMException)?.name;
    if (name === 'AbortError') return 'cancelled';
    console.warn(e);
    return 'failed';
  }
}
