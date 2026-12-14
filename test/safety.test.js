'use strict';
/**
 * RugCheck safety lane (Workstream B, step 3; spec B3 + B7): the
 * by-mint risk lookup, the band mapping on RugCheck's own
 * score_normalised, the hard cache and its stale honesty, and —
 * above all — mint resolution: a badge is earned through a verified
 * mint or not at all. The namesake regression lives here: a fake
 * "Bitcoin" on Solana must never wear the real Bitcoin's badge, and
 * must never even be asked about. All against mocked RugCheck
 * responses, in the Privy suite's style. No live network, no live
 * key, ever.
 */
const { createHarness } = require('./harness');
const { makeWallet, waveSpark } = require('./util');
const {
  createRugCheckLane, resolveMint, rugBand,
  RUGCHECK_CACHE_MS, RUGCHECK_TOP_FLAGS,
} = require('../lib/safety/rugcheck');
const { buildApp, createServer } = require('../server');

const T0 = 1_800_000_000_000;
let t = T0;
const now = () => t;
const advance = (ms) => { t += ms; };

const MINT_SOL = 'So11111111111111111111111111111111111111112';
const MINT_BONK = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const MINT_WBTC = '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh'; // a wrapped-Bitcoin-shaped mint
const MINT_FAKE_BTC = 'FakeBtcMint11111111111111111111111111111111'; // the namesake

const INDEX = [
  { mint: MINT_SOL, symbol: 'sol', name: 'Solana', marketCap: 100_000_000_000 },
  { mint: MINT_WBTC, symbol: 'btc', name: 'Bitcoin', marketCap: 940_000_000_000 },
  { mint: MINT_FAKE_BTC, symbol: 'btc', name: 'Bitcoin', marketCap: 12_000 },
  { mint: MINT_BONK, symbol: 'bonk', name: 'Bonk', marketCap: 3_000_000_000 },
];
const indexOf = (tokens) => async () => tokens;

