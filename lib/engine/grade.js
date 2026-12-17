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
 *        the grade only counts at 10+ REAL opens — trades of
 *        $10 or more (Audit52 P0-2: dust opens of $0.01 used to
 *        complete the "window" and count toward the minimum,
 *        laundering a clean habit grade in front of reckless
 *        size; a dust open is not a trade for grading purposes).
 *
 * OPEN POSITIONS AT FINALIZE (Audit52 P1-2): a position still
 * open when the grade is computed is marked as a VIRTUAL CLOSE
 * at the desk's last observed price for it, and the mark is
 * scored — on plan fidelity — in the window that opened it.
 * Before this, a loser held open at −80% graded exactly like a
 * loser that never existed (100/100): unrealized losses were
 * never graded at all. The alternative the audit offered —
 * refusing finalize with positions open — was NOT taken:
 * canon says the verdict is always produced and closes are
 * never gated, and a refusal would strand the attempt instead
 * of grading it. A virtual close is a grading construct only:
 * it is never written to the trade log, moves no money, and
 * counts toward NO mechanical bar (the bars count real closes
 * and real realized P&L — a mark is neither).
 *
 * Routing: pass → WuRkFoRsE. Fail → TrAdAhOLiCs AnOnNoMuS and a re-sit
 * next attempt. The grade object carries its full evidence: every
 * window's scores, the bars with their actuals, and the reasons list —
 * a verdict that shows its work.
 */
const { windowsOf, scoreWindow, WINDOW_OPENS } = require('./scoring');
const { attemptTrades, closeFindings } = require('./detectors');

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
 * Virtual closes for positions still open at finalize (P1-2 —
 * see the header). Each is a close-shaped grading entry: priced
 * at the desk's last observed mark for the position (its entry
 * price when the desk never observed it again — no loss is
 * invented for a position nobody has seen move), timestamped
 * just after its own open so the window that opened it scores
 * it, and run through the same close detectors as a real exit,
 * minus the range-based read (the desk stores no finalize-time
 * range snapshot, so 'sold the bottom' is not judged on a mark).
 */
function virtualCloses(account, trades) {
  const lastTs = trades.reduce((m, t) => Math.max(m, t.ts || 0), 0);
  const out = [];
  for (const p of account.positions || []) {
    if (!(p.entryPrice > 0)) continue;
    const mark = p.lastPrice != null && p.lastPrice > 0 ? p.lastPrice : p.entryPrice;
    const pnlFrac = (mark - p.entryPrice) / p.entryPrice;
    const pnl = Math.round(pnlFrac * p.qty * p.entryPrice * 100) / 100;
    const { findings, planVerdict } = closeFindings({
      position: p, exitPrice: mark, snapshot: { range7d: null },
      pnl, pnlFrac, sellPct: 100, fullExit: true,
      now: Math.max(lastTs, p.openedAt || 0), trigger: null,
    });
    out.push({
      id: `vc_${p.id}`, attempt: account.attempt, ts: (p.openedAt || 0) + 1,
      type: 'close', coinId: p.coinId, symbol: p.symbol, name: p.name,
      virtual: true, fullExit: true, pnl, planVerdict, findings,
    });
  }
  return out;
}

/**
 * Compute the end grade for the account's current attempt.
 * Pure read — persisting and routing are the caller's job.
 */
function computeGrade(account) {
  const trades = attemptTrades(account);
  const opens = trades.filter((t) => t.type === 'open').length;
  // The minimum sample counts real trades only (P0-2): opens of
  // $10 or more — the same line the mechanical bars draw.
  const bigOpens = trades.filter((t) => t.type === 'open' && t.sizeUsd >= BARS.bigTradeUsd).length;
  const bars = mechanicalBars(account, trades);
  const marks = virtualCloses(account, trades);
  const windows = windowsOf([...trades, ...marks]).slice(0, 3).map(scoreWindow);
  const graded = windows.length > 0 && bigOpens >= WINDOW_OPENS;

  let best = null;
  for (const w of windows) if (!best || w.total > best.total) best = w;

  const reasons = [];
  let habitPass = false;
  if (!graded) {
    reasons.push(`Grade does not count yet: ${bigOpens} opens of $${BARS.bigTradeUsd}+, needs ${WINDOW_OPENS}+.`);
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
    bigOpens,
    virtualCloses: marks.length, // positions marked open at finalize (P1-2) — evidence, not records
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

module.exports = { computeGrade, mechanicalBars, virtualCloses, PASS_TOTAL, BARS, WINDOW_OPENS };
