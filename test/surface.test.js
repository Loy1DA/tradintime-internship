'use strict';
/**
 * Baseline blocks 1–2 (2026-12-15): the data both apps already
 * fetched and threw away, surfaced — DexScreener pair tape fields
 * and launch profiles, Jupiter's organic score and 24h flow,
 * GeckoTerminal's FULL candles (not just closes), GoPlus's full
 * flag list, the RugCheck full report's depth, DAS holding prices
 * — plus the chart's candle feed end to end.
 */
const { createHarness } = require('./harness');
const { createDexScreenerLane } = require('../lib/market/dexscreener');
const { createJupiterLane } = require('../lib/market/jupiter');
const { createGeckoTerminalLane } = require('../lib/market/geckoterminal');
const { createChainedProvider, createFixtureProvider } = require('../lib/marketdata');
const { createGoPlusLane, goplusSignal } = require('../lib/safety/goplus');
const { createRugCheckLane, reportDepth } = require('../lib/safety/rugcheck');
const { createWalletData } = require('../lib/wallet/helius');
const { buildApp, createServer } = require('../server');

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const MINT = 'So11111111111111111111111111111111111111112';
const now = () => 1_700_000_000_000;

const PAIR = {
  chainId: 'solana', dexId: 'raydium', pairAddress: 'PairAddr111', url: 'https://dexscreener.com/solana/pairaddr111',
  priceUsd: '2.50', marketCap: 5_000_000, fdv: 6_000_000,
  liquidity: { usd: 250_000 },
  volume: { h24: 1_200_000, h6: 300_000 },
  txns: { h24: { buys: 1840, sells: 1102 } },
  priceChange: { m5: 0.5, h1: 2.1, h6: -3.2, h24: 12.5 },
  pairCreatedAt: 1_699_000_000_000,
  baseToken: { address: MINT, symbol: 'TAPE', name: 'Tape Token' },
};

