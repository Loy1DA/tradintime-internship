'use strict';
/**
 * The Price Index (Eric, 2026-12-15): the neon MeMeMaRt sign over
 * ThE fLOoR's back wall becomes a live market board — the majors
 * and the trending set with prices, a candle chart for any coin
 * picked, and the desk's search (new launches included) reaching
 * the same chart. A showroom surface: view-only by construction,
 * fed by the same public market lanes the desk reads, refreshing
 * on the lanes' 60 s cadence while the panel is open.
 *
 * Static shape is pinned against the real public files; behavior
 * is driven through the real app.js in a vm, with every fetch
 * logged so the view-only claim is proven, not asserted.
 *
 * Restyle (Eric, later 2026-12-15): "the price index is in the
 * right place, but i dont want the submenus visual to be the
 * wordmark. i want it to be like a menu board, except with coin
 * prices." The panel's skin is now a menu board (.menuboard):
 * menu sections, items with dotted leaders and prices run out
 * right, the picked coin's chart as the featured item. Content
 * and behavior are unchanged — the checks below that predate the
 * restyle pass untouched; the board's shape is pinned in A.
 *
 * Correction (Eric, later still, 2026-12-15): "i meant the
 * visual in the lobby" — the menu board belongs IN THE PLATE:
 * the neon sign on ThE fLOoR's back wall is now a digital menu
 * board painted in the store's own art (same pass: the ceiling
 * became dark two-way-mirror glass — AnOn's office floor from
 * beneath — and the band's right pane a section of two-way
 * mirror). The DOM pill that floated under the sign is gone;
 * a live readout (window.WallBoard) writes the top four index
 * rows onto the painted board's screen while the visitor stands
 * in the lobby. A pins the new shape; B2 drives the readout.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./harness');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

function sectionOf(html, tab) {
  const start = html.indexOf(`data-tabpage="${tab}"`);
  if (start < 0) return '';
  const next = html.indexOf('data-tabpage="', start + 1);
  return html.slice(start, next < 0 ? html.length : next);
}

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

const BTC = { id: 'bitcoin', name: 'Bitcoin', symbol: 'btc', current_price: 100000, price_change_percentage_24h: 2.5, market_cap_rank: 1, source: 'coingecko', sparkline_in_7d: { price: [] } };
const SOL = { id: 'solana', name: 'Solana', symbol: 'sol', current_price: 200, price_change_percentage_24h: -1.25, market_cap_rank: 2, source: 'coingecko', sparkline_in_7d: { price: [] } };
const ALPHA = { id: 'coin-a', name: 'Alpha', symbol: 'alp', current_price: 10, price_change_percentage_24h: 1.5, market_cap_rank: 40, source: 'jupiter', sparkline_in_7d: { price: [] } };
const LAUNCH = {
  id: 'mint-new', name: 'Fresh One', symbol: 'fresh', current_price: 0.5,
  price_change_percentage_24h: 90, source: 'dexscreener', newLaunch: true,
  launchedAt: Date.now() - 10 * 60000, lifecycle: 'new', liquidity: 2000,
};
const PAIRLESS = {
  id: 'mint-pairless', name: 'Pairless One', symbol: 'pair', current_price: 0,
  price_change_percentage_24h: null, source: 'dexscreener', newLaunch: true,
  launchedAt: Date.now() - 5 * 60000, lifecycle: 'new', liquidity: null,
  viewOnly: true, viewOnlyReason: 'No trading pair yet — it cannot be priced or traded.',
};
const WIRE = { id: 'wire-coin', name: 'Wire Coin', symbol: 'wire', current_price: 3, price_change_percentage_24h: 4, source: 'jupiter', sparkline_in_7d: { price: [] } };
const CANDLES = {
  coinId: 'x', timeframe: '1h', source: 'geckoterminal', derivedFromCloses: false,
  candles: [
    { t: 1_700_000_000_000, o: 1, h: 2, l: 0.5, c: 1.5 },
    { t: 1_700_003_600_000, o: 1.5, h: 2.5, l: 1, c: 2 },
  ],
};

function loadPanel(marketPayload) {
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, ['trade-modal', 'privy-box', 'privy-code-row', 'desk-cooking', 'token-detail'].includes(id)));
    return els.get(id);
  };
  const piButtons = new Map();
  const tfButtons = ['15m', '1h', '4h', '1d'].map((tf) => {
    const b = makeEl('pi-tf-' + tf, false);
    b.dataset.piTf = tf;
    return b;
  });
  const fetchLog = [];
  const chartData = [];
  const lean = {};
  for (let i = 1; i <= 5; i++) lean[i] = { name: `input ${i}`, findings: 0, pointsAtRisk: 0 };

  const routes = {
    '/api/health': () => ({ privyAppId: null, providers: ['phantom'] }),
    '/api/auth/session': () => ({ proven: true, address: 'TestAddress1111111111111111111111111111' }),
    '/api/account': () => ({
      status: 'intern', attempt: 1, cash: 10000, realized: 0, positions: [],
      season: { preseason: false, opensAt: '2027-01-04T05:00:00.000Z', opensLabel: 'January 4, 2027', canTrade: true, operator: true },
    }),
    '/api/markets': () => marketPayload,
    '/api/whats-cooking': () => ({
      coins: [
        { id: 'coin-a', name: 'Alpha', symbol: 'alp', rank: 1, change24h: 12.5, freshness: "Everybody's already eating" },
        { id: 'mystery', name: 'Mystery', symbol: 'mys', rank: 2, change24h: 7.5, freshness: 'On the grill' },
      ],
      labelBasis: 'rank', fetchedAt: new Date().toISOString(),
    }),
    '/api/markets/launches': () => ({ markets: [LAUNCH, PAIRLESS], fetchedAt: new Date().toISOString() }),
    '/api/markets/search?q=wire': () => ({ markets: [WIRE], stubbed: false, fetchedAt: new Date().toISOString() }),
    '/api/markets/search?q=pairless': () => ({ markets: [], stubbed: false, fetchedAt: new Date().toISOString() }),
    '/api/markets/search?q=mystery': () => ({ markets: [], stubbed: false, fetchedAt: new Date().toISOString() }),
    '/api/markets/candles?coinId=bitcoin&tf=1h': () => ({ ...CANDLES, coinId: 'bitcoin' }),
    '/api/markets/candles?coinId=solana&tf=1h': () => ({ ...CANDLES, coinId: 'solana' }),
    '/api/markets/candles?coinId=mystery&tf=1h': () => ({ ...CANDLES, coinId: 'mystery', source: 'coingecko', derivedFromCloses: true }),
    '/api/markets/candles?coinId=mint-pairless&tf=1h': () => ({ coinId: 'mint-pairless', timeframe: '1h', candles: [], source: null, derivedFromCloses: false }),
    '/api/trades': () => ({ trades: [] }),
    '/api/internship/notebook': () => ({ attempt: 1, opens: 0, closes: 0, lean, findings: [] }),
    '/api/wallet/overview': () => ({ balance: { sol: 1 }, sources: {}, holdings: [], activity: [], degraded: [], lookback: null }),
    '/api/orders': () => ({ orders: [], dcaSchedules: [] }),
    '/api/alerts': () => ({ watchlist: [], alerts: [], feed: [], settings: { webhookUrl: null, telegramChatId: null }, telegramConfigured: false }),
    '/api/sentiment/fear-greed': () => ({ available: false, stale: false }),
  };
  const fetchStub = async (url, opts = {}) => {
    fetchLog.push({ url: String(url), method: opts.method || 'GET' });
    const route = routes[String(url)];
    if (!route) throw new Error(`unstubbed fetch ${url}`);
    return { ok: true, status: 200, json: async () => route(opts) };
  };
  const documentStub = {
    getElementById: getEl,
    addEventListener: () => {},
    querySelectorAll: (sel) => {
      if (sel === '[data-pi-tf]') return tfButtons;
      if (sel === '[data-pi-coin]') {
        const htmlNow = getEl('pi-index').innerHTML || '';
        return [...htmlNow.matchAll(/data-pi-coin="([^"]+)"/g)].map((m) => {
          if (!piButtons.has(m[1])) {
            const b = makeEl('pi-coin-' + m[1], false);
            b.dataset.piCoin = m[1];
            piButtons.set(m[1], b);
          }
          return piButtons.get(m[1]);
        });
      }
      return [];
    },
  };
  const sandbox = {
    document: documentStub,
    window: {
      LightweightCharts: {
        createChart: () => ({
          addCandlestickSeries: () => ({ setData: (d) => chartData.push(d), setMarkers: () => {} }),
          timeScale: () => ({ fitContent: () => {} }),
        }),
      },
    },
    fetch: fetchStub, console,
    alert: () => {},
    setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'app.js' });
  return { ctx, sandbox, getEl, fetchLog, chartData, piButtons, tfButtons };
}

async function run() {
  const h = createHarness('price-index');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');

  // ---------- A. Static shape ----------
  {
    h.check('the lobby board opens the price index', html.includes('data-open-tab="priceindex" style="left:25.4%;top:1.4%;width:17.9%;height:19.4%"'));
    h.eq('exactly one spot opens the price index', (html.match(/data-open-tab="priceindex"/g) || []).length, 1);
    h.check('the pill under the sign is gone', !html.includes('The Price Index — Live Markets'));
    h.check('the wall readout display exists', html.includes('class="board-live" id="wallBoard"'));
    h.check('the readout is seated on the board screen', html.includes('left:26.6%;top:9.3%;width:15.6%;height:10.3%'));
    h.check('entering the lobby starts the wall board', html.includes('if (inLobby) { window.WallBoard.start(); }'));
    h.check('leaving the lobby stops the wall board', html.includes('window.WallBoard.stop();'));

    const wbStart = appJs.indexOf('// ---- The wall board');
    const wbEnd = appJs.indexOf('window.WallBoard = WallBoard');
    const wb = appJs.slice(wbStart, wbEnd);
    h.check('the wall board module exists in app.js', wbStart > -1 && wbEnd > wbStart);
    h.check('the wall board reads only the markets route', wb.includes("api('/api/markets')") && (wb.match(/api\('/g) || []).length === 1);
    for (const banned of ['/api/trade', '/api/orders', '/api/account', '/api/watchlist', '/api/alerts', '/api/internship', '/api/whats-cooking', '/api/markets/launches', '/api/markets/search', '/api/markets/candles']) {
      h.check(`the wall board never touches ${banned}`, !wb.includes(banned));
    }
    h.check('the wall board writes at most four rows', wb.includes('slice(0, 4)'));
    h.check('a stubbed read writes nothing', wb.includes("payload.stubbed === true") && wb.includes("host.innerHTML = '';"));
    h.check('a stale read is labeled on the face', wb.includes('Last good read'));
    h.check('the sign no longer opens the flagship panel', !html.includes('data-open-tab="flagship"'));
    h.eq('the flagship tabpage is gone', (html.match(/data-tabpage="flagship"/g) || []).length, 0);
    h.eq('the price index tabpage exists exactly once', (html.match(/data-tabpage="priceindex"/g) || []).length, 1);

    const page = sectionOf(html, 'priceindex');
    h.check('the panel exists', page.length > 0);
    for (const id of ['pi-search', 'pi-status', 'pi-index', 'pi-chart-title', 'pi-chart', 'pi-chart-note']) {
      h.check(`the panel carries #${id}`, page.includes(`id="${id}"`));
    }
    h.check('the panel doors to the desk at the table, not a second desk', page.includes('data-goto-tab="interview"') && page.includes('Go to the INtUrNvIeW table'));
    h.check('the panel holds NO buy control', !page.includes('data-buy'));
    h.check('the panel holds NO trade route', !page.includes('/api/trade'));
    h.check('the panel holds NO desk and NO sign-in', !page.includes('id="desk"') && !page.includes('connect-btn') && !page.includes('privy-email'));

    // The menu-board skin (Eric's restyle): the board is the
    // visual — no wordmark heading on this panel, the flagship
    // note shrunk to the board's header line, the chart framed
    // as the board's featured item.
    h.check('the panel is skinned as a menu board', page.includes('class="menuboard"'));
    h.check('the panel carries NO wordmark treatment', !page.includes('wordmark'));
    h.check('the board header keeps the flagship note as one line', page.includes("the flagship's board") && page.includes('Entries Are Everything'));
    h.check('the chart sits on the board as the featured item', page.includes('class="mb-feature"') && page.includes('Featured'));

    const lobbyMap = html.slice(html.indexOf("id: 'lobby'"), html.indexOf("id: 'bathroom'"));
    h.check('the directory lists the price index on ThE fLOoR', lobbyMap.includes("['priceindex', 'The Price Index · Live Markets']"));
    h.check('the directory no longer lists the flagship panel', !lobbyMap.includes("'flagship'"));

    h.check('the exterior big sign still opens the brand panel', html.includes('class="hotspot sign-spot-out" data-open-tab="brand"'));
    h.eq('the brand tabpage survives untouched', (html.match(/data-tabpage="brand"/g) || []).length, 1);

    h.check('opening the panel starts the board', html.includes("if (id === 'priceindex' && window.PriceIndex) { window.PriceIndex.open(); }"));
    h.check('closing the panel stops the board', html.includes('if (window.PriceIndex) { window.PriceIndex.close(); }'));

    const modStart = appJs.indexOf('// ---- The Price Index');
    const modEnd = appJs.indexOf('window.PriceIndex = PriceIndex');
    const mod = appJs.slice(modStart, modEnd);
    h.check('the module exists in app.js', modStart > -1 && modEnd > modStart);
    for (const route of ['/api/markets', '/api/whats-cooking', '/api/markets/launches', '/api/markets/search', '/api/markets/candles']) {
      h.check(`the module reads ${route}`, mod.includes(route));
    }
    for (const banned of ['/api/trade', '/api/orders', '/api/account', '/api/watchlist', '/api/alerts', '/api/internship']) {
      h.check(`the module never touches ${banned}`, !mod.includes(banned));
    }
    h.check('the module polls on the lanes cadence (60 s)', mod.includes('PI_POLL_MS = 60_000'));
    h.check('the board renders menu items with dotted leaders', mod.includes('mb-item') && mod.includes('mb-dots'));
    h.check('the board no longer renders ledger tables', !mod.includes('class="ledger"'));
  }

  // ---------- B. Behavior: the live board ----------
  {
    const payload = { markets: [BTC, SOL, ALPHA], stubbed: false, fetchedAt: '2026-12-15T17:00:00.000Z', benchmarkBtcChange24h: 2.5 };
    const d = loadPanel(payload);
    await tick(30); // the desk boot settles; the panel has not been opened
    const logAtOpen = d.fetchLog.length;
    await d.sandbox.window.PriceIndex.open();
    const board = d.getEl('pi-index').innerHTML;
    h.check('the majors render with prices', board.includes('Bitcoin') && board.includes('$100,000.00'));
    h.check('the 24h change renders signed', board.includes('+2.50%') && board.includes('-1.25%'));
    h.check('a listed coin wears its trending tag', board.includes('trending #1'));
    h.check('an unlisted trending coin shows its move and no price', board.includes('Mystery') && board.includes('+7.50%') && board.includes('not in the served list'));
    h.check('the status names the read time', d.getEl('pi-status').textContent.includes('Prices as of'));
    h.check('the default pick is the head of the index', d.getEl('pi-chart-title').textContent.includes('Bitcoin'));
    h.check('the default chart drew candles', d.chartData.length > 0 && d.chartData[0].length === 2);

    // Pick Solana from the board: its chart loads, nothing trades.
    const solBtn = d.piButtons.get('solana');
    h.check('the Solana row is a live button', Boolean(solBtn));
    await solBtn.click();
    h.check('picking a row titles the chart', d.getEl('pi-chart-title').textContent.includes('Solana (SOL)'));
    h.check('picking a row fetched its candles', d.fetchLog.some((f) => f.url === '/api/markets/candles?coinId=solana&tf=1h'));

    // Search: the wider index answers, launches ride along.
    d.getEl('pi-search').value = 'wire';
    await d.getEl('pi-search').fire('input', { target: d.getEl('pi-search') });
    await tick(500);
    h.check('search asked the wider index', d.fetchLog.some((f) => f.url === '/api/markets/search?q=wire'));
    h.check('the search hit renders with its price', d.getEl('pi-index').innerHTML.includes('Wire Coin') && d.getEl('pi-index').innerHTML.includes('$3.00'));

    d.getEl('pi-search').value = 'pairless';
    await d.getEl('pi-search').fire('input', { target: d.getEl('pi-search') });
    await tick(500);
    const found = d.getEl('pi-index').innerHTML;
    h.check('search finds the pairless launch', found.includes('Pairless One') && found.includes('NEW LAUNCH'));
    h.check('the pairless launch shows its view-only reason, not a price', found.includes('No trading pair yet') && !found.includes('$0.00'));
    await d.piButtons.get('mint-pairless').click();
    h.check('the pairless chart is honestly empty', d.getEl('pi-chart-note').textContent.includes('No candle history'));

    // View-only, proven from the fetch log: everything the panel
    // did since it opened is a GET on a public market route.
    const panelFetches = d.fetchLog.slice(logAtOpen);
    h.check('the panel made reads since opening', panelFetches.length > 0);
    h.check('every panel fetch is a GET', panelFetches.every((f) => f.method === 'GET'));
    h.check('no panel fetch touches a trade/order/account route',
      panelFetches.every((f) => !/^\/(api)\/(trade|orders|account|watchlist|alerts|internship|auth)/.test(f.url)));
    h.check('the panel never read the ledger for markers', !panelFetches.some((f) => f.url.startsWith('/api/trades')));

    d.sandbox.window.PriceIndex.close();
    h.check('closing the panel is clean', true);
  }

  // ---------- C. Honesty: stale and stubbed payloads ----------
  {
    const stale = loadPanel({ markets: [BTC], stubbed: false, stale: true, fetchedAt: '2026-12-15T17:00:00.000Z' });
    await tick(30);
    await stale.sandbox.window.PriceIndex.open();
    h.check('a stale payload is labeled the last good read', stale.getEl('pi-status').textContent.includes('last good read'));
    h.check('a stale payload still shows its real rows', stale.getEl('pi-index').innerHTML.includes('Bitcoin'));
    stale.sandbox.window.PriceIndex.close();

    const stub = loadPanel({
      markets: [{ id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 0, price_change_percentage_24h: 0, market_cap_rank: 1, sparkline_in_7d: { price: [] } }],
      stubbed: true, stubReason: 'lanes down', fetchedAt: '2026-12-15T17:00:00.000Z',
    });
    await tick(30);
    await stub.sandbox.window.PriceIndex.open();
    h.check('a stubbed payload darkens the board', stub.getEl('pi-index').innerHTML.includes('board is dark'));
    h.check('a stubbed payload shows NO prices', !stub.getEl('pi-index').innerHTML.includes('$0.00') && !stub.getEl('pi-index').innerHTML.includes('Bitcoin'));
    h.check('the stub status says the lanes are not answering', stub.getEl('pi-status').textContent.includes('not answering'));
    stub.sandbox.window.PriceIndex.close();
  }

  // ---------- B2. The wall board readout ----------
  {
    const fifth = { id: 'fifth', name: 'Fifth', symbol: 'fif', current_price: 1, price_change_percentage_24h: 0.5, market_cap_rank: 9, source: 'jupiter', sparkline_in_7d: { price: [] } };
    const d = loadPanel({ markets: [BTC, SOL, ALPHA, WIRE, fifth], stubbed: false, fetchedAt: '2026-12-15T17:00:00.000Z' });
    await tick(30);
    const logAtStart = d.fetchLog.length;
    await d.sandbox.window.WallBoard.start();
    const face = d.getEl('wallBoard').innerHTML;
    h.check('the wall board writes the head of the index', face.includes('BTC') && face.includes('$100,000.00') && face.includes('SOL'));
    h.check('the wall board caps at four rows', (face.match(/bl-row/g) || []).length === 4 && !face.includes('FIF'));
    h.check('the wall board signs its moves', face.includes('+2.50%') && face.includes('-1.25%'));
    const wbFetches = d.fetchLog.slice(logAtStart);
    h.check('the wall board read only the markets route', wbFetches.length > 0 && wbFetches.every((f) => f.url === '/api/markets' && f.method === 'GET'));
    d.sandbox.window.WallBoard.stop();
    h.check('stopping the wall board is clean', true);

    const staleW = loadPanel({ markets: [BTC], stubbed: false, stale: true, fetchedAt: '2026-12-15T17:00:00.000Z' });
    await tick(30);
    await staleW.sandbox.window.WallBoard.start();
    h.check('a stale read is labeled on the board face', staleW.getEl('wallBoard').innerHTML.includes('Last good read'));
    staleW.sandbox.window.WallBoard.stop();

    const stubW = loadPanel({
      markets: [{ id: 'bitcoin', symbol: 'btc', name: 'Bitcoin', current_price: 0, price_change_percentage_24h: 0, market_cap_rank: 1, sparkline_in_7d: { price: [] } }],
      stubbed: true, fetchedAt: '2026-12-15T17:00:00.000Z',
    });
    await tick(30);
    await stubW.sandbox.window.WallBoard.start();
    h.check('a stubbed read leaves the painted board blank', stubW.getEl('wallBoard').innerHTML === '');
    stubW.sandbox.window.WallBoard.stop();
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
