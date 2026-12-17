'use strict';
/** Trades: execution, cash math, frozen snapshots, append-only records, persistence, HTTP wiring. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHarness } = require('./harness');
const { makeWallet, makeWorld, calmCoin, signIn, waveSpark } = require('./util');
const { createStore } = require('../lib/store');
const { buildApp, createServer } = require('../server');

async function run() {
  const h = createHarness('trades');

  // ---- plan inputs: refused, never coerced (Audit52 P1-14 + P1-7 floors) -------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    const np = world.desk.normalizePlan;
    await h.throws('a non-numeric target is refused, not dropped', () => np({ targetPct: 'soon' }), 'INVALID_TRADE');
    await h.throws('a NaN stop is refused, not dropped', () => np({ stopPct: NaN }), 'INVALID_TRADE');
    await h.throws('an object stop is refused, not flipped', () => np({ stopPct: { pct: 5 } }), 'INVALID_TRADE');
    await h.throws('a boolean target is refused', () => np({ targetPct: true }), 'INVALID_TRADE');
    await h.throws('an empty-string stop is refused', () => np({ stopPct: '' }), 'INVALID_TRADE');
    await h.throws('a 1e-9 target is refused at the 1% floor', () => np({ targetPct: 1e-9 }), 'INVALID_TRADE');
    await h.throws('a 0.1% stop is refused at the 1% floor', () => np({ stopPct: 0.001 }), 'INVALID_TRADE');
    await h.throws('a 0.1% trailing stop is refused at the floor', () => np({ trailingStopPct: 0.001 }), 'INVALID_TRADE');
    h.eq('a 1% target stands', np({ targetPct: 0.01 }).targetPct, 0.01);
    h.eq('a 1% stop stands', np({ stopPct: 0.01 }).stopPct, -0.01);
    h.eq('an ordinary plan is untouched', np({ targetPct: 0.2, stopPct: 0.05 }).stopPct, -0.05);
    await h.throws('a bad plan refuses the open itself', () =>
      world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100, targetPct: 'soon' }), 'INVALID_TRADE');
    h.eq('and no position was opened by it', world.store.accountFor(addr).positions.length, 0);
  }

  // ---- the P&L fraction never rounds (Audit52 P1-8) ------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    // A dust-priced token: 100 units at $0.0001 = a $0.01 position.
    world.market.setCoin('dust', { price: 0.0001, change24h: 0, spark: [0.0001, 0.0001, 0.0001] });
    await world.desk.openTrade(addr, { coinId: 'dust', sizeUsd: 0.01, targetPct: 0.2, stopPct: 0.02 });
    world.market.setPrice('dust', 0.00009); // −10%: through the 2% stop
    const pos = world.store.accountFor(addr).positions[0];
    const rec = await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    h.eq('the settled P&L is sub-cent (rounds to $0.00)', rec.pnl, 0);
    h.eq('but the verdict reads the unrounded fraction: through stop', rec.planVerdict, 'through stop');
    h.check('and the plan-ignored finding fires on it', rec.findings.some((f) => f.id === 'plan-ignored-stop'));
  }

  // ---- open: cash, position, record, snapshot ------------------------------
  {
    const world = makeWorld();
    const w = makeWallet();
    const addr = signIn(world, w);
    calmCoin(world, 'calm');
    const rec = await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500, targetPct: 0.2, stopPct: 0.05 });
    const acct = world.store.accountFor(addr);
    h.eq('cash drops by the size', acct.cash, 9_500);
    h.eq('one position opens', acct.positions.length, 1);
    h.eq('position qty = size / price', acct.positions[0].qty, 5);
    h.eq('record type is open', rec.type, 'open');
    h.eq('record carries the plan as entered', rec.plan.targetPct, 0.2);
    h.eq('stop stored negative', rec.plan.stopPct, -0.05);
    h.check('snapshot froze the price', rec.snapshot.price === 100);
    h.check('snapshot froze the 7-day range', rec.snapshot.range7d && Math.abs(rec.snapshot.range7d.low - 95) < 0.01 && Math.abs(rec.snapshot.range7d.high - 105) < 0.01);
    h.approx('snapshot range position', rec.snapshot.range7d.positionPct, 0.5, 0.02);
    h.check('snapshot froze volatility from hourly points',
      rec.snapshot.volatility.hourlyPoints === 168 && rec.snapshot.volatility.avgHourlySwingPct > 0.2 && rec.snapshot.volatility.avgHourlySwingPct < 1);
    h.eq('snapshot froze BTC benchmark', rec.snapshot.btcChange24hPct, 0);
    h.eq('snapshot froze equity', rec.snapshot.equity, 10_000);
    h.check('clean disciplined open draws no findings', rec.findings.every((f) => f.points === 0));
  }

  // ---- snapshot is FROZEN: later market moves never rewrite history ---------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    const rec = await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
    world.market.setCoin('calm', { price: 40, change24h: -60, spark: [40, 41, 42] });
    const stored = world.store.accountFor(addr).trades[0];
    h.eq('stored record is the same object the desk returned', stored.id, rec.id);
    h.eq('snapshot price unchanged after the crash', stored.snapshot.price, 100);
    h.approx('snapshot range unchanged after the crash', stored.snapshot.range7d.high, 105, 0.01);
  }

  // ---- volatility math is exact on a known spark ------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    // hourly: 100 → 110 (+10% swing, no drop) → 99 (−10% drop)
    world.market.setCoin('jumpy', { price: 99, change24h: 0, spark: [100, 110, 99] });
    const rec = await world.desk.openTrade(addr, { coinId: 'jumpy', sizeUsd: 100, targetPct: 0.5, stopPct: 0.5 });
    h.approx('avg hourly swing', rec.snapshot.volatility.avgHourlySwingPct, 10, 0.01);
    h.approx('biggest hourly drop', rec.snapshot.volatility.biggestHourlyDropPct, 10, 0.01);
    h.eq('hourly points counted', rec.snapshot.volatility.hourlyPoints, 3);
  }

  // ---- adds blend; the position keeps its first plan --------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
    world.market.setPrice('calm', 120);
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 120, targetPct: 0.5, stopPct: 0.1 });
    const acct = world.store.accountFor(addr);
    h.eq('still one position', acct.positions.length, 1);
    h.approx('blended entry', acct.positions[0].entryPrice, 110);
    h.eq('position kept the FIRST plan', acct.positions[0].plan.targetPct, 0.2);
    h.eq("the add's own record carries the add's plan", acct.trades[1].plan.targetPct, 0.5);
    h.eq('two lots recorded', acct.positions[0].lots.length, 2);
  }

  // ---- close: partial then full, P&L and hold math ------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 1000, targetPct: 0.2, stopPct: 0.05 });
    const posId = world.store.accountFor(addr).positions[0].id;
    world.advance(2 * 60 * 60 * 1000);
    world.market.setPrice('calm', 110);
    const half = await world.desk.closeTrade(addr, { positionId: posId, sellPct: 50 });
    h.approx('partial proceeds', half.sizeUsd, 550);
    h.approx('partial pnl', half.pnl, 50);
    h.eq('partial is not a full exit', half.fullExit, false);
    h.approx('hold time rides the close', half.holdMs, 2 * 60 * 60 * 1000, 1);
    h.approx('entry size of the part sold', half.entrySizeUsd, 500);
    const acct1 = world.store.accountFor(addr);
    h.approx('cash after partial', acct1.cash, 10_000 - 1000 + 550);
    h.eq('position survives a partial', acct1.positions.length, 1);
    const rest = await world.desk.closeTrade(addr, { positionId: posId, sellPct: 100 });
    h.eq('full exit flagged', rest.fullExit, true);
    h.eq('position gone after full exit', world.store.accountFor(addr).positions.length, 0);
    h.approx('realized totals both closes', world.store.accountFor(addr).realized, 100);
  }

  // ---- refusals ------------------------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await h.throws('overspend refused', () => world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 20_000 }), 'INSUFFICIENT_CASH');
    await h.throws('unknown coin refused', () => world.desk.openTrade(addr, { coinId: 'nope', sizeUsd: 10 }), 'NO_PRICE');
    await h.throws('zero size refused', () => world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 0 }), 'INVALID_TRADE');
    await h.throws('bad sell percent refused', async () => {
      await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
      const id = world.store.accountFor(addr).positions[0].id;
      await world.desk.closeTrade(addr, { positionId: id, sellPct: 33.5 });
    }, 'INVALID_TRADE');
    h.eq('refused trades write no records', world.store.accountFor(addr).trades.filter((t) => t.type === 'close').length, 0);
  }

  // ---- append-only: no edit/delete path exists -------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
    h.eq('store exposes no trade deletion', typeof world.store.deleteTrade, 'undefined');
    h.eq('store exposes no trade update', typeof world.store.updateTrade, 'undefined');
    h.eq('store exposes no trade removal', typeof world.store.removeTrade, 'undefined');
    const before = JSON.stringify(world.store.accountFor(addr).trades[0]);
    world.advance(60_000);
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 50, targetPct: 0.2, stopPct: 0.05 });
    h.eq('earlier record byte-identical after later trades', JSON.stringify(world.store.accountFor(addr).trades[0]), before);
    h.eq('sequence numbers climb', world.store.accountFor(addr).trades[1].seq, 2);
  }

  // ---- persistence: records survive a restart ---------------------------------------
  {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'internship-')), 'state.json');
    const w1 = createStore({ file, now: () => 1000 });
    const acct = w1.accountFor('SomeWallet1111111111111111111111111111111');
    acct.cash = 9_000; w1.saveAccount();
    w1.appendTrade(acct.address, { ts: 1000, type: 'open', coinId: 'x', sizeUsd: 100, price: 1, qty: 100, plan: null, snapshot: {}, findings: [] });
    const w2 = createStore({ file, now: () => 2000 });
    const back = w2.getAccount(acct.address);
    h.check('account survives restart', Boolean(back));
    h.eq('cash survives restart', back.cash, 9_000);
    h.eq('trade record survives restart', back.trades.length, 1);
    h.eq('record id assigned on append', back.trades[0].id, 'tr_1_1');
  }

  // ---- HTTP wiring: proof gate, trade over the wire ----------------------------------
  {
    // season opensAt 0: this block simulates in-season play over
    // HTTP; the pre-season gate has its own suite (restructure).
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 } });
    app.market.setCoin('calm', { price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const w = makeWallet();
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };
    const unauth = await post('/api/trade/open', { coinId: 'calm', sizeUsd: 10 });
    h.eq('trade without proof is 401', unauth.res.status, 401);
    const ch = await post('/api/auth/challenge', { address: w.address });
    const ver = await post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    h.eq('verify over HTTP succeeds', ver.res.status, 200);
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    h.check('session cookie issued', cookie.startsWith('internship_proof='));
    const opened = await post('/api/trade/open', { coinId: 'calm', sizeUsd: 250, targetPct: 0.2, stopPct: 0.05 }, cookie);
    h.eq('open over HTTP succeeds', opened.res.status, 200);
    h.eq('record came back over the wire', opened.body.record.type, 'open');
    const acctRes = await fetch(base + '/api/account', { headers: { cookie } });
    const acctBody = await acctRes.json();
    h.eq('account over HTTP shows the spend', acctBody.cash, 9_750);
    const nb = await fetch(base + '/api/internship/notebook', { headers: { cookie } });
    h.eq('notebook over HTTP answers', nb.status, 200);
    await new Promise((r) => server.close(r));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
