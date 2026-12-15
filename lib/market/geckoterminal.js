'use strict';
/**
 * GeckoTerminal lane — per-token OHLCV history (added 2026-12-14 on
 * Eric's ruling: park Pyth, add both lanes; API audit gap #6).
 *
 * This is a HISTORY lane, not a price lane: it never prices a coin
 * and never joins the PRICE_PROVIDERS walk. Its one job is the
 * 7-day hourly price history the snapshot's volatility math runs
 * on. CoinGecko rows carry that history natively (their sparkline);
 * Jupiter and DexScreener rows arrive with an empty one, which left
 * the volatility detectors silent on exactly the long-tail tokens
 * the all-coins universe is made of. GeckoTerminal — CoinGecko's
 * on-chain API, the same dataset sold as CoinGecko's /onchain
 * endpoints — serves hourly candles per pool, keyless, at roughly
 * 30 calls/minute. The chain asks this lane to fill the sparkline
 * of a mint-resolved row that has none, and the filled row is
 * labeled `sparklineSource: 'geckoterminal'` beside the `source`
 * label that names its pricing lane — provenance for the history
 * exactly as for the price.
 *
 * API shape (v2, keyless):
 *   GET {base}/api/v2/networks/solana/tokens/{mint}/pools
 *     → data: [{ attributes: { address, reserve_in_usd, … } }]
 *   GET {base}/api/v2/networks/solana/pools/{pool}/ohlcv/hour
 *         ?aggregate=1&limit=168&currency=usd
 *     → data.attributes.ohlcv_list: [[ts, o, h, l, c, v], …] newest first
 * The deepest pool (highest reserve) is the history of record: the
 * thinnest pool's candles are the easiest to push around, the same
 * reasoning the DexScreener lane prices by.
 *
 * Discipline, in the house pattern: the free tier is a shared pool,
 * so the lane keeps a hard trailing-window cap on its own calls
 * (GT_RATE_PER_MIN, under the published ~30/min) — past the cap it
 * answers "not now" instead of queueing or bursting — plus a
 * per-pass fill budget the chain spends from (GT_FILL_BUDGET), a
 * long pool-resolution cache (a token's deepest pool changes
 * slowly), and a shorter history cache. A failed or capped lookup
 * is an absence, never an error: the row keeps its empty sparkline
 * and the detectors stay quiet, exactly as they do today.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('./lane');

const GT_BASE = 'https://api.geckoterminal.com';
const GT_HISTORY_POINTS = 168; // 7 days of hourly candles — the sparkline's own span
const GT_POOL_CACHE_MS = 6 * 3_600_000; // 6 h — pool resolution changes slowly (the RugCheck cache discipline)
const GT_HISTORY_CACHE_MS = 1_800_000; // 30 min — history is history; it does not need the desk's 60 s pulse
const GT_FAIL_CACHE_MS = 300_000; // a failure or absence is retried after 5 min, not hammered
const GT_RATE_PER_MIN = 24; // trailing-window self-cap, under the keyless tier's ~30/min
const GT_FILL_BUDGET = 6; // rows filled per chain payload build — coverage converges across builds

/**
 * Chart timeframes (baseline block 2): the GT ohlcv endpoint's own
 * vocabulary — a timeframe unit plus an aggregate. 15m spans a day,
 * 1h the sparkline's own week, 4h a month, 1d four months.
 */
const GT_TIMEFRAMES = {
  '15m': { unit: 'minute', aggregate: 15, limit: 96 },
  '1h': { unit: 'hour', aggregate: 1, limit: GT_HISTORY_POINTS },
  '4h': { unit: 'hour', aggregate: 4, limit: 168 },
  '1d': { unit: 'day', aggregate: 1, limit: 120 },
};
const GT_TIMEFRAME_DEFAULT = '1h';

