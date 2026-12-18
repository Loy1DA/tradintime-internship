'use strict';
/**
 * Position sizing + portfolio risk (2026-12-18, jack-of-all-trades
 * build-out, item 1). The grade already enforces a risk rule —
 * a trade whose plan risks ≤1% of equity is disciplined, 1–2% is
 * the edge, over 2% is a finding (lib/engine/detectors.js reads
 * the same bands off the snapshot). Until now the desk taught the
 * rule only AFTER the fact, in findings. This module hands the
 * trader the arithmetic BEFORE the trade:
 *
 *   sizeForRisk — given equity, a chosen risk %, an entry and a
 *   stop, the position size that risks exactly that much, and the
 *   band the choice lands in.
 *
 *   portfolioRisk — given the account's open positions at live
 *   marks, what each position loses if its stop is hit, what the
 *   whole book loses if every stop is hit, and which positions
 *   carry no stop at all (their risk is their full value — the
 *   report says so instead of pretending a stop exists).
 *
 * Pure arithmetic over marks the desk already produces. It reads
 * no lane of its own, writes nothing, and touches no money path:
 * a calculator, not a trade.
 */
const { AppError } = require('./errors');

// The canon bands, mirrored from the grade's risk input so the
// tool and the verdict never disagree about what "too much" is.
const RISK_BANDS = [
  { maxPct: 1, band: 'inside', label: 'Inside the rule — at or under 1% of equity at risk.' },
  { maxPct: 2, band: 'edge', label: 'The edge of the rule — between 1% and 2% of equity at risk.' },
  { maxPct: Infinity, band: 'over', label: 'Over the rule — more than 2% of equity at risk. The grade counts this against you.' },
];

function riskBand(riskPct) {
  for (const b of RISK_BANDS) if (riskPct <= b.maxPct) return { band: b.band, label: b.label };
  return { band: 'over', label: RISK_BANDS[2].label };
}

const round2 = (n) => Math.round(n * 100) / 100;
const round6 = (n) => Math.round(n * 1e6) / 1e6;

/**
 * The size that risks `riskPct`% of `equityUsd` between an entry
 * and a stop. Entry/stop may be given as prices, or as a stop
 * distance in % of entry (stopPct — the desk plan's own unit).
 */
function sizeForRisk({ equityUsd, riskPct, entryPrice, stopPrice = null, stopPct = null } = {}) {
  if (!(equityUsd > 0) || !Number.isFinite(equityUsd)) throw new AppError('BAD_REQUEST', 'equityUsd must be a positive number');
  if (!(riskPct > 0) || !Number.isFinite(riskPct) || riskPct > 100) throw new AppError('BAD_REQUEST', 'riskPct must be between 0 and 100');
  if (!(entryPrice > 0) || !Number.isFinite(entryPrice)) throw new AppError('BAD_REQUEST', 'entryPrice must be a positive number');
  let stop = stopPrice;
  if (stop == null && stopPct != null) {
    if (!(stopPct > 0 && stopPct < 100)) throw new AppError('BAD_REQUEST', 'stopPct must be between 0 and 100');
    stop = entryPrice * (1 - stopPct / 100);
  }
  if (!(stop > 0) || !Number.isFinite(stop)) throw new AppError('BAD_REQUEST', 'a stop price (or stop %) below the entry is required');
  if (stop >= entryPrice) throw new AppError('BAD_REQUEST', 'the stop must sit below the entry for a long position');
  const riskUsd = (equityUsd * riskPct) / 100;
  const perUnit = entryPrice - stop;
  const qty = riskUsd / perUnit;
  const sizeUsd = qty * entryPrice;
  const band = riskBand(riskPct);
  return {
    equityUsd: round2(equityUsd), riskPct, riskUsd: round2(riskUsd),
    entryPrice, stopPrice: round6(stop), stopDistancePct: round2((perUnit / entryPrice) * 100),
    qty: round6(qty), sizeUsd: round2(sizeUsd),
    band: band.band, label: band.label,
    // Honest arithmetic: at equity-sized accounts the "correct"
    // size can exceed the cash a paper account holds; the tool
    // reports the number, the desk enforces the cash.
    exceedsEquity: sizeUsd > equityUsd,
  };
}

/**
 * Open-book risk at live marks. `marked` is the desk's own marked
 * positions (markPositions output: qty, entryPrice, plan, and the
 * current price on `price`/`currentPrice` with `value`); equity is
 * the account's marked equity. A position with no stop plan risks
 * its full current value and is flagged `unstopped`.
 */
function portfolioRisk({ positions = [], equityUsd = 0 } = {}) {
  const rows = [];
  let totalRiskUsd = 0;
  let unstoppedValue = 0;
  for (const p of positions) {
    const price = p.currentPrice != null ? p.currentPrice : p.price;
    const value = p.value != null ? p.value : (price != null ? price * p.qty : p.qty * p.entryPrice);
    // The desk stores a stop as a NEGATIVE fraction (a loss);
    // risk reads its distance.
    const stopPct = p.plan && p.plan.stopPct != null ? Math.abs(p.plan.stopPct) : null;
    let riskUsd; let unstopped = false;
    if (stopPct != null && p.entryPrice > 0) {
      // The grade's own measure (detectors riskOf): position size
      // at entry × stop distance — the risk the trader chose when
      // they stated the plan, not a number that drifts with marks.
      // (stopPct here is the plan's stored fraction, unsigned.)
      riskUsd = p.qty * p.entryPrice * stopPct;
    } else {
      riskUsd = value; unstopped = true; unstoppedValue += value;
    }
    totalRiskUsd += riskUsd;
    rows.push({
      positionId: p.id, coinId: p.coinId, symbol: p.symbol || p.coinId,
      value: round2(value), stopPct: stopPct == null ? null : round2(stopPct * 100), riskUsd: round2(riskUsd),
      riskPctOfEquity: equityUsd > 0 ? round2((riskUsd / equityUsd) * 100) : null,
      unstopped,
    });
  }
  const totalPct = equityUsd > 0 ? round2((totalRiskUsd / equityUsd) * 100) : null;
  return {
    equityUsd: round2(equityUsd),
    positions: rows,
    totalRiskUsd: round2(totalRiskUsd),
    totalRiskPctOfEquity: totalPct,
    unstoppedValue: round2(unstoppedValue),
    band: totalPct == null ? null : riskBand(totalPct).band,
    note: 'Risk at stop: what the book loses if every stop is hit at its level. A position with no stop risks its full value and is flagged — the grade reads the same bands (≤1% inside, 1–2% the edge, over 2% against you), per position.',
  };
}

module.exports = { sizeForRisk, portfolioRisk, riskBand, RISK_BANDS };
