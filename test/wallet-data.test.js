'use strict';
/**
 * Wallet data lane (Workstream B, step 2): the RPC failover chain,
 * Helius DAS holdings with the token-account degradation, the
 * 30-day / 300-signature lookback cap, per-lane health honesty, and
 * the proof gate on /api/wallet/overview — all against mocked RPC
 * responses. No live network, no real key anywhere (the "keys" here
 * are dummy strings proving the endpoints are built from config).
 */
const { createHarness } = require('./harness');
const { makeWallet } = require('./util');
const { createRpcClient } = require('../lib/wallet/rpc');
const { createWalletData, MAX_SIGNATURES } = require('../lib/wallet/helius');
const { buildApp, createServer } = require('../server');

const T0 = 1_800_000_000_000; // fixed clock for every wallet-data test
const T0S = T0 / 1000;
const now = () => T0;
const DAY_S = 24 * 60 * 60;

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const BONK_MINT = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const ZERO_MINT = 'So11111111111111111111111111111111111111112';

// ---- fixtures ---------------------------------------------------------------
const DAS_FIXTURE = {
  total: 3, limit: 100, page: 1,
  items: [
    { id: USDC_MINT, interface: 'FungibleToken', content: { metadata: { name: 'USD Coin', symbol: 'USDC' } }, token_info: { balance: 150250000, decimals: 6, symbol: 'USDC' } },
    { id: ZERO_MINT, interface: 'FungibleToken', content: { metadata: { name: 'Zero Token', symbol: 'ZERO' } }, token_info: { balance: 0, decimals: 9, symbol: 'ZERO' } },
    { id: 'NFTmint1111111111111111111111111111111111', interface: 'V1_NFT', content: { metadata: { name: 'An NFT', symbol: 'NFT' } } },
  ],
};

const TOKEN_ACCOUNTS_FIXTURE = {
  context: { slot: 1 },
  value: [
    { pubkey: 'acct1', account: { data: { parsed: { info: { mint: BONK_MINT, tokenAmount: { amount: '12345000', decimals: 5, uiAmount: 123.45 } } } } } },
    { pubkey: 'acct2', account: { data: { parsed: { info: { mint: ZERO_MINT, tokenAmount: { amount: '0', decimals: 9, uiAmount: 0 } } } } } },
  ],
};

const sig = (id, ageSec, err = null) => ({ signature: `sig${id}`, slot: 1000 + id, blockTime: T0S - ageSec, err, memo: null });

/** A lane handler with the standard good answers; overrides per method. */
function goodLane(overrides = {}) {
  return async (method, params) => {
    if (overrides[method]) return overrides[method](params);
    if (method === 'getBalance') return { context: { slot: 1 }, value: 2_500_000_000 };
    if (method === 'getAssetsByOwner') return DAS_FIXTURE;
    if (method === 'getTokenAccountsByOwner') return TOKEN_ACCOUNTS_FIXTURE;
    if (method === 'getSignaturesForAddress') return [];
    throw new Error(`unexpected method ${method}`);
  };
}

const downLane = async () => ({ __httpError: 500 });

/** A fetch that plays Solana RPC endpoints. Records every call, per lane. */
function mockRpcFetch(lanes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    const lane = u.includes('helius-rpc.com') ? 'helius'
      : u.includes('quicknode.example') ? 'quicknode'
      : u.includes('alchemy.com') ? 'alchemy' : 'solana-public';
    let body = {};
    try { body = JSON.parse(opts.body || '{}'); } catch { /* recorded below */ }
    calls.push({ lane, method: body.method, params: body.params, url: u });
    const handler = lanes[lane];
    if (!handler) return { ok: false, status: 404, json: async () => ({}) };
    const out = await handler(body.method, body.params);
    if (out && out.__httpError) return { ok: false, status: out.__httpError, json: async () => ({}) };
    if (out && out.__rpcError) return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: out.__rpcError } }) };
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: out }) };
  };
  return { fetchImpl, calls };
}

const ALL_KEYS = { heliusApiKey: 'dummy-helius-key', quicknodeUrl: 'https://quicknode.example/rpc', alchemyApiKey: 'dummy-alchemy-key' };

