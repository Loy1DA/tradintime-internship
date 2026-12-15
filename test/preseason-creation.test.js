'use strict';
/**
 * Pre-season creation gate (Eric's verdict, 2026-12-15, after a live
 * test): the pre-season block covers CREATION, not just trading. A
 * fresh email sign-in created an embedded wallet and an account
 * while trading was correctly refused — "the block isn't working."
 *
 * The ruled behavior, proven here end to end:
 *   - a sign-in that would create a NEW account is refused the
 *     creation (server-side, at the store's one create branch, so
 *     no endpoint can be called directly to mint state);
 *   - the email client asks the precheck BEFORE the wallet-ensure
 *     step, so the wallet-creation call is never made pre-season;
 *   - the proof itself still stands — a wallet that proves
 *     ownership signs in and runs the Wallet Mirror, the season's
 *     one live tool, with no account existing;
 *   - EXISTING accounts and operators are untouched, and creation
 *     resumes for everyone at the season instant.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('crypto');
const { createHarness } = require('./harness');
const { makeWallet } = require('./util');
const { createStore } = require('../lib/store');
const { createSeasonGate, CYCLE_1_OPENS_AT, PRESEASON_CREATION_MESSAGE } = require('../lib/season');
const { buildApp, createServer } = require('../server');

const BEFORE = CYCLE_1_OPENS_AT - 24 * 60 * 60 * 1000; // a day before the open: pre-season
const nowBefore = () => BEFORE;

// ---- Privy fixtures (the privy suite's pattern, self-contained) ----
const APP_ID = 'privy-test-app-id';
const DUMMY_SECRET = 'test-only-secret-not-real';
const DID = 'did:privy:creationuser';

function makePrivyKeys(kid = 'creation-kid-1') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, jwks: { keys: [{ ...jwk, kid, alg: 'ES256', use: 'sig' }] } };
}
function signToken(privateKey, claims, kid = 'creation-kid-1') {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${enc({ alg: 'ES256', typ: 'JWT', kid })}.${enc(claims)}`;
  const sig = crypto.sign('SHA256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}
function claimsFor(nowMs, overrides = {}) {
  return {
    iss: 'privy.io', aud: APP_ID, sub: DID,
    iat: Math.floor(nowMs / 1000) - 60, exp: Math.floor(nowMs / 1000) + 3600,
    sid: 'creation-session', ...overrides,
  };
}
function mockPrivyFetch({ jwks, user }) {
  return async (url) => {
    if (String(url).endsWith('/jwks.json')) return { ok: true, status: 200, json: async () => jwks };
    if (String(url).includes('/v1/users/')) return { ok: true, status: 200, json: async () => user };
    return { ok: false, status: 404, json: async () => ({}) };
  };
}

async function serve(app) {
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body, cookie) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
    return { res, body: await res.json().catch(() => ({})) };
  };
  const get = async (p, cookie) => {
    const res = await fetch(base + p, { headers: { ...(cookie ? { cookie } : {}) } });
    return { res, body: await res.json().catch(() => ({})) };
  };
  const close = () => new Promise((r) => server.close(r));
  return { base, post, get, close };
}

async function phantomVerify(http, w) {
  const ch = await http.post('/api/auth/challenge', { address: w.address });
  const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
  const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
  return { ver, cookie };
}

async function run() {
  const h = createHarness('preseason-creation');

  // ================= A. The gate itself =================
  {
    const gate = createSeasonGate({ now: nowBefore, operators: new Set(['OperatorWallet111111111111111111111111']) });
    h.eq('a regular user cannot create pre-season', gate.canCreate('RegularWallet1111111111111111111111111'), false);
    h.eq('an operator can create pre-season', gate.canCreate('OperatorWallet111111111111111111111111'), true);
    await h.throws('assertCanCreate refuses a regular user', () => gate.assertCanCreate('RegularWallet1111111111111111111111111'), 'PRESEASON');
    let err = null;
    try { gate.assertCanCreate('RegularWallet1111111111111111111111111'); } catch (e) { err = e; }
    h.check('the creation refusal is the season sentence (open date + the one live tool)',
      Boolean(err) && err.reason.includes('January 4, 2027') && err.reason.includes('Wallet Mirror is the one tool'));
    h.eq('the refusal text is the exported creation message', err && err.reason, PRESEASON_CREATION_MESSAGE);
    h.eq('describe carries canCreate', gate.describe('RegularWallet1111111111111111111111111').canCreate, false);
    const openGate = createSeasonGate({ now: () => CYCLE_1_OPENS_AT, operators: new Set() });
    h.eq('creation opens for everyone exactly at the season instant', openGate.canCreate('RegularWallet1111111111111111111111111'), true);
  }

  // ================= B. The store guard =================
  {
    const guard = (address) => { if (address === 'BlockedWallet1111111111111111111111111') throw new Error('PRESEASON'); };
    const store = createStore({ file: null, now: nowBefore, creationGuard: guard });
    const ok = store.accountFor('AllowedWallet1111111111111111111111111');
    h.eq('an allowed address gets its account', ok.cash, 10_000);
    let threw = false;
    try { store.accountFor('BlockedWallet1111111111111111111111111'); } catch { threw = true; }
    h.check('a blocked address creates nothing', threw && store.getAccount('BlockedWallet1111111111111111111111111') === null);
    h.eq('an existing account never reaches the guard', store.accountFor('AllowedWallet1111111111111111111111111').cash, 10_000);
    const bare = createStore({ file: null, now: nowBefore });
    h.eq('a standalone store (no guard wired) still always creates', bare.accountFor('AnyWallet11111111111111111111111111111').cash, 10_000);
  }

  // ================= C. Phantom over HTTP, pre-season =================
  {
    const T0S = Math.floor(BEFORE / 1000);
    const rpcFetch = async (url, opts = {}) => {
      let body = {};
      try { body = JSON.parse(opts.body || '{}'); } catch { /* not RPC */ }
      let result = null;
      if (body.method === 'getBalance') result = { context: { slot: 1 }, value: 2_000_000_000 };
      else if (body.method === 'getTokenAccountsByOwner') result = { context: { slot: 1 }, value: [] };
      else if (body.method === 'getSignaturesForAddress') result = [
        { signature: 'sigA', slot: 10, blockTime: T0S - 60, err: null },
      ];
      else return { ok: false, status: 404, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result }) };
    };
    const app = buildApp({
      now: nowBefore, marketKind: 'fixture', dataFile: null,
      season: { opensAt: CYCLE_1_OPENS_AT, operators: new Set() },
      walletData: { fetchImpl: rpcFetch },
    });
    app.market.setCoin('calm', { price: 100, change24h: 1, spark: [100, 101, 102] });
    const http = await serve(app);
    const w = makeWallet();

    const { ver, cookie } = await phantomVerify(http, w);
    h.eq('the fresh proof verifies (status)', ver.res.status, 200);
    h.eq('verify reports the account as pending, not opened', ver.body.accountPending, true);
    h.check('a session cookie is still issued (the Mirror needs the proof)', cookie.startsWith('internship_proof='));
    h.eq('NO account row exists after sign-in', app.store.getAccount(w.address), null);

    const acct = await http.get('/api/account', cookie);
    h.eq('the desk answers with the pending state', acct.res.status, 200);
    h.check('the pending state says so on its face',
      acct.body.accountPending === true && acct.body.status === 'preseason' && acct.body.cash === 0);
    h.check('the pending state carries the creation sentence',
      typeof acct.body.accountNotice === 'string' && acct.body.accountNotice.includes('Wallet Mirror is the one tool'));
    h.check('the pending season refuses creation too', acct.body.season && acct.body.season.canCreate === false);
    h.eq('the account READ created nothing either', app.store.getAccount(w.address), null);

    const nb = await http.get('/api/internship/notebook', cookie);
    h.check('the notebook answers empty, not an error', nb.res.status === 200 && nb.body.opens === 0 && nb.body.findings.length === 0);
    const trades = await http.get('/api/trades', cookie);
    h.eq('the ledger read is empty', trades.body.trades.length, 0);
    const orders = await http.get('/api/orders', cookie);
    h.check('the orders read is empty', orders.body.orders.length === 0 && orders.body.dcaSchedules.length === 0);
    const alertsRes = await http.get('/api/alerts', cookie);
    h.check('the alerts read is empty', alertsRes.body.watchlist.length === 0 && alertsRes.body.alerts.length === 0);
    const exp = await http.get('/api/trades/export?format=json', cookie);
    h.eq('the export is an empty ledger', exp.body.trades.length, 0);
    h.eq('no read of any kind created the account', app.store.getAccount(w.address), null);

    // The one live tool: the Mirror reads the proven wallet.
    const mirror = await http.get('/api/wallet/mirror', cookie);
    h.eq('the Wallet Mirror still runs pre-season (status)', mirror.res.status, 200);
    h.eq('the Mirror reads the proven wallet', mirror.body.address, w.address);
    h.check('the Mirror places the wallet', mirror.body.placement && mirror.body.placement.placed === true);
    h.eq('even the Mirror created no account', app.store.getAccount(w.address), null);

    // Airtightness: state-changing endpoints called directly.
    const opened = await http.post('/api/trade/open', { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1 }, cookie);
    h.eq('a direct open is refused (status)', opened.res.status, 403);
    h.eq('a direct open is refused (code)', opened.body.error && opened.body.error.code, 'PRESEASON');
    const watched = await http.post('/api/watchlist', { coinId: 'calm' }, cookie);
    h.eq('a direct watchlist write is refused', watched.res.status, 403);
    const alerted = await http.post('/api/alerts', { kind: 'price-move', coinId: 'calm', pct: 5, windowMinutes: 60 }, cookie);
    h.eq('a direct alert creation is refused', alerted.res.status, 403);
    const ordered = await http.post('/api/orders', { coinId: 'calm', limitPrice: 90, sizeUsd: 100 }, cookie);
    h.eq('a direct order creation is refused', ordered.res.status, 403);
    h.eq('after every direct attempt, still no account', app.store.getAccount(w.address), null);

    await http.close();
  }

  // ================= D. An existing account is never locked out =================
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'internship-creation-'));
    const file = path.join(dir, 'state.json');
    const w = makeWallet();
    // In season: the first sign-in opens the account, as always.
    const appOpen = buildApp({ now: nowBefore, marketKind: 'fixture', dataFile: file, season: { opensAt: 0, operators: new Set() } });
    const httpOpen = await serve(appOpen);
    const first = await phantomVerify(httpOpen, w);
    h.eq('in-season, first sign-in opens the account', first.ver.body.accountPending, false);
    h.eq('the account exists with its paper cash', appOpen.store.getAccount(w.address).cash, 10_000);
    await httpOpen.close();
    // Pre-season, same state file (Eric's own case: his account
    // predates the block): sign-in walks straight back in.
    const appPre = buildApp({ now: nowBefore, marketKind: 'fixture', dataFile: file, season: { opensAt: CYCLE_1_OPENS_AT, operators: new Set() } });
    const httpPre = await serve(appPre);
    const second = await phantomVerify(httpPre, w);
    h.eq('pre-season, the existing account signs back in', second.ver.body.accountPending, false);
    const acct = await httpPre.get('/api/account', second.cookie);
    h.check('the desk shows the real account, not the pending state',
      acct.body.accountPending !== true && acct.body.status === 'intern' && acct.body.cash === 10_000);
    await httpPre.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ================= E. Operators create pre-season =================
  {
    const w = makeWallet();
    const app = buildApp({
      now: nowBefore, marketKind: 'fixture', dataFile: null,
      season: { opensAt: CYCLE_1_OPENS_AT, operators: new Set([w.address]) },
    });
    const http = await serve(app);
    const { ver } = await phantomVerify(http, w);
    h.eq('an operator\'s first sign-in opens the account pre-season', ver.body.accountPending, false);
    h.eq('the operator account exists', app.store.getAccount(w.address).cash, 10_000);
    await http.close();
  }

  // ================= F. Privy: the precheck + the direct-call backstop =================
  {
    const keys = makePrivyKeys();
    const embedded = makeWallet();
    const withWallet = {
      id: DID,
      linked_accounts: [
        { type: 'email', address: 'new@example.com' },
        { type: 'wallet', address: embedded.address, chain_type: 'solana', wallet_client_type: 'privy' },
      ],
    };
    const emailOnly = { id: DID, linked_accounts: [{ type: 'email', address: 'new@example.com' }] };
    const privyCfg = (user) => ({ appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl: mockPrivyFetch({ jwks: keys.jwks, user }) });
    const token = () => signToken(keys.privateKey, claimsFor(BEFORE));

    // A brand-new email user: no wallet on record.
    const appNew = buildApp({
      now: nowBefore, marketKind: 'fixture', dataFile: null,
      season: { opensAt: CYCLE_1_OPENS_AT, operators: new Set() },
      privy: privyCfg(emailOnly),
    });
    const httpNew = await serve(appNew);
    const pre = await httpNew.post('/api/auth/privy/precheck', { accessToken: token() });
    h.eq('precheck answers for a new email user', pre.res.status, 200);
    h.eq('precheck: no Solana wallet on record', pre.body.hasSolanaWallet, false);
    h.eq('precheck: no address to name yet', pre.body.address, null);
    h.eq('precheck: no account exists', pre.body.accountExists, false);
    h.eq('precheck: creation is refused pre-season', pre.body.canCreate, false);
    h.check('precheck carries the season sentence for the refusal',
      typeof pre.body.message === 'string' && pre.body.message.includes('January 4, 2027'));
    const bad = await httpNew.post('/api/auth/privy/precheck', { accessToken: 'not-a-jwt' });
    h.eq('precheck verifies the token before answering anything', bad.res.status, 401);
    await httpNew.close();

    // A user whose wallet already exists (created before the block,
    // or in a prior season) but who has no account: the precheck
    // names the wallet, and a DIRECT verify — a fresh client
    // skipping the polite flow — still cannot mint the account.
    const appHeld = buildApp({
      now: nowBefore, marketKind: 'fixture', dataFile: null,
      season: { opensAt: CYCLE_1_OPENS_AT, operators: new Set() },
      privy: privyCfg(withWallet),
    });
    const httpHeld = await serve(appHeld);
    const pre2 = await httpHeld.post('/api/auth/privy/precheck', { accessToken: token() });
    h.eq('precheck: the wallet is on record', pre2.body.hasSolanaWallet, true);
    h.eq('precheck: the wallet address is named', pre2.body.address, embedded.address);
    h.eq('precheck: still no account, creation still refused', pre2.body.canCreate, false);
    const ver = await httpHeld.post('/api/auth/verify', { provider: 'privy', accessToken: token() });
    h.eq('a direct verify still proves the wallet', ver.res.status, 200);
    h.eq('a direct verify reports the account pending', ver.body.accountPending, true);
    h.eq('a direct verify created NO account (the backstop)', appHeld.store.getAccount(embedded.address), null);
    const heldCookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const heldAcct = await httpHeld.get('/api/account', heldCookie);
    h.check('the held wallet gets the pending desk, not an account',
      heldAcct.body.accountPending === true && appHeld.store.getAccount(embedded.address) === null);
    await httpHeld.close();

    // In season, the same user: creation is open at both doors.
    const appSeason = buildApp({
      now: nowBefore, marketKind: 'fixture', dataFile: null,
      season: { opensAt: 0, operators: new Set() },
      privy: privyCfg(withWallet),
    });
    const httpSeason = await serve(appSeason);
    const pre3 = await httpSeason.post('/api/auth/privy/precheck', { accessToken: token() });
    h.eq('in season, the precheck allows creation', pre3.body.canCreate, true);
    const ver3 = await httpSeason.post('/api/auth/verify', { provider: 'privy', accessToken: token() });
    h.eq('in season, verify opens the account', ver3.body.accountPending, false);
    h.eq('in season, the account exists', appSeason.store.getAccount(embedded.address).cash, 10_000);
    await httpSeason.close();

    // An operator's embedded wallet creates pre-season.
    const appOp = buildApp({
      now: nowBefore, marketKind: 'fixture', dataFile: null,
      season: { opensAt: CYCLE_1_OPENS_AT, operators: new Set([embedded.address]) },
      privy: privyCfg(withWallet),
    });
    const httpOp = await serve(appOp);
    const ver4 = await httpOp.post('/api/auth/verify', { provider: 'privy', accessToken: token() });
    h.eq('an operator\'s Privy sign-in opens the account pre-season', ver4.body.accountPending, false);
    h.eq('the operator Privy account exists', appOp.store.getAccount(embedded.address).cash, 10_000);
    await httpOp.close();
  }

  // ================= G. The client flow's shape =================
  {
    const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const start = appJs.indexOf('async function privyLogin');
    const end = appJs.indexOf('function renderAccount');
    const login = appJs.slice(start, end);
    h.check('the login asks the precheck', login.includes('/api/auth/privy/precheck'));
    h.check('the precheck is asked BEFORE the wallet ensure',
      login.indexOf('/api/auth/privy/precheck') < login.indexOf('privyEnsureSolanaWallet(privy)'));
    h.check('a refused creation stops the login before any wallet call',
      login.includes('if (!pre.canCreate) throw new Error(pre.message'));
    h.check('the ensure only runs when a wallet must be created',
      login.includes('if (!pre.hasSolanaWallet)'));
    h.check('the desk renders the pending account honestly',
      appJs.includes('account.accountPending') && appJs.includes('account.accountNotice'));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
