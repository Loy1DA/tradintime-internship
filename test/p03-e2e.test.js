'use strict';
/**
 * P0-3 end-to-end — the Dec 21 gate rehearsal, in-suite: on a
 * compressed clock, a player enters a cycle (seat + division),
 * trades a full book, finalizes with a real end grade, and the
 * next cycle's entry promotes them — with the board, the
 * Academy, and the shadow track all reading the same verdict.
 * (The proof/sign-in flow is covered by its own suites; this
 * rehearsal is the league machinery's.)
 */
const { createHarness } = require('./harness');
const { makeWallet, calmCoin } = require('./util');
const { createSeasonGate } = require('../lib/season');
const { createStore } = require('../lib/store');
const { createFixtureProvider } = require('../lib/marketdata');
const { createDesk } = require('../lib/desk');
const { createInternship } = require('../lib/internship');
const { createCycleSystem } = require('../lib/cycles');
const { createDivisions } = require('../lib/divisions');
const { createLeaderboard } = require('../lib/leaderboard');
const { createAcademy } = require('../lib/academy');

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const OPEN = Date.UTC(2026, 11, 21, 5, 0, 0); // Dec 21 2026, 00:00 ET

async function run() {
  const h = createHarness('p03-e2e');
  let t = OPEN;
  const now = () => t;
  const advance = (ms) => { t += ms; };
  const season = createSeasonGate({ now, opensAt: OPEN, cycleDays: 1, operators: new Set() });
  const store = createStore({ file: null, now });
  const market = createFixtureProvider({ now });
  const desk = createDesk({ store, market, now, season });
  const internship = createInternship({ store, desk, now, season });
  const cycles = createCycleSystem({ season, store, now, attemptsInCycle: (a, n) => internship.attemptsInCycle(a, n) });
  const divisions = createDivisions({ store, season, cycles, now });
  const leaderboard = createLeaderboard({ store, season, cycles, divisions });
  const academy = createAcademy({ store, now });
  const world = { market, store, desk, advance };

  const addr = makeWallet().address;
  store.accountFor(addr);

  h.eq('the compressed clock opens at cycle 1', cycles.current().number, 1);
  const entry = divisions.enterCycle(addr);
  h.eq('entry seats the player in the founding cohort', entry.seat.kind, 'founding');
  h.eq('a new player enters in Jeet', entry.division.name, 'Jeet');

  for (let i = 0; i < 11; i++) {
    const id = `coin${i}`;
    calmCoin(world, id);
    await desk.openTrade(addr, { coinId: id, sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    advance(HOUR);
    market.setPrice(id, 115);
    const pos = store.accountFor(addr).positions.find((p) => p.coinId === id);
    await desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    advance(HOUR);
  }

  const grade = await internship.finalize(addr);
  h.eq('the dry-run cycle produces a real end grade', grade.total, 100);
  h.eq('the grade passes', grade.passed, true);
  h.eq('the grade routes to the WuRkFoRsE', grade.route, 'WuRkFoRsE');
  h.eq('the ledger booked the attempt under this clock\u2019s run key',
    store.getAccount(addr).attempts[0].run, season.runKey());
  h.eq('the ledger booked the attempt to the finalize cycle (N3 standing rule)',
    store.getAccount(addr).attempts[0].cycle, 0);

  const board = leaderboard.board(0);
  h.eq('the board stands the player on top', board.standings[0].bestTotal, 100);
  const plan = academy.plan(addr);
  h.eq('the Academy diagnosis reads the verdict', plan.diagnosis.graded, true);
  const nb = internship.notebook(addr);
  h.eq('the shadow record reads the graded window', nb.shadow.phase, 'graded');

  advance(DAY);
  h.eq('the boundary opens cycle 2', cycles.current().number, 2);
  const entry2 = divisions.syncDivision(addr);
  h.eq('cycle-2 entry promotes off the grade', entry2.name, 'Whale');
  h.eq('the promotion is recorded', entry2.movement, 'promoted');

  return h.done();
}

module.exports = { run };
if (require.main === module) run().then(({ failed }) => process.exit(failed ? 1 : 0));
