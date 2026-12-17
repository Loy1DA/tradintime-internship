'use strict';
/**
 * The site access gate (Eric's ruling, 2026-12-15: the site stays
 * up for him, locked for everyone else, until he's done making
 * changes).
 *
 * With SITE_ACCESS_CODE set to a non-empty value, the whole site —
 * every page, every static file, every API route — sits behind the
 * code. A visitor without it gets a closed-store page and nothing
 * else: no site content, no data, not even the client JS. Entering
 * the code once sets a 30-day httpOnly cookie and the real site
 * serves exactly as before.
 *
 * With the variable unset or empty the gate does not exist: every
 * request passes through untouched. That is also the removal path —
 * delete the variable in Render and the site is public again.
 *
 * Three exemptions keep working with the gate on, because they are
 * infrastructure, not the store:
 *   - GET /api/health — the keep-warm ping and Render's own health
 *     check; gating it would let the service sleep.
 *   - /api/admin/state-export and /api/admin/repair-duplicate-close —
 *     the operator routes authenticate themselves with BACKUP_TOKEN;
 *     the 6-hour off-service backup pull must not break.
 *
 * The code is compared in constant time and never logged, never
 * echoed, and never appears in client JS (the locked page below is
 * the only client surface, and it is generic). The cookie does not
 * carry the code either: it carries a keyed digest of it, so the
 * credential riding the browser cannot be read back as the code —
 * and changing the code retires every outstanding cookie at once.
 *
 * Guessing is rate-limited (Audit52, P0-5): wrong codes arm an
 * escalating per-IP lockout and feed a global hourly failure
 * budget (lib/ratelimit.js). While a lock runs, the code is not
 * compared at all — the door answers 429 and rests.
 *
 * Audit53 hardened both halves. The identity is the
 * edge-appended address (lib/clientip.js) — batch 1 keyed the
 * locks on the first X-Forwarded-For entry, which the caller
 * writes, so rotating it walked past the lock untouched. And
 * the global budget no longer rests the DOOR: batch 1's rest
 * refused the correct code from a fresh address, so an
 * attacker who spent the budget locked the owner out of his
 * own site. Now the budget only raises the pressure — while
 * it runs hot, each wrong code arms its own identity's lock
 * faster and longer. A correct code from an identity that is
 * not itself locked is admitted, always, budget or no budget.
 *
 * Audit54 added the pressure's second half and finished the
 * identity. The identity now prefers CF-Connecting-IP (see
 * lib/clientip.js — one header, one author: Cloudflare, which
 * sits in front of the site). And a wrong code under global
 * pressure is answered SLOWLY: once the hour's failure budget
 * is spent, every further wrong code waits out an escalating
 * delay (250 ms, +250 ms per further hundred failures, capped
 * at 5 s) before its 401. Audit54's repro was 3,000 guesses
 * from 3,000 addresses, all checked at full speed — under
 * pressure that flood crawls, while a correct code is never
 * delayed and never refused: the delay rides the wrong
 * answer only, and the door itself never closes.
 */
const crypto = require('crypto');
const { createLockout, createWindowLimiter } = require('./ratelimit');
const { clientIpFor } = require('./clientip');

const ACCESS_COOKIE = 'internship_access';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60; // 30 days, in seconds
const WRONG_CODE_MESSAGE = "That code doesn't open the store — check it and try again.";
const LOCKED_MESSAGE = 'The store is closed right now — it opens with an access code.';
const RATE_LIMITED_MESSAGE = 'Too many tries — the door is resting for a bit. Wait a little and try again.';
// The global failure budget (Audit52 P0-5, mechanics revised
// by Audit53): the per-IP lockout below stops one address
// guessing; this watches a crowd of addresses guessing
// together — 1,000 wrong codes an hour across EVERYONE puts
// the door under pressure. Pressure never closes the door
// (batch 1's global rest let an attacker lock the owner out
// with the owner's own defense); it tightens the per-IP
// terms instead: under pressure a lock arms after 2 misses
// instead of 5, and rests twice as long.
const GLOBAL_FAIL_LIMIT = 1000;
const GLOBAL_FAIL_WINDOW_MS = 60 * 60 * 1000;
const PRESSURE_THRESHOLD = 2;
const PRESSURE_SPAN_SCALE = 2;
// Progressive delay under global pressure (Audit54): the
// wrong-code answer's latency once the failure budget is
// spent — a base step per PRESSURE_DELAY_STEP further
// failures, capped. Pure arithmetic on the budget's count,
// exported so the schedule is pinned without sleeping.
const PRESSURE_DELAY_BASE_MS = 250;
const PRESSURE_DELAY_STEP = 100;
const PRESSURE_DELAY_MAX_MS = 5_000;

function pressureDelayMs(globalCount, limit = GLOBAL_FAIL_LIMIT) {
  const over = Math.floor(globalCount) - limit;
  if (!(over > 0)) return 0;
  const steps = Math.floor((over - 1) / PRESSURE_DELAY_STEP);
  return Math.min(PRESSURE_DELAY_MAX_MS, PRESSURE_DELAY_BASE_MS * (steps + 1));
}

