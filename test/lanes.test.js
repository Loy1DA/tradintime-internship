'use strict';
/**
 * Baseline block 8 — the env-gated lanes: Solana Tracker and
 * Birdeye are coded so keys drop into env vars later. Unconfigured,
 * each lane reports off and is NEVER called (a fetch that would
 * throw proves it); configured, each parses its payload
 * defensively — a field the payload does not carry stays null.
 * Birdeye's one baseline job is proven end to end: candles fall
 * back to it when GeckoTerminal has none. Cielo joined the suite
 * 2026-12-17 (Eric's free-key pass): the same env-gate discipline
 * against its verified free surface — feed + chains only.
 */
const { createHarness } = require('./harness');
const { createSolanaTrackerLane } = require('../lib/market/solanatracker');
const { createBirdeyeLane } = require('../lib/market/birdeye');
const { createCieloLane } = require('../lib/wallet/cielo');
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

  // ---- Cielo (2026-12-17): the free surface — feed + chains, X-API-KEY -------------
  {
    const off = createCieloLane({ apiKey: '', fetchImpl: noFetch });
    h.eq('cielo: no key → not configured', off.configured(), false);
    h.eq('cielo: no key → health off', off.health().on, false);
    h.eq('cielo: no key → feed null, no call made', await off.feed(), null);
    h.eq('cielo: no key → chains null, no call made', await off.chains(), null);

    // The docs' own example payload (fetch-the-feed, read 2026-12-17).
    const FEED_BODY = {
      status: 'ok',
      data: {
        items: [{
          wallet: '6sdb5o3XWM27RSjcYqoVZ88ruuPzHTfqFQEq26nN6eVq', wallet_label: 'whale3',
          tx_hash: '4r3R5k4XNLhct3o2jLaYwjKRcohmV6jHSd3FipJ4cDDvFB5BwrXq4pVxKGktUNMTmiTFzSu79U2cpp1CjVruFufG',
          tx_type: 'swap', chain: 'solana', timestamp: 1711005068, block: 255499560,
          token0_address: '9Ttyez3xiruyj6cqaR495hbBkJU6SUWdV6AmQ9MvbyyS', token0_amount: 111237179.719028, token0_amount_usd: 52561.7, token0_symbol: 'smole',
          token1_address: 'native', token1_amount: 276.577, token1_amount_usd: 52561.7, token1_symbol: 'SOL',
          first_interaction: false,
        }],
        paging: { total_rows_in_page: 1, has_next_page: true, next_object_id: 'CURSOR1' },
      },
    };
    const seen = []; let feedCalls = 0;
    const on = createCieloLane({
      apiKey: 'CKEY', now: () => 1_700_000_000_000,
      fetchImpl: async (url, opts) => {
        seen.push({ url, key: opts.headers['X-API-KEY'] });
        if (url.includes('/api/v1/feed')) { feedCalls++; return { ok: true, json: async () => FEED_BODY }; }
        if (url.includes('/api/v1/chains')) return { ok: true, json: async () => ({ status: 'ok', data: ['solana', 'ethereum', 'base'] }) };
        throw new Error(`unmocked ${url}`);
      },
    });
    h.eq('cielo: key → configured', on.configured(), true);
    h.eq('cielo: health on', on.health().on, true);
    const feed = await on.feed({ chains: 'solana', txTypes: 'swap' });
    h.eq('cielo: the key rides the X-API-KEY header', seen[0].key, 'CKEY');
    h.check('cielo: the filters ride the query', seen[0].url.includes('chains=solana') && seen[0].url.includes('txTypes=swap'));
    h.eq('cielo: one item parses', feed.items.length, 1);
    h.eq('cielo: the wallet label parses', feed.items[0].walletLabel, 'whale3');
    h.eq('cielo: the swap side parses', feed.items[0].token0.symbol, 'smole');
    h.approx('cielo: the USD value parses', feed.items[0].token0.amountUsd, 52561.7, 0.01);
    h.eq('cielo: unix seconds become ms', feed.items[0].timestampMs, 1711005068000);
    h.eq('cielo: the paging cursor rides', feed.nextCursor, 'CURSOR1');
    h.eq('cielo: the page is fresh, not stale', feed.stale, false);
    await on.feed({ chains: 'solana', txTypes: 'swap' });
    h.eq('cielo: the same page is cached inside the minute', feedCalls, 1);
    const chains = await on.chains();
    h.eq('cielo: the chain list parses', chains.join(','), 'solana,ethereum,base');

    const down = createCieloLane({ apiKey: 'K', fetchImpl: async () => { throw new Error('cielo unreachable'); } });
    h.eq('cielo: an outage reads as an honest null feed', await down.feed(), null);
    h.eq('cielo: an outage reads as an honest null chain list', await down.chains(), null);
    h.eq('cielo: health records the failure', down.health().ok, false);

    const badShape = createCieloLane({
      apiKey: 'K',
      fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'error', message: 'nope' }) }),
    });
    h.eq('cielo: an undocumented payload shape is a failure, not a feed', await badShape.feed(), null);
  }

  // ---- Cielo on the health surface ---------------------------------------------------
  {
    const { buildApp, createServer } = require('../server');
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    try {
      const health = await (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json();
      h.check('cielo: /api/health names the lane', Boolean(health.sources.cielo));
      h.eq('cielo: …off without its key', health.sources.cielo.on, false);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
