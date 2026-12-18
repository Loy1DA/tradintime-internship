'use strict';
/**
 * Jack-of-all-trades item 1 (2026-12-18) — position sizing +
 * portfolio risk: the calculator's arithmetic against the canon
 * bands the grade enforces (≤1% disciplined, 1–2% stretched,
 * over 2% reckless — detectors' own thresholds), the open-book
 * risk read at the desk's marks, and the routes' proof gate.
 * The tool is arithmetic only: it writes nothing and the
 * pre-season gate is untouched (both routes are reads).
 */
const { createHarness } = require('./harness');
const { sizeForRisk, portfolioRisk, riskBand } = require('../lib/sizing');
const { buildApp, createServer } = require('../server');
const { makeWallet } = require('./util');

async function serve(app) {
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body, cookie) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body || {}) });
    return { res, body: await res.json().catch(() => ({})) };
  };
  const get = async (p, cookie) => {
    const res = await fetch(base + p, { headers: { ...(cookie ? { cookie } : {}) } });
    return { res, body: await res.json().catch(() => ({})) };
  };
  return { post, get, close: () => new Promise((r) => server.close(r)) };
}

async function phantomVerify(http, w) {
  const ch = await http.post('/api/auth/challenge', { address: w.address });
  const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
  return (ver.res.headers.get('set-cookie') || '').split(';')[0];
}

async function run() {
  const h = createHarness('sizing');

  // ---- The calculator's arithmetic ------------------------------------------------
  {
    // $10,000 equity, risk 1%, entry 100, stop 90 → $100 at risk,
    // $10 per unit of distance → 10 units → $1,000 size.
    const r = sizeForRisk({ equityUsd: 10000, riskPct: 1, entryPrice: 100, stopPrice: 90 });
    h.eq('risk dollars are the named % of equity', r.riskUsd, 100);
    h.eq('qty covers the risk across the stop distance', r.qty, 10);
    h.eq('size is qty × entry', r.sizeUsd, 1000);
    h.eq('a 1% choice lands inside the rule', r.band, 'inside');
  }
  {
    // The desk plan's own unit: stopPct instead of a stop price.
    const r = sizeForRisk({ equityUsd: 10000, riskPct: 2, entryPrice: 50, stopPct: 10 });
    h.eq('stopPct derives the stop', r.stopPrice, 45);
    h.eq('a 2% choice is the edge band', r.band, 'edge');
    h.eq('risk dollars at 2%', r.riskUsd, 200);
  }
  {
    h.eq('over 2% is the over band', riskBand(2.5).band, 'over');
    h.eq('exactly 1% is still inside', riskBand(1).band, 'inside');
    await h.throws('a stop above the entry is refused in words', () => sizeForRisk({ equityUsd: 1000, riskPct: 1, entryPrice: 100, stopPrice: 110 }), 'BAD_REQUEST');
    await h.throws('no stop at all is refused', () => sizeForRisk({ equityUsd: 1000, riskPct: 1, entryPrice: 100 }), 'BAD_REQUEST');
    await h.throws('a zero risk choice is refused', () => sizeForRisk({ equityUsd: 1000, riskPct: 0, entryPrice: 100, stopPrice: 90 }), 'BAD_REQUEST');
  }

  // ---- Open-book risk ---------------------------------------------------------------
  {
    const out = portfolioRisk({
      equityUsd: 10000,
      positions: [
        { id: 'p1', coinId: 'a', symbol: 'A', qty: 10, entryPrice: 100, currentPrice: 110, value: 1100, plan: { stopPct: -0.1 } },
        { id: 'p2', coinId: 'b', symbol: 'B', qty: 5, entryPrice: 200, currentPrice: 190, value: 950, plan: null },
      ],
    });
    h.eq('a stopped position risks size × stop distance (the grade’s measure)', out.positions[0].riskUsd, 100);
    h.eq('the stored negative stop fraction reads back as a positive %', out.positions[0].stopPct, 10);
    h.eq('an unstopped position risks its full value', out.positions[1].riskUsd, 950);
    h.eq('…and is flagged unstopped', out.positions[1].unstopped, true);
    h.eq('the book total adds both', out.totalRiskUsd, 1050);
    h.eq('the unstopped value is named separately', out.unstoppedValue, 950);
  }

  // ---- The routes ---------------------------------------------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000 });
    const http = await serve(app);
    const w = makeWallet();
    const noAuth = await http.post('/api/desk/sizing', { riskPct: 1, entryPrice: 100, stopPrice: 90, equityUsd: 10000 });
    h.eq('sizing refuses the unproven', noAuth.res.status, 401);
    const cookie = await phantomVerify(http, w);
    const r = await http.post('/api/desk/sizing', { riskPct: 1, entryPrice: 100, stopPrice: 90, equityUsd: 10000 }, cookie);
    h.eq('sizing answers the proven', r.res.status, 200);
    h.eq('…with the arithmetic', r.body.sizeUsd, 1000);
    const risk = await http.get('/api/desk/risk', cookie);
    h.eq('book risk answers', risk.res.status, 200);
    h.eq('a fresh account has no open book', risk.body.positions.length, 0);
    await http.close();
  }

  return h.done();
}

module.exports = { run };
