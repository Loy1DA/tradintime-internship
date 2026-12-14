'use strict';
/**
 * Shared plumbing for market-data lanes (Workstream B, step 1).
 *
 * Every lane is a small factory in the Privy module's shape: zero
 * dependencies, `fetchImpl` injectable so the whole suite runs on
 * mocks, and a health tracker so /api/health can say — per lane —
 * whether the lane is on, whether its last call worked, when it last
 * worked, and what its last error was. A lane that hangs must never
 * hang the chain: every fetch races a timeout, so a dead or slow
 * lane fails over instead of stalling the desk.
 */

const LANE_TIMEOUT_MS = 4_000;

/** Per-lane health, in-memory only (spec B5): { on, ok, lastOkAt, lastError }. */
function createHealthTracker({ now = () => Date.now() } = {}) {
  let ok = null; // null = never called yet
  let lastOkAt = null;
  let lastError = null;
  return {
    succeed() { ok = true; lastOkAt = new Date(now()).toISOString(); },
    fail(err) { ok = false; lastError = err && err.message ? err.message : String(err); },
    snapshot() { return { on: true, ok, lastOkAt, lastError }; },
  };
}

/**
 * fetch + JSON with a hard timeout. The race (not just AbortController)
 * is what guarantees failover even against a fetch that never settles —
 * which is exactly how a dead free tier behaves.
 */
async function fetchJson(fetchImpl, url, { headers = {}, timeoutMs = LANE_TIMEOUT_MS } = {}) {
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
      fetchImpl(url, { headers, signal: ctl ? ctl.signal : undefined }),
      timeout,
    ]);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = { createHealthTracker, fetchJson, LANE_TIMEOUT_MS };
