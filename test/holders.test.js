'use strict';
/**
 * Jack-of-all-trades item 8 (2026-12-18) — holder structure in
 * the diligence panel: the mint's largest token accounts read
 * directly over the RPC lanes (chainreads), shares computed
 * against the mint's real supply, cumulative top-1/5/10 shares,
 * and the section degrading alone when the lanes cannot answer.
 * Accounts are not people, and the panel says so.
 */
const { createHarness } = require('./harness');
const { createFixtureProvider } = require('../lib/marketdata');
const { createDiligence } = require('../lib/diligence');
const { createChainReads } = require('../lib/wallet/chainreads');
const { buildApp, createServer } = require('../server');
const { makeWallet } = require('./util');

const MINT = 'So11111111111111111111111111111111111111112';

function rpcStub() {
  return {
    async call(method) {
      if (method === 'getTokenLargestAccounts') {
        return { result: { value: [
          { address: 'Acct1', amount: '400000000', uiAmount: 400, decimals: 6 },
          { address: 'Acct2', amount: '250000000', uiAmount: 250, decimals: 6 },
          { address: 'Acct3', amount: '100000000', uiAmount: 100, decimals: 6 },
          { address: 'Acct4', amount: '50000000', uiAmount: 50, decimals: 6 },
        ] }, lane: 'quicknode' };
      }
      if (method === 'getTokenSupply') {
        return { result: { value: { amount: '1000000000', uiAmount: 1000, decimals: 6 } }, lane: 'quicknode' };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

async function serve(app) {
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p, cookie) => {
    const res = await fetch(base + p, { headers: { ...(cookie ? { cookie } : {}) } });
    return { res, body: await res.json().catch(() => ({})) };
  };
  const post = async (p, body, cookie) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
    return { res, body: await res.json().catch(() => ({})) };
  };
  return { get, post, close: () => new Promise((r) => server.close(r)) };
}

async function run() {
  const h = createHarness('holders');

  {
    const market = createFixtureProvider({ now: () => 1 });
    market.setCoin(MINT, { price: 100, change24h: 1 });
    const d = createDiligence({ market, chainReads: createChainReads({ rpc: rpcStub() }) });
    const panel = await d.read(MINT);
    h.check('the holder section lands', Boolean(panel.holders));
    h.eq('shares are computed against real supply', panel.holders.accounts[0].sharePct, 40);
    h.eq('top-1 share', panel.holders.top1Pct, 40);
    h.eq('top-5 cumulative share (all four named accounts)', panel.holders.top5Pct, 80);
    h.eq('the answering lane is provenance', panel.holders.lane, 'quicknode');
    h.check('the section carries the accounts-are-not-people note', panel.holders.note.includes('Accounts are not people'));
  }
  {
    const market = createFixtureProvider({ now: () => 1 });
    market.setCoin(MINT, { price: 100, change24h: 1 });
    const down = { async call() { throw new Error('lanes down'); } };
    const d = createDiligence({ market, chainReads: createChainReads({ rpc: down }) });
    const panel = await d.read(MINT);
    h.eq('dead lanes degrade the section alone', panel.holders, null);
    h.eq('…and the panel still reads the token', panel.found, true);
  }
  {
    const market = createFixtureProvider({ now: () => 1 });
    market.setCoin(MINT, { price: 100, change24h: 1 });
    const d = createDiligence({ market });
    const panel = await d.read(MINT);
    h.eq('no chain reads wired, no holder section invented', panel.holders, null);
  }

  {
    const app = buildApp({
      marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000,
      walletData: { rpc: rpcStub() },
    });
    app.market.setCoin(MINT, { price: 100, change24h: 1 });
    const http = await serve(app);
    const w = makeWallet();
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const r = await http.get(`/api/token/diligence?coinId=${MINT}`, cookie);
    h.eq('the route answers', r.res.status, 200);
    h.eq('the holder section rides the panel', r.body.holders.top1Pct, 40);
    await http.close();
  }

  return h.done();
}

module.exports = { run };
