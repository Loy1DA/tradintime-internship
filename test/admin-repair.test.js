'use strict';
/**
 * Operator repair route (POST /api/admin/repair-duplicate-close):
 * the single token-gated exception to the append-only trade log,
 * built for the double-sell race that 621e559 closed. It must not
 * exist without BACKUP_TOKEN, must not answer without the token,
 * must repair exactly the duplicate-close signature (and land cash
 * exactly on the caller's expected figure), must refuse everything
 * else without touching state, must snapshot before it mutates, and
 * must never run twice. All against a temp state file seeded with
 * the shape of Eric's live 2026-12-15 attempt — no live disk, no
 * live token, ever.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHarness } = require('./harness');
const { snapshotsDir, listSnapshots } = require('../lib/backups');
const { buildApp, createServer } = require('../server');

const ADDR = 'EricTestAddr1111111111111111111111111111111';
const BYSTANDER = 'BystanderAddr222222222222222222222222222222';
const QTY = 7500 / 721.67;

function closeRecord(id, seq, ts) {
  return {
    id, seq, attempt: 1, ts, type: 'close', coinId: 'binancecoin', symbol: 'bnb', name: 'BNB',
    sizeUsd: 7500, price: 721.67, qty: QTY, sellPct: 100, fullExit: true,
    entrySizeUsd: 7500, pnl: 0, holdMs: 500000,
    plan: { targetPct: 0.1, stopPct: -0.02 }, planVerdict: 'on plan',
    snapshot: { at: ts, price: 721.67 }, findings: [],
  };
}

function seededState() {
  return {
    accounts: {
      [ADDR]: {
        address: ADDR, createdAt: 1000, status: 'intern', attempt: 1, attemptStartedAt: 1000,
        cash: 17500, realized: 0, positions: [], grade: null,
        trades: [
          {
            id: 'tr_1_1', seq: 1, attempt: 1, ts: 2000, type: 'open', coinId: 'binancecoin',
            symbol: 'bnb', name: 'BNB', sizeUsd: 7500, price: 721.67, qty: QTY,
            plan: { targetPct: 0.1, stopPct: -0.02 }, snapshot: { at: 2000, price: 721.67 }, findings: [],
          },
          closeRecord('tr_1_2', 2, 3000),
          closeRecord('tr_1_3', 3, 3004),
        ],
      },
      [BYSTANDER]: {
        address: BYSTANDER, createdAt: 1000, status: 'intern', attempt: 1, attemptStartedAt: 1000,
        cash: 9000, realized: -100, positions: [], grade: null,
        trades: [
          {
            id: 'tr_1_1', seq: 1, attempt: 1, ts: 2500, type: 'open', coinId: 'solana',
            symbol: 'sol', name: 'Solana', sizeUsd: 1000, price: 200, qty: 5,
            plan: null, snapshot: { at: 2500, price: 200 }, findings: [],
          },
        ],
      },
    },
  };
}

async function run() {
  const h = createHarness('admin-repair');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-repair-test-'));
  const file = path.join(dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify(seededState()));
  const bystanderBefore = JSON.stringify(seededState().accounts[BYSTANDER]);

  const app = buildApp({ marketKind: 'fixture', dataFile: file });
  const server = createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const savedToken = process.env.BACKUP_TOKEN;
  const post = (body, headers = {}) => fetch(base + '/api/admin/repair-duplicate-close', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const repair = { address: ADDR, tradeId: 'tr_1_3', expectedCash: 10000 };
  try {
    // --- the route does not exist without the token configured ---
    delete process.env.BACKUP_TOKEN;
    const off = await post(repair, { authorization: 'Bearer anything' });
    h.eq('no BACKUP_TOKEN: route is 404', off.status, 404);
    await off.text();

    process.env.BACKUP_TOKEN = 'test-backup-token';
    const noHeader = await post(repair);
    h.eq('token set but not presented: 401', noHeader.status, 401);
    await noHeader.text();
    const wrong = await post(repair, { authorization: 'Bearer wrong-token' });
    h.eq('wrong bearer token: 401', wrong.status, 401);
    await wrong.text();

    // --- refusals move nothing ---
    const auth = { authorization: 'Bearer test-backup-token' };
    const badCash = await post({ ...repair, expectedCash: 9999 }, auth);
    h.eq('wrong expectedCash: refused 409', badCash.status, 409);
    await badCash.text();
    const legitClose = await post({ ...repair, tradeId: 'tr_1_2' }, auth);
    h.eq('the legitimate close (prev is an open): refused 409', legitClose.status, 409);
    await legitClose.text();
    const noAccount = await post({ ...repair, address: 'NobodyHere' }, auth);
    h.eq('unknown account: 404', noAccount.status, 404);
    await noAccount.text();
    let disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    h.eq('refusals left cash untouched', disk.accounts[ADDR].cash, 17500);
    h.eq('refusals left all 3 records in place', disk.accounts[ADDR].trades.length, 3);

    // --- the repair itself ---
    const res = await post(repair, auth);
    h.eq('repair answers 200', res.status, 200);
    const out = await res.json();
    h.eq('removed record is the phantom close', out.removedTradeId, 'tr_1_3');
    h.eq('reversed proceeds are the phantom credit', out.reversedProceeds, 7500);
    h.eq('cash before', out.cashBefore, 17500);
    h.eq('cash after is exactly $10,000', out.cashAfter, 10000);
    h.eq('realized P&L untouched', out.realized, 0);
    h.eq('two trade records remain', out.tradesRemaining, 2);
    h.eq('no positions open', out.positionsOpen, 0);

    // --- persisted, not just in memory ---
    disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    h.eq('disk cash is $10,000', disk.accounts[ADDR].cash, 10000);
    h.eq('disk holds exactly the open + the one close',
      disk.accounts[ADDR].trades.map((t) => t.id).join(','), 'tr_1_1,tr_1_2');
    h.eq('the bystander account is byte-identical', JSON.stringify(disk.accounts[BYSTANDER]), bystanderBefore);

    // --- the evidence snapshot was taken before the mutation ---
    const pre = listSnapshots(snapshotsDir(file)).filter((s) => s.kind === 'premigration');
    h.eq('one premigration snapshot exists', pre.length, 1);
    const snap = JSON.parse(fs.readFileSync(pre[0].path, 'utf8'));
    h.eq('the snapshot preserves the phantom record', snap.accounts[ADDR].trades.length, 3);
    h.eq('the snapshot preserves the phantom cash', snap.accounts[ADDR].cash, 17500);

    // --- it can never run twice ---
    const again = await post(repair, auth);
    h.eq('second identical call: 404, record already gone', again.status, 404);
    await again.text();
    disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    h.eq('cash still $10,000 after the repeat attempt', disk.accounts[ADDR].cash, 10000);
  } finally {
    if (savedToken === undefined) delete process.env.BACKUP_TOKEN; else process.env.BACKUP_TOKEN = savedToken;
    await new Promise((r) => server.close(r));
  }
  return h.done();
}

module.exports = { run };
