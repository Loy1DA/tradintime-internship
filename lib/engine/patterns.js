'use strict';
/**
 * Aggregate patterns — behavior visible only across a run of trades,
 * defined to the league's judging spec (same definitions, same
 * thresholds) and re-pointed at the league inputs:
 *
 *   disposition effect → Input 3 (exit discipline)
 *   tilt window        → Input 4 (compulsion)
 *   martingale         → Input 4
 *   pace break         → Input 4
 *
 * Each returns a finding-shaped object ({ id, input, points, text,
 * evidence }) or null, and fires at most once per scored window.
 */
const MIN = 60 * 1000;
const TILT_WINDOW_MS = 30 * MIN;
const TILT_MIN_OPENS = 3;
const PACE_MIN_OPENS = 8;
const PACE_WINDOW_MS = 30 * MIN;
const PACE_MIN_MEDIAN_GAP_MS = 30 * MIN;
const PACE_MIN_BURST = 4;

const fmtUsd = (n) => `$${Number(n).toFixed(2)}`;
const fmtHold = (ms) => {
  const m = ms / MIN;
  if (m < 60) return `${Math.max(1, Math.round(m))} min`;
  const h = m / 60;
  if (h < 48) return `${h.toFixed(1)} h`;
  return `${(h / 24).toFixed(1)} days`;
};

function dispositionFinding(entries) {
  const closes = entries.filter((e) => e.type === 'close' && typeof e.holdMs === 'number');
  const wins = closes.filter((e) => e.pnl > 0);
  const losses = closes.filter((e) => e.pnl < 0);
  if (wins.length < 2 || losses.length < 2) return null;
  const avgWin = wins.reduce((s, e) => s + e.holdMs, 0) / wins.length;
  const avgLoss = losses.reduce((s, e) => s + e.holdMs, 0) / losses.length;
  if (!(avgWin < avgLoss / 2)) return null;
  return {
    id: 'disposition-effect', input: 3, points: 4, severity: 1 - avgWin / avgLoss,
    text: `⚑ Pattern: disposition effect — you cut winners much faster than you let losers run: average win held ${fmtHold(avgWin)}, average loss held ${fmtHold(avgLoss)}.`,
    evidence: { avgWinHoldMs: Math.round(avgWin), avgLossHoldMs: Math.round(avgLoss), wins: wins.length, losses: losses.length },
  };
}

function tiltFinding(entries) {
  const opens = entries.filter((e) => e.type === 'open');
  let worst = null;
  for (const c of entries) {
    if (c.type !== 'close' || !(c.pnl < 0)) continue;
    const n = opens.filter((o) => o.ts > c.ts && o.ts <= c.ts + TILT_WINDOW_MS).length;
    if (n >= TILT_MIN_OPENS && (!worst || n > worst.count)) worst = { count: n, closeTs: c.ts };
  }
  if (!worst) return null;
  return {
    id: 'tilt-window', input: 4, points: 4, severity: Math.min(1, worst.count / 6),
    text: `⚑ Pattern: tilt window — ${worst.count} trades within 30 minutes of a losing close. After a loss, the next half hour is where accounts leak.`,
    evidence: { opensInWindow: worst.count, losingCloseTs: worst.closeTs },
  };
}

function martingaleFinding(entries) {
  const runs = [];
  let run = [];
  let runCloseTs = null;
  let lastCloseSeen = null;
  for (const e of entries) {
    if (e.type === 'close') {
      lastCloseSeen = { ts: e.ts, pnl: e.pnl };
      if (e.pnl >= 0) { if (run.length) runs.push(run); run = []; runCloseTs = null; }
      continue;
    }
    if (e.type !== 'open') continue;
    if (lastCloseSeen && lastCloseSeen.pnl < 0 && runCloseTs !== lastCloseSeen.ts) {
      run.push(e.sizeUsd);
      runCloseTs = lastCloseSeen.ts;
    }
  }
  if (run.length) runs.push(run);
  for (const r of runs) {
    for (let i = 0; i + 2 < r.length; i++) {
      if (r[i] < r[i + 1] && r[i + 1] < r[i + 2]) {
        return {
          id: 'martingale', input: 4, points: 4, severity: 0.8,
          text: `⚑ Pattern: martingale escalation — after losses, your trade size kept climbing (${r[i].toFixed(0)} → ${r[i + 1].toFixed(0)} → ${r[i + 2].toFixed(0)} dollars). Raising the bet doesn't raise the odds.`,
          evidence: { sizes: [r[i], r[i + 1], r[i + 2]] },
        };
      }
    }
  }
  return null;
}

function paceFinding(entries) {
  const opens = entries.filter((e) => e.type === 'open');
  if (opens.length < PACE_MIN_OPENS) return null;
  const gaps = [];
  for (let i = 1; i < opens.length; i++) gaps.push(opens[i].ts - opens[i - 1].ts);
  const median = gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
  if (!(median >= PACE_MIN_MEDIAN_GAP_MS)) return null;
  let worst = null;
  for (let i = 0; i < opens.length; i++) {
    const inWindow = opens.filter((o) => o.ts >= opens[i].ts && o.ts <= opens[i].ts + PACE_WINDOW_MS);
    if (inWindow.length >= PACE_MIN_BURST && (!worst || inWindow.length > worst.count)) {
      worst = { count: inWindow.length, spanMin: Math.max(1, Math.round((inWindow[inWindow.length - 1].ts - opens[i].ts) / MIN)), medianGapMs: median };
    }
  }
  if (!worst) return null;
  return {
    id: 'pace-break', input: 4, points: 3, severity: Math.min(1, worst.count / 8),
    text: `⚑ Pattern: pace break — ${worst.count} trades in ${worst.spanMin} minutes, when your usual pace is one trade every ${fmtHold(worst.medianGapMs)}. Speed is a decision too.`,
    evidence: { burstCount: worst.count, spanMinutes: worst.spanMin, medianGapMs: worst.medianGapMs },
  };
}

/** All pattern findings over one slice of entries (each at most once). */
function patternFindings(entries) {
  return [dispositionFinding(entries), tiltFinding(entries), martingaleFinding(entries), paceFinding(entries)]
    .filter(Boolean);
}

module.exports = { patternFindings, dispositionFinding, tiltFinding, martingaleFinding, paceFinding, fmtUsd };
