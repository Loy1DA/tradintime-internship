'use strict';
/**
 * Market data — the provider layer (Workstream B, step 1).
 *
 * What used to be one CoinGecko pipe is now a chain of lanes,
 * walked in order, first healthy answer wins:
 *
 *   Jupiter → DexScreener → CoinGecko             (PRICE_PROVIDERS)
 *
 * Pyth is PARKED (2026-12-14, Eric's ruling): Pyth paywalled its
 * Hermes API behind Pyth Pro on 2026-08-26 (restoring it is
 * $500/month for three majors the chain already prices elsewhere),
 * and the lane never once succeeded in production — a permanently
 * red lane in health trains everyone to ignore red lanes. The lane
 * code stays (lib/market/pyth.js) and the name stays valid in
 * PRICE_PROVIDERS for a deliberate opt-in, but it is out of the
 * default chain and out of health. Beside the price walk sits a
 * HISTORY lane, GeckoTerminal (lib/market/geckoterminal.js): not
 * a price lane, never in the walk — it fills the 7-day hourly
 * history of mint-resolved rows whose pricing lane carries none,
 * so the snapshot's volatility math runs on long-tail tokens too.
 *
 * Every price the desk serves carries its provenance: each row's
 * `source` names the lane that priced it. A price the desk cannot
 * attribute is a price it does not use. Lanes fail over — an error,
 * a timeout, or an empty answer moves the walk to the next lane —
 * and each lane reports its own health for /api/health.
 *
 * The universe grew with the chain, and then outgrew curation
 * (Eric's ruling, 2026-12-14: users trade ALL coins, not just the
 * big ones). CoinGecko serves the top 250 by market cap behind a
 * hard cache sized to the Demo key's budget (10,000 calls/month),
 * and the Jupiter lane adds its whole Solana index on top — the
 * verified tag list plus the category lists, thousands of tokens,
 * no liquidity floor (the old floor survives as the thin-liquidity
 * advisory threshold; see lib/market/jupiter.js). Beyond the served
 * list, searchMarkets() reaches Jupiter's full token index and
 * DexScreener's pair surface, so a token too new or too obscure for
 * the backbone is still findable — and getCoin() prices any mint
 * directly. The tradable universe is every Solana token with a live
 * price; the served list is its liquid core, not a whitelist.
 *
 * Providers:
 *   - chain: the layered provider above (default). Env-gated by
 *     PRICE_PROVIDERS (order + membership) and JUPITER_API_KEY
 *     (optional — Jupiter runs keyless without it).
 *   - coingecko: the single-lane pipe, still selectable
 *     (MARKET_DATA=coingecko) — the chain's last lane is this same
 *     provider.
 *   - fixture: an in-memory, fully scriptable market for tests and
 *     offline development (MARKET_DATA=fixture still overrides
 *     everything). The build runs and its whole test suite passes
 *     with NO live API key — tests always use this provider or mocks.
 *
 * A provider exposes:
 *   getMarkets()        → { markets, benchmarkBtcChange24h, stubbed, fetchedAt }
 *   getCoin(id)         → row | null        (by-id lookup bypasses the list cache)
 *   searchMarkets(query) → { markets, stubbed, fetchedAt }  (the whole index, not just the list)
 *   getTrending()       → Map coinId → rank (1-based), may be empty
 *   getTrendingCoins()  → rich trending rows (the What's Cooking board's feed)
 *   getNewLaunches()    → newest-launch rows from the launch wire (may be empty)
 *   health()            → { <lane>: { on, ok, lastOkAt, lastError } }
 *
 * One normalized coin row everywhere downstream:
 *   { id, symbol, name, current_price, price_change_percentage_24h,
 *     market_cap_rank, sparkline_in_7d: { price: [hourly…] }, source }
 * The sparkline stays CoinGecko's wherever the row is CoinGecko's —
 * the snapshot's volatility math only ever runs on the sparkline of
 * the asset it describes; rows priced by other lanes keep the
 * CoinGecko row's sparkline for context. A row with no sparkline at
 * all gets one filled by the GeckoTerminal history lane when its
 * mint is known, and the fill is labeled `sparklineSource` beside
 * the row's `source` (the history's provenance, in the same
 * per-row pattern as the price's). A row no lane can give a history
 * keeps an empty one, which keeps the volatility detectors quiet
 * exactly as the stub path does today.
 */
const { createHealthTracker } = require('./market/lane');
const { createJupiterLane, tokenMatchesCoin, looksLikeMint, JUPITER_MIN_LIQUIDITY_USD } = require('./market/jupiter');
const { createPythLane } = require('./market/pyth');
const { createDexScreenerLane } = require('./market/dexscreener');
const { createGeckoTerminalLane, GT_FILL_BUDGET, GT_TIMEFRAMES, GT_TIMEFRAME_DEFAULT } = require('./market/geckoterminal');
const { createBirdeyeLane } = require('./market/birdeye');
const { createDefiLlamaLane } = require('./market/defillama');

/**
 * Candles derived from a closes-only series (CoinGecko's sparkline
 * is the only history some rows carry): open = previous close,
 * high/low = the two closes' extremes, volume unknown (0). The
 * derivation is LABELED (`derivedFromCloses`) wherever it is used —
 * a synthesized candle is never passed off as a traded one.
 */
