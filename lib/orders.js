'use strict';
/**
 * The plan-execution engine (baseline block 3: "make the plan
 * execute").
 *
 * Until now the plan fields were a promise the desk only graded:
 * target/stop were frozen at entry and read back at close as a
 * verdict on the trader's babysitting. This engine ACTS on them.
 * On every sweep it walks every account and, through the desk's
 * own serialized trade paths (so an engine fill is a trade like
 * any other — same snapshot, same detectors, same ledger):
 *
 *   - TAKE-PROFIT / STOP-LOSS: a position whose plan's target or
 *     stop the current price has crossed is closed in full, the
 *     record stamped with its trigger.
 *   - TRAILING STOP: the position's observed peak (the desk's
 *     observePosition keeps it) less the plan's give-back %; a
 *     price at or under it closes the position in full.
 *   - LIMIT ORDERS: resting paper buys; a price at or under the
 *     limit fills through openTrade, stamped 'limit-order'.
 *   - DCA SCHEDULES: recurring paper buys on an interval; a due
 *     run buys through openTrade, stamped 'dca'.
 *
 * THE GATE: executions are trades. Limit fills and DCA runs go
 * through desk.openTrade, which asserts the pre-season gate
 * itself — pre-season, a non-operator's fill is refused by the
 * desk and the order simply keeps resting (its lastError says
 * why). CREATION is gated here too: placing an order or a
 * schedule is starting something, and pre-season a regular user
 * can start nothing. Plan EXITS are closes, and closes are never
 * gated — the gate never traps a player inside a position, and
 * that includes a position an operator holds pre-season.
 *
 * The engine is driven two ways: the server's interval in
 * production, and tick() directly in tests. It never throws as a
 * whole: one account's failure is recorded on that account's
 * items and the sweep moves on.
 */
const crypto = require('crypto');
const { AppError } = require('./errors');

const id = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const roundCent = (n) => Math.round(n * 100) / 100;

// Per-account automation caps (Audit52 P1-11): resting orders
// and DCA schedules were unbounded — the audit parked 10,000
// orders on one account, every one of them rewritten to disk
// on every save. The caps sit far above any honest book (a
// trader tending fifty resting orders is a desk, not an
// intern) and refuse in words, like every other desk refusal.
const MAX_RESTING_ORDERS = 50;
const MAX_ACTIVE_DCA = 20;

// Terminal history is capped too (Audit54): the resting caps
// above bound what can be OPEN, but filled/cancelled orders
// and completed/cancelled schedules accumulated forever —
// Grok parked 20,000 cancelled orders on one account and the
// state file grew by 8.1 MB of history nothing reads. Each
// account keeps its newest MAX_TERMINAL_PER_ACCOUNT finished
// entries per list; the prune runs wherever entries finish
// (create/cancel paths and every sweep), drops the OLDEST
// terminal entries first, and never touches a live one.
const MAX_TERMINAL_PER_ACCOUNT = 100;

function pruneTerminalList(list, isTerminal, terminalAt) {
  const terminal = list.filter(isTerminal);
  if (terminal.length <= MAX_TERMINAL_PER_ACCOUNT) return false;
  const doomed = new Set(
    terminal
      .slice()
      .sort((x, y) => terminalAt(x) - terminalAt(y))
      .slice(0, terminal.length - MAX_TERMINAL_PER_ACCOUNT),
  );
  const kept = list.filter((item) => !doomed.has(item));
  list.length = 0;
  list.push(...kept);
  return true;
}

/** Prune both automation lists on one account. Returns true when anything was dropped. */
function pruneTerminal(account) {
  const ordersPruned = pruneTerminalList(
    account.orders,
    (o) => o.status !== 'resting',
    (o) => (o.filledAt != null ? o.filledAt : (o.closedAt != null ? o.closedAt : o.createdAt)),
  );
  const dcaPruned = pruneTerminalList(
    account.dcaSchedules,
    (d) => d.status !== 'active',
    (d) => (d.closedAt != null ? d.closedAt : d.createdAt),
  );
  return ordersPruned || dcaPruned;
}

