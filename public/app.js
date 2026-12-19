'use strict';

// The PWA shell (2026-12-18): register the service worker that
// lets the store install to a home screen. The worker itself is
// conservative by design (see public/sw.js): it never touches
// /api/*, documents, scripts, or styles — only the plates and
// the vendored library ride its cache.
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* installability is a bonus, never a dependency */ });
}
/**
 * INtuRnShIP desk — browser side. Thin by design: every state that
 * matters (cash, positions, records, grades) lives on the server. This
 * page signs the wallet in, shows the markets, places paper trades,
 * and renders the notebook the server sends back.
 *
 * One system, two stations (ruled 2026-12-13): the WORKING table lives
 * in the INtUrNvIeW panel on ThE fLOoR (sign-in, markets, trades,
 * positions, wallet, the live notebook); the VERDICT station lives in
 * RemBo's Console panel in MoMs BaCemINt (standing, finalize, the
 * grade reveal, the re-sit). No surface exists in both places — the
 * grade is revealed at the console, and only at the console.
 */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtUsd = (n) => {
  if (n == null || isNaN(n)) return '—';
  const v = Number(n);
  // Long-tail tokens price in fractions of a cent; two decimals
  // would render them all as $0.00 and hide the quote entirely.
  if (v !== 0 && Math.abs(v) < 0.01) return '$' + v.toFixed(10).replace(/0+$/, '').replace(/\.$/, '');
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
const fmtPct = (n) => (n == null || isNaN(n)) ? '—' : (n >= 0 ? '+' : '') + Number(n).toFixed(2) + '%';

let address = null;
let markets = [];
let account = null;
let tradeCoin = null;
let privyAppId = null;
// True once this page session has signed in through Privy: the SDK
// still holds that sign-in, so the desk can re-prove itself from it
// (see api()). A Phantom session has no such silent credential — its
// proof can only be renewed by the wallet signing again — so this
// flag is Privy-only by design.
let privySessionLive = false;

async function api(path, opts = {}) {
  const { _reproved, ...fetchOpts } = opts;
  const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...fetchOpts });
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body;
  const err = new Error((body.error && body.error.reason) || `HTTP ${res.status}`);
  err.code = body.error && body.error.code;
  // A gated call can outlive its server-side proof: proofs live in
  // server memory, so a restart (every deploy is one) wipes them
  // while this page — and its Privy session — lives on. The first
  // gated call then dies NOT_PROVEN mid-session (Eric's live trade,
  // 2026-12-15: signed in, ticket filled, Confirm → NOT_PROVEN after
  // a paperwork deploy restarted the service). A Privy session
  // re-proves itself ONCE here: the server re-verifies the Privy
  // token and resolves the wallet from Privy's own record before it
  // mints the fresh proof, and the retry below proceeds only when
  // that proof names the address this session already holds.
  if ((err.code === 'NOT_PROVEN' || err.code === 'PROOF_EXPIRED') && !_reproved && privySessionLive && !path.startsWith('/api/auth/')) {
    if (await privyReprove()) return api(path, { ...opts, _reproved: true });
  }
  throw err;
}

// Re-mint this session's server proof from the live Privy sign-in.
// Returns true only when the server issued a proof for the SAME
// address the desk already holds — a different wallet is never
// traded on silently; the caller then surfaces the original error
// and the player signs in again, deliberately.
async function privyReprove() {
  try {
    const privy = await privySdk();
    const accessToken = await privy.getAccessToken();
    if (!accessToken) return false;
    const r = await api('/api/auth/verify', { method: 'POST', body: JSON.stringify({ provider: 'privy', accessToken }) });
    if (address && r.address !== address) return false;
    address = r.address;
    return true;
  } catch (_) { return false; }
}

// ---------- base58 (for the signature Phantom returns) ----------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58encode(bytes) {
  let zeros = 0; while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n; for (const b of bytes) n = n * 256n + BigInt(b);
  let out = ''; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return '1'.repeat(zeros) + out;
}

async function connect() {
  const provider = window.phantom && window.phantom.solana;
  if (!provider) { alert(privyAppId ? 'No Phantom wallet found in this browser — use "Sign in with email" instead.' : 'No Phantom wallet found in this browser.'); return; }
  const resp = await provider.connect();
  const pubkey = resp.publicKey.toString();
  const { message } = await api('/api/auth/challenge', { method: 'POST', body: JSON.stringify({ address: pubkey }) });
  const signed = await provider.signMessage(new TextEncoder().encode(message), 'utf8');
  const signature = b58encode(signed.signature);
  const r = await api('/api/auth/verify', { method: 'POST', body: JSON.stringify({ address: pubkey, message, signature }) });
  address = r.address;
  await refresh();
}

async function refresh() {
  const s = await api('/api/auth/session');
  if (!s.proven) { address = null; renderAuth(); return; }
  address = s.address;
  renderAuth();
  account = await api('/api/account');
  const payload = await api('/api/markets');
  markets = payload.markets || [];
  renderAccount(); renderMarkets(); renderNotebook(); renderWallet(); renderClosed(); renderAcademy();
  renderSeasonBanner();
  renderOrders();
  renderAlerts();
  renderJournal();
  loadFng();
}

/**
 * The journal (baseline block 7, UvU's pattern): the whole ledger
 * as a reading surface — every open and close with its size, its
 * fill (slippage disclosed where the fill simulated it), its
 * reason in the trader's own words, and its trigger: manual, or
 * the automation that placed it (a plan exit, a limit fill, a DCA
 * run). The export links under it download this same ledger.
 */
async function renderJournal() {
  if (!address) return;
  let trades;
  try { trades = (await api('/api/trades')).trades || []; } catch { return; }
  let entries = [];
  try { entries = (await api('/api/journal')).entries || []; } catch { /* the ledger renders without its annotations */ }
  const byId = new Map(entries.map((e) => [e.tradeId, e]));
  const rows = [...trades].reverse();
  $('journal').innerHTML = (rows.length ? `<table><tr><th>When</th><th></th><th>Token</th><th>Size</th><th>Fill</th><th>P&amp;L</th><th>Reason</th><th>Placed by</th><th>Journal</th></tr>${rows.map((t) => `
    <tr><td>${esc(new Date(t.ts).toLocaleString())}</td><td>${t.type === 'open' ? 'BUY' : 'SELL'}</td>
    <td>${esc(t.name || t.coinId)} (${esc(String(t.symbol || '').toUpperCase())})</td>
    <td>${fmtUsd(t.sizeUsd)}</td><td>${fmtUsd(t.price)}${t.slippagePct != null ? ` <span class="muted">(slip ${esc(String(t.slippagePct))}%)</span>` : ''}</td>
    <td>${t.type === 'close' ? `<span class="${(t.pnl || 0) >= 0 ? 'pos' : 'neg'}">${fmtUsd(t.pnl || 0)}</span>` : '<span class="muted">—</span>'}</td>
    <td>${t.reason ? esc(t.reason) : '<span class="muted">—</span>'}</td>
    <td>${t.trigger ? esc(t.trigger) : '<span class="muted">you</span>'}</td>
    <td><button type="button" data-jedit="${esc(t.id)}" data-jtype="${esc(t.type)}">${byId.has(t.id) ? 'Edit entry' : (t.type === 'close' ? 'Review' : 'Note')}</button></td></tr>`).join('')}</table>`
    : '<p class="muted">No trades yet.</p>') +
    `<div id="journal-editor"></div>` +
    (entries.length ? `<h5>Your entries — read against the record</h5>` + entries.map((e) => `
      <div class="jentry"><p><strong>${esc(e.symbol)}</strong> <span class="muted">${esc(new Date(e.ts).toLocaleString())} · ${e.type}</span></p>
      ${e.note ? `<p>Note: ${esc(e.note)}</p>` : ''}
      ${e.review ? `<p>Your review: ${e.review.followedPlan === true ? 'I followed the plan.' : e.review.followedPlan === false ? 'I did not follow the plan.' : 'No plan call made.'}${e.review.lesson ? ` Lesson: ${esc(e.review.lesson)}` : ''}</p>` : ''}
      ${e.type === 'close' ? `<p class="muted">The record: plan ${e.frozenPlan ? `target ${e.frozenPlan.targetPct != null ? fmtPct(e.frozenPlan.targetPct * 100) : '—'}, stop ${e.frozenPlan.stopPct != null ? fmtPct(e.frozenPlan.stopPct * 100) : '—'}` : 'none stated'} · verdict: ${e.planVerdict ? esc(e.planVerdict) : '—'}${e.findings && e.findings.length ? ` · findings: ${e.findings.map((f) => esc(f.text)).join(' ')}` : ''}</p>` : ''}
      </div>`).join('') : '');
  for (const b of document.querySelectorAll('[data-jedit]')) {
    b.addEventListener('click', () => openJournalEditor(b.dataset.jedit, b.dataset.jtype, byId.get(b.dataset.jedit)));
  }
}

function openJournalEditor(tradeId, type, existing) {
  const box = $('journal-editor');
  if (!box) return;
  const isClose = type === 'close';
  box.innerHTML = `<div class="jedit">
    <label>Note <textarea id="je-note" rows="2" maxlength="2000">${esc(existing && existing.note ? existing.note : '')}</textarea></label>
    ${isClose ? `<label>Did you follow the plan?
      <select id="je-followed"><option value="">— no call —</option><option value="yes">Yes, I followed it</option><option value="no">No, I didn't</option></select></label>
    <label>Lesson <textarea id="je-lesson" rows="2" maxlength="2000">${esc(existing && existing.review && existing.review.lesson ? existing.review.lesson : '')}</textarea></label>` : ''}
    <p><button type="button" id="je-save">Save entry</button> <span id="je-msg" class="muted"></span></p></div>`;
  if (isClose && existing && existing.review) {
    $('je-followed').value = existing.review.followedPlan === true ? 'yes' : existing.review.followedPlan === false ? 'no' : '';
  }
  $('je-save').addEventListener('click', async () => {
    try {
      await api('/api/journal/note', { method: 'POST', body: JSON.stringify({ tradeId, note: $('je-note').value }) });
      if (isClose) {
        const v = $('je-followed').value;
        await api('/api/journal/review', { method: 'POST', body: JSON.stringify({ tradeId, followedPlan: v === 'yes' ? true : v === 'no' ? false : null, lesson: $('je-lesson').value }) });
      }
      $('je-msg').textContent = 'Saved.';
      renderJournal();
    } catch (e) { $('je-msg').textContent = e.message || 'Save failed.'; }
  });
}

/** The Fear & Greed meter: the keyless index, labeled with its own classification. */
async function loadFng() {
  const el = $('fng-meter');
  if (!el) return;
  try {
    const r = await api('/api/sentiment/fear-greed');
    el.textContent = r && r.available
      ? `Fear & Greed: ${r.value} — ${r.classification}${r.stale ? ' (last good read)' : ''}`
      : '';
  } catch { el.textContent = ''; }
}

/**
 * Hotkeys (baseline block 7): / focuses search, L the launch
 * board, W What's Cooking, Esc closes the ticket or steps back
 * from the token view. Typing in a field is never hijacked —
 * except Esc, which is how you leave a field's business too.
 */
if (typeof document.addEventListener === 'function') document.addEventListener('keydown', (e) => {
  const tag = e.target && e.target.tagName ? String(e.target.tagName).toLowerCase() : '';
  const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
  if (e.key === 'Escape') {
    if (!$('trade-modal').classList.contains('hidden')) { $('trade-modal').classList.add('hidden'); return; }
    if (detailCoinId) { backToMarkets(); if (address) renderMarkets(); }
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '/') { e.preventDefault(); $('market-search').focus(); }
  else if (e.key === 'l' || e.key === 'L') { $('launches-toggle').click(); }
  else if (e.key === 'w' || e.key === 'W') { $('cooking-toggle').click(); }
});

/**
 * The pre-season gate, on the desk's face: while Paper Cycle 1 has
 * not opened, a regular user is told plainly — the desk is a
 * showroom, the Mirror read is the working tool, trading starts
 * January 4, 2027. Operators (and everyone, in season) see nothing.
 */
function renderSeasonBanner() {
  const box = $('season-banner');
  if (!box) return;
  const season = account && account.season;
  if (season && season.preseason && !season.canTrade) {
    box.innerHTML = `<strong>Pre-season.</strong> The competition hasn't started yet — look around the desk, ` +
      `run your Wallet Mirror placement read below, and be ready: <strong>Paper Cycle 1 opens January 4, 2027</strong>, and trading starts then.`;
    box.classList.remove('hidden');
  } else {
    box.innerHTML = '';
    box.classList.add('hidden');
  }
}

/**
 * Closed positions (Eric, 2026-12-15: "it doesn't show closed
 * positions"). The ledger is the server's — this renders the
 * current attempt's closes from /api/trades: coin, entry → exit,
 * the size that was closed, realized P&L, and how the plan read.
 * Best-effort like the wallet panel: a failed read leaves the last
 * render standing rather than breaking the desk's refresh.
 */
async function renderClosed() {
  const box = $('closed-positions');
  if (!box || !address || !account) return;
  let trades;
  try { trades = (await api('/api/trades')).trades || []; }
  catch { return; }
  const closes = trades.filter((t) => t.type === 'close' && t.attempt === account.attempt);
  if (!closes.length) { box.innerHTML = '<p class="muted">Nothing closed yet.</p>'; return; }
  box.innerHTML = `<table><tr><th>Token</th><th>Entry → Exit</th><th>Closed</th><th>Realized P&amp;L</th><th>Plan</th></tr>${closes.map((t) => {
    const entry = t.qty > 0 && t.entrySizeUsd != null ? t.entrySizeUsd / t.qty : null;
    return `<tr><td>${esc(t.name)} (${esc(String(t.symbol).toUpperCase())})</td>` +
      `<td>${entry != null ? fmtUsd(entry) : '—'} → ${fmtUsd(t.price)}</td>` +
      `<td>${fmtUsd(t.entrySizeUsd != null ? t.entrySizeUsd : 0)}${t.fullExit ? '' : ` (${t.sellPct}%)`}</td>` +
      `<td class="${(t.pnl || 0) >= 0 ? 'pos' : 'neg'}">${fmtUsd(t.pnl)}</td>` +
      `<td>${t.planVerdict ? esc(t.planVerdict) : '<span class="muted">no plan</span>'}</td></tr>`;
  }).join('')}</table>`;
}

