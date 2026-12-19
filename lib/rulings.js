'use strict';
/**
 * Eric's OPEN RULINGS, as configuration points (P0-3 build,
 * 2026-12-18).
 *
 * Three questions in the league's design are Eric's to settle
 * and are still open. The build does not get to answer them —
 * but the code paths they govern have to exist, so each one
 * lives here as ONE clearly-named constant, set to the CURRENT
 * LIVE behavior, with the alternatives named in its comment.
 * When Eric rules, the change is one line here plus whatever
 * branch the ruling selects; nothing else in the codebase
 * hard-codes an answer to any of the three.
 *
 *   P0-1  — the Academy step. Today: the Academy lock bites
 *           only after the THIRD finalized fail in a cycle
 *           (three sits is the cycle's allowance; the lock is
 *           what the third fail seats you in). The alternative
 *           Eric is weighing: a required Academy step between
 *           EVERY attempt, pass of the walkthrough gating the
 *           re-sit from the first fail on.
 *   P1-10 — "best of the first three." Today: the end grade
 *           reads the BEST of the first three complete
 *           10-open windows of the attempt (lib/engine/
 *           scoring.js — consecutive, non-overlapping). The
 *           alternatives weighed in the audits: windows of
 *           $10+ opens only as the unit, or an average of the
 *           first three instead of the best.
 *   N3    — which cycle owns a straddling attempt. Today: an
 *           attempt is booked to the cycle in which it is
 *           FINALIZED (the attempts ledger stamps the finalize
 *           cycle — Audit54's run-key work preserved). The
 *           alternative: booking to the cycle in which the
 *           attempt STARTED, with its Academy lock following
 *           the start cycle.
 */

const RULINGS = {
  // P0-1: 'after-third-fail' (current live) | 'between-attempts' (unruled)
  academyStepMode: 'after-third-fail',
  // P1-10: 'best-of-first-three-windows' (current live) |
  //        'big-opens-windows' | 'average-of-first-three' (both unruled)
  bestWindowRule: 'best-of-first-three-windows',
  // N3: 'finalize' (current live) | 'start' (unruled)
  attemptCycleBooking: 'finalize',
};

module.exports = { RULINGS };
