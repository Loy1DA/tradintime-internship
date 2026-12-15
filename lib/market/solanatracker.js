'use strict';
/**
 * Solana Tracker lane (baseline block 8) — an env-gated lane,
 * built so the key drops in later with no code change:
 * SOLANA_TRACKER_API_KEY in the environment arms it; without the
 * key the lane reports itself off, is never called, and the
 * diligence panel simply has no tracker section (graceful
 * absence, the free-tier discipline: the baseline is complete
 * without it; this lane only deepens it).
 *
 * What it adds when armed: the labelled wallet classes the free
 * lanes cannot see — bundler / sniper / insider percentages and
 * a risk score for a token — parsed defensively off the token
 * read. A field the payload does not carry stays null; the lane
 * never derives a class from another class's number.
 */

const ST_BASE = 'https://data.solanatracker.io';
const CACHE_MS = 30 * 60_000;

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function createSolanaTrackerLane({
  apiKey = process.env.SOLANA_TRACKER_API_KEY || '',
  fetchImpl = (...a) => fetch(...a),
  now = () => Date.now(),
  base = ST_BASE,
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
      const res = await fetchImpl(`${base}/tokens/${mint}`, {
        headers: { 'x-api-key': apiKey, accept: 'application/json' },
      });
      if (!res || !res.ok) throw new Error(`solanatracker http ${res && res.status}`);
      const body = await res.json();
      const risk = (body && body.risk) || {};
      facts = {
        riskScore: numOrNull(risk.score),
        bundlerPct: numOrNull(risk.bundlerPercentage != null ? risk.bundlerPercentage : (body.bundlers && body.bundlers.percentage)),
        sniperPct: numOrNull(risk.sniperPercentage != null ? risk.sniperPercentage : (body.snipers && body.snipers.percentage)),
        insiderPct: numOrNull(risk.insiderPercentage != null ? risk.insiderPercentage : (body.insiders && body.insiders.percentage)),
      };
      if (facts.riskScore == null && facts.bundlerPct == null && facts.sniperPct == null && facts.insiderPct == null) facts = null;
    } catch { facts = null; }
    cache.set(mint, { at: now(), facts });
    return facts;
  }

  function health() {
    return configured() ? 'configured' : 'off';
  }

  return { configured, tokenFacts, health };
}

module.exports = { createSolanaTrackerLane, ST_BASE };
