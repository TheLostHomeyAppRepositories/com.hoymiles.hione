'use strict';

/**
 * Where the prices come from: fetching, checking, keeping and storing them.
 *
 * Knows nothing about batteries. It answers one question - the price rows of
 * the market day a moment falls in - and never throws over an outage: a day it
 * cannot get is null.
 *
 * Frank's public GraphQL endpoint needs no key. The all-in price is the sum of
 * four components (see _fetch), which matches what the Frank app shows to the cent.
 * Anyone can use it, not only Frank customers: the market price is the same for
 * every Dutch supplier, and a different markup shifts every slot by the same
 * amount, which the plan barely notices (~0.2 ct through efficiency).
 *
 * A day Frank cannot deliver is taken from dynamisch-tarief.nl instead (also
 * keyless, sourced from ENTSO-E). Its market price matched Frank's to the
 * hundred-thousandth for all 96 quarters checked; its all-in price carries the
 * average supplier markup, ~0.4 ct above Frank's. It only lists the slots from
 * the current quarter on, so it stands in for a day, it does not replace one:
 * a stored day stays as it is, and Frank is asked again every few minutes.
 *
 * All of the above is the Netherlands. Any other bidding zone takes the bare
 * day-ahead price from Energy-Charts instead (see MarketPrices) and adds the
 * user's own surcharge and VAT; the decisions are the same ones.
 */

const MarketPrices = require('../MarketPrices');
const PriceClock = require('./PriceClock');

const ENDPOINT = 'https://frank-graphql-prod.graphcdn.app/';
const FALLBACK_ENDPOINT = 'https://www.dynamisch-tarief.nl/api/stroom/kwartierprijzen?uren=36';
const FALLBACK_NAME = 'dynamisch-tarief.nl';
const REQUEST_TIMEOUT_MS = 15000;

// Tomorrow is published around 13:00. Before that neither source has it, so
// asking the fallback every five minutes all morning would only be load on a
// hobby project; from this hour on a missing tomorrow means Frank is the problem.
const FALLBACK_TOMORROW_FROM_HOUR = 14;

// Energy-Charts limits requests per address, and the auction result is not out
// before about 13:00 anyway: outside the Netherlands tomorrow is not asked for
// before this hour, and a day that failed is retried at a slower pace.
const MARKET_TOMORROW_FROM_HOUR = 13;
const MARKET_RETRY_INTERVAL_MS = 15 * 60 * 1000;

// Prices are published once a day and never change afterwards, so once the rows
// for the local day are in hand there is nothing left to ask for until midnight.
// The retry interval only governs a day we do NOT have yet.
const RETRY_INTERVAL_MS = 5 * 60 * 1000;

class PriceSource {

  /**
   * @param {object} [options]
   * @param {{read: function(): object, write: function(object): *}} [options.store]
   *   Where fetched days survive a restart. Prices never change once published,
   *   so a restart during an internet outage can carry on with the day it
   *   already had instead of dropping every price decision until the line is
   *   back. Holds today and tomorrow only - a few kB.
   * @param {string} [options.zone] Bidding zone; 'NL' (the default) is Frank
   *   Energie, anything else the day-ahead market price for that zone.
   * @param {number} [options.surcharge] EUR/kWh added to the market price
   *   outside the Netherlands: taxes, grid fees and supplier markup, before VAT.
   * @param {number} [options.vat] VAT as a fraction (0.19), outside the
   *   Netherlands. Frank's prices already include it.
   */
  constructor({ log, error, endpoint, fallbackEndpoint, marketEndpoint, store, zone, surcharge, vat } = {}) {
    this.log = log || (() => {});
    this.error = error || (() => {});
    this._zone = zone || MarketPrices.FRANK_ZONE;
    this.isFrank = this._zone === MarketPrices.FRANK_ZONE;
    this._surcharge = Number.isFinite(surcharge) ? surcharge : 0;
    this._vat = Number.isFinite(vat) ? vat : 0;
    this._endpoint = endpoint || ENDPOINT;
    this._marketEndpoint = marketEndpoint || MarketPrices.ENDPOINT;
    // null switches the fallback off (tests); undefined means the default.
    // The fallback is a Dutch source, so no other zone has one.
    this._fallbackEndpoint = fallbackEndpoint === undefined ? FALLBACK_ENDPOINT : fallbackEndpoint;
    if (!this.isFrank) this._fallbackEndpoint = null;
    // What a day from the main source is called, in logs and in the store.
    this._primary = this.isFrank ? 'frank' : 'market';
    this._primaryName = this.isFrank ? 'Frank' : `Energy-Charts (${this._zone})`;
    this._retryMs = this.isFrank ? RETRY_INTERVAL_MS : MARKET_RETRY_INTERVAL_MS;
    // Stored days are only good for the zone and the surcharge they were
    // fetched with; a Dutch store carries no mark, as it never did.
    this._storeMark = this.isFrank ? null : `${this._zone}|${this._surcharge}|${this._vat}`;
    this._store = store || null;

    // One entry per local date: { rows, lastAttempt, source }. Only today and
    // tomorrow are ever asked for; past dates are dropped as the days roll over.
    this._cache = new Map();
    // One fallback answer covers today and tomorrow; kept for one retry interval
    // so both days are served by a single request.
    this._fallbackResponse = null;
    // Yesterday, kept in memory for one more day (see rowsFor).
    this.previousRows = null;
  }

