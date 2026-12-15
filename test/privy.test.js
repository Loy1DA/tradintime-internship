'use strict';
/**
 * Privy provider: JWKS token verification, wallet resolution, and the
 * end-to-end email sign-in path — all against mocked Privy responses.
 * No live network, no real secret (the only "secret" here is a dummy
 * string proving the Basic-auth header is built from config).
 */
const crypto = require('crypto');
const { createHarness } = require('./harness');
const { makeWallet, waveSpark } = require('./util');
const { createProofStore } = require('../lib/wallet/proof');
const { createWalletProviders } = require('../lib/wallet/providers');
const { createPrivyVerifier } = require('../lib/wallet/privy');
const { buildApp, createServer, DEFAULT_PRIVY_APP_ID } = require('../server');

const APP_ID = 'privy-test-app-id';
const DUMMY_SECRET = 'test-only-secret-not-real';
const DID = 'did:privy:testuser1';
const T0 = 1_800_000_000_000; // fixed clock for every Privy test
const now = () => T0;

// ---- Privy-shaped fixtures ------------------------------------------------
function makePrivyKeys(kid = 'test-kid-1') {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, jwks: { keys: [{ ...jwk, kid, alg: 'ES256', use: 'sig' }] } };
}

function signToken(privateKey, claims, kid = 'test-kid-1') {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${enc({ alg: 'ES256', typ: 'JWT', kid })}.${enc(claims)}`;
  const sig = crypto.sign('SHA256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}

function goodClaims(overrides = {}) {
  return {
    iss: 'privy.io', aud: APP_ID, sub: DID,
    iat: T0 / 1000 - 60, exp: T0 / 1000 + 3600,
    sid: 'test-session', ...overrides,
  };
}

function userFixture(embeddedAddress, externalAddress) {
  return {
    id: DID,
    linked_accounts: [
      { type: 'email', address: 'intern@example.com' },
      { type: 'wallet', address: '0x0000000000000000000000000000000000000001', chain_type: 'ethereum', wallet_client_type: 'privy' },
      { type: 'wallet', address: externalAddress, chain_type: 'solana', wallet_client_type: 'phantom' },
      { type: 'wallet', address: embeddedAddress, chain_type: 'solana', wallet_client_type: 'privy' },
    ],
  };
}

/** A fetch that plays Privy: JWKS + user record. Records every call. */
function mockPrivyFetch({ jwks, user }) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    if (String(url).endsWith('/jwks.json')) return { ok: true, status: 200, json: async () => jwks };
    if (String(url).includes('/v1/users/')) return { ok: true, status: 200, json: async () => user };
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchImpl, calls };
}

async function run() {
  const h = createHarness('privy');
  const keys = makePrivyKeys();
  const embedded = makeWallet();
  const external = makeWallet();

  // ---- token verification ---------------------------------------------------
  {
    const { fetchImpl } = mockPrivyFetch({ jwks: keys.jwks, user: userFixture(embedded.address, external.address) });
    const v = createPrivyVerifier({ appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl, now });
    const r = await v.verifyAccessToken(signToken(keys.privateKey, goodClaims()));
    h.eq('valid Privy token verifies to the DID', r.did, DID);
    await h.throws('token for a different app is rejected', () =>
      v.verifyAccessToken(signToken(keys.privateKey, goodClaims({ aud: 'some-other-app' }))), 'TOKEN_INVALID');
    await h.throws('expired token is rejected as expired', () =>
      v.verifyAccessToken(signToken(keys.privateKey, goodClaims({ exp: T0 / 1000 - 10 }))), 'TOKEN_EXPIRED');
    await h.throws('token from the wrong issuer is rejected', () =>
      v.verifyAccessToken(signToken(keys.privateKey, goodClaims({ iss: 'not-privy.example' }))), 'TOKEN_INVALID');
    const other = makePrivyKeys('test-kid-1');
    await h.throws('signature from a different key is rejected', () =>
      v.verifyAccessToken(signToken(other.privateKey, goodClaims())), 'TOKEN_INVALID');
    await h.throws('unknown signing key is rejected', () =>
      v.verifyAccessToken(signToken(keys.privateKey, goodClaims(), 'no-such-kid')), 'TOKEN_INVALID');
    await h.throws('garbage is not a token', () => v.verifyAccessToken('not-a-jwt'), 'TOKEN_INVALID');
  }

  // ---- wallet resolution ------------------------------------------------------
  {
    const { fetchImpl, calls } = mockPrivyFetch({ jwks: keys.jwks, user: userFixture(embedded.address, external.address) });
    const v = createPrivyVerifier({ appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl, now });
    const addr = await v.resolveSolanaAddress(DID);
    h.eq('resolution picks the embedded Solana wallet', addr, embedded.address);
    const userCall = calls.find((c) => c.url.includes('/v1/users/'));
    h.check('user lookup uses the documented api.privy.io URL',
      Boolean(userCall) && userCall.url.startsWith('https://api.privy.io/v1/users/'));
    h.check('user lookup sends the app id header', Boolean(userCall) && userCall.opts.headers['privy-app-id'] === APP_ID);
    const auth = userCall && userCall.opts.headers.authorization;
    h.eq('user lookup basic-auths as app id + configured secret',
      auth && Buffer.from(auth.replace('Basic ', ''), 'base64').toString('utf8'), `${APP_ID}:${DUMMY_SECRET}`);

    const noSol = mockPrivyFetch({ jwks: keys.jwks, user: { id: DID, linked_accounts: [{ type: 'email', address: 'a@b.c' }] } });
    const v2 = createPrivyVerifier({ appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl: noSol.fetchImpl, now });
    await h.throws('user with no Solana wallet gets NO_WALLET', () => v2.resolveSolanaAddress(DID), 'NO_WALLET');

    const v3 = createPrivyVerifier({ appId: APP_ID, appSecret: null, fetchImpl, now });
    await h.throws('no secret in config fails closed', () => v3.resolveSolanaAddress(DID), 'PROVIDER_NOT_CONFIGURED');

    // A non-OK Privy answer surfaces its HTTP status in the reason, so a
    // wrong secret value (401) is distinguishable from a missing user
    // (404) or a Privy-side failure (5xx) in the alert Eric sees.
    const denied = async (url) => (String(url).includes('/v1/users/')
      ? { ok: false, status: 401, json: async () => ({ error: 'Invalid app ID or app secret.' }) }
      : { ok: false, status: 404, json: async () => ({}) });
    const v4 = createPrivyVerifier({ appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl: denied, now });
    let deniedErr = null;
    try { await v4.resolveSolanaAddress(DID); } catch (err) { deniedErr = err; }
    h.check('Privy 401 on the user lookup is an upstream error', Boolean(deniedErr) && deniedErr.code === 'UPSTREAM_ERROR');
    h.eq('the reason names the Privy status', deniedErr && deniedErr.message,
      'could not load the Privy user record (Privy answered 401)');

    const unreachable = async () => { throw new Error('socket hang up'); };
    const v5 = createPrivyVerifier({ appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl: unreachable, now });
    let downErr = null;
    try { await v5.resolveSolanaAddress(DID); } catch (err) { downErr = err; }
    h.eq('a network failure keeps the status-less reason', downErr && downErr.message,
      'could not load the Privy user record');
  }

  // ---- provider + registry ------------------------------------------------------
  {
    const proofs = createProofStore({ now });
    const { fetchImpl } = mockPrivyFetch({ jwks: keys.jwks, user: userFixture(embedded.address, external.address) });

    const bare = createWalletProviders({ proofStore: proofs, enabled: ['phantom'] });
    h.eq('no app id configured: only phantom enabled', bare.list().join(','), 'phantom');
    h.eq('no app id configured: privyAppId is null', bare.privyAppId(), null);

    const configured = createWalletProviders({
      proofStore: proofs, enabled: ['phantom'], now,
      privy: { appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl },
    });
    h.eq('app id configured: privy auto-enables beside phantom', configured.list().join(','), 'phantom,privy');
    h.eq('registry exposes the app id for the desk page', configured.privyAppId(), APP_ID);
    const begin = configured.get('privy').begin({});
    h.eq('privy begin hands back the token flow + app id', `${begin.mode}:${begin.appId}`, `access-token:${APP_ID}`);
    const fin = await configured.get('privy').finish({ accessToken: signToken(keys.privateKey, goodClaims()) });
    h.eq('privy finish lands on the embedded wallet address', fin.address, embedded.address);
    h.eq('the minted session proves the same address', proofs.check(fin.token), embedded.address);

    const noSecret = createWalletProviders({
      proofStore: proofs, enabled: ['phantom'], now,
      privy: { appId: APP_ID, fetchImpl },
    });
    await h.throws('app id without secret: finish fails closed', () =>
      noSecret.get('privy').finish({ accessToken: signToken(keys.privateKey, goodClaims()) }), 'PROVIDER_NOT_CONFIGURED');
  }

  // ---- the baked-in default: Eric's real app --------------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    h.eq('default build enables privy with the baked-in app id', app.providers.privyAppId(), DEFAULT_PRIVY_APP_ID);
    h.check('default build lists privy beside phantom', app.providers.list().includes('privy') && app.providers.list().includes('phantom'));
  }

  // ---- end to end over HTTP: Privy sign-in → account → paper trade -------------------
  {
    const { fetchImpl } = mockPrivyFetch({ jwks: keys.jwks, user: userFixture(embedded.address, external.address) });
    const app = buildApp({
      now, marketKind: 'fixture', dataFile: null,
      privy: { appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl },
    });
    app.market.setCoin('calm', { price: 100, change24h: 1, spark: waveSpark() });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };

    const health = await (await fetch(base + '/api/health')).json();
    h.eq('health names the Privy app id for the desk page', health.privyAppId, APP_ID);
    h.check('health lists privy as a provider', health.providers.includes('privy'));

    const wrongApp = await post('/api/auth/verify', { provider: 'privy', accessToken: signToken(keys.privateKey, goodClaims({ aud: 'nope' })) });
    h.eq('wrong-app token over HTTP is 401', wrongApp.res.status, 401);
    h.eq('wrong-app token error code', wrongApp.body.error && wrongApp.body.error.code, 'TOKEN_INVALID');

    const ver = await post('/api/auth/verify', { provider: 'privy', accessToken: signToken(keys.privateKey, goodClaims()) });
    h.eq('Privy verify over HTTP succeeds', ver.res.status, 200);
    h.eq('verify returns the embedded wallet address', ver.body.address, embedded.address);
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    h.check('session cookie issued', cookie.startsWith('internship_proof='));

    const acctRes = await fetch(base + '/api/account', { headers: { cookie } });
    const acct = await acctRes.json();
    h.eq('account opened for the Privy address', acct.cash, 10_000);
    h.eq('account status is intern', acct.status, 'intern');

    const opened = await post('/api/trade/open', { coinId: 'calm', sizeUsd: 250, targetPct: 0.2, stopPct: 0.05 }, cookie);
    h.eq('paper trade through the Privy path succeeds', opened.res.status, 200);
    h.eq('the trade record is an open', opened.body.record && opened.body.record.type, 'open');
    const tradesRes = await fetch(base + '/api/trades', { headers: { cookie } });
    const trades = await tradesRes.json();
    h.eq('the record sits in the append-only log', trades.trades.length, 1);

    await new Promise((r) => server.close(r));
  }

  // ---- a restart kills the proof, not the sign-in -------------------------
  // Proofs live in server memory: a deploy between sign-in and trade
  // wipes them, and the desk's cookie becomes a stranger (Eric's live
  // trade, 2026-12-15 — the paperwork deploy restarted the service 26
  // minutes after his sign-in; his first Confirm died NOT_PROVEN).
  // The server half of the recovery: a fresh Privy verify — the same
  // access token, re-verified against JWKS and re-resolved from
  // Privy's record — mints a working proof for the same address.
  {
    const { fetchImpl } = mockPrivyFetch({ jwks: keys.jwks, user: userFixture(embedded.address, external.address) });
    const cfg = { now, marketKind: 'fixture', dataFile: null, privy: { appId: APP_ID, appSecret: DUMMY_SECRET, fetchImpl } };
    const post = (base) => async (p, body, cookie) => {
      const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
      return { res, body: await res.json().catch(() => ({})) };
    };

    const app1 = buildApp(cfg);
    app1.market.setCoin('calm', { price: 100, change24h: 1, spark: waveSpark() });
    const server1 = createServer(app1);
    await new Promise((r) => server1.listen(0, r));
    const base1 = `http://127.0.0.1:${server1.address().port}`;
    const ver1 = await post(base1)('/api/auth/verify', { provider: 'privy', accessToken: signToken(keys.privateKey, goodClaims()) });
    h.eq('sign-in on the first instance succeeds', ver1.res.status, 200);
    const cookie1 = (ver1.res.headers.get('set-cookie') || '').split(';')[0];
    await new Promise((r) => server1.close(r));

    // The "restart": a brand-new app instance — fresh in-memory proofs.
    const app2 = buildApp(cfg);
    app2.market.setCoin('calm', { price: 100, change24h: 1, spark: waveSpark() });
    const server2 = createServer(app2);
    await new Promise((r) => server2.listen(0, r));
    const base2 = `http://127.0.0.1:${server2.address().port}`;

    const staleRes = await fetch(base2 + '/api/account', { headers: { cookie: cookie1 } });
    const stale = await staleRes.json();
    h.eq('post-restart the old cookie is a stranger', staleRes.status, 401);
    h.eq('the failure code is NOT_PROVEN', stale.error && stale.error.code, 'NOT_PROVEN');
    h.eq('the failure reason is a human sentence, not the raw code', stale.error && stale.error.reason,
      'Your wallet proof was not found — sign in again to keep trading.');

    const ver2 = await post(base2)('/api/auth/verify', { provider: 'privy', accessToken: signToken(keys.privateKey, goodClaims()) });
    h.eq('re-verify after the restart succeeds', ver2.res.status, 200);
    h.eq('re-verify resolves the same wallet', ver2.body.address, embedded.address);
    const cookie2 = (ver2.res.headers.get('set-cookie') || '').split(';')[0];
    const opened = await post(base2)('/api/trade/open', { coinId: 'calm', sizeUsd: 250, targetPct: 0.2, stopPct: 0.05 }, cookie2);
    h.eq('the re-proven session trades on the new instance', opened.res.status, 200);
    h.eq('the re-proven trade is an open', opened.body.record && opened.body.record.type, 'open');

    await new Promise((r) => server2.close(r));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