function renderAuth() {
  $('auth-status').textContent = address ? `Signed in: ${address.slice(0, 4)}…${address.slice(-4)}` : 'Not signed in';
  $('connect-btn').classList.toggle('hidden', Boolean(address));
  $('privy-btn').classList.toggle('hidden', Boolean(address) || !privyAppId);
  if (address) $('privy-box').classList.add('hidden');
  $('logout-btn').classList.toggle('hidden', !address);
  $('account-panel').classList.toggle('hidden', !address);
  $('orders-panel').classList.toggle('hidden', !address);
  $('alerts-panel').classList.toggle('hidden', !address);
  $('mirror-panel').classList.toggle('hidden', !address);
  $('wallet-section').classList.toggle('hidden', !address);
  $('notebook-panel').classList.toggle('hidden', !address);
  $('verdict-panel').classList.toggle('hidden', !address);
  $('verdict-locked').classList.toggle('hidden', Boolean(address));
}

// ---------- Privy email sign-in ----------
// The browser runs Privy's own email flow with the public app id, then
// posts the Privy access token to the server. The server verifies the
// token against Privy's JWKS and resolves the wallet address from
// Privy's API — this page never supplies the address itself.
// The SDK is Privy's vanilla-JS core, loaded on demand (the desk keeps
// zero build dependencies; Phantom needs none of this).
let privyClient = null;
let privyFrame = null;
async function privySdk() {
  if (privyClient) return privyClient;
  const mod = await import('https://esm.sh/@privy-io/js-sdk-core@0.59.0');
  const Privy = mod.default || mod.Privy;
  if (!Privy) throw new Error('Privy SDK did not load');
  privyClient = new Privy({ appId: privyAppId, storage: new mod.InMemoryCache() });
  privyMountWalletFrame(privyClient);
  return privyClient;
}

// Embedded wallets live in a Privy-hosted iframe (the secure context
// that holds the key material). The SDK can only create or use one
// once that iframe is mounted, registered as the client's message
// poster, and its replies are routed back into the SDK — so the email
// flow mounts it up front, hidden; wallet calls wait for it to answer.
function privyMountWalletFrame(privy) {
  if (privyFrame) return;
  const iframe = document.createElement('iframe');
  iframe.src = privy.embeddedWallet.getURL();
  iframe.style.display = 'none';
  iframe.title = 'Privy embedded wallet';
  document.body.appendChild(iframe);
  const frameOrigin = new URL(iframe.src).origin;
  privy.setMessagePoster({
    postMessage: (message, targetOrigin) => { if (iframe.contentWindow) iframe.contentWindow.postMessage(message, targetOrigin); },
    reload: () => { iframe.src = iframe.src; },
  });
  window.addEventListener('message', (e) => {
    if (e.origin !== frameOrigin) return;
    let data = e.data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch (_) { return; } }
    if (data && typeof data.event === 'string' && data.event.startsWith('privy:')) privy.embeddedWallet.onMessage(data);
  });
  privyFrame = iframe;
}

async function privySendCode() {
  const email = $('privy-email').value.trim();
  if (!email) { alert('Enter your email first.'); return; }
  const privy = await privySdk();
  await privy.auth.email.sendCode(email);
  $('privy-code-row').classList.remove('hidden');
}

// The server resolves the sign-in to the user's Solana wallet on
// Privy's record, and a brand-new email user has none: the SDK's
// create-on-login defaults to off, so the wallet only exists if this
// client creates it (inside the iframe mounted above). Check the
// record first — a returning user already has one and skips straight
// through — and create only the missing wallet.
async function privyEnsureSolanaWallet(privy) {
  const { user } = await privy.user.get();
  const accounts = (user && user.linked_accounts) || [];
  if (accounts.some((a) => a && a.type === 'wallet' && a.chain_type === 'solana')) return;
  const ethereumAccount = accounts.find((a) => a && a.type === 'wallet' && a.chain_type === 'ethereum' && a.wallet_client_type === 'privy');
  try {
    await privy.embeddedWallet.createSolana(ethereumAccount ? { ethereumAccount } : {});
  } catch (_) {
    throw new Error('Privy could not create your Solana wallet — try signing in again.');
  }
}

async function privyLogin() {
  const email = $('privy-email').value.trim();
  const code = $('privy-code').value.trim();
  if (!email || !code) { alert('Enter your email and the code Privy sent.'); return; }
  const privy = await privySdk();
  await privy.auth.email.loginWithCode(email, code);
  const accessToken = await privy.getAccessToken();
  if (!accessToken) throw new Error('Privy did not return an access token');
  // The creation check comes BEFORE the wallet ensure (Eric's
  // verdict, 2026-12-15): pre-season, a brand-new email user has no
  // Solana wallet yet, and creating one is starting — the server
  // says whether creation is open, and on a "no" this sign-in stops
  // right here. No wallet is created and no account is opened; the
  // season sentence is the whole answer. A returning user (wallet
  // already on record) skips the ensure and goes straight to
  // verify, exactly as before.
  const pre = await api('/api/auth/privy/precheck', { method: 'POST', body: JSON.stringify({ accessToken }) });
  if (!pre.hasSolanaWallet) {
    if (!pre.canCreate) throw new Error(pre.message || 'The competition hasn\'t started yet — Paper Cycle 1 opens January 4, 2027.');
    await privyEnsureSolanaWallet(privy);
  }
  const r = await api('/api/auth/verify', { method: 'POST', body: JSON.stringify({ provider: 'privy', accessToken }) });
  address = r.address;
  privySessionLive = true; // this page session can re-prove itself (see api())
  $('privy-box').classList.add('hidden');
  await refresh();
}

function renderAccount() {
  if (!account) return;
  if (account.accountPending) {
    // Proven, but the account itself opens with the season: say so
    // on the account panel's face, in the server's own sentence.
    $('account-summary').innerHTML = esc(account.accountNotice || 'Your account opens with Paper Cycle 1 on January 4, 2027.');
    $('reenroll-btn').classList.add('hidden');
    $('finalize-btn').classList.add('hidden');
    $('positions').innerHTML = '<p class="muted">No open positions.</p>';
    return;
  }
  $('account-summary').innerHTML =
    `Status: <strong>${esc(account.status)}</strong> · Attempt ${account.attempt} · ` +
    `Cash: <strong>${fmtUsd(account.cash)}</strong> · Realized P&amp;L: <span class="${account.realized >= 0 ? 'pos' : 'neg'}">${fmtUsd(account.realized)}</span> <span class="muted">(displayed, never scored)</span>`;
  $('reenroll-btn').classList.toggle('hidden', account.status !== 'ta');
  $('finalize-btn').classList.toggle('hidden', account.status !== 'intern');
  const pos = account.positions || [];
  // Sell options (Eric, 2026-12-15: "there aren't enough sell
  // options"): quarter steps plus a custom whole percent, all of
  // them the same serialized close on the server — the fraction is
  // the only difference, and the server validates it the same way.
  $('positions').innerHTML = pos.length ? `<table><tr><th>Token</th><th>Qty</th><th>Entry</th><th>Now</th><th>Unrealised</th><th>Plan</th><th>Sell</th></tr>${pos.map((p) => `
    <tr><td>${esc(p.name)} (${esc(String(p.symbol).toUpperCase())})</td><td>${p.qty.toFixed(4)}</td><td>${fmtUsd(p.entryPrice)}</td>
    <td>${p.currentPrice != null ? fmtUsd(p.currentPrice) : '<span class="muted">—</span>'}</td>
    <td>${p.unrealisedPnl != null ? `<span class="${p.unrealisedPnl >= 0 ? 'pos' : 'neg'}">${fmtUsd(p.unrealisedPnl)} (${p.unrealisedPct != null ? fmtPct(p.unrealisedPct) : '—'})</span>` : '<span class="muted">—</span>'}</td>
    <td>${p.plan ? `target ${p.plan.targetPct != null ? fmtPct(p.plan.targetPct * 100) : '—'}, stop ${p.plan.stopPct != null ? fmtPct(p.plan.stopPct * 100) : '—'}${p.plan.trailingStopPct != null ? `, trail ${fmtPct(p.plan.trailingStopPct * 100)}${p.peakPrice != null ? ` (peak ${fmtUsd(p.peakPrice)})` : ''}` : ''}` : 'no plan'}</td>
    <td><span class="row">${[25, 50, 75].map((pct) => `<button data-close="${p.id}" data-pct="${pct}">${pct}%</button>`).join(' ')}
    <button data-close="${p.id}" data-pct="100">All</button>
    <input class="sell-custom" id="sell-custom-${p.id}" type="number" min="1" max="100" step="1" placeholder="%">
    <button data-close-custom="${p.id}">Sell %</button></span></td></tr>`).join('')}</table>`
    : '<p class="muted">No open positions.</p>';
  renderBookRisk();
  const wireClose = (btn, pctOf) => {
    btn.addEventListener('click', async () => {
      const positionId = btn.dataset.close || btn.dataset.closeCustom;
      const sellPct = pctOf();
      if (!Number.isInteger(sellPct) || sellPct < 1 || sellPct > 100) { alert('Enter a whole percent from 1 to 100.'); return; }
      // One sale per position at a time: a close takes seconds to price,
      // and a second tap while it is in flight used to send a second
      // sale of the same position. The server now serializes sales per
      // account and refuses a repeat — this guard keeps the extra tap
      // from ever leaving the page.
      const siblings = [...document.querySelectorAll(`[data-close="${positionId}"]`), ...document.querySelectorAll(`[data-close-custom="${positionId}"]`)];
      siblings.forEach((x) => { x.disabled = true; });
      try {
        const r = await api('/api/trade/close', { method: 'POST', body: JSON.stringify({ positionId, sellPct }) });
        showFindings(r.record.findings, 'Close recorded');
        await refresh();
      } catch (e) { alert(e.message); }
      finally { siblings.forEach((x) => { x.disabled = false; }); }
    });
  };
  for (const b of document.querySelectorAll('[data-close]')) wireClose(b, () => Number(b.dataset.pct));
  for (const b of document.querySelectorAll('[data-close-custom]')) {
    wireClose(b, () => {
      const input = document.getElementById(`sell-custom-${b.dataset.closeCustom}`);
      return input ? Number(input.value) : NaN;
    });
  }
  if (account.grade) renderGrade(account.grade);
}

// ---------- Wallet panel (on-chain reads for the proven address) ----------
// The server reads the signed-in wallet from the chain and labels the
// lane that served each section. Read-only: nothing here can move a
// token, and the page never names the address — the session does.
const fmtAmt = (n) => (n == null || isNaN(n)) ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 });
const fmtSol = (n) => (n == null || isNaN(n)) ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

async function renderWallet() {
  const box = $('wallet-panel');
  if (!address) { box.innerHTML = ''; return; }
  let w;
  try { w = await api('/api/wallet/overview'); }
  catch (e) { box.innerHTML = `<p class="muted">Wallet read unavailable right now (${esc(e.message)}).</p>`; return; }
  const src = w.sources || {};
  const holdings = w.holdings || [];
  const activity = w.activity || [];
  box.innerHTML =
    `<p>Balance: <strong>${fmtSol(w.balance && w.balance.sol)} SOL</strong> <span class="muted">via ${esc(src.balance || '—')}</span></p>` +
    (holdings.length ? `<table><tr><th>Token</th><th>Amount</th><th>Value</th></tr>${holdings.map((tkn) => `
      <tr><td>${esc(tkn.symbol ? String(tkn.symbol).toUpperCase() : (tkn.name || 'Unknown token'))}${tkn.symbol && tkn.name ? ` <span class="muted">${esc(tkn.name)}</span>` : ''}</td><td>${fmtAmt(tkn.amount)}</td><td>${tkn.valueUsd != null ? fmtUsd(tkn.valueUsd) : '<span class="muted">no price read</span>'}</td></tr>`).join('')}</table>
      <p class="muted">Holdings via ${esc(src.holdings || '—')}${w.holdingsValueUsd != null ? ` · token holdings priced at <strong>${fmtUsd(w.holdingsValueUsd)}</strong> across the ${w.holdingsPriced} holding(s) with a known price (SOL balance not included)` : ''}.</p>`
      : '<p class="muted">No token holdings found.</p>') +
    `<h4>Recent activity <span class="muted">(via ${esc(src.activity || '—')}${w.lookback && w.lookback.capped ? ', oldest shown is the 30-day / 300-transaction cap' : ''})</span></h4>` +
    (activity.length ? `<table><tr><th>Signature</th><th>When</th><th>Status</th></tr>${activity.slice(0, 15).map((a) => `
      <tr><td>${esc(String(a.signature).slice(0, 8))}…</td><td>${a.blockTime ? esc(new Date(a.blockTime).toLocaleString()) : '—'}</td><td>${a.failed ? '<span class="neg">failed</span>' : '<span class="pos">ok</span>'}</td></tr>`).join('')}</table>`
      : '<p class="muted">No on-chain activity in the last 30 days.</p>') +
    ((w.degraded || []).length ? `<p class="muted">Unavailable this read: ${w.degraded.map(esc).join(', ')}.</p>` : '');
  renderApprovals();
  renderPortfolio();
}

async function renderPortfolio() {
  // The combined book (/api/wallet/portfolio): every proven
  // wallet's overview under one set of totals, Mirror reads kept
  // per wallet. A wallet whose read fails is named as failed,
  // never silently dropped from the book.
  const box = $('portfolio-panel');
  if (!box || !address) return;
  let r;
  try { r = await api('/api/wallet/portfolio'); }
  catch (e) { box.innerHTML = `<p class="muted">Portfolio read unavailable right now (${esc(e.message)}).</p>`; return; }
  const c = r.combined || {};
  const linked = (r.wallets || []).filter((w) => !w.primary);
  box.innerHTML =
    `<p>Across ${c.walletCount || 1} wallet(s): <strong>${c.sol != null ? fmtSol(c.sol) : '—'} SOL</strong>` +
    (c.holdingsValueUsd != null ? ` · token holdings priced at <strong>${fmtUsd(c.holdingsValueUsd)}</strong>` : ' · some holdings unpriced — the combined value is not dressed up as a total') + `</p>` +
    (linked.length ? `<table><tr><th>Linked wallet</th><th>SOL</th><th></th></tr>${linked.map((w) => `
      <tr><td>${esc(w.address.slice(0, 4))}…${esc(w.address.slice(-4))}</td><td>${w.overview && w.overview.balance ? fmtSol(w.overview.balance.sol) : (w.error ? `<span class="muted">read failed: ${esc(w.error)}</span>` : '—')}</td><td><button type="button" data-unlink="${esc(w.address)}">Unlink</button></td></tr>`).join('')}</table>`
      : '<p class="muted">No linked wallets yet — the book is your signed-in wallet alone.</p>') +
    `<p class="muted">${esc(c.note || '')}</p>`;
  for (const b of box.querySelectorAll('[data-unlink]')) {
    b.addEventListener('click', async () => {
      try { await api('/api/wallet/unlink', { method: 'POST', body: JSON.stringify({ linkAddress: b.dataset.unlink }) }); renderPortfolio(); }
      catch (e) { box.innerHTML = `<p class="muted">Unlink failed (${esc(e.message)}).</p>`; }
    });
  }
}

