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

const PRESEASON_MESSAGE =
  'The competition hasn\'t started yet — this is pre-season, and the desk is open to look around, not to trade. ' +
  'Paper Cycle 1 opens on January 4, 2027, and trading starts then.';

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
  /** May this address trade right now? Operators always; everyone, once the cycle opens. */
  const canTrade = (address) => isOpen() || isOperator(address);

  /** Refuse a trade-start for a regular user in pre-season. */
  function assertCanTrade(address) {
    if (!canTrade(address)) throw new AppError('PRESEASON', PRESEASON_MESSAGE);
  }

  /** What the desk shows about the season, for one address. */
  function describe(address) {
    return {
      preseason: !isOpen(),
      opensAt: new Date(opensAt).toISOString(),
      opensLabel: 'January 4, 2027',
      canTrade: canTrade(address),
      operator: isOperator(address),
    };
  }

  return { assertCanTrade, canTrade, isOpen, isOperator, describe, opensAt };
}

module.exports = { createSeasonGate, CYCLE_1_OPENS_AT, PRESEASON_MESSAGE, parseOperators, resolveOpensAt };
