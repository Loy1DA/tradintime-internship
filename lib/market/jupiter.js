'use strict';
/**
 * Jupiter lane — head of the price chain (Workstream B, step 1).
 *
 * Jupiter is Solana's own aggregator, so its prices are the desk's
 * first source for Solana tokens. Two keyless-or-keyed surfaces:
 *
 *   - Tokens API v2 (https://api.jup.ag/tokens/v2, keyless via
 *     lite-api.jup.ag): category lists — toporganicscore (includes
 *     the majors) and toptraded — whose token objects already carry
 *     usdPrice, liquidity and 24h stats. This is the lane's universe:
 *     the Solana long tail CoinGecko's top-250 never reaches.
 *   - Price API v3 (…/price/v3?ids=<mints>): batched prices by mint.
 *
 * JUPITER_API_KEY is optional: without it the lane runs on the
 * keyless lite host; with it, on api.jup.ag with an x-api-key header
 * (the var upgrades the lane, it does not switch it on).
 *
 * The liquidity floor (JUPITER_MIN_LIQUIDITY_USD) gates which Jupiter
 * tokens join the desk's tradable universe as their own rows. It is a
 * config constant, not behavior: Eric's final depth ruling is still
 * open, so the floor and the list sizes live in one place and tune
 * without code changes anywhere else. Tokens under the floor still
 * resolve mints for pricing CoinGecko rows — the floor gates the
 * universe, not the price feed.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('./lane');

const JUPITER_MIN_LIQUIDITY_USD = 50_000;
const JUPITER_LIST_LIMIT = 100; // per category list
const JUPITER_LIST_CACHE_MS = 300_000; // the lite host is ~0.5 req/s keyless; lists are not chatty
const PRICE_BATCH = 50; // Price v3 ids per call

/**
 * Is this Jupiter token the same asset as a coin described by
 * { name, marketCap }? Symbol alone proves nothing — any Solana
 * token can call itself BTC, and a bridged namesake trades at a
 * namesake's price, not Bitcoin's. When both sides carry a market
 * cap, the caps must sit in the same band (a wrapped namesake is
 * orders of magnitude smaller); otherwise the names must match
 * exactly. Exported for the chain's merge step, which applies the
 * same gate before recording a mint for a CoinGecko row.
 */
function tokenMatchesCoin(coin, t) {
  if (coin.marketCap && t.marketCap) {
    const ratio = t.marketCap / coin.marketCap;
    return ratio >= 0.01 && ratio <= 100;
  }
  return Boolean(coin.name && t.name && String(coin.name).toLowerCase() === String(t.name).toLowerCase());
}