const linkBtn = $('link-btn');
if (linkBtn) linkBtn.addEventListener('click', async () => {
  // Prove & link: the wallet to link signs the standard
  // challenge with the wallet app (the user connects that wallet
  // first); the server verifies and revokes the proof it mints —
  // ownership at link time, no session, nothing moved.
  const msg = $('link-msg');
  const target = ($('link-address').value || '').trim();
  if (!target) { msg.textContent = 'Paste the address of a wallet you own.'; return; }
  if (!window.solana || typeof window.solana.signMessage !== 'function') {
    msg.textContent = 'No wallet app found in this browser — connect the wallet you want to link, then try again.';
    return;
  }
  try {
    msg.textContent = 'Asking for a challenge…';
    const ch = await api('/api/auth/challenge', { method: 'POST', body: JSON.stringify({ address: target }) });
    const signed = await window.solana.signMessage(new TextEncoder().encode(ch.message), 'utf8');
    const signature = b58encode(signed.signature);
    await api('/api/wallet/link', { method: 'POST', body: JSON.stringify({ linkAddress: target, message: ch.message, signature }) });
    msg.textContent = 'Linked.';
    $('link-address').value = '';
    renderPortfolio();
  } catch (e) { msg.textContent = e.message || 'Link failed.'; }
});

async function renderApprovals() {
  // The approvals checker (/api/wallet/approvals): the wallet's
  // token delegations, read-only. A delegate can move tokens
  // without the owner's signature — the panel names each one and
  // what it can reach. Revoking happens in the wallet; this app
  // never transacts.
  const box = $('approvals-panel');
  if (!box || !address) return;
  let r;
  try { r = await api('/api/wallet/approvals'); }
  catch (e) { box.innerHTML = `<p class="muted">Approvals read unavailable right now (${esc(e.message)}).</p>`; return; }
  const rows = r.delegations || [];
  box.innerHTML =
    (rows.length
      ? `<table><tr><th>Token account</th><th>Delegate</th><th>Can move</th><th>Exposure</th></tr>${rows.map((d) => `
        <tr><td>${esc(String(d.mint).slice(0, 8))}… <span class="muted">${esc(d.program)}</span></td><td>${esc(String(d.delegate).slice(0, 8))}…</td><td>${d.delegatedAmountUi != null ? fmtAmt(d.delegatedAmountUi) : 'up to the balance'}</td><td>${d.exposure === 'full-balance' ? '<span class="flag">entire balance</span>' : 'partial'}</td></tr>`).join('')}</table>`
      : `<p class="muted">No token delegations found across ${r.checkedAccounts} token account(s) — nobody can move your tokens without your signature.</p>`) +
    `<p class="muted">${esc(r.note || '')} Read via ${esc(r.lane || '—')}.</p>`;
}

let marketQuery = '';
let watchlist = [];
let watchOnly = false;
// The markets card has three faces: the list (default), the launch
// wire (the toggle), and one token's detail (a row tap). The detail
// is a sub-view, never a dead end — the back button is part of its
// markup, always on screen while it is open (Eric, 2026-12-15:
// "there's no back button").
let marketMode = 'list'; // 'list' | 'launches'
let launchRows = [];
let detailCoinId = null;

function ageLabel(launchedAt) {
  if (!launchedAt) return '';
  const mins = Math.max(0, Math.round((Date.now() - launchedAt) / 60000));
  if (mins < 60) return `${mins}m old`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h old`;
  return `${Math.floor(hrs / 24)}d old`;
}

/**
 * The 7-day sparkline, drawn (§2 #2): both data lanes already send
 * the hourly points with every row — CoinGecko's natively, the
 * long tail's filled by GeckoTerminal — and until now they were
 * only ever detector math. A tiny inline SVG polyline, colored by
 * the week's direction. Fewer than two points is not a line: the
 * cell stays empty rather than drawing a fiction.
 */
function sparkSvg(prices) {
  const pts = (Array.isArray(prices) ? prices : []).filter((n) => Number.isFinite(Number(n)) && Number(n) > 0).map(Number);
  if (pts.length < 2) return '';
  const w = 96; const hgt = 28; const pad = 2;
  const min = Math.min(...pts); const max = Math.max(...pts);
  const span = max - min || 1;
  const step = (w - pad * 2) / (pts.length - 1);
  const d = pts.map((p, i) => `${(pad + i * step).toFixed(1)},${(hgt - pad - ((p - min) / span) * (hgt - pad * 2)).toFixed(1)}`).join(' ');
  const up = pts[pts.length - 1] >= pts[0];
  return `<svg class="spark" width="${w}" height="${hgt}" viewBox="0 0 ${w} ${hgt}" aria-hidden="true"><polyline points="${d}" fill="none" stroke="${up ? '#2e9e5b' : '#c0392b'}" stroke-width="1.5"/></svg>`;
}

/** LP lock, from the RugCheck badge the row already carries (§2 #1). */
function lpLockText(risk) {
  if (!risk || risk.lpLockedPct == null) return '';
  return ` · LP ${Number(risk.lpLockedPct).toFixed(0)}% locked`;
}

/** The launch profile (icon, the project's own words, its links) — §2 #5. */
function profileHtml(c) {
  const p = c.profile;
  if (!p || (!p.icon && !p.description && !(p.links && p.links.length))) return '';
  return `<div class="launch-profile">${p.icon ? `<img class="launch-icon" src="${esc(p.icon)}" alt="" loading="lazy">` : ''}` +
    (p.description ? `<p>${esc(p.description)}</p>` : '') +
    (p.links && p.links.length ? `<p>${p.links.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join(' · ')}</p>` : '') +
    `</div>`;
}

const LIFECYCLE_LABEL = { new: 'New — on the curve', 'almost-bonded': 'Almost bonded', graduated: 'Graduated' };
function lifecycleHtml(c) {
  if (!c.lifecycle) return '';
  return `<p class="muted">Stage: <strong>${esc(LIFECYCLE_LABEL[c.lifecycle] || c.lifecycle)}</strong>${c.lifecycleBasis ? ` — ${esc(c.lifecycleBasis)}` : ''}</p>`;
}

/**
 * The token detail stats block (§2 #3/#4/#7): the fields the rows
 * already carry — 24h volume, the day's range, ATH/ATL, FDV,
 * supply, buy/sell counts, Jupiter's organic score — rendered
 * when present and simply absent when a lane did not carry them.
 * Nothing is computed here that the payload did not say.
 */
function detailStatsHtml(c) {
  const rows = [];
  const vol = c.volume24h != null ? c.volume24h : (c.total_volume != null ? c.total_volume : null);
  if (vol != null) rows.push(`24h volume <strong>${fmtUsd(vol)}</strong>`);
  if (c.txns24h && (c.txns24h.buys != null || c.txns24h.sells != null)) {
    rows.push(`24h trades <strong>${c.txns24h.buys != null ? Number(c.txns24h.buys).toLocaleString('en-US') : '—'} buys / ${c.txns24h.sells != null ? Number(c.txns24h.sells).toLocaleString('en-US') : '—'} sells</strong>`);
  } else if (c.buys24h != null || c.sells24h != null) {
    rows.push(`24h trades <strong>${c.buys24h != null ? Number(c.buys24h).toLocaleString('en-US') : '—'} buys / ${c.sells24h != null ? Number(c.sells24h).toLocaleString('en-US') : '—'} sells</strong>`);
  }
  if (c.high_24h != null || c.low_24h != null) rows.push(`24h range <strong>${fmtUsd(c.low_24h)} – ${fmtUsd(c.high_24h)}</strong>`);
  if (c.ath != null) rows.push(`All-time high <strong>${fmtUsd(c.ath)}</strong>${c.ath_date ? ` <span class="muted">(${esc(String(c.ath_date).slice(0, 10))})</span>` : ''}`);
  if (c.atl != null) rows.push(`All-time low <strong>${fmtUsd(c.atl)}</strong>`);
  if (c.fully_diluted_valuation != null) rows.push(`Fully diluted <strong>${fmtUsd(c.fully_diluted_valuation)}</strong>`);
  const supply = c.circulating_supply != null ? c.circulating_supply : (c.total_supply != null ? c.total_supply : null);
  if (supply != null) rows.push(`Supply <strong>${Number(supply).toLocaleString('en-US', { maximumFractionDigits: 0 })}</strong>${c.max_supply != null ? ` of ${Number(c.max_supply).toLocaleString('en-US', { maximumFractionDigits: 0 })} max` : ''}`);
  if (c.organicScore != null) rows.push(`Jupiter organic score <strong>${Number(c.organicScore).toFixed(0)} / 100</strong>`);
  if (c.priceChange && (c.priceChange.h1 != null || c.priceChange.h6 != null)) {
    rows.push(`Moves <strong>1h ${fmtPct(c.priceChange.h1)} · 6h ${fmtPct(c.priceChange.h6)}</strong>`);
  }
  if (c.last_updated) rows.push(`<span class="muted">Row updated ${esc(new Date(c.last_updated).toLocaleString())}</span>`);
  return rows.length ? `<p class="detail-stats">${rows.join(' · ')}</p>` : '';
}

let chartApi = null;
let chartSeries = null;
let chartCoinId = null;
let chartTf = '1h';

/**
 * The real chart (baseline block 2): candlesticks from
 * /api/markets/candles — GeckoTerminal OHLCV where the token
 * resolves to a mint, labeled closes-derived candles where only a
 * sparkline exists — with the trader's own buys and sells on this
 * token plotted from the ledger ("you bought here" is the whole
 * point). The vendored Lightweight Charts library draws it; if
 * the library failed to load, the detail says so and the
 * sparkline still shows. Markers are best-effort: the chart never
 * waits on the ledger.
 */
async function loadChart(coinId, tf) {
  chartCoinId = coinId;
  chartTf = tf;
  const host = $('td-chart');
  if (!host) return;
  const note = $('td-chart-note');
  if (!window.LightweightCharts) {
    if (note) note.textContent = 'The chart library did not load — the 7-day line above is the history this token carries.';
    return;
  }
  let data;
  try { data = await api(`/api/markets/candles?coinId=${encodeURIComponent(coinId)}&tf=${encodeURIComponent(tf)}`); }
  catch { if (note) note.textContent = 'The candle feed could not be read just now.'; return; }
  if (chartCoinId !== coinId) return; // the trader moved on
  const candles = (data && data.candles) || [];
  if (!candles.length) {
    if (note) note.textContent = 'No candle history for this token yet — some launches are younger than their first candle.';
    return;
  }
  if (!chartApi) {
    chartApi = window.LightweightCharts.createChart(host, {
      width: host.clientWidth || 640, height: 260,
      // attributionLogo pinned ON (WS2): the library is TradingView's,
      // Apache-2.0, and its attribution is part of the deal — never
      // let a future options edit silently switch it off.
      layout: { background: { color: 'transparent' }, textColor: '#5d4a26', attributionLogo: true },
      grid: { vertLines: { color: 'rgba(93,74,38,0.12)' }, horzLines: { color: 'rgba(93,74,38,0.12)' } },
      timeScale: { timeVisible: true },
    });
    chartSeries = chartApi.addCandlestickSeries({ upColor: '#2e9e5b', downColor: '#c0392b', borderVisible: false, wickUpColor: '#2e9e5b', wickDownColor: '#c0392b' });
  }
  const seen = new Map();
  for (const cd of candles) seen.set(Math.floor(cd.t / 1000), { time: Math.floor(cd.t / 1000), open: cd.o, high: cd.h, low: cd.l, close: cd.c });
  chartSeries.setData([...seen.values()].sort((a, b) => a.time - b.time));
  chartApi.timeScale().fitContent();
  if (note) {
    note.textContent = data.derivedFromCloses
      ? `Candles derived from the hourly closes this token's history carries (via ${data.source || 'the market lanes'}) — open/high/low are the closes' own extremes, not traded candles.`
      : `Candles via ${data.source || 'the market lanes'}.`;
  }
  // Own trades on this token, from the ledger.
  try {
    const trades = (await api('/api/trades')).trades || [];
    const markers = trades
      .filter((t) => t.coinId === coinId)
      .map((t) => ({
        time: Math.floor(t.ts / 1000),
        position: t.type === 'open' ? 'belowBar' : 'aboveBar',
        color: t.type === 'open' ? '#2e9e5b' : '#c0392b',
        shape: t.type === 'open' ? 'arrowUp' : 'arrowDown',
        text: t.type === 'open' ? `Bought ${fmtUsd(t.sizeUsd)}` : `Sold ${fmtUsd(t.sizeUsd)}`,
      }))
      .sort((a, b) => a.time - b.time);
    chartSeries.setMarkers(markers);
  } catch { /* markers are a lens on the chart, never a reason it fails */ }
}

/**
 * The due-diligence panel's loader (baseline block 6): one server
 * read composes the token's whole diligence picture — holder
 * concentration, the full safety voices, insider networks, LP
 * lock, dev history — into #td-diligence. Best-effort by design:
 * a failed read leaves a plain note, never a broken detail page.
 */
async function loadDiligence(coinId) {
  const box = $('td-diligence');
  if (!box) return;
  box.innerHTML = '<p class="muted">Reading the diligence panel…</p>';
  try {
    const d = await api(`/api/token/diligence?coinId=${encodeURIComponent(coinId)}`);
    if (detailCoinId !== coinId) return; // the trader moved on
    box.innerHTML = diligenceHtml(d);
  } catch {
    if (detailCoinId === coinId) box.innerHTML = '<p class="muted">The diligence read is unavailable right now.</p>';
  }
}

/** The diligence panel itself: facts with their sources, absences named. */
function diligenceHtml(d) {
  if (!d) return '';
  const parts = ['<h4>Due diligence</h4>'];
  const g = d.goplus;
  if (g) {
    const bits = [];
    if (g.topHolderPct != null) bits.push(`top holder <strong>${g.topHolderPct}%</strong> of supply`);
    if (g.top10HolderPct != null) bits.push(`top 10 hold <strong>${g.top10HolderPct}%</strong>`);
    if (g.holderCount != null) bits.push(`<strong>${Number(g.holderCount).toLocaleString('en-US')}</strong> holders`);
    if (bits.length) parts.push(`<p class="muted">Holders (via GoPlus): ${bits.join(' · ')}.</p>`);
    if (g.flagsAll && g.flagsAll.length) {
      parts.push(g.flagsAll.map((f) => `<p class="flag">${esc(f.name)}${f.level ? ` (${esc(f.level)})` : ''}</p>`).join(''));
    }
  }
  if (d.holders && d.holders.accounts && d.holders.accounts.length) {
    const hd = d.holders;
    const bits = [];
    if (hd.top1Pct != null) bits.push(`largest account <strong>${hd.top1Pct}%</strong> of supply`);
    if (hd.top5Pct != null) bits.push(`top 5 hold <strong>${hd.top5Pct}%</strong>`);
    if (hd.top10Pct != null) bits.push(`top 10 hold <strong>${hd.top10Pct}%</strong>`);
    parts.push(`<p class="muted">Holder structure (the chain itself, via ${esc(hd.lane || 'RPC')}): ${bits.join(' · ')}.</p>` +
      `<table><tr><th>#</th><th>Token account</th><th>Amount</th><th>Share</th></tr>${hd.accounts.slice(0, 10).map((a, i) => `
        <tr><td>${i + 1}</td><td>${esc(String(a.tokenAccount).slice(0, 8))}…</td><td>${fmtAmt(a.amountUi)}</td><td>${a.sharePct != null ? `${a.sharePct}%` : '—'}</td></tr>`).join('')}</table>` +
      `<p class="muted">${esc(hd.note || '')}</p>`);
  }
  if (d.lpLockedPct != null) parts.push(`<p class="muted">Liquidity locked: <strong>${Number(d.lpLockedPct).toFixed(0)}%</strong> (via RugCheck).</p>`);
  if (d.insiders && d.insiders.networks) {
    parts.push(insiderFlagLinesClient(d.insiders));
  }
  if (d.rugcheckRisks && d.rugcheckRisks.length) {
    parts.push(`<p class="muted">RugCheck's full risk list:</p>` + d.rugcheckRisks.map((r) => `<p class="flag">${esc(r.name)}${r.level ? ` (${esc(r.level)})` : ''}${r.description ? ` — ${esc(r.description)}` : ''}</p>`).join(''));
  }
  const dev = d.dev;
  if (dev && dev.authority) {
    if (dev.createdTokens && dev.createdTokens.length) {
      const others = dev.createdTokens.filter((t) => t.mint !== d.mint).slice(0, 8);
      parts.push(`<p class="muted">Mint authority <strong>${esc(dev.authority.slice(0, 4))}…${esc(dev.authority.slice(-4))}</strong> has created ${dev.createdTokens.length} token(s) readable on-chain${others.length ? `: ${others.map((t) => esc(t.name || t.symbol || 'unnamed')).join(', ')}` : ''}.</p>`);
    } else if (dev.createdTokens) {
      parts.push(`<p class="muted">Mint authority <strong>${esc(dev.authority.slice(0, 4))}…${esc(dev.authority.slice(-4))}</strong> — no other created tokens readable for it.</p>`);
    } else {
      parts.push(`<p class="muted">Mint authority <strong>${esc(dev.authority.slice(0, 4))}…${esc(dev.authority.slice(-4))}</strong> — its created-token history is not readable on the configured lanes.</p>`);
    }
  } else if (dev && dev.renounced) {
    parts.push('<p class="muted">Mint authority: renounced — the creator can no longer mint new supply.</p>');
  }
  if (d.solanaTracker) {
    const st = d.solanaTracker;
    const bits = [];
    if (st.riskScore != null) bits.push(`risk score <strong>${st.riskScore} / 10</strong>`);
    if (st.bundlerPct != null) bits.push(`launch-block buys hold <strong>${Number(st.bundlerPct).toFixed(1)}%</strong>`);
    if (st.sniperPct != null) bits.push(`snipers <strong>${Number(st.sniperPct).toFixed(1)}%</strong>`);
    if (st.insiderPct != null) bits.push(`insiders <strong>${Number(st.insiderPct).toFixed(1)}%</strong>`);
    if (bits.length) parts.push(`<p class="muted">Solana Tracker: ${bits.join(' · ')}.</p>`);
  }
  if (d.solsniffer) {
    const ss = d.solsniffer;
    const bits = [];
    if (ss.snifscore != null) bits.push(`Snifscore <strong>${esc(ss.snifscore)} / 100</strong>`);
    const counts = [];
    if (ss.highCount != null) counts.push(`${esc(ss.highCount)} high`);
    if (ss.moderateCount != null) counts.push(`${esc(ss.moderateCount)} moderate`);
    if (ss.lowCount != null) counts.push(`${esc(ss.lowCount)} low`);
    if (counts.length) bits.push(`audit risks: ${counts.join(' · ')}`);
    if (bits.length) parts.push(`<p class="muted">SolSniffer: ${bits.join(' · ')}.</p>`);
  }
  if (d.cielo) {
    const ci = d.cielo;
    const bits = [];
    if (ci.swapCount != null) bits.push(`<strong>${esc(ci.swapCount)}</strong> recent swaps`);
    if (ci.buyCount != null && ci.sellCount != null) bits.push(`${esc(ci.buyCount)} buys · ${esc(ci.sellCount)} sells`);
    if (ci.distinctWallets != null) bits.push(`${esc(ci.distinctWallets)} wallets`);
    if (ci.totalUsd != null) bits.push(`${esc(fmtUsd(ci.totalUsd))} moved`);
    if (bits.length) parts.push(`<p class="muted">Cielo: ${bits.join(' · ')}.</p>`);
  }
  if (parts.length === 1) parts.push('<p class="muted">No diligence reads landed for this token — no verified mint, or the lanes have no report for it.</p>');
  return parts.join('');
}

