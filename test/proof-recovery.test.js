'use strict';
/**
 * Proof recovery (live failure, 2026-12-15): Eric signed in by email,
 * filled a $1,500 ticket, tapped Confirm — and got a raw "NOT_PROVEN"
 * alert. His proof had been minted 26 minutes earlier; between the
 * sign-in and the trade, a paperwork deploy restarted the service,
 * and proofs live in server memory, so the restart wiped his while
 * his page (and its Privy session) lived on. The Phantom flow renews
 * by signing again — a deliberate act — but the Privy flow held a
 * live sign-in in the SDK and never used it to recover.
 *
 * The fix, driven here against the REAL public/app.js in a vm (same
 * harness shape as trade-modal / privy-wallet): api() intercepts a
 * NOT_PROVEN / PROOF_EXPIRED answer on a gated call, re-proves ONCE
 * from the live Privy session (the server re-verifies the token and
 * re-resolves the wallet; the retry proceeds only when the fresh
 * proof names the address the session already held), and every proof
 * failure that still surfaces carries a human sentence.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./harness');

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

const ADDR = 'TestAddress1111111111111111111111111111';
const OTHER = 'OtherAddress2222222222222222222222222222';
const NOT_PROVEN_REASON = 'Your wallet proof was not found — sign in again to keep trading.';
const EXPIRED_REASON = 'Your wallet proof expired — sign in again to keep trading.';

const COIN_A = {
  id: 'coin-a', name: 'Alpha', symbol: 'alp', current_price: 10,
  price_change_percentage_24h: 1.5, source: 'jupiter',
  risk: { band: 'Good', score: 12, flags: [], fetchedAt: null },
};
const WITH_SOLANA = {
  linked_accounts: [
    { type: 'email', address: 'eric@example.com' },
    { type: 'wallet', chain_type: 'solana', wallet_client_type: 'privy', address: ADDR },
  ],
};

// ---------- minimal DOM (mirrors trade-modal.test.js) ----------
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

/**
 * A desk whose trade endpoint fails its first open with the given
 * proof error (the restart), and whose verify endpoint answers with
 * verifyAddress(callNumber). Everything else is a healthy desk.
 */
function loadDesk({ failFirstTrade = null, verifyAddress = () => ADDR } = {}) {
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, ['trade-modal', 'privy-box', 'privy-code-row'].includes(id)));
    return els.get(id);
  };
  const buyButton = makeEl('buy-coin-a', false);
  buyButton.dataset.buy = 'coin-a';
  const lean = {};
  for (let i = 1; i <= 5; i++) lean[i] = { name: `input ${i}`, findings: 0, pointsAtRisk: 0 };
  const state = { verifyCalls: 0, tradeAttempts: 0, tradeOpens: [], alerts: [] };

  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  const routes = {
    '/api/health': () => ok({ privyAppId: 'test-app-id', providers: ['phantom', 'privy'] }),
    '/api/auth/session': () => ok({ proven: true, address: ADDR }),
    // The login's creation check: the stub user already holds a
    // Solana wallet (WITH_SOLANA), so the precheck says so and the
    // ensure step — whose stub createSolana throws if called — is
    // skipped, exactly as for a returning user in production.
    '/api/auth/privy/precheck': () => ok({ hasSolanaWallet: true, address: ADDR, accountExists: true, canCreate: true, message: '', season: null }),
    '/api/auth/verify': () => { state.verifyCalls++; return ok({ address: verifyAddress(state.verifyCalls), expiresAt: '2099-01-01T00:00:00.000Z' }); },
    '/api/account': () => ok({ status: 'intern', attempt: 1, cash: 10000, realized: 0, positions: [] }),
    '/api/markets': () => ok({ markets: [COIN_A] }),
    '/api/internship/notebook': () => ok({ attempt: 1, opens: 0, closes: 0, lean, findings: [] }),
    '/api/wallet/overview': () => ok({ balance: { sol: 0 }, sources: {}, holdings: [], activity: [], degraded: [], lookback: null }),
    '/api/trade/open': (opts) => {
      state.tradeAttempts++;
      if (failFirstTrade && state.tradeAttempts === 1) {
        return { ok: false, status: 401, json: async () => ({ error: failFirstTrade }) };
      }
      state.tradeOpens.push(JSON.parse(opts.body));
      return ok({ record: { findings: [] } });
    },
  };
  const fetchStub = async (url, opts = {}) => {
    const route = routes[url];
    if (!route) throw new Error(`unstubbed fetch ${url}`);
    return route(opts);
  };
  const documentStub = {
    getElementById: getEl,
    querySelectorAll: (sel) => (sel === '[data-buy]' ? [buyButton] : []),
    createElement: () => makeEl('iframe', false),
    body: { appendChild: () => {} },
  };
  const sandbox = {
    document: documentStub, window: { addEventListener: () => {} }, fetch: fetchStub, console,
    alert: (msg) => state.alerts.push(String(msg)),
    setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'app.js' });
  return { ctx, getEl, buyButton, state };
}

