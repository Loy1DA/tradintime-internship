'use strict';
/**
 * DexScreener lane — DEX pair prices for the long tail
 * (Workstream B, step 1; search added in the universe expansion,
 * 2026-12-14). Keyless.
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
 * SEARCH (the expansion): DexScreener is the chain's second search
 * surface. Jupiter's index is broad, but a token can trade on a
 * Solana DEX before Jupiter indexes it — DexScreener sees the pair
 * first. A mint query resolves through token-pairs (a mint is an
 * identity, no further proof); a text query goes through the search
 * endpoint and keeps only pairs whose token actually matches the
 * query text. One row per token, from its deepest pair.
 *
 * Lookups are per coin and the endpoint is a shared public pool, so
 * the lane caps how many contexts it will chase per pass
 * (DEX_MAX_LOOKUPS); the chain asks it only about coins no earlier
 * lane could price, and CoinGecko closes the chain behind it.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('./lane');
const { looksLikeMint } = require('./jupiter');

const DEX_MAX_LOOKUPS = 30;
const DEX_SEARCH_MAX_ROWS = 20;

/**
 * The launch lifecycle, read off the pair itself (baseline block
 * 5). A pump.fun token lives on its bonding curve first — the
 * pair's dex is 'pumpfun' — and GRADUATES by migrating to a real
 * DEX (Raydium and friends), which is what the pair's dex says
 * when it happens. On the curve, liquidity is the honest proxy
 * for distance to migration: the curve completes at a market cap
 * whose pooled liquidity sits in the low five figures, so a
 * curve pair already holding LAUNCH_ALMOST_BONDED_USD or more is
 * close; anything thinner is simply new. The basis rides the row
 * (`lifecycleBasis`) so the board never pretends the curve % was
 * read directly — DexScreener does not publish it.
 */