function candlesFromCloses(closes, endMs, stepMs) {
  const pts = (Array.isArray(closes) ? closes : []).filter((n) => Number.isFinite(Number(n)) && Number(n) > 0);
  if (pts.length < 2) return null;
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const c = Number(pts[i]);
    const o = i === 0 ? c : Number(pts[i - 1]);
    out.push({
      t: endMs - (pts.length - 1 - i) * stepMs,
      o, h: Math.max(o, c), l: Math.min(o, c), c, v: 0,
    });
  }
  return out;
}

/**
 * The thin-liquidity advisory stamp: any row that carries a
 * liquidity figure under the threshold is flagged, whichever lane
 * priced it, so the trade ticket's warning never depends on which
 * lane happened to serve the row. Advisory only — it excludes
 * nothing, blocks nothing.
 */
function stampThin(row) {
  if (row && row.liquidity != null && Number.isFinite(Number(row.liquidity))) {
    row.thinLiquidity = Number(row.liquidity) < JUPITER_MIN_LIQUIDITY_USD;
  }
  return row;
}

// ---- Chain configuration (config values, not behavior) --------------------
// The default chain is the parked truth: no Pyth (see the header).
// 'pyth' stays a valid PRICE_PROVIDERS name — the lane is parked,
// not deleted, and a deliberate opt-in (with a Pyth Pro key behind
// it) can still put it back in the walk.
// DefiLlama rides LAST (WS2): the keyless coins.llama.fi backup
// speaks only for mints nobody else priced, and its conditions
// board rides the same lane object (see market/defillama.js).
const PRICE_PROVIDER_DEFAULT = ['jupiter', 'dexscreener', 'coingecko', 'defillama'];
const PRICE_PROVIDER_NAMES = ['jupiter', 'pyth', 'dexscreener', 'coingecko', 'defillama'];
const COINGECKO_UNIVERSE_SIZE = 250; // rows per CoinGecko list fetch (top by market cap)
const COINGECKO_LIST_CACHE_MS = 600_000; // 10 min → ≤ ~4,320 list calls/month at constant load, inside the Demo key's 10,000
const CHAIN_CACHE_MS = 60_000; // the desk's payload cache, same 60 s pattern as the old pipe
const SEARCH_MAX_ROWS = 40; // a search answers with candidates, not a second universe

// Dead-market rule v2 (Audit54: N4 + the one-tick-zero P2).
// Batch 1 (Audit53) split the feed's answers into "a lane
// REPORTED zero" (dead — settle at 0) and "no row at all"
// (unknown — settle nothing). Grok's re-audit found both
// edges wrong against the live feeds:
//   - The feeds DROP a rugged coin instead of reporting it
//     at zero. Dropped is "no row at all" forever, so the
//     position marked at its last price indefinitely and
//     could never be closed — the rug was invisible.
//   - A single lane's single zero tick DID settle a
//     position at 0 at finalize — one bad print, total loss.
// The chain now keeps a memory per coin (below): a zero is
// believed when two lanes agree on it, or when it persists
// across checks a minute apart (a sustained zero); and a
// coin that was priced and then vanishes from EVERY lane,
// check after check over minutes, is declared dead by its
// absence — marked 0 and closable at 0, like a reported
// zero. Thresholds are conservative on purpose: a transient
// outage answers "unknown" (the desk refuses the close and
// keeps the last mark), never a death it cannot prove.
const DEAD_ABSENT_MIN_CHECKS = 3;      // consecutive all-lane absences…
const DEAD_ABSENT_MIN_SPAN_MS = 5 * 60_000; // …spanning at least this long
const ZERO_SUSTAIN_MS = 60_000;        // a lone lane's zero must persist this long

const STUB_MARKETS = [
  { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 0, price_change_percentage_24h: 0, market_cap_rank: 1, sparkline_in_7d: { price: [] } },
  { id: 'solana', symbol: 'sol', name: 'Solana', current_price: 0, price_change_percentage_24h: 0, market_cap_rank: 2, sparkline_in_7d: { price: [] } },
  { id: 'ethereum', symbol: 'eth', name: 'Ethereum', current_price: 0, price_change_percentage_24h: 0, market_cap_rank: 3, sparkline_in_7d: { price: [] } },
];

