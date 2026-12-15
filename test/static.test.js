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
    // Static files go out no-store: a page load must always get the
    // current app.js — a cached pre-fix client resurrected mid-flow
    // (iOS reloads the page when the user returns from Mail) threw the
    // old storage error on the login tap (Eric's retest, 2026-12-14).
    h.eq('the storefront is served no-store', page.headers.get('cache-control'), 'no-store');
    await page.text();

    const css = await fetch(base + '/styles.css');
    h.eq('the stylesheet is served as text/css', css.headers.get('content-type'), 'text/css; charset=utf-8');
    await css.text();

    // Regression guard: the Privy client must be constructed WITH a
    // storage adapter. The SDK requires one and defaults nothing, so
    // omitting it makes the first email sign-in call throw "Unable to
    // access storage" in every browser (Eric's live click-test, 2026-12-14).
    const appJsRes = await fetch(base + '/app.js');
    h.eq('app.js is served no-store', appJsRes.headers.get('cache-control'), 'no-store');
    const appJs = await appJsRes.text();
    h.check('the Privy client is constructed with a storage adapter (InMemoryCache)',
      /new Privy\(\{[^}]*storage:\s*new mod\.InMemoryCache\(\)/.test(appJs));
    // The login path must share that one guarded construction: send and
    // login both take the client from privySdk(), so a second `new Privy(`
    // anywhere in app.js would be an unguarded client the guard above
    // cannot see (the follow-up login failure, 2026-12-14).
    h.eq('app.js contains exactly one Privy construction (send and login share it)',
      (appJs.match(/new Privy\(/g) || []).length, 1);
    // Regression guard: a first-time email user has no Solana wallet
    // until the client creates one — the SDK's create-on-login defaults
    // to off, and creation only works through the Privy iframe, which
    // the page must mount and wire as the message poster. Without this
    // the whole sign-in passed and still failed NO_WALLET on the
    // server, twice in a row (Eric's live click-test, 2026-12-15).
    h.check('app.js mounts the Privy wallet iframe from the SDK URL',
      /embeddedWallet\.getURL\(\)/.test(appJs) && /setMessagePoster\(/.test(appJs));
    h.check('app.js routes iframe replies back into the SDK',
      /embeddedWallet\.onMessage\(/.test(appJs));
    h.check('app.js creates a Solana wallet via the SDK when one is missing',
      /embeddedWallet\.createSolana\(/.test(appJs));
    const privyLoginBody = appJs.slice(appJs.indexOf('async function privyLogin'));
    h.check('the login flow ensures the wallet before posting to /api/auth/verify',
      privyLoginBody.indexOf('privyEnsureSolanaWallet(privy)') !== -1 &&
      privyLoginBody.indexOf('privyEnsureSolanaWallet(privy)') < privyLoginBody.indexOf("api('/api/auth/verify'"));
  } finally {
    await new Promise((r) => server.close(r));
  }
  return h.done();
}

module.exports = { run };
if (require.main === module) run();