  /**
   * Cached rows for the local day `when` falls in, fetching when needed.
   * `now` is the real clock and paces the retries; it only differs from
   * `when` when asking for tomorrow.
   */
  async rowsFor(when, now = when) {
    const date = PriceClock.localDate(new Date(when));
    const today = PriceClock.localDate(new Date(now));
    for (const key of [...this._cache.keys()]) {
      if (key >= today) continue;
      // Kept in memory for one more day: the cheapest slot of the last 24 hours
      // is what an untracked charge on board is assumed to have cost.
      const old = this._cache.get(key);
      if (old && old.rows) this.previousRows = old.rows;
      this._cache.delete(key);
    }

    let entry = this._cache.get(date);
    if (!entry) {
      entry = { rows: null, lastAttempt: 0, source: null, standIn: null };
      this._cache.set(date, entry);
    }
    // A day from the fallback is kept but not final: Frank is still asked.
    if (entry.rows && entry.source !== 'fallback') return entry.rows;

    if (!entry.rows) {
      // A day fetched before the last restart is as good as a fresh one -
      // unless it was stored in whole hours, before quarter-hour prices. That
      // day is fetched again, and the hourly copy only stands in while the
      // fetch fails.
      const saved = this._savedRows(date);
      const savedHourly = saved && saved.some((row) => row.till - row.from > PriceClock.SHORT_SLOT_MS);
      const savedSource = this._savedSource(date);
      // Before 1.1.9 a Frank day was stored without its first two hours (see
      // localDate); such a day is fetched again, like an hourly one.
      const savedShort = saved && savedSource !== 'fallback' && !PriceSource.coversDay(saved, date);
      if (saved && !savedHourly && !savedShort) {
        entry.rows = saved;
        entry.source = savedSource;
        this.log(`[Prices] ${saved.length} prices for ${date} from storage`
          + (savedSource === 'fallback' ? ` (${FALLBACK_NAME})` : ''));
        if (savedSource !== 'fallback') return saved;
      } else {
        entry.standIn = saved;
      }
    }

    const current = entry.rows || entry.standIn || null;
    if (now - entry.lastAttempt < this._retryMs) return current;
    // Not published yet, and no reason to ask a rate-limited source to say so.
    if (!this.isFrank && date !== today
        && PriceClock.localHour(now) < MARKET_TOMORROW_FROM_HOUR) return current;

    entry.lastAttempt = now;
    let frankError;
    try {
      // Asked for a day that is not published yet, the endpoint may answer
      // with nothing or with neighbouring hours; only the day itself counts.
      const rows = (await this._fetch(date))
        .filter((row) => PriceClock.localDate(new Date(row.from)) === date);
      if (!rows.length) throw new Error('no prices returned');
      if (entry.source === 'fallback') this.log(`[Prices] Frank is back for ${date}`);
      entry.rows = rows;
      entry.source = this._primary;
      entry.standIn = null;
      this.log(`[Prices] ${rows.length} prices for ${date}`);
      this._saveRows(today);
      return rows;
    } catch (err) {
      frankError = err;
    }

    // Tomorrow is not out until the early afternoon. That is the normal state
    // of affairs, not something to log every five minutes - or to send the
    // fallback after, which does not have it either.
    const isToday = date === today;
    if (isToday) this.error(`${this._primaryName} prices failed: ${frankError.message}`);
    if (!isToday && PriceClock.localHour(now) < FALLBACK_TOMORROW_FROM_HOUR) return current;

    const backup = await this._fallbackRows(date, now);
    if (!backup || !backup.length) return current;

    // The fallback starts at the current quarter, so each answer is shorter
    // than the one before. Merge rather than replace, or the morning's slots -
    // and with them the day low every decision is measured against - would
    // drain away over the day.
    const known = entry.source === 'fallback' ? entry.rows : null;
    const merged = PriceSource.mergeRows(known, backup);
    if (entry.source !== 'fallback') {
      this.log(`[Prices] ${merged.length} prices for ${date} from ${FALLBACK_NAME}`
        + ` (Frank: ${frankError.message})`);
    }
    entry.rows = merged;
    entry.source = 'fallback';
    entry.standIn = null;
    this._saveRows(today);
    return merged;
  }

