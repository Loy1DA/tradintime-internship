'use strict';
/**
 * Cielo lane — wallet intelligence (added 2026-12-17; Eric's
 * free-key pass: CIELO_API_KEY arms it).
 *
 * Cielo decodes on-chain activity into a readable feed: which
 * wallet swapped what for what, when, and for how much — the
 * raw material for watching how wallets actually behave, which
 * is this desk's whole subject. The lane is env-gated in the
 * house pattern: no key, never called, health says so.
 *
 * API shape — VERIFIED from Cielo's own developer docs
 * (docs.cielo.finance/developer-api, read 2026-12-17):
 *   Base: https://api.cielo.finance   Auth: X-API-KEY header
 *   GET /api/v1/feed    → { status: 'ok', data: { items: [...],
 *                          paging: { has_next_page, next_object_id } } }
 *   GET /api/v1/chains  → the supported-chain list (0 credits)
 * Feed items carry wallet / wallet_label / tx_hash / tx_type /
 * chain / timestamp (unix seconds) and token0_* / token1_*
 * (address, symbol, amount, amount_usd) plus first_interaction;
 * the fields parsed below are the docs' own example payload.
 *
 * THE FREE SURFACE ONLY (docs, credits-and-plans): the Free plan
 * (5,000 credits/month) covers /feed and /chains and NOTHING
 * else. The wallet PnL, portfolio, trading-stats, tracked-wallet
 * and token endpoints are Builder-tier (paid) — this lane does
 * not call them, full stop. A feed call costs 3–5 credits
 * (narrow queries cost 3), /chains is free; the short feed cache
 * below keeps idle re-reads from spending. When a paid plan ever
 * lands, the deepening is additive — walletStats / portfolio
 * readers beside feed(), behind the same configured() gate —
 * never a change to what the free key is asked to answer.
 *
 * WIRING (stated plainly, 2026-12-17): the lane ships with its
 * health on /api/health and the lane itself on the app object.
 * It has NO consumer yet — the diligence panel reads tokens, the
 * Mirror grades a wallet from on-chain reads, and the free feed
 * (the tracked-wallet firehose) fits neither seam honestly — so
 * no route calls feed() today and no copy anywhere claims Cielo
 * data the desk does not show. The first consumer wires in here,
 * not around the lane.
 *
 * Defensive parsing, the house rule: an item's missing field
 * stays null; a payload that is not the documented shape is a
 * failure, not a feed; only successful (200) responses spend
 * credits upstream, so a refused key reads as the lane being
 * down in health, never as an empty feed.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('../market/lane');

const CIELO_BASE = 'https://api.cielo.finance';
const CIELO_FEED_CACHE_MS = 60_000; // a feed page is fresh for a minute — re-reads inside it are free
const CIELO_CHAINS_CACHE_MS = 24 * 3_600_000; // the chain list barely moves; the call is free but pointless to repeat
const CIELO_FEED_LIMIT = 20; // the docs' own example page size

const numOrNull = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
const strOrNull = (v) => (v != null && String(v).length ? String(v) : null);

/** One feed item in the desk's vocabulary, from the docs' field names. */
function cieloFeedItem(it) {
  if (!it || typeof it !== 'object') return null;
  const side = (p) => ({
    address: strOrNull(it[`${p}_address`]),
    symbol: strOrNull(it[`${p}_symbol`]),
    amount: numOrNull(it[`${p}_amount`]),
    amountUsd: numOrNull(it[`${p}_amount_usd`]),
  });
  const ts = numOrNull(it.timestamp);
  return {
    wallet: strOrNull(it.wallet),
    walletLabel: strOrNull(it.wallet_label),
    txHash: strOrNull(it.tx_hash),
    txType: strOrNull(it.tx_type),
    chain: strOrNull(it.chain),
    timestampMs: ts != null ? ts * 1000 : null,
    token0: side('token0'),
    token1: side('token1'),
    firstInteraction: Boolean(it.first_interaction),
  };
}

