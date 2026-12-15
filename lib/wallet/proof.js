'use strict';
/**
 * Server-side wallet ownership proof: the challenge/verify flow
 * behind Phantom sign-in, and the session tokens the desk's
 * proof-gated endpoints accept.
 *
 * Challenge: server-issued message, 5-minute TTL, single-use nonce.
 * The message states plainly that signing authorises no transaction.
 * Verify: ed25519 over the exact message bytes against the 32-byte
 * pubkey decoded from the Solana address. Every failure has its own
 * reason code.
 * Proof: a random session token bound to ONE address, 24 h TTL.
 * State is in memory only — a server restart means sign in again.
 */
const crypto = require('crypto');
const { AppError } = require('../errors');
const { isSolanaAddress, base58Decode } = require('../address');

const PURPOSE = 'Read-only INtuRnShIP sign-in proof. This signature does not authorise any transaction.';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const PROOF_TTL_MS = 24 * 60 * 60 * 1000;

function messageFor({ address, domain, nonce, issuedAt }) {
  return [
    'TradINTime — INtuRnShIP',
    PURPOSE,
    `Wallet: ${address}`,
    `Domain: ${domain}`,
    `Nonce: ${nonce}`,
    `Issued: ${new Date(issuedAt).toISOString()}`,
  ].join('\n');
}

function verifyEd25519(pubkey32, messageBytes, sig64) {
  const key = crypto.createPublicKey({
    key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(pubkey32).toString('base64url') },
    format: 'jwk',
  });
  return crypto.verify(null, messageBytes, key, sig64);
}

function decodeSignature(sig) {
  if (typeof sig !== 'string' || !sig || sig.length > 200) return null;
  if (/^[1-9A-HJ-NP-Za-km-z]+$/.test(sig)) return base58Decode(sig); // Solana convention: base58
  return null;
}

function createProofStore({ now = () => Date.now(), domain = 'localhost' } = {}) {
  const challenges = new Map(); // nonce → { address, message, expiresAt, used }
  const proofs = new Map();     // token → { address, expiresAt }

  function sweep() {
    const t = now();
    for (const [k, c] of challenges) if (c.expiresAt + CHALLENGE_TTL_MS < t) challenges.delete(k);
    for (const [k, p] of proofs) if (p.expiresAt < t) proofs.delete(k);
  }

  function issueChallenge(address, siteDomain = domain) {
    if (!isSolanaAddress(address)) throw new AppError('INVALID_ADDRESS');
    sweep();
    const nonce = crypto.randomBytes(16).toString('hex');
    const issuedAt = now();
    const message = messageFor({ address, domain: String(siteDomain).slice(0, 253), nonce, issuedAt });
    const expiresAt = issuedAt + CHALLENGE_TTL_MS;
    challenges.set(nonce, { address, message, expiresAt, used: false });
    return { message, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Returns { token, address, expiresAt } or throws an AppError with its own code. */
  function verify({ address, message, signature, previousToken } = {}) {
    if (!isSolanaAddress(address)) throw new AppError('INVALID_ADDRESS');
    const sig = decodeSignature(signature);
    if (!sig || sig.length !== 64) throw new AppError('SIGNATURE_LENGTH');
    if (typeof message !== 'string') throw new AppError('MESSAGE_ALTERED');
    const m = message.match(/^Nonce: ([0-9a-f]{32})$/m);
    const ch = m && challenges.get(m[1]);
    if (!ch) throw new AppError('CHALLENGE_UNKNOWN');
    if (ch.used) throw new AppError('NONCE_REPLAYED');
    ch.used = true; // single use: consumed by the first verify attempt, pass or fail
    if (now() > ch.expiresAt) throw new AppError('CHALLENGE_EXPIRED');
    if (address !== ch.address) throw new AppError('ADDRESS_MISMATCH');
    if (message !== ch.message) throw new AppError('MESSAGE_ALTERED');
    let ok = false;
    try { ok = verifyEd25519(base58Decode(address), Buffer.from(message, 'utf8'), Buffer.from(sig)); } catch (_) { ok = false; }
    if (!ok) throw new AppError('SIGNATURE_INVALID');
    return issueProof(address, previousToken);
  }

  /**
   * Mint a session proof for an address whose ownership was proven
   * OUTSIDE the challenge flow (the Privy provider: Privy verified the
   * user and this server resolved their wallet from Privy's own API).
   * Same session shape as verify() — sessions, accounts and grading
   * never learn which proof produced the address.
   */
  function issueProof(address, previousToken) {
    if (!isSolanaAddress(address)) throw new AppError('INVALID_ADDRESS');
    if (previousToken) proofs.delete(previousToken); // one live session per browser
    const token = crypto.randomBytes(32).toString('base64url');
    const expiresAt = now() + PROOF_TTL_MS;
    proofs.set(token, { address, expiresAt });
    return { token, address, expiresAt: new Date(expiresAt).toISOString() };
  }

  /**
   * The proven address for a token, or a NOT_PROVEN / PROOF_EXPIRED
   * error. Both carry a human reason: the reason is what the desk
   * alerts, and a raw code there ("NOT_PROVEN") reads as a crash to
   * the player whose session just died — most often because this
   * in-memory store restarted (a deploy) while their page lived on.
   */
  function check(token) {
    const p = token && proofs.get(token);
    if (!p) throw new AppError('NOT_PROVEN', 'Your wallet proof was not found — sign in again to keep trading.');
    if (now() >= p.expiresAt) { proofs.delete(token); throw new AppError('PROOF_EXPIRED', 'Your wallet proof expired — sign in again to keep trading.'); }
    return p.address;
  }

  /** Resume probe: { address, expiresAt ISO } for a live proof, else null. Never throws. */
  function session(token) {
    const p = token && proofs.get(token);
    if (!p) return null;
    if (now() >= p.expiresAt) { proofs.delete(token); return null; }
    return { address: p.address, expiresAt: new Date(p.expiresAt).toISOString() };
  }

  function revoke(token) {
    if (token) proofs.delete(token);
  }

  return { issueChallenge, verify, issueProof, check, session, revoke, _sizes: () => ({ challenges: challenges.size, proofs: proofs.size }) };
}

module.exports = { createProofStore, messageFor, PURPOSE, CHALLENGE_TTL_MS, PROOF_TTL_MS };
