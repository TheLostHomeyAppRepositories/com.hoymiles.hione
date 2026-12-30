'use strict';

/**
 * What a slot of time is good for: buying, selling, feeding the house, or
 * none of those.
 *
 * Pure arithmetic on a timeline of price rows and a settings object; no clock,
 * no network, no state. PricePlanner puts these verdicts together into a plan.
 */

const PriceClock = require('./PriceClock');

// A quarter hour that falls just outside a buy, sell or peak run is bridged
// rather than obeyed: the battery would otherwise switch mode for fifteen
// minutes and back, which costs a register write each way and gains a fraction
// of a cent. Only slots this short; an hour outside a run is a real gap.
const BRIDGE_MAX_SLOT_MS = PriceClock.SHORT_SLOT_MS;

class SlotJudge {

  /**
   * Every verdict for every slot of a timeline, from one floor per slot.
   *
   * Two kinds of kWh are judged here. One still to be bought has to beat the
   * cheapest price it can be bought at: `newFloor`, from the day low. One that
   * is already on board has been paid for, and has to beat only what it cost:
   *
   *   onBoardFloor = cost / efficiency + wear + margin
   *
   * Judging the charge on board against tomorrow's low made a 21 ct charge sit
   * through a whole day of 33-44 ct (2026-11-18), because tomorrow's own low
   * put the floor at 47.7 ct. The lower floor holds from now until that charge
   * is spent or a cheaper refill takes over - the window the ranking counts
   * the charge in, so it is never spent twice. After it, a slot is served by
   * new charge and the new floor applies again.
   *
   * The lower of the two always wins: a charge that cost more than a refill
   * would is not held back for its own sake. Without charge above the floor, or
   * without a cost, every slot gets the new floor.
   */
  static judge(timeline, nowIndex, settings, newFloor) {
    const board = SlotJudge.onBoard(timeline, nowIndex, settings, newFloor);
    const floors = timeline.map((row, i) => (board && i >= nowIndex && i < board.until
      ? board.floor : newFloor));
    const ranking = SlotJudge.rank(timeline, nowIndex, settings, floors);
    const flags = SlotJudge.slotFlags(timeline, settings, { dischargeFloor: floors, nowIndex, ranking });
    return { floors, board, ranking, flags, newFloor };
  }

  /**
   * The floor for the charge on board and the slot it stops applying at, or
   * null when it does not apply: no charge above the floor, no known cost, or
   * a cost that would not lower the floor anyway.
   */
  static onBoard(timeline, nowIndex, settings, newFloor) {
    const { costBasis, usableKwh } = settings;
    const current = timeline[nowIndex];
    if (!current || !Number.isFinite(costBasis)) return null;
    if (!Number.isFinite(usableKwh) || usableKwh <= 0) return null;
    const floor = costBasis / settings.efficiency + settings.wearCost + settings.minMargin;
    if (floor >= newFloor) return null;
    // Up to where the ranking stops counting this charge, and never past a slot
    // that refills it for less than it cost.
    const houseEnd = SlotJudge.refillEnd(timeline, nowIndex, current.price, settings);
    const costEnd = SlotJudge.refillEnd(timeline, nowIndex,
      costBasis / settings.efficiency + settings.wearCost, settings);
    return { floor, until: Math.min(houseEnd, costEnd) };
  }

