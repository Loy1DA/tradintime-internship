'use strict';
/**
 * Trade races: two money-moving requests in flight together must never
 * settle more than the account actually holds.
 *
 * Regression for the live incident of 2026-12-15: in a Privy email
 * session, a $7,500 BNB position (opened at $721.67, price unmoved) was
 * sold all — twice. Both closes passed the position check, both parked
 * at the price/snapshot awaits, and both credited $7,500: cash went
 * $2,500 → $10,000 → $17,500 with realized P&L $0.00 and no positions.
 * $7,500 was printed from nothing. The desk now serializes money moves
 * per account and re-validates the position after the pricing awaits;
 * these cases replay the incident and its sibling shapes.
 */
const { createHarness } = require('./harness');
const { makeWallet, makeWorld, calmCoin, signIn } = require('./util');

async function run() {
  const h = createHarness('trade-races');

  // ---- Eric's sequence, replayed exactly -----------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'bnb', 721.67);
    await world.desk.openTrade(addr, { coinId: 'bnb', sizeUsd: 7500, targetPct: 0.1, stopPct: 0.02 });
    const acct0 = world.store.accountFor(addr);
    h.eq('cash after the open', acct0.cash, 2_500);
    const posId = acct0.positions[0].id;

    // The double sell-all: two identical closes in flight together.
    const results = await Promise.allSettled([
      world.desk.closeTrade(addr, { positionId: posId, sellPct: 100 }),
      world.desk.closeTrade(addr, { positionId: posId, sellPct: 100 }),
    ]);
    const landed = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    h.eq('exactly one of the doubled sales lands', landed.length, 1);
    h.eq('the duplicate is refused', refused.length, 1);
    h.approx('the landed sale pays the position value', landed[0].value.sizeUsd, 7_500);
    h.approx('the landed sale pnl is the true pnl', landed[0].value.pnl, 0);
    h.check('the refusal carries a human reason', /already be closed|already closed/.test(refused[0].reason.message));

    const acct = world.store.accountFor(addr);
    h.eq('cash reconciles to the cent — no money printed', acct.cash, 10_000);
    h.eq('realized pnl reconciles', acct.realized, 0);
    h.eq('position is gone exactly once', acct.positions.length, 0);
    h.eq('exactly one close record exists', acct.trades.filter((t) => t.type === 'close').length, 1);
    h.eq('ledger holds open + one close', acct.trades.length, 2);
  }

  // ---- Sell 50% and Sell all in flight together ------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm'); // price 100
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 1000, targetPct: 0.2, stopPct: 0.05 });
    const posId = world.store.accountFor(addr).positions[0].id;
    world.market.setPrice('calm', 110);
    const results = await Promise.allSettled([
      world.desk.closeTrade(addr, { positionId: posId, sellPct: 50 }),
      world.desk.closeTrade(addr, { positionId: posId, sellPct: 100 }),
    ]);
    h.check('both sales settle (serialized, not refused)', results.every((r) => r.status === 'fulfilled'));
    const totalProceeds = results.reduce((s, r) => s + r.value.sizeUsd, 0);
    h.approx('combined proceeds equal the whole position, never more', totalProceeds, 1_100);
    const acct = world.store.accountFor(addr);
    h.approx('cash reconciles to the cent', acct.cash, 10_100);
    h.approx('realized pnl reconciles to the cent', acct.realized, 100);
    h.eq('position fully closed', acct.positions.length, 0);
  }

  // ---- A retry AFTER the sale landed is refused, never re-credited -----------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500, targetPct: 0.2, stopPct: 0.05 });
    const posId = world.store.accountFor(addr).positions[0].id;
    await world.desk.closeTrade(addr, { positionId: posId, sellPct: 100 });
    await h.throws('repeated sell-all refused', () => world.desk.closeTrade(addr, { positionId: posId, sellPct: 100 }), 'NOT_FOUND');
    await h.throws('repeated sell-half refused', () => world.desk.closeTrade(addr, { positionId: posId, sellPct: 50 }), 'NOT_FOUND');
    const acct = world.store.accountFor(addr);
    h.eq('cash untouched by the retries', acct.cash, 10_000);
    h.eq('still exactly one close record', acct.trades.filter((t) => t.type === 'close').length, 1);
  }

  // ---- The sibling race: two oversize opens in flight together ----------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    const results = await Promise.allSettled([
      world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 8_000 }),
      world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 8_000 }),
    ]);
    const landed = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    h.eq('one oversize open lands', landed.length, 1);
    h.eq('the second is refused for cash', refused.length, 1);
    h.eq('refusal is the cash check', refused[0].reason.code, 'INSUFFICIENT_CASH');
    h.eq('cash never goes negative', world.store.accountFor(addr).cash, 2_000);
  }

  // ---- The lock is per-account and per-position-fair ---------------------------
  {
    const world = makeWorld();
    const a1 = signIn(world, makeWallet());
    const a2 = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    calmCoin(world, 'bnb', 50);
    await world.desk.openTrade(a1, { coinId: 'calm', sizeUsd: 400, targetPct: 0.2, stopPct: 0.05 });
    await world.desk.openTrade(a1, { coinId: 'bnb', sizeUsd: 400, targetPct: 0.2, stopPct: 0.05 });
    await world.desk.openTrade(a2, { coinId: 'calm', sizeUsd: 400, targetPct: 0.2, stopPct: 0.05 });
    const [p1, p2] = world.store.accountFor(a1).positions;
    const p3 = world.store.accountFor(a2).positions[0];
    // Distinct positions (same account) and a different account, all at once:
    // every one of these sales is legitimate and must land.
    const results = await Promise.allSettled([
      world.desk.closeTrade(a1, { positionId: p1.id, sellPct: 100 }),
      world.desk.closeTrade(a1, { positionId: p2.id, sellPct: 100 }),
      world.desk.closeTrade(a2, { positionId: p3.id, sellPct: 100 }),
    ]);
    h.check('distinct concurrent sales all land', results.every((r) => r.status === 'fulfilled'));
    h.eq('first account reconciles', world.store.accountFor(a1).cash, 10_000);
    h.eq('second account reconciles', world.store.accountFor(a2).cash, 10_000);
  }

  return h.done();
}

module.exports = { run };
