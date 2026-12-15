'use strict';
/**
 * Jupiter lane — head of the price chain (Workstream B, step 1;
 * universe expansion 2026-12-14).
 *
 * Jupiter is Solana's own aggregator, so its prices are the desk's
 * first source for Solana tokens. Two keyless-or-keyed surfaces:
 *
 *   - Tokens API v2 (https://api.jup.ag/tokens/v2, keyless via
 *     lite-api.jup.ag): the lane's UNIVERSE — the `verified` tag
 *     list (every token Jupiter has verified, thousands of rows)
 *     merged with the category lists (toporganicscore, toptraded,
 *     toptrending — the hot and heavily traded names, verified or
 *     not). Token objects already carry usdPrice, liquidity and 24h
 *     stats. Eric's ruling (2026-12-14): users trade ALL coins, not
 *     just the big ones — so the universe is the whole list, with NO
 *     liquidity floor on membership.
 *   - Search API (…/tokens/v2/search?query=): Jupiter's full token
 *     index by name, symbol, or mint — how a token too new or too
 *     obscure for the backbone lists is still found and traded.
 *   - Price API v3 (…/price/v3?ids=<mints>): batched prices by mint.
 *     A mint is an identity, so any mint prices here directly,
 *     whether or not it sits in the cached lists.
 *
 * JUPITER_API_KEY is optional: without it the lane runs on the
 * keyless lite host; with it, on api.jup.ag with an x-api-key header
 * (the var upgrades the lane, it does not switch it on).
 *
 * THE FLOOR IS ADVISORY NOW. JUPITER_MIN_LIQUIDITY_USD used to gate
 * which Jupiter tokens joined the tradable universe; under the
 * all-coins ruling it no longer excludes anything. It survives as
 * the THIN-LIQUIDITY THRESHOLD: rows under it carry
 * `thinLiquidity: true`, and the trade ticket warns on them before
 * the intern confirms. A warning, never a wall — the same posture as
 * the RugCheck badge (information, never a gate).
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('./lane');

const JUPITER_MIN_LIQUIDITY_USD = 50_000; // thin-liquidity advisory threshold (was the universe floor)
const JUPITER_LIST_LIMIT = 100; // per category list (the API caps these at 100)
const JUPITER_LIST_CACHE_MS = 300_000; // the lite host is ~0.5 req/s keyless; lists are not chatty
const PRICE_BATCH = 50; // Price v3 ids per call

const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/;

/**
 * Does this id look like a Solana mint address (base58, 32–44
 * chars)? CoinGecko ids are lowercase slugs with hyphens, so the
 * shapes never collide in practice. A mint is an identity — lanes
 * may price it and look it up directly, no symbol proof required.
 */
