'use strict';
/**
 * Market provider chain (Workstream B, step 1): the lanes, the walk
 * order, failover, provenance, the expanded universe, and per-lane
 * health — all against mocked provider responses, in the Privy
 * suite's style. No live network, no live key, ever.
 */
const { createHarness } = require('./harness');
const {
  createChainedProvider, createCoinGeckoProvider, parsePriceProviders,
  PRICE_PROVIDER_DEFAULT, JUPITER_MIN_LIQUIDITY_USD,
} = require('../lib/marketdata');
const { createJupiterLane } = require('../lib/market/jupiter');
const { createPythLane, PYTH_FEED_IDS } = require('../lib/market/pyth');
const { createDexScreenerLane } = require('../lib/market/dexscreener');
const { buildApp, createServer } = require('../server');

const T0 = 1_800_000_000_000;
const MINT_SOL = 'So11111111111111111111111111111111111111112';
const MINT_BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const MINT_TINY = 'TinyMint111111111111111111111111111111111111';
const MINT_POP = 'PopMint1111111111111111111111111111111111111';

// ---- mock plumbing ----------------------------------------------------------
const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const errRes = (status) => ({ ok: false, status, json: async () => ({}) });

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

const CG_ROWS = [
  { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 90_000, price_change_percentage_24h: 2, market_cap: 960_000_000_000, market_cap_rank: 1, sparkline_in_7d: { price: [1, 2, 3] } },
  { id: 'solana', symbol: 'sol', name: 'Solana', current_price: 190, price_change_percentage_24h: 1, market_cap: 100_000_000_000, market_cap_rank: 2, sparkline_in_7d: { price: [4, 5, 6] } },
  { id: 'madeup-token', symbol: 'mdp', name: 'Madeup', current_price: 5, price_change_percentage_24h: -3, market_cap: 50_000_000, market_cap_rank: 240, sparkline_in_7d: { price: [7, 8] } },
];

const JUP_TOKENS_ORGANIC = [
  { id: MINT_SOL, symbol: 'SOL', name: 'Solana', usdPrice: 200, liquidity: 5_000_000, mcap: 100_000_000_000, stats24h: { priceChange: 3.5 } },
  { id: MINT_BONK, symbol: 'BONK', name: 'Bonk', usdPrice: 0.00005, liquidity: 900_000, mcap: 3_000_000_000, stats24h: { priceChange: -12 } },
];
const JUP_TOKENS_TRADED = [
  { id: MINT_BONK, symbol: 'BONK', name: 'Bonk', usdPrice: 0.00005, liquidity: 900_000, mcap: 3_000_000_000, stats24h: { priceChange: -12 } },
  { id: MINT_TINY, symbol: 'TINY', name: 'Tiny', usdPrice: 0.01, liquidity: JUPITER_MIN_LIQUIDITY_USD - 1, mcap: 10_000, stats24h: { priceChange: 1 } },
];
const JUP_TOKENS_VERIFIED = [
  { id: MINT_SOL, symbol: 'SOL', name: 'Solana', usdPrice: 200, liquidity: 5_000_000, mcap: 100_000_000_000, stats24h: { priceChange: 3.5 } },
  { id: MINT_POP, symbol: 'POP', name: 'Poppy', usdPrice: 3.25, liquidity: 2_000_000, mcap: 40_000_000, stats24h: { priceChange: 5 } },
];

const PYTH_PARSED = {
  parsed: [
    { id: PYTH_FEED_IDS.bitcoin, price: { price: '9500000000000', expo: -8 } },
    { id: PYTH_FEED_IDS.ethereum, price: { price: '300000000000', expo: -8 } },
    { id: PYTH_FEED_IDS.solana, price: { price: '19500000000', expo: -8 } },
  ],
};

/** The happy-path world: every lane answers, each with a distinct price. */
function happyFetch() {
  return mockFetch([
    ['jup.ag/tokens/v2/tag', okJson(JUP_TOKENS_VERIFIED)],
    ['jup.ag/tokens/v2/toporganicscore', okJson(JUP_TOKENS_ORGANIC)],
    ['jup.ag/tokens/v2/toptraded', okJson(JUP_TOKENS_TRADED)],
    ['jup.ag/tokens/v2/toptrending', okJson([])],
    ['jup.ag/price/v3', (u) => {
      const ids = new URL(u).searchParams.get('ids').split(',');
      const body = {};
      for (const id of ids) body[id] = { usdPrice: 42, priceChange24h: 0 };
      return okJson(body);
    }],
    ['hermes.pyth.network', okJson(PYTH_PARSED)],
    ['api.dexscreener.com', okJson({ pairs: [] })],
    ['api.coingecko.com/api/v3/coins/markets', (u) => okJson(u.includes('ids=') ? CG_ROWS.filter((r) => u.includes(`ids=${r.id}`)) : CG_ROWS)],
    ['api.coingecko.com/api/v3/search/trending', okJson({ coins: [{ item: { id: 'madeup-token' } }] })],
  ]);
}