function createJupiterLane({
  apiKey = process.env.JUPITER_API_KEY || '',
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  listCacheMs = JUPITER_LIST_CACHE_MS,
  minLiquidityUsd = JUPITER_MIN_LIQUIDITY_USD,
  listLimit = JUPITER_LIST_LIMIT,
} = {}) {
  const base = apiKey ? 'https://api.jup.ag' : 'https://lite-api.jup.ag';
  const health = createHealthTracker({ now });
  const headers = () => (apiKey ? { 'x-api-key': apiKey, accept: 'application/json' } : { accept: 'application/json' });

  let listCache = { at: 0, tokens: null }; // every token seen, floor or not
  let priceCache = new Map(); // mint → { at, price, change24h }

  function normalizeToken(t) {
    if (!t || !t.id || !(Number(t.usdPrice) > 0)) return null;
    const stats = t.stats24h || {};
    return {
      mint: String(t.id),
      symbol: String(t.symbol || '').toLowerCase(),
      name: String(t.name || t.symbol || t.id),
      price: Number(t.usdPrice),
      change24h: stats.priceChange != null && Number.isFinite(Number(stats.priceChange)) ? Number(stats.priceChange) : null,
      liquidity: t.liquidity != null && Number.isFinite(Number(t.liquidity)) ? Number(t.liquidity) : null,
      marketCap: t.mcap != null && Number.isFinite(Number(t.mcap)) ? Number(t.mcap) : null,
    };
  }

  /** The lane's full token index (both category lists merged by mint). */
  async function universe() {
    if (listCache.tokens && now() - listCache.at < listCacheMs) return listCache.tokens;
    try {
      const lists = await Promise.all(['toporganicscore', 'toptraded'].map((cat) =>
        fetchJson(fetchImpl, `${base}/tokens/v2/${cat}/24h?limit=${listLimit}`, { headers: headers(), timeoutMs })));
      const byMint = new Map();
      for (const list of lists) {
        for (const raw of Array.isArray(list) ? list : []) {
          const tok = normalizeToken(raw);
          if (tok && !byMint.has(tok.mint)) byMint.set(tok.mint, tok);
        }
      }
      if (!byMint.size) throw new Error('Jupiter returned no tokens');
      listCache = { at: now(), tokens: [...byMint.values()] };
      health.succeed();
      return listCache.tokens;
    } catch (err) {
      health.fail(err);
      if (listCache.tokens) return listCache.tokens; // last good list beats no list
      throw err;
    }
  }

  /** Standalone rows for the desk universe: floored, priced, labeled. */
  async function list() {
    const tokens = await universe();
    return tokens
      .filter((t) => t.liquidity != null && t.liquidity >= minLiquidityUsd)
      .map((t) => ({
        id: t.mint, symbol: t.symbol, name: t.name,
        current_price: t.price, price_change_percentage_24h: t.change24h,
        market_cap_rank: null, market_cap: t.marketCap, liquidity: t.liquidity,
        sparkline_in_7d: { price: [] }, source: 'jupiter',
      }));
  }

  /** Resolve a context to a mint: explicit mint, the row's own id, or a proven symbol match. */
  async function mintFor(ctx, tokens) {
    if (ctx.mint) return ctx.mint;
    if (ctx.id && tokens.some((t) => t.mint === ctx.id)) return ctx.id;
    if (ctx.symbol) {
      const candidates = tokens.filter((t) => t.symbol === String(ctx.symbol).toLowerCase() && tokenMatchesCoin(ctx, t));
      candidates.sort((a, b) => (b.marketCap || 0) - (a.marketCap || 0));
      if (candidates.length) return candidates[0].mint;
    }
    return null;
  }

  /**
   * Prices for many contexts. The cached token list answers first
   * (it already carries prices); anything missing goes to Price v3
   * in batches. Returns Map ctx.id → { price, change24h }.
   */
  async function priceMany(ctxs) {
    const out = new Map();
    if (!ctxs.length) return out;
    let tokens;
    try { tokens = await universe(); } catch { return out; }
    const byMint = new Map(tokens.map((t) => [t.mint, t]));
    const want = new Map(); // mint → ctx
    for (const ctx of ctxs) {
      const mint = await mintFor(ctx, tokens);
      if (mint && !want.has(mint)) want.set(mint, ctx);
    }
    const missing = [];
    for (const [mint, ctx] of want) {
      const fromList = byMint.get(mint);
      if (fromList) { out.set(ctx.id, { price: fromList.price, change24h: fromList.change24h }); continue; }
      const cached = priceCache.get(mint);
      if (cached && now() - cached.at < 30_000) { out.set(ctx.id, { price: cached.price, change24h: cached.change24h }); continue; }
      missing.push(mint);
    }
    for (let i = 0; i < missing.length; i += PRICE_BATCH) {
      const batch = missing.slice(i, i + PRICE_BATCH);
      try {
        const j = await fetchJson(fetchImpl, `${base}/price/v3?ids=${batch.map(encodeURIComponent).join(',')}`, { headers: headers(), timeoutMs });
        health.succeed();
        for (const mint of batch) {
          const entry = j && j[mint];
          if (entry && Number(entry.usdPrice) > 0) {
            const v = { price: Number(entry.usdPrice), change24h: entry.priceChange24h != null ? Number(entry.priceChange24h) : null };
            priceCache.set(mint, { at: now(), ...v });
            out.set(want.get(mint).id, v);
          }
        }
      } catch (err) { health.fail(err); /* other batches and lanes still get their turn */ }
    }
    return out;
  }

  /**
   * Describe one token (by mint or symbol) from the cached index.
   * The liquidity floor gates the listed universe, not lookups — a
   * coin the desk already holds stays priceable under the floor.
   */
  async function rowFor(id) {
    let tokens;
    try { tokens = await universe(); } catch { return null; }
    const t = tokens.find((x) => x.mint === id) || tokens.find((x) => x.symbol === String(id).toLowerCase());
    if (!t) return null;
    return {
      id: t.mint, symbol: t.symbol, name: t.name,
      current_price: t.price, price_change_percentage_24h: t.change24h,
      market_cap_rank: null, sparkline_in_7d: { price: [] }, source: 'jupiter',
    };
  }

  return { name: 'jupiter', list, priceMany, rowFor, health: () => health.snapshot() };
}

module.exports = { createJupiterLane, tokenMatchesCoin, JUPITER_MIN_LIQUIDITY_USD, JUPITER_LIST_LIMIT, JUPITER_LIST_CACHE_MS };