function createPlanEngine({ store, desk, market, now = () => Date.now(), season = null }) {
  function assertIntern(account) {
    if (account.status !== 'intern') throw new AppError('NOT_INTERN', `status is ${account.status} — not an active internship`);
  }

  /** Place a resting limit buy. Gated: placing is starting. */
  function createOrder(address, { coinId, limitPrice, sizeUsd, targetPct, stopPct, trailingStopPct, reason } = {}) {
    const account = store.accountFor(address);
    assertIntern(account);
    if (season) season.assertCanTrade(address);
    if (account.orders.filter((o) => o.status === 'resting').length >= MAX_RESTING_ORDERS) {
      throw new AppError('INVALID_TRADE', `an account holds at most ${MAX_RESTING_ORDERS} resting orders — cancel one before placing another`);
    }
    if (!coinId || typeof coinId !== 'string') throw new AppError('INVALID_TRADE', 'coinId is required');
    if (!(limitPrice > 0) || !Number.isFinite(limitPrice)) throw new AppError('INVALID_TRADE', 'limitPrice must be a positive number');
    if (!(sizeUsd > 0) || !Number.isFinite(sizeUsd)) throw new AppError('INVALID_TRADE', 'sizeUsd must be a positive number');
    const plan = desk.normalizePlan({ targetPct, stopPct, trailingStopPct }); // validates eagerly; throws INVALID_TRADE
    const order = {
      id: id('ord'), kind: 'limit', coinId, limitPrice, sizeUsd,
      plan, reason: desk.normalizeReason(reason),
      status: 'resting', createdAt: now(), filledAt: null, tradeId: null,
      lastError: null, lastTriedAt: null,
    };
    account.orders.push(order);
    pruneTerminal(account);
    store.saveAccount();
    return order;
  }

  function cancelOrder(address, orderId) {
    const account = store.accountFor(address);
    const order = account.orders.find((o) => o.id === orderId);
    if (!order) throw new AppError('NOT_FOUND', 'no such order');
    if (order.status !== 'resting') throw new AppError('POSITION_CHANGED', `that order is ${order.status} — it cannot be cancelled`);
    order.status = 'cancelled';
    order.cancelReason = 'cancelled by the trader';
    order.closedAt = now();
    pruneTerminal(account);
    store.saveAccount();
    return order;
  }

  /** Start a DCA schedule: `runs` buys of `sizeUsd`, one per interval. Gated like an order. */
  function createDca(address, { coinId, sizeUsd, intervalHours, runs, targetPct, stopPct, trailingStopPct, reason } = {}) {
    const account = store.accountFor(address);
    assertIntern(account);
    if (season) season.assertCanTrade(address);
    if (account.dcaSchedules.filter((d) => d.status === 'active').length >= MAX_ACTIVE_DCA) {
      throw new AppError('INVALID_TRADE', `an account runs at most ${MAX_ACTIVE_DCA} DCA schedules at once — cancel one before starting another`);
    }
    if (!coinId || typeof coinId !== 'string') throw new AppError('INVALID_TRADE', 'coinId is required');
    if (!(sizeUsd > 0) || !Number.isFinite(sizeUsd)) throw new AppError('INVALID_TRADE', 'sizeUsd must be a positive number');
    const intervalMs = Number(intervalHours) * 3_600_000;
    if (!Number.isFinite(intervalMs) || intervalMs < 60_000) throw new AppError('INVALID_TRADE', 'intervalHours must be at least 1/60 (one minute)');
    if (!Number.isInteger(runs) || runs < 1 || runs > 500) throw new AppError('INVALID_TRADE', 'runs must be a whole number from 1 to 500');
    const plan = desk.normalizePlan({ targetPct, stopPct, trailingStopPct });
    const schedule = {
      id: id('dca'), coinId, sizeUsd, intervalMs, runsTotal: runs, runsLeft: runs,
      plan, reason: desk.normalizeReason(reason),
      status: 'active', createdAt: now(), nextRunAt: now() + intervalMs,
      runsDone: 0, lastRunAt: null, lastError: null,
    };
    account.dcaSchedules.push(schedule);
    pruneTerminal(account);
    store.saveAccount();
    return schedule;
  }

  function cancelDca(address, dcaId) {
    const account = store.accountFor(address);
    const schedule = account.dcaSchedules.find((d) => d.id === dcaId);
    if (!schedule) throw new AppError('NOT_FOUND', 'no such DCA schedule');
    if (schedule.status !== 'active') throw new AppError('POSITION_CHANGED', `that schedule is ${schedule.status} — it cannot be cancelled`);
    schedule.status = 'cancelled';
    schedule.cancelReason = 'cancelled by the trader';
    schedule.closedAt = now();
    pruneTerminal(account);
    store.saveAccount();
    return schedule;
  }

  /** One position's plan check at one price. Returns a trigger name or null. */
  function planTrigger(position, price) {
    const plan = position.plan;
    if (!plan) return null;
    if (plan.stopPct != null && price <= position.entryPrice * (1 + plan.stopPct)) return 'stop-loss';
    if (plan.targetPct != null && price >= position.entryPrice * (1 + plan.targetPct)) return 'take-profit';
    if (plan.trailingStopPct != null) {
      const peak = position.peakPrice != null ? position.peakPrice : position.entryPrice;
      if (price <= peak * (1 - plan.trailingStopPct)) return 'trailing-stop';
    }
    return null;
  }

  /**
   * One sweep over every account. Returns what it did, in counts
   * and per-item detail — the tests read it, the interval ignores
   * it. Executions route through the desk, so every fill is
   * serialized per account and lands in the ledger like a manual
   * trade, trigger-stamped.
   */
  async function tick() {
    const summary = { accounts: 0, planExits: [], limitFills: [], dcaRuns: [], errors: [] };
    for (const account of store.allAccounts()) {
      if (account.status !== 'intern') continue;
      summary.accounts++;
      const address = account.address;
      // Fresh observations first: plan events + trailing peaks are
      // only ever as current as the desk's last look at a price.
      try { await desk.observeOwnPositions(address); } catch { /* a pricing outage skips this account's exits */ }

      // Plan exits (closes — never season-gated).
      for (const position of [...account.positions]) {
        if (!position.plan) continue;
        let price = null;
        try {
          const coin = await market.getCoin(position.coinId);
          price = coin && coin.current_price > 0 ? coin.current_price : null;
        } catch { price = null; }
        if (price == null) continue;
        const trigger = planTrigger(position, price);
        if (!trigger) continue;
        try {
          const record = await desk.closeTrade(address, { positionId: position.id, sellPct: 100, meta: { trigger } });
          summary.planExits.push({ address, positionId: position.id, coinId: position.coinId, trigger, tradeId: record.id });
        } catch (err) {
          summary.errors.push({ address, kind: 'plan-exit', ref: position.id, error: err.code || err.message });
        }
      }

      // Limit fills (opens — the desk's gate assertion decides).
      for (const order of account.orders) {
        if (order.status !== 'resting') continue;
        let price = null;
        try {
          const coin = await market.getCoin(order.coinId);
          price = coin && coin.current_price > 0 ? coin.current_price : null;
        } catch { price = null; }
        if (price == null || price > order.limitPrice) continue;
        order.lastTriedAt = now();
        try {
          const record = await desk.openTrade(address, {
            coinId: order.coinId, sizeUsd: order.sizeUsd,
            targetPct: order.plan ? order.plan.targetPct : null,
            stopPct: order.plan ? order.plan.stopPct : null,
            trailingStopPct: order.plan ? order.plan.trailingStopPct : null,
            reason: order.reason,
            meta: { trigger: 'limit-order', orderId: order.id },
          });
          order.status = 'filled';
          order.filledAt = now();
          order.tradeId = record.id;
          order.lastError = null;
          summary.limitFills.push({ address, orderId: order.id, coinId: order.coinId, tradeId: record.id });
        } catch (err) {
          // Refused (pre-season, cash, no price): the order keeps
          // resting and says why — it is never silently dropped.
          order.lastError = err.code || err.message;
          summary.errors.push({ address, kind: 'limit-fill', ref: order.id, error: order.lastError });
        }
        store.saveAccount();
      }

      // DCA runs (opens — same gate, same treatment).
      for (const schedule of account.dcaSchedules) {
        if (schedule.status !== 'active' || schedule.nextRunAt > now()) continue;
        schedule.lastRunAt = now();
        try {
          const record = await desk.openTrade(address, {
            coinId: schedule.coinId, sizeUsd: schedule.sizeUsd,
            targetPct: schedule.plan ? schedule.plan.targetPct : null,
            stopPct: schedule.plan ? schedule.plan.stopPct : null,
            trailingStopPct: schedule.plan ? schedule.plan.trailingStopPct : null,
            reason: schedule.reason,
            meta: { trigger: 'dca', dcaId: schedule.id },
          });
          schedule.lastError = null;
          summary.dcaRuns.push({ address, dcaId: schedule.id, coinId: schedule.coinId, tradeId: record.id });
        } catch (err) {
          // A refused run is a missed run: it is counted, noted,
          // and the schedule moves on — retrying every sweep
          // would hammer the desk for an outcome that cannot
          // change until the trader or the season does.
          schedule.lastError = err.code || err.message;
          summary.errors.push({ address, kind: 'dca-run', ref: schedule.id, error: schedule.lastError });
        }
        schedule.runsDone++;
        schedule.runsLeft--;
        // Next run is one interval after the SCHEDULED time, but
        // never in the past: a long downtime skips the missed
        // beats instead of bursting them.
        schedule.nextRunAt += schedule.intervalMs;
        if (schedule.nextRunAt <= now()) schedule.nextRunAt = now() + schedule.intervalMs;
        if (schedule.runsLeft <= 0) { schedule.status = 'completed'; schedule.closedAt = now(); }
        store.saveAccount();
      }

      // The sweep is where most entries finish (fills,
      // completions): prune the account's terminal history
      // here too, so a book that only ever trades still
      // cannot grow without bound (Audit54).
      if (pruneTerminal(account)) store.saveAccount();
    }
    return summary;
  }

  return { createOrder, cancelOrder, createDca, cancelDca, planTrigger, tick, pruneTerminal };
}

module.exports = { createPlanEngine, MAX_RESTING_ORDERS, MAX_ACTIVE_DCA, MAX_TERMINAL_PER_ACCOUNT };
