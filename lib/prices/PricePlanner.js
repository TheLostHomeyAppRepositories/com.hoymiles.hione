'use strict';

/**
 * The plan: what the battery should do now, how full it should be, and why.
 *
 * Pure: the same prices, settings and moment always give the same plan. It
 * reads no clock, fetches nothing and keeps nothing, so every situation can be
 * replayed in a test. FrankPrices fetches the prices and calls this.
 *
 * SlotJudge says what each slot is good for on its own; this looks at the
 * whole timeline and decides, in this order:
 *
 *   1. the floors, from the lowest price and what the charge on board cost
 *   2. the charge target: how full is full enough  (_chargeTarget)
 *   3. the quarters to buy in                       (buyWindow)
 *   4. whether to hold the charge on board          (holdVerdict)
 *   5. the one action the tile shows                (_action)
 *
 * All prices are in EUR/kWh.
 */

const PriceClock = require('./PriceClock');
const SlotJudge = require('./SlotJudge');

const DEFAULTS = {
  wearCost: 0.06,    // EUR/kWh, from the warranty throughput
  efficiency: 0.90,  // round trip
  minMargin: 0.05,   // EUR/kWh that must be left over before the battery moves
  buyBand: 0.02,     // buy within this much of the day low
  sellBand: 0.02,    // export within this much of the highest price still to come
  capacityKwh: 31.2, // usable pack energy across the full 0-100% span
  feedInPenalty: 0.0533, // EUR/kWh that exporting earns less than self-consuming, while netted
  exportFee: 0,       // EUR/kWh the supplier keeps off the market price, once nothing is netted; negative when it pays extra
  exportVat: 0,       // VAT the supplier pays on top of the market price for an export (0.21), if any
  chargeKw: 5,        // what a buy moment charges at: tomorrow's starting charge, and how many quarters to buy
  buyTolerance: 0.03, // EUR/kWh above the dearest quarter the charge needs that still counts as a buy
  floorSoc: 30,       // % the battery is allowed to discharge to
  // % a grid charge is aimed at, at most. Not the very top by default: the last
  // few percent charge slowly, and the room left means the sun still has
  // somewhere to go. A setting, because on a dear winter day the user may want
  // every kWh in, and in summer the room.
  maxChargeTarget: 95,
  sellKw: 5,          // what the battery delivers while selling; 0 = never plan to sell
};

// Buy moments by energy (see buyWindow). The charge power is counted at 80%:
// a Flow that guards the phases can turn a charge down while it runs (to 20%
// when the car starts), and a charge planned to the minute then ends short.
const CHARGE_DERATE = 0.8;
// A battery that is not charging yet only starts for more than this many
// percent missing. Without it one percent of drift at the target switched the
// buy moment, and with it the battery mode, off and on for the whole window.
const CHARGE_MARGIN_PCT = 2;
// When no dear slot is in sight, the charge is planned to be in by this time.
const BUY_DEADLINE_FALLBACK = '07:00';

const BRIDGE_MAX_SLOT_MS = PriceClock.SHORT_SLOT_MS;

// Dutch net metering (salderen) ends by law on 2027-01-01 00:00, Amsterdam
// time. From then on an exported kWh earns the market price, not the all-in one.
const NL_NET_METERING_END = Date.UTC(2026, 11, 31, 23);

class PricePlanner {

  /**
   * The defaults, the caller's options, and when this zone stops netting.
   * `isNetherlands`: no other zone nets exports against imports.
   */
  static settings(options, isNetherlands) {
    const settings = { ...DEFAULTS, ...options };
    if (settings.netMeteringUntil === undefined) {
      settings.netMeteringUntil = isNetherlands ? NL_NET_METERING_END : -Infinity;
    }
    return settings;
  }