/** A stub Privy client whose getAccessToken answers per call number. */
function stubPrivyClient(tokenForCall) {
  let tokenCalls = 0;
  return {
    auth: { email: { loginWithCode: async () => ({}), sendCode: async () => ({}) } },
    user: { get: async () => ({ user: WITH_SOLANA }) },
    embeddedWallet: { createSolana: async () => { throw new Error('createSolana must not run — the stub user already has a wallet'); } },
    getAccessToken: async () => { tokenCalls++; return tokenForCall(tokenCalls); },
  };
}

async function bootAndLogin(desk) {
  const { getEl, buyButton } = desk;
  for (let i = 0; i < 100 && !(buyButton.handlers.click || []).length; i++) await tick(10);
  getEl('privy-email').value = 'eric@example.com';
  getEl('privy-code').value = '123456';
  await getEl('privy-login').click();
  await tick(50);
}

async function fillAndConfirm(desk, size) {
  const { getEl, buyButton } = desk;
  await buyButton.click();
  getEl('tm-size').value = String(size);
  await getEl('tm-confirm').click();
  await tick(50);
}

async function run() {
  const h = createHarness('proof-recovery');

  // --- A: the incident itself — Privy session, proof wiped mid-page,
  //        the trade heals silently and lands exactly once -----------
  {
    const desk = loadDesk({ failFirstTrade: { code: 'NOT_PROVEN', reason: NOT_PROVEN_REASON } });
    const stubA = stubPrivyClient(() => 'tok');
    desk.ctx.privySdk = async () => stubA; // privySdk() caches its client — the stub must too
    await bootAndLogin(desk);
    h.eq('A: the login verified once', desk.state.verifyCalls, 1);
    await fillAndConfirm(desk, 1500);
    h.eq('A: the trade was attempted, healed, and retried', desk.state.tradeAttempts, 2);
    h.eq('A: re-proof re-verified with the server exactly once', desk.state.verifyCalls, 2);
    h.eq('A: exactly one trade landed', desk.state.tradeOpens.length, 1);
    h.eq('A: the landed trade is the typed $1,500', desk.state.tradeOpens[0] && desk.state.tradeOpens[0].sizeUsd, 1500);
    h.eq('A: no alert fired — the player never saw the restart', desk.state.alerts.length, 0);
  }

  // --- B: the Privy session itself is gone (token unavailable) —
  //        no retry, and the failure reads as a human sentence -------
  {
    const desk = loadDesk({ failFirstTrade: { code: 'NOT_PROVEN', reason: NOT_PROVEN_REASON } });
    const stubB = stubPrivyClient((n) => (n === 1 ? 'tok' : null));
    desk.ctx.privySdk = async () => stubB; // one cached client, one session
    await bootAndLogin(desk);
    await fillAndConfirm(desk, 500);
    h.eq('B: no retry without a Privy token', desk.state.tradeAttempts, 1);
    h.eq('B: no second verify was posted', desk.state.verifyCalls, 1);
    h.eq('B: the alert is the human sentence', desk.state.alerts[0], NOT_PROVEN_REASON);
    h.check('B: the raw code never reaches the player', !desk.state.alerts.some((a) => a === 'NOT_PROVEN'));
  }

  // --- C: re-proof resolves a DIFFERENT wallet — never traded on ----
  {
    const desk = loadDesk({
      failFirstTrade: { code: 'NOT_PROVEN', reason: NOT_PROVEN_REASON },
      verifyAddress: (n) => (n === 1 ? ADDR : OTHER),
    });
    const stubC = stubPrivyClient(() => 'tok');
    desk.ctx.privySdk = async () => stubC; // privySdk() caches its client — the stub must too
    await bootAndLogin(desk);
    await fillAndConfirm(desk, 500);
    h.eq('C: the re-proof did re-verify', desk.state.verifyCalls, 2);
    h.eq('C: the trade was NOT retried on a different wallet', desk.state.tradeAttempts, 1);
    h.eq('C: no trade landed', desk.state.tradeOpens.length, 0);
    h.eq('C: the player gets the human sentence', desk.state.alerts[0], NOT_PROVEN_REASON);
  }

  // --- D: Phantom session — unchanged by design: no silent renewal
  //        exists for a wallet signature, and the expiry surfaces as
  //        the human sentence, never the raw code --------------------
  {
    const desk = loadDesk({ failFirstTrade: { code: 'PROOF_EXPIRED', reason: EXPIRED_REASON } });
    const { getEl, buyButton, state } = desk;
    for (let i = 0; i < 100 && !(buyButton.handlers.click || []).length; i++) await tick(10);
    await buyButton.click();
    getEl('tm-size').value = '500';
    await getEl('tm-confirm').click();
    await tick(50);
    h.eq('D: the Phantom trade is not retried', state.tradeAttempts, 1);
    h.eq('D: no verify was posted for a Phantom session', state.verifyCalls, 0);
    h.eq('D: the alert is the human expiry sentence', state.alerts[0], EXPIRED_REASON);
    h.check('D: the raw code never reaches the player', !state.alerts.some((a) => a === 'PROOF_EXPIRED'));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
