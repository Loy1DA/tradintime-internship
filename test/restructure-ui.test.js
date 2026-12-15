'use strict';
/**
 * The desk's new client behaviors (restructure, 2026-12-15), driven
 * through the REAL public/app.js in a vm against a DOM stub — the
 * trade-modal suite's harness shape: a placed buy closes the ticket,
 * the backdrop dismisses it, the token detail always has its back
 * button, closed positions render from the ledger, pre-buy flags
 * land on the ticket, and the What's Cooking / New launches toggles
 * open their surfaces on demand.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./harness');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEl(id, startsHidden) {
  const classes = new Set(startsHidden ? ['hidden'] : []);
  const el = {
    id, value: '', textContent: '', innerHTML: '', dataset: {}, handlers: {}, disabled: false,
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
        else if (force) classes.add(c); else classes.delete(c);
      },
    },
    setAttribute: (k, v) => { el.dataset[k] = v; },
    addEventListener: (ev, fn) => { (el.handlers[ev] = el.handlers[ev] || []).push(fn); },
    async click() { for (const fn of el.handlers.click || []) await fn({ target: el }); },
  };
  return el;
}

const COIN_A = {
  id: 'coin-a', name: 'Alpha', symbol: 'alp', current_price: 10,
  price_change_percentage_24h: 1.5, source: 'jupiter',
  risk: { band: 'Good', score: 12, flags: [], fetchedAt: null },
};
const LAUNCH = {
  id: 'wire-mint', name: 'Wire Fresh', symbol: 'wire', current_price: 0.5,
  price_change_percentage_24h: 90, source: 'dexscreener', newLaunch: true, launchedAt: Date.now() - 30 * 60000,
};
const PAIRLESS = {
  id: 'pairless-mint', name: 'pairless-mint', symbol: '', current_price: null,
  price_change_percentage_24h: null, source: 'dexscreener', newLaunch: true, launchedAt: null,
  viewOnly: true, viewOnlyReason: 'No trading pair yet — this launch has no live price to trade against.',
};

function loadDesk() {
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, ['trade-modal', 'privy-box', 'privy-code-row', 'desk-cooking', 'token-detail'].includes(id)));
    return els.get(id);
  };
  const buyButton = makeEl('buy-coin-a', false);
  buyButton.dataset.buy = 'coin-a';
  const detailButton = makeEl('detail-coin-a', false);
  detailButton.dataset.detail = 'coin-a';
  const tradeOpens = [];
  const alerts = [];
  const lean = {};
  for (let i = 1; i <= 5; i++) lean[i] = { name: `input ${i}`, findings: 0, pointsAtRisk: 0 };

  const routes = {
    '/api/health': () => ({ privyAppId: null, providers: ['phantom'] }),
    '/api/auth/session': () => ({ proven: true, address: 'TestAddress1111111111111111111111111111' }),
    '/api/account': () => ({
      status: 'intern', attempt: 1, cash: 10000, realized: 0, positions: [],
      season: { preseason: true, opensAt: '2027-01-04T05:00:00.000Z', opensLabel: 'January 4, 2027', canTrade: false, operator: false },
    }),
    '/api/markets': () => ({ markets: [COIN_A] }),
    '/api/markets/launches': () => ({ markets: [LAUNCH, PAIRLESS] }),
    '/api/whats-cooking': () => ({
      coins: [{ id: 'coin-a', name: 'Alpha', symbol: 'alp', rank: 1, change24h: 12.5, freshness: "Everybody's already eating" }],
      labelBasis: 'rank', fetchedAt: new Date().toISOString(),
    }),
    '/api/trades': () => ({
      trades: [
        { id: 'tr_1_1', attempt: 1, type: 'open', coinId: 'coin-a', symbol: 'alp', name: 'Alpha', sizeUsd: 100, price: 10, qty: 10 },
        { id: 'tr_1_2', attempt: 1, type: 'close', coinId: 'coin-a', symbol: 'alp', name: 'Alpha', price: 12, qty: 10, entrySizeUsd: 100, pnl: 20, fullExit: true, sellPct: 100, planVerdict: 'on plan' },
      ],
    }),
    '/api/internship/notebook': () => ({ attempt: 1, opens: 1, closes: 1, lean, findings: [] }),
    '/api/wallet/overview': () => ({ balance: { sol: 1.25 }, sources: {}, holdings: [], activity: [], degraded: [], lookback: null }),
    '/api/trade/preview': () => ({
      findings: [{ id: 'oversized', input: 1, points: 4, text: '⚑ Oversized position — this trade is 50% of your whole account in one token.' }],
      price: 10,
      insiderFlags: ['RugCheck insider check: 3 insider networks (120 linked wallets) still hold 4.25% of supply.'],
    }),
    '/api/trade/open': (opts) => { tradeOpens.push(JSON.parse(opts.body)); return { record: { findings: [] } }; },
  };
  const fetchStub = async (url, opts = {}) => {
    const route = routes[url];
    if (!route) throw new Error(`unstubbed fetch ${url}`);
    return { ok: true, status: 200, json: async () => route(opts) };
  };
  const documentStub = {
    getElementById: getEl,
    querySelectorAll: (sel) => (sel === '[data-buy]' ? [buyButton] : sel === '[data-detail]' ? [detailButton] : []),
  };
  const sandbox = {
    document: documentStub, window: {}, fetch: fetchStub, console,
    alert: (msg) => alerts.push(String(msg)),
    setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'app.js' });
  return { ctx, getEl, buyButton, detailButton, tradeOpens, alerts };
}

async function run() {
  const h = createHarness('restructure-ui');
  const { ctx, getEl, buyButton, detailButton, tradeOpens, alerts } = loadDesk();

  for (let i = 0; i < 100 && !(buyButton.handlers.click || []).length; i++) await tick(10);
  h.check('desk booted and Buy is wired', (buyButton.handlers.click || []).length > 0);

  // The pre-season banner shows on the desk's face.
  h.check('the pre-season banner is up for a regular user',
    getEl('season-banner').innerHTML.includes('Paper Cycle 1 opens January 4, 2027') && !getEl('season-banner').classList.contains('hidden'));

  // Closed positions render from the ledger.
  h.check('closed positions render from the trade ledger',
    getEl('closed-positions').innerHTML.includes('Alpha') && getEl('closed-positions').innerHTML.includes('on plan'));
  h.check('the closed row carries its realized P&L', getEl('closed-positions').innerHTML.includes('$20.00'));

  // --- the buy flow: flags first, then the ticket closes on success ---
  const modalHidden = () => getEl('trade-modal').classList.contains('hidden');
  await buyButton.click();
  h.check('the ticket opens', !modalHidden());
  await tick(20);
  h.check('insider-network facts land on the ticket before any size is typed',
    getEl('tm-flags').innerHTML.includes('insider networks') &&
    getEl('tm-flags').innerHTML.includes('still hold 4.25% of supply'));
  getEl('tm-size').value = '5000';
  await ctx.previewFlags();
  h.check('pre-buy flags land on the ticket with their numbers',
    getEl('tm-flags').innerHTML.includes('Oversized position') && getEl('tm-flags').innerHTML.includes('50%'));
  h.check('the flags are labeled advisory, not blocks', getEl('tm-flags').innerHTML.includes('warnings, not blocks'));
  await getEl('tm-confirm').click();
  await tick(30);
  h.eq('the buy reached the server', tradeOpens.length, 1);
  h.check('a placed buy CLOSES the ticket', modalHidden());

  // --- the backdrop dismisses the ticket without buying ---
  await buyButton.click();
  h.check('the ticket reopens', !modalHidden());
  const modal = getEl('trade-modal');
  for (const fn of modal.handlers.click || []) await fn({ target: getEl('tm-title') });
  h.check('a click INSIDE the box does not close it', !modalHidden());
  for (const fn of modal.handlers.click || []) await fn({ target: modal });
  h.check('a click on the backdrop closes it', modalHidden());
  h.eq('the backdrop click bought nothing', tradeOpens.length, 1);

  // --- token detail: open it, and the way back is right there ---
  await detailButton.click();
  h.check('the token detail opens', !getEl('token-detail').classList.contains('hidden'));
  h.check('the markets list steps aside for the detail', getEl('markets-wrap').classList.contains('hidden'));
  h.check('the detail shows the token', getEl('td-body').innerHTML.includes('Alpha'));
  await getEl('td-back').click();
  h.check('the back button closes the detail', getEl('token-detail').classList.contains('hidden'));
  h.check('the back button restores the markets list', !getEl('markets-wrap').classList.contains('hidden'));

  // --- What's Cooking at the desk: behind the toggle ---
  h.check('the desk board starts closed', getEl('desk-cooking').classList.contains('hidden'));
  await getEl('cooking-toggle').click();
  await tick(30);
  h.check('the toggle opens the board', !getEl('desk-cooking').classList.contains('hidden'));
  h.check('the desk board is the same feed', getEl('desk-cooking').innerHTML.includes('Alpha') && getEl('desk-cooking').innerHTML.includes('already eating'));
  h.check('the standing line rides the desk board', getEl('desk-cooking').innerHTML.includes('not what to buy'));

  // --- New launches: the toggle swaps in the launch wire ---
  await getEl('launches-toggle').click();
  await tick(30);
  h.check('the launch wire renders', getEl('markets').innerHTML.includes('Wire Fresh'));
  h.check('launches are stamped NEW LAUNCH with an age', getEl('markets').innerHTML.includes('NEW LAUNCH') && getEl('markets').innerHTML.includes('old'));
  h.check('a pairless launch reads view-only, never buyable', getEl('markets').innerHTML.includes('View only'));
  await getEl('launches-toggle').click();
  await tick(30);
  h.check('toggling back restores the list', getEl('markets').innerHTML.includes('Alpha'));

  h.eq('no error alerts fired along the way', alerts.length, 0);
  return h.done();
}

module.exports = { run };
if (require.main === module) run();