/** The insider line, client-side twin of the server's wording law:
 * counts only, the "detected" form — no still-held percentage
 * exists to render (Audit50 killed it: the source field is not a
 * share of supply). */
function insiderFlagLinesClient(facts) {
  const netWord = facts.networks === 1 ? 'network' : 'networks';
  const walletPart = facts.wallets != null ? ` (${Number(facts.wallets).toLocaleString('en-US')} linked wallets)` : '';
  return `<p class="flag">RugCheck insider check: ${facts.networks} insider ${netWord}${walletPart} detected on this token.</p>`;
}

function showTokenDetail(coinId) {
  const c = markets.find((m) => m.id === coinId) || launchRows.find((m) => m.id === coinId);
  if (!c) return;
  detailCoinId = coinId;
  const spark = c.sparkline_in_7d && Array.isArray(c.sparkline_in_7d.price) ? c.sparkline_in_7d.price : [];
  $('td-body').innerHTML =
    `<h4>${esc(c.name)} (${esc(String(c.symbol || '').toUpperCase())})</h4>` +
    profileHtml(c) +
    (c.viewOnly
      ? `<p class="flag">${esc(c.viewOnlyReason || 'This token cannot be traded yet.')}</p>`
      : `<p>Price: <strong>${fmtUsd(c.current_price)}</strong> · 24h: <span class="${(c.price_change_percentage_24h || 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(c.price_change_percentage_24h)}</span></p>` +
        (spark.length >= 2 ? `<p>${sparkSvg(spark)} <span class="muted">7 days, hourly${c.sparklineSource ? ` · history via ${esc(c.sparklineSource)}` : ''}</span></p>` : '') +
        `<div class="chart-box"><div class="row">${['15m', '1h', '4h', '1d'].map((tf) => `<button type="button" data-tf="${tf}" class="${tf === chartTf ? 'chip-on' : ''}">${tf}</button>`).join(' ')}</div><div id="td-chart"></div><p class="muted" id="td-chart-note"></p><p class="muted chart-credit">Chart by <a href="https://www.tradingview.com/" target="_blank" rel="noopener">TradingView</a> (Lightweight Charts™, Apache-2.0)</p></div>` +
        detailStatsHtml(c) +
        lifecycleHtml(c) +
        (c.newLaunch ? `<p class="flag">NEW LAUNCH${c.launchedAt ? ` — ${esc(ageLabel(c.launchedAt))}` : ''}. Fresh tokens are the wildest water in the market: size like it.</p>` : '') +
        `<p class="muted">Priced via ${esc(c.source || '—')}${c.liquidity != null ? ` · liquidity ${fmtUsd(c.liquidity)}` : ''}${c.market_cap != null ? ` · market cap ${fmtUsd(c.market_cap)}` : ''}</p>` +
        (c.risk ? `<p class="${RISK_CLASS[c.risk.band] || 'muted'}">${esc(riskBadgeText(c.risk))}${esc(lpLockText(c.risk))}</p>` : '') +
        (c.security ? `<p class="muted">${esc(goplusSummaryText(c.security))}</p>` : '') +
        (c.thinLiquidity ? `<p class="flag">Thin liquidity — about ${fmtUsd(c.liquidity)} pooled. Quotes this thin can jump or slip between open and close.</p>` : '') +
        `<div id="td-diligence"></div>` +
        `<p><button data-buy="${esc(c.id)}">Buy</button></p>`);
  $('markets-wrap').classList.add('hidden');
  $('token-detail').classList.remove('hidden');
  for (const b of document.querySelectorAll('[data-buy]')) b.addEventListener('click', () => openTradeBox(b.dataset.buy));
  for (const b of document.querySelectorAll('[data-tf]')) b.addEventListener('click', () => { chartTf = b.dataset.tf; showTokenDetail(coinId); });
  if (!c.viewOnly) {
    loadChart(coinId, chartTf);
    loadDiligence(coinId);
  }
}

function backToMarkets() {
  detailCoinId = null;
  chartCoinId = null; // an in-flight candle read for the old token must not draw into the next view
  $('token-detail').classList.add('hidden');
  $('markets-wrap').classList.remove('hidden');
}

// ---------- RugCheck risk badges + GoPlus signals ----------
// A badge is information, never a gate: it renders where the server
// attached one (verified mint only) and says so when it is stale.
// No badge is a normal state — most rows simply have no verified
// Solana mint or no RugCheck report, and the desk does not guess.
// GoPlus is the second, independent safety voice beside RugCheck:
// its own signal, its own label. When the two disagree, the desk
// shows both and says so — disagreement is information too.
const RISK_CLASS = { Good: 'note', Caution: 'flag', Danger: 'neg' };

function riskBadgeText(risk) {
  return `RugCheck: ${risk.band} (score ${risk.score})${risk.stale ? ' — stale' : ''}`;
}

function goplusSummaryText(sec) {
  const flags = sec.flags || [];
  const head = flags.length ? flags[0].name.split(' — ')[0] : 'no authority flags';
  const more = flags.length > 1 ? ` +${flags.length - 1} more` : '';
  return `GoPlus: ${head}${more}${sec.stale ? ' — stale' : ''}`;
}

/** Danger by one voice and not the other is a disagreement worth naming. */
function safetyDisagree(risk, sec) {
  if (!risk || !sec) return false;
  const rugDanger = risk.band === 'Danger';
  const goDanger = (sec.flags || []).some((f) => f.level === 'danger');
  return rugDanger !== goDanger;
}

// The served list is the liquid core of an all-coins universe
// (thousands of rows); the table renders a page of it, never the
// whole thing — search is how the rest is reached, and the server
// search below reaches past the loaded list into the full index.
const RENDER_LIMIT = 250;

/**
 * The launch board (baseline block 5): the wire's rows grouped by
 * lifecycle — New / Almost-Bonded / Graduated — with the stage's
 * basis stated under the columns, and filters over the fields the
 * pairs already carry (liquidity, age, text). A pairless launch
 * has no pair to read a stage from: it sits in New, labeled
 * view-only, which is exactly what it is.
 */
const LAUNCH_GROUPS = [
  { key: 'new', title: 'New' },
  { key: 'almost-bonded', title: 'Almost bonded' },
  { key: 'graduated', title: 'Graduated' },
];
let launchFilters = { minLiq: 0, maxAgeMin: 0, q: '' };

function launchRowHtml(c) {
  return `<tr><td><button class="xlinklike" data-detail="${esc(c.id)}">${c.profile && c.profile.icon ? `<img class="launch-icon-sm" src="${esc(c.profile.icon)}" alt="" loading="lazy"> ` : ''}${esc(c.name)} (${esc(String(c.symbol || '').toUpperCase())})</button> <span class="flag">NEW LAUNCH${c.launchedAt ? ` · ${esc(ageLabel(c.launchedAt))}` : ''}</span></td>
  <td>${c.viewOnly ? '—' : fmtUsd(c.current_price)}</td>
  <td>${c.liquidity != null ? fmtUsd(c.liquidity) : '—'}</td>
  <td>${c.viewOnly ? `<span class="muted" title="${esc(c.viewOnlyReason || '')}">View only</span>` : `<button data-buy="${esc(c.id)}">Buy</button>`}</td></tr>`;
}

