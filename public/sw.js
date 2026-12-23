/* Volatile Void - offline play (V3.26).
 *
 * Keeps a copy of the game so it opens with no internet, in a browser tab or
 * from the home screen. Online, the newest version is always fetched first,
 * so nobody is left on an old build; only when the network fails (or takes
 * longer than WAIT_MS) is the saved copy played. The leaderboard
 * (/api/scores) is never touched: it is live or, offline, the game's own
 * local board, as before.
 *
 * Registered by index.html only on the game's own site - not on itch.io and
 * not in the desktop build.
 */
const CACHE = 'vv-offline-1';
const CORE = [
  './',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png'
];
const WAIT_MS = 4000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;     // somebody else's address
  if (url.pathname.startsWith('/api/')) return;         // the leaderboard is always live
  if (url.pathname === '/' || url.pathname === '/index.html') {
    e.respondWith(page(e));
    return;
  }
  // icons and the manifest: the saved copy, else the network (and save it)
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }))
  );
});

// The game page: newest from the network if it answers in time, otherwise the
// saved copy. A good network answer always replaces the saved copy.
async function page(e) {
  const cache = await caches.open(CACHE);
  const fresh = fetch(new Request('./', { cache: 'no-store' })).then(async (res) => {
    const html = (res.headers.get('content-type') || '').includes('text/html');
    if (res.ok && !res.redirected && html) await cache.put('./', res.clone());
    return res;
  });
  e.waitUntil(fresh.catch(() => {}));
  try {
    const res = await Promise.race([fresh, new Promise((r) => setTimeout(r, WAIT_MS, null))]);
    if (res && res.ok) return res;
  } catch (err) { /* offline: fall through to the saved copy */ }
  const saved = await cache.match('./');
  if (saved) return saved;
  return fresh;   // nothing saved yet - whatever the network gives
}
