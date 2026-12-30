'use strict';

/**
 * Frank Energie day-ahead prices, and the trade decision that follows from them.
 *
 * A stored kWh only earns money when the day's spread covers the round trip:
 *
 *   return >= buy / efficiency + wear
 *
 * But "return" is not one number. A kWh the house eats avoids an import at the
 * full all-in price; a kWh that goes onto the grid earns the bare market price.
 * How far apart those two are depends entirely on the contract, and the answer
 * is not obvious — read a real invoice before assuming.
 *
 * Measured on this one: energy tax is levied on the year's NET import, so an
 * exported kWh takes a taxed kWh off the bill just as a self-consumed one does.
 * What is left between the two is only the supply and feed-in fees, a flat
 * amount per kWh rather than a share of the price. That is the feedInPenalty —
 * set it to what your own invoice shows. Net metering ends on 2027-01-01; from
 * then on an exported kWh earns the market price minus the exportFee, which
 * exportValue() switches to per slot.
 *
 * Everything here turns that one inequality into a handful of yes/no answers a
 * Flow can act on, so no Flow has to carry a hard-coded price threshold. Fixed
 * thresholds break on the days that matter: on a day where every hour is above
 * 23 ct the battery would never buy, and on a flat day it would trade all day
 * for nothing. The spread moves, so the thresholds have to move with it.
 *
 * This class is only the front door. The work is in lib/prices/:
 *
 *   PriceSource     fetches, checks and stores the price rows of a day
 *   PriceClock      the market clock and the quarters on it
 *   SlotJudge       what one slot is good for: buy, sell, peak
 *   PricePlanner    the plan for now, from the prices and the battery
 *   PriceCurve      a whole day for the charts
 *   QuarterRanking  the cheapest quarters before a deadline
 *
 * Only PriceSource and QuarterRanking keep anything; the rest is arithmetic.
 */

const PriceClock = require('./prices/PriceClock');
const PriceSource = require('./prices/PriceSource');
const PricePlanner = require('./prices/PricePlanner');
const PriceCurve = require('./prices/PriceCurve');
const QuarterRanking = require('./prices/QuarterRanking');
const SlotJudge = require('./prices/SlotJudge');

class FrankPrices {

  /**
   * @param {object} [options] What PriceSource takes, and:
   * @param {{read: function(): object, write: function(object): *}} [options.rankStore]
   *   Where the cheapest-quarter rankings survive a restart.
   */
  constructor({ rankStore, ...options } = {}) {
    this.source = new PriceSource(options);
    this._ranking = new QuarterRanking(rankStore, this.source.error);
  }

  /**
   * The day plan, or null when no prices could be obtained at all.
   * Never throws: a price outage must not take the battery poll down with it.
   */
  async getPlan(options = {}, now = Date.now()) {
    const analysis = await this.analyse(options, now);
    return analysis ? analysis.plan : null;
  }

  /** The plan with everything it was worked out from (see PricePlanner.analyse), or null. */
  async analyse(options = {}, now = Date.now()) {
    let rows = await this.source.rowsFor(now);
    if (!rows || !rows.length) return null;
    // Tomorrow is published in the early afternoon and simply absent before.
    const tomorrow = await this._tomorrow(now);
    // A day with a hole where "now" should be must not leave the last price
    // standing: patch the hole from the fallback, or plan nothing at all.
    if (!rows.some((row) => now >= row.from && now < row.till)) {
      rows = await this.source.patchFromFallback(now) || rows;
    }
    return PricePlanner.analyse({
      rows,
      tomorrow,
      previousRows: this.source.previousRows,
      settings: this._settings(options),
      now,
      source: this.source.sourceFor(now),
    });
  }

  /**
   * The whole day, slot by slot, with the verdict the plan would give at each.
   * Insights can only ever draw what a value was at the moment it was recorded,
   * so it cannot show the hours still to come; this can, because the day is
   * already in hand after one fetch. Null when that day has no prices.
   */
  async getCurve(options = {}, now = Date.now(), day = 'today') {
    const isTomorrow = day === 'tomorrow';
    const when = isTomorrow ? PriceClock.nextDayStart(now) : now;
    const rows = await this.source.rowsFor(when, now);
    if (!rows || !rows.length) return null;
    // Today's analysis is wanted either way: for today it is the plan itself,
    // for tomorrow it says how much charge is left over at midnight.
    const analysis = await this.analyse(options, now);
    const input = {
      rows,
      analysis,
      previousRows: this.source.previousRows,
      settings: this._settings(options),
      now,
    };
    if (isTomorrow) return PriceCurve.tomorrow({ ...input, source: this.source.sourceFor(when) });
    const tomorrow = analysis ? [] : await this._tomorrow(now);
    return PriceCurve.today({ ...input, tomorrow, source: this.source.sourceFor(when) });
  }

  /** What a kWh exported in slot `row` earns with these options, EUR/kWh. */
  exportValueOf(row, options) {
    return SlotJudge.exportValue(row, this._settings(options));
  }

  /**
   * The `count` cheapest known quarters from now until `until` (ms), fixed the
   * first time they are asked for (see QuarterRanking.choose).
   */
  async cheapestQuarters(count, until, now = Date.now()) {
    const today = await this.source.rowsFor(now) || [];
    // An hourly slot is cut into four quarters at the same price, so a count of
    // quarters means the same thing whatever resolution the source delivers.
    const quarters = PriceClock.toQuarters(today.concat(await this._tomorrow(now)))
      .filter((row) => row.till > now);
    return this._ranking.choose(quarters, count, until, now);
  }

  async _tomorrow(now) {
    return await this.source.rowsFor(PriceClock.nextDayStart(now), now) || [];
  }

  _settings(options) {
    return PricePlanner.settings(options, this.source.isFrank);
  }

}

module.exports = FrankPrices;
