'use strict';
/**
 * Shared test utilities: a real ed25519 wallet (Node crypto), a
 * controllable world (fixture market + in-memory store + desk +
 * internship on one fake clock), and market fixtures with known math.
 */
const crypto = require('crypto');
const { base58Encode } = require('../lib/address');
const { createProofStore } = require('../lib/wallet/proof');
const { createStore } = require('../lib/store');
const { createFixtureProvider } = require('../lib/marketdata');
const { createDesk } = require('../lib/desk');
const { createInternship } = require('../lib/internship');

function makeWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const pub = Buffer.from(jwk.x, 'base64url');
  return {
    address: base58Encode(pub),
    sign: (message) => base58Encode(crypto.sign(null, Buffer.from(message, 'utf8'), privateKey)),
  };
}

function makeWorld(startTs = 1_700_000_000_000) {
  let t = startTs;
  const now = () => t;
  const market = createFixtureProvider({ now });
  const store = createStore({ file: null, now });
  const desk = createDesk({ store, market, now });
  const internship = createInternship({ store, desk, now });
  const proofs = createProofStore({ now });
  return {
    now, market, store, desk, internship, proofs,
    advance: (ms) => { t += ms; },
    get t() { return t; },
  };
}

/** A gentle sine spark: high 105, low 95, hourly swing ≈0.5% — a calm token at price 100. */
function waveSpark(points = 168) {
  return Array.from({ length: points }, (_, i) => 100 + 5 * Math.sin(i / 8));
}

function calmCoin(world, id, price = 100) {
  world.market.setCoin(id, { price, change24h: 1, spark: waveSpark() });
}

/** Sign a wallet in through the real proof flow; returns the address. */
function signIn(world, wallet) {
  const { message } = world.proofs.issueChallenge(wallet.address, 'test');
  const r = world.proofs.verify({ address: wallet.address, message, signature: wallet.sign(message) });
  world.store.accountFor(r.address);
  return r.address;
}

module.exports = { makeWallet, makeWorld, waveSpark, calmCoin, signIn };
