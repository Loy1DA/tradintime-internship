'use strict';
/** End grade: pass, fail-by-total, fail-by-zero-input, fail-by-minimum-sample, bars gate, best-of-first-three. */
const { createHarness } = require('./harness');
const { makeWallet, makeWorld, calmCoin, signIn, waveSpark } = require('./util');

const HOUR = 60 * 60 * 1000;
const risingSpark = () => Array.from({ length: 168 }, (_, i) => 50 + (i * 50) / 167);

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

/** One reckless open on a mooning, trending, plan-less token. Never closed. */
async function recklessOpen(world, addr) {
  world.market.setCoin('moon', { price: 100, change24h: 30, spark: risingSpark() });
  world.market.setTrending(['moon']);
  await world.desk.openTrade(addr, { coinId: 'moon', sizeUsd: 200 });
  world.advance(HOUR);
}

/** Planned but crowd-drunk rounds: only Input 2 (FOMO) gets hit. */
async function fomoRound(world, addr) {
  world.market.setCoin('moon2', { price: 100, change24h: 30, spark: risingSpark() });
  world.market.setTrending(['moon2']);
  await world.desk.openTrade(addr, { coinId: 'moon2', sizeUsd: 100, targetPct: 0.2, stopPct: 0.05 });
  world.advance(HOUR);
  world.market.setPrice('moon2', 125);
  const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === 'moon2');
  await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
  world.advance(HOUR);
}

