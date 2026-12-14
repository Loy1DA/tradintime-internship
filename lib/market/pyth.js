'use strict';
/**
 * Pyth lane — oracle prices for the majors (Workstream B, step 1).
 *
 * PARKED (2026-12-14, Eric's ruling — do not "fix" this lane back
 * into the chain): Pyth paywalled Hermes behind Pyth Pro on
 * 2026-08-26; restoring it costs $500/month for three majors the
 * chain already prices elsewhere, and the lane never once
 * succeeded in production (every call a 401), which left a
 * permanently red lane in /api/health. The code is kept, tested,
 * and out of the default PRICE_PROVIDERS chain; naming `pyth`
 * there explicitly is the deliberate opt-in that revives it.
 *
 * Pyth is Solana's native price network. The lane covers the
 * majors the desk benchmarks against — Bitcoin, Ethereum, Solana —
 * by their published Pyth feed ids, and nothing else: for any
 * other coin it answers "not mine" and the chain walks on. Hermes
 * returns integer prices with an exponent; the lane normalizes to
 * plain USD numbers. Pyth gives no 24h change here, so change24h
 * is null and the chain keeps whatever the winning row already
 * carried.
 */
const { createHealthTracker, fetchJson, LANE_TIMEOUT_MS } = require('./lane');

/** CoinGecko id → Pyth price feed id (Crypto.<SYM>/USD). */
const PYTH_FEED_IDS = {
  bitcoin: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
  ethereum: 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace',
  solana: 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d',
};

function createPythLane({
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  timeoutMs = LANE_TIMEOUT_MS,
  feedIds = PYTH_FEED_IDS,
  base = 'https://hermes.pyth.network',
} = {}) {
  const health = createHealthTracker({ now });
  const idByFeed = new Map(Object.entries(feedIds).map(([id, feed]) => [feed.toLowerCase(), id]));

  async function priceMany(ctxs) {
    const out = new Map();
    const wanted = ctxs.filter((c) => feedIds[c.id]);
    if (!wanted.length) return out;
    const params = new URLSearchParams();
    for (const c of wanted) params.append('ids[]', feedIds[c.id]);
    try {
      const j = await fetchJson(fetchImpl, `${base}/v2/updates/price/latest?${params.toString()}`, { timeoutMs });
      health.succeed();
      for (const entry of Array.isArray(j && j.parsed) ? j.parsed : []) {
        const id = idByFeed.get(String(entry.id || '').toLowerCase());
        const p = entry && entry.price;
        if (!id || !p || !Number.isFinite(Number(p.price)) || !Number.isFinite(Number(p.expo))) continue;
        const price = Number(p.price) * Math.pow(10, Number(p.expo));
        if (price > 0) out.set(id, { price, change24h: null });
      }
    } catch (err) { health.fail(err); }
    return out;
  }

  async function list() { return []; } // Pyth supplies prices, not a universe

  return { name: 'pyth', list, priceMany, health: () => health.snapshot() };
}

module.exports = { createPythLane, PYTH_FEED_IDS };