// ---------------------------------------------------------------------------
// CoinGecko — the broad list. The chain's last lane; also a provider
// in its own right, exactly as it behaved before the chain existed.
// ---------------------------------------------------------------------------
function createCoinGeckoProvider({
  apiKey = process.env.COINGECKO_API_KEY || '',
  plan = (process.env.COINGECKO_API_PLAN || 'demo').toLowerCase(),
  fetchImpl = (...args) => fetch(...args),
  cacheMs = 60_000,
  universeSize = COINGECKO_UNIVERSE_SIZE,
  now = () => Date.now(),
} = {}) {
  const base = plan === 'pro' ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3';
  const headers = () => {
    const h = { accept: 'application/json' };
    if (apiKey) h[plan === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = apiKey;
    return h;
  };
  const health = createHealthTracker({ now });
  let cache = { at: 0, payload: null };
  let trendingCache = { at: 0, ranks: new Map() };
  let btcCache = { at: 0, value: null };

  async function fetchJson(pathname) {
    try {
      const res = await fetchImpl(`${base}${pathname}`, { headers: headers() });
      if (!res.ok) throw new Error(`CoinGecko responded ${res.status}`);
      const j = await res.json();
      health.succeed();
      return j;
    } catch (err) { health.fail(err); throw err; }
  }

  async function btcBenchmark(rows) {
    const row = (rows || []).find((m) => m.id === 'bitcoin');
    if (row && row.price_change_percentage_24h != null) {
      btcCache = { at: now(), value: row.price_change_percentage_24h };
      return btcCache.value;
    }
    if (btcCache.value != null && now() - btcCache.at < 5 * 60 * 1000) return btcCache.value;
    try {
      const r = await fetchJson('/coins/markets?vs_currency=usd&ids=bitcoin&price_change_percentage=24h');
      const v = Array.isArray(r) && r[0] ? r[0].price_change_percentage_24h : null;
      if (v != null) btcCache = { at: now(), value: v };
    } catch { /* keep the last known benchmark (or null) */ }
    return btcCache.value;
  }

  async function getMarkets() {
    if (cache.payload && now() - cache.at < cacheMs) return { ...cache.payload, cached: true };
    try {
      const rows = await fetchJson(`/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=${universeSize}&page=1&sparkline=true&price_change_percentage=24h`);
      if (!Array.isArray(rows)) throw new Error('Unexpected CoinGecko payload');
      const payload = {
        markets: rows.map((r) => ({ ...r, source: 'coingecko' })), stubbed: false,
        fetchedAt: new Date(now()).toISOString(),
        benchmarkBtcChange24h: await btcBenchmark(rows),
      };
      cache = { at: now(), payload };
      return payload;
    } catch (err) {
      if (cache.payload) return { ...cache.payload, stale: true };
      return {
        markets: STUB_MARKETS, stubbed: true, stubReason: err.message,
        fetchedAt: new Date(now()).toISOString(), benchmarkBtcChange24h: null,
      };
    }
  }

  async function getCoin(id) {
    try {
      const rows = await fetchJson(`/coins/markets?vs_currency=usd&ids=${encodeURIComponent(id)}&sparkline=true&price_change_percentage=24h`);
      return Array.isArray(rows) && rows[0] ? { ...rows[0], source: 'coingecko' } : null;
    } catch {
      const { markets } = await getMarkets();
      return markets.find((m) => m.id === id) || null;
    }
  }

  /** Search the CoinGecko list by name, symbol, or id (single-lane mode's whole reach). */
  async function searchMarkets(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { markets: [], stubbed: false, fetchedAt: new Date(now()).toISOString() };
    const { markets, stubbed } = await getMarkets();
    const hits = markets.filter((m) =>
      m.id === q || String(m.symbol || '').toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q));
    if (!hits.length && !stubbed) {
      const one = await getCoin(q).catch(() => null);
      if (one) hits.push(one);
    }
    return { markets: hits.slice(0, SEARCH_MAX_ROWS), stubbed, fetchedAt: new Date(now()).toISOString() };
  }

  async function getTrending() {
    if (now() - trendingCache.at < 5 * 60_000 && trendingCache.ranks.size) return trendingCache.ranks;
    try {
      const j = await fetchJson('/search/trending');
      const ranks = new Map();
      (Array.isArray(j && j.coins) ? j.coins : []).forEach((entry, i) => {
        const id = entry && entry.item && entry.item.id;
        if (id) ranks.set(id, i + 1);
      });
      trendingCache = { at: now(), ranks };
      return ranks;
    } catch {
      return trendingCache.ranks; // last known (or empty) — the herd check just stays quiet
    }
  }

  /**
   * The trending COINS, rich — the What's Cooking board's feed.
   * Same /search/trending answer getTrending() reads its ranks
   * from, kept whole: name, symbol, and the 24h move CoinGecko
   * attaches to each trending item. One fetch feeds both (the
   * cache is shared), and a failure answers the last known list
   * (or empty) — the board degrades to quiet, never to invented.
   */
  let trendingCoinsCache = { at: 0, coins: [] };
  async function getTrendingCoins() {
    if (now() - trendingCoinsCache.at < 5 * 60_000 && trendingCoinsCache.coins.length) return trendingCoinsCache.coins;
    try {
      const j = await fetchJson('/search/trending');
      const coins = (Array.isArray(j && j.coins) ? j.coins : []).map((entry, i) => {
        const item = (entry && entry.item) || {};
        const chg = item.data && item.data.price_change_percentage_24h && item.data.price_change_percentage_24h.usd;
        return {
          id: item.id || null,
          name: item.name || item.id || 'Unknown',
          symbol: item.symbol || '',
          rank: i + 1,
          change24h: typeof chg === 'number' && Number.isFinite(chg) ? chg : null,
          marketCapRank: typeof item.market_cap_rank === 'number' ? item.market_cap_rank : null,
        };
      }).filter((c) => c.id);
      trendingCoinsCache = { at: now(), coins };
      return coins;
    } catch {
      return trendingCoinsCache.coins;
    }
  }

  /**
   * Candles for the chart (baseline block 2): the single-lane pipe
   * carries no OHLCV source of its own — CoinGecko's hourly
   * sparkline is its only history — so its candles are derived
   * from those closes and labeled as such.
   */
  async function getCandles(id) {
    const row = await getCoin(id);
    if (!row) return null;
    const spark = row.sparkline_in_7d && Array.isArray(row.sparkline_in_7d.price) ? row.sparkline_in_7d.price : [];
    const candles = candlesFromCloses(spark, now(), 3_600_000);
    if (!candles) return null;
    return { coinId: id, timeframe: '1h', candles, source: 'coingecko', derivedFromCloses: true };
  }

  return { kind: 'coingecko', getMarkets, getCoin, searchMarkets, getTrending, getTrendingCoins, getNewLaunches: async () => [], getCandles, health: () => ({ coingecko: health.snapshot() }) };
}

