'use strict';
/**
 * The all-coins universe (Eric's ruling, 2026-12-14): the served
 * list is the liquid core, search reaches the whole index, and any
 * mint with a live price is tradable — including tokens no list
 * carries. All against mocked provider responses and the fixture
 * desk. No live network, no live key, ever. Universe size is
 * dynamic by design: nothing here pins a count of the live
 * universe, only of the mock worlds built below.
 */
const { createHarness } = require('./harness');
const { makeWallet, makeWorld, signIn } = require('./util');
const { createChainedProvider } = require('../lib/marketdata');
const { createJupiterLane, looksLikeMint } = require('../lib/market/jupiter');
const { createDexScreenerLane } = require('../lib/market/dexscreener');
const { buildApp, createServer } = require('../server');

const T0 = 1_800_000_000_000;
const MINT_SOL = 'So11111111111111111111111111111111111111112';
const MINT_BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const MINT_OBS = 'HiddenGemMint111111111111111111111111111111'; // only Jupiter SEARCH knows it
const MINT_DEX = 'DexPairMint111111111111111111111111111111111'; // only a DexScreener pair knows it
const MINT_BARE = 'BareMint111111111111111111111111111111111111'; // only Price v3 knows it

const okJson = (body) => ({ ok: true, status: 200, json: async () => body });

function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, opts });
    for (const [needle, handler] of routes) {
      if (u.includes(needle)) {
        if (handler instanceof Error) throw handler;
        return typeof handler === 'function' ? handler(u, opts) : handler;
      }
    }
    throw new Error(`unmocked URL ${u}`);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const JUP_ORGANIC = [
  { id: MINT_SOL, symbol: 'SOL', name: 'Solana', usdPrice: 200, liquidity: 5_000_000, mcap: 100_000_000_000, stats24h: { priceChange: 3.5 } },
  { id: MINT_BONK, symbol: 'BONK', name: 'Bonk', usdPrice: 0.00005, liquidity: 900_000, mcap: 3_000_000_000, stats24h: { priceChange: -12 } },
];
const CG_ROWS = [
  { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 90_000, price_change_percentage_24h: 2, market_cap: 960_000_000_000, market_cap_rank: 1, sparkline_in_7d: { price: [1, 2, 3] } },
  { id: 'solana', symbol: 'sol', name: 'Solana', current_price: 190, price_change_percentage_24h: 1, market_cap: 100_000_000_000, market_cap_rank: 2, sparkline_in_7d: { price: [4, 5, 6] } },
];

