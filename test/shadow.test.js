'use strict';
/**
 * P0-3 stage 5 — the other you (lib/shadow.js). The shadow
 * record is the player's own findings read the other way:
 * where the undisciplined self got the wheel and what it
 * cost. Nothing simulated, nothing invented; player-facing
 * language is only ever "the other you".
 */
const fs = require('fs');
const path = require('path');
const { createHarness } = require('./harness');
const { makeWorld, makeWallet, signIn, calmCoin } = require('./util');
const { createShadow } = require('../lib/shadow');

const HOUR = 60 * 60 * 1000;

async function run() {
  const h = createHarness('shadow');
  const shadow = createShadow();

  // A clean book: the shadow record says so, and invents nothing.
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'clean');
    await world.desk.openTrade(addr, { coinId: 'clean', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    world.advance(HOUR);
    world.market.setPrice('clean', 115);
    const pos = world.store.accountFor(addr).positions[0];
    await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    const rec = shadow.read(world.store.getAccount(addr));
    h.eq('a clean record costs nothing', rec.totalCost, 0);
    h.check('the clean line says the other you never got the wheel', /never got the wheel/.test(rec.line));
    h.eq('no worst moment is manufactured', rec.worstMoment, null);
    // The notebook carries the shadow record with it.
    const nb = world.internship.notebook(addr);
    h.check('the notebook carries the shadow record', Boolean(nb.shadow) && nb.shadow.phase === 'live');
  }

  // A sloppy book: no plan, oversized, sold in a dip — findings land,
  // and the shadow record prices them.
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'wild');
    await world.desk.openTrade(addr, { coinId: 'wild', sizeUsd: 8_000 }); // no plan, 80% of the book
    world.advance(HOUR);
    world.market.setPrice('wild', 92);
    const pos = world.store.accountFor(addr).positions[0];
    await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    const rec = shadow.read(world.store.getAccount(addr));
    h.check('the sloppy record costs points', rec.totalCost > 0);
    h.check('the shadow touched the trade', rec.tradesTouched >= 1);
    h.check('a costliest moment is named from the evidence', Boolean(rec.worstMoment && rec.worstMoment.text));
    h.check('the costs are itemized by input', Object.values(rec.costByInput).some((c) => c.points > 0));
    h.check('the summary line speaks of the other you', /other you/.test(rec.line));

    // After finalize, the record reads the graded window instead.
    // (This first book never reaches the graded sample — one open —
    // so the graded read is proven on a fuller, still sloppy book.)
    const world3 = makeWorld();
    const addr3 = signIn(world3, makeWallet());
    for (let i = 0; i < 11; i++) {
      const id = `reck${i}`;
      calmCoin(world3, id);
      await world3.desk.openTrade(addr3, { coinId: id, sizeUsd: 500 }); // no plan, every time
      world3.advance(HOUR);
      world3.market.setPrice(id, 92);
      const p3 = world3.store.accountFor(addr3).positions.find((p) => p.coinId === id);
      await world3.desk.closeTrade(addr3, { positionId: p3.id, sellPct: 100 });
      world3.advance(HOUR);
    }
    await world3.internship.finalize(addr3);
    const grec = shadow.read(world3.store.getAccount(addr3));
    h.eq('a finalized account reads the graded shadow record', grec.phase, 'graded');
    h.check('the graded shadow record prices the window\u2019s findings', grec.totalCost > 0);
  }

  // The language law, enforced over the shadow track's own
  // surfaces: the track's player-facing words are only "the
  // other you" — the sealed vocabulary (built here by parts,
  // so this test never writes it either) appears nowhere in
  // the track's module, its notebook wiring, or its client
  // block. (The word for a price-feed network elsewhere in
  // the codebase is a different word in a different world.)
  {
    const banned = ['Mirror' + '-Soul', 'Mirror' + 'Soul', 'mirror' + '-soul', 'cur' + 'se'];
    const files = [
      path.join(__dirname, '..', 'lib', 'shadow.js'),
      path.join(__dirname, '..', 'lib', 'internship.js'),
      path.join(__dirname, '..', 'lib', 'academy.js'),
    ];
    const offenders = [];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      for (const b of banned) if (text.includes(b)) offenders.push(`${path.basename(f)}: ${b}`);
    }
    h.eq('no sealed vocabulary in the shadow track', offenders.join('; '), '');
    h.check('the track\u2019s module speaks only of the other you', /the other you/.test(fs.readFileSync(files[0], 'utf8')));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run().then(({ failed }) => process.exit(failed ? 1 : 0));