async function run() {
  const h = createHarness('market-chain');
  let t = T0;
  const now = () => t;

  // ---- PRICE_PROVIDERS parsing ---------------------------------------------
  {
    h.eq('default chain order', JSON.stringify(parsePriceProviders('')), JSON.stringify(PRICE_PROVIDER_DEFAULT));
    h.eq('order honored, unknown dropped, dupes dropped',
      JSON.stringify(parsePriceProviders('pyth, coingecko ,bogus,pyth')), JSON.stringify(['pyth', 'coingecko']));
    h.eq('single-lane chain parses', JSON.stringify(parsePriceProviders('coingecko')), JSON.stringify(['coingecko']));
  }

  // ---- the walk: order, provenance, universe expansion ----------------------
  {
    t = T0;
    const fetchImpl = happyFetch();
    const chain = createChainedProvider({ fetchImpl, now });
    const payload = await chain.getMarkets();
    const byId = new Map(payload.markets.map((m) => [m.id, m]));
    h.check('payload not stubbed', payload.stubbed === false);
    h.eq('bitcoin priced by pyth (oracle beats the list)', byId.get('bitcoin').current_price, 95_000);
    h.eq('bitcoin source label is pyth', byId.get('bitcoin').source, 'pyth');
    h.eq('solana priced by jupiter (head of chain)', byId.get('solana').current_price, 200);
    h.eq('solana source label is jupiter', byId.get('solana').source, 'jupiter');
    h.eq('solana keeps the coingecko sparkline for context', JSON.stringify(byId.get('solana').sparkline_in_7d.price), JSON.stringify([4, 5, 6]));
    h.eq('coin no solana lane knows falls to coingecko', byId.get('madeup-token').current_price, 5);
    h.eq('madeup-token source label is coingecko', byId.get('madeup-token').source, 'coingecko');
    h.check('jupiter long-tail token joins the universe', byId.has(MINT_BONK));
    h.eq('bonk carries its jupiter price', byId.get(MINT_BONK).current_price, 0.00005);
    h.eq('bonk source label is jupiter', byId.get(MINT_BONK).source, 'jupiter');
    h.check('verified-tag token joins the universe', byId.has(MINT_POP));
    h.eq('poppy carries its jupiter price', byId.get(MINT_POP).current_price, 3.25);
    // The all-coins ruling (2026-12-14): the old liquidity floor no
    // longer excludes — an under-threshold token JOINS, flagged thin
    // so the ticket can warn. Advisory, never a wall.
    h.check('under-floor token now joins the universe (all coins are tradable)', byId.has(MINT_TINY));
    h.eq('under-floor token is flagged thin', byId.get(MINT_TINY).thinLiquidity, true);
    h.eq('a liquid token is not flagged thin', byId.get(MINT_BONK).thinLiquidity, false);
    h.eq('no duplicate solana row from the jupiter list', payload.markets.filter((m) => m.symbol === 'sol').length, 1);
    h.eq('benchmark is bitcoin 24h change', payload.benchmarkBtcChange24h, 2);
    const trending = await chain.getTrending();
    h.eq('trending still comes from coingecko', trending.get('madeup-token'), 1);

    // cache: a second read inside the TTL makes no new CoinGecko call
    const cgCalls = fetchImpl.calls.filter((c) => c.url.includes('coins/markets')).length;
    const again = await chain.getMarkets();
    h.check('second read inside the cache window is marked cached', again.cached === true);
    h.eq('cache prevented a second coingecko fetch', fetchImpl.calls.filter((c) => c.url.includes('coins/markets')).length, cgCalls);

    // health after a good pass
    const health = chain.health();
    h.check('health reports every lane', ['jupiter', 'pyth', 'dexscreener', 'coingecko'].every((k) => health[k] && health[k].on === true));
    h.eq('jupiter health ok after success', health.jupiter.ok, true);
    h.check('jupiter lastOkAt recorded', typeof health.jupiter.lastOkAt === 'string');
    h.eq('coingecko health ok after success', health.coingecko.ok, true);
  }

  // ---- identity: a same-ticker namesake never prices the real coin -----------
  {
    t = T0;
    const MINT_FAKE_BTC = 'FakeBtcMint111111111111111111111111111111111';
    const fetchImpl = mockFetch([
      ['jup.ag/tokens/v2/toporganicscore', okJson(JUP_TOKENS_ORGANIC)],
      ['jup.ag/tokens/v2/toptraded', okJson([
        { id: MINT_FAKE_BTC, symbol: 'BTC', name: 'Bitcoin Token', usdPrice: 0.002, liquidity: 5_000_000, mcap: 20_000, stats24h: { priceChange: 40 } },
      ])],
      ['jup.ag/price/v3', okJson({})],
      ['hermes.pyth.network', okJson(PYTH_PARSED)],
      ['api.dexscreener.com', okJson({ pairs: [] })],
      ['api.coingecko.com/api/v3/coins/markets', okJson(CG_ROWS)],
      ['api.coingecko.com/api/v3/search/trending', okJson({ coins: [] })],
    ]);
    const chain = createChainedProvider({ fetchImpl, now });
    const payload = await chain.getMarkets();
    const btc = payload.markets.find((m) => m.id === 'bitcoin');
    h.eq('namesake token does not price bitcoin — pyth does', btc.current_price, 95_000);
    h.eq('bitcoin label stays pyth', btc.source, 'pyth');
    // All-coins: the namesake still TRADES — as itself, under its own
    // mint and its own name. What it can never do is price Bitcoin.
    const fake = payload.markets.find((m) => m.id === MINT_FAKE_BTC);
    h.check('the namesake joins only as its own mint row', Boolean(fake));
    h.eq('the namesake row carries its own price', fake && fake.current_price, 0.002);
    h.eq('the namesake row carries its own name', fake && fake.name, 'Bitcoin Token');
  }

  // ---- getCoin through the chain --------------------------------------------
  {
    t = T0;
    const chain = createChainedProvider({ fetchImpl: happyFetch(), now });
    const bonk = await chain.getCoin(MINT_BONK);
    h.eq('getCoin by mint resolves through jupiter', bonk && bonk.name, 'Bonk');
    h.eq('getCoin by mint is labeled jupiter', bonk && bonk.source, 'jupiter');
    const mdp = await chain.getCoin('madeup-token');
    h.eq('getCoin by coingecko id resolves', mdp && mdp.current_price, 5);
    h.eq('getCoin by coingecko id is labeled coingecko', mdp && mdp.source, 'coingecko');
    const none = await chain.getCoin('no-such-coin');
    h.eq('getCoin for an unknown coin is null', none, null);
  }

  // ---- failover: head lanes error, the walk continues ------------------------
  {
    t = T0;
    const fetchImpl = mockFetch([
      ['jup.ag', new Error('jupiter unreachable')],
      ['hermes.pyth.network', errRes(500)],
      ['api.dexscreener.com', (u) => {
        const q = new URL(u).searchParams.get('q');
        if (q === 'mdp') return okJson({ pairs: [{ chainId: 'solana', priceUsd: '6.5', priceChange: { h24: 4 }, liquidity: { usd: 123_456 }, marketCap: 48_000_000, baseToken: { address: 'x', symbol: 'MDP', name: 'Madeup' } }] });
        return okJson({ pairs: [] });
      }],
      ['api.coingecko.com/api/v3/coins/markets', okJson(CG_ROWS)],
      ['api.coingecko.com/api/v3/search/trending', okJson({ coins: [] })],
    ]);
    const chain = createChainedProvider({ fetchImpl, now });
    const payload = await chain.getMarkets();
    const byId = new Map(payload.markets.map((m) => [m.id, m]));
    h.check('failover payload not stubbed', payload.stubbed === false);
    h.eq('solana falls through dead lanes to coingecko', byId.get('solana').current_price, 190);
    h.eq('solana fallback label is coingecko', byId.get('solana').source, 'coingecko');
    h.eq('dexscreener prices what it can reach', byId.get('madeup-token').current_price, 6.5);
    h.eq('dexscreener label sticks', byId.get('madeup-token').source, 'dexscreener');
    const health = chain.health();
    h.eq('jupiter health records the failure', health.jupiter.ok, false);
    h.check('jupiter lastError names the failure', /unreachable/.test(health.jupiter.lastError || ''));
    h.eq('pyth health records the 500', health.pyth.ok, false);
    h.eq('coingecko health still ok', health.coingecko.ok, true);
  }

  // ---- failover: a lane that hangs times out --------------------------------
  {
    t = T0;
    const fetchImpl = mockFetch([
      ['jup.ag', () => new Promise(() => {})], // never settles
      ['hermes.pyth.network', okJson(PYTH_PARSED)],
      ['api.dexscreener.com', okJson({ pairs: [] })],
      ['api.coingecko.com/api/v3/coins/markets', okJson(CG_ROWS)],
      ['api.coingecko.com/api/v3/search/trending', okJson({ coins: [] })],
    ]);
    const chain = createChainedProvider({ fetchImpl, now, timeoutMs: 50 });
    const payload = await chain.getMarkets();
    const sol = payload.markets.find((m) => m.id === 'solana');
    h.eq('hanging head lane times out and pyth prices solana', sol.current_price, 195);
    h.eq('timeout failover label is pyth', sol.source, 'pyth');
    h.check('jupiter health shows the timeout', /timeout/.test(chain.health().jupiter.lastError || ''));
  }

  // ---- every lane down: stub first, stale after a good pass ------------------
  {
    t = T0;
    const down = mockFetch([['', new Error('everything is down')]]);
    const chain = createChainedProvider({ fetchImpl: down, now });
    const stub = await chain.getMarkets();
    h.check('all lanes down stubs the payload', stub.stubbed === true);
    h.eq('stub rows carry zero prices', stub.markets[0].current_price, 0);

    const flip = { live: true };
    const happy = happyFetch();
    const fetchImpl = async (u, o) => { if (!flip.live) throw new Error('down now'); return happy(u, o); };
    const chain2 = createChainedProvider({ fetchImpl, now });
    const good = await chain2.getMarkets();
    h.check('first pass is live', good.stubbed === false);
    flip.live = false;
    t += 61_000; // past the chain cache, inside the lanes' own last-good caches
    const absorbed = await chain2.getMarkets();
    h.check('an outage inside lane cache windows still serves live rows', absorbed.stubbed === false);
    h.eq('lane last-good caches keep the priced rows', absorbed.markets.find((m) => m.id === 'solana').current_price, 200);

    // Chain-level stale: a lane that served once, then dies outright
    // (via the lanes test seam) — the chain serves its last payload.
    const fakeLane = {
      name: 'fake', calls: 0,
      async list() {
        this.calls++;
        if (this.calls > 1) throw new Error('fake lane died');
        return [{ id: 'fake-coin', symbol: 'fake', name: 'Fake', current_price: 3, price_change_percentage_24h: 1, market_cap_rank: null, sparkline_in_7d: { price: [] } }];
      },
      async priceMany(ctxs) { const m = new Map(); for (const c of ctxs) m.set(c.id, { price: 3, change24h: 1 }); return m; },
      health: () => ({ on: true, ok: true, lastOkAt: null, lastError: null }),
    };
    t = T0;
    const chain3 = createChainedProvider({ lanes: [fakeLane], now, cacheMs: 1_000 });
    const first = await chain3.getMarkets();
    h.eq('seam lane prices its row', first.markets[0].current_price, 3);
    t += 2_000; // past the chain cache; the lane is dead now
    const stale = await chain3.getMarkets();
    h.check('dead lane after a good pass serves the chain payload as stale', stale.stale === true && stale.stubbed === false);
    h.eq('stale payload keeps the last priced rows', stale.markets[0].current_price, 3);
  }

  // ---- a subset chain: coingecko alone ---------------------------------------
  {
    t = T0;
    const chain = createChainedProvider({ providers: ['coingecko'], fetchImpl: happyFetch(), now });
    const payload = await chain.getMarkets();
    h.check('subset chain serves rows', payload.markets.length >= 3);
    h.check('subset chain labels everything coingecko', payload.markets.every((m) => m.source === 'coingecko'));
    h.eq('subset chain health has only its lane', JSON.stringify(Object.keys(chain.health())), JSON.stringify(['coingecko']));
  }

  // ---- CoinGecko provider: top-250 universe, provenance, health --------------
  {
    t = T0;
    const fetchImpl = happyFetch();
    const cg = createCoinGeckoProvider({ fetchImpl, now });
    const payload = await cg.getMarkets();
    h.check('coingecko asks for the top-250 universe', fetchImpl.calls.some((c) => c.url.includes('per_page=250')));
    h.check('coingecko rows are labeled', payload.markets.every((m) => m.source === 'coingecko'));
    h.eq('standalone coingecko health is keyed by lane', cg.health().coingecko.ok, true);
  }

  // ---- Jupiter lane units -----------------------------------------------------
  {
    t = T0;
    const keyless = happyFetch();
    const lane = createJupiterLane({ fetchImpl: keyless, now });
    const rows = await lane.list();
    h.check('keyless jupiter runs on the lite host', keyless.calls.every((c) => !c.url.includes('jup.ag') || c.url.includes('lite-api.jup.ag')));
    h.check('keyless jupiter sends no api key header', keyless.calls.every((c) => !(c.opts.headers && c.opts.headers['x-api-key'])));
    h.eq('jupiter list is unfloored — every indexed token is in', JSON.stringify(rows.map((r) => r.symbol).sort()), JSON.stringify(['bonk', 'pop', 'sol', 'tiny']));
    h.eq('the thin flag rides the under-threshold row', rows.find((r) => r.symbol === 'tiny').thinLiquidity, true);
    h.eq('the thin flag stays off a liquid row', rows.find((r) => r.symbol === 'bonk').thinLiquidity, false);
    const tinyPrice = await lane.priceMany([{ id: 'madeup-token', symbol: 'mdp', mint: MINT_TINY }]);
    h.eq('under-floor token still prices by mint (the threshold gates nothing)', tinyPrice.get('madeup-token').price, 0.01);

    const keyed = happyFetch();
    const keyedLane = createJupiterLane({ fetchImpl: keyed, now, apiKey: 'test-key' });
    await keyedLane.list();
    h.check('keyed jupiter uses api.jup.ag', keyed.calls.some((c) => c.url.includes('https://api.jup.ag/')));
    h.check('keyed jupiter sends the x-api-key header', keyed.calls.every((c) => c.opts.headers && c.opts.headers['x-api-key'] === 'test-key'));
  }

  // ---- Pyth lane units ----------------------------------------------------------
  {
    t = T0;
    const fetchImpl = happyFetch();
    const lane = createPythLane({ fetchImpl, now });
    const prices = await lane.priceMany([{ id: 'bitcoin', symbol: 'btc' }, { id: 'madeup-token', symbol: 'mdp' }]);
    h.eq('pyth normalizes integer+expo to USD', prices.get('bitcoin').price, 95_000);
    h.check('pyth stays silent on non-majors', !prices.has('madeup-token'));
    const callsBefore = fetchImpl.calls.length;
    const none = await lane.priceMany([{ id: 'madeup-token', symbol: 'mdp' }]);
    h.eq('pyth makes no call when no major is asked', fetchImpl.calls.length, callsBefore);
    h.eq('pyth returns empty for non-majors', none.size, 0);
  }

  // ---- DexScreener lane units ---------------------------------------------------
  {
    t = T0;
    const fetchImpl = mockFetch([
      ['api.dexscreener.com/token-pairs', okJson([
        { chainId: 'solana', priceUsd: '1.0', priceChange: { h24: 1 }, liquidity: { usd: 100 }, baseToken: { symbol: 'BONK' } },
        { chainId: 'solana', priceUsd: '2.0', priceChange: { h24: 2 }, liquidity: { usd: 5_000 }, baseToken: { symbol: 'BONK' } },
        { chainId: 'ethereum', priceUsd: '9.9', priceChange: { h24: 9 }, liquidity: { usd: 999_999 }, baseToken: { symbol: 'BONK' } },
      ])],
      ['api.dexscreener.com/latest/dex/search', okJson({ pairs: [
        { chainId: 'solana', priceUsd: '7.7', priceChange: { h24: 3 }, liquidity: { usd: 10_000 }, baseToken: { symbol: 'OTHER', name: 'Other' } },
        { chainId: 'solana', priceUsd: '8.8', priceChange: { h24: 3 }, liquidity: { usd: 20_000 }, marketCap: 30_000, baseToken: { symbol: 'BONK', name: 'Bonk Token' } },
      ] })],
    ]);
    const lane = createDexScreenerLane({ fetchImpl, now });
    const byMint = await lane.priceMany([{ id: 'bonk-row', symbol: 'bonk', mint: MINT_BONK }]);
    h.eq('dexscreener picks the deepest solana pair', byMint.get('bonk-row').price, 2.0);
    const bySearch = await lane.priceMany([{ id: 'bonk-row', symbol: 'bonk', name: 'Bonk', marketCap: 3_000_000_000, mint: null }]);
    h.check('dexscreener search rejects symbol mismatch and namesakes alike', !bySearch.has('bonk-row'));
  }

  // ---- /api/health carries per-lane sources, old fields intact ------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    try {
      const health = await (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json();
      h.eq('health still ok', health.ok, true);
      h.eq('health still names the market kind', health.market, 'fixture');
      h.check('health still lists wallet providers', Array.isArray(health.providers));
      h.check('health still names the privy app id', typeof health.privyAppId === 'string');
      h.check('health sources include the fixture lane', Boolean(health.sources && health.sources.fixture && health.sources.fixture.on === true));
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