  /**
   * The plan together with what it was worked out from: the timeline, where
   * "now" sits in it and the verdict for every slot, which the chart needs to
   * draw the day and to carry the charge on board over midnight.
   *
   * @param {object} input
   * @param {object[]} input.rows Today's price rows.
   * @param {object[]} input.tomorrow Tomorrow's, empty while not published.
   * @param {object[]} [input.previousRows] Yesterday's, when still known.
   * @param {object} input.settings From PricePlanner.settings().
   * @param {number} input.now
   * @param {string} [input.source] Where today's prices came from.
   * @returns {object|null} Null when no row covers `now`: a day with a hole
   *   must not leave the last price standing.
   */
  static analyse({ rows, tomorrow, previousRows, settings: given, now, source }) {
    // A copy: the cost of the charge on board is added to it below.
    const settings = { ...given };
    const current = rows.find((row) => now >= row.from && now < row.till);
    const ahead = rows.filter((row) => row.till > now);
    if (!current || !ahead.length) return null;

    // Every decision looks at one timeline - today and, once published,
    // tomorrow - instead of the calendar day. The calendar was the wrong cut: on
    // 2026-10-13 the cheapest quarter before a 57 ct morning was at 00:45, which
    // "today" could not see and "tomorrow" ruled out because tomorrow's midday
    // was cheaper still - although that midday came AFTER the morning it had to
    // pay for.
    const timeline = rows.concat(tomorrow);
    const index = timeline.indexOf(current);
    const day = PricePlanner._dayFigures(rows, ahead, tomorrow, settings);
    const { newFloor } = day;
    const cost = PricePlanner.costBasis(settings, rows, previousRows, now);
    settings.costBasis = cost.value;

    // The one place every verdict comes from: the chart colours, the Flow
    // conditions and the discharge floor tile all read this.
    const judged = SlotJudge.judge(timeline, index, settings, newFloor);
    const { flags, ranking } = judged;
    const dischargeFloor = judged.floors[index];
    const sellNow = flags.sell[index];
    const peakNow = flags.peak[index];

    const target = PricePlanner._chargeTarget(timeline, index, settings, flags, newFloor);
    const boosted = PricePlanner._weatherBoost(target.chargeTarget, tomorrow, settings);

    // Which of the quarters before the next dear stretch to buy in, now that the
    // target says how much is missing. Rewrites the buy verdicts up to that
    // stretch; past it, and when the charge is not known, the band still decides.
    const buyWindow = PricePlanner.buyWindow(timeline, index, settings, {
      newFloor, flags, chargeTarget: boosted.chargeTarget, now, assumedPeak: boosted.boostPct ? day.dayHigh : null,
    });
    const buyNow = flags.buy[index];
    // The floor for the charge on board can lie below the price a purchase for a
    // dearer peak still pays at. That quarter is for buying: "discharging pays"
    // as well would send the battery both ways at once.
    const dischargeNow = !buyNow && current.price >= dischargeFloor;
    const nextBuyAt = flags.buy.findIndex((isBuy, i) => i >= index && isBuy);

    // Whether to hold the charge on board through this slot (Self-Consumption).
    const hold = PricePlanner.holdVerdict(timeline, index, settings, flags);
    // Anything to gain anywhere in what is known, today and tomorrow: a buy, a
    // sale, a peak, or charge worth keeping for later. Without any, the day is
    // flat - whatever today's own spread says.
    const horizonPays = hold.holdNow || hold.useNow
      || [flags.buy, flags.sell, flags.peak].some((verdicts) => verdicts.some((v, i) => v && i >= index));

    const final = PricePlanner._finalTarget(boosted.chargeTarget, nextBuyAt, settings);
    const low = PricePlanner._lowestFrom(timeline, index);

    const plan = {
      priceNow: current.price,
      marketNow: current.market,
      feedInNow: SlotJudge.feedInPrice(current, settings),
      from: current.from,
      till: current.till,
      dayLow: day.dayLow,
      dayHigh: day.dayHigh,
      tomorrowLow: day.tomorrowLow,
      referenceLow: day.referenceLow,
      highAhead: Math.max(...ahead.map((row) => row.price)),
      marketHighAhead: Math.max(...ahead.map((row) => row.market)),
      breakEven: day.breakEven,
      dischargeFloor,
      newFloor,
      onBoardFloor: judged.board ? judged.board.floor : null,
      costBasis: cost.value,
      costSource: cost.source,
      lowAhead: low.price,
      lowAheadFrom: low.from,
      spreadPays: day.spreadPays,
      buyNow,
      dischargeNow,
      peakNow,
      sellNow,
      cheaperRefillAhead: PricePlanner._cheaperRefillAhead(ahead.concat(tomorrow), current, settings),
      hoursCovered: ranking ? PriceClock.sumHours(ranking.houseRows) : null,
      slotMinutes: Math.round(PriceClock.slotHours(current) * 60),
      chargeTarget: final.chargeTarget,
      energyNeededKwh: target.energyNeededKwh,
      buyWindow,
      buyRun: buyNow ? PricePlanner._buyRun(timeline, index, flags) : null,
      targetIsCurrent: final.targetIsCurrent,
      weatherBoostPct: boosted.boostPct && nextBuyAt !== -1 ? boosted.boostPct : 0,
      holdNow: hold.holdNow,
      useNow: hold.useNow,
      holdFor: hold.holdFor,
      horizonPays,
      nextBuyPrice: nextBuyAt === -1 ? null : timeline[nextBuyAt].price,
      nextBuyFrom: nextBuyAt === -1 ? null : timeline[nextBuyAt].from,
      action: PricePlanner._action({
        buyNow, sellNow, peakNow, dischargeNow, buyAhead: nextBuyAt !== -1, hold, horizonPays,
      }),
      source,
    };
    return { plan, settings, rows, timeline, index, judged };
  }

