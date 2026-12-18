'use strict';
/**
 * Watchlist + alerts (baseline block 4).
 *
 * The watchlist is a star list on the account. The alert engine
 * is POLLER-based: it samples the prices the market provider
 * already serves, on the same sweep cadence as the plan engine,
 * and fires rules against its own sample series:
 *
 *   - price-move: |change| over a window reaches the rule's %;
 *   - price-cross: the price crosses a target, in a direction;
 *   - wallet-activity: the trader's OWN proven wallet shows new
 *     on-chain signatures since the last sweep (a cursor read
 *     through the wallet lane — the Mirror's activity, live);
 *   - dead-market: the coin's market is CONFIRMED dead — the
 *     chained provider returns it priced at zero, which (per
 *     lib/marketdata.js, dead-market v2) only happens on a
 *     confirmed death: two lanes agreeing on zero, one lane's
 *     sustained zero, or a priced coin's sustained absence. An
 *     unconfirmed zero answers null and fires nothing. The rule
 *     fires once per death and re-arms when the coin prices
 *     again.
 *
 * Helius webhooks were the audit's other route to wallet events;
 * they need a public callback registration managed outside this
 * codebase, so this build polls instead and says so — the cursor
 * read is the same lane's data, seconds behind the sweep, not a
 * webhook's push. No channel is claimed that is not wired:
 *
 *   - in-app: ALWAYS — a fired alert lands in the account's feed.
 *   - webhook: only when the trader sets a URL in their alert
 *     settings. The payload is a generic JSON alert plus a
 *     `telegram: { text }` field, so a Telegram bot endpoint (or
 *     any relay that forwards it) can deliver it as-is.
 *   - telegram: only when the server carries TELEGRAM_BOT_TOKEN
 *     AND the trader sets their chat id — a direct sendMessage.
 *
 * Delivery outcomes are recorded on the feed item (`deliveredVia`)
 * — a channel that failed is not listed. The engine never throws
 * as a whole: one account's failure is skipped, the sweep moves on.
 */
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const { AppError } = require('./errors');

const id = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const FEED_CAP = 100;
const ALERT_CAP = 100; // rules per account (P1-11: automation state is bounded like the feed)
const SAMPLE_CAP_MS = 24 * 3_600_000; // the longest window a rule may span

// ---- the webhook SSRF guard (Audit52, P0-4) -----------------------------------
//
// The alert webhook is a server-side POST to a URL the trader
// types. Unguarded, it is a server-side request forgery: the
// audit pointed it at 127.0.0.1, the cloud metadata address
// (169.254.169.254), localhost admin ports, [::1] and 10.x and
// the server POSTed to all of them. The guard is three layers:
//
//   1. AT SET TIME (synchronous, so a bad URL is refused to the
//      trader's face): https only, no embedded credentials, and
//      the host must not be a non-public IP literal or a
//      localhost/internal-looking name.
//   2. AT DELIVERY TIME: the hostname is resolved and EVERY
//      address it answers with must be public — a name that
//      resolves into a private range is refused at the moment of
//      the POST, not trusted from set time.
//   3. Redirects are refused outright (fetch redirect:'error'):
//      a public URL that 30x's into the LAN gets no following.
//
// Residual, stated plainly: between the delivery-time resolve
// and the fetch's own resolve a DNS-rebinding attacker with a
// TTL of zero could still race the check — closing that needs a
// pinned-address dispatcher, which the zero-dependency stack
// does not carry. Layers 1–3 close the audited hole (a trader
// typing an internal URL, or a name plainly resolving to one).
// Audit53 accepted that residual (https-only plus certificate
// checks reduce a rebound request to a blind connection
// attempt) but not the classifier's gaps: it now judges the
// full IANA special-use registries on parsed address words —
// NAT64 (64:ff9b::/96 and 64:ff9b:1::/48), discard-only
// 100::/64, Teredo, ORCHID, and the documentation ranges in
// any written form — where batch 1 matched text prefixes.

