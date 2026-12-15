'use strict';
/**
 * The Fear & Greed meter (baseline block 7): the keyless
 * Alternative.me index — the same public endpoint UvU reads —
 * cached for an hour (the index updates daily; polling it harder
 * would be theatre). A failed read reports unavailable, never a
 * stale number dressed as fresh: the last good value rides along
 * labeled with its age only inside `stale` reads, and the client
 * shows the classification the payload itself carries.
 */

const FNG_URL = 'https://api.alternative.me/fng/?limit=1';
const CACHE_MS = 60 * 60_000;

function createFearGreed({ fetchImpl = (...a) => fetch(...a), now = () => Date.now(), cacheMs = CACHE_MS } = {}) {
  let cache = null; // { at, value, classification }

  async function read() {
    if (cache && now() - cache.at < cacheMs) {
      return { available: true, stale: false, ...cache };
    }
    try {
      const res = await fetchImpl(FNG_URL);
      if (!res || !res.ok) throw new Error(`fng http ${res && res.status}`);
      const body = await res.json();
      const row = body && Array.isArray(body.data) ? body.data[0] : null;
      const value = row ? Number(row.value) : NaN;
      if (!row || !Number.isFinite(value)) throw new Error('fng payload shape');
      cache = { at: now(), value, classification: String(row.value_classification || '') };
      return { available: true, stale: false, ...cache };
    } catch {
      if (cache) return { available: true, stale: true, ...cache };
      return { available: false, stale: false, value: null, classification: null, at: null };
    }
  }

  return { read };
}

module.exports = { createFearGreed, FNG_URL };
