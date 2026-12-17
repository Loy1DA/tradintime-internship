'use strict';
/**
 * SolSniffer lane — the third safety voice (added 2026-12-17;
 * Eric's free-key pass: SOLSNIFFER_API_KEY arms it).
 *
 * SolSniffer reads a Solana token its own way: 20+ security
 * indicators rolled into one Snifscore (0–100, higher = fewer
 * detected risks — the INVERSE of RugCheck's score_normalised,
 * never mix the two scales), plus the audit's risk list, the top
 * holders, the liquidity details and the deployer. It joins the
 * diligence panel as a third voice beside RugCheck and GoPlus —
 * methodologies disagreeing is information, and like every safety
 * lane the score is information, never a gate.
 *
 * THE ENDPOINT IS UNVERIFIED — READ THIS BEFORE "FIXING" IT.
 * As of 2026-12-17, Solsniffer publishes NO machine-readable API
 * reference: its GitBook (solsniffer.gitbook.io) is a one-page
 * mission stub, its GitHub org has no public repositories, and
 * solsniffer.com/api-service is a marketing page in front of a
 * login-gated dashboard. Third-party integrations disagree with
 * each other about the base URL, the token-audit path AND the
 * auth header (X-API-KEY vs Authorization: Bearer), so there is
 * no honest shape to code against. Per the standing rule — never
 * guess an endpoint — SOLSNIFFER_AUDIT_URL below stays null and
 * THE LANE MAKES NO NETWORK CALL while it is null, key or no key.
 * What is built and tested is everything around the call: the
 * env gate, the defensive parser (field spellings provisional,
 * read off the vocabulary the official API page itself uses —
 * Snifscore, audit risks, top-50 holders, deployer — and to be
 * re-checked against a real response the day the endpoint is
 * verified), the cache and budget discipline, the health, and the
 * diligence wiring. Verifying the endpoint takes one documented
 * reference or one live response shape; then the constant is the
 * only change.
 *
 * CALL BUDGET (the free plan is 100 calls/month — the scarcest
 * budget on the desk): a scan is fetched ONLY from the diligence
 * read, never from a market-row annotate pass (this lane has no
 * annotate on purpose), and a fetched scan is cached for days
 * (SOLSNIFFER_CACHE_MS). An answered absence caches for a day, a
 * transport failure for minutes, and every attempted call counts
 * against the monthly budget the lane tracks itself — at the cap
 * the lane serves cache or silence rather than spend. The budget
 * is visible in health (callsUsed / callsBudget / budgetMonth),
 * so a burning lane is a seen lane. The counter is in-memory: a
 * deploy resets it, and the cache discipline is the real guard.
 *
 * Defensive parsing, the house rule: a field the payload does not
 * carry stays null; a payload with no usable Snifscore is an
 * absence, not a scan; nothing is derived from another field's
 * number.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('../market/lane');

const SOLSNIFFER_BASE = 'https://api.solsniffer.com'; // UNVERIFIED — see header; not called while AUDIT_URL is null
const SOLSNIFFER_AUDIT_URL = null; // UNVERIFIED — {mint} template when verified; null = the lane makes no call
const SOLSNIFFER_CACHE_MS = 72 * 3_600_000; // 3 days — scans change slowly and calls are scarce
const SOLSNIFFER_ABSENCE_CACHE_MS = 24 * 3_600_000; // an answered "no scan" holds for a day
const SOLSNIFFER_FAIL_CACHE_MS = 300_000; // a transport failure is retried after 5 min, not 3 days
const SOLSNIFFER_CALL_BUDGET = 100; // free plan: 100 calls per month
const SOLSNIFFER_MAX_FLAGS = 50;
const SOLSNIFFER_MAX_HOLDERS = 50; // the audit's own top-50

const numOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const strOrNull = (v) => (v != null && String(v).length ? String(v) : null);

/**
 * Extract the desk's scan from one raw SolSniffer payload, or
 * null when the payload carries no usable Snifscore. Pure —
 * exported for the safety suite: this function is where
 * SolSniffer's fields become the desk's vocabulary. PROVISIONAL
 * (see header): the spellings tolerated here are the product's
 * documented vocabulary in its common written forms; the day the
 * endpoint is verified, this parser is re-checked against a real
 * response before the lane is allowed to speak.
 */