  /** The lows and highs of the day, and the floor for new charge that follows from them. */
  static _dayFigures(rows, ahead, tomorrow, settings) {
    const all = rows.map((row) => row.price);
    const dayLow = Math.min(...all);
    const dayHigh = Math.max(...all);
    const tomorrowLow = tomorrow.length ? Math.min(...tomorrow.map((row) => row.price)) : null;
    // The day low is what the battery is (or will be) filled at, so it is the
    // reference for every sell decision — not the lowest price still to come,
    // which climbs as the day passes and would block the evening peak.
    // Once tomorrow is known its low counts as well: a kWh spent tonight is
    // bought back tomorrow, and on a cheap tomorrow holding it back earns
    // nothing. This can only lower the floor, never raise it.
    const referenceLow = tomorrowLow === null ? dayLow : Math.min(dayLow, tomorrowLow);
    return {
      dayLow,
      dayHigh,
      tomorrowLow,
      referenceLow,
      ...PricePlanner.floorsFrom(referenceLow, settings),
      // "Today's spread" is kept for the Flow card. It does not gate buying: a
      // purchase is judged against the stretch it serves, and that stretch can
      // run past midnight.
      spreadPays: dayHigh >= PricePlanner.floorsFrom(dayLow, settings).newFloor,
    };
  }

  /**
   * What a kWh bought at `low` has to bring in: break-even, and the floor for
   * new charge with the asked margin on top. A kWh already on board is judged
   * against what it cost instead (see SlotJudge.judge), which can only be lower.
   */
  static floorsFrom(low, settings) {
    const breakEven = low / settings.efficiency + settings.wearCost;
    return { breakEven, newFloor: breakEven + settings.minMargin };
  }

  /**
   * What a kWh on board cost, in EUR/kWh: the tracked average when the device
   * keeps one, otherwise the cheapest slot of the last 24 hours - the price it
   * was most likely bought at. Null when neither is known.
   */
  static costBasis(settings, rows, previousRows, now) {
    if (Number.isFinite(settings.chargeCost)) return { value: settings.chargeCost, source: 'tracked' };
    const since = now - 24 * 3600 * 1000;
    const seen = (previousRows || []).concat(rows)
      .filter((row) => row.from >= since && row.from <= now);
    if (!seen.length) return { value: null, source: null };
    return { value: Math.min(...seen.map((row) => row.price)), source: 'fallback' };
  }