  /**
   * How the charge on board is best spent, from the current slot up to where
   * a refill takes over. Null when the charge is not known, which means "do
   * not rank" rather than "spend nothing" - an unknown must never stop the
   * battery working.
   *
   * One budget for both ways a kWh can go. It used to be two rankings that
   * each spent the whole charge, so a day could be planned to sell 20 kWh out
   * of 17.8 and feed the house from the same kWh as well. Now every slot that
   * clears its floor offers two uses, and the charge goes to the best value
   * per kWh first until it is spent:
   *
   * - the house:  loadKw for the length of the slot, worth the import price;
   * - the grid:   what selling adds on top (sellKw - loadKw), worth the export
   *               value - only where that clears the floor too.
   *
   * A slot sells when its grid use got charge; it is a peak when its house use
   * did. Counted in energy, not in slots, and the use that exhausts the charge
   * still counts, as a whole hour always did. Without a house load (unknown)
   * the house uses cost nothing, which ranks only the selling - as before.
   *
   * Returns { until, house: Set, sell: Set, houseRows } with slot start times.
   */
  static rank(timeline, nowIndex, settings, floors) {
    const current = timeline[nowIndex];
    const { usableKwh } = settings;
    if (!current || !Number.isFinite(usableKwh)) return null;
    const loadKw = Number.isFinite(settings.loadKw) && settings.loadKw > 0.1 ? settings.loadKw : 0;
    const sellKw = Number.isFinite(settings.sellKw) ? settings.sellKw : 0;
    const until = SlotJudge.refillEnd(timeline, nowIndex, current.price, settings);

    const uses = [];
    for (let i = nowIndex; i < until; i++) {
      const row = timeline[i];
      if (row.price < floors[i]) continue;
      const hours = PriceClock.slotHours(row);
      uses.push({ row, grid: false, value: row.price, kwh: loadKw * hours });
      const exported = SlotJudge.exportValue(row, settings);
      if (sellKw > 0 && exported >= floors[i]) {
        uses.push({ row, grid: true, value: exported, kwh: Math.max(0, sellKw - loadKw) * hours });
      }
    }
    // Best value first; of equals the house before the grid, the earlier first.
    uses.sort((a, b) => b.value - a.value || a.grid - b.grid || a.row.from - b.row.from);

    const house = new Set();
    const sell = new Set();
    const houseRows = [];
    let spent = 0;
    for (const use of uses) {
      // Selling a slot means discharging in it, so its house use comes along.
      const houseKwh = house.has(use.row.from) ? 0 : loadKw * PriceClock.slotHours(use.row);
      const kwh = houseKwh + (use.grid ? use.kwh : 0);
      // The charge is spent; a use that needs none (no house load) still fits.
      if (kwh > 0 && spent >= usableKwh) continue;
      if (!house.has(use.row.from)) {
        house.add(use.row.from);
        houseRows.push(use.row);
      }
      if (use.grid) sell.add(use.row.from);
      spent += kwh;
    }
    return { until, house, sell, houseRows };
  }

  /**
   * Buy, sell and peak verdicts for every slot of a timeline (today, plus
   * tomorrow once known), in order.
   *
   * - Buy: no slot before the stretch's dear part is cheaper by more than the
   *   buy band, and that stretch - up to the next cheaper slot - holds a slot
   *   worth more than the purchase costs (round trip, wear and margin).
   * - Sell: exporting clears the floor, and within the ranked stretch the
   *   charge on board was given to this slot's export (see rank). Outside it,
   *   or with the charge unknown, it must be within the sell band of the best
   *   price still to come before a refill. Never with a sell power of 0.
   * - Peak: discharging clears the floor and, within the ranked stretch, the
   *   charge on board was given to this slot.
   *
   * With quarter-hour prices a run of buy or sell slots is often broken by a
   * single quarter just outside it; flipping the battery for that one quarter
   * costs two register writes to gain a fraction of a cent, so such a gap is
   * bridged - but never into a trade that loses money: a bridged buy must stay
   * within twice the band of its neighbours, a bridged sale must still clear
   * the floor after the export penalty, and a bridged peak must still clear it.
   */
  static slotFlags(timeline, settings, { dischargeFloor, nowIndex = 0, ranking = null }) {
    const n = timeline.length;
    // One floor per slot: lower where the charge on board is spent (see judge).
    const floors = Array.isArray(dischargeFloor) ? dischargeFloor : timeline.map(() => dischargeFloor);
    const selling = Number.isFinite(settings.sellKw) ? settings.sellKw > 0 : true;
    const sellClears = (row, i) => selling && SlotJudge.exportValue(row, settings) >= floors[i];
    const ranked = (i) => ranking && i >= nowIndex && i < ranking.until;

    // A slot dear enough to discharge into is never one to buy in: the two
    // verdicts would send the battery opposite ways in the same quarter.
    const buy = timeline.map((row, i) => {
      if (row.price >= floors[i]) return false;
      const end = SlotJudge.stretchEnd(timeline, i, row.price - settings.buyBand);
      let dearest = -Infinity;
      for (let k = i + 1; k < end; k++) dearest = Math.max(dearest, timeline[k].price);
      return dearest >= row.price / settings.efficiency + settings.wearCost + settings.minMargin;
    });

    const sell = timeline.map((row, i) => {
      if (!sellClears(row, i)) return false;
      if (ranked(i)) return ranking.sell.has(row.from);
      const end = SlotJudge.refillEnd(timeline, i, SlotJudge.exportValue(row, settings), settings);
      let best = row.price;
      for (let k = i + 1; k < end; k++) best = Math.max(best, timeline[k].price);
      return row.price >= best - settings.sellBand;
    });

    const peak = timeline.map((row, i) => row.price >= floors[i]
      && (!ranked(i) || ranking.house.has(row.from)));

    const bridge = (raw, allowed) => raw.map((value, i) => value || (
      i > 0 && i < n - 1 && raw[i - 1] && raw[i + 1]
      && timeline[i].till - timeline[i].from <= BRIDGE_MAX_SLOT_MS
      && allowed(timeline[i], i)));

    return {
      // The unbridged verdict, for the charge target: a bridged quarter's own
      // stretch ends at the cheaper neighbour right after it.
      buyRaw: buy,
      buy: bridge(buy, (row, i) => row.price < floors[i] && row.price
        <= Math.min(timeline[i - 1].price, timeline[i + 1].price) + 2 * settings.buyBand),
      sell: bridge(sell, sellClears),
      peak: bridge(peak, (row, i) => row.price >= floors[i]),
    };
  }

