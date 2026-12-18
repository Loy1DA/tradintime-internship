'use strict';
/**
 * The multi-wallet portfolio (2026-12-18, jack-of-all-trades
 * item 6 — the Solana half; multi-chain waits on Eric's Mobula
 * key). A player rarely lives in one wallet: the Mirror reads
 * the proven wallet, and until now that was the whole story.
 * This module lets an account LINK further Solana wallets it
 * owns, and reads them as one book.
 *
 * Ownership is proven, never asserted: linking runs the linked
 * wallet through the same challenge/verify flow as sign-in
 * (proofs.verify), and the proof it mints is revoked on the
 * spot — it existed to prove the link, not to open a session.
 * The link list lives on the account, so this module never
 * creates an account: pre-season, an accountless wallet has
 * nothing to link to, and the creation gate is untouched.
 *
 * The combined view is arithmetic over the wallet lane's own
 * overviews: SOL summed, holdings merged by mint with amounts
 * summed, values summed only where every contributing holding
 * was priced (a partial sum is labeled with its priced count,
 * never dressed as a total). Each wallet also carries its own
 * Mirror read, side by side — habits are per-wallet facts, and
 * no combined "grade" is invented from them.
 */
const { AppError } = require('../errors');
const { isSolanaAddress } = require('../address');

const MAX_LINKS = 10;
const round2 = (n) => Math.round(n * 100) / 100;

function createPortfolio({ store, wallet, mirror, proofs, now = () => Date.now() } = {}) {
  function accountOrRefuse(address) {
    const account = store.getAccount(address);
    if (!account) throw new AppError('NOT_FOUND', 'no account yet — linking opens with your account');
    return account;
  }

  function linkedOf(account) {
    if (!Array.isArray(account.linkedWallets)) account.linkedWallets = [];
    return account.linkedWallets;
  }

  function link(address, { linkAddress, message, signature, domain } = {}) {
    const account = accountOrRefuse(address);
    if (!isSolanaAddress(linkAddress)) throw new AppError('INVALID_ADDRESS', 'the wallet to link must be a Solana address');
    if (linkAddress === address) throw new AppError('BAD_REQUEST', 'that is the wallet you are signed in with — it is already the primary');
    const linked = linkedOf(account);
    if (linked.some((l) => l.address === linkAddress)) throw new AppError('BAD_REQUEST', 'that wallet is already linked');
    if (linked.length >= MAX_LINKS) throw new AppError('BAD_REQUEST', `at most ${MAX_LINKS} linked wallets`);
    // The ownership proof: the linked wallet signs the same
    // challenge a sign-in would. The minted proof is revoked
    // immediately — it proved the link; it opens no session.
    const proven = proofs.verify({ address: linkAddress, message, signature });
    proofs.revoke(proven.token);
    linked.push({ address: linkAddress, linkedAt: now() });
    store.saveAccount();
    return { linkedWallets: linked.map((l) => l.address) };
  }

  function unlink(address, { linkAddress } = {}) {
    const account = accountOrRefuse(address);
    const linked = linkedOf(account);
    const next = linked.filter((l) => l.address !== linkAddress);
    if (next.length === linked.length) throw new AppError('NOT_FOUND', 'that wallet is not linked');
    account.linkedWallets = next;
    store.saveAccount();
    return { linkedWallets: next.map((l) => l.address) };
  }

  async function readOne(address, primary) {
    const row = { address, primary, overview: null, mirror: null, error: null };
    try { row.overview = await wallet.overview(address); } catch (e) { row.error = e.reason || e.message || 'wallet read failed'; return row; }
    try { row.mirror = await mirror.read(address); } catch { row.mirror = null; }
    return row;
  }

  async function read(address) {
    const account = store.getAccount(address);
    const linked = account ? linkedOf(account).map((l) => l.address) : [];
    const rows = [];
    rows.push(await readOne(address, true));
    for (const other of linked) rows.push(await readOne(other, false));

    let sol = 0; let solCount = 0;
    const byMint = new Map();
    for (const row of rows) {
      const ov = row.overview;
      if (!ov) continue;
      if (ov.balance && typeof ov.balance.sol === 'number') { sol += ov.balance.sol; solCount++; }
      for (const hd of ov.holdings || []) {
        const key = hd.mint || hd.symbol || 'unknown';
        const cur = byMint.get(key) || { mint: hd.mint || null, symbol: hd.symbol || null, name: hd.name || null, amount: 0, valueUsd: 0, pricedCount: 0, wallets: 0 };
        cur.amount += hd.amount || 0;
        if (hd.valueUsd != null) { cur.valueUsd += hd.valueUsd; cur.pricedCount++; }
        cur.wallets++;
        byMint.set(key, cur);
      }
    }
    const holdings = [...byMint.values()].map((hd) => ({
      mint: hd.mint, symbol: hd.symbol, name: hd.name,
      amount: Math.round(hd.amount * 1e6) / 1e6,
      // A merged value is only a value when every contributing
      // holding was priced; otherwise it is a partial sum and
      // is labeled with the count it covers.
      valueUsd: hd.pricedCount === hd.wallets ? round2(hd.valueUsd) : null,
      partialValueUsd: hd.pricedCount > 0 && hd.pricedCount < hd.wallets ? round2(hd.valueUsd) : null,
      pricedCount: hd.pricedCount, wallets: hd.wallets,
    })).sort((a, b) => b.amount - a.amount);
    const combinedValue = holdings.every((hd) => hd.valueUsd != null)
      ? round2(holdings.reduce((s, hd) => s + (hd.valueUsd || 0), 0)) : null;
    return {
      wallets: rows,
      combined: {
        walletCount: rows.length, sol: solCount ? Math.round(sol * 1e6) / 1e6 : null, solWallets: solCount,
        holdings, holdingsValueUsd: combinedValue,
        note: 'Combined across your proven wallets. A holding’s value shows only when every wallet’s piece of it was priced; otherwise the priced part is labeled partial. Mirror reads stay per wallet — habits are per-wallet facts.',
      },
    };
  }

  return { link, unlink, read };
}

module.exports = { createPortfolio, MAX_LINKS };