function renderLaunchBoard(rows) {
  const f = launchFilters;
  const filtered = rows.filter((c) => {
    if (f.minLiq > 0 && !(c.liquidity != null && c.liquidity >= f.minLiq)) return false;
    if (f.maxAgeMin > 0 && c.launchedAt && (Date.now() - c.launchedAt) > f.maxAgeMin * 60000) return false;
    if (f.q && !`${c.name} ${c.symbol || ''} ${c.id}`.toLowerCase().includes(f.q)) return false;
    return true;
  });
  $('market-count').textContent = `${filtered.length} of ${rows.length} launches on the wire`;
  const groupOf = (c) => c.lifecycle || 'new';
  $('markets').innerHTML =
    `<div class="row launch-filters">
      <label>Min liquidity ($) <input id="lf-liq" type="number" min="0" step="any" value="${f.minLiq || ''}"></label>
      <label>Max age (min) <input id="lf-age" type="number" min="0" step="any" value="${f.maxAgeMin || ''}"></label>
      <label>Filter <input id="lf-q" type="search" value="${esc(f.q)}" placeholder="name, symbol, mint"></label>
    </div>` +
    LAUNCH_GROUPS.map((g) => {
      const mine = filtered.filter((c) => groupOf(c) === g.key);
      return `<h4>${esc(g.title)} <span class="muted">(${mine.length})</span></h4>` +
        (mine.length
          ? `<table><tr><th>Token</th><th>Price</th><th>Liquidity</th><th></th></tr>${mine.map(launchRowHtml).join('')}</table>`
          : '<p class="muted">Nothing in this stage right now.</p>');
    }).join('') +
    `<p class="muted">Stages are read off each token's pair: still on the pump.fun bonding curve (New, or Almost bonded when its pooled liquidity nears the migration zone), or migrated onto a DEX (Graduated). DexScreener does not publish the curve % itself — the stage is the pair's honest proxy, and each token's detail page states its basis.</p>`;
  const wire = (id, key, parse) => {
    const el = $(id);
    if (el) el.addEventListener('input', () => { launchFilters[key] = parse(el.value); renderMarkets(); });
  };
  wire('lf-liq', 'minLiq', (v) => Number(v) || 0);
  wire('lf-age', 'maxAgeMin', (v) => Number(v) || 0);
  wire('lf-q', 'q', (v) => v.trim().toLowerCase());
  for (const b of document.querySelectorAll('[data-buy]')) b.addEventListener('click', () => openTradeBox(b.dataset.buy));
  for (const b of document.querySelectorAll('[data-detail]')) b.addEventListener('click', () => showTokenDetail(b.dataset.detail));
}

function renderMarkets() {
  if (!address) { $('markets').textContent = 'Sign in to load the desk.'; $('market-count').textContent = ''; return; }
  if (detailCoinId) { showTokenDetail(detailCoinId); return; }
  const inLaunches = marketMode === 'launches';
  if (inLaunches) { renderLaunchBoard(launchRows); return; }
  const source = inLaunches ? launchRows : markets;
  const q = marketQuery.trim().toLowerCase();
  let shown = (!inLaunches && q)
    ? source.filter((c) => String(c.name).toLowerCase().includes(q) || String(c.symbol).toLowerCase().includes(q) || String(c.id).toLowerCase() === q)
    : source;
  if (watchOnly && !inLaunches) shown = shown.filter((c) => watchlist.includes(c.id));
  if (!inLaunches) shown = applyScreener(shown);
  const page = shown.slice(0, RENDER_LIMIT);
  $('market-count').textContent = inLaunches
    ? `${shown.length} new launches on the wire`
    : `${shown.length} of ${markets.length} tokens loaded` +
      (page.length < shown.length ? ` — showing the first ${page.length}; search finds any token` : '');
  $('markets').innerHTML = page.length ? `<table><tr><th>Token</th><th>Price</th><th>7d</th><th>24h</th><th>Source</th><th>Risk</th><th></th></tr>${page.map((c) => `
    <tr><td><button class="xlinklike" data-detail="${esc(c.id)}">${esc(c.name)} (${esc(String(c.symbol || '').toUpperCase())})</button>${c.newLaunch ? ` <span class="flag">NEW LAUNCH${c.launchedAt ? ` · ${esc(ageLabel(c.launchedAt))}` : ''}</span>` : ''}</td><td>${c.viewOnly ? '—' : fmtUsd(c.current_price)}</td>
    <td>${c.viewOnly ? '' : sparkSvg(c.sparkline_in_7d && c.sparkline_in_7d.price)}</td>
    <td class="${(c.price_change_percentage_24h || 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(c.price_change_percentage_24h)}</td>
    <td class="muted">${esc(c.source || '—')}</td>
    <td>${c.risk ? `<span class="${RISK_CLASS[c.risk.band] || 'muted'}">${esc(riskBadgeText(c.risk))}</span>` : '<span class="muted">—</span>'}${c.security ? `<br><span class="muted">${esc(goplusSummaryText(c.security))}</span>` : ''}</td>
    <td>${c.viewOnly ? `<span class="muted" title="${esc(c.viewOnlyReason || '')}">View only</span>` : `<button data-buy="${esc(c.id)}">Buy</button> <button data-quickbuy="${esc(c.id)}" data-amt="25" title="One-click buy, $25 paper, no plan">$25</button> <button data-quickbuy="${esc(c.id)}" data-amt="100" title="One-click buy, $100 paper, no plan">$100</button>`} <button data-watch="${esc(c.id)}" title="Star this token">${watchlist.includes(c.id) ? '★' : '☆'}</button></td></tr>`).join('')}</table>`
    : (inLaunches ? '<p class="muted">The launch wire is quiet right now.</p>' : '<p class="muted">No tokens match that search.</p>');
  for (const b of document.querySelectorAll('[data-buy]')) b.addEventListener('click', () => openTradeBox(b.dataset.buy));
  for (const b of document.querySelectorAll('[data-quickbuy]')) b.addEventListener('click', async () => {
    // 1-click preset buy: a plain market buy at the preset size,
    // no plan — the ticket is for planned trades; this is for
    // speed. The server's answer (including the pre-season gate's
    // sentence) is the result either way.
    b.disabled = true;
    try {
      await api('/api/trade/open', { method: 'POST', body: JSON.stringify({ coinId: b.dataset.quickbuy, sizeUsd: Number(b.dataset.amt), reason: 'Quick buy' }) });
      await refresh();
    } catch (e) { alert(e.message); }
    finally { b.disabled = false; }
  });
  for (const b of document.querySelectorAll('[data-detail]')) b.addEventListener('click', () => showTokenDetail(b.dataset.detail));
  for (const b of document.querySelectorAll('[data-watch]')) b.addEventListener('click', async () => {
    try {
      const r = await api('/api/watchlist', { method: 'POST', body: JSON.stringify({ coinId: b.dataset.watch }) });
      watchlist = r.watchlist || [];
      renderMarkets();
    } catch (e) { alert(e.message); }
  });
}

/**
 * Screener filters (baseline block 7): minimums over the fields
 * the payload already carries — liquidity, market cap, 24h
 * volume — plus sorts. A row that does not carry a filtered field
 * cannot pass that filter (the desk filters on what it can see,
 * and says so in the filter labels); sorting is stable over the
 * desk's own order.
 */
let screener = { minLiq: 0, minMcap: 0, minVol: 0, sort: '' };
function applyScreener(rows) {
  let out = rows;
  if (screener.minLiq > 0) out = out.filter((c) => c.liquidity != null && c.liquidity >= screener.minLiq);
  if (screener.minMcap > 0) out = out.filter((c) => c.market_cap != null && c.market_cap >= screener.minMcap);
  if (screener.minVol > 0) out = out.filter((c) => c.volume24h != null && c.volume24h >= screener.minVol);
  const key = {
    mcap: (c) => c.market_cap ?? -1,
    volume: (c) => c.volume24h ?? -1,
    change: (c) => c.price_change_percentage_24h ?? -Infinity,
    price: (c) => c.current_price ?? -1,
  }[screener.sort];
  if (key) out = [...out].sort((a, b) => key(b) - key(a));
  return out;
}
for (const [id, key] of [['sf-liq', 'minLiq'], ['sf-mcap', 'minMcap'], ['sf-vol', 'minVol']]) {
  $(id).addEventListener('input', () => { screener[key] = Number($(id).value) || 0; if (address) renderMarkets(); });
}
$('sf-sort').addEventListener('change', () => { screener.sort = $('sf-sort').value; if (address) renderMarkets(); });

$('watch-toggle').addEventListener('click', () => {
  watchOnly = !watchOnly;
  $('watch-toggle').setAttribute('aria-expanded', String(watchOnly));
  $('watch-toggle').classList.toggle('chip-on', watchOnly);
  if (address) renderMarkets();
});

function openTradeBox(coinId) {
  tradeCoin = markets.find((m) => m.id === coinId);
  if (!tradeCoin) {
    // A launch-wire row trades through the same ticket: adopt it
    // into the loaded list so the desk treats it like any token.
    const fresh = launchRows.find((m) => m.id === coinId);
    if (fresh && !fresh.viewOnly) { markets.push(fresh); tradeCoin = fresh; }
  }
  if (!tradeCoin || tradeCoin.viewOnly) return;
  // Every open starts pristine: size/target/stop from a previous ticket
  // must never ride into this one (a second buy once inherited a filled
  // size and was rejected for insufficient cash). This reset lives ONLY
  // here — the open action itself — so re-renders can never wipe a plan
  // the user is actively typing.
  $('tm-size').value = '';
  $('tm-target').value = '';
  $('tm-stop').value = '';
  $('tm-trail').value = '';
  $('tm-reason').value = '';
  $('tm-slip').innerHTML = '';
  $('tm-title').textContent = `Buy ${tradeCoin.name} @ ${fmtUsd(tradeCoin.current_price)}`;
  // The risk badge shows BEFORE confirm — the last honest moment to
  // see it. It never disables the trade; knowing is the point.
  const risk = tradeCoin.risk;
  const sec = tradeCoin.security || null;
  $('tm-risk').innerHTML = (risk
    ? `<p class="${RISK_CLASS[risk.band] || 'muted'}">${esc(riskBadgeText(risk))}${esc(lpLockText(risk))}${risk.fetchedAt ? ` <span class="muted">· checked ${esc(new Date(risk.fetchedAt).toLocaleString())}</span>` : ''}</p>` +
      (risk.flags && risk.flags.length
        ? risk.flags.map((f) => `<p class="flag">${esc(f.name)}${f.level ? ` (${esc(f.level)})` : ''}</p>`).join('')
        : '<p class="muted">No risk flags in the report.</p>')
    : '<p class="muted">No RugCheck badge for this token — no verified Solana mint or no report. The trade is yours to judge.</p>') +
    // GoPlus, the second voice, in the same before-confirm moment:
    // its own label, its own flags, never merged into RugCheck's
    // verdict — and when the two disagree, the ticket says so.
    (sec
      ? `<p class="muted">GoPlus — a second, independent safety check${sec.fetchedAt ? ` · checked ${esc(new Date(sec.fetchedAt).toLocaleString())}` : ''}${sec.stale ? ' · <span class="flag">stale</span>' : ''}</p>` +
        (sec.flags && sec.flags.length
          ? sec.flags.map((f) => `<p class="flag">${esc(f.name)}${f.level ? ` (${esc(f.level)})` : ''}</p>`).join('')
          : '<p class="muted">GoPlus reports no mint, freeze, or metadata flags on this token.</p>') +
        (sec.topHolderPct != null
          ? `<p class="muted">Largest holder: ${esc(String(sec.topHolderPct))}% of supply${sec.holderCount != null ? ` · ${esc(Number(sec.holderCount).toLocaleString())} holders` : ''} (via GoPlus).</p>`
          : '')
      : '<p class="muted">No GoPlus signal for this token — no verified Solana mint or no report.</p>') +
    (safetyDisagree(risk, sec)
      ? '<p class="flag">The two safety checks disagree on this token — read both. The disagreement is information too.</p>'
      : '') +
    // Thin liquidity is a warning in the same spirit: the desk
    // names it before confirm and blocks nothing. Prices on tokens
    // this thin can move between the quote you see and the close.
    (tradeCoin.thinLiquidity
      ? `<p class="flag">Thin liquidity — about ${fmtUsd(tradeCoin.liquidity)} pooled for this token. Quotes on tokens this thin can jump or slip between open and close. The trade is still yours.</p>`
      : '');
  $('tm-findings').innerHTML = '';
  $('tm-flags').innerHTML = '';
  $('trade-modal').classList.remove('hidden');
  previewFlags(); // the habit flags for the ticket as opened; typing re-runs them
}

/**
 * Pre-buy flags (Eric, 2026-12-15: "it doesn't flag you before you
 * buy the way UvU does"). The server runs the open detectors
 * against the ticket as it stands — oversizing, chasing, revenge
 * re-entry, the risk band — and the ticket shows them as warnings
 * with the numbers that triggered them. The same preview carries
 * RugCheck's insider-network facts for the token (the linked-
 * wallet networks detected on it — counts, never a still-held
 * percentage), fetched server-side only because this ticket is
 * open. Advisory only: Confirm stays
 * live whatever they say. Best-effort: a failed preview leaves
 * the flags area as it was; the trade itself never waits on it,
 * and the real open re-runs the same detectors for the record.
 */
let previewTimer = null;
let previewSeq = 0;
async function previewFlags() {
  if (!tradeCoin || $('trade-modal').classList.contains('hidden')) return;
  const seq = ++previewSeq;
  const body = {
    coinId: tradeCoin.id,
    sizeUsd: Number($('tm-size').value) || 0,
    targetPct: $('tm-target').value === '' ? null : Number($('tm-target').value) / 100,
    stopPct: $('tm-stop').value === '' ? null : Number($('tm-stop').value) / 100,
    trailingStopPct: $('tm-trail').value === '' ? null : Number($('tm-trail').value) / 100,
  };
  try {
    const r = await api('/api/trade/preview', { method: 'POST', body: JSON.stringify(body) });
    if (seq !== previewSeq) return; // a newer keystroke owns the ticket now
    const flags = (r.findings || []).filter((f) => (f.points || 0) > 0);
    const insider = Array.isArray(r.insiderFlags) ? r.insiderFlags : [];
    const parts = [];
    // Insider facts are about the token, not the size: they show
    // from the moment the ticket opens, before any size is typed.
    if (insider.length) parts.push(insider.map((line) => `<p class="flag">${esc(line)}</p>`).join(''));
    if (flags.length) {
      parts.push(`<p class="muted">RemBo's pre-trade flags — warnings, not blocks. The trade stays yours:</p>` +
        flags.map((f) => `<p class="flag">${esc(f.text)}</p>`).join(''));
    } else if (body.sizeUsd > 0 && !insider.length) {
      parts.push('<p class="note">No pre-trade flags on this ticket.</p>');
    }
    $('tm-flags').innerHTML = parts.join('');
    // Slippage, quoted before the fill (baseline block 7): when
    // the token's row carries liquidity, the paper fill crosses
    // the spread by the band — the ticket says the expected cost
    // up front, and the record discloses the actual.
    $('tm-slip').innerHTML = r.slippagePct != null
      ? `<p class="muted">Paper fills on this token simulate slippage of about ${esc(String(r.slippagePct))}% (its pooled liquidity sets the band) — the fill price, not the quote, is what your position carries.</p>`
      : '';
  } catch { /* the flags are advice; their absence blocks nothing */ }
}

function schedulePreview() {
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(previewFlags, 400);
}

