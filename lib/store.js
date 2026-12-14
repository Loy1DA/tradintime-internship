'use strict';
/**
 * Server-side state — the league delta Paper Desk never had.
 *
 * Paper Desk kept everything in one browser's localStorage, where a
 * player could edit or wipe their own record. Here, accounts, paper
 * balances, positions, and — above all — TRADE RECORDS live on the
 * server. A trade record is written once, at execution time, with its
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
 *   }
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
  };
}

function createStore({ file = null, now = () => Date.now() } = {}) {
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

  /** The account for an address, created on first sight. */
  function accountFor(address) {
    let acct = db.accounts[address];
    if (!acct) {
      acct = newAccount(address, now());
      db.accounts[address] = acct;
      persist();
    }
    return acct;
  }

  function getAccount(address) {
    return db.accounts[address] || null;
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

  /** Start a fresh attempt after a failed grade (the re-sit). Records stay. */
  function startNewAttempt(address) {
    const acct = accountFor(address);
    acct.attempt += 1;
    acct.attemptStartedAt = now();
    acct.cash = START_CASH;
    acct.realized = 0;
    acct.positions = [];
    acct.status = 'intern';
    acct.grade = null;
    persist();
    return acct;
  }

  return { accountFor, getAccount, saveAccount, appendTrade, startNewAttempt, START_CASH };
}

module.exports = { createStore, START_CASH };
