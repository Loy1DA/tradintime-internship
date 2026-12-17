'use strict';
/**
 * The publisher wire (WS2, 2026-12-17): CoinDesk, Cointelegraph,
 * Decrypt, and The Block, polled server-side every ten minutes
 * and served at /api/news/wire.
 *
 * HEADLINES AND LINKS ONLY — that is the whole design. The
 * parser reads each item's title, link, and date and nothing
 * else: descriptions, summaries, and article bodies are never
 * extracted, never stored, never served. Every item carries
 * its publisher's name (attribution is a field, not a hope),
 * and the read sends the reader to the publisher's own page.
 *
 * The merge dedupes by link, newest first, capped. One feed
 * down never sinks the wire: each feed reports its own state
 * (ok / items / last error) in the payload, a failed refresh
 * serves the last good wire labeled stale, and a wire that was
 * never read says unavailable.
 */
const POLL_MS = 10 * 60_000; // inside the brief's 5–15 minute band
const WIRE_CAP = 40;
const FEED_TIMEOUT_MS = 8_000;

const FEEDS = [
  { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'Cointelegraph', url: 'https://cointelegraph.com/rss' },
  { name: 'Decrypt', url: 'https://decrypt.co/feed' },
  { name: 'The Block', url: 'https://www.theblock.co/rss.xml' },
];

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function field(block, tag) {
  const m = block.match(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`));
  if (!m) return null;
  let v = m[1].trim();
  const cdata = v.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/);
  if (cdata) v = cdata[1];
  return decodeEntities(v).replace(/\s+/g, ' ').trim() || null;
}

/**
 * One feed's items: title + link + date, NOTHING else. An item
 * without a headline or an http(s) link is not an item.
 */
function parseFeed(xml, sourceName) {
  const items = [];
  const blocks = String(xml || '').match(/<item\b[^>]*>[\s\S]*?<\/item>/g) || [];
  for (const block of blocks.slice(0, 25)) {
    const title = field(block, 'title');
    const link = field(block, 'link');
    if (!title || !link || !/^https?:\/\//i.test(link)) continue;
    const rawDate = field(block, 'pubDate') || field(block, 'dc:date');
    const parsed = rawDate ? Date.parse(rawDate) : NaN;
    items.push({
      title,
      url: link,
      source: sourceName,
      publishedAt: Number.isFinite(parsed) ? new Date(parsed).toISOString() : null,
    });
  }
  return items;
}

function createNewsWire({ fetchImpl = (...a) => fetch(...a), now = () => Date.now(), pollMs = POLL_MS, feeds = FEEDS } = {}) {
  let cache = null; // { at, items, feeds }
  const feedState = new Map(); // name → { ok, items, lastOkAt, lastError }

  async function fetchText(url) {
    let ctl = null;
    try { ctl = new AbortController(); } catch { /* very old runtimes */ }
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { if (ctl) ctl.abort(); } catch { /* noop */ }
        reject(new Error(`timeout after ${FEED_TIMEOUT_MS}ms`));
      }, FEED_TIMEOUT_MS);
    });
    try {
      const res = await Promise.race([fetchImpl(url, { signal: ctl ? ctl.signal : undefined }), timeout]);
      if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`);
      return await res.text();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function refresh() {
    const perFeed = await Promise.all(feeds.map(async (feed) => {
      try {
        const xml = await fetchText(feed.url);
        const items = parseFeed(xml, feed.name);
        feedState.set(feed.name, { ok: true, items: items.length, lastOkAt: new Date(now()).toISOString(), lastError: null });
        return items;
      } catch (err) {
        const prev = feedState.get(feed.name) || { items: 0, lastOkAt: null };
        feedState.set(feed.name, {
          ok: false, items: prev.items, lastOkAt: prev.lastOkAt,
          lastError: err && err.message ? err.message : String(err),
        });
        return [];
      }
    }));
    const seen = new Set();
    const merged = [];
    for (const item of perFeed.flat()) {
      const key = item.url.replace(/\/$/, '');
      if (seen.has(key)) continue; // dedupe: the same story syndicated twice is one headline
      seen.add(key);
      merged.push(item);
    }
    merged.sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
    if (!merged.length && cache && cache.items.length) {
      // A total outage does not erase a good wire: the old one
      // stays, and the read below labels it stale.
      return { at: cache.at, items: cache.items, keptStale: true };
    }
    cache = { at: now(), items: merged.slice(0, WIRE_CAP) };
    return { ...cache, keptStale: false };
  }

  function feedReport() {
    const out = {};
    for (const feed of feeds) {
      out[feed.name] = feedState.get(feed.name) || { ok: null, items: 0, lastOkAt: null, lastError: null };
    }
    return out;
  }

  /** The wire read: fresh inside the poll window, stale-labeled past it, honest when never read. */
  async function read() {
    if (cache && now() - cache.at < pollMs) {
      return { available: true, stale: false, items: cache.items, feeds: feedReport(), at: new Date(cache.at).toISOString() };
    }
    try {
      const fresh = await refresh();
      if (fresh.keptStale) {
        return { available: true, stale: true, items: fresh.items, feeds: feedReport(), at: new Date(fresh.at).toISOString() };
      }
      if (!fresh.items.length) {
        return { available: false, stale: false, items: [], feeds: feedReport(), at: new Date(fresh.at).toISOString() };
      }
      return { available: true, stale: false, items: fresh.items, feeds: feedReport(), at: new Date(fresh.at).toISOString() };
    } catch {
      if (cache) {
        return { available: true, stale: true, items: cache.items, feeds: feedReport(), at: new Date(cache.at).toISOString() };
      }
      return { available: false, stale: false, items: [], feeds: feedReport(), at: null };
    }
  }

  return { read, refresh, feeds: FEEDS };
}

module.exports = { createNewsWire, parseFeed, FEEDS, POLL_MS, WIRE_CAP };
