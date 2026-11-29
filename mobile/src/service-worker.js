const cacheName = '__APP_CACHE__';
const files = /* APP_FILES */ [];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll(files.map((path) => new Request(path, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('vibescreen-shell-') && key !== cacheName) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});

async function appPage(request) {
  try {
    return await fetch(request, { signal: AbortSignal.timeout(1600) });
  } catch {
    // A previously installed entry can still open while the LAN address is unavailable.
  }
  return (await (await caches.open(cacheName)).match('/')) ?? Response.error();
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (event.request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(appPage(event.request));
  } else if (files.includes(url.pathname)) {
    const asset = caches.open(cacheName).then((cache) => cache.match(url.pathname)).catch(() => undefined);
    event.respondWith(asset.then((cached) => cached ?? fetch(event.request)));
  }
});
