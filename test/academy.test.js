'use strict';
/**
 * P0-3 stage 4 — the Academy module (lib/academy.js). RemBo
 * diagnoses from the player's own finalized grade, StIM's
 * five walkthroughs are assigned by the failed inputs, and
 * the practice re-grade is a pure rehearsal: it can never
 * alter the real grade, the ledger, or the account.
 */
const { createHarness } = require('./harness');
const { makeWorld, makeWallet, signIn, calmCoin } = require('./util');
const { createAcademy, WALKTHROUGHS } = require('../lib/academy');

const HOUR = 60 * 60 * 1000;

/** Ten planned round trips banking small wins — a pass-shaped book. */
async function disciplinedBook(world, addr) {
  for (let i = 0; i < 11; i++) {
    const id = `coin${i}`;
    calmCoin(world, id);
    await world.desk.openTrade(addr, { coinId: id, sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    world.advance(HOUR);
    world.market.setPrice(id, 115);
    const pos = world.store.accountFor(addr).positions.find((p) => p.coinId === id);
    await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    world.advance(HOUR);
  }
}

async function run() {
  const h = createHarness('academy');
  h.eq('five walkthroughs, one per grade input', Object.keys(WALKTHROUGHS).length, 5);
  h.check('every walkthrough carries lesson, steps, and drill',
    [1, 2, 3, 4, 5].every((i) => WALKTHROUGHS[i].lesson.length >= 2 && WALKTHROUGHS[i].steps.length >= 3 && WALKTHROUGHS[i].drill.length > 10));

  const world = makeWorld();
  const addr = signIn(world, makeWallet());
  const academy = createAcademy({ store: world.store, now: world.now });

  // Before any grade: honest emptiness, the whole curriculum listed.
  let plan = academy.plan(addr);
  h.eq('no grade yet — the diagnosis says so', plan.diagnosis.graded, false);
  h.eq('all five walkthroughs ride as the curriculum', plan.walkthroughs.length, 5);
  h.eq('nothing is assigned before a verdict exists', plan.walkthroughs.filter((w) => w.assigned).length, 0);
  h.eq('a live attempt gets a practice read', plan.practice !== null, true);
  h.eq('the practice read counts for nothing, on its face', plan.practice.counts, false);

  // Practice purity: hammer the practice read mid-attempt;
  // the account must be byte-identical afterwards.
  await disciplinedBook(world, addr);
  const before = JSON.stringify(world.store.getAccount(addr));
  for (let i = 0; i < 3; i++) academy.plan(addr);
  const after = JSON.stringify(world.store.getAccount(addr));
  h.eq('practice reads never write (account unchanged)', after, before);
  h.eq('no grade exists before finalize, however often practice runs', world.store.getAccount(addr).grade, null);
  h.eq('the ledger stays empty until finalize', world.store.getAccount(addr).attempts.length, 0);

  // Finalize for real; the diagnosis now reads the verdict's evidence.
  const grade = await world.internship.finalize(addr);
  plan = academy.plan(addr);
  h.eq('after finalize the diagnosis is graded', plan.diagnosis.graded, true);
  h.eq('the diagnosis carries the real total', plan.diagnosis.total, grade.total);
  h.eq('every input rides with a score', plan.diagnosis.inputs.filter((i) => typeof i.score === 'number').length, 5);
  h.eq('assigned walkthroughs match the inputs that lost points',
    plan.walkthroughs.filter((w) => w.assigned).length,
    plan.diagnosis.inputs.filter((i) => i.lost > 0).length);
  h.eq('after finalize there is no live attempt to rehearse', plan.practice, null);
  h.eq('the plan names the open P0-1 ruling as a config point, not a decision', plan.academyStepMode, 'after-third-fail');

  // A routed (failed) player is enrolled; the module says where they stand.
  const world2 = makeWorld();
  const addr2 = signIn(world2, makeWallet());
  const academy2 = createAcademy({ store: world2.store, now: world2.now });
  await world2.internship.finalize(addr2); // empty attempt: bars unmet, a fail
  const plan2 = academy2.plan(addr2);
  h.eq('a failed player is enrolled in TA', plan2.enrolled, true);
  h.eq('unmet bars get their own honest note', typeof plan2.barsNote, 'string');

  return h.done();
}

module.exports = { run };
if (require.main === module) run().then(({ failed }) => process.exit(failed ? 1 : 0));
