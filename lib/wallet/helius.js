'use strict';
/**
 * Wallet data lane (Workstream B, step 2 — spec B2).
 *
 * Sign-in (lib/wallet/providers.js) ends at a proven Solana address;
 * this lane only READS for that address — it never signs, never
 * sends, and never accepts an address from a request. server.js
 * hands it the session-proven address and nothing else, so reading
 * another player's wallet is impossible by construction.
 *
 * What it reads, for the proven address only:
 *   - SOL balance (getBalance, through the RPC failover chain);
 *   - token holdings — Helius DAS getAssetsByOwner when the Helius
 *     lane is configured (it carries symbols and names), degrading
 *     to plain getTokenAccountsByOwner through the chain when DAS
 *     is off or errors: mint and amount are still true, symbol and
 *     name are honestly null rather than guessed;
 *   - recent transaction history (getSignaturesForAddress) under
 *     a fixed lookback discipline: at most 30 days back and at most
 *     300 signatures, whichever comes first, so a busy wallet can
 *     never burn the free tier's credits.
 *
 * Shaped like lib/wallet/privy.js: zero dependencies, fetchImpl
 * injectable, every failure an AppError with its own code. The
 * balance is the anchor read — if every RPC lane fails it, the
 * overview fails with UPSTREAM_ERROR rather than inventing a
 * number. Holdings and activity degrade instead: an empty section
 * plus its name in `degraded`, never a fabricated row.
 */
const { AppError } = require('../errors');
const { isSolanaAddress } = require('../address');
const { createRpcClient } = require('./rpc');

const LOOKBACK_DAYS = 30;
const LOOKBACK_MS = LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
const MAX_SIGNATURES = 300;
const SIG_PAGE = 100; // getSignaturesForAddress page size for the walk
const LAMPORTS_PER_SOL = 1_000_000_000;
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const DAS_PAGE_LIMIT = 100;

function uiAmount(raw, decimals) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const d = Number.isInteger(decimals) && decimals >= 0 ? decimals : 0;
  return n / (10 ** d);
}

/** DAS getAssetsByOwner items → normalized holdings (fungible, non-zero only). */
function normalizeDasHoldings(result) {
  const items = (result && Array.isArray(result.items)) ? result.items : [];
  const out = [];
  for (const item of items) {
    const ti = item && item.token_info;
    if (!ti || ti.balance == null) continue; // no token_info → not a fungible holding
    const amount = uiAmount(ti.balance, ti.decimals);
    if (amount == null || amount <= 0) continue;
    const meta = (item.content && item.content.metadata) || {};
    // DAS prices the holding in the same payload (§2 #8): the
    // price was always in token_info.price_info and the wallet
    // panel never read it. Surfaced when present; a holding DAS
    // did not price stays unpriced (null), never estimated.
    const priceInfo = ti.price_info && typeof ti.price_info === 'object' ? ti.price_info : null;
    const pricePerToken = priceInfo && Number.isFinite(Number(priceInfo.price_per_token)) && Number(priceInfo.price_per_token) > 0
      ? Number(priceInfo.price_per_token) : null;
    out.push({
      mint: typeof item.id === 'string' ? item.id : null,
      symbol: ti.symbol || meta.symbol || null,
      name: meta.name || null,
      amount,
      decimals: Number.isInteger(ti.decimals) ? ti.decimals : null,
      pricePerToken,
      valueUsd: pricePerToken != null ? Math.round(amount * pricePerToken * 100) / 100 : null,
      source: 'helius-das',
    });
  }
  return out;
}

/** getTokenAccountsByOwner (jsonParsed) → normalized holdings. No symbols on plain RPC. */
function normalizeTokenAccounts(result) {
  const accounts = (result && Array.isArray(result.value)) ? result.value : [];
  const out = [];
  for (const acct of accounts) {
    const info = acct && acct.account && acct.account.data && acct.account.data.parsed && acct.account.data.parsed.info;
    if (!info || !info.tokenAmount) continue;
    const amount = Number(info.tokenAmount.uiAmount);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    out.push({
      mint: typeof info.mint === 'string' ? info.mint : null,
      symbol: null,
      name: null,
      amount,
      decimals: Number.isInteger(info.tokenAmount.decimals) ? info.tokenAmount.decimals : null,
      source: 'token-accounts',
    });
  }
  return out;
}