const CG_SOL = { id: 'solana', symbol: 'sol', name: 'Solana', market_cap: 100_000_000_000, current_price: 190, source: 'coingecko' };
const CG_BTC = { id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', market_cap: 960_000_000_000, current_price: 90_000, source: 'coingecko' };
const JUP_BONK = { id: MINT_BONK, symbol: 'bonk', name: 'Bonk', current_price: 0.00005, source: 'jupiter' };
const UNKNOWN = { id: 'madeup-token', symbol: 'mdp', name: 'Madeup', market_cap: 50_000_000, current_price: 5, source: 'coingecko' };

const SUMMARIES = {
  [MINT_SOL]: { score: 1200, score_normalised: 12, risks: [], lpLockedPct: 98.5 },
  [MINT_WBTC]: {
    score: 5100, score_normalised: 82, lpLockedPct: 12.5,
    risks: [
      { name: 'High holder concentration', level: 'danger', description: 'Top holders control most of the supply', score: 900 },
      { name: 'Freeze authority still active', level: 'danger', description: 'The creator can freeze wallets', score: 800 },
      { name: 'Mint authority still active', level: 'warn', description: 'The creator can mint new supply', score: 700 },
      { name: 'Low LP lock', level: 'warn', description: 'Very little liquidity is locked', score: 600 },
      { name: 'Recently created', level: 'warn', description: 'The token is new', score: 500 },
    ],
  },
  [MINT_BONK]: { score: 3300, score_normalised: 50, risks: [{ name: 'Mint authority still active', level: 'warn', description: 'The creator can mint new supply', score: 700 }], lpLockedPct: 40 },
};

// ---- mock plumbing ------------------------------------------------------------
const okJson = (body) => ({ ok: true, status: 200, json: async () => body });
const errRes = (status) => ({ ok: false, status, json: async () => ({}) });

function rugFetch(summaries, { down = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, opts });
    if (down) throw new Error('rugcheck down');
    const m = u.match(/\/v1\/tokens\/([^/]+)\/report\/summary/);
    if (m && summaries[m[1]]) return okJson(summaries[m[1]]);
    return errRes(404);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const laneWith = (fetchImpl, extra = {}) =>
  createRugCheckLane({ fetchImpl, now, mintIndex: indexOf(INDEX), ...extra });

async function run() {
  const h = createHarness('safety');
  console.log('RugCheck safety lane');

  // ---- the band mapping, on RugCheck's own normalised score -------------------
  h.eq('band: 0 reads Good', rugBand(0), 'Good');
  h.eq('band: 30 still reads Good', rugBand(30), 'Good');
  h.eq('band: 31 reads Caution', rugBand(31), 'Caution');
  h.eq('band: 65 still reads Caution', rugBand(65), 'Caution');
  h.eq('band: 66 reads Danger', rugBand(66), 'Danger');
  h.eq('band: 100 reads Danger', rugBand(100), 'Danger');
  h.eq('band: no score, no band', rugBand(null), null);

  // ---- mint resolution: earned or withheld, never guessed ---------------------
  h.eq('a Jupiter row resolves to its own mint', resolveMint(JUP_BONK, INDEX), MINT_BONK);
  h.eq('a CoinGecko row resolves through the identity gate', resolveMint(CG_SOL, INDEX), MINT_SOL);
  h.eq('the wrapped mint wins over the namesake for Bitcoin', resolveMint(CG_BTC, INDEX), MINT_WBTC);
  h.eq('a namesake alone earns NO badge', resolveMint(CG_BTC, INDEX.filter((x) => x.mint !== MINT_WBTC)), null);
  h.eq('two gated candidates are ambiguity, not proof', resolveMint(CG_BTC, [
    { mint: MINT_WBTC, symbol: 'btc', name: 'Bitcoin', marketCap: 940_000_000_000 },
    { mint: 'AnotherBtcMint1111111111111111111111111111', symbol: 'btc', name: 'Bitcoin', marketCap: 900_000_000_000 },
  ]), null);
  h.eq('an unknown token resolves to nothing', resolveMint(UNKNOWN, INDEX), null);
  h.eq('an empty index resolves to nothing', resolveMint(CG_SOL, []), null);

  // ---- the badge itself --------------------------------------------------------
  {
    t = T0;
    const fetchImpl = rugFetch(SUMMARIES);
    const lane = laneWith(fetchImpl);
    const badge = await lane.badgeForMint(MINT_WBTC);
    h.eq('badge carries the normalised score', badge.score, 82);
    h.eq('badge carries the band', badge.band, 'Danger');
    h.eq('badge flags are capped at the top three', badge.flags.length, RUGCHECK_TOP_FLAGS);
    h.eq('badge flags keep RugCheck order', badge.flags[0].name, 'High holder concentration');
    h.eq('badge flags keep their levels', badge.flags[1].level, 'danger');
    h.eq('badge carries the LP lock figure', badge.lpLockedPct, 12.5);
    h.eq('badge names its source', badge.source, 'rugcheck');
    h.eq('badge stamps when it was fetched', badge.fetchedAt, new Date(T0).toISOString());
    h.eq('a fresh badge is not stale', badge.stale, false);
  }

  // ---- the key: sent when configured, absent keyless ----------------------------
  {
    const keyed = rugFetch(SUMMARIES);
    await laneWith(keyed, { apiKey: 'dummy-rugcheck-key' }).badgeForMint(MINT_SOL);
    h.eq('a configured key rides the X-API-KEY header', keyed.calls[0].opts.headers['X-API-KEY'], 'dummy-rugcheck-key');
    const keyless = rugFetch(SUMMARIES);
    await laneWith(keyless).badgeForMint(MINT_SOL);
    h.check('keyless calls send no API key header', !('X-API-KEY' in (keyless.calls[0].opts.headers || {})));
  }

  // ---- the hard cache, and stale honesty past it --------------------------------
  {
    t = T0;
    let down = false;
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (down) throw new Error('rugcheck down');
      return okJson(SUMMARIES[MINT_SOL]);
    };
    const lane = laneWith(fetchImpl);
    await lane.badgeForMint(MINT_SOL);
    const again = await lane.badgeForMint(MINT_SOL);
    h.eq('a second read inside the TTL makes no new call', calls.length, 1);
    h.eq('the cached badge is the same read', again.fetchedAt, new Date(T0).toISOString());

    advance(RUGCHECK_CACHE_MS + 1);
    down = true;
    const stale = await lane.badgeForMint(MINT_SOL);
    h.check('past the TTL with the lane down, the last good badge still serves', Boolean(stale));
    h.eq('…and it is marked stale, never fresh', stale.stale, true);
    h.eq('…with its original fetch time', stale.fetchedAt, new Date(T0).toISOString());
    h.eq('health records the failure honestly', lane.health().rugcheck.ok, false);

    down = false;
    const fresh = await lane.badgeForMint(MINT_SOL);
    h.eq('when the lane recovers, the badge refreshes', fresh.stale, false);
    h.eq('…with the new fetch time', fresh.fetchedAt, new Date(T0 + RUGCHECK_CACHE_MS + 1).toISOString());
  }

  // ---- a 404 is an absence, not an outage ---------------------------------------
  {
    t = T0;
    const fetchImpl = rugFetch(SUMMARIES);
    const lane = laneWith(fetchImpl);
    const badge = await lane.badgeForMint('NoReportMint111111111111111111111111111111');
    h.eq('a mint with no report gets no badge', badge, null);
    h.eq('a 404 still counts as the lane answering', lane.health().rugcheck.ok, true);
    await lane.badgeForMint('NoReportMint111111111111111111111111111111');
    h.eq('the absence is cached too (no re-asking inside the TTL)', fetchImpl.calls.length, 1);
  }

  // ---- the lane down cold: no badges, no breakage --------------------------------
  {
    t = T0;
    const lane = laneWith(rugFetch(SUMMARIES, { down: true }));
    const badge = await lane.badgeForMint(MINT_SOL);
    h.eq('lane down with nothing cached → no badge', badge, null);
    const health = lane.health().rugcheck;
    h.eq('health keeps the lane on (it is keyless-public)', health.on, true);
    h.eq('health says the last call failed', health.ok, false);
    h.check('health keeps the error', typeof health.lastError === 'string' && health.lastError.length > 0);
    const rows = [{ ...CG_SOL }, { ...JUP_BONK }];
    await lane.annotate(rows);
    h.check('annotate during an outage attaches nothing and throws nothing', rows.every((r) => !('risk' in r)));
  }

  // ---- annotate: badges land only where a mint was verified ----------------------
  {
    t = T0;
    const fetchImpl = rugFetch(SUMMARIES);
    const lane = laneWith(fetchImpl);
    const rows = [{ ...CG_SOL }, { ...CG_BTC }, { ...JUP_BONK }, { ...UNKNOWN, risk: { band: 'Good' } }];
    await lane.annotate(rows);
    h.eq('the CoinGecko Solana row is badged', rows[0].risk && rows[0].risk.band, 'Good');
    h.eq('the Bitcoin row wears the WRAPPED mint report', rows[1].risk && rows[1].risk.mint, MINT_WBTC);
    h.eq('the Bitcoin badge band is the wrapped report band', rows[1].risk && rows[1].risk.band, 'Danger');
    h.eq('the Jupiter row is badged by its own mint', rows[2].risk && rows[2].risk.band, 'Caution');
    h.check('the unknown row carries no badge', !('risk' in rows[3]));
    h.check('a stale badge from an earlier pass is removed, not left behind', rows[3].risk === undefined);
    h.check('RugCheck was never asked about the namesake mint', fetchImpl.calls.every((c) => !c.url.includes(MINT_FAKE_BTC)));
    h.eq('exactly the three verified mints were looked up', fetchImpl.calls.length, 3);
  }

  // ---- the per-pass lookup cap ----------------------------------------------------
  {
    t = T0;
    const fetchImpl = rugFetch(SUMMARIES);
    const lane = laneWith(fetchImpl, { maxLookups: 1 });
    const rows = [{ ...CG_SOL }, { ...JUP_BONK }];
    await lane.annotate(rows);
    h.eq('the cap holds fresh lookups per pass to the budget', fetchImpl.calls.length, 1);
    h.check('the row past the cap simply waits for a later pass', !('risk' in rows[1]));
  }

  // ---- over HTTP: badges ride /api/markets; health names the lane -----------------
  {
    t = T0;
    const wallet = makeWallet();
    const fetchImpl = rugFetch(SUMMARIES);
    const safety = createRugCheckLane({ fetchImpl, now, mintIndex: indexOf(INDEX) });
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null, safety });
    app.market.setCoin('solana', { symbol: 'sol', name: 'Solana', price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;

    const markets = await (await fetch(base + '/api/markets')).json();
    const sol = markets.markets.find((m) => m.id === 'solana');
    h.eq('the markets payload badges the verified-mint row', sol.risk && sol.risk.band, 'Good');
    h.eq('the payload badge names its source', sol.risk && sol.risk.source, 'rugcheck');

    const health = await (await fetch(base + '/api/health')).json();
    h.eq('health reports the RugCheck lane on', health.sources.rugcheck.on, true);
    h.eq('health reports the RugCheck lane healthy after serving', health.sources.rugcheck.ok, true);
    await new Promise((r) => server.close(r));
  }

  // ---- over HTTP: the lane down — badge absent, the trade still executes ---------
  {
    t = T0;
    const wallet = makeWallet();
    const safety = createRugCheckLane({ fetchImpl: rugFetch(SUMMARIES, { down: true }), now, mintIndex: indexOf(INDEX) });
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null, safety });
    app.market.setCoin('solana', { symbol: 'sol', name: 'Solana', price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };

    const markets = await (await fetch(base + '/api/markets')).json();
    const sol = markets.markets.find((m) => m.id === 'solana');
    h.check('with RugCheck down the row serves badgeless', Boolean(sol) && !('risk' in sol));

    const ch = await post('/api/auth/challenge', { address: wallet.address });
    const ver = await post('/api/auth/verify', { address: wallet.address, message: ch.body.message, signature: wallet.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const opened = await post('/api/trade/open', { coinId: 'solana', sizeUsd: 50, targetPct: 0.2, stopPct: 0.1 }, cookie);
    h.eq('the trade still executes with the safety lane down (status)', opened.res.status, 200);
    h.check('the trade record exists — the badge was never a gate', Boolean(opened.body.record && opened.body.record.id));
    await new Promise((r) => server.close(r));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
