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
 *     through the wallet lane — the Mirror's activity, live).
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
const { AppError } = require('./errors');

const id = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
const FEED_CAP = 100;
const SAMPLE_CAP_MS = 24 * 3_600_000; // the longest window a rule may span

function createAlertEngine({
  store,
  market,
  wallet = null,
  now = () => Date.now(),
  fetchImpl = (...args) => fetch(...args),
  telegramToken = process.env.TELEGRAM_BOT_TOKEN || null,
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
    const kind = String(input.kind || '');
    if (!['price-move', 'price-cross', 'wallet-activity'].includes(kind)) {
      throw new AppError('BAD_REQUEST', 'kind must be price-move, price-cross, or wallet-activity');
    }
    const rule = {
      id: id('alr'), kind, status: 'active', createdAt: now(),
      lastFiredAt: null, lastPrice: null,
    };
    if (kind === 'price-move') {
      if (!input.coinId) throw new AppError('BAD_REQUEST', 'coinId is required for a price-move alert');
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
      if (!input.coinId) throw new AppError('BAD_REQUEST', 'coinId is required for a price-cross alert');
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
      else {
        const u = String(webhookUrl);
        if (!/^https?:\/\//i.test(u) || u.length > 500) throw new AppError('BAD_REQUEST', 'webhookUrl must be an http(s) URL');
        account.alertSettings.webhookUrl = u;
      }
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

  async function deliver(account, item) {
    const via = ['in-app'];
    const settings = account.alertSettings || {};
    if (settings.webhookUrl) {
      try {
        const res = await fetchImpl(settings.webhookUrl, {
          method: 'POST',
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
    for (const coinId of wanted) {
      try {
        const coin = await market.getCoin(coinId);
        if (coin && coin.current_price > 0) {
          prices.set(coinId, coin.current_price);
          sample(coinId, coin.current_price);
          summary.sampled++;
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

module.exports = { createAlertEngine };
