'use strict';
/**
 * Solana RPC failover client (Workstream B, step 2 — spec B2).
 *
 * Plain JSON-RPC reads for the wallet lane walk a lane chain, first
 * healthy answer wins:
 *
 *   Helius → QuickNode → Alchemy → Solana public RPC
 *
 * Every lane is env-gated and optional:
 *   HELIUS_API_KEY    → the Helius lane (key rides in the URL)
 *   QUICKNODE_RPC_URL → the QuickNode lane (the endpoint URL IS the key)
 *   ALCHEMY_API_KEY   → the Alchemy lane
 *   SOLANA_RPC_URL    → overrides the public lane's endpoint
 * With nothing set, only the public lane is on and the wallet lane
 * still serves basic reads — the floor every chain read can fall
 * back to. An unconfigured lane is never called and never reports
 * itself ok: its health snapshot says { on: false, ok: null }.
 *
 * Same shape as the market lanes (lib/market/lane.js): zero
 * dependencies, `fetchImpl` injectable so the suite runs on mocks,
 * a per-lane health tracker, and every call races a timeout so a
 * dead lane fails over instead of stalling the desk. JSON-RPC is
 * POST with a body, which lane.js's GET-shaped fetchJson cannot
 * send, so the POST variant lives here on the same pattern.
 *
 * Endpoint URLs carry keys, so a URL is never exposed: health
 * reports lane ids and status only, and error messages name the
 * lane, never the endpoint.
 */
const { AppError } = require('../errors');
const { createHealthTracker, LANE_TIMEOUT_MS } = require('../market/lane');

const PUBLIC_RPC_URL = 'https://api.mainnet-beta.solana.com';
const RPC_TIMEOUT_MS = 6_000; // chain reads are heavier than price pings

/** POST one JSON-RPC call with a hard timeout race (lane.js pattern, POST variant). */
async function postRpc(fetchImpl, url, method, params, timeoutMs) {
  let ctl = null;
  try { ctl = new AbortController(); } catch { /* very old runtimes */ }
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { if (ctl) ctl.abort(); } catch { /* noop */ }
      reject(new Error(`timeout after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    const res = await Promise.race([
      fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: ctl ? ctl.signal : undefined,
      }),
      timeout,
    ]);
    if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`);
    const body = await res.json();
    if (!body || body.error) {
      const msg = body && body.error && body.error.message ? body.error.message : 'JSON-RPC error';
      throw new Error(msg);
    }
    return body.result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function createRpcClient({
  heliusApiKey = null,
  quicknodeUrl = null,
  alchemyApiKey = null,
  rpcUrl = null,
  fetchImpl = null,
  now = () => Date.now(),
  timeoutMs = RPC_TIMEOUT_MS,
} = {}) {
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  const defs = [
    { id: 'helius', url: heliusApiKey ? `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(heliusApiKey)}` : null },
    { id: 'quicknode', url: quicknodeUrl || null },
    { id: 'alchemy', url: alchemyApiKey ? `https://solana-mainnet.g.alchemy.com/v2/${encodeURIComponent(alchemyApiKey)}` : null },
    { id: 'solana-public', url: rpcUrl || PUBLIC_RPC_URL },
  ];
  const lanes = defs.map((d) => ({
    id: d.id,
    url: d.url,
    on: Boolean(d.url),
    health: d.url ? createHealthTracker({ now }) : null,
  }));

  async function callOn(lane, method, params) {
    try {
      const result = await postRpc(doFetch, lane.url, method, params, timeoutMs);
      lane.health.succeed();
      return result;
    } catch (err) {
      lane.health.fail(err);
      throw err;
    }
  }

  /**
   * Walk the chain in order; first healthy answer wins.
   * Returns { result, lane } — the lane id is the provenance label.
   * Throws UPSTREAM_ERROR only when every configured lane failed.
   */
  async function call(method, params) {
    let lastErr = null;
    for (const lane of lanes) {
      if (!lane.on) continue;
      try {
        const result = await callOn(lane, method, params);
        return { result, lane: lane.id };
      } catch (err) { lastErr = err; }
    }
    throw new AppError('UPSTREAM_ERROR',
      `every Solana RPC lane failed for ${method}${lastErr ? ` (last error: ${lastErr.message})` : ''}`);
  }

  /**
   * Call one named lane directly — for lane-specific surfaces a
   * generic endpoint cannot serve (Helius DAS). An unconfigured
   * lane fails closed with PROVIDER_NOT_CONFIGURED; a configured
   * lane that errors throws its own error. Either way the caller
   * decides how to degrade.
   */
  async function callLane(id, method, params) {
    const lane = lanes.find((l) => l.id === id);
    if (!lane || !lane.on) {
      throw new AppError('PROVIDER_NOT_CONFIGURED', `the ${id} RPC lane is not configured`);
    }
    return callOn(lane, method, params);
  }

  /** Per-lane health for /api/health: honest off, never fake-ok. */
  function health() {
    const out = {};
    for (const lane of lanes) {
      out[lane.id] = lane.on
        ? lane.health.snapshot()
        : { on: false, ok: null, lastOkAt: null, lastError: null };
    }
    return out;
  }

  return { call, callLane, health, lanes: () => lanes.filter((l) => l.on).map((l) => l.id) };
}

module.exports = { createRpcClient, PUBLIC_RPC_URL, RPC_TIMEOUT_MS };
