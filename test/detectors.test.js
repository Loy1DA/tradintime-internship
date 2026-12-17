'use strict';
/** Detectors: every family fires when it should, stays silent when it shouldn't, and shows its numbers. */
const { createHarness } = require('./harness');
const { makeWallet, makeWorld, calmCoin, signIn } = require('./util');
const D = require('../lib/engine/detectors');

const T0 = 1_700_000_000_000;
const stubAccount = (trades = [], positions = []) => ({ attempt: 1, trades, positions });
const snap = (over = {}) => ({
  equity: 10_000, cash: 10_000, price: 100, range7d: null,
  volatility: { avgHourlySwingPct: null, biggestHourlyDropPct: null, hourlyPoints: 0 },
  tokenChange24hPct: 0, btcChange24hPct: 0, trendingRank: null, plan: null, ...over,
});
const open = (account, over = {}) => D.openFindings({
  account, coinId: 'tok', sizeUsd: 100, price: 100,
  plan: { targetPct: 0.2, stopPct: 0.05 }, snapshot: snap(), now: T0, ...over,
});
const byId = (findings, id, input) => findings.filter((f) => f.id === id && (input == null || f.input === input));

async function run() {
  const h = createHarness('detectors');

  // ---- risk bands (adopted: ≤1% disciplined / 1–2% stretched / >2% reckless) ----
  {
    h.eq('risk math: size × stop / equity', D.riskOf({ sizeUsd: 1000, stopPct: -0.1, equity: 10_000 }), 0.01);
    h.eq('band at exactly 1% is disciplined', D.riskBand(0.01), 'disciplined');
    h.eq('band at 1.5% is stretched', D.riskBand(0.015), 'stretched');
    h.eq('band at 2% is stretched', D.riskBand(0.02), 'stretched');
    h.eq('band above 2% is reckless', D.riskBand(0.021), 'reckless');
    h.eq('no stop means no computable risk', D.riskOf({ sizeUsd: 100, stopPct: null, equity: 10_000 }), null);

    const calm = open(stubAccount(), { sizeUsd: 1000, plan: { targetPct: 0.2, stopPct: 0.1 } }); // risk exactly 1%
    h.eq('disciplined risk draws no finding', byId(calm, 'risk-band').length, 0);
    const stretched = open(stubAccount(), { sizeUsd: 1000, plan: { targetPct: 0.2, stopPct: 0.15 } }); // 1.5%
    h.eq('stretched risk fires once', byId(stretched, 'risk-band').length, 1);
    h.approx('stretched points mid-band', byId(stretched, 'risk-band')[0].points, 2, 0.01);
    h.eq('stretched evidence names the band', byId(stretched, 'risk-band')[0].evidence.band, 'stretched');
    const reckless = open(stubAccount(), { sizeUsd: 1000, plan: { targetPct: 0.2, stopPct: 0.3 } }); // 3%
    h.approx('reckless points', byId(reckless, 'risk-band')[0].points, 4, 0.01);
    h.check('reckless points exceed stretched points', byId(reckless, 'risk-band')[0].points > byId(stretched, 'risk-band')[0].points);
  }

  // ---- plan set before entry ------------------------------------------------------
  {
    const none = open(stubAccount(), { plan: null });
    h.eq('no plan fires on input 1', byId(none, 'no-plan', 1).length, 1);
    h.eq('no plan also fires on input 5', byId(none, 'no-plan', 5).length, 1);
    const half = open(stubAccount(), { plan: { targetPct: 0.2, stopPct: null } });
    h.approx('half a plan costs half on input 1', byId(half, 'no-plan', 1)[0].points, 1.5);
    const full = open(stubAccount(), {});
    h.eq('a full plan is silent', byId(full, 'no-plan').length, 0);
  }

  // ---- stop inside the noise ---------------------------------------------------------
  {
    const noisy = snap({ volatility: { avgHourlySwingPct: 3, biggestHourlyDropPct: 5, hourlyPoints: 168 } });
    const inside = open(stubAccount(), { plan: { targetPct: 0.2, stopPct: 0.01 }, snapshot: noisy });
    h.eq('stop tighter than one average hour fires', byId(inside, 'stop-in-noise').length, 1);
    const outside = open(stubAccount(), { plan: { targetPct: 0.2, stopPct: 0.05 }, snapshot: noisy });
    h.eq('stop outside the swing is silent', byId(outside, 'stop-in-noise').length, 0);
  }

  // ---- oversized ----------------------------------------------------------------------
  {
    const big = open(stubAccount(), { sizeUsd: 2500, plan: { targetPct: 0.2, stopPct: 0.01 } });
    h.eq('25% of account in one token fires', byId(big, 'oversized').length, 1);
    const ok = open(stubAccount(), { sizeUsd: 2000, plan: { targetPct: 0.2, stopPct: 0.01 } });
    h.eq('exactly 20% does not fire', byId(ok, 'oversized').length, 0);
  }

  // ---- chasing green is market-relative --------------------------------------------------
  {
    const weather = open(stubAccount(), { snapshot: snap({ tokenChange24hPct: 20, btcChange24hPct: 15 }) });
    h.eq('whole market up 15: no flag for the weather', byId(weather, 'chasing-green').length, 0);
    const chase = open(stubAccount(), { snapshot: snap({ tokenChange24hPct: 20, btcChange24hPct: 0 }) });
    h.eq('token stretching away from BTC fires', byId(chase, 'chasing-green').length, 1);
    h.eq('chasing evidence carries both moves', byId(chase, 'chasing-green')[0].evidence.btcChange24hPct, 0);
    const noBench = open(stubAccount(), { snapshot: snap({ tokenChange24hPct: 20, btcChange24hPct: null }) });
    h.eq('no benchmark: raw surge still fires', byId(noBench, 'chasing-green').length, 1);
    const btcItself = D.openFindings({ account: stubAccount(), coinId: 'bitcoin', sizeUsd: 100, price: 100, plan: { targetPct: 0.2, stopPct: 0.05 }, snapshot: snap({ tokenChange24hPct: 30, btcChange24hPct: 30 }), now: T0 });
    h.eq('bitcoin never chases itself', byId(btcItself, 'chasing-green').length, 0);
  }

  // ---- bought the top / herd ----------------------------------------------------------------
  {
    const top = open(stubAccount(), { snapshot: snap({ range7d: { low: 50, high: 100, positionPct: 1, pctOfHigh: 0.99, pctAboveLow: 2 } }) });
    h.eq('entry at 99% of the 7-day high fires', byId(top, 'bought-the-top').length, 1);
    const mid = open(stubAccount(), { snapshot: snap({ range7d: { low: 50, high: 100, positionPct: 0.5, pctOfHigh: 0.95, pctAboveLow: 1.9 } }) });
    h.eq('entry mid-range is silent', byId(mid, 'bought-the-top').length, 0);
    const herd = open(stubAccount(), { snapshot: snap({ trendingRank: 2 }) });
    h.eq('trending #2 fires the herd check', byId(herd, 'herd-check').length, 1);
    const quiet = open(stubAccount(), { snapshot: snap({ trendingRank: 14 }) });
    h.eq('trending #14 is silent', byId(quiet, 'herd-check').length, 0);
  }

  // ---- revenge rebuy: GRADED severity (9 min counts more than 11, more than 25) ----------------
  {
    const loss = { type: 'close', coinId: 'tok', ts: T0, pnl: -40, entrySizeUsd: 200, fullExit: true, attempt: 1 };
    const at = (min) => open(stubAccount([{ ...loss, ts: T0 - min * 60_000 }]), {});
    h.approx('revenge at 9 min', byId(at(9), 'revenge-rebuy')[0].points, 3.5, 0.01);
    h.check('revenge at 9 min counts more than at 11', byId(at(9), 'revenge-rebuy')[0].points > byId(at(11), 'revenge-rebuy')[0].points);
    h.check('revenge at 11 min counts more than at 25', byId(at(11), 'revenge-rebuy')[0].points > byId(at(25), 'revenge-rebuy')[0].points);
    h.eq('revenge is gone by 31 min', byId(at(31), 'revenge-rebuy').length, 0);
    h.eq('revenge evidence shows the loss', byId(at(9), 'revenge-rebuy')[0].evidence.lossUsd, -40);
    const win = { ...loss, pnl: 40 };
    h.eq('a winning close arms no revenge', byId(open(stubAccount([{ ...win, ts: T0 - 5 * 60_000 }]), {}), 'revenge-rebuy').length, 0);
  }

  // ---- revenge rebuy, ACROSS coins (Audit52 P1-5) ---------------------------------------------------
  {
    const lossA = { type: 'close', coinId: 'aaa', symbol: 'AAA', ts: T0 - 5 * 60_000, pnl: -40, entrySizeUsd: 200, fullExit: true, attempt: 1 };
    const cross = open(stubAccount([lossA]), { sizeUsd: 200 });
    h.eq('a same-size re-entry in a different coin fires revenge', byId(cross, 'revenge-rebuy').length, 1);
    h.eq('the evidence marks it cross-coin', byId(cross, 'revenge-rebuy')[0].evidence.crossCoin, true);
    h.eq('and names the coin that wounded', byId(cross, 'revenge-rebuy')[0].evidence.closedCoinId, 'aaa');
    const bigger = open(stubAccount([lossA]), { sizeUsd: 400 });
    h.eq('double the size is a different trade, not revenge', byId(bigger, 'revenge-rebuy').length, 0);
    const smaller = open(stubAccount([lossA]), { sizeUsd: 100 });
    h.eq('half the size is not revenge either', byId(smaller, 'revenge-rebuy').length, 0);
    const winA = { ...lossA, pnl: 40 };
    h.eq('a winning close in another coin arms nothing', byId(open(stubAccount([winA]), { sizeUsd: 200 }), 'revenge-rebuy').length, 0);
    const old = { ...lossA, ts: T0 - 31 * 60_000 };
    h.eq('outside the window, cross-coin is silent', byId(open(stubAccount([old]), { sizeUsd: 200 }), 'revenge-rebuy').length, 0);
  }

  // ---- revenge severity is capped when the clock steps back (Audit52 P1-9) ---------------------------
  {
    const futureLoss = { type: 'close', coinId: 'tok', ts: T0 + 20 * 60_000, pnl: -40, entrySizeUsd: 200, fullExit: true, attempt: 1 };
    const f = open(stubAccount([futureLoss]), {});
    h.eq('a future-stamped loss still fires revenge', byId(f, 'revenge-rebuy').length, 1);
    h.eq('but its points cap at the 5-point maximum (was 8.33)', byId(f, 'revenge-rebuy')[0].points, 5);
    h.eq('and severity caps at 1', byId(f, 'revenge-rebuy')[0].severity, 1);
  }

  // ---- oversized measures the position AFTER the add (Audit52 P1-6) ----------------------------------
  {
    const holding = { coinId: 'tok', qty: 15, entryPrice: 100, plan: null, lots: [], events: [] }; // $1,500 = 15% held
    const add = open(stubAccount([], [holding]), { sizeUsd: 1000 }); // +10% → 25% combined
    h.eq('a 10% add onto a 15% holding fires oversized', byId(add, 'oversized').length, 1);
    h.eq('the evidence carries the held value', byId(add, 'oversized')[0].evidence.positionValueUsd, 1500);
    const small = open(stubAccount([], [holding]), { sizeUsd: 400 }); // +4% → 19% combined
    h.eq('a small add staying under the line is silent', byId(small, 'oversized').length, 0);
    // Five 19% opens sail under the old per-open line; the fifth lands at 95%.
    const loaded = { coinId: 'tok', qty: 76, entryPrice: 100, plan: null, lots: [], events: [] }; // $7,600 = 76%
    const fifth = open(stubAccount([], [loaded]), { sizeUsd: 1900 });
    h.eq('the split-position build-up fires at the combined share', byId(fifth, 'oversized').length, 1);
    h.approx('and the share reads 95%', byId(fifth, 'oversized')[0].evidence.sharePct, 95, 0.01);
  }

  // ---- no stop is NOT cheaper than an honest stop (Audit52 P1-7) --------------------------------------
  {
    const unstopped = open(stubAccount(), { plan: { targetPct: 0.2, stopPct: null } });
    h.eq('an unstopped plan draws the risk-band finding', byId(unstopped, 'risk-band').length, 1);
    h.eq('judged reckless', byId(unstopped, 'risk-band')[0].evidence.band, 'reckless');
    h.eq('marked unstopped', byId(unstopped, 'risk-band')[0].evidence.unstopped, true);
    const honest = open(stubAccount(), { sizeUsd: 1000, plan: { targetPct: 0.2, stopPct: 0.3 } }); // a stated 3% risk
    h.eq('an honest reckless stop costs the same 4 points', byId(honest, 'risk-band')[0].points, byId(unstopped, 'risk-band')[0].points);
    const trailed = open(stubAccount(), { plan: { targetPct: 0.2, stopPct: null, trailingStopPct: 0.1 } });
    h.eq('a trailing stop is a stop — no unstopped finding', byId(trailed, 'risk-band').length, 0);
  }

  // ---- rapid re-entry: non-loss full closes only, partials never arm it ---------------------------
  {
    const full = { type: 'close', coinId: 'tok', ts: T0 - 2 * 60_000, pnl: 10, entrySizeUsd: 100, fullExit: true, attempt: 1 };
    const f = open(stubAccount([full]), {});
    h.eq('re-entry 2 min after a full close fires', byId(f, 'rapid-reentry').length, 1);
    h.approx('severity graded by the gap', byId(f, 'rapid-reentry')[0].points, 2.4, 0.01);
    const partial = { ...full, fullExit: false };
    h.eq('a partial sell never arms re-entry', byId(open(stubAccount([partial]), {}), 'rapid-reentry').length, 0);
    const late = { ...full, ts: T0 - 11 * 60_000 };
    h.eq('re-entry after 11 min is silent', byId(open(stubAccount([late]), {}), 'rapid-reentry').length, 0);
  }

  // ---- sizing up after a loss / after a win ---------------------------------------------------------
  {
    const lossClose = { type: 'close', coinId: 'other', ts: T0 - 5 * 60_000, pnl: -10, entrySizeUsd: 100, fullExit: true, attempt: 1 };
    const up = open(stubAccount([lossClose]), { sizeUsd: 200 });
    h.eq('bigger trade after a loss fires input 4', byId(up, 'sizing-up-after-loss', 4).length, 1);
    const down = open(stubAccount([lossClose]), { sizeUsd: 50 });
    h.eq('smaller trade after a loss is silent', byId(down, 'sizing-up-after-loss').length, 0);
    const winClose = { ...lossClose, pnl: 10 };
    const upWin = open(stubAccount([winClose]), { sizeUsd: 200 });
    h.eq('bigger trade after a win fires input 1', byId(upWin, 'sizing-up-after-win', 1).length, 1);
  }

  // ---- averaging down feeds inputs 1 AND 4 --------------------------------------------------------------
  {
    const acct = stubAccount([], [{ coinId: 'tok', entryPrice: 100, qty: 1, plan: null, lots: [], events: [] }]);
    const f = open(acct, { price: 90 });
    h.eq('averaging down fires input 1', byId(f, 'averaging-down', 1).length, 1);
    h.eq('averaging down fires input 4', byId(f, 'averaging-down', 4).length, 1);
    const up = open(acct, { price: 110 });
    h.eq('adding to a winner is not averaging down', byId(up, 'averaging-down').length, 0);
  }

  // ---- closes: sold the bottom ------------------------------------------------------------------------------
  {
    const pos = { coinId: 'tok', entryPrice: 100, plan: { targetPct: 0.2, stopPct: -0.05 }, events: [], lots: [] };
    const lowSnap = snap({ range7d: { low: 50, high: 120, positionPct: 0.01, pctOfHigh: 0.42, pctAboveLow: 1.01 } });
    const { findings } = D.closeFindings({ position: pos, exitPrice: 50.5, snapshot: lowSnap, pnl: -49.5, pnlFrac: -0.495, sellPct: 100, fullExit: true, now: T0 });
    h.eq('exit within 2% of the 7-day low fires', byId(findings, 'sold-the-bottom').length, 1);
    const highSnap = snap({ range7d: { low: 50, high: 120, positionPct: 0.9, pctOfHigh: 0.9, pctAboveLow: 2.1 } });
    const ok = D.closeFindings({ position: pos, exitPrice: 105, snapshot: highSnap, pnl: 5, pnlFrac: 0.05, sellPct: 100, fullExit: true, now: T0 });
    h.eq('exit near the high is silent', byId(ok.findings, 'sold-the-bottom').length, 0);
  }

  // ---- closes: stop blown through (needs the recorded breach) ---------------------------------------------------
  {
    const breached = {
      coinId: 'tok', entryPrice: 100, plan: { targetPct: 0.2, stopPct: -0.05 }, lots: [],
      events: [{ ts: T0 - 30 * 60_000, kind: 'stop-breached', price: 94, stopPrice: 95, overshootPct: 1 }],
    };
    const { findings } = D.closeFindings({ position: breached, exitPrice: 93, snapshot: snap(), pnl: -7, pnlFrac: -0.07, sellPct: 100, fullExit: true, now: T0 });
    h.eq('held past a recorded breach fires', byId(findings, 'stop-blown-through').length, 1);
    h.eq('breach evidence shows the stop price', byId(findings, 'stop-blown-through')[0].evidence.stopPrice, 95);
    const clean = { ...breached, events: [] };
    const ok = D.closeFindings({ position: clean, exitPrice: 93, snapshot: snap(), pnl: -7, pnlFrac: -0.07, sellPct: 100, fullExit: true, now: T0 });
    h.eq('no recorded breach, no blown-through flag', byId(ok.findings, 'stop-blown-through').length, 0);
  }

  // ---- closes: plan fidelity is SCORED (league build ruling) -------------------------------------------------------
  {
    h.eq('verdict: through stop', D.planVerdictFor({ targetPct: 0.2, stopPct: -0.1 }, -0.16), 'through stop');
    h.eq('verdict: on plan at the stop line', D.planVerdictFor({ targetPct: 0.2, stopPct: -0.1 }, -0.10), 'on plan');
    h.eq('verdict: past target', D.planVerdictFor({ targetPct: 0.2, stopPct: -0.1 }, 0.26), 'past target');
    h.eq('verdict: unstopped loss', D.planVerdictFor({ targetPct: 0.2, stopPct: null }, -0.05), 'unstopped loss');
    h.eq('verdict: no plan, no verdict', D.planVerdictFor(null, -0.5), null);

    const pos = { coinId: 'tok', entryPrice: 100, plan: { targetPct: 0.2, stopPct: -0.1 }, events: [], lots: [] };
    const through = D.closeFindings({ position: pos, exitPrice: 84, snapshot: snap(), pnl: -16, pnlFrac: -0.16, sellPct: 100, fullExit: true, now: T0 });
    h.eq('through-stop exit deducts on input 5', byId(through.findings, 'plan-ignored-stop', 5).length, 1);
    h.eq('the close record carries the verdict', through.planVerdict, 'through stop');
    const taken = D.closeFindings({ position: pos, exitPrice: 126, snapshot: snap(), pnl: 26, pnlFrac: 0.26, sellPct: 100, fullExit: true, now: T0 });
    h.eq('target taken is a 0-point note, not a deduction', byId(taken.findings, 'target-taken', 5)[0].points, 0);
    const honored = D.closeFindings({ position: pos, exitPrice: 91, snapshot: snap(), pnl: -9, pnlFrac: -0.09, sellPct: 100, fullExit: true, now: T0 });
    h.eq('stop honored is a 0-point note', byId(honored.findings, 'stop-honored', 5)[0].points, 0);
  }

  // ---- closes: engine-executed exits are judged on plan (Audit52 P1-1) ---------------------------------------------------
  {
    const breached = {
      coinId: 'tok', entryPrice: 100, plan: { targetPct: 0.2, stopPct: -0.05 }, lots: [],
      events: [{ ts: T0 - 30 * 60_000, kind: 'stop-breached', price: 94, stopPrice: 95, overshootPct: 1 }],
    };
    // The same numbers that punish a MANUAL exit past the stop…
    const manual = D.closeFindings({ position: breached, exitPrice: 93, snapshot: snap(), pnl: -7, pnlFrac: -0.07, sellPct: 100, fullExit: true, now: T0 });
    h.eq('a manual exit past the stop is through stop', manual.planVerdict, 'through stop');
    // …read as the plan working when the ENGINE made the exit.
    const engine = D.closeFindings({ position: breached, exitPrice: 93, snapshot: snap(), pnl: -7, pnlFrac: -0.07, sellPct: 100, fullExit: true, now: T0, trigger: 'stop-loss' });
    h.eq('an engine stop-out is judged on plan', engine.planVerdict, 'on plan');
    h.eq('no plan-ignored deduction for the engine exit', byId(engine.findings, 'plan-ignored-stop').length, 0);
    h.eq('no blown-through deduction for the engine exit', byId(engine.findings, 'stop-blown-through').length, 0);
    h.eq('the plan-executed note stands instead, at 0 points', byId(engine.findings, 'plan-executed-stop', 5)[0].points, 0);
    const trail = D.closeFindings({ position: { coinId: 'tok', entryPrice: 100, plan: { trailingStopPct: 0.1 }, events: [], lots: [] }, exitPrice: 92, snapshot: snap(), pnl: -8, pnlFrac: -0.08, sellPct: 100, fullExit: true, now: T0, trigger: 'trailing-stop' });
    h.eq('a trailing-stop exit is on plan too', trail.planVerdict, 'on plan');
    // A take-profit fill that slips a hair under the target still counts as taken.
    const tp = D.closeFindings({ position: { coinId: 'tok', entryPrice: 100, plan: { targetPct: 0.2, stopPct: -0.1 }, events: [], lots: [] }, exitPrice: 119, snapshot: snap(), pnl: 19, pnlFrac: 0.19, sellPct: 100, fullExit: true, now: T0, trigger: 'take-profit' });
    h.eq('an engine take-profit is past target even a hair under it', tp.planVerdict, 'past target');
    h.eq('and earns the target-taken note', byId(tp.findings, 'target-taken', 5).length, 1);
  }

  // ---- closes: round-tripped --------------------------------------------------------------------------------------------
  {
    const reached = {
      coinId: 'tok', entryPrice: 100, plan: { targetPct: 0.2, stopPct: -0.1 }, lots: [],
      events: [{ ts: T0 - 60_000, kind: 'target-reached', price: 121, targetPrice: 120 }],
    };
    const rt = D.closeFindings({ position: reached, exitPrice: 105, snapshot: snap(), pnl: 5, pnlFrac: 0.05, sellPct: 100, fullExit: true, now: T0 });
    h.eq('target touched then given back fires input 5', byId(rt.findings, 'round-tripped', 5).length, 1);
    h.eq('round-trip also fires input 3', byId(rt.findings, 'round-tripped', 3).length, 1);
    const kept = D.closeFindings({ position: reached, exitPrice: 118, snapshot: snap(), pnl: 18, pnlFrac: 0.18, sellPct: 100, fullExit: true, now: T0 });
    h.eq('exit near the target is not a round-trip', byId(kept.findings, 'round-tripped').length, 0);
  }

  // ---- patterns over a window of entries --------------------------------------------------------------------------------------
  {
    const { patternFindings } = require('../lib/engine/patterns');
    const closes = [
      { type: 'close', ts: T0, pnl: 10, holdMs: 10 * 60_000 },
      { type: 'close', ts: T0 + 1, pnl: 12, holdMs: 12 * 60_000 },
      { type: 'close', ts: T0 + 2, pnl: -5, holdMs: 60 * 60_000 },
      { type: 'close', ts: T0 + 3, pnl: -6, holdMs: 50 * 60_000 },
    ];
    const disp = patternFindings(closes).find((f) => f.id === 'disposition-effect');
    h.check('disposition effect fires (wins cut fast, losses held)', Boolean(disp));
    h.eq('disposition belongs to input 3', disp.input, 3);

    const tiltEntries = [
      { type: 'close', ts: T0, pnl: -5, holdMs: 1000 },
      { type: 'open', ts: T0 + 5 * 60_000, sizeUsd: 10 },
      { type: 'open', ts: T0 + 10 * 60_000, sizeUsd: 10 },
      { type: 'open', ts: T0 + 15 * 60_000, sizeUsd: 10 },
    ];
    const tilt = patternFindings(tiltEntries).find((f) => f.id === 'tilt-window');
    h.check('tilt window fires (3 opens within 30 min of a loss)', Boolean(tilt));
    h.eq('tilt belongs to input 4', tilt.input, 4);

    const mg = [
      { type: 'close', ts: T0, pnl: -5, holdMs: 1 },
      { type: 'open', ts: T0 + 1, sizeUsd: 10 },
      { type: 'close', ts: T0 + 2, pnl: -5, holdMs: 1 },
      { type: 'open', ts: T0 + 3, sizeUsd: 20 },
      { type: 'close', ts: T0 + 4, pnl: -5, holdMs: 1 },
      { type: 'open', ts: T0 + 5, sizeUsd: 40 },
    ];
    h.check('martingale fires on three rising post-loss sizes', Boolean(patternFindings(mg).find((f) => f.id === 'martingale')));
    const calmEntries = [{ type: 'open', ts: T0, sizeUsd: 10 }];
    h.eq('a single quiet open fires no patterns', patternFindings(calmEntries).length, 0);
  }

  // ---- integration: breach + target events are observed by the desk ------------------------------------------------------------
  {
    const world = makeWorld();
    const addr = signIn(world, makeWallet());
    calmCoin(world, 'calm');
    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    world.market.setPrice('calm', 94); // below the $95 stop
    await world.desk.observeOwnPositions(addr);
    let pos = world.store.accountFor(addr).positions[0];
    h.eq('crossing the stop records a breach event', pos.events.filter((e) => e.kind === 'stop-breached').length, 1);
    h.approx('breach stop price is entry × (1 + stop)', pos.events[0].stopPrice, 95, 0.01);
    world.advance(30 * 60_000); // he holds, past the breach
    world.market.setPrice('calm', 93);
    const rec = await world.desk.closeTrade(addr, { positionId: pos.id, sellPct: 100 });
    h.eq('closing after holding past the breach fires stop-blown-through',
      rec.findings.filter((f) => f.id === 'stop-blown-through').length, 1);

    await world.desk.openTrade(addr, { coinId: 'calm', sizeUsd: 200, targetPct: 0.2, stopPct: 0.05 });
    pos = world.store.accountFor(addr).positions[0];
    world.market.setPrice('calm', 121); // above the $120 target (entry was 93 → target 111.6; use fresh entry)
    await world.desk.observeOwnPositions(addr);
    pos = world.store.accountFor(addr).positions[0];
    h.check('reaching the target records a target event', pos.events.some((e) => e.kind === 'target-reached'));
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
