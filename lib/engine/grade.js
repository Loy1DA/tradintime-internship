'use strict';
/**
 * The end grade — the verdict moment (ruled 2026-11-27, Q1 2026-11-30,
 * judging spec adopted 2026-12-07).
 *
 * TWO gates, both must be met to pass into the WuRkFoRsE:
 *
 *   1. The mechanical bars (the objective floor, from the design note):
 *        realized P&L ≥ +$100 · at least 10 trades of $10 or more ·
 *        at least 5 closes in the attempt.
 *      The P&L bar is a GATE, not a score — the judging law (P&L is
 *      displayed, never scored) is untouched: no input point anywhere
 *      is computed from profit.
 *
 *   2. The habit grade over the best of the first three windows:
 *        total ≥ 60 of 100 · no single input at zero ·
 *        the grade only counts at 10+ opens (one complete window).
 *
 * Routing: pass → WuRkFoRsE. Fail → TrAdAhOLiCs AnOnNoMuS and a re-sit
 * next attempt. The grade object carries its full evidence: every
 * window's scores, the bars with their actuals, and the reasons list —
 * a verdict that shows its work.
 */
const { windowsOf, scoreWindow, WINDOW_OPENS } = require('./scoring');
const { attemptTrades } = require('./detectors');

const PASS_TOTAL = 60;
const BARS = { minRealized: 100, minBigTrades: 10, bigTradeUsd: 10, minCloses: 5 };

function mechanicalBars(account, trades) {
  const opens = trades.filter((t) => t.type === 'open');
  const closes = trades.filter((t) => t.type === 'close');
  const bigTrades = opens.filter((t) => t.sizeUsd >= BARS.bigTradeUsd).length;
  const realized = closes.reduce((s, t) => s + (t.pnl || 0), 0);
  const bars = {
    realized: { actual: Math.round(realized * 100) / 100, need: BARS.minRealized, met: realized >= BARS.minRealized },
    bigTrades: { actual: bigTrades, need: BARS.minBigTrades, met: bigTrades >= BARS.minBigTrades },
    closes: { actual: closes.length, need: BARS.minCloses, met: closes.length >= BARS.minCloses },
  };
  bars.met = bars.realized.met && bars.bigTrades.met && bars.closes.met;
  return bars;
}

/** Confidence grows with the sample (spec: 3 trades is an impression, 50 a measurement). */
function confidenceFor(opens) {
  if (opens >= 50) return 'measurement';
  if (opens >= 20) return 'solid';
  if (opens >= WINDOW_OPENS) return 'early';
  return 'impression';
}

/**
 * Compute the end grade for the account's current attempt.
 * Pure read — persisting and routing are the caller's job.
 */
function computeGrade(account) {
  const trades = attemptTrades(account);
  const opens = trades.filter((t) => t.type === 'open').length;
  const bars = mechanicalBars(account, trades);
  const windows = windowsOf(trades).slice(0, 3).map(scoreWindow);
  const graded = windows.length > 0 && opens >= WINDOW_OPENS;

  let best = null;
  for (const w of windows) if (!best || w.total > best.total) best = w;

  const reasons = [];
  let habitPass = false;
  if (!graded) {
    reasons.push(`Grade does not count yet: ${opens} opens, needs ${WINDOW_OPENS}+.`);
  } else {
    const zeroInputs = [1, 2, 3, 4, 5].filter((i) => best.inputs[i].score <= 0);
    if (best.total < PASS_TOTAL) reasons.push(`Habit total ${best.total} is below the pass line of ${PASS_TOTAL}.`);
    if (zeroInputs.length) reasons.push(`Input${zeroInputs.length > 1 ? 's' : ''} at zero: ${zeroInputs.map((i) => best.inputs[i].name).join(', ')} — no single input may be zero.`);
    habitPass = best.total >= PASS_TOTAL && zeroInputs.length === 0;
    if (habitPass) reasons.push(`Habit grade ${best.total}/100 on window ${best.index + 1} (best of the first ${windows.length}).`);
  }
  if (!bars.met) {
    const unmet = [];
    if (!bars.realized.met) unmet.push(`realized P&L $${bars.realized.actual} of +$${BARS.minRealized}`);
    if (!bars.bigTrades.met) unmet.push(`${bars.bigTrades.actual} of ${BARS.minBigTrades} trades ≥ $${BARS.bigTradeUsd}`);
    if (!bars.closes.met) unmet.push(`${bars.closes.actual} of ${BARS.minCloses} closes`);
    reasons.push(`Mechanical bars unmet: ${unmet.join('; ')}.`);
  }

  const passed = Boolean(graded && habitPass && bars.met);
  return {
    attempt: account.attempt,
    gradedAt: null, // stamped by finalize
    opens,
    graded,
    confidence: confidenceFor(opens),
    bars,
    windows,
    bestWindow: best ? { index: best.index, total: best.total, inputs: Object.fromEntries([1, 2, 3, 4, 5].map((i) => [i, best.inputs[i].score])) } : null,
    total: best ? best.total : null,
    habitPass,
    passed,
    route: passed ? 'WuRkFoRsE' : 'TrAdAhOLiCs AnOnNoMuS',
    reasons,
  };
}

module.exports = { computeGrade, mechanicalBars, PASS_TOTAL, BARS, WINDOW_OPENS };
