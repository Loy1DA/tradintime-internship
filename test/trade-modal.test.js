'use strict';
/**
 * Trade-ticket reset (regression, found in demo production 2026-12-13):
 * the trade-open modal did not clear its fields between opens, so a
 * second buy silently inherited the previous ticket's size/target/stop
 * — production watched it get rejected for insufficient cash. The fix
 * resets the three inputs inside openTradeBox, the open action itself,
 * so re-renders can never wipe a plan mid-typing.
 *
 * This suite loads the REAL public/app.js in a vm against a minimal
 * DOM stub and a routed fetch stub, and drives the desk the way a user
 * does: click Buy, type a plan, confirm, click Buy again. No browser,
 * no network, no live key, ever.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./harness');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- minimal DOM ----------
function makeEl(id, startsHidden) {
  const classes = new Set(startsHidden ? ['hidden'] : []);
  const el = {
    id, value: '', textContent: '', innerHTML: '', dataset: {}, handlers: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); }
        else if (force) classes.add(c); else classes.delete(c);
      },
    },
    addEventListener: (ev, fn) => { (el.handlers[ev] = el.handlers[ev] || []).push(fn); },
    async click() { for (const fn of el.handlers.click || []) await fn(); },
  };
  return el;
}

const COIN_A = {
  id: 'coin-a', name: 'Alpha', symbol: 'alp', current_price: 10,
  price_change_percentage_24h: 1.5, source: 'jupiter',
  risk: { band: 'Good', score: 12, flags: [], fetchedAt: null },
};
const COIN_B = {
  id: 'coin-b', name: 'Beta', symbol: 'bet', current_price: 2,
  price_change_percentage_24h: -1, source: 'coingecko', risk: null,
};

function loadDesk() {
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, ['trade-modal', 'privy-box', 'privy-code-row'].includes(id)));
    return els.get(id);
  };
  const buyButtons = [COIN_A, COIN_B].map((c) => {
    const b = makeEl(`buy-${c.id}`, false);
    b.dataset.buy = c.id;
    return b;
  });
  const tradeOpens = [];
  const alerts = [];
  const lean = {};
  for (let i = 1; i <= 5; i++) lean[i] = { name: `input ${i}`, findings: 0, pointsAtRisk: 0 };

  const routes = {
    '/api/health': () => ({ privyAppId: null, providers: ['phantom'] }),
    '/api/auth/session': () => ({ proven: true, address: 'TestAddress1111111111111111111111111111' }),
    '/api/account': () => ({ status: 'intern', attempt: 1, cash: 10000, realized: 0, positions: [] }),
    '/api/markets': () => ({ markets: [COIN_A, COIN_B] }),
    '/api/internship/notebook': () => ({ attempt: 1, opens: 0, closes: 0, lean, findings: [] }),
    '/api/wallet/overview': () => ({ balance: { sol: 1.25 }, sources: {}, holdings: [], activity: [], degraded: [], lookback: null }),
    '/api/trade/open': (opts) => { tradeOpens.push(JSON.parse(opts.body)); return { record: { findings: [] } }; },
  };
  const fetchStub = async (url, opts = {}) => {
    const route = routes[url];
    if (!route) throw new Error(`unstubbed fetch ${url}`);
    return { ok: true, status: 200, json: async () => route(opts) };
  };

  const documentStub = {
    getElementById: getEl,
    querySelectorAll: (sel) => (sel === '[data-buy]' ? buyButtons : []),
  };
  const sandbox = {
    document: documentStub, window: {}, fetch: fetchStub, console,
    alert: (msg) => alerts.push(String(msg)),
    setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'app.js' });
  return { ctx, getEl, buyButtons, tradeOpens, alerts };
}

async function run() {
  const h = createHarness('trade-modal');
  const { ctx, getEl, buyButtons, tradeOpens, alerts } = loadDesk();

  // The desk boots signed-in (the boot IIFE refreshes); wait until the
  // markets render has wired the Buy buttons.
  for (let i = 0; i < 100 && !(buyButtons[0].handlers.click || []).length; i++) await tick(10);
  h.check('desk booted and Buy buttons are wired', (buyButtons[0].handlers.click || []).length > 0);

  const size = () => getEl('tm-size').value;
  const target = () => getEl('tm-target').value;
  const stop = () => getEl('tm-stop').value;
  const modalHidden = () => getEl('trade-modal').classList.contains('hidden');

  // --- first open: fill the ticket the way production did ---
  await buyButtons[0].click();
  h.check('first open shows the modal', !modalHidden());
  h.check('first open is titled for Alpha', getEl('tm-title').textContent.includes('Alpha'));
  h.check('the RugCheck badge still renders in the ticket', getEl('tm-risk').innerHTML.includes('RugCheck'));
  getEl('tm-size').value = '500';
  getEl('tm-target').value = '20';
  getEl('tm-stop').value = '10';

  // A re-render (markets refresh) must NOT wipe a half-typed plan —
  // the reset is scoped to the open action, nothing else.
  ctx.renderMarkets();
  h.eq('re-render leaves the typed size alone', size(), '500');
  h.eq('re-render leaves the typed target alone', target(), '20');
  h.eq('re-render leaves the typed stop alone', stop(), '10');

  // --- confirm: the plan freezes exactly as typed ---
  await getEl('tm-confirm').click();
  await tick(50);
  h.eq('one trade reached the server', tradeOpens.length, 1);
  h.eq('first trade is for coin-a', tradeOpens[0] && tradeOpens[0].coinId, 'coin-a');
  h.eq('first trade size recorded as typed', tradeOpens[0] && tradeOpens[0].sizeUsd, 500);
  h.eq('first trade target recorded as typed (20% → 0.2)', tradeOpens[0] && tradeOpens[0].targetPct, 0.2);
  h.eq('first trade stop recorded as typed (10% → 0.1)', tradeOpens[0] && tradeOpens[0].stopPct, 0.1);

  // --- THE REGRESSION: a second open starts pristine ---
  await buyButtons[1].click();
  h.check('second open is titled for Beta', getEl('tm-title').textContent.includes('Beta'));
  h.eq('second open starts with an EMPTY size', size(), '');
  h.eq('second open starts with an EMPTY target', target(), '');
  h.eq('second open starts with an EMPTY stop', stop(), '');

  // --- re-opening the SAME token after cancelling is pristine too ---
  getEl('tm-size').value = '250';
  getEl('tm-target').value = '5';
  await getEl('tm-cancel').click();
  h.check('cancel hides the modal', modalHidden());
  await buyButtons[1].click();
  h.eq('re-open of the same token starts with an EMPTY size', size(), '');
  h.eq('re-open of the same token starts with an EMPTY target', target(), '');
  h.eq('re-open of the same token starts with an EMPTY stop', stop(), '');

  // --- and the fresh ticket still trades on its own terms ---
  getEl('tm-size').value = '100';
  await getEl('tm-confirm').click();
  await tick(50);
  h.eq('the second ticket reached the server', tradeOpens.length, 2);
  h.eq('second trade is for coin-b', tradeOpens[1] && tradeOpens[1].coinId, 'coin-b');
  h.eq('second trade size is its own (100, not an inherited 500)', tradeOpens[1] && tradeOpens[1].sizeUsd, 100);
  h.eq('second trade target is null (left blank)', tradeOpens[1] && tradeOpens[1].targetPct, null);
  h.eq('second trade stop is null (left blank)', tradeOpens[1] && tradeOpens[1].stopPct, null);
  h.eq('no error alerts fired along the way', alerts.length, 0);

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
