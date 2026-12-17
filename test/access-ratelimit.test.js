'use strict';
/**
 * Audit52 P0-5 + P1-12 — brute-force and flood resistance.
 *
 * P0-5: the site access code took 500 wrong guesses in 288 ms
 * with no lockout, then opened for the right one. Now wrong
 * codes arm an escalating per-IP lockout and feed a global
 * hourly failure budget (lib/access.js + lib/ratelimit.js);
 * while a lock runs the code is not even compared.
 *
 * P1-12: the auth endpoints had no limits at all — 3,000
 * challenges in 1.25 s were all held in memory. The sign-in
 * routes now share a per-IP window (and a global backstop)
 * and answer floods with a 429 and a human sentence.
 */
const { EventEmitter } = require('events');
const { createHarness } = require('./harness');
const { makeWallet } = require('./util');
const { createAccessGate, WRONG_CODE_MESSAGE, RATE_LIMITED_MESSAGE } = require('../lib/access');
const { createLockout, createWindowLimiter } = require('../lib/ratelimit');
const { buildApp, createServer } = require('../server');

const CODE = 'open-sesame';

function fakeAttempt(gate, { code, ip }) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = ip ? { 'x-forwarded-for': ip } : {};
  req.socket = { remoteAddress: ip || '203.0.113.7', encrypted: false };
  const res = {
    status: null, headers: null, body: null,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; },
  };
  const done = gate.handle(req, res, '/access');
  process.nextTick(() => {
    req.emit('data', Buffer.from(JSON.stringify({ code })));
    req.emit('end');
  });
  return done.then(() => res);
}