  /**
   * How full is full enough? Charging to a fixed 95% buys whatever the battery
   * happens to have room for, not what the day will ask of it. Every slot that
   * clears the floor wants the house's draw for its length; every slot where
   * exporting clears it too wants what the battery delivers while selling.
   * Summed, that is a number of kWh, and that is a target. On a flat winter
   * day nothing clears the floor and the target falls to the floor itself —
   * which is the correct answer: do not buy at all. Solar still to come is
   * deliberately NOT subtracted; without a calibrated forecast that would be a
   * guess, and a wrong guess here is worse than the blunt instrument it
   * replaces.
   *
   * Counted over what the next purchase has to cover: from the next buy moment
   * (this one, if it is one) to the cheaper refill after it. Both fields are
   * null when the house load or the capacity is not known.
   */
  static _chargeTarget(timeline, index, settings, flags, newFloor) {
    const { loadKw, capacityKwh } = settings;
    if (!(Number.isFinite(loadKw) && loadKw > 0 && Number.isFinite(capacityKwh) && capacityKwh > 0)) {
      return { chargeTarget: null, energyNeededKwh: null };
    }
    const buyAt = flags.buy.findIndex((isBuy, i) => i >= index && isBuy);
    // A bridged quarter is a buy only because its neighbours are, and the stretch
    // it opens itself ends at the cheaper neighbour after it - nothing to cover,
    // so the target fell to the floor for that one quarter and climbed back after
    // it: a stopped charge and two register writes (review 2026-10-27). Measure
    // from the run's next real buy instead; a bridge always has one right after.
    let stretchFrom = buyAt;
    while (stretchFrom !== -1 && !flags.buyRaw[stretchFrom]
        && flags.buy[stretchFrom + 1]) stretchFrom++;
    const sellKw = Number.isFinite(settings.sellKw) ? settings.sellKw : 0;
    const from = buyAt === -1 ? index : buyAt;
    const until = buyAt === -1
      ? timeline.length
      : SlotJudge.stretchEnd(timeline, stretchFrom, timeline[stretchFrom].price - settings.buyBand);
    // What a purchase covers is energy still to be bought, so it is weighed
    // against the floor for new charge, not the one for the charge on board.
    const energyNeededKwh = timeline.slice(from, until).reduce((sum, row) => {
      if (row.price < newFloor) return sum;
      const selling = sellKw > 0 && SlotJudge.exportValue(row, settings) >= newFloor;
      return sum + (selling ? Math.max(sellKw, loadKw) : loadKw) * PriceClock.slotHours(row);
    }, 0);
    const span = energyNeededKwh / capacityKwh * 100;
    const chargeTarget = Math.round(Math.max(settings.floorSoc,
      Math.min(PricePlanner.chargeCeiling(settings), settings.floorSoc + span)));
    return { chargeTarget, energyNeededKwh };
  }

  /**
   * Before tomorrow is published, a forecast of little wind and little sun
   * stands in for it (see WeatherOutlook): the target goes up by the set
   * percentage, and today's high is what that charge is expected to save.
   * Real prices always win - with tomorrow known this does nothing.
   */
  static _weatherBoost(chargeTarget, tomorrow, settings) {
    const boostPct = !tomorrow.length && settings.expectDearTomorrow
      && Number.isFinite(settings.weatherBoostPct) && settings.weatherBoostPct > 0
      && Number.isFinite(chargeTarget) ? settings.weatherBoostPct : 0;
    if (!boostPct) return { chargeTarget, boostPct };
    return {
      chargeTarget: Math.round(Math.min(PricePlanner.chargeCeiling(settings), chargeTarget + boostPct)),
      boostPct,
    };
  }

  /**
   * A target is what a buy moment charges to; without one ahead it can only be
   * where the battery already is, or its Self-Consumption reserve when that is
   * higher. Above the charge it kept "charge needed" true all night on
   * 2026-12-05 with nothing worth buying, while the battery sat below its own
   * target; `targetIsCurrent` tells the readers there is nothing to charge for.
   */
  static _finalTarget(chargeTarget, nextBuyAt, settings) {
    if (nextBuyAt !== -1 || !Number.isFinite(chargeTarget) || !Number.isFinite(settings.socPct)) {
      return { chargeTarget, targetIsCurrent: false };
    }
    const reserve = Number.isFinite(settings.reserveSoc) ? settings.reserveSoc : 0;
    return { chargeTarget: Math.round(Math.max(settings.socPct, reserve)), targetIsCurrent: true };
  }

