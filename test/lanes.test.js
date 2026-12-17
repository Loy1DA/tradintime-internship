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
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
