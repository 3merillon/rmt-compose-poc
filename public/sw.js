// RMT Compose v3 offline-resilient Service Worker.
const CACHE = 'rmt-compose-v3-shell-2';
const PRECACHE = ['/', '/styles.css', '/styles-v3.css', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(PRECACHE).catch(() => {})),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))),
  );
  self.clients.claim();
});

function networkFirst(req, fallbackRoot = false) {
  return fetch(req)
    .then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    })
    .catch(() => caches.match(req).then((r) => r || (fallbackRoot ? caches.match('/') : undefined)));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return; // Never serve stale auth/hub API calls.

  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req, true));
    return;
  }

  // Only immutable content-hashed Vite bundles under /assets/ use cache-first.
  // Unhashed files (CSS, /wasm/, /worklets/, /modules/, icons, manifest) use network-first
  // so fresh deploys never mix old stylesheets or WASM with newly built JS chunks.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((cached) => cached || fetch(req).then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })),
    );
    return;
  }

  event.respondWith(networkFirst(req, false));
});