function solsnifferScan(raw, mint, now = () => Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const body = raw.data && typeof raw.data === 'object' ? raw.data : raw; // tolerate an envelope
  const snifscore = numOrNull(
    body.snifscore != null ? body.snifscore
      : body.snifScore != null ? body.snifScore
        : body.Snifscore != null ? body.Snifscore : body.score,
  );
  if (snifscore == null || snifscore < 0 || snifscore > 100) return null; // no usable score → an absence, not a scan
  const flagSrc = [body.risks, body.riskIndicators, body.risk_indicators, body.flags, body.auditRisks]
    .find((a) => Array.isArray(a)) || [];
  const flags = flagSrc
    .map((f) => {
      if (typeof f === 'string') return { name: f, level: null };
      if (f && typeof f === 'object' && f.name != null) {
        return { name: String(f.name), level: f.level != null ? String(f.level) : (f.severity != null ? String(f.severity) : null) };
      }
      if (f && typeof f === 'object' && f.title != null) return { name: String(f.title), level: f.level != null ? String(f.level) : null };
      return null;
    })
    .filter(Boolean)
    .slice(0, SOLSNIFFER_MAX_FLAGS);
  const holderSrc = [body.topHolders, body.top_holders, body.holders].find((a) => Array.isArray(a)) || [];
  const topHolders = holderSrc
    .filter((x) => x && typeof x === 'object')
    .slice(0, SOLSNIFFER_MAX_HOLDERS)
    .map((x) => ({
      address: strOrNull(x.address != null ? x.address : (x.wallet != null ? x.wallet : x.owner)),
      pct: numOrNull(x.percentage != null ? x.percentage : (x.percent != null ? x.percent : x.pct)),
    }));
  return {
    mint,
    snifscore,
    flags,
    topHolders,
    deployer: strOrNull(body.deployer != null ? body.deployer : (body.creator != null ? body.creator : body.deployerAddress)),
    source: 'solsniffer',
    fetchedAt: new Date(now()).toISOString(),
  };
}

function createSolSnifferLane({
  apiKey = process.env.SOLSNIFFER_API_KEY || '',
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  base = SOLSNIFFER_BASE,
  auditUrl = SOLSNIFFER_AUDIT_URL, // null in production until verified; the suite drives the seam
  cacheMs = SOLSNIFFER_CACHE_MS,
  absenceCacheMs = SOLSNIFFER_ABSENCE_CACHE_MS,
  failCacheMs = SOLSNIFFER_FAIL_CACHE_MS,
  callBudget = SOLSNIFFER_CALL_BUDGET,
} = {}) {
  const tracker = createHealthTracker({ now });
  const cache = new Map(); // mint → { at, scan|null, kind: 'scan'|'absence'|'fail' }
  let budget = { month: null, used: 0 };

  function configured() { return Boolean(apiKey); }
  function endpointVerified() { return Boolean(auditUrl); }
  function monthKey() { return new Date(now()).toISOString().slice(0, 7); } // UTC YYYY-MM
  function budgetUsed() {
    return budget.month === monthKey() ? budget.used : 0;
  }
  function spendCall() {
    const m = monthKey();
    if (budget.month !== m) budget = { month: m, used: 0 };
    budget.used++;
  }

  const serve = (entry, stale) => (entry.scan ? { ...entry.scan, stale } : null);
  const freshFor = (entry) => (entry.kind === 'scan' ? cacheMs : entry.kind === 'absence' ? absenceCacheMs : failCacheMs);

  /**
   * The scan for one mint, or null. Diligence reads only — there
   * is deliberately no annotate(): 100 calls a month does not
   * survive market rows. Cache-first on a days-long TTL; past it,
   * a failed refetch serves the last good scan marked stale. And
   * while the endpoint is unverified (auditUrl null) this returns
   * cache or null WITHOUT any network call — the lane is dark,
   * honestly, until the shape is proven. Never throws.
   */
  async function scanForMint(mint) {
    if (!mint || !apiKey) return null;
    const entry = cache.get(mint);
    if (entry && now() - entry.at < freshFor(entry)) return serve(entry, false);
    if (!auditUrl) return null; // UNVERIFIED endpoint — no call is made, ever, while this holds
    if (budgetUsed() >= callBudget) {
      // The month's calls are spent: serve what is held, or silence.
      return entry ? serve(entry, true) : null;
    }
    spendCall(); // an attempted call counts — a timeout may still have reached them
    try {
      const url = auditUrl.includes('{mint}')
        ? auditUrl.replace('{mint}', encodeURIComponent(mint))
        : `${base}${auditUrl}${encodeURIComponent(mint)}`;
      // UNVERIFIED header (see header note): X-API-KEY is the
      // ecosystem convention and one of the two forms third-party
      // integrations report; it is re-checked with the endpoint.
      const j = await fetchJson(fetchImpl, url, {
        headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
        timeoutMs,
      });
      const scan = solsnifferScan(j, mint, now);
      tracker.succeed();
      cache.set(mint, { at: now(), scan, kind: scan ? 'scan' : 'absence' });
      return scan ? { ...scan, stale: false } : null;
    } catch (err) {
      tracker.fail(err);
      if (entry && entry.scan) return serve(entry, true); // last good, honestly labeled
      cache.set(mint, { at: now(), scan: null, kind: 'fail' });
      return null;
    }
  }

  function health() {
    const snap = tracker.snapshot();
    return {
      solsniffer: {
        on: configured(),
        ok: snap.ok,
        lastOkAt: snap.lastOkAt,
        lastError: snap.lastError,
        endpointVerified: endpointVerified(),
        callsUsed: budgetUsed(),
        callsBudget: callBudget,
        budgetMonth: monthKey(),
      },
    };
  }

  return { name: 'solsniffer', configured, endpointVerified, scanForMint, health };
}

module.exports = {
  createSolSnifferLane, solsnifferScan,
  SOLSNIFFER_BASE, SOLSNIFFER_AUDIT_URL, SOLSNIFFER_CACHE_MS,
  SOLSNIFFER_ABSENCE_CACHE_MS, SOLSNIFFER_FAIL_CACHE_MS, SOLSNIFFER_CALL_BUDGET,
};
