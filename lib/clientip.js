'use strict';
/**
 * Client identity for rate limiting (Audit53: P0-5 and P1-12
 * came back as partial fixes).
 *
 * Batch 1 keyed both limiters on the FIRST X-Forwarded-For
 * entry — which is whatever the caller typed. Rotating it
 * walked straight past the access-code lockout (999 guesses,
 * no lock) and the sign-in limiter alike (300 of 300).
 *
 * How the chain actually works: every proxy the request
 * passes APPENDS the address of the peer it received the
 * connection from. A caller may seed the header with any
 * entries it likes, but it cannot remove or rewrite the
 * entry the nearest edge appended — on Render, the LAST
 * entry is the one the platform's edge itself wrote: the
 * real client address as the edge saw it. Everything before
 * the last entry is caller-controlled and is ignored here.
 *
 * With no header at all, the socket peer is the address
 * (locally that is the client itself; the header path is
 * the one that runs behind an edge, which always sets it).
 * The v4-mapped v6 form (::ffff:a.b.c.d) is normalized to
 * the bare v4 address so the same client keys the same
 * however a given request arrived.
 */
function clientIpFor(req) {
  const headers = (req && req.headers) || {};
  const entries = String(headers['x-forwarded-for'] || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  let ip = entries.length ? entries[entries.length - 1] : '';
  if (!ip) ip = String((req && req.socket && req.socket.remoteAddress) || '') || 'unknown';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1];
  return ip;
}

module.exports = { clientIpFor };
