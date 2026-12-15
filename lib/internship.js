'use strict';
/**
 * The INtuRnShIP flow: live notebook during play, the end grade as a
 * verdict at the end, and the routing (ruled 2026-11-27).
 *
 * The notebook fills in as the intern trades — every finding with its
 * evidence, the patterns so far, and where each input is leaning. The
 * GRADE itself is revealed only at finalize: that is the verdict
 * moment, and it is also what the Dec 21–27 dry run must produce from
 * server-side state for each scripted player.
 */
const { AppError } = require('./errors');
const { PRESEASON_CREATION_MESSAGE } = require('./season');
const { computeGrade } = require('./engine/grade');
const { patternFindings } = require('./engine/patterns');
const { attemptTrades } = require('./engine/detectors');
const { INPUT_NAMES } = require('./engine/scoring');

function createInternship({ store, desk, now = () => Date.now(), season = null }) {
  /** True when this address has no account and the season gate forbids opening one. */
  function creationPending(address) {
    return !store.getAccount(address) && Boolean(season) && !season.canCreate(address);
  }

  /**
   * The desk state for a proven address with NO account, while
   * creation is season-gated: the season, honestly, and nothing
   * else — no cash, no attempt, no positions, because none exist
   * yet. The proof still stands (the Wallet Mirror reads the
   * wallet), and the account opens at the season instant — or at
   * once, for an operator — on the first state read after it.
   */
  function pendingState(address) {
    return {
      address,
      status: 'preseason',
      attempt: 0,
      attemptStartedAt: null,
      cash: 0,
      realized: 0,
      positions: [],
      grade: null,
      accountPending: true,
      accountNotice: PRESEASON_CREATION_MESSAGE,
      season: season ? season.describe(address) : null,
    };
  }

  /** Live notebook: findings so far this attempt, patterns, per-input lean. No grade. */
  function notebook(address) {
    if (creationPending(address)) {
      // The notebook of an intern who has not started: honestly empty.
      const lean = {};
      for (let i = 1; i <= 5; i++) lean[i] = { name: INPUT_NAMES[i], findings: 0, pointsAtRisk: 0 };
      return {
        status: 'preseason', attempt: 0, opens: 0, closes: 0, findings: [], lean,
        note: 'No attempt yet — accounts open with Paper Cycle 1 on January 4, 2027. Until then the Wallet Mirror is the one live tool.',
      };
    }
    const account = store.accountFor(address);
    const trades = attemptTrades(account);
    const findings = [];
    for (const t of trades) for (const f of t.findings || []) findings.push({ ...f, tradeId: t.id, ts: t.ts, symbol: t.symbol, type: t.type });
    const patterns = patternFindings(trades).map((f) => ({ ...f, tradeId: null, ts: null }));
    const lean = {};
    for (let i = 1; i <= 5; i++) {
      const mine = [...findings, ...patterns].filter((f) => f.input === i);
      lean[i] = {
        name: INPUT_NAMES[i],
        findings: mine.length,
        pointsAtRisk: Math.round(mine.reduce((s, f) => s + (f.points || 0), 0) * 10) / 10,
      };
    }
    return {
      status: account.status,
      attempt: account.attempt,
      opens: trades.filter((t) => t.type === 'open').length,
      closes: trades.filter((t) => t.type === 'close').length,
      findings: [...findings, ...patterns].sort((a, b) => (a.ts || 0) - (b.ts || 0)),
      lean,
      note: 'Live notebook — feedback during play. The end grade is revealed when the internship is finalized.',
    };
  }

  /**
   * Finalize the internship: compute the end grade from server-side
   * state, stamp it, store it as the revealed grade, and route —
   * pass → WuRkFoRsE, fail → TrAdAhOLiCs AnOnNoMuS (re-sit available).
   */
  function finalize(address) {
    const account = store.accountFor(address);
    if (account.status !== 'intern') throw new AppError('ALREADY_GRADED', `status is ${account.status} — this attempt is already finalized`);
    const grade = computeGrade(account);
    grade.gradedAt = new Date(now()).toISOString();
    account.grade = grade;
    account.status = grade.passed ? 'wurkforse' : 'ta';
    store.saveAccount();
    return grade;
  }

  /** The re-sit: after a failed grade, start a fresh attempt. Records stay. */
  function reenroll(address) {
    const account = store.accountFor(address);
    if (account.status !== 'ta') throw new AppError('BAD_REQUEST', `re-sit is for interns routed to TrAdAhOLiCs AnOnNoMuS (status is ${account.status})`);
    // Starting a fresh attempt is starting — the pre-season gate
    // covers it exactly as it covers opening a position.
    if (season) season.assertCanTrade(address);
    return store.startNewAttempt(address);
  }

  function state(address) {
    if (creationPending(address)) return pendingState(address);
    const account = store.accountFor(address);
    return {
      address: account.address,
      status: account.status,
      attempt: account.attempt,
      attemptStartedAt: new Date(account.attemptStartedAt).toISOString(),
      cash: account.cash,
      realized: account.realized, // displayed, never scored
      positions: account.positions,
      grade: account.grade,
      // The season, as this address stands in it: pre-season the
      // desk shows the gate honestly (a banner, not a dead button) —
      // trading opens with Paper Cycle 1, operators excepted.
      season: season ? season.describe(address) : null,
    };
  }

  return { notebook, finalize, reenroll, state, pendingState, creationPending };
}

module.exports = { createInternship };