const EXEMPT_PATHS = new Set(['/api/admin/state-export', '/api/admin/repair-duplicate-close']);

function timingSafeStringEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/**
 * The closed-store page. Fully self-contained (inline style and
 * script, no external assets — with the gate on, the real static
 * files are behind it too) and deliberately content-free: the
 * wordmark, the closed notice, and the one code field. Nothing
 * about the site behind the door is in here.
 */
function lockedPage() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MeMeMaRt — closed</title>
<style>
  /* The palette is the project's own (public/index.html :root tokens
     and the .panel treatment the storefront's surfaces use): page
     background #1a1420, panel cream #fdf3d3 with a 4px ink border,
     splitbox cream #fff8e2, ink #14100c, muted #5d4a26, teal focus
     #0d7d88, ink-pill buttons. The .sign wordmark below is NOT part
     of the restyle — Eric ruled it stays exactly as it was, so its
     rules keep their original values verbatim (its serif stack is
     spelled out on .sign itself now that the page carries the
     project's font stack). */
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
         background: #1a1420; color: #fff7e6;
         font-family: "Avenir Next", "Segoe UI", system-ui, -apple-system, Helvetica, Arial, sans-serif;
         padding: 1.5rem; }
  .door { max-width: 26rem; width: 100%; text-align: center;
          background: #fdf3d3; color: #14100c;
          border: 4px solid #14100c; border-radius: 16px;
          box-shadow: 0 24px 60px rgba(0, 0, 0, .55);
          padding: 1.3rem 1.5rem 1.5rem; }
  .sign { font-family: Georgia, 'Times New Roman', serif;
          font-size: 3rem; font-weight: 700; letter-spacing: .02em; color: #ff9e2c;
          text-shadow: 0 0 18px rgba(255, 158, 44, .55), 0 0 46px rgba(255, 158, 44, .25); }
  .sign .ma { color: #3ddc74; text-shadow: 0 0 18px rgba(61, 220, 116, .55), 0 0 46px rgba(61, 220, 116, .25); }
  h1 { font-size: 1.35rem; margin: 1.2rem 0 .4rem; }
  .sub { color: #5d4a26; margin: 0 0 1.6rem; line-height: 1.45; }
  form { display: flex; flex-direction: column; gap: .6rem; text-align: left; }
  label { font-size: .85rem; letter-spacing: .08em; text-transform: uppercase; color: #5d4a26; }
  input { font: inherit; padding: .65rem .8rem; border-radius: 8px; border: 2px solid rgba(20, 16, 12, .55);
          background: #fff8e2; color: #14100c; }
  input:focus { outline: 2px solid #0d7d88; outline-offset: 1px; }
  button { font: inherit; font-weight: 800; padding: .65rem .8rem; border: 2px solid #14100c; border-radius: 999px;
           background: #14100c; color: #fff7e6; cursor: pointer; }
  button:hover { background: #2a211a; }
  .error { color: #b02a1e; margin: .3rem 0 0; line-height: 1.4; }
</style>
</head>
<body>
<main class="door">
  <div class="sign">MeMe<span class="ma">Ma</span>Rt</div>
  <h1>The store is closed right now.</h1>
  <p class="sub">We're still setting up inside. If you have the access code, the door is right here.</p>
  <form id="access-form">
    <label for="access-code">Access code</label>
    <input id="access-code" name="code" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required>
    <button type="submit">Open the store</button>
    <p id="access-error" class="error" role="alert" hidden></p>
  </form>
  <noscript><p class="sub">This door needs JavaScript to check the code.</p></noscript>
</main>
<script>
  document.getElementById('access-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = document.getElementById('access-error');
    err.hidden = true;
    const code = document.getElementById('access-code').value;
    try {
      const r = await fetch('/access', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code }),
      });
      if (r.ok) { location.reload(); return; }
      const body = await r.json().catch(() => null);
      err.textContent = (body && body.error && body.error.reason) || ${JSON.stringify(WRONG_CODE_MESSAGE)};
    } catch {
      err.textContent = 'The door did not answer — try again in a moment.';
    }
    err.hidden = false;
  });
</script>
</body>
</html>
`;
}

/**
 * Build the gate. With no `code` option the gate reads
 * SITE_ACCESS_CODE from the environment on every request (the
 * adminGate pattern): arming or disarming is the variable alone,
 * and tests can flip it without rebuilding the server.
 */
function createAccessGate({ code, now = () => Date.now(), lockout = null, globalBudget = null, delay = null } = {}) {
  // The pressure delay's clock: a real sleep in production;
  // tests inject a recorder so the schedule is pinned without
  // the suite actually waiting it out.
  const sleep = delay || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const currentCode = () => String(code !== undefined ? code : (process.env.SITE_ACCESS_CODE || '')).trim();
  const enabled = () => currentCode().length > 0;

  // Brute-force resistance (Audit52 P0-5: 500 wrong guesses in
  // 288 ms, no lockout, then the right code opened). Wrong codes
  // now arm an escalating per-IP lockout (5 misses → 30 s,
  // doubling to a 15-minute cap; a right code clears the slate),
  // and wrong codes everywhere feed one global hourly budget
  // whose only power is to raise the pressure on the guessers
  // (Audit53 — see the budget's note above). The identity is
  // the edge-appended address (lib/clientip.js), never the
  // caller-written head of the forwarding chain. The legitimate
  // path is untouched: one correct entry, first try, behaves
  // exactly as it always did.
  const ipLockout = lockout || createLockout({ now });
  const globalFails = globalBudget || createWindowLimiter({ now, limit: GLOBAL_FAIL_LIMIT, windowMs: GLOBAL_FAIL_WINDOW_MS });

  // The cookie carries a keyed digest of the code, never the code.
  const tokenFor = (c) => crypto.createHmac('sha256', c).update('internship-site-access-v1').digest('hex');

  const codeMatches = (given) => enabled() && timingSafeStringEqual(given || '', currentCode());
  const hasAccess = (req) => {
    if (!enabled()) return false;
    const given = readCookie(req, ACCESS_COOKIE);
    return Boolean(given) && timingSafeStringEqual(given, tokenFor(currentCode()));
  };

  const isExempt = (req, p) =>
    (p === '/api/health' && req.method === 'GET') || EXEMPT_PATHS.has(p);

  const cookieFor = (req) => {
    const https = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket && req.socket.encrypted);
    const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    const local = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    const secure = https || !local ? '; Secure' : '';
    return `${ACCESS_COOKIE}=${tokenFor(currentCode())}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE}${secure}`;
  };

  const sendJson = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  };

  const readCode = (req) => new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size <= 4096) chunks.push(c); });
    req.on('end', () => {
      try { resolve(String(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}').code || '')); }
      catch { resolve(''); }
    });
    req.on('error', () => resolve(''));
  });

  /**
   * The middleware. Returns true when the gate answered the request
   * (unlock attempt, redirect, or refusal) and false when the
   * request should proceed to the real routes — which is every
   * request whenever the gate is off.
   */
  async function handle(req, res, p) {
    if (!enabled()) return false;
    if (p === '/access' && req.method === 'POST') {
      const ip = clientIpFor(req);
      const restingMs = ipLockout.lockedFor(ip);
      if (restingMs > 0) {
        // This identity is locked: the code is not even
        // compared. Hammering the lock does not extend it
        // (lib/ratelimit.js). The lock is the identity's own —
        // nobody else's failures can produce it (Audit53).
        sendJson(res, 429, { error: { code: 'RATE_LIMITED', reason: RATE_LIMITED_MESSAGE } },
          { 'retry-after': String(Math.ceil(restingMs / 1000)) });
        return true;
      }
      const given = await readCode(req);
      if (!codeMatches(given)) {
        // A wrong code feeds the global budget, and a budget
        // already spent raises the pressure on THIS identity:
        // its lock arms sooner and rests longer. The budget
        // itself refuses nobody — a correct code from an
        // unlocked identity is admitted below, always.
        const underPressure = globalFails.peek('all') >= globalFails.limit;
        ipLockout.recordFailure(ip, underPressure
          ? { threshold: PRESSURE_THRESHOLD, spanScale: PRESSURE_SPAN_SCALE }
          : null);
        globalFails.hit('all');
        // Under pressure the wrong answer also arrives slowly
        // (Audit54): the delay is computed from the budget's
        // count AFTER this failure lands, and it rides this
        // response only — a correct code is never delayed.
        const wait = pressureDelayMs(globalFails.peek('all'), globalFails.limit);
        if (wait > 0) await sleep(wait);
        sendJson(res, 401, { error: { code: 'ACCESS_DENIED', reason: WRONG_CODE_MESSAGE } });
        return true;
      }
      ipLockout.recordSuccess(ip);
      sendJson(res, 200, { ok: true }, { 'set-cookie': cookieFor(req) });
      return true;
    }
    if (isExempt(req, p) || hasAccess(req)) {
      if (p === '/access' && req.method === 'GET' && hasAccess(req)) {
        res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
        res.end();
        return true;
      }
      return false;
    }
    if (p.startsWith('/api/')) {
      sendJson(res, 401, { error: { code: 'SITE_LOCKED', reason: LOCKED_MESSAGE } });
      return true;
    }
    res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(lockedPage());
    return true;
  }

  return {
    handle, enabled, hasAccess, codeMatches,
    lockedFor: (ip) => ipLockout.lockedFor(ip),
    ACCESS_COOKIE, COOKIE_MAX_AGE, WRONG_CODE_MESSAGE, LOCKED_MESSAGE, RATE_LIMITED_MESSAGE,
  };
}

module.exports = {
  createAccessGate, lockedPage, ACCESS_COOKIE, COOKIE_MAX_AGE,
  WRONG_CODE_MESSAGE, LOCKED_MESSAGE, RATE_LIMITED_MESSAGE, GLOBAL_FAIL_LIMIT,
  PRESSURE_THRESHOLD, PRESSURE_SPAN_SCALE,
  pressureDelayMs, PRESSURE_DELAY_BASE_MS, PRESSURE_DELAY_STEP, PRESSURE_DELAY_MAX_MS,
};
