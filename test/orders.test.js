'use strict';
/**
 * Baseline block 3 — make the plan execute: TP/SL/trailing exits,
 * limit orders, DCA schedules, all through the desk's serialized
 * trade paths, all season-gated exactly as trades are (creation
 * and fills gated; exits never gated). Driven on the fixture
 * market with a hand-turned clock: prices move only when the test
 * moves them, and the engine moves only when tick() is called.
 */
const { createHarness } = require('./harness');
const { makeWallet, signIn, calmCoin, waveSpark } = require('./util');
const { createStore } = require('../lib/store');
const { createFixtureProvider } = require('../lib/marketdata');
const { createDesk } = require('../lib/desk');
const { createPlanEngine } = require('../lib/orders');
const { createSeasonGate } = require('../lib/season');
const { buildApp, createServer } = require('../server');

function makeEngineWorld({ season = null, startTs = 1_700_000_000_000 } = {}) {
  let t = startTs;
  const now = () => t;
  const market = createFixtureProvider({ now });
  const store = createStore({ file: null, now });
  const desk = createDesk({ store, market, now, season });
  const engine = createPlanEngine({ store, desk, market, now, season });
  const proofs = require('../lib/wallet/proof').createProofStore({ now });
  return { now, market, store, desk, engine, proofs, advance: (ms) => { t += ms; }, get t() { return t; } };
}

