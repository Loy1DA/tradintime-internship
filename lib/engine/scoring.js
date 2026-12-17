'use strict';
/**
 * Scoring — from findings to the five input scores.
 *
 * WINDOWS (design decision, flagged in the README): the ruled
 * "best-of-first-three window" is implemented as consecutive,
 * non-overlapping windows of WINDOW_OPENS opens over the attempt's
 * trade history. A window owns its opens plus every close at or after
 * its first open and before the next window's first open (the window
 * slice rule), so each window's score is self-contained. The end grade
 * reads the BEST of the first three complete windows.
 *
 * Each input starts at 20 and loses the points of its findings inside
 * the window (per-trade findings stored on the records, plus the
 * aggregate patterns computed over the window's entries, each pattern
 * at most once). Floored at 0, never negative. P&L is not in here —
 * it is displayed, never scored.
 */
const { patternFindings } = require('./patterns');

const WINDOW_OPENS = 10;   // = the ruled minimum sample for a grade to count
const INPUT_MAX = 20;
const INPUT_NAMES = {
  1: 'Sizing vs. plan',
  2: 'FOMO entries',
  3: 'Panic exits',
  4: 'Revenge trading',
  5: 'Profit-taking',
};

/** Partition an attempt's trades into windows of WINDOW_OPENS opens. */
function windowsOf(trades) {
  const opens = trades.filter((t) => t.type === 'open');
  const windows = [];
  for (let i = 0; i + WINDOW_OPENS <= opens.length; i += WINDOW_OPENS) {
    const slice = opens.slice(i, i + WINDOW_OPENS);
    const start = slice[0].ts;
    const next = opens[i + WINDOW_OPENS];
    const end = next ? next.ts : Infinity;
    const openSet = new Set(slice);
    const entries = trades.filter((t) =>
      t.ts >= start && t.ts < end && (t.type === 'close' || openSet.has(t)));
    windows.push({ index: windows.length, opens: slice, entries, complete: true });
  }
  return windows;
}

/** Score one window: { inputs: {1..5}, total, findings: [...] }. */
function scoreWindow(window) {
  const findings = [];
  for (const e of window.entries) for (const f of e.findings || []) findings.push({ ...f, tradeId: e.id, ts: e.ts });
  // Patterns read REAL records only: a virtual close (grade.js'
  // finalize mark for a still-open position, Audit52 P1-2)
  // contributes its own findings above, but its mark was not
  // knowable when the window's later trades happened, so it
  // must not seed the pattern pass (tilt runs, win/loss chains).
  for (const f of patternFindings(window.entries.filter((e) => !e.virtual))) findings.push({ ...f, tradeId: null, ts: null });

  const inputs = {};
  let total = 0;
  for (let i = 1; i <= 5; i++) {
    const mine = findings.filter((f) => f.input === i);
    const deducted = mine.reduce((s, f) => s + (f.points || 0), 0);
    inputs[i] = { name: INPUT_NAMES[i], score: Math.max(0, Math.round((INPUT_MAX - deducted) * 10) / 10), deducted: Math.round(deducted * 10) / 10, findings: mine };
    total += inputs[i].score;
  }
  return { index: window.index, opens: window.opens.length, inputs, total: Math.round(total * 10) / 10, findings };
}

module.exports = { windowsOf, scoreWindow, WINDOW_OPENS, INPUT_MAX, INPUT_NAMES };
