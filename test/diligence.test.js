'use strict';
/**
 * Baseline block 6 — the token due-diligence panel: holder
 * concentration + the full GoPlus flag list, LP lock, the insider
 * facts and the full RugCheck risk list, and dev history (the mint
 * authority and the tokens it created; renounced when the
 * authority is gone) — each section degrading independently, and
 * the route proof-gated.
 */
const { createHarness } = require('./harness');
const { createFixtureProvider } = require('../lib/marketdata');
const { createDiligence } = require('../lib/diligence');
const { buildApp, createServer } = require('../server');
const { makeWallet } = require('./util');

const MINT = 'So11111111111111111111111111111111111111112';

function lanes({ devCreated = null, authority = 'DevWa11et111111111111111111111111111111111' } = {}) {
  const market = createFixtureProvider({ now: () => 1 });
  market.setCoin('wrapped-sol', { price: 100, change24h: 1 });
  const rugcheck = {
    badgeForMint: async () => ({ level: 'good', score: 1, lpLockedPct: 62.5 }),
    insidersForMint: async () => ({
      networks: 2, wallets: 40, types: { transfer: 2 }, stillHeldPct: null, lpLockedPct: null,
      risks: [{ name: 'Mint Authority still enabled', level: 'warn' }],
    }),
  };
  const goplus = {
    signalForMint: async () => ({
      available: true, topHolderPct: 12.4, top10HolderPct: 41.2, holderCount: 900,
      flags: ['a', 'b', 'c'], flagsAll: ['a', 'b', 'c', 'd', 'e'],
    }),
  };
  const mintIndex = async () => [{ mint: MINT, name: 'wrapped-sol', symbol: 'wrap', marketCap: null }];
  const wallet = {
    mintInfo: async () => ({ mintAuthority: authority, freezeAuthority: null, decimals: 9, supply: 1 }),
    assetsByCreator: async () => devCreated,
  };
  return { market, rugcheck, goplus, mintIndex, wallet };
}

async function run() {
  const h = createHarness('diligence');

  {
    const d = createDiligence(lanes({ devCreated: [{ mint: 'TokA1111111111111111111111111111111111111', name: 'Earlier Token' }] }));
    const panel = await d.read('wrapped-sol');
    h.eq('the mint resolves through the index', panel.mint, MINT);
    h.eq('the LP lock comes from the badge when the report has none', panel.lpLockedPct, 62.5);
    h.eq('the GoPlus holder facts ride the panel', panel.goplus.top10HolderPct, 41.2);
    h.eq('the FULL GoPlus flag list rides, not the top-3 slice', panel.goplus.flagsAll.length, 5);
    h.eq('the insider facts ride the panel — counts, no percentage (Audit50)', panel.insiders.stillHeldPct, null);
    h.eq('…with the network count intact', panel.insiders.networks, 2);
    h.eq('the full RugCheck risk list rides the panel', panel.rugcheckRisks.length, 1);
    h.eq('the dev wallet is named', panel.dev.authority, 'DevWa11et111111111111111111111111111111111');
    h.eq('the dev’s earlier tokens are listed', panel.dev.createdTokens.length, 1);
    h.eq('no tracker voice without its key', panel.solanaTracker, null);
  }

  {
    const d = createDiligence(lanes({ authority: null }));
    const panel = await d.read('wrapped-sol');
    h.eq('a renounced authority reads as renounced', panel.dev.renounced, true);
    h.eq('no creations are invented for a renounced mint', panel.dev.createdTokens, null);
  }

  {
    // SolSniffer + Cielo (2026-12-17): both sections ride the
    // panel when their lanes are handed in, absent when not.
    const d = createDiligence({
      ...lanes({}),
      solsniffer: {
        tokenFacts: async () => ({
          snifscore: 87, highCount: 1, moderateCount: 2, lowCount: 3,
          mintDisabled: true, freezeDisabled: true, lpBurned: false, top10Holders: 41.2,
        }),
      },
      cielo: {
        tokenActivity: async () => ({
          swapCount: 20, buyCount: 12, sellCount: 8, distinctWallets: 15,
          totalUsd: 12345.5, newestTimestampMs: 1_700_000_000_000,
        }),
      },
    });
    const panel = await d.read('wrapped-sol');
    h.eq('the Snifscore rides the panel', panel.solsniffer.snifscore, 87);
    h.eq('…with its audit-indicator counts', panel.solsniffer.highCount, 1);
    h.eq('the Cielo activity rides the panel', panel.cielo.swapCount, 20);
    h.eq('…with its buy/sell split', panel.cielo.sellCount, 8);
    const bare = createDiligence(lanes({}));
    const barePanel = await bare.read('wrapped-sol');
    h.eq('no sniffer section without its lane', barePanel.solsniffer, null);
    h.eq('no cielo section without its lane', barePanel.cielo, null);
  }

  {
    // Every lane down: the panel degrades to honest nulls.
    const market = createFixtureProvider({ now: () => 1 });
    market.setCoin('calm', { price: 5, change24h: 0 });
    const d = createDiligence({ market, rugcheck: null, goplus: null, mintIndex: null, wallet: null });
    const panel = await d.read('calm');
    h.eq('an unresolvable mint leaves an honest empty panel', panel.mint, null);
    h.eq('no GoPlus section', panel.goplus, null);
    h.eq('no dev section', panel.dev, null);
    const missing = await d.read('nope');
    h.eq('an unknown coin reads found:false', missing.found, false);
  }

  // ---- Over HTTP: proof-gated, honest with no lanes configured -------------------
  {
    const app = buildApp({ marketKind: 'fixture', dataFile: null, season: { opensAt: 0 }, now: () => 1_700_000_000_000 });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const noProof = await fetch(`${base}/api/token/diligence?coinId=calm`);
      h.eq('the diligence route is proof-gated', noProof.status, 401);
      const wallet = makeWallet();
      const ch = await (await fetch(`${base}/api/auth/challenge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: wallet.address }) })).json();
      const ver = await fetch(`${base}/api/auth/verify`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: wallet.address, message: ch.message, signature: wallet.sign(ch.message) }),
      });
      const cookie = ver.headers.get('set-cookie').split(';')[0];
      const panel = await (await fetch(`${base}/api/token/diligence?coinId=calm`, { headers: { cookie } })).json();
      h.eq('the route answers with the panel shape', panel.coinId, 'calm');
      h.check('the shape carries every section', 'goplus' in panel && 'insiders' in panel && 'dev' in panel && 'solanaTracker' in panel && 'solsniffer' in panel && 'cielo' in panel);
      h.eq('…with the new sections null while unconfigured', panel.solsniffer, null);
      h.eq('…cielo likewise', panel.cielo, null);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
