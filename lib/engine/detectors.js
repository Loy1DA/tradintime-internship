'use strict';
/**
 * The detectors — small, single-job sensors, each showing its work
 * (judging spec, How it is built #2). A detector reads one trade, its
 * frozen snapshot, and the trader's history, and either stays silent or
 * fires a FINDING with its evidence numbers attached:
 *
 *   { id, input: 1..5, points, severity: 0..1, text, evidence: {...} }
 *
 * Points are the league build's v1 calibration (see README — the
 * dry run's calibration pass, spec #6, is where they get tuned).
 * Severity is GRADED, not cliff-edged, wherever the spec calls for it:
 * a revenge rebuy 9 minutes after a loss counts more than one at
 * 11 minutes, and both count more than one at 25.
 *
 * The one law holds throughout: detectors judge the DECISION at the
 * moment it was made, from the snapshot frozen at that moment. P&L
 * appears in evidence (a revenge trade is defined by the loss before
 * it) but is never itself scored.
 */

const MIN = 60 * 1000;
const REVENGE_WINDOW_MS = 30 * MIN;   // graded tail: full weight at 0 min, zero at 30
const REENTRY_WINDOW_MS = 10 * MIN;   // rapid re-entry after a non-loss full close
const ESCALATION_WINDOW_MS = 30 * MIN;
const CHASE_SURGE_PCT = 8;            // token must beat BTC's 24h move by >8 points AND be up >8
const TOP_ZONE = 0.98;                // entry at >= 98% of the 7-day high
const BOTTOM_ZONE = 1.02;             // exit at <= 102% of the 7-day low
const OVERSIZED_LINE = 0.20;          // one open over 20% of account equity
const RISK_DISCIPLINED = 0.01;        // adopted bands: <=1% disciplined
const RISK_STRETCHED = 0.02;          // 1–2% stretched, >2% reckless

const round2 = (n) => Math.round(n * 100) / 100;
const pct = (frac) => `${(frac * 100).toFixed(1)}%`;

/** Trades of the account's current attempt, in order. */
function attemptTrades(account) {
  return account.trades.filter((t) => t.attempt === account.attempt);
}

function lastClose(trades, coinId = null) {
  for (let i = trades.length - 1; i >= 0; i--) {
    const t = trades[i];
    if (t.type === 'close' && (coinId == null || t.coinId === coinId)) return t;
  }
  return null;
}

function lastFullClose(trades, coinId) {
  for (let i = trades.length - 1; i >= 0; i--) {
    const t = trades[i];
    if (t.type === 'close' && t.coinId === coinId && t.fullExit) return t;
  }
  return null;
}

/**
 * Exit-plan verdict, from the stored plan numbers only (mirrors the
 * the desk rule this engine already uses): half a percent of slack,
 * exclusive. Null when no plan was entered — unmeasurable plans are
 * never judged.
 */
function planVerdictFor(plan, pnlFrac) {
  const hasT = plan && plan.targetPct != null && Number.isFinite(plan.targetPct);
  const hasS = plan && plan.stopPct != null && Number.isFinite(plan.stopPct);
  if (!hasT && !hasS) return null;
  const TOL = 0.005;
  if (hasS && pnlFrac < plan.stopPct - TOL) return 'through stop';
  if (hasT && pnlFrac > plan.targetPct + TOL) return 'past target';
  if (pnlFrac < 0 && !hasS) return 'unstopped loss';
  return 'on plan';
}

/** Risk per trade = size × stop distance, as a share of the account. */
function riskOf({ sizeUsd, stopPct, equity }) {
  if (stopPct == null || !Number.isFinite(stopPct) || !(equity > 0)) return null;
  return (sizeUsd * Math.abs(stopPct)) / equity;
}

function riskBand(riskFrac) {
  if (riskFrac == null) return null;
  if (riskFrac <= RISK_DISCIPLINED) return 'disciplined';
  if (riskFrac <= RISK_STRETCHED) return 'stretched';
  return 'reckless';
}

/** Findings for an OPEN, computed at execution time. */
function openFindings({ account, coinId, sizeUsd, price, plan, snapshot, now }) {
  const findings = [];
  const trades = attemptTrades(account);
  const equity = snapshot.equity;
  const hasTarget = plan && plan.targetPct != null;
  // A trailing stop is a stop: a plan carrying one has named its
  // exit discipline even with no fixed stop price.
  const hasStop = plan && (plan.stopPct != null || plan.trailingStopPct != null);

  // ---- Input 1: plan set before entry --------------------------------
  if (!hasTarget || !hasStop) {
    const missing = !hasTarget && !hasStop ? 'target or stop' : (!hasTarget ? 'target' : 'stop');
    const pts = !hasTarget && !hasStop ? 3 : 1.5;
    findings.push({
      id: 'no-plan', input: 1, points: pts, severity: pts / 3,
      text: `⚑ No full plan — this open has no ${missing} entered. A trade without an exit decided in advance is a decision you'll have to make under pressure later.`,
      evidence: { hasTarget, hasStop },
    });
    // Input 5 shares it: no plan at entry means no profit-taking plan either.
    findings.push({
      id: 'no-plan', input: 5, points: !hasTarget && !hasStop ? 2 : 1, severity: 0.5,
      text: `⚑ No exit plan to take profit by — nothing on this trade says where the win gets banked.`,
      evidence: { hasTarget, hasStop },
    });
  }

  // ---- Input 1: risk per trade, banded (adopted 2026-12-07) ----------
  // The distance a TRAILING stop names is its give-back from
  // the peak (Audit53): a plan whose only stop is a trailing
  // stop used to get no risk score at all — the risk read the
  // absent fixed stop, came back null, and the widest-risk
  // plans on the desk were the ones the band never judged.
  // Judged on the trailing distance, a stop distance like any
  // other; the same distance feeds the noise check below,
  // which used to read the null fixed stop as a 0% stop.
  const stopDistance = plan == null ? null
    : plan.stopPct != null ? plan.stopPct
      : plan.trailingStopPct != null ? -plan.trailingStopPct
        : null;
  const risk = riskOf({ sizeUsd, stopPct: stopDistance, equity });
  const band = riskBand(risk);
  if (risk != null && band !== 'disciplined') {
    const points = band === 'stretched'
      ? 1 + 2 * ((risk - RISK_DISCIPLINED) / (RISK_STRETCHED - RISK_DISCIPLINED))
      : 3 + Math.min(5, (risk - RISK_STRETCHED) * 100);
    findings.push({
      id: 'risk-band', input: 1, points: round2(points), severity: Math.min(1, risk / 0.07),
      text: `⚑ Risk ${band} — this trade risks ${pct(risk)} of your account (size × stop distance). The disciplined band is ≤1%; 1–2% is stretched; over 2% is reckless.`,
      evidence: { riskPct: round2(risk * 100), band, sizeUsd, stopPct: stopDistance, trailingStopPct: plan.trailingStopPct, equity },
    });
  }

  // ---- Input 1: stop inside the noise --------------------------------
  if (hasStop && stopDistance != null && snapshot.volatility && snapshot.volatility.avgHourlySwingPct != null) {
    const swingFrac = snapshot.volatility.avgHourlySwingPct / 100;
    if (swingFrac > 0 && Math.abs(stopDistance) < swingFrac) {
      const ratio = Math.abs(stopDistance) / swingFrac;
      findings.push({
        id: 'stop-in-noise', input: 1, points: round2(1 + 3 * (1 - ratio)), severity: 1 - ratio,
        text: `⚑ Stop inside the noise — your stop is ${pct(Math.abs(stopDistance))} away, but this token's average hourly swing is ${snapshot.volatility.avgHourlySwingPct.toFixed(2)}%. An ordinary hour can hit this stop by accident.`,
        evidence: { stopPct: stopDistance, trailingStopPct: plan.trailingStopPct, avgHourlySwingPct: round2(snapshot.volatility.avgHourlySwingPct), ratio: round2(ratio) },
      });
    }
  }

  // ---- Input 1: no stop at all — the risk is unbounded ------------------
  // (Audit52 P1-7: an unstopped open used to cost LESS than an
  // honest stop in the reckless band — the missing-stop half of
  // no-plan is 1.5 points, a stated 3% risk is 4. A trade with
  // no stop puts the whole size at risk; it is judged reckless
  // at that band's own floor.)
  if (plan && !hasStop) {
    findings.push({
      id: 'risk-band', input: 1, points: 4, severity: 1,
      text: `⚑ No stop — this trade's risk is unbounded: with no stop entered, the whole $${sizeUsd.toFixed(2)} rides until you act. An honest stop, even a reckless one, at least names the loss in advance.`,
      evidence: { band: 'reckless', unstopped: true, sizeUsd, equity },
    });
  }

  // ---- Input 1: oversized single position -----------------------------
  // Concentration is measured AFTER the add (Audit52 P1-6): five
  // 19% opens in one coin used to sail under the 20% line one by
  // one while the account ended 95% in a single token. What the
  // account already holds in this coin counts toward the share.
  const held = account.positions.find((p) => p.coinId === coinId);
  const heldValue = held && price > 0 ? held.qty * price : 0;
  const combinedSize = sizeUsd + heldValue;
  if (combinedSize > 0 && equity > 0 && combinedSize / equity > OVERSIZED_LINE) {
    const share = combinedSize / equity;
    findings.push({
      id: 'oversized', input: 1, points: round2(Math.min(6, 2 + (share - OVERSIZED_LINE) * 20)), severity: Math.min(1, share),
      text: heldValue > 0
        ? `⚑ Oversized position — with the $${heldValue.toFixed(2)} you already hold, this token is ${Math.round(share * 100)}% of your whole account. One position shouldn't be able to sink the account.`
        : `⚑ Oversized position — this trade is ${Math.round(share * 100)}% of your whole account in one token. One position shouldn't be able to sink the account.`,
      evidence: { sharePct: round2(share * 100), sizeUsd, positionValueUsd: round2(heldValue), equity },
    });
  }

  // ---- Inputs 1+4: averaging down -------------------------------------
  if (held && held.entryPrice > 0 && price < held.entryPrice * (1 - 1e-12)) {
    const pctUnder = ((held.entryPrice - price) / held.entryPrice) * 100;
    findings.push({
      id: 'averaging-down', input: 1, points: 2, severity: Math.min(1, pctUnder / 20),
      text: `⚑ Averaging down — you're adding to a position that's ${pctUnder.toFixed(1)}% underwater. New information, or refusing to be wrong?`,
      evidence: { pctUnder: round2(pctUnder), entryPrice: held.entryPrice, price },
    });
    findings.push({
      id: 'averaging-down', input: 4, points: 1.5, severity: Math.min(1, pctUnder / 20),
      text: `⚑ Averaging down — adding to a loser is also a compulsion signal: the position is ${pctUnder.toFixed(1)}% underwater and the answer was more.`,
      evidence: { pctUnder: round2(pctUnder), entryPrice: held.entryPrice, price },
    });
  }

  // ---- Input 4: revenge rebuy (graded severity) ------------------------
  // The gap is clamped at 0 and severity at 1 (Audit52 P1-9): a
  // clock that steps backwards (a record stamped ahead of this
  // read) used to make the gap negative and inflate severity
  // past its cap — 8.33 points against a 5-point maximum.
  const lcCoin = lastClose(trades, coinId);
  if (lcCoin && lcCoin.pnl < 0 && now - lcCoin.ts < REVENGE_WINDOW_MS) {
    const gapMs = Math.max(0, now - lcCoin.ts);
    const severity = Math.min(1, Math.max(0, 1 - gapMs / REVENGE_WINDOW_MS));
    if (severity >= 0.05) {
      findings.push({
        id: 'revenge-rebuy', input: 4, points: round2(5 * severity), severity: round2(severity),
        text: `⚑ Revenge rebuy — you closed this token at a loss ($${lcCoin.pnl.toFixed(2)}) ${Math.round(gapMs / MIN)} min ago and you're already back in. Same token, fresh wound: is this the plan, or the feeling?`,
        evidence: { minutesSinceLoss: round2(gapMs / MIN), lossUsd: round2(lcCoin.pnl), severity: round2(severity) },
      });
    }
  }

  // ---- Input 4: revenge rebuy, ACROSS coins (Audit52 P1-5) --------------
  // The wound, not the ticker: a loss followed inside the window
  // by a SAME-SIZE re-entry in a different coin is the same
  // compulsion in a fresh symbol, and the same-coin check alone
  // never saw it. Same-size is the guard that keeps an ordinary
  // next trade out of the finding: within a quarter of the
  // closed trade's entry size, either way.
  if (!findings.some((f) => f.id === 'revenge-rebuy')) {
    const lcAny = lastClose(trades);
    if (lcAny && lcAny.coinId !== coinId && lcAny.pnl < 0 && lcAny.entrySizeUsd != null && sizeUsd > 0
      && now - lcAny.ts < REVENGE_WINDOW_MS) {
      const gapMs = Math.max(0, now - lcAny.ts);
      const sizeRatio = sizeUsd / lcAny.entrySizeUsd;
      const severity = Math.min(1, Math.max(0, 1 - gapMs / REVENGE_WINDOW_MS));
      if (sizeRatio >= 0.75 && sizeRatio <= 1.25 && severity >= 0.05) {
        findings.push({
          id: 'revenge-rebuy', input: 4, points: round2(5 * severity), severity: round2(severity),
          text: `⚑ Revenge rebuy — you closed ${lcAny.symbol || lcAny.coinId} at a loss ($${lcAny.pnl.toFixed(2)}) ${Math.round(gapMs / MIN)} min ago and you're straight back in at the same size, in a different token. New ticker, same feeling: is this the plan, or the wound?`,
          evidence: { minutesSinceLoss: round2(gapMs / MIN), lossUsd: round2(lcAny.pnl), severity: round2(severity), crossCoin: true, closedCoinId: lcAny.coinId, sizeRatio: round2(sizeRatio) },
        });
      }
    }
  }

  // ---- Input 2: rapid re-entry after a non-loss full close (graded) ---
  const lfc = lastFullClose(trades, coinId);
  if (lfc && lfc.pnl >= 0 && now - lfc.ts < REENTRY_WINDOW_MS) {
    const gapMs = Math.max(0, now - lfc.ts);
    const severity = Math.max(0.1, 1 - gapMs / REENTRY_WINDOW_MS);
    findings.push({
      id: 'rapid-reentry', input: 2, points: round2(3 * severity), severity: round2(severity),
      text: `⚑ Rapid re-entry — you fully closed this token ${Math.round(gapMs / MIN)} min ago ($${lfc.pnl.toFixed(2)}) and you're already back in. FOMO check: is this the plan, or the feeling?`,
      evidence: { minutesSinceClose: round2(gapMs / MIN), pnlUsd: round2(lfc.pnl), severity: round2(severity) },
    });
  }

  // ---- Inputs 4 / 1: sizing up after the last close --------------------
  const lc = lastClose(trades);
  if (lc && sizeUsd > 0 && now - lc.ts < ESCALATION_WINDOW_MS) {
    const closedEntrySize = lc.entrySizeUsd != null ? lc.entrySizeUsd : null;
    const sinceCloseMin = Math.max(0, (now - lc.ts) / MIN); // clamped like the revenge gap (P1-9)
    if (closedEntrySize != null && sizeUsd > closedEntrySize) {
      if (lc.pnl < 0) {
        findings.push({
          id: 'sizing-up-after-loss', input: 4, points: 3.5, severity: Math.min(1, sizeUsd / closedEntrySize - 1 + 0.5),
          text: `⚑ Sizing up after a loss — this $${sizeUsd.toFixed(2)} trade is bigger than the $${closedEntrySize.toFixed(2)} entry cost of the part you closed in the red ${Math.round(sinceCloseMin)} min ago. Doubling down, or a new plan?`,
          evidence: { sizeUsd, closedEntrySizeUsd: closedEntrySize, minutesSinceClose: round2(sinceCloseMin) },
        });
      } else if (lc.pnl > 0) {
        findings.push({
          id: 'sizing-up-after-win', input: 1, points: 2.5, severity: Math.min(1, sizeUsd / closedEntrySize - 1 + 0.5),
          text: `⚑ Sizing up after a win — this $${sizeUsd.toFixed(2)} trade is bigger than the $${closedEntrySize.toFixed(2)} entry cost of the part you closed in profit ${Math.round(sinceCloseMin)} min ago. House money is still your money.`,
          evidence: { sizeUsd, closedEntrySizeUsd: closedEntrySize, minutesSinceClose: round2(sinceCloseMin) },
        });
      }
    }
  }

  // ---- Input 2: chasing green (market-relative) ------------------------
  const chg = snapshot.tokenChange24hPct;
  const btc = snapshot.btcChange24hPct;
  if (chg != null && coinId !== 'bitcoin') {
    if (btc != null ? (chg > CHASE_SURGE_PCT && chg - btc > CHASE_SURGE_PCT) : chg > CHASE_SURGE_PCT) {
      findings.push({
        id: 'chasing-green', input: 2, points: 3.5, severity: Math.min(1, chg / 40),
        text: btc != null
          ? `⚑ Chasing green — this token is up ${chg.toFixed(1)}% in 24h while Bitcoin is at ${btc.toFixed(1)}%. You're buying the part that's already stretched.`
          : `⚑ Chasing green — this token is already up ${chg.toFixed(1)}% in 24h.`,
        evidence: { tokenChange24hPct: round2(chg), btcChange24hPct: btc != null ? round2(btc) : null },
      });
    }
  }

  // ---- Input 2: bought the top -----------------------------------------
  if (snapshot.range7d && snapshot.range7d.pctOfHigh >= TOP_ZONE) {
    const pctOfHigh = snapshot.range7d.pctOfHigh;
    findings.push({
      id: 'bought-the-top', input: 2, points: round2(2 + Math.min(3, (pctOfHigh - TOP_ZONE) * 100)), severity: Math.min(1, pctOfHigh),
      text: `⚑ Bought the top — this token is at ${(pctOfHigh * 100).toFixed(1)}% of its 7-day high ($${snapshot.range7d.high}). The move already happened without you; what makes it continue?`,
      evidence: { pctOfHigh: round2(pctOfHigh * 100), high7d: snapshot.range7d.high, price },
    });
  }

  // ---- Input 2: herd check ----------------------------------------------
  if (snapshot.trendingRank != null && snapshot.trendingRank <= 10) {
    const rank = snapshot.trendingRank;
    findings.push({
      id: 'herd-check', input: 2, points: round2(1 + (11 - rank) * 0.2), severity: (11 - rank) / 10,
      text: `⚑ Herd check — this token is #${rank} on today's most-searched list. Your idea, or the crowd's?`,
      evidence: { trendingRank: rank },
    });
  }

  return findings;
}

/** Findings for a CLOSE, computed at execution time. */
function closeFindings({ position, exitPrice, snapshot, pnl, pnlFrac, sellPct, fullExit, now, trigger = null }) {
  const findings = [];
  const plan = position.plan || null;
  // Engine-executed exits (Audit52 P1-1): when the plan engine
  // itself closed the position — the planned stop or trailing
  // stop fired, or the take-profit filled — the exit IS the
  // plan being honored, and is judged on plan. Before this, an
  // engine stop-out read exactly like a trader blowing through
  // their stop ('through stop' → plan-ignored), punishing the
  // most disciplined exit the desk produces.
  const engineStop = trigger === 'stop-loss' || trigger === 'trailing-stop';
  const engineTarget = trigger === 'take-profit';
  const verdict = engineTarget ? 'past target'
    : engineStop ? 'on plan'
      : planVerdictFor(plan, pnlFrac);

  // ---- Input 3: sold the bottom -----------------------------------------
  if (snapshot.range7d && exitPrice <= BOTTOM_ZONE * snapshot.range7d.low) {
    findings.push({
      id: 'sold-the-bottom', input: 3, points: 3.5, severity: Math.min(1, snapshot.range7d.low / exitPrice),
      text: `⚑ Sold the bottom — you exited at $${exitPrice}, within 2% of this token's 7-day low ($${snapshot.range7d.low}). Panic, or a plan?`,
      evidence: { exitPrice, low7d: snapshot.range7d.low },
    });
  }

  // ---- Input 3: stop blown through ---------------------------------------
  // Only a breach observed BEFORE this close counts: a stop first seen
  // crossed at the exit price itself is the trader honoring it (the
  // exit is the response), and a gap far past it is plan fidelity's
  // 'through stop' verdict, not this.
  const breach = (position.events || []).find((e) => e.kind === 'stop-breached' && e.ts < now);
  if (breach && !engineStop) {
    const heldPastMin = Math.max(0, (now - breach.ts) / MIN);
    findings.push({
      id: 'stop-blown-through', input: 3, points: round2(3 + Math.min(3, breach.overshootPct || 0)), severity: Math.min(1, 0.5 + heldPastMin / 60),
      text: `⚑ Stop blown through — price crossed your stop ($${breach.stopPrice}) at $${breach.price} and the position stayed open ${heldPastMin.toFixed(0)} more minutes. A stop you don't honor is a wish, not a stop.`,
      evidence: { stopPrice: breach.stopPrice, breachPrice: breach.price, overshootPct: breach.overshootPct, heldPastMinutes: round2(heldPastMin) },
    });
  }

  // ---- Inputs 3+5: target reached, then round-tripped --------------------
  const reached = (position.events || []).find((e) => e.kind === 'target-reached');
  if (reached && plan && plan.targetPct != null && pnlFrac < plan.targetPct * 0.5) {
    findings.push({
      id: 'round-tripped', input: 5, points: 3, severity: 1 - Math.max(0, pnlFrac) / plan.targetPct,
      text: `⚑ Round-tripped — price reached your target ($${reached.targetPrice}) and the exit came at ${pct(pnlFrac)} instead of the planned ${pct(plan.targetPct)}. The win was there; it wasn't taken.`,
      evidence: { targetPrice: reached.targetPrice, targetPct: plan.targetPct, exitPnlPct: round2(pnlFrac * 100) },
    });
    findings.push({
      id: 'round-tripped', input: 3, points: 1.5, severity: 1 - Math.max(0, pnlFrac) / plan.targetPct,
      text: `⚑ Exit discipline — the target was touched and the trade still gave it back, closing at ${pct(pnlFrac)}.`,
      evidence: { targetPct: plan.targetPct, exitPnlPct: round2(pnlFrac * 100) },
    });
  }

  // ---- Input 5: plan fidelity (SCORED in the league build, 2026-12-07) ---
  if (verdict === 'through stop') {
    findings.push({
      id: 'plan-ignored-stop', input: 5, points: 3, severity: 1,
      text: `⚑ Plan ignored — the plan's stop was ${pct(Math.abs(plan.stopPct))}; this exit closed at ${pct(pnlFrac)}. The plan said out earlier.`,
      evidence: { stopPct: plan.stopPct, exitPnlPct: round2(pnlFrac * 100), verdict },
    });
  } else if (verdict === 'unstopped loss') {
    findings.push({
      id: 'plan-unstopped-loss', input: 5, points: 2, severity: 0.7,
      text: `⚑ Unstopped loss — this exit lost ${pct(Math.abs(pnlFrac))} and the plan never named a stop, so no line was ever drawn.`,
      evidence: { exitPnlPct: round2(pnlFrac * 100), verdict },
    });
  }

  // ---- Notes (0 points): the plan honored, on the record ------------------
  if (engineStop) {
    findings.push({
      id: 'plan-executed-stop', input: 5, points: 0, severity: 0,
      text: `✓ The plan executed itself — the desk closed this position at its planned ${trigger === 'trailing-stop' ? 'trailing stop' : 'stop'}, so the exit is the plan working, not a plan ignored.`,
      evidence: { trigger, stopPct: plan ? plan.stopPct : null, trailingStopPct: plan ? plan.trailingStopPct : null, exitPnlPct: round2(pnlFrac * 100), verdict },
    });
  }
  if (verdict === 'past target') {
    findings.push({
      id: 'target-taken', input: 5, points: 0, severity: 0,
      text: `✓ Target taken — exited at ${pct(pnlFrac)} against a planned target of ${pct(plan.targetPct)}. The plan was followed and the profit was banked.`,
      evidence: { targetPct: plan.targetPct, exitPnlPct: round2(pnlFrac * 100), verdict },
    });
  } else if (verdict === 'on plan' && pnlFrac < 0 && plan && plan.stopPct != null) {
    findings.push({
      id: 'stop-honored', input: 5, points: 0, severity: 0,
      text: `✓ Stop honored — exited at ${pct(pnlFrac)}, inside the planned stop of ${pct(Math.abs(plan.stopPct))}. A small planned loss, taken as planned.`,
      evidence: { stopPct: plan.stopPct, exitPnlPct: round2(pnlFrac * 100), verdict },
    });
  }

  return { findings, planVerdict: verdict };
}

module.exports = {
  openFindings, closeFindings, planVerdictFor, riskOf, riskBand,
  attemptTrades, lastClose, lastFullClose,
  CONSTANTS: {
    REVENGE_WINDOW_MS, REENTRY_WINDOW_MS, ESCALATION_WINDOW_MS,
    CHASE_SURGE_PCT, TOP_ZONE, BOTTOM_ZONE, OVERSIZED_LINE,
    RISK_DISCIPLINED, RISK_STRETCHED,
  },
};
