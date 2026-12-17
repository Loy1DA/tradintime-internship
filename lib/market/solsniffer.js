'use strict';
/**
 * SolSniffer lane — an env-gated lane in the Solana Tracker /
 * Birdeye shape: SOLSNIFFER_API_KEY in the environment arms it;
 * without the key the lane reports itself off, is never called,
 * and the diligence panel simply has no SolSniffer section
 * (graceful absence: the baseline is complete without it; this
 * lane only deepens it).
 *
 * What it adds when armed: SolSniffer's own read of a token —
 * the Snifscore (0–100, higher = lower risk) and the counts of
 * high / moderate / low audit indicators behind it, plus the
 * audit's authority / LP facts when the payload carries them.
 * Parsed defensively off GET /api/v2/token/{mint} (X-API-KEY
 * header): a field the payload does not carry stays null, and a
 * payload with nothing usable reads as no facts at all.
 *
 * The free tier is 100 calls a month — the scarcest budget on
 * the desk — so the lane is called only from the diligence
 * panel (never from market rows) and a read is cached for six
 * hours.
 */

const SOLSNIFFER_BASE = 'https://solsniffer.com';
const CACHE_MS = 6 * 3_600_000;

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function boolOrNull(v) {
  return typeof v === 'boolean' ? v : null;
}

/**
 * One indicator bucket's count. The bucket carries a count and
 * a details payload that may arrive as a JSON string or an
 * object; the count is the fact, details are never parsed for
 * numbers — but a bucket whose count is missing and whose
 * details are a plain list still honestly says how many.
 */
function bucketCount(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const count = numOrNull(bucket.count);
  if (count != null) return count;
  let details = bucket.details;
  if (typeof details === 'string') {
    try { details = JSON.parse(details); } catch { details = null; }
  }
  if (Array.isArray(details)) return details.length;
  if (details && typeof details === 'object') return Object.keys(details).length;
  return null;
}

function createSolSnifferLane({
  apiKey = process.env.SOLSNIFFER_API_KEY || '',
  fetchImpl = (...a) => fetch(...a),
  now = () => Date.now(),
  base = SOLSNIFFER_BASE,
  cacheMs = CACHE_MS,
} = {}) {
  const cache = new Map(); // mint → { at, facts|null }

  function configured() { return Boolean(apiKey); }

  async function tokenFacts(mint) {
    if (!apiKey || !mint) return null;
    const hit = cache.get(mint);
    if (hit && now() - hit.at < cacheMs) return hit.facts;
    let facts = null;
    try {
      const res = await fetchImpl(`${base}/api/v2/token/${encodeURIComponent(mint)}`, {
        headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
      });
      if (!res || !res.ok) throw new Error(`solsniffer http ${res && res.status}`);
      const body = await res.json();
      const td = (body && body.tokenData) || {};
      const indicators = td.indicatorData || {};
      const audit = td.auditRisk || {};
      facts = {
        snifscore: numOrNull(td.score),
        highCount: bucketCount(indicators.high),
        moderateCount: bucketCount(indicators.moderate),
        lowCount: bucketCount(indicators.low),
        mintDisabled: boolOrNull(audit.mintDisabled),
        freezeDisabled: boolOrNull(audit.freezeDisabled),
        lpBurned: boolOrNull(audit.lpBurned),
        top10Holders: numOrNull(audit.top10Holders),
      };
      if (Object.values(facts).every((v) => v == null)) facts = null;
    } catch { facts = null; }
    cache.set(mint, { at: now(), facts });
    return facts;
  }

  function health() {
    return configured() ? 'configured' : 'off';
  }

  return { configured, tokenFacts, health };
}

module.exports = { createSolSnifferLane, SOLSNIFFER_BASE };