// ---------------------------------------------------------------------------
// Fixture — scriptable in-memory market. Tests drive it directly:
//   fx.setCoin('pepe', { price: 2.5, change24h: 30, spark: [...] })
//   fx.setBtcChange24h(-2); fx.setTrending(['pepe', 'doge'])
// Prices move only when a test moves them — every snapshot is exact.
// ---------------------------------------------------------------------------
function createFixtureProvider({ now = () => Date.now() } = {}) {
  const coins = new Map(); // id → row
  let btcChange = 0;
  let trending = new Map();
  let trendingCoins = [];
  let launches = [];

  return {
    kind: 'fixture',
    setCoin(id, { symbol, name, price, change24h = 0, spark = [], rank = null, ...extra } = {}) {
      const prev = coins.get(id) || {};
      coins.set(id, {
        ...prev, ...extra,
        id,
        symbol: symbol || prev.symbol || id.slice(0, 4),
        name: name || prev.name || id,
        current_price: price != null ? price : prev.current_price,
        price_change_percentage_24h: change24h,
        market_cap_rank: rank != null ? rank : (prev.market_cap_rank ?? null),
        sparkline_in_7d: { price: Array.isArray(spark) ? spark.slice() : [] },
      });
      return coins.get(id);
    },
    setPrice(id, price) {
      const c = coins.get(id);
      if (c) c.current_price = price;
    },
    setBtcChange24h(v) { btcChange = v; },
    setTrending(ids) { trending = new Map((ids || []).map((id, i) => [id, i + 1])); },
    /** Rich trending rows for the What's Cooking board: [{ id, name, symbol, change24h }]. */
    setTrendingCoins(rows) {
      trendingCoins = (rows || []).map((r, i) => ({
        id: r.id, name: r.name || r.id, symbol: r.symbol || '',
        rank: r.rank != null ? r.rank : i + 1,
        change24h: r.change24h != null ? r.change24h : null,
        marketCapRank: r.marketCapRank != null ? r.marketCapRank : null,
      }));
      trending = new Map(trendingCoins.map((c) => [c.id, c.rank]));
    },
    /** New-launch rows for the search/launches surface, in lane shape. */
    setLaunches(rows) { launches = (rows || []).slice(); },
    async getMarkets() {
      return {
        markets: [...coins.values()].map((r) => ({ ...r, source: 'fixture' })), stubbed: false,
        fetchedAt: new Date(now()).toISOString(), benchmarkBtcChange24h: btcChange,
      };
    },
    async getCoin(id) {
      const row = coins.get(id);
      return row ? { ...row, source: 'fixture' } : null;
    },
    async searchMarkets(query) {
      const q = String(query || '').trim().toLowerCase();
      const all = [...coins.values()];
      const hits = q ? all.filter((m) =>
        m.id === q || String(m.symbol || '').toLowerCase().includes(q) || String(m.name || '').toLowerCase().includes(q)) : [];
      return {
        markets: hits.map((r) => ({ ...r, source: 'fixture' })), stubbed: false,
        fetchedAt: new Date(now()).toISOString(),
      };
    },
    async getTrending() { return trending; },
    async getTrendingCoins() { return trendingCoins.slice(); },
    async getNewLaunches() { return launches.slice(); },
    /** Fixture candles: derived from the coin's scripted sparkline, labeled like any closes-derived set. */
    async getCandles(id, tf = GT_TIMEFRAME_DEFAULT) {
      const row = coins.get(id);
      if (!row) return null;
      const spark = row.sparkline_in_7d && Array.isArray(row.sparkline_in_7d.price) ? row.sparkline_in_7d.price : [];
      const candles = candlesFromCloses(spark, now(), 3_600_000);
      if (!candles) return null;
      return { coinId: id, timeframe: tf, candles, source: 'fixture', derivedFromCloses: true };
    },
    health: () => ({ fixture: { on: true, ok: true, lastOkAt: null, lastError: null } }),
  };
}

// ---------------------------------------------------------------------------
// The chain. Lanes are walked in PRICE_PROVIDERS order; the CoinGecko
// lane wraps the provider above so its list, benchmark and trending
// behavior are literally the code the desk already ran on.
// ---------------------------------------------------------------------------
function coingeckoLane(provider) {
  return {
    name: 'coingecko',
    provider,
    async list() {
      const payload = await provider.getMarkets();
      return payload.stubbed ? [] : payload.markets; // stub rows are placeholders, not a universe
    },
    async priceMany(ctxs) {
      const { markets } = await provider.getMarkets();
      const byId = new Map(markets.map((m) => [m.id, m]));
      const out = new Map();
      for (const ctx of ctxs) {
        const row = byId.get(ctx.id);
        if (row && row.current_price > 0) out.set(ctx.id, { price: row.current_price, change24h: row.price_change_percentage_24h ?? null });
      }
      return out;
    },
    async rowFor(id) { return provider.getCoin(id); },
    async benchmark() {
      const { benchmarkBtcChange24h } = await provider.getMarkets();
      return benchmarkBtcChange24h;
    },
    health: () => provider.health().coingecko,
  };
}

