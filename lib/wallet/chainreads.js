'use strict';
/**
 * Raw chain reads shared by the wallet-safety surfaces
 * (2026-12-18, jack-of-all-trades items 3 + 8). Everything here
 * is a READ over the RPC lanes the wallet data already rides
 * (Helius / QuickNode / Alchemy / public, in the client's own
 * order): token accounts by owner with their delegate fields,
 * a mint's largest accounts, a mint's supply. Nothing here
 * builds, signs, or sends a transaction — these lanes cannot
 * touch a wallet; they can only look at the chain and say what
 * they see, with the answering lane named as provenance.
 */
const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';

function createChainReads({ rpc } = {}) {
  if (!rpc || typeof rpc.call !== 'function') throw new Error('createChainReads needs an rpc client');

  /** Every token account the wallet owns, both token programs, parsed. */
  async function tokenAccounts(address) {
    const out = [];
    let lane = null;
    for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
      const { result, lane: used } = await rpc.call('getTokenAccountsByOwner', [
        address,
        { programId },
        { encoding: 'jsonParsed', commitment: 'confirmed' },
      ]);
      lane = used;
      for (const entry of (result && result.value) || []) {
        const info = entry.account && entry.account.data && entry.account.data.parsed && entry.account.data.parsed.info;
        if (!info) continue;
        const amt = info.tokenAmount || {};
        const delAmt = info.delegateAmount || null;
        out.push({
          tokenAccount: entry.pubkey,
          mint: info.mint,
          program: programId === TOKEN_PROGRAM_ID ? 'spl-token' : 'token-2022',
          amountUi: typeof amt.uiAmount === 'number' ? amt.uiAmount : null,
          decimals: typeof amt.decimals === 'number' ? amt.decimals : null,
          delegate: info.delegate || null,
          delegatedAmountUi: delAmt && typeof delAmt.uiAmount === 'number' ? delAmt.uiAmount : null,
          frozen: info.state === 'frozen',
        });
      }
    }
    return { accounts: out, lane };
  }

  /**
   * The approvals read: token accounts where a delegate is set.
   * A delegate can move up to the delegated amount without the
   * owner's signature — that is what an "approval" IS on Solana.
   * Exposure is graded plainly: a delegation covering the whole
   * balance is the dangerous shape (the classic drainer setup);
   * a partial one is capped at the delegated amount.
   */
  async function delegations(address) {
    const { accounts, lane } = await tokenAccounts(address);
    const exposed = accounts.filter((a) => a.delegate);
    const rows = exposed.map((a) => {
      const balance = a.amountUi || 0;
      const delegated = a.delegatedAmountUi != null ? a.delegatedAmountUi : balance;
      const coversAll = balance > 0 && delegated >= balance;
      return {
        mint: a.mint, tokenAccount: a.tokenAccount, program: a.program,
        delegate: a.delegate, balanceUi: a.amountUi, delegatedAmountUi: a.delegatedAmountUi,
        exposure: coversAll ? 'full-balance' : 'partial',
        note: coversAll
          ? 'This delegate can move the ENTIRE balance of this token account without your signature.'
          : 'This delegate can move up to the delegated amount without your signature.',
      };
    });
    return {
      address, lane, checkedAccounts: accounts.length, delegations: rows,
      note: 'Read-only: this app never transacts and cannot revoke anything. Revoking happens in your wallet (or a revoke tool you trust) — this read exists so you know what to revoke. A delegation is not proof of theft; routers and DEXs ask for them. It is proof that someone CAN move those tokens without asking you again.',
    };
  }

  /** A mint's largest token accounts (the RPC caps this at 20). */
  async function largestAccounts(mint) {
    const { result, lane } = await rpc.call('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
    const rows = ((result && result.value) || []).map((v) => ({
      tokenAccount: v.address, amountUi: typeof v.uiAmount === 'number' ? v.uiAmount : null,
      amountRaw: v.amount || null, decimals: typeof v.decimals === 'number' ? v.decimals : null,
    }));
    return { accounts: rows, lane };
  }

  /** A mint's supply, for holder-share arithmetic. */
  async function tokenSupply(mint) {
    const { result, lane } = await rpc.call('getTokenSupply', [mint, { commitment: 'confirmed' }]);
    const v = result && result.value;
    if (!v) return { supplyUi: null, decimals: null, lane };
    return { supplyUi: typeof v.uiAmount === 'number' ? v.uiAmount : null, decimals: typeof v.decimals === 'number' ? v.decimals : null, lane };
  }

  return { tokenAccounts, delegations, largestAccounts, tokenSupply };
}

module.exports = { createChainReads, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID };
