'use strict';
/**
 * Cycles as a system (P0-3, stage 1 — 2026-12-18).
 *
 * lib/season.js is the CLOCK: which cycle a moment falls in,
 * counted in ET-midnight boundaries from the Cycle 1 open, and
 * the pre-season gate that reads it. This module is the SYSTEM
 * built on that clock: the cycle calendar (windows, seasons of
 * thirteen cycles), each cycle's state as the league lives it
 * (preseason → open → the per-player run of attempts inside it),
 * and where a given account stands in the current cycle —
 * attempts spent, Academy lock, seat.
 *
 * Two clocks, one system: everything here reads the season
 * gate's own math, so the production ET clock and the dry
 * run's compressed clock (SEASON_CYCLE_DAYS + the isolated
 * .dryrun.json state file, Audit54) run the identical system
 * on different calendars. A cycle is only ever identified
 * together with its clock's run key — a dry-run cycle 0 is not
 * Cycle 1, here or anywhere else in the league.
 *
 * What a cycle does NOT do: force a verdict. An attempt still
 * open when its cycle ends stays open; the player finalizes
 * it when they finalize it, and the attempts ledger books it
 * under the standing booking rule (lib/rulings.js, N3 —
 * currently the finalize cycle). The boundary is reported,
 * never enforced on the player's book — closes are never
 * gated, and neither is the verdict.
 */
const { CYCLE_DAYS } = require('./season');
const { RULINGS } = require('./rulings');

// Canon (site HaNbOoK): thirteen cycles make a season.
const CYCLES_PER_SEASON = 13;

// The founding cohort's scarcity (Eric's ruling, 2026-12-13):
// the grade places everybody; the CAP is the scarcity —
// 1,000 founding seats in Cycle 1. Past the cap a player is
// waitlisted for the founding cohort, never excluded from
// the league.
const FOUNDING_SEATS = 1000;

