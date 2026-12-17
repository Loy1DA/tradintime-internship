'use strict';
/**
 * The Phoenix lane (WS2, 2026-12-17): a keyless READ of the
 * SOL perpetual on Phoenix (Ellipsis Labs' on-chain perps
 * exchange on Solana), from perp-api.phoenix.trade:
 *
 *   - the L2 orderbook snapshot (bids/asks as price/size
 *     tuples, with the Solana slot it was read at),
 *   - the mark price,
 *   - the funding history — the latest entry is the current
 *     rate, carried VERBATIM as the API's own
 *     fundingRatePercentage (the lane does not reinterpret
 *     another venue's units).
 *
 * Rate limits are unpublished, so the read is cached gently
 * (60 s) and composed of exactly three calls. It surfaces at
 * /api/markets/perp and in /api/health — market data for the
 * diligence-minded, labeled as Phoenix's perp market and
 * nothing else: it never prices a spot trade, never joins the
 * price chain, and a failed read says unavailable rather than
 * serving a stale snapshot as fresh (past the cache, a failed
 * refresh serves the last snapshot LABELED stale).
 */
const { createHealthTracker, fetchJson } = require('./lane');

const BASE = 'https://perp-api.phoenix.trade';
const CACHE_MS = 60_000;

const num = (v) => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

function createPhoenixLane({ fetchImpl = (...a) => fetch(...a), now = () => Date.now(), timeoutMs, cacheMs = CACHE_MS } = {}) {
  const health = createHealthTracker({ now });
  const opts = timeoutMs ? { timeoutMs } : {};
  let cache = null; // { at, snapshot }

  async function fetchSnapshot(symbol) {
    const [book, mark, funding] = await Promise.all([
      fetchJson(fetchImpl, `${BASE}/v1/view/orderbook/${symbol}`, opts),
      fetchJson(fetchImpl, `${BASE}/v1/market/${symbol}/mark-price`, opts),
      fetchJson(fetchImpl, `${BASE}/v1/funding/${symbol}/rates`, opts),
    ]);
    const bids = Array.isArray(book && book.bids) ? book.bids : [];
    const asks = Array.isArray(book && book.asks) ? book.asks : [];
    const bestBid = bids.length ? num(bids[0][0]) : null;
    const bestAsk = asks.length ? num(asks[0][0]) : null;
    const depth = (levels) => levels.slice(0, 5).reduce((sum, l) => sum + (num(l[1]) || 0), 0);
    const rates = Array.isArray(funding && funding.rates) ? funding.rates : [];
    const latest = rates.length ? rates[rates.length - 1] : null;
    return {
      available: true, stale: false, source: 'phoenix',
      symbol: `${symbol}-PERP`, venueSymbol: symbol,
      markPrice: mark && mark.markPrice ? num(mark.markPrice.price) : null,
      bestBid, bestAsk,
      spreadBps: bestBid != null && bestAsk != null && bestBid > 0
        ? Math.round(((bestAsk - bestBid) / bestBid) * 10_000 * 100) / 100 : null,
      bidLevels: bids.length, askLevels: asks.length,
      bidDepthTop5: Math.round(depth(bids) * 100) / 100,
      askDepthTop5: Math.round(depth(asks) * 100) / 100,
      fundingRatePercentage: latest ? num(latest.fundingRatePercentage) : null,
      fundingAt: latest && num(latest.timestamp) != null ? new Date(num(latest.timestamp) * 1000).toISOString() : null,
      slot: book ? num(book.slot) : null,
      at: new Date(now()).toISOString(),
    };
  }

  /** The SOL-PERP snapshot, gently cached; failures degrade honestly. */
  async function perpSnapshot(symbol = 'SOL') {
    if (cache && cache.symbol === symbol && now() - cache.at < cacheMs) return cache.snapshot;
    try {
      const snapshot = await fetchSnapshot(symbol);
      cache = { at: now(), symbol, snapshot };
      health.succeed();
      return snapshot;
    } catch (err) {
      health.fail(err);
      if (cache && cache.symbol === symbol) return { ...cache.snapshot, stale: true };
      return {
        available: false, stale: false, source: 'phoenix', symbol: `${symbol}-PERP`,
        markPrice: null, bestBid: null, bestAsk: null, at: null,
      };
    }
  }

  return {
    name: 'phoenix',
    perpSnapshot,
    health: () => health.snapshot(),
  };
}

module.exports = { createPhoenixLane };
