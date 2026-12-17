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
 */
const { AppError } = require('./errors');

// Jan 4, 2027, 00:00 in America/New_York (EST, UTC-5) = 05:00 UTC.
const CYCLE_1_OPENS_AT = Date.UTC(2027, 0, 4, 5, 0, 0);

// The league's cycle length (canon: 28-day cycles from the
// Cycle 1 open). The full cycle system — divisions, seasons of
// cycles — is build-window work (Audit52 P0-3); what lives here
// is only the clock the attempt lock reads: which 28-day cycle
// a moment falls in, counted from the open instant. Before the
// open, everything is cycle 0's doorstep (index 0, clamped).
const CYCLE_LENGTH_MS = 28 * 24 * 60 * 60 * 1000;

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

/**
 * Build the gate. `opensAt`/`operators` default from the
 * environment; tests and the dry run pass them explicitly.
 */
function createSeasonGate({
  now = () => Date.now(),
  opensAt = resolveOpensAt(process.env.CYCLE_OPENS_AT),
  operators = parseOperators(process.env.PRESEASON_OPERATORS),
} = {}) {
  const isOperator = (address) => operators.has(address);
  const isOpen = () => now() >= opensAt;
  /** Which 28-day cycle this moment falls in (0 = Cycle 1; pre-open clamps to 0). */
  const cycleIndex = () => Math.max(0, Math.floor((now() - opensAt) / CYCLE_LENGTH_MS));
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
      canTrade: canTrade(address),
      canCreate: canCreate(address),
      operator: isOperator(address),
    };
  }

  return { assertCanTrade, assertCanCreate, canTrade, canCreate, isOpen, isOperator, cycleIndex, describe, opensAt };
}

module.exports = { createSeasonGate, CYCLE_1_OPENS_AT, CYCLE_LENGTH_MS, PRESEASON_MESSAGE, PRESEASON_CREATION_MESSAGE, parseOperators, resolveOpensAt };