  /**
   * Holding a kWh through a quiet hour only pays when that kWh cannot be
   * bought back more cheaply before the hour it is being kept for. The dearest
   * hour ahead is what the holding protects; if any hour before it refills
   * below what the energy is worth right now, holding is the worse trade -
   * spend it now and buy it back in the dip. Without this an overnight stretch
   * at 35 ct parks the battery to serve a 45 ct evening that the 17 ct
   * afternoon in between would have filled for a third of the price.
   * Tomorrow belongs in `horizon` too: after tonight's peak the dearest hour
   * ahead is tomorrow evening, with tomorrow's dip in front of it.
   */
  static _cheaperRefillAhead(horizon, current, settings) {
    const peakAt = horizon.reduce((best, row, i) => (row.price > horizon[best].price ? i : best), 0);
    return horizon.slice(0, peakAt)
      .some((row) => row.price / settings.efficiency + settings.wearCost < current.price);
  }

  /** The one word the tile, the widget and the settings page explain. */
  static _action({ buyNow, sellNow, peakNow, dischargeNow, buyAhead, hold, horizonPays }) {
    if (buyNow) return 'buy';
    if (sellNow) return 'sell';
    if (peakNow) return 'discharge';
    if (dischargeNow) return 'save';
    // A buy moment still to come is what the tile waits for - even when today's
    // own prices are flat. Holding the charge until then goes without saying.
    if (buyAhead) return 'hold';
    if (hold.holdNow) return 'keep';
    if (hold.useNow) return 'use';
    return horizonPays ? 'hold' : 'flat';
  }

  /** The run of buy quarters slot `index` belongs to, for "charging 14:00-15:00". */
  static _buyRun(timeline, index, flags) {
    let end = index;
    while (end + 1 < timeline.length && flags.buy[end + 1]) end++;
    return { from: timeline[index].from, till: timeline[end].till };
  }

  /** The cheapest known slot from `index` on, the earliest of equals: what "wait for x" waits for. */
  static _lowestFrom(timeline, index) {
    return timeline.slice(index).reduce((low, row) => (row.price < low.price ? row : low));
  }

  /**
   * The highest charge target the plan may set, in %: the configured ceiling,
   * at most 100, and never below the discharge floor (a target under the floor
   * would have the plan charge to a level it is not allowed to spend from).
   */
  static chargeCeiling(settings) {
    const configured = Number.isFinite(settings.maxChargeTarget)
      ? settings.maxChargeTarget
      : DEFAULTS.maxChargeTarget;
    return Math.max(settings.floorSoc, Math.min(100, configured));
  }

