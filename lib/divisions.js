'use strict';
/**
 * Divisions (P0-3, stage 2 — 2026-12-18).
 *
 * The placement model is Eric's ticket (2026-12-13): every
 * graded wallet is placed, nobody is excluded for a bad
 * grade — the grade SORTS, it never gates. On this site the
 * grade that exists is the player's own league grade: the
 * end grade RemBo computes at finalize, kept forever in the
 * attempts ledger. A player's division is read off the BEST
 * finalized total they hold under the current clock:
 *
 *     Whale          best end grade ≥ 90
 *     Diamond Hands  best end grade ≥ 75
 *     Paper Hands    passed (≥ 60, bars met) — the WuRkFoRsE band
 *     Jeet           no pass yet — applicants and interns
 *
 * The four names are the site's own (HaNbOoK: Jeet, Paper
 * Hands, Diamond Hands, Whale). The two interior thresholds
 * (90 / 75) are the BUILD's simplest honest bands, named in
 * one place below — they are built, not ruled: if Eric sets
 * different lines, DIVISION_BANDS is the only edit.
 *
 * Assignment happens at CYCLE ENTRY: the first time a
 * player's standing is read in a new cycle (or they claim
 * their seat), their division is recomputed from the ledger
 * and written, with the movement since last cycle kept in an
 * append-only history. Recompute-at-entry IS the promotion /
 * relegation mechanism: a better grade last cycle seats you
 * higher this cycle; the history shows the move. A division
 * never changes mid-cycle — a grade finalized mid-cycle
 * counts at the NEXT cycle's entry, so standings inside a
 * cycle are stable enough to compete on.
 *
 * Run-key discipline (Audit54) applies exactly as it does to
 * attempts: only ledger entries written under THIS clock
 * sort a player on this clock (legacy keyless entries belong
 * to the canon clock). A dry run's grades never seat anyone
 * in the real league's divisions.
 */

// The bands, best-grade-first. `min` is the best finalized
// end-grade total the band requires; `passed` additionally
// requires the ledger entry to be a pass (bars + habit).
const DIVISION_BANDS = [
  { name: 'Whale', min: 90, passed: true },
  { name: 'Diamond Hands', min: 75, passed: true },
  { name: 'Paper Hands', min: 60, passed: true },
  { name: 'Jeet', min: 0, passed: false },
];
const DIVISION_NAMES = DIVISION_BANDS.map((b) => b.name);

function createDivisions({ store, season, cycles, now = () => Date.now() }) {
  if (!season || !cycles) throw new Error('createDivisions: season clock and cycle system are required');

  /** Ledger entries that belong to THIS clock (the Audit54 rule). */
  function ownEntries(account) {
    const run = season.runKey();
    const canon = season.isCanonRun();
    return (account.attempts || []).filter((a) => (a.run != null ? a.run === run : canon));
  }

  /** The player's standing evidence: best finalized total under this clock. */
  function standingEvidence(account) {
    const entries = ownEntries(account);
    let best = null;
    for (const e of entries) {
      if (typeof e.total !== 'number') continue;
      if (!best || e.total > best.total) best = e;
    }
    return {
      gradedAttempts: entries.length,
      bestTotal: best ? best.total : null,
      bestPassed: best ? Boolean(best.passed) : false,
    };
  }

  /** The division the player's record earns right now. Pure read. */
  function divisionFor(account) {
    const ev = standingEvidence(account);
    for (const band of DIVISION_BANDS) {
      if (band.passed && !ev.bestPassed) continue;
      if (ev.bestTotal != null && ev.bestTotal >= band.min) return { name: band.name, ...ev };
    }
    return { name: 'Jeet', ...ev };
  }

  /**
   * Assign at cycle entry: if the account's written division
   * is stale (different cycle or clock), recompute, write it,
   * and append the move to the division history. Idempotent
   * within a cycle. Returns the written assignment.
   */
  function syncDivision(address) {
    const account = store.accountFor(address);
    const cur = cycles.current();
    const existing = account.division;
    if (existing && existing.cycle === cur.index && existing.run === cur.run) return existing;
    const earned = divisionFor(account);
    const previous = existing ? existing.name : null;
    const assignment = {
      name: earned.name,
      cycle: cur.index,
      run: cur.run,
      assignedAt: new Date(now()).toISOString(),
      basis: { bestTotal: earned.bestTotal, bestPassed: earned.bestPassed, gradedAttempts: earned.gradedAttempts },
      movement: previous == null ? 'new' : previous === earned.name ? 'held' : (DIVISION_NAMES.indexOf(earned.name) < DIVISION_NAMES.indexOf(previous) ? 'promoted' : 'relegated'),
    };
    account.division = assignment;
    if (!Array.isArray(account.divisionHistory)) account.divisionHistory = [];
    account.divisionHistory.push({ ...assignment });
    store.saveAccount();
    return assignment;
  }

  /** Cycle entry, whole: the founding seat and the division, together. */
  function enterCycle(address) {
    const seat = cycles.claimSeat(address);
    const division = syncDivision(address);
    return { seat, division };
  }

  return { divisionFor, syncDivision, enterCycle, standingEvidence };
}

module.exports = { createDivisions, DIVISION_BANDS, DIVISION_NAMES };
