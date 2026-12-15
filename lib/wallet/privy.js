'use strict';
/**
 * Privy server-side verification — zero added dependencies, built on
 * Node's crypto and fetch. Two documented Privy mechanisms, both used:
 *
 *  1. The access token is an ES256 JWT (iss "privy.io", aud = this app
 *     id, sub = the user's Privy DID, ~1 h exp). Its signature is
 *     verified against the app's JWKS —
 *     https://auth.privy.io/api/v1/apps/<app-id>/jwks.json — with the
 *     keys cached for 10 minutes and refetched once on an unknown kid
 *     (Privy rotates them). JWKS verification needs NO secret: the
 *     keys are public by design.
 *
 *  2. The token names the user, never their wallet — and the browser
 *     is never trusted to name its own address. So the embedded Solana
 *     wallet is resolved from Privy's REST API, exactly as documented
 *     (GET https://api.privy.io/v1/users/<did> → linked_accounts; the
 *     legacy auth.privy.io/api/v1 form of the same call still answers,
 *     but the documented host is api.privy.io), which requires the
 *     app secret as Basic auth plus the privy-app-id header. The
 *     secret arrives here ONLY from the PRIVY_APP_SECRET environment
 *     variable (wired in server.js); it is never logged, stored, or
 *     sent anywhere except that one API call. Without it, resolution
 *     fails closed: PROVIDER_NOT_CONFIGURED.
 */
const crypto = require('crypto');
const { AppError } = require('../errors');
const { isSolanaAddress } = require('../address');

