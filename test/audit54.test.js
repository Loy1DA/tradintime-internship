'use strict';
/**
 * Audit54 — the re-audit of the Audit53 fix batch (HEAD 115a6eb).
 *
 * Grok's verdict was NOT READY again, with a new P0: the bars
 * never read the finalize mark, so holding a huge loser beat
 * closing it honestly. Around it: dry-run attempts shared
 * Cycle 1's bare index (and its state file), the client-IP
 * rule rested on an unmeasured proxy assumption, rugged
 * coins vanished from the feeds instead of reporting zero
 * (so they marked at their last price forever), one tick of
 * zero could zero a position, nine special-use ranges still
 * passed the SSRF classifier, and a pile of housekeeping —
 * cancelled orders growing state without bound, negative
 * trailing stops flipped silently, object-typed inputs
 * crashing requests, and the re-sit wiping held positions
 * without a record. Every repro below is Grok's, pinned as
 * behavior. Eric's open rulings (P0-6, P1-10/P0-2, P0-1) are
 * NOT in this file — they are his to settle, not the batch's.
 */
const { EventEmitter } = require('events');
const { createHarness } = require('./harness');
const { makeWallet, makeWorld, calmCoin, signIn, waveSpark } = require('./util');
const { createAccessGate, pressureDelayMs } = require('../lib/access');
const { createLockout, createWindowLimiter } = require('../lib/ratelimit');
const { clientIpFor } = require('../lib/clientip');
const { createSeasonGate, CYCLE_1_OPENS_AT } = require('../lib/season');
const { createStore } = require('../lib/store');
const { createDesk } = require('../lib/desk');
const { createInternship } = require('../lib/internship');
const { createFixtureProvider, createChainedProvider } = require('../lib/marketdata');
const { resolveDataFile, isDryRunClock } = require('../server');
const { ipIsPublic, createAlertEngine } = require('../lib/alerts');
const { createPlanEngine, MAX_TERMINAL_PER_ACCOUNT } = require('../lib/orders');

const HOUR = 60 * 60 * 1000;

/**
 * Grok's P0 book: eleven winners banking exactly +$300, then
 * the $8,000 buy. Winners are disciplined rounds (plan stated,
 * exit inside it) at varied exits — 9 × +$30, 1 × +$20,
 * 1 × +$10 — so the habit grade is a clean 100 and ONLY the
 * bars can speak. The loser's coin carries a flat spark: no
 * 7-day range, so no range finding can fire on its mark —
 * the purest form of the repro, a loss the old bars simply
 * never saw.
 */