/** The chain list from a /chains payload: strings, or objects naming the chain. */
function cieloChains(body) {
  const arr = Array.isArray(body) ? body
    : (body && Array.isArray(body.data) ? body.data : null);
  if (!arr) return null;
  const list = arr
    .map((x) => (typeof x === 'string' ? x : (x && typeof x === 'object' ? strOrNull(x.name != null ? x.name : (x.chain != null ? x.chain : x.id)) : null)))
    .filter(Boolean);
  return list.length ? list : null;
}

function createCieloLane({
  apiKey = process.env.CIELO_API_KEY || '',
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  base = CIELO_BASE,
  feedCacheMs = CIELO_FEED_CACHE_MS,
  chainsCacheMs = CIELO_CHAINS_CACHE_MS,
} = {}) {
  const tracker = createHealthTracker({ now });
  const feedCache = new Map(); // params key → { at, feed|null }
  let chainsEntry = null; // { at, list|null }

  function configured() { return Boolean(apiKey); }

  /**
   * One page of the decoded-activity feed, or null. Filters ride
   * the docs' query parameters (wallet / chains / txTypes /
   * tokens / limit); pages are cached briefly by their exact
   * parameter set. A failed read serves the last good page for
   * those parameters marked stale, or null. Never throws.
   */
  async function feed({ wallet = null, chains = null, txTypes = null, tokens = null, limit = CIELO_FEED_LIMIT } = {}) {
    if (!apiKey) return null;
    const params = new URLSearchParams();
    if (wallet) params.set('wallet', String(wallet));
    if (chains) params.set('chains', Array.isArray(chains) ? chains.join(',') : String(chains));
    if (txTypes) params.set('txTypes', Array.isArray(txTypes) ? txTypes.join(',') : String(txTypes));
    if (tokens) params.set('tokens', Array.isArray(tokens) ? tokens.join(',') : String(tokens));
    params.set('limit', String(limit));
    const key = params.toString();
    const entry = feedCache.get(key);
    if (entry && entry.feed && now() - entry.at < feedCacheMs) return { ...entry.feed, stale: false };
    try {
      const body = await fetchJson(fetchImpl, `${base}/api/v1/feed?${key}`, {
        headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
        timeoutMs,
      });
      if (!body || body.status !== 'ok' || !body.data || !Array.isArray(body.data.items)) {
        throw new Error('Unexpected Cielo payload');
      }
      tracker.succeed();
      const paging = body.data.paging || {};
      const out = {
        items: body.data.items.map(cieloFeedItem).filter(Boolean),
        hasNextPage: Boolean(paging.has_next_page),
        nextCursor: strOrNull(paging.next_object_id),
        source: 'cielo',
        fetchedAt: new Date(now()).toISOString(),
      };
      feedCache.set(key, { at: now(), feed: out });
      return { ...out, stale: false };
    } catch (err) {
      tracker.fail(err);
      if (entry && entry.feed) return { ...entry.feed, stale: true }; // last good, honestly labeled
      return null;
    }
  }

  /**
   * The supported-chain list, or null. Free upstream (0 credits)
   * but cached for a day — there is nothing to gain by asking
   * twice. A failed read serves the last good list. Never throws.
   */
  async function chains() {
    if (!apiKey) return null;
    if (chainsEntry && chainsEntry.list && now() - chainsEntry.at < chainsCacheMs) return chainsEntry.list;
    try {
      const body = await fetchJson(fetchImpl, `${base}/api/v1/chains`, {
        headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
        timeoutMs,
      });
      const list = cieloChains(body);
      if (!list) throw new Error('Unexpected Cielo payload');
      tracker.succeed();
      chainsEntry = { at: now(), list };
      return list;
    } catch (err) {
      tracker.fail(err);
      return chainsEntry ? chainsEntry.list : null;
    }
  }

  function health() {
    const snap = tracker.snapshot();
    return { on: configured(), ok: snap.ok, lastOkAt: snap.lastOkAt, lastError: snap.lastError };
  }

  return { name: 'cielo', configured, feed, chains, health };
}

module.exports = { createCieloLane, cieloFeedItem, cieloChains, CIELO_BASE, CIELO_FEED_CACHE_MS, CIELO_CHAINS_CACHE_MS };
