'use strict';
/**
 * Baseline blocks 5 + 7 (client half), through the real app.js:
 * the launch board's lifecycle columns and filters, the journal,
 * the Fear & Greed meter, the unrealised column, 1-click preset
 * buys, ticket sizing + reason chips, screener filters, hotkeys,
 * and the due-diligence panel rendering its route's answer.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./harness');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEl(id, startsHidden) {
  const classes = new Set(startsHidden ? ['hidden'] : []);
  const el = {
    id, value: '', textContent: '', innerHTML: '', dataset: {}, handlers: {}, disabled: false, focused: false,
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
    getAttribute: (k) => el.dataset[k],
    addEventListener: (ev, fn) => { (el.handlers[ev] = el.handlers[ev] || []).push(fn); },
    focus() { el.focused = true; },
    async click() { for (const fn of [...(el.handlers.click || [])]) await fn({ target: el }); },
    async fire(ev, event = {}) { for (const fn of [...(el.handlers[ev] || [])]) await fn({ target: el, preventDefault() {}, ...event }); },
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
  price_change_percentage_24h: -3, source: 'jupiter', liquidity: 500,
  market_cap: 1_000_000, volume24h: 9000,
  risk: { band: 'Good', score: 9, flags: [], fetchedAt: null },
};
const LAUNCH_NEW = {
  id: 'mint-new', name: 'Fresh One', symbol: 'fresh', current_price: 0.5,
  price_change_percentage_24h: 90, source: 'dexscreener', newLaunch: true,
  launchedAt: Date.now() - 10 * 60000, lifecycle: 'new', liquidity: 2000,
};
const LAUNCH_ALMOST = {
  id: 'mint-almost', name: 'Nearly There', symbol: 'near', current_price: 1.2,
  price_change_percentage_24h: 40, source: 'dexscreener', newLaunch: true,
  launchedAt: Date.now() - 60 * 60000, lifecycle: 'almost-bonded', liquidity: 45000,
};
const LAUNCH_GRAD = {
  id: 'mint-grad', name: 'Made It', symbol: 'made', current_price: 3,
  price_change_percentage_24h: 5, source: 'dexscreener', newLaunch: true,
  launchedAt: Date.now() - 500 * 60000, lifecycle: 'graduated', liquidity: 900000,
};

function loadDesk({ cash = 10000 } = {}) {
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, ['trade-modal', 'privy-box', 'privy-code-row', 'desk-cooking', 'token-detail'].includes(id)));
    return els.get(id);
  };
  const buyButton = makeEl('buy-coin-a', false); buyButton.dataset.buy = 'coin-a';
  const detailButton = makeEl('detail-coin-a', false); detailButton.dataset.detail = 'coin-a';
  const sizeChip = makeEl('chip-50', false); sizeChip.dataset.sizePct = '50';
  const maxChip = makeEl('chip-100', false); maxChip.dataset.sizePct = '100';
  const reasonChip = makeEl('chip-planned', false); reasonChip.dataset.reasonChip = 'Planned';
  let lastQuickBuy = null;
  const tradeOpens = [];
  const alerts = [];
  const docHandlers = {};
  const lean = {};
  for (let i = 1; i <= 5; i++) lean[i] = { name: `input ${i}`, findings: 0, pointsAtRisk: 0 };

  const routes = {
    '/api/health': () => ({ privyAppId: null, providers: ['phantom'] }),
    '/api/auth/session': () => ({ proven: true, address: 'TestAddress1111111111111111111111111111' }),
    '/api/account': () => ({
      status: 'intern', attempt: 1, cash, realized: 0,
      positions: [{
        id: 'pos1', coinId: 'coin-a', name: 'Alpha', symbol: 'alp', qty: 10, entryPrice: 10,
        plan: null, lots: [], events: [], currentPrice: 15, unrealisedPnl: 50, unrealisedPct: 50,
      }],
      season: { preseason: false, opensAt: '2027-01-04T05:00:00.000Z', opensLabel: 'January 4, 2027', canTrade: true, operator: true },
    }),
    '/api/markets': () => ({ markets: [COIN_A, COIN_B] }),
    '/api/markets/launches': () => ({ markets: [LAUNCH_NEW, LAUNCH_ALMOST, LAUNCH_GRAD] }),
    '/api/markets/candles?coinId=coin-a&tf=1h': () => ({ coinId: 'coin-a', timeframe: '1h', candles: [], source: null, derivedFromCloses: false }),
    '/api/whats-cooking': () => ({ coins: [], labelBasis: 'rank', fetchedAt: new Date().toISOString() }),
    '/api/sentiment/fear-greed': () => ({ available: true, stale: false, value: 23, classification: 'Extreme Fear', at: 1 }),
    '/api/trades': () => ({
      trades: [
        { id: 'tr1', ts: 1_700_000_000_000, type: 'open', coinId: 'coin-a', symbol: 'alp', name: 'Alpha', sizeUsd: 100, price: 10, qty: 10, reason: 'Planned' },
        { id: 'tr2', ts: 1_700_000_100_000, type: 'close', coinId: 'coin-a', symbol: 'alp', name: 'Alpha', sizeUsd: 150, price: 15, qty: 10, pnl: 50, trigger: 'stop-loss', slippagePct: 0.5 },
      ],
    }),
    '/api/internship/notebook': () => ({ attempt: 1, opens: 1, closes: 1, lean, findings: [] }),
    '/api/wallet/overview': () => ({ balance: { sol: 1 }, sources: {}, holdings: [], activity: [], degraded: [], lookback: null }),
    '/api/trade/preview': () => ({ findings: [], price: 10, slippagePct: 1.5, insiderFlags: [] }),
    '/api/trade/open': (opts) => { tradeOpens.push(JSON.parse(opts.body)); return { record: { findings: [] } }; },
    '/api/orders': () => ({ orders: [], dcaSchedules: [] }),
    '/api/alerts': () => ({ watchlist: [], alerts: [], feed: [], settings: { webhookUrl: null, telegramChatId: null }, telegramConfigured: false }),
    '/api/token/diligence?coinId=coin-a': () => ({
      coinId: 'coin-a', found: true, mint: 'MintAddr111111111111111111111111111111111',
      lpLockedPct: 62.5,
      goplus: { topHolderPct: 12.4, top10HolderPct: 41.2, holderCount: 900, flagsAll: [{ name: 'Mint authority is enabled', level: 'warn' }] },
      insiders: null, rugcheckRisks: [{ name: 'Low amount of LP Providers', level: 'warn' }],
      dev: { authority: 'DevWa11et111111111111111111111111111111111', createdTokens: [{ mint: 'TokA1111111111111111111111111111111111111', name: 'Earlier Token' }], renounced: false },
      solanaTracker: null,
    }),
  };
  const fetchStub = async (url, opts = {}) => {
    const route = routes[url];
    if (!route) throw new Error(`unstubbed fetch ${url}`);
    if (route.__fail) throw new Error(route.__fail); // a transport-level failure, thrown before any response exists
    return { ok: true, status: 200, json: async () => route(opts) };
  };
  const documentStub = {
    getElementById: getEl,
    addEventListener: (ev, fn) => { (docHandlers[ev] = docHandlers[ev] || []).push(fn); },
    querySelectorAll: (sel) => {
      if (sel === '[data-buy]') return [buyButton];
      if (sel === '[data-detail]') return [detailButton];
      if (sel === '[data-size-pct]') return [sizeChip, maxChip];
      if (sel === '[data-reason-chip]') return [reasonChip];
      if (sel === '[data-quickbuy]') {
        lastQuickBuy = makeEl('qb', false);
        lastQuickBuy.dataset.quickbuy = 'coin-b';
        lastQuickBuy.dataset.amt = '25';
        return [lastQuickBuy];
      }
      return [];
    },
  };
  const sandbox = {
    document: documentStub, window: {}, fetch: fetchStub, console,
    alert: (msg) => alerts.push(String(msg)),
    setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'app.js' });
  const keydown = async (event) => { for (const fn of docHandlers.keydown || []) await fn(event); };
  return { ctx, getEl, buyButton, detailButton, sizeChip, maxChip, reasonChip, tradeOpens, alerts, keydown, routes, getLastQuickBuy: () => lastQuickBuy };
}

async function run() {
  const h = createHarness('baseline-ui');
  const d = loadDesk();
  const { getEl } = d;
  for (let i = 0; i < 100 && !(d.buyButton.handlers.click || []).length; i++) await tick(10);
  h.check('desk booted', (d.buyButton.handlers.click || []).length > 0);

  // Fear & Greed meter + unrealised column + journal.
  h.check('the Fear & Greed meter reads the index', getEl('fng-meter').textContent.includes('Extreme Fear'));
  h.check('positions carry the unrealised column', getEl('positions').innerHTML.includes('Unrealised') && getEl('positions').innerHTML.includes('$50.00'));
  h.check('the journal renders reasons', getEl('journal').innerHTML.includes('Planned'));
  h.check('the journal names the automation that placed a trade', getEl('journal').innerHTML.includes('stop-loss'));
  h.check('the journal discloses fill slippage', getEl('journal').innerHTML.includes('slip 0.5%'));

  // Screener: a liquidity floor hides what cannot pass it.
  getEl('sf-liq').value = '1000';
  await getEl('sf-liq').fire('input');
  h.check('the liquidity floor hides the thin row', !getEl('markets').innerHTML.includes('Beta'));
  h.check('and the row with no liquidity figure', !getEl('markets').innerHTML.includes('Alpha'));
  getEl('sf-liq').value = '';
  await getEl('sf-liq').fire('input');
  h.check('clearing the floor restores the list', getEl('markets').innerHTML.includes('Beta'));

  // 1-click preset buy.
  const qb = d.getLastQuickBuy();
  h.check('quick-buy chips render on rows', Boolean(qb));
  await qb.click();
  const quick = d.tradeOpens.find((b) => b.reason === 'Quick buy');
  h.check('the quick buy posts the preset size', Boolean(quick) && quick.sizeUsd === 25 && quick.coinId === 'coin-b');

  // The launch board: three lifecycle columns, filters on top.
  await getEl('launches-toggle').click();
  await tick(20);
  const board = getEl('markets').innerHTML;
  h.check('the board has an Almost bonded column', board.includes('Almost bonded'));
  h.check('the board has a Graduated column', board.includes('Graduated'));
  h.check('each launch sits on the board', board.includes('Fresh One') && board.includes('Nearly There') && board.includes('Made It'));
  h.check('the board states its stage basis honestly', board.includes('does not publish the curve %'));
  getEl('lf-liq').value = '500000';
  await getEl('lf-liq').fire('input');
  h.check('the board filter keeps only deep launches', getEl('markets').innerHTML.includes('Made It') && !getEl('markets').innerHTML.includes('Fresh One'));
  await getEl('launches-toggle').click();

  // Ticket: sizing chip + reason chip + confirm carries the reason.
  await d.buyButton.click();
  h.check('the ticket opened', !getEl('trade-modal').classList.contains('hidden'));
  await d.sizeChip.click();
  h.eq('the sizing chip fills half the cash', String(getEl('tm-size').value), '5000');
  await d.reasonChip.click();
  h.eq('the reason chip fills the reason', getEl('tm-reason').value, 'Planned');
  await getEl('tm-confirm').click();
  const manual = d.tradeOpens[d.tradeOpens.length - 1];
  h.check('the confirm carries size + reason', manual.sizeUsd === 5000 && manual.reason === 'Planned');
  h.check('the ticket closed after the buy', getEl('trade-modal').classList.contains('hidden'));

  // Hotkeys: L opens the launch board, Esc closes the ticket.
  await d.keydown({ key: 'l', target: { tagName: 'DIV' }, preventDefault() {} });
  await tick(30);
  h.check('hotkey L toggles the launch board', getEl('markets').innerHTML.includes('Almost bonded'));
  await d.keydown({ key: 'l', target: { tagName: 'DIV' }, preventDefault() {} });
  await d.buyButton.click();
  await d.keydown({ key: 'Escape', target: { tagName: 'INPUT' }, preventDefault() {} });
  h.check('Esc closes the ticket even from a field', getEl('trade-modal').classList.contains('hidden'));
  await d.keydown({ key: '/', target: { tagName: 'DIV' }, preventDefault() {} });
  h.check('hotkey / focuses search', getEl('market-search').focused === true);

  // The diligence panel renders its route's answer.
  await d.detailButton.click();
  for (let i = 0; i < 50 && !getEl('td-diligence').innerHTML.includes('Due diligence'); i++) await tick(10);
  const td = getEl('td-diligence').innerHTML;
  h.check('the diligence panel renders', td.includes('Due diligence'));
  h.check('holder concentration shows', td.includes('top 10 hold') && td.includes('41.2'));
  h.check('the full GoPlus flag list shows', td.includes('Mint authority is enabled'));
  h.check('dev history shows the earlier token', td.includes('Earlier Token'));
  h.check('the RugCheck risk list shows', td.includes('Low amount of LP Providers'));

  // ---- Audit50 cross-checks (2026-12-15) -------------------------------------------
  // S6 pattern (sizing chips): the Max chip must never fill MORE
  // than the cash on hand — UvU's chip rounded $9,850.126 UP to
  // $9,850.13 and the trade was refused. This desk's chip floors
  // to the cent; pin it with fractional cash.
  {
    const d2 = loadDesk({ cash: 9850.126 });
    for (let i = 0; i < 100 && !(d2.buyButton.handlers.click || []).length; i++) await tick(10);
    await d2.buyButton.click();
    await d2.maxChip.click();
    const filled = Number(d2.getEl('tm-size').value);
    h.eq('the Max chip fills the cash floored to the cent', String(d2.getEl('tm-size').value), '9850.12');
    h.check('the Max chip never exceeds the cash on hand', filled <= 9850.126);
  }

  // S4 pattern (launch board): a failed launches read must keep
  // the last good wire — an outage is not a quiet market.
  {
    const d3 = loadDesk();
    for (let i = 0; i < 100 && !(d3.buyButton.handlers.click || []).length; i++) await tick(10);
    await d3.getEl('launches-toggle').click();
    await tick(20);
    h.check('the board loads its wire', d3.getEl('markets').innerHTML.includes('Made It'));
    await d3.getEl('launches-toggle').click(); // close
    const downRoute = () => ({}); downRoute.__fail = 'launches down';
    d3.routes['/api/markets/launches'] = downRoute;
    await d3.getEl('launches-toggle').click(); // reopen against the outage
    await tick(20);
    const board = d3.getEl('markets').innerHTML;
    h.check('a failed launches read keeps the last good wire', board.includes('Made It'));
    h.check('…and never reads as an empty wire', !board.includes('0 of 0 launches'));
  }

  // S2 pattern (chart markers): this desk's markers come only from
  // the signed-in account's own ledger (/api/trades), matched to
  // the chart by coin ID — never by symbol, and there is no sample
  // ledger to leak onto a real chart. Pin the source shape.
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    h.check('chart markers are sourced from the account ledger', src.includes("api('/api/trades')"));
    h.check('chart markers match trades by coin ID, not symbol', src.includes('.filter((t) => t.coinId === coinId)'));
    h.check('the showroom chart reads no ledger', src.includes('trade markers and no ledger read'));
  }

  return h.done();
}

module.exports = { run };
