'use strict';
/**
 * The desk — paper trade execution against server-side state.
 *
 * Every execution: price the token from the market provider, build the
 * frozen snapshot, run the detectors, move the paper money, and append
 * the trade record. Nothing here executes a real trade, touches a real
 * wallet, or recommends anything — it fills paper orders at the current
 * quoted price and writes down what happened.
 *
 * Position EVENTS: whenever the desk prices a token, every open
 * position in that token (any player's — prices are public) is checked
 * against its plan: crossing the stop records a 'stop-breached' event,
 * reaching the target records a 'target-reached' event. That is how
 * "price crossed your stop and you held anyway" and "the target was
 * touched and you gave it back" become knowable at close time without
 * grading from a world that no longer exists.
 *
 * The `meta` argument on open/close is SERVER-INTERNAL provenance:
 * only lib/orders.js (the plan engine, limit orders, DCA) mints it,
 * to stamp the records it places. The HTTP routes whitelist their
 * bodies field by field (server.js) precisely so a browser can
 * never reach this parameter — Audit53's new P0 was a close that
 * named its own trigger in the request body and had its plan
 * fidelity graded on the lie.
 */
const crypto = require('crypto');
const { AppError } = require('./errors');
const { buildSnapshot, sparkPrices } = require('./snapshot');
const detectors = require('./engine/detectors');

function equityOf(account, priceByCoin) {
  let sum = account.cash;
  for (const p of account.positions) {
    const px = priceByCoin && priceByCoin.get(p.coinId);
    sum += p.qty * (px != null ? px : p.entryPrice); // unpriced counts at cost, never silently zero
  }
  return sum;
}

