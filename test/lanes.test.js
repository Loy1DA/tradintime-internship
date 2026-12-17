'use strict';
/**
 * Baseline block 8 — the env-gated lanes: Solana Tracker and
 * Birdeye are coded so keys drop into env vars later. Unconfigured,
 * each lane reports off and is NEVER called (a fetch that would
 * throw proves it); configured, each parses its payload
 * defensively — a field the payload does not carry stays null.
 * Birdeye's one baseline job is proven end to end: candles fall
 * back to it when GeckoTerminal has none. SolSniffer and Cielo
 * joined 2026-12-17 (Eric's free-key pass): the same env-gate
 * discipline, each feeding the diligence panel only.
 */
const { createHarness } = require('./harness');
const { createSolanaTrackerLane } = require('../lib/market/solanatracker');
const { createBirdeyeLane } = require('../lib/market/birdeye');
const { createSolSnifferLane } = require('../lib/market/solsniffer');
const { createCieloLane } = require('../lib/market/cielo');
const { createChainedProvider } = require('../lib/marketdata');
const { createDefiLlamaLane } = require('../lib/market/defillama');
const { createBinanceLane } = require('../lib/market/binance');
const { createPhoenixLane } = require('../lib/market/phoenix');

const MINT = 'So11111111111111111111111111111111111111112';

