'use strict';
/**
 * P0-3 stage 3 — the combined player board (lib/leaderboard.js).
 * One board: season standings ranked by best finalized grade in
 * the cycle (passes first, realized as the display tiebreak),
 * division leaders as slices of the same board, addresses
 * masked, run-key discipline throughout.
 */
const { createHarness } = require('./harness');
const { createSeasonGate, CYCLE_1_OPENS_AT } = require('../lib/season');
const { createStore } = require('../lib/store');
const { createCycleSystem } = require('../lib/cycles');
const { createDivisions } = require('../lib/divisions');
const { createLeaderboard, maskAddress } = require('../lib/leaderboard');

function world({ opensAt, cycleDays, start }) {
  let t = start;
  const now = () => t;
  const season = createSeasonGate({ now, opensAt, cycleDays, operators: new Set() });
  const store = createStore({ file: null, now });
  const cycles = createCycleSystem({ season, store, now });
  const divisions = createDivisions({ store, season, cycles, now });
  const leaderboard = createLeaderboard({ store, season, cycles, divisions });
  return { now, season, store, cycles, divisions, leaderboard, get t() { return t; } };
}

function grade(w, addr, { cycle = 0, total, passed, pnl = 0 }) {
  w.store.recordAttempt(addr, {
    attempt: 1, cycle, run: w.season.runKey(),
    gradedAt: new Date(w.t).toISOString(), passed, total,
    route: passed ? 'WuRkFoRsE' : 'TrAdAhOLiCs AnOnNoMuS',
  });
  if (pnl) {
    const acct = w.store.accountFor(addr);
    acct.trades.push({ id: 'c1', seq: 1, attempt: 1, ts: w.t, type: 'close', coinId: 'x', symbol: 'X', sizeUsd: 100, price: 1, qty: 1, pnl });
    w.store.saveAccount();
  }
}

async function run() {
  const h = createHarness('leaderboard');
  h.eq('addresses ride masked', maskAddress('AbCdEfGh12345678WxYz'), 'AbCd…WxYz');

  const opens = Date.UTC(2026, 11, 21, 5, 0, 0);
  const w = world({ opensAt: opens, cycleDays: 1, start: opens });

  let b = w.leaderboard.board();
  h.eq('an empty league boards zero players', b.players, 0);
  h.check('the empty board says so honestly', /No players on the board yet/.test(b.note || ''));
  h.eq('all four divisions still list, leaderless', b.divisionLeaders.filter((d) => d.leader === null).length, 4);

  grade(w, 'walletAlpha1111111111111111', { total: 63, passed: true, pnl: 120 });
  grade(w, 'walletBravo2222222222222222', { total: 88, passed: true, pnl: 40 });
  grade(w, 'walletCarol3333333333333333', { total: 88, passed: true, pnl: 210 });
  grade(w, 'walletDelta4444444444444444', { total: 97, passed: false, pnl: 900 });
  w.store.accountFor('walletEcho55555555555555555'); // present, ungraded

  b = w.leaderboard.board();
  h.eq('five players stand on the board', b.players, 5);
  const order = b.standings.map((r) => r.player);
  h.eq('passes outrank a higher-scoring fail', order[0], maskAddress('walletCarol3333333333333333'));
  h.eq('equal grades break on realized (display only)', order[1], maskAddress('walletBravo2222222222222222'));
  h.eq('the 97-point fail stands below every pass', order[3], maskAddress('walletDelta4444444444444444'));
  h.eq('the ungraded intern stands last, still listed', order[4], maskAddress('walletEcho55555555555555555'));
  h.eq('ranks are consecutive', b.standings.map((r) => r.rank).join(','), '1,2,3,4,5');
  const dh = b.divisionLeaders.find((d) => d.division === 'Diamond Hands');
  h.eq('the Diamond Hands leader tops that division\u2019s slice', dh.leader.player, maskAddress('walletCarol3333333333333333'));
  h.eq('division rank is a slice of the one board', dh.leader.divisionRank, 1);
  const ph = b.divisionLeaders.find((d) => d.division === 'Paper Hands');
  h.eq('Paper Hands leader is the 63-point pass', ph.leader.player, maskAddress('walletAlpha1111111111111111'));
  h.check('no full address appears anywhere on the board', !JSON.stringify(b).includes('walletAlpha1111111111111111'));

  // A past cycle's board reads that cycle, not this one.
  const past = w.leaderboard.board(7);
  h.eq('an untouched cycle boards everyone ungraded', past.standings.filter((r) => r.bestTotal === null).length, 5);

  // Run-key isolation: canon clock sees none of the dry run's standings.
  const wc = world({ opensAt: CYCLE_1_OPENS_AT, cycleDays: 28, start: CYCLE_1_OPENS_AT });
  for (const [addr] of [['walletAlpha1111111111111111'], ['walletBravo2222222222222222']]) {
    const src = w.store.getAccount(addr);
    const dst = wc.store.accountFor(addr);
    dst.attempts = src.attempts.map((a) => ({ ...a }));
    dst.trades = src.trades.map((t) => ({ ...t }));
  }
  const bc = wc.leaderboard.board();
  h.eq('dry-run grades never stand on the real board', bc.standings.filter((r) => r.bestTotal !== null).length, 0);

  return h.done();
}

module.exports = { run };
if (require.main === module) run().then(({ failed }) => process.exit(failed ? 1 : 0));
