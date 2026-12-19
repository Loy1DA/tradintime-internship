'use strict';
/**
 * TradINTime INtuRnShIP — Milestone 1 server.
 *
 * Zero-dependency Node, a single static
 * desk in ./public, JSON API under /api. Everything stateful is
 * server-side (see lib/store.js): accounts, paper balances, positions,
 * and the append-only trade records with their frozen snapshots.
 *
 * Sign-in is wallet ownership proof: Phantom sign-message, and Privy
 * email sign-in behind lib/wallet/providers.js (Eric created the Privy
 * app on 2026-12-07; its app id is public and baked in below as the
 * default). Both end at the same thing: a proven Solana address.
 *
 * Run:  node server.js        (or: npm start)
 * Env:  PORT (default 3100)
 *       MARKET_DATA=fixture   → scriptable in-memory market (dev/tests)
 *       MARKET_DATA=coingecko → the single CoinGecko lane alone
 *       PRICE_PROVIDERS       → price chain order/membership (default
 *                               jupiter,dexscreener,coingecko — Pyth
 *                               is parked; naming it opts back in)
 *       JUPITER_API_KEY       → optional; Jupiter runs keyless without it
 *       WALLET_PROVIDERS=phantom
 *       PRIVY_APP_ID          → overrides the baked-in Privy app id;
 *                               set EMPTY to disable Privy entirely
 *       PRIVY_APP_SECRET      → Eric sets this at deploy time (or in
 *                               ./.env); never in code, never in chat.
 *                               Without it, Privy sign-in fails closed.
 *       INTERNSHIP_DATA_FILE  → state file path (default ./data/state.json)
 *       CYCLE_OPENS_AT        → ISO timestamp for when trading opens
 *                               (default: Paper Cycle 1, Jan 4 2027,
 *                               00:00 America/New_York — lib/season.js)
 *       SEASON_CYCLE_DAYS     → dry-run lever: compresses the cycle
 *                               length in days (boundaries stay at
 *                               midnight ET) so a short run can cross
 *                               a boundary; UNSET = the canon 28 and
 *                               nothing changes (lib/season.js). While
 *                               it is set to a non-canon value the
 *                               service runs on a SEPARATE state file
 *                               (Audit54 — see INTERNSHIP_DRY_RUN_
 *                               DATA_FILE below), never production's.
 *       INTERNSHIP_DRY_RUN_DATA_FILE → the dry run's own state file;
 *                               UNSET = INTERNSHIP_DATA_FILE with a
 *                               `.dryrun.json` suffix. Production
 *                               state is untouched either way, and
 *                               unsetting SEASON_CYCLE_DAYS is the
 *                               whole reset: the next deploy is back
 *                               on the production file as it was.
 *       PRESEASON_OPERATORS   → comma-separated wallet addresses
 *                               exempt from the pre-season gate
 *                               (Eric's test accounts). UNSET = no
 *                               exemptions: trading stays closed for
 *                               everyone until the cycle opens.
 *       BACKUP_TOKEN          → bearer secret for the off-service
 *                               backup pull (GET /api/admin/state-export)
 *                               and the one operator repair route
 *                               (POST /api/admin/repair-duplicate-close).
 *                               Eric sets it in Render; never in code,
 *                               never in chat. UNSET = the routes do
 *                               not exist (404 like any unknown route).
 *       SITE_ACCESS_CODE      → the site access gate (lib/access.js):
 *                               while set, every page and route but
 *                               /api/health and the BACKUP_TOKEN-gated
 *                               operator routes sits behind the code
 *                               (closed-store page + one 30-day
 *                               cookie). Eric sets it in Render while
 *                               he is making changes; UNSET/EMPTY =
 *                               the gate does not exist and the site
 *                               is public — deleting it is the unlock.
 *       BACKUP_SNAPSHOTS=off  → disables the in-app rotating state
 *                               snapshots (see lib/backups.js)
 *       HELIUS_API_KEY        → the wallet lane's primary RPC + DAS
 *       QUICKNODE_RPC_URL     → second RPC lane (the URL carries the key)
 *       ALCHEMY_API_KEY       → alternate second RPC lane
 *       SOLANA_RPC_URL        → overrides the public RPC endpoint
 *                               (every wallet-lane var is optional:
 *                               with none set, reads run on the
 *                               Solana public RPC alone)
 *       RUGCHECK_API_KEY      → optional; the RugCheck badge lane runs
 *                               on the keyless public endpoint without
 *                               it (the key raises its limits)
 *       GOPLUS_API_KEY        → optional; the GoPlus second-safety
 *                               lane runs keyless on the open Solana
 *                               beta endpoint without it (when set,
 *                               the key rides as a Bearer token)
 *       SOLSNIFFER_API_KEY    → optional; arms the SolSniffer
 *                               lane (Snifscore + audit counts for
 *                               the diligence panel; diligence reads
 *                               only — 100 free calls a month; see
 *                               lib/market/solsniffer.js)
 *       CIELO_API_KEY         → optional; arms the Cielo lane
 *                               (recent token activity for the
 *                               diligence panel, off the free
 *                               plan's feed; see lib/market/
 *                               cielo.js)
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

(function loadEnv() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
})();

const { AppError, HTTP_STATUS } = require('./lib/errors');
const { createProofStore } = require('./lib/wallet/proof');
const { createWalletProviders } = require('./lib/wallet/providers');
const { createWalletData } = require('./lib/wallet/helius');
const { createRugCheckLane, insiderFlagLines } = require('./lib/safety/rugcheck');
const { createGoPlusLane } = require('./lib/safety/goplus');
const { createJupiterLane } = require('./lib/market/jupiter');
const { createStore } = require('./lib/store');
const { createBackupScheduler, snapshotBeforeMigration } = require('./lib/backups');
const { createMarketData } = require('./lib/marketdata');
const { createDesk } = require('./lib/desk');
const { createInternship } = require('./lib/internship');
const { createCycleSystem } = require('./lib/cycles');
const { createDivisions } = require('./lib/divisions');
const { createLeaderboard } = require('./lib/leaderboard');
const { createAcademy } = require('./lib/academy');
const { createPlanEngine } = require('./lib/orders');
const { createAlertEngine } = require('./lib/alerts');
const { createDiligence } = require('./lib/diligence');
const { createFearGreed } = require('./lib/feargreed');
const { createSolanaTrackerLane } = require('./lib/market/solanatracker');
const { createSolSnifferLane } = require('./lib/market/solsniffer');
const { createCieloLane } = require('./lib/market/cielo');
const { createBinanceLane } = require('./lib/market/binance');
const { createPhoenixLane } = require('./lib/market/phoenix');
const { createNewsWire } = require('./lib/newswire');
const { createSeasonGate, PRESEASON_CREATION_MESSAGE, resolveCycleDays, CYCLE_DAYS } = require('./lib/season');
const { createMirror } = require('./lib/wallet/mirror');
const { createRpcClient } = require('./lib/wallet/rpc');
const { createChainReads } = require('./lib/wallet/chainreads');
const { createPortfolio } = require('./lib/wallet/portfolio');
const { sizeForRisk, portfolioRisk } = require('./lib/sizing');
const { summarizeTrades, formatTaxSummary } = require('./lib/taxsummary');
const { createJournal } = require('./lib/journal');
const { screen } = require('./lib/screener');
const { createAccessGate } = require('./lib/access');
const { createWindowLimiter } = require('./lib/ratelimit');
const { clientIpFor } = require('./lib/clientip');

const COOKIE = 'internship_proof';

/**
 * Eric's Privy app ("TradINTime INtuRnShIP", created 2026-12-07). The
 * app id is a PUBLIC client identifier — safe in code, safe on the desk
 * page. The app secret is the opposite: it is never here, only in the
 * PRIVY_APP_SECRET env var Eric sets himself.
 */