function createCycleSystem({ season, store, now = () => Date.now(), attemptsInCycle = null }) {
  if (!season) throw new Error('createCycleSystem: a season clock is required');

  /** The window of cycle n (0-based) under this clock. */
  function cycleWindow(n) {
    const startsAt = season.cycleStartUtc(n);
    const endsAt = season.cycleStartUtc(n + 1);
    return {
      index: n,
      number: n + 1, // players count cycles from 1
      season: Math.floor(n / CYCLES_PER_SEASON) + 1,
      cycleInSeason: (n % CYCLES_PER_SEASON) + 1,
      startsAt: new Date(startsAt).toISOString(),
      endsAt: new Date(endsAt).toISOString(),
      startsAtMs: startsAt,
      endsAtMs: endsAt,
      run: season.runKey(),
    };
  }

  /** The cycle the clock is in right now, with its phase. */
  function current() {
    const w = cycleWindow(season.cycleIndex());
    const t = now();
    return {
      ...w,
      phase: t < season.opensAt ? 'preseason' : 'open',
      canonRun: season.isCanonRun(),
      cycleDays: season.cycleDays,
      opensAt: new Date(season.opensAt).toISOString(),
    };
  }

  /** The next `count` cycle windows starting from the current one. */
  function calendar(count = 3) {
    const start = season.cycleIndex();
    const out = [];
    for (let i = 0; i < count; i++) {
      const w = cycleWindow(start + i);
      delete w.startsAtMs; delete w.endsAtMs;
      out.push(w);
    }
    return out;
  }

  /**
   * Finalized attempts an account has spent in cycle n under
   * THIS clock. Delegates to the internship's ledger read when
   * wired (one implementation of the run-key rule, Audit54);
   * the fallback applies the same rule to the raw ledger.
   */
  function attemptsSpent(account, n) {
    if (attemptsInCycle) return attemptsInCycle(account, n);
    const run = season.runKey();
    const canon = season.isCanonRun();
    return (account.attempts || []).filter((a) => {
      if (a.cycle !== n) return false;
      if (a.run != null) return a.run === run;
      return canon;
    }).length;
  }

  /**
   * Where one account stands in the current cycle: attempts
   * spent of the cycle's allowance, whether the Academy lock
   * holds them (P0-1's standing rule, lib/rulings.js — the
   * lock bites after the third finalized fail), their seat,
   * and whether their live attempt straddles the last boundary
   * (started in an earlier cycle, still open — reported, per
   * the header, never enforced).
   */
  function standingFor(account) {
    const cur = current();
    const spent = attemptsSpent(account, cur.index);
    const { MAX_ATTEMPTS_PER_CYCLE } = require('./internship');
    const locked = spent >= MAX_ATTEMPTS_PER_CYCLE && account.status === 'ta';
    const attemptCycle = account.attemptStartedAt != null
      ? cycleIndexAt(account.attemptStartedAt)
      : cur.index;
    return {
      cycle: cur.index,
      cycleNumber: cur.number,
      season: cur.season,
      phase: cur.phase,
      attemptsSpent: spent,
      attemptsAllowance: MAX_ATTEMPTS_PER_CYCLE,
      academyLocked: locked,
      academyStepMode: RULINGS.academyStepMode,
      seat: account.seat || null,
      liveAttempt: account.status === 'intern'
        ? { attempt: account.attempt, startedCycle: attemptCycle, straddles: attemptCycle < cur.index }
        : null,
    };
  }

  /** Which cycle an instant fell in under this clock (0 before the open). */
  function cycleIndexAt(ms) {
    if (ms < season.opensAt) return 0;
    let n = Math.floor((ms - season.cycleStartUtc(0)) / (season.cycleDays * 24 * 60 * 60 * 1000));
    if (n < 0) n = 0;
    while (season.cycleStartUtc(n + 1) <= ms) n++;
    while (n > 0 && season.cycleStartUtc(n) > ms) n--;
    return n;
  }

  /**
   * Accounts whose live attempt started in an earlier cycle
   * and is still open at this boundary — the straddle list
   * (N3's population). A report for the desk, not an action:
   * nothing here finalizes, wipes, or moves anyone.
   */
  function straddlingAccounts() {
    const cur = season.cycleIndex();
    if (cur === 0) return [];
    return store.allAccounts()
      .filter((a) => a.status === 'intern' && a.attemptStartedAt != null && cycleIndexAt(a.attemptStartedAt) < cur)
      .map((a) => ({ address: a.address, attempt: a.attempt, startedCycle: cycleIndexAt(a.attemptStartedAt) }));
  }

  /**
   * Claim this account's founding seat (Cycle 1, canon clock
   * only — a dry run's seats are rehearsals and never claimed
   * against the real cohort). Seats are numbered in claim
   * order; past the cap the claim records a waitlist position
   * instead. Idempotent: a claimed seat is returned as-is.
   * Nobody is excluded either way — the seat is the founding
   * cohort's scarcity, not the league's door.
   */
  function claimSeat(address) {
    const account = store.accountFor(address);
    if (account.seat) return account.seat;
    const claimed = store.allAccounts().filter((a) => a.seat && a.seat.run === season.runKey());
    const seat = claimed.length < FOUNDING_SEATS
      ? { kind: 'founding', number: claimed.length + 1, cycle: 0, run: season.runKey(), claimedAt: new Date(now()).toISOString() }
      : { kind: 'waitlist', number: claimed.length - FOUNDING_SEATS + 1, cycle: 0, run: season.runKey(), claimedAt: new Date(now()).toISOString() };
    account.seat = seat;
    store.saveAccount();
    return seat;
  }

  return { current, cycleWindow, calendar, standingFor, straddlingAccounts, claimSeat, cycleIndexAt, attemptsSpent };
}

module.exports = { createCycleSystem, CYCLES_PER_SEASON, FOUNDING_SEATS };
