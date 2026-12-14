'use strict';
/**
 * DexScreener lane — DEX pair prices for the long tail
 * (Workstream B, step 1). Keyless.
 *
 * Where Jupiter and Pyth have no answer, DexScreener reads the
 * actual Solana DEX pairs. By mint it uses the token-pairs endpoint;
 * without a mint it searches by symbol — and a symbol proves
 * nothing on its own, so a searched pair is accepted only when its
 * identity checks out against the coin it would price: the pair's
 * token name must match the coin's name, and when both sides carry
 * a market cap the caps must sit in the same band (a same-ticker
 * namesake on Solana is a different asset at a different price).
 * Either way the deepest-liquidity pair wins: the thinnest pair's
 * price is the easiest to push around, and the desk does not quote
 * it.
 *
 * Lookups are per coin and the endpoint is a shared public pool, so
 * the lane caps how many contexts it will chase per pass
 * (DEX_MAX_LOOKUPS); the chain asks it only about coins no earlier
 * lane could price, and CoinGecko closes the chain behind it.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('./lane');

const DEX_MAX_LOOKUPS = 30;

function createDexScreenerLane({
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  base = 'https://api.dexscreener.com',
  maxLookups = DEX_MAX_LOOKUPS,
} = {}) {
  const health = createHealthTracker({ now });

  /** Identity gate for searched pairs (see the header): name must match; caps must band. */
  function sameAsset(ctx, pair) {
    const base = pair.baseToken || {};
    if (ctx.name && base.name && String(base.name).toLowerCase() !== ctx.name.toLowerCase()) return false;
    const pairCap = Number(pair.marketCap || pair.fdv);
    if (ctx.marketCap && pairCap > 0) {
      const ratio = pairCap / ctx.marketCap;
      if (!(ratio >= 0.01 && ratio <= 100)) return false;
    }
    return true;
  }

  function bestPair(pairs, ctx, byMint) {
    const symbol = ctx.symbol ? String(ctx.symbol).toLowerCase() : null;
    const usable = (Array.isArray(pairs) ? pairs : []).filter((p) =>
      p && p.chainId === 'solana' && Number(p.priceUsd) > 0 &&
      (!symbol || String(p.baseToken && p.baseToken.symbol || '').toLowerCase() === symbol) &&
      (byMint || sameAsset(ctx, p)));
    if (!usable.length) return null;
    usable.sort((a, b) => (Number(b.liquidity && b.liquidity.usd) || 0) - (Number(a.liquidity && a.liquidity.usd) || 0));
    const top = usable[0];
    return {
      price: Number(top.priceUsd),
      change24h: top.priceChange && top.priceChange.h24 != null ? Number(top.priceChange.h24) : null,
    };
  }

  async function priceOne(ctx) {
    if (ctx.mint) {
      const j = await fetchJson(fetchImpl, `${base}/token-pairs/v1/solana/${encodeURIComponent(ctx.mint)}`, { timeoutMs });
      return bestPair(j, ctx, true); // a mint is an identity; no further proof needed
    }
    if (ctx.symbol) {
      const j = await fetchJson(fetchImpl, `${base}/latest/dex/search?q=${encodeURIComponent(ctx.symbol)}`, { timeoutMs });
      return bestPair(j && j.pairs, ctx, false);
    }
    return null;
  }

  async function priceMany(ctxs) {
    const out = new Map();
    for (const ctx of ctxs.slice(0, maxLookups)) {
      try {
        const hit = await priceOne(ctx);
        if (hit) { out.set(ctx.id, hit); health.succeed(); }
      } catch (err) { health.fail(err); /* one bad lookup never sinks the pass */ }
    }
    return out;
  }

  async function list() { return []; } // DexScreener supplies prices, not a universe

  return { name: 'dexscreener', list, priceMany, health: () => health.snapshot() };
}

module.exports = { createDexScreenerLane, DEX_MAX_LOOKUPS };