async function run() {
  const h = createHarness('access-ratelimit');

  // ---- the limiter units ----------------------------------------------------------------
  {
    let t = 1_000_000;
    const now = () => t;
    const lim = createWindowLimiter({ now, limit: 3, windowMs: 10_000 });
    h.eq('window: 1st hit allowed', lim.hit('a').allowed, true);
    h.eq('window: 2nd hit allowed', lim.hit('a').allowed, true);
    h.eq('window: 3rd hit allowed', lim.hit('a').allowed, true);
    const fourth = lim.hit('a');
    h.eq('window: 4th hit refused', fourth.allowed, false);
    h.check('window: a refusal carries a retry-after', fourth.retryAfterMs > 0 && fourth.retryAfterMs <= 10_000);
    h.eq('window: another key is its own window', lim.hit('b').allowed, true);
    t += 10_000;
    h.eq('window: the next window opens again', lim.hit('a').allowed, true);

    const lock = createLockout({ now }); // the production policy: 5 strikes, 30 s doubling to 15 m
    for (let i = 0; i < 4; i++) lock.recordFailure('ip1');
    h.eq('lockout: four misses arm nothing', lock.lockedFor('ip1'), 0);
    h.eq('lockout: the fifth miss arms 30 s', lock.recordFailure('ip1'), 30_000);
    h.eq('lockout: the lock reads back', lock.lockedFor('ip1'), 30_000);
    h.eq('lockout: hammering does not extend it', lock.recordFailure('ip1'), 30_000);
    t += 30_000;
    h.eq('lockout: the lock lapses', lock.lockedFor('ip1'), 0);
    for (let i = 0; i < 5; i++) lock.recordFailure('ip1');
    h.eq('lockout: the second lock doubles to 60 s', lock.lockedFor('ip1'), 60_000);
    lock.recordSuccess('ip1');
    h.eq('lockout: a success clears the slate', lock.lockedFor('ip1'), 0);
    for (let i = 0; i < 5; i++) lock.recordFailure('ip1');
    h.eq('lockout: after a success the escalation restarts at 30 s', lock.lockedFor('ip1'), 30_000);
    h.eq('lockout: another IP is untouched', lock.lockedFor('ip2'), 0);
  }

  // ---- the gate: per-IP lockout over the real handler ------------------------------------
  {
    let t = 5_000_000;
    const now = () => t;
    const gate = createAccessGate({
      code: CODE, now,
      lockout: createLockout({ now, threshold: 3, baseMs: 1_000, maxMs: 4_000 }),
    });
    const ip = '198.51.100.23';
    let r = await fakeAttempt(gate, { code: 'nope', ip });
    h.eq('a wrong code is a kind 401', r.status, 401);
    h.eq('with the human sentence', JSON.parse(r.body).error.reason, WRONG_CODE_MESSAGE);
    await fakeAttempt(gate, { code: 'nope', ip });
    r = await fakeAttempt(gate, { code: 'nope', ip });
    h.eq('the third wrong code is still a 401 (the lock arms behind it)', r.status, 401);
    r = await fakeAttempt(gate, { code: CODE, ip });
    h.eq('while locked, even the RIGHT code is refused', r.status, 429);
    h.eq('the refusal is RATE_LIMITED', JSON.parse(r.body).error.code, 'RATE_LIMITED');
    h.eq('with the resting sentence', JSON.parse(r.body).error.reason, RATE_LIMITED_MESSAGE);
    h.eq('and a retry-after header', r.headers['retry-after'], '1');
    r = await fakeAttempt(gate, { code: 'nope', ip: '198.51.100.99' });
    h.eq('a different IP is not locked', r.status, 401);
    t += 1_000;
    r = await fakeAttempt(gate, { code: CODE, ip });
    h.eq('after the rest, the right code opens (200)', r.status, 200);
    h.check('and sets the access cookie', String(r.headers['set-cookie'] || '').startsWith('internship_access='));
    // The success cleared the slate: two fresh misses do not lock.
    await fakeAttempt(gate, { code: 'nope', ip });
    await fakeAttempt(gate, { code: 'nope', ip });
    r = await fakeAttempt(gate, { code: CODE, ip });
    h.eq('two misses after a success do not lock', r.status, 200);
  }

  // ---- the gate: the global failure budget (Audit53 mechanics) -----------------------------
  // Batch 1 rested the whole door when the budget tripped —
  // which refused the CORRECT code from a fresh address, so an
  // attacker could lock the owner out of his own site with the
  // owner's own defense. The budget now refuses nobody: it
  // raises the pressure on the guessers instead.
  {
    let t = 9_000_000;
    const now = () => t;
    const gate = createAccessGate({
      code: CODE, now,
      lockout: createLockout({ now, threshold: 100, baseMs: 1_000 }), // per-IP effectively off, unpressured
      globalBudget: createWindowLimiter({ now, limit: 3, windowMs: 60_000 }),
    });
    for (const ip of ['10.1.1.1', '10.2.2.2', '10.3.3.3']) {
      const r = await fakeAttempt(gate, { code: 'nope', ip });
      h.eq(`a wrong code from ${ip} is a 401`, r.status, 401);
    }
    // The budget is spent. The right code from a fresh address
    // is ADMITTED — the budget is not a lock on the door.
    const r = await fakeAttempt(gate, { code: CODE, ip: '10.4.4.4' });
    h.eq('the spent global budget does NOT rest the door: the right code opens', r.status, 200);
    // But a fresh guesser now works under pressure: its lock
    // arms at the pressure threshold (2 misses, not 100) and
    // rests at double span (2 s on this lockout's 1 s base).
    const g1 = await fakeAttempt(gate, { code: 'nope', ip: '10.5.5.5' });
    h.eq('a pressured first miss is a 401', g1.status, 401);
    const g2 = await fakeAttempt(gate, { code: 'nope', ip: '10.5.5.5' });
    h.eq('a pressured second miss is a 401 (the lock arms behind it)', g2.status, 401);
    const g3 = await fakeAttempt(gate, { code: CODE, ip: '10.5.5.5' });
    h.eq('the pressured lock refuses even the right code from THAT identity', g3.status, 429);
    h.eq('at the doubled span', g3.headers['retry-after'], '2');
    t += 2_000;
    const g4 = await fakeAttempt(gate, { code: CODE, ip: '10.5.5.5' });
    h.eq('and opens for it when the lock lapses', g4.status, 200);
    t += 60_000;
    const r2 = await fakeAttempt(gate, { code: CODE, ip: '10.4.4.4' });
    h.eq('the next window is quiet again', r2.status, 200);
  }

  // ---- P1-12 over HTTP: the challenge endpoint floods no more ------------------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const { address } = makeWallet();
      const ask = () => fetch(base + '/api/auth/challenge', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'phantom', address }),
      });
      let last = null;
      for (let i = 0; i < 60; i++) { last = await ask(); await last.text(); }
      h.eq('sixty challenges inside the window answer', last.status, 200);
      const over = await ask();
      h.eq('the sixty-first is refused', over.status, 429);
      const body = await over.json();
      h.eq('as RATE_LIMITED', body.error && body.error.code, 'RATE_LIMITED');
      h.check('with a retry-after header', Number(over.headers.get('retry-after')) >= 1);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
