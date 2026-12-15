'use strict';
/**
 * The site access gate (lib/access.js): Eric's privacy switch while
 * he is making changes. With SITE_ACCESS_CODE unset the gate must
 * not exist — every route behaves exactly as it did before. With
 * it set: pages and static files answer with the closed-store page,
 * API routes refuse with a human JSON error, /api/health stays open
 * (the keep-warm and Render's health check depend on it), the
 * BACKUP_TOKEN operator routes keep answering under their own gate,
 * a wrong code is refused with the human sentence, and the right
 * code issues the 30-day cookie that lets the real site serve.
 * The code is toggled through the environment mid-suite, the way
 * Render arms and disarms it — no rebuild, no restart.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHarness } = require('./harness');
const { buildApp, createServer } = require('../server');
const { WRONG_CODE_MESSAGE } = require('../lib/access');

const CODE = 'test-store-code';

async function run() {
  const h = createHarness('access-gate');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-gate-test-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ accounts: {} }));

  const app = buildApp({ marketKind: 'fixture', dataFile: file });
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const savedCode = process.env.SITE_ACCESS_CODE;
  const savedToken = process.env.BACKUP_TOKEN;
  const unlock = (code) => fetch(base + '/access', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const accessCookieOf = (res) => {
    const list = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean);
    return list.find((c) => c.startsWith('internship_access=')) || '';
  };
  try {
    // ---------- gate OFF: the site behaves exactly as before ----------
    delete process.env.SITE_ACCESS_CODE;
    const openHome = await fetch(base + '/');
    h.eq('gate off: / serves 200', openHome.status, 200);
    const openHtml = await openHome.text();
    h.check('gate off: / is the real storefront', openHtml.includes('storePlate'));
    const openMarkets = await fetch(base + '/api/markets');
    h.eq('gate off: /api/markets serves 200', openMarkets.status, 200);
    await openMarkets.text();
    const noDoor = await unlock(CODE);
    h.eq('gate off: the unlock route does not exist (404)', noDoor.status, 404);
    await noDoor.text();
    process.env.SITE_ACCESS_CODE = '';
    const emptyHome = await fetch(base + '/');
    h.eq('gate off (empty value): / still serves 200', emptyHome.status, 200);
    await emptyHome.text();

    // ---------- gate ON: the store is closed ----------
    process.env.SITE_ACCESS_CODE = CODE;
    const shutHome = await fetch(base + '/');
    h.eq('gate on: / answers 401', shutHome.status, 401);
    const shutHtml = await shutHome.text();
    h.check('gate on: / is the closed-store page', shutHtml.includes('The store is closed right now'));
    h.check('gate on: the page carries the wordmark', shutHtml.includes('MeMe<span class="ma">Ma</span>Rt'));
    h.check('gate on: the page has the one code field', shutHtml.includes('id="access-code"'));
    h.check('gate on: no site content leaks into the page', !shutHtml.includes('storePlate') && !shutHtml.includes('app.js'));
    h.check('gate on: the code itself is nowhere in the page', !shutHtml.includes(CODE));
    const shutJs = await fetch(base + '/app.js');
    h.eq('gate on: static files are behind the door too (401)', shutJs.status, 401);
    await shutJs.text();
    const shutApi = await fetch(base + '/api/markets');
    h.eq('gate on: /api/markets refuses 401', shutApi.status, 401);
    const shutApiBody = await shutApi.json();
    h.eq('gate on: the API refusal is SITE_LOCKED', shutApiBody.error && shutApiBody.error.code, 'SITE_LOCKED');

    // ---------- the exemptions keep working ----------
    const health = await fetch(base + '/api/health');
    h.eq('gate on: /api/health stays open (200)', health.status, 200);
    const healthBody = await health.json();
    h.eq('gate on: health still reports ok', healthBody.ok, true);
    delete process.env.BACKUP_TOKEN;
    const exportOff = await fetch(base + '/api/admin/state-export');
    h.eq('gate on: state-export without BACKUP_TOKEN is still its own 404', exportOff.status, 404);
    await exportOff.text();
    process.env.BACKUP_TOKEN = 'test-backup-token';
    const exportNoTok = await fetch(base + '/api/admin/state-export');
    h.eq('gate on: state-export without its token is its own 401', exportNoTok.status, 401);
    const exportNoTokBody = await exportNoTok.json();
    h.eq('gate on: that 401 is the backup-token refusal, not the gate', exportNoTokBody.error && exportNoTokBody.error.reason, 'bad backup token');
    const exportOk = await fetch(base + '/api/admin/state-export', { headers: { authorization: 'Bearer test-backup-token' } });
    h.eq('gate on: state-export with its token still serves (200)', exportOk.status, 200);
    const exportBody = await exportOk.json();
    h.check('gate on: the export still carries the accounts', Boolean(exportBody.accounts));

    // ---------- the code: wrong refused kindly, right lets you in ----------
    const wrong = await unlock('not-the-code');
    h.eq('wrong code: 401', wrong.status, 401);
    const wrongBody = await wrong.json();
    h.eq('wrong code: the human sentence, never a raw error', wrongBody.error && wrongBody.error.reason, WRONG_CODE_MESSAGE);
    const right = await unlock(CODE);
    h.eq('right code: 200', right.status, 200);
    await right.text();
    const setCookie = accessCookieOf(right);
    h.check('right code: the access cookie is set', setCookie.length > 0);
    h.check('the cookie is httpOnly', setCookie.includes('HttpOnly'));
    h.check('the cookie lives 30 days', setCookie.includes('Max-Age=2592000'));
    h.check('the cookie is scoped to the whole site', setCookie.includes('Path=/'));
    const pair = setCookie.split(';')[0];
    const value = pair.slice('internship_access='.length);
    h.check('the cookie does not carry the code itself', value !== CODE && !value.includes(CODE));

    // ---------- with the cookie, the real site serves and persists ----------
    const inHome = await fetch(base + '/', { headers: { cookie: pair } });
    h.eq('with cookie: / serves 200', inHome.status, 200);
    const inHtml = await inHome.text();
    h.check('with cookie: / is the real storefront again', inHtml.includes('storePlate'));
    const inMarkets = await fetch(base + '/api/markets', { headers: { cookie: pair } });
    h.eq('with cookie: /api/markets serves 200', inMarkets.status, 200);
    await inMarkets.text();
    const again = await fetch(base + '/', { headers: { cookie: pair } });
    h.eq('the cookie persists across requests (second / is 200)', again.status, 200);
    await again.text();
    const door = await fetch(base + '/access', { headers: { cookie: pair }, redirect: 'manual' });
    h.eq('with cookie: /access itself just sends you to the store (302)', door.status, 302);
    await door.text();
    const forged = pair.slice(0, -2) + (pair.endsWith('aa') ? 'bb' : 'aa');
    const forgedRes = await fetch(base + '/', { headers: { cookie: forged } });
    h.eq('a tampered cookie is refused (401)', forgedRes.status, 401);
    await forgedRes.text();

    // ---------- gate OFF again: deleting the variable is the unlock ----------
    delete process.env.SITE_ACCESS_CODE;
    const publicHome = await fetch(base + '/');
    h.eq('gate removed: / is public again (200, no cookie)', publicHome.status, 200);
    await publicHome.text();
  } finally {
    if (savedCode === undefined) delete process.env.SITE_ACCESS_CODE; else process.env.SITE_ACCESS_CODE = savedCode;
    if (savedToken === undefined) delete process.env.BACKUP_TOKEN; else process.env.BACKUP_TOKEN = savedToken;
    await new Promise((r) => server.close(r));
  }
  return h.done();
}

module.exports = { run };
