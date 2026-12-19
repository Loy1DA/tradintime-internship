'use strict';
/**
 * The combined player board (P0-3, stage 3 — 2026-12-18).
 *
 * ONE board for every player standing in the store: the
 * season leaderboard (every player, ranked) with the
 * division leaders under it — the board the rankings tab on
 * the shelves has always described ("the season leaderboard
 * and, under it, one row per division with the trader sitting
 * on top of each division's ladder"). Division views are
 * slices OF this board, never a second rankings surface.
 *
 * Ranking, honestly: a player's standing in a cycle is their
 * best finalized end grade in that cycle (the ledger's word,
 * under this clock's run key — Audit54), passes ahead of
 * fails, then the cycle's realized P&L as the display
 * tiebreak (P&L orders the board; it never scores the grade).
 * A player with no finalized attempt in the cycle is on the
 * board as an intern standing — listed, unranked by grade —
 * because nobody is excluded from the board either.
 *
 * Addresses are shown masked (first 4 … last 4): the board
 * is a public read, and a full wallet address is not a
 * leaderboard's business.
 */
const { DIVISION_NAMES } = require('./divisions');

function maskAddress(address) {
  const a = String(address || '');
  return a.length > 10 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a;
}

function createLeaderboard({ store, season, cycles, divisions }) {
  if (!store || !season || !cycles || !divisions) throw new Error('createLeaderboard: store, season, cycles, divisions are required');

  /** One player's row for one cycle. */
  function rowFor(account, cycleIndex) {
    const run = season.runKey();
    const canon = season.isCanonRun();
    const entries = (account.attempts || []).filter((a) => {
      if (a.cycle !== cycleIndex) return false;
      return a.run != null ? a.run === run : canon;
    });
    let best = null;
    for (const e of entries) {
      if (typeof e.total !== 'number') continue;
      if (!best || e.total > best.total) best = e;
    }
    const w = cycles.cycleWindow(cycleIndex);
    const realized = (account.trades || [])
      .filter((t) => t.type === 'close' && t.ts >= w.startsAtMs && t.ts < w.endsAtMs)
      .reduce((s, t) => s + (t.pnl || 0), 0);
    const division = account.division && account.division.run === run
      ? account.division.name
      : divisions.divisionFor(account).name;
    return {
      player: maskAddress(account.address),
      division,
      status: account.status,
      seat: account.seat && account.seat.run === run ? account.seat : null,
      attempts: entries.length,
      bestTotal: best ? best.total : null,
      passed: best ? Boolean(best.passed) : false,
      realized: Math.round(realized * 100) / 100,
    };
  }

  function byStanding(a, b) {
    if (a.passed !== b.passed) return a.passed ? -1 : 1;
    const at = a.bestTotal == null ? -1 : a.bestTotal;
    const bt = b.bestTotal == null ? -1 : b.bestTotal;
    if (bt !== at) return bt - at;
    if (b.realized !== a.realized) return b.realized - a.realized;
    return a.player < b.player ? -1 : 1;
  }

  /** The board for a cycle (default: the current one). */
  function board(cycleIndex = season.cycleIndex()) {
    const rows = store.allAccounts().map((a) => rowFor(a, cycleIndex)).sort(byStanding);
    rows.forEach((r, i) => { r.rank = i + 1; });
    const leaders = DIVISION_NAMES.map((name) => {
      const mine = rows.filter((r) => r.division === name);
      mine.forEach((r, i) => { r.divisionRank = i + 1; });
      return { division: name, leader: mine.length ? mine[0] : null, players: mine.length };
    });
    const w = cycles.cycleWindow(cycleIndex);
    return {
      cycle: { index: cycleIndex, number: w.number, season: w.season, startsAt: w.startsAt, endsAt: w.endsAt, run: w.run },
      players: rows.length,
      standings: rows,
      divisionLeaders: leaders,
      note: rows.length === 0
        ? 'No players on the board yet — standings begin with the first finalized attempt of the cycle.'
        : null,
    };
  }

  return { board, rowFor, maskAddress };
}

module.exports = { createLeaderboard, maskAddress };
