'use strict';
/**
 * The context snapshot — "capture the moment, not just the trade"
 * (judging spec, How it is built #1).
 *
 * At the instant a trade executes, everything the judging engine will
 * ever need about that moment is frozen into the trade record: the
 * price, where that price sat inside the token's 7-day range, the
 * token's volatility measured from the HOURLY points inside the 7-day
 * sparkline (average hourly swing, biggest hourly drop — the spec's
 * bigger accuracy win), what Bitcoin was doing, where the token sat on
 * the trending list, the size of the account, and the plan exactly as
 * entered. Judging later from live data would grade a world that no
 * longer exists; the snapshot is the evidence, and because it is
 * server-side, the trader cannot edit it.
 */

function sparkPrices(coin) {
  const raw = coin && coin.sparkline_in_7d && Array.isArray(coin.sparkline_in_7d.price)
    ? coin.sparkline_in_7d.price.filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
    : [];
  return raw.length >= 2 ? raw : [];
}

/** Volatility from the hourly points inside the 7-day sparkline. */
function volatilityOf(spark) {
  if (spark.length < 2) return { avgHourlySwingPct: null, biggestHourlyDropPct: null, hourlyPoints: spark.length };
  let swingSum = 0;
  let biggestDrop = 0;
  for (let i = 1; i < spark.length; i++) {
    const prev = spark[i - 1];
    const cur = spark[i];
    swingSum += Math.abs(cur - prev) / prev * 100;
    const drop = (prev - cur) / prev * 100;
    if (drop > biggestDrop) biggestDrop = drop;
  }
  return {
    avgHourlySwingPct: swingSum / (spark.length - 1),
    biggestHourlyDropPct: biggestDrop,
    hourlyPoints: spark.length,
  };
}

/**
 * Build the frozen snapshot for one trade.
 * ctx: { coin, price, benchmarkBtcChange24h, trendingRank,
 *        equity, cash, plan } — plan is { targetPct, stopPct } | null,
 * fractions exactly as entered (target +0.20, stop −0.10).
 */
function buildSnapshot({ coin, price, benchmarkBtcChange24h, trendingRank, equity, cash, plan, at }) {
  const spark = sparkPrices(coin);
  const low = spark.length ? Math.min(...spark) : null;
  const high = spark.length ? Math.max(...spark) : null;
  return {
    at,
    price,
    range7d: (low != null && high != null && high > low)
      ? { low, high, positionPct: (price - low) / (high - low), pctOfHigh: price / high, pctAboveLow: price / low }
      : null,
    volatility: volatilityOf(spark),
    tokenChange24hPct: coin && coin.price_change_percentage_24h != null ? coin.price_change_percentage_24h : null,
    btcChange24hPct: benchmarkBtcChange24h != null ? benchmarkBtcChange24h : null,
    trendingRank: trendingRank != null ? trendingRank : null,
    equity,
    cash,
    plan: plan ? { targetPct: plan.targetPct ?? null, stopPct: plan.stopPct ?? null, trailingStopPct: plan.trailingStopPct ?? null } : null,
  };
}

module.exports = { buildSnapshot, sparkPrices, volatilityOf };
