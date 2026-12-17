'use strict';
/**
 * The Wallet Mirror — the placement read (RemBo's engine, on this
 * site). UvU is RemBo: the Mirror that grades real wallets is
 * TradINTime's own habit-grading desk — the same engine that
 * watches the intern's habits, known outside this building as
 * UvU Trades and at home, here, as RemBo. Inside MeMeMaRt
 * it is simply the Mirror, and it is part of applying: before Paper
 * Cycle 1 it is the one tool on the site that does real work —
 * everything else is the showroom.
 *
 * What this read IS, honestly (the honesty rule governs the whole
 * surface: a report that invents numbers is worse than one that
 * says a read is unavailable):
 *
 *   REAL — read from the chain through the wallet lane
 *   (lib/wallet/helius.js), for the proven address only:
 *     · the SOL balance and the token holdings count;
 *     · the last 30 days of signature-level activity (the lane's
 *       fixed discipline: 30 days / 300 signatures): how many
 *       transactions, how many FAILED on-chain and their share,
 *       how many distinct days the wallet was active, and when it
 *       was last active. These are facts, and the report shows
 *       them as facts — activity reads, not scores.
 *
 *   NOT READ HERE — and the report says so on its face:
 *     · the habit GRADE. The Mirror's grade (in UvU, where the
 *       engine reads parsed swap history) is computed from real
 *       SWAPS: opens, sizes, entry and exit prices. This site's
 *       wallet lane reads signatures, not swaps — a signature
 *       carries no size, no price, no direction — so the five
 *       habit inputs cannot be computed here, the 10+ opens
 *       anti-gaming floor cannot be evaluated, and the division
 *       sort the grade drives cannot be run. Rather than dress
 *       signature counts up as a grade, the report names the gap.
 *
 *   PLACEMENT — the ticket model (Eric's ruling, 2026-12-13):
 *     every graded wallet is placed; nobody is excluded for a bad
 *     grade. A wallet that takes this read is placed as an
 *     applicant for the founding cohort: its starting point is the
 *     INtuRnShIP at the INtUrNvIeW table, and its division sort
 *     waits on the swap-level grade above. Placement here never
 *     claims a division the read did not earn.
 */

const LOOKBACK_DAYS = 30;

/** Pure stats over the lane's activity entries (newest-first). */
function computeMirrorStats(activity, nowMs) {
  const entries = Array.isArray(activity) ? activity : [];
  const days = new Set();
  let failed = 0;
  let firstAt = null;
  let lastAt = null;
  for (const e of entries) {
    if (e.failed) failed++;
    if (e.blockTime) {
      const d = String(e.blockTime).slice(0, 10); // the UTC day of the entry
      days.add(d);
      if (!firstAt || e.blockTime < firstAt) firstAt = e.blockTime;
      if (!lastAt || e.blockTime > lastAt) lastAt = e.blockTime;
    }
  }
  const total = entries.length;
  return {
    windowDays: LOOKBACK_DAYS,
    transactions: total,
    failed,
    failedSharePct: total ? Math.round((failed / total) * 1000) / 10 : null,
    activeDays: days.size,
    firstAt,
    lastAt,
  };
}

/**
 * The full placement read for one proven address. `wallet` is the
 * wallet-data lane (overview is its whole interface). A degraded
 * activity section degrades the read — the report says the activity
 * read is unavailable rather than reading an empty list as a quiet
 * wallet. The balance is the lane's anchor: if it fails, the read
 * fails with it (the lane already throws UPSTREAM_ERROR there).
 */
function createMirror({ wallet, now = () => Date.now() }) {
  async function read(address) {
    const ov = await wallet.overview(address);
    const activityDegraded = (ov.degraded || []).includes('activity');
    const stats = activityDegraded ? null : computeMirrorStats(ov.activity, now());
    return {
      address,
      readAt: new Date(now()).toISOString(),
      balance: ov.balance,
      holdingsCount: ov.holdings.length,
      holdingsDegraded: (ov.degraded || []).includes('holdings'),
      sources: ov.sources,
      lookback: ov.lookback,
      activity: stats,
      // The placement, per the ticket model: placed as an
      // applicant; the division sort is the grade's job, and the
      // grade is not read on this site yet (see the header).
      placement: {
        placed: true,
        model: 'ticket',
        startingPoint: 'INtuRnShIP — the INtUrNvIeW table, Attempt 1',
        division: null,
        divisionNote: 'Divisions are sorted by the Mirror grade. The grade reads parsed swap history, which this site does not read yet — so no division is claimed here.',
      },
      grade: {
        available: false,
        note: 'The habit grade is not read on this site yet: it is computed from your real swaps (opens, sizes, entry and exit prices), and this site\'s wallet lane reads transaction signatures, not swaps. The activity reads above are everything the chain shows at signature level — shown as facts, never dressed up as a grade.',
        opensFloor: { required: 10, evaluable: false, note: 'The 10+ opens anti-gaming floor cannot be evaluated from signatures — a signature does not say whether it opened anything.' },
      },
    };
  }
  return { read };
}

module.exports = { createMirror, computeMirrorStats, LOOKBACK_DAYS };
