'use strict';
/**
 * GoPlus lane — the second safety voice (added 2026-12-14 on
 * Eric's ruling: park Pyth, add both lanes; API audit §2B).
 *
 * RugCheck reads a token's risk posture its way; GoPlus reads the
 * same mint a different way — mint and freeze authority still
 * active, metadata still mutable, holder concentration — through
 * its Solana token-security endpoint. The desk carries both
 * signals side by side (row.risk from RugCheck, row.security from
 * GoPlus), each labeled with its own source. Two methodologies
 * disagreeing about a token is itself information — the desk
 * surfaces the disagreement, it does not average it away and it
 * does not treat it as an error. And the standing rule binds this
 * lane exactly as it binds RugCheck: the signal is information,
 * never a gate. A GoPlus outage removes signals, never trades.
 *
 * API shape (the Solana endpoint, labelled beta in GoPlus's own
 * reference):
 *   GET https://api.gopluslabs.io/api/v1/solana/token_security
 *         ?contract_addresses={mint}
 *   → { code: 1, result: { [mint]: { mintable: { status },
 *        freezable: { status }, metadata_mutable: { status },
 *        non_transferable, holders: [{ percent }], holder_count } } }
 * A field's status is the string '1' when the authority is still
 * live (the creator can still mint / freeze / rewrite metadata)
 * and '0' when it is renounced. Holder `percent` values are
 * fractions of supply (0.1062 ≈ 10.6%).
 *
 * THE KEY SITUATION, stated plainly (the audit asked for exactly
 * this): GoPlus's documented free tier (150k compute units/month)
 * is a console tier — an app_key + app_secret pair exchanged for
 * an access token. The Solana beta endpoint, however, answered
 * keyless in live probes on 2026-12-14, so this lane runs keyless
 * today, the way the RugCheck lane does. When GOPLUS_API_KEY is
 * set it rides as an Authorization: Bearer token (the documented
 * consumption form); if a keyed call is refused (401/403) the lane
 * retries once keyless rather than go blind over a stale key. If
 * GoPlus ever closes the beta, wiring the full app_key/app_secret
 * handshake is the follow-up — the lane will read as down in
 * health, signals will simply be absent, and nothing will break.
 *
 * Mint resolution is RugCheck's, imported, not reinvented: a
 * signal attaches only through a VERIFIED mint — the row is a
 * Jupiter-indexed token, or exactly one indexed token under its
 * symbol passes the identity gate. Never a signal by symbol alone.
 *
 * Cache discipline is RugCheck's too: reports change slowly, so a
 * signal is fresh for GOPLUS_CACHE_MS; past that, a failed refetch
 * serves the last good signal MARKED STALE; a mint GoPlus has no
 * data for is cached as a plain absence; a cold failure is
 * remembered only briefly.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('../market/lane');
const { createJupiterLane } = require('../market/jupiter');
const { resolveMint } = require('./rugcheck');

const GOPLUS_BASE = 'https://api.gopluslabs.io';
const GOPLUS_CACHE_MS = 6 * 3_600_000; // 6 hours — security posture changes slowly; cache hard
const GOPLUS_FAIL_CACHE_MS = 300_000; // a failure with nothing cached is retried after 5 min
const GOPLUS_MAX_LOOKUPS = 40; // fresh lookups per annotate pass (the RugCheck cap discipline)
const GOPLUS_TOP_FLAGS = 3; // flags shown on the signal / trade ticket
const GOPLUS_TOP_HOLDER_WARN_PCT = 20; // one wallet over this share of supply is a flag
const GOPLUS_TOP10_WARN_PCT = 50; // the top ten over this share, likewise

const numOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const statusOn = (field) => Boolean(field) && String(field.status) === '1';
const pct1 = (fraction) => Math.round(fraction * 1000) / 10; // fraction → percent, one decimal

/**
 * Extract the desk's signal from one mint's raw GoPlus result, or
 * null when the payload is not a usable report. Pure — exported
 * for the safety suite: this function is where GoPlus's fields
 * become the desk's vocabulary.
 */
function goplusSignal(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mintAuthorityActive = statusOn(raw.mintable);
  const freezeAuthorityActive = statusOn(raw.freezable);
  const metadataMutable = statusOn(raw.metadata_mutable);
  const nonTransferable = String(raw.non_transferable) === '1';
  const holders = (Array.isArray(raw.holders) ? raw.holders : [])
    .map((x) => numOrNull(x && x.percent))
    .filter((n) => n != null && n >= 0)
    .sort((a, b) => b - a);
  const topHolderPct = holders.length ? pct1(holders[0]) : null;
  const top10HolderPct = holders.length ? pct1(holders.slice(0, 10).reduce((s, n) => s + n, 0)) : null;

  const flags = [];
  if (mintAuthorityActive) flags.push({ name: 'Mint authority still active — the creator can mint new supply', level: 'danger' });
  if (freezeAuthorityActive) flags.push({ name: 'Freeze authority still active — the creator can freeze wallets', level: 'danger' });
  if (nonTransferable) flags.push({ name: 'Token is non-transferable', level: 'danger' });
  if (metadataMutable) flags.push({ name: 'Metadata still mutable — the creator can rewrite name, symbol, image', level: 'warning' });
  if (topHolderPct != null && topHolderPct >= GOPLUS_TOP_HOLDER_WARN_PCT) {
    flags.push({ name: `Top holder controls ${topHolderPct}% of supply`, level: 'warning' });
  }
  if (top10HolderPct != null && top10HolderPct >= GOPLUS_TOP10_WARN_PCT) {
    flags.push({ name: `Top 10 holders control ${top10HolderPct}% of supply`, level: 'warning' });
  }

  // holder_count of 0 is GoPlus's UNMEASURED value, not a count
  // (Audit50, S3 pattern: the sibling app's panel printed "0
  // holders" as a fact for a token GoPlus had not counted). A
  // token with a report has holders; a 0 becomes no-data.
  const holderCountRaw = numOrNull(raw.holder_count);
  return {
    mintAuthorityActive,
    freezeAuthorityActive,
    metadataMutable,
    nonTransferable,
    topHolderPct,
    top10HolderPct,
    holderCount: holderCountRaw != null && holderCountRaw > 0 ? holderCountRaw : null,
    flags: flags.slice(0, GOPLUS_TOP_FLAGS),
    // The full flag list (§2 #9): the summary surfaces slice to
    // the top few, but the payload carried them all — the token
    // page's diligence panel reads flagsAll and shows every one.
    flagsAll: flags,
  };
}

