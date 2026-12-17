'use strict';
/**
 * The pre-season gate (Eric's ruling, 2026-12-15: "The competition
 * isn't ready to start. They should only be able to use the wallet
 * mirror report right now until we start.").
 *
 * Until Paper Cycle 1 opens — Monday, January 4, 2027, at the start
 * of the day in America/New_York (the league's cycle boundary) — the
 * store is a showroom: anyone may walk in, sign in, read the markets
 * and look at the desk, but a regular user cannot START anything:
 * no opening a position, and no starting a fresh attempt (the
 * re-sit). The refusal is a human sentence, never a code on its own.
 *
 * Eric's follow-on verdict (2026-12-15, later the same day, after
 * testing a fresh email sign-in live): CREATION is gated too. A
 * sign-in that would create a new account — or, on the email path,
 * a new embedded wallet — is refused pre-season: no account row is
 * written and the client never makes the wallet-creation call. The
 * proof itself is NOT refused: a wallet that proves ownership can
 * still sign in and run the Wallet Mirror, the season's one live
 * tool, without an account existing. Account opening resumes for
 * everyone at the same instant trading does.
 *
 * Two deliberate scopings, both Eric's:
 *   - Existing accounts are never touched. The gate refuses new
 *     actions; it wipes nothing, resets nothing, and an account that
 *     already holds a position can always CLOSE it — the gate never
 *     traps a player inside a position.
 *   - Operators (Eric's own test accounts) are exempt, by address,
 *     via the PRESEASON_OPERATORS env list (comma-separated). The
 *     list is empty by default: with it unset, NOBODY is exempt and
 *     trading stays closed for everyone until the cycle opens. The
 *     exemption lifts only this gate — an operator still trades
 *     under every other rule (proof, serializer, plan, cash).
 *
 * The open instant can be moved with CYCLE_OPENS_AT (an ISO
 * timestamp) — an ops lever for the dry run and the real launch,
 * never a silent default: unset, it is the Cycle 1 date above.
 *
 * The cycle LENGTH has its own lever, SEASON_CYCLE_DAYS
 * (Audit53): unset, it is the canon 28 days and nothing about
 * the clock changes. Set it (the Dec 21–27 dry run sets it to
 * a day or two) and the cycle boundaries compress, so a short
 * run can cross a boundary and exercise the whole loop —
 * finalize, the Academy lock, the next cycle reopening the
 * re-sit — end to end, server-side. It moves no start date
 * and opens no trading: the pre-season gate and Cycle 1's
 * real open instant are exactly where canon put them.
 *
 * Audit54 isolated the dry run twice over, because the lever
 * alone ran on the production service and its state file:
 * the server gives a compressed clock its OWN state file
 * (server.js' data-file resolution), so a dry run can never
 * write production state at all — and, belt to that
 * suspenders, the attempts ledger is namespaced by the clock
 * that produced it (runKey below), so even a shared file
 * could not let dry-run attempts count against the real
 * season's cycles.
 */
const { AppError } = require('./errors');

// Jan 4, 2027, 00:00 in America/New_York (EST, UTC-5) = 05:00 UTC.
const CYCLE_1_OPENS_AT = Date.UTC(2027, 0, 4, 5, 0, 0);

// The league's cycle length (canon: 28-day cycles from the
// Cycle 1 open). The full cycle system — divisions, seasons of
// cycles — is build-window work (Audit52 P0-3); what lives here
// is only the clock the attempt lock reads: which cycle a
// moment falls in, counted from the open instant. Before the
// open, everything is cycle 0's doorstep (index 0, clamped).
//
// Cycle boundaries are MIDNIGHTS in America/New_York, one
// cycle-length apart on the ET calendar (Audit53): batch 1
// stepped a fixed 28×24h from the open instant, so every
// boundary after the March 2027 daylight-saving shift landed
// at 1:00 AM EDT — Cycles 4–11 would have started an hour
// into their first day. Wall-clock boundaries keep every
// cycle opening at midnight ET, spring and fall alike.
const CYCLE_DAYS = 28;
const DAY_MS = 24 * 60 * 60 * 1000;
const CYCLE_LENGTH_MS = CYCLE_DAYS * DAY_MS;

// ---- America/New_York wall-clock math (zero-dependency, via Intl) -------------

const ET_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});

