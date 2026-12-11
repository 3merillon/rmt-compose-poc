// RMT Compose v3 offline-resilient Service Worker.
const CACHE = 'rmt-compose-v3-shell-4';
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

function networkFirst(event, req, cacheKey, fallbackRoot = false, allowCacheWrite = true) {
  return fetch(req)
    .then((res) => {
      if (allowCacheWrite && isCacheable(req, res)) {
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
  const url = new URL(req.url);
  // Never intercept or cache cross-origin, Community Hub API, OAuth, or Turnstile requests.
  if (
    url.origin !== self.location.origin
    || url.hostname === 'hub.rmt.world'
    || url.hostname === 'challenges.cloudflare.com'
    || url.pathname.startsWith('/api/')
    || url.pathname.startsWith('/auth/')
  ) {
    return;
  }
  if (req.method !== 'GET') return;
  if (req.headers.has('Range')) return;

  const isCommunityShareRoot = url.pathname === '/' && url.searchParams.has('m');

  if (req.mode === 'navigate') {
    if (isCommunityShareRoot) {
      // Do not overwrite the '/' app-shell cache entry with a query-parameterized '/?m=...' response;
      // still serve the cached '/' app shell as an offline fallback when unreachable.
      event.respondWith(networkFirst(event, req, '/', true, false));
      return;
    }
    const cacheKey = url.pathname === '/' ? '/' : req;
    event.respondWith(networkFirst(event, req, cacheKey, true, true));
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

  if (isCommunityShareRoot) {
    event.respondWith(networkFirst(event, req, '/', true, false));
    return;
  }

  event.respondWith(networkFirst(event, req, req, false, true));
});