async function run() {
  const h = createHarness('orders');

  // ---- Take-profit executes ---------------------------------------------------
  {
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    await w.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500, targetPct: 0.25, stopPct: 0.10 });
    w.market.setPrice('calm', 124); // not yet
    let s = await w.engine.tick();
    h.eq('no exit below the target', s.planExits.length, 0);
    w.market.setPrice('calm', 125); // exactly +25%
    s = await w.engine.tick();
    h.eq('the target fires the exit', s.planExits.length, 1);
    h.eq('the trigger is named', s.planExits[0].trigger, 'take-profit');
    const acct = w.store.accountFor(addr);
    h.eq('the position is gone', acct.positions.length, 0);
    const close = acct.trades.find((t) => t.type === 'close');
    h.eq('the ledger record carries the trigger', close.trigger, 'take-profit');
    h.eq('an engine take-profit is judged past target (P1-1)', close.planVerdict, 'past target');
    h.check('the record carries the target-taken note', close.findings.some((f) => f.id === 'target-taken'));
    h.approx('the exit paid target money', acct.cash, 10_000 - 500 + 625, 0.02);
  }

  // ---- Stop-loss executes -------------------------------------------------------
  {
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    await w.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500, targetPct: 0.25, stopPct: 0.10 });
    w.market.setPrice('calm', 89);
    const s = await w.engine.tick();
    h.eq('the stop fires the exit', s.planExits.length, 1);
    h.eq('the trigger is the stop', s.planExits[0].trigger, 'stop-loss');
    h.approx('the exit cut the loss at the stop zone', w.store.accountFor(addr).cash, 10_000 - 500 + 445, 0.02);
    // Audit52 P1-1: the engine's own stop-out used to be judged
    // 'through stop' and punished as a plan ignored — the most
    // disciplined exit the desk produces scored as a violation.
    const close = w.store.accountFor(addr).trades.find((t) => t.type === 'close');
    h.eq('an engine stop-out is judged on plan, not through it (P1-1)', close.planVerdict, 'on plan');
    h.check('the record carries the plan-executed note', close.findings.some((f) => f.id === 'plan-executed-stop'));
    h.check('and no plan-ignored finding', !close.findings.some((f) => f.id === 'plan-ignored-stop'));
    h.check('and no stop-blown-through finding', !close.findings.some((f) => f.id === 'stop-blown-through'));
  }

  // ---- Trailing stop: rides the peak, exits on the give-back ---------------------
  {
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    await w.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500, trailingStopPct: 0.10 });
    w.market.setPrice('calm', 150); // peak
    let s = await w.engine.tick();
    h.eq('no exit at the peak', s.planExits.length, 0);
    h.eq('the peak is remembered', w.store.accountFor(addr).positions[0].peakPrice, 150);
    w.market.setPrice('calm', 136); // 150 × 0.9 = 135 — not yet
    s = await w.engine.tick();
    h.eq('no exit above the trailing line', s.planExits.length, 0);
    w.market.setPrice('calm', 135);
    s = await w.engine.tick();
    h.eq('the give-back fires the trailing exit', s.planExits.length, 1);
    h.eq('the trigger is the trailing stop', s.planExits[0].trigger, 'trailing-stop');
  }

  // ---- A plan-less position is never engine-closed --------------------------------
  {
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    await w.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500 });
    w.market.setPrice('calm', 10);
    const s = await w.engine.tick();
    h.eq('no plan, no exit', s.planExits.length, 0);
    h.eq('the position rides on', w.store.accountFor(addr).positions.length, 1);
  }

  // ---- Limit orders: rest, fill at the limit, stamp the record ----------------------
  {
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    const order = w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 90, sizeUsd: 300, targetPct: 0.2 });
    h.eq('the order rests', order.status, 'resting');
    let s = await w.engine.tick();
    h.eq('no fill above the limit', s.limitFills.length, 0);
    w.market.setPrice('calm', 90);
    s = await w.engine.tick();
    h.eq('the limit fills at the touch', s.limitFills.length, 1);
    const acct = w.store.accountFor(addr);
    h.eq('the order is marked filled', acct.orders[0].status, 'filled');
    const rec = acct.trades.find((t) => t.type === 'open');
    h.eq('the fill record names its trigger', rec.trigger, 'limit-order');
    h.eq('the fill record names its order', rec.orderId, order.id);
    h.eq('the filled position carries the order plan', acct.positions[0].plan.targetPct, 0.2);
    // Cancel rules.
    const o2 = w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 50, sizeUsd: 100 });
    w.engine.cancelOrder(addr, o2.id);
    h.eq('a resting order cancels', w.store.accountFor(addr).orders.find((o) => o.id === o2.id).status, 'cancelled');
    await h.throws('a filled order cannot cancel', () => w.engine.cancelOrder(addr, order.id), 'POSITION_CHANGED');
    await h.throws('a bad limit is refused at creation', () => w.engine.createOrder(addr, { coinId: 'calm', limitPrice: -1, sizeUsd: 10 }), 'INVALID_TRADE');
    await h.throws('a bad plan is refused at creation', () => w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 10, sizeUsd: 10, targetPct: -0.5 }), 'INVALID_TRADE');
  }

  // ---- DCA: runs on schedule, stamps records, completes ------------------------------
  {
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    const dca = w.engine.createDca(addr, { coinId: 'calm', sizeUsd: 100, intervalHours: 4, runs: 3 });
    let s = await w.engine.tick();
    h.eq('nothing runs before the first interval', s.dcaRuns.length, 0);
    w.advance(4 * 3_600_000);
    s = await w.engine.tick();
    h.eq('the first run lands', s.dcaRuns.length, 1);
    w.advance(4 * 3_600_000);
    await w.engine.tick();
    w.advance(4 * 3_600_000);
    s = await w.engine.tick();
    h.eq('the third run lands', s.dcaRuns.length, 1);
    const acct = w.store.accountFor(addr);
    h.eq('the schedule completed', acct.dcaSchedules[0].status, 'completed');
    h.eq('three buys in the ledger', acct.trades.filter((t) => t.type === 'open').length, 3);
    h.check('every DCA buy is stamped', acct.trades.every((t) => t.trigger === 'dca' && t.dcaId === dca.id));
    h.approx('cash reflects three buys', acct.cash, 10_000 - 300, 0.02);
    s = await w.engine.tick();
    h.eq('a completed schedule never runs again', s.dcaRuns.length, 0);
  }

  // ---- The gate: creation refused pre-season; an operator's plan exit still fires -----
  {
    const season = createSeasonGate({ now: () => 1_700_000_000_000, opensAt: Date.UTC(2027, 0, 4, 5), operators: new Set() });
    const w = makeEngineWorld({ season });
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    await h.throws('a limit order cannot be placed pre-season', () => w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 90, sizeUsd: 100 }), 'PRESEASON');
    await h.throws('a DCA cannot be started pre-season', () => w.engine.createDca(addr, { coinId: 'calm', sizeUsd: 100, intervalHours: 4, runs: 2 }), 'PRESEASON');
    await h.throws('a manual open is refused too (the desk gate)', () => w.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100 }), 'PRESEASON');
  }
  {
    // An operator (exempt) trades pre-season; when the plan's stop
    // is crossed, the engine still exits them — closes are never
    // gated, for anyone.
    const wallet = makeWallet();
    const season = createSeasonGate({ now: () => 1_700_000_000_000, opensAt: Date.UTC(2027, 0, 4, 5), operators: new Set([wallet.address]) });
    const w = makeEngineWorld({ season });
    const addr = signIn(w, wallet);
    h.eq('the operator signed in as themselves', addr, wallet.address);
    calmCoin(w, 'calm');
    await w.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500, stopPct: 0.10 });
    w.market.setPrice('calm', 80);
    const s = await w.engine.tick();
    h.eq('the operator stop still executes pre-season', s.planExits.length, 1);
    h.eq('the exit is the stop', s.planExits[0].trigger, 'stop-loss');
  }
  {
    // A limit order placed in-season, then a tick while the desk
    // refuses (simulated by draining cash): the order keeps
    // resting and says why.
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 100, sizeUsd: 20_000 }); // more than the account holds
    const s = await w.engine.tick();
    h.eq('an unaffordable fill does not happen', s.limitFills.length, 0);
    const order = w.store.accountFor(addr).orders[0];
    h.eq('the order keeps resting', order.status, 'resting');
    h.eq('the order says why', order.lastError, 'INSUFFICIENT_CASH');
  }

  // ---- Per-account automation caps (Audit52 P1-11) ---------------------------------------
  {
    const { MAX_RESTING_ORDERS, MAX_ACTIVE_DCA } = require('../lib/orders');
    const w = makeEngineWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    for (let i = 0; i < MAX_RESTING_ORDERS; i++) {
      w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 90, sizeUsd: 10 });
    }
    h.eq('the cap worth of orders rests', w.store.accountFor(addr).orders.length, MAX_RESTING_ORDERS);
    await h.throws('one order past the cap is refused',
      () => w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 90, sizeUsd: 10 }), 'INVALID_TRADE');
    // Cancelling frees a slot — the cap counts resting orders, not history.
    const first = w.store.accountFor(addr).orders[0];
    w.engine.cancelOrder(addr, first.id);
    const again = w.engine.createOrder(addr, { coinId: 'calm', limitPrice: 90, sizeUsd: 10 });
    h.eq('a cancelled slot can be placed again', again.status, 'resting');
    for (let i = 0; i < MAX_ACTIVE_DCA; i++) {
      w.engine.createDca(addr, { coinId: 'calm', sizeUsd: 10, intervalHours: 24, runs: 2 });
    }
    await h.throws('one DCA past the cap is refused',
      () => w.engine.createDca(addr, { coinId: 'calm', sizeUsd: 10, intervalHours: 24, runs: 2 }), 'INVALID_TRADE');
  }

  // ---- Over HTTP: create, list, cancel -------------------------------------------------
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
      const created = await (await post('/api/orders', { coinId: 'calm', limitPrice: 90, sizeUsd: 250 })).json();
      h.check('order created over HTTP', Boolean(created.order) && created.order.status === 'resting');
      const listed = await (await fetch(`${base}/api/orders`, { headers: { cookie } })).json();
      h.eq('the order lists over HTTP', listed.orders.length, 1);
      const cancelled = await (await post('/api/orders/cancel', { orderId: created.order.id })).json();
      h.eq('the order cancels over HTTP', cancelled.order.status, 'cancelled');
      const dca = await (await post('/api/dca', { coinId: 'calm', sizeUsd: 50, intervalHours: 24, runs: 5 })).json();
      h.check('DCA created over HTTP', Boolean(dca.schedule) && dca.schedule.status === 'active');
      const noProof = await fetch(`${base}/api/orders`);
      h.eq('orders are proof-gated', noProof.status, 401);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