/** A world where the backbone lists are small and the long tail lives beyond them. */
function tailFetch() {
  return mockFetch([
    ['jup.ag/tokens/v2/tag', okJson(JUP_ORGANIC)],
    ['jup.ag/tokens/v2/toporganicscore', okJson(JUP_ORGANIC)],
    ['jup.ag/tokens/v2/toptraded', okJson([])],
    ['jup.ag/tokens/v2/toptrending', okJson([])],
    ['jup.ag/tokens/v2/search', (u) => {
      const q = new URL(u).searchParams.get('query');
      if (q === MINT_OBS || /obscure/i.test(q)) {
        return okJson([{ id: MINT_OBS, symbol: 'OBS', name: 'Obscure Token', usdPrice: 0.25, liquidity: 800, mcap: 50_000, stats24h: { priceChange: 40 } }]);
      }
      if (q === MINT_BARE) return okJson([]); // search has never heard of it either
      return okJson([]);
    }],
    ['jup.ag/price/v3', (u) => {
      const ids = new URL(u).searchParams.get('ids').split(',');
      const body = {};
      for (const id of ids) if (id === MINT_BARE) body[id] = { usdPrice: 7.5, priceChange24h: 1 };
      return okJson(body);
    }],
    ['hermes.pyth.network', okJson({ parsed: [] })],
    ['api.dexscreener.com/token-pairs', (u) => {
      if (u.includes(MINT_DEX)) {
        return okJson([
          { chainId: 'solana', priceUsd: '0.10', priceChange: { h24: 3 }, liquidity: { usd: 500 }, baseToken: { address: MINT_DEX, symbol: 'DEXY', name: 'Dexy' } },
          { chainId: 'solana', priceUsd: '0.12', priceChange: { h24: 4 }, liquidity: { usd: 9_000 }, baseToken: { address: MINT_DEX, symbol: 'DEXY', name: 'Dexy' } },
        ]);
      }
      return okJson([]);
    }],
    ['api.dexscreener.com/latest/dex/search', (u) => {
      const q = new URL(u).searchParams.get('q');
      if (/dexy/i.test(q)) {
        return okJson({ pairs: [
          { chainId: 'solana', priceUsd: '0.10', priceChange: { h24: 3 }, liquidity: { usd: 500 }, baseToken: { address: MINT_DEX, symbol: 'DEXY', name: 'Dexy' } },
          { chainId: 'solana', priceUsd: '0.12', priceChange: { h24: 4 }, liquidity: { usd: 9_000 }, baseToken: { address: MINT_DEX, symbol: 'DEXY', name: 'Dexy' } },
          { chainId: 'solana', priceUsd: '5.00', priceChange: { h24: 1 }, liquidity: { usd: 99_000 }, baseToken: { address: 'OtherMint111111111111111111111111111111111', symbol: 'NOPE', name: 'Unrelated' } },
        ] });
      }
      return okJson({ pairs: [] });
    }],
    ['api.coingecko.com/api/v3/coins/markets', (u) => okJson(u.includes('ids=') ? CG_ROWS.filter((r) => u.includes(`ids=${r.id}`)) : CG_ROWS)],
    ['api.coingecko.com/api/v3/search/trending', okJson({ coins: [] })],
  ]);
}

