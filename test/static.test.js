'use strict';
/**
 * Static file serving: the store's plates are .webp, and the server
 * must name them image/webp — before the MIME map carried .webp the
 * plates went out as application/octet-stream and rendered only by
 * browser sniffing. These checks boot the real server and read the
 * content-type it actually sends.
 */
const { createHarness } = require('./harness');
const { buildApp, createServer } = require('../server');

async function run() {
  const h = createHarness('static');
  const app = buildApp({ marketKind: 'fixture', dataFile: null });
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const plate = await fetch(base + '/assets/basement-plate.webp');
    h.eq('a plate is served', plate.status, 200);
    h.eq('the plate is served as image/webp', plate.headers.get('content-type'), 'image/webp');
    await plate.arrayBuffer();

    const page = await fetch(base + '/');
    h.eq('the storefront is served as text/html', page.headers.get('content-type'), 'text/html; charset=utf-8');
    await page.text();

    const css = await fetch(base + '/styles.css');
    h.eq('the stylesheet is served as text/css', css.headers.get('content-type'), 'text/css; charset=utf-8');
    await css.text();

    // Regression guard: the Privy client must be constructed WITH a
    // storage adapter. The SDK requires one and defaults nothing, so
    // omitting it makes the first email sign-in call throw "Unable to
    // access storage" in every browser (Eric's live click-test, 2026-12-14).
    const appJs = await (await fetch(base + '/app.js')).text();
    h.check('the Privy client is constructed with a storage adapter (InMemoryCache)',
      /new Privy\(\{[^}]*storage:\s*new mod\.InMemoryCache\(\)/.test(appJs));
  } finally {
    await new Promise((r) => server.close(r));
  }
  return h.done();
}

module.exports = { run };
if (require.main === module) run();
