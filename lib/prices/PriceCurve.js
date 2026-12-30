'use strict';

/**
 * A whole day, slot by slot, for the chart on the settings page and in the
 * widget: the prices, and the verdict the plan gives at each slot.
 *
 * Pure, like PricePlanner: it draws what was worked out there.
 */

const PriceClock = require('./PriceClock');
const SlotJudge = require('./SlotJudge');
const PricePlanner = require('./PricePlanner');

class PriceCurve {

  /**
   * Today. With an analysis this IS the plan's own verdict, judged against
   * tomorrow too, so the chart shows what the Flows will get. Without one (no
   * price for now, a hole in the day) it draws what there is, unranked.
   */
  static today({ rows, tomorrow, previousRows, analysis, settings: given, now, source }) {
    const settings = { ...given };
    if (analysis) {
      settings.costBasis = analysis.plan.costBasis;
      return PriceCurve._draw({
        day: 'today', rows: analysis.rows, judged: analysis.judged, plan: analysis.plan, settings, now, source,
        referenceLow: analysis.plan.referenceLow, costSource: analysis.plan.costSource,
      });
    }
    settings.costBasis = PricePlanner.costBasis(settings, rows, previousRows, now).value;
    const referenceLow = PriceCurve._low(rows);
    const timeline = rows.concat(tomorrow);
    const nowIndex = Math.max(0, timeline.findIndex((row) => row.till > now));
    const { newFloor } = PricePlanner.floorsFrom(referenceLow, settings);
    const judged = SlotJudge.judge(timeline, nowIndex, settings, newFloor);
    return PriceCurve._draw({
      day: 'today', rows, judged, plan: null, settings, now, source, referenceLow, costSource: null,
    });
  }

  /**
   * Tomorrow as it will stand at midnight: no slot is current and there is no
   * live plan, but the battery does not start empty. What the plan leaves over
   * tonight is ranked over tomorrow's dearest slots against what it cost;
   * without that charge (or without knowing it) tomorrow is judged on its own.
   * The day after is not known, so its own low is the only reference there is.
   */
  static tomorrow({ rows, previousRows, analysis, settings: given, now, source }) {
    const settings = { ...given };
    const start = analysis ? PriceCurve.chargeAtMidnight(analysis, now) : null;
    settings.costBasis = analysis
      ? analysis.plan.costBasis
      : PricePlanner.costBasis(settings, rows, previousRows, now).value;
    settings.usableKwh = start && start.kwh > 0 ? start.kwh : undefined;
    if (start && Number.isFinite(start.cost)) settings.costBasis = start.cost;
    const referenceLow = PriceCurve._low(rows);
    const { newFloor } = PricePlanner.floorsFrom(referenceLow, settings);
    const judged = SlotJudge.judge(rows, 0, settings, newFloor);
    if (analysis) PriceCurve.drawPlannedBuys(rows, judged.flags, analysis);
    return PriceCurve._draw({
      day: 'tomorrow', rows, judged, plan: null, settings, now, source, referenceLow,
      costSource: analysis ? analysis.plan.costSource : null,
    });
  }

  static _low(rows) {
    return Math.min(...rows.map((row) => row.price));
  }

  /** The answer the pages read, from the verdicts above. */
  static _draw({ day, rows, judged, plan, settings, now, source, referenceLow, costSource }) {
    const { flags, floors, ranking } = judged;
    const dayLow = PriceCurve._low(rows);
    const dayHigh = Math.max(...rows.map((row) => row.price));
    const { breakEven, newFloor } = PricePlanner.floorsFrom(referenceLow, settings);

    // Still called "hours" because the settings page reads it by that name;
    // since Frank's quarter-hour prices each entry is fifteen minutes.
    const hours = rows.map((row, index) => ({
      from: row.from,
      till: row.till,
      price: row.price,
      market: row.market,
      feedIn: SlotJudge.feedInPrice(row, settings),
      buy: flags.buy[index],
      discharge: !flags.buy[index] && row.price >= floors[index],
      peak: flags.peak[index],
      sell: flags.sell[index],
      now: now >= row.from && now < row.till,
    }));

    return {
      day,
      date: PriceClock.localDate(new Date(rows[0].from)),
      hours,
      plan,
      dayLow,
      dayHigh,
      referenceLow,
      feedInHigh: Math.max(...hours.map((hour) => hour.feedIn)),
      breakEven,
      // The line for charge still to be bought; the one for the charge on
      // board is drawn as well when it is lower and there is charge to use it.
      dischargeFloor: newFloor,
      newFloor,
      onBoardFloor: judged.board ? judged.board.floor : null,
      onBoardKwh: judged.board ? settings.usableKwh : null,
      costBasis: settings.costBasis,
      costSource,
      spreadPays: dayHigh >= PricePlanner.floorsFrom(dayLow, settings).newFloor,
      hoursCovered: ranking ? PriceClock.sumHours(ranking.houseRows) : null,
      slotMinutes: Math.round(PriceClock.slotHours(rows[0]) * 60),
      source,
    };
  }

  /**
   * The charge above the floor at midnight, and what it cost: what is on board
   * now, played forward through tonight's verdicts. A peak spends the house
   * load, a sale what the battery sells at; a buy moment charges towards the
   * plan's charge target at the assumed charge power, at that quarter's price.
   * Null when the charge or the house load is not known.
   */
  static chargeAtMidnight({ settings, rows, timeline, index, judged, plan }, now) {
    const { usableKwh, loadKw } = settings;
    if (!Number.isFinite(usableKwh) || !Number.isFinite(loadKw) || loadKw <= 0) return null;
    const sellKw = Number.isFinite(settings.sellKw) ? settings.sellKw : 0;
    const targetKwh = plan && Number.isFinite(plan.chargeTarget)
      ? Math.max(0, (plan.chargeTarget - settings.floorSoc) / 100 * settings.capacityKwh)
      : null;
    let kwh = usableKwh;
    let cost = settings.costBasis;
    for (let i = index; i < rows.length; i++) {
      const row = timeline[i];
      const hours = (row.till - Math.max(row.from, now)) / 3600000;
      if (judged.flags.buy[i] && targetKwh !== null && kwh < targetKwh) {
        const added = Math.min(targetKwh - kwh, settings.chargeKw * hours);
        cost = Number.isFinite(cost) && kwh > 0 ? (cost * kwh + row.price * added) / (kwh + added) : row.price;
        kwh += added;
      } else if (judged.flags.sell[i]) {
        kwh -= Math.max(sellKw, loadKw) * hours;
      } else if (judged.flags.peak[i]) {
        kwh -= loadKw * hours;
      }
      kwh = Math.max(0, kwh);
    }
    return { kwh, cost };
  }

  /**
   * Tomorrow is judged on its own for the chart, by the price band. Up to the
   * deadline of the plan's buy window the plan has already chosen the quarters,
   * by the charge that is missing; those are the ones the Flows will get, so
   * those are drawn. Changes `flags` in place.
   */
  static drawPlannedBuys(rows, flags, { timeline, judged, plan }) {
    if (!plan.buyWindow) return;
    const planned = new Set(timeline.filter((row, i) => judged.flags.buy[i]).map((row) => row.from));
    rows.forEach((row, i) => {
      if (row.from >= plan.buyWindow.until) return;
      flags.buy[i] = planned.has(row.from);
      if (flags.buy[i]) { flags.peak[i] = false; flags.sell[i] = false; }
    });
  }

}

module.exports = PriceCurve;
