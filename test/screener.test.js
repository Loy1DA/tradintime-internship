'use strict';
/**
 * Jack-of-all-trades item 5 (2026-12-18) — the in-app screener:
 * the served universe filtered server-side (liquidity / cap /
 * volume floors), sorted (including by trending rank), with the
 * caller's watchlist stars when a session rides along. Public
 * like the markets list — looking was never gated; the proof
 * only adds stars. A confirmed-dead row screens as dead, never
 * hidden and never dressed as alive.
 */
const { createHarness } = require('./harness');
const { screen } = require('../lib/screener');
const { buildApp, createServer } = require('../server');
const { makeWallet, waveSpark } = require('./util');

const ROWS = [
  { id: 'big', symbol: 'BIG', name: 'Big', current_price: 100, price_change_percentage_24h: 5, market_cap: 900e6, volume24h: 50e6, liquidity: 8e6, source: 'fixture' },
  { id: 'mid', symbol: 'MID', name: 'Mid', current_price: 10, price_change_percentage_24h: -3, market_cap: 60e6, volume24h: 4e6, liquidity: 700e3, source: 'fixture' },
  { id: 'thin', symbol: 'THIN', name: 'Thin', current_price: 1, price_change_percentage_24h: 40, market_cap: 2e6, volume24h: 30e3, liquidity: 9e3, source: 'fixture' },
  { id: 'dead', symbol: 'DEAD', name: 'Dead', current_price: 0, price_change_percentage_24h: -100, market_cap: 0, volume24h: 0, liquidity: 0, source: 'dead-market' },
];
const TRENDING = new Map([['thin', 1], ['big', 2]]);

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
  const h = createHarness('screener');

  {
    const all = screen(ROWS, { trending: TRENDING, watchlist: ['mid'] });
    h.eq('the whole universe screens by default', all.total, 4);
    h.eq('trending ranks ride the rows', all.rows.find((r) => r.id === 'thin').trendingRank, 1);
    h.eq('watchlist stars ride for the owner', all.rows.find((r) => r.id === 'mid').watched, true);
    h.eq('…and only for the owner', all.rows.find((r) => r.id === 'big').watched, false);
    h.eq('a zero-priced row is labeled dead, not dropped', all.rows.find((r) => r.id === 'dead').dead, true);
  }
  {
    const floored = screen(ROWS, { trending: TRENDING, query: { minLiq: 100000 } });
    h.eq('a liquidity floor cuts the thin and the dead', floored.rows.map((r) => r.id).join(','), 'big,mid');
    const byTrend = screen(ROWS, { trending: TRENDING, query: { sort: 'trending' } });
    h.eq('the trending sort leads with rank 1', byTrend.rows[0].id, 'thin');
    const trendOnly = screen(ROWS, { trending: TRENDING, query: { trendingOnly: '1' } });
    h.eq('trending-only keeps only ranked rows', trendOnly.total, 2);
    const watch = screen(ROWS, { trending: TRENDING, watchlist: ['thin', 'dead'], query: { watchOnly: 'true' } });
    h.eq('watchlist-only keeps the stars, dead included and labeled', watch.rows.map((r) => `${r.id}:${r.dead}`).join(','), 'thin:false,dead:true');
    const capped = screen(ROWS, { trending: TRENDING, query: { limit: 2 } });
    h.eq('the limit cuts the page, not the total', `${capped.rows.length}/${capped.total}`, '2/4');
  }

  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000 });
    app.market.setCoin('calm', { price: 100, change24h: 1, spark: waveSpark() });
    app.market.setTrending(['calm']);
    const http = await serve(app);
    const pub = await http.get('/api/markets/screener?sort=trending');
    h.eq('the screener is public like the board', pub.res.status, 200);
    h.eq('the fixture coin screens with its rank', pub.body.rows[0].trendingRank, 1);
    h.eq('…unstared for a stranger', pub.body.rows[0].watched, false);
    const w = makeWallet();
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    await http.post('/api/watchlist', { coinId: 'calm' }, cookie);
    const mine = await http.get('/api/markets/screener?watchOnly=1', cookie);
    h.eq('signed in, watchlist-only returns the star', mine.body.rows.map((r) => r.id).join(','), 'calm');
    h.eq('…starred', mine.body.rows[0].watched, true);
    await http.close();
  }

  return h.done();
}

module.exports = { run };