function createWalletData({
  heliusApiKey = null,
  quicknodeUrl = null,
  alchemyApiKey = null,
  rpcUrl = null,
  fetchImpl = null,
  now = () => Date.now(),
  rpc = null,
  timeoutMs,
} = {}) {
  const client = rpc || createRpcClient({ heliusApiKey, quicknodeUrl, alchemyApiKey, rpcUrl, fetchImpl, now, timeoutMs });

  async function readBalance(address) {
    const { result, lane } = await client.call('getBalance', [address, { commitment: 'confirmed' }]);
    const lamports = result && typeof result.value === 'number' ? result.value : null;
    if (lamports == null) throw new AppError('UPSTREAM_ERROR', 'the RPC lanes returned no balance');
    return { lamports, sol: lamports / LAMPORTS_PER_SOL, lane };
  }

  async function readHoldings(address) {
    // DAS first when Helius is configured — it knows symbols and names.
    try {
      const result = await client.callLane('helius', 'getAssetsByOwner', {
        ownerAddress: address, page: 1, limit: DAS_PAGE_LIMIT,
      });
      return { holdings: normalizeDasHoldings(result), lane: 'helius' };
    } catch (_) { /* DAS off or down → plain token accounts through the chain */ }
    const { result, lane } = await client.call('getTokenAccountsByOwner', [
      address,
      { programId: TOKEN_PROGRAM_ID },
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ]);
    return { holdings: normalizeTokenAccounts(result), lane };
  }

  /**
   * Signature history under the cap: pages walk backwards until the
   * 30-day boundary, the 300-signature ceiling, or the end of the
   * wallet's history — whichever comes first.
   */
  async function readActivity(address) {
    const cutoffMs = now() - LOOKBACK_MS;
    const entries = [];
    let before;
    let lane = null;
    let capped = false;
    while (entries.length < MAX_SIGNATURES) {
      const limit = Math.min(SIG_PAGE, MAX_SIGNATURES - entries.length);
      const opts = { limit, commitment: 'confirmed' };
      if (before) opts.before = before;
      const page = await client.call('getSignaturesForAddress', [address, opts]);
      lane = page.lane;
      const sigs = Array.isArray(page.result) ? page.result : [];
      if (!sigs.length) break;
      let hitBoundary = false;
      for (const s of sigs) {
        const t = typeof s.blockTime === 'number' ? s.blockTime * 1000 : null;
        if (t != null && t < cutoffMs) { hitBoundary = true; break; }
        entries.push({
          signature: s.signature,
          slot: typeof s.slot === 'number' ? s.slot : null,
          blockTime: t != null ? new Date(t).toISOString() : null,
          failed: Boolean(s.err),
        });
      }
      if (hitBoundary) { capped = true; break; }
      if (entries.length >= MAX_SIGNATURES) { capped = sigs.length === limit; break; }
      if (sigs.length < limit) break; // history exhausted
      before = sigs[sigs.length - 1].signature;
    }
    return { activity: entries, lane, capped };
  }

  /**
   * The full read for one proven address. Holdings sort by amount,
   * activity newest-first (the RPC's own order). `sources` names the
   * lane that served each section — provenance, per section.
   */
  async function overview(address) {
    if (!isSolanaAddress(address)) throw new AppError('INVALID_ADDRESS');
    const balance = await readBalance(address); // anchor read: all lanes down → UPSTREAM_ERROR
    const degraded = [];
    let holdings = [];
    let holdingsLane = null;
    try {
      const r = await readHoldings(address);
      holdings = r.holdings;
      holdingsLane = r.lane;
    } catch (_) { degraded.push('holdings'); }
    let activity = [];
    let activityLane = null;
    let activityCapped = false;
    try {
      const r = await readActivity(address);
      activity = r.activity;
      activityLane = r.lane;
      activityCapped = r.capped;
    } catch (_) { degraded.push('activity'); }
    holdings.sort((a, b) => b.amount - a.amount);
    // The priced-holdings total (§2 #8): only holdings DAS priced
    // are summed, and the count rides along so the panel can say
    // "across the N holdings with a known price" instead of
    // dressing a partial sum up as the wallet's whole value.
    const priced = holdings.filter((x) => x.valueUsd != null);
    return {
      address,
      balance: { lamports: balance.lamports, sol: balance.sol },
      holdings,
      holdingsValueUsd: priced.length ? Math.round(priced.reduce((s, x) => s + x.valueUsd, 0) * 100) / 100 : null,
      holdingsPriced: priced.length,
      activity,
      sources: { balance: balance.lane, holdings: holdingsLane, activity: activityLane },
      lookback: { days: LOOKBACK_DAYS, maxSignatures: MAX_SIGNATURES, capped: activityCapped },
      degraded,
    };
  }

  /**
   * The newest signatures for an address (the alert engine's
   * wallet-activity cursor read): a shallow page, newest first,
   * through the same RPC failover chain. Throws like the chain
   * does when every lane is down — the caller degrades.
   */
  async function latestSignatures(address, limit = 10) {
    const { result } = await client.call('getSignaturesForAddress', [
      address, { limit, commitment: 'confirmed' },
    ]);
    return (Array.isArray(result) ? result : []).map((s) => ({
      signature: s.signature,
      blockTime: typeof s.blockTime === 'number' ? s.blockTime * 1000 : null,
      failed: Boolean(s.err),
    }));
  }

  /**
   * A mint's mint authority (the creator-side wallet the desk can
   * actually name): the SPL mint account's parsed info, through
   * the RPC chain. Null when the read fails or the mint carries
   * no authority (renounced mints have none — that IS the answer,
   * returned as { authority: null, renounced: true } upstream by
   * the diligence module distinguishing a failed read).
   */
  async function mintInfo(mint) {
    const { result } = await client.call('getAccountInfo', [
      mint, { encoding: 'jsonParsed', commitment: 'confirmed' },
    ]);
    const info = result && result.value && result.value.data && result.value.data.parsed
      ? result.value.data.parsed.info : null;
    if (!info) return null;
    return {
      mintAuthority: typeof info.mintAuthority === 'string' ? info.mintAuthority : null,
      freezeAuthority: typeof info.freezeAuthority === 'string' ? info.freezeAuthority : null,
      decimals: Number.isInteger(info.decimals) ? info.decimals : null,
      supply: info.supply != null ? String(info.supply) : null,
    };
  }

  /**
   * Assets created by a wallet, via Helius DAS getAssetsByCreator
   * (Helius lane only — the plain-RPC fallback has no such read,
   * and the caller treats a throw as "not readable here"). Returns
   * the created assets' identities, fungible and not, capped.
   */
  async function assetsByCreator(creatorAddress, limit = 50) {
    const result = await client.callLane('helius', 'getAssetsByCreator', {
      creatorAddress, page: 1, limit,
    });
    const items = (result && Array.isArray(result.items)) ? result.items : [];
    return items.map((item) => {
      const meta = (item && item.content && item.content.metadata) || {};
      const ti = (item && item.token_info) || {};
      return {
        mint: typeof item.id === 'string' ? item.id : null,
        name: meta.name || null,
        symbol: ti.symbol || meta.symbol || null,
      };
    }).filter((x) => x.mint);
  }

  return { overview, latestSignatures, mintInfo, assetsByCreator, health: () => client.health(), rpcLanes: () => client.lanes() };
}

module.exports = {
  createWalletData, normalizeDasHoldings, normalizeTokenAccounts,
  LOOKBACK_DAYS, LOOKBACK_MS, MAX_SIGNATURES, SIG_PAGE, LAMPORTS_PER_SOL,
};