function buildLane(name, { fetchImpl, now, timeoutMs, jupiterApiKey }) {
  if (name === 'jupiter') return createJupiterLane({ apiKey: jupiterApiKey, fetchImpl, now, timeoutMs });
  if (name === 'pyth') return createPythLane({ fetchImpl, now, timeoutMs });
  if (name === 'dexscreener') return createDexScreenerLane({ fetchImpl, now, timeoutMs });
  if (name === 'defillama') return createDefiLlamaLane({ fetchImpl, now, timeoutMs });
  if (name === 'coingecko') {
    return coingeckoLane(createCoinGeckoProvider({ fetchImpl, now, cacheMs: COINGECKO_LIST_CACHE_MS }));
  }
  return null;
}

function createChainedProvider({
  providers = PRICE_PROVIDER_DEFAULT,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  cacheMs = CHAIN_CACHE_MS,
  timeoutMs,
  jupiterApiKey = process.env.JUPITER_API_KEY || '',
  lanes = null, // test seam: pre-built lane objects, in walk order
  historyLane = null, // test seam: pre-built GeckoTerminal lane
  birdeyeLane = null, // test seam: pre-built Birdeye lane (block 8)
} = {}) {
  const chain = lanes || providers.map((name) => buildLane(name, { fetchImpl, now, timeoutMs, jupiterApiKey })).filter(Boolean);
  const history = historyLane || createGeckoTerminalLane({ fetchImpl, now, timeoutMs });
  // Birdeye (baseline block 8): env-gated candle depth behind
  // GeckoTerminal. Unconfigured it is never called.
  const birdeye = birdeyeLane || createBirdeyeLane({ fetchImpl, now });
  let cache = { at: 0, payload: null };
  let lastMintByRowId = new Map(); // row id → mint, from the latest payload build (the chart's resolution)

  // The feed's memory (Audit54, dead-market v2 — see the
  // constants above): per coin, when it was last seen priced,
  // what zero reports have accumulated, and how long it has
  // been absent from every lane. In-memory only, like the
  // limiters: a restart forgets, which is the safe direction
  // (a forgotten death is re-proven by the same silence).
  const feedMemory = new Map(); // id → { pricedAt, zeroSources:Set, zeroCount, zeroFirstAt, absentCount, absentSince }
  function memFor(id) {
    let m = feedMemory.get(id);
    if (!m) {
      m = { pricedAt: 0, zeroSources: new Set(), zeroCount: 0, zeroFirstAt: 0, absentCount: 0, absentSince: 0 };
      feedMemory.set(id, m);
    }
    return m;
  }
  /** A real price was seen: the coin is alive; every death counter resets. */
  function notePriced(id) {
    const m = memFor(id);
    m.pricedAt = now();
    m.zeroSources.clear();
    m.zeroCount = 0;
    m.zeroFirstAt = 0;
    m.absentCount = 0;
    m.absentSince = 0;
  }
  /**
   * One check in which lanes reported this coin at zero.
   * The zero is CONFIRMED (the coin is dead) when two lanes
   * have named it — in one check or across checks — or when
   * one lane's zero has persisted across checks at least
   * ZERO_SUSTAIN_MS apart. A single tick of zero confirms
   * nothing and settles nothing.
   */
  function zeroConfirmed(id, sourcesThisCheck) {
    const m = memFor(id);
    const t = now();
    if (!m.zeroCount) m.zeroFirstAt = t;
    m.zeroCount++;
    for (const s of sourcesThisCheck) m.zeroSources.add(s);
    if (m.zeroSources.size >= 2) return true;
    return m.zeroCount >= 2 && t - m.zeroFirstAt >= ZERO_SUSTAIN_MS;
  }
  /**
   * One check in which NO lane answered for a coin the feed
   * used to price. Death by absence is declared only after
   * DEAD_ABSENT_MIN_CHECKS consecutive silences spanning
   * DEAD_ABSENT_MIN_SPAN_MS — an outage shorter than that is
   * weather, not a rug.
   */
  function absenceConfirmed(id) {
    const m = feedMemory.get(id);
    if (!m || !m.pricedAt) return false; // never priced here: absence is its normal state
    const t = now();
    if (!m.absentCount) m.absentSince = t;
    m.absentCount++;
    return m.absentCount >= DEAD_ABSENT_MIN_CHECKS && t - m.absentSince >= DEAD_ABSENT_MIN_SPAN_MS;
  }

  async function buildPayload() {
    // 1) Gather every lane's own list. CoinGecko rows form the base
    //    (richest metadata: rank, sparkline); other lanes' rows join
    //    only for tokens no earlier list carried. A same-symbol row
    //    from Jupiter contributes its mint for pricing, not a
    //    duplicate row.
    const lists = new Map();
    await Promise.all(chain.map(async (lane) => {
      try { lists.set(lane.name, await lane.list()); } catch { lists.set(lane.name, []); }
    }));
    const ordered = [...chain].sort((a, b) => (a.name === 'coingecko' ? 0 : 1) - (b.name === 'coingecko' ? 0 : 1));
    const rows = [];
    const byId = new Map();
    const bySymbol = new Map();
    const mintByRowId = new Map();
    const originByRowId = new Map();
    for (const lane of ordered) {
      for (const raw of lists.get(lane.name) || []) {
        const sym = String(raw.symbol || '').toLowerCase();
        if (byId.has(raw.id)) continue;
        if (sym && bySymbol.has(sym)) {
          // A same-symbol Jupiter row contributes its mint for
          // pricing only when it is provably the same asset — a
          // namesake token must never price the real coin.
          if (lane.name === 'jupiter') {
            const existing = bySymbol.get(sym);
            const coin = { name: existing.name, marketCap: existing.market_cap != null ? existing.market_cap : existing.marketCap };
            const token = { name: raw.name, marketCap: raw.market_cap != null ? raw.market_cap : raw.marketCap };
            if (tokenMatchesCoin(coin, token)) {
              // Mint attribution is for rows that have no mint of
              // their own (CoinGecko rows); a mint row already
              // prices as itself and is never re-pointed.
              if (!looksLikeMint(existing.id)) mintByRowId.set(existing.id, raw.id);
              continue;
            }
            // Not the same asset: a distinct token that happens to
            // share a ticker. Under the all-coins ruling it joins as
            // its OWN row, under its own mint and its own name — it
            // trades as itself; it just never prices the coin whose
            // ticker it borrowed.
          } else {
            continue;
          }
        }
        const row = { ...raw };
        delete row.source; // provenance is assigned by the price walk, not inherited from a list
        byId.set(row.id, row);
        if (sym && !bySymbol.has(sym)) bySymbol.set(sym, row);
        if (lane.name === 'jupiter') mintByRowId.set(row.id, raw.id);
        originByRowId.set(row.id, lane.name);
        rows.push(row);
      }
    }

    // 2) Price walk: lanes in chain order, first healthy answer wins.
    const unfilled = new Set(rows.map((r) => r.id));
    for (const lane of chain) {
      if (!unfilled.size) break;
      const ctxs = rows.filter((r) => unfilled.has(r.id))
        .map((r) => ({
          id: r.id, symbol: r.symbol, name: r.name,
          marketCap: r.market_cap != null ? r.market_cap : (r.marketCap != null ? r.marketCap : null),
          mint: mintByRowId.get(r.id) || null,
        }));
      let prices = new Map();
      try { prices = await lane.priceMany(ctxs); } catch { /* a throwing lane yields its turn */ }
      for (const row of rows) {
        if (!unfilled.has(row.id)) continue;
        const hit = prices.get(row.id);
        if (hit && hit.price > 0) {
          row.current_price = hit.price;
          if (hit.change24h != null) row.price_change_percentage_24h = hit.change24h;
          row.source = lane.name;
          unfilled.delete(row.id);
        }
      }
    }
    // Rows no lane re-priced keep the price their own list carried,
    // labeled with that lane — never an unlabeled price.
    for (const row of rows) {
      if (!row.source && row.current_price > 0) row.source = originByRowId.get(row.id) || null;
      stampThin(row);
    }

    // 3) History fill: a row whose sparkline already carries points
    //    wears CoinGecko's history (the only list that ships one) and
    //    is labeled so. A priced row with no history and a known mint
    //    gets its sparkline filled by the GeckoTerminal lane, under
    //    the lane's per-pass budget — the long tail converges across
    //    builds through the lane's caches, and the trade path
    //    (getCoin) fills on demand besides. A fill failure is an
    //    absence: the row keeps its empty sparkline, detectors quiet.
    let fills = 0;
    for (const row of rows) {
      const spark = row.sparkline_in_7d && Array.isArray(row.sparkline_in_7d.price) ? row.sparkline_in_7d.price : [];
      if (spark.length >= 2) {
        if (!row.sparklineSource) row.sparklineSource = 'coingecko';
        continue;
      }
      if (fills >= GT_FILL_BUDGET || !(row.current_price > 0)) continue;
      const mint = mintByRowId.get(row.id) || (looksLikeMint(row.id) ? row.id : null);
      if (!mint) continue;
      fills++;
      try { await history.fillRow(row, mint); } catch { /* history is decoration for the snapshot, never a gate */ }
    }

    if (!rows.length) throw new Error('no market lane produced a universe');
    lastMintByRowId = mintByRowId;

    const btc = rows.find((r) => r.id === 'bitcoin');
    let benchmark = btc && btc.price_change_percentage_24h != null ? btc.price_change_percentage_24h : null;
    if (benchmark == null) {
      const cg = chain.find((l) => l.name === 'coingecko' && l.benchmark);
      if (cg) { try { benchmark = await cg.benchmark(); } catch { /* benchmark stays null */ } }
    }
    return {
      markets: rows, stubbed: false, fetchedAt: new Date(now()).toISOString(),
      benchmarkBtcChange24h: benchmark,
    };
  }

  async function getMarkets() {
    if (cache.payload && now() - cache.at < cacheMs) return { ...cache.payload, cached: true };
    try {
      const payload = await buildPayload();
      cache = { at: now(), payload };
      return payload;
    } catch (err) {
      if (cache.payload) return { ...cache.payload, stale: true };
      return {
        markets: STUB_MARKETS, stubbed: true, stubReason: err.message,
        fetchedAt: new Date(now()).toISOString(), benchmarkBtcChange24h: null,
      };
    }
  }

  /**
   * Give a single row its history before the desk snapshots it:
   * the trade path cannot wait for a payload build's fill budget,
   * so a mint-shaped row with an empty sparkline is filled on
   * demand by the history lane. Failure is an absence, never an
   * error — the row trades with the history it has.
   */
  async function withHistory(row) {
    if (!row) return row;
    const spark = row.sparkline_in_7d && Array.isArray(row.sparkline_in_7d.price) ? row.sparkline_in_7d.price : [];
    if (spark.length >= 2) {
      if (!row.sparklineSource) row.sparklineSource = 'coingecko';
      return row;
    }
    if (looksLikeMint(row.id)) {
      try { await history.fillRow(row, row.id); } catch { /* absence, not an error */ }
    }
    return row;
  }

  async function getCoin(id) {
    if (cache.payload) {
      const row = cache.payload.markets.find((m) => m.id === id);
      if (row && row.current_price > 0) { notePriced(id); return { ...row }; }
      // A cached row that no longer prices is not an answer —
      // the walk below decides what the silence means (v2).
    }
    // Lane-native lookups first (CoinGecko by-id; any lane that can
    // describe the coin — Jupiter describes any mint via its full
    // index, DexScreener any mint with a pair), then the price walk
    // for a bare price. Zero rows are COLLECTED, not returned: a
    // zero is a claim the memory must confirm (see zeroConfirmed).
    let zeroRow = null;
    const zeroSources = new Set();
    const noteZeroRow = (row) => {
      if (!zeroRow) zeroRow = row;
      if (row.source) zeroSources.add(row.source);
    };
    for (const lane of chain) {
      if (typeof lane.rowFor !== 'function') continue;
      try {
        const row = await lane.rowFor(id);
        if (row && row.current_price > 0) { notePriced(id); return stampThin(await withHistory({ ...row })); }
        if (row && row.current_price === 0 && row.source) noteZeroRow(row);
      } catch { /* next lane */ }
    }
    // A mint-shaped id prices as itself: the walk hands the mint to
    // the lanes that can price an identity directly (Jupiter Price
    // v3, DexScreener token-pairs) instead of asking them to guess.
    const ctx = { id, symbol: null, mint: looksLikeMint(id) ? id : null };
    for (const lane of chain) {
      try {
        const prices = await lane.priceMany([ctx]);
        const hit = prices.get(id);
        if (hit && hit.price > 0) {
          notePriced(id);
          return stampThin(await withHistory({
            id, symbol: id, name: id, current_price: hit.price,
            price_change_percentage_24h: hit.change24h, market_cap_rank: null,
            sparkline_in_7d: { price: [] }, source: lane.name,
          }));
        }
      } catch { /* next lane */ }
    }
    const { markets } = await getMarkets();
    const listed = markets.find((m) => m.id === id);
    if (listed && listed.current_price > 0) { notePriced(id); return listed; }
    if (listed && listed.current_price === 0 && listed.source) noteZeroRow(listed);
    // Nothing priced the coin. What the feed said instead decides
    // (Audit54, dead-market v2): a CONFIRMED zero is a death
    // certificate and settles at 0; an unconfirmed one is weather
    // and settles nothing. No zero at all is an absence — and a
    // sustained absence of a coin the feed used to price is the
    // rug the lanes never announce: dead by silence, on the
    // memory's conservative terms.
    if (zeroRow) {
      return zeroConfirmed(id, zeroSources) ? { ...zeroRow } : null;
    }
    if (absenceConfirmed(id)) {
      return {
        id, symbol: id, name: id, current_price: 0,
        price_change_percentage_24h: -100, market_cap_rank: null,
        sparkline_in_7d: { price: [] }, source: 'dead-market',
      };
    }
    return null;
  }

  /**
   * Search the WHOLE tradable universe, not just the served list:
   * local matches from the backbone payload first (richest rows),
   * then each lane's own search surface (Jupiter's full token
   * index, DexScreener's pairs), deduped by id. This is the door
   * the all-coins ruling opens — a token too new or too obscure for
   * the backbone lists is still findable by name, ticker, or mint,
   * and the row it returns is a tradable row: the desk prices it
   * through the same getCoin path as any listed coin.
   */
  async function searchMarkets(query) {
    const q = String(query || '').trim();
    if (!q) return { markets: [], stubbed: false, fetchedAt: new Date(now()).toISOString() };
    const needle = q.toLowerCase();
    const out = [];
    const seen = new Set();
    const take = (row) => {
      if (!row || !row.id || seen.has(row.id)) return;
      // A priced row is a tradable row. A view-only row (a new
      // launch with no pair yet) carries no price BY DESIGN — it is
      // allowed through so the searcher sees it exists and why it
      // cannot be traded, instead of it silently missing.
      if (!(row.current_price > 0) && !row.viewOnly) return;
      seen.add(row.id);
      out.push(stampThin({ ...row }));
    };
    // 1) The backbone payload: exact mint first, then symbol, then name.
    const payload = await getMarkets();
    if (!payload.stubbed) {
      const local = payload.markets;
      for (const m of local) if (m.id === q) take(m);
      for (const m of local) if (String(m.symbol || '').toLowerCase() === needle) take(m);
      for (const m of local) {
        if (String(m.symbol || '').toLowerCase().includes(needle) || String(m.name || '').toLowerCase().includes(needle)) take(m);
      }
    }
    // 2) The lanes' search surfaces, in chain order.
    for (const lane of chain) {
      if (out.length >= SEARCH_MAX_ROWS) break;
      if (typeof lane.searchTokens !== 'function') continue;
      try {
        const hits = await lane.searchTokens(q);
        for (const hit of hits || []) take(hit);
      } catch { /* a failing search lane yields its turn */ }
    }
    // 3) The launch wire: a token minutes old may sit in none of
    //    the surfaces above yet — the profiles feed saw it first.
    //    Matching launches (priced or view-only) join the results
    //    under their NEW LAUNCH stamp.
    if (out.length < SEARCH_MAX_ROWS) {
      try {
        const fresh = await getNewLaunches();
        for (const row of fresh) {
          if (String(row.symbol || '').toLowerCase().includes(needle) || String(row.name || '').toLowerCase().includes(needle) || row.id === q) take(row);
        }
      } catch { /* launches are best-effort, like every search lane */ }
    }
    return { markets: out.slice(0, SEARCH_MAX_ROWS), stubbed: false, fetchedAt: new Date(now()).toISOString() };
  }

  /** The What's Cooking board's feed: CoinGecko's trending coins, rich. */
  async function getTrendingCoins() {
    const cg = chain.find((l) => l.name === 'coingecko' && l.provider);
    if (cg && typeof cg.provider.getTrendingCoins === 'function') return cg.provider.getTrendingCoins();
    return [];
  }

  /**
   * New launches, from the lane that watches the launch wire
   * (DexScreener's token profiles). Priced launches are tradable
   * rows; pairless ones ride along view-only with their reason.
   */
  async function getNewLaunches() {
    for (const lane of chain) {
      if (typeof lane.latestLaunches !== 'function') continue;
      try { return await lane.latestLaunches(); } catch { /* the next lane gets its turn */ }
    }
    return [];
  }

  async function getTrending() {
    const cg = chain.find((l) => l.name === 'coingecko' && l.provider);
    if (cg) return cg.provider.getTrending();
    return new Map(); // no CoinGecko lane → no trending source; the herd check stays quiet
  }

  /**
   * Candles for the chart (baseline block 2). Real OHLCV comes
   * from the history lane (GeckoTerminal) whenever the row
   * resolves to a mint; a row with only a closes history gets
   * candles derived from those closes, LABELED derived — the
   * chart never silently upgrades a line into candles. Absence
   * (no mint, no history) answers null, and the desk shows the
   * absence rather than a fabricated chart.
   */
  async function getCandles(id, tf = GT_TIMEFRAME_DEFAULT) {
    const tfKey = GT_TIMEFRAMES[tf] ? tf : GT_TIMEFRAME_DEFAULT;
    let row = cache.payload ? cache.payload.markets.find((m) => m.id === id) : null;
    if (!row) { try { row = await getCoin(id); } catch { row = null; } }
    const mint = lastMintByRowId.get(id) || (looksLikeMint(id) ? id : null);
    if (mint && typeof history.candlesForMint === 'function') {
      try {
        const candles = await history.candlesForMint(mint, tfKey);
        if (candles) return { coinId: id, timeframe: tfKey, candles, source: 'geckoterminal', derivedFromCloses: false };
      } catch { /* a history failure degrades to the closes, then to absence */ }
    }
    if (mint && birdeye.configured()) {
      try {
        const candles = await birdeye.candlesForMint(mint, tfKey);
        if (candles) return { coinId: id, timeframe: tfKey, candles, source: 'birdeye', derivedFromCloses: false };
      } catch { /* Birdeye absence degrades the same way */ }
    }
    if (row) {
      const spark = row.sparkline_in_7d && Array.isArray(row.sparkline_in_7d.price) ? row.sparkline_in_7d.price : [];
      const candles = candlesFromCloses(spark, now(), 3_600_000);
      if (candles) {
        return { coinId: id, timeframe: '1h', candles, source: row.sparklineSource || 'coingecko', derivedFromCloses: true };
      }
    }
    return null;
  }

  function health() {
    const out = {};
    for (const lane of chain) out[lane.name] = lane.health();
    // The history lane reports beside the price lanes. Pyth does
    // not appear here at all in the default chain — parked is
    // absent, never a red lane (see the header).
    out[history.name] = history.health();
    out.birdeye = birdeye.health();
    return out;
  }

  return {
    kind: 'chain', lanes: chain.map((l) => l.name), getMarkets, getCoin, searchMarkets, getTrending, getTrendingCoins, getNewLaunches, getCandles, health,
    // The DefiLlama lane object itself, when the chain carries
    // it: server.js reads its conditions board through here.
    defillama: chain.find((l) => l.name === 'defillama') || null,
  };
}