  /**
   * What a kWh leaving the battery for the grid earns in slot `row`, EUR/kWh.
   *
   * While the Netherlands nets exports against imports (until 2027-01-01), an
   * exported kWh takes a taxed kWh off the bill, so it is worth the all-in
   * price minus only the fees: `feedInPenalty`. Without netting - every other
   * zone, and the Netherlands from 2027 - it earns the bare market price, plus
   * VAT when the contract pays the export price including VAT (`exportVat`),
   * minus whatever the supplier keeps per exported kWh (`exportFee`, negative
   * for a supplier that pays a bonus on top of the market price). The switch is
   * per slot, so the night of 31 December is judged right on both sides.
   */
  static exportValue(row, settings) {
    const netted = SlotJudge.isNetted(row, settings);
    // A row without a market price (a source that only gives all-in prices)
    // can only be judged the netted way.
    return netted || !Number.isFinite(row.market)
      ? row.price - settings.feedInPenalty
      : row.market * (1 + (Number.isFinite(settings.exportVat) ? settings.exportVat : 0))
        - (Number.isFinite(settings.exportFee) ? settings.exportFee : 0);
  }

  /** Whether an export in slot `row` still comes off the import (Netherlands, to 2027). */
  static isNetted(row, settings) {
    return Number.isFinite(settings.netMeteringUntil) && row.from < settings.netMeteringUntil;
  }

  /**
   * The feed-in price to SHOW for slot `row`: what the supplier pays for the
   * kWh. The bare market price while netting, because the tax that netting
   * hands back is not part of any feed-in price; after it, exactly what the
   * sell decision counts with, fee, bonus and VAT included.
   */
  static feedInPrice(row, settings) {
    return SlotJudge.isNetted(row, settings) ? row.market : SlotJudge.exportValue(row, settings);
  }

  /**
   * Where the stretch that slot `i` opens ends: the first later slot priced
   * below `below`, or the end of what is known. Day boundaries play no part -
   * the night between a dear morning and the cheap midday after it is one
   * stretch, whatever the calendar says.
   */
  static stretchEnd(timeline, i, below) {
    for (let k = i + 1; k < timeline.length; k++) {
      if (timeline[k].price < below) return k;
    }
    return timeline.length;
  }

  /**
   * The first slot after `i` where a kWh can be bought back for less than
   * `worth` (round trip and wear included), or the end of what is known.
   * Energy spent before that slot competes for the same charge; energy spent
   * after it comes out of a refill.
   */
  static refillEnd(timeline, i, worth, settings) {
    for (let k = i + 1; k < timeline.length; k++) {
      if (timeline[k].price / settings.efficiency + settings.wearCost < worth) return k;
    }
    return timeline.length;
  }

}

module.exports = SlotJudge;
module.exports.BRIDGE_MAX_SLOT_MS = BRIDGE_MAX_SLOT_MS;
