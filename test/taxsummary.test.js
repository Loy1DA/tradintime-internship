'use strict';
/**
 * Jack-of-all-trades item 2 (2026-12-18) — the formatted tax
 * summary over the existing ledger export: per-UTC-year proceeds,
 * cost basis (proceeds − realized P&L, the ledger's own numbers),
 * wins/losses counted separately, and the export route's new
 * summary/txt formats riding the same proof gate as the CSV.
 */
const { createHarness } = require('./harness');
const { summarizeTrades, formatTaxSummary } = require('../lib/taxsummary');
const { buildApp, createServer } = require('../server');
const { makeWallet } = require('./util');

async function serve(app) {
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p, cookie) => {
    const res = await fetch(base + p, { headers: { ...(cookie ? { cookie } : {}) } });
    return { res, text: await res.text() };
  };
  const post = async (p, body, cookie) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
    return { res, body: await res.json().catch(() => ({})) };
  };
  return { get, post, close: () => new Promise((r) => server.close(r)) };
}

async function run() {
  const h = createHarness('taxsummary');

  const trades = [
    { ts: Date.UTC(2026, 0, 10), type: 'open', coinId: 'a', symbol: 'A', sizeUsd: 1000 },
    { ts: Date.UTC(2026, 1, 1), type: 'close', coinId: 'a', symbol: 'A', sizeUsd: 1200, pnl: 200 },
    { ts: Date.UTC(2026, 2, 1), type: 'close', coinId: 'b', symbol: 'B', sizeUsd: 700, pnl: -300 },
    { ts: Date.UTC(2026, 3, 1), type: 'close', coinId: 'c', symbol: 'C', sizeUsd: 500, pnl: 0 },
    { ts: Date.UTC(2025, 5, 1), type: 'close', coinId: 'd', symbol: 'D', sizeUsd: 250, pnl: 50 },
  ];
  {
    const s = summarizeTrades(trades);
    h.eq('years sort newest first', s.years.map((y) => y.year).join(','), '2026,2025');
    const y = s.years[0];
    h.eq('closes counted', y.closes, 3);
    h.eq('wins and losses counted separately', `${y.wins}/${y.losses}/${y.breakeven}`, '1/1/1');
    h.eq('proceeds sum the closes', y.proceeds, 2400);
    h.eq('cost basis is proceeds minus realized', y.costBasis, 2500);
    h.eq('realized is the pnl sum', y.realizedPnl, -100);
    h.eq('gross gains and losses stay separate', `${y.grossGains}/${y.grossLosses}`, '200/-300');
    h.eq('best and worst closes are named', `${y.bestClose.symbol}/${y.worstClose.symbol}`, 'A/B');
    h.eq('opens are counted, never realized', s.opens, 1);
    h.eq('the totals roll up', s.totals.realizedPnl, -50);
    const txt = formatTaxSummary(s, 'WalletX');
    h.check('the text document names its convention', txt.includes('Records, not tax advice'));
    h.check('the text document carries the year line', txt.includes('2026: 3 close(s)'));
  }
  {
    const s = summarizeTrades([]);
    h.eq('an empty ledger summarizes empty', s.years.length, 0);
    h.check('…and the document says so', formatTaxSummary(s, 'W').includes('No closed trades yet'));
  }

  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000 });
    const http = await serve(app);
    const w = makeWallet();
    const noAuth = await http.get('/api/trades/export?format=summary');
    h.eq('the summary refuses the unproven', noAuth.res.status, 401);
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const sum = await http.get('/api/trades/export?format=summary', cookie);
    h.eq('the summary answers the proven', sum.res.status, 200);
    const parsed = JSON.parse(sum.text);
    h.eq('a fresh ledger summarizes to zero closes', parsed.totals.closes, 0);
    const txt = await http.get('/api/trades/export?format=txt', cookie);
    h.eq('the txt format is a document', txt.res.headers.get('content-type').includes('text/plain'), true);
    h.check('…attached as a file', (txt.res.headers.get('content-disposition') || '').includes('tradintime-tax-summary.txt'));
    await http.close();
  }

  return h.done();
}

module.exports = { run };
