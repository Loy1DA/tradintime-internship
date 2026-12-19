'use strict';
/**
 * TrAdAhOLiCs AnOnNoMuS — the Academy module, Phase 1
 * (P0-3, stage 4 — 2026-12-18). Home: the TA submenu in
 * MoMs BaCemINt, where the module has always lived.
 *
 * The division of labor is the design (Eric, 2026-12-13):
 * RemBo DIAGNOSES — the failed end grade's own evidence,
 * input by input, finding by finding. UnCoL StIM TEACHES —
 * one scripted walkthrough per grade input, personal to
 * the player's failed inputs and Mirror habits: the lesson
 * a player is assigned is the one their own record wrote.
 * The RE-SIT proves it — the next attempt, judged exactly
 * the same way.
 *
 * The practice read is the module's workbench: the same
 * grade engine run over the player's CURRENT attempt as a
 * rehearsal. It is a pure read of a pure function — it
 * writes nothing, stamps nothing, and can never alter the
 * real grade, which exists only when finalize reveals it.
 * The module says so on its face, every time.
 *
 * The Academy step's PLACE in the flow is Eric's open
 * ruling P0-1 (lib/rulings.js): today the walkthroughs are
 * assigned on a fail and the re-sit follows the standing
 * allowance; whether a completed step must gate the re-sit
 * is the named config point, not this module's call.
 */
const { computeGrade } = require('./engine/grade');
const { INPUT_NAMES, INPUT_MAX } = require('./engine/scoring');
const { RULINGS } = require('./rulings');

/**
 * The five walkthroughs — one per end-grade input. StIM's
 * voice: plain, unhurried, talking about the player's own
 * record, never about a coin. Each carries the same shape:
 * what the habit is, the steps of the lesson, and the drill
 * the re-sit will judge.
 */
const WALKTHROUGHS = {
  1: {
    input: 1, name: INPUT_NAMES[1], title: 'Size like you wrote it down',
    lesson: [
      'A plan you size after you enter is not a plan — it is a story you tell the exit. In the circle we start smaller than that: the size is part of the plan, written before the trade, in dollars and in percent of the book.',
      'StIM\u2019s rule in here is the desk\u2019s own: a single trade should never be able to take more than 1–2% of the book with it. If a position can hurt you worse than that, it is not a trade — it is a verdict you scheduled.',
    ],
    steps: [
      'Take your three largest opens from the graded attempt. For each, write the size you chose and the size the 1–2% rule would have chosen.',
      'Where they differ, write the sentence you were telling yourself at entry. That sentence is the lesson; the numbers are just its evidence.',
      'Set the plan on the next attempt BEFORE the open: size, target, stop — all three, or the trade does not happen.',
    ],
    drill: 'On the re-sit, every open carries a plan whose size sits inside the 1–2% band. RemBo reads the plan you froze, not the one you remember.',
  },
  2: {
    input: 2, name: INPUT_NAMES[2], title: 'The green candle is not an invitation',
    lesson: [
      'FOMO entries are the ones you made because something was already running — the move looked like it was leaving without you. Notice what the record shows: you were not early to those trades. You were late, at size, with no plan.',
      'A missed move costs you nothing. A chased move costs you the spread, the top, and usually the stop. The market makes new chances every day; it does not refund chases.',
    ],
    steps: [
      'Find your fastest entries — the opens that followed a sharp run-up in the same coin. Read what you paid versus where the move started.',
      'Write the trigger in one sentence: what did you see, and what did you think would happen next?',
      'Adopt the circle\u2019s pause: a coin you did not plan for needs a new plan, written after it cools — never an entry while it is still running.',
    ],
    drill: 'On the re-sit, no open lands inside the first minutes of a run you did not plan for. If the plan is not written, the trade is not taken.',
  },
  3: {
    input: 3, name: INPUT_NAMES[3], title: 'An exit is a decision, not a flinch',
    lesson: [
      'Panic exits sell the plan at the worst moment of the trade — the dip the plan already priced in. Your stop was written for exactly that weather; the flinch ignored it and sold lower than the stop would have.',
      'This is not about holding losers. It is about WHO decides the exit: the plan you wrote calm, or the feeling you had at the bottom. Only one of them has ever been right on purpose.',
    ],
    steps: [
      'Take your panic exits and mark where the price went in the day after you sold. Count how many recovered past your exit.',
      'For each, write what the plan\u2019s stop would have done instead — the exit it chose, at its price.',
      'On the next attempt the stop is the exit. If you want out early, that is a new plan, written before entry — not a feeling honored mid-trade.',
    ],
    drill: 'On the re-sit, exits happen at the plan\u2019s stop or target. A close far from both, mid-swing, is the finding RemBo writes first.',
  },
  4: {
    input: 4, name: INPUT_NAMES[4], title: 'The trade after the loss is the tell',
    lesson: [
      'Revenge trading is the open that follows a close by minutes — bigger, faster, planless — because the book owes you and you went to collect. The book does not owe you. The record shows what collecting cost.',
      'Every trader in this circle has a version of the same hour. The ones who stay traders are the ones who built a wall between a loss and the next decision.',
    ],
    steps: [
      'Lay your closes and the opens that followed them side by side. Measure the gaps. The short ones are the lesson.',
      'Write what the loss trade and the revenge trade had in common — usually nothing but the clock and your temper.',
      'Adopt the cooling rule: after any close at a loss, the next open waits — a set time, every time, no exceptions for "obvious" setups.',
    ],
    drill: 'On the re-sit, no open follows a losing close inside the cooling window. RemBo times them to the minute; so does the circle.',
  },
  5: {
    input: 5, name: INPUT_NAMES[5], title: 'Take the win you planned',
    lesson: [
      'Profit-taking fails two ways: the win ridden back down past the target because it might keep going, and the win snatched early because a green number felt fragile. Both are the same habit — the plan said one thing, the feeling did another.',
      'A target is a promise you made when you were calm. Keeping promises to yourself is the whole curriculum here; the money is a side effect.',
    ],
    steps: [
      'Take your winning trades and mark the target you set against the exit you took. Note which side of the target the exits cluster on.',
      'For the ones you rode down, write the sentence at the top: what were you waiting for, exactly?',
      'On the next attempt the target closes the trade. Want more of the move? That is a new trade, with a new plan — entered on purpose, not drifted into.',
    ],
    drill: 'On the re-sit, closes land on the plan: at the target, at the stop, or under a new written plan. Drift is the finding.',
  },
};