const LAUNCH_ALMOST_BONDED_USD = 10_000;
function lifecycleForPair(pair, liquidity) {
  const dex = String((pair && pair.dexId) || '').toLowerCase();
  if (dex && dex !== 'pumpfun') {
    return { lifecycle: 'graduated', lifecycleBasis: `migrated — this pair trades on ${dex}, off the bonding curve` };
  }
  if (liquidity != null && liquidity >= LAUNCH_ALMOST_BONDED_USD) {
    return { lifecycle: 'almost-bonded', lifecycleBasis: 'still on the bonding curve, holding pooled liquidity close to the migration zone' };
  }
  return { lifecycle: 'new', lifecycleBasis: 'still on the bonding curve, early — thin pooled liquidity' };
}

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

  /** The desk row for one pair: the token, priced by its deepest pair. */
  function rowFromPair(pair) {
    const t = pair.baseToken || {};
    if (!t.address || !(Number(pair.priceUsd) > 0)) return null;
    const liquidity = pair.liquidity && pair.liquidity.usd != null && Number.isFinite(Number(pair.liquidity.usd))
      ? Number(pair.liquidity.usd) : null;
    const num = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
    const pc = pair.priceChange || {};
    const tx = (pair.txns && pair.txns.h24) || {};
    return {
      id: String(t.address),
      symbol: String(t.symbol || '').toLowerCase(),
      name: String(t.name || t.symbol || t.address),
      current_price: Number(pair.priceUsd),
      price_change_percentage_24h: pc.h24 != null ? Number(pc.h24) : null,
      market_cap_rank: null,
      market_cap: Number(pair.marketCap || pair.fdv) > 0 ? Number(pair.marketCap || pair.fdv) : null,
      liquidity,
      // The tape-lite fields the pair payload always carried and
      // the row used to strip (§2 #4): 24h volume, the buy/sell
      // count, and the shorter-window moves — surfaced, not new
      // fetches.
      volume24h: num(pair.volume && pair.volume.h24),
      txns24h: (tx.buys != null || tx.sells != null) ? { buys: num(tx.buys), sells: num(tx.sells) } : null,
      priceChange: { m5: num(pc.m5), h1: num(pc.h1), h6: num(pc.h6), h24: num(pc.h24) },
      dexId: pair.dexId != null ? String(pair.dexId) : null,
      pairAddress: pair.pairAddress != null ? String(pair.pairAddress) : null,
      pairUrl: pair.url != null ? String(pair.url) : null,
      ...lifecycleForPair(pair, liquidity),
      sparkline_in_7d: { price: [] }, source: 'dexscreener',
    };
  }

  /** Pairs for one mint, deepest first. */
  async function pairsForMint(mint) {
    const j = await fetchJson(fetchImpl, `${base}/token-pairs/v1/solana/${encodeURIComponent(mint)}`, { timeoutMs });
    const pairs = (Array.isArray(j) ? j : []).filter((p) => p && p.chainId === 'solana' && Number(p.priceUsd) > 0);
    pairs.sort((a, b) => (Number(b.liquidity && b.liquidity.usd) || 0) - (Number(a.liquidity && a.liquidity.usd) || 0));
    return pairs;
  }

  /** Describe one token by mint, from its deepest Solana pair. Mints only — a bare symbol proves nothing. */
  async function rowFor(id) {
    if (!looksLikeMint(id)) return null;
    try {
      const pairs = await pairsForMint(id);
      if (!pairs.length) return null;
      health.succeed();
      return rowFromPair(pairs[0]);
    } catch (err) { health.fail(err); return null; }
  }

  /**
   * Search the DEX surface: by mint (token-pairs) or by text (the
   * search endpoint, keeping only pairs whose token matches the
   * query). One row per token, from its deepest pair. Best-effort:
   * failures answer empty.
   */
  async function searchTokens(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    try {
      if (looksLikeMint(q)) {
        const row = await rowFor(q);
        return row ? [row] : [];
      }
      const j = await fetchJson(fetchImpl, `${base}/latest/dex/search?q=${encodeURIComponent(q)}`, { timeoutMs });
      health.succeed();
      const needle = q.toLowerCase();
      const deepest = new Map(); // mint → pair
      for (const pair of Array.isArray(j && j.pairs) ? j.pairs : []) {
        if (!pair || pair.chainId !== 'solana' || !(Number(pair.priceUsd) > 0)) continue;
        const t = pair.baseToken || {};
        if (!t.address) continue;
        const sym = String(t.symbol || '').toLowerCase();
        const name = String(t.name || '').toLowerCase();
        if (!sym.includes(needle) && !name.includes(needle)) continue; // the pair must be about the query
        const prev = deepest.get(t.address);
        if (!prev || (Number(pair.liquidity && pair.liquidity.usd) || 0) > (Number(prev.liquidity && prev.liquidity.usd) || 0)) {
          deepest.set(t.address, pair);
        }
      }
      return [...deepest.values()].map(rowFromPair).filter(Boolean).slice(0, DEX_SEARCH_MAX_ROWS);
    } catch (err) { health.fail(err); return []; }
  }

  async function list() { return []; } // DexScreener supplies prices, not a universe

  // ---- New launches ---------------------------------------------------
  // Where memecoin traders live and die (Eric, 2026-12-15): the
  // newest tokens to appear on the DEX surface. DexScreener's
  // token-profiles feed is the launch wire — the newest token
  // profiles on the chain, minutes old. Each profile's mint is
  // resolved through the same token-pairs path as everything else
  // here: a launch with a live pair becomes a normal tradable row,
  // stamped newLaunch with its pair's creation time (the age the
  // desk shows). A launch with NO pair yet is not silently dropped:
  // it comes back as a view-only row that names the reason — there
  // is no price to trade against, and pretending otherwise would
  // be inventing one. The feed is cached briefly (launches are
  // fast, but the endpoint is a shared public pool) and the
  // profile walk is capped, like every lookup in this lane.
  const LAUNCHES_CACHE_MS = 60_000;
  const LAUNCHES_MAX_PROFILES = 24;
  let launchesCache = { at: 0, rows: null };

  /**
   * What a token-profile entry itself carries (§2 #5): an icon, a
   * description, and the project's links. The profile carries NO
   * name or symbol — a pairless launch's name cannot be surfaced
   * because it was never in the payload; what CAN be surfaced is
   * everything else, so a pairless row arrives with its icon, its
   * own description of itself, and its links, instead of a bare
   * mint address and nothing else.
   */
  function profileFromEntry(e) {
    const links = (Array.isArray(e.links) ? e.links : [])
      .filter((l) => l && l.url)
      .slice(0, 6)
      .map((l) => ({
        label: String(l.label || l.type || 'link'),
        url: String(l.url),
      }));
    return {
      icon: e.icon != null ? String(e.icon) : null,
      description: e.description != null ? String(e.description).slice(0, 280) : null,
      links,
    };
  }

  async function latestLaunches(limit = LAUNCHES_MAX_PROFILES) {
    if (launchesCache.rows && now() - launchesCache.at < LAUNCHES_CACHE_MS) {
      return launchesCache.rows.slice(0, limit);
    }
    let j;
    try {
      j = await fetchJson(fetchImpl, `${base}/token-profiles/latest/v1`, { timeoutMs });
    } catch (err) {
      // A failed read serves the last good wire, however old —
      // an outage must never render as a quiet market (Audit50,
      // S4 pattern). With nothing cached yet, the failure stands
      // and the caller chain gives the next lane its turn.
      health.fail(err);
      if (launchesCache.rows) return launchesCache.rows.slice(0, limit);
      throw err;
    }
    const entries = (Array.isArray(j) ? j : [])
      .filter((e) => e && e.chainId === 'solana' && e.tokenAddress)
      .slice(0, LAUNCHES_MAX_PROFILES);
    const rows = [];
    for (const e of entries) {
      const profile = profileFromEntry(e);
      let row = null;
      try {
        const pairs = await pairsForMint(e.tokenAddress);
        if (pairs.length) {
          row = rowFromPair(pairs[0]);
          if (row) {
            row.newLaunch = true;
            row.launchedAt = typeof pairs[0].pairCreatedAt === 'number' ? pairs[0].pairCreatedAt : null;
            row.profile = profile;
          }
        }
      } catch { /* a pair lookup failing makes the row view-only, not invisible */ }
      if (row) { rows.push(row); continue; }
      rows.push({
        id: String(e.tokenAddress),
        symbol: '',
        name: String(e.tokenAddress),
        current_price: null,
        price_change_percentage_24h: null,
        market_cap_rank: null,
        market_cap: null,
        liquidity: null,
        sparkline_in_7d: { price: [] },
        source: 'dexscreener',
        newLaunch: true,
        launchedAt: null,
        viewOnly: true,
        viewOnlyReason: 'No trading pair yet — this launch has no live price to trade against.',
        profile,
      });
    }
    health.succeed();
    // An empty read is a failed read for cache purposes: the
    // latest-profiles feed is never genuinely empty, so a zero-row
    // answer (an upstream hiccup in a 200's clothing) must not
    // replace the last good wire — and it is not cached, so the
    // next look retries instead of serving the emptiness (Audit50,
    // S4 pattern). With no last good wire, the empty answer stands.
    if (!rows.length && launchesCache.rows && launchesCache.rows.length) {
      return launchesCache.rows.slice(0, limit);
    }
    if (rows.length) launchesCache = { at: now(), rows };
    return rows.slice(0, limit);
  }

  return { name: 'dexscreener', list, priceMany, rowFor, searchTokens, latestLaunches, health: () => health.snapshot() };
}

module.exports = { createDexScreenerLane, DEX_MAX_LOOKUPS, DEX_SEARCH_MAX_ROWS, LAUNCH_ALMOST_BONDED_USD };
