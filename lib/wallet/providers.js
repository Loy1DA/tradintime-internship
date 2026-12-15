'use strict';
/**
 * Wallet provider layer.
 *
 * The desk signs a player in by wallet ownership proof. Two providers
 * exist behind one interface:
 *
 *   - phantom (WORKING): the player signs a server-issued message with
 *     the wallet they already own (Phantom or any Solana wallet that can
 *     sign a message). The signature is verified server-side with
 *     ed25519 — the standard sign-message approach, proven live.
 *
 *   - privy (WIRED 2026-12-07): the adopted scoping (2026-12-03) chose
 *     Privy for embedded wallets, so a fan without a wallet can sign in
 *     with an email and get one invisibly. Eric created the app
 *     ("TradINTime INtuRnShIP") on 2026-12-07. The flow: the desk page
 *     runs Privy's email sign-in in the browser and posts the Privy
 *     access token to /api/auth/verify; this provider verifies the
 *     token against Privy's JWKS and resolves the user's embedded
 *     Solana wallet from Privy's API (see lib/wallet/privy.js). The
 *     App ID is a public identifier — it enables this provider whenever
 *     one is configured. The App SECRET is never in code: it reaches
 *     the verifier only from the PRIVY_APP_SECRET env var, and without
 *     it the wallet lookup fails closed (PROVIDER_NOT_CONFIGURED).
 *     With no app id configured at all, this provider is the old stub.
 *
 * A provider's job ends at producing a proven Solana address. Sessions,
 * accounts, and grading never learn which provider proved it.
 */
const { AppError } = require('../errors');
const { isSolanaAddress } = require('../address');
const { createPrivyVerifier } = require('./privy');

function createPhantomProvider(proofStore) {
  return {
    id: 'phantom',
    /** Issue the sign-in challenge for an address the user claims. */
    begin({ address, domain }) {
      if (!isSolanaAddress(address)) throw new AppError('INVALID_ADDRESS');
      return proofStore.issueChallenge(address, domain);
    },
    /** Verify a signed challenge; returns { token, address, expiresAt }. */
    finish({ address, message, signature, previousToken }) {
      return proofStore.verify({ address, message, signature, previousToken });
    },
  };
}

function createPrivyProvider({ proofStore, config = null, now } = {}) {
  const appId = config && typeof config.appId === 'string' && config.appId ? config.appId : null;
  if (!appId) {
    const notConfigured = () => {
      throw new AppError('PROVIDER_NOT_CONFIGURED',
        'Privy sign-in is not configured (no Privy app id). Phantom sign-in is the working front door.');
    };
    return { id: 'privy', appId: null, begin: notConfigured, finish: notConfigured, precheck: notConfigured };
  }
  const verifier = createPrivyVerifier({
    appId,
    appSecret: config.appSecret || null,
    fetchImpl: config.fetchImpl || null,
    apiBase: config.apiBase,
    usersApiBase: config.usersApiBase,
    now,
  });
  return {
    id: 'privy',
    appId,
    /**
     * No server challenge exists in the Privy flow: the browser runs
     * Privy's email sign-in (the app id is all it needs) and posts the
     * resulting access token to /api/auth/verify. begin() just hands
     * the desk page that shape.
     */
    begin() {
      return { mode: 'access-token', appId };
    },
    /** Verify the Privy access token, resolve the wallet, mint the session. */
    async finish({ accessToken, token, previousToken } = {}) {
      const { did } = await verifier.verifyAccessToken(accessToken || token);
      const address = await verifier.resolveSolanaAddress(did);
      return proofStore.issueProof(address, previousToken);
    },
    /**
     * The sign-in precheck: verify the token and report whether a
     * Solana wallet is already on the user's record — WITHOUT
     * creating anything and without minting a session. The desk
     * asks this before its wallet-ensure step, so a pre-season
     * sign-in that would have to CREATE the wallet can be refused
     * before the creation call is ever made (lib/season.js).
     */
    async precheck({ accessToken, token } = {}) {
      const { did } = await verifier.verifyAccessToken(accessToken || token);
      const info = await verifier.inspectUser(did);
      return { did, ...info };
    },
  };
}

/**
 * Build the provider registry from config.
 * `enabled` is the list of provider ids turned on (env WALLET_PROVIDERS,
 * comma-separated; default "phantom"). `privy` is the Privy config
 * ({ appId, appSecret, fetchImpl, apiBase, usersApiBase }): privy is added to the
 * enabled set whenever an app id is configured, even if WALLET_PROVIDERS
 * doesn't name it — the app id existing IS the configuration.
 */
function createWalletProviders({ proofStore, enabled = ['phantom'], privy = null, now } = {}) {
  const all = {
    phantom: createPhantomProvider(proofStore),
    privy: createPrivyProvider({ proofStore, config: privy, now }),
  };
  const active = {};
  for (const id of enabled) {
    if (all[id]) active[id] = all[id];
  }
  if (all.privy.appId && !active.privy) active.privy = all.privy;
  if (!Object.keys(active).length) active.phantom = all.phantom;
  return {
    get(id) {
      const p = active[id];
      if (!p) throw new AppError('BAD_REQUEST', `wallet provider "${id}" is not enabled`);
      return p;
    },
    list() { return Object.keys(active); },
    /** The Privy app id when privy is enabled — public, safe for the desk page. */
    privyAppId() { return active.privy ? active.privy.appId : null; },
  };
}

module.exports = { createWalletProviders, createPrivyProvider };
