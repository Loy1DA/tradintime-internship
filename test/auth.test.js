'use strict';
/** Auth: wallet sign-message proof, sessions, and the Privy stub. */
const { createHarness } = require('./harness');
const { makeWallet, makeWorld } = require('./util');
const { createWalletProviders } = require('../lib/wallet/providers');
const { createProofStore } = require('../lib/wallet/proof');

async function run() {
  const h = createHarness('auth');

  // ---- happy path: challenge → sign → verify → session ----------------
  {
    const world = makeWorld();
    const w = makeWallet();
    const { message, expiresAt } = world.proofs.issueChallenge(w.address, 'test.local');
    h.check('challenge message names the wallet', message.includes(`Wallet: ${w.address}`));
    h.check('challenge message states no transaction is authorised', message.includes('does not authorise any transaction'));
    h.check('challenge carries an expiry', typeof expiresAt === 'string');
    const r = world.proofs.verify({ address: w.address, message, signature: w.sign(message) });
    h.eq('verify returns the address', r.address, w.address);
    h.eq('session check returns the address', world.proofs.check(r.token), w.address);
    const s = world.proofs.session(r.token);
    h.check('resume probe sees the proof', Boolean(s) && s.address === w.address);
    world.proofs.revoke(r.token);
    await h.throws('revoked token no longer proves', () => world.proofs.check(r.token), 'NOT_PROVEN');
  }

  // ---- account creation on first sign-in --------------------------------
  {
    const world = makeWorld();
    const w = makeWallet();
    const { message } = world.proofs.issueChallenge(w.address, 'test');
    world.proofs.verify({ address: w.address, message, signature: w.sign(message) });
    const acct = world.store.accountFor(w.address);
    h.eq('first sign-in opens an intern account', acct.status, 'intern');
    h.eq('paper account starts at $10,000', acct.cash, 10_000);
    h.eq('attempt starts at 1', acct.attempt, 1);
  }

  // ---- failure codes ------------------------------------------------------
  {
    const world = makeWorld();
    const w = makeWallet();
    const other = makeWallet();
    await h.throws('garbage address rejected', () => world.proofs.issueChallenge('not-an-address'), 'INVALID_ADDRESS');

    const c1 = world.proofs.issueChallenge(w.address, 'test');
    await h.throws('signature from the wrong key', () =>
      world.proofs.verify({ address: w.address, message: c1.message, signature: other.sign(c1.message) }), 'SIGNATURE_INVALID');

    const c2 = world.proofs.issueChallenge(w.address, 'test');
    world.proofs.verify({ address: w.address, message: c2.message, signature: w.sign(c2.message) });
    await h.throws('nonce cannot be replayed', () =>
      world.proofs.verify({ address: w.address, message: c2.message, signature: w.sign(c2.message) }), 'NONCE_REPLAYED');

    const c3 = world.proofs.issueChallenge(w.address, 'test');
    const tampered = c3.message.replace('INtuRnShIP', 'INtuRnShIP!');
    await h.throws('altered message rejected', () =>
      world.proofs.verify({ address: w.address, message: tampered, signature: w.sign(tampered) }), 'MESSAGE_ALTERED');

    const c4 = world.proofs.issueChallenge(w.address, 'test');
    await h.throws('address mismatch rejected', () =>
      world.proofs.verify({ address: other.address, message: c4.message, signature: other.sign(c4.message) }), 'ADDRESS_MISMATCH');

    const c5 = world.proofs.issueChallenge(w.address, 'test');
    world.advance(6 * 60 * 1000);
    await h.throws('expired challenge rejected', () =>
      world.proofs.verify({ address: w.address, message: c5.message, signature: w.sign(c5.message) }), 'CHALLENGE_EXPIRED');

    const c6 = world.proofs.issueChallenge(w.address, 'test');
    await h.throws('short signature rejected', () =>
      world.proofs.verify({ address: w.address, message: c6.message, signature: 'abc' }), 'SIGNATURE_LENGTH');
  }

  // ---- proof expiry --------------------------------------------------------
  {
    const world = makeWorld();
    const w = makeWallet();
    const { message } = world.proofs.issueChallenge(w.address, 'test');
    const r = world.proofs.verify({ address: w.address, message, signature: w.sign(message) });
    world.advance(24 * 60 * 60 * 1000 + 1);
    await h.throws('proof expires after 24h', () => world.proofs.check(r.token), 'PROOF_EXPIRED');
    h.eq('expired proof reads as no session', world.proofs.session(r.token), null);
  }

  // ---- proof failures speak human -----------------------------------------
  // The reason is what the desk alerts. A raw "NOT_PROVEN" there read
  // as a crash to the player whose proof died mid-session (Eric's
  // live trade, 2026-12-15 — a deploy restarted the server between
  // his sign-in and his first trade, wiping this in-memory store).
  {
    const world = makeWorld();
    let err = null;
    try { world.proofs.check('no-such-token'); } catch (e) { err = e; }
    h.eq('unknown proof keeps the NOT_PROVEN code', err && err.code, 'NOT_PROVEN');
    h.eq('unknown proof carries a human reason, not the raw code', err && err.reason,
      'Your wallet proof was not found — sign in again to keep trading.');
    const w = makeWallet();
    const { message } = world.proofs.issueChallenge(w.address, 'test');
    const r = world.proofs.verify({ address: w.address, message, signature: w.sign(message) });
    world.advance(24 * 60 * 60 * 1000 + 1);
    err = null;
    try { world.proofs.check(r.token); } catch (e) { err = e; }
    h.eq('expired proof keeps the PROOF_EXPIRED code', err && err.code, 'PROOF_EXPIRED');
    h.eq('expired proof carries the human expiry sentence', err && err.reason,
      'Your wallet proof expired — sign in again to keep trading.');
  }

  // ---- provider layer: phantom works, privy is an honest stub ---------------
  {
    const world = makeWorld();
    const providers = createWalletProviders({ proofStore: createProofStore({ now: world.now }), enabled: ['phantom'] });
    h.eq('only phantom is enabled by default', providers.list().join(','), 'phantom');
    await h.throws('asking for privy before it is enabled fails cleanly', () => providers.get('privy'), 'BAD_REQUEST');
    const both = createWalletProviders({ proofStore: createProofStore({ now: world.now }), enabled: ['phantom', 'privy'] });
    await h.throws('privy begin is not configured (no app id yet)', () => both.get('privy').begin({ address: makeWallet().address }), 'PROVIDER_NOT_CONFIGURED');
    const w = makeWallet();
    const ch = both.get('phantom').begin({ address: w.address, domain: 'test' });
    const fin = both.get('phantom').finish({ address: w.address, message: ch.message, signature: w.sign(ch.message) });
    h.eq('phantom provider completes the flow', fin.address, w.address);
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