function looksLikeMint(id) {
  return typeof id === 'string' && id.length >= 32 && id.length <= 44 && BASE58_RE.test(id);
}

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

  let listCache = { at: 0, tokens: null }; // every token seen, thin or not
  let priceCache = new Map(); // mint → { at, price, change24h }

  function normalizeToken(t) {
    if (!t || !t.id || !(Number(t.usdPrice) > 0)) return null;
    const stats = t.stats24h || {};
    const num = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
    // The token object carries more than the row used to keep
    // (§2 #7): Jupiter's organic score — the lists are literally
    // RANKED by it and the UI never showed it — and the 24h
    // buy/sell counts and volumes inside stats24h. Surfaced when
    // the payload carries them; absent (null) when it does not.
    const buyVol = num(stats.buyVolume);
    const sellVol = num(stats.sellVolume);
    return {
      mint: String(t.id),
      symbol: String(t.symbol || '').toLowerCase(),
      name: String(t.name || t.symbol || t.id),
      price: Number(t.usdPrice),
      change24h: stats.priceChange != null && Number.isFinite(Number(stats.priceChange)) ? Number(stats.priceChange) : null,
      liquidity: t.liquidity != null && Number.isFinite(Number(t.liquidity)) ? Number(t.liquidity) : null,
      marketCap: t.mcap != null && Number.isFinite(Number(t.mcap)) ? Number(t.mcap) : null,
      organicScore: num(t.organicScore),
      buys24h: num(stats.numBuys),
      sells24h: num(stats.numSells),
      volume24h: buyVol != null || sellVol != null ? (buyVol || 0) + (sellVol || 0) : null,
    };
  }

  /** The desk row for one normalized token — compact, priced, labeled. */
  function rowFromToken(t) {
    return {
      id: t.mint, symbol: t.symbol, name: t.name,
      current_price: t.price, price_change_percentage_24h: t.change24h,
      market_cap_rank: null, market_cap: t.marketCap, liquidity: t.liquidity,
      organicScore: t.organicScore != null ? t.organicScore : null,
      buys24h: t.buys24h != null ? t.buys24h : null,
      sells24h: t.sells24h != null ? t.sells24h : null,
      volume24h: t.volume24h != null ? t.volume24h : null,
      thinLiquidity: t.liquidity != null && t.liquidity < minLiquidityUsd,
      sparkline_in_7d: { price: [] }, source: 'jupiter',
    };
  }

  /**
   * The lane's full token index: the verified tag list merged with
   * the category lists, deduped by mint. Each list is fetched
   * independently and tolerated individually — one list failing
   * shrinks the backbone, it does not sink the lane; the lane fails
   * only when EVERY list fails (and a last-good cache, when one
   * exists, always beats an error).
   */
  async function universe() {
    if (listCache.tokens && now() - listCache.at < listCacheMs) return listCache.tokens;
    const sources = [
      `${base}/tokens/v2/tag?query=verified`,
      `${base}/tokens/v2/toporganicscore/24h?limit=${listLimit}`,
      `${base}/tokens/v2/toptraded/24h?limit=${listLimit}`,
      `${base}/tokens/v2/toptrending/24h?limit=${listLimit}`,
    ];
    const settled = await Promise.all(sources.map(async (url) => {
      try { return { rows: await fetchJson(fetchImpl, url, { headers: headers(), timeoutMs }) }; }
      catch (err) { return { err }; }
    }));
    const byMint = new Map();
    let firstErr = null;
    for (const s of settled) {
      if (s.err) { if (!firstErr) firstErr = s.err; continue; }
      for (const raw of Array.isArray(s.rows) ? s.rows : []) {
        const tok = normalizeToken(raw);
        if (tok && !byMint.has(tok.mint)) byMint.set(tok.mint, tok);
      }
    }
    if (!byMint.size) {
      const err = firstErr || new Error('Jupiter returned no tokens');
      health.fail(err);
      if (listCache.tokens) return listCache.tokens; // last good list beats no list
      throw err;
    }
    listCache = { at: now(), tokens: [...byMint.values()] };
    health.succeed();
    return listCache.tokens;
  }

  /** Standalone rows for the desk universe: the whole index, priced and labeled. No floor. */
  async function list() {
    const tokens = await universe();
    return tokens.map(rowFromToken);
  }

  /**
   * Jupiter's full token index, searched by name, symbol, or mint.
   * This is how a token outside the backbone lists — too new, too
   * obscure — is still found: the search surface covers every token
   * Jupiter knows, not just the listed thousands. Best-effort: a
   * failed search answers empty, never an error, so the chain's
   * other search lanes still get their turn.
   */
  async function searchTokens(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    try {
      const j = await fetchJson(fetchImpl, `${base}/tokens/v2/search?query=${encodeURIComponent(q)}`, { headers: headers(), timeoutMs });
      health.succeed();
      const out = [];
      for (const raw of Array.isArray(j) ? j : []) {
        const tok = normalizeToken(raw);
        if (tok) out.push(rowFromToken(tok));
      }
      return out;
    } catch (err) { health.fail(err); return []; }
  }

  /** Resolve a context to a mint: explicit mint, the row's own id, or a proven symbol match. */
  async function mintFor(ctx, tokens) {
    if (ctx.mint) return ctx.mint;
    // A mint-shaped id IS a mint — Price v3 arbitrates whether it
    // has a price; the cached lists no longer get a veto.
    if (ctx.id && looksLikeMint(ctx.id)) return ctx.id;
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
   * Describe one token (by mint or symbol). The cached index answers
   * first; a mint the index does not carry is looked up directly in
   * Jupiter's full index via search — a coin the desk already holds
   * stays priceable and describable even if it never made the lists.
   * Nothing here is floored: lookups were never the floor's business.
   */
  async function rowFor(id) {
    let tokens = [];
    try { tokens = await universe(); } catch { /* a direct lookup can still answer */ }
    const t = tokens.find((x) => x.mint === id) || tokens.find((x) => x.symbol === String(id).toLowerCase());
    if (t) return rowFromToken(t);
    if (looksLikeMint(id)) {
      const hits = await searchTokens(id);
      const hit = hits.find((r) => r.id === id) || hits[0];
      if (hit) return hit;
    }
    return null;
  }

  return { name: 'jupiter', list, priceMany, rowFor, searchTokens, health: () => health.snapshot() };
}

module.exports = { createJupiterLane, tokenMatchesCoin, looksLikeMint, JUPITER_MIN_LIQUIDITY_USD, JUPITER_LIST_LIMIT, JUPITER_LIST_CACHE_MS };
