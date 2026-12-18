'use strict';
/**
 * The trade journal, completed (2026-12-18, jack-of-all-trades
 * item 4). The ledger already carried each trade's reason in the
 * trader's own words and the plan frozen at entry; what was
 * missing is the review half — the trader writing back AFTER the
 * fact: a note on any trade, and on a close, a structured review
 * (did you follow the plan? what's the lesson?) that is READ
 * AGAINST the frozen plan: the plan as stated, the desk's plan
 * verdict, and the close's findings ride beside the trader's own
 * words, so a generous memory has to sit next to the record.
 *
 * Storage is the account's own `journal` map (trade id → entry),
 * created lazily — this module never creates an account, so the
 * pre-season creation gate is untouched: a writer with no
 * account is refused as exactly that. Notes are the trader's
 * private record; nothing here feeds the grade.
 */
const { AppError } = require('./errors');

const NOTE_MAX = 2000;

function createJournal({ store, now = () => Date.now() } = {}) {
  function entriesOf(account) {
    if (!account.journal || typeof account.journal !== 'object') account.journal = {};
    return account.journal;
  }

  function accountOrRefuse(address) {
    const account = store.getAccount(address);
    if (!account) throw new AppError('NOT_FOUND', 'no account yet — the journal opens with your account');
    return account;
  }

  function tradeOrRefuse(account, tradeId) {
    const trade = (account.trades || []).find((t) => t.id === tradeId);
    if (!trade) throw new AppError('NOT_FOUND', 'no such trade in your ledger');
    return trade;
  }

  function cleanText(value, field) {
    if (value == null) return '';
    if (typeof value !== 'string') throw new AppError('BAD_REQUEST', `${field} must be text`);
    const text = value.trim();
    if (text.length > NOTE_MAX) throw new AppError('BAD_REQUEST', `${field} is capped at ${NOTE_MAX} characters`);
    return text;
  }

  /** The journal read: entries joined to the records they annotate. */
  function read(address) {
    const account = store.getAccount(address);
    if (!account) return { entries: [], note: 'No account yet — the journal opens with your account.' };
    const entries = entriesOf(account);
    const out = [];
    for (const trade of account.trades || []) {
      const entry = entries[trade.id];
      if (!entry) continue;
      const row = {
        tradeId: trade.id, type: trade.type, coinId: trade.coinId,
        symbol: trade.symbol || trade.coinId, ts: trade.ts,
        note: entry.note || '', review: entry.review || null, updatedAt: entry.updatedAt,
      };
      if (trade.type === 'close') {
        // Read against the frozen plan: the plan as stated at
        // entry, the desk's verdict on it, and the findings the
        // close carried — beside the trader's own review.
        row.frozenPlan = trade.plan || null;
        row.planVerdict = trade.planVerdict || null;
        row.findings = (trade.findings || []).filter((f) => (f.points || 0) > 0)
          .map((f) => ({ id: f.id, text: f.text, points: f.points }));
      }
      out.push(row);
    }
    return { entries: out.sort((a, b) => b.ts - a.ts), note: null };
  }

  function setNote(address, { tradeId, note } = {}) {
    const account = accountOrRefuse(address);
    const trade = tradeOrRefuse(account, tradeId);
    const entries = entriesOf(account);
    const entry = entries[trade.id] || {};
    entry.note = cleanText(note, 'note');
    entry.updatedAt = now();
    entries[trade.id] = entry;
    store.saveAccount();
    return { tradeId: trade.id, note: entry.note, updatedAt: entry.updatedAt };
  }

  function setReview(address, { tradeId, followedPlan, lesson } = {}) {
    const account = accountOrRefuse(address);
    const trade = tradeOrRefuse(account, tradeId);
    if (trade.type !== 'close') throw new AppError('BAD_REQUEST', 'a review belongs to a closed trade — notes fit any trade');
    if (followedPlan !== null && followedPlan !== true && followedPlan !== false) {
      throw new AppError('BAD_REQUEST', 'followedPlan must be true, false, or null');
    }
    const entries = entriesOf(account);
    const entry = entries[trade.id] || {};
    entry.review = { followedPlan, lesson: cleanText(lesson, 'lesson') };
    entry.updatedAt = now();
    entries[trade.id] = entry;
    store.saveAccount();
    return { tradeId: trade.id, review: entry.review, updatedAt: entry.updatedAt };
  }

  return { read, setNote, setReview };
}

module.exports = { createJournal, NOTE_MAX };