function createGoPlusLane({
  apiKey = process.env.GOPLUS_API_KEY || '',
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  base = GOPLUS_BASE,
  cacheMs = GOPLUS_CACHE_MS,
  failCacheMs = GOPLUS_FAIL_CACHE_MS,
  maxLookups = GOPLUS_MAX_LOOKUPS,
  mintIndex = null, // test seam: async () => [{ mint, symbol, name, marketCap }]
} = {}) {
  const health = createHealthTracker({ now });
  const cache = new Map(); // mint → { at, signal|null }

  // The default mint index is the same Jupiter full list RugCheck
  // resolves against (each safety lane holds its own lane instance;
  // the list cache inside it keeps this from becoming a chatty
  // second caller).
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

  const serve = (entry, stale) => (entry.signal ? { ...entry.signal, stale } : null);

  async function fetchReport(mint) {
    const url = `${base}/api/v1/solana/token_security?contract_addresses=${encodeURIComponent(mint)}`;
    const attempt = (keyed) => fetchJson(fetchImpl, url, {
      headers: keyed && apiKey
        ? { accept: 'application/json', Authorization: `Bearer ${apiKey}` }
        : { accept: 'application/json' },
      timeoutMs,
    });
    try {
      return await attempt(true);
    } catch (err) {
      // A refused key must not blind a lane the open beta would
      // serve: one keyless retry, then the failure stands.
      if (apiKey && /HTTP 40[13]/.test(err && err.message ? err.message : '')) return attempt(false);
      throw err;
    }
  }

  /**
   * The signal for one mint, or null. Cache-first; a fresh fetch
   * only past the TTL; an outage past the TTL serves the last good
   * signal marked stale rather than inventing or dropping silently.
   */
  async function signalForMint(mint, { mayFetch = true } = {}) {
    if (!mint) return null;
    const entry = cache.get(mint);
    if (entry && now() - entry.at < (entry.signal ? cacheMs : failCacheMs)) return serve(entry, false);
    if (!mayFetch) return entry ? serve(entry, true) : null;
    try {
      const j = await fetchReport(mint);
      if (!j || typeof j !== 'object' || j.code !== 1) {
        throw new Error(`GoPlus answered code ${j && j.code} (${(j && j.message) || 'no message'})`);
      }
      health.succeed();
      const raw = j.result && typeof j.result === 'object' ? j.result[mint] : null;
      const extracted = goplusSignal(raw);
      if (!extracted) { // the API answered: this mint simply has no report
        cache.set(mint, { at: now(), signal: null });
        return null;
      }
      const signal = { mint, ...extracted, source: 'goplus', fetchedAt: new Date(now()).toISOString() };
      cache.set(mint, { at: now(), signal });
      return { ...signal, stale: false };
    } catch (err) {
      health.fail(err);
      if (entry && entry.signal) return serve(entry, true); // last good, honestly labeled
      cache.set(mint, { at: now(), signal: null });
      return null;
    }
  }

  /**
   * Attach signals to universe rows, in place: row.security for
   * signaled rows, and any previous signal REMOVED from rows that
   * no longer earn one. Never throws — a safety lane that can break
   * the markets page is worse than no signal at all.
   */
  async function annotate(rows) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    let tokens = [];
    try { tokens = await index(); } catch { tokens = []; }
    const queue = [];
    for (const row of rows) {
      delete row.security;
      let mint = null;
      try { mint = resolveMint(row, tokens); } catch { mint = null; }
      if (!mint) continue;
      queue.push({ row, mint, mayFetch: false });
    }
    let fetches = 0;
    for (const job of queue) {
      const entry = cache.get(job.mint);
      const fresh = entry && now() - entry.at < (entry.signal ? cacheMs : failCacheMs);
      job.mayFetch = fresh || fetches < maxLookups;
      if (!fresh && job.mayFetch) fetches++;
    }
    // A narrower batch than RugCheck's: the keyless beta's ceiling
    // is low (a live pass met its 4029 rate code), and the 6-hour
    // cache means coverage converges across passes anyway — there
    // is no prize for bursting a free tier.
    const BATCH = 4;
    for (let i = 0; i < queue.length; i += BATCH) {
      await Promise.all(queue.slice(i, i + BATCH).map(async ({ row, mint, mayFetch }) => {
        try {
          const signal = await signalForMint(mint, { mayFetch });
          if (signal) row.security = signal;
        } catch { /* one bad row never sinks the page */ }
      }));
    }
    return rows;
  }

  return {
    name: 'goplus',
    signalForMint,
    annotate,
    health: () => ({ goplus: health.snapshot() }),
  };
}

module.exports = {
  createGoPlusLane, goplusSignal,
  GOPLUS_BASE, GOPLUS_CACHE_MS, GOPLUS_FAIL_CACHE_MS,
  GOPLUS_MAX_LOOKUPS, GOPLUS_TOP_FLAGS,
  GOPLUS_TOP_HOLDER_WARN_PCT, GOPLUS_TOP10_WARN_PCT,
};
