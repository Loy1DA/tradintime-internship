'use strict';
/**
 * The other you (P0-3, stage 5 — 2026-12-18).
 *
 * Every player trades with a shadow: the undisciplined self
 * who sizes on a feeling, chases the green candle, flinches
 * out at the bottom, and goes back in angry. This module
 * keeps that shadow's record, alongside the real one — same
 * trades, same evidence, read the other way: not what the
 * player did right, but where the other you got the wheel,
 * and what it cost.
 *
 * The record is computed entirely from findings the engine
 * already wrote on the player's own trades (live, from the
 * notebook's evidence; at the verdict, from the graded
 * window's). Nothing is simulated and nothing is invented:
 * a finding is a moment the other you showed up, and the
 * points it carries are what the moment cost. Where there
 * are no findings, the shadow record says the other you
 * never got the wheel — it does not manufacture a haunting.
 *
 * Player-facing language for this track is only ever "the
 * other you". Pure read: this module writes nothing.
 */
const { attemptTrades } = require('./engine/detectors');
const { patternFindings } = require('./engine/patterns');
const { INPUT_NAMES, windowsOf } = require('./engine/scoring');

function summarize(findings, tradesTotal) {
  const costByInput = {};
  for (let i = 1; i <= 5; i++) costByInput[i] = { name: INPUT_NAMES[i], points: 0, findings: 0 };
  const touched = new Set();
  let worst = null;
  for (const f of findings) {
    const cell = costByInput[f.input];
    if (cell) { cell.points = Math.round((cell.points + (f.points || 0)) * 10) / 10; cell.findings++; }
    if (f.tradeId) touched.add(f.tradeId);
    if (!worst || (f.points || 0) > (worst.points || 0)) {
      worst = { text: f.text, points: f.points || 0, input: f.input, symbol: f.symbol || null, ts: f.ts || null };
    }
  }
  const totalCost = Math.round(Object.values(costByInput).reduce((s, c) => s + c.points, 0) * 10) / 10;
  const tradesTouched = touched.size;
  return {
    tradesTotal,
    tradesTouched,
    cleanTrades: Math.max(0, tradesTotal - tradesTouched),
    totalCost,
    costByInput,
    worstMoment: totalCost > 0 ? worst : null,
    line: totalCost > 0
      ? `The other you got the wheel in ${tradesTouched} of ${tradesTotal} trades and cost you ${totalCost} points.`
      : 'The other you never got the wheel in this record — every trade in it is yours.',
  };
}

function createShadow() {
  /**
   * The live shadow record for the current attempt: the
   * notebook's evidence (per-trade findings + patterns),
   * read as the shadow's.
   */
  function live(account) {
    const trades = attemptTrades(account);
    const findings = [];
    for (const t of trades) for (const f of t.findings || []) findings.push({ ...f, tradeId: t.id, ts: t.ts, symbol: t.symbol });
    for (const f of patternFindings(trades)) findings.push({ ...f, tradeId: null, ts: null });
    return { phase: 'live', attempt: account.attempt, ...summarize(findings, trades.length) };
  }

  /**
   * The shadow record of a finalized grade: the graded
   * window's own findings — the verdict's evidence, read
   * the other way, over the window's own trade count.
   * Null when the grade never counted.
   */
  function graded(account) {
    const grade = account.grade;
    if (!grade || !grade.bestWindow || !grade.windows || !grade.windows[grade.bestWindow.index]) return null;
    const win = grade.windows[grade.bestWindow.index];
    const findings = (win.findings || []).map((f) => ({ ...f }));
    const windows = windowsOf(attemptTrades(account));
    const mine = windows[grade.bestWindow.index];
    return { phase: 'graded', attempt: grade.attempt, ...summarize(findings, mine ? mine.entries.length : 0) };
  }

  /** The record that fits the account's moment: graded if a verdict stands, else live. */
  function read(account) {
    if (account.grade && account.status !== 'intern') {
      const g = graded(account);
      if (g) return g;
    }
    return live(account);
  }

  return { live, graded, read };
}

module.exports = { createShadow };
