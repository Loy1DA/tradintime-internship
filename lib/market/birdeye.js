'use strict';
/**
 * Birdeye lane (baseline block 8) — env-gated like the Solana
 * Tracker lane: BIRDEYE_API_KEY arms it; without the key it is
 * never called and reports 'off'. Its one job in the baseline is
 * depth behind the chart: when GeckoTerminal has no candles for
 * a mint, Birdeye's OHLCV is the fallback — real traded candles
 * from a second source, labeled 'birdeye' on the payload, never
 * silently merged with another lane's series.
 */

const BIRDEYE_BASE = 'https://public-api.birdeye.so';
const CACHE_MS = 5 * 60_000;
const TF_SECONDS = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const TF_LIMIT = { '15m': 96, '1h': 168, '4h': 168, '1d': 120 };

function createBirdeyeLane({
  apiKey = process.env.BIRDEYE_API_KEY || '',
  fetchImpl = (...a) => fetch(...a),
  now = () => Date.now(),
  base = BIRDEYE_BASE,
  cacheMs = CACHE_MS,
} = {}) {
  const cache = new Map(); // `${mint}|${tf}` → { at, candles|null }

  function configured() { return Boolean(apiKey); }

  async function candlesForMint(mint, tf = '1h') {
    if (!apiKey || !mint) return null;
    const tfKey = TF_SECONDS[tf] ? tf : '1h';
    const key = `${mint}|${tfKey}`;
    const hit = cache.get(key);
    if (hit && now() - hit.at < cacheMs) return hit.candles;
    let candles = null;
    try {
      const span = TF_SECONDS[tfKey] * TF_LIMIT[tfKey];
      const to = Math.floor(now() / 1000);
      const from = to - span;
      const url = `${base}/defi/ohlcv?address=${encodeURIComponent(mint)}&type=${tfKey}&time_from=${from}&time_to=${to}`;
      const res = await fetchImpl(url, {
        headers: { 'X-API-KEY': apiKey, 'x-chain': 'solana', accept: 'application/json' },
      });
      if (!res || !res.ok) throw new Error(`birdeye http ${res && res.status}`);
      const body = await res.json();
      const items = body && body.data && Array.isArray(body.data.items) ? body.data.items : [];
      const parsed = items
        .map((it) => ({
          t: Number(it.unixTime) * 1000,
          o: Number(it.o), h: Number(it.h), l: Number(it.l), c: Number(it.c),
          v: Number(it.v) || 0,
        }))
        .filter((cd) => Number.isFinite(cd.t) && cd.o > 0 && cd.h > 0 && cd.l > 0 && cd.c > 0)
        .sort((a, b) => a.t - b.t);
      candles = parsed.length ? parsed : null;
    } catch { candles = null; }
    cache.set(key, { at: now(), candles });
    return candles;
  }

  function health() {
    return configured() ? 'configured' : 'off';
  }

  return { configured, candlesForMint, health };
}

module.exports = { createBirdeyeLane, BIRDEYE_BASE };