function showFindings(findings, title) {
  const box = $('tm-findings');
  box.innerHTML = `<strong>${esc(title)}</strong>` + (findings && findings.length
    ? findings.map((f) => `<p class="${f.points > 0 ? 'flag' : 'note'}">${esc(f.text)}</p>`).join('')
    : '<p class="muted">No flags on this trade.</p>');
}

async function renderBookRisk() {
  // Open-book risk (lib/sizing.js, /api/desk/risk): the desk's own
  // marks, the grade's own bands — what the book loses if every
  // stop is hit, and which positions carry no stop at all.
  const box = $('book-risk');
  if (!box || !address) return;
  try {
    const r = await api('/api/desk/risk');
    if (!r.positions || !r.positions.length) { box.innerHTML = ''; return; }
    const unstopped = r.positions.filter((p) => p.unstopped);
    box.innerHTML = `<p class="muted">Book risk at stop: <strong>${fmtUsd(r.totalRiskUsd)}</strong>` +
      (r.totalRiskPctOfEquity != null ? ` (${r.totalRiskPctOfEquity}% of equity)` : '') +
      (unstopped.length ? ` · <span class="flag">${unstopped.length} position(s) with no stop — ${fmtUsd(r.unstoppedValue)} rides unprotected.</span>` : '') +
      `</p>`;
  } catch { box.innerHTML = ''; }
}

// ---------- The Academy (TA, MoMs BaCemINt) ----------
// RemBo diagnoses, UnCoL StIM teaches, the re-sit proves it.
// The plan is personal: assigned walkthroughs come from the
// player's own failed inputs. The practice read is a
// rehearsal — the server says, and we repeat, that it counts
// for nothing and changes nothing.
async function renderAcademy() {
  const box = $('academy-panel');
  if (!box || !address) return;
  try {
    const plan = await api('/api/academy');
    if (!plan || plan.enrolled === undefined) return;
    const d = plan.diagnosis;
    let html = '<h3>The Academy — your diagnosis and your lessons</h3>';
    html += `<p class="muted">${esc(d.note)}</p>`;
    if (d.graded) {
      html += '<p>' + d.inputs.map((i) => `<strong>${esc(i.name)}</strong>: ${i.score}/20${i.assigned ? ` — ${i.lost} lost` : ''}`).join(' · ') + '</p>';
      const findings = d.inputs.flatMap((i) => i.findings.map((f) => ({ input: i.name, ...f })));
      if (findings.length) html += findings.map((f) => `<p class="flag">${esc(f.input)} — ${esc(f.text)}</p>`).join('');
    }
    if (plan.barsNote) html += `<p class="note">${esc(plan.barsNote)}</p>`;
    for (const w of plan.walkthroughs) {
      html += `<h4>${esc(w.title)} — ${esc(w.name)}${w.assigned ? ' · <span class="flag">assigned to you</span>' : ''}</h4>` +
        w.lesson.map((p) => `<p>${esc(p)}</p>`).join('') +
        '<ol>' + w.steps.map((s) => `<li>${esc(s)}</li>`).join('') + '</ol>' +
        `<p class="muted">The drill: ${esc(w.drill)}</p>`;
    }
    if (plan.practice) {
      html += `<p class="note"><strong>Practice read:</strong> ${esc(plan.practice.note)} Current rehearsal total: <strong>${plan.practice.total == null ? 'does not count yet' : plan.practice.total + ' / 100'}</strong>.</p>`;
    }
    html += `<p class="muted">${esc(plan.resit)}</p>`;
    box.innerHTML = html;
  } catch { /* the static circle copy stands */ }
}

async function renderNotebook() {
  if (!address) return;
  const nb = await api('/api/internship/notebook');
  const lean = [1, 2, 3, 4, 5].map((i) => `${esc(nb.lean[i].name)}: ${nb.lean[i].findings} finding(s), ${nb.lean[i].pointsAtRisk} pts at risk`).join(' · ');
  $('notebook').innerHTML = `<p class="muted">Attempt ${nb.attempt} · ${nb.opens} opens · ${nb.closes} closes<br>${lean}</p>` +
    (nb.findings.length ? nb.findings.map((f) => `<p class="${f.points > 0 ? 'flag' : 'note'}">${esc(f.text)}</p>`).join('') : '<p class="muted">No findings yet — trade, and RemBo writes.</p>') +
    (nb.shadow ? `<p class="note"><strong>The other you:</strong> ${esc(nb.shadow.line)}${nb.shadow.worstMoment ? ` Costliest moment: ${esc(nb.shadow.worstMoment.text)}` : ''}</p>` : '');
  renderStanding(nb);
}

// ---------- The verdict station (RemBo's Console, MoMs BaCemINt) ----------
// Standing is a read of the same server state the table works from —
// attempt, opens, closes, and progress against the mechanical bars.
// The grade itself is NOT computed here: it exists only when RemBo
// reveals it at finalize, in the grade box below.
function renderStanding(nb) {
  if (!account || !nb) return;
  const bars =
    `Opens: <strong>${nb.opens}</strong> (the grade counts at 10+) · ` +
    `Closes: <strong>${nb.closes}</strong> of 5 (bar) · ` +
    `Realized P&amp;L: <span class="${account.realized >= 0 ? 'pos' : 'neg'}">${fmtUsd(account.realized)}</span> of +$100 (bar — displayed, never scored)`;
  $('standing').innerHTML =
    `Attempt ${account.attempt} · Status: <strong>${esc(account.status)}</strong><br>${bars}` +
    (account.status === 'intern'
      ? '<p class="muted">Finalize here and RemBo reveals the end grade from this attempt\'s record — the verdict happens at this console, and only here.</p>'
      : '');
}

function renderGrade(g) {
  const inputs = g.bestWindow ? [1, 2, 3, 4, 5].map((i) => `${esc(g.windows[g.bestWindow.index].inputs[i].name)} ${g.bestWindow.inputs[i]}`).join(' · ') : '—';
  $('grade-box').innerHTML = `<h3>End grade — ${g.passed ? '<span class="pos">PASS → WuRkFoRsE</span>' : '<span class="neg">FAIL → TrAdAhOLiCs AnOnNoMuS</span>'}</h3>
    <p>Total: <strong>${g.total == null ? 'does not count yet' : g.total + ' / 100'}</strong> · ${inputs}</p>
    ${g.reasons.map((r) => `<p class="muted">${esc(r)}</p>`).join('')}`;
}

// Search works in two reaches: the loaded list filters instantly,
// and a debounced server search reaches past it into the full
// index (any token by name, ticker, or mint address). Server hits
// merge into the loaded list, so a found token's Buy button and
// ticket behave exactly like a listed token's. A stale response
// (the typist has moved on) is dropped by sequence number.
let searchSeq = 0;
let searchTimer = null;
async function serverSearch(q) {
  const seq = ++searchSeq;
  try {
    const payload = await api(`/api/markets/search?q=${encodeURIComponent(q)}`);
    if (seq !== searchSeq) return; // a newer keystroke owns the box now
    const known = new Set(markets.map((m) => m.id));
    let added = false;
    for (const row of payload.markets || []) {
      if (!known.has(row.id)) { markets.push(row); added = true; }
    }
    if (added && address) renderMarkets();
  } catch { /* the local filter's answer stands; search is best-effort */ }
}

$('market-search').addEventListener('input', (e) => {
  marketQuery = e.target.value;
  if (marketMode !== 'list') { marketMode = 'list'; $('launches-toggle').setAttribute('aria-expanded', 'false'); }
  if (detailCoinId) backToMarkets();
  if (address) renderMarkets();
  const q = marketQuery.trim();
  if (searchTimer) clearTimeout(searchTimer);
  if (q.length >= 2) searchTimer = setTimeout(() => serverSearch(q), 350);
});
$('connect-btn').addEventListener('click', () => connect().catch((e) => alert(e.message)));
$('privy-btn').addEventListener('click', () => $('privy-box').classList.toggle('hidden'));
function privyAlert(e) {
  if (e && (e.code === 'storage_error' || /unable to access storage/i.test(e.message || ''))) {
    alert("Email sign-in couldn't access browser storage — try your regular browser or Phantom");
    return;
  }
  alert(e.message);
}
$('privy-send').addEventListener('click', () => privySendCode().catch(privyAlert));
$('privy-login').addEventListener('click', () => privyLogin().catch(privyAlert));
$('logout-btn').addEventListener('click', async () => { await api('/api/auth/logout', { method: 'POST' }); address = null; account = null; privySessionLive = false; renderAuth(); $('markets').textContent = 'Sign in to load the desk.'; $('wallet-panel').innerHTML = ''; $('approvals-panel').innerHTML = ''; $('standing').innerHTML = ''; $('grade-box').innerHTML = ''; $('closed-positions').innerHTML = ''; $('season-banner').classList.add('hidden'); backToMarkets(); });
$('tm-cancel').addEventListener('click', () => $('trade-modal').classList.add('hidden'));
// Clicking the backdrop closes the ticket without buying (Eric,
// 2026-12-15: "you should be able to click out of the buy box and
// it close"). Only a click ON the backdrop itself — clicks inside
// the box are the box's own business.
$('trade-modal').addEventListener('click', (e) => {
  if (e && e.target === $('trade-modal')) $('trade-modal').classList.add('hidden');
});
for (const id of ['tm-size', 'tm-target', 'tm-stop', 'tm-trail']) $(id).addEventListener('input', schedulePreview);
for (const b of document.querySelectorAll('[data-size-pct]')) {
  b.addEventListener('click', () => {
    if (!account) return;
    const pct = Number(b.dataset.sizePct);
    $('tm-size').value = Math.max(1, Math.floor(account.cash * pct) / 100);
    schedulePreview();
  });
}
$('tm-sizebyrisk').addEventListener('click', async () => {
  // The sizing calculator (lib/sizing.js, /api/desk/sizing): the
  // trader names the risk, the desk does the arithmetic against
  // the canon bands — the size that risks exactly that much
  // between this price and the stop on the ticket.
  const out = $('tm-sizing');
  const riskPct = Number($('tm-riskpct').value);
  const stopPct = $('tm-stop').value === '' ? null : Number($('tm-stop').value);
  if (!tradeCoin || !(riskPct > 0)) { out.textContent = 'Name a risk % first (the rule: ≤1% disciplined, 1–2% stretched, over 2% reckless).'; return; }
  if (!(stopPct > 0)) { out.textContent = 'Set a stop % on the ticket first — sizing needs the distance you are risking across.'; return; }
  try {
    const r = await api('/api/desk/sizing', { method: 'POST', body: JSON.stringify({ coinId: tradeCoin.id, riskPct, stopPct }) });
    $('tm-size').value = Math.floor(r.sizeUsd * 100) / 100;
    out.textContent = `${fmtUsd(r.riskUsd)} at risk (${r.riskPct}% of ${fmtUsd(r.equityUsd)} equity) → size ${fmtUsd(r.sizeUsd)}. ${r.label}${r.exceedsEquity ? ' Note: that size is larger than your whole equity — the desk will refuse it; the arithmetic is the lesson.' : ''}`;
    schedulePreview();
  } catch (e) { out.textContent = e.message || 'Sizing failed.'; }
});
for (const b of document.querySelectorAll('[data-reason-chip]')) {
  b.addEventListener('click', () => { $('tm-reason').value = b.dataset.reasonChip; });
}
$('tm-confirm').addEventListener('click', async () => {
  const sizeUsd = Number($('tm-size').value);
  const t = $('tm-target').value === '' ? null : Number($('tm-target').value) / 100;
  const s = $('tm-stop').value === '' ? null : Number($('tm-stop').value) / 100;
  const trail = $('tm-trail').value === '' ? null : Number($('tm-trail').value) / 100;
  const reason = $('tm-reason').value.trim() || null;
  try {
    const r = await api('/api/trade/open', { method: 'POST', body: JSON.stringify({ coinId: tradeCoin.id, sizeUsd, targetPct: t, stopPct: s, trailingStopPct: trail, reason }) });
    // A placed buy closes the ticket and returns the trader to the
    // desk, new position on it (Eric, 2026-12-15: "when you buy,
    // the window stays"). The open's findings live in the notebook
    // the refresh re-renders — nothing is lost by closing.
    $('trade-modal').classList.add('hidden');
    await refresh();
  } catch (e) { alert(e.message); }
});

// ---- Token detail: the back button is always there while it's open ----
$('td-back').addEventListener('click', () => { backToMarkets(); if (address) renderMarkets(); });

// ---- What's Cooking at the desk: the same board as the exterior
// window, behind a toggle (Eric's amendment, 2026-12-15) — closed
// by default, opened deliberately, never crowding the list. ----
let cookingOpen = false;
let cookingFetched = false;
$('cooking-toggle').addEventListener('click', async () => {
  cookingOpen = !cookingOpen;
  $('cooking-toggle').setAttribute('aria-expanded', String(cookingOpen));
  $('desk-cooking').classList.toggle('hidden', !cookingOpen);
  if (!cookingOpen || cookingFetched) return;
  cookingFetched = true;
  const box = $('desk-cooking');
  box.innerHTML = '<p class="muted">The board is being written…</p>';
  try {
    const data = await api('/api/whats-cooking');
    const coins = (data && data.coins) || [];
    box.innerHTML = coins.length
      ? `<table class="cooking-table"><tr><th>#</th><th>Coin</th><th>24h</th><th>Freshness</th></tr>${coins.map((c) => `
        <tr><td>${c.rank}</td><td>${esc(c.name)} <span class="muted">(${esc(String(c.symbol || '').toUpperCase())})</span></td>
        <td class="${(c.change24h || 0) >= 0 ? 'pos' : 'neg'}">${c.change24h == null ? '—' : fmtPct(c.change24h)}</td><td>${esc(c.freshness || '')}</td></tr>`).join('')}</table>
        <p class="muted">what people are searching for — not what to buy.</p>`
      : '<p class="muted">Nothing is on the board right now — the kitchen is listening.</p>';
  } catch {
    cookingFetched = false;
    box.innerHTML = '<p class="muted">The board could not be read just now.</p>';
  }
});

// ---- New launches: the toggle swaps the list for the launch wire ----
let launchesOpen = false;
$('launches-toggle').addEventListener('click', async () => {
  launchesOpen = !launchesOpen;
  $('launches-toggle').setAttribute('aria-expanded', String(launchesOpen));
  if (!launchesOpen) {
    marketMode = 'list';
    if (address) renderMarkets();
    return;
  }
  try {
    const payload = await api('/api/markets/launches');
    if (payload && Array.isArray(payload.markets)) launchRows = payload.markets;
  } catch { /* a failed read keeps the last good wire — an outage
    must not render as a quiet market (Audit50, S4 pattern) */ }
  marketMode = 'launches';
  if (detailCoinId) backToMarkets();
  if (address) renderMarkets();
});

