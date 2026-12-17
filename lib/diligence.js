'use strict';
/**
 * The token due-diligence panel (baseline block 6): one read that
 * composes everything the desk already knows how to read about a
 * token into a single picture for the token page —
 *
 *   - holder concentration (GoPlus: top holder %, top-10 %,
 *     holder count, the FULL flag list);
 *   - LP lock (RugCheck — the badge's figure, or the full
 *     report's when the badge has none);
 *   - insider networks (the full report's facts, block 1);
 *   - the full RugCheck risk list (the same payload);
 *   - dev history: the mint's mint authority (the creator-side
 *     wallet the chain actually names) and the other tokens that
 *     authority created, read through the wallet lane's DAS —
 *     or, when the authority is renounced, that fact instead;
 *   - Solana Tracker's labelled classes, when its key is
 *     configured (block 8's lane; absent otherwise);
 *   - SolSniffer's Snifscore and audit-indicator counts, when
 *     its key is configured (2026-12-17; diligence-only by
 *     budget — its 100 free calls a month are spent here, never
 *     on market rows; absent otherwise);
 *   - Cielo's recent-activity read for the token — the swaps in
 *     its returned window, buys / sells, distinct wallets, USD
 *     moved — when its key is configured (2026-12-17; absent
 *     otherwise).
 *
 * Every section degrades independently and honestly: a lane with
 * no report contributes null, never a guess, and the panel the
 * client renders names each number's source. Mint resolution is
 * the safety lanes' own rule — a VERIFIED mint through the
 * Jupiter index (resolveMint), never a badge by symbol alone.
 * The full RugCheck report is fetched only here / at ticket open
 * (its 6h cache is shared with the ticket's insider read).
 */
const { resolveMint } = require('./safety/rugcheck');

function createDiligence({ market, rugcheck = null, goplus = null, mintIndex = null, wallet = null, solanaTracker = null, solsniffer = null, cielo = null }) {
  async function read(coinId) {
    const out = {
      coinId, found: false, mint: null,
      lpLockedPct: null, goplus: null, insiders: null, rugcheckRisks: null,
      dev: null, solanaTracker: null, solsniffer: null, cielo: null,
    };
    let row = null;
    try { row = await market.getCoin(coinId); } catch { row = null; }
    if (!row) return out;
    out.found = true;

    let mint = null;
    if (mintIndex) {
      try { mint = resolveMint(row, await mintIndex()) || null; } catch { mint = null; }
    }
    if (!mint && row.id && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.id)) mint = row.id;
    out.mint = mint;
    if (!mint) return out;

    const [badge, signal, facts, sniff, activity] = await Promise.all([
      rugcheck && typeof rugcheck.badgeForMint === 'function'
        ? rugcheck.badgeForMint(mint).catch(() => null) : Promise.resolve(null),
      goplus && typeof goplus.signalForMint === 'function'
        ? goplus.signalForMint(mint).catch(() => null) : Promise.resolve(null),
      rugcheck && typeof rugcheck.insidersForMint === 'function'
        ? rugcheck.insidersForMint(mint).catch(() => null) : Promise.resolve(null),
      solsniffer && typeof solsniffer.tokenFacts === 'function'
        ? solsniffer.tokenFacts(mint).catch(() => null) : Promise.resolve(null),
      cielo && typeof cielo.tokenActivity === 'function'
        ? cielo.tokenActivity(mint).catch(() => null) : Promise.resolve(null),
    ]);
    if (sniff) out.solsniffer = sniff;
    if (activity) out.cielo = activity;
    if (signal) {
      out.goplus = {
        topHolderPct: signal.topHolderPct ?? null,
        top10HolderPct: signal.top10HolderPct ?? null,
        holderCount: signal.holderCount ?? null,
        flagsAll: signal.flagsAll || signal.flags || [],
        stale: Boolean(signal.stale),
      };
    }
    if (facts) {
      if (facts.networks) out.insiders = facts;
      if (Array.isArray(facts.risks) && facts.risks.length) out.rugcheckRisks = facts.risks;
      if (facts.lpLockedPct != null) out.lpLockedPct = facts.lpLockedPct;
    }
    if (out.lpLockedPct == null && badge && badge.lpLockedPct != null) out.lpLockedPct = badge.lpLockedPct;

    // Dev history: the mint authority is the creator-side wallet
    // the chain names. DAS reads what it created; plain RPC can
    // name the authority but not its creations — createdTokens
    // stays null there ("not readable on the configured lanes"),
    // never an invented empty list.
    if (wallet && typeof wallet.mintInfo === 'function') {
      try {
        const info = await wallet.mintInfo(mint);
        if (info) {
          if (info.mintAuthority) {
            let createdTokens = null;
            if (typeof wallet.assetsByCreator === 'function') {
              try { createdTokens = await wallet.assetsByCreator(info.mintAuthority); } catch { createdTokens = null; }
            }
            out.dev = { authority: info.mintAuthority, createdTokens, renounced: false };
          } else {
            out.dev = { authority: null, createdTokens: null, renounced: true };
          }
        }
      } catch { /* the dev section degrades alone */ }
    }

    if (solanaTracker && typeof solanaTracker.tokenFacts === 'function') {
      try { out.solanaTracker = await solanaTracker.tokenFacts(mint); } catch { out.solanaTracker = null; }
    }
    return out;
  }

  return { read };
}

module.exports = { createDiligence };
