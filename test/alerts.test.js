'use strict';
/**
 * Baseline block 4 — watchlist + alerts: the poller engine's
 * price-move / price-cross / wallet-activity rules, the cooldown,
 * the silent first wallet cursor, and delivery honesty (a channel
 * appears in deliveredVia only when it actually carried the
 * alert: in-app always, webhook when set, Telegram when the
 * server token AND the trader's chat id are both present).
 */
const { createHarness } = require('./harness');
const { makeWallet, signIn, calmCoin, waveSpark } = require('./util');
const { createStore } = require('../lib/store');
const { createFixtureProvider } = require('../lib/marketdata');
const { createAlertEngine } = require('../lib/alerts');
const { buildApp, createServer } = require('../server');

function makeWorld({ walletLane = null, fetchImpl = null, telegramToken = null, resolveHost = null } = {}) {
  let t = 1_700_000_000_000;
  const now = () => t;
  const market = createFixtureProvider({ now });
  const store = createStore({ file: null, now });
  const engine = createAlertEngine({
    store, market, wallet: walletLane, now,
    fetchImpl: fetchImpl || (async () => ({ ok: true })),
    telegramToken,
    // The test world's DNS: every name resolves to one public
    // address unless a test says otherwise (Audit52 P0-4 made
    // delivery resolve before it POSTs; production uses real DNS).
    resolveHost: resolveHost || (async () => [{ address: '93.184.216.34', family: 4 }]),
  });
  const proofs = require('../lib/wallet/proof').createProofStore({ now });
  return { now, market, store, engine, proofs, advance: (ms) => { t += ms; } };
}

