'use strict';
/**
 * Baseline block 7 (server half) — slippage simulation in paper
 * fills, unrealised PnL marking, the Fear & Greed lane, and the
 * ledger export. Slippage law: a row WITH a liquidity figure
 * fills off-quote by its band and the record discloses it; a row
 * with none fills at the quote exactly (the desk invents no cost
 * it cannot see) — which is why every pre-baseline desk test,
 * written against liquidity-less fixtures, still passes untouched.
 */
const { createHarness } = require('./harness');
const { makeWallet, signIn, calmCoin } = require('./util');
const { createStore } = require('../lib/store');
const { createFixtureProvider } = require('../lib/marketdata');
const { createDesk } = require('../lib/desk');
const { createFearGreed } = require('../lib/feargreed');
const { buildApp, createServer } = require('../server');

async function run() {
  const h = createHarness('speedpack');

  // ---- Slippage bands + fill math ---------------------------------------------------
  {
    let t = 1_700_000_000_000;
    const now = () => t;
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    const desk = createDesk({ store, market, now });
    h.eq('no liquidity figure → no invented slippage', desk.slippagePctFor({}), null);
    h.eq('deep pool band', desk.slippagePctFor({ liquidity: 5_000_000 }), 0.1);
    h.eq('mid pool band', desk.slippagePctFor({ liquidity: 250_000 }), 0.5);
    h.eq('thin pool band', desk.slippagePctFor({ liquidity: 20_000 }), 1.5);
    h.eq('puddle band', desk.slippagePctFor({ liquidity: 500 }), 3);
  }
  {
    let t = 1_700_000_000_000;
    const now = () => t;
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    const desk = createDesk({ store, market, now });
    const { createProofStore } = require('../lib/wallet/proof');
    const proofs = createProofStore({ now });
    const world = { proofs, store };
    const addr = signIn(world, makeWallet());
    market.setCoin('thin', { price: 100, change24h: 0, liquidity: 20_000 });
    const rec = await desk.openTrade(addr, { coinId: 'thin', sizeUsd: 1000 });
    h.eq('the buy fills above the quote by the band', rec.price, 101.5);
    h.eq('the record discloses the slippage', rec.slippagePct, 1.5);
    const pos = store.accountFor(addr).positions[0];
    h.eq('the position is carried at the fill', pos.entryPrice, 101.5);
    market.setPrice('thin', 100);
    const close = await desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    h.eq('the sell fills below the quote by the band', close.price, 98.5);
    h.eq('the round trip cost is real money on the record', close.pnl, -29.56);
    // A liquidity-less row still fills at the quote, exactly.
    calmCoin({ market }, 'calm');
    const clean = await desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500 });
    h.eq('a liquidity-less row fills at the quote', clean.price, 100);
    h.eq('and carries no slippage field', 'slippagePct' in clean, false);
    const preview = await desk.previewOpen(addr, { coinId: 'thin', sizeUsd: 100 });
    h.eq('the preview quotes the expected slippage', preview.slippagePct, 1.5);
  }

  // ---- Unrealised marking --------------------------------------------------------------
  {
    let t = 1_700_000_000_000;
    const now = () => t;
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    const desk = createDesk({ store, market, now });
    const { createProofStore } = require('../lib/wallet/proof');
    const proofs = createProofStore({ now });
    const addr = signIn({ proofs, store }, makeWallet());
    calmCoin({ market }, 'calm');
    await desk.openTrade(addr, { coinId: 'calm', sizeUsd: 1000 });
    market.setPrice('calm', 110);
    const marked = await desk.markPositions(addr);
    h.eq('the mark carries the current price', marked[0].currentPrice, 110);
    h.eq('unrealised PnL is computed', marked[0].unrealisedPnl, 100);
    h.eq('unrealised % is computed', marked[0].unrealisedPct, 10);
    h.eq('the stored position is NOT written by the mark', 'currentPrice' in store.accountFor(addr).positions[0], false);
  }

  // ---- Fear & Greed lane ------------------------------------------------------------------
  {
    let calls = 0;
    const okFetch = async () => {
      calls += 1;
      return { ok: true, json: async () => ({ data: [{ value: '23', value_classification: 'Extreme Fear' }] }) };
    };
    let t = 1_000;
    const lane = createFearGreed({ fetchImpl: okFetch, now: () => t });
    const first = await lane.read();
    h.eq('the index reads', first.value, 23);
    h.eq('the classification rides along', first.classification, 'Extreme Fear');
    t += 30 * 60_000;
    await lane.read();
    h.eq('inside the hour it is cached', calls, 1);
    const down = createFearGreed({ fetchImpl: async () => ({ ok: false, status: 503 }), now: () => t });
    const miss = await down.read();
    h.eq('a failed read is honestly unavailable', miss.available, false);
  }

  // ---- Export + sentiment over HTTP ----------------------------------------------------------
  {
    const app = buildApp({
      marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000,
      fearGreed: { read: async () => ({ available: true, stale: false, value: 41, classification: 'Fear', at: 1 }) },
    });
    app.market.setCoin('calm', { price: 100, change24h: 0, spark: [100, 100, 100, 100, 100, 100, 100, 100] });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const fng = await (await fetch(`${base}/api/sentiment/fear-greed`)).json();
      h.eq('the sentiment route serves the meter', fng.value, 41);
      const wallet = makeWallet();
      const ch = await (await fetch(`${base}/api/auth/challenge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: wallet.address }) })).json();
      const ver = await fetch(`${base}/api/auth/verify`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: wallet.address, message: ch.message, signature: wallet.sign(ch.message) }),
      });
      const cookie = ver.headers.get('set-cookie').split(';')[0];
      const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
      await post('/api/trade/open', { coinId: 'calm', sizeUsd: 250, reason: 'Planned' });
      const csvRes = await fetch(`${base}/api/trades/export?format=csv`, { headers: { cookie } });
      const csv = await csvRes.text();
      h.eq('the export downloads as an attachment', /attachment/.test(csvRes.headers.get('content-disposition') || ''), true);
      h.check('the CSV carries the header + the trade', csv.includes('type,coinId') && csv.includes('open,calm'));
      h.check('the CSV carries the journal reason', csv.includes('Planned'));
      const json = await (await fetch(`${base}/api/trades/export?format=json`, { headers: { cookie } })).json();
      h.eq('the JSON export carries the ledger', json.trades.length, 1);
      const noProof = await fetch(`${base}/api/trades/export`);
      h.eq('the export is proof-gated', noProof.status, 401);
      const account = await (await fetch(`${base}/api/account`, { headers: { cookie } })).json();
      h.eq('the account view marks positions', account.positions[0].unrealisedPnl, 0);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
