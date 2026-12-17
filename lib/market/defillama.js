'use strict';
/**
 * The DefiLlama lane (WS2, 2026-12-17): keyless, two faces.
 *
 * 1) THE PRICE BACKUP — coins.llama.fi. The lane joins the
 *    price chain LAST: it answers only mint-shaped contexts
 *    (a token identity is the only thing coins.llama.fi can
 *    price), so it speaks exactly when every richer lane has
 *    failed to price a mint — a backup in the literal sense,
 *    never a second voice on a priced coin. Its list is empty
 *    by design: it contributes no universe, only prices.
 *    Prices carry DefiLlama's own confidence score; a quote
 *    under the floor is not served (a backup that guesses is
 *    worse than an honest absence).
 *
 * 2) THE CONDITIONS BOARD — api.llama.fi + the stablecoin
 *    host: total and Solana TVL, total stablecoin supply, and
 *    DEX volume (global + Solana, 24h / 7d). Market weather,
 *    not trading data: cached for an hour, and read the way
 *    the Fear & Greed lane reads — a failed refresh serves the
 *    last good board LABELED stale, and a board that was never
 *    read says so instead of inventing numbers.
 *
 * One health tracker covers both faces: /api/health's
 * `defillama` entry is the lane's whole truth.
 */
const { createHealthTracker, fetchJson } = require('./lane');

const CHAINS_URL = 'https://api.llama.fi/v2/chains';
const STABLES_URL = 'https://stablecoins.llama.fi/stablecoins?includePrices=false';
const DEXS_URL = 'https://api.llama.fi/overview/dexs?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true';
const DEXS_SOLANA_URL = 'https://api.llama.fi/overview/dexs/solana?excludeTotalDataChart=true&excludeTotalDataChartBreakdown=true';
const PRICES_URL = 'https://coins.llama.fi/prices/current/';
const CONDITIONS_CACHE_MS = 60 * 60_000; // hourly: weather does not move faster
const MIN_CONFIDENCE = 0.8;              // coins.llama.fi's own score, 0..1

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function createDefiLlamaLane({ fetchImpl = (...a) => fetch(...a), now = () => Date.now(), timeoutMs, cacheMs = CONDITIONS_CACHE_MS } = {}) {
  const health = createHealthTracker({ now });
  const opts = timeoutMs ? { timeoutMs } : {};

  // ---- the price backup -------------------------------------------------------

  async function list() { return []; } // no universe — prices only, by design

  /**
   * Chain-shaped price walk: contexts carrying a mint are
   * batched into ONE coins.llama.fi call. Returns the chain's
   * Map<id, { price, change24h }> — change24h is not something
   * coins.llama.fi's current-price read carries, so it stays
   * null and the row keeps whatever change the list showed.
   */
  async function priceMany(ctxs) {
    const out = new Map();
    const wanted = (ctxs || []).filter((c) => c && c.mint);
    if (!wanted.length) return out;
    const keys = wanted.map((c) => `solana:${c.mint}`);
    try {
      const j = await fetchJson(fetchImpl, PRICES_URL + keys.join(','), opts);
      const coins = (j && j.coins) || {};
      for (const c of wanted) {
        const hit = coins[`solana:${c.mint}`];
        if (!hit) continue;
        const price = num(hit.price);
        const confidence = num(hit.confidence);
        if (price == null || !(price > 0)) continue;
        if (confidence != null && confidence < MIN_CONFIDENCE) continue; // a guess is not a price
        out.set(c.id, { price, change24h: null });
      }
      health.succeed();
    } catch (err) {
      health.fail(err);
    }
    return out;
  }

  // ---- the conditions board ----------------------------------------------------

  let boardCache = null; // { at, board }

  async function fetchBoard() {
    const [chains, stables, dexs, dexsSolana] = await Promise.all([
      fetchJson(fetchImpl, CHAINS_URL, opts),
      fetchJson(fetchImpl, STABLES_URL, opts),
      fetchJson(fetchImpl, DEXS_URL, opts),
      fetchJson(fetchImpl, DEXS_SOLANA_URL, opts),
    ]);
    const chainRows = Array.isArray(chains) ? chains : [];
    const totalTvl = chainRows.reduce((sum, c) => sum + (num(c && c.tvl) || 0), 0);
    const solana = chainRows.find((c) => c && c.name === 'Solana');
    const stableRows = stables && Array.isArray(stables.peggedAssets) ? stables.peggedAssets : [];
    const stableSupply = stableRows.reduce((sum, s) => {
      const circ = s && s.circulating ? num(s.circulating.peggedUSD) : null;
      return sum + (circ || 0);
    }, 0);
    return {
      totalTvlUsd: totalTvl > 0 ? Math.round(totalTvl) : null,
      solanaTvlUsd: solana ? Math.round(num(solana.tvl) || 0) : null,
      stablecoinSupplyUsd: stableSupply > 0 ? Math.round(stableSupply) : null,
      dexVolume24hUsd: dexs ? num(dexs.total24h) : null,
      dexVolume7dUsd: dexs ? num(dexs.total7d) : null,
      dexVolume24hChangePct: dexs ? num(dexs.change_1d) : null,
      solanaDexVolume24hUsd: dexsSolana ? num(dexsSolana.total24h) : null,
      solanaDexVolume7dUsd: dexsSolana ? num(dexsSolana.total7d) : null,
    };
  }

  /**
   * The board read, fear-and-greed semantics: fresh inside the
   * cache hour; past it, a refresh is attempted and a failure
   * serves the last good board labeled stale — the numbers are
   * never silently aged.
   */
  async function conditions() {
    if (boardCache && now() - boardCache.at < cacheMs) {
      return { available: true, stale: false, source: 'defillama', ...boardCache.board, at: new Date(boardCache.at).toISOString() };
    }
    try {
      const board = await fetchBoard();
      boardCache = { at: now(), board };
      health.succeed();
      return { available: true, stale: false, source: 'defillama', ...board, at: new Date(boardCache.at).toISOString() };
    } catch (err) {
      health.fail(err);
      if (boardCache) {
        return { available: true, stale: true, source: 'defillama', ...boardCache.board, at: new Date(boardCache.at).toISOString() };
      }
      return { available: false, stale: false, source: 'defillama', at: null };
    }
  }

  return {
    name: 'defillama',
    list, priceMany, conditions,
    health: () => health.snapshot(),
  };
}

module.exports = { createDefiLlamaLane, CONDITIONS_CACHE_MS, MIN_CONFIDENCE };