// ---- Orders & DCA (baseline block 3): the plan, working ----
// Resting limit buys and DCA schedules live server-side and are
// executed by the plan engine against live prices; this panel is
// only their window. Creation is season-gated server-side — the
// refusal arrives as the gate's own sentence.
async function renderOrders() {
  if (!address) return;
  const coinOptions = markets.filter((m) => !m.viewOnly)
    .map((m) => `<option value="${esc(m.id)}">${esc(m.name)} (${esc(String(m.symbol || '').toUpperCase())})</option>`).join('');
  for (const sel of [$('ord-coin'), $('dca-coin')]) {
    if (!sel) continue;
    const keep = sel.value;
    sel.innerHTML = coinOptions;
    if (keep) sel.value = keep;
  }
  let data;
  try { data = await api('/api/orders'); } catch { return; }
  const orders = (data.orders || []).slice().reverse();
  $('orders-list').innerHTML = orders.length ? `<table><tr><th>Token</th><th>Size</th><th>Limit</th><th>Status</th><th></th></tr>${orders.map((o) => `
    <tr><td>${esc(o.coinId)}</td><td>${fmtUsd(o.sizeUsd)}</td><td>${fmtUsd(o.limitPrice)}</td>
    <td>${esc(o.status)}${o.status === 'filled' ? ' ✓' : ''}${o.lastError ? ` <span class="muted">(last try: ${esc(o.lastError)})</span>` : ''}</td>
    <td>${o.status === 'resting' ? `<button data-cancel-order="${esc(o.id)}">Cancel</button>` : ''}</td></tr>`).join('')}</table>`
    : '<p class="muted">No orders yet.</p>';
  const dcas = (data.dcaSchedules || []).slice().reverse();
  $('dca-list').innerHTML = dcas.length ? `<table><tr><th>Token</th><th>Size</th><th>Every</th><th>Runs</th><th>Status</th><th></th></tr>${dcas.map((d) => `
    <tr><td>${esc(d.coinId)}</td><td>${fmtUsd(d.sizeUsd)}</td><td>${Math.round(d.intervalMs / 3600000 * 10) / 10}h</td>
    <td>${d.runsDone} / ${d.runsTotal}</td>
    <td>${esc(d.status)}${d.lastError ? ` <span class="muted">(last run: ${esc(d.lastError)})</span>` : ''}</td>
    <td>${d.status === 'active' ? `<button data-cancel-dca="${esc(d.id)}">Cancel</button>` : ''}</td></tr>`).join('')}</table>`
    : '<p class="muted">No schedules yet.</p>';
  for (const b of document.querySelectorAll('[data-cancel-order]')) {
    b.addEventListener('click', async () => {
      try { await api('/api/orders/cancel', { method: 'POST', body: JSON.stringify({ orderId: b.dataset.cancelOrder }) }); await renderOrders(); }
      catch (e) { alert(e.message); }
    });
  }
  for (const b of document.querySelectorAll('[data-cancel-dca]')) {
    b.addEventListener('click', async () => {
      try { await api('/api/dca/cancel', { method: 'POST', body: JSON.stringify({ dcaId: b.dataset.cancelDca }) }); await renderOrders(); }
      catch (e) { alert(e.message); }
    });
  }
}

$('ord-create').addEventListener('click', async () => {
  try {
    await api('/api/orders', {
      method: 'POST',
      body: JSON.stringify({ coinId: $('ord-coin').value, sizeUsd: Number($('ord-size').value), limitPrice: Number($('ord-limit').value) }),
    });
    await renderOrders();
  } catch (e) { alert(e.message); }
});
$('dca-create').addEventListener('click', async () => {
  try {
    await api('/api/dca', {
      method: 'POST',
      body: JSON.stringify({
        coinId: $('dca-coin').value, sizeUsd: Number($('dca-size').value),
        intervalHours: Number($('dca-interval').value), runs: Number($('dca-runs').value),
      }),
    });
    await renderOrders();
  } catch (e) { alert(e.message); }
});

// ---- Watchlist & alerts (baseline block 4) ----
// Rules and the fired feed live server-side; the engine sweeps
// prices on the poller and delivers in-app always, webhook /
// Telegram only where they are actually configured — the panel
// labels each channel with its real state.
async function renderAlerts() {
  if (!address) return;
  const coinOptions = markets.filter((m) => !m.viewOnly)
    .map((m) => `<option value="${esc(m.id)}">${esc(m.name)} (${esc(String(m.symbol || '').toUpperCase())})</option>`).join('');
  const sel = $('al-coin');
  if (sel) { const keep = sel.value; sel.innerHTML = coinOptions; if (keep) sel.value = keep; }
  let data;
  try { data = await api('/api/alerts'); } catch { return; }
  watchlist = data.watchlist || [];
  const rules = data.alerts || [];
  $('alerts-list').innerHTML = rules.length ? `<table><tr><th>Kind</th><th>Token</th><th>Terms</th><th>Last fired</th><th></th></tr>${rules.map((r) => `
    <tr><td>${esc(r.kind)}</td><td>${esc(r.coinId || 'your wallet')}</td>
    <td>${r.kind === 'price-move' ? `${r.pct}% in ${Math.round(r.windowMs / 60000)}m (${esc(r.direction)})` : r.kind === 'price-cross' ? `${esc(r.direction)} ${fmtUsd(r.targetPrice)}` : r.kind === 'dead-market' ? 'fires once when the lanes confirm the market is dead' : 'new transactions'}</td>
    <td>${r.lastFiredAt ? esc(new Date(r.lastFiredAt).toLocaleString()) : '<span class="muted">never</span>'}</td>
    <td><button data-del-alert="${esc(r.id)}">Delete</button></td></tr>`).join('')}</table>`
    : '<p class="muted">No alerts set.</p>';
  const feed = data.feed || [];
  $('alerts-feed').innerHTML = feed.length ? feed.map((f) => `
    <p class="${f.read ? 'muted' : 'flag'}">${esc(f.text)} <span class="muted">· ${esc(new Date(f.ts).toLocaleString())} · via ${(f.deliveredVia || ['in-app']).map(esc).join(', ')}</span></p>`).join('')
    : '<p class="muted">Nothing has fired yet.</p>';
  const settings = data.settings || {};
  if (document.activeElement !== $('al-webhook')) $('al-webhook').value = settings.webhookUrl || '';
  if (document.activeElement !== $('al-chatid')) $('al-chatid').value = settings.telegramChatId || '';
  $('al-telegram-state').textContent = data.telegramConfigured ? '(bot token is set on the server)' : '(no bot token on the server — webhook only)';
  for (const b of document.querySelectorAll('[data-del-alert]')) {
    b.addEventListener('click', async () => {
      try { await api('/api/alerts/delete', { method: 'POST', body: JSON.stringify({ alertId: b.dataset.delAlert }) }); await renderAlerts(); }
      catch (e) { alert(e.message); }
    });
  }
}

$('al-create').addEventListener('click', async () => {
  const kind = $('al-kind').value;
  const body = { kind, coinId: $('al-coin').value };
  if (kind === 'price-move') {
    body.pct = Number($('al-pct').value);
    body.windowMinutes = Number($('al-window').value);
    body.direction = ['up', 'down', 'any'].includes($('al-direction').value) ? $('al-direction').value : 'any';
  }
  if (kind === 'price-cross') {
    body.targetPrice = Number($('al-target').value);
    body.direction = ['above', 'below'].includes($('al-direction').value) ? $('al-direction').value : 'above';
  }
  try {
    await api('/api/alerts', { method: 'POST', body: JSON.stringify(body) });
    await renderAlerts();
  } catch (e) { alert(e.message); }
});
$('al-save-settings').addEventListener('click', async () => {
  try {
    await api('/api/alerts/settings', {
      method: 'POST',
      body: JSON.stringify({ webhookUrl: $('al-webhook').value.trim() || null, telegramChatId: $('al-chatid').value.trim() || null }),
    });
    await renderAlerts();
  } catch (e) { alert(e.message); }
});
$('al-read').addEventListener('click', async () => {
  try { await api('/api/alerts/read', { method: 'POST', body: '{}' }); await renderAlerts(); }
  catch (e) { alert(e.message); }
});

// ---- The Wallet Mirror: the placement read, at the table ----
$('mirror-btn').addEventListener('click', async () => {
  const box = $('mirror-body');
  box.innerHTML = '<p class="muted">Reading your wallet…</p>';
  try {
    const r = await api('/api/wallet/mirror');
    const a = r.activity;
    box.innerHTML =
      `<p>Wallet: <strong>${esc(String(r.address).slice(0, 4))}…${esc(String(r.address).slice(-4))}</strong> · Balance: <strong>${fmtSol(r.balance && r.balance.sol)} SOL</strong> · Holdings: ${r.holdingsCount} token(s)</p>` +
      (a
        ? `<p>Last ${a.windowDays} days on-chain: <strong>${a.transactions}</strong> transaction(s) across <strong>${a.activeDays}</strong> active day(s)` +
          (a.failed ? ` · <span class="flag">${a.failed} failed (${a.failedSharePct}%)</span>` : ' · none failed') +
          (a.lastAt ? ` · last active ${esc(new Date(a.lastAt).toLocaleDateString())}` : '') + `.</p>`
        : '<p class="flag">The activity read is unavailable right now — the read shows what it could not read rather than guessing.</p>') +
      `<p><strong>Placement:</strong> placed — ${esc(r.placement.startingPoint)}. Nobody is excluded by this read.</p>` +
      `<p class="muted">${esc(r.placement.divisionNote)}</p>` +
      `<p class="muted">${esc(r.grade.note)}</p>`;
  } catch (e) { box.innerHTML = `<p class="flag">The Mirror could not read your wallet (${esc(e.message)}).</p>`; }
});
$('finalize-btn').addEventListener('click', async () => {
  // Finalize is one click from irreversible (Audit52 P1-13):
  // the grade it computes ends the attempt for good, so the
  // click asks first, in plain words, before anything is spent.
  if (!window.confirm('Finalize this attempt? RemBo computes the end grade now — it is final, and this attempt cannot be reopened.')) return;
  try {
    const r = await api('/api/internship/finalize', { method: 'POST' });
    account = await api('/api/account');
    renderAccount(); renderGrade(r.grade); renderNotebook(); renderAcademy();
  } catch (e) { alert(e.message); }
});
$('reenroll-btn').addEventListener('click', async () => {
  // A refused re-sit (the Academy lock, a season gate) must be
  // SEEN — this handler used to swallow the error whole, and
  // the button simply did nothing (Audit52 P1-13).
  try { await api('/api/internship/reenroll', { method: 'POST' }); await refresh(); }
  catch (e) { alert(e.message); }
});

// ---- The Price Index: the lobby sign's live market board ----
// Eric (2026-12-15): "the charts and coin search should be
// displayed live somewhere on the floor, maybe where the Mememart
// sign is. That could be the price index or whatever." So the
// neon sign over ThE fLOoR's back wall opens this panel: the
// majors and the trending set with live prices, a candle chart
// for any coin picked, and the desk's own search — new launches
// included — reaching the same chart. It is a showroom surface
// and read-only by construction: it reads ONLY the public market
// routes the desk reads (/api/markets, /api/whats-cooking,
// /api/markets/launches, /api/markets/search,
// /api/markets/candles) and calls no trade, order, or account
// route, ever. Trading stays at the INtUrNvIeW table; the panel
// carries a door there, not a second desk.
//
// The board refreshes on the market lanes' own cadence: the
// server payload cache is 60 s (lib/marketdata.js CHAIN_CACHE_MS
// — the desk's cadence), so the panel re-reads every 60 s while
// it is open and stops when it closes. Prices are the lanes' real
// rows with the desk's own honesty: a stale payload is labeled
// the last good read, and when every lane is down the payload is
// the stub — the board then goes dark and shows no numbers at
// all rather than inventing prices. Panel state is its own: a
// search here never merges into the desk's loaded list.
//
// The visual (Eric, later the same day): not the wordmark panel
// treatment — a menu board, the kind that hangs in a diner: a
// framed board, menu sections ("The Index", "Specials —
// Trending", "Featured"), each coin a menu item with its price
// run out to the right on a dotted leader and the 24h move
// under it. The renderers below emit the board's rows; the
// board's skin is .menuboard in index.html.
const PI_POLL_MS = 60_000;
const PI_INDEX_SIZE = 12;
let piRows = [];
let piTrending = [];
let piKnown = new Map();
let piSelected = null;
let piTf = '1h';
let piQuery = '';
let piStubbed = false;
let piStale = false;
let piFetchedAt = null;
let piPolling = false;
let piPollTimer = null;
let piSearchTimer = null;
let piSearchSeq = 0;
let piChartApi = null;
let piChartSeries = null;
let piChartCoin = null;

function piRemember(row) {
  if (row && row.id) piKnown.set(row.id, row);
}

async function piLoadFeeds() {
  const [m, c, l] = await Promise.allSettled([
    api('/api/markets'),
    api('/api/whats-cooking'),
    api('/api/markets/launches'),
  ]);
  if (m.status === 'fulfilled') {
    const payload = m.value || {};
    piStubbed = payload.stubbed === true;
    piStale = payload.stale === true;
    piFetchedAt = payload.fetchedAt || null;
    piRows = payload.markets || [];
    for (const r of piRows) piRemember(r);
  }
  if (c.status === 'fulfilled') piTrending = (c.value && c.value.coins) || [];
  if (l.status === 'fulfilled') {
    for (const r of (l.value && l.value.markets) || []) piRemember(r);
  }
}

function piStatusText() {
  if (piStubbed) return 'The market lanes are not answering right now — no prices are shown rather than invented ones.';
  if (!piFetchedAt) return 'The board is being written…';
  const when = new Date(piFetchedAt).toLocaleTimeString();
  return piStale
    ? `Prices as of ${when} — last good read; the lanes are catching up.`
    : `Prices as of ${when} · the same lane read the desk trades on.`;
}