const DEFAULT_PRIVY_APP_ID = 'cmxdokc0100980gld9ueyt2jd';

function resolvePrivyConfig(override) {
  if (override) return { appSecret: null, fetchImpl: null, ...override };
  const appId = process.env.PRIVY_APP_ID === undefined
    ? DEFAULT_PRIVY_APP_ID
    : process.env.PRIVY_APP_ID.trim();
  return {
    appId: appId || null,
    appSecret: process.env.PRIVY_APP_SECRET || null,
    fetchImpl: null,
  };
}

/**
 * Wallet-data lane config (Workstream B, step 2): every var is
 * optional. Keys arrive ONLY from the environment — never in code,
 * never in chat — and with none of them set the lane reads from the
 * Solana public RPC alone.
 */
function resolveWalletDataConfig(override) {
  if (override) return { fetchImpl: null, ...override };
  return {
    heliusApiKey: process.env.HELIUS_API_KEY || null,
    quicknodeUrl: process.env.QUICKNODE_RPC_URL || null,
    alchemyApiKey: process.env.ALCHEMY_API_KEY || null,
    rpcUrl: process.env.SOLANA_RPC_URL || null,
    fetchImpl: null,
  };
}

/**
 * The safety lanes, composed (2026-12-14): RugCheck badges
 * (row.risk) and the GoPlus second voice (row.security) annotate
 * the same rows in separate passes — each free to fail without
 * silencing the other, both information and never a gate. The
 * composite keeps the single-lane interface (annotate + health)
 * the routes already speak, so a test can still hand buildApp one
 * lane of its own.
 */
function createSafetyLanes({ now = () => Date.now(), fetchImpl } = {}) {
  // One shared mint index for both voices. Each lane resolving
  // against its own Jupiter list would double the index traffic —
  // and keyless Jupiter runs at 0.5 RPS, so the second lane's
  // index fetch can starve outright (observed live on the first
  // pass after the GoPlus lane shipped: badges landed, signals
  // never got an index to resolve against). One Jupiter lane,
  // consumed by both, exactly as the chain consumes it.
  let jupiterLane = null;
  const mintIndex = async () => {
    if (!jupiterLane) jupiterLane = createJupiterLane({ fetchImpl, now });
    const rows = await jupiterLane.list();
    return rows.map((r) => ({
      mint: r.id,
      symbol: String(r.symbol || '').toLowerCase(),
      name: r.name || null,
      marketCap: r.market_cap != null ? r.market_cap : null,
    }));
  };
  const rugcheck = createRugCheckLane({ now, fetchImpl, mintIndex });
  const goplus = createGoPlusLane({ now, fetchImpl, mintIndex });
  return {
    rugcheck,
    goplus,
    mintIndex,
    async annotate(rows) {
      try { await rugcheck.annotate(rows); } catch { /* badges are decoration */ }
      try { await goplus.annotate(rows); } catch { /* signals are decoration */ }
      return rows;
    },
    health: () => ({ ...rugcheck.health(), ...goplus.health() }),
  };
}

/**
 * Is the dry-run clock armed? SEASON_CYCLE_DAYS set to a
 * value that resolves to something other than the canon 28.
 * (Set-but-canon — "28", or garbage that falls back to 28 —
 * is not a dry run: the clock it describes IS the season's.)
 */
function isDryRunClock() {
  const raw = process.env.SEASON_CYCLE_DAYS;
  return raw !== undefined && resolveCycleDays(raw) !== CYCLE_DAYS;
}

/**
 * Which state file this process runs on (Audit54). Canon
 * clock: INTERNSHIP_DATA_FILE, as always. Dry-run clock: a
 * SEPARATE file — INTERNSHIP_DRY_RUN_DATA_FILE when set,
 * else the production path with a `.dryrun.json` suffix —
 * so a compressed-clock run can never write production
 * state, even though it runs on the same service. The
 * production file is not read, not written, not touched;
 * unsetting SEASON_CYCLE_DAYS returns the service to it
 * exactly as it was. An explicit `dataFile` from a caller
 * (the tests) always wins over this resolution.
 */
function resolveDataFile() {
  const base = process.env.INTERNSHIP_DATA_FILE || path.join(__dirname, 'data', 'state.json');
  if (!isDryRunClock()) return base;
  return process.env.INTERNSHIP_DRY_RUN_DATA_FILE || `${base}.dryrun.json`;
}