async function run() {
  const h = createHarness('alerts');

  // ---- Watchlist toggling ---------------------------------------------------------
  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    w.engine.toggleWatch(addr, 'calm');
    w.engine.toggleWatch(addr, 'pepe');
    h.eq('two stars land', w.store.accountFor(addr).watchlist.join(','), 'calm,pepe');
    w.engine.toggleWatch(addr, 'calm');
    h.eq('a second tap un-stars', w.store.accountFor(addr).watchlist.join(','), 'pepe');
  }

  // ---- Price-move: fires once on the move, cools down, fires again later --------------
  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    w.engine.createAlert(addr, { kind: 'price-move', coinId: 'calm', pct: 10, windowMinutes: 60, direction: 'any' });
    let s = await w.engine.tick();
    h.eq('the first sweep only samples', s.fired.length, 0);
    w.advance(30 * 60_000);
    w.market.setPrice('calm', 112);
    s = await w.engine.tick();
    h.eq('a +12% move inside the window fires', s.fired.length, 1);
    const feed = w.store.accountFor(addr).alertFeed;
    h.eq('the alert is in the in-app feed', feed.length, 1);
    h.check('the text carries the move', /\+12\.0%/.test(feed[0].text));
    h.eq('in-app is the only claimed channel', feed[0].deliveredVia.join(','), 'in-app');
    s = await w.engine.tick();
    h.eq('the cooldown holds the second fire', s.fired.length, 0);
    w.advance(20 * 60_000);
    w.market.setPrice('calm', 115);
    s = await w.engine.tick();
    h.eq('still cooling down mid-window', s.fired.length, 0);
    w.advance(45 * 60_000);
    w.market.setPrice('calm', 130);
    s = await w.engine.tick();
    h.eq('after the cooldown, a fresh in-window move fires again', s.fired.length, 1);
    // Direction: a down-only rule ignores an up move.
    const w2 = makeWorld();
    const addr2 = signIn(w2, makeWallet());
    calmCoin(w2, 'calm');
    w2.engine.createAlert(addr2, { kind: 'price-move', coinId: 'calm', pct: 5, windowMinutes: 60, direction: 'down' });
    await w2.engine.tick();
    w2.advance(10 * 60_000);
    w2.market.setPrice('calm', 120);
    const s2 = await w2.engine.tick();
    h.eq('a down-only rule ignores an up move', s2.fired.length, 0);
  }

  // ---- Price-cross: fires on the crossing, not on living above it ----------------------
  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 120, direction: 'above' });
    await w.engine.tick();
    w.market.setPrice('calm', 119);
    let s = await w.engine.tick();
    h.eq('approaching is not crossing', s.fired.length, 0);
    w.market.setPrice('calm', 121);
    s = await w.engine.tick();
    h.eq('the crossing fires', s.fired.length, 1);
    w.market.setPrice('calm', 125);
    s = await w.engine.tick();
    h.eq('living above the level does not refire', s.fired.length, 0);
  }

  // ---- Price-cross set AT the current price (Audit50, S7 regression pin) -------------
  // The sibling app's alerts fired on the next refresh when set
  // exactly at the going price, with no move at all. This engine is
  // stateful: the first sweep only takes the baseline, and a fire
  // needs a strict transition across the level — sitting on it is
  // not a crossing. This block pins that the flaw is NOT present.
  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm'); // price 100
    w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 100, direction: 'above' });
    w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 100, direction: 'below' });
    let s = await w.engine.tick();
    h.eq('set at the price: the first sweep only takes the baseline', s.fired.length, 0);
    s = await w.engine.tick();
    h.eq('set at the price: no move, no fire (above)', s.fired.length, 0);
    s = await w.engine.tick();
    h.eq('set at the price: still no fire on the third identical sweep', s.fired.length, 0);
    // A genuine crossing still fires: dip under the level, then
    // cross back up through it — the 'above' rule fires, the
    // 'below' rule (which never saw a downward transition through
    // 100 from above) does not.
    w.market.setPrice('calm', 99);
    s = await w.engine.tick();
    h.eq('dipping under the level is not itself a fire', s.fired.length, 0);
    w.market.setPrice('calm', 100);
    s = await w.engine.tick();
    h.eq('crossing back up through the level fires the above rule only', s.fired.length, 1);
    h.check('the fired rule is the above one',
      w.store.accountFor(addr).alertFeed[0].text.includes('crossed above'));
  }

  // ---- Wallet-activity: the first look is silent; new signatures fire --------------------
  {
    let sigs = [{ signature: 'sigA', blockTime: 1, failed: false }];
    const walletLane = { latestSignatures: async () => sigs };
    const w = makeWorld({ walletLane });
    const addr = signIn(w, makeWallet());
    w.engine.createAlert(addr, { kind: 'wallet-activity' });
    let s = await w.engine.tick();
    h.eq('the first look sets the cursor silently', s.fired.length, 0);
    h.eq('the cursor is the newest signature', w.store.accountFor(addr).walletCursor, 'sigA');
    sigs = [
      { signature: 'sigC', blockTime: 3, failed: true },
      { signature: 'sigB', blockTime: 2, failed: false },
      { signature: 'sigA', blockTime: 1, failed: false },
    ];
    s = await w.engine.tick();
    h.eq('new signatures fire the alert', s.fired.length, 1);
    const feed = w.store.accountFor(addr).alertFeed;
    h.check('the text counts the new transactions', /2 new transaction/.test(feed[0].text));
    h.check('the text names the failure', /1 of them failed/.test(feed[0].text));
    s = await w.engine.tick();
    h.eq('no new signatures, no fire', s.fired.length, 0);
  }

  // ---- Delivery: webhook + Telegram are claimed only when they carry it -------------------
  {
    const posts = [];
    const fetchImpl = async (url, opts) => { posts.push({ url, body: JSON.parse(opts.body) }); return { ok: true }; };
    const w = makeWorld({ fetchImpl, telegramToken: 'TESTTOKEN' });
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    w.engine.setSettings(addr, { webhookUrl: 'https://hooks.example/abc', telegramChatId: '4242' });
    w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 101, direction: 'above' });
    await w.engine.tick();
    w.market.setPrice('calm', 102);
    await w.engine.tick();
    const feed = w.store.accountFor(addr).alertFeed;
    h.eq('all three channels carried it', feed[0].deliveredVia.join(','), 'in-app,webhook,telegram');
    const hook = posts.find((p) => p.url === 'https://hooks.example/abc');
    h.check('the webhook got the alert payload', Boolean(hook) && hook.body.type === 'tradintime-alert');
    h.check('the payload carries a telegram-ready text', Boolean(hook) && typeof hook.body.telegram.text === 'string');
    const tg = posts.find((p) => p.url === 'https://api.telegram.org/botTESTTOKEN/sendMessage');
    h.check('telegram got a direct sendMessage', Boolean(tg) && tg.body.chat_id === '4242');
  }
  {
    // A failing webhook is NOT claimed.
    const fetchImpl = async () => ({ ok: false, status: 500 });
    const w = makeWorld({ fetchImpl });
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    w.engine.setSettings(addr, { webhookUrl: 'https://hooks.example/down' });
    w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 101, direction: 'above' });
    await w.engine.tick();
    w.market.setPrice('calm', 102);
    await w.engine.tick();
    h.eq('a failed webhook is not in deliveredVia', w.store.accountFor(addr).alertFeed[0].deliveredVia.join(','), 'in-app');
    await h.throws('a non-URL webhook is refused', () => w.engine.setSettings(addr, { webhookUrl: 'ftp://x' }), 'BAD_REQUEST');
    await h.throws('a bad alert kind is refused', () => w.engine.createAlert(addr, { kind: 'vibes' }), 'BAD_REQUEST');
    await h.throws('a bad window is refused', () => w.engine.createAlert(addr, { kind: 'price-move', coinId: 'calm', pct: 5, windowMinutes: 99999 }), 'BAD_REQUEST');
  }

  // ---- SSRF guard (Audit52 P0-4): the webhook can never aim inside the fence ----------------
  {
    const { ipIsPublic } = require('../lib/alerts');
    h.eq('127.0.0.1 is not public', ipIsPublic('127.0.0.1'), false);
    h.eq('the metadata address is not public', ipIsPublic('169.254.169.254'), false);
    h.eq('10.x is not public', ipIsPublic('10.1.2.3'), false);
    h.eq('172.16.x is not public', ipIsPublic('172.16.0.9'), false);
    h.eq('172.32.x is public', ipIsPublic('172.32.0.9'), true);
    h.eq('192.168.x is not public', ipIsPublic('192.168.1.1'), false);
    h.eq('[::1] is not public', ipIsPublic('::1'), false);
    h.eq('a v4-mapped loopback is not public', ipIsPublic('::ffff:127.0.0.1'), false);
    h.eq('fe80:: link-local is not public', ipIsPublic('fe80::1'), false);
    h.eq('an ordinary public v4 is public', ipIsPublic('93.184.216.34'), true);

    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    const refused = async (label, url) =>
      h.throws(label, () => w.engine.setSettings(addr, { webhookUrl: url }), 'BAD_REQUEST');
    await refused('an http webhook is refused (https only)', 'http://hooks.example/abc');
    await refused('a loopback webhook is refused', 'https://127.0.0.1/hook');
    await refused('a metadata-address webhook is refused', 'https://169.254.169.254/latest/meta-data');
    await refused('a localhost webhook is refused', 'https://localhost:3100/admin');
    await refused('an IPv6 loopback webhook is refused', 'https://[::1]/hook');
    await refused('a 10.x webhook is refused', 'https://10.0.0.8/hook');
    await refused('a credentialed webhook is refused', 'https://user:pass@hooks.example/abc');
    await refused('an internal-name webhook is refused', 'https://desk.internal/hook');
    w.engine.setSettings(addr, { webhookUrl: 'https://hooks.example/abc' });
    h.eq('a public https webhook is accepted', w.store.accountFor(addr).alertSettings.webhookUrl, 'https://hooks.example/abc');
  }
  {
    // Delivery-time: a name that RESOLVES into the fence is never POSTed to,
    // and the POST that does happen refuses redirects.
    const posts = [];
    const fetchImpl = async (url, opts) => { posts.push({ url, opts }); return { ok: true }; };
    const w = makeWorld({ fetchImpl, resolveHost: async () => [{ address: '192.168.0.44', family: 4 }] });
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    w.engine.setSettings(addr, { webhookUrl: 'https://hooks.example/abc' });
    w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 101, direction: 'above' });
    await w.engine.tick();
    w.market.setPrice('calm', 102);
    await w.engine.tick();
    h.eq('a webhook resolving to a private address is never called', posts.length, 0);
    h.eq('and the channel is not claimed', w.store.accountFor(addr).alertFeed[0].deliveredVia.join(','), 'in-app');

    const w2 = makeWorld({ fetchImpl });
    const addr2 = signIn(w2, makeWallet());
    calmCoin(w2, 'calm');
    w2.engine.setSettings(addr2, { webhookUrl: 'https://hooks.example/abc' });
    w2.engine.createAlert(addr2, { kind: 'price-cross', coinId: 'calm', targetPrice: 101, direction: 'above' });
    await w2.engine.tick();
    w2.market.setPrice('calm', 102);
    await w2.engine.tick();
    h.eq('a public webhook is called exactly once', posts.length, 1);
    h.eq('the delivery refuses redirects', posts[0].opts.redirect, 'error');
  }

  // ---- The per-account alert cap (Audit52 P1-11) ------------------------------------------------
  {
    const { ALERT_CAP } = require('../lib/alerts');
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    for (let i = 0; i < ALERT_CAP; i++) {
      w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 100 + i, direction: 'above' });
    }
    h.eq('the cap worth of rules is held', w.store.accountFor(addr).alerts.length, ALERT_CAP);
    await h.throws('one rule past the cap is refused',
      () => w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 1, direction: 'above' }), 'BAD_REQUEST');
  }

  // ---- Feed hygiene: mark-read + the cap ---------------------------------------------------
  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    w.engine.createAlert(addr, { kind: 'price-cross', coinId: 'calm', targetPrice: 101, direction: 'above' });
    await w.engine.tick();
    w.market.setPrice('calm', 102);
    await w.engine.tick();
    h.eq('the fired item starts unread', w.store.accountFor(addr).alertFeed[0].read, false);
    w.engine.markFeedRead(addr);
    h.eq('mark-read marks it', w.store.accountFor(addr).alertFeed[0].read, true);
  }

  // ---- Over HTTP --------------------------------------------------------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000 });
    app.market.setCoin('calm', { price: 100, change24h: 0, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const wallet = makeWallet();
      const ch = await (await fetch(`${base}/api/auth/challenge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: wallet.address }) })).json();
      const ver = await fetch(`${base}/api/auth/verify`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: wallet.address, message: ch.message, signature: wallet.sign(ch.message) }),
      });
      const cookie = ver.headers.get('set-cookie').split(';')[0];
      const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
      const starred = await (await post('/api/watchlist', { coinId: 'calm' })).json();
      h.eq('the star lands over HTTP', starred.watchlist.join(','), 'calm');
      const created = await (await post('/api/alerts', { kind: 'price-move', coinId: 'calm', pct: 8, windowMinutes: 30 })).json();
      h.check('the alert is created over HTTP', Boolean(created.alert) && created.alert.kind === 'price-move');
      const view = await (await fetch(`${base}/api/alerts`, { headers: { cookie } })).json();
      h.eq('the alerts view lists the rule', view.alerts.length, 1);
      h.eq('the alerts view lists the watchlist', view.watchlist.join(','), 'calm');
      h.eq('telegram state is reported honestly (no token in tests)', view.telegramConfigured, false);
      const noProof = await fetch(`${base}/api/alerts`);
      h.eq('alerts are proof-gated', noProof.status, 401);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
