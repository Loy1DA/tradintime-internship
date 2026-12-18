'use strict';
/**
 * The formatted tax summary (2026-12-18, jack-of-all-trades
 * item 2). The CSV/JSON ledger export already existed (baseline
 * block 7); what a trader actually needs at tax time — and what
 * a records page owes them year-round — is the summary the raw
 * ledger implies: per calendar year, what was sold, what it
 * cost, and what was made or lost, with wins and losses counted
 * separately because tax law treats them separately.
 *
 * Built ONLY from close records: a close's `sizeUsd` is the
 * proceeds of the fraction sold and its `pnl` the realized gain
 * on it, so cost basis is proceeds − pnl by construction — the
 * same numbers the ledger carries, never a second accounting.
 * Paper trading: this is a records view of the paper ledger,
 * labeled as such on its face; it is not tax advice and says so.
 *
 * Years are UTC calendar years (the ledger's own timestamps are
 * epoch ms; a trader near a year boundary should read the CSV
 * for exact lots — the summary names its convention).
 */
const round2 = (n) => Math.round(n * 100) / 100;

function summarizeTrades(trades = []) {
  const years = new Map();
  let opens = 0;
  for (const t of trades) {
    if (t.type === 'open') { opens++; continue; }
    if (t.type !== 'close') continue;
    const year = new Date(t.ts).getUTCFullYear();
    if (!years.has(year)) {
      years.set(year, {
        year, closes: 0, wins: 0, losses: 0, breakeven: 0,
        proceeds: 0, costBasis: 0, realizedPnl: 0,
        grossGains: 0, grossLosses: 0, bestClose: null, worstClose: null,
      });
    }
    const y = years.get(year);
    const pnl = typeof t.pnl === 'number' ? t.pnl : 0;
    const proceeds = typeof t.sizeUsd === 'number' ? t.sizeUsd : 0;
    y.closes++;
    if (pnl > 0) { y.wins++; y.grossGains += pnl; } else if (pnl < 0) { y.losses++; y.grossLosses += pnl; } else y.breakeven++;
    y.proceeds += proceeds;
    y.costBasis += proceeds - pnl;
    y.realizedPnl += pnl;
    const entry = { coinId: t.coinId, symbol: t.symbol || t.coinId, pnl: round2(pnl), ts: t.ts };
    if (!y.bestClose || pnl > y.bestClose.pnl) y.bestClose = entry;
    if (!y.worstClose || pnl < y.worstClose.pnl) y.worstClose = entry;
  }
  const out = [...years.values()].sort((a, b) => b.year - a.year).map((y) => ({
    ...y,
    proceeds: round2(y.proceeds), costBasis: round2(y.costBasis),
    realizedPnl: round2(y.realizedPnl), grossGains: round2(y.grossGains), grossLosses: round2(y.grossLosses),
    winRatePct: y.closes ? Math.round((y.wins / y.closes) * 1000) / 10 : null,
  }));
  const totals = out.reduce((acc, y) => ({
    closes: acc.closes + y.closes, wins: acc.wins + y.wins, losses: acc.losses + y.losses,
    proceeds: round2(acc.proceeds + y.proceeds), costBasis: round2(acc.costBasis + y.costBasis),
    realizedPnl: round2(acc.realizedPnl + y.realizedPnl),
  }), { closes: 0, wins: 0, losses: 0, proceeds: 0, costBasis: 0, realizedPnl: 0 });
  return {
    years: out, totals, opens,
    note: 'Paper ledger summary — realized closes only, UTC calendar years, cost basis derived as proceeds minus realized P&L from the same records the CSV export carries. Records, not tax advice.',
  };
}

/** The summary as a plain-text document a trader can file. */
function formatTaxSummary(summary, address) {
  const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`;
  const lines = [
    'TradINTime — paper trading records summary',
    `Wallet: ${address}`,
    `Generated: ${new Date().toISOString()}`,
    '',
    summary.note,
    '',
  ];
  if (!summary.years.length) lines.push('No closed trades yet — nothing realized to summarize.');
  for (const y of summary.years) {
    lines.push(
      `${y.year}: ${y.closes} close(s) — ${y.wins} win(s), ${y.losses} loss(es)${y.breakeven ? `, ${y.breakeven} breakeven` : ''}`,
      `  Proceeds ${money(y.proceeds)} · Cost basis ${money(y.costBasis)} · Realized ${money(y.realizedPnl)} (gains ${money(y.grossGains)}, losses ${money(y.grossLosses)})`,
    );
    if (y.bestClose) lines.push(`  Best close: ${y.bestClose.symbol} ${money(y.bestClose.pnl)} · Worst close: ${y.worstClose.symbol} ${money(y.worstClose.pnl)}`);
  }
  lines.push('', `All years: ${summary.totals.closes} close(s) · Realized ${money(summary.totals.realizedPnl)} · ${summary.opens} open record(s) in the ledger.`);
  return lines.join('\n') + '\n';
}

module.exports = { summarizeTrades, formatTaxSummary };
