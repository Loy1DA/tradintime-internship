'use strict';
/**
 * Privy embedded-wallet ensure step (live failure, 2026-12-15): email
 * sign-in passed every layer — code, token verify, user-record fetch —
 * and still failed NO_WALLET on the server, twice, because no Solana
 * wallet was ever created. The SDK's create-on-login defaults to off
 * for the two-argument loginWithCode call, so the client must create
 * the wallet itself after login. privyEnsureSolanaWallet is that step:
 * check the user's record first (returning users skip), create only
 * the missing wallet.
 *
 * This suite loads the REAL public/app.js in a vm (same harness shape
 * as trade-modal) and drives the ensure step with stub Privy clients —
 * no browser, no network, no live Privy, ever.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHarness } = require('./harness');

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

function loadDesk() {
  const els = new Map();
  const getEl = (id) => {
    if (!els.has(id)) els.set(id, makeEl(id, ['trade-modal', 'privy-box', 'privy-code-row'].includes(id)));
    return els.get(id);
  };
  const lean = {};
  for (let i = 1; i <= 5; i++) lean[i] = { name: `input ${i}`, findings: 0, pointsAtRisk: 0 };
  const routes = {
    '/api/health': () => ({ privyAppId: null, providers: ['phantom'] }),
    '/api/auth/session': () => ({ proven: false, address: null }),
    '/api/account': () => ({ status: 'intern', attempt: 1, cash: 10000, realized: 0, positions: [] }),
    '/api/markets': () => ({ markets: [] }),
    '/api/internship/notebook': () => ({ attempt: 1, opens: 0, closes: 0, lean, findings: [] }),
    '/api/wallet/overview': () => ({ balance: { sol: 0 }, sources: {}, holdings: [], activity: [], degraded: [], lookback: null }),
  };
  const fetchStub = async (url) => {
    const route = routes[url];
    if (!route) throw new Error(`unstubbed fetch ${url}`);
    return { ok: true, status: 200, json: async () => route() };
  };
  const documentStub = {
    getElementById: getEl,
    querySelectorAll: () => [],
    createElement: () => makeEl('iframe', false),
    body: { appendChild: () => {} },
  };
  const sandbox = {
    document: documentStub, window: { addEventListener: () => {} }, fetch: fetchStub, console,
    alert: () => {}, setTimeout, clearTimeout,
  };
  const ctx = vm.createContext(sandbox);
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  vm.runInContext(src, ctx, { filename: 'app.js' });
  return { ctx };
}

// A stub Privy client: records createSolana calls, serves a fixed user.
function stubPrivy(user, createImpl) {
  const createCalls = [];
  return {
    createCalls,
    user: { get: async () => ({ user }) },
    embeddedWallet: {
      createSolana: async (opts) => {
        createCalls.push(opts);
        if (createImpl) return createImpl(opts);
        return { user };
      },
    },
  };
}

const EMAIL_ONLY = { linked_accounts: [{ type: 'email', address: 'new@example.com' }] };
const WITH_SOLANA = {
  linked_accounts: [
    { type: 'email', address: 'old@example.com' },
    { type: 'wallet', chain_type: 'solana', wallet_client_type: 'privy', address: 'So1anaWALLET1111111111111111111111111111' },
  ],
};
const WITH_ETH_ONLY = {
  linked_accounts: [
    { type: 'email', address: 'eth@example.com' },
    { type: 'wallet', chain_type: 'ethereum', wallet_client_type: 'privy', address: '0xabc123' },
  ],
};

async function run() {
  const h = createHarness('privy-wallet');
  const { ctx } = loadDesk();
  h.eq('the ensure step is exposed by app.js', typeof ctx.privyEnsureSolanaWallet, 'function');

  // Returning user: a Solana wallet is already on record — no create.
  const returning = stubPrivy(WITH_SOLANA);
  await ctx.privyEnsureSolanaWallet(returning);
  h.eq('returning user: createSolana is NOT called', returning.createCalls.length, 0);

  // First-time user: no wallet on record — exactly one create.
  const fresh = stubPrivy(EMAIL_ONLY);
  await ctx.privyEnsureSolanaWallet(fresh);
  h.eq('first-time user: createSolana is called exactly once', fresh.createCalls.length, 1);
  h.check('first-time user: no ethereumAccount is passed', !fresh.createCalls[0] || !fresh.createCalls[0].ethereumAccount);

  // A record with no linked_accounts at all is treated as no wallet.
  const bare = stubPrivy({});
  await ctx.privyEnsureSolanaWallet(bare);
  h.eq('user without linked_accounts: createSolana is called', bare.createCalls.length, 1);

  // An embedded Ethereum wallet must be handed to createSolana — the
  // SDK fails Solana creation in the iframe without it.
  const ethOnly = stubPrivy(WITH_ETH_ONLY);
  await ctx.privyEnsureSolanaWallet(ethOnly);
  h.eq('ethereum-only user: createSolana is called once', ethOnly.createCalls.length, 1);
  h.eq('ethereum-only user: the embedded Ethereum account is passed',
    ethOnly.createCalls[0] && ethOnly.createCalls[0].ethereumAccount && ethOnly.createCalls[0].ethereumAccount.address, '0xabc123');

  // A failed creation surfaces as a human-readable error the login
  // handler can alert, not the SDK's raw iframe wording.
  const failing = stubPrivy(EMAIL_ONLY, () => { throw new Error('Embedded wallet proxy not initialized'); });
  let caught = null;
  try { await ctx.privyEnsureSolanaWallet(failing); } catch (e) { caught = e; }
  h.check('failed creation throws', Boolean(caught));
  h.check('failed creation reads as a human sign-in message',
    Boolean(caught) && /could not create your Solana wallet/.test(caught.message));

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