function createDesk({ store, market, now = () => Date.now(), season = null }) {
  // Money moves are serialized per account. openTrade/closeTrade check
  // state (cash on hand, quantity held), then AWAIT prices and a market
  // snapshot, then apply — and Node interleaves at every await, so two
  // requests in flight together (a double-tap on Sell all while the
  // first sale is still pricing) both pass the check and both apply.
  // Live incident, 2026-12-15: a doubled sell-all credited a $7,500
  // position twice — cash $2,500 → $17,500, $7,500 printed from nothing.
  // The lock makes check-and-apply indivisible per account; different
  // accounts still execute in parallel.
  const accountLocks = new Map();
  function withAccountLock(address, fn) {
    const prev = accountLocks.get(address) || Promise.resolve();
    const run = prev.then(() => fn());
    // The stored chain never rejects, so one failed trade cannot wedge
    // the account's queue; the caller still gets the real result.
    const tail = run.then(() => undefined, () => undefined);
    accountLocks.set(address, tail);
    tail.then(() => { if (accountLocks.get(address) === tail) accountLocks.delete(address); });
    return run;
  }

  /**
   * Paper-fill slippage (baseline block 7): a fill at the quoted
   * price pretends infinite depth. When the market row carries a
   * liquidity figure, the fill pays a disclosed haircut by
   * liquidity band — the thinner the pool, the worse the fill —
   * and the record carries slippagePct so the journal shows what
   * the fill cost. Rows with NO liquidity figure (the majors
   * list, fixtures) fill at the quote: the desk does not invent
   * a cost it cannot see.
   */
  function slippagePctFor(row) {
    const liq = row && row.liquidity != null ? Number(row.liquidity) : null;
    if (liq == null || !Number.isFinite(liq)) return null;
    if (liq >= 1_000_000) return 0.1;
    if (liq >= 100_000) return 0.5;
    if (liq >= 10_000) return 1.5;
    return 3;
  }

  /** Fill prices carry no binary dust: 100 × 1.015 is not 101.5 in floats. */
  function roundPrice(n) {
    return Math.round(n * 1e8) / 1e8;
  }

  /**
   * Price one coin, and say what the feed actually said
   * (Audit53):
   *   live    — a row priced above zero: tradable, markable.
   *   dead    — a row a lane actually returned (rows carry the
   *             lane's source stamp) priced at exactly zero:
   *             the market is gone. That is a REPORT, not an
   *             absence — the position marks at 0 and can be
   *             closed at 0. (Behind the chain, a zero reaches
   *             this desk only once the feed's memory confirms
   *             it — two lanes agreeing, or one lane's zero
   *             sustained — and a coin dropped by every lane
   *             arrives as a 'dead-market' row only after a
   *             sustained absence: Audit54's dead-market v2,
   *             lib/marketdata.js. One tick of zero from one
   *             lane never marks a position at 0, so a
   *             finalize in the gap after such a tick grades
   *             the last real mark, not the tick.)
   *   unknown — no row at all, a row with no usable price, or
   *             one of the sourceless stub rows the market
   *             layer serves when every lane is down: the feed
   *             said nothing, and nothing is inferred. A
   *             merely-stale or unanswerable read never zeroes
   *             a position.
   */
  async function priceAndObserve(coinId) {
    const coin = await market.getCoin(coinId);
    if (!coin) return { coin: null, price: null, dead: false };
    const px = coin.current_price;
    if (px > 0) return { coin, price: px, dead: false };
    if (px === 0 && coin.source) return { coin, price: 0, dead: true };
    return { coin: null, price: null, dead: false };
  }

  function observePosition(position, price, ts, coin) {
    // The desk's last look at this position's price — the mark
    // the end grade uses for a position still open at finalize
    // (Audit52 P1-2: unrealized losses were never graded because
    // nothing remembered where an open position stood). A dead
    // market observes at 0, and the zero is a real mark.
    position.lastPrice = price;
    position.lastObservedAt = ts;
    // The 7-day range at this look, remembered with the mark
    // (Audit53): the end grade judges a still-open position at
    // its mark, and it must face the same range a close at that
    // moment would have faced. Batch 1's virtual close graded
    // with NO range, so the range findings (sold the bottom)
    // could never fire on a hold — holding a −50% loser scored
    // 91.5 against the honest close's 88.
    if (coin) {
      const spark = sparkPrices(coin);
      if (spark.length >= 2) {
        const low = Math.min(...spark);
        const high = Math.max(...spark);
        if (high > low) position.lastRange7d = { low, high };
      }
    }
    if (!position.plan) return;
    const { targetPct, stopPct } = position.plan;
    // The trailing stop's memory: the highest price this position
    // has been OBSERVED at. Updated on every observation (trade
    // paths, account reads, the automation engine's sweep) — the
    // engine's trailing check reads it, so the peak is only ever
    // as fresh as the desk's last look, and says so by existing.
    if (position.plan.trailingStopPct != null) {
      const peak = position.peakPrice != null ? position.peakPrice : position.entryPrice;
      if (price > peak) position.peakPrice = price;
      else if (position.peakPrice == null) position.peakPrice = peak;
    }
    const events = position.events || (position.events = []);
    if (stopPct != null && !events.some((e) => e.kind === 'stop-breached')) {
      const stopPrice = position.entryPrice * (1 + stopPct);
      if (price <= stopPrice) {
        events.push({
          ts, kind: 'stop-breached', price, stopPrice,
          overshootPct: Math.round(((stopPrice - price) / position.entryPrice) * 10000) / 100,
        });
      }
    }
    if (targetPct != null && !events.some((e) => e.kind === 'target-reached')) {
      const targetPrice = position.entryPrice * (1 + targetPct);
      if (price >= targetPrice) events.push({ ts, kind: 'target-reached', price, targetPrice });
    }
  }

  /**
   * The snapshot's market context, fetched as ONE concurrent pass:
   * the markets payload and the trending map are independent reads,
   * and the trade paths fetch the coin's own price concurrently
   * with them (see openTradeLocked / closeTradeLocked). This is the
   * sell-speed fix (Eric, 2026-12-15: "takes too long to sell") —
   * the close used to walk price → markets → trending strictly in
   * sequence, each leg a lane round-trip, ~5 s end to end. Nothing
   * here weakens the race fix: the per-account serializer and the
   * post-pricing re-validation in closeTradeLocked are untouched;
   * only the READS overlap, and the snapshot is built from the same
   * three answers as before.
   */
  async function snapshotParts() {
    const [payload, trending] = await Promise.all([market.getMarkets(), market.getTrending()]);
    return { markets: payload.markets, benchmarkBtcChange24h: payload.benchmarkBtcChange24h, trending };
  }

  function snapshotFromParts(account, coin, plan, parts) {
    const priceByCoin = new Map(parts.markets.map((m) => [m.id, m.current_price]));
    priceByCoin.set(coin.id, coin.current_price);
    return buildSnapshot({
      coin,
      price: coin.current_price,
      benchmarkBtcChange24h: parts.benchmarkBtcChange24h,
      trendingRank: parts.trending.get(coin.id) ?? null,
      equity: equityOf(account, priceByCoin),
      cash: account.cash,
      plan,
      at: now(),
    });
  }

  async function snapshotFor(account, coin, plan) {
    return snapshotFromParts(account, coin, plan, await snapshotParts());
  }

  // The smallest plan number the desk accepts (Audit52 P1-7):
  // a target or stop under 1% is inside one hour's noise on
  // nearly everything the desk lists — it scored as NO plan
  // while pretending to be one (a 1e-9 target "plan" graded
  // zero). Micro plans are refused at the door, in words.
  const MIN_PLAN_PCT = 0.01;

  function normalizePlan(input) {
    if (!input) return null;
    // A PROVIDED plan field must be a number (Audit52 P1-14):
    // the old coercion silently dropped or flipped invalid
    // inputs — a mistyped stop became no stop at all, and the
    // trade opened unplanned while the trader believed
    // otherwise. Refuse, in words, instead.
    const field = (name, v) => {
      if (v == null) return null;
      if (typeof v === 'boolean' || typeof v === 'object') {
        throw new AppError('INVALID_TRADE', `${name} must be a number (a fraction: 0.20 for 20%).`);
      }
      const n = Number(v);
      if (!Number.isFinite(n) || (typeof v === 'string' && v.trim() === '')) {
        throw new AppError('INVALID_TRADE', `${name} must be a number (a fraction: 0.20 for 20%).`);
      }
      return n;
    };
    const targetPct = field('Target', input.targetPct);
    const stopRaw = field('Stop', input.stopPct);
    const stopPct = stopRaw == null ? null : -Math.abs(stopRaw); // a stop is a loss: stored negative
    const trailRaw = field('Trailing stop', input.trailingStopPct);
    // A negative trailing stop is REFUSED, not flipped (Audit54):
    // the give-back is a distance below the peak, and a signed
    // value has no second meaning to rescue — the old Math.abs
    // silently turned a fat-fingered −10% into a working 10%
    // trail the trader never asked for. (The stop keeps its
    // sign convention — either sign accepted, stored negative —
    // because trades.test pins it and both signs mean the same
    // stop there. A trail's negative means nothing at all.)
    if (trailRaw != null && trailRaw < 0) {
      throw new AppError('INVALID_TRADE', 'Trailing stop must be a positive give-back below the peak (a fraction: 0.10 for 10%) — a negative trailing stop is refused, not flipped.');
    }
    const trailingStopPct = trailRaw == null ? null : trailRaw; // a trail is a give-back from the peak: stored positive
    if (targetPct == null && stopPct == null && trailingStopPct == null) return null;
    if (targetPct != null && targetPct < MIN_PLAN_PCT) throw new AppError('INVALID_TRADE', 'Target must be a gain of at least 1% (a fraction: 0.20 for 20%) — a smaller target is inside the noise and scores as no plan.');
    if (stopPct != null && !(Math.abs(stopPct) >= MIN_PLAN_PCT && Math.abs(stopPct) <= 1)) throw new AppError('INVALID_TRADE', 'Stop must be a loss between 1% and 100% below entry (a fraction: 0.10 for 10%) — a smaller stop is inside the noise and scores as no plan.');
    if (trailingStopPct != null && !(trailingStopPct >= MIN_PLAN_PCT && trailingStopPct <= 1)) throw new AppError('INVALID_TRADE', 'Trailing stop must be a give-back between 1% and 100% below the peak (a fraction: 0.10 for 10%).');
    return { targetPct, stopPct, trailingStopPct };
  }

  /** The journal reason (UvU's pattern): optional, short, the trader's own words or chip. */
  function normalizeReason(reason) {
    if (reason == null) return null;
    const s = String(reason).trim().slice(0, 140);
    return s || null;
  }

  /** Open (or add to) a position. Returns the stored trade record. */
  async function openTradeLocked(address, { coinId, sizeUsd, targetPct, stopPct, trailingStopPct, reason, meta } = {}) {
    const account = store.accountFor(address);
    if (account.status !== 'intern') throw new AppError('NOT_INTERN', `status is ${account.status} — not an active internship`);
    // The pre-season gate (lib/season.js): before Paper Cycle 1, a
    // regular user can look at everything and start nothing. The
    // check sits inside the account lock, ahead of every other
    // validation, so a pre-season open is refused as pre-season no
    // matter what else is wrong with it. Operators are exempt.
    if (season) season.assertCanTrade(address);
    // Type before use (Audit54): an object-typed coinId used to
    // travel down into the market layer's string machinery and
    // come back as a crash-class error. Refused here, in words,
    // as the client error it is.
    if (typeof coinId !== 'string' || !coinId) throw new AppError('INVALID_TRADE', 'coinId must be a coin id string');
    if (!(sizeUsd > 0) || !Number.isFinite(sizeUsd)) throw new AppError('INVALID_TRADE', 'sizeUsd must be a positive number');
    const plan = normalizePlan({ targetPct, stopPct, trailingStopPct });
    const cleanReason = normalizeReason(reason);
    // Price and snapshot context are independent reads — run them
    // concurrently (the sell-speed pass; see snapshotParts).
    const [{ coin, price, dead }, parts] = await Promise.all([priceAndObserve(coinId), snapshotParts()]);
    if (!coin) throw new AppError('NO_PRICE', `no live price for ${coinId}`);
    // A dead market takes no new money (Audit53): the feed
    // prices the coin at zero, so there is nothing to buy —
    // the refusal that already covered an unpriced coin,
    // with the reason named.
    if (dead) throw new AppError('NO_PRICE', `no live market for ${coinId} — the feed prices it at zero`);
    if (sizeUsd > account.cash) throw new AppError('INSUFFICIENT_CASH', `not enough paper cash — you have $${account.cash.toFixed(2)}`);

    const ts = now();
    const snapshot = snapshotFromParts(account, coin, plan, parts);
    const findings = detectors.openFindings({ account, coinId, sizeUsd, price, plan, snapshot, now: ts });

    // The fill: a buy crosses the spread, filling above the quote
    // by the slippage haircut when the row carries liquidity. The
    // position is carried at the FILL price — entry, lots and the
    // record all agree — while the snapshot/findings above keep
    // reading the quoted market price, which is their subject.
    const slipPct = slippagePctFor(coin);
    const fillPrice = slipPct == null ? price : roundPrice(price * (1 + slipPct / 100));
    const qty = sizeUsd / fillPrice;
    const existing = account.positions.find((p) => p.coinId === coinId);
    if (existing) observePosition(existing, price, ts, coin); // the add's price is an observation too
    if (existing) {
      // Adds blend the entry price; the position keeps the FIRST plan
      // stated for it (the add's plan lives on the add's own record).
      existing.entryPrice = (existing.qty * existing.entryPrice + sizeUsd) / (existing.qty + qty);
      existing.qty += qty;
      existing.lots.push({ ts, qty, price: fillPrice });
    } else {
      account.positions.push({
        id: `pos_${ts.toString(36)}${crypto.randomBytes(3).toString('hex')}`,
        coinId, symbol: coin.symbol, name: coin.name,
        qty, entryPrice: fillPrice, openedAt: ts,
        plan,
        reason: cleanReason,
        peakPrice: plan && plan.trailingStopPct != null ? fillPrice : null,
        lots: [{ ts, qty, price: fillPrice }],
        events: [],
        // The range the desk saw at the open (Audit53) — the
        // finalize mark's range until a later observation
        // replaces it (see observePosition).
        ...(snapshot.range7d ? { lastRange7d: { low: snapshot.range7d.low, high: snapshot.range7d.high } } : {}),
      });
    }
    account.cash -= sizeUsd;

    const record = store.appendTrade(address, {
      ts, type: 'open', coinId, symbol: coin.symbol, name: coin.name,
      sizeUsd, price: fillPrice, qty, plan, snapshot, findings,
      reason: cleanReason,
      ...(slipPct == null ? {} : { slippagePct: slipPct }),
      // Automation provenance (baseline block 3): when an engine —
      // a filled limit order, a due DCA run — placed this trade,
      // the record says which and why. A manual trade carries no
      // trigger at all; the absence is the distinction.
      ...(meta && meta.trigger ? { trigger: meta.trigger } : {}),
      ...(meta && meta.orderId ? { orderId: meta.orderId } : {}),
      ...(meta && meta.dcaId ? { dcaId: meta.dcaId } : {}),
    });
    store.saveAccount();
    return record;
  }

  /** Close all or part of a position. Returns the stored trade record. */
  async function closeTradeLocked(address, { positionId, sellPct = 100, meta } = {}) {
    if (typeof positionId !== 'string' || !positionId) throw new AppError('INVALID_TRADE', 'positionId must be a position id string');
    const account = store.accountFor(address);
    // Closes are NEVER gated (canon; Audit52 P1-3): not by the
    // season, and not by status either. The status check that
    // used to sit here stranded every position still open at
    // finalize — a graded intern (or one routed to TA) held
    // positions they could not close, and the re-sit then wiped
    // them unclosed. Opens are gated; exits never are: no state
    // the account can reach traps a player inside a position.
    const position = account.positions.find((p) => p.id === positionId);
    if (!position) throw new AppError('NOT_FOUND', 'no such open position — it may already be closed');
    if (!Number.isInteger(sellPct) || sellPct < 1 || sellPct > 100) {
      throw new AppError('INVALID_TRADE', 'sellPct must be a whole percent from 1 to 100');
    }
    // The close is deliberately NOT season-gated: the pre-season
    // gate refuses STARTING things, and a player holding a position
    // (an operator, or a test attempt) is never trapped inside it.
    // Price and snapshot context fetch concurrently (sell speed).
    // A DEAD market still closes (Audit53): the feed pricing the
    // coin at zero is the exit price — the position settles at 0
    // rather than trapping its holder in a coin that no longer
    // trades. Only an UNANSWERED price refuses a close.
    const [{ coin, price }, parts] = await Promise.all([priceAndObserve(position.coinId), snapshotParts()]);
    if (!coin) throw new AppError('NO_PRICE', `no live price for ${position.coinId}`);

    const ts = now();
    // The exit moment is itself an observation: a stop crossed or a
    // target touched at the exit price counts as seen.
    observePosition(position, price, ts, coin);

    const fullExit = sellPct >= 100;
    const sellQty = fullExit ? position.qty : position.qty * (sellPct / 100);
    // Money settles in cents. At long-tail prices (a ten-thousandth
    // of a dollar) raw float math leaves sub-cent dust in the
    // proceeds and the P&L — 625,000 × $0.0005 is not exactly
    // $312.50 in binary — and realized P&L that does not reconcile
    // to the cent is a grading bug, not a rounding preference.
    const roundCent = (n) => Math.round(n * 100) / 100;
    // The exit fill: a sell crosses the spread the other way,
    // filling below the quote by the same disclosed haircut.
    const slipPct = slippagePctFor(coin);
    const fillPrice = slipPct == null ? price : roundPrice(price * (1 - slipPct / 100));
    const proceeds = roundCent(sellQty * fillPrice);
    const pnl = roundCent((fillPrice - position.entryPrice) * sellQty);
    // The FRACTION is computed from the unrounded P&L (Audit52
    // P1-8): at long-tail prices the cent-rounded pnl is often
    // $0.00 on a real loss, and the fraction read 0 with it —
    // a dust close at −10% graded 'on plan'. Money settles in
    // cents; fractions never round.
    const pnlFrac = position.entryPrice > 0 ? ((fillPrice - position.entryPrice) * sellQty) / (sellQty * position.entryPrice) : 0;

    const snapshot = snapshotFromParts(account, coin, position.plan, parts);
    const { findings, planVerdict } = detectors.closeFindings({
      position, exitPrice: price, snapshot, pnl, pnlFrac, sellPct, fullExit, now: ts,
      // An engine exit names its trigger so the close is judged
      // as the plan executing, not the trader improvising (P1-1).
      trigger: meta && meta.trigger ? meta.trigger : null,
    });

    // Re-validate against CURRENT state before any money moves. The
    // awaits above are seconds wide; the account lock means desk routes
    // cannot interleave, but a caller that ever reached this apply with
    // stale state must not settle against it: a position that is gone
    // is refused, and a position that shrank below this sale is refused
    // rather than settled at inconsistent amounts. A retried close
    // (double-tap, or the client's proof-recovery re-POST after the
    // original landed) lands here or at the entry check — never at a
    // second credit.
    const current = account.positions.find((p) => p.id === position.id);
    if (!current) {
      throw new AppError('ALREADY_CLOSED', 'that position is already closed — there is nothing left to sell');
    }
    if (current.qty < sellQty - 1e-12) {
      throw new AppError('POSITION_CHANGED', 'that position changed while the sale was pricing — check the desk and try again');
    }

    // Hold time from the lots this sale consumed, FIFO, quantity-weighted.
    if (!Array.isArray(position.lots) || !position.lots.length) {
      position.lots = [{ ts: position.openedAt, qty: position.qty, price: position.entryPrice }];
    }
    let toConsume = sellQty;
    let weightedHold = 0;
    const lots = position.lots.map((l) => ({ ...l }));
    while (toConsume > 1e-12 && lots.length) {
      const lot = lots[0];
      const take = Math.min(lot.qty, toConsume);
      weightedHold += take * (ts - lot.ts);
      lot.qty -= take;
      toConsume -= take;
      if (lot.qty <= 1e-12) lots.shift();
    }
    const holdMs = sellQty > 0 ? weightedHold / sellQty : ts - position.openedAt;

    account.cash += proceeds;
    account.realized += pnl;
    if (fullExit) {
      account.positions = account.positions.filter((p) => p.id !== position.id);
    } else {
      position.qty -= sellQty;
      position.lots = lots;
    }

    const record = store.appendTrade(address, {
      ts, type: 'close', coinId: position.coinId, symbol: position.symbol, name: position.name,
      sizeUsd: proceeds, price: fillPrice, qty: sellQty, sellPct, fullExit,
      ...(slipPct == null ? {} : { slippagePct: slipPct }),
      entrySizeUsd: sellQty * position.entryPrice, // the sizing-up detector's yardstick
      pnl, holdMs, plan: position.plan, planVerdict, snapshot, findings,
      // Automation provenance, as on opens: an engine exit (the
      // plan executing — stop-loss, take-profit, trailing stop)
      // names its trigger on the record.
      ...(meta && meta.trigger ? { trigger: meta.trigger } : {}),
    });
    store.saveAccount();
    return record;
  }

  /** Refresh plan events on the player's own open positions at current prices. */
  async function observeOwnPositions(address) {
    const account = store.accountFor(address);
    const ts = now();
    for (const p of account.positions) {
      // A dead market is an observation too (Audit53): the
      // position's mark goes to zero, so the end grade sees
      // the rug — an unobserved death was invisible to it.
      const { coin, price, dead } = await priceAndObserve(p.coinId);
      if (coin && (price > 0 || dead)) observePosition(p, price, ts, coin);
    }
    store.saveAccount();
    return account.positions;
  }

  /**
   * Pre-buy flags (Eric, 2026-12-15: "it doesn't flag you before you
   * buy the way UvU does"). The SAME detectors that score an open at
   * execution time, run BEFORE the trade exists: price the coin,
   * build the snapshot the open would freeze, and read the findings
   * off it. Nothing is written — no record, no cash movement, no
   * position events; the account is only read. Advisory by design:
   * the ticket shows the flags and the trade stays placeable. The
   * season gate does not apply here — a warning is not a trade, and
   * pre-season the flags are part of the showroom.
   */
  async function previewOpen(address, { coinId, sizeUsd, targetPct, stopPct, trailingStopPct } = {}) {
    const account = store.accountFor(address);
    if (!(sizeUsd > 0) || !Number.isFinite(sizeUsd)) return { findings: [], price: null };
    if (typeof coinId !== 'string' || !coinId) return { findings: [], price: null }; // a non-string id previews nothing (Audit54)
    let plan = null;
    try { plan = normalizePlan({ targetPct, stopPct, trailingStopPct }); } catch { plan = null; }
    const { coin, price } = await priceAndObserve(coinId);
    if (!coin || !(price > 0)) return { findings: [], price: null }; // no live price — or a dead one — previews nothing
    const snapshot = await snapshotFor(account, coin, plan);
    const findings = detectors.openFindings({ account, coinId, sizeUsd, price, plan, snapshot, now: now() });
    return { findings, price, slippagePct: slippagePctFor(coin), coin: { id: coin.id, name: coin.name, symbol: coin.symbol } };
  }

  /**
   * Open positions marked at current prices (baseline block 7):
   * copies carrying currentPrice + unrealised PnL — computed for
   * display, never persisted onto the stored position.
   */
  async function markPositions(address) {
    const account = store.accountFor(address);
    const out = [];
    for (const p of account.positions) {
      let currentPrice = null;
      try {
        // A feed-reported zero marks at zero (Audit53); an
        // unanswered price marks as unknown, never zero.
        const look = await priceAndObserve(p.coinId);
        if (look.coin && (look.price > 0 || look.dead)) currentPrice = look.price;
      } catch { /* an unpriced position marks as unknown, not zero */ }
      const unrealisedPnl = currentPrice == null ? null
        : Math.round((currentPrice - p.entryPrice) * p.qty * 100) / 100;
      const unrealisedPct = currentPrice == null || !(p.entryPrice > 0) ? null
        : Math.round(((currentPrice - p.entryPrice) / p.entryPrice) * 10000) / 100;
      out.push({ ...p, currentPrice, unrealisedPnl, unrealisedPct });
    }
    return out;
  }

  // Public surface: every money-moving call runs under the account
  // lock, so a position can never be sold beyond what remains and cash
  // can never be debited past what is on hand, no matter how the
  // requests interleave.
  async function openTrade(address, input) {
    return withAccountLock(address, () => openTradeLocked(address, input));
  }

  async function closeTrade(address, input) {
    return withAccountLock(address, () => closeTradeLocked(address, input));
  }

  // withAccountLock is exported for the one other writer that
  // must be indivisible from the trades it judges: finalize
  // (lib/internship.js, Audit53) runs inside it, so the grade
  // can never be computed across a trade still in flight.
  return { openTrade, closeTrade, observeOwnPositions, previewOpen, markPositions, equityOf, normalizePlan, normalizeReason, slippagePctFor, withAccountLock };
}

module.exports = { createDesk, equityOf };