function createAcademy({ store, now = () => Date.now() }) {
  if (!store) throw new Error('createAcademy: a store is required');

  /**
   * RemBo's diagnosis for one player: what their last
   * finalized grade says, input by input — the score, the
   * points lost, and the findings that cost them, quoted
   * from the grade's own evidence. No grade yet: the
   * diagnosis says so, and the live notebook's lean stands
   * in (points at risk, named as at-risk, never as lost).
   */
  function diagnose(account) {
    const grade = account.grade || null;
    if (!grade || !grade.bestWindow) {
      return {
        graded: false,
        note: 'No finalized grade yet — the diagnosis is written from the end grade, and yours has not been revealed. The walkthroughs below are the whole curriculum; the assigned ones are personal once RemBo has a verdict to read.',
        inputs: [1, 2, 3, 4, 5].map((i) => ({ input: i, name: INPUT_NAMES[i], score: null, lost: null, findings: [], assigned: false })),
        bars: grade ? grade.bars : null,
      };
    }
    const win = grade.windows[grade.bestWindow.index];
    const inputs = [1, 2, 3, 4, 5].map((i) => {
      const cell = win.inputs[i];
      return {
        input: i,
        name: cell.name,
        score: cell.score,
        lost: Math.round((INPUT_MAX - cell.score) * 10) / 10,
        findings: (cell.findings || []).map((f) => ({ text: f.text, points: f.points })),
        assigned: cell.score < INPUT_MAX,
      };
    });
    return {
      graded: true,
      passed: grade.passed,
      total: grade.total,
      gradedAt: grade.gradedAt,
      note: grade.passed
        ? 'A pass — the diagnosis still reads the points you lost, because the next band up is graded by the same five inputs.'
        : 'RemBo\u2019s diagnosis, from your own record. StIM teaches the assigned walkthroughs; the re-sit proves them.',
      inputs,
      bars: grade.bars,
    };
  }

  /**
   * The player's Academy plan: the diagnosis, the assigned
   * walkthroughs in full (the unassigned ones ride as the
   * standing curriculum), the bars note, and the practice
   * read when an attempt is live. Pure read — see the header.
   */
  function plan(address) {
    const account = store.getAccount(address);
    if (!account) {
      return { enrolled: false, note: 'No account yet — the Academy opens with your first finalized grade.' };
    }
    const diagnosis = diagnose(account);
    const walkthroughs = [1, 2, 3, 4, 5].map((i) => ({
      ...WALKTHROUGHS[i],
      assigned: diagnosis.inputs[i - 1].assigned,
    }));
    return {
      enrolled: account.status === 'ta',
      status: account.status,
      academyStepMode: RULINGS.academyStepMode,
      diagnosis,
      walkthroughs,
      barsNote: diagnosis.bars && !diagnosis.bars.met
        ? 'The mechanical bars are the desk\u2019s floor, not a habit — no walkthrough fixes a bar. Volume of real trades (10+ opens of $10 or more, 5 closes, +$100 realized) is what meets them, and the re-sit is where they are met.'
        : null,
      practice: practice(account),
      resit: 'The re-sit is judged exactly the same way as the attempt that seated you here — same five inputs, same bars, same pass line.',
    };
  }

  /**
   * The practice re-grade: the real engine over the current
   * attempt, labeled as rehearsal. Pure — computeGrade
   * writes nothing, and this function persists nothing.
   * Null when no attempt is live to rehearse.
   */
  function practice(account) {
    if (!account || account.status !== 'intern') return null;
    const g = computeGrade(account);
    return {
      counts: false,
      note: 'Practice read — RemBo rehearsing your current attempt with the real engine. It is not your grade, it is written nowhere, and it changes nothing: the grade exists only when you finalize.',
      total: g.total,
      graded: g.graded,
      habitPass: g.habitPass,
      bars: g.bars,
      bestWindow: g.bestWindow,
      reasons: g.reasons,
    };
  }

  return { plan, diagnose, practice };
}

module.exports = { createAcademy, WALKTHROUGHS };
