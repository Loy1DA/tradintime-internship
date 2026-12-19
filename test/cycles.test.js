'use strict';
/**
 * P0-3 stage 1 — cycles as a system (lib/cycles.js) over the
 * season clock (lib/season.js), and the open-rulings config
 * points (lib/rulings.js). The system must run identically on
 * the production ET clock and the dry run's compressed clock,
 * and a dry-run cycle must never be a production cycle.
 */
const { createHarness } = require('./harness');
const { createSeasonGate, CYCLE_1_OPENS_AT } = require('../lib/season');
const { createStore } = require('../lib/store');
const { createCycleSystem, CYCLES_PER_SEASON, FOUNDING_SEATS } = require('../lib/cycles');
const { RULINGS } = require('../lib/rulings');

const DAY = 24 * 60 * 60 * 1000;

function world({ opensAt, cycleDays, start }) {
  let t = start;
  const now = () => t;
  const season = createSeasonGate({ now, opensAt, cycleDays, operators: new Set() });
  const store = createStore({ file: null, now });
  const cycles = createCycleSystem({ season, store, now });
  return { now, season, store, cycles, advance: (ms) => { t += ms; }, get t() { return t; } };
}

async function run() {
  const h = createHarness('cycles');

  // ---- The rulings config points carry the CURRENT live behavior --------------
  h.eq('P0-1 default: academy step after the third fail', RULINGS.academyStepMode, 'after-third-fail');
  h.eq('P1-10 default: best of the first three windows', RULINGS.bestWindowRule, 'best-of-first-three-windows');
  h.eq('N3 default: attempts book to the finalize cycle', RULINGS.attemptCycleBooking, 'finalize');

  // ---- Canon clock: Cycle 1 opens Jan 4 2027, 28-day ET cycles ----------------
  {
    const w = world({ opensAt: CYCLE_1_OPENS_AT, cycleDays: 28, start: CYCLE_1_OPENS_AT - DAY });
    let cur = w.cycles.current();
    h.eq('before the open the phase is preseason', cur.phase, 'preseason');
    h.eq('before the open the cycle clamps to Cycle 1', cur.number, 1);
    w.advance(DAY); // the open instant
    cur = w.cycles.current();
    h.eq('at the open the phase is open', cur.phase, 'open');
    h.eq('Cycle 1 is cycle number 1', cur.number, 1);
    h.eq('Cycle 1 sits in season 1', cur.season, 1);
    h.eq('Cycle 1 window starts at the open', cur.startsAt, new Date(CYCLE_1_OPENS_AT).toISOString());
    w.advance(28 * DAY);
    cur = w.cycles.current();
    h.eq('28 ET days later the clock is in Cycle 2', cur.number, 2);
    const cal = w.cycles.calendar(3);
    h.eq('the calendar lists consecutive cycles', cal.map((c) => c.number).join(','), '2,3,4');
    h.eq('thirteen cycles make a season', CYCLES_PER_SEASON, 13);
    h.eq('cycle 14 opens season 2', w.cycles.cycleWindow(13).season, 2);
    h.eq('cycle windows carry the clock run key', cur.run, w.season.runKey());
  }

  // ---- Compressed (dry-run) clock: same system, different calendar ------------
  {
    const opens = Date.UTC(2026, 11, 21, 5, 0, 0); // Dec 21 2026, 00:00 ET
    const w = world({ opensAt: opens, cycleDays: 1, start: opens });
    h.eq('a 1-day clock opens in its cycle 1', w.cycles.current().number, 1);
    w.advance(DAY);
    h.eq('a day later the compressed clock is in cycle 2', w.cycles.current().number, 2);
    w.advance(2 * DAY);
    h.eq('three days in, cycle 4', w.cycles.current().number, 4);
    h.check('the compressed clock is not the canon run', !w.cycles.current().canonRun);
    h.check('the compressed run key differs from canon', w.season.runKey() !== `${CYCLE_1_OPENS_AT}:28`);
  }

  // ---- Standing: attempts spent, the Academy lock, the straddle report --------
  {
    const opens = Date.UTC(2026, 11, 21, 5, 0, 0);
    const w = world({ opensAt: opens, cycleDays: 1, start: opens });
    const acct = w.store.accountFor('player1');
    let st = w.cycles.standingFor(acct);
    h.eq('a fresh account has spent no attempts', st.attemptsSpent, 0);
    h.eq('a fresh account is not Academy-locked', st.academyLocked, false);
    // Three finalized fails under THIS clock's key lock the account (P0-1 standing rule).
    for (let i = 0; i < 3; i++) {
      w.store.recordAttempt('player1', { attempt: i + 1, cycle: 0, run: w.season.runKey(), gradedAt: new Date(w.t).toISOString(), passed: false, total: 40, route: 'TrAdAhOLiCs AnOnNoMuS' });
    }
    acct.status = 'ta';
    st = w.cycles.standingFor(w.store.getAccount('player1'));
    h.eq('three finalized attempts are spent', st.attemptsSpent, 3);
    h.eq('the third fail seats the Academy lock', st.academyLocked, true);
    // A dry-run ledger entry under ANOTHER clock's key never counts here.
    const w2 = world({ opensAt: CYCLE_1_OPENS_AT, cycleDays: 28, start: CYCLE_1_OPENS_AT });
    const acct2 = w2.store.accountFor('player1');
    acct2.attempts = acct.attempts.map((a) => ({ ...a }));
    h.eq('dry-run attempts never count on the canon clock', w2.cycles.standingFor(acct2).attemptsSpent, 0);
    // Straddle: an attempt opened last cycle, still open at this one.
    const acct3 = w.store.accountFor('straddler');
    acct3.attemptStartedAt = opens; // cycle 0
    w.advance(DAY); // cycle 1
    const strad = w.cycles.straddlingAccounts();
    h.check('an open attempt from last cycle is reported as straddling', strad.some((s) => s.address === 'straddler' && s.startedCycle === 0));
    h.eq('the straddle report mutates nothing', w.store.getAccount('straddler').status, 'intern');
  }

  // ---- Founding seats: the cap is the scarcity, nobody is excluded ------------
  {
    const w = world({ opensAt: CYCLE_1_OPENS_AT, cycleDays: 28, start: CYCLE_1_OPENS_AT });
    const s1 = w.cycles.claimSeat('first');
    h.eq('the first claim is founding seat 1', `${s1.kind}:${s1.number}`, 'founding:1');
    const again = w.cycles.claimSeat('first');
    h.eq('a seat claim is idempotent', again.number, 1);
    h.eq('the founding cap is 1,000', FOUNDING_SEATS, 1000);
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run().then(({ failed }) => process.exit(failed ? 1 : 0));