  /**
   * Fill today's rows from the fallback when they lack the current slot.
   * Returns the patched rows, or null when the fallback cannot help either.
   * The day is then marked as a fallback day, so Frank is asked again and
   * replaces it whole once it delivers.
   */
  async patchFromFallback(now) {
    const date = PriceClock.localDate(new Date(now));
    const entry = this._cache.get(date);
    if (!entry || !entry.rows) return null;
    const backup = await this._fallbackRows(date, now);
    if (!backup || !backup.some((row) => now >= row.from && now < row.till)) return null;
    this.log(`[Prices] no price for now in the ${date} rows - patched from ${FALLBACK_NAME}`);
    // Frank's slots win where they exist; the fallback only fills the hole.
    entry.rows = PriceSource.mergeRows(backup, entry.rows);
    // Frank is asked again at the normal retry pace, not on the very next call:
    // while its day keeps the hole, an immediate retry got the same hole back and
    // every Flow condition that read the plan cost a request and two store writes.
    entry.source = 'fallback';
    this._saveRows(date);
    return entry.rows;
  }

  /** Where the rows for the local day `when` falls in came from, if known. */
  sourceFor(when) {
    const entry = this._cache.get(PriceClock.localDate(new Date(when)));
    return (entry && entry.rows && entry.source) || null;
  }

  /**
   * The fallback's rows for `date`, or null. One request serves both days for
   * a retry interval; a failure is logged and never thrown.
   */
  async _fallbackRows(date, now) {
    if (!this._fallbackEndpoint) return null;
    let response = this._fallbackResponse;
    if (!response || now - response.at >= RETRY_INTERVAL_MS) {
      try {
        response = { at: now, rows: await this._fetchFallback() };
      } catch (err) {
        response = { at: now, rows: [] };
        this.error(`${FALLBACK_NAME} prices failed: ${err.message}`);
      }
      this._fallbackResponse = response;
    }
    return response.rows.filter((row) => PriceClock.localDate(new Date(row.from)) === date);
  }

  async _fetchFallback() {
    const payload = await this._getJson(this._fallbackEndpoint, { headers: { Accept: 'application/json' } });
    const rows = payload && payload.prices;
    if (!Array.isArray(rows) || !rows.length) throw new Error('no prices returned');
    return rows
      .map((row) => ({
        from: new Date(row.from).getTime(),
        till: new Date(row.till).getTime(),
        // `price` includes the average supplier markup; `market_price` is the
        // bare day-ahead price, the same figure Frank calls marketPrice.
        price: row.price,
        market: row.market_price,
      }))
      .filter((row) => Number.isFinite(row.from) && Number.isFinite(row.till)
        && Number.isFinite(row.price) && Number.isFinite(row.market))
      .sort((a, b) => a.from - b.from);
  }

  /** True when `rows` run from 00:00 to 24:00 of market day `date`. */
  static coversDay(rows, date) {
    if (!rows.length) return false;
    const first = rows[0].from;
    const last = rows[rows.length - 1].till;
    const atMidnight = (ms) => {
      const p = PriceClock.zoneParts(ms);
      return p.hour === '00' && p.minute === '00';
    };
    return PriceClock.localDate(new Date(first)) === date && atMidnight(first)
      && PriceClock.localDate(new Date(last)) !== date && atMidnight(last);
  }