  /**
   * Buy moments by energy, from now up to the next dear stretch. Rewrites
   * flags.buy for the slots in that window and returns what it decided, or
   * null - and leaves the band verdicts standing - when the plan cannot tell
   * how much charge is missing (no state of charge, no target, no charge power).
   *
   * The band picked only the quarters within 2 ct of the cheapest one ahead,
   * however much the battery lacked. On 2026-12-03 that waited at 27% for the
   * single 43.1 ct quarter at 04:45, with three hours of charging still to do
   * before the morning peak and every quarter of the night within 3 ct of it.
   *
   * 1. Deadline: the first slot from now that is dear enough for new charge
   *    (price at or above the new floor) or a sale. None in sight: 07:00.
   * 2. Missing charge: (target - state of charge) of the capacity. A shortfall
   *    within CHARGE_MARGIN_PCT only counts while a charge is running
   *    (settings.charging): it finishes, but is not started for it.
   * 3. Charge power: the configured one at 80% (CHARGE_DERATE).
   * 4. Quarters: what the missing charge takes at that power, plus one.
   * 5. The cheapest of the slots before the deadline that add up to those
   *    quarters are buys; when they do not fit, every slot before it is.
   * 6. A slot within the buy tolerance of the dearest chosen one is a buy too:
   *    on a flat night the charge simply starts earlier.
   * 7. Only where it pays: the slot's price after round trip, wear and margin
   *    must stay below the dearest slot the charge is bought for - from the
   *    deadline up to where energy is cheaper again than the cheapest quarter
   *    chosen. This is the test the band verdict applies as well.
   *
   * A slot the charge on board is being spent in (a peak) is never a buy.
   * With nothing missing, no slot in the window is a buy.
   *
   * A single quarter between two buys is bridged, as slotFlags does for the
   * band: otherwise the stop Flow ends the Force Charge for that one quarter
   * and the buy Flow starts it again, register writes for a fraction of a
   * cent. Only when it still pays and stays within twice the buy band of the
   * cheaper neighbour; a real spike is still waited out.
   *
   * `assumedPeak` stands in for prices not known yet: what the stretch past
   * the end of the timeline is expected to cost (see expectDearTomorrow).
   */
  static buyWindow(timeline, index, settings, { newFloor, flags, chargeTarget, now, assumedPeak = null }) {
    const { socPct, capacityKwh } = settings;
    if (!Number.isFinite(chargeTarget) || !Number.isFinite(socPct)) return null;
    if (!Number.isFinite(capacityKwh) || capacityKwh <= 0) return null;
    const chargeKw = (Number.isFinite(settings.chargeKw) ? settings.chargeKw : 0) * CHARGE_DERATE;
    if (!(chargeKw > 0)) return null;

    let deadline = -1;
    for (let k = index; k < timeline.length; k++) {
      if (timeline[k].price >= newFloor || flags.sell[k]) { deadline = k; break; }
    }
    const fallback = deadline === -1;
    if (fallback) {
      const due = PriceClock.nextClockTime(now, BUY_DEADLINE_FALLBACK);
      deadline = timeline.findIndex((row, k) => k >= index && row.from >= due);
      if (deadline === -1) deadline = timeline.length;
    }
    const until = deadline < timeline.length ? timeline[deadline].from : timeline[timeline.length - 1].till;

    const missingPct = chargeTarget - socPct;
    const worthStarting = settings.charging === true || missingPct > CHARGE_MARGIN_PCT;
    const neededKwh = worthStarting ? Math.max(0, missingPct / 100 * capacityKwh) : 0;
    const quartersNeeded = neededKwh > 0 ? PriceClock.quartersFor(neededKwh, chargeKw) + 1 : 0;
    const quarters = (k) => PriceClock.slotHours(timeline[k]) * 4;
    const window = [];
    for (let k = index; k < deadline; k++) window.push(k);
    const available = window.reduce((sum, k) => sum + quarters(k), 0);

    // Cheapest first, the earlier of equals, until the quarters are covered.
    const chosen = new Set();
    let covered = 0;
    if (quartersNeeded > 0) {
      const byPrice = [...window].sort((a, b) => timeline[a].price - timeline[b].price || a - b);
      for (const k of byPrice) {
        if (covered >= quartersNeeded) break;
        chosen.add(k);
        covered += quarters(k);
      }
    }
    let ceiling = -Infinity;
    let cheapest = Infinity;
    for (const k of chosen) {
      ceiling = Math.max(ceiling, timeline[k].price);
      cheapest = Math.min(cheapest, timeline[k].price);
    }
    let peakPrice = -Infinity;
    let peakAt = -1;
    if (chosen.size) {
      const end = SlotJudge.stretchEnd(timeline, deadline - 1, cheapest);
      for (let k = deadline; k < end; k++) {
        if (timeline[k].price > peakPrice) { peakPrice = timeline[k].price; peakAt = k; }
      }
      // The stretch runs off the end of what is known: an expected dear
      // tomorrow counts as its peak, at a time nobody knows yet.
      if (end >= timeline.length && Number.isFinite(assumedPeak) && assumedPeak > peakPrice) {
        peakPrice = assumedPeak;
        peakAt = -1;
      }
    }
    const tolerance = Number.isFinite(settings.buyTolerance) ? settings.buyTolerance : DEFAULTS.buyTolerance;
    const pays = (row) => row.price / settings.efficiency + settings.wearCost + settings.minMargin <= peakPrice;

    for (const k of window) {
      const row = timeline[k];
      // A tolerance of 0 switches it off: only the chosen quarters, not their equals.
      const wanted = chosen.has(k) || (tolerance > 0 && chosen.size > 0 && row.price <= ceiling + tolerance + 1e-9);
      flags.buy[k] = wanted && !flags.peak[k] && pays(row);
    }
    // Bridge from the verdicts as they stand, so one bridge never opens the next.
    const verdict = flags.buy.slice();
    const bridges = window.filter((k) => !verdict[k]
      && k > 0 && k < timeline.length - 1 && verdict[k - 1] && verdict[k + 1]
      && timeline[k].till - timeline[k].from <= BRIDGE_MAX_SLOT_MS
      && !flags.peak[k] && pays(timeline[k])
      && timeline[k].price <= Math.min(timeline[k - 1].price, timeline[k + 1].price) + 2 * settings.buyBand + 1e-9);
    for (const k of bridges) flags.buy[k] = true;
    let buyQuarters = 0;
    for (const k of window) if (flags.buy[k]) buyQuarters += quarters(k);
    return {
      until,
      untilFallback: fallback,
      neededKwh,
      chargeKw,
      quartersNeeded,
      buyQuarters: Math.round(buyQuarters),
      tight: quartersNeeded > 0 && available <= quartersNeeded,
      peakPrice: Number.isFinite(peakPrice) ? peakPrice : null,
      peakFrom: peakAt === -1 ? null : timeline[peakAt].from,
    };
  }

