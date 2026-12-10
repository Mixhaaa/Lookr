// Lookr's service worker: keeps a copy of the app so it also works offline, and receives files
// shared to Lookr from other apps (Android). It only ever fetches files of this same site: the files
// you check are never sent anywhere.
// The build fills in VERSION and FILES (see vite.config.ts).

const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `lookr-${VERSION}`;
// Files shared to Lookr wait here until the page takes them (src/app/inbox.ts).
const INBOX = 'lookr-inbox';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll([new Request('./', { cache: 'reload' }), ...FILES]);
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Copies of older versions are no longer needed.
      for (const key of await caches.keys()) if (key.startsWith('lookr-') && key !== CACHE && key !== INBOX) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

/** Files shared from another app (the manifest's share_target): kept on the device for the page. */
async function receiveShare(req) {
  const data = await req.formData();
  const inbox = await caches.open(INBOX);
  let n = 0;
  for (const file of data.getAll('files')) {
    if (typeof file === 'string') continue;
    const headers = { 'content-type': file.type || 'application/octet-stream', 'x-name': encodeURIComponent(file.name || 'file') };
    await inbox.put(new Request(`./inbox/${Date.now()}-${n++}`), new Response(file, { headers }));
  }
  return Response.redirect('./?shared=1', 303);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(receiveShare(req).catch(() => Response.redirect('./', 303)));
    return;
  }
  if (req.method !== 'GET') return;

  if (req.mode === 'navigate') {
    // The page: network first, so updates arrive; the saved copy when offline.
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const res = await fetch(req);
          if (res.ok) await cache.put('./', res.clone());
          return res;
        } catch {
          return (await cache.match('./', { ignoreVary: true })) || Response.error();
        }
      })(),
    );
    return;
  }

  // Scripts and styles have a hash in their names, and each new version saves its own copy of the rest: cache first.
  event.respondWith(
    (async () => {
      const hit = await caches.match(req, { ignoreSearch: true, ignoreVary: true });
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok && res.type === 'basic') {
        const cache = await caches.open(CACHE);
        await cache.put(req, res.clone());
      }
      return res;
    })(),
  );
});