async function run() {
  const h = createHarness('surface');

  // ---- DexScreener: the pair payload, whole (§2 #4) -------------------------
  {
    const fetchImpl = async (url) => {
      if (url.includes('/token-pairs/')) return okJson([PAIR]);
      throw new Error(`unexpected ${url}`);
    };
    const lane = createDexScreenerLane({ fetchImpl, now });
    const row = await lane.rowFor(MINT);
    h.eq('24h volume rides the row', row.volume24h, 1_200_000);
    h.eq('buy count rides the row', row.txns24h.buys, 1840);
    h.eq('sell count rides the row', row.txns24h.sells, 1102);
    h.eq('h1 move rides the row', row.priceChange.h1, 2.1);
    h.eq('m5 move rides the row', row.priceChange.m5, 0.5);
    h.eq('dex identity rides the row', row.dexId, 'raydium');
    h.eq('a raydium pair reads graduated', row.lifecycle, 'graduated');
    h.check('the lifecycle basis is stated', /migrated/.test(row.lifecycleBasis));
  }
  {
    const curve = { ...PAIR, dexId: 'pumpfun', liquidity: { usd: 42_000 } };
    const thin = { ...PAIR, dexId: 'pumpfun', liquidity: { usd: 900 } };
    const laneA = createDexScreenerLane({ fetchImpl: async () => okJson([curve]), now });
    const laneB = createDexScreenerLane({ fetchImpl: async () => okJson([thin]), now });
    h.eq('a fat curve pair reads almost-bonded', (await laneA.rowFor(MINT)).lifecycle, 'almost-bonded');
    h.eq('a thin curve pair reads new', (await laneB.rowFor(MINT)).lifecycle, 'new');
  }

  // ---- DexScreener launches: the profile is surfaced (§2 #5) ----------------
  {
    const profile = {
      chainId: 'solana', tokenAddress: MINT, icon: 'https://img.example/icon.png',
      description: 'A token about tape.',
      links: [{ type: 'twitter', label: 'Twitter', url: 'https://x.com/tape' }, { type: 'website', url: 'https://tape.example' }],
    };
    const fetchImpl = async (url) => {
      if (url.includes('/token-profiles/')) return okJson([profile]);
      if (url.includes('/token-pairs/')) return okJson([]); // no pair yet
      throw new Error(`unexpected ${url}`);
    };
    const lane = createDexScreenerLane({ fetchImpl, now });
    const rows = await lane.latestLaunches();
    h.eq('one launch row', rows.length, 1);
    h.check('pairless row stays view-only', rows[0].viewOnly === true);
    h.eq('the icon is surfaced', rows[0].profile.icon, 'https://img.example/icon.png');
    h.eq('the description is surfaced', rows[0].profile.description, 'A token about tape.');
    h.eq('both links are surfaced', rows[0].profile.links.length, 2);
    h.eq('the link label survives', rows[0].profile.links[0].label, 'Twitter');
  }

  // ---- DexScreener launches: a failed read never replaces the last good wire ----
  // Audit50, S4 pattern: the sibling app cached a feed failure as an
  // empty board over the last good one, so an outage read as a quiet
  // market and the last-good fallback could never run. Here the lane
  // serves its last good rows on failure AND on an empty answer.
  {
    let t = 1_700_000_000_000;
    const clock = () => t;
    const profile = { chainId: 'solana', tokenAddress: MINT, icon: null, description: 'wire', links: [] };
    let mode = 'good';
    const fetchImpl = async (url) => {
      if (url.includes('/token-profiles/')) {
        if (mode === 'down') throw new Error('dexscreener down');
        if (mode === 'empty') return okJson([]);
        return okJson([profile]);
      }
      if (url.includes('/token-pairs/')) return okJson([]);
      throw new Error(`unexpected ${url}`);
    };
    const lane = createDexScreenerLane({ fetchImpl, now: clock });
    const first = await lane.latestLaunches();
    h.eq('the good read lands', first.length, 1);
    t += 61_000; // past the 60s cache
    mode = 'down';
    const duringOutage = await lane.latestLaunches();
    h.eq('an outage serves the last good wire', duringOutage.length, 1);
    h.eq('…the same rows, not an empty board', duringOutage[0].id, MINT);
    mode = 'empty';
    const duringEmpty = await lane.latestLaunches();
    h.eq('an empty answer serves the last good wire too', duringEmpty.length, 1);
    mode = 'good';
    const recovered = await lane.latestLaunches();
    h.eq('the wire recovers on the next good read', recovered.length, 1);
    // With nothing cached, a failure is a failure — it propagates so
    // the caller's chain can try the next lane.
    const coldLane = createDexScreenerLane({
      fetchImpl: async () => { throw new Error('down cold'); }, now: clock,
    });
    await h.throws('a cold failure propagates (no wire to fall back on)',
      () => coldLane.latestLaunches());
  }

  // ---- Jupiter: organic score + 24h flow (§2 #7) -----------------------------
  {
    const token = {
      id: MINT, symbol: 'ORG', name: 'Organic Token', usdPrice: 3.25, liquidity: 900_000, mcap: 40_000_000,
      organicScore: 87.4,
      stats24h: { priceChange: 4.2, numBuys: 500, numSells: 300, buyVolume: 700_000, sellVolume: 500_000 },
    };
    const fetchImpl = async (url) => {
      if (url.includes('/tokens/v2/tag')) return okJson([token]);
      if (url.includes('/tokens/v2/')) return okJson([]);
      throw new Error(`unexpected ${url}`);
    };
    const lane = createJupiterLane({ fetchImpl, now });
    const rows = await lane.list();
    h.eq('organic score rides the row', rows[0].organicScore, 87.4);
    h.eq('buy count rides the row', rows[0].buys24h, 500);
    h.eq('sell count rides the row', rows[0].sells24h, 300);
    h.eq('24h volume is buys + sells', rows[0].volume24h, 1_200_000);
  }

  // ---- GeckoTerminal: full candles (§2 #6) + the chart feed ------------------
  {
    const ohlcv = [
      [1700003600, 11, 12, 10, 11.5, 900],
      [1700000000, 10, 11, 9, 10.5, 700],
    ];
    const fetchImpl = async (url) => {
      if (url.includes('/pools') && url.includes('/tokens/')) {
        return okJson({ data: [{ attributes: { address: 'PoolAddr111', reserve_in_usd: '500000' } }] });
      }
      if (url.includes('/ohlcv/')) return okJson({ data: { attributes: { ohlcv_list: ohlcv } } });
      throw new Error(`unexpected ${url}`);
    };
    const lane = createGeckoTerminalLane({ fetchImpl, now });
    const candles = await lane.candlesForMint(MINT, '1h');
    h.eq('two candles back', candles.length, 2);
    h.eq('oldest first', candles[0].c, 10.5);
    h.eq('open kept', candles[0].o, 10);
    h.eq('high kept', candles[0].h, 11);
    h.eq('low kept', candles[0].l, 9);
    h.eq('volume kept', candles[0].v, 700);
    const closes = await lane.historyForMint(MINT);
    h.check('history still reads the closes off the same fetch', Array.isArray(closes) && closes[0] === 10.5 && closes[1] === 11.5);
  }
  {
    // Chain: a mint row resolves its candles through the history lane.
    const historyLane = {
      name: 'geckoterminal',
      fillRow: async () => false,
      candlesForMint: async (mint, tf) => [{ t: 1, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }, { t: 2, o: 1.5, h: 2, l: 1, c: 1.8, v: 12 }],
      health: () => ({ on: true, ok: true, lastOkAt: null, lastError: null }),
    };
    const stubLane = {
      name: 'stub',
      list: async () => [{ id: MINT, symbol: 'stub', name: 'Stub', current_price: 1.5, sparkline_in_7d: { price: [] } }],
      priceMany: async (ctxs) => new Map(ctxs.map((c) => [c.id, { price: 1.5, change24h: 1 }])),
      health: () => ({ on: true, ok: true, lastOkAt: null, lastError: null }),
    };
    const chain = createChainedProvider({ lanes: [stubLane], historyLane, now });
    await chain.getMarkets();
    const out = await chain.getCandles(MINT, '4h');
    h.eq('chain candles come from the history lane', out.source, 'geckoterminal');
    h.eq('chain candles carry the timeframe asked', out.timeframe, '4h');
    h.check('real candles are not labeled derived', out.derivedFromCloses === false);
    const missing = await chain.getCandles('no-such-coin', '1h');
    h.eq('an unknown coin answers no candles, honestly', missing, null);
  }
  {
    // Fixture: candles derive from the scripted sparkline and say so.
    const fx = createFixtureProvider({ now });
    fx.setCoin('calm', { price: 100, spark: [100, 110, 99] });
    const out = await fx.getCandles('calm', '1h');
    h.check('fixture candles are labeled derived', out.derivedFromCloses === true);
    h.eq('derived candle closes match the spark', out.candles.map((c) => c.c).join(','), '100,110,99');
    h.eq('derived high is the two closes’ extreme', out.candles[1].h, 110);
  }

  // ---- GoPlus: the full flag list (§2 #9) ------------------------------------
  {
    const sig = goplusSignal({
      mintable: { status: '1' }, freezable: { status: '1' }, metadata_mutable: { status: '1' },
      non_transferable: '1', holder_count: '1234',
      holders: [{ percent: 0.30 }, { percent: 0.05 }, { percent: 0.05 }, { percent: 0.05 }, { percent: 0.05 }, { percent: 0.05 }, { percent: 0.02 }, { percent: 0.02 }, { percent: 0.02 }, { percent: 0.02 }],
    });
    h.eq('summary flags stay sliced to the top 3', sig.flags.length, 3);
    h.check('flagsAll keeps every flag', sig.flagsAll.length >= 5);
    h.eq('holder count rides the signal', sig.holderCount, 1234);
  }

  // ---- RugCheck: the full report's depth (§2 #10) -----------------------------
  {
    const depth = reportDepth({
      risks: [
        { name: 'Mint authority still active', level: 'danger', description: 'The creator can mint.' },
        { name: 'Low liquidity', level: 'warn' },
        { name: 'Third', level: 'good' },
        { name: 'Fourth', level: 'good' },
      ],
      markets: [{ lp: { lpLockedPercentage: 42 } }, { lp: { lpLockedPercentage: 87 } }],
    });
    h.eq('the full risk list is kept', depth.risks.length, 4);
    h.eq('the deepest per-market LP lock wins', depth.lpLockedPct, 87);
    h.eq('an empty report has no depth', reportDepth({}), null);
    // The zero law (Audit50, S3 pattern): an LP lock of 0 is
    // RugCheck's unmeasured value — it becomes no-data, top-level
    // and per-market alike, while the risk list still lands.
    const zeroTop = reportDepth({ lpLockedPct: 0, risks: [{ name: 'R1', level: 'warn' }] });
    h.eq('a top-level LP lock of 0 becomes no-data', zeroTop.lpLockedPct, null);
    h.eq('…while its risk list still lands', zeroTop.risks.length, 1);
    const zeroMarkets = reportDepth({ markets: [{ lp: { lpLockedPercentage: 0 } }], risks: [{ name: 'R1' }] });
    h.eq('per-market LP locks of 0 become no-data', zeroMarkets.lpLockedPct, null);
    // And it rides the insider fetch: a report with depth but no
    // networks still returns facts (networks 0) instead of null.
    const fetchImpl = async (url) => {
      if (url.includes('/insiders/graph')) return okJson([]);
      if (url.endsWith('/report')) {
        return okJson({ token: { supply: 1000 }, insiderNetworks: [], risks: [{ name: 'R1', level: 'warn' }], lpLockedPct: 55 });
      }
      throw new Error(`unexpected ${url}`);
    };
    const lane = createRugCheckLane({
      fetchImpl, now,
      mintIndex: async () => [{ mint: MINT, symbol: 'tape', name: 'Tape Token', marketCap: null }],
    });
    const facts = await lane.insidersForMint(MINT);
    h.check('depth rides the full-report read', Boolean(facts) && facts.lpLockedPct === 55 && facts.risks.length === 1);
    h.eq('no networks stays zero networks', facts.networks, 0);
  }

  // ---- Helius DAS: holding prices (§2 #8) --------------------------------------
  {
    const rpc = {
      call: async (method) => {
        if (method === 'getBalance') return { result: { value: 2_000_000_000 }, lane: 'public' };
        if (method === 'getSignaturesForAddress') return { result: [], lane: 'public' };
        throw new Error(`unexpected rpc ${method}`);
      },
      callLane: async (lane, method) => {
        if (method !== 'getAssetsByOwner') throw new Error(`unexpected das ${method}`);
        return {
          items: [
            { id: MINT, token_info: { balance: 500_000_000, decimals: 6, symbol: 'TAPE', price_info: { price_per_token: 2.5 } }, content: { metadata: { name: 'Tape Token' } } },
            { id: 'MintB1111111111111111111111111111111111111111', token_info: { balance: 7, decimals: 0, symbol: 'DUST' }, content: { metadata: {} } },
          ],
        };
      },
    };
    const wallet = createWalletData({ rpc, now, fetchImpl: async () => { throw new Error('no fetch'); } });
    const { makeWallet } = require('./util');
    const ov = await wallet.overview(makeWallet().address);
    const tape = ov.holdings.find((x) => x.symbol === 'TAPE');
    h.eq('DAS price per token is surfaced', tape.pricePerToken, 2.5);
    h.eq('holding value is amount × price', tape.valueUsd, 1250);
    h.eq('the priced total sums priced holdings only', ov.holdingsValueUsd, 1250);
    h.eq('the priced count says how many were priced', ov.holdingsPriced, 1);
    const dust = ov.holdings.find((x) => x.symbol === 'DUST');
    h.eq('an unpriced holding stays unpriced, not estimated', dust.valueUsd, null);
  }

  // ---- The candles route, over HTTP -------------------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, now });
    app.market.setCoin('calm', { price: 100, spark: [100, 110, 99] });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/api/markets/candles?coinId=calm&tf=1h`);
      const body = await res.json();
      h.eq('candles route answers 200', res.status, 200);
      h.eq('candles route returns the candles', body.candles.length, 3);
      h.check('candles route labels the derivation', body.derivedFromCloses === true);
      const empty = await (await fetch(`${base}/api/markets/candles?coinId=ghost`)).json();
      h.eq('an unknown coin gets an honest empty set', empty.candles.length, 0);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