const ISSUER = 'privy.io';
const JWKS_CACHE_MS = 10 * 60 * 1000;

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function createPrivyVerifier({ appId, appSecret = null, fetchImpl = null, now = () => Date.now(), apiBase = 'https://auth.privy.io', usersApiBase = 'https://api.privy.io' } = {}) {
  if (!appId) throw new AppError('PROVIDER_NOT_CONFIGURED', 'Privy verifier built without an app id');
  const doFetch = fetchImpl || ((...args) => fetch(...args));
  let jwksCache = { at: 0, keys: new Map() };

  async function verificationKey(kid) {
    const stale = now() - jwksCache.at >= JWKS_CACHE_MS;
    if (stale || !jwksCache.keys.has(kid)) {
      let body;
      try {
        const res = await doFetch(`${apiBase}/api/v1/apps/${encodeURIComponent(appId)}/jwks.json`);
        if (!res || !res.ok) throw new Error('jwks fetch failed');
        body = await res.json();
      } catch (_) {
        throw new AppError('UPSTREAM_ERROR', 'could not load Privy verification keys');
      }
      const keys = new Map();
      for (const jwk of (body && body.keys) || []) {
        if (!jwk || !jwk.kid || jwk.kty !== 'EC') continue;
        try {
          // Only the JWK members Node needs — JWKS entries carry extras (kid, alg, use).
          keys.set(jwk.kid, crypto.createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, format: 'jwk' }));
        } catch (_) { /* skip an unusable key */ }
      }
      jwksCache = { at: now(), keys };
    }
    const key = jwksCache.keys.get(kid);
    if (!key) throw new AppError('TOKEN_INVALID', 'Privy access token was signed with an unknown key');
    return key;
  }

  /** Verify a Privy access token; returns { did, claims } or throws with its own code. */
  async function verifyAccessToken(token) {
    if (typeof token !== 'string' || !token) throw new AppError('TOKEN_INVALID', 'missing Privy access token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new AppError('TOKEN_INVALID', 'Privy access token is not a JWT');
    let header; let claims;
    try { header = b64urlJson(parts[0]); claims = b64urlJson(parts[1]); } catch (_) {
      throw new AppError('TOKEN_INVALID', 'Privy access token is malformed');
    }
    if (!header || header.alg !== 'ES256' || typeof header.kid !== 'string') {
      throw new AppError('TOKEN_INVALID', 'Privy access token header is not ES256');
    }
    const key = await verificationKey(header.kid);
    let ok = false;
    try {
      ok = crypto.verify('SHA256', Buffer.from(`${parts[0]}.${parts[1]}`),
        { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(parts[2], 'base64url'));
    } catch (_) { ok = false; }
    if (!ok) throw new AppError('TOKEN_INVALID', 'Privy access token signature does not verify');
    if (claims.iss !== ISSUER) throw new AppError('TOKEN_INVALID', 'Privy access token was not issued by privy.io');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(appId)) throw new AppError('TOKEN_INVALID', 'Privy access token was issued for a different app');
    if (typeof claims.exp !== 'number') throw new AppError('TOKEN_INVALID', 'Privy access token carries no expiry');
    if (claims.exp * 1000 <= now()) throw new AppError('TOKEN_EXPIRED', 'Privy access token has expired — sign in again');
    if (typeof claims.sub !== 'string' || !claims.sub) throw new AppError('TOKEN_INVALID', 'Privy access token names no user');
    return { did: claims.sub, claims };
  }

  /** The user's record from Privy's API. Fails closed without PRIVY_APP_SECRET. */
  async function fetchUser(did) {
    if (!appSecret) {
      throw new AppError('PROVIDER_NOT_CONFIGURED',
        'Privy wallet lookup needs PRIVY_APP_SECRET in the server environment (Eric sets it at deploy time — never in code, never in chat).');
    }
    let failStatus = null;
    try {
      const res = await doFetch(`${usersApiBase}/v1/users/${encodeURIComponent(did)}`, {
        headers: {
          authorization: `Basic ${Buffer.from(`${appId}:${appSecret}`).toString('base64')}`,
          'privy-app-id': appId,
        },
      });
      if (!res || !res.ok) { failStatus = res ? res.status : null; throw new Error('user fetch failed'); }
      return await res.json();
    } catch (_) {
      // Self-diagnosing: Privy's status separates a bad secret value
      // (401) from a missing user (404) from a Privy-side failure (5xx)
      // without ever logging the secret itself.
      if (failStatus !== null) console.error(`privy user lookup failed: Privy answered HTTP ${failStatus}`);
      throw new AppError('UPSTREAM_ERROR', failStatus !== null
        ? `could not load the Privy user record (Privy answered ${failStatus})`
        : 'could not load the Privy user record');
    }
  }

  /** The embedded Solana wallet address on a user record, or null when there is none. */
  function pickSolanaAddress(user) {
    const accounts = (user && (user.linked_accounts || user.linkedAccounts)) || [];
    const solanaWallets = accounts.filter((a) => a && a.type === 'wallet' && (a.chain_type || a.chainType) === 'solana');
    const embedded = solanaWallets.find((a) => (a.wallet_client_type || a.walletClientType) === 'privy') || solanaWallets[0];
    const address = embedded && embedded.address;
    return isSolanaAddress(address) ? address : null;
  }

  /**
   * Resolve the user's embedded Solana wallet address from Privy's own
   * record of the user. Fails closed without PRIVY_APP_SECRET.
   */
  async function resolveSolanaAddress(did) {
    const address = pickSolanaAddress(await fetchUser(did));
    if (!address) {
      throw new AppError('NO_WALLET', 'this Privy account has no Solana wallet on record — it is created at sign-up, so try signing in once more');
    }
    return address;
  }

  /**
   * Inspect the user's record WITHOUT demanding a wallet exist: the
   * sign-in precheck (lib/season.js's creation gate) needs to know
   * whether this sign-in WOULD create a wallet before the client is
   * allowed to create one. Absence is an answer here, not an error;
   * the lookup itself still fails closed exactly as resolution does.
   */
  async function inspectUser(did) {
    const address = pickSolanaAddress(await fetchUser(did));
    return { hasSolanaWallet: Boolean(address), address };
  }

  return { verifyAccessToken, resolveSolanaAddress, inspectUser, appId };
}

module.exports = { createPrivyVerifier };
