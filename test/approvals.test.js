'use strict';
/**
 * Jack-of-all-trades item 3 (2026-12-18) — the approvals / revoke
 * checker: token delegations read over the RPC lanes already
 * live, graded by exposure (a delegation covering the whole
 * balance is the dangerous shape), served read-only for the
 * session's OWN wallet behind the proof gate. The app reads and
 * teaches; it never transacts — there is no write path to test
 * because there is no write path at all.
 */
const { createHarness } = require('./harness');
const { createChainReads } = require('../lib/wallet/chainreads');
const { buildApp, createServer } = require('../server');
const { makeWallet } = require('./util');

const OWNER = 'OwnerWa11et11111111111111111111111111111111';

function fakeRpc() {
  const accounts = [
    { pubkey: 'TA1', account: { data: { parsed: { info: { mint: 'MintA', tokenAmount: { uiAmount: 500, decimals: 6 }, delegate: 'De1egate1111111111111111111111111111111111', delegateAmount: { uiAmount: 500 }, state: 'initialized' } } } } },
    { pubkey: 'TA2', account: { data: { parsed: { info: { mint: 'MintB', tokenAmount: { uiAmount: 900, decimals: 6 }, delegate: 'De1egate2222222222222222222222222222222222', delegateAmount: { uiAmount: 25 }, state: 'initialized' } } } } },
    { pubkey: 'TA3', account: { data: { parsed: { info: { mint: 'MintC', tokenAmount: { uiAmount: 42, decimals: 6 }, state: 'initialized' } } } } },
  ];
  return {
    calls: [],
    async call(method, params) {
      this.calls.push(method);
      if (method === 'getTokenAccountsByOwner') {
        // The classic program returns the three accounts; the
        // 2022 program returns none for this wallet.
        return { result: { value: params[1].programId.startsWith('Tokenkeg') ? accounts : [] }, lane: 'helius' };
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
  const h = createHarness('approvals');

  {
    const reads = createChainReads({ rpc: fakeRpc() });
    const out = await reads.delegations(OWNER);
    h.eq('both token programs are checked', out.checkedAccounts, 3);
    h.eq('only delegated accounts are exposure', out.delegations.length, 2);
    h.eq('a delegation covering the balance is full-balance exposure', out.delegations[0].exposure, 'full-balance');
    h.eq('a capped delegation is partial', out.delegations[1].exposure, 'partial');
    h.eq('the delegate is named', out.delegations[0].delegate, 'De1egate1111111111111111111111111111111111');
    h.eq('the answering lane is provenance', out.lane, 'helius');
    h.check('the read teaches revoking happens in the wallet', out.note.includes('never transacts'));
  }
  {
    const reads = createChainReads({ rpc: { async call() { return { result: { value: [] }, lane: 'solana-public' }; } } });
    const out = await reads.delegations(OWNER);
    h.eq('a wallet with no accounts reads clean', out.delegations.length, 0);
    h.eq('…with zero checked, honestly', out.checkedAccounts, 0);
  }

  {
    // The route: own wallet only (the address comes from the
    // proof), proof-gated, and read-only — the app hands the
    // build a walletData rpc stub, the same injection the wallet
    // lane itself accepts.
    const app = buildApp({
      marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000,
      walletData: { rpc: fakeRpc() },
    });
    const http = await serve(app);
    const noAuth = await http.get('/api/wallet/approvals');
    h.eq('approvals refuse the unproven', noAuth.res.status, 401);
    const w = makeWallet();
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const r = await http.get('/api/wallet/approvals', cookie);
    h.eq('approvals answer the proven', r.res.status, 200);
    h.eq('the read is of the proven wallet, not a parameter', r.body.address, w.address);
    h.eq('the delegations ride', r.body.delegations.length, 2);
    await http.close();
  }

  return h.done();
}

module.exports = { run };
