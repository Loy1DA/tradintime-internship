'use strict';
/**
 * Jack-of-all-trades item 4 (2026-12-18) — the trade journal's
 * review half: notes on any trade, a structured post-close
 * review (followed the plan? the lesson), and the read that
 * places the trader's own words beside the frozen plan, the
 * desk's plan verdict, and the close's findings. The journal
 * never creates an account — pre-season, a write from a
 * wallet with no account is refused as exactly that, and the
 * creation gate is untouched.
 */
const { createHarness } = require('./harness');
const { makeWorld, makeWallet, signIn, calmCoin, waveSpark } = require('./util');
const { createJournal } = require('../lib/journal');
const { buildApp, createServer } = require('../server');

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

async function run() {
  const h = createHarness('journal');

  // ---- The module over a real desk ledger -------------------------------------------------
  {
    const w = makeWorld();
    const addr = signIn(w, makeWallet());
    calmCoin(w, 'calm');
    const open = await w.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 500, targetPct: 0.2, stopPct: 0.1, reason: 'Setup' });
    w.market.setPrice('calm', 112);
    const close = await w.desk.closeTrade(addr, { positionId: w.store.accountFor(addr).positions[0].id, sellPct: 100 });
    const j = createJournal({ store: w.store, now: w.now });

    j.setNote(addr, { tradeId: open.id, note: 'Waited for the retest.' });
    j.setReview(addr, { tradeId: close.id, followedPlan: true, lesson: 'The plan worked because I let it.' });
    const read = j.read(addr);
    h.eq('both entries read back', read.entries.length, 2);
    const review = read.entries.find((e) => e.tradeId === close.id);
    h.eq('the review keeps the self-report', review.review.followedPlan, true);
    h.eq('…and the lesson', review.review.lesson, 'The plan worked because I let it.');
    h.check('the frozen plan rides beside the review (stops store negative, as the desk keeps them)', review.frozenPlan && Math.abs(review.frozenPlan.stopPct) === 0.1);
    h.check('the desk’s plan verdict rides too', typeof review.planVerdict === 'string' || review.planVerdict === null);
    const note = read.entries.find((e) => e.tradeId === open.id);
    h.eq('the open carries its note', note.note, 'Waited for the retest.');
    h.eq('an open carries no plan read (that belongs to closes)', note.frozenPlan, undefined);

    await h.throws('a review on an open is refused', () => j.setReview(addr, { tradeId: open.id, followedPlan: true, lesson: 'x' }), 'BAD_REQUEST');
    await h.throws('a note on a stranger’s trade id is refused', () => j.setNote(addr, { tradeId: 'trd_nope', note: 'x' }), 'NOT_FOUND');
    await h.throws('an over-long note is refused', () => j.setNote(addr, { tradeId: open.id, note: 'x'.repeat(2001) }), 'BAD_REQUEST');
    await h.throws('a wallet with no account cannot write', () => j.setNote('NoAccountWa11et11111111111111111111111111', { tradeId: open.id, note: 'x' }), 'NOT_FOUND');
    const empty = j.read('NoAccountWa11et11111111111111111111111111');
    h.eq('…and reads as honestly empty', empty.entries.length, 0);
  }

  // ---- The routes, and the gate ----------------------------------------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000 });
    app.market.setCoin('calm', { price: 100, change24h: 1, spark: waveSpark() });
    const http = await serve(app);
    const w = makeWallet();
    const noAuth = await http.get('/api/journal');
    h.eq('the journal refuses the unproven', noAuth.res.status, 401);
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const opened = await http.post('/api/trade/open', { coinId: 'calm', sizeUsd: 100, targetPct: 0.2, stopPct: 0.1, reason: 'Setup' }, cookie);
    h.eq('the fixture open lands', opened.res.status, 200);
    const noted = await http.post('/api/journal/note', { tradeId: opened.body.record.id, note: 'First entry.' }, cookie);
    h.eq('the note route answers', noted.res.status, 200);
    const read = await http.get('/api/journal', cookie);
    h.eq('the entry reads back over the route', read.body.entries.length, 1);
    await http.close();
  }
  {
    // Pre-season (the production gate): a proven wallet with no
    // account can read an empty journal but cannot write — and
    // the write creates nothing.
    const app = buildApp({ marketKind: 'fixture', dataFile: null, now: () => 1_700_000_000_000 });
    const http = await serve(app);
    const w = makeWallet();
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const read = await http.get('/api/journal', cookie);
    h.eq('pre-season journal reads empty', read.body.entries.length, 0);
    const write = await http.post('/api/journal/note', { tradeId: 'trd_anything', note: 'x' }, cookie);
    h.eq('pre-season journal write is refused (no account)', write.res.status, 404);
    h.eq('…and no account was created by the attempt', app.store.getAccount(w.address), null);
    await http.close();
  }

  return h.done();
}

module.exports = { run };
