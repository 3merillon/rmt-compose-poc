// RMT Compose v3 offline-resilient Service Worker.
const CACHE = 'rmt-compose-v3-shell-3';
const ASSETS_CACHE = 'rmt-compose-v3-assets-1';
const KEEP_CACHES = new Set([CACHE, ASSETS_CACHE]);
const PRECACHE = ['/', '/styles.css', '/styles-v3.css', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(PRECACHE).catch(() => {}))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => !KEEP_CACHES.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function isCacheable(req, res) {
  if (!res || res.status !== 200 || res.type !== 'basic') return false;
  if (req.cache === 'no-store') return false;
  return !/no-store/i.test(res.headers.get('Cache-Control') || '');
}

function networkFirst(event, req, cacheKey, fallbackRoot = false) {
  return fetch(req)
    .then((res) => {
      if (isCacheable(req, res)) {
        const copy = res.clone();
        event.waitUntil(caches.open(CACHE).then((c) => c.put(cacheKey, copy)).catch(() => {}));
      }
      return res;
    })
    .catch(() =>
      caches.open(CACHE).then((c) =>
        c.match(cacheKey).then((r) => {
          if (r) return r;
          if (fallbackRoot) return c.match('/').then((root) => root || Response.error());
          return Response.error();
        }),
      ),
    );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (req.headers.has('Range')) return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept or cache auth or hub API requests.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;

  if (req.mode === 'navigate') {
    const cacheKey = url.pathname === '/' ? '/' : req;
    event.respondWith(networkFirst(event, req, cacheKey, true));
    return;
  }

  // Immutable content-hashed Vite bundles live in a separate cache so shell cache
  // bumps do not evict lazy chunks needed by already-open tabs.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(ASSETS_CACHE).then((cache) =>
        cache.match(req).then((cached) =>
          cached || fetch(req).then((res) => {
            if (isCacheable(req, res)) {
              const copy = res.clone();
              event.waitUntil(cache.put(req, copy).catch(() => {}));
            }
            return res;
          }).catch(() => Response.error()),
        ),
      ),
    );
    return;
  }

  event.respondWith(networkFirst(event, req, req, false));
});
