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
 *
 * Insider networks (Eric, 2026-12-15) ride the FULL report, which
 * the summary does not carry: `insiderNetworks` — the linked-wallet
 * clusters the ticket flags before confirm, as COUNTS (networks,
 * wallets, types). No still-held percentage is computed from them:
 * Grok's Audit50 (2026-12-15) proved the report's `currentHolding`
 * is NOT a share of supply (one WIF network's holding read 4.1×
 * the whole supply), so a percentage would be a fabricated number.
 * The full report is heavy, so it is fetched only when a ticket
 * opens for that one token — never per market row — on the same
 * hard cache, with the insiders graph read as type corroboration
 * when a token flags.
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
 * Insider-network facts from a FULL RugCheck report payload (the
 * summary the badge rides carries none of this). The full report's
 * `insiderNetworks` are clusters of wallets RugCheck believes moved
 * together — trade networks (wallets that traded the token
 * together) and transfer networks (wallets funded from the same
 * source). The facts are the COUNTS: how many networks, how many
 * wallets across them, of which kinds.
 *
 * NO PERCENTAGE (Audit50, 2026-12-15): each network carries a
 * `currentHolding`, and this module used to divide the sum by the
 * token's total supply and call it the still-held share. Grok's
 * audit of the sibling app proved that field is not a share of
 * supply at all — on WIF one network's `currentHolding` was 4.1×
 * the whole supply, and the desk printed "411.9% of supply". The
 * percentage is dead: `stillHeldPct` is carried as null so the
 * shape stays stable, and the flag lines use the "detected"
 * wording. Counts are counts; a share would be a fabrication.
 *
 * WORDING LAW (Eric, 2026-12-15): these are trade/transfer
 * networks, NOT same-slot bundles, and a large transfer network
 * can be an airdrop distribution. Nothing here is ever labeled a
 * "bundler" — the flags say "insider networks detected" and let
 * the counts speak.
 *
 * Returns null when the report shows no networks — absence of
 * insider data renders as absence, never as a clean bill.
 */
function insiderFacts(report) {
  if (!report || typeof report !== 'object') return null;
  const nets = (Array.isArray(report.insiderNetworks) ? report.insiderNetworks : [])
    .filter((n) => n && typeof n === 'object');
  if (!nets.length) return null;
  let wallets = 0;
  let largestTransferWallets = 0;
  const types = {};
  for (const n of nets) {
    const size = numOrNull(n.size) || 0;
    wallets += size;
    const type = n.type != null ? String(n.type).toLowerCase() : 'unknown';
    types[type] = (types[type] || 0) + 1;
    if (type === 'transfer' && size > largestTransferWallets) largestTransferWallets = size;
  }
  // graphInsidersDetected counts the wallets in the graph (BONK:
  // one 48-wallet network, graphInsidersDetected 48) — a fallback
  // for the wallet total when network sizes are missing, never a
  // network count.
  const graphWallets = numOrNull(report.graphInsidersDetected);
  return {
    networks: nets.length,
    wallets: wallets > 0 ? wallets : graphWallets,
    stillHeldPct: null, // dead by ruling (Audit50) — see the note above
    types,
    largestTransferWallets: largestTransferWallets || null,
    source: 'rugcheck',
  };
}

/**
 * The rest of the full report the ticket already pays to fetch
 * (§2 #10): the report's FULL risk list (the badge's summary shows
 * three) and its LP-lock figure, read defensively — a field the
 * payload does not carry stays absent, never estimated. Returns
 * null when the report carries neither.
 */
function reportDepth(report) {
  if (!report || typeof report !== 'object') return null;
  const risks = (Array.isArray(report.risks) ? report.risks : [])
    .filter((r) => r && r.name)
    .map((r) => ({
      name: String(r.name),
      level: r.level != null ? String(r.level) : null,
      description: r.description != null ? String(r.description).slice(0, 240) : null,
    }));
  let lpLockedPct = numOrNull(report.lpLockedPct);
  if (lpLockedPct == null && Array.isArray(report.markets)) {
    // Some reports carry the lock per market instead of at the
    // top: the deepest lock is the one that binds the token.
    for (const m of report.markets) {
      const v = numOrNull(m && m.lp && m.lp.lpLockedPercentage) ?? numOrNull(m && m.lpLockedPercentage);
      if (v != null && (lpLockedPct == null || v > lpLockedPct)) lpLockedPct = v;
    }
  }
  // A zero here is RugCheck's UNMEASURED value, not a measurement
  // (Audit50, S3 pattern: on SOL the report's 0 printed on the
  // sibling app's panel as the fact "Liquidity locked: 0%"). A
  // lock RugCheck actually assessed reads positive; a 0 becomes
  // no-data, and the panel goes silent on the figure instead of
  // stating a false one.
  if (lpLockedPct != null && lpLockedPct <= 0) lpLockedPct = null;
  if (!risks.length && lpLockedPct == null) return null;
  return { risks, lpLockedPct };
}

/**
 * The ticket lines for insider facts: factual, numbered, advisory.
 * Empty when there are no facts — the flag simply doesn't appear.
 * The headline is the "detected" form — no percentage, ever
 * (Audit50: the still-held share was a fabricated number).
 */