function piRowHtml(row, extra) {
  const sel = row.id === piSelected ? ' pi-on' : '';
  const price = row.viewOnly ? '—' : fmtUsd(row.current_price);
  const tags = [];
  if (row.newLaunch) tags.push(`NEW LAUNCH${row.launchedAt ? ` · ${esc(ageLabel(row.launchedAt))}` : ''}`);
  if (extra) tags.push(extra);
  return `<div class="mb-item${sel}">` +
    `<div class="mb-line1"><button type="button" class="mb-name" data-pi-coin="${esc(row.id)}">${esc(row.name)} (${esc(String(row.symbol || '').toUpperCase())})</button><span class="mb-dots" aria-hidden="true"></span><span class="mb-price">${price}</span></div>` +
    `<div class="mb-line2"><span class="mb-tags">${tags.join(' · ')}</span><span class="mb-chg ${(row.price_change_percentage_24h || 0) >= 0 ? 'pos' : 'neg'}">${row.viewOnly ? '—' : fmtPct(row.price_change_percentage_24h)}</span></div>` +
    (row.viewOnly ? `<span class="mb-tags">${esc(row.viewOnlyReason || 'View only.')}</span>` : '') +
    `</div>`;
}

function piTrendingRowHtml(coin) {
  const row = piKnown.get(coin.id);
  if (row) return piRowHtml(row, `trending #${coin.rank}`);
  // On the trending board but outside the served list: the board
  // carries its 24h move and no price — the price is never
  // guessed. Picking it runs the search; a resolved row charts.
  const sel = coin.id === piSelected ? ' pi-on' : '';
  return `<div class="mb-item${sel}">` +
    `<div class="mb-line1"><button type="button" class="mb-name" data-pi-coin="${esc(coin.id)}">${esc(coin.name)} (${esc(String(coin.symbol || '').toUpperCase())})</button><span class="mb-dots" aria-hidden="true"></span><span class="mb-price">—</span></div>` +
    `<div class="mb-line2"><span class="mb-tags">trending #${coin.rank} · not in the served list — tap to look it up</span><span class="mb-chg ${(coin.change24h || 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(coin.change24h)}</span></div></div>`;
}

async function renderPiScreener() {
  // The screener (/api/markets/screener): the served universe cut
  // server-side — floors, sorts, trending ranks, and the signed-in
  // trader's own stars. Public like the board it sits under.
  const host = $('ps-results');
  if (!host) return;
  const q = new URLSearchParams();
  const liq = Number($('ps-liq').value); if (liq > 0) q.set('minLiq', String(liq));
  const mcap = Number($('ps-mcap').value); if (mcap > 0) q.set('minMcap', String(mcap));
  const vol = Number($('ps-vol').value); if (vol > 0) q.set('minVol', String(vol));
  q.set('sort', $('ps-sort').value || 'trending');
  if ($('ps-trending').checked) q.set('trendingOnly', '1');
  if ($('ps-watch').checked) q.set('watchOnly', '1');
  host.innerHTML = '<p class="muted">Screening…</p>';
  try {
    const r = await api(`/api/markets/screener?${q.toString()}`);
    const rows = r.rows || [];
    host.innerHTML = `<p class="muted">${r.total} token(s) pass${r.stale ? ' · the board is serving its last good read (stale)' : ''}.</p>` +
      (rows.length ? rows.map((c) => `<div class="mb-item">
        <div class="mb-line1"><span class="mb-name">${esc(c.name)} (${esc(String(c.symbol || '').toUpperCase())})${c.watched ? ' ★' : ''}</span><span class="mb-dots" aria-hidden="true"></span><span class="mb-price">${c.dead ? 'dead' : fmtUsd(c.price)}</span></div>
        <div class="mb-line2"><span class="mb-tags">${[c.trendingRank ? `trending #${c.trendingRank}` : null, c.liquidity != null ? `liq ${fmtUsd(c.liquidity)}` : null, c.marketCap != null ? `cap ${fmtUsd(c.marketCap)}` : null, c.volume24h != null ? `vol ${fmtUsd(c.volume24h)}` : null].filter(Boolean).join(' · ')}</span><span class="mb-chg ${(c.change24h || 0) >= 0 ? 'pos' : 'neg'}">${c.change24h != null ? fmtPct(c.change24h) : '—'}</span></div>
      </div>`).join('') : '<p class="muted">Nothing passes those floors in the served list right now.</p>');
  } catch (e) { host.innerHTML = `<p class="muted">The screener is unavailable right now (${esc(e.message)}).</p>`; }
}

function renderPriceIndex() {
  const host = $('pi-index');
  if (!host) return;
  const st = $('pi-status');
  if (st) st.textContent = piStatusText();
  if (piStubbed) {
    host.innerHTML = '<p class="mb-note">The board is dark while the lanes are down. Nothing here is priced until a lane answers.</p>';
    return;
  }
  const q = piQuery.trim().toLowerCase();
  if (q) {
    const hits = [...piKnown.values()].filter((r) =>
      String(r.name).toLowerCase().includes(q) || String(r.symbol || '').toLowerCase().includes(q) || String(r.id).toLowerCase() === q);
    host.innerHTML = `<h3 class="mb-sec"><span>Search — ${hits.length} found</span></h3>` +
      (hits.length
        ? hits.map((r) => piRowHtml(r)).join('')
        : '<p class="mb-note">No tokens match that search yet — the wider index is still being asked.</p>') +
      '<p class="mb-foot">Tap a token to see its chart below.</p>';
  } else {
    const majors = piRows.slice(0, PI_INDEX_SIZE);
    const majorIds = new Set(majors.map((r) => r.id));
    const trending = piTrending.filter((c) => !majorIds.has(c.id));
    host.innerHTML =
      `<h3 class="mb-sec"><span>The Index</span></h3>` +
      `<p class="mb-sec-note">The majors and the served list's head</p>` +
      (majors.length
        ? majors.map((r) => {
            const t = piTrending.find((c) => c.id === r.id);
            return piRowHtml(r, t ? `trending #${t.rank}` : null);
          }).join('')
        : '<p class="mb-note">No prices are loaded yet.</p>') +
      (trending.length
        ? `<h3 class="mb-sec"><span>Specials — Trending</span></h3><p class="mb-sec-note">What the store is watching</p>${trending.map(piTrendingRowHtml).join('')}`
        : '') +
      '<p class="mb-foot">Tap a token to see its chart below. Prices refresh while this panel is open.</p>';
  }
  for (const b of document.querySelectorAll('[data-pi-coin]')) {
    b.addEventListener('click', () => piSelect(b.dataset.piCoin));
  }
}

/**
 * The panel's chart: the baseline's chart component (the vendored
 * Lightweight Charts library over /api/markets/candles —
 * GeckoTerminal OHLCV where the token resolves, labeled
 * closes-derived candles where only a sparkline exists) with no
 * trade markers and no ledger read: a showroom chart, not the
 * desk's working one.
 */
async function piLoadChart(coinId, tf) {
  piChartCoin = coinId;
  const host = $('pi-chart');
  if (!host) return;
  const note = $('pi-chart-note');
  if (!window.LightweightCharts) {
    if (note) note.textContent = 'The chart library did not load — the index above still carries the prices.';
    return;
  }
  let data;
  try { data = await api(`/api/markets/candles?coinId=${encodeURIComponent(coinId)}&tf=${encodeURIComponent(tf)}`); }
  catch { if (note) note.textContent = 'The candle feed could not be read just now.'; return; }
  if (piChartCoin !== coinId) return; // the visitor moved on
  const candles = (data && data.candles) || [];
  if (!candles.length) {
    if (note) note.textContent = 'No candle history for this token yet — some launches are younger than their first candle.';
    return;
  }
  if (!piChartApi) {
    piChartApi = window.LightweightCharts.createChart(host, {
      width: host.clientWidth || 640, height: 260,
      layout: { background: { color: 'transparent' }, textColor: '#5d4a26', attributionLogo: true },
      grid: { vertLines: { color: 'rgba(93,74,38,0.12)' }, horzLines: { color: 'rgba(93,74,38,0.12)' } },
      timeScale: { timeVisible: true },
    });
    piChartSeries = piChartApi.addCandlestickSeries({ upColor: '#2e9e5b', downColor: '#c0392b', borderVisible: false, wickUpColor: '#2e9e5b', wickDownColor: '#c0392b' });
  }
  const seen = new Map();
  for (const cd of candles) seen.set(Math.floor(cd.t / 1000), { time: Math.floor(cd.t / 1000), open: cd.o, high: cd.h, low: cd.l, close: cd.c });
  piChartSeries.setData([...seen.values()].sort((a, b) => a.time - b.time));
  piChartApi.timeScale().fitContent();
  if (note) {
    note.textContent = data.derivedFromCloses
      ? `Candles derived from the hourly closes this token's history carries (via ${data.source || 'the market lanes'}) — open/high/low are the closes' own extremes, not traded candles.`
      : `Candles via ${data.source || 'the market lanes'}.`;
  }
}

async function piSelect(coinId) {
  if (!coinId) return;
  piSelected = coinId;
  const row = piKnown.get(coinId);
  const title = $('pi-chart-title');
  if (title) title.textContent = row ? `${row.name} (${String(row.symbol || '').toUpperCase()})` : 'The chart';
  renderPriceIndex();
  await piLoadChart(coinId, piTf);
  // A trending coin outside the served list has no row to chart
  // from: ask the wider index once, and chart the resolved row.
  if (!row) {
    try {
      const payload = await api(`/api/markets/search?q=${encodeURIComponent(coinId)}`);
      for (const r of payload.markets || []) piRemember(r);
      if (piSelected === coinId && piKnown.has(coinId)) {
        const found = piKnown.get(coinId);
        if (title) title.textContent = `${found.name} (${String(found.symbol || '').toUpperCase()})`;
        renderPriceIndex();
        await piLoadChart(coinId, piTf);
      }
    } catch { /* the trending row's own numbers stand; lookup is best-effort */ }
  }
}

async function piServerSearch(q) {
  const seq = ++piSearchSeq;
  try {
    const payload = await api(`/api/markets/search?q=${encodeURIComponent(q)}`);
    if (seq !== piSearchSeq) return; // a newer keystroke owns the box now
    for (const r of payload.markets || []) piRemember(r);
    if (piQuery.trim().toLowerCase() === q) renderPriceIndex();
  } catch { /* the local answer stands; search is best-effort */ }
}

async function piRefresh(selectDefault) {
  await piLoadFeeds();
  renderPriceIndex();
  if (piStubbed) return;
  if (piSelected && piKnown.has(piSelected)) {
    await piLoadChart(piSelected, piTf);
  } else if (selectDefault && piRows.length) {
    await piSelect(piRows[0].id);
  }
}

function piSchedulePoll() {
  if (piPollTimer) clearTimeout(piPollTimer);
  piPollTimer = setTimeout(async () => {
    if (!piPolling) return;
    await piRefresh(false);
    if (piPolling) piSchedulePoll();
  }, PI_POLL_MS);
}

const PriceIndex = {
  async open() {
    piPolling = true;
    await piRefresh(true);
    if (piPolling) piSchedulePoll();
  },
  close() {
    piPolling = false;
    if (piPollTimer) { clearTimeout(piPollTimer); piPollTimer = null; }
  },
};
if (typeof window !== 'undefined') window.PriceIndex = PriceIndex;

const psRunEl = $('ps-run');
if (psRunEl) psRunEl.addEventListener('click', renderPiScreener);

const piSearchEl = $('pi-search');
if (piSearchEl) piSearchEl.addEventListener('input', (e) => {
  piQuery = e.target.value || '';
  renderPriceIndex();
  const q = piQuery.trim().toLowerCase();
  if (piSearchTimer) clearTimeout(piSearchTimer);
  if (q.length >= 2) piSearchTimer = setTimeout(() => piServerSearch(q), 350);
});
for (const b of document.querySelectorAll('[data-pi-tf]')) {
  b.addEventListener('click', () => {
    piTf = b.dataset.piTf;
    for (const x of document.querySelectorAll('[data-pi-tf]')) x.classList.toggle('chip-on', x === b);
    if (piSelected) piLoadChart(piSelected, piTf);
  });
}

// ---- The wall board: the live readout on the lobby's
// DaYlEe FiXINs board (Eric, 2026-12-15). The board is painted
// into ThE fLOoR's plate — it hangs in the dark band under the
// neon MeMeMaRt sign, at the band's own size, its name baked
// into the art — and this writes the head of the same
// /api/markets read the DaYlEe FiXINs panel carries onto its
// screen: the top three rows, price and 24h move, while the
// visitor stands in the lobby, on the lanes' 60 s cadence.
// The honesty rules are the panel's: a stubbed read writes
// nothing (the painted board stays as painted rather than
// inventing prices), and a stale read is labeled on the
// board's face. View-only by construction: it reads one
// public route and opens nothing — the board itself is the
// spot, and the spot opens the panel.
let wbTimer = null;
let wbRunning = false;

function wbRender(payload) {
  const host = $('wallBoard');
  if (!host) return;
  if (!payload || payload.stubbed === true) { host.innerHTML = ''; return; }
  const rows = (payload.markets || []).slice(0, 3);
  let html = rows.map((r) => {
    const chg = r.price_change_percentage_24h;
    const cls = (chg || 0) >= 0 ? 'pos' : 'neg';
    return `<div class="bl-row"><span class="bl-sym">${esc(String(r.symbol || '').toUpperCase())}</span>` +
      `<span class="bl-price">${fmtUsd(r.current_price)}</span>` +
      `<span class="bl-chg ${cls}">${fmtPct(chg)}</span></div>`;
  }).join('');
  if (payload.stale === true) html += '<div class="bl-stale">Last good read</div>';
  host.innerHTML = html;
}

async function wbTick() {
  try { wbRender(await api('/api/markets')); }
  catch { wbRender(null); }
}

function wbSchedule() {
  if (wbTimer) clearTimeout(wbTimer);
  wbTimer = setTimeout(async () => {
    if (!wbRunning) return;
    await wbTick();
    if (wbRunning) wbSchedule();
  }, PI_POLL_MS);
}

const WallBoard = {
  async start() {
    if (wbRunning) return;
    wbRunning = true;
    await wbTick();
    if (wbRunning) wbSchedule();
  },
  stop() {
    wbRunning = false;
    if (wbTimer) { clearTimeout(wbTimer); wbTimer = null; }
  },
};
if (typeof window !== 'undefined') window.WallBoard = WallBoard;

// Learn whether Privy is configured (the app id is public) before first render.
(async () => {
  try {
    const health = await api('/api/health');
    if (health.privyAppId && (health.providers || []).includes('privy')) privyAppId = health.privyAppId;
  } catch { /* the desk still works on Phantom alone */ }
  await refresh().catch(() => renderAuth());
})();