function ipv4IsPublic(a, b, c) {
  if (a === 0) return false;                        // 0.0.0.0/8 "this network"
  if (a === 10) return false;                       // private
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT 100.64/10
  if (a === 127) return false;                      // loopback
  if (a === 169 && b === 254) return false;         // link-local (cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return false;  // private
  if (a === 192 && b === 0) return false;           // 192.0.0/24 + 192.0.2/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99/24 — the deprecated 6to4 relay
  // anycast block (terminated 2015; its .2/32 sits in the registry as not globally reachable) — Audit54 N9
  if (a === 192 && b === 168) return false;         // private
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking 198.18/15
  if (a === 198 && b === 51 && c === 100) return false;  // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false;   // TEST-NET-3
  if (a >= 224) return false;                       // multicast + reserved
  return true;
}

/**
 * Parse an IPv6 literal into its eight 16-bit words (null when
 * malformed). The classifier below judges parsed words, not
 * string prefixes (Audit53): the batch-1 checks read the
 * literal's text, so whole special-use families the text
 * didn't name — NAT64's 64:ff9b::/96 above all — walked past
 * both layers, and a documentation address written in
 * expanded form (2001:0db8:…) slipped its prefix check.
 */
function parseIpv6(ip) {
  let s = String(ip).toLowerCase();
  const quad = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (quad) {
    const b = quad.slice(1).map(Number);
    if (b.some((n) => n > 255)) return null;
    const hi = ((b[0] << 8) | b[1]).toString(16);
    const lo = ((b[2] << 8) | b[3]).toString(16);
    s = `${s.slice(0, quad.index)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const side = (str) => (str === '' ? [] : str.split(':').map((hh) => (/^[0-9a-f]{1,4}$/.test(hh) ? parseInt(hh, 16) : NaN)));
  const left = side(halves[0]);
  const right = halves.length === 2 ? side(halves[1]) : null;
  if (left.some(Number.isNaN) || (right && right.some(Number.isNaN))) return null;
  let words;
  if (right === null) {
    words = left;
  } else {
    const fill = 8 - left.length - right.length;
    if (fill < 0) return null;
    words = [...left, ...Array(fill).fill(0), ...right];
  }
  return words.length === 8 ? words : null;
}

/**
 * Judged on the IANA special-use registries: anything not
 * globally routable is refused. Audit54 (N9) completed the
 * pass Grok's re-audit measured — nine ranges still passed
 * at save time, most of them EMBEDDING forms: an address
 * whose last words carry an IPv4 destination is judged by
 * the IPv4 inside it, in every layout the embedding takes
 * (mapped, translated, compatible), and translation
 * prefixes whose routed destination cannot be read off the
 * literal at all (NAT64, 6to4) are refused whole. The
 * 2001::/23 IETF block is refused except the registry's own
 * globally-reachable allocations inside it (the anycast
 * /128s, AMT, AS112-v6, the Drone DETs) — ORCHIDv2 is NOT
 * among the exceptions: RFC 7343 makes it a non-routed
 * identifier prefix, and the audit enumerated it by name.
 */
function ipv6IsPublic(w) {
  const a = w[0]; const b = w[1];
  if (w.every((x) => x === 0)) return false;                             // ::/128 unspecified
  if (w[7] === 1 && w.slice(0, 7).every((x) => x === 0)) return false;  // ::1 loopback
  if (w[5] === 0xffff && w.slice(0, 5).every((x) => x === 0)) {
    return ipv4IsPublic(w[6] >> 8, w[6] & 0xff, w[7] >> 8);              // v4-mapped (::ffff:0:0/96): judge the v4 inside
  }
  if (w[4] === 0xffff && w[5] === 0 && w.slice(0, 4).every((x) => x === 0)) {
    return ipv4IsPublic(w[6] >> 8, w[6] & 0xff, w[7] >> 8);              // v4-translated (::ffff:0:0/96, SIIT): the ffff sits a word earlier — Audit54 N9
  }
  if (w.slice(0, 6).every((x) => x === 0)) {
    return ipv4IsPublic(w[6] >> 8, w[6] & 0xff, w[7] >> 8);              // v4-compatible (::/96, deprecated): ::7f00:1 is 127.0.0.1 — Audit54 N9
  }
  if (a === 0x0064 && b === 0xff9b) {
    if (w[2] === 0x0001) return false;                                   // 64:ff9b:1::/48 local-use NAT64
    if (w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) return false; // 64:ff9b::/96 well-known NAT64
  }
  if (a === 0x2002) return false;                                        // 2002::/16 6to4 — a translation prefix, refused whole like NAT64 (Audit54 N9)
  if (a === 0x0100 && b === 0 && w[2] === 0 && w[3] === 0) return false; // 100::/64 discard-only
  if (a === 0x0100 && b === 0 && w[2] === 0 && w[3] === 1) return false; // 100:0:0:1::/64 dummy prefix (RFC 9780)
  if (a === 0x2001 && (b & 0xfe00) === 0) {                              // 2001::/23 IETF protocol assignments:
    if (b === 0x0001 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0 && w[6] === 0 && w[7] >= 1 && w[7] <= 3) return true; // the anycast /128s (PCP, TURN, DNS-SD) — globally reachable
    if (b === 0x0003) return true;                                       // 2001:3::/32 AMT — globally reachable
    if (b === 0x0004 && w[2] === 0x0112) return true;                    // 2001:4:112::/48 AS112-v6 — globally reachable
    if ((b & 0xfff0) === 0x0030) return true;                            // 2001:30::/28 Drone DETs — globally reachable
    return false;                                                        // …the rest of the block (Teredo, benchmarking, ORCHIDv2, unallocated) is not
  }
  if (a === 0x2001 && b === 0x0db8) return false;                        // 2001:db8::/32 documentation
  if (a === 0x3fff && (b & 0xf000) === 0) return false;                  // 3fff::/20 documentation (RFC 9637) — Audit54 N9
  if (a === 0x5f00) return false;                                        // 5f00::/16 SRv6 SIDs — not globally reachable (Audit54 N9)
  if ((a & 0xfe00) === 0xfc00) return false;                             // fc00::/7 unique-local
  if ((a & 0xffc0) === 0xfe80) return false;                             // fe80::/10 link-local
  if ((a & 0xffc0) === 0xfec0) return false;                             // fec0::/10 site-local (deprecated by RFC 3879; non-global by construction) — Audit54 N9
  if ((a & 0xff00) === 0xff00) return false;                             // ff00::/8 multicast
  return true;
}

function ipIsPublic(ip) {
  const fam = net.isIP(ip);
  if (fam === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return ipv4IsPublic(a, b, c);
  }
  if (fam === 6) {
    const words = parseIpv6(ip);
    return words ? ipv6IsPublic(words) : false;
  }
  return false;
}

const INTERNAL_NAME_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home', '.corp', '.intranet'];

/** Set-time validation: returns the URL string to store, or throws BAD_REQUEST. */
function validateWebhookUrl(raw) {
  // A non-string is a client error, never a coercion (Audit54):
  // String({}) used to sail in as "[object Object]" and fail —
  // or, shaped right, pass — as something it was not.
  if (typeof raw !== 'string') throw new AppError('BAD_REQUEST', 'webhookUrl must be a string');
  const u0 = raw;
  if (u0.length > 500) throw new AppError('BAD_REQUEST', 'webhookUrl is too long');
  let u;
  try { u = new URL(u0); } catch { throw new AppError('BAD_REQUEST', 'webhookUrl must be a valid https URL'); }
  if (u.protocol !== 'https:') throw new AppError('BAD_REQUEST', 'webhookUrl must be an https URL');
  if (u.username || u.password) throw new AppError('BAD_REQUEST', 'webhookUrl must not carry credentials');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, ''); // URL keeps the brackets on IPv6 literals
  if (!host) throw new AppError('BAD_REQUEST', 'webhookUrl must name a host');
  if (net.isIP(host)) {
    if (!ipIsPublic(host)) throw new AppError('BAD_REQUEST', 'webhookUrl must not point at a private, loopback, or internal address');
  } else if (host === 'localhost' || INTERNAL_NAME_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new AppError('BAD_REQUEST', 'webhookUrl must not point at a local or internal name');
  }
  return u.toString();
}

function createAlertEngine({
  store,
  market,
  wallet = null,
  now = () => Date.now(),
  fetchImpl = (...args) => fetch(...args),
  telegramToken = process.env.TELEGRAM_BOT_TOKEN || null,
  resolveHost = (host) => dns.promises.lookup(host, { all: true }),
} = {}) {
  const samples = new Map(); // coinId → [{ t, price }] oldest → newest, in-memory (a restart restarts the windows)

  function sample(coinId, price) {
    if (!(price > 0)) return;
    const arr = samples.get(coinId) || [];
    arr.push({ t: now(), price });
    const cutoff = now() - SAMPLE_CAP_MS;
    while (arr.length && arr[0].t < cutoff) arr.shift();
    samples.set(coinId, arr);
  }

  /** The reference sample for a window: the oldest sample still inside it. */
  function windowBase(coinId, windowMs) {
    const arr = samples.get(coinId) || [];
    const from = now() - windowMs;
    const inside = arr.filter((s) => s.t >= from);
    return inside.length ? inside[0] : null;
  }

  // ---- watchlist ---------------------------------------------------------------

  function toggleWatch(address, coinId) {
    if (!coinId || typeof coinId !== 'string') throw new AppError('BAD_REQUEST', 'coinId is required');
    const account = store.accountFor(address);
    const i = account.watchlist.indexOf(coinId);
    if (i >= 0) account.watchlist.splice(i, 1);
    else account.watchlist.push(coinId);
    store.saveAccount();
    return account.watchlist;
  }

  // ---- rules -------------------------------------------------------------------

  function createAlert(address, input = {}) {
    const account = store.accountFor(address);
    if (account.alerts.length >= ALERT_CAP) {
      throw new AppError('BAD_REQUEST', `an account holds at most ${ALERT_CAP} alert rules — delete one before adding another`);
    }
    const kind = String(input.kind || '');
    if (!['price-move', 'price-cross', 'wallet-activity', 'dead-market'].includes(kind)) {
      throw new AppError('BAD_REQUEST', 'kind must be price-move, price-cross, wallet-activity, or dead-market');
    }
    const rule = {
      id: id('alr'), kind, status: 'active', createdAt: now(),
      lastFiredAt: null, lastPrice: null,
    };
    if (kind === 'dead-market') {
      if (typeof input.coinId !== 'string' || !input.coinId) throw new AppError('BAD_REQUEST', 'coinId is required for a dead-market alert');
      rule.coinId = String(input.coinId);
      rule.deadFired = false; // one fire per death; re-arms when the coin prices again
    }
    if (kind === 'price-move') {
      if (typeof input.coinId !== 'string' || !input.coinId) throw new AppError('BAD_REQUEST', 'coinId is required for a price-move alert');
      const pct = Number(input.pct);
      const windowMs = Number(input.windowMinutes) * 60_000;
      if (!(pct > 0) || !Number.isFinite(pct)) throw new AppError('BAD_REQUEST', 'pct must be a positive number');
      if (!Number.isFinite(windowMs) || windowMs < 60_000 || windowMs > SAMPLE_CAP_MS) {
        throw new AppError('BAD_REQUEST', 'windowMinutes must be between 1 and 1440');
      }
      rule.coinId = String(input.coinId);
      rule.pct = pct;
      rule.windowMs = windowMs;
      rule.direction = ['up', 'down', 'any'].includes(input.direction) ? input.direction : 'any';
    }
    if (kind === 'price-cross') {
      if (typeof input.coinId !== 'string' || !input.coinId) throw new AppError('BAD_REQUEST', 'coinId is required for a price-cross alert');
      const target = Number(input.targetPrice);
      if (!(target > 0) || !Number.isFinite(target)) throw new AppError('BAD_REQUEST', 'targetPrice must be a positive number');
      if (!['above', 'below'].includes(input.direction)) throw new AppError('BAD_REQUEST', 'direction must be above or below');
      rule.coinId = String(input.coinId);
      rule.targetPrice = target;
      rule.direction = input.direction;
    }
    account.alerts.push(rule);
    store.saveAccount();
    return rule;
  }

  function deleteAlert(address, alertId) {
    const account = store.accountFor(address);
    const i = account.alerts.findIndex((a) => a.id === alertId);
    if (i < 0) throw new AppError('NOT_FOUND', 'no such alert');
    const [removed] = account.alerts.splice(i, 1);
    store.saveAccount();
    return removed;
  }

  function setSettings(address, { webhookUrl, telegramChatId } = {}) {
    const account = store.accountFor(address);
    if (webhookUrl !== undefined) {
      if (webhookUrl === null || webhookUrl === '') account.alertSettings.webhookUrl = null;
      else account.alertSettings.webhookUrl = validateWebhookUrl(webhookUrl); // the SSRF guard (P0-4)
    }
    if (telegramChatId !== undefined) {
      account.alertSettings.telegramChatId = telegramChatId ? String(telegramChatId).slice(0, 64) : null;
    }
    store.saveAccount();
    return account.alertSettings;
  }

  function markFeedRead(address) {
    const account = store.accountFor(address);
    for (const item of account.alertFeed) item.read = true;
    store.saveAccount();
    return account.alertFeed;
  }

  // ---- delivery ------------------------------------------------------------------

  /**
   * Delivery-time SSRF check (P0-4, layer 2): the stored URL is
   * re-validated and its host resolved NOW — every address the
   * name answers with must be public, or the webhook is not
   * called at all (the channel is simply not claimed, exactly
   * like a failed delivery). IP literals skip the resolve.
   */
  async function webhookTargetIsPublic(urlString) {
    let u;
    try { u = new URL(String(urlString)); } catch { return false; }
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (net.isIP(host)) return ipIsPublic(host);
    if (host === 'localhost' || INTERNAL_NAME_SUFFIXES.some((s) => host.endsWith(s))) return false;
    let addrs;
    try { addrs = await resolveHost(host); } catch { return false; }
    if (!Array.isArray(addrs) || !addrs.length) return false;
    return addrs.every((a) => ipIsPublic(typeof a === 'string' ? a : a.address));
  }

  async function deliver(account, item) {
    const via = ['in-app'];
    const settings = account.alertSettings || {};
    if (settings.webhookUrl && await webhookTargetIsPublic(settings.webhookUrl)) {
      try {
        const res = await fetchImpl(settings.webhookUrl, {
          method: 'POST',
          redirect: 'error', // layer 3: a redirect is never followed — it could aim inside the LAN
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type: 'tradintime-alert', text: item.text, kind: item.kind,
            coinId: item.coinId || null, ts: new Date(item.ts).toISOString(),
            telegram: { text: item.text }, // a Telegram-shaped relay can forward this as-is
          }),
        });
        if (res && res.ok) via.push('webhook');
      } catch { /* the in-app item stands; the failed channel is simply not listed */ }
    }
    if (telegramToken && settings.telegramChatId) {
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: settings.telegramChatId, text: item.text }),
        });
        if (res && res.ok) via.push('telegram');
      } catch { /* as above */ }
    }
    item.deliveredVia = via;
    return item;
  }

  async function fire(account, rule, text) {
    const item = {
      id: id('evt'), ts: now(), alertId: rule.id, kind: rule.kind,
      coinId: rule.coinId || null, text, read: false, deliveredVia: ['in-app'],
    };
    rule.lastFiredAt = now();
    account.alertFeed.unshift(item);
    if (account.alertFeed.length > FEED_CAP) account.alertFeed.length = FEED_CAP;
    await deliver(account, item);
    store.saveAccount();
    return item;
  }

  // ---- the sweep -------------------------------------------------------------------

  async function tick() {
    const summary = { sampled: 0, fired: [], errors: [] };
    const accounts = store.allAccounts();
    // Sample every coin any active price rule names (once per coin).
    const wanted = new Set();
    for (const account of accounts) {
      for (const rule of account.alerts) {
        if (rule.status === 'active' && rule.coinId) wanted.add(rule.coinId);
      }
    }
    const prices = new Map();
    const deadNow = new Set();
    for (const coinId of wanted) {
      try {
        const coin = await market.getCoin(coinId);
        if (coin && coin.current_price > 0) {
          prices.set(coinId, coin.current_price);
          sample(coinId, coin.current_price);
          summary.sampled++;
        } else if (coin && coin.current_price === 0) {
          // A non-null row priced at zero is a CONFIRMED death
          // (the provider answers null for an unconfirmed zero) —
          // the dead-market rules read exactly this.
          deadNow.add(coinId);
        }
      } catch { /* an unpriced coin simply cannot fire this sweep */ }
    }

    for (const account of accounts) {
      for (const rule of account.alerts) {
        if (rule.status !== 'active') continue;
        try {
          if (rule.kind === 'price-move') {
            const price = prices.get(rule.coinId);
            if (price == null) continue;
            const base = windowBase(rule.coinId, rule.windowMs);
            if (!base || base.t === now()) continue;
            const change = ((price - base.price) / base.price) * 100;
            const hit = Math.abs(change) >= rule.pct
              && (rule.direction === 'any' || (rule.direction === 'up' ? change > 0 : change < 0));
            const cooled = !rule.lastFiredAt || now() - rule.lastFiredAt >= rule.windowMs;
            if (hit && cooled) {
              const item = await fire(account, rule,
                `${rule.coinId} moved ${change >= 0 ? '+' : ''}${change.toFixed(1)}% in the last ${Math.round(rule.windowMs / 60_000)}m — your ${rule.pct}% alert fired.`);
              summary.fired.push({ address: account.address, alertId: rule.id, itemId: item.id });
            }
          } else if (rule.kind === 'price-cross') {
            const price = prices.get(rule.coinId);
            if (price == null) continue;
            const prev = rule.lastPrice;
            rule.lastPrice = price;
            if (prev == null) { store.saveAccount(); continue; }
            const crossed = rule.direction === 'above'
              ? prev < rule.targetPrice && price >= rule.targetPrice
              : prev > rule.targetPrice && price <= rule.targetPrice;
            if (crossed) {
              const item = await fire(account, rule,
                `${rule.coinId} crossed ${rule.direction} $${rule.targetPrice} — now $${price}. Your price-cross alert fired.`);
              summary.fired.push({ address: account.address, alertId: rule.id, itemId: item.id });
            } else {
              store.saveAccount();
            }
          } else if (rule.kind === 'dead-market') {
            if (deadNow.has(rule.coinId)) {
              if (!rule.deadFired) {
                rule.deadFired = true;
                const item = await fire(account, rule,
                  `${rule.coinId}'s market is confirmed dead — the lanes price it at zero, and a position in it settles at zero. If you hold it, there is nothing left to sell into; the lesson is the exit that never came. Your dead-market alert fired.`);
                summary.fired.push({ address: account.address, alertId: rule.id, itemId: item.id });
              }
            } else if (rule.deadFired && prices.has(rule.coinId)) {
              // Priced again: the death is over (a relisting, a
              // lane recovery) — re-arm for the next one.
              rule.deadFired = false;
              store.saveAccount();
            }
          } else if (rule.kind === 'wallet-activity') {
            if (!wallet || typeof wallet.latestSignatures !== 'function') continue;
            const sigs = await wallet.latestSignatures(account.address, 10);
            if (!sigs.length) continue;
            const newest = sigs[0].signature;
            if (!account.walletCursor) {
              // First look: the cursor is set silently — the
              // backlog is history, not news.
              account.walletCursor = newest;
              store.saveAccount();
              continue;
            }
            if (newest === account.walletCursor) continue;
            const fresh = [];
            for (const s of sigs) {
              if (s.signature === account.walletCursor) break;
              fresh.push(s);
            }
            account.walletCursor = newest;
            const failed = fresh.filter((s) => s.failed).length;
            const item = await fire(account, rule,
              `Your wallet made ${fresh.length} new transaction(s)${failed ? ` — ${failed} of them failed on-chain` : ''}. Your wallet-activity alert fired.`);
            summary.fired.push({ address: account.address, alertId: rule.id, itemId: item.id });
          }
        } catch (err) {
          summary.errors.push({ address: account.address, alertId: rule.id, error: err.code || err.message });
        }
      }
    }
    return summary;
  }

  return {
    toggleWatch, createAlert, deleteAlert, setSettings, markFeedRead, tick,
    telegramConfigured: () => Boolean(telegramToken),
  };
}

module.exports = { createAlertEngine, ipIsPublic, parseIpv6, validateWebhookUrl, ALERT_CAP };