function insiderFlagLines(facts) {
  if (!facts || !facts.networks) return [];
  const netWord = facts.networks === 1 ? 'network' : 'networks';
  const walletPart = facts.wallets != null
    ? ` (${Number(facts.wallets).toLocaleString('en-US')} linked wallets)` : '';
  const lines = [`RugCheck insider check: ${facts.networks} insider ${netWord}${walletPart} detected on this token.`];
  const types = facts.types || {};
  const glosses = [];
  if (types.trade) glosses.push('trade networks are wallets that traded this token together');
  if (types.transfer) glosses.push('transfer networks are wallets funded from the same source');
  if (glosses.length) lines.push(`Linked wallets, two kinds: ${glosses.join('; ')}.`);
  if (facts.largestTransferWallets != null && facts.largestTransferWallets >= 1000) {
    lines.push(`One transfer network alone spans ${Number(facts.largestTransferWallets).toLocaleString('en-US')} wallets — a network that size is often an airdrop distribution.`);
  }
  if (facts.stale) lines.push('Insider data is stale — the last good RugCheck read, not a fresh one.');
  return lines;
}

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
  const insiderCache = new Map(); // mint → { at, facts|null } — full reports are heavy; same hard cache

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
      // Same zero law as the full report's depth: the summary's
      // 0 is RugCheck's unmeasured value, never a "0% locked" fact.
      const lpRaw = numOrNull(j.lpLockedPct);
      const badge = {
        mint, score, band, flags,
        lpLockedPct: lpRaw != null && lpRaw > 0 ? lpRaw : null,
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
   * Insider-network facts for one mint, or null. The FULL report is
   * heavy (megabytes on a big token), so this is fetched only when
   * a trade ticket opens for the token — never per market row —
   * and cached on the badge's own hard TTL. When the report flags
   * networks, the dedicated insiders graph is read too, to confirm
   * the network types from the graph itself; a graph failure
   * leaves the report's facts standing. Any other failure (rate
   * limit included) serves the last good facts marked stale, or
   * null — the flag simply doesn't appear. Never throws.
   */
  async function insidersForMint(mint) {
    if (!mint) return null;
    const entry = insiderCache.get(mint);
    if (entry && now() - entry.at < (entry.facts ? cacheMs : failCacheMs)) {
      return entry.facts ? { ...entry.facts, stale: false } : null;
    }
    const headers = apiKey ? { 'X-API-KEY': apiKey, accept: 'application/json' } : { accept: 'application/json' };
    try {
      const report = await fetchJson(fetchImpl, `${base}/v1/tokens/${encodeURIComponent(mint)}/report`, { headers, timeoutMs });
      if (!report || typeof report !== 'object') throw new Error('Unexpected RugCheck payload');
      health.succeed();
      let facts = insiderFacts(report);
      // The report's depth (§2 #10) rides the same fetch: full
      // risk list + LP lock for the ticket's diligence lines. It
      // attaches even when the report shows no insider networks —
      // depth is not conditional on insiders existing.
      const depth = reportDepth(report);
      if (depth) facts = { ...(facts || { networks: 0, wallets: null, stillHeldPct: null, types: {}, source: 'rugcheck' }), ...depth };
      if (facts) {
        try {
          const graph = await fetchJson(fetchImpl, `${base}/v1/tokens/${encodeURIComponent(mint)}/insiders/graph`, { headers, timeoutMs });
          if (Array.isArray(graph) && graph.length) {
            const graphTypes = {};
            for (const g of graph) {
              const type = g && g.network_type != null ? String(g.network_type).toLowerCase() : 'unknown';
              graphTypes[type] = (graphTypes[type] || 0) + 1;
            }
            // The graph is the authority on types when the report's
            // own type fields are missing; otherwise it corroborates.
            if (!facts.types.trade && !facts.types.transfer) facts = { ...facts, types: graphTypes };
            facts = { ...facts, graphNetworks: graph.length };
          }
        } catch { /* enrichment only — the report's facts stand */ }
      }
      insiderCache.set(mint, { at: now(), facts });
      return facts ? { ...facts, stale: false } : null;
    } catch (err) {
      const msg = err && err.message ? err.message : '';
      if (/HTTP (404|400)/.test(msg)) {
        // RugCheck answered: no full report for this mint (the full
        // report answers 400 "not found" where the summary 404s).
        // A successful read of an absence — cache it like one.
        health.succeed();
        insiderCache.set(mint, { at: now(), facts: null });
        return null;
      }
      health.fail(err);
      if (entry && entry.facts) return { ...entry.facts, stale: true };
      insiderCache.set(mint, { at: now(), facts: null });
      return null;
    }
  }

  /**
   * Insider facts for a universe row: resolve the verified mint
   * exactly as the badge does (never by symbol alone), then read
   * the full report for that mint. Null when the row earns no
   * verified mint. Never throws.
   */
  async function insidersForRow(row) {
    try {
      if (!row) return null;
      let tokens = [];
      try { tokens = await index(); } catch { tokens = []; }
      const mint = resolveMint(row, tokens);
      if (!mint) return null;
      return await insidersForMint(mint);
    } catch { return null; }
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
    insidersForMint,
    insidersForRow,
    annotate,
    health: () => ({ rugcheck: health.snapshot() }),
  };
}

module.exports = {
  createRugCheckLane, resolveMint, rugBand, insiderFacts, insiderFlagLines, reportDepth,
  RUGCHECK_BASE, RUGCHECK_CACHE_MS, RUGCHECK_FAIL_CACHE_MS,
  RUGCHECK_MAX_LOOKUPS, RUGCHECK_TOP_FLAGS, RUG_BAND_GOOD_MAX, RUG_BAND_CAUTION_MAX,
};
