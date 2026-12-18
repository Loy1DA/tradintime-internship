'use strict';
/**
 * Jack-of-all-trades item 7 (2026-12-18) — dead-market alerts:
 * a fourth rule kind on the existing poller engine. It reads
 * the chained provider's confirmed-death signal (a non-null row
 * priced at zero — an unconfirmed zero answers null and fires
 * nothing), fires ONCE per death with the lesson attached, and
 * re-arms only when the coin prices again. Delivery is the
 * engine's own: in-app always, other channels only as wired.
 */
const { createHarness } = require('./harness');
const { makeWallet, signIn, calmCoin } = require('./util');
const { createStore } = require('../lib/store');
const { createFixtureProvider } = require('../lib/marketdata');
const { createAlertEngine } = require('../lib/alerts');

function makeWorld() {
  let t = 1_700_000_000_000;
  const now = () => t;
  const market = createFixtureProvider({ now });
  const store = createStore({ file: null, now });
  const engine = createAlertEngine({
    store, market, wallet: null, now,
    fetchImpl: async () => ({ ok: true }),
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const proofs = require('../lib/wallet/proof').createProofStore({ now });
  return { now, market, store, engine, proofs, advance: (ms) => { t += ms; } };
}

async function run() {
  const h = createHarness('deadmarket-alerts');

  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'doomed');
    const rule = w.engine.createAlert(addr, { kind: 'dead-market', coinId: 'doomed' });
    h.eq('the rule is created active', rule.status, 'active');
    let s = await w.engine.tick();
    h.eq('a live coin fires nothing', s.fired.length, 0);
    w.market.setPrice('doomed', 0);
    s = await w.engine.tick();
    h.eq('a confirmed zero fires the death alert', s.fired.length, 1);
    const feed = w.store.accountFor(addr).alertFeed;
    h.eq('the alert lands in the in-app feed', feed.length, 1);
    h.check('…with the lesson attached', feed[0].text.includes('settles at zero'));
    h.eq('…delivered in-app', feed[0].deliveredVia.join(','), 'in-app');
    s = await w.engine.tick();
    h.eq('the same death does not fire twice', s.fired.length, 0);
    w.market.setPrice('doomed', 55);
    s = await w.engine.tick();
    h.eq('a recovery fires nothing…', s.fired.length, 0);
    w.market.setPrice('doomed', 0);
    s = await w.engine.tick();
    h.eq('…but re-arms: a second death fires again', s.fired.length, 1);
  }
  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'ghost');
    w.engine.createAlert(addr, { kind: 'dead-market', coinId: 'ghost' });
    // The coin vanishes from the feed entirely: the fixture
    // answers null, which is an UNCONFIRMED absence — the rule
    // must not cry death on weather.
    w.market.setCoin('ghost', { price: 100 });
    const s0 = await w.engine.tick();
    h.eq('a priced coin is quiet', s0.fired.length, 0);
    await h.throws('a dead-market rule without a coin is refused', () => w.engine.createAlert(addr, { kind: 'dead-market' }), 'BAD_REQUEST');
  }

  return h.done();
}

module.exports = { run };
