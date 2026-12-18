'use strict';
/**
 * The in-app screener (2026-12-18, jack-of-all-trades item 5):
 * the server-side query layer over the served universe — the
 * lanes' rows, CoinGecko's trending ranks, and the caller's own
 * watchlist — behind one read. The desk's table already filtered
 * client-side over whatever page it had loaded; the screener
 * answers over the WHOLE served list with the filters applied
 * before the page is cut, and it is the pumps' board surface:
 * looking was never gated, so the route is public like the
 * markets list, and a session only adds its stars.
 *
 * Filters are floors (liquidity / market cap / 24h volume), the
 * sorts are the desk's own, and `trending` orders by the
 * trending rank the lanes report. A row the lanes price at zero
 * (a confirmed dead market) screens as what it is — it is never
 * quietly dropped from a result it belongs in, and never
 * presented as alive: it carries `dead: true`.
 */
const SORTS = {
  desk: null,
  mcap: (a, b) => (b.marketCap || 0) - (a.marketCap || 0),
  volume: (a, b) => (b.volume24h || 0) - (a.volume24h || 0),
  change: (a, b) => (b.change24h || 0) - (a.change24h || 0),
  price: (a, b) => (b.price || 0) - (a.price || 0),
  trending: (a, b) => (a.trendingRank || 1e9) - (b.trendingRank || 1e9),
};

function numOrNull(v) {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
}

function screen(rows = [], { trending = new Map(), watchlist = [], query = {} } = {}) {
  const minLiq = numOrNull(query.minLiq);
  const minMcap = numOrNull(query.minMcap);
  const minVol = numOrNull(query.minVol);
  const sort = Object.prototype.hasOwnProperty.call(SORTS, query.sort) ? query.sort : 'desk';
  const watchOnly = query.watchOnly === true || query.watchOnly === 'true' || query.watchOnly === '1';
  const trendingOnly = query.trendingOnly === true || query.trendingOnly === 'true' || query.trendingOnly === '1';
  const limitRaw = Number(query.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 100;
  const watched = new Set(watchlist || []);

  let out = rows.map((r) => ({
    id: r.id,
    symbol: r.symbol || r.id,
    name: r.name || r.id,
    price: r.current_price != null ? r.current_price : null,
    change24h: r.price_change_percentage_24h != null ? r.price_change_percentage_24h : null,
    marketCap: r.market_cap != null ? r.market_cap : null,
    volume24h: r.volume24h != null ? r.volume24h : (r.total_volume != null ? r.total_volume : null),
    liquidity: r.liquidity != null ? r.liquidity : null,
    trendingRank: trending && typeof trending.get === 'function' ? (trending.get(r.id) ?? null) : null,
    watched: watched.has(r.id),
    dead: r.current_price === 0,
    source: r.source || null,
  }));
  if (minLiq != null) out = out.filter((c) => c.liquidity != null && c.liquidity >= minLiq);
  if (minMcap != null) out = out.filter((c) => c.marketCap != null && c.marketCap >= minMcap);
  if (minVol != null) out = out.filter((c) => c.volume24h != null && c.volume24h >= minVol);
  if (watchOnly) out = out.filter((c) => c.watched);
  if (trendingOnly) out = out.filter((c) => c.trendingRank != null);
  const total = out.length;
  if (SORTS[sort]) out = [...out].sort(SORTS[sort]);
  return {
    rows: out.slice(0, limit), total, sort,
    filters: { minLiq, minMcap, minVol, watchOnly, trendingOnly },
    note: 'The served universe, screened server-side. A row priced at zero is a confirmed dead market and is labeled dead, never hidden and never dressed as alive.',
  };
}

module.exports = { screen, SORTS };