function buildApp({
  now = () => Date.now(),
  marketKind = null,
  dataFile = undefined,
  walletProviders = (process.env.WALLET_PROVIDERS || 'phantom').split(',').map((s) => s.trim()).filter(Boolean),
  privy = null,
  walletData = null,
  safety = null,
  season = null,
  fearGreed = null,
  newswire = null,
} = {}) {
  const proofs = createProofStore({ now });
  const providers = createWalletProviders({ proofStore: proofs, enabled: walletProviders, privy: resolvePrivyConfig(privy), now });
  // The pre-season gate (lib/season.js): built here, from the
  // environment, and handed to the desk and the internship — the
  // production path is always gated. Tests that simulate in-season
  // play pass `season: { opensAt: 0 }` explicitly; nothing about the
  // gate is ever silently off.
  const seasonGate = createSeasonGate({ now, ...(season || {}) });
  // The gate is also the store's creation guard: every account
  // comes into existence through the store's one create branch, so
  // wiring the refusal there makes the creation block airtight —
  // no route, however called, can write a new account pre-season.
  const stateFile = dataFile !== undefined ? dataFile : resolveDataFile();
  const store = createStore({ file: stateFile, now, creationGuard: (address) => seasonGate.assertCanCreate(address) });
  const market = createMarketData({ kind: marketKind || undefined, now });
  const desk = createDesk({ store, market, now, season: seasonGate });
  // The plan-execution engine (lib/orders.js): executing TP/SL,
  // trailing stops, limit orders, DCA schedules. Built here and
  // SWEPT by the main entrypoint's interval — buildApp itself arms
  // no timers, so tests drive tick() by hand.
  const orders = createPlanEngine({ store, desk, market, now, season: seasonGate });
  const internship = createInternship({ store, desk, now, season: seasonGate });
  // Cycles as a system (P0-3 stage 1, lib/cycles.js): the
  // calendar and standings built on the season clock — the
  // same system on the production ET clock and the dry run's
  // compressed one, each on its own state file. The ledger
  // read is the internship's own, so the run-key rule lives
  // in exactly one place (Audit54).
  const cycles = createCycleSystem({ season: seasonGate, store, now, attemptsInCycle: (a, n) => internship.attemptsInCycle(a, n) });
  // Divisions (P0-3 stage 2, lib/divisions.js): the grade
  // sorts, nobody is excluded — assignment is written at
  // cycle entry from the attempts ledger, under this clock.
  const divisions = createDivisions({ store, season: seasonGate, cycles, now });
  // The combined player board (P0-3 stage 3, lib/leaderboard.js):
  // one board — the season standings with the division leaders
  // under it — computed from the ledger, never a second surface.
  const leaderboard = createLeaderboard({ store, season: seasonGate, cycles, divisions });
  // The Academy module (P0-3 stage 4, lib/academy.js): RemBo
  // diagnoses, UnCoL StIM teaches, the re-sit proves it. A
  // pure read over the store — its practice re-grade can
  // never alter a real grade.
  const academy = createAcademy({ store, now });
  const walletCfg = resolveWalletDataConfig(walletData);
  const wallet = createWalletData({ ...walletCfg, now });
  // Raw chain reads (lib/wallet/chainreads.js) for the safety
  // surfaces — the approvals checker and the diligence panel's
  // holder breakdown. Same lanes, same order as the wallet data:
  // an injected rpc (tests) is reused, never shadowed.
  const rpcClient = walletCfg.rpc || createRpcClient({
    heliusApiKey: walletCfg.heliusApiKey, quicknodeUrl: walletCfg.quicknodeUrl,
    alchemyApiKey: walletCfg.alchemyApiKey, rpcUrl: walletCfg.rpcUrl,
    fetchImpl: walletCfg.fetchImpl, now,
  });
  const chainReads = createChainReads({ rpc: rpcClient });
  // The trade journal's review half (lib/journal.js): notes and
  // post-close reviews over the account's own ledger. It never
  // creates an account — the creation gate is untouched.
  const journal = createJournal({ store, now });
  const mirror = createMirror({ wallet, now });
  // The multi-wallet portfolio (lib/wallet/portfolio.js): linked
  // wallets are proven through the same challenge flow, read as
  // one book beside the primary. Never creates an account.
  const portfolio = createPortfolio({ store, wallet, mirror, proofs, now });
  // SolSniffer + Cielo (2026-12-17): env-gated lanes in the
  // Solana Tracker shape — built either way; unconfigured each
  // answers null, is never called, and the panel simply has no
  // section for it. Both feed the diligence panel only.
  const solsniffer = createSolSnifferLane({ now });
  const cielo = createCieloLane({ now });
  // Binance (WS2): env-gated (BINANCE_LANE=on) and health-only —
  // built either way; off, it is never called and health says
  // 'off'. It feeds NOTHING user-facing: no route, no chain, no
  // UI. Eric's commercial-display terms call is still his to
  // make; the lane exists to answer the reachability question
  // from the app's own egress (see lib/market/binance.js).
  const binance = createBinanceLane({ now });
  // Phoenix (WS2): the keyless SOL-PERP read — orderbook, mark,
  // funding — surfaced at /api/markets/perp and in health. It
  // prices nothing and joins no chain; it is a perp-market read,
  // labeled as the venue it came from.
  const phoenix = createPhoenixLane({ now });
  // The publisher wire (WS2): CoinDesk, Cointelegraph, Decrypt,
  // The Block — headlines + links only, attribution carried per
  // item, polled server-side (see lib/newswire.js).
  const wire = newswire || createNewsWire({ now });
  // Watchlist + alerts (lib/alerts.js): poller-based, swept by the
  // same production interval as the plan engine.
  const alerts = createAlertEngine({ store, market, wallet, now });
  const safetyLane = safety || createSafetyLanes({ now });
  // The token due-diligence panel (lib/diligence.js): composes
  // the safety lanes + the wallet lane's dev-history reads.
  const diligence = createDiligence({
    market,
    rugcheck: safetyLane.rugcheck || null,
    goplus: safetyLane.goplus || null,
    mintIndex: safetyLane.mintIndex || null,
    wallet,
    // Solana Tracker (baseline block 8): env-gated — the lane is
    // built either way; unconfigured it answers null and the
    // panel has no tracker section.
    solanaTracker: createSolanaTrackerLane({ now }),
    solsniffer,
    cielo,
    chainReads,
  });
  // State backups (lib/backups.js): the store already took its boot
  // snapshot inside createStore; this scheduler adds the hourly and
  // daily rotations. It is only STARTED by the main entrypoint —
  // tests build apps freely without arming timers.
  const backups = stateFile ? createBackupScheduler({ file: stateFile, now }) : null;
  const fearGreedLane = fearGreed || createFearGreed({ now });
  return { proofs, providers, store, market, desk, internship, cycles, divisions, leaderboard, academy, wallet, mirror, chainReads, journal, portfolio, solsniffer, cielo, binance, phoenix, newswire: wire, season: seasonGate, safety: safetyLane, orders, alerts, diligence, fearGreed: fearGreedLane, dataFile: stateFile, backups };
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function readJson(req, limit = 16384) {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] || '');
    if (!ct.startsWith('application/json')) { reject(new AppError('BAD_REQUEST', 'JSON body required')); return; }
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new AppError('BAD_REQUEST', 'body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new AppError('BAD_REQUEST', 'invalid JSON')); } });
    req.on('error', () => reject(new AppError('BAD_REQUEST')));
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.ico': 'image/x-icon',
};
const PUBLIC_DIR = path.join(__dirname, 'public');

