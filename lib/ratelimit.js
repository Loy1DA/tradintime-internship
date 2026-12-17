'use strict';
/**
 * Rate limiting (Audit52: P0-5 wanted a lockout on the access
 * code, P1-12 found no limits anywhere — 3,000 auth challenges
 * in 1.25 s were all held in memory).
 *
 * Two small in-memory tools, both keyed by caller identity (the
 * client IP as the server sees it) and both swept as they go —
 * a limiter that itself grows without bound would just move
 * the flood:
 *
 *   - createWindowLimiter: a fixed-window counter. hit(key)
 *     counts one attempt in the current window and answers
 *     whether it is within the limit; windows roll, keys from
 *     old windows are dropped, and the key map itself is capped
 *     (a flood of distinct keys evicts the oldest window's keys
 *     rather than growing forever).
 *
 *   - createLockout: an escalating failure lockout for a
 *     guessable secret. Consecutive failures arm a lock whose
 *     length doubles each time it re-arms (30 s → 1 m → 2 m …
 *     capped at 15 m). A success clears the slate entirely.
 *     While locked, attempts are refused WITHOUT being counted —
 *     hammering a lock does not extend it. A failure may be
 *     recorded under PRESSURE (Audit53): when the caller can
 *     see a flood in progress, it passes a lower arming
 *     threshold and a span multiplier for that failure, so a
 *     distributed attack arms each identity's lock faster —
 *     the escalation lands on the guessers, never on the door.
 *
 * State is in memory only, like the proof store: a restart
 * clears counters, which is the safe direction for limits that
 * exist to slow guessing, not to ban anyone permanently.
 */

function createWindowLimiter({ now = () => Date.now(), limit = 60, windowMs = 60_000, maxKeys = 10_000 } = {}) {
  const buckets = new Map(); // key → { windowStart, count }
  function hit(key) {
    const t = now();
    const windowStart = Math.floor(t / windowMs) * windowMs;
    let b = buckets.get(key);
    if (!b || b.windowStart !== windowStart) {
      if (buckets.size >= maxKeys) {
        for (const [k, v] of buckets) if (v.windowStart !== windowStart) buckets.delete(k);
        if (buckets.size >= maxKeys) buckets.clear(); // pathological: distinct-key flood inside one window
      }
      b = { windowStart, count: 0 };
      buckets.set(key, b);
    }
    b.count++;
    const allowed = b.count <= limit;
    const resetMs = windowStart + windowMs - t;
    return { allowed, count: b.count, retryAfterMs: allowed ? 0 : resetMs, resetMs };
  }
  /** The key's count in the CURRENT window, recording nothing. */
  function peek(key) {
    const t = now();
    const windowStart = Math.floor(t / windowMs) * windowMs;
    const b = buckets.get(key);
    return b && b.windowStart === windowStart ? b.count : 0;
  }
  return { hit, peek, limit, _size: () => buckets.size };
}

function createLockout({
  now = () => Date.now(),
  threshold = 5,
  baseMs = 30_000,
  maxMs = 15 * 60_000,
  maxKeys = 10_000,
} = {}) {
  const states = new Map(); // key → { fails, lockedUntil, level }
  function stateFor(key) {
    let s = states.get(key);
    if (!s) {
      if (states.size >= maxKeys) {
        const t = now();
        for (const [k, v] of states) if (!v.lockedUntil || v.lockedUntil <= t) states.delete(k);
        if (states.size >= maxKeys) states.clear();
      }
      s = { fails: 0, lockedUntil: 0, level: 0 };
      states.set(key, s);
    }
    return s;
  }
  /** Milliseconds left on this key's lock (0 = not locked). Checking never mutates the lock. */
  function lockedFor(key) {
    const s = states.get(key);
    if (!s) return 0;
    return Math.max(0, s.lockedUntil - now());
  }
  /**
   * Record a failure; returns the lock now in force (0 = none yet).
   * `pressure` (Audit53) tightens THIS failure's terms — a lower
   * arming threshold and a longer span — for callers who can see
   * a flood in progress. It never weakens a lock already armed,
   * and the cap still binds.
   */
  function recordFailure(key, pressure = null) {
    const s = stateFor(key);
    if (s.lockedUntil > now()) return s.lockedUntil - now(); // hammering a lock does not extend it
    s.fails++;
    const armAt = pressure && pressure.threshold ? pressure.threshold : threshold;
    if (s.fails >= armAt) {
      const scale = pressure && pressure.spanScale ? pressure.spanScale : 1;
      const span = Math.min(maxMs, baseMs * 2 ** s.level * scale);
      s.level++;
      s.fails = 0;
      s.lockedUntil = now() + span;
      return span;
    }
    return 0;
  }
  /** A success clears the slate: no failures, no lock, no escalation memory. */
  function recordSuccess(key) {
    states.delete(key);
  }
  return { lockedFor, recordFailure, recordSuccess, _size: () => states.size };
}

module.exports = { createWindowLimiter, createLockout };
