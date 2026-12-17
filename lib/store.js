'use strict';
/**
 * Server-side state — the desk's single source of truth.
 *
 * Accounts, paper balances, positions, and — above all — TRADE
 * RECORDS live on the server, never in a browser's localStorage,
 * where a player could edit or wipe their own record. A trade record is written once, at execution time, with its
 * context snapshot frozen inside it, and there is deliberately NO
 * function anywhere in this module that edits or deletes a trade
 * record. The log is append-only from every direction, the player's
 * most of all.
 *
 * Persistence: one JSON document on disk, written through atomically
 * (temp file + rename) after every mutation. State is small (paper
 * league, one desk) — a real database is a later-milestone decision,
 * not a milestone-1 need. The in-memory copy is the working set; the
 * file is the backup of it.
 *
 * Account shape:
 *   {
 *     address, createdAt,
 *     status: 'intern' | 'wurkforse' | 'ta',
 *     attempt: <n>,               // 1-based; a re-sit starts a new attempt
 *     attemptStartedAt,
 *     cash, realized,              // paper dollars; realized is DISPLAY only
 *     positions: [ Position ],     // mutable account state (not records)
 *     trades: [ TradeRecord ],     // append-only, across all attempts
 *     grade: null | GradeResult,   // the revealed end grade of the last finalize
 *     attempts: [ AttemptEntry ],  // append-only ledger of finalized attempts (Audit52 P1-4)
 *   }
 * AttemptEntry:
 *   { attempt, cycle, gradedAt, passed, total, route }
 *   — one entry per finalize, written once and never rewritten:
 *   account.grade alone used to be overwritten by every re-sit's
 *   finalize, so the league kept no history of who sat what, when,
 *   in which cycle, or how it went. The per-cycle attempt cap
 *   (P0-1) reads this ledger; so will the season archive.
 * Position:
 *   { id, coinId, symbol, name, qty, entryPrice, openedAt,
 *     plan: { targetPct, stopPct } | null,   // fractions: target +0.20, stop -0.10
 *     lots: [{ ts, qty, price }],
 *     events: [{ ts, kind: 'stop-breached'|'target-reached', price, ... }] }
 * TradeRecord:
 *   { id, seq, attempt, ts, type: 'open'|'close', coinId, symbol, name,
 *     sizeUsd, price, qty, sellPct?, fullExit?, pnl?, holdMs?,
 *     plan: { targetPct, stopPct } | null,
 *     planVerdict?,                  // closes with a plan: on plan / through stop / past target / unstopped loss
 *     snapshot: {...},               // frozen context — see lib/snapshot.js
 *     findings: [ Finding ] }        // detector results at execution time
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { takeSnapshot } = require('./backups');

const START_CASH = 10_000;

function newAccount(address, now) {
  return {
    address,
    createdAt: now,
    status: 'intern',
    attempt: 1,
    attemptStartedAt: now,
    cash: START_CASH,
    realized: 0,
    positions: [],
    trades: [],
    grade: null,
    attempts: [],
    // Automation state (baseline blocks 3–4): resting limit
    // orders, DCA schedules, the watchlist, alert rules, the
    // fired-alert feed, and the wallet-activity cursor. Mutable
    // account state like positions — never trade records.
    orders: [],
    dcaSchedules: [],
    watchlist: [],
    alerts: [],
    alertFeed: [],
    alertSettings: { webhookUrl: null, telegramChatId: null },
    walletCursor: null,
  };
}

/** Accounts persisted before a field existed gain it empty — never a crash, never a wipe. */
function normalizeAccount(acct) {
  if (!Array.isArray(acct.orders)) acct.orders = [];
  if (!Array.isArray(acct.dcaSchedules)) acct.dcaSchedules = [];
  if (!Array.isArray(acct.watchlist)) acct.watchlist = [];
  if (!Array.isArray(acct.alerts)) acct.alerts = [];
  if (!Array.isArray(acct.alertFeed)) acct.alertFeed = [];
  if (!acct.alertSettings || typeof acct.alertSettings !== 'object') {
    acct.alertSettings = { webhookUrl: null, telegramChatId: null };
  }
  if (!('walletCursor' in acct)) acct.walletCursor = null;
  if (!Array.isArray(acct.attempts)) acct.attempts = [];
  return acct;
}