function createServer(app) {
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };
  const fail = (res, err) => {
    if (!(err instanceof AppError)) { console.error(err); err = new AppError('UPSTREAM_ERROR', 'internal error'); }
    send(res, HTTP_STATUS[err.code] || 500, { error: err.toJSON() });
  };
  const cookieFor = (req, value, maxAge) => {
    const https = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket && req.socket.encrypted);
    const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    const secure = https || !local ? '; Secure' : '';
    return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/api; Max-Age=${maxAge}${secure}`;
  };
  const gate = (req, res) => {
    try { return app.proofs.check(readCookie(req, COOKIE)); }
    catch (err) { fail(res, err); return null; }
  };
  // The admin gate shared by the state-export and repair routes:
  // the BACKUP_TOKEN bearer secret, compared in constant time and
  // never logged. Returns 404 when the token is unset (the routes
  // do not exist), 401 on a mismatch, 0 when the caller holds it.
  const adminGate = (req) => {
    const token = process.env.BACKUP_TOKEN || '';
    if (!token) return 404;
    const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
      || String(req.headers['x-backup-token'] || '');
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    return (a.length === b.length && crypto.timingSafeEqual(a, b)) ? 0 : 401;
  };
  const adminDenied = (res, status) => (status === 404
    ? send(res, 404, { error: { code: 'NOT_FOUND', reason: 'no such route' } })
    : send(res, 401, { error: { code: 'NOT_PROVEN', reason: 'bad backup token' } }));
  // The site access gate (lib/access.js): with SITE_ACCESS_CODE
  // unset it answers nothing and every request falls through
  // untouched; with it set, it answers everything itself except
  // health, the self-authenticating operator routes, and requests
  // already holding the access cookie.
  const access = createAccessGate();

  // Auth rate limits (Audit52, P1-12: no limits anywhere — 3,000
  // challenges in 1.25 s were all held in memory). The sign-in
  // endpoints (challenge, verify, the Privy precheck) share one
  // per-IP window sized for humans — a sign-in is one challenge
  // plus one verify, with room for fat-fingered retries — and one
  // global window watching the whole door. A refused attempt
  // gets a 429 with a human sentence and a Retry-After.
  //
  // Audit53 revised both halves. The identity is the
  // edge-appended address (lib/clientip.js): batch 1 read the
  // first X-Forwarded-For entry, which the caller writes, and
  // rotating it passed 300 of 300 challenges. And the global
  // window no longer refuses anyone itself — batch 1's version
  // let one flooding client spend the shared allowance and 429
  // every other user at the door. Now a spent global window
  // puts the door under PRESSURE: a second, strict per-IP
  // window (10/min) also applies, to every identity alike —
  // the flood slows to a crawl, ordinary sign-ins (a handful a
  // minute) pass under both limits, and nobody is denied by
  // somebody else's traffic.
  const authLimiter = createWindowLimiter({ limit: 60, windowMs: 60_000 });
  const authStrictLimiter = createWindowLimiter({ limit: 10, windowMs: 60_000 });
  const authGlobalLimiter = createWindowLimiter({ limit: 600, windowMs: 60_000 });
  const authRateOk = (req, res) => {
    const ip = clientIpFor(req);
    const g = authGlobalLimiter.hit('all');
    const underPressure = g.count > authGlobalLimiter.limit;
    const a = authLimiter.hit(ip);
    const s = underPressure ? authStrictLimiter.hit(ip) : { allowed: true, retryAfterMs: 0 };
    if (a.allowed && s.allowed) return true;
    const retryMs = Math.max(a.allowed ? 0 : a.retryAfterMs, s.allowed ? 0 : s.retryAfterMs);
    send(res, 429, { error: { code: 'RATE_LIMITED', reason: 'Too many sign-in attempts — wait a moment and try again.' } },
      { 'retry-after': String(Math.ceil(retryMs / 1000)) });
    return false;
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const p = url.pathname;
    try {
      if (await access.handle(req, res, p)) return;
      if (p === '/api/health') {
        return send(res, 200, {
          ok: true, market: app.market.kind, providers: app.providers.list(), privyAppId: app.providers.privyAppId(),
          sources: {
            ...(typeof app.market.health === 'function' ? app.market.health() : {}),
            ...(app.wallet && typeof app.wallet.health === 'function' ? app.wallet.health() : {}),
            ...(app.safety && typeof app.safety.health === 'function' ? app.safety.health() : {}),
            ...(app.solsniffer && typeof app.solsniffer.health === 'function' ? { solsniffer: app.solsniffer.health() } : {}),
            ...(app.cielo && typeof app.cielo.health === 'function' ? { cielo: app.cielo.health() } : {}),
            ...(app.binance && typeof app.binance.health === 'function' ? { binance: app.binance.health() } : {}),
            ...(app.phoenix && typeof app.phoenix.health === 'function' ? { phoenix: app.phoenix.health() } : {}),
          },
        });
      }
      if (p === '/api/admin/state-export' && req.method === 'GET') {
        // Off-service backup pull (lib/backups.js, failure mode 2:
        // disk loss). The state file IS the league, so this route is
        // gated on a bearer secret that lives only in the
        // environment: with BACKUP_TOKEN unset the route does not
        // exist (404, same as any unknown route — its presence is
        // not advertised). The token is compared in constant time
        // and is never logged. The disk file is the persisted truth
        // (the store writes through after every mutation), so the
        // export reads it fresh rather than trusting memory.
        const denied = adminGate(req);
        if (denied) return adminDenied(res, denied);
        let state = { accounts: {} };
        if (app.dataFile && fs.existsSync(app.dataFile)) {
          state = JSON.parse(fs.readFileSync(app.dataFile, 'utf8'));
        }
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="state-export.json"',
        });
        return res.end(JSON.stringify(state));
      }
      if (p === '/api/admin/repair-duplicate-close' && req.method === 'POST') {
        // OPERATOR REPAIR — one incident class only: the double-sell
        // race that 621e559 closed. Before the per-account serializer
        // landed, two closes of the same position could both pass the
        // open-check across the pricing awaits and both credit, so a
        // player's cash holds a phantom second credit and the log a
        // phantom second close (Eric's live attempt, 2026-12-15: one
        // BNB position, two identical full closes, cash $17,500 on a
        // $10,000 start). The trade log is append-only for every
        // player-facing path and stays that way — this route is the
        // single, token-gated exception, and it is deliberately too
        // narrow to do anything else:
        //   - same BACKUP_TOKEN gate as the export (unset = no route);
        //   - the named record must be a full close whose immediately
        //     preceding record is a full close of the same attempt,
        //     coin, quantity and price (the duplicate signature), with
        //     no position for that coin still open;
        //   - reversing the credit must land EXACTLY on the caller's
        //     expectedCash, asserted before anything moves;
        //   - a premigration snapshot of the state file is taken
        //     before the mutation (lib/backups.js' own rule), and the
        //     off-service pre-correction pull preserves the evidence;
        //   - once repaired, the signature no longer holds, so the
        //     same call can never run twice.
        const denied = adminGate(req);
        if (denied) return adminDenied(res, denied);
        const body = await readJson(req);
        const address = String(body.address || '');
        const tradeId = String(body.tradeId || '');
        const expectedCash = Number(body.expectedCash);
        if (!address || !tradeId || !Number.isFinite(expectedCash)) {
          throw new AppError('BAD_REQUEST', 'address, tradeId and expectedCash are required');
        }
        const acct = app.store.getAccount(address);
        if (!acct) throw new AppError('NOT_FOUND', 'no such account');
        const idx = acct.trades.findIndex((t) => t.id === tradeId);
        if (idx < 0) throw new AppError('NOT_FOUND', 'no such trade record');
        const trade = acct.trades[idx];
        const prev = acct.trades[idx - 1];
        const roundCent = (n) => Math.round(n * 100) / 100;
        const duplicate = Boolean(prev)
          && trade.type === 'close' && prev.type === 'close'
          && trade.fullExit === true && prev.fullExit === true
          && trade.attempt === prev.attempt
          && trade.coinId === prev.coinId
          && trade.qty === prev.qty
          && trade.price === prev.price
          && !acct.positions.some((pos) => pos.coinId === trade.coinId);
        if (!duplicate) {
          throw new AppError('POSITION_CHANGED', 'that record is not a duplicate close of the record before it — refusing to repair');
        }
        const proceeds = roundCent(trade.qty * trade.price);
        const cashBefore = acct.cash;
        const cashAfter = roundCent(cashBefore - proceeds);
        if (Math.abs(cashAfter - expectedCash) > 0.005) {
          throw new AppError('POSITION_CHANGED', `reversing that credit leaves $${cashAfter.toFixed(2)}, not the expected $${expectedCash.toFixed(2)} — refusing to repair`);
        }
        if (app.dataFile) snapshotBeforeMigration({ file: app.dataFile });
        acct.trades.splice(idx, 1);
        acct.cash = cashAfter;
        app.store.saveAccount();
        return send(res, 200, {
          address, removedTradeId: tradeId, reversedProceeds: proceeds,
          cashBefore, cashAfter: acct.cash, realized: acct.realized,
          tradesRemaining: acct.trades.length, positionsOpen: acct.positions.length,
        });
      }
      if (p === '/api/auth/challenge' && req.method === 'POST') {
        if (!authRateOk(req, res)) return;
        const body = await readJson(req);
        const provider = app.providers.get(body.provider || 'phantom');
        const domain = String(req.headers.host || 'localhost');
        return send(res, 200, provider.begin({ address: body.address, domain }));
      }
      if (p === '/api/auth/verify' && req.method === 'POST') {
        if (!authRateOk(req, res)) return;
        const body = await readJson(req);
        const provider = app.providers.get(body.provider || 'phantom');
        const r = await provider.finish({ address: body.address, message: body.message, signature: body.signature, accessToken: body.accessToken, previousToken: readCookie(req, COOKIE) });
        // First sign-in opens the internship account — when opening
        // one is allowed. Creation is season-gated (lib/season.js,
        // Eric's verdict 2026-12-15): pre-season, a NEW account is
        // refused by the store's creation guard, and the refusal is
        // swallowed HERE on purpose — the proof stands on its own,
        // because the Wallet Mirror, the season's one live tool,
        // reads the proven wallet without an account. The response
        // says plainly which way it went.
        let accountPending = false;
        if (!app.store.getAccount(r.address)) {
          try { app.store.accountFor(r.address); } catch (e) {
            if (!e || e.code !== 'PRESEASON') throw e;
            accountPending = true;
          }
        }
        return send(res, 200, { address: r.address, expiresAt: r.expiresAt, accountPending }, { 'set-cookie': cookieFor(req, r.token, 24 * 60 * 60) });
      }
      if (p === '/api/auth/privy/precheck' && req.method === 'POST') {
        if (!authRateOk(req, res)) return;
        // The email flow's creation check, asked BEFORE any wallet
        // exists: does this Privy user already hold a Solana wallet,
        // and may a new account/wallet be created right now? The
        // client refuses on a "no" without ever calling Privy's
        // wallet creation — pre-season, creating the wallet IS
        // starting, and starting is gated. Nothing is created here
        // and no session is minted; verify remains the only door.
        const body = await readJson(req);
        const provider = app.providers.get('privy');
        if (typeof provider.precheck !== 'function') {
          throw new AppError('PROVIDER_NOT_CONFIGURED', 'Privy sign-in is not configured.');
        }
        const info = await provider.precheck({ accessToken: body.accessToken });
        const accountExists = info.address ? Boolean(app.store.getAccount(info.address)) : false;
        // With a wallet on record, creation permission is the
        // address's own (an operator's existing wallet passes);
        // without one, the future address is unknowable, so the
        // answer is the season's alone.
        const canCreate = info.address ? app.season.canCreate(info.address) : app.season.isOpen();
        return send(res, 200, {
          hasSolanaWallet: info.hasSolanaWallet,
          address: info.address,
          accountExists,
          canCreate,
          message: PRESEASON_CREATION_MESSAGE,
          season: app.season.describe(info.address || ''),
        });
      }
      if (p === '/api/auth/session' && req.method === 'GET') {
        const s = app.proofs.session(readCookie(req, COOKIE));
        return send(res, 200, s ? { proven: true, address: s.address, expiresAt: s.expiresAt } : { proven: false });
      }
      if (p === '/api/auth/logout' && req.method === 'POST') {
        app.proofs.revoke(readCookie(req, COOKIE));
        return send(res, 200, { ok: true }, { 'set-cookie': cookieFor(req, '', 0) });
      }
      if (p === '/api/markets' && req.method === 'GET') {
        const payload = await app.market.getMarkets();
        // The safety lanes ride the rows they describe (spec B3):
        // RugCheck badges (row.risk) and GoPlus signals
        // (row.security). Annotation is best-effort and never
        // throws: an outage means the payload simply carries no
        // badge or signal — prices, trading and grading are never
        // downstream of either.
        if (!payload.stubbed && app.safety) {
          try { await app.safety.annotate(payload.markets); } catch { /* badges are decoration */ }
        }
        return send(res, 200, payload);
      }
      if (p === '/api/markets/screener' && req.method === 'GET') {
        // The screener (lib/screener.js): the served universe,
        // filtered server-side, with trending ranks and — when a
        // session rides along — the caller's watchlist stars.
        // Public like the markets list (looking was never gated);
        // the proof is read softly and its absence only costs
        // the stars, never the screen.
        let address = null;
        try { address = app.proofs.check(readCookie(req, COOKIE)); } catch { address = null; }
        const payload = await app.market.getMarkets();
        const trending = typeof app.market.getTrending === 'function'
          ? await app.market.getTrending().catch(() => new Map()) : new Map();
        const account = address ? app.store.getAccount(address) : null;
        const q = Object.fromEntries(url.searchParams.entries());
        return send(res, 200, {
          ...screen(payload.markets, { trending, watchlist: account ? account.watchlist : [], query: q }),
          fetchedAt: payload.fetchedAt || null,
          stale: Boolean(payload.stale),
        });
      }
      if (p === '/api/markets/search' && req.method === 'GET') {
        // Search reaches past the served list into the lanes' full
        // indexes (Jupiter's token index, DexScreener's pairs): any
        // Solana token with a live price is findable by name, ticker,
        // or mint address, and the rows it returns are tradable rows.
        // Badges ride search results on the same best-effort terms.
        const q = String(url.searchParams.get('q') || '').slice(0, 100);
        const payload = typeof app.market.searchMarkets === 'function'
          ? await app.market.searchMarkets(q)
          : { markets: [], stubbed: false };
        if (!payload.stubbed && app.safety) {
          try { await app.safety.annotate(payload.markets); } catch { /* badges are decoration */ }
        }
        return send(res, 200, payload);
      }
      if (p === '/api/markets/launches' && req.method === 'GET') {
        // The launch wire (Eric, 2026-12-15): the newest tokens on
        // the DEX surface, priced where a pair exists and view-only
        // with the reason where none does yet. Public, like the
        // markets list — looking was never gated; trading is.
        const rows = typeof app.market.getNewLaunches === 'function'
          ? await app.market.getNewLaunches()
          : [];
        if (app.safety) {
          try { await app.safety.annotate(rows.filter((r) => r.current_price > 0)); } catch { /* badges are decoration */ }
        }
        return send(res, 200, { markets: rows, fetchedAt: new Date().toISOString() });
      }
      if (p === '/api/markets/candles' && req.method === 'GET') {
        // The chart's feed (baseline block 2): OHLCV candles for
        // one token at one timeframe, from the market provider —
        // real GeckoTerminal candles where the token resolves to a
        // mint, labeled closes-derived candles where only a
        // sparkline exists, and an honest empty answer where
        // neither does. Public, like the markets list: looking was
        // never gated.
        const coinId = String(url.searchParams.get('coinId') || '');
        const tf = String(url.searchParams.get('tf') || '1h');
        if (!coinId) throw new AppError('BAD_REQUEST', 'coinId is required');
        const out = typeof app.market.getCandles === 'function'
          ? await app.market.getCandles(coinId, tf)
          : null;
        return send(res, 200, out || { coinId, timeframe: tf, candles: [], source: null, derivedFromCloses: false });
      }
      if (p === '/api/whats-cooking' && req.method === 'GET') {
        // What's Cooking — the trending board. ONE feed, two
        // surfaces (Eric's amendment, 2026-12-15): ShEfF's window
        // on the exterior and an optional toggle at the desk read
        // this same route. The board is what the scanner tracks —
        // CoinGecko's most-searched coins, with rank and 24h move.
        // The freshness labels are the scanner's; the scanner
        // assigns them by day-streak across its daily snapshots,
        // which this live feed does not keep — so here they are
        // assigned by the honest proxy of position on today's
        // list (the top of a most-searched list is its crowded
        // end), and the payload says so in `labelBasis`. Display
        // only: the board recommends nothing and trades nothing.
        const coins = typeof app.market.getTrendingCoins === 'function'
          ? await app.market.getTrendingCoins()
          : [];
        const freshnessFor = (rank) => (rank <= 3
          ? "Everybody's already eating"
          : rank <= 8 ? 'On the grill' : 'Just smelling it');
        return send(res, 200, {
          coins: coins.map((c) => ({ ...c, freshness: freshnessFor(c.rank) })),
          labelBasis: 'rank on today\'s trending list — the daily board assigns these labels by day-streak; this live feed keeps no streak history',
          fetchedAt: new Date().toISOString(),
        });
      }

      if (p === '/api/sentiment/fear-greed' && req.method === 'GET') {
        // Public, like the markets: the keyless Alternative.me
        // index, cached an hour server-side. Unavailable reads
        // say so; nothing is invented.
        return send(res, 200, await app.fearGreed.read());
      }

      if (p === '/api/markets/conditions' && req.method === 'GET') {
        // The market-conditions board (WS2): DefiLlama's keyless
        // weather — TVL, stablecoin supply, DEX volume — cached
        // an hour server-side by the lane itself. Public like the
        // markets. A chain without the lane (fixture, subset)
        // answers unavailable; nothing is invented.
        const lane = app.market && app.market.defillama;
        if (!lane || typeof lane.conditions !== 'function') {
          return send(res, 200, { available: false, stale: false, source: 'defillama', at: null });
        }
        return send(res, 200, await lane.conditions());
      }

      if (p === '/api/markets/perp' && req.method === 'GET') {
        // The perp read (WS2): Phoenix's SOL-PERP orderbook,
        // mark, and funding — a venue read, labeled as such,
        // cached gently server-side by the lane. Public like
        // the markets; it prices nothing here.
        if (!app.phoenix || typeof app.phoenix.perpSnapshot !== 'function') {
          return send(res, 200, { available: false, stale: false, source: 'phoenix', symbol: 'SOL-PERP', at: null });
        }
        return send(res, 200, await app.phoenix.perpSnapshot('SOL'));
      }

      if (p === '/api/news/wire' && req.method === 'GET') {
        // The publisher wire (WS2): headlines + links from the
        // four publishers, each item carrying its source.
        // Public like the markets. Article bodies are never
        // fetched into the payload — the parser does not even
        // extract them (see lib/newswire.js).
        if (!app.newswire || typeof app.newswire.read !== 'function') {
          return send(res, 200, { available: false, stale: false, items: [], feeds: {}, at: null });
        }
        return send(res, 200, await app.newswire.read());
      }

      // ---- everything below is proof-gated: the address comes from the proof ----
      if (p === '/api/account' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        // Proven, but no account yet and creation is season-gated:
        // answer with the pending state — the read itself must not
        // become the thing that creates the account.
        if (app.internship.creationPending(address)) {
          return send(res, 200, app.internship.pendingState(address));
        }
        await app.desk.observeOwnPositions(address);
        const st = app.internship.state(address);
        // Positions ride marked at current prices (unrealised
        // PnL per position) — display copies; the stored
        // positions are never written by a read.
        try { st.positions = await app.desk.markPositions(address); } catch { /* plain positions ride instead */ }
        return send(res, 200, st);
      }
      if (p === '/api/desk/sizing' && req.method === 'POST') {
        // The sizing calculator (lib/sizing.js): pure arithmetic,
        // no state read or written — a proven session is the only
        // requirement, and it runs pre-season like every read.
        // Equity defaults to the caller's own marked equity when
        // they have an account; a caller may also size against a
        // hypothetical equity they name.
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        let { equityUsd, entryPrice } = body;
        const account = app.store.getAccount(address);
        if (!(equityUsd > 0) && account) {
          const marked = await app.desk.markPositions(address);
          const byCoin = new Map(marked.map((m) => [m.coinId, m.currentPrice]));
          equityUsd = app.desk.equityOf(account, byCoin);
        }
        if (!(entryPrice > 0) && body.coinId) {
          const coin = await app.market.getCoin(String(body.coinId));
          if (coin && coin.current_price > 0) entryPrice = coin.current_price;
        }
        return send(res, 200, sizeForRisk({
          equityUsd, riskPct: body.riskPct, entryPrice,
          stopPrice: body.stopPrice != null ? body.stopPrice : null,
          stopPct: body.stopPct != null ? body.stopPct : null,
        }));
      }
      if (p === '/api/desk/risk' && req.method === 'GET') {
        // Open-book risk at the desk's own marks (lib/sizing.js).
        // A read: positions are display copies, nothing is written.
        const address = gate(req, res); if (!address) return;
        const account = app.store.getAccount(address);
        if (!account) return send(res, 200, { positions: [], totalRiskUsd: 0, totalRiskPctOfEquity: null, unstoppedValue: 0, equityUsd: 0, band: null, note: 'No account yet — no open book to measure.' });
        const marked = await app.desk.markPositions(address);
        const byCoin = new Map(marked.map((m) => [m.coinId, m.currentPrice]));
        const equityUsd = app.desk.equityOf(account, byCoin);
        const withValue = marked.map((m) => ({ ...m, value: m.currentPrice != null ? m.currentPrice * m.qty : m.qty * m.entryPrice }));
        return send(res, 200, portfolioRisk({ positions: withValue, equityUsd }));
      }
      if (p === '/api/trades/export' && req.method === 'GET') {
        // The player's own ledger, downloadable (baseline block
        // 7). Proof-gated like every account read; the export is
        // built from the same records the journal shows. A proven
        // address with no account yet exports an empty ledger —
        // a read never creates the account it reads.
        const address = gate(req, res); if (!address) return;
        const account = app.store.getAccount(address) || { address, trades: [] };
        const format = String(url.searchParams.get('format') || 'json').toLowerCase();
        if (format === 'summary' || format === 'txt') {
          // The formatted tax summary (lib/taxsummary.js): the
          // same ledger, read as years — proceeds, cost basis,
          // realized gains and losses counted separately.
          const summary = summarizeTrades(account.trades);
          if (format === 'summary') return send(res, 200, { address, ...summary });
          res.writeHead(200, {
            'content-type': 'text/plain; charset=utf-8',
            'content-disposition': 'attachment; filename="tradintime-tax-summary.txt"',
          });
          return res.end(formatTaxSummary(summary, address));
        }
        if (format === 'csv') {
          const cell = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
          const head = ['ts', 'iso', 'type', 'coinId', 'symbol', 'sizeUsd', 'price', 'qty', 'sellPct', 'pnl', 'slippagePct', 'reason', 'trigger'];
          const lines = [head.join(',')].concat(account.trades.map((t) => head.map((k) => cell(
            k === 'iso' ? new Date(t.ts).toISOString()
              : k === 'pnl' ? (t.pnl != null ? t.pnl : (t.type === 'open' ? 0 : null))
                : t[k],
          )).join(',')));
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="tradintime-trades.csv"',
          });
          return res.end(lines.join('\n') + '\n');
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-disposition': 'attachment; filename="tradintime-trades.json"',
        });
        return res.end(JSON.stringify({ address, exportedAt: new Date().toISOString(), trades: account.trades }, null, 2));
      }
      if (p === '/api/wallet/overview' && req.method === 'GET') {
        // The address comes from the proof, never from the request —
        // there is no parameter that names a wallet here, so a session
        // can only ever read its own wallet (spec B2).
        const address = gate(req, res); if (!address) return;
        return send(res, 200, await app.wallet.overview(address));
      }
      if (p === '/api/trades' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        const account = app.store.getAccount(address);
        return send(res, 200, { trades: account ? account.trades : [] });
      }
      if (p === '/api/token/diligence' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        const coinId = String(url.searchParams.get('coinId') || '');
        if (!coinId) throw new AppError('BAD_REQUEST', 'A coin id is required.');
        return send(res, 200, await app.diligence.read(coinId));
      }
      if (p === '/api/wallet/approvals' && req.method === 'GET') {
        // The approvals / revoke checker (lib/wallet/chainreads.js):
        // the session's OWN wallet's token delegations, read over
        // the RPC lanes. Same law as the overview and the Mirror —
        // the address comes from the proof, never from the request.
        // Read-only by construction: the lanes cannot transact,
        // and the answer teaches what to revoke in the wallet app.
        const address = gate(req, res); if (!address) return;
        return send(res, 200, await app.chainReads.delegations(address));
      }
      if (p === '/api/wallet/portfolio' && req.method === 'GET') {
        // The combined book: the proven wallet plus every wallet
        // linked to its account, each with its own overview and
        // Mirror read. A read — pre-season it serves the primary
        // alone, links being an account feature.
        const address = gate(req, res); if (!address) return;
        return send(res, 200, await app.portfolio.read(address));
      }
      if (p === '/api/wallet/link' && req.method === 'POST') {
        // Linking is ownership-proven: the wallet to link signs
        // the standard challenge (fetched from /api/auth/challenge
        // for ITS address); the proof minted by the verify is
        // revoked inside the link — it opens no session.
        if (!authRateOk(req, res)) return;
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        return send(res, 200, app.portfolio.link(address, body));
      }
      if (p === '/api/wallet/unlink' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        return send(res, 200, app.portfolio.unlink(address, body));
      }
      if (p === '/api/wallet/mirror' && req.method === 'GET') {
        // The Wallet Mirror — the placement read (RemBo's engine,
        // on this site; lib/wallet/mirror.js). The address comes
        // from the proof, never from the request: a session can
        // only ever mirror its own wallet. A read, not a trade —
        // it runs in pre-season too; it is the season's one tool.
        const address = gate(req, res); if (!address) return;
        return send(res, 200, await app.mirror.read(address));
      }
      if (p === '/api/trade/preview' && req.method === 'POST') {
        // Pre-buy flags: the open detectors run against the trade
        // that WOULD happen, before it exists (lib/desk.js
        // previewOpen). Advisory only — nothing is written, and
        // the real open re-runs the same detectors at execution.
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const preview = await app.desk.previewOpen(address, body);
        // RugCheck insider networks ride the same before-confirm
        // moment: the FULL report (heavy) is fetched only here,
        // when a ticket is open for one token, and cached hard in
        // the lane. Factual lines with numbers, never a block; any
        // failure — no verified mint, no report, a rate limit —
        // simply means no insider lines. Silence, never invented
        // data, and the habit findings are untouched either way.
        let insiderFlags = [];
        try {
          const safety = app.safety || {};
          const lane = safety.rugcheck || safety; // composite in production, bare lane in tests
          if (lane && typeof lane.insidersForRow === 'function' && body && body.coinId) {
            const row = await app.market.getCoin(body.coinId).catch(() => null);
            const facts = row ? await lane.insidersForRow(row) : null;
            if (facts) insiderFlags = insiderFlagLines(facts);
          }
        } catch { insiderFlags = []; }
        return send(res, 200, { ...preview, insiderFlags });
      }
      if (p === '/api/trade/open' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        // The desk's input is whitelisted field by field — the
        // raw body never reaches the desk (Audit53, new P0).
        // Batch 1's P1-1 fix taught the desk to honor an engine
        // exit's `meta.trigger`; because this route handed the
        // desk the raw request body, that internal channel rode
        // in from the browser: a caller could stamp an open with
        // a fake trigger or order id of their choosing. The
        // fields below are the whole of what a browser may ask
        // for; anything else it sends (meta included) is ignored
        // entire. Automation provenance is minted inside the
        // server (lib/orders.js) and nowhere else.
        const record = await app.desk.openTrade(address, {
          coinId: body.coinId, sizeUsd: body.sizeUsd,
          targetPct: body.targetPct, stopPct: body.stopPct,
          trailingStopPct: body.trailingStopPct, reason: body.reason,
        });
        return send(res, 200, { record });
      }
      if (p === '/api/orders' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        const account = app.store.getAccount(address);
        return send(res, 200, {
          orders: account ? account.orders : [],
          dcaSchedules: account ? account.dcaSchedules : [],
        });
      }
      if (p === '/api/orders' && req.method === 'POST') {
        // A resting limit buy (baseline block 3). Creation is
        // season-gated inside the engine — placing is starting.
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const order = app.orders.createOrder(address, body);
        return send(res, 200, { order });
      }
      if (p === '/api/orders/cancel' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const order = app.orders.cancelOrder(address, String(body.orderId || ''));
        return send(res, 200, { order });
      }
      if (p === '/api/dca' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const schedule = app.orders.createDca(address, body);
        return send(res, 200, { schedule });
      }
      if (p === '/api/dca/cancel' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const schedule = app.orders.cancelDca(address, String(body.dcaId || ''));
        return send(res, 200, { schedule });
      }
      if (p === '/api/alerts' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        const account = app.store.getAccount(address);
        return send(res, 200, {
          watchlist: account ? account.watchlist : [],
          alerts: account ? account.alerts : [],
          feed: account ? account.alertFeed : [],
          settings: account ? account.alertSettings : { webhookUrl: null, telegramChatId: null },
          // Whether the server can deliver to Telegram at all —
          // the client labels the channel honestly either way.
          telegramConfigured: app.alerts.telegramConfigured(),
        });
      }
      if (p === '/api/watchlist' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const watchlist = app.alerts.toggleWatch(address, String(body.coinId || ''));
        return send(res, 200, { watchlist });
      }
      if (p === '/api/alerts' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const alert = app.alerts.createAlert(address, body);
        return send(res, 200, { alert });
      }
      if (p === '/api/alerts/delete' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const removed = app.alerts.deleteAlert(address, String(body.alertId || ''));
        return send(res, 200, { removed: removed.id });
      }
      if (p === '/api/alerts/settings' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        const settings = app.alerts.setSettings(address, body);
        return send(res, 200, { settings });
      }
      if (p === '/api/alerts/read' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const feed = app.alerts.markFeedRead(address);
        return send(res, 200, { feed });
      }
      if (p === '/api/trade/close' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        // Whitelisted like the open (Audit53, new P0): the
        // desk derives how an exit is judged from the position's
        // plan and the price it actually filled at — a browser
        // that names its own trigger ('stop-loss' on a −20% exit
        // through a 5% stop) is naming its own grade, and batch 1
        // let it. A manual close is a manual close; engine exits
        // carry their trigger from lib/orders.js, inside the
        // server, and no request body can mint one.
        const record = await app.desk.closeTrade(address, {
          positionId: body.positionId, sellPct: body.sellPct,
        });
        return send(res, 200, { record });
      }
      if (p === '/api/journal' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        return send(res, 200, app.journal.read(address));
      }
      if (p === '/api/journal/note' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        return send(res, 200, app.journal.setNote(address, body));
      }
      if (p === '/api/journal/review' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const body = await readJson(req);
        return send(res, 200, app.journal.setReview(address, body));
      }
      if (p === '/api/leaderboard' && req.method === 'GET') {
        // The combined player board — a public read, like the
        // markets (addresses ride masked; see lib/leaderboard.js).
        const q = Number(new URL(req.url, 'http://x').searchParams.get('cycle'));
        const b = Number.isInteger(q) && q >= 0 ? app.leaderboard.board(q) : app.leaderboard.board();
        return send(res, 200, b);
      }
      if (p === '/api/cycles' && req.method === 'GET') {
        // The cycle calendar — a public read, like the markets:
        // which cycle the league is in and the windows ahead.
        return send(res, 200, { current: app.cycles.current(), calendar: app.cycles.calendar(3) });
      }
      if (p === '/api/cycles/standing' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        const acct = app.store.getAccount(address);
        if (!acct) return send(res, 200, { standing: null, note: 'No account yet — standings begin with the season.' });
        return send(res, 200, { standing: app.cycles.standingFor(acct), division: acct.division, divisionEarned: app.divisions.divisionFor(acct) });
      }
      if (p === '/api/cycles/enter' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        // Cycle entry — seat claim + division assignment — is
        // starting something: the season gate covers it like
        // a trade start (operators exempt, as everywhere).
        app.season.assertCanTrade(address);
        return send(res, 200, app.divisions.enterCycle(address));
      }
      if (p === '/api/cycles/seat' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        // Claiming a seat is entering the cycle — starting
        // something, so the season gate covers it exactly as
        // it covers a trade (operators exempt, as everywhere).
        app.season.assertCanTrade(address);
        return send(res, 200, { seat: app.cycles.claimSeat(address) });
      }
      if (p === '/api/academy' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        return send(res, 200, app.academy.plan(address));
      }
      if (p === '/api/internship/notebook' && req.method === 'GET') {
        const address = gate(req, res); if (!address) return;
        return send(res, 200, app.internship.notebook(address));
      }
      if (p === '/api/internship/finalize' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        // Awaited: finalize takes the account lock (Audit53),
        // so it is async now — the grade waits for any trade
        // still in flight for this account to settle first.
        return send(res, 200, { grade: await app.internship.finalize(address) });
      }
      if (p === '/api/internship/reenroll' && req.method === 'POST') {
        const address = gate(req, res); if (!address) return;
        const acct = app.internship.reenroll(address);
        return send(res, 200, { status: acct.status, attempt: acct.attempt });
      }
      if (p.startsWith('/api/')) return send(res, 404, { error: { code: 'NOT_FOUND', reason: 'no such route' } });

      // static
      const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
      const filePath = path.join(PUBLIC_DIR, rel);
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('Not found');
      }
      // no-store on everything static: the email sign-in flow spans an
      // app switch (read the code in Mail), and iOS reloads the page on
      // return — a heuristically cached app.js once resurrected the
      // pre-fix Privy client mid-flow and the login tap threw the old
      // "Unable to access storage" (Eric's retest, 2026-12-14). A page
      // load must always get the current client.
      res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] || 'application/octet-stream', 'cache-control': 'no-store' });
      return fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      return fail(res, err);
    }
  });
}

if (require.main === module) {
  const app = buildApp();
  const PORT = process.env.PORT || 3100;
  const server = createServer(app);
  server.listen(PORT, () => {
    console.log(`INtuRnShIP desk listening on port ${PORT}`);
    console.log(`Market data: ${app.market.kind}; wallet providers: ${app.providers.list().join(', ')}`);
  });
  if (app.backups) app.backups.start();
  // The automation sweep: plans execute, limit orders fill, DCA
  // runs land, alerts fire — every 30 s, against live prices.
  // Started only here (never by buildApp), so the suite drives
  // the engines' tick() by hand and no test arms a timer.
  const sweep = setInterval(() => {
    app.orders.tick().catch((err) => console.error('plan engine sweep failed', err));
    if (app.alerts) app.alerts.tick().catch((err) => console.error('alert engine sweep failed', err));
    // The Binance lane warms itself on the sweep — a no-op while
    // BINANCE_LANE is off, so its /api/health entry reflects the
    // app's real egress when Eric turns it on.
    if (app.binance) app.binance.refresh().catch(() => { /* health carries the failure */ });
    // The wire's server-side poll: refresh() is cache-gated to
    // its ten-minute window, so the 30 s sweep polls it in
    // effect every ten minutes without a second timer.
    if (app.newswire) app.newswire.refresh().catch(() => { /* the wire read carries the failure */ });
  }, 30_000);
  if (sweep.unref) sweep.unref();
  process.on('SIGTERM', () => {
    clearInterval(sweep);
    if (app.backups) app.backups.stop();
    server.close(() => process.exit(0));
  });
}

module.exports = { buildApp, createServer, createSafetyLanes, COOKIE, DEFAULT_PRIVY_APP_ID, resolveDataFile, isDryRunClock };
