'use strict';
/**
 * Client identity for rate limiting (Audit53: P0-5 and P1-12
 * came back as partial fixes; Audit54 finished the question).
 *
 * Batch 1 keyed both limiters on the FIRST X-Forwarded-For
 * entry — which is whatever the caller typed. Rotating it
 * walked straight past the access-code lockout (999 guesses,
 * no lock) and the sign-in limiter alike (300 of 300).
 *
 * Batch 2 keyed on the LAST X-Forwarded-For entry — the one
 * the nearest edge appends, which a caller cannot remove or
 * rewrite. Audit54's objection: the production chain is
 * Cloudflare in front of Render (public DNS says so), and
 * published sources disagree about which entry in that chain
 * is whose — an identity rule pinned to an unmeasured
 * assumption about someone else's proxy chain is a guess.
 *
 * The rule now, in order:
 *
 *   1. CF-Connecting-IP. Cloudflare sets this header itself,
 *      on every request it proxies, to the address of the
 *      client that connected to Cloudflare — and overwrites
 *      any value the caller sent. It is one header with one
 *      author, not a chain whose tail must be guessed at.
 *      (Accepted only when it parses as an IP literal;
 *      anything else falls through to the chain rule.)
 *   2. The LAST X-Forwarded-For entry, as batch 2 — the
 *      fallback for traffic that did not cross Cloudflare.
 *   3. The socket peer, for traffic with no headers at all.
 *
 * The residual, stated plainly: this trusts the chain the
 * site actually sits behind. If traffic ever reached the
 * origin WITHOUT crossing Cloudflare, a caller could write
 * CF-Connecting-IP itself and name its own identity — the
 * same class of trust the XFF rule placed in the edge, now
 * placed in the front door the DNS actually points at. And
 * no header fixes carrier-grade NAT: clients sharing one
 * public address (a carrier NAT, an office) share one
 * identity here, because they share one address everywhere —
 * a lockout earned on that address rests everyone behind
 * it for its (short, capped) span, and a correct code from
 * any other network is unaffected.
 *
 * The v4-mapped v6 form (::ffff:a.b.c.d) is normalized to
 * the bare v4 address so the same client keys the same
 * however a given request arrived.
 */
const net = require('net');

function normalize(ip) {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return mapped ? mapped[1] : ip;
}

function clientIpFor(req) {
  const headers = (req && req.headers) || {};
  const cf = String(headers['cf-connecting-ip'] || '').trim();
  if (cf && net.isIP(cf)) return normalize(cf);
  const entries = String(headers['x-forwarded-for'] || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  let ip = entries.length ? entries[entries.length - 1] : '';
  if (!ip) ip = String((req && req.socket && req.socket.remoteAddress) || '') || 'unknown';
  return normalize(ip);
}

module.exports = { clientIpFor };