function createStore({ file = null, now = () => Date.now(), creationGuard = null } = {}) {
  let db = { accounts: {} };
  if (file && fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.accounts) {
        db = parsed;
        // Snapshot the pristine on-disk state before anything can
        // mutate it (see lib/backups.js). Any future schema
        // migration runs after this point — at load or first
        // persist — so this boot snapshot is also the pre-migration
        // backstop; migration code must additionally call
        // backups.snapshotBeforeMigration(file) before transforming.
        // Best-effort: a failed snapshot never blocks boot.
        try { takeSnapshot({ file, kind: 'boot', now }); } catch { /* best-effort */ }
      }
    } catch (err) {
      // A corrupt state file must never silently zero the league's records.
      throw new Error(`state file ${file} is unreadable (${err.message}) — refusing to start over it`);
    }
  }

  function persist() {
    if (!file) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, file);
  }

  /**
   * The account for an address, created on first sight — unless a
   * creation guard refuses. The server wires the pre-season gate in
   * as the guard (lib/season.js): pre-season, NO path in the app can
   * bring an account into existence, because every creation flows
   * through this one branch — a fresh client calling any endpoint
   * directly hits the same refusal as the sign-in route. Existing
   * accounts never reach the guard. Standalone stores (tests, the
   * lib-level worlds) pass no guard and keep the always-create
   * behavior.
   */
  function accountFor(address) {
    let acct = db.accounts[address];
    if (!acct) {
      if (creationGuard) creationGuard(address);
      acct = newAccount(address, now());
      db.accounts[address] = acct;
      persist();
    }
    return normalizeAccount(acct);
  }

  function getAccount(address) {
    const acct = db.accounts[address] || null;
    return acct ? normalizeAccount(acct) : null;
  }

  /** Every account (the automation engines' sweep). */
  function allAccounts() {
    return Object.values(db.accounts).map(normalizeAccount);
  }

  /** Save mutations made to an account object (cash, positions, status…). */
  function saveAccount() { persist(); }

  /**
   * THE append. The only way a trade record comes into existence.
   * Returns the stored record (frozen evidence and all).
   */
  function appendTrade(address, record) {
    const acct = accountFor(address);
    const seq = acct.trades.length + 1;
    const stored = {
      id: `tr_${acct.attempt}_${seq}`,
      seq,
      attempt: acct.attempt,
      ...record,
    };
    acct.trades.push(stored);
    persist();
    return stored;
  }

  /**
   * THE attempt append (P1-4): the only way a finalized attempt
   * enters the ledger. Written by finalize, read by the re-sit's
   * per-cycle cap — append-only like the trade log.
   */
  function recordAttempt(address, entry) {
    const acct = accountFor(address);
    acct.attempts.push({ ...entry });
    persist();
    return acct.attempts;
  }

  /** Start a fresh attempt after a failed grade (the re-sit). Records stay. */
  function startNewAttempt(address) {
    const acct = accountFor(address);
    acct.attempt += 1;
    acct.attemptStartedAt = now();
    acct.cash = START_CASH;
    acct.realized = 0;
    acct.positions = [];
    acct.status = 'intern';
    acct.grade = null; // the head clears for the new attempt; the ledger (attempts[]) keeps the old grade's entry
    // A fresh attempt starts with no automation armed: resting
    // orders and live DCA schedules belonged to the old attempt's
    // book and are cancelled, not carried — silently executing an
    // old attempt's plan into the new one would falsify its record.
    for (const o of acct.orders) if (o.status === 'resting') { o.status = 'cancelled'; o.cancelReason = 'new attempt'; }
    for (const d of acct.dcaSchedules) if (d.status === 'active') { d.status = 'cancelled'; d.cancelReason = 'new attempt'; }
    persist();
    return acct;
  }

  return { accountFor, getAccount, allAccounts, saveAccount, appendTrade, recordAttempt, startNewAttempt, START_CASH };
}

module.exports = { createStore, START_CASH };
