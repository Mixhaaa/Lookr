// Lookr's service worker: keeps a copy of the app so it also works offline.
// It only ever fetches files of this same site. Your images never pass through here.
// The build fills in VERSION and FILES (see vite.config.ts).

const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `lookr-${VERSION}`;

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
      for (const key of await caches.keys()) if (key.startsWith('lookr-') && key !== CACHE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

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