  /**
   * Whether to hold the charge on board in Self-Consumption now, and for which
   * slot. Self-Consumption spends the battery on whatever the house draws,
   * whatever the hour costs; on 2026-12-05 that ran it down from 32 to 23% at
   * 40-42 ct through the night, while the morning after asked 52 ct.
   *
   * Two reasons to hold, from now up to where a cheaper refill takes over:
   *
   * 1. The charge is scarce: spread over the dearest slots first, at the house
   *    load, it does not reach this one, and a dearer slot later gets it.
   * 2. Nothing is left above the planning floor, or the house load is unknown,
   *    so there is nothing to spread; then this slot being cheaper than what
   *    the charge cost (cost / round trip) while a later one is not decides.
   *
   * A charge large enough for every slot up to the refill is never held:
   * keeping it back would only leave it over at the end.
   *
   * With nothing dearer ahead there is nothing to hold for, and the charge is
   * used now whatever it cost - kept, it would only wait for a price that
   * does not come. Never in a buy, sell or peak slot: those have their own
   * verdict, and a hold there would undo it.
   *
   * `useNow` is the opposite case worth saying: the charge is scarce and this
   * slot is one of those it is best spent in.
   */
  static holdVerdict(timeline, index, settings, flags) {
    const none = { holdNow: false, useNow: false, holdFor: null };
    const current = timeline[index];
    if (!current || flags.buy[index] || flags.sell[index] || flags.peak[index]) return none;
    // An unknown charge must never stop the battery working (as in rank).
    if (!Number.isFinite(settings.usableKwh) && !Number.isFinite(settings.socPct)) return none;
    const until = SlotJudge.refillEnd(timeline, index, current.price, settings);
    const later = [];
    for (let k = index + 1; k < until; k++) later.push(k);
    // Of the slots that qualify, the dearest (the earliest of equals) is the one named.
    const dearest = (slots) => slots.reduce(
      (best, k) => (best === -1 || timeline[k].price > timeline[best].price ? k : best), -1);
    const verdict = (k) => (k === -1 ? none
      : { holdNow: true, useNow: false, holdFor: { from: timeline[k].from, price: timeline[k].price } });

    const loadKw = Number.isFinite(settings.loadKw) && settings.loadKw > 0.1 ? settings.loadKw : 0;
    const usable = settings.usableKwh;
    if (Number.isFinite(usable) && usable > 0 && loadKw > 0) {
      const slots = [index, ...later]
        .sort((a, b) => timeline[b].price - timeline[a].price || a - b);
      const given = new Set();
      let left = usable;
      for (const k of slots) {
        if (left <= 1e-9) break;
        given.add(k);
        left -= loadKw * PriceClock.slotHours(timeline[k]);
      }
      const scarce = given.size < slots.length;
      if (given.has(index)) return { holdNow: false, useNow: scarce, holdFor: null };
      const held = verdict(dearest(later.filter((k) => given.has(k) && timeline[k].price > current.price + 1e-9)));
      if (held.holdNow) return held;
    }

    const cost = settings.costBasis;
    if (Number.isFinite(cost) && cost > 0) {
      const worth = cost / settings.efficiency;
      if (current.price < worth) {
        return verdict(dearest(later.filter((k) => timeline[k].price >= worth)));
      }
    }
    return none;
  }

}

module.exports = PricePlanner;
module.exports.DEFAULTS = DEFAULTS;
module.exports.CHARGE_MARGIN_PCT = CHARGE_MARGIN_PCT;
module.exports.NL_NET_METERING_END = NL_NET_METERING_END;
