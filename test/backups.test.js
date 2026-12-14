'use strict';
/**
 * State backups (lib/backups.js + the store's boot snapshot + the
 * token-gated export route): snapshots are atomic copies of valid
 * state only, rotation is bounded per kind, the scheduler arms an
 * hourly and a daily, a corrupt file still refuses to boot, and the
 * export route does not exist without BACKUP_TOKEN and does not
 * answer without the token. All against temp dirs and a fake clock —
 * no live disk, no live token, ever.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHarness } = require('./harness');
const {
  RETENTION, snapshotsDir, listSnapshots, takeSnapshot,
  snapshotBeforeMigration, createBackupScheduler,
} = require('../lib/backups');
const { createStore } = require('../lib/store');
const { buildApp, createServer } = require('../server');

const T0 = Date.UTC(2026, 11, 14, 12, 0, 0); // 2026-12-14T12:00:00.000Z
const HOUR = 60 * 60 * 1000;
const VALID = JSON.stringify({ accounts: { AddrA: { address: 'AddrA', trades: [] } } });

function tmpState(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backups-test-'));
  const file = path.join(dir, 'state.json');
  if (contents !== undefined) fs.writeFileSync(file, contents);
  return { dir, file };
}
const ofKind = (file, kind) => listSnapshots(snapshotsDir(file)).filter((s) => s.kind === kind);

async function run() {
  const h = createHarness('backups');
  delete process.env.BACKUP_SNAPSHOTS;

  // --- a snapshot is a faithful, atomic copy of valid state ---
  {
    const { dir, file } = tmpState(VALID);
    let t = T0;
    const out = takeSnapshot({ file, kind: 'hourly', now: () => t });
    h.check('snapshot of a valid file is written', Boolean(out) && fs.existsSync(out));
    h.eq('snapshot content matches the state file', fs.readFileSync(out, 'utf8'), VALID);
    h.eq('one hourly snapshot is listed', ofKind(file, 'hourly').length, 1);
    h.eq('no temp files are left behind', fs.readdirSync(path.join(dir, 'snapshots')).filter((n) => n.includes('.tmp-')).length, 0);
  }

  // --- nothing safe to snapshot: missing or corrupt source ---
  {
    const missing = tmpState(undefined);
    h.eq('missing state file snapshots to null', takeSnapshot({ file: missing.file, now: () => T0 }), null);
    const corrupt = tmpState('{not json');
    h.eq('corrupt state file snapshots to null', takeSnapshot({ file: corrupt.file, now: () => T0 }), null);
    h.eq('a corrupt file produces no snapshots', listSnapshots(snapshotsDir(corrupt.file)).length, 0);
  }

  // --- the pre-migration snapshot has its own kind ---
  {
    const { file } = tmpState(VALID);
    const out = snapshotBeforeMigration({ file, now: () => T0 });
    h.check('snapshotBeforeMigration writes a premigration snapshot', Boolean(out) && ofKind(file, 'premigration').length === 1);
  }

  // --- rotation is bounded per kind, newest survive ---
  {
    const { file } = tmpState(VALID);
    let t = T0;
    for (let i = 0; i < RETENTION.hourly + 6; i++) { takeSnapshot({ file, kind: 'hourly', now: () => t }); t += HOUR; }
    const hourly = ofKind(file, 'hourly');
    h.eq(`hourly rotation keeps ${RETENTION.hourly}`, hourly.length, RETENTION.hourly);
    h.eq('the newest hourly is the last one taken', hourly[hourly.length - 1].ms, t - HOUR);

    t = T0;
    for (let i = 0; i < RETENTION.daily + 3; i++) { takeSnapshot({ file, kind: 'daily', now: () => t }); t += 24 * HOUR; }
    h.eq(`daily rotation keeps ${RETENTION.daily}`, ofKind(file, 'daily').length, RETENTION.daily);

    t = T0;
    for (let i = 0; i < RETENTION.premigration + 2; i++) { takeSnapshot({ file, kind: 'premigration', now: () => t }); t += 60 * 1000; }
    h.eq(`premigration rotation keeps ${RETENTION.premigration}`, ofKind(file, 'premigration').length, RETENTION.premigration);
  }

  // --- the scheduler arms an hourly and a daily, no more often ---
  {
    const { file } = tmpState(VALID);
    let t = T0;
    const sched = createBackupScheduler({ file, now: () => t, tickMs: 10 * 60 * 1000 });
    sched.tick();
    h.eq('first tick takes an hourly', ofKind(file, 'hourly').length, 1);
    h.eq('first tick takes the daily', ofKind(file, 'daily').length, 1);
    t += 30 * 60 * 1000; sched.tick();
    h.eq('no second hourly inside the hour', ofKind(file, 'hourly').length, 1);
    t += 31 * 60 * 1000; sched.tick();
    h.eq('an hourly lands once the hour has passed', ofKind(file, 'hourly').length, 2);
    h.eq('still one daily on the same UTC day', ofKind(file, 'daily').length, 1);
    t += 24 * HOUR; sched.tick();
    h.eq('a new UTC day gets its daily', ofKind(file, 'daily').length, 2);
  }

  // --- the store snapshots at boot; corruption still refuses ---
  {
    const { file } = tmpState(VALID);
    const store = createStore({ file, now: () => T0 });
    h.eq('booting over an existing file takes a boot snapshot', ofKind(file, 'boot').length, 1);
    h.check('the account survives the boot', store.getAccount('AddrA') !== null);
    const corrupt = tmpState('{"accounts":');
    await h.throws('a corrupt state file still refuses to boot', () => createStore({ file: corrupt.file, now: () => T0 }));
  }

  // --- the export route: absent without a token, gated with one ---
  {
    const { file } = tmpState(VALID);
    const app = buildApp({ marketKind: 'fixture', dataFile: file });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const savedToken = process.env.BACKUP_TOKEN;
    try {
      delete process.env.BACKUP_TOKEN;
      const off = await fetch(base + '/api/admin/state-export');
      h.eq('no BACKUP_TOKEN: the export route does not exist', off.status, 404);
      await off.text();

      process.env.BACKUP_TOKEN = 'test-backup-token';
      const noHeader = await fetch(base + '/api/admin/state-export');
      h.eq('token set but not presented: 401', noHeader.status, 401);
      await noHeader.text();
      const wrong = await fetch(base + '/api/admin/state-export', { headers: { authorization: 'Bearer wrong-token-value' } });
      h.eq('wrong bearer token: 401', wrong.status, 401);
      await wrong.text();
      const okRes = await fetch(base + '/api/admin/state-export', { headers: { authorization: 'Bearer test-backup-token' } });
      h.eq('correct bearer token: 200', okRes.status, 200);
      const body = await okRes.json();
      h.eq('the export carries the state accounts', body.accounts.AddrA.address, 'AddrA');
      const alt = await fetch(base + '/api/admin/state-export', { headers: { 'x-backup-token': 'test-backup-token' } });
      h.eq('the x-backup-token header also works', alt.status, 200);
      await alt.text();
    } finally {
      if (savedToken === undefined) delete process.env.BACKUP_TOKEN; else process.env.BACKUP_TOKEN = savedToken;
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
