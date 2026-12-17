'use strict';
/**
 * The Binance lane (WS2, 2026-12-17): ENV-GATED, HEALTH-ONLY.
 *
 * Built behind `BINANCE_LANE=on` and wired to NOTHING user-
 * facing — no route, no chain membership, no UI. Eric's call
 * on Binance's commercial-display terms is still pending; until
 * he makes it, this lane exists so the question can be answered
 * with evidence: does the data-only host answer from the app's
 * own egress, what does the majors tape/book look like, and
 * does funding come through. /api/health carries its state.
 *
 * The data-only hosts are the point: `data-api.binance.vision`
 * (REST tape + depth) and `data-stream.binance.vision` (the
 * bookTicker stream) are Binance's public market-data mirrors —
 * no account, no key, no trading surface. Funding is attempted
 * from fapi's premiumIndex and reported HONESTLY: from US
 * egress (this app's included) fapi answers HTTP 451
 * (restricted location), so funding reads null with the reason
 * attached — never a borrowed number from another venue.
 *
 * Snapshot shape per symbol: last price, 24h change, 24h quote
 * volume, best bid/ask, spread in bps, and which source the
 * book came from ('stream' when the WS top is fresh, 'rest'
 * otherwise). Refresh is cached 15 s; the production sweep
 * calls refresh() and it is a no-op while the lane is off.
 */
const { createHealthTracker, fetchJson } = require('./lane');

const REST_BASE = 'https://data-api.binance.vision';
const STREAM_URL = 'wss://data-stream.binance.vision/stream?streams=solusdt@bookTicker/btcusdt@bookTicker/ethusdt@bookTicker';
const FUNDING_URL = 'https://fapi.binance.com/fapi/v1/premiumIndex';
const SYMBOLS = ['SOLUSDT', 'BTCUSDT', 'ETHUSDT'];
const REFRESH_CACHE_MS = 15_000;
const STREAM_FRESH_MS = 15_000;

const num = (v) => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

function createBinanceLane({
  fetchImpl = (...a) => fetch(...a),
  now = () => Date.now(),
  timeoutMs,
  enabled = String(process.env.BINANCE_LANE || '').toLowerCase() === 'on',
  wsImpl = typeof WebSocket === 'function' ? WebSocket : null,
} = {}) {
  const health = createHealthTracker({ now });
  const opts = timeoutMs ? { timeoutMs } : {};
  let cache = null; // { at, snapshot }
  let streamBook = new Map(); // symbol → { bid, ask, at }
  let streamState = 'off'; // off | connecting | live | down
  let ws = null;
  let reconnectTimer = null;

  function startStream() {
    if (!enabled || !wsImpl || ws) return;
    streamState = 'connecting';
    try {
      ws = new wsImpl(STREAM_URL);
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
          const d = msg && msg.data;
          if (d && d.s && d.b != null && d.a != null) {
            streamBook.set(d.s, { bid: num(d.b), ask: num(d.a), at: now() });
            streamState = 'live';
          }
        } catch { /* a malformed frame is dropped, never fatal */ }
      });
      const onDown = () => {
        streamState = 'down';
        ws = null;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => { reconnectTimer = null; startStream(); }, 30_000);
        if (reconnectTimer.unref) reconnectTimer.unref();
      };
      ws.addEventListener('close', onDown);
      ws.addEventListener('error', onDown);
    } catch {
      streamState = 'down';
      ws = null;
    }
  }

  async function fetchFunding(symbol) {
    try {
      const j = await fetchJson(fetchImpl, `${FUNDING_URL}?symbol=${symbol}`, opts);
      const rate = j ? num(j.lastFundingRate) : null;
      if (rate == null) return { rate: null, error: 'funding payload carried no rate' };
      return { rate, nextFundingTime: num(j.nextFundingTime), markPrice: num(j.markPrice), error: null };
    } catch (err) {
      // The expected US-egress answer is HTTP 451 — carried as
      // the reason, not swallowed and not fatal to the lane.
      return { rate: null, error: err && err.message ? err.message : String(err) };
    }
  }

  async function refresh() {
    if (!enabled) return null;
    startStream();
    if (cache && now() - cache.at < REFRESH_CACHE_MS) return cache.snapshot;
    try {
      const symbolsParam = encodeURIComponent(JSON.stringify(SYMBOLS));
      const tickers = await fetchJson(fetchImpl, `${REST_BASE}/api/v3/ticker/24hr?symbols=${symbolsParam}`, opts);
      const bySymbol = new Map((Array.isArray(tickers) ? tickers : []).map((t) => [t.symbol, t]));
      const symbols = {};
      for (const symbol of SYMBOLS) {
        const t = bySymbol.get(symbol) || {};
        let bid = num(t.bidPrice);
        let ask = num(t.askPrice);
        let bookSource = bid != null && ask != null ? 'rest' : null;
        const streamed = streamBook.get(symbol);
        if (streamed && now() - streamed.at < STREAM_FRESH_MS && streamed.bid != null && streamed.ask != null) {
          bid = streamed.bid;
          ask = streamed.ask;
          bookSource = 'stream';
        }
        symbols[symbol] = {
          price: num(t.lastPrice),
          change24hPct: num(t.priceChangePercent),
          quoteVolume24h: num(t.quoteVolume),
          bid, ask,
          spreadBps: bid != null && ask != null && bid > 0 ? Math.round(((ask - bid) / bid) * 10_000 * 100) / 100 : null,
          bookSource,
        };
      }
      const funding = {};
      for (const symbol of SYMBOLS) funding[symbol] = await fetchFunding(symbol);
      cache = {
        at: now(),
        snapshot: {
          source: 'binance-vision', at: new Date(now()).toISOString(),
          stream: streamState, symbols, funding,
        },
      };
      health.succeed();
      return cache.snapshot;
    } catch (err) {
      health.fail(err);
      return cache ? cache.snapshot : null;
    }
  }

  /** The last snapshot, or null — a read never fetches and never throws. */
  function snapshot() {
    if (!enabled) return null;
    return cache ? cache.snapshot : null;
  }

  return {
    name: 'binance',
    configured: () => enabled,
    refresh, snapshot,
    // Solsniffer-style string when off; the tracker object when on.
    health: () => (enabled ? health.snapshot() : 'off'),
  };
}

module.exports = { createBinanceLane, SYMBOLS };