async function run() {
  const h = createHarness('wallet-data');
  const wallet = makeWallet();

  // ---- RPC failover order -----------------------------------------------------
  {
    const { fetchImpl, calls } = mockRpcFetch({ helius: downLane, quicknode: goodLane(), alchemy: goodLane(), 'solana-public': goodLane() });
    const rpc = createRpcClient({ ...ALL_KEYS, fetchImpl, now });
    const r = await rpc.call('getBalance', [wallet.address]);
    h.eq('a dead Helius fails over to QuickNode', r.lane, 'quicknode');
    h.eq('failover walked the lanes in order', calls.map((c) => c.lane).join(','), 'helius,quicknode');
  }
  {
    const { fetchImpl } = mockRpcFetch({ helius: downLane, quicknode: downLane, alchemy: downLane, 'solana-public': goodLane() });
    const rpc = createRpcClient({ ...ALL_KEYS, fetchImpl, now });
    const r = await rpc.call('getBalance', [wallet.address]);
    h.eq('with every premium lane down, the public RPC answers', r.lane, 'solana-public');
  }
  {
    const { fetchImpl } = mockRpcFetch({ helius: downLane, quicknode: downLane, alchemy: downLane, 'solana-public': downLane });
    const rpc = createRpcClient({ ...ALL_KEYS, fetchImpl, now });
    await h.throws('every lane down is an UPSTREAM_ERROR, never an invented answer', () => rpc.call('getBalance', [wallet.address]), 'UPSTREAM_ERROR');
  }
  {
    const rpcErr = async () => ({ __rpcError: 'node is behind' });
    const { fetchImpl, calls } = mockRpcFetch({ helius: rpcErr, quicknode: goodLane(), 'solana-public': goodLane() });
    const rpc = createRpcClient({ ...ALL_KEYS, fetchImpl, now });
    const r = await rpc.call('getBalance', [wallet.address]);
    h.eq('a JSON-RPC error body counts as a lane failure', r.lane, 'quicknode');
    h.eq('the erroring lane was tried exactly once', calls.filter((c) => c.lane === 'helius').length, 1);
  }

  // ---- keyless floor + health honesty ------------------------------------------
  {
    const { fetchImpl, calls } = mockRpcFetch({ 'solana-public': goodLane() });
    const rpc = createRpcClient({ fetchImpl, now });
    const r = await rpc.call('getBalance', [wallet.address]);
    h.eq('keyless, the public lane serves the read', r.lane, 'solana-public');
    h.check('keyless, no premium endpoint was ever called', calls.every((c) => c.lane === 'solana-public'));
    const health = rpc.health();
    h.eq('unconfigured Helius reports on:false', health.helius.on, false);
    h.eq('unconfigured Helius never claims ok', health.helius.ok, null);
    h.eq('unconfigured QuickNode reports on:false', health.quicknode.on, false);
    h.eq('unconfigured Alchemy reports on:false', health.alchemy.on, false);
    h.eq('the public lane is on', health['solana-public'].on, true);
    h.eq('a served public lane reports ok', health['solana-public'].ok, true);
    h.eq('lastOkAt is the clock time of the success', health['solana-public'].lastOkAt, new Date(T0).toISOString());
  }
  {
    const { fetchImpl } = mockRpcFetch({ helius: downLane, 'solana-public': goodLane() });
    const rpc = createRpcClient({ heliusApiKey: 'dummy-helius-key', fetchImpl, now });
    await rpc.call('getBalance', [wallet.address]);
    const health = rpc.health();
    h.eq('a failed configured lane reports ok:false', health.helius.ok, false);
    h.check('a failed lane names its error', typeof health.helius.lastError === 'string' && health.helius.lastError.includes('HTTP 500'));
  }

  // ---- overview: keyless (token-account holdings) -------------------------------
  {
    const { fetchImpl } = mockRpcFetch({ 'solana-public': goodLane() });
    const data = createWalletData({ fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.eq('overview echoes the proven address', o.address, wallet.address);
    h.approx('balance converts lamports to SOL', o.balance.sol, 2.5, 0.000000001);
    h.eq('balance keeps the raw lamports', o.balance.lamports, 2_500_000_000);
    h.eq('keyless holdings come from token accounts', o.holdings.length, 1);
    h.eq('token-account holding carries its mint', o.holdings[0].mint, BONK_MINT);
    h.approx('token-account holding carries the UI amount', o.holdings[0].amount, 123.45, 0.000000001);
    h.eq('plain RPC holdings honestly have no symbol', o.holdings[0].symbol, null);
    h.eq('keyless balance provenance is the public lane', o.sources.balance, 'solana-public');
    h.eq('keyless holdings provenance is the public lane', o.sources.holdings, 'solana-public');
    h.eq('nothing degraded on a clean keyless read', o.degraded.length, 0);
    h.eq('lookback states its cap', o.lookback.maxSignatures, MAX_SIGNATURES);
  }

  // ---- overview: DAS holdings ----------------------------------------------------
  {
    const { fetchImpl, calls } = mockRpcFetch({ helius: goodLane(), 'solana-public': goodLane() });
    const data = createWalletData({ heliusApiKey: 'dummy-helius-key', fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.eq('DAS holdings keep only the funded fungible token', o.holdings.length, 1);
    h.eq('DAS holding carries its symbol', o.holdings[0].symbol, 'USDC');
    h.eq('DAS holding carries its name', o.holdings[0].name, 'USD Coin');
    h.approx('DAS holding converts raw balance by decimals', o.holdings[0].amount, 150.25, 0.000000001);
    h.eq('DAS holding rows are labeled helius-das', o.holdings[0].source, 'helius-das');
    h.eq('holdings provenance is the Helius lane', o.sources.holdings, 'helius');
    h.check('DAS was asked on the Helius endpoint', calls.some((c) => c.lane === 'helius' && c.method === 'getAssetsByOwner'));
    h.check('token accounts were not needed behind a good DAS', !calls.some((c) => c.method === 'getTokenAccountsByOwner'));
  }
  {
    const heliusNoDas = goodLane({ getAssetsByOwner: async () => ({ __rpcError: 'DAS unavailable on this plan' }) });
    const { fetchImpl } = mockRpcFetch({ helius: heliusNoDas, 'solana-public': goodLane() });
    const data = createWalletData({ heliusApiKey: 'dummy-helius-key', fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.eq('a DAS failure degrades to token accounts, not to nothing', o.holdings.length, 1);
    h.eq('the degraded holding is a token-account row', o.holdings[0].source, 'token-accounts');
    h.eq('holdings provenance follows the serving lane', o.sources.holdings, 'helius');
  }

  // ---- lookback cap: the 30-day boundary -----------------------------------------
  {
    const recent = Array.from({ length: 100 }, (_, i) => sig(i + 1, 3600 + i * 60));
    const mixed = [sig(101, 2 * DAY_S), sig(102, 29 * DAY_S), sig(103, 31 * DAY_S), sig(104, 40 * DAY_S)];
    const flat = [...recent, ...mixed];
    const lane = goodLane({
      getSignaturesForAddress: async (params) => {
        const opts = params[1] || {};
        const limit = opts.limit || 100;
        let start = 0;
        if (opts.before) { const idx = flat.findIndex((s) => s.signature === opts.before); start = idx < 0 ? flat.length : idx + 1; }
        return flat.slice(start, start + limit);
      },
    });
    const { fetchImpl, calls } = mockRpcFetch({ 'solana-public': lane });
    const data = createWalletData({ fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.eq('activity stops at the 30-day boundary', o.activity.length, 102);
    h.check('nothing older than 30 days is served', o.activity.every((a) => a.blockTime >= new Date(T0 - 30 * DAY_S * 1000).toISOString()));
    h.eq('hitting the boundary marks the read capped', o.lookback.capped, true);
    h.eq('the walk stopped at the boundary page', calls.filter((c) => c.method === 'getSignaturesForAddress').length, 2);
  }

  // ---- lookback cap: the 300-signature ceiling -------------------------------------
  {
    const flat = Array.from({ length: 1000 }, (_, i) => sig(i + 1, 60 + i));
    const lane = goodLane({
      getSignaturesForAddress: async (params) => {
        const opts = params[1] || {};
        const limit = opts.limit || 100;
        let start = 0;
        if (opts.before) { const idx = flat.findIndex((s) => s.signature === opts.before); start = idx < 0 ? flat.length : idx + 1; }
        return flat.slice(start, start + limit);
      },
    });
    const { fetchImpl, calls } = mockRpcFetch({ 'solana-public': lane });
    const data = createWalletData({ fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.eq('activity never exceeds the signature ceiling', o.activity.length, MAX_SIGNATURES);
    h.eq('the ceiling costs exactly three pages', calls.filter((c) => c.method === 'getSignaturesForAddress').length, 3);
    h.eq('hitting the ceiling marks the read capped', o.lookback.capped, true);
  }

  // ---- lookback: short history is not capped ----------------------------------------
  {
    const lane = goodLane({ getSignaturesForAddress: async () => [sig(1, 60), sig(2, 120, { code: 1 }), sig(3, 180)] });
    const { fetchImpl, calls } = mockRpcFetch({ 'solana-public': lane });
    const data = createWalletData({ fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.eq('a short history serves in full', o.activity.length, 3);
    h.eq('an exhausted history is not capped', o.lookback.capped, false);
    h.eq('an exhausted history costs one page', calls.filter((c) => c.method === 'getSignaturesForAddress').length, 1);
    h.eq('a failed transaction is marked failed', o.activity[1].failed, true);
    h.eq('activity carries ISO block times', o.activity[0].blockTime, new Date(T0 - 60_000).toISOString());
  }

  // ---- degradation + hard failures ----------------------------------------------------
  {
    const lane = goodLane({ getTokenAccountsByOwner: async () => ({ __httpError: 500 }) });
    const { fetchImpl } = mockRpcFetch({ 'solana-public': lane });
    const data = createWalletData({ fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.eq('a holdings outage degrades the section, not the read', o.holdings.length, 0);
    h.check('the degraded section is named', o.degraded.includes('holdings'));
    h.eq('the balance still reads true behind a holdings outage', o.balance.sol, 2.5);
  }
  {
    const lane = goodLane({ getSignaturesForAddress: async () => ({ __httpError: 500 }) });
    const { fetchImpl } = mockRpcFetch({ 'solana-public': lane });
    const data = createWalletData({ fetchImpl, now });
    const o = await data.overview(wallet.address);
    h.check('an activity outage is named degraded', o.degraded.includes('activity'));
    h.eq('activity provenance is null when no lane served it', o.sources.activity, null);
  }
  {
    const { fetchImpl } = mockRpcFetch({ 'solana-public': downLane });
    const data = createWalletData({ fetchImpl, now });
    await h.throws('a dead balance read fails the overview honestly', () => data.overview(wallet.address), 'UPSTREAM_ERROR');
    await h.throws('a malformed address is rejected before any read', () => data.overview('not-an-address'), 'INVALID_ADDRESS');
  }

  // ---- the proof gate over HTTP ---------------------------------------------------------
  {
    const other = makeWallet();
    const { fetchImpl, calls } = mockRpcFetch({ 'solana-public': goodLane() });
    const app = buildApp({ now, marketKind: 'fixture', dataFile: null, walletData: { fetchImpl } });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };

    const anon = await fetch(base + '/api/wallet/overview');
    h.eq('no session, no wallet data (status)', anon.status, 401);
    const anonBody = await anon.json();
    h.eq('no session, no wallet data (code)', anonBody.error && anonBody.error.code, 'NOT_PROVEN');
    h.eq('the gate fired before any RPC call', calls.length, 0);

    const health = await (await fetch(base + '/api/health')).json();
    h.eq('health reports the unconfigured Helius lane off', health.sources.helius.on, false);
    h.eq('health reports the public RPC lane on', health.sources['solana-public'].on, true);
    h.check('health still carries the market lanes beside the wallet lanes', Boolean(health.sources.fixture));

    const ch = await post('/api/auth/challenge', { address: wallet.address });
    const ver = await post('/api/auth/verify', { address: wallet.address, message: ch.body.message, signature: wallet.sign(ch.body.message) });
    h.eq('phantom sign-in over HTTP succeeds', ver.res.status, 200);
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];

    const res = await fetch(`${base}/api/wallet/overview?address=${other.address}`, { headers: { cookie } });
    const body = await res.json();
    h.eq('a signed-in overview succeeds', res.status, 200);
    h.eq('the overview serves the PROVEN address, not the requested one', body.address, wallet.address);
    h.check('no RPC call ever named the other wallet', calls.every((c) => !JSON.stringify(c.params || {}).includes(other.address)));
    h.check('every RPC call named the proven wallet', calls.length > 0 && calls.every((c) => JSON.stringify(c.params || {}).includes(wallet.address)));

    await new Promise((r) => server.close(r));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
