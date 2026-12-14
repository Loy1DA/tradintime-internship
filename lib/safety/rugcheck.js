'use strict';
/**
 * RugCheck lane — token-risk badges (Workstream B, step 3; spec B3).
 *
 * RugCheck reads a Solana token's on-chain risk posture — mint and
 * freeze authority, holder concentration, LP lock — and publishes a
 * report per mint. The desk borrows that report as a BADGE: the
 * markets table shows the band, and the trade ticket shows the band
 * plus the top risk flags BEFORE the intern confirms. The badge is
 * information, never a gate: a Danger badge blocks nothing (the desk
 * never tells you what to buy — that rule is canon), and a RugCheck
 * outage removes badges, never trades.
 *
 * API shape (the summary surface):
 *   GET https://api.rugcheck.xyz/v1/tokens/{mint}/report/summary
 *   → { score, score_normalised, risks: [{ name, level, … }], lpLockedPct }
 * The key rides in the X-API-KEY header when RUGCHECK_API_KEY is set;
 * the public endpoint works keyless without it (the var upgrades the
 * lane's limits, it does not switch it on — the lane is always on).
 *
 * The score is RugCheck's own `score_normalised` (0–100, higher =
 * riskier). The banding follows the league's adopted cut points, which the desk already
 * renders for the same field — named constants below, not new
 * thresholds invented here: ≤ RUG_BAND_GOOD_MAX reads Good,
 * ≤ RUG_BAND_CAUTION_MAX reads Caution, anything above reads Danger.
 *
 * Mint resolution is the honest hard part (spec B3). CoinGecko rows
 * don't carry Solana mints, and a ticker symbol proves nothing — the
 * step-1 Bitcoin-namesake bug ($0.002 "Bitcoin") is the standing
 * lesson. A badge attaches only through a VERIFIED mint:
 *   - the row IS a Jupiter-lane token (its id is a mint the Jupiter
 *     index itself carries), or
 *   - the Jupiter index holds tokens under the row's symbol and
 *     EXACTLY ONE of them passes the chain's identity gate
 *     (tokenMatchesCoin: name must match, or market caps must sit in
 *     the same band). Zero passing — or two, which is ambiguity, not
 *     corroboration — means no badge. Never a badge by symbol alone.
 * The index is the Jupiter lane's own full list (the all-coins
 * universe — no floor since 2026-12-14), consumed as committed; a
 * token the index does not carry simply gets no badge until it is
 * indexed — absence, never a guess.
 *
 * Risk reports change slowly, so the cache is hard: a report is
 * fresh for RUGCHECK_CACHE_MS (hours, not minutes). Past that, a
 * failed refetch serves the last good badge MARKED STALE — stale
 * badges render as stale, never as fresh — while a mint with no
 * report at all (RugCheck answers 404) is cached as a plain absence.
 * A failure with nothing cached is remembered only briefly
 * (RUGCHECK_FAIL_CACHE_MS), so an outage lifts quickly.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('../market/lane');
const { createJupiterLane, tokenMatchesCoin } = require('../market/jupiter');

const RUGCHECK_BASE = 'https://api.rugcheck.xyz';
const RUGCHECK_CACHE_MS = 6 * 3_600_000; // 6 hours — risk reports change slowly; cache hard
const RUGCHECK_FAIL_CACHE_MS = 300_000; // a failure with nothing cached is retried after 5 min, not 6 h
const RUGCHECK_MAX_LOOKUPS = 40; // fresh report fetches per annotate pass (the DexScreener cap discipline)
const RUGCHECK_TOP_FLAGS = 3; // flags shown on the badge / trade ticket
const RUG_BAND_GOOD_MAX = 30;
const RUG_BAND_CAUTION_MAX = 65;

/** Band for RugCheck's score_normalised. Null score → no band (no badge). */
function rugBand(scoreNormalised) {
  if (scoreNormalised == null || !Number.isFinite(Number(scoreNormalised))) return null;
  const s = Number(scoreNormalised);
  if (s <= RUG_BAND_GOOD_MAX) return 'Good';
  if (s <= RUG_BAND_CAUTION_MAX) return 'Caution';
  return 'Danger';
}

const numOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Resolve a universe row to a verified Solana mint against the
 * Jupiter token index [{ mint, symbol, name, marketCap }], or null.
 * Exported for the safety suite: this function is where badges are
 * earned or honestly withheld.
 */
function resolveMint(row, tokens) {
  if (!row || !Array.isArray(tokens) || !tokens.length) return null;
  if (row.id && tokens.some((t) => t.mint === row.id)) return row.id; // the row IS an indexed token
  const sym = String(row.symbol || '').toLowerCase();
  if (!sym) return null;
  const coin = {
    name: row.name || null,
    marketCap: row.market_cap != null ? row.market_cap : (row.marketCap != null ? row.marketCap : null),
  };
  const gated = tokens.filter((t) => t.symbol === sym && tokenMatchesCoin(coin, t));
  return gated.length === 1 ? gated[0].mint : null; // 0 = unknown, ≥2 = ambiguous — both mean no badge
}