  /** Union of two row lists by start time; the newer list wins on overlap. */
  static mergeRows(older, newer) {
    const byFrom = new Map();
    for (const row of older || []) byFrom.set(row.from, row);
    for (const row of newer) byFrom.set(row.from, row);
    return [...byFrom.values()].sort((a, b) => a.from - b.from);
  }

  /** Rows stored for `date`, or null when absent or not trustworthy. */
  _savedRows(date) {
    if (!this._store) return null;
    let saved;
    try {
      saved = this._store.read();
    } catch (err) {
      return null;
    }
    // A day fetched for another zone, or priced with another surcharge, is
    // somebody else's day.
    if (((saved && saved.zone) || null) !== this._storeMark) return null;
    const rows = saved && saved[date];
    if (!Array.isArray(rows) || !rows.length) return null;
    const valid = rows.every((row) => row
      && Number.isFinite(row.from) && Number.isFinite(row.till)
      && Number.isFinite(row.price) && Number.isFinite(row.market)
      && PriceClock.localDate(new Date(row.from)) === date);
    return valid ? rows : null;
  }

  /** 'fallback' when the stored day came from the fallback, else the main source. */
  _savedSource(date) {
    if (!this._store) return this._primary;
    try {
      const saved = this._store.read();
      return saved && saved.sources && saved.sources[date] === 'fallback' ? 'fallback' : this._primary;
    } catch (err) {
      return this._primary;
    }
  }

  /** Persist the cached days from `today` on; older ones are left behind. */
  _saveRows(today) {
    if (!this._store) return;
    const out = {};
    const sources = {};
    for (const [date, entry] of this._cache) {
      if (date >= today && entry.rows) {
        out[date] = entry.rows;
        if (entry.source === 'fallback') sources[date] = 'fallback';
      }
    }
    // Under a key no date can collide with; stores written before it existed
    // simply have no sources, which reads as Frank.
    if (Object.keys(sources).length) out.sources = sources;
    if (this._storeMark) out.zone = this._storeMark;
    try {
      Promise.resolve(this._store.write(out))
        .catch((err) => this.error('Could not store prices: ' + err.message));
    } catch (err) {
      this.error('Could not store prices: ' + err.message);
    }
  }

  async _fetch(date) {
    if (!this.isFrank) {
      const payload = await this._getJson(
        MarketPrices.urlFor(this._zone, date, this._marketEndpoint),
        { headers: { Accept: 'application/json' } },
      );
      return MarketPrices.parse(payload, { surcharge: this._surcharge, vat: this._vat });
    }

    // Frank retired marketPricesElectricity(startDate, endDate) in late September
    // 2026; it now fails validation. marketPrices(date) returns the local day
    // (00:00-24:00 Amsterdam), and in quarter hours on request - the resolution
    // the day-ahead market itself now settles in. Within one hour the price can
    // run from 43 to 60 ct, so the plan buys and sells per quarter. Everything
    // downstream weighs a slot by its length, so an hourly day stored before
    // this change still plans correctly until it rolls off.
    const query = `{ marketPrices(date: "${date}", resolution: PT15M) { electricityPrices {`
      + ' from till marketPrice marketPriceTax sourcingMarkupPrice energyTaxPrice } } }';

    const payload = await this._getJson(this._endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    });

    if (payload && payload.errors && payload.errors.length) {
      throw new Error(payload.errors[0].message || 'GraphQL error');
    }
    const prices = payload && payload.data && payload.data.marketPrices;
    const rows = prices && prices.electricityPrices;
    if (!Array.isArray(rows) || !rows.length) throw new Error('no prices returned');

    return rows
      .map((row) => ({
        from: new Date(row.from).getTime(),
        till: new Date(row.till).getTime(),
        // price = what importing costs; market = what exporting earns.
        price: row.marketPrice + row.marketPriceTax + row.sourcingMarkupPrice + row.energyTaxPrice,
        market: row.marketPrice,
      }))
      .filter((row) => Number.isFinite(row.from) && Number.isFinite(row.price))
      .sort((a, b) => a.from - b.from);
  }

  /** fetch() with a timeout; resolves to the parsed JSON body. */
  async _getJson(url, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

}

module.exports = PriceSource;