function createGeckoTerminalLane({
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  base = GT_BASE,
  poolCacheMs = GT_POOL_CACHE_MS,
  historyCacheMs = GT_HISTORY_CACHE_MS,
  failCacheMs = GT_FAIL_CACHE_MS,
  ratePerMin = GT_RATE_PER_MIN,
  points = GT_HISTORY_POINTS,
} = {}) {
  const health = createHealthTracker({ now });
  const poolCache = new Map(); // mint → { at, pool|null }
  const historyCache = new Map(); // mint → { at, prices|null }
  const candleCache = new Map(); // `${mint}|${tf}` → { at, candles|null }
  const callTimes = []; // trailing-window call ledger (this lane's own calls only)

  /** Spend one call from the trailing-window budget, or refuse. */
  function spendCall() {
    const cutoff = now() - 60_000;
    while (callTimes.length && callTimes[0] <= cutoff) callTimes.shift();
    if (callTimes.length >= ratePerMin) return false;
    callTimes.push(now());
    return true;
  }

  /** The token's deepest Solana pool address, or null. Cached both ways. */
  async function poolForMint(mint) {
    const entry = poolCache.get(mint);
    if (entry && now() - entry.at < (entry.pool ? poolCacheMs : failCacheMs)) return entry.pool;
    if (!spendCall()) return entry ? entry.pool : null;
    try {
      const j = await fetchJson(fetchImpl, `${base}/api/v2/networks/solana/tokens/${encodeURIComponent(mint)}/pools`, { timeoutMs });
      health.succeed();
      const pools = (Array.isArray(j && j.data) ? j.data : [])
        .map((p) => p && p.attributes)
        .filter((a) => a && a.address)
        .sort((a, b) => (Number(b.reserve_in_usd) || 0) - (Number(a.reserve_in_usd) || 0));
      const pool = pools.length ? String(pools[0].address) : null;
      poolCache.set(mint, { at: now(), pool });
      return pool;
    } catch (err) {
      health.fail(err);
      poolCache.set(mint, { at: now(), pool: entry ? entry.pool : null });
      return entry ? entry.pool : null;
    }
  }

  /**
   * Full OHLCV candles for one mint at one timeframe, oldest →
   * newest: [{ t (ms), o, h, l, c, v }] (§2 #6 — the lane used to
   * keep only the closes and discard the rest of every candle).
   * Same discipline as the history read: deepest pool, trailing-
   * window rate cap, cache on success AND absence, failure serves
   * the last good set or null. Never throws.
   */
  async function candlesForMint(mint, tfKey = GT_TIMEFRAME_DEFAULT) {
    if (!mint) return null;
    const tf = GT_TIMEFRAMES[tfKey] || GT_TIMEFRAMES[GT_TIMEFRAME_DEFAULT];
    const key = `${mint}|${tfKey in GT_TIMEFRAMES ? tfKey : GT_TIMEFRAME_DEFAULT}`;
    const entry = candleCache.get(key);
    if (entry && now() - entry.at < (entry.candles ? historyCacheMs : failCacheMs)) return entry.candles;
    const pool = await poolForMint(mint);
    if (!pool) {
      candleCache.set(key, { at: now(), candles: null });
      return null;
    }
    if (!spendCall()) return entry ? entry.candles : null;
    try {
      const limit = tf.unit === 'hour' && tf.aggregate === 1 ? points : tf.limit;
      const j = await fetchJson(fetchImpl,
        `${base}/api/v2/networks/solana/pools/${encodeURIComponent(pool)}/ohlcv/${tf.unit}?aggregate=${tf.aggregate}&limit=${limit}&currency=usd`,
        { timeoutMs });
      health.succeed();
      const list = j && j.data && j.data.attributes && Array.isArray(j.data.attributes.ohlcv_list)
        ? j.data.attributes.ohlcv_list : [];
      const candles = list
        .filter((c) => Array.isArray(c) && Number(c[4]) > 0)
        .map((c) => ({
          t: Number(c[0]) * 1000,
          o: Number(c[1]), h: Number(c[2]), l: Number(c[3]), c: Number(c[4]),
          v: Number.isFinite(Number(c[5])) ? Number(c[5]) : 0,
        }))
        .filter((c) => Number.isFinite(c.t) && c.o > 0 && c.h > 0 && c.l > 0)
        .reverse(); // the API answers newest first; a chart runs oldest → newest
      const out = candles.length >= 2 ? candles : null;
      candleCache.set(key, { at: now(), candles: out });
      return out;
    } catch (err) {
      health.fail(err);
      candleCache.set(key, { at: now(), candles: entry ? entry.candles : null });
      return entry ? entry.candles : null;
    }
  }

  /**
   * Hourly closes for the last 7 days, oldest → newest (the
   * sparkline's own order), or null. Needs at least two points to
   * be a history at all — the snapshot's rule, not a new one.
   * Reads through the candle cache: the closes ARE the 1h candles'
   * closes, so the history fill and the chart share one fetch.
   */
  async function historyForMint(mint) {
    if (!mint) return null;
    const entry = historyCache.get(mint);
    if (entry && now() - entry.at < (entry.prices ? historyCacheMs : failCacheMs)) return entry.prices;
    const candles = await candlesForMint(mint, '1h');
    const prices = candles && candles.length >= 2 ? candles.map((c) => c.c) : null;
    historyCache.set(mint, { at: now(), prices });
    return prices;
  }

  /**
   * Fill one row's empty sparkline from this lane, in place, and
   * label the history's provenance. Returns true when the row
   * carries a GeckoTerminal history afterwards. A row that already
   * has a history is never overwritten — CoinGecko's own sparkline
   * stays CoinGecko's.
   */
  async function fillRow(row, mint) {
    if (!row || !mint) return false;
    const spark = row.sparkline_in_7d && Array.isArray(row.sparkline_in_7d.price) ? row.sparkline_in_7d.price : [];
    if (spark.length >= 2) return false;
    const prices = await historyForMint(mint);
    if (!prices) return false;
    row.sparkline_in_7d = { price: prices.slice() };
    row.sparklineSource = 'geckoterminal';
    return true;
  }

  return { name: 'geckoterminal', poolForMint, historyForMint, candlesForMint, fillRow, health: () => health.snapshot() };
}

module.exports = {
  createGeckoTerminalLane,
  GT_BASE, GT_HISTORY_POINTS, GT_POOL_CACHE_MS, GT_HISTORY_CACHE_MS,
  GT_FAIL_CACHE_MS, GT_RATE_PER_MIN, GT_FILL_BUDGET,
  GT_TIMEFRAMES, GT_TIMEFRAME_DEFAULT,
};