async function run() {
  const h = createHarness('grade');

  // ---- the disciplined intern passes ------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 10; i++) await disciplinedRound(world, addr, `calm${i}`);
    const grade = await world.internship.finalize(addr);
    h.eq('grade counts at 10 opens', grade.graded, true);
    h.eq('all five inputs hold at 20 → total 100', grade.total, 100);
    h.eq('bars met', grade.bars.met, true);
    h.eq('realized bar shows the actual', grade.bars.realized.actual, 500);
    h.eq('verdict: pass', grade.passed, true);
    h.eq('routing: WuRkFoRsE', grade.route, 'WuRkFoRsE');
    h.eq('account status follows the route', world.store.accountFor(addr).status, 'wurkforse');
    h.eq('confidence at 10 opens is early', grade.confidence, 'early');
    await h.throws('a passed intern cannot finalize twice', () => world.internship.finalize(addr), 'ALREADY_GRADED');
    await h.throws('a passed intern no longer trades as an intern', () =>
      world.desk.openTrade(addr, { coinId: 'calm0', sizeUsd: 10 }), 'NOT_INTERN');
  }

  // ---- fail by total --------------------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 10; i++) await recklessOpen(world, addr);
    const grade = await world.internship.finalize(addr);
    h.check('reckless total lands under the pass line', grade.total < 60);
    h.eq('input 1 zeroed by plan-less risk', grade.bestWindow.inputs[1], 0);
    h.eq('input 2 zeroed by FOMO', grade.bestWindow.inputs[2], 0);
    h.eq('verdict: fail', grade.passed, false);
    h.eq('routing: TrAdAhOLiCs AnOnNoMuS', grade.route, 'TrAdAhOLiCs AnOnNoMuS');
    h.eq('account status is ta', world.store.accountFor(addr).status, 'ta');
    h.check('reasons name the shortfall', grade.reasons.some((r) => /below the pass line/.test(r)));
  }

  // ---- fail by a single zero input, total above the line -------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 10; i++) await fomoRound(world, addr);
    const grade = await world.internship.finalize(addr);
    h.eq('bars are met (the trading itself worked)', grade.bars.met, true);
    h.check('total is above the pass line', grade.total >= 60);
    h.eq('but input 2 is zero', grade.bestWindow.inputs[2], 0);
    h.eq('no single input at zero → fail', grade.passed, false);
    h.check('reasons name the zero input', grade.reasons.some((r) => /at zero/.test(r)));
  }

  // ---- fail by minimum sample, then the re-sit ------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 9; i++) await disciplinedRound(world, addr, `calm${i}`);
    const grade = await world.internship.finalize(addr);
    h.eq('9 opens: grade does not count', grade.graded, false);
    h.eq('9 opens: no best window', grade.bestWindow, null);
    h.eq('9 opens: fail', grade.passed, false);
    h.check('reasons state the minimum', grade.reasons.some((r) => /10\+/.test(r)));

    const acct = world.internship.reenroll(addr);
    h.eq('re-sit starts attempt 2', acct.attempt, 2);
    h.eq('re-sit restores the paper account', acct.cash, 10_000);
    h.eq('re-sit returns status to intern', acct.status, 'intern');
    h.eq('the old records are NOT wiped', acct.trades.length, 18);
    h.eq('old records keep their attempt number', acct.trades[0].attempt, 1);
    for (let i = 0; i < 10; i++) await disciplinedRound(world, addr, `redo${i}`);
    const grade2 = await world.internship.finalize(addr);
    h.eq('the re-sit can pass', grade2.passed, true);
    h.eq('the passing grade is attempt 2', grade2.attempt, 2);
  }

  // ---- the mechanical bars gate a perfect habit grade ------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 10; i++) {
      const id = `gate${i}`;
      calmCoin(world, id);
      await world.desk.openTrade(addr, { coinId: id, sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
      world.advance(HOUR);
    }
    // Close only 4 of the 10 — habits perfect, closes bar unmet.
    const positions = world.store.accountFor(addr).positions.slice(0, 4);
    for (const p of positions) {
      world.market.setPrice(p.coinId, 125);
      await world.desk.closeTrade(addr, { positionId: p.id, sellPct: 100 });
      world.advance(HOUR);
    }
    const grade = await world.internship.finalize(addr);
    h.eq('habit grade is perfect', grade.total, 100);
    h.eq('habit gate passes', grade.habitPass, true);
    h.eq('closes bar unmet at 4 of 5', grade.bars.closes.actual, 4);
    h.eq('bars gate blocks the pass', grade.passed, false);
    h.check('reasons name the unmet bar', grade.reasons.some((r) => /Mechanical bars unmet/.test(r)));
  }

  // ---- best of the first three windows ---------------------------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 10; i++) await recklessOpen(world, addr);          // window 1: a mess
    for (let i = 0; i < 10; i++) await disciplinedRound(world, addr, `w2_${i}`); // window 2: clean
    const grade = await world.internship.finalize(addr);
    h.eq('two complete windows scored', grade.windows.length, 2);
    h.check('window 1 scores badly', grade.windows[0].total < 60);
    h.eq('window 2 scores perfectly', grade.windows[1].total, 100);
    h.eq('the grade reads the BEST window', grade.bestWindow.index, 1);
    h.eq('best-of-first-three passes him', grade.passed, true);
  }

  // ---- notebook: live feedback, no grade leaked -----------------------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    await recklessOpen(world, addr);
    const nb = world.internship.notebook(addr);
    h.check('notebook carries the chasing-green finding', nb.findings.some((f) => f.id === 'chasing-green'));
    h.check('notebook lean shows input 2 at risk', nb.lean[2].pointsAtRisk > 0);
    h.eq('notebook never leaks a total', nb.total, undefined);
    h.eq('notebook counts the open', nb.opens, 1);
  }

  // ---- P&L is displayed, never scored ----------------------------------------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    // Disciplined habits, losing trades: price falls to the stop, exit honored each time.
    // (Spark low is 80, far under the $95 stop, so the exit is not a "sold the bottom".)
    const deepSpark = Array.from({ length: 168 }, (_, i) => 92.5 + 12.5 * Math.sin(i / 8));
    for (let i = 0; i < 10; i++) {
      const id = `loss${i}`;
      world.market.setCoin(id, { price: 100, change24h: 1, spark: deepSpark });
      await world.desk.openTrade(addr, { coinId: id, sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
      world.advance(HOUR);
      world.market.setPrice(id, 95);
      const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === id);
      await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
      world.advance(HOUR);
    }
    const grade = await world.internship.finalize(addr);
    h.eq('ten honored stops still grade 100 — outcomes are not scored', grade.total, 100);
    h.eq('the habit gate passes', grade.habitPass, true);
    h.eq('only the P&L bar stands in the way', grade.bars.realized.met, false);
    h.eq('so the verdict is fail — by the floor, not the grade', grade.passed, false);
  }

  // ---- dust opens do not count toward the grade minimum (Audit52 P0-2) ----------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    // Ten perfectly disciplined rounds — at one cent each. Habits
    // immaculate, sizes dust: the audit laundered a pass exactly
    // this way, dust first to complete the window.
    for (let i = 0; i < 10; i++) {
      const id = `dust${i}`;
      calmCoin(world, id);
      await world.desk.openTrade(addr, { coinId: id, sizeUsd: 0.01, targetPct: 0.2, stopPct: 0.05 });
      world.advance(HOUR);
      world.market.setPrice(id, 125);
      const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === id);
      await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
      world.advance(HOUR);
    }
    const grade = await world.internship.finalize(addr);
    h.eq('dust opens complete windows but the grade does not count', grade.graded, false);
    h.eq('the real-open count is zero', grade.bigOpens, 0);
    h.check('the reason names the $10 line', grade.reasons.some((r) => /opens of \$10\+/.test(r)));
    h.eq('verdict: fail', grade.passed, false);
  }
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 9; i++) await disciplinedRound(world, addr, `mix${i}`);
    // The tenth "open" is dust — it cannot complete the sample.
    calmCoin(world, 'mixdust');
    await world.desk.openTrade(addr, { coinId: 'mixdust', sizeUsd: 0.01, targetPct: 0.2, stopPct: 0.05 });
    const grade = await world.internship.finalize(addr);
    h.eq('9 real opens + dust still does not count', grade.graded, false);
    h.eq('the real-open count is 9', grade.bigOpens, 9);
  }

  // ---- open losers are graded at the mark (Audit52 P1-2) --------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 10; i++) {
      const id = `held${i}`;
      calmCoin(world, id);
      await world.desk.openTrade(addr, { coinId: id, sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
      world.advance(HOUR);
    }
    // Every position crashes to −80% and is HELD — never closed.
    for (let i = 0; i < 10; i++) world.market.setPrice(`held${i}`, 20);
    await world.desk.observeOwnPositions(addr); // the desk sees the crash (marks + breach events)
    const grade = await world.internship.finalize(addr);
    h.eq('all ten positions were marked at finalize', grade.virtualCloses, 10);
    h.check('a held loser no longer grades 100', grade.total < 100);
    h.check('the mark carries the plan-ignored finding', grade.windows[0].findings.some((f) => f.id === 'plan-ignored-stop'));
    h.eq('virtual closes count toward no COUNT bar: closes stay 0', grade.bars.closes.actual, 0);
    // Audit54 P0 superseded the rest of the old pin: the
    // realized bar now reads the marks — ten positions held
    // at −80% of $200 are −$1,600 of the bar's number.
    h.eq('but the realized bar reads the marks (Audit54)', grade.bars.realized.actual, -1600);
    h.eq('of which none was banked', grade.bars.realized.closedActual, 0);
    h.eq('and all of it is mark', grade.bars.realized.markedActual, -1600);
    h.eq('so the realized bar fails on the holds alone', grade.bars.realized.met, false);
    const acct = world.store.accountFor(addr);
    h.eq('no close records were written by the mark', acct.trades.filter((t) => t.type === 'close').length, 0);
    h.eq('the positions themselves are untouched by grading', acct.positions.length, 10);
  }

  // ---- closes are never gated, not even by status (Audit52 P1-3) -------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'left');
    await world.desk.openTrade(addr, { coinId: 'left', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    const grade = await world.internship.finalize(addr); // fails (sample too small) → status 'ta'
    h.eq('the attempt failed as expected', grade.passed, false);
    h.eq('status is ta', world.store.accountFor(addr).status, 'ta');
    const pos = world.store.accountFor(addr).positions[0];
    const rec = await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    h.eq('a TA-routed intern can still close the leftover position', rec.type, 'close');
    h.eq('the position is gone', world.store.accountFor(addr).positions.length, 0);
  }
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    for (let i = 0; i < 10; i++) await disciplinedRound(world, addr, `pass${i}`);
    calmCoin(world, 'spare');
    await world.desk.openTrade(addr, { coinId: 'spare', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    const grade = await world.internship.finalize(addr);
    h.eq('the attempt passed', grade.passed, true);
    const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === 'spare');
    const rec = await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    h.eq('a WuRkFoRsE member can still close the leftover position', rec.type, 'close');
  }

  // ---- the attempts ledger + the Academy lock (Audit52 P1-4 + P0-1) -------------------------
  {
    const { createStore } = require('../lib/store');
    const { createDesk } = require('../lib/desk');
    const { createInternship, MAX_ATTEMPTS_PER_CYCLE } = require('../lib/internship');
    const { createSeasonGate, CYCLE_LENGTH_MS } = require('../lib/season');
    const { createFixtureProvider } = require('../lib/marketdata');
    let t = 1_700_000_000_000;
    const now = () => t;
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    const season = createSeasonGate({ now, opensAt: 1_700_000_000_000, operators: new Set() });
    const desk = createDesk({ store, market, now, season });
    const internship = createInternship({ store, desk, now, season });
    const addr = makeWallet().address;
    store.accountFor(addr);

    // An empty attempt finalizes as a fail — the fastest honest fail.
    await internship.finalize(addr);
    let acct = store.accountFor(addr);
    h.eq('the ledger records the first finalize', acct.attempts.length, 1);
    h.eq('the entry names the attempt', acct.attempts[0].attempt, 1);
    h.eq('the entry names the cycle', acct.attempts[0].cycle, 0);
    h.eq('the entry names the verdict', acct.attempts[0].passed, false);
    h.eq('the entry names the route', acct.attempts[0].route, 'TrAdAhOLiCs AnOnNoMuS');

    internship.reenroll(addr);
    await internship.finalize(addr);
    acct = store.accountFor(addr);
    h.eq('the second finalize appends, never overwrites', acct.attempts.length, 2);
    h.eq('the head grade is the latest attempt', acct.grade.attempt, 2);
    h.eq('the ledger still holds the first', acct.attempts[0].attempt, 1);

    internship.reenroll(addr);
    await internship.finalize(addr);
    h.eq('three attempts is the cycle allowance', MAX_ATTEMPTS_PER_CYCLE, 3);
    await h.throws('the third fail locks the re-sit (TA_LOCKED)',
      () => internship.reenroll(addr), 'TA_LOCKED');
    acct = store.accountFor(addr);
    h.eq('the locked account stays in TA', acct.status, 'ta');
    h.eq('the locked account stays on attempt 3', acct.attempt, 3);
    h.eq('the lock wipes nothing', acct.attempts.length, 3);

    t += CYCLE_LENGTH_MS;
    const acct2 = internship.reenroll(addr);
    h.eq('the next cycle reopens the re-sit', acct2.attempt, 4);
    h.eq('and returns the intern to the desk', acct2.status, 'intern');
  }

  // ---- finalize is season-gated (Audit52 P1-16) ------------------------------------------------
  {
    const { createStore } = require('../lib/store');
    const { createDesk } = require('../lib/desk');
    const { createInternship } = require('../lib/internship');
    const { createSeasonGate } = require('../lib/season');
    const { createFixtureProvider } = require('../lib/marketdata');
    const t = 1_700_000_000_000;
    const now = () => t;
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    // The cycle opens a week AFTER "now": this world is pre-season.
    const season = createSeasonGate({ now, opensAt: t + 7 * 24 * 60 * 60 * 1000, operators: new Set() });
    const desk = createDesk({ store, market, now, season });
    const internship = createInternship({ store, desk, now, season });
    const addr = makeWallet().address;
    store.accountFor(addr);
    await h.throws('an attempt cannot be spent in pre-season',
      () => internship.finalize(addr), 'PRESEASON');
    h.eq('the refused finalize writes no ledger entry', store.accountFor(addr).attempts.length, 0);
    h.eq('and the attempt is untouched', store.accountFor(addr).status, 'intern');

    const opSeason = createSeasonGate({ now, opensAt: t + 7 * 24 * 60 * 60 * 1000, operators: new Set([addr]) });
    const opInternship = createInternship({ store, desk, now, season: opSeason });
    const g = await opInternship.finalize(addr);
    h.eq('an operator may finalize pre-season (the exemption is the season\'s own)', g.attempt, 1);
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
