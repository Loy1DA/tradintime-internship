'use strict';
/**
 * State backups — the league's insurance policy (Eric's ruling,
 * 2026-12-14: "Set up scheduled state backups").
 *
 * The whole league lives in ONE JSON file (see lib/store.js). Two
 * failure modes, two covers:
 *
 *  1. CORRUPTION — rotating snapshots on the same disk. The store
 *     snapshots the pristine file at every boot (kind 'boot', taken
 *     in createStore right after a successful parse — before any
 *     mutation, and before any future schema migration can run,
 *     since migrations would execute at load, after this point).
 *     A scheduler adds an 'hourly' snapshot every hour and a 'daily'
 *     snapshot once per UTC day. All writes are atomic (temp file +
 *     rename), exactly like the store's own persist. A snapshot is
 *     only ever taken of a file that parses as valid state — a
 *     corrupt file never overwrites good snapshots.
 *
 *     Migration rule for future code: anything that transforms the
 *     state shape MUST call snapshotBeforeMigration(file) before it
 *     touches the data. The boot snapshot is the backstop, not the
 *     excuse.
 *
 *  2. DISK LOSS — an off-service copy. GET /api/admin/state-export
 *     (server.js) serves the state file to whoever holds the
 *     BACKUP_TOKEN bearer secret; a cron job on Eric's own machine
 *     pulls it every 6 hours into ~/workspace/internship-backups/.
 *     With no BACKUP_TOKEN set, the route does not exist and the
 *     pull stays inert. See ~/workspace/internship-backups/RESTORE.md
 *     for the restore procedure (restore-tested 2026-12-14).
 *
 * Retention (bounded, per kind): hourly 24, daily 7, boot 10,
 * premigration 10. Set BACKUP_SNAPSHOTS=off to disable snapshots
 * entirely (the export route is governed by BACKUP_TOKEN alone).
 */
const fs = require('fs');
const path = require('path');

const RETENTION = { hourly: 24, daily: 7, boot: 10, premigration: 10 };
const KINDS = Object.keys(RETENTION);
const HOUR_MS = 60 * 60 * 1000;
const NAME_RE = /^state-(hourly|daily|boot|premigration)-(\d{8}T\d{9}Z)\.json$/;

function snapshotsDir(file) {
  return path.join(path.dirname(file), 'snapshots');
}

/** 20261214T221530123Z — lexicographic order is chronological order. */
function stamp(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace('.', '');
}

function parseStamp(s) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z$/.exec(s);
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], +m[7]);
}

function listSnapshots(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const m = NAME_RE.exec(name);
    if (!m) continue;
    const ms = parseStamp(m[2]);
    if (ms === null) continue;
    out.push({ name, kind: m[1], ms, path: path.join(dir, name) });
  }
  out.sort((a, b) => (a.ms - b.ms) || (a.name < b.name ? -1 : 1));
  return out;
}

function isValidState(raw) {
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    return Boolean(parsed && typeof parsed === 'object' && parsed.accounts);
  } catch {
    return false;
  }
}

/** Delete snapshots beyond the per-kind retention, oldest first. */
function pruneSnapshots(dir) {
  const all = listSnapshots(dir);
  for (const kind of KINDS) {
    const ofKind = all.filter((s) => s.kind === kind);
    const excess = ofKind.length - RETENTION[kind];
    for (let i = 0; i < excess; i++) {
      try { fs.unlinkSync(ofKind[i].path); } catch { /* already gone */ }
    }
  }
}

/**
 * Copy the current state file into the snapshots directory,
 * atomically, then prune. Returns the snapshot path, or null when
 * there is nothing safe to snapshot (no file, unreadable file, or a
 * file that does not parse as state — never snapshot corruption
 * over good copies). Never throws on a missing/corrupt source.
 */
function takeSnapshot({ file, kind = 'hourly', now = () => Date.now() } = {}) {
  if (!file || !RETENTION[kind]) return null;
  if (process.env.BACKUP_SNAPSHOTS === 'off') return null;
  let raw;
  try { raw = fs.readFileSync(file); } catch { return null; }
  if (!isValidState(raw)) return null;
  const dir = snapshotsDir(file);
  fs.mkdirSync(dir, { recursive: true });
  let ms = now();
  let target = path.join(dir, `state-${kind}-${stamp(ms)}.json`);
  while (fs.existsSync(target)) { ms += 1; target = path.join(dir, `state-${kind}-${stamp(ms)}.json`); }
  const tmp = `${target}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, raw);
  fs.renameSync(tmp, target);
  pruneSnapshots(dir);
  return target;
}

/**
 * THE pre-migration snapshot. Any future code that transforms the
 * state shape must call this before it touches the data.
 */
function snapshotBeforeMigration({ file, now = () => Date.now() } = {}) {
  return takeSnapshot({ file, kind: 'premigration', now });
}

/**
 * The in-app scheduler: an hourly snapshot and a daily snapshot
 * (first tick of each UTC day), checked on a short tick so a
 * restart re-arms both promptly. start() ticks immediately.
 * Snapshot failures are logged, never fatal — backups must not be
 * able to take the league down.
 */
function createBackupScheduler({ file, now = () => Date.now(), tickMs = 60 * 1000 } = {}) {
  let timer = null;
  let lastHourlyMs = null;

  function newestMs(kind) {
    const list = listSnapshots(snapshotsDir(file)).filter((s) => s.kind === kind);
    return list.length ? list[list.length - 1].ms : null;
  }

  function tick() {
    if (!file) return;
    try {
      const t = now();
      const lastH = lastHourlyMs !== null ? lastHourlyMs : newestMs('hourly');
      if (lastH === null || t - lastH >= HOUR_MS) {
        if (takeSnapshot({ file, kind: 'hourly', now })) lastHourlyMs = t;
      }
      const dayKey = new Date(t).toISOString().slice(0, 10);
      const hasDailyToday = listSnapshots(snapshotsDir(file)).some(
        (s) => s.kind === 'daily' && new Date(s.ms).toISOString().slice(0, 10) === dayKey,
      );
      if (!hasDailyToday) takeSnapshot({ file, kind: 'daily', now });
    } catch (err) {
      console.error(`backup scheduler: ${err.message}`);
    }
  }

  return {
    tick,
    start() {
      if (timer) return;
      tick();
      timer = setInterval(tick, tickMs);
      if (timer.unref) timer.unref();
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}

module.exports = {
  RETENTION,
  snapshotsDir,
  listSnapshots,
  takeSnapshot,
  snapshotBeforeMigration,
  pruneSnapshots,
  createBackupScheduler,
};
