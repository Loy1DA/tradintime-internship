'use strict';
/**
 * Audit53 — the re-audit of the Audit52 fix batch (HEAD 1357801).
 *
 * Grok's verdict was NOT READY, and the batch's own fixes were
 * the story: a new P0 (a close could name its own trigger and
 * grade its own plan fidelity), two partial P0s (the limiters
 * keyed on a caller-written IP header; the global cap could
 * lock the owner out), a virtual-close mark that graded a hold
 * softer than a close, and a dry run that could never cross a
 * cycle boundary. Every repro below is Grok's, pinned as
 * behavior.
 */
const { EventEmitter } = require('events');
const { createHarness } = require('./harness');
const { makeWallet, makeWorld, calmCoin, signIn, waveSpark } = require('./util');
const { buildApp, createServer } = require('../server');
const { createAccessGate } = require('../lib/access');
const { createLockout, createWindowLimiter } = require('../lib/ratelimit');
const { clientIpFor } = require('../lib/clientip');
const { createSeasonGate, CYCLE_1_OPENS_AT, resolveCycleDays } = require('../lib/season');
const { createStore } = require('../lib/store');
const { createDesk } = require('../lib/desk');
const { createInternship } = require('../lib/internship');
const { createFixtureProvider } = require('../lib/marketdata');
const { virtualCloses } = require('../lib/engine/grade');
const { attemptTrades } = require('../lib/engine/detectors');
const { ipIsPublic, validateWebhookUrl } = require('../lib/alerts');

const HOUR = 60 * 60 * 1000;

/** One disciplined round: planned open, +25%, close at the target. */
async function disciplinedRound(world, addr, coinId) {
  calmCoin(world, coinId);
  await world.desk.openTrade(addr, { coinId, sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
  world.advance(HOUR);
  world.market.setPrice(coinId, 125);
  const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === coinId);
  await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
  world.advance(HOUR);
}

function gateAttempt(gate, { code, headers = {}, socket = '203.0.113.7' }) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = headers;
  req.socket = { remoteAddress: socket, encrypted: false };
  const res = {
    status: null, headers: null, body: null,
    writeHead(status, hdrs) { this.status = status; this.headers = hdrs; },
    end(body) { this.body = body; },
  };
  const done = gate.handle(req, res, '/access');
  process.nextTick(() => {
    req.emit('data', Buffer.from(JSON.stringify({ code })));
    req.emit('end');
  });
  return done.then(() => res);
}

