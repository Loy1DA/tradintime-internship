'use strict';
/**
 * Jack-of-all-trades item 9 (2026-12-18) — the PWA shell: the
 * manifest parses and names the store, its icons exist at the
 * promised sizes, the service worker serves with the right
 * type, and the worker's own text pins its conservative law —
 * it must never intercept /api/* or documents/scripts/styles
 * (the site's no-store rule exists because a cached client once
 * resurrected a pre-fix sign-in flow). The page links the
 * manifest and registers the worker.
 */
const fs = require('fs');
const path = require('path');
const { createHarness } = require('./harness');
const { buildApp, createServer } = require('../server');

const PUB = path.join(__dirname, '..', 'public');

async function serve(app) {
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => {
    const res = await fetch(base + p);
    return { res, text: await res.text() };
  };
  return { get, close: () => new Promise((r) => server.close(r)) };
}

async function run() {
  const h = createHarness('pwa');

  const manifest = JSON.parse(fs.readFileSync(path.join(PUB, 'manifest.webmanifest'), 'utf8'));
  h.eq('the manifest names the store', manifest.short_name, 'MeMeMaRt');
  h.eq('it installs standalone', manifest.display, 'standalone');
  h.eq('it starts at the front door', manifest.start_url, '/');
  for (const icon of manifest.icons) {
    const file = path.join(PUB, icon.src.replace(/^\//, ''));
    h.check(`icon ${icon.src} exists`, fs.existsSync(file));
    const buf = fs.readFileSync(file);
    const w = buf.readUInt32BE(16); const hgt = buf.readUInt32BE(20);
    h.eq(`icon ${icon.src} is really ${icon.sizes}`, `${w}x${hgt}`, icon.sizes);
  }

  const sw = fs.readFileSync(path.join(PUB, 'sw.js'), 'utf8');
  h.check('the worker refuses the API by construction', sw.includes("url.pathname.startsWith('/api/')"));
  h.check('the worker caches only artwork and vendor code', sw.includes("startsWith('/assets/')") && sw.includes("startsWith('/vendor/')"));
  h.check('the worker never claims offline trading', sw.includes('offline prices'));

  const html = fs.readFileSync(path.join(PUB, 'index.html'), 'utf8');
  h.check('the page links the manifest', html.includes('rel="manifest" href="/manifest.webmanifest"'));
  const appJs = fs.readFileSync(path.join(PUB, 'app.js'), 'utf8');
  h.check('the client registers the worker', appJs.includes("serviceWorker.register('/sw.js')"));

  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, now: () => 1_700_000_000_000 });
    const http = await serve(app);
    const m = await http.get('/manifest.webmanifest');
    h.eq('the manifest serves', m.res.status, 200);
    h.check('…as a manifest', (m.res.headers.get('content-type') || '').includes('application/manifest+json'));
    const w = await http.get('/sw.js');
    h.eq('the worker serves', w.res.status, 200);
    h.check('…as javascript', (w.res.headers.get('content-type') || '').includes('javascript'));
    const icon = await http.get('/icons/icon-192.png');
    h.eq('the icon serves', icon.res.status, 200);
    await http.close();
  }

  return h.done();
}

module.exports = { run };
