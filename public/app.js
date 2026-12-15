'use strict';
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
  renderAccount(); renderMarkets(); renderNotebook(); renderWallet();
}

function renderAuth() {
  $('auth-status').textContent = address ? `Signed in: ${address.slice(0, 4)}…${address.slice(-4)}` : 'Not signed in';
  $('connect-btn').classList.toggle('hidden', Boolean(address));
  $('privy-btn').classList.toggle('hidden', Boolean(address) || !privyAppId);
  if (address) $('privy-box').classList.add('hidden');
  $('logout-btn').classList.toggle('hidden', !address);
  $('account-panel').classList.toggle('hidden', !address);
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
  await privyEnsureSolanaWallet(privy);
  const accessToken = await privy.getAccessToken();
  if (!accessToken) throw new Error('Privy did not return an access token');
  const r = await api('/api/auth/verify', { method: 'POST', body: JSON.stringify({ provider: 'privy', accessToken }) });
  address = r.address;
  privySessionLive = true; // this page session can re-prove itself (see api())
  $('privy-box').classList.add('hidden');
  await refresh();
}

function renderAccount() {
  if (!account) return;
  $('account-summary').innerHTML =
    `Status: <strong>${esc(account.status)}</strong> · Attempt ${account.attempt} · ` +
    `Cash: <strong>${fmtUsd(account.cash)}</strong> · Realized P&amp;L: <span class="${account.realized >= 0 ? 'pos' : 'neg'}">${fmtUsd(account.realized)}</span> <span class="muted">(displayed, never scored)</span>`;
  $('reenroll-btn').classList.toggle('hidden', account.status !== 'ta');
  $('finalize-btn').classList.toggle('hidden', account.status !== 'intern');
  const pos = account.positions || [];
  $('positions').innerHTML = pos.length ? `<table><tr><th>Token</th><th>Qty</th><th>Entry</th><th>Plan</th><th></th></tr>${pos.map((p) => `
    <tr><td>${esc(p.name)} (${esc(String(p.symbol).toUpperCase())})</td><td>${p.qty.toFixed(4)}</td><td>${fmtUsd(p.entryPrice)}</td>
    <td>${p.plan ? `target ${p.plan.targetPct != null ? fmtPct(p.plan.targetPct * 100 / 100 * 100) : '—'}, stop ${p.plan.stopPct != null ? fmtPct(p.plan.stopPct * 100) : '—'}` : 'no plan'}</td>
    <td><button data-close="${p.id}" data-pct="50">Sell 50%</button> <button data-close="${p.id}" data-pct="100">Sell all</button></td></tr>`).join('')}</table>`
    : '<p class="muted">No open positions.</p>';
  for (const b of document.querySelectorAll('[data-close]')) {
    b.addEventListener('click', async () => {
      // One sale per position at a time: a close takes seconds to price,
      // and a second tap while it is in flight used to send a second
      // sale of the same position. The server now serializes sales per
      // account and refuses a repeat — this guard keeps the extra tap
      // from ever leaving the page.
      const siblings = document.querySelectorAll(`[data-close="${b.dataset.close}"]`);
      siblings.forEach((x) => { x.disabled = true; });
      try {
        const r = await api('/api/trade/close', { method: 'POST', body: JSON.stringify({ positionId: b.dataset.close, sellPct: Number(b.dataset.pct) }) });
        showFindings(r.record.findings, 'Close recorded');
        await refresh();
      } catch (e) { alert(e.message); }
      finally { siblings.forEach((x) => { x.disabled = false; }); }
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
    (holdings.length ? `<table><tr><th>Token</th><th>Amount</th></tr>${holdings.map((tkn) => `
      <tr><td>${esc(tkn.symbol ? String(tkn.symbol).toUpperCase() : (tkn.name || 'Unknown token'))}${tkn.symbol && tkn.name ? ` <span class="muted">${esc(tkn.name)}</span>` : ''}</td><td>${fmtAmt(tkn.amount)}</td></tr>`).join('')}</table>
      <p class="muted">Holdings via ${esc(src.holdings || '—')}.</p>`
      : '<p class="muted">No token holdings found.</p>') +
    `<h4>Recent activity <span class="muted">(via ${esc(src.activity || '—')}${w.lookback && w.lookback.capped ? ', oldest shown is the 30-day / 300-transaction cap' : ''})</span></h4>` +
    (activity.length ? `<table><tr><th>Signature</th><th>When</th><th>Status</th></tr>${activity.slice(0, 15).map((a) => `
      <tr><td>${esc(String(a.signature).slice(0, 8))}…</td><td>${a.blockTime ? esc(new Date(a.blockTime).toLocaleString()) : '—'}</td><td>${a.failed ? '<span class="neg">failed</span>' : '<span class="pos">ok</span>'}</td></tr>`).join('')}</table>`
      : '<p class="muted">No on-chain activity in the last 30 days.</p>') +
    ((w.degraded || []).length ? `<p class="muted">Unavailable this read: ${w.degraded.map(esc).join(', ')}.</p>` : '');
}

let marketQuery = '';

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

function renderMarkets() {
  if (!address) { $('markets').textContent = 'Sign in to load the desk.'; $('market-count').textContent = ''; return; }
  const q = marketQuery.trim().toLowerCase();
  const shown = q
    ? markets.filter((c) => String(c.name).toLowerCase().includes(q) || String(c.symbol).toLowerCase().includes(q) || String(c.id).toLowerCase() === q)
    : markets;
  const page = shown.slice(0, RENDER_LIMIT);
  $('market-count').textContent = `${shown.length} of ${markets.length} tokens loaded` +
    (page.length < shown.length ? ` — showing the first ${page.length}; search finds any token` : '');
  $('markets').innerHTML = page.length ? `<table><tr><th>Token</th><th>Price</th><th>24h</th><th>Source</th><th>Risk</th><th></th></tr>${page.map((c) => `
    <tr><td>${esc(c.name)} (${esc(String(c.symbol).toUpperCase())})</td><td>${fmtUsd(c.current_price)}</td>
    <td class="${(c.price_change_percentage_24h || 0) >= 0 ? 'pos' : 'neg'}">${fmtPct(c.price_change_percentage_24h)}</td>
    <td class="muted">${esc(c.source || '—')}</td>
    <td>${c.risk ? `<span class="${RISK_CLASS[c.risk.band] || 'muted'}">${esc(riskBadgeText(c.risk))}</span>` : '<span class="muted">—</span>'}${c.security ? `<br><span class="muted">${esc(goplusSummaryText(c.security))}</span>` : ''}</td>
    <td><button data-buy="${esc(c.id)}">Buy</button></td></tr>`).join('')}</table>`
    : '<p class="muted">No tokens match that search.</p>';
  for (const b of document.querySelectorAll('[data-buy]')) b.addEventListener('click', () => openTradeBox(b.dataset.buy));
}

function openTradeBox(coinId) {
  tradeCoin = markets.find((m) => m.id === coinId);
  if (!tradeCoin) return;
  // Every open starts pristine: size/target/stop from a previous ticket
  // must never ride into this one (a second buy once inherited a filled
  // size and was rejected for insufficient cash). This reset lives ONLY
  // here — the open action itself — so re-renders can never wipe a plan
  // the user is actively typing.
  $('tm-size').value = '';
  $('tm-target').value = '';
  $('tm-stop').value = '';
  $('tm-title').textContent = `Buy ${tradeCoin.name} @ ${fmtUsd(tradeCoin.current_price)}`;
  // The risk badge shows BEFORE confirm — the last honest moment to
  // see it. It never disables the trade; knowing is the point.
  const risk = tradeCoin.risk;
  const sec = tradeCoin.security || null;
  $('tm-risk').innerHTML = (risk
    ? `<p class="${RISK_CLASS[risk.band] || 'muted'}">${esc(riskBadgeText(risk))}${risk.fetchedAt ? ` <span class="muted">· checked ${esc(new Date(risk.fetchedAt).toLocaleString())}</span>` : ''}</p>` +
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
  $('trade-modal').classList.remove('hidden');
}

function showFindings(findings, title) {
  const box = $('tm-findings');
  box.innerHTML = `<strong>${esc(title)}</strong>` + (findings && findings.length
    ? findings.map((f) => `<p class="${f.points > 0 ? 'flag' : 'note'}">${esc(f.text)}</p>`).join('')
    : '<p class="muted">No flags on this trade.</p>');
}

async function renderNotebook() {
  if (!address) return;
  const nb = await api('/api/internship/notebook');
  const lean = [1, 2, 3, 4, 5].map((i) => `${esc(nb.lean[i].name)}: ${nb.lean[i].findings} finding(s), ${nb.lean[i].pointsAtRisk} pts at risk`).join(' · ');
  $('notebook').innerHTML = `<p class="muted">Attempt ${nb.attempt} · ${nb.opens} opens · ${nb.closes} closes<br>${lean}</p>` +
    (nb.findings.length ? nb.findings.map((f) => `<p class="${f.points > 0 ? 'flag' : 'note'}">${esc(f.text)}</p>`).join('') : '<p class="muted">No findings yet — trade, and RemBo writes.</p>');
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
$('logout-btn').addEventListener('click', async () => { await api('/api/auth/logout', { method: 'POST' }); address = null; account = null; privySessionLive = false; renderAuth(); $('markets').textContent = 'Sign in to load the desk.'; $('wallet-panel').innerHTML = ''; $('standing').innerHTML = ''; $('grade-box').innerHTML = ''; });
$('tm-cancel').addEventListener('click', () => $('trade-modal').classList.add('hidden'));
$('tm-confirm').addEventListener('click', async () => {
  const sizeUsd = Number($('tm-size').value);
  const t = $('tm-target').value === '' ? null : Number($('tm-target').value) / 100;
  const s = $('tm-stop').value === '' ? null : Number($('tm-stop').value) / 100;
  try {
    const r = await api('/api/trade/open', { method: 'POST', body: JSON.stringify({ coinId: tradeCoin.id, sizeUsd, targetPct: t, stopPct: s }) });
    showFindings(r.record.findings, 'Open recorded — notebook updated');
    await refresh();
  } catch (e) { alert(e.message); }
});
$('finalize-btn').addEventListener('click', async () => {
  try {
    const r = await api('/api/internship/finalize', { method: 'POST' });
    account = await api('/api/account');
    renderAccount(); renderGrade(r.grade); renderNotebook();
  } catch (e) { alert(e.message); }
});
$('reenroll-btn').addEventListener('click', async () => { await api('/api/internship/reenroll', { method: 'POST' }); await refresh(); });

// Learn whether Privy is configured (the app id is public) before first render.
(async () => {
  try {
    const health = await api('/api/health');
    if (health.privyAppId && (health.providers || []).includes('privy')) privyAppId = health.privyAppId;
  } catch { /* the desk still works on Phantom alone */ }
  await refresh().catch(() => renderAuth());
})();
