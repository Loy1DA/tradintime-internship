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
  createRugCheckLane, resolveMint, rugBand, insiderFacts, insiderFlagLines,
  RUGCHECK_CACHE_MS, RUGCHECK_TOP_FLAGS,
} = require('../lib/safety/rugcheck');
const { createGoPlusLane, goplusSignal } = require('../lib/safety/goplus');
const { createSolSnifferLane, solsnifferScan } = require('../lib/safety/solsniffer');
const { buildApp, createServer, createSafetyLanes } = require('../server');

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

  // ---- the zero law (Audit50, S3 pattern): a 0 is unmeasured, not a fact --------
  {
    t = T0;
    const zeroFetch = async () => okJson({ score: 1200, score_normalised: 12, risks: [], lpLockedPct: 0 });
    const lane = laneWith(zeroFetch);
    const badge = await lane.badgeForMint(MINT_SOL);
    h.eq('a summary LP lock of 0 becomes no-data on the badge', badge.lpLockedPct, null);
    h.check('the badge itself still lands', badge.band === 'Good');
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

  // ==========================================================================
  // GoPlus — the second safety voice (2026-12-14). Same mint
  // discipline, different methodology: the signal attaches only
  // through a verified mint, rides its own row field (security,
  // beside RugCheck's risk), and its absence — lane down, no
  // report, key refused — never touches a trade.
  // ==========================================================================
  console.log('GoPlus safety lane');

  const GP_REPORTS = {
    [MINT_BONK]: {
      mintable: { authority: ['Creator111111111111111111111111111111111'], status: '1' },
      freezable: { authority: [], status: '0' },
      metadata_mutable: { metadata_upgrade_authority: [{ address: 'Creator111111111111111111111111111111111' }], status: '1' },
      non_transferable: '0',
      holder_count: '1015310',
      holders: [{ percent: '0.25' }, { percent: '0.10' }, { percent: '0.05' }],
    },
    [MINT_SOL]: {
      mintable: { authority: [], status: '0' },
      freezable: { authority: [], status: '0' },
      metadata_mutable: { metadata_upgrade_authority: [], status: '0' },
      non_transferable: '0',
      holder_count: '500000',
      holders: [{ percent: '0.03' }, { percent: '0.02' }],
    },
  };

  function gpFetch(reports, { refuseKeyed = false } = {}) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, opts });
      if (refuseKeyed && opts.headers && opts.headers.Authorization) return errRes(401);
      const mint = new URL(u).searchParams.get('contract_addresses');
      return okJson({ code: 1, message: 'OK', result: reports[mint] ? { [mint]: reports[mint] } : {} });
    };
    fetchImpl.calls = calls;
    return fetchImpl;
  }
  const gpLaneWith = (fetchImpl, extra = {}) =>
    createGoPlusLane({ fetchImpl, now, mintIndex: indexOf(INDEX), ...extra });

  // ---- extraction: GoPlus fields become the desk's vocabulary -----------------
  {
    const sig = goplusSignal(GP_REPORTS[MINT_BONK]);
    h.eq('mint authority live reads active', sig.mintAuthorityActive, true);
    h.eq('renounced freeze authority reads inactive', sig.freezeAuthorityActive, false);
    h.eq('mutable metadata reads mutable', sig.metadataMutable, true);
    h.eq('the token is transferable', sig.nonTransferable, false);
    h.eq('top holder percent is the largest fraction, as a percent', sig.topHolderPct, 25);
    h.eq('top-10 percent sums the book', sig.top10HolderPct, 40);
    h.eq('holder count carries through', sig.holderCount, 1_015_310);
    h.eq('the first flag is the mint authority, at danger', sig.flags[0].level, 'danger');
    h.check('the mint flag names the authority', /Mint authority/.test(sig.flags[0].name));
    h.check('the metadata flag rides too', sig.flags.some((f) => /Metadata/.test(f.name)));
    h.check('the concentration flag rides too', sig.flags.some((f) => /Top holder/.test(f.name)));
    h.eq('flags cap at three', sig.flags.length, 3);
    const clean = goplusSignal(GP_REPORTS[MINT_SOL]);
    h.eq('a renounced token earns no flags', clean.flags.length, 0);
    h.eq('a clean token still reports its top holder', clean.topHolderPct, 3);
    h.eq('no payload, no signal', goplusSignal(null), null);
    // The zero law (Audit50, S3 pattern): holder_count 0 is GoPlus's
    // unmeasured value — it must not ride the signal as "0 holders".
    const uncounted = goplusSignal({ ...GP_REPORTS[MINT_SOL], holder_count: '0' });
    h.eq('a holder_count of 0 becomes no-data', uncounted.holderCount, null);
    h.check('…while the rest of that signal still lands', uncounted.topHolderPct === 3);
    h.eq('a non-object payload, no signal', goplusSignal('nope'), null);
  }

  // ---- the signal itself, and the key situation --------------------------------
  {
    t = T0;
    const fetchImpl = gpFetch(GP_REPORTS);
    const lane = gpLaneWith(fetchImpl);
    const sig = await lane.signalForMint(MINT_BONK);
    h.eq('the signal names its source', sig.source, 'goplus');
    h.eq('a fresh signal is not stale', sig.stale, false);
    h.eq('the signal stamps when it was fetched', sig.fetchedAt, new Date(T0).toISOString());
    h.check('the keyless call sends no Authorization header', !(fetchImpl.calls[0].opts.headers || {}).Authorization);
    h.check('the call names the mint in the query', fetchImpl.calls[0].url.includes(`contract_addresses=${MINT_BONK}`));

    const keyed = gpFetch(GP_REPORTS);
    await gpLaneWith(keyed, { apiKey: 'dummy-goplus-key' }).signalForMint(MINT_SOL);
    h.eq('a configured key rides as a Bearer token', keyed.calls[0].opts.headers.Authorization, 'Bearer dummy-goplus-key');

    // A refused key must not blind the lane: one keyless retry.
    const refused = gpFetch(GP_REPORTS, { refuseKeyed: true });
    const rescued = await gpLaneWith(refused, { apiKey: 'stale-key' }).signalForMint(MINT_SOL);
    h.check('a refused key falls back to the keyless call', Boolean(rescued));
    h.eq('the rescue took exactly one retry', refused.calls.length, 2);
    h.check('the retry went out keyless', !(refused.calls[1].opts.headers || {}).Authorization);
  }

  // ---- absence and failure are both just absence --------------------------------
  {
    t = T0;
    const lane = gpLaneWith(gpFetch(GP_REPORTS));
    const none = await lane.signalForMint('NoReportMint111111111111111111111111111111');
    h.eq('a mint GoPlus has no data for gets no signal', none, null);
    h.eq('an answered absence still counts as the lane answering', lane.health().goplus.ok, true);

    const badCode = createGoPlusLane({
      fetchImpl: async () => okJson({ code: 2022, message: 'The main chain is not supported' }),
      now, mintIndex: indexOf(INDEX),
    });
    h.eq('a non-OK code is no signal', await badCode.signalForMint(MINT_SOL), null);
    h.eq('…and health records it as a failure', badCode.health().goplus.ok, false);

    const down = gpLaneWith(async () => { throw new Error('goplus down'); });
    h.eq('lane down with nothing cached → no signal', await down.signalForMint(MINT_SOL), null);
    h.eq('health keeps the GoPlus lane on', down.health().goplus.on, true);
    h.eq('health says the last GoPlus call failed', down.health().goplus.ok, false);
  }

  // ---- annotate: verified mints only, its own field, its own budget -------------
  {
    t = T0;
    const fetchImpl = gpFetch(GP_REPORTS);
    const lane = gpLaneWith(fetchImpl);
    const rows = [{ ...CG_SOL }, { ...JUP_BONK }, { ...UNKNOWN, security: { source: 'goplus', flags: [] } }];
    await lane.annotate(rows);
    h.check('the clean token still earns a signal', Boolean(rows[0].security));
    h.eq('the clean signal carries no flags', rows[0].security.flags.length, 0);
    h.eq('the flagged token wears its mint flag', rows[1].security.flags[0].level, 'danger');
    h.check('the unknown row carries no signal', !('security' in rows[2]));
    h.check('a stale signal from an earlier pass is removed, not left behind', rows[2].security === undefined);
    h.check('GoPlus was never asked about the namesake mint', fetchImpl.calls.every((c) => !c.url.includes(MINT_FAKE_BTC)));

    const cappedFetch = gpFetch(GP_REPORTS);
    const capped = gpLaneWith(cappedFetch, { maxLookups: 1 });
    const rows2 = [{ ...CG_SOL }, { ...JUP_BONK }];
    await capped.annotate(rows2);
    h.eq('the cap holds fresh GoPlus lookups per pass to the budget', cappedFetch.calls.length, 1);
    h.check('the row past the cap simply waits for a later pass', !('security' in rows2[1]));
  }

  // ---- over HTTP: signals ride /api/markets; health names both lanes -------------
  {
    t = T0;
    const fetchImpl = gpFetch(GP_REPORTS);
    const safety = createGoPlusLane({ fetchImpl, now, mintIndex: indexOf(INDEX) });
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null, safety });
    app.market.setCoin('solana', { symbol: 'sol', name: 'Solana', price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const markets = await (await fetch(base + '/api/markets')).json();
    const sol = markets.markets.find((m) => m.id === 'solana');
    h.check('the markets payload carries the GoPlus signal on the verified-mint row', Boolean(sol.security));
    h.eq('the payload signal names its source', sol.security && sol.security.source, 'goplus');
    const health = await (await fetch(base + '/api/health')).json();
    h.eq('health reports the GoPlus lane on', health.sources.goplus.on, true);
    h.eq('health reports the GoPlus lane healthy after serving', health.sources.goplus.ok, true);
    await new Promise((r) => server.close(r));
  }

  // ---- the composed lanes share ONE mint index -----------------------------------
  {
    t = T0;
    const jupTokens = [
      { id: MINT_SOL, symbol: 'SOL', name: 'Solana', usdPrice: 200, liquidity: 5_000_000, mcap: 100_000_000_000, stats24h: { priceChange: 3.5 } },
      { id: MINT_BONK, symbol: 'BONK', name: 'Bonk', usdPrice: 0.00005, liquidity: 900_000, mcap: 3_000_000_000, stats24h: { priceChange: -12 } },
    ];
    const rug = rugFetch(SUMMARIES);
    const gp = gpFetch(GP_REPORTS);
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
      const u = String(url);
      calls.push(u);
      if (u.includes('jup.ag/tokens/v2/')) return okJson(jupTokens);
      if (u.includes('rugcheck.xyz')) return rug(url, opts);
      if (u.includes('gopluslabs.io')) return gp(url, opts);
      throw new Error(`unmocked URL ${u}`);
    };
    const safety = createSafetyLanes({ now, fetchImpl });
    const rows = [{ ...CG_SOL }, { ...JUP_BONK }];
    await safety.annotate(rows);
    h.check('the composed pass badges the row (the RugCheck voice)', Boolean(rows[0].risk));
    h.check('the composed pass signals the same row (the GoPlus voice)', Boolean(rows[0].security));
    h.check('the bonk row carries both voices too', Boolean(rows[1].risk && rows[1].security));
    h.eq('both voices resolved against ONE shared index (one list round, not two)',
      calls.filter((u) => u.includes('jup.ag/tokens/v2/')).length, 4);
    const health = safety.health();
    h.check('the composed health names both lanes', Boolean(health.rugcheck && health.goplus));
  }

  // ---- the default build composes BOTH safety voices ------------------------------
  {
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    try {
      const health = await (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json();
      h.check('default health names the RugCheck lane', Boolean(health.sources.rugcheck && health.sources.rugcheck.on === true));
      h.check('default health names the GoPlus lane beside it', Boolean(health.sources.goplus && health.sources.goplus.on === true));
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // ---- SolSniffer: the env gate, and the unverified endpoint keeps it dark --------
  {
    t = T0;
    const noFetch = async () => { throw new Error('must not be called'); };
    const off = createSolSnifferLane({ apiKey: '', fetchImpl: noFetch, now });
    h.eq('no key → not configured', off.configured(), false);
    h.eq('no key → health off', off.health().solsniffer.on, false);
    h.eq('no key → scan null, no call made', await off.scanForMint(MINT_SOL), null);

    const armed = createSolSnifferLane({ apiKey: 'TESTKEY', fetchImpl: noFetch, now });
    h.eq('key → configured', armed.configured(), true);
    h.eq('the endpoint is NOT verified — the lane says so', armed.endpointVerified(), false);
    h.eq('health carries the unverified flag', armed.health().solsniffer.endpointVerified, false);
    h.eq('an armed-but-unverified lane makes NO call (the throwing fetch stands)', await armed.scanForMint(MINT_SOL), null);
    h.eq('…and spends no budget not calling', armed.health().solsniffer.callsUsed, 0);
    h.eq('health carries the free-plan budget', armed.health().solsniffer.callsBudget, 100);
  }

  // ---- SolSniffer: the parser (provisional spellings, defensive) -------------------
  {
    const scan = solsnifferScan({
      snifscore: 87,
      risks: [{ name: 'LP not locked', level: 'warn' }, 'Mutable metadata'],
      topHolders: [
        { address: 'Wa11et1111111111111111111111111111111111111', percentage: 12.5 },
        { wallet: 'Wa11et2222222222222222222222222222222222222' },
      ],
      deployer: 'Dep10yer111111111111111111111111111111111',
    }, MINT_SOL, () => T0);
    h.eq('the Snifscore parses', scan.snifscore, 87);
    h.eq('object flags keep name + level', scan.flags[0].name, 'LP not locked');
    h.eq('a string flag parses with a null level', scan.flags[1].level, null);
    h.eq('holder percentages parse', scan.topHolders[0].pct, 12.5);
    h.eq('an uncarried holder pct stays null — never derived', scan.topHolders[1].pct, null);
    h.eq('the deployer parses', scan.deployer, 'Dep10yer111111111111111111111111111111111');
    h.eq('no score → no scan (an absence, not a zero)', solsnifferScan({ risks: [] }, MINT_SOL, () => T0), null);
    h.eq('an out-of-range score is not a scan either', solsnifferScan({ snifscore: 140 }, MINT_SOL, () => T0), null);
    const alt = solsnifferScan({ data: { snifScore: 42, risk_indicators: [{ title: 'Thin liquidity', severity: 'high' }] } }, MINT_SOL, () => T0);
    h.eq('the envelope + alternate spellings parse too', alt.snifscore, 42);
    h.eq('…with their flags', alt.flags[0].name, 'Thin liquidity');
  }

  // ---- SolSniffer through the verified-endpoint seam: cache + budget discipline ----
  {
    t = T0;
    let calls = 0; const seen = [];
    const lane = createSolSnifferLane({
      apiKey: 'TESTKEY', now, auditUrl: 'https://solsniffer.test/v1/token/audit/{mint}',
      fetchImpl: async (url, opts) => {
        calls++; seen.push({ url, key: opts.headers['X-API-KEY'] });
        return { ok: true, json: async () => ({ snifscore: 73, risks: [] }) };
      },
    });
    const first = await lane.scanForMint(MINT_SOL);
    h.eq('through the seam, the scan parses', first.snifscore, 73);
    h.eq('the mint rides the URL template', seen[0].url, `https://solsniffer.test/v1/token/audit/${MINT_SOL}`);
    h.eq('the key rides the X-API-KEY header', seen[0].key, 'TESTKEY');
    await lane.scanForMint(MINT_SOL);
    h.eq('the read is cached for days — one call', calls, 1);
    advance(73 * 3_600_000);
    await lane.scanForMint(MINT_SOL);
    h.eq('past the 3-day cache the lane refetches', calls, 2);
    h.eq('health counts the calls against the budget', lane.health().solsniffer.callsUsed, 2);

    let bcalls = 0;
    const capped = createSolSnifferLane({
      apiKey: 'K', now, auditUrl: 'https://solsniffer.test/{mint}', callBudget: 2,
      fetchImpl: async () => { bcalls++; return { ok: true, json: async () => ({ snifscore: 50 }) }; },
    });
    await capped.scanForMint(MINT_SOL);
    await capped.scanForMint(MINT_BONK);
    h.eq('at the monthly cap the lane stops spending', await capped.scanForMint(MINT_WBTC), null);
    h.eq('…the cap is a hard stop, not a slowdown', bcalls, 2);
    h.eq('health shows the spent budget', capped.health().solsniffer.callsUsed, 2);
  }

  // ---- SolSniffer: failure honesty through the seam --------------------------------
  {
    t = T0;
    let down = false;
    const lane = createSolSnifferLane({
      apiKey: 'K', now, auditUrl: 'https://solsniffer.test/{mint}',
      fetchImpl: async () => {
        if (down) throw new Error('solsniffer unreachable');
        return { ok: true, json: async () => ({ snifscore: 66 }) };
      },
    });
    await lane.scanForMint(MINT_SOL);
    advance(73 * 3_600_000);
    down = true;
    const stale = await lane.scanForMint(MINT_SOL);
    h.eq('an outage past the TTL serves the last good scan', stale.snifscore, 66);
    h.eq('…marked stale', stale.stale, true);
    const cold = createSolSnifferLane({
      apiKey: 'K', now, auditUrl: 'https://solsniffer.test/{mint}',
      fetchImpl: async () => { throw new Error('down'); },
    });
    h.eq('a cold failure is an honest null', await cold.scanForMint(MINT_SOL), null);
    h.eq('health records the failure', cold.health().solsniffer.ok, false);
  }

  // ---- SolSniffer in the composed safety lanes + on the health surface -------------
  {
    t = T0;
    const safety = createSafetyLanes({ now, fetchImpl: async () => { throw new Error('must not be called'); } });
    h.check('the composed health names the sniffer lane', Boolean(safety.health().solsniffer));
    h.eq('…off without its key', safety.health().solsniffer.on, false);
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    try {
      const health = await (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json();
      h.check('/api/health names the sniffer lane', Boolean(health.sources.solsniffer));
      h.eq('…with its endpoint honestly unverified', health.sources.solsniffer.endpointVerified, false);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // ==========================================================================
  // Insider networks (Eric, 2026-12-15): the FULL report's linked-wallet
  // clusters, surfaced on the trade ticket before confirm. The summary
  // carries none of this; the full report is heavy, so it is fetched
  // only when a ticket opens for one token and cached hard. Wording
  // law: trade/transfer networks, never "bundlers" — a large transfer
  // network can be an airdrop, and the flag says so.
  // ==========================================================================
  console.log('RugCheck insider networks');

  // JUP-shaped: 10 networks on a 1e15-raw supply, the biggest a
  // 3,888-wallet transfer network (the airdrop shape).
  const FULL_JUP = {
    token: { supply: '1000000000000000', decimals: 6 },
    graphInsidersDetected: 4008,
    insiderNetworks: [
      { id: 'airdrop-net', size: 3888, type: 'transfer', currentHolding: 50000000000000 },
      { id: 't1', size: 30, type: 'trade', currentHolding: 4000000000000 },
      { id: 't2', size: 25, type: 'trade', currentHolding: 3000000000000 },
      { id: 't3', size: 20, type: 'trade', currentHolding: 2500000000000 },
      { id: 't4', size: 15, type: 'trade', currentHolding: 2000000000000 },
      { id: 'x1', size: 12, type: 'transfer', currentHolding: 1500000000000 },
      { id: 'x2', size: 8, type: 'transfer', currentHolding: 900000000000 },
      { id: 'x3', size: 5, type: 'transfer', currentHolding: 500000000000 },
      { id: 'x4', size: 3, type: 'transfer', currentHolding: 300000000000 },
      { id: 'x5', size: 2, type: 'transfer', currentHolding: 200000000000 },
    ],
  };
  const FULL_CLEAN = { token: { supply: '1000000', decimals: 6 }, graphInsidersDetected: 0, insiderNetworks: [] };
  const GRAPH_JUP = [
    { net_id: 'g1', network_type: 'transfer', nodes: [{ id: 'w1', participant: true, holdings: 0 }] },
    { net_id: 'g2', network_type: 'trade', nodes: [{ id: 'w2', participant: true, holdings: 0 }] },
  ];

  function insiderFetch(reports, graphs = {}, { down = false } = {}) {
    const calls = [];
    const fetchImpl = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, opts });
      if (down) throw new Error('rugcheck down');
      let m = u.match(/\/v1\/tokens\/([^/]+)\/insiders\/graph/);
      if (m) return graphs[m[1]] ? okJson(graphs[m[1]]) : errRes(404);
      m = u.match(/\/v1\/tokens\/([^/]+)\/report$/);
      if (m && reports[m[1]]) return okJson(reports[m[1]]);
      return errRes(400); // the full report answers 400 "not found" for an unknown mint
    };
    fetchImpl.calls = calls;
    return fetchImpl;
  }

  // ---- the facts: counts on the real payload shape, NO percentage -------------
  // Audit50 (2026-12-15): currentHolding is not a share of supply —
  // the still-held percentage this section used to assert (6.49% on
  // the JUP shape below) was arithmetic on a field that does not
  // mean what it was divided by. The percentage is dead; the
  // counts are what the facts carry now.
  {
    const facts = insiderFacts(FULL_JUP);
    h.eq('insider facts count the networks', facts.networks, 10);
    h.eq('insider facts count the linked wallets', facts.wallets, 4008);
    h.eq('no still-held percentage is computed (Audit50)', facts.stillHeldPct, null);
    h.eq('trade networks are counted as trade', facts.types.trade, 4);
    h.eq('transfer networks are counted as transfer', facts.types.transfer, 6);
    h.eq('the largest transfer network is named by size', facts.largestTransferWallets, 3888);
    h.eq('a clean report has no insider facts', insiderFacts(FULL_CLEAN), null);
    h.eq('a missing report has no insider facts', insiderFacts(null), null);
    h.eq('a report without the field has no insider facts', insiderFacts({ token: {} }), null);
    const noSupply = insiderFacts({ insiderNetworks: [{ size: 9, type: 'trade', currentHolding: 5 }] });
    h.eq('no supply → no invented percentage', noSupply.stillHeldPct, null);
    h.eq('…but the network still counts', noSupply.networks, 1);
  }

  // ---- the WIF shape (Audit50's blocker): holdings beyond the supply -----------
  {
    // RugCheck's real WIF report shape: one transfer network whose
    // currentHolding is 4.119× the token's whole supply. The old
    // arithmetic printed "still hold 411.9% of supply" on the
    // sibling app. Here it must print counts and no percentage.
    const FULL_WIF = {
      token: { supply: '1000000000', decimals: 6 },
      graphInsidersDetected: 512,
      insiderNetworks: [
        { id: 'wif-net', size: 512, type: 'transfer', currentHolding: 4119000000 },
      ],
    };
    const facts = insiderFacts(FULL_WIF);
    h.eq('WIF shape: the network still counts', facts.networks, 1);
    h.eq('WIF shape: the wallets still count', facts.wallets, 512);
    h.eq('WIF shape: holdings past the supply yield NO percentage', facts.stillHeldPct, null);
    const lines = insiderFlagLines(facts);
    h.check('WIF shape: the headline uses the detected form',
      lines[0].includes('1 insider network') && lines[0].includes('detected on this token'));
    h.check('WIF shape: no line states a share of supply',
      lines.every((l) => !l.includes('of supply') && !/still hold/i.test(l)));
  }

  // ---- the flag lines: numbered, advisory, never "bundlers" --------------------
  {
    const lines = insiderFlagLines(insiderFacts(FULL_JUP));
    h.check('the headline names the networks in the detected form',
      lines[0].includes('10 insider networks') && lines[0].includes('detected on this token'));
    h.check('the headline counts the linked wallets', lines[0].includes('4,008 linked wallets'));
    h.check('no line states a share of supply',
      lines.every((l) => !l.includes('of supply') && !/still hold/i.test(l)));
    h.check('the type gloss defines both kinds',
      lines.some((l) => l.includes('traded this token together') && l.includes('funded from the same source')));
    h.check('a giant transfer network carries the airdrop caveat',
      lines.some((l) => l.includes('3,888 wallets') && l.includes('airdrop')));
    h.check('no line ever says bundler', lines.every((l) => !/bundler/i.test(l)));
    h.eq('no facts → no lines', insiderFlagLines(null).length, 0);
    const small = insiderFlagLines({ networks: 1, wallets: 48, stillHeldPct: null, types: { transfer: 1 }, largestTransferWallets: 48 });
    h.check('a small network reads plainly, no airdrop caveat',
      small[0].includes('1 insider network') && small[0].includes('detected on this token') && !small.some((l) => l.includes('airdrop')));
  }

  // ---- the lane: ticket-open fetch, graph corroboration, hard cache ------------
  {
    t = T0;
    const fetchImpl = insiderFetch({ [MINT_SOL]: FULL_JUP }, { [MINT_SOL]: GRAPH_JUP });
    const lane = laneWith(fetchImpl);
    const facts = await lane.insidersForMint(MINT_SOL);
    h.eq('the lane returns the insider facts', facts.networks, 10);
    h.eq('fresh facts are not stale', facts.stale, false);
    h.eq('a flagged token reads report + graph (two calls)', fetchImpl.calls.length, 2);
    h.check('the graph call hit the insiders graph endpoint', fetchImpl.calls[1].url.includes('/insiders/graph'));
    await lane.insidersForMint(MINT_SOL);
    h.eq('a second ticket inside the TTL makes no new calls', fetchImpl.calls.length, 2);
  }
  {
    t = T0;
    const fetchImpl = insiderFetch({ [MINT_SOL]: FULL_CLEAN });
    const lane = laneWith(fetchImpl);
    h.eq('a clean token returns no facts', await lane.insidersForMint(MINT_SOL), null);
    h.eq('…and the graph is never asked about a clean token', fetchImpl.calls.length, 1);
    h.eq('an unknown mint is an absence, not an outage', await lane.insidersForMint('NoReportMint111111111111111111111111111111'), null);
    h.eq('the 400 absence still counts as the lane answering', lane.health().rugcheck.ok, true);
  }
  {
    t = T0;
    let down = false;
    const inner = insiderFetch({ [MINT_SOL]: FULL_JUP });
    const fetchImpl = async (url, opts) => { if (down) throw new Error('rugcheck down'); return inner(url, opts); };
    const lane = laneWith(fetchImpl);
    const first = await lane.insidersForMint(MINT_SOL);
    h.check('facts land while the lane is up', Boolean(first));
    advance(RUGCHECK_CACHE_MS + 1);
    down = true;
    const stale = await lane.insidersForMint(MINT_SOL);
    h.check('past the TTL with the lane down, last good facts serve', Boolean(stale));
    h.eq('…marked stale, never fresh', stale.stale, true);
    h.check('…and the flag lines say so', insiderFlagLines(stale).some((l) => l.includes('stale')));
    const cold = laneWith(insiderFetch({}, {}, { down: true }));
    h.eq('lane down cold → no facts, no throw', await cold.insidersForMint(MINT_SOL), null);
  }
  {
    t = T0;
    const fetchImpl = insiderFetch({ [MINT_SOL]: FULL_JUP });
    const lane = laneWith(fetchImpl);
    const byRow = await lane.insidersForRow({ ...CG_SOL });
    h.eq('a CoinGecko row resolves through the identity gate to insider facts', byRow && byRow.networks, 10);
    const callsBefore = fetchImpl.calls.length;
    h.eq('an unknown row earns no insider read', await lane.insidersForRow({ ...UNKNOWN }), null);
    h.eq('…and RugCheck was never asked about it', fetchImpl.calls.length, callsBefore);
  }

  // ---- over HTTP: insider lines ride the trade preview --------------------------
  {
    t = T0;
    const wallet = makeWallet();
    const fetchImpl = insiderFetch({ [MINT_SOL]: FULL_JUP }, { [MINT_SOL]: GRAPH_JUP });
    const safety = createRugCheckLane({ fetchImpl, now, mintIndex: indexOf(INDEX) });
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null, safety });
    app.market.setCoin('solana', { symbol: 'sol', name: 'Solana', price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };
    const ch = await post('/api/auth/challenge', { address: wallet.address });
    const ver = await post('/api/auth/verify', { address: wallet.address, message: ch.body.message, signature: wallet.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];

    const atOpen = await post('/api/trade/preview', { coinId: 'solana', sizeUsd: 0 }, cookie);
    h.eq('preview at ticket open answers 200', atOpen.res.status, 200);
    h.check('insider lines ride the preview before any size is typed',
      Array.isArray(atOpen.body.insiderFlags) && atOpen.body.insiderFlags.some((l) => l.includes('10 insider networks') && l.includes('detected on this token')));
    h.check('no insider line states a share of supply (Audit50)',
      atOpen.body.insiderFlags.every((l) => !l.includes('of supply')));
    const sized = await post('/api/trade/preview', { coinId: 'solana', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1 }, cookie);
    h.check('insider lines ride the sized preview too',
      sized.body.insiderFlags.some((l) => l.includes('10 insider networks')));
    h.check('the habit findings are untouched by the insider lines', Array.isArray(sized.body.findings));
    await new Promise((r) => server.close(r));
  }
  {
    // The lane down: preview still answers, insider lines simply absent.
    t = T0;
    const wallet = makeWallet();
    const safety = createRugCheckLane({ fetchImpl: insiderFetch({}, {}, { down: true }), now, mintIndex: indexOf(INDEX) });
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null, safety });
    app.market.setCoin('solana', { symbol: 'sol', name: 'Solana', price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };
    const ch = await post('/api/auth/challenge', { address: wallet.address });
    const ver = await post('/api/auth/verify', { address: wallet.address, message: ch.body.message, signature: wallet.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const preview = await post('/api/trade/preview', { coinId: 'solana', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1 }, cookie);
    h.eq('with RugCheck down the preview still answers 200', preview.res.status, 200);
    h.eq('…with no insider lines invented', preview.body.insiderFlags.length, 0);
    await new Promise((r) => server.close(r));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
