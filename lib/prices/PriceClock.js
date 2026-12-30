'use strict';

/**
 * The market clock, and the slots of time a price applies to.
 *
 * Stateless: every method takes a moment in milliseconds or a price row
 * ({ from, till, price, market }) and answers from that alone.
 */

// Day-ahead prices are Dutch market days, 00:00-24:00 Amsterdam time, and every
// "today" and "tomorrow" here means that day - never the clock of the process,
// which on Homey is UTC. hourCycle h23: some engines print midnight as "24".
const MARKET_TIME_ZONE = 'Europe/Amsterdam';
const MARKET_CLOCK = new Intl.DateTimeFormat('en-CA', {
  timeZone: MARKET_TIME_ZONE,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23',
});

const QUARTER_MS = 15 * 60 * 1000;
// A slot this short or shorter is a quarter (or half) hour, not a whole one.
const SHORT_SLOT_MS = 30 * 60 * 1000;

class PriceClock {

  /**
   * YYYY-MM-DD of the market day `date` falls in. Explicitly in Amsterdam
   * time: Homey runs apps in UTC, so the process's own timezone put 00:00-02:00
   * (CEST) in the previous day - the first eight quarters of every day were
   * dropped, and for those two hours no price was "now" at all.
   */
  static localDate(date) {
    const parts = PriceClock.zoneParts(date.getTime());
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  /** The hour (0-23) on the market clock. */
  static localHour(ms) {
    return Number(PriceClock.zoneParts(ms).hour);
  }

  /** A moment safely inside the market day after the one `now` falls in. */
  static nextDayStart(now) {
    // Noon is far from the 02:00/03:00 clock change, so +24 h from it always
    // lands in the next day, whether that day has 23, 24 or 25 hours.
    const [y, m, d] = PriceClock.localDate(new Date(now)).split('-').map(Number);
    const guess = Date.UTC(y, m - 1, d, 12);
    const noon = guess - PriceClock.zoneOffsetMs(guess);
    return noon + 24 * 3600 * 1000;
  }

  /**
   * The next moment the clock in `timeZone` reads `hhmm` ("07:00"), strictly
   * after the start of the current quarter: a time earlier than now - or now
   * itself - is tomorrow.
   */
  static nextClockTime(now, hhmm, timeZone = MARKET_TIME_ZONE) {
    const match = /^([0-9]{1,2}):([0-9]{2})$/.exec(String(hhmm || '').trim());
    if (!match) throw new Error(`Invalid time: ${hhmm}`);
    const [hour, minute] = [Number(match[1]), Number(match[2])];
    if (hour > 23 || minute > 59) throw new Error(`Invalid time: ${hhmm}`);
    const clock = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    });
    const parts = (ms) => {
      const out = {};
      for (const { type, value } of clock.formatToParts(new Date(ms))) out[type] = Number(value);
      return out;
    };
    const offset = (ms) => {
      const p = parts(ms);
      return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
    };
    const today = parts(now);
    for (let day = 0; day <= 2; day++) {
      const wall = Date.UTC(today.year, today.month - 1, today.day + day, hour, minute);
      // Twice, so a guess on the wrong side of a clock change settles.
      let at = wall - offset(wall);
      at = wall - offset(at);
      if (at > PriceClock.quarterStart(now)) return at;
    }
    throw new Error(`Invalid time: ${hhmm}`);
  }

  /** "HH:MM" on the clock of `timeZone`. */
  static clockText(ms, timeZone = MARKET_TIME_ZONE) {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).format(new Date(ms));
  }

  /** The start of the quarter `ms` falls in. */
  static quarterStart(ms) {
    return Math.floor(ms / QUARTER_MS) * QUARTER_MS;
  }

  /** Length of a price slot in hours: 0.25 for a quarter, 1 for an hour. */
  static slotHours(row) {
    return (row.till - row.from) / 3600000;
  }

  /** Total length of some slots in hours, to the quarter. */
  static sumHours(slots) {
    const hours = slots.reduce((sum, row) => sum + PriceClock.slotHours(row), 0);
    return Math.round(hours * 4) / 4;
  }

  static toQuarters(rows) {
    const out = [];
    for (const row of rows) {
      for (let from = row.from; from < row.till; from += QUARTER_MS) {
        out.push({ ...row, from, till: Math.min(row.till, from + QUARTER_MS) });
      }
    }
    return out;
  }

  /** Quarters needed to put `kwh` in at `kw`: 20 kWh at 6.9 kW is 12. */
  static quartersFor(kwh, kw) {
    if (!(kwh > 0) || !(kw > 0)) return 0;
    // The epsilon keeps 5 kWh at 5 kW at four quarters, not five.
    return Math.ceil(kwh / (kw * 0.25) - 1e-9);
  }

  static zoneParts(ms) {
    const out = {};
    for (const { type, value } of MARKET_CLOCK.formatToParts(new Date(ms))) out[type] = value;
    return out;
  }

  /** How far the market clock runs ahead of UTC at `ms` (1 or 2 hours). */
  static zoneOffsetMs(ms) {
    const p = PriceClock.zoneParts(ms);
    const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    return asUtc - Math.floor(ms / 1000) * 1000;
  }

}

module.exports = PriceClock;
module.exports.SHORT_SLOT_MS = SHORT_SLOT_MS;
