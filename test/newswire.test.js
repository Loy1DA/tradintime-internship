'use strict';
/**
 * WS2 — the publisher wire: CoinDesk, Cointelegraph, Decrypt,
 * The Block. Headlines + links only (the parser must provably
 * never carry a body), attribution per item, dedupe by link,
 * per-feed failure isolation, and the stale honesty the other
 * keyless reads keep. All feeds mocked; no live call is made.
 */
const { createHarness } = require('./harness');
const { createNewsWire, parseFeed, FEEDS } = require('../lib/newswire');
const { buildApp, createServer } = require('../server');

const rss = (items) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed</title>${items.map((i) => `
  <item><title>${i.title}</title><link>${i.link}</link><pubDate>${i.date}</pubDate><description>${i.body || 'BODY TEXT THAT MUST NEVER SURFACE'}</description></item>`).join('')}
</channel></rss>`;

async function run() {
  const h = createHarness('newswire');

  // ---- the parser: headlines + links + dates, and nothing else ---------------------
  {
    const items = parseFeed(rss([
      { title: 'Bitcoin &amp; the tape', link: 'https://example.com/a', date: 'Thu, 17 Dec 2026 10:00:00 GMT' },
      { title: '<![CDATA[Solana <b>surges</b>]]>', link: 'https://example.com/b', date: 'Thu, 17 Dec 2026 11:00:00 GMT' },
      { title: 'No link at all', link: '', date: 'Thu, 17 Dec 2026 12:00:00 GMT' },
      { title: 'A script link', link: 'javascript:alert(1)', date: 'Thu, 17 Dec 2026 12:00:00 GMT' },
    ]), 'CoinDesk');
    h.eq('parser: two valid items survive', items.length, 2);
    h.eq('parser: entities decode', items[0].title, 'Bitcoin & the tape');
    h.eq('parser: CDATA unwraps', items[1].title, 'Solana <b>surges</b>');
    h.eq('parser: the date parses to ISO', items[0].publishedAt, '2026-12-17T10:00:00.000Z');
    h.eq('parser: attribution is a field on every item', items.every((i) => i.source === 'CoinDesk'), true);
    h.eq('parser: an item carries exactly four keys — no body, no summary', Object.keys(items[0]).sort().join(','), 'publishedAt,source,title,url');
    h.eq('parser: the body text appears nowhere', JSON.stringify(items).includes('BODY TEXT'), false);
  }

  // ---- the wire: merge, dedupe, order, per-feed honesty ------------------------------
  {
    let t = 1_700_000_000_000;
    const now = () => t;
    const bodies = {
      'CoinDesk': rss([
        { title: 'Shared story', link: 'https://example.com/shared', date: 'Tue, 14 Nov 2023 10:00:00 GMT' },
        { title: 'Older desk story', link: 'https://example.com/old', date: 'Tue, 14 Nov 2023 09:00:00 GMT' },
      ]),
      'Cointelegraph': rss([
        { title: 'Shared story (syndicated)', link: 'https://example.com/shared/', date: 'Tue, 14 Nov 2023 10:05:00 GMT' },
        { title: 'Newest story', link: 'https://example.com/new', date: 'Tue, 14 Nov 2023 12:00:00 GMT' },
      ]),
    };
    let down = false;
    const fetchImpl = async (url) => {
      const feed = FEEDS.find((f) => f.url === url);
      if (!feed) throw new Error(`unexpected ${url}`);
      if (down && feed.name === 'Decrypt') throw new Error('decrypt down');
      const body = bodies[feed.name];
      if (!body) return { ok: true, text: async () => rss([]) };
      return { ok: true, text: async () => body };
    };
    const wire = createNewsWire({ fetchImpl, now, pollMs: 60_000 });
    const read1 = await wire.read();
    h.eq('wire: available', read1.available, true);
    h.eq('wire: the syndicated duplicate is ONE headline', read1.items.filter((i) => i.url.replace(/\/$/, '') === 'https://example.com/shared').length, 1);
    h.eq('wire: newest first', read1.items[0].title, 'Newest story');
    h.eq('wire: every item names its publisher', read1.items.every((i) => ['CoinDesk', 'Cointelegraph', 'Decrypt', 'The Block'].includes(i.source)), true);
    h.eq('wire: an empty feed still reports ok', read1.feeds['The Block'].ok, true);

    down = true;
    t += 61_000; // past the poll window
    const read2 = await wire.read();
    h.eq('wire: one feed down does not sink the wire', read2.available, true);
    h.eq('wire: the dead feed says so', read2.feeds['Decrypt'].ok, false);
    h.check('wire: …with its error attached', /decrypt down/.test(read2.feeds['Decrypt'].lastError || ''));
    h.eq('wire: the surviving feeds still serve', read2.items.length > 0, true);
  }

  // ---- total outage: stale, never erased ------------------------------------------------
  {
    let t = 1_700_000_000_000;
    const now = () => t;
    let down = false;
    const fetchImpl = async (url) => {
      if (down) throw new Error('all down');
      const feed = FEEDS.find((f) => f.url === url);
      return { ok: true, text: async () => (feed.name === 'CoinDesk'
        ? rss([{ title: 'Lone story', link: 'https://example.com/lone', date: 'Tue, 14 Nov 2023 10:00:00 GMT' }])
        : rss([])) };
    };
    const wire = createNewsWire({ fetchImpl, now, pollMs: 60_000 });
    await wire.read();
    down = true;
    t += 61_000;
    const read = await wire.read();
    h.eq('outage: the last good wire survives', read.items.length, 1);
    h.eq('outage: …labeled stale', read.stale, true);
    const cold = createNewsWire({ fetchImpl: async () => { throw new Error('down'); }, now });
    const never = await cold.read();
    h.eq('outage: a wire never read says unavailable', never.available, false);
    h.eq('outage: …with no invented items', never.items.length, 0);
  }

  // ---- the route -------------------------------------------------------------------------
  {
    const stubWire = createNewsWire({
      fetchImpl: async (url) => ({
        ok: true,
        text: async () => (url.includes('coindesk')
          ? rss([{ title: 'Routed story', link: 'https://example.com/routed', date: 'Tue, 14 Nov 2023 10:00:00 GMT' }])
          : rss([])),
      }),
    });
    const app = buildApp({ marketKind: 'fixture', dataFile: null, newswire: stubWire });
    const server = createServer(app);
    await new Promise((r) => server.listen(0, r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/news/wire`);
      h.eq('route: /api/news/wire answers', res.status, 200);
      const body = await res.json();
      h.check('route: the payload is wire-shaped', Array.isArray(body.items) && typeof body.feeds === 'object');
      h.eq('route: the four publishers are the wire', Object.keys(body.feeds).sort().join(','), 'CoinDesk,Cointelegraph,Decrypt,The Block');
      h.eq('route: the routed headline arrives with its attribution', body.items[0] && body.items[0].source, 'CoinDesk');
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  return h.done();
}

module.exports = { run };
if (require.main === module) run();
