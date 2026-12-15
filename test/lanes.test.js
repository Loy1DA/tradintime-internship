'use strict';
/**
 * Baseline block 8 — the env-gated lanes: Solana Tracker and
 * Birdeye are coded so keys drop into env vars later. Unconfigured,
 * each lane reports off and is NEVER called (a fetch that would
 * throw proves it); configured, each parses its payload
 * defensively — a field the payload does not carry stays null.
 * Birdeye's one baseline job is proven end to end: candles fall
 * back to it when GeckoTerminal has none.
 */
const { createHarness } = require('./harness');
const { createSolanaTrackerLane } = require('../lib/market/solanatracker');
const { createBirdeyeLane } = require('../lib/market/birdeye');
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

  return h.done();
}

module.exports = { run };