async function run() {
  const h = createHarness('lanes');
  const noFetch = async () => { throw new Error('must not be called'); };

  // ---- Solana Tracker -------------------------------------------------------------
  {
    const off = createSolanaTrackerLane({ apiKey: '', fetchImpl: noFetch });
    h.eq('no key → not configured', off.configured(), false);
    h.eq('no key → health off', off.health(), 'off');
    h.eq('no key → facts null, no call made', await off.tokenFacts(MINT), null);

    const seen = [];
    const on = createSolanaTrackerLane({
      apiKey: 'TESTKEY',
      fetchImpl: async (url, opts) => {
        seen.push({ url, key: opts.headers['x-api-key'] });
        return { ok: true, json: async () => ({ risk: { score: 12.5, bundlerPercentage: 8.25, sniperPercentage: 1.5 } }) };
      },
    });
    const facts = await on.tokenFacts(MINT);
    h.eq('the key rides the x-api-key header', seen[0].key, 'TESTKEY');
    h.eq('the risk score parses', facts.riskScore, 12.5);
    h.eq('the bundler percentage parses', facts.bundlerPct, 8.25);
    h.eq('the sniper percentage parses', facts.sniperPct, 1.5);
    h.eq('an uncarried class stays null — never derived', facts.insiderPct, null);
    const again = await on.tokenFacts(MINT);
    h.eq('the read is cached', seen.length, 1);
    h.eq('the cached read is the same facts', again.bundlerPct, 8.25);

    const empty = createSolanaTrackerLane({
      apiKey: 'K',
      fetchImpl: async () => ({ ok: true, json: async () => ({ risk: {} }) }),
    });
    h.eq('a payload with no classes reads as no facts', await empty.tokenFacts(MINT), null);
  }

  // ---- Birdeye ----------------------------------------------------------------------
  {
    const off = createBirdeyeLane({ apiKey: '', fetchImpl: noFetch });
    h.eq('no key → not configured', off.configured(), false);
    h.eq('no key → no candles, no call made', await off.candlesForMint(MINT, '1h'), null);

    const seen = [];
    const on = createBirdeyeLane({
      apiKey: 'BKEY', now: () => 1_700_000_000_000,
      fetchImpl: async (url, opts) => {
        seen.push({ url, chain: opts.headers['x-chain'] });
        return {
          ok: true,
          json: async () => ({
            data: {
              items: [
                { unixTime: 1700000000, o: 10, h: 12, l: 9, c: 11, v: 500 },
                { unixTime: 1700003600, o: 11, h: 13, l: 10, c: 12, v: 700 },
              ],
            },
          }),
        };
      },
    });
    const candles = await on.candlesForMint(MINT, '1h');
    h.eq('the chain header is solana', seen[0].chain, 'solana');
    h.eq('two candles parse', candles.length, 2);
    h.eq('unix seconds become ms', candles[0].t, 1700000000000);
    h.eq('OHLCV rides through', candles[1].c, 12);
  }

  // ---- The chart fallback: GeckoTerminal empty → Birdeye answers ----------------------
  {
    const provider = createChainedProvider({
      lanes: [],
      now: () => 1_700_000_000_000,
      historyLane: { name: 'geckoterminal', candlesForMint: async () => null, health: () => ({}) },
      birdeyeLane: {
        configured: () => true,
        health: () => 'configured',
        candlesForMint: async () => [{ t: 1, o: 1, h: 1, l: 1, c: 1, v: 1 }],
      },
    });
    const out = await provider.getCandles(MINT, '1h');
    h.eq('Birdeye answers when GeckoTerminal has none', out.source, 'birdeye');
    h.eq('the candles are real, not derived', out.derivedFromCloses, false);
    h.eq('health names the lane state', provider.health().birdeye, 'configured');

    const offProvider = createChainedProvider({
      lanes: [],
      now: () => 1_700_000_000_000,
      historyLane: { name: 'geckoterminal', candlesForMint: async () => null, health: () => ({}) },
      birdeyeLane: { configured: () => false, health: () => 'off', candlesForMint: async () => { throw new Error('must not be called'); } },
    });
    const none = await offProvider.getCandles(MINT, '1h');
    h.eq('unconfigured Birdeye is never called and absence stays absence', none, null);
    h.eq('health reports off', offProvider.health().birdeye, 'off');
  }

  // ---- SolSniffer (2026-12-17): Snifscore + audit counts, X-API-KEY --------------
  {
    const off = createSolSnifferLane({ apiKey: '', fetchImpl: noFetch });
    h.eq('solsniffer: no key \u2192 not configured', off.configured(), false);
    h.eq('solsniffer: no key \u2192 health off', off.health(), 'off');
    h.eq('solsniffer: no key \u2192 facts null, no call made', await off.tokenFacts(MINT), null);

    const seen = [];
    const on = createSolSnifferLane({
      apiKey: 'SKEY',
      fetchImpl: async (url, opts) => {
        seen.push({ url, key: opts.headers['X-API-KEY'] });
        return {
          ok: true,
          json: async () => ({
            tokenData: {
              score: 87, tokenName: 'Wrapped SOL', tokenSymbol: 'SOL',
              tokenOverview: { address: MINT },
              indicatorData: {
                high: { count: 1, details: JSON.stringify([{ name: 'LP not burned' }]) },
                moderate: { count: 2, details: { a: {}, b: {} } },
                low: { details: [{ name: 'x' }, { name: 'y' }, { name: 'z' }] },
              },
              auditRisk: { mintDisabled: true, freezeDisabled: true, lpBurned: false, top10Holders: 41.2 },
            },
            tokenInfo: { mktCap: 1000, price: 1.5, supplyAmount: 100 },
          }),
        };
      },
    });
    const facts = await on.tokenFacts(MINT);
    h.eq('solsniffer: key \u2192 health configured', on.health(), 'configured');
    h.eq('solsniffer: the mint rides the v2 token path', seen[0].url, `https://solsniffer.com/api/v2/token/${MINT}`);
    h.eq('solsniffer: the key rides the X-API-KEY header', seen[0].key, 'SKEY');
    h.eq('solsniffer: the Snifscore parses', facts.snifscore, 87);
    h.eq('solsniffer: the high count parses (details as JSON string tolerated)', facts.highCount, 1);
    h.eq('solsniffer: the moderate count parses (details as object tolerated)', facts.moderateCount, 2);
    h.eq('solsniffer: a missing count falls back to the details list', facts.lowCount, 3);
    h.eq('solsniffer: the audit facts parse', facts.mintDisabled, true);
    h.approx('solsniffer: the top-10 share parses', facts.top10Holders, 41.2, 0.001);
    await on.tokenFacts(MINT);
    h.eq('solsniffer: the read is cached (100 calls a month is scarce)', seen.length, 1);

    const empty = createSolSnifferLane({
      apiKey: 'SKEY',
      fetchImpl: async () => ({ ok: true, json: async () => ({ tokenData: {} }) }),
    });
    h.eq('solsniffer: an empty payload reads as no facts', await empty.tokenFacts(MINT), null);

    const down = createSolSnifferLane({ apiKey: 'SKEY', fetchImpl: async () => { throw new Error('down'); } });
    h.eq('solsniffer: an outage reads as an honest null', await down.tokenFacts(MINT), null);
  }

  // ---- Cielo (2026-12-17): recent token activity off the free feed ----------------
  {
    const off = createCieloLane({ apiKey: '', fetchImpl: noFetch });
    h.eq('cielo: no key \u2192 not configured', off.configured(), false);
    h.eq('cielo: no key \u2192 health off', off.health(), 'off');
    h.eq('cielo: no key \u2192 activity null, no call made', await off.tokenActivity(MINT), null);

    const seen = [];
    const on = createCieloLane({
      apiKey: 'CKEY',
      fetchImpl: async (url, opts) => {
        seen.push({ url, key: opts.headers['X-API-KEY'] });
        return {
          ok: true,
          json: async () => ({
            status: 'ok',
            data: {
              items: [
                { wallet: 'Wa11etA', tx_type: 'swap', timestamp: 1700000000, is_sell: false, token0_amount_usd: 100, token1_amount_usd: 100.5 },
                { wallet: 'Wa11etB', tx_type: 'swap', timestamp: 1700003600, is_sell: true, token0_amount_usd: 50, token1_amount_usd: null },
                { wallet: 'Wa11etA', tx_type: 'swap', timestamp: 1700007200, is_sell: false, token0_amount_usd: 'nope', token1_amount_usd: 'also-nope' },
              ],
              paging: { total_rows_in_page: 3, has_next_page: false },
            },
          }),
        };
      },
    });
    const activity = await on.tokenActivity(MINT);
    h.eq('cielo: key \u2192 health configured', on.health(), 'configured');
    h.eq('cielo: the key rides the X-API-KEY header', seen[0].key, 'CKEY');
    const q = new URL(seen[0].url);
    h.eq('cielo: the feed path is the documented one', q.pathname, '/api/v1/feed');
    h.eq('cielo: the token filter rides the query', q.searchParams.get('tokens'), MINT);
    h.eq('cielo: one chain keeps the query narrow (3 credits)', q.searchParams.get('chains'), 'solana');
    h.eq('cielo: swaps only', q.searchParams.get('txTypes'), 'swap');
    h.eq('cielo: the window is 20', q.searchParams.get('limit'), '20');
    h.eq('cielo: includeMarketCap is never set (it doubles the cost)', q.searchParams.has('includeMarketCap'), false);
    h.eq('cielo: the swap count summarizes the window', activity.swapCount, 3);
    h.eq('cielo: buys count from is_sell false', activity.buyCount, 2);
    h.eq('cielo: sells count from is_sell true', activity.sellCount, 1);
    h.eq('cielo: distinct wallets count once each', activity.distinctWallets, 2);
    h.approx('cielo: USD sums token1, falls back to token0, skips non-finite', activity.totalUsd, 150.5, 0.001);
    h.eq('cielo: the newest swap is named in ms', activity.newestTimestampMs, 1700007200000);
    await on.tokenActivity(MINT);
    h.eq('cielo: the read is cached', seen.length, 1);

    const empty = createCieloLane({
      apiKey: 'CKEY',
      fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'ok', data: { items: [], paging: {} } }) }),
    });
    h.eq('cielo: an empty window reads as no activity', await empty.tokenActivity(MINT), null);

    const down = createCieloLane({ apiKey: 'CKEY', fetchImpl: async () => { throw new Error('down'); } });
    h.eq('cielo: an outage reads as an honest null', await down.tokenActivity(MINT), null);
  }

  // ---- DefiLlama (WS2): the keyless backup + the conditions board -------------------
  {
    const MINT2 = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // USDC
    const routes = (url) => {
      if (url.startsWith('https://api.llama.fi/v2/chains')) {
        return { ok: true, json: async () => ([{ name: 'Solana', tvl: 900 }, { name: 'Ethereum', tvl: 100 }]) };
      }
      if (url.startsWith('https://stablecoins.llama.fi/')) {
        return { ok: true, json: async () => ({ peggedAssets: [{ circulating: { peggedUSD: 100 } }, { circulating: { peggedUSD: 250 } }, { circulating: {} }] }) };
      }
      if (url.startsWith('https://api.llama.fi/overview/dexs/solana')) {
        return { ok: true, json: async () => ({ total24h: 700, total7d: 4000 }) };
      }
      if (url.startsWith('https://api.llama.fi/overview/dexs')) {
        return { ok: true, json: async () => ({ total24h: 5000, total7d: 30000, change_1d: 2.5 }) };
      }
      if (url.startsWith('https://coins.llama.fi/prices/current/')) {
        return {
          ok: true,
          json: async () => ({
            coins: {
              [`solana:${MINT}`]: { price: 12.5, symbol: 'SOL', timestamp: 1700000000, confidence: 0.99 },
              [`solana:${MINT2}`]: { price: 3, symbol: 'USDC', timestamp: 1700000000, confidence: 0.5 },
            },
          }),
        };
      }
      throw new Error(`unexpected url ${url}`);
    };
    let calls = 0;
    const counting = async (url, opts) => { calls++; return routes(url, opts); };
    let t = 1_700_000_000_000;
    const now = () => t;
    const lane = createDefiLlamaLane({ fetchImpl: counting, now });

    const board = await lane.conditions();
    h.eq('defillama: the board is available', board.available, true);
    h.eq('defillama: total TVL sums the chains', board.totalTvlUsd, 1000);
    h.eq('defillama: Solana TVL is named', board.solanaTvlUsd, 900);
    h.eq('defillama: stablecoin supply sums the pegged circulating', board.stablecoinSupplyUsd, 350);
    h.eq('defillama: global DEX 24h volume', board.dexVolume24hUsd, 5000);
    h.eq('defillama: Solana DEX 24h volume', board.solanaDexVolume24hUsd, 700);
    const callsAfterFirst = calls;
    await lane.conditions();
    h.eq('defillama: the board is cached for the hour', calls, callsAfterFirst);
    h.eq('defillama: health is on and ok after the read', lane.health().ok, true);

    const prices = await lane.priceMany([
      { id: 'wrapped-sol', mint: MINT },
      { id: 'no-mint', mint: null },
      { id: 'usdc', mint: MINT2 },
    ]);
    h.eq('defillama: the backup prices a mint', prices.get('wrapped-sol').price, 12.5);
    h.eq('defillama: a mintless context is not its business', prices.has('no-mint'), false);
    h.eq('defillama: a low-confidence quote is not served', prices.has('usdc'), false);
    h.eq('defillama: its list is empty by design', (await lane.list()).length, 0);

    // The backup end to end: a chain of nothing but DefiLlama
    // still prices a mint the other lanes never carried.
    const chain = createChainedProvider({ providers: ['defillama'], fetchImpl: routes, now });
    const coin = await chain.getCoin(MINT);
    h.eq('defillama: the chain prices the mint from the backup', coin && coin.current_price, 12.5);
    h.eq('defillama: and labels it honestly', coin && coin.source, 'defillama');
    h.eq('defillama: the chain health names the lane', chain.health().defillama.ok, true);

    // Outage honesty, fear-and-greed semantics.
    let down = false;
    const flaky = async (url, opts) => { if (down) throw new Error('llama down'); return routes(url, opts); };
    const lane2 = createDefiLlamaLane({ fetchImpl: flaky, now, cacheMs: 1000 });
    await lane2.conditions();
    t += 2000; down = true;
    const stale = await lane2.conditions();
    h.eq('defillama: a failed refresh serves the last board, labeled stale', stale.stale, true);
    h.eq('defillama: …with its numbers intact', stale.totalTvlUsd, 1000);
    const lane3 = createDefiLlamaLane({ fetchImpl: async () => { throw new Error('down'); }, now });
    const never = await lane3.conditions();
    h.eq('defillama: a board never read says unavailable', never.available, false);
    h.eq('defillama: and its health says the last call failed', lane3.health().ok, false);
  }

  // ---- Binance (WS2): env-gated, health-only, never the public tape ------------------
  {
    const off = createBinanceLane({ enabled: false, fetchImpl: noFetch });
    h.eq('binance: off → health says off', off.health(), 'off');
    h.eq('binance: off → refresh is a no-op', await off.refresh(), null);
    h.eq('binance: off → snapshot is null', off.snapshot(), null);

    const tickerRow = (symbol, last, bid, ask) => ({
      symbol, lastPrice: String(last), priceChangePercent: '1.5', quoteVolume: '123456',
      bidPrice: String(bid), askPrice: String(ask),
    });
    const fetchImpl = async (url) => {
      if (url.startsWith('https://data-api.binance.vision/api/v3/ticker/24hr')) {
        return { ok: true, json: async () => ([tickerRow('SOLUSDT', 60, 59.99, 60.01), tickerRow('BTCUSDT', 46000, 45999, 46001), tickerRow('ETHUSDT', 3000, 2999, 3001)]) };
      }
      if (url.startsWith('https://fapi.binance.com/')) {
        return { ok: false, status: 451, json: async () => ({ code: 0, msg: 'restricted location' }) };
      }
      throw new Error(`unexpected url ${url}`);
    };
    let t = 1_700_000_000_000;
    const now = () => t;
    class FakeWS {
      constructor(url) { this.url = url; this.handlers = {}; FakeWS.instance = this; }
      addEventListener(name, fn) { this.handlers[name] = fn; }
      emit(name, ev) { if (this.handlers[name]) this.handlers[name](ev); }
    }
    const on = createBinanceLane({ enabled: true, fetchImpl, now, wsImpl: FakeWS });
    const snap = await on.refresh();
    h.eq('binance: on → the snapshot names its source', snap.source, 'binance-vision');
    h.eq('binance: the SOL tape reads the vision host', snap.symbols.SOLUSDT.price, 60);
    h.eq('binance: the book comes from REST before the stream warms', snap.symbols.SOLUSDT.bookSource, 'rest');
    h.approx('binance: the spread computes in bps', snap.symbols.SOLUSDT.spreadBps, 3.33, 0.01);
    h.eq('binance: funding from US egress is honestly null', snap.funding.SOLUSDT.rate, null);
    h.check('binance: …and the 451 reason rides along', /451/.test(snap.funding.SOLUSDT.error || ''));
    h.eq('binance: health is the tracker when on', on.health().ok, true);
    h.eq('binance: the stream is connecting, not yet live', snap.stream, 'connecting');

    // The stream warms: a bookTicker frame takes the book over.
    t += 16_000; // past the refresh cache — the next refresh re-reads
    FakeWS.instance.emit('message', { data: JSON.stringify({ stream: 'solusdt@bookTicker', data: { s: 'SOLUSDT', b: '61.00', a: '61.02' } }) });
    const snap2 = await on.refresh();
    h.eq('binance: a fresh stream top owns the book', snap2.symbols.SOLUSDT.bookSource, 'stream');
    h.eq('binance: …at the streamed bid', snap2.symbols.SOLUSDT.bid, 61);
    h.eq('binance: the stream reports live', snap2.stream, 'live');
    h.eq('binance: other symbols stay on REST', snap2.symbols.BTCUSDT.bookSource, 'rest');
  }

  // ---- Phoenix (WS2): the keyless SOL-PERP read --------------------------------------
  {
    let calls = 0;
    const fetchImpl = async (url) => {
      calls++;
      if (url === 'https://perp-api.phoenix.trade/v1/view/orderbook/SOL') {
        return { ok: true, json: async () => ({ slot: 482714703, symbol: 'SOL', bids: [[57.98, 100], [57.97, 200]], asks: [[58.02, 150], [58.03, 250]] }) };
      }
      if (url === 'https://perp-api.phoenix.trade/v1/market/SOL/mark-price') {
        return { ok: true, json: async () => ({ slot: 482714707, symbol: 'SOL', markPrice: { price: 58.0, slot: 482714705 } }) };
      }
      if (url === 'https://perp-api.phoenix.trade/v1/funding/SOL/rates') {
        return { ok: true, json: async () => ({ marketId: 1, symbol: 'SOL', rates: [{ timestamp: 1796929200, fundingRatePercentage: '0.001184' }, { timestamp: 1796932800, fundingRatePercentage: '0.001349' }] }) };
      }
      throw new Error(`unexpected url ${url}`);
    };
    let t = 1_700_000_000_000;
    const now = () => t;
    const lane = createPhoenixLane({ fetchImpl, now });
    const snap = await lane.perpSnapshot();
    h.eq('phoenix: the snapshot is available', snap.available, true);
    h.eq('phoenix: it names the perp market', snap.symbol, 'SOL-PERP');
    h.eq('phoenix: the mark parses out of its envelope', snap.markPrice, 58.0);
    h.eq('phoenix: best bid is the first tuple', snap.bestBid, 57.98);
    h.eq('phoenix: best ask likewise', snap.bestAsk, 58.02);
    h.approx('phoenix: the spread computes in bps', snap.spreadBps, 6.9, 0.01);
    h.eq('phoenix: top-5 bid depth sums the sizes', snap.bidDepthTop5, 300);
    h.eq('phoenix: the LATEST funding entry is the current rate, verbatim', snap.fundingRatePercentage, 0.001349);
    h.eq('phoenix: the slot rides along', snap.slot, 482714703);
    h.eq('phoenix: health ok after the read', lane.health().ok, true);
    const callsAfterFirst = calls;
    await lane.perpSnapshot();
    h.eq('phoenix: the read is cached gently (rate limits are unpublished)', calls, callsAfterFirst);
    t += 61_000;
    const down = createPhoenixLane({ fetchImpl: async () => { throw new Error('phoenix down'); }, now });
    const never = await down.perpSnapshot();
    h.eq('phoenix: an outage on a cold lane says unavailable', never.available, false);
    h.eq('phoenix: and its health says the call failed', down.health().ok, false);
  }

  // ---- Both new lanes on the health surface ---------------------------------------
  {
    const { buildApp, createServer } = require('../server');
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    try {
      const health = await (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json();
      h.eq('solsniffer: /api/health names the lane, off without its key', health.sources.solsniffer, 'off');
      h.eq('cielo: /api/health names the lane, off without its key', health.sources.cielo, 'off');
      const conditions = await (await fetch(`http://127.0.0.1:${server.address().port}/api/markets/conditions`)).json();
      h.eq('defillama: a fixture app answers the board honestly — unavailable', conditions.available, false);
      h.eq('binance: /api/health names the lane, off without BINANCE_LANE=on', health.sources.binance, 'off');
      h.eq('phoenix: /api/health names the lane, on and uncalled', health.sources.phoenix.on, true);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
