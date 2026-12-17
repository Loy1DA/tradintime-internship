'use strict';
/**
 * Cielo lane — an env-gated lane in the Solana Tracker /
 * Birdeye shape: CIELO_API_KEY in the environment arms it;
 * without the key the lane reports itself off, is never called,
 * and the diligence panel simply has no Cielo section
 * (graceful absence: the baseline is complete without it; this
 * lane only deepens it).
 *
 * What it adds when armed: recent on-chain activity for a
 * token, read off Cielo's decoded feed (GET /api/v1/feed,
 * X-API-KEY header) and summarized into plain facts — how many
 * of the returned swaps were buys / sells, how many distinct
 * wallets made them, and the USD that moved. The free plan
 * (5,000 credits/month) covers /feed and /chains only, so the
 * lane calls nothing else; the query stays narrow (one chain,
 * one tx type = 3 credits) and never sets includeMarketCap,
 * which would double the cost. A read is cached for 30
 * minutes. An empty window reads as no activity section at
 * all — absence stays absence.
 */

const CIELO_BASE = 'https://api.cielo.finance';
const CACHE_MS = 30 * 60_000;

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function createCieloLane({
  apiKey = process.env.CIELO_API_KEY || '',
  fetchImpl = (...a) => fetch(...a),
  now = () => Date.now(),
  base = CIELO_BASE,
  cacheMs = CACHE_MS,
} = {}) {
  const cache = new Map(); // mint → { at, activity|null }

  function configured() { return Boolean(apiKey); }

  async function tokenActivity(mint) {
    if (!apiKey || !mint) return null;
    const hit = cache.get(mint);
    if (hit && now() - hit.at < cacheMs) return hit.activity;
    let activity = null;
    try {
      const params = new URLSearchParams({
        tokens: mint, chains: 'solana', txTypes: 'swap', limit: '20',
      });
      const res = await fetchImpl(`${base}/api/v1/feed?${params.toString()}`, {
        headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
      });
      if (!res || !res.ok) throw new Error(`cielo http ${res && res.status}`);
      const body = await res.json();
      const items = body && body.data && Array.isArray(body.data.items) ? body.data.items : [];
      const swaps = items.filter((it) => it && typeof it === 'object');
      if (swaps.length) {
        const wallets = new Set();
        let buyCount = 0;
        let sellCount = 0;
        let totalUsd = null;
        let newestTimestampMs = null;
        for (const it of swaps) {
          if (typeof it.wallet === 'string' && it.wallet) wallets.add(it.wallet);
          if (it.is_sell === true) sellCount++;
          else if (it.is_sell === false) buyCount++;
          const usd = numOrNull(it.token1_amount_usd) ?? numOrNull(it.token0_amount_usd);
          if (usd != null) totalUsd = (totalUsd ?? 0) + usd;
          const ts = numOrNull(it.timestamp);
          if (ts != null) {
            const ms = ts * 1000;
            if (newestTimestampMs == null || ms > newestTimestampMs) newestTimestampMs = ms;
          }
        }
        activity = {
          swapCount: swaps.length,
          buyCount,
          sellCount,
          distinctWallets: wallets.size,
          totalUsd,
          newestTimestampMs,
        };
      }
    } catch { activity = null; }
    cache.set(mint, { at: now(), activity });
    return activity;
  }

  function health() {
    return configured() ? 'configured' : 'off';
  }

  return { configured, tokenActivity, health };
}

module.exports = { createCieloLane, CIELO_BASE };