function createRugCheckLane({
  apiKey = process.env.RUGCHECK_API_KEY || '',
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  base = RUGCHECK_BASE,
  cacheMs = RUGCHECK_CACHE_MS,
  failCacheMs = RUGCHECK_FAIL_CACHE_MS,
  maxLookups = RUGCHECK_MAX_LOOKUPS,
  mintIndex = null, // test seam: async () => [{ mint, symbol, name, marketCap }]
} = {}) {
  const health = createHealthTracker({ now });
  const cache = new Map(); // mint → { at, badge|null }

  // The default mint index is a dedicated Jupiter lane's full
  // list, consumed exactly as step 1 committed it (its own list
  // cache keeps this from becoming a second chatty caller).
  let jupiterLane = null;
  async function defaultIndex() {
    if (!jupiterLane) jupiterLane = createJupiterLane({ fetchImpl, now, timeoutMs });
    const rows = await jupiterLane.list();
    return rows.map((r) => ({
      mint: r.id,
      symbol: String(r.symbol || '').toLowerCase(),
      name: r.name || null,
      marketCap: r.market_cap != null ? r.market_cap : null,
    }));
  }
  const index = mintIndex || defaultIndex;

  const serve = (entry, stale) => (entry.badge ? { ...entry.badge, stale } : null);

  /**
   * The badge for one mint, or null. Cache-first; a fresh fetch only
   * past the TTL; an outage past the TTL serves the last good badge
   * marked stale rather than inventing or dropping silently.
   */
  async function badgeForMint(mint, { mayFetch = true } = {}) {
    if (!mint) return null;
    const entry = cache.get(mint);
    if (entry && now() - entry.at < (entry.badge ? cacheMs : failCacheMs)) return serve(entry, false);
    if (!mayFetch) return entry ? serve(entry, true) : null;
    try {
      const headers = apiKey ? { 'X-API-KEY': apiKey, accept: 'application/json' } : { accept: 'application/json' };
      const j = await fetchJson(fetchImpl, `${base}/v1/tokens/${encodeURIComponent(mint)}/report/summary`, { headers, timeoutMs });
      if (!j || typeof j !== 'object') throw new Error('Unexpected RugCheck payload');
      health.succeed();
      const score = numOrNull(j.score_normalised);
      const band = rugBand(score);
      if (band == null) { // an answer with no usable score is an absence, not a badge
        const empty = { at: now(), badge: null };
        cache.set(mint, empty);
        return null;
      }
      const flags = (Array.isArray(j.risks) ? j.risks : [])
        .filter((r) => r && r.name)
        .slice(0, RUGCHECK_TOP_FLAGS)
        .map((r) => ({ name: String(r.name), level: r.level != null ? String(r.level) : null }));
      const badge = {
        mint, score, band, flags,
        lpLockedPct: numOrNull(j.lpLockedPct),
        source: 'rugcheck',
        fetchedAt: new Date(now()).toISOString(),
      };
      cache.set(mint, { at: now(), badge });
      return { ...badge, stale: false };
    } catch (err) {
      if (/HTTP 404/.test(err && err.message ? err.message : '')) {
        // RugCheck answered: this mint simply has no report. That is
        // a successful read of an absence — cache it like one.
        health.succeed();
        cache.set(mint, { at: now(), badge: null });
        return null;
      }
      health.fail(err);
      if (entry && entry.badge) return serve(entry, true); // last good, honestly labeled
      cache.set(mint, { at: now(), badge: null });
      return null;
    }
  }

  /**
   * Attach badges to universe rows, in place: row.risk for badged
   * rows, and any previous badge REMOVED from rows that no longer
   * earn one, so a served payload never carries a badge the lane
   * would not stand behind right now. Never throws — a safety lane
   * that can break the markets page is worse than no badge at all.
   */
  async function annotate(rows) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    let tokens = [];
    try { tokens = await index(); } catch { tokens = []; /* index down → only self-mint rows can resolve (none will) */ }
    // Resolve first (cheap, local), then fetch under the pass budget
    // in small parallel batches — a cold cache must not serialize
    // forty report fetches into the desk's first page load.
    const queue = [];
    for (const row of rows) {
      delete row.risk;
      let mint = null;
      try { mint = resolveMint(row, tokens); } catch { mint = null; }
      if (!mint) continue;
      queue.push({ row, mint, mayFetch: false });
    }
    let fetches = 0;
    for (const job of queue) {
      const entry = cache.get(job.mint);
      const fresh = entry && now() - entry.at < (entry.badge ? cacheMs : failCacheMs);
      job.mayFetch = fresh || fetches < maxLookups;
      if (!fresh && job.mayFetch) fetches++;
    }
    const BATCH = 8;
    for (let i = 0; i < queue.length; i += BATCH) {
      await Promise.all(queue.slice(i, i + BATCH).map(async ({ row, mint, mayFetch }) => {
        try {
          const badge = await badgeForMint(mint, { mayFetch });
          if (badge) row.risk = badge;
        } catch { /* one bad row never sinks the page */ }
      }));
    }
    return rows;
  }

  return {
    name: 'rugcheck',
    badgeForMint,
    annotate,
    health: () => ({ rugcheck: health.snapshot() }),
  };
}

module.exports = {
  createRugCheckLane, resolveMint, rugBand,
  RUGCHECK_BASE, RUGCHECK_CACHE_MS, RUGCHECK_FAIL_CACHE_MS,
  RUGCHECK_MAX_LOOKUPS, RUGCHECK_TOP_FLAGS, RUG_BAND_GOOD_MAX, RUG_BAND_CAUTION_MAX,
};