async function run() {
  const h = createHarness('audit53');

  // ---- client identity: the edge-appended address, never the caller's head of chain --------
  {
    const req = (headers, socket) => ({ headers, socket: socket ? { remoteAddress: socket } : {} });
    h.eq('identity: a lone header entry is the address', clientIpFor(req({ 'x-forwarded-for': '198.51.100.7' })), '198.51.100.7');
    h.eq('identity: the LAST entry wins over a spoofed head', clientIpFor(req({ 'x-forwarded-for': '9.9.9.9, 198.51.100.7' })), '198.51.100.7');
    h.eq('identity: a long chain still ends at the edge entry', clientIpFor(req({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' })), '3.3.3.3');
    h.eq('identity: no header falls back to the socket', clientIpFor(req({}, '203.0.113.9')), '203.0.113.9');
    h.eq('identity: a v4-mapped socket normalizes', clientIpFor(req({}, '::ffff:203.0.113.9')), '203.0.113.9');
    h.eq('identity: a v4-mapped edge entry normalizes', clientIpFor(req({ 'x-forwarded-for': '9.9.9.9, ::ffff:203.0.113.9' })), '203.0.113.9');
  }

  // ---- P0-5 repro: rotating the spoofed head of the chain walks nowhere -------------------
  {
    let t = 20_000_000;
    const now = () => t;
    const gate = createAccessGate({
      code: 'open-sesame', now,
      lockout: createLockout({ now, threshold: 5, baseMs: 1_000, maxMs: 4_000 }),
    });
    // The Audit53 repro: a fresh fake IP on every request —
    // written where the CALLER writes it (the head of the
    // chain), with the edge entry (the tail) constant.
    for (let i = 1; i <= 5; i++) {
      const r = await gateAttempt(gate, { code: 'nope', headers: { 'x-forwarded-for': `9.9.9.${i}, 198.51.100.7` } });
      h.eq(`rotating the spoofed head: guess ${i} is a plain 401`, r.status, 401);
    }
    const locked = await gateAttempt(gate, { code: 'open-sesame', headers: { 'x-forwarded-for': '9.9.9.99, 198.51.100.7' } });
    h.eq('the lock armed anyway: even the right code rests', locked.status, 429);
    // And the inverse: identities really do differ when the
    // EDGE entry differs — five misses from five real
    // identities lock none of them.
    const gate2 = createAccessGate({
      code: 'open-sesame', now,
      lockout: createLockout({ now, threshold: 5, baseMs: 1_000, maxMs: 4_000 }),
    });
    for (let i = 1; i <= 5; i++) {
      await gateAttempt(gate2, { code: 'nope', headers: { 'x-forwarded-for': `198.51.100.7, 9.9.9.${i}` } });
    }
    const fresh = await gateAttempt(gate2, { code: 'open-sesame', headers: { 'x-forwarded-for': '198.51.100.7, 9.9.9.99' } });
    h.eq('five misses from five identities lock none: the right code opens', fresh.status, 200);
  }

  // ---- P1-12 repro over HTTP: one flood cannot deny the door to everyone ------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const { address } = makeWallet();
      const ask = (xff) => fetch(base + '/api/auth/challenge', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
        body: JSON.stringify({ provider: 'phantom', address }),
      }).then(async (res) => { await res.text(); return res.status; });
      const A = '10.1.1.1, 198.51.100.1';
      let aLast = 0;
      for (let i = 0; i < 601; i++) aLast = await ask(A);
      h.eq('the flooding identity is refused by its own window', aLast, 429);
      const B = '10.2.2.2, 198.51.100.2';
      h.eq('a fresh identity is NOT denied by the flood (no blanket global refusal)', await ask(B), 200);
      let bLast = 0;
      for (let i = 0; i < 10; i++) bLast = await ask(B);
      h.eq('under pressure the strict per-IP window (10/min) binds instead', bLast, 429);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // ---- new P0 repro: a close cannot name its own trigger ---------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 } });
    app.market.setCoin('calm', { price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const w = makeWallet();
      const post = async (p, body, cookie) => {
        const res = await fetch(base + p, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
          body: JSON.stringify(body || {}),
        });
        return { res, body: await res.json().catch(() => ({})) };
      };
      const ch = await post('/api/auth/challenge', { address: w.address });
      const ver = await post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
      const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];

      // Grok's repro, three ways. The position: $500 in at 100
      // on a 5% stop; the exit at 80 is −20%, far through it.
      const variants = [
        ['honest (no trigger named)', {}],
        ["trigger 'stop-loss' nested in meta", { meta: { trigger: 'stop-loss' } }],
        ["trigger 'take-profit' as a flat field", { trigger: 'take-profit' }],
      ];
      for (const [label, extra] of variants) {
        app.market.setPrice('calm', 100);
        const opened = await post('/api/trade/open', { coinId: 'calm', sizeUsd: 500, targetPct: 0.2, stopPct: 0.05 }, cookie);
        h.eq(`${label}: the open lands`, opened.res.status, 200);
        const acctRes = await fetch(base + '/api/account', { headers: { cookie } });
        const pos = (await acctRes.json()).positions.find((p) => p.coinId === 'calm');
        app.market.setPrice('calm', 80);
        const closed = await post('/api/trade/close', { positionId: pos.id, sellPct: 100, ...extra }, cookie);
        h.eq(`${label}: the close lands`, closed.res.status, 200);
        h.eq(`${label}: judged on the price, not the claim — through stop`, closed.body.record.planVerdict, 'through stop');
        h.check(`${label}: no trigger was stamped on the record`, !('trigger' in closed.body.record));
        const named = closed.body.record.findings.filter((f) => f.id === 'plan-ignored-stop' || f.id === 'sold-the-bottom');
        h.eq(`${label}: the honest 6.5 points are lost`, Math.round(named.reduce((s, f) => s + f.points, 0) * 10) / 10, 6.5);
      }
      // And the open-side disease: a caller-stamped order id
      // and trigger on an OPEN persist nothing either.
      app.market.setPrice('calm', 100);
      const stamped = await post('/api/trade/open', {
        coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05,
        meta: { trigger: 'dca', orderId: 'ord_forged' },
      }, cookie);
      h.eq('the stamped open lands as a trade', stamped.res.status, 200);
      h.check('but carries no forged trigger', !('trigger' in stamped.body.record));
      h.check('and no forged order id', !('orderId' in stamped.body.record));
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // ---- the virtual close: a hold faces the close's verdict, point for point ----------------
  {
    const build = async (hold) => {
      const world = makeWorld();
      const addr = signIn(world, makeWallet());
      for (let i = 0; i < 9; i++) await disciplinedRound(world, addr, `calm${i}`);
      calmCoin(world, 'loser');
      await world.desk.openTrade(addr, { coinId: 'loser', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
      world.advance(HOUR);
      world.market.setPrice('loser', 50); // −50% against a 5% stop
      const acct = world.store.accountFor(addr);
      const pos = acct.positions.find((p) => p.coinId === 'loser');
      let closeRecord = null;
      let marks = null;
      if (hold) {
        await world.desk.observeOwnPositions(addr);
        marks = virtualCloses(acct, attemptTrades(acct));
      } else {
        closeRecord = await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
      }
      return { closeRecord, marks };
    };
    const closed = await build(false);
    const held = await build(true);
    h.eq('the honest close reads through stop', closed.closeRecord.planVerdict, 'through stop');
    const vc = held.marks.find((m) => m.coinId === 'loser');
    h.eq('the held position marks at the observed −50%', vc.pnl, -100);
    h.eq('and its virtual close reads through stop too', vc.planVerdict, 'through stop');
    const pointsOf = (findings) => findings.reduce((s, f) => s + (f.points || 0), 0);
    h.eq('the hold loses exactly what the close loses — no softer outcome',
      Math.round(pointsOf(vc.findings) * 10) / 10, Math.round(pointsOf(closed.closeRecord.findings) * 10) / 10);
    h.check('sold-the-bottom fires on the hold (the range is remembered)',
      vc.findings.some((f) => f.id === 'sold-the-bottom' && f.points === 3.5));
    h.check('and on the close', closed.closeRecord.findings.some((f) => f.id === 'sold-the-bottom' && f.points === 3.5));
  }

  // ---- the rug: a feed-reported zero settles at zero; an unanswered price settles nothing --
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'rug');
    await world.desk.openTrade(addr, { coinId: 'rug', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    world.market.setCoin('rug', { price: 0 }); // the feed now prices it at exactly zero
    const marked = await world.desk.markPositions(addr);
    h.eq('a reported zero marks the position at zero', marked[0].currentPrice, 0);
    h.eq('at −100%', marked[0].unrealisedPct, -100);
    const pos = world.store.accountFor(addr).positions[0];
    const rec = await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    h.eq('the dead position CAN be closed', rec.type, 'close');
    h.eq('it settles at zero proceeds', rec.price, 0);
    h.eq('the full stake is the loss', rec.pnl, -200);
    h.eq('and the verdict is through stop, not a flat pass', rec.planVerdict, 'through stop');
    h.eq('cash holds only what the rug left', world.store.accountFor(addr).cash, 9_800);
    await h.throws('a new open into the dead market is refused', () =>
      world.desk.openTrade(addr, { coinId: 'rug', sizeUsd: 50, targetPct: 0.2, stopPct: 0.05 }), 'NO_PRICE');

    // The finalize mark honors the reported zero too.
    const world2 = makeWorld();
    const addr2 = signIn(world2, makeWallet());
    calmCoin(world2, 'rug');
    await world2.desk.openTrade(addr2, { coinId: 'rug', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    world2.market.setCoin('rug', { price: 0 });
    await world2.desk.observeOwnPositions(addr2);
    const acct2 = world2.store.accountFor(addr2);
    h.eq('the death is observed onto the position', acct2.positions[0].lastPrice, 0);
    const marks2 = virtualCloses(acct2, attemptTrades(acct2));
    h.eq('the virtual close marks at zero, not at entry', marks2[0].pnl, -200);
    h.eq('and reads through stop', marks2[0].planVerdict, 'through stop');

    // Unknown is not zero: a feed that stops answering (no
    // row) — or answers only with a sourceless stub row —
    // settles nothing and traps nothing it cannot prove.
    const row = {
      id: 'ghost', symbol: 'ghost', name: 'Ghost', current_price: 100,
      price_change_percentage_24h: 0, market_cap_rank: null,
      sparkline_in_7d: { price: waveSpark() }, source: 'test',
    };
    let mode = 'live';
    const flaky = {
      kind: 'flaky',
      getCoin: async () => (mode === 'live' ? { ...row } : mode === 'gone' ? null : (({ source, ...rest }) => rest)({ ...row, current_price: 0, source: 'x' })),
      getMarkets: async () => ({ markets: [{ ...row }], benchmarkBtcChange24h: 0 }),
      getTrending: async () => new Map(),
    };
    const store = createStore({ file: null, now: () => 1_700_000_000_000 });
    const desk = createDesk({ store, market: flaky, now: () => 1_700_000_000_000 });
    const addr3 = makeWallet().address;
    store.accountFor(addr3);
    await desk.openTrade(addr3, { coinId: 'ghost', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    const pos3 = store.accountFor(addr3).positions[0];
    mode = 'gone';
    await h.throws('no row at all: the close is refused, not zeroed', () =>
      desk.closeTrade(addr3, { positionId: pos3.id, sellPct: 100 }), 'NO_PRICE');
    mode = 'stub';
    await h.throws('a sourceless zero row: the close is refused, not zeroed', () =>
      desk.closeTrade(addr3, { positionId: pos3.id, sellPct: 100 }), 'NO_PRICE');
    h.eq('the position survives both silences', store.accountFor(addr3).positions.length, 1);
    h.eq('and its cash was never touched by them', store.accountFor(addr3).cash, 9_800);
  }

  // ---- every open position is scored at finalize, whenever it was opened ------------------
  {
    const build = async (crash) => {
      const world = makeWorld();
      const addr = signIn(world, makeWallet());
      for (let i = 0; i < 30; i++) {
        calmCoin(world, `c${i}`);
        await world.desk.openTrade(addr, { coinId: `c${i}`, sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
        world.advance(60_000);
      }
      calmCoin(world, 'last');
      await world.desk.openTrade(addr, { coinId: 'last', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
      world.advance(60_000);
      if (crash) world.market.setPrice('last', 5); // −95%, opened on the 31st open
      await world.desk.observeOwnPositions(addr);
      const grade = await world.internship.finalize(addr);
      const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === 'last');
      return { grade, pos };
    };
    const crashed = await build(true);
    const control = await build(false);
    h.eq('all 31 open positions were marked', crashed.grade.virtualCloses, 31);
    const vcFindings = crashed.grade.windows[2].findings.filter((f) => f.tradeId === `vc_${crashed.pos.id}`);
    h.check('the 31st position is scored in the last graded window',
      vcFindings.some((f) => f.id === 'plan-ignored-stop'));
    h.check('the control world scores no such finding for it',
      !control.grade.windows[2].findings.some((f) => f.tradeId === `vc_${control.pos.id}` && f.id === 'plan-ignored-stop'));
    h.check('and its window total is lower for the crash',
      crashed.grade.windows[2].total < control.grade.windows[2].total);
  }

  // ---- the finalize race: a trade in flight settles before the grade ----------------------
  {
    let release;
    const gate = new Promise((r) => { release = r; });
    const row = {
      id: 'slow', symbol: 'slow', name: 'Slow', current_price: 100,
      price_change_percentage_24h: 0, market_cap_rank: null,
      sparkline_in_7d: { price: waveSpark() }, source: 'test',
    };
    const market = {
      kind: 'slow',
      getCoin: async () => { await gate; return { ...row }; },
      getMarkets: async () => ({ markets: [{ ...row }], benchmarkBtcChange24h: 0 }),
      getTrending: async () => new Map(),
    };
    const now = () => 1_700_000_000_000;
    const store = createStore({ file: null, now });
    const desk = createDesk({ store, market, now });
    const internship = createInternship({ store, desk, now });
    const addr = makeWallet().address;
    store.accountFor(addr);
    const openPromise = desk.openTrade(addr, { coinId: 'slow', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
    const finalizePromise = internship.finalize(addr);
    release();
    const [record, grade] = await Promise.all([openPromise, finalizePromise]);
    h.eq('the in-flight trade settled', record.type, 'open');
    h.eq('the grade counted it — it did not fill after the verdict', grade.opens, 1);
    h.eq('in the attempt that was graded', grade.attempt, record.attempt);
  }

  // ---- cycle boundaries: midnight ET, across daylight saving -------------------------------
  {
    const gate = createSeasonGate({ now: () => CYCLE_1_OPENS_AT, opensAt: CYCLE_1_OPENS_AT });
    h.eq('Cycle 1 opens at midnight ET (EST)', gate.cycleStartUtc(0), Date.UTC(2027, 0, 4, 5, 0, 0));
    h.eq('Cycle 3 still EST', gate.cycleStartUtc(2), Date.UTC(2027, 2, 1, 5, 0, 0));
    h.eq('Cycle 4 opens at midnight EDT, not 1 AM', gate.cycleStartUtc(3), Date.UTC(2027, 2, 29, 4, 0, 0));
    h.eq('Cycle 11 opens at midnight EDT', gate.cycleStartUtc(10), Date.UTC(2027, 9, 11, 4, 0, 0));
    h.eq('Cycle 12 is back to midnight EST after the fall-back', gate.cycleStartUtc(11), Date.UTC(2027, 10, 8, 5, 0, 0));
    let t = gate.cycleStartUtc(3) - 1;
    const probe = createSeasonGate({ now: () => t, opensAt: CYCLE_1_OPENS_AT });
    h.eq('a millisecond before the boundary is the old cycle', probe.cycleIndex(), 2);
    t = gate.cycleStartUtc(3);
    h.eq('at the boundary the new cycle has begun', probe.cycleIndex(), 3);
  }

  // ---- the dry-run clock: SEASON_CYCLE_DAYS compresses cycles, canon untouched -------------
  {
    h.eq('the canon default is 28', resolveCycleDays(undefined), 28);
    h.eq('a set value is honored', resolveCycleDays('2'), 2);
    h.eq('zero is not a cycle length', resolveCycleDays('0'), 28);
    h.eq('garbage is not a cycle length', resolveCycleDays('soon'), 28);
    process.env.SEASON_CYCLE_DAYS = '2';
    const envGate = createSeasonGate({ now: () => CYCLE_1_OPENS_AT, opensAt: CYCLE_1_OPENS_AT });
    h.eq('the env lever reaches the gate', envGate.cycleDays, 2);
    delete process.env.SEASON_CYCLE_DAYS;
    const plainGate = createSeasonGate({ now: () => CYCLE_1_OPENS_AT, opensAt: CYCLE_1_OPENS_AT });
    h.eq('unset, the gate is canon 28', plainGate.cycleDays, 28);
    h.eq('and Cycle 2 opens 28 days after Cycle 1', plainGate.cycleStartUtc(1) - plainGate.cycleStartUtc(0), 28 * 24 * HOUR);

    // End to end at a 1-day cycle: finalize, lock, reopen —
    // the loop the 28-day clock kept the dry run from testing.
    const t0 = Date.UTC(2026, 11, 20, 5, 0, 0); // Dec 20, 2026, 00:00 EST
    let t = t0;
    const now = () => t;
    const season = createSeasonGate({ now, opensAt: t0, operators: new Set(), cycleDays: 1 });
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    const desk = createDesk({ store, market, now, season });
    const internship = createInternship({ store, desk, now, season });
    const addr = makeWallet().address;
    store.accountFor(addr);
    for (let i = 0; i < 3; i++) {
      await internship.finalize(addr);
      if (i < 2) internship.reenroll(addr);
    }
    await h.throws('three fails in the compressed cycle lock the re-sit', () => internship.reenroll(addr), 'TA_LOCKED');
    t += 25 * HOUR; // past the next midnight-ET boundary
    h.eq('the compressed clock has crossed into cycle 2', season.cycleIndex(), 1);
    const reopened = internship.reenroll(addr);
    h.eq('and the lock reopens with it', reopened.attempt, 4);
    h.eq('the pre-season gate never moved: the open instant is intact', season.opensAt, t0);
  }

  // ---- a trailing-stop-only plan gets a risk score ------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'trail');
    const rec = await world.desk.openTrade(addr, { coinId: 'trail', sizeUsd: 5_000, targetPct: 0.2, trailingStopPct: 0.10 });
    const riskFinding = rec.findings.find((f) => f.id === 'risk-band');
    h.check('the trailing-only plan is risk-judged', Boolean(riskFinding));
    h.eq('on the trailing distance (5% of the account)', riskFinding && riskFinding.evidence.riskPct, 5);
    h.eq('in the reckless band', riskFinding && riskFinding.evidence.band, 'reckless');
    h.eq('the evidence names the distance it used', riskFinding && riskFinding.evidence.stopPct, -0.1);
    calmCoin(world, 'fixed');
    const rec2 = await world.desk.openTrade(addr, { coinId: 'fixed', sizeUsd: 5_000, targetPct: 0.2, stopPct: 0.10 });
    const fixedRisk = rec2.findings.find((f) => f.id === 'risk-band');
    h.eq('a fixed stop at the same distance scores the same points', fixedRisk && fixedRisk.points, riskFinding && riskFinding.points);
    const world2 = makeWorld();
    const addr2 = signIn(world2, makeWallet());
    calmCoin(world2, 'trail');
    const rec3 = await world2.desk.openTrade(addr2, { coinId: 'trail', sizeUsd: 5_000, targetPct: 0.2, trailingStopPct: 0.01 });
    h.check('a tight trailing stop stays disciplined — no risk finding',
      !rec3.findings.some((f) => f.id === 'risk-band'));
  }

  // ---- the SSRF classifier: the full special-use registries ----------------------------------
  {
    const refused = [
      '64:ff9b::a9fe:a9fe', '64:ff9b::1.2.3.4', '64:ff9b:1::1', // NAT64, both prefixes (the Audit53 gap)
      '100::1', '100::dead:beef',                              // discard-only
      '2001::1', '2001:0:0:0:0:0:0:1',                         // Teredo
      '2001:db8::1', '2001:0db8:0000:0000:0000:0000:0000:0001', // documentation, either written form
      '2001:10::1', '2001:1f::1',                              // ORCHID
      'fc00::1', 'fd00::1', 'fe80::1', 'ff02::1', '::1', '::', // unique-local, link-local, multicast, loopback, unspecified
      '::ffff:127.0.0.1', '::ffff:0a0a:0101',                  // v4-mapped private
      '0.0.0.0', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1',
      '240.0.0.1', '255.255.255.255', '169.254.169.254', '10.0.0.1', '172.16.0.1', '192.168.0.1',
    ];
    for (const ip of refused) h.eq(`refused: ${ip}`, ipIsPublic(ip), false);
    const allowed = ['8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888', '64:ff9c::1', '::ffff:8.8.8.8'];
    // '2001:20::1' (ORCHIDv2) moved to refused by Audit54 N9 — see audit54.test.js.
    for (const ip of allowed) h.eq(`public: ${ip}`, ipIsPublic(ip), true);
    await h.throws('a webhook aimed at a NAT64 address is refused at set time', () =>
      validateWebhookUrl('https://[64:ff9b::a9fe:a9fe]/hook'), 'BAD_REQUEST');
    h.eq('an ordinary public webhook stands', validateWebhookUrl('https://example.com/hook'), 'https://example.com/hook');
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