/** PRICE_PROVIDERS: comma list, order = walk order. Unknown names drop; empty → default chain. */
function parsePriceProviders(str) {
  const names = String(str || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const n of names) {
    if (PRICE_PROVIDER_NAMES.includes(n) && !seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out.length ? out : PRICE_PROVIDER_DEFAULT.slice();
}

function createMarketData({ kind, ...opts } = {}) {
  const chosen = kind || (
    process.env.MARKET_DATA === 'fixture' ? 'fixture'
      : process.env.MARKET_DATA === 'coingecko' ? 'coingecko'
        : 'chain');
  if (chosen === 'fixture') return createFixtureProvider(opts);
  if (chosen === 'coingecko') return createCoinGeckoProvider(opts);
  return createChainedProvider({ providers: parsePriceProviders(process.env.PRICE_PROVIDERS), ...opts });
}

module.exports = {
  createMarketData, createCoinGeckoProvider, createFixtureProvider, createChainedProvider,
  parsePriceProviders, STUB_MARKETS, stampThin, candlesFromCloses,
  PRICE_PROVIDER_DEFAULT, COINGECKO_UNIVERSE_SIZE, COINGECKO_LIST_CACHE_MS, CHAIN_CACHE_MS, SEARCH_MAX_ROWS,
  DEAD_ABSENT_MIN_CHECKS, DEAD_ABSENT_MIN_SPAN_MS, ZERO_SUSTAIN_MS,
  JUPITER_MIN_LIQUIDITY_USD, looksLikeMint,
};
