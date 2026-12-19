'use strict';
/**
 * P0-3 stage 2 — divisions (lib/divisions.js). The grade
 * sorts, nobody is excluded: assignment is written at cycle
 * entry from the attempts ledger under the reading clock,
 * and recompute-at-entry is the promotion/relegation path.
 */
const { createHarness } = require('./harness');
const { createSeasonGate, CYCLE_1_OPENS_AT } = require('../lib/season');
const { createStore } = require('../lib/store');
const { createCycleSystem } = require('../lib/cycles');
const { createDivisions, DIVISION_NAMES } = require('../lib/divisions');

const DAY = 24 * 60 * 60 * 1000;

function world({ opensAt, cycleDays, start }) {
  let t = start;
  const now = () => t;
  const season = createSeasonGate({ now, opensAt, cycleDays, operators: new Set() });
  const store = createStore({ file: null, now });
  const cycles = createCycleSystem({ season, store, now });
  const divisions = createDivisions({ store, season, cycles, now });
  return { now, season, store, cycles, divisions, advance: (ms) => { t += ms; }, get t() { return t; } };
}

function grade(w, addr, { cycle = 0, total, passed }) {
  w.store.recordAttempt(addr, {
    attempt: 1, cycle, run: w.season.runKey(),
    gradedAt: new Date(w.t).toISOString(), passed, total,
    route: passed ? 'WuRkFoRsE' : 'TrAdAhOLiCs AnOnNoMuS',
  });
}

async function run() {
  const h = createHarness('divisions');
  h.eq('the four divisions are the site\u2019s own, best band first', DIVISION_NAMES.join('|'), 'Whale|Diamond Hands|Paper Hands|Jeet');

  const opens = Date.UTC(2026, 11, 21, 5, 0, 0); // a compressed clock: 1-day cycles
  const w = world({ opensAt: opens, cycleDays: 1, start: opens });

  // Nobody is excluded: no record at all still earns a division.
  h.eq('a player with no grade is placed, in Jeet', w.divisions.divisionFor(w.store.accountFor('rookie')).name, 'Jeet');
  // A fail sorts low, never out.
  grade(w, 'failer', { total: 41, passed: false });
  h.eq('a failed grade still places (Jeet)', w.divisions.divisionFor(w.store.getAccount('failer')).name, 'Jeet');
  // The bands by best grade.
  grade(w, 'passer', { total: 63, passed: true });
  h.eq('a pass at 63 seats Paper Hands', w.divisions.divisionFor(w.store.getAccount('passer')).name, 'Paper Hands');
  grade(w, 'strong', { total: 81, passed: true });
  h.eq('a pass at 81 seats Diamond Hands', w.divisions.divisionFor(w.store.getAccount('strong')).name, 'Diamond Hands');
  grade(w, 'whale', { total: 95, passed: true });
  h.eq('a pass at 95 seats Whale', w.divisions.divisionFor(w.store.getAccount('whale')).name, 'Whale');
  // A high total that FAILED the bars is not a pass — bands that require a pass refuse it.
  grade(w, 'barfail', { total: 97, passed: false });
  h.eq('97 without a pass does not seat Whale', w.divisions.divisionFor(w.store.getAccount('barfail')).name, 'Jeet');

  // Assignment is written at cycle entry, stable inside the cycle.
  const entry = w.divisions.enterCycle('strong');
  h.eq('entry writes the earned division', entry.division.name, 'Diamond Hands');
  h.eq('entry claims the seat with it', entry.seat.kind, 'founding');
  h.eq('the first entry movement is new', entry.division.movement, 'new');
  const again = w.divisions.syncDivision('strong');
  h.eq('re-sync inside the cycle is the same assignment', again.assignedAt, entry.division.assignedAt);
  h.eq('history holds one entry for the cycle', w.store.getAccount('strong').divisionHistory.length, 1);

  // A better grade mid-cycle counts at the NEXT cycle's entry — promotion.
  grade(w, 'strong', { cycle: 0, total: 93, passed: true });
  h.eq('mid-cycle, the written division has not moved', w.store.getAccount('strong').division.name, 'Diamond Hands');
  w.advance(DAY); // cycle 1
  const promoted = w.divisions.syncDivision('strong');
  h.eq('next cycle entry seats the better grade', promoted.name, 'Whale');
  h.eq('the move is recorded as a promotion', promoted.movement, 'promoted');
  h.eq('history keeps both cycles', w.store.getAccount('strong').divisionHistory.length, 2);

  // Run-key isolation: the same ledger read on the canon clock earns nothing there.
  const wc = world({ opensAt: CYCLE_1_OPENS_AT, cycleDays: 28, start: CYCLE_1_OPENS_AT });
  const acct = wc.store.accountFor('strong');
  acct.attempts = w.store.getAccount('strong').attempts.map((a) => ({ ...a }));
  h.eq('dry-run grades never sort the real league', wc.divisions.divisionFor(acct).name, 'Jeet');

  return h.done();
}

module.exports = { run };
if (require.main === module) run().then(({ failed }) => process.exit(failed ? 1 : 0));
