'use strict';
/**
 * The PWA shell's service worker (2026-12-18, jack-of-all-trades
 * item 9). Deliberately conservative, because this site's static
 * law is no-store for a reason (see server.js: a cached client
 * once resurrected a pre-fix sign-in flow mid-login):
 *
 *   - /api/* — NEVER intercepted. Proofs, trades, and the access
 *     gate are the network's business alone; a cached API answer
 *     would be a lie with a timestamp.
 *   - Documents, scripts, styles — NEVER intercepted. A page
 *     load always gets the current client, exactly as the
 *     server's no-store headers demand.
 *   - /assets/* and /vendor/* (the plates and the vendored chart
 *     library — artwork and third-party code that change only
 *     by deploy) — stale-while-revalidate: the cached copy paints
 *     instantly, the network refreshes it behind the paint.
 *
 * The worker exists so the store installs to a home screen and
 * its artwork survives a flaky connection — not to make the app
 * "work offline." The desk is a live market; offline prices
 * would be fiction.
 */
const CACHE = 'mememart-assets-v1';

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  let url;
  try { url = new URL(req.url); } catch { return; }
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  const cacheable = url.pathname.startsWith('/assets/') || url.pathname.startsWith('/vendor/');
  if (!cacheable) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    const refresh = fetch(req).then(async (res) => {
      if (res && res.ok) { try { await cache.put(req, res.clone()); } catch { /* a full cache is not an error worth surfacing */ } }
      return res;
    }).catch(() => null);
    if (hit) { event.waitUntil(refresh); return hit; }
    const fresh = await refresh;
    return fresh || new Response('offline', { status: 503, statusText: 'offline' });
  })());
});
