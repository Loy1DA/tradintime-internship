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
 * it is never written to the trade log and moves no money.
 * It counts toward the realized-P&L bar at its mark (Audit54
 * — see below) and toward no count bar.
 *
 * Audit53 corrected the mark three ways. It is judged with
 * the 7-day range the desk last saw for the position — batch
 * 1 graded it with no range at all, so the range findings
 * could never fire on a hold and holding a −50% loser scored
 * BETTER (91.5) than closing it (88): a hold must face the
 * same verdict logic as a close, and never beat it. A mark
 * the feed reported at zero is a zero — a rugged coin used
 * to fall back to its entry price and grade a flat 100. And
 * EVERY open position is covered, whenever it was opened:
 * a mark whose opening window sits outside the graded three
 * is scored in the last graded window (see computeGrade) —
 * a position opened on the 31st open and left at −95% used
 * to be filed into a window the grade never reads.
 *
 * Audit54 closed the last door the mark left open (new P0):
 * the HABIT grade read the mark, but the mechanical bars did
 * not — the realized-P&L bar counted real closes only, so a
 * huge loser held open at finalize never entered the one
 * number that could fail it. Grok's repro: eleven winners
 * (+$300 realized) and an $8,000 no-plan buy down 95%, HELD
 * through finalize, passed 100/100 — while closing the same
 * trade honestly failed on −$7,300 realized. The realized
 * bar now reads realized + unrealized-at-the-mark: a held
 * position is judged at its mark for the bar exactly as if
 * it had been closed there, so the hold fails the way the
 * close does. The mark still counts toward NO count bar (the
 * closes and big-trades bars count real trades — a mark is
 * not an exit the intern made), is still never written to
 * the trade log, and still moves no money. (This also closes
 * Audit54's N6: the late −95% position that was on record
 * but still scored a pass.)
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

function mechanicalBars(account, trades, marks = []) {
  const opens = trades.filter((t) => t.type === 'open');
  const closes = trades.filter((t) => t.type === 'close');
  const bigTrades = opens.filter((t) => t.sizeUsd >= BARS.bigTradeUsd).length;
  const closedRealized = closes.reduce((s, t) => s + (t.pnl || 0), 0);
  // The realized bar reads the whole book (Audit54 P0): what
  // the intern actually banked PLUS what the positions still
  // open at finalize are worth at their marks. A −95% hold
  // used to be invisible to this bar while the honest close
  // of the same trade failed it — the bar now judges the
  // hold at its mark, the same as if it had closed there.
  // The components ride along as evidence: the grade shows
  // how much of the number was banked and how much is mark.
  const markedPnl = marks.reduce((s, t) => s + (t.pnl || 0), 0);
  const realized = closedRealized + markedPnl;
  const bars = {
    realized: {
      actual: Math.round(realized * 100) / 100,
      closedActual: Math.round(closedRealized * 100) / 100,
      markedActual: Math.round(markedPnl * 100) / 100,
      need: BARS.minRealized, met: realized >= BARS.minRealized,
    },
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
 * invented for a position nobody has seen move; a zero the
 * feed REPORTED is a real mark, not an absence — Audit53),
 * timestamped just after its own open so the window that
 * opened it scores it, and run through the same close
 * detectors as a real exit, with the 7-day range the desk
 * last saw for the position — the same range a close at that
 * moment would have faced, so no close finding is
 * structurally unavailable to a hold.
 */
function virtualCloses(account, trades) {
  const lastTs = trades.reduce((m, t) => Math.max(m, t.ts || 0), 0);
  const out = [];
  for (const p of account.positions || []) {
    if (!(p.entryPrice > 0)) continue;
    const mark = p.lastPrice != null ? p.lastPrice : p.entryPrice;
    const pnlFrac = (mark - p.entryPrice) / p.entryPrice;
    const pnl = Math.round(pnlFrac * p.qty * p.entryPrice * 100) / 100;
    const { findings, planVerdict } = closeFindings({
      position: p, exitPrice: mark, snapshot: { range7d: p.lastRange7d || null },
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
  const marks = virtualCloses(account, trades);
  const bars = mechanicalBars(account, trades, marks);
  const rawWindows = windowsOf([...trades, ...marks]).slice(0, 3);
  // Every open position's mark must land in a graded window
  // (Audit53). windowsOf files a mark by its open's timestamp,
  // into the window that opened the position — but when that
  // window is beyond the graded three (or is only the
  // incomplete tail past the last full window), the mark is
  // filed nowhere the grade reads, and the position escapes
  // scoring entirely. Orphaned marks are scored in the LAST
  // graded window instead: the position was the intern's,
  // still open, still theirs at the verdict.
  if (rawWindows.length && marks.length) {
    const filed = new Set();
    for (const w of rawWindows) for (const e of w.entries) filed.add(e);
    const orphans = marks.filter((m) => !filed.has(m));
    if (orphans.length) rawWindows[rawWindows.length - 1].entries.push(...orphans);
  }
  const windows = rawWindows.map(scoreWindow);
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