/** The ET wall-clock reading of an instant: { year, month, day, hour, minute, second }. */
function etParts(ms) {
  const out = {};
  for (const p of ET_FORMAT.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  out.hour = out.hour % 24;
  return out;
}

/** How far ET's wall clock sits from UTC at an instant (negative: behind). */
function etOffsetMs(ms) {
  const p = etParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/**
 * The UTC instant of 00:00 ET on an ET calendar date. The
 * offset is sampled away from the transition hours (DST moves
 * at 2 AM ET, never at midnight) and refined once at the
 * candidate instant; midnight ET always exists and is never
 * ambiguous, so two passes settle it exactly.
 */
function etMidnightUtc(year, month, day) {
  const target = Date.UTC(year, month - 1, day);
  const utc = target - etOffsetMs(target + 12 * 60 * 60 * 1000);
  return target - etOffsetMs(utc);
}

const PRESEASON_MESSAGE =
  'The competition hasn\'t started yet — this is pre-season, and the desk is open to look around, not to trade. ' +
  'Paper Cycle 1 opens on January 4, 2027, and trading starts then.';

/**
 * The creation refusal, in the same voice: the season sentence the
 * Apply panel already speaks ("the desk is open to look around, and
 * the Wallet Mirror is the one tool that's live"), with the
 * creation-specific clause on the end.
 */
const PRESEASON_CREATION_MESSAGE =
  'The competition hasn\'t started yet — Paper Cycle 1 opens January 4, 2027. ' +
  'Until then the desk is open to look around, and the Wallet Mirror is the one tool that\'s live — ' +
  'new accounts and new wallets open with the season.';

function parseOperators(str) {
  return new Set(String(str || '').split(',').map((s) => s.trim()).filter(Boolean));
}

function resolveOpensAt(str) {
  if (!str) return CYCLE_1_OPENS_AT;
  const t = Date.parse(str);
  return Number.isFinite(t) ? t : CYCLE_1_OPENS_AT;
}

/** The cycle length in days: canon 28 unless SEASON_CYCLE_DAYS says otherwise. */
function resolveCycleDays(str) {
  const n = Number(str);
  return Number.isInteger(n) && n >= 1 && n <= 366 ? n : CYCLE_DAYS;
}

/**
 * Build the gate. `opensAt`/`operators`/`cycleDays` default
 * from the environment; tests and the dry run pass them
 * explicitly.
 */
function createSeasonGate({
  now = () => Date.now(),
  opensAt = resolveOpensAt(process.env.CYCLE_OPENS_AT),
  operators = parseOperators(process.env.PRESEASON_OPERATORS),
  cycleDays = resolveCycleDays(process.env.SEASON_CYCLE_DAYS),
} = {}) {
  const isOperator = (address) => operators.has(address);
  const isOpen = () => now() >= opensAt;

  // Cycle boundaries on the ET calendar: the open instant's
  // ET date, plus n cycle-lengths of days, at 00:00 ET.
  const opensEt = etParts(opensAt);
  function cycleStartUtc(n) {
    const d = new Date(Date.UTC(opensEt.year, opensEt.month - 1, opensEt.day + n * cycleDays));
    return etMidnightUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  /** Which cycle this moment falls in (0 = Cycle 1; pre-open clamps to 0). */
  function cycleIndex() {
    const t = now();
    if (t < opensAt) return 0;
    // Estimate off the fixed grid, then walk to the true
    // wall-clock boundary — the estimate is never off by
    // more than the one hour daylight saving can move a
    // boundary, so the walks are a step or two.
    let n = Math.floor((t - cycleStartUtc(0)) / (cycleDays * DAY_MS));
    if (n < 0) n = 0;
    while (cycleStartUtc(n + 1) <= t) n++;
    while (n > 0 && cycleStartUtc(n) > t) n--;
    return n;
  }
  /**
   * The identity of THIS season clock — the attempts ledger's
   * namespacing key (Audit54). Batch 1 keyed attempts by the
   * bare cycle index, and a compressed dry-run clock's cycle 0
   * IS the real Cycle 1's index 0: three dry-run fails written
   * against the shared state would have Academy-locked real
   * players on opening day. A cycle only means anything under
   * the clock that produced it, so the ledger names the clock
   * (its open instant and its cycle length) beside the index —
   * a 1-day dry-run clock and the canon 28-day clock never
   * share a key, even at the same index.
   */
  const runKey = () => `${opensAt}:${cycleDays}`;
  /** True when this gate is the canon clock itself (Cycle 1's real open, 28-day cycles). */
  const isCanonRun = () => opensAt === CYCLE_1_OPENS_AT && cycleDays === CYCLE_DAYS;

  /** The gate lifts — for trading and for creation alike — at the open instant, or for an operator. */
  const lifted = (address) => isOpen() || isOperator(address);
  /** May this address trade right now? Operators always; everyone, once the cycle opens. */
  const canTrade = (address) => lifted(address);
  /**
   * May a NEW account (or embedded wallet) be created for this
   * address right now? The same lift as trading: creation and
   * trade-start open together, for the same people, at the same
   * instant. Existing accounts are never governed by this — it is
   * only ever asked about an address with no account yet.
   */
  const canCreate = (address) => lifted(address);

  /** Refuse a trade-start for a regular user in pre-season. */
  function assertCanTrade(address) {
    if (!canTrade(address)) throw new AppError('PRESEASON', PRESEASON_MESSAGE);
  }

  /** Refuse a creation for a regular user in pre-season. */
  function assertCanCreate(address) {
    if (!canCreate(address)) throw new AppError('PRESEASON', PRESEASON_CREATION_MESSAGE);
  }

  /** What the desk shows about the season, for one address. */
  function describe(address) {
    return {
      preseason: !isOpen(),
      opensAt: new Date(opensAt).toISOString(),
      opensLabel: 'January 4, 2027',
      cycle: cycleIndex(),
      cycleDays,
      canTrade: canTrade(address),
      canCreate: canCreate(address),
      operator: isOperator(address),
    };
  }

  return { assertCanTrade, assertCanCreate, canTrade, canCreate, isOpen, isOperator, cycleIndex, cycleStartUtc, runKey, isCanonRun, describe, opensAt, cycleDays };
}

module.exports = { createSeasonGate, CYCLE_1_OPENS_AT, CYCLE_LENGTH_MS, CYCLE_DAYS, PRESEASON_MESSAGE, PRESEASON_CREATION_MESSAGE, parseOperators, resolveOpensAt, resolveCycleDays, etMidnightUtc, etParts };
