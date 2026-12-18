'use strict';
/**
 * Jack-of-all-trades item 6 (2026-12-18) — the multi-wallet
 * Solana portfolio: linking is ownership-proven through the
 * standard challenge flow (the minted proof is revoked on the
 * spot — it opens no session), the combined book sums SOL and
 * merges holdings by mint with honest partial pricing, Mirror
 * reads stay per wallet, and nothing here creates an account —
 * pre-season, linking from an accountless wallet is refused.
 */
const { createHarness } = require('./harness');
const { createStore } = require('../lib/store');
const { createProofStore } = require('../lib/wallet/proof');
const { createPortfolio } = require('../lib/wallet/portfolio');
const { buildApp, createServer } = require('../server');
const { makeWallet } = require('./util');

function fakeWalletData(overviews) {
  return {
    overview: async (address) => {
      const ov = overviews[address];
      if (!ov) throw new Error('no read');
      return ov;
    },
  };
}
const ov = (sol, holdings) => ({
  balance: { lamports: sol * 1e9, sol }, holdings, activity: [],
  sources: { balance: 'helius', holdings: 'helius', activity: 'helius' },
  lookback: { days: 30, capped: false }, degraded: [],
});
const fakeMirror = { read: async (address) => ({ address, activity: null }) };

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
  const h = createHarness('portfolio');

  {
    let t = 1_700_000_000_000;
    const now = () => t;
    const store = createStore({ file: null, now });
    const proofs = createProofStore({ now });
    const primary = makeWallet();
    const second = makeWallet();
    store.accountFor(primary.address);
    const wallet = fakeWalletData({
      [primary.address]: ov(2, [{ mint: 'MintA', symbol: 'A', name: 'A', amount: 10, valueUsd: 100 }]),
      [second.address]: ov(3, [
        { mint: 'MintA', symbol: 'A', name: 'A', amount: 5, valueUsd: 50 },
        { mint: 'MintB', symbol: 'B', name: 'B', amount: 7, valueUsd: null },
      ]),
    });
    const pf = createPortfolio({ store, wallet, mirror: fakeMirror, proofs, now });

    const ch = proofs.issueChallenge(second.address);
    const out = pf.link(primary.address, { linkAddress: second.address, message: ch.message, signature: second.sign(ch.message) });
    h.eq('a proven wallet links', out.linkedWallets.join(','), second.address);
    h.eq('the link proof opened no lasting session', proofs._sizes().proofs, 0);

    const book = await pf.read(primary.address);
    h.eq('the book carries both wallets', book.combined.walletCount, 2);
    h.eq('SOL sums across wallets', book.combined.sol, 5);
    const a = book.combined.holdings.find((x) => x.mint === 'MintA');
    h.eq('holdings merge by mint, amounts summed', a.amount, 15);
    h.eq('…values summed when fully priced', a.valueUsd, 150);
    const b = book.combined.holdings.find((x) => x.mint === 'MintB');
    h.eq('an unpriced holding stays unpriced in the merge', b.valueUsd, null);
    h.eq('so the combined total is honestly withheld', book.combined.holdingsValueUsd, null);
    h.check('each wallet keeps its own Mirror read', book.wallets.every((w) => w.mirror && w.mirror.address === w.address));

    const ch2 = proofs.issueChallenge(second.address);
    await h.throws('a duplicate link is refused', () => pf.link(primary.address, { linkAddress: second.address, message: ch2.message, signature: second.sign(ch2.message) }), 'BAD_REQUEST');
    await h.throws('linking the primary to itself is refused', () => pf.link(primary.address, { linkAddress: primary.address, message: 'x', signature: 'x' }), 'BAD_REQUEST');
    const stranger = makeWallet();
    await h.throws('a wallet with no account cannot link', () => pf.link(stranger.address, { linkAddress: second.address, message: 'x', signature: 'x' }), 'NOT_FOUND');
    const un = pf.unlink(primary.address, { linkAddress: second.address });
    h.eq('unlink removes the wallet', un.linkedWallets.length, 0);
  }

  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000 });
    const http = await serve(app);
    const noAuth = await http.get('/api/wallet/portfolio');
    h.eq('the portfolio refuses the unproven', noAuth.res.status, 401);
    const w = makeWallet();
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const r = await http.get('/api/wallet/portfolio', cookie);
    h.eq('the portfolio answers (the primary read may degrade on fixture lanes)', r.res.status, 200);
    h.eq('one wallet in the book', r.body.combined.walletCount, 1);
    await http.close();
  }
  {
    // Pre-season: the portfolio of an accountless wallet is the
    // primary alone, and a link attempt creates nothing.
    const app = buildApp({ marketKind: 'fixture', dataFile: null, now: () => 1_700_000_000_000 });
    const http = await serve(app);
    const w = makeWallet();
    const other = makeWallet();
    const ch = await http.post('/api/auth/challenge', { address: w.address });
    const ver = await http.post('/api/auth/verify', { address: w.address, message: ch.body.message, signature: w.sign(ch.body.message) });
    const cookie = (ver.res.headers.get('set-cookie') || '').split(';')[0];
    const linkTry = await http.post('/api/wallet/link', { linkAddress: other.address, message: 'x', signature: 'x' }, cookie);
    h.eq('pre-season link is refused (no account)', linkTry.res.status, 404);
    h.eq('…creating nothing', app.store.getAccount(w.address), null);
    await http.close();
  }

  return h.done();
}

module.exports = { run };