async function run() {
  const h = createHarness('universe');
  let t = T0;
  const now = () => t;

  // ---- mint shape -------------------------------------------------------------
  h.check('a real mint looks like a mint', looksLikeMint(MINT_BONK));
  h.check('a coingecko slug does not', !looksLikeMint('madeup-token'));
  h.check('a short base58 word does not', !looksLikeMint('solana'));

  // ---- jupiter search surface ---------------------------------------------------
  {
    t = T0;
    const lane = createJupiterLane({ fetchImpl: tailFetch(), now });
    const hits = await lane.searchTokens('obscure');
    h.eq('jupiter search finds the unlisted token', hits.length, 1);
    h.eq('the search hit is a tradable row', hits[0].current_price, 0.25);
    h.eq('the search hit is labeled jupiter', hits[0].source, 'jupiter');
    h.eq('a thin search hit is flagged thin', hits[0].thinLiquidity, true);
    const byMint = await lane.searchTokens(MINT_OBS);
    h.eq('jupiter search resolves by mint too', byMint.length && byMint[0].id, MINT_OBS);
  }

  // ---- dexscreener search surface -------------------------------------------------
  {
    t = T0;
    const lane = createDexScreenerLane({ fetchImpl: tailFetch(), now });
    const hits = await lane.searchTokens('dexy');
    h.eq('dexscreener search returns one row per token', hits.length, 1);
    h.eq('the row prices from the deepest pair', hits[0].current_price, 0.12);
    h.eq('the row is labeled dexscreener', hits[0].source, 'dexscreener');
    const row = await lane.rowFor(MINT_DEX);
    h.eq('dexscreener rowFor describes a mint from its deepest pair', row && row.current_price, 0.12);
    h.eq('dexscreener rowFor refuses a bare symbol', await lane.rowFor('dexy'), null);
  }

  // ---- chain search: local + lanes, deduped ---------------------------------------
  {
    t = T0;
    const chain = createChainedProvider({ fetchImpl: tailFetch(), now });
    const local = await chain.searchMarkets('bonk');
    h.eq('search finds the backbone token locally', local.markets.length, 1);
    h.eq('the local hit is the backbone row', local.markets[0].id, MINT_BONK);
    const beyond = await chain.searchMarkets('obscure');
    h.check('search reaches past the backbone into the jupiter index', beyond.markets.some((m) => m.id === MINT_OBS));
    const dex = await chain.searchMarkets('dexy');
    h.check('search reaches a token only dexscreener knows', dex.markets.some((m) => m.id === MINT_DEX && m.source === 'dexscreener'));
    const byMint = await chain.searchMarkets(MINT_DEX);
    h.eq('a pasted mint resolves to exactly its token', byMint.markets.length, 1);
    h.eq('the pasted-mint row is the dexscreener row', byMint.markets[0].current_price, 0.12);
    const none = await chain.searchMarkets('zzz-no-such-token');
    h.eq('a hopeless search answers empty, not an error', none.markets.length, 0);
    const blank = await chain.searchMarkets('   ');
    h.eq('a blank search answers empty', blank.markets.length, 0);
  }

  // ---- getCoin beyond the lists ------------------------------------------------------
  {
    t = T0;
    const chain = createChainedProvider({ fetchImpl: tailFetch(), now });
    const obs = await chain.getCoin(MINT_OBS);
    h.eq('getCoin describes an unlisted mint via jupiter search', obs && obs.name, 'Obscure Token');
    h.eq('the unlisted mint is priced', obs && obs.current_price, 0.25);
    const dex = await chain.getCoin(MINT_DEX);
    h.eq('getCoin describes a dex-only mint via its pair', dex && dex.name, 'Dexy');
    h.eq('the dex-only mint is priced from the deepest pair', dex && dex.current_price, 0.12);
    const bare = await chain.getCoin(MINT_BARE);
    h.eq('a mint only the price api knows still resolves', bare && bare.current_price, 7.5);
    h.eq('the bare-mint row is labeled with its lane', bare && bare.source, 'jupiter');
  }

  // ---- the HTTP search route (fixture world) ------------------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    app.market.setCoin('microtail', { symbol: 'micro', name: 'Micro Tail', price: 0.0004, change24h: 12, spark: [] });
    app.market.setCoin('calm', { symbol: 'calm', name: 'Calm', price: 100, change24h: 1, spark: [] });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    try {
      const port = server.address().port;
      const byName = await (await fetch(`http://127.0.0.1:${port}/api/markets/search?q=micro`)).json();
      h.eq('the search route finds the long-tail coin by name', byName.markets.length, 1);
      h.eq('the search route row is the long-tail coin', byName.markets[0].id, 'microtail');
      const byId = await (await fetch(`http://127.0.0.1:${port}/api/markets/search?q=microtail`)).json();
      h.eq('the search route finds it by id', byId.markets.length, 1);
      const none = await (await fetch(`http://127.0.0.1:${port}/api/markets/search?q=zzz`)).json();
      h.eq('the search route answers empty for a hopeless query', none.markets.length, 0);
      const payload = await (await fetch(`http://127.0.0.1:${port}/api/markets`)).json();
      h.eq('the served list is exactly the fixture world (dynamic, unpinned)', payload.markets.length, 2);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // ---- a long-tail trade reconciles to the cent -----------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    world.market.setCoin('microtail', { symbol: 'micro', name: 'Micro Tail', price: 0.0004, change24h: 12, spark: [] });
    const open = await world.desk.openTrade(addr, { coinId: 'microtail', sizeUsd: 250, targetPct: 0.5, stopPct: 0.2 });
    const acct = world.store.accountFor(addr);
    h.eq('micro-price open buys the exact quantity', acct.positions[0].qty, 625_000);
    h.eq('the snapshot survives a sparkline gap', open.snapshot.range7d, null);
    h.eq('volatility reads empty, not broken', open.snapshot.volatility.hourlyPoints, 0);
    world.market.setPrice('microtail', 0.0005);
    const posId = acct.positions[0].id;
    const close = await world.desk.closeTrade(addr, { positionId: posId, sellPct: 100 });
    h.eq('proceeds are qty × exit price, to the cent', close.sizeUsd, 312.5);
    h.eq('realized P&L is exact', acct.realized, 62.5);
    h.eq('cash reconciles to the cent', acct.cash, 10_062.5);
    h.eq('the position is gone after a full close', acct.positions.length, 0);
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
