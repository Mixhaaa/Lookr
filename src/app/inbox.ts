// Files shared to Lookr from another app (Android, with Lookr installed). The service worker receives
// them, keeps them in this site's own storage and opens the page with ?shared=1; the page takes them
// from there and deletes them. They never leave the device.

export const INBOX = 'lookr-inbox';

export async function takeSharedFiles(): Promise<File[]> {
  if (typeof caches === 'undefined') return [];
  const cache = await caches.open(INBOX);
  const files: File[] = [];
  for (const req of await cache.keys()) {
    const res = await cache.match(req);
    await cache.delete(req);
    if (!res) continue;
    const blob = await res.blob();
    let name = 'file';
    try {
      name = decodeURIComponent(res.headers.get('x-name') ?? '') || name;
    } catch {
      // A name that is not valid UTF-8: keep the default.
    }
    files.push(new File([blob], name, { type: blob.type }));
  }
  await caches.delete(INBOX);
  return files;
}
