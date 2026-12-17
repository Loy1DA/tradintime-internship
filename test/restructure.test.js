'use strict';
/**
 * The restructure (Eric, 2026-12-15, dictated item by item):
 * the exterior (big-sign copy, HeLp WaNtEd → the Apply panel, the
 * desk only at the INtUrNvIeW table, What's Cooking as the trending
 * board on two surfaces), the desk (prices/sign-in first, buy flow,
 * back button, pre-buy flags, sell speed + sell options, closed
 * positions, new launches in search), the pre-season gate, and the
 * Wallet Mirror placement read.
 *
 * Static shape is pinned against the real public files; behavior is
 * driven through the real desk, the real server, and the real
 * app.js in a vm — the same seams the rest of the suite uses.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./harness');
const { makeWallet } = require('./util');
const { createStore } = require('../lib/store');
const { createFixtureProvider, createChainedProvider } = require('../lib/marketdata');
const { createDesk } = require('../lib/desk');
const { createInternship } = require('../lib/internship');
const { createSeasonGate, CYCLE_1_OPENS_AT } = require('../lib/season');
const { createDexScreenerLane } = require('../lib/market/dexscreener');
const { createMirror, computeMirrorStats } = require('../lib/wallet/mirror');
const { buildApp, createServer } = require('../server');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function sectionOf(html, tab) {
  const start = html.indexOf(`data-tabpage="${tab}"`);
  if (start < 0) return '';
  const next = html.indexOf('data-tabpage="', start + 1);
  return html.slice(start, next < 0 ? html.length : next);
}

async function run() {
  const h = createHarness('restructure');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

  // ================= A. The exterior =================
  {
    const brand = sectionOf(html, 'brand');
    h.check('the big-sign panel exists', brand.length > 0);
    for (const line of [
      'ThE PuMpS · ThE bOtTuM',
      'This used to be just a gas station. Now the pumps are the least interesting thing here.',
      'a trading league disguised as a convenience store, on an island called ThE bOtTuM',
      'Nobody here grades your profit. The league grades your habits',
      'anyone can get lucky once. Nobody fakes good habits for a season.',
      'Pass the internship and you climb, rung by rung, toward a store of your own.',
      'You get sent back to school — and you sit the test again.',
      'the doors are about to open.',
      'Come in through the front door below. If you\'re here to work, the HeLp WaNtEd sign is where it starts.',
    ]) h.check(`sign copy carries: "${line.slice(0, 42)}…"`, brand.includes(line));
    h.check('the acronym spelling-out is GONE from the sign panel', !brand.includes('Eternally'));
    h.check('the green-Ma explanation is GONE from the sign panel', !brand.includes('Market Analysis'));
    h.check('the wordmark heading keeps its green Ma', brand.includes('MeMe<span class="ma">Ma</span>Rt'));
    h.check('the live season bar survives in the sign panel', brand.includes('data-season-label') && brand.includes('data-season-status'));
  }
  {
    h.check('the HeLp WaNtEd sign opens the Apply panel', html.includes('class="hotspot help-spot-out" data-open-tab="apply"'));
    const apply = sectionOf(html, 'apply');
    h.check('the Apply panel exists', apply.length > 0);
    h.check('beat 1 — the job', apply.includes('Beat 1 — The job') && apply.includes('$10,000 in paper money'));
    h.check('beat 2 — the trade (plan before entry)', apply.includes('Beat 2 — The trade') && apply.includes('No plan, no trade'));
    h.check('beat 3 — the grade (habits, console, pass/fail roads)', apply.includes('Beat 3 — The grade') && apply.includes('RemBo\'s Console') && apply.includes('TrAdAhOLiCs AnOnNoMuS'));
    h.check('each beat shows its real surface, view-only', (apply.match(/class="preview"/g) || []).length === 3 && apply.includes('aria-hidden="true"'));
    h.check('the previews carry sample desk / ticket / grade-card shapes',
      apply.includes('Preview — the live desk is at the table.') && apply.includes('End grade — PASS') && apply.includes('Revenge trading'));
    h.check('one action: straight to the INtUrNvIeW table', apply.includes('data-goto-tab="interview"') && apply.includes('Go to the INtUrNvIeW table'));
    h.check('the Mirror placement read is part of applying', apply.includes('The Wallet Mirror — your placement read') && apply.includes('Every wallet that takes the read is placed'));
    h.check('the Apply panel holds NO desk and NO sign-in', !apply.includes('id="desk"') && !apply.includes('connect-btn') && !apply.includes('privy-email'));
  }
  {
    // The UvU credit (Eric's rulings, 2026-12-16 — the judging hold
    // lifted early; corrected the same night): TradINTime is the
    // PARENT of UvU — the About surface credits the Wallet Mirror to
    // UvU Trades as TradINTime's own habit-grading desk, running here
    // as RemBo (Eric's exact wording). Never the old partner framing.
    const about = sectionOf(html, 'about');
    h.check('the About panel exists', about.length > 0);
    h.check('the About panel carries the UvU byline for the Wallet Mirror',
      about.includes('The Wallet Mirror — the placement read — is by') && about.includes('UvU Trades') && about.includes("TradINTime's own habit-grading desk"));
    h.check('the byline names UvU as TradINTime\'s own desk, running here as RemBo',
      about.includes('running here as RemBo') && !about.includes("a partner's instrument") && !about.includes('not as part of TradINTime'));
    h.check('the byline links out to the UvU desk', about.includes('https://paper-desk-tc1w.onrender.com/'));
  }
  {
    // Canon spelling (Audit52 cross-check): the workforce is
    // WuRkFoRsE and the academy is TrAdAhOLiCs AnOnNoMuS — the
    // audit found WeRkFoRsE nine times and the plain
    // 'Tradaholics Anonymous' thirteen in the page copy. The
    // canon spellings are the only spellings, everywhere.
    h.check('no WeRkFoRsE survives anywhere in the page', !html.includes('WeRkFoRsE'));
    h.check('WuRkFoRsE is the spelling the page uses', html.includes('WuRkFoRsE'));
    h.check('no plain Tradaholics Anonymous survives in the page', !html.includes('Tradaholics Anonymous'));
    h.check('TrAdAhOLiCs AnOnNoMuS is the spelling the page uses', html.includes('TrAdAhOLiCs AnOnNoMuS'));
    // Canon wording (Audit52): wallets are never labeled
    // 'bundlers' in our copy — the tracker's launch-block class
    // is described, not named.
    h.check('app.js never labels wallets bundlers', !appJs.includes('bundlers hold'));
    h.check('the tracker panel describes launch-block buys', appJs.includes('launch-block buys hold'));
    // The Mirror's own header speaks the parent framing (P2):
    // TradINTime's own desk, UvU outside, RemBo at home.
    const mirrorSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'wallet', 'mirror.js'), 'utf8');
    h.check('mirror.js carries no partner framing', !mirrorSrc.includes('partner-facing'));
    h.check('mirror.js names the desk as TradINTime\'s own', mirrorSrc.includes("TradINTime's own habit-grading desk"));
  }
  {
    // The desk exists in exactly one place: the INtUrNvIeW panel.
    h.eq('id="desk" appears exactly once in the document', (html.match(/id="desk"/g) || []).length, 1);
    const interview = sectionOf(html, 'interview');
    h.check('the desk is inside the INtUrNvIeW panel', interview.includes('id="desk"'));
    const outsideMap = html.slice(html.indexOf("id: 'outside'"), html.indexOf("id: 'lobby'"));
    h.check('the directory lists Apply at ThE PuMpS', outsideMap.includes("['apply', 'HeLp WaNtEd · Apply']"));
    h.check('the directory no longer routes ThE PuMpS to the desk panel', !outsideMap.includes("'interview'"));
  }
  {
    const orderup = sectionOf(html, 'orderup');
    h.check("What's Cooking is the trending board now", orderup.includes('id="cooking-board"') && orderup.includes('the trending board'));
    h.check('the standing line is on the board', orderup.includes('what people are searching for — not what to buy.'));
    h.check('the board carries no trade actions', !orderup.includes('data-buy') && !orderup.includes('/api/trade'));
    h.check("What's Cooking has exactly one panel", (html.match(/data-tabpage="orderup"/g) || []).length, 1);
    h.check('the inline script loads the board from the one feed', html.includes("fetch('/api/whats-cooking')"));
    h.check('app.js reads the same feed for the desk toggle', appJs.includes("api('/api/whats-cooking')"));
  }

  // ================= B. Desk shape (static) =================
  {
    const floor = sectionOf(html, 'interview');
    const iMarkets = floor.indexOf('id="markets"');
    const iAccount = floor.indexOf('id="account-panel"');
    const iNotebook = floor.indexOf('id="notebook-panel"');
    const iWallet = floor.indexOf('id="wallet-panel"');
    h.check('prices come before the account panels (declutter)', iMarkets > -1 && iAccount > -1 && iMarkets < iAccount);
    h.check('the wallet read moved below the notebook', iWallet > iNotebook && iNotebook > -1);
    h.check('closed positions have a home on the desk', floor.includes('id="closed-positions"'));
    h.check('the Mirror has a home on the desk', floor.includes('id="mirror-panel"') && floor.includes('id="mirror-btn"'));
    h.check("What's Cooking sits behind a desk toggle", floor.includes('id="cooking-toggle"') && floor.includes('id="desk-cooking" class="hidden"'));
    h.check('new launches sit behind a desk toggle', floor.includes('id="launches-toggle"'));
    h.check('the token detail carries a standing back button', floor.includes('id="td-back"') && floor.includes('← Back to markets'));
    h.check('the pre-season banner has a home on the desk', floor.includes('id="season-banner"'));
    h.check('the ticket carries a pre-buy flags area', html.includes('id="tm-flags"'));
  }

  // ================= C. The pre-season gate =================
  {
    const before = CYCLE_1_OPENS_AT - 24 * 60 * 60 * 1000; // Dec 2026: pre-season
    const gate = createSeasonGate({ now: () => before, operators: new Set(['OperatorWallet111111111111111111111111']) });
    const store = createStore({ file: null, now: () => before });
    const market = createFixtureProvider({ now: () => before });
    market.setCoin('calm', { price: 100, change24h: 1, spark: [100, 101, 102] });
    const desk = createDesk({ store, market, now: () => before, season: gate });

    await h.throws('a regular user cannot open a position in pre-season',
      () => desk.openTrade('RegularWallet1111111111111111111111111', { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1 }), 'PRESEASON');
    const acct = store.accountFor('RegularWallet1111111111111111111111111');
    h.eq('the refused open moved no cash', acct.cash, 10_000);
    h.eq('the refused open wrote no record', acct.trades.length, 0);

    const rec = await desk.openTrade('OperatorWallet111111111111111111111111', { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1 });
    h.eq('an operator (Eric\'s test account) can still trade pre-season', rec.type, 'open');

    // A non-operator holding a position (seeded, as a pre-gate test
    // attempt would) can always close it — the gate never traps.
    acct.positions.push({ id: 'pos_seed', coinId: 'calm', symbol: 'calm', name: 'Calm', qty: 1, entryPrice: 100, openedAt: before - 1000, plan: null, lots: [{ ts: before - 1000, qty: 1, price: 100 }], events: [] });
    const close = await desk.closeTrade(acct.address, { positionId: 'pos_seed', sellPct: 100 });
    h.eq('closing is never season-gated', close.type, 'close');

    // The re-sit is starting, and starting is gated too.
    const internship = createInternship({ store, desk, now: () => before, season: gate });
    acct.status = 'ta';
    await h.throws('a regular user cannot start a fresh attempt in pre-season',
      () => internship.reenroll(acct.address), 'PRESEASON');

    // Once the cycle opens, the gate lifts for everyone.
    const openGate = createSeasonGate({ now: () => CYCLE_1_OPENS_AT + 1000, operators: new Set() });
    const desk2 = createDesk({ store, market, now: () => CYCLE_1_OPENS_AT + 1000, season: openGate });
    const rec2 = await desk2.openTrade('InSeasonWallet11111111111111111111111111', { coinId: 'calm', sizeUsd: 50, targetPct: 0.2, stopPct: 0.1 });
    h.eq('after the open, a regular user trades', rec2.type, 'open');
    h.eq('the gate opens exactly at the Cycle 1 instant', createSeasonGate({ now: () => CYCLE_1_OPENS_AT }).isOpen(), true);
    h.eq('the gate is shut one millisecond before it', createSeasonGate({ now: () => CYCLE_1_OPENS_AT - 1 }).isOpen(), false);
  }
  {
    // Over HTTP, with the production wiring (buildApp's own gate).
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    app.market.setCoin('calm', { price: 100, change24h: 1, spark: [100, 101, 102] });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const w = makeWallet();
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };
    const ch = await post('/api/auth/challenge', { address: w.address });
    const ver = await post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    h.eq('the proof stands but no account is opened pre-season (creation is gated too)',
      ver.body.accountPending, true);
    const opened = await post('/api/trade/open', { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1 }, cookie);
    h.eq('pre-season open over HTTP is refused (status)', opened.res.status, 403);
    h.eq('pre-season open over HTTP is refused (code)', opened.body.error && opened.body.error.code, 'PRESEASON');
    h.check('the refusal is a human sentence naming the open date',
      /hasn't started yet/.test(opened.body.error.reason) && opened.body.error.reason.includes('January 4, 2027'));
    const acctRes = await fetch(base + '/api/account', { headers: { cookie } });
    const acctBody = await acctRes.json();
    h.check('the desk still answers in pre-season (showroom)', acctRes.status === 200 && acctBody.accountPending === true);
    h.check('neither the sign-in nor the read created the account',
      app.store.getAccount(w.address) === null && acctBody.cash === 0);
    h.check('the account state carries the season for the banner',
      acctBody.season && acctBody.season.preseason === true && acctBody.season.canTrade === false);
    await new Promise((r) => server.close(r));
  }

  // ================= D. Pre-buy flags =================
  {
    const world = (() => {
      let t = 1_700_000_000_000;
      const now = () => t;
      const store = createStore({ file: null, now });
      const market = createFixtureProvider({ now });
      market.setCoin('calm', { price: 100, change24h: 1, spark: [100, 100, 100, 100, 100, 100, 100] });
      market.setCoin('hot', { price: 50, change24h: 30, spark: [40, 42, 44, 46, 48, 49, 50] });
      market.setBtcChange24h(0);
      const desk = createDesk({ store, market, now });
      return { store, market, desk, now, advance: (ms) => { t += ms; } };
    })();
    const A = 'PreviewWallet111111111111111111111111111';

    const clean = await world.desk.previewOpen(A, { coinId: 'calm', sizeUsd: 200, targetPct: 0.2, stopPct: 0.1 });
    h.check('a calm, planned, modest buy draws no habit flags',
      !clean.findings.some((f) => ['oversized', 'revenge-rebuy', 'chasing-green', 'risk-band'].includes(f.id)));
    const big = await world.desk.previewOpen(A, { coinId: 'calm', sizeUsd: 5000, targetPct: 0.2, stopPct: 0.1 });
    h.check('an oversized buy is flagged BEFORE it happens', big.findings.some((f) => f.id === 'oversized'));
    const bigFlag = big.findings.find((f) => f.id === 'oversized');
    h.check('the flag names the number that triggered it', Boolean(bigFlag) && bigFlag.text.includes('50%'));
    const hot = await world.desk.previewOpen(A, { coinId: 'hot', sizeUsd: 200, targetPct: 0.2, stopPct: 0.1 });
    h.check('chasing a +30% runner is flagged before the buy', hot.findings.some((f) => f.id === 'chasing-green'));

    // Revenge: open, close at a loss, preview the rebuy.
    await world.desk.openTrade(A, { coinId: 'calm', sizeUsd: 500, targetPct: 0.2, stopPct: 0.1 });
    const pos = world.store.accountFor(A).positions[0];
    world.market.setPrice('calm', 90);
    await world.desk.closeTrade(A, { positionId: pos.id, sellPct: 100 });
    const revenge = await world.desk.previewOpen(A, { coinId: 'calm', sizeUsd: 200, targetPct: 0.2, stopPct: 0.1 });
    h.check('re-entering a just-lost coin is flagged as revenge', revenge.findings.some((f) => f.id === 'revenge-rebuy'));

    const acct = world.store.accountFor(A);
    const tradesBefore = acct.trades.length;
    const cashBefore = acct.cash;
    await world.desk.previewOpen(A, { coinId: 'calm', sizeUsd: 300, targetPct: 0.2, stopPct: 0.1 });
    h.eq('a preview writes no trade record', acct.trades.length, tradesBefore);
    h.eq('a preview moves no cash', acct.cash, cashBefore);
    h.eq('a preview opens no position', acct.positions.length, 0);
  }

  // ================= E. Sell options + sell speed =================
  {
    let t = 1_700_000_000_000;
    const now = () => t;
    const store = createStore({ file: null, now });
    const market = createFixtureProvider({ now });
    market.setCoin('calm', { price: 100, change24h: 0, spark: [100, 100, 100] });
    const desk = createDesk({ store, market, now });
    const A = 'FractionsWallet1111111111111111111111111';
    await desk.openTrade(A, { coinId: 'calm', sizeUsd: 1000, targetPct: 0.2, stopPct: 0.1 });
    const acct = store.accountFor(A);
    const posId = acct.positions[0].id;
    const q0 = acct.positions[0].qty;
    const c25 = await desk.closeTrade(A, { positionId: posId, sellPct: 25 });
    h.eq('Sell 25% records its fraction', c25.sellPct, 25);
    h.approx('Sell 25% leaves three quarters', acct.positions[0].qty, q0 * 0.75, 1e-9);
    const c33 = await desk.closeTrade(A, { positionId: posId, sellPct: 33 });
    h.eq('a custom 33% records its fraction', c33.sellPct, 33);
    h.approx('the custom sale settles against what remained', acct.positions[0].qty, q0 * 0.75 * 0.67, 1e-9);
    const cAll = await desk.closeTrade(A, { positionId: posId, sellPct: 100 });
    h.eq('Sell all still closes the position', cAll.fullExit, true);
    h.eq('the position is gone after Sell all', acct.positions.length, 0);
    h.approx('cash reconciles to the cent across the fractions', acct.cash, 10_000, 0.011);
    await desk.openTrade(A, { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1 });
    const posId2 = acct.positions[0].id;
    await h.throws('a fraction of 0 is refused', () => desk.closeTrade(A, { positionId: posId2, sellPct: 0 }), 'INVALID_TRADE');
    await h.throws('a fraction over 100 is refused', () => desk.closeTrade(A, { positionId: posId2, sellPct: 101 }), 'INVALID_TRADE');
  }
  {
    // Sell speed: every market read costs 300 ms. The old close
    // walked price → markets → trending in sequence (≥900 ms);
    // the reads now run concurrently, so the close lands in one
    // read's time, not three. The serializer is untouched (the
    // trade-races suite still owns that proof).
    const DELAY = 300;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const coin = { id: 'calm', symbol: 'calm', name: 'Calm', current_price: 100, price_change_percentage_24h: 1, market_cap_rank: 5, sparkline_in_7d: { price: [100, 101, 102] }, source: 'fixture' };
    const slowMarket = {
      kind: 'fixture',
      async getCoin() { await sleep(DELAY); return { ...coin }; },
      async getMarkets() { await sleep(DELAY); return { markets: [{ ...coin }], benchmarkBtcChange24h: 0, stubbed: false, fetchedAt: new Date().toISOString() }; },
      async getTrending() { await sleep(DELAY); return new Map(); },
    };
    const store = createStore({ file: null });
    const desk = createDesk({ store, market: slowMarket });
    const acct = store.accountFor('SpeedWallet11111111111111111111111111111');
    acct.positions.push({ id: 'pos_speed', coinId: 'calm', symbol: 'calm', name: 'Calm', qty: 10, entryPrice: 100, openedAt: Date.now() - 60000, plan: { targetPct: 0.2, stopPct: -0.1 }, lots: [{ ts: Date.now() - 60000, qty: 10, price: 100 }], events: [] });
    const t0 = Date.now();
    await desk.closeTrade(acct.address, { positionId: 'pos_speed', sellPct: 100 });
    const elapsed = Date.now() - t0;
    h.check(`the close runs its reads concurrently (${elapsed}ms < 700ms; sequential would be ≥900ms)`, elapsed < 700);
  }

  // ================= F. New launches =================
  {
    const MINT1 = 'LaunchMint1111111111111111111111111111111';
    const MINT2 = 'PairlessMint11111111111111111111111111111';
    const fetchImpl = async (url) => {
      const u = String(url);
      if (u.includes('/token-profiles/latest/v1')) {
        return { ok: true, status: 200, json: async () => ([
          { chainId: 'solana', tokenAddress: MINT1 },
          { chainId: 'solana', tokenAddress: MINT2 },
          { chainId: 'ethereum', tokenAddress: '0xnotsolana' },
        ]) };
      }
      if (u.includes(`/token-pairs/v1/solana/${MINT1}`)) {
        return { ok: true, status: 200, json: async () => ([
          { chainId: 'solana', priceUsd: '0.25', priceChange: { h24: 140 }, liquidity: { usd: 42000 }, marketCap: 250000, pairCreatedAt: 1_799_999_000_000,
            baseToken: { address: MINT1, symbol: 'NEW', name: 'Fresh Launch' } },
        ]) };
      }
      if (u.includes(`/token-pairs/v1/solana/${MINT2}`)) {
        return { ok: true, status: 200, json: async () => [] };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const lane = createDexScreenerLane({ fetchImpl });
    const rows = await lane.latestLaunches();
    h.eq('only the Solana launches come back', rows.length, 2);
    const priced = rows.find((r) => r.id === MINT1);
    h.check('a launch with a pair is a tradable row', Boolean(priced) && priced.current_price === 0.25);
    h.check('the priced launch is stamped NEW LAUNCH with its pair time', priced.newLaunch === true && priced.launchedAt === 1_799_999_000_000);
    const viewOnly = rows.find((r) => r.id === MINT2);
    h.check('a launch with no pair is present, view-only, with its reason',
      Boolean(viewOnly) && viewOnly.viewOnly === true && /No trading pair yet/.test(viewOnly.viewOnlyReason));
  }
  {
    // Search reaches the launch wire through the chain.
    const launchRow = { id: 'WireMint111111111111111111111111111111111', symbol: 'wire', name: 'Wire Fresh', current_price: 0.5, price_change_percentage_24h: 90, market_cap_rank: null, market_cap: 90000, liquidity: 30000, sparkline_in_7d: { price: [] }, source: 'dexscreener', newLaunch: true, launchedAt: 1_799_999_500_000 };
    const fakeDex = {
      name: 'dexscreener',
      async list() { return []; },
      async priceMany() { return new Map(); },
      async searchTokens() { return []; },
      async latestLaunches() { return [launchRow]; },
      health: () => ({ on: true, ok: true, lastOkAt: null, lastError: null }),
    };
    const chain = createChainedProvider({ lanes: [fakeDex] });
    const found = await chain.searchMarkets('wire');
    h.check('search finds a launch-wire token by name', found.markets.some((m) => m.id === launchRow.id && m.newLaunch === true));
    const launches = await chain.getNewLaunches();
    h.eq('the launches surface answers through the chain', launches.length, 1);
  }

  // ================= G. What's Cooking feed =================
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    app.market.setTrendingCoins([
      { id: 'a', name: 'Alpha', symbol: 'alp', change24h: 12.5 },
      { id: 'b', name: 'Beta', symbol: 'bet', change24h: -3 },
      { id: 'c', name: 'Gamma', symbol: 'gam', change24h: 4 },
      { id: 'd', name: 'Delta', symbol: 'del', change24h: 1 },
      { id: 'e', name: 'Epsilon', symbol: 'eps', change24h: 0.5 },
      { id: 'f', name: 'Zeta', symbol: 'zet', change24h: 2 },
      { id: 'g', name: 'Eta', symbol: 'eta', change24h: 2 },
      { id: 'i', name: 'Iota', symbol: 'iot', change24h: 2 },
      { id: 'j', name: 'Kappa', symbol: 'kap', change24h: 2 },
      { id: 'k', name: 'Lambda', symbol: 'lam', change24h: 2 },
    ]);
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(base + '/api/whats-cooking');
    const body = await res.json();
    h.eq('the cooking feed answers', res.status, 200);
    h.eq('the feed carries every trending coin', body.coins.length, 10);
    h.eq('rank 1 wears the crowded label', body.coins[0].freshness, "Everybody's already eating");
    h.eq('a mid-list coin is on the grill', body.coins[4].freshness, 'On the grill');
    h.eq('the tail of the list is just smelling it', body.coins[9].freshness, 'Just smelling it');
    h.eq('the 24h move rides the feed', body.coins[0].change24h, 12.5);
    h.check('the feed names its label basis honestly', /day-streak/.test(body.labelBasis));
    const launchesRes = await fetch(base + '/api/markets/launches');
    h.eq('the launches route answers on the fixture (empty)', launchesRes.status, 200);
    await new Promise((r) => server.close(r));
  }

  // ================= H. The Wallet Mirror =================
  {
    const T0 = 1_800_000_000_000;
    const stats = computeMirrorStats([
      { signature: 's1', blockTime: new Date(T0 - 1000).toISOString(), failed: false },
      { signature: 's2', blockTime: new Date(T0 - 2000).toISOString(), failed: true },
      { signature: 's3', blockTime: new Date(T0 - 90_000_000).toISOString(), failed: true },
    ], T0);
    h.eq('mirror stats count transactions', stats.transactions, 3);
    h.eq('mirror stats count failures', stats.failed, 2);
    h.eq('mirror stats compute the failed share', stats.failedSharePct, 66.7);
    h.eq('mirror stats count distinct active days', stats.activeDays, 2);

    const mirror = createMirror({
      now: () => T0,
      wallet: {
        async overview(address) {
          return {
            address, balance: { lamports: 3_000_000_000, sol: 3 },
            holdings: [{ mint: 'm1' }, { mint: 'm2' }],
            activity: [
              { signature: 's1', blockTime: new Date(T0 - 1000).toISOString(), failed: false },
              { signature: 's2', blockTime: new Date(T0 - 2000).toISOString(), failed: true },
            ],
            sources: { balance: 'helius', holdings: 'helius', activity: 'helius' },
            lookback: { days: 30, maxSignatures: 300, capped: false },
            degraded: [],
          };
        },
      },
    });
    const read = await mirror.read('MirrorWallet111111111111111111111111111');
    h.eq('the read carries the real balance', read.balance.sol, 3);
    h.eq('the read carries the real activity', read.activity.transactions, 2);
    h.check('the ticket model places the wallet', read.placement.placed === true && read.placement.model === 'ticket');
    h.check('no division is claimed without the grade', read.placement.division === null);
    h.check('the grade is honestly unavailable, never faked', read.grade.available === false && /not read on this site yet/.test(read.grade.note));
    h.check('the opens floor is honestly not evaluable from signatures', read.grade.opensFloor.evaluable === false);
  }
  {
    // Over HTTP: proof-gated, the proven address only, against a
    // mocked RPC (the wallet-data suite's pattern).
    const T0 = 1_800_000_000_000;
    const T0S = T0 / 1000;
    const fetchImpl = async (url, opts = {}) => {
      let body = {};
      try { body = JSON.parse(opts.body || '{}'); } catch { /* recorded below */ }
      let result = null;
      if (body.method === 'getBalance') result = { context: { slot: 1 }, value: 3_000_000_000 };
      else if (body.method === 'getTokenAccountsByOwner') result = { context: { slot: 1 }, value: [] };
      else if (body.method === 'getSignaturesForAddress') result = [
        { signature: 'sigA', slot: 10, blockTime: T0S - 60, err: null },
        { signature: 'sigB', slot: 9, blockTime: T0S - 120, err: { InstructionError: [0, 'x'] } },
      ];
      else return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
    };
    const app = buildApp({ now: () => T0, marketKind: 'fixture', dataFile: null, walletData: { fetchImpl } });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const anon = await fetch(base + '/api/wallet/mirror');
    h.eq('no session, no mirror read', anon.status, 401);
    const w = makeWallet();
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };
    const ch = await post('/api/auth/challenge', { address: w.address });
    const ver = await post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const res = await fetch(base + '/api/wallet/mirror', { headers: { cookie } });
    const body = await res.json();
    h.eq('the mirror read answers for the proven wallet', res.status, 200);
    h.eq('the read is of the PROVEN address', body.address, w.address);
    h.eq('the read counts the real transactions', body.activity.transactions, 2);
    h.eq('the read counts the real failure', body.activity.failed, 1);
    h.check('the read places the wallet (ticket model)', body.placement.placed === true);
    h.check('the read claims no grade it did not compute', body.grade.available === false);
    await new Promise((r) => server.close(r));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