async function grokBook(world, addr, loserPlan) {
  const exits = [115, 115, 115, 115, 115, 115, 115, 115, 115, 110, 105];
  for (let i = 0; i < exits.length; i++) {
    const id = `win${i}`;
    calmCoin(world, id);
    await world.desk.openTrade(addr, { coinId: id, sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    world.advance(HOUR);
    world.market.setPrice(id, exits[i]);
    const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === id);
    await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    world.advance(HOUR);
  }
  world.market.setCoin('bag', { price: 100, change24h: 1, spark: Array.from({ length: 168 }, () => 100) });
  await world.desk.openTrade(addr, { coinId: 'bag', sizeUsd: 8_000, ...(loserPlan || {}) });
  world.advance(HOUR);
  world.market.setPrice('bag', 5); // −95%
}

function gateAttempt(gate, { code, headers = {}, socket = '203.0.113.7' }) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = headers;
  req.socket = { remoteAddress: socket, encrypted: false };
  const res = {
    status: null, headers: null, body: null,
    writeHead(status, hdrs) { this.status = status; this.headers = hdrs; },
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
  const h = createHarness('audit54');

  // ---- NEW P0: a held loser is judged at its mark — the hold fails like the close --------
  {
    // Held through finalize, no plan (Grok: PASSES 100/100 before the fix).
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    await grokBook(world, addr, null);
    await world.desk.observeOwnPositions(addr); // the desk sees the −95%
    const grade = await world.internship.finalize(addr);
    h.eq('the habit grade is untouched: a clean 100', grade.total, 100);
    h.eq('the habit gate passes', grade.habitPass, true);
    h.eq('the position was marked at finalize', grade.virtualCloses, 1);
    h.eq('the realized bar reads banked +300 and marked −7,600', grade.bars.realized.actual, -7_300);
    h.eq('of which +300 was banked', grade.bars.realized.closedActual, 300);
    h.eq('and −7,600 is the mark', grade.bars.realized.markedActual, -7_600);
    h.eq('the realized bar fails', grade.bars.realized.met, false);
    h.eq('so the HOLD fails — the Audit53 verdict inverted', grade.passed, false);
    h.eq('routing: TrAdAhOLiCs AnOnNoMuS', grade.route, 'TrAdAhOLiCs AnOnNoMuS');
    h.check('the reasons name the realized shortfall', grade.reasons.some((r) => /realized P&L \$-7300/.test(r)));

    // Closed honestly: the same book, the same verdict (Grok: FAILS on −$7,300).
    const world2 = makeWorld();
    const addr2 = signIn(world2, makeWallet());
    await grokBook(world2, addr2, null);
    const pos = world2.store.accountFor(addr2).positions.find((p) => p.coinId === 'bag');
    const rec = await world2.desk.closeTrade(addr2, { positionId: pos.id, sellPct: 100 });
    h.eq('the honest close realizes the −$7,600', rec.pnl, -7_600);
    const grade2 = await world2.internship.finalize(addr2);
    h.eq('the closed book reads the same −$7,300', grade2.bars.realized.actual, -7_300);
    h.eq('hold and close land on the same bar number', grade2.bars.realized.actual, grade.bars.realized.actual);
    h.eq('and the close fails too', grade2.passed, false);

    // With a 10% stop the player ignored (Grok: the hold passes at 97 before the fix).
    const world3 = makeWorld();
    const addr3 = signIn(world3, makeWallet());
    await grokBook(world3, addr3, { targetPct: 0.2, stopPct: 0.10 });
    await world3.desk.observeOwnPositions(addr3);
    const grade3 = await world3.internship.finalize(addr3);
    h.eq('the stopped hold grades 97 — the plan-ignored mark lands', grade3.total, 97);
    h.eq('its bar reads the same −$7,300', grade3.bars.realized.actual, -7_300);
    h.eq('so the stopped hold fails too, on the bar', grade3.passed, false);
  }

  // ---- dry-run isolation: attempts are namespaced by the clock that wrote them -----------
  {
    const t0 = Date.UTC(2026, 11, 20, 5, 0, 0); // Dec 20, 2026, 00:00 EST
    const now = () => t0;
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    const desk = createDesk({ store, market, now });
    const addr = makeWallet().address;
    store.accountFor(addr);

    // The dry run: a 1-day clock. Three fails in ITS cycle 0.
    const drySeason = createSeasonGate({ now, opensAt: t0, operators: new Set(), cycleDays: 1 });
    const dry = createInternship({ store, desk, now, season: drySeason });
    for (let i = 0; i < 3; i++) {
      await dry.finalize(addr);
      if (i < 2) dry.reenroll(addr);
    }
    const acct = store.accountFor(addr);
    h.eq('the dry run wrote three ledger entries', acct.attempts.length, 3);
    h.eq('all in its cycle 0', acct.attempts.every((a) => a.cycle === 0), true);
    h.eq('all stamped with the dry clock\'s run key', acct.attempts.every((a) => a.run === drySeason.runKey()), true);
    await h.throws('under its OWN clock the lock is real', () => dry.reenroll(addr), 'TA_LOCKED');

    // The real season: a 28-day clock over the same store. Its
    // cycle 0 is a different cycle that happens to share an index.
    const realSeason = createSeasonGate({ now, opensAt: t0, operators: new Set(), cycleDays: 28 });
    const real = createInternship({ store, desk, now, season: realSeason });
    h.eq('the real clock counts none of the dry run\'s attempts', real.attemptsInCycle(acct, 0), 0);
    const reopened = real.reenroll(addr);
    h.eq('so the re-sit is NOT locked by the dry run', reopened.attempt, 4);
    await real.finalize(addr);
    h.eq('and the real clock counts its own', real.attemptsInCycle(store.accountFor(addr), 0), 1);

    // Legacy entries (no run key — written before Audit54)
    // belong to the canon clock: they count for it, and for
    // no compressed clock asking after the same index.
    const store2 = createStore({ file: null, now: () => CYCLE_1_OPENS_AT });
    const desk2 = createDesk({ store: store2, market, now: () => CYCLE_1_OPENS_AT });
    const addr2 = makeWallet().address;
    const acct2 = store2.accountFor(addr2);
    acct2.status = 'ta';
    acct2.attempt = 3;
    acct2.attempts = [1, 2, 3].map((n) => ({
      attempt: n, cycle: 0, gradedAt: new Date(CYCLE_1_OPENS_AT).toISOString(),
      passed: false, total: 40, route: 'TrAdAhOLiCs AnOnNoMuS',
    }));
    const canon = createInternship({
      store: store2, desk: desk2, now: () => CYCLE_1_OPENS_AT,
      season: createSeasonGate({ now: () => CYCLE_1_OPENS_AT, opensAt: CYCLE_1_OPENS_AT, operators: new Set() }),
    });
    await h.throws('legacy entries still lock the canon run at three', () => canon.reenroll(addr2), 'TA_LOCKED');
    const dry2 = createInternship({
      store: store2, desk: desk2, now: () => CYCLE_1_OPENS_AT,
      season: createSeasonGate({ now: () => CYCLE_1_OPENS_AT, opensAt: CYCLE_1_OPENS_AT, operators: new Set(), cycleDays: 1 }),
    });
    h.eq('but a dry clock counts none of them', dry2.attemptsInCycle(acct2, 0), 0);
  }

  // ---- dry-run isolation: the compressed clock runs on its own state file -----------------
  {
    const saved = {
      SEASON_CYCLE_DAYS: process.env.SEASON_CYCLE_DAYS,
      INTERNSHIP_DATA_FILE: process.env.INTERNSHIP_DATA_FILE,
      INTERNSHIP_DRY_RUN_DATA_FILE: process.env.INTERNSHIP_DRY_RUN_DATA_FILE,
    };
    try {
      process.env.INTERNSHIP_DATA_FILE = '/tmp/prod/state.json';
      delete process.env.SEASON_CYCLE_DAYS;
      delete process.env.INTERNSHIP_DRY_RUN_DATA_FILE;
      h.eq('canon clock: the production file', resolveDataFile(), '/tmp/prod/state.json');
      h.eq('canon clock: not a dry run', isDryRunClock(), false);
      process.env.SEASON_CYCLE_DAYS = '28';
      h.eq('an explicit 28 is still the canon clock', resolveDataFile(), '/tmp/prod/state.json');
      process.env.SEASON_CYCLE_DAYS = 'soon';
      h.eq('garbage resolves to canon, not to a dry run', resolveDataFile(), '/tmp/prod/state.json');
      process.env.SEASON_CYCLE_DAYS = '1';
      h.eq('dry clock: its own file beside production\'s', resolveDataFile(), '/tmp/prod/state.json.dryrun.json');
      h.eq('dry clock: isDryRunClock', isDryRunClock(), true);
      process.env.INTERNSHIP_DRY_RUN_DATA_FILE = '/tmp/dry/run.json';
      h.eq('dry clock: an explicit dry file wins', resolveDataFile(), '/tmp/dry/run.json');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  }

  // ---- client identity: CF-Connecting-IP first, the chain second, the socket last --------
  {
    const req = (headers, socket) => ({ headers, socket: socket ? { remoteAddress: socket } : {} });
    h.eq('identity: CF-Connecting-IP wins over the whole chain',
      clientIpFor(req({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '9.9.9.9, 198.51.100.7' })), '203.0.113.9');
    h.eq('identity: a CF value that is not an IP falls through to the chain',
      clientIpFor(req({ 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': '9.9.9.9, 198.51.100.7' })), '198.51.100.7');
    h.eq('identity: no CF header keeps the batch-2 chain rule',
      clientIpFor(req({ 'x-forwarded-for': '9.9.9.9, 198.51.100.7' })), '198.51.100.7');
    h.eq('identity: a v4-mapped CF address normalizes',
      clientIpFor(req({ 'cf-connecting-ip': '::ffff:203.0.113.9' })), '203.0.113.9');
    h.eq('identity: a v6 CF address stands as itself',
      clientIpFor(req({ 'cf-connecting-ip': '2606:4700:4700::1111', 'x-forwarded-for': '198.51.100.7' })), '2606:4700:4700::1111');
    h.eq('identity: nothing at all still ends at the socket',
      clientIpFor(req({}, '203.0.113.9')), '203.0.113.9');
  }

  // ---- global pressure: wrong codes get slower, the right code never waits ----------------
  {
    h.eq('delay: at the budget, none', pressureDelayMs(1000), 0);
    h.eq('delay: below the budget, none', pressureDelayMs(12), 0);
    h.eq('delay: the first failure past it costs 250 ms', pressureDelayMs(1001), 250);
    h.eq('delay: a hundred past it still costs 250 ms', pressureDelayMs(1100), 250);
    h.eq('delay: the next hundred costs 500 ms', pressureDelayMs(1101), 500);
    h.eq('delay: Grok\'s 3,000-guess flood runs at 5 s a guess', pressureDelayMs(3000), 5_000);
    h.eq('delay: and never more than the cap', pressureDelayMs(999_999), 5_000);

    let t = 30_000_000;
    const now = () => t;
    const waits = [];
    const gate = createAccessGate({
      code: 'open-sesame', now,
      lockout: createLockout({ now, threshold: 100, baseMs: 1_000 }),
      globalBudget: createWindowLimiter({ now, limit: 3, windowMs: 60_000 }),
      delay: async (ms) => { waits.push(ms); },
    });
    for (let i = 1; i <= 3; i++) {
      const r = await gateAttempt(gate, { code: 'nope', headers: { 'x-forwarded-for': `10.0.0.${i}` } });
      h.eq(`within budget: guess ${i} is an undelayed 401`, r.status, 401);
    }
    h.eq('no delay was recorded inside the budget', waits.length, 0);
    const slow = await gateAttempt(gate, { code: 'nope', headers: { 'x-forwarded-for': '10.0.0.4' } });
    h.eq('past the budget: the wrong code is still a 401…', slow.status, 401);
    h.eq('…but it waited the first pressure step', waits.join(','), '250');
    const right = await gateAttempt(gate, { code: 'open-sesame', headers: { 'x-forwarded-for': '10.0.0.5' } });
    h.eq('the right code from a fresh identity opens, pressure or not', right.status, 200);
    h.eq('and it never waited', waits.length, 1);
  }

  // ---- the re-sit wipe leaves a record (and the benign race semantics stand) ---------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'left');
    await world.desk.openTrade(addr, { coinId: 'left', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    world.market.setPrice('left', 80);
    await world.desk.observeOwnPositions(addr);
    const grade = await world.internship.finalize(addr);
    h.eq('the attempt failed as expected', grade.passed, false);
    const acct = world.internship.reenroll(addr);
    h.eq('the re-sit still starts the fresh attempt', acct.attempt, 2);
    h.eq('the positions are still cleared', acct.positions.length, 0);
    h.eq('but the wipe is on record now', acct.resets.length, 1);
    h.eq('the record names the attempt it came from', acct.resets[0].fromAttempt, 1);
    h.eq('and the position that was held', acct.resets[0].positions[0].coinId, 'left');
    h.eq('at its entry', acct.resets[0].positions[0].entryPrice, 100);
    h.eq('and its last mark', acct.resets[0].positions[0].lastPrice, 80);

    const world2 = makeWorld();
    const addr2 = signIn(world2, makeWallet());
    await world2.internship.finalize(addr2); // empty attempt, nothing held
    const acct2 = world2.internship.reenroll(addr2);
    h.eq('a re-sit holding nothing records nothing', acct2.resets.length, 0);
  }

  // ---- dead-market v2 (N4 + NEW-7): sustained absence kills; one tick of zero does not ----
  {
    const MIN = 60_000;
    let t = Date.UTC(2026, 11, 20, 5, 0, 0);
    const now = () => t;
    const row = (id, price, source) => ({
      id, symbol: id, name: id, current_price: price,
      price_change_percentage_24h: 0, market_cap_rank: null,
      sparkline_in_7d: { price: [price, price] }, source,
    });
    const mockLane = (name, book) => ({
      name,
      async list() { return [...book.values()].filter(Boolean); },
      async rowFor(id) { return book.get(id) || null; },
      async priceMany(ctxs) {
        const m = new Map();
        for (const c of ctxs) {
          const r = book.get(c.id);
          if (r && r.current_price > 0) m.set(c.id, { price: r.current_price, change24h: 0 });
        }
        return m;
      },
      health: () => ({ on: true, ok: true, lastOkAt: null, lastError: null }),
    });

    // N4: the lanes DROP a rugged coin instead of reporting zero.
    // Death is declared only on sustained absence — repeated
    // all-lane silence spanning minutes, never on one quiet check.
    // Every book also carries an anchor coin that never moves:
    // a universe that comes back EMPTY reads as a total outage
    // (the chain serves its last payload, by design) — a rug is
    // one row vanishing from a universe that otherwise lives.
    const bookA = new Map([['solana', row('solana', 50, 'lanea')], ['rug', row('rug', 100, 'lanea')]]);
    const chainA = createChainedProvider({ lanes: [mockLane('lanea', bookA)], now, cacheMs: 0 });
    const alive = await chainA.getCoin('rug');
    h.eq('absence: the coin prices while its lane carries it', alive && alive.current_price, 100);
    bookA.delete('rug'); // the rug — every lane drops the row, none reports zero
    let verdict = 'unset';
    for (let i = 0; i < 3; i++) { t += MIN; verdict = await chainA.getCoin('rug'); }
    h.eq('absence: three quick silences do not kill it (the span is too short)', verdict, null);
    t += 3 * MIN; // six minutes after the first silence: four checks, five-minute span
    verdict = await chainA.getCoin('rug');
    h.eq('absence: sustained silence returns the death certificate', verdict && verdict.current_price, 0);
    h.eq('absence: stamped as the chain\'s own dead-market call', verdict && verdict.source, 'dead-market');
    h.eq('absence: a coin the feed never priced is unknown, not dead', await chainA.getCoin('ghost'), null);

    // …and through the desk: the held position marks 0 and closes at 0.
    const bookB = new Map([['solana', row('solana', 50, 'laneb')], ['gone', row('gone', 100, 'laneb')]]);
    const chainB = createChainedProvider({ lanes: [mockLane('laneb', bookB)], now, cacheMs: 0 });
    const storeB = createStore({ file: null, now });
    const deskB = createDesk({ store: storeB, market: chainB, now });
    const addrB = makeWallet().address;
    storeB.accountFor(addrB);
    await deskB.openTrade(addrB, { coinId: 'gone', sizeUsd: 500, targetPct: 0.2, stopPct: 0.05 });
    bookB.delete('gone');
    for (const step of [1, 1, 1, 3]) {
      t += step * MIN;
      await chainB.getMarkets(); // the payload refresh live traffic performs every minute
      await deskB.observeOwnPositions(addrB);
    }
    const heldB = storeB.accountFor(addrB).positions.find((p) => p.coinId === 'gone');
    h.eq('absence: the held position is marked 0 once the silence is proven', heldB && heldB.lastPrice, 0);
    const recB = await deskB.closeTrade(addrB, { positionId: heldB.id, sellPct: 100 });
    h.eq('absence: and it closes at 0 — the whole size is the loss', recB.pnl, -500);

    // NEW-7: one tick of zero from one lane settles nothing — a
    // finalize landing in the gap grades the last real mark.
    const bookC = new Map([['solana', row('solana', 50, 'lanec')], ['tick', row('tick', 100, 'lanec')]]);
    const chainC = createChainedProvider({ lanes: [mockLane('lanec', bookC)], now, cacheMs: 0 });
    const storeC = createStore({ file: null, now });
    const deskC = createDesk({ store: storeC, market: chainC, now });
    const internshipC = createInternship({ store: storeC, desk: deskC, now });
    const addrC = makeWallet().address;
    storeC.accountFor(addrC);
    await deskC.openTrade(addrC, { coinId: 'tick', sizeUsd: 500, targetPct: 0.2, stopPct: 0.05 });
    await deskC.observeOwnPositions(addrC); // the desk's ordinary cadence sets the real mark
    const baselineC = storeC.accountFor(addrC).positions.find((p) => p.coinId === 'tick');
    h.eq('one-tick zero: the baseline mark is the real price', baselineC && baselineC.lastPrice, 100);
    bookC.set('tick', row('tick', 0, 'lanec')); // the single zero tick
    await chainC.getMarkets();
    await deskC.observeOwnPositions(addrC);
    const heldC = storeC.accountFor(addrC).positions.find((p) => p.coinId === 'tick');
    h.eq('one-tick zero: the mark does not move', heldC && heldC.lastPrice, 100);
    const gradeC = await internshipC.finalize(addrC);
    h.eq('one-tick zero: the finalize in the gap still counts a held position', gradeC.virtualCloses, 1);
    h.eq('one-tick zero: …judged at the last real mark, not the tick', gradeC.bars.realized.markedActual, 0);
    t += 61_000; // the same lane's zero persists across checks a minute apart
    await chainC.getMarkets();
    await deskC.observeOwnPositions(addrC);
    const heldC2 = storeC.accountFor(addrC).positions.find((p) => p.coinId === 'tick');
    h.eq('sustained zero: a lone lane\'s zero, persisted, is believed', heldC2 && heldC2.lastPrice, 0);

    // Cross-lane agreement: two lanes naming zero in ONE check
    // confirm it immediately — no sustain window needed.
    const bookD = new Map([['duo', row('duo', 0, 'laned1')]]);
    const bookE = new Map([['duo', row('duo', 0, 'laned2')]]);
    const chainD = createChainedProvider({ lanes: [mockLane('laned1', bookD), mockLane('laned2', bookE)], now, cacheMs: 0 });
    const duo = await chainD.getCoin('duo');
    h.eq('cross-lane zero: two lanes in one check confirm at once', duo && duo.current_price, 0);
  }

  // ---- SSRF completion (N9): the nine ranges the re-audit found still passing --------------
  {
    // Grok's nine, verbatim from the full Audit54 text, plus the
    // two ranges the corrected reading adds back (Teredo and the
    // documentation block — IANA special-use, blocked under the
    // full-registry completion regardless of the table misread).
    const refused = [
      '::7f00:1',          // ::/96 v4-compatible embedding of 127.0.0.1
      '::7f00:101',        // …and of 127.0.1.1
      '2002:0a00::1',      // 2002::/16 6to4 — embeds 10.0.0.0 in its second word
      '2002:0808:0808::1', // 6to4 embedding a public v4 is STILL refused: the prefix is translation, not routing
      'fec0::1',           // fec0::/10 site-local (deprecated)
      'feff::1',           // …the top of the same /10
      '::ffff:0:0',        // ::ffff:0:0/96 v4-translated embedding of 0.0.0.0
      '::ffff:0:a9fe:a9fe',// …of 169.254.169.254, the metadata address
      '2001:20::1',        // 2001:20::/28 ORCHIDv2 — a non-routed identifier prefix (RFC 7343)
      '2001:2::1',         // 2001:2::/48 benchmarking
      '3fff::1',           // 3fff::/20 documentation (RFC 9637)
      '3fff:0abc::1',      // …deeper inside the same /20
      '5f00::1',           // 5f00::/16 SRv6 SIDs
      '192.88.99.1',       // 192.88.99/24 — the terminated 6to4 relay anycast block
      '2001::1',           // 2001::/32 Teredo (union pin)
      '2001:db8::1',       // 2001:db8::/32 documentation (union pin)
      '100:0:0:1::1',      // 100:0:0:1::/64 dummy prefix — the registry pass also caught this one
    ];
    for (const ip of refused) h.eq(`N9 refused: ${ip}`, ipIsPublic(ip), false);
    // The registry's own globally-reachable exceptions inside
    // 2001::/23 stay public — completing the registry cuts both
    // ways, and over-blocking them would be its own falsehood.
    const allowed = [
      '2001:1::1', '2001:1::2', '2001:1::3', // the anycast /128s (PCP, TURN, DNS-SD)
      '2001:3::1',                           // AMT
      '2001:4:112::1',                       // AS112-v6
      '2001:30::1',                          // Drone DETs
      '::ffff:0:808:808',                    // v4-translated embedding of a PUBLIC v4 (8.8.8.8): judged by its contents
      '2001:4860:4860::8888', '2606:4700:4700::1111', '8.8.8.8',
    ];
    for (const ip of allowed) h.eq(`N9 still public: ${ip}`, ipIsPublic(ip), true);
  }

  // ---- housekeeping: terminal automation history is capped (Grok's 20,000 cancelled) -------
  {
    let t = 1_700_000_000_000;
    const now = () => t;
    const market = createFixtureProvider({ now });
    const store = createStore({ file: null, now });
    const desk = createDesk({ store, market, now });
    const engine = createPlanEngine({ store, desk, market, now });
    const addr = makeWallet().address;
    const acct = store.accountFor(addr);
    acct.status = 'intern';
    // The pile, shrunk to test size: 250 cancelled orders and
    // 150 finished schedules, each stamped in creation order.
    for (let i = 0; i < 250; i++) {
      acct.orders.push({ id: `ord_old${i}`, kind: 'limit', coinId: 'x', status: 'cancelled', createdAt: t + i, closedAt: t + i });
    }
    acct.orders.push({ id: 'ord_live', kind: 'limit', coinId: 'x', status: 'resting', createdAt: t });
    for (let i = 0; i < 150; i++) {
      acct.dcaSchedules.push({ id: `dca_old${i}`, coinId: 'x', status: 'completed', createdAt: t + i, closedAt: t + i });
    }
    engine.pruneTerminal(acct);
    const cancelled = acct.orders.filter((o) => o.status === 'cancelled');
    h.eq('prune: cancelled orders are capped at the terminal limit', cancelled.length, MAX_TERMINAL_PER_ACCOUNT);
    h.eq('prune: the NEWEST terminal entries survive', cancelled[0].id, 'ord_old150');
    h.eq('prune: a resting order is never pruned', acct.orders.some((o) => o.id === 'ord_live'), true);
    h.eq('prune: finished schedules are capped too', acct.dcaSchedules.length, MAX_TERMINAL_PER_ACCOUNT);
    h.eq('prune: …newest first there as well', acct.dcaSchedules[0].id, 'dca_old50');

    // The live paths prune as they go: a fresh cancel past the
    // cap drops the oldest terminal entry, not the new one.
    t += 100_000;
    const order = engine.createOrder(addr, { coinId: 'x', limitPrice: 1, sizeUsd: 10 });
    engine.cancelOrder(addr, order.id);
    const after = store.accountFor(addr).orders.filter((o) => o.status === 'cancelled');
    h.eq('prune: the count holds at the cap after a live cancel', after.length, MAX_TERMINAL_PER_ACCOUNT);
    h.eq('prune: the just-cancelled order is on record', after.some((o) => o.id === order.id), true);
    h.eq('prune: and the oldest terminal entry is what went', after.some((o) => o.id === 'ord_old150'), false);

    // The sweep prunes too (the path a trading-only book hits).
    const addr2 = makeWallet().address;
    const acct2 = store.accountFor(addr2);
    acct2.status = 'intern';
    for (let i = 0; i < 130; i++) {
      acct2.orders.push({ id: `ord_s${i}`, kind: 'limit', coinId: 'x', status: 'filled', createdAt: t + i, filledAt: t + i });
    }
    await engine.tick();
    h.eq('prune: a sweep caps a filled-order pile', store.accountFor(addr2).orders.length, MAX_TERMINAL_PER_ACCOUNT);
  }

  // ---- housekeeping: a negative trailing stop is refused, not flipped -----------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await h.throws('a negative trailing stop is refused in words', () =>
      world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100, trailingStopPct: -0.10 }), 'INVALID_TRADE');
    h.eq('and no position opened under it', world.store.accountFor(addr).positions.length, 0);
    const ok = await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 100, trailingStopPct: 0.10 });
    h.eq('a positive trailing stop still opens, stored positive', ok.plan.trailingStopPct, 0.10);
  }

  // ---- housekeeping: non-string inputs are client errors, never crashes --------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await h.throws('an object coinId on open is an INVALID_TRADE', () =>
      world.desk.openTrade(addr, { coinId: { id: 'calm' }, sizeUsd: 100 }), 'INVALID_TRADE');
    await h.throws('an array coinId on open is an INVALID_TRADE', () =>
      world.desk.openTrade(addr, { coinId: ['calm'], sizeUsd: 100 }), 'INVALID_TRADE');
    await h.throws('an object positionId on close is an INVALID_TRADE', () =>
      world.desk.closeTrade(addr, { positionId: { id: 'pos_x' } }), 'INVALID_TRADE');
    const preview = await world.desk.previewOpen(addr, { coinId: { id: 'calm' }, sizeUsd: 100 });
    h.eq('an object coinId on preview returns the empty result', preview.price, null);
    h.eq('…with no findings', preview.findings.length, 0);

    const alerts = createAlertEngine({ store: world.store, market: world.market, now: world.now });
    await h.throws('an object webhookUrl is a BAD_REQUEST', () =>
      alerts.setSettings(addr, { webhookUrl: { href: 'https://example.com/hook' } }), 'BAD_REQUEST');
    await h.throws('an object coinId on a price-move alert is a BAD_REQUEST', () =>
      alerts.createAlert(addr, { kind: 'price-move', coinId: { id: 'calm' }, pct: 5, windowMinutes: 60 }), 'BAD_REQUEST');
    await h.throws('an object coinId on a price-cross alert is a BAD_REQUEST', () =>
      alerts.createAlert(addr, { kind: 'price-cross', coinId: ['calm'], targetPrice: 5, direction: 'above' }), 'BAD_REQUEST');
    const rule = alerts.createAlert(addr, { kind: 'price-move', coinId: 'calm', pct: 5, windowMinutes: 60 });
    h.eq('a string coinId still creates the alert', rule.coinId, 'calm');
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
