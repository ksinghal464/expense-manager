// Service worker: makes the app installable and lets the shell open offline.
// - /api/* and non-GET requests are never touched, so data and the auth cookie
//   always go straight to the network.
// - Page loads are network-first (you get the latest deploy when online), falling
//   back to the saved app page when offline or when the network is too slow. A
//   page is only used once all its build files are saved, so it can't open blank.
// - Hashed build files under /assets/ are cache-first (their names change on
//   every deploy); files no longer referenced by the latest shell are pruned.
// - Other static files (icons, manifest) are served from cache and refreshed
//   in the background.
const CACHE = 'em-static-v2';
const SHELL = '/';
// How long opening the app may wait for the network before the saved page is used.
const SHELL_WAIT_MS = 3000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    latestShell()
      .catch(() => {})
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const assetsOf = (html) => [...new Set(html.match(/\/assets\/[^"'\s)]+/g) || [])];

/**
 * Fetch the current page and make it the saved one, together with the styles and
 * scripts it needs. A page without those files opens as a blank screen, so it is
 * only saved, and only returned, once all of them are here.
 */
async function latestShell() {
  // no-store: with anything else, a stalled earlier request holds this one up too.
  const res = await fetch(SHELL, { cache: 'no-store' });
  if (!res.ok || !(res.headers.get('content-type') || '').includes('text/html'))
    throw new Error('App page not available');
  const html = await res.text();
  const cache = await caches.open(CACHE);
  const needed = assetsOf(html);
  await Promise.all(needed.map((path) => cacheFirst(path, true)));
  await cache.put(SHELL, page(html));
  for (const req of await cache.keys()) {
    const path = new URL(req.url).pathname;
    if (path.startsWith('/assets/') && !needed.includes(path)) await cache.delete(req);
  }
  return page(html);
}

const page = (html) => new Response(html, { headers: { 'content-type': 'text/html' } });

/** The saved page, unless one of its files is missing. */
async function savedShell() {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(SHELL);
  if (!hit) return null;
  for (const path of assetsOf(await hit.clone().text()))
    if (!(await cache.match(path))) return null;
  return hit;
}

/** Latest page; the saved one when there is no connection or it takes too long. */
async function shell(request, latest) {
  const late = new Promise((resolve) => setTimeout(resolve, SHELL_WAIT_MS));
  const fresh = await Promise.race([latest.catch(() => null), late]);
  return fresh || (await savedShell()) || (await latest.catch(() => null)) || fetch(request);
}

async function cacheFirst(request, mustWork = false) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const res = await fetch(request);
  // Never store the HTML page under a script/style name.
  if (res.ok && !(res.headers.get('content-type') || '').includes('text/html'))
    await cache.put(request, res.clone());
  else if (mustWork) throw new Error(`Missing build file ${request}`);
  return res;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  const fresh = fetch(request)
    .then((res) => {
      if (res.ok) cache.put(request, res.clone());
      return res;
    })
    .catch(() => hit);
  return hit || fresh;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (req.mode === 'navigate') {
    // Leave standalone static pages (e.g. /privacy.html) alone.
    if (/\.[a-z0-9]+$/i.test(url.pathname)) return;
    const latest = latestShell();
    event.waitUntil(latest.catch(() => {})); // finishes saving even if the old page was shown
    event.respondWith(shell(req, latest));
  } else if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(req));
  } else if (/^\/(icons\/|manifest\.webmanifest$)/.test(url.pathname)) {
    event.respondWith(staleWhileRevalidate(req));
  }
});
