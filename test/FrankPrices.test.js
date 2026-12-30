'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const FrankPrices = require('../lib/FrankPrices');
const PriceClock = require('../lib/prices/PriceClock');
const PricePlanner = require('../lib/prices/PricePlanner');
const SlotJudge = require('../lib/prices/SlotJudge');

const HOUR = 3600 * 1000;
const QUARTER = HOUR / 4;
// 2026-01-15 00:00 in Amsterdam: winter time, one hour ahead of UTC.
const DAY = Date.UTC(2026, 0, 14, 23);
const TODAY = '2026-01-15';
const TOMORROW = '2026-01-16';

/** 24 hourly rows from `start`; exporting earns 15 ct less than importing costs. */
const hourly = (start, list) => list.map((price, hour) => ({
  from: start + hour * HOUR,
  till: start + (hour + 1) * HOUR,
  price,
  market: price - 0.15,
}));

/** The same day in quarter hours, as the market has published it since 2025. */
const quarterly = (start, list) => hourly(start, list).flatMap((row) => [0, 1, 2, 3].map((q) => ({
  ...row,
  from: row.from + q * QUARTER,
  till: row.from + (q + 1) * QUARTER,
})));

/** A moment on the test day, Amsterdam clock. */
const at = (hour, minute = 0) => DAY + hour * HOUR + minute * 60 * 1000;

// A cheap midday, a dear evening and nothing in between worth trading on.
const SHAPED = [
  0.15, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15, 0.15,
  0.10, 0.10, 0.10,
  0.15, 0.15, 0.15, 0.15,
  0.40, 0.40, 0.40, 0.40,
  0.15, 0.15,
];
const FLAT = new Array(24).fill(0.25);

/** A price source that serves `days` instead of the network, and counts the asks. */
function source(days, options = {}) {
  const prices = new FrankPrices({ fallbackEndpoint: null, ...options });
  prices.asked = [];
  prices.source._fetch = async (date) => {
    prices.asked.push(date);
    if (!days[date]) throw new Error('no prices returned');
    return days[date];
  };
  return prices;
}

const shaped = (options) => source({ [TODAY]: hourly(DAY, SHAPED) }, options);
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test('the day low and high and the discharge floor follow from the prices', async () => {
  const plan = await shaped().getPlan({}, at(3));
  assert.equal(plan.dayLow, 0.10);
  assert.equal(plan.dayHigh, 0.40);
  // low / efficiency + wear + margin
  near(plan.dischargeFloor, 0.10 / 0.9 + 0.06 + 0.05);
  assert.equal(plan.spreadPays, true);
  assert.equal(plan.slotMinutes, 60);
  assert.equal(plan.source, 'frank');
});

test('the cheap midday before a dear evening is a buy moment', async () => {
  const plan = await shaped().getPlan({}, at(12, 30));
  assert.equal(plan.buyNow, true);
  assert.equal(plan.dischargeNow, false);
  assert.equal(plan.action, 'buy');
});

test('a night that is cheap but not the cheapest waits for the midday', async () => {
  const plan = await shaped().getPlan({}, at(3));
  assert.equal(plan.buyNow, false);
  assert.equal(plan.action, 'hold');
  assert.equal(plan.nextBuyPrice, 0.10);
  assert.equal(plan.nextBuyFrom, at(11));
});

test('the dear evening is a peak to discharge into, never a buy moment', async () => {
  const plan = await shaped().getPlan({ usableKwh: 10, loadKw: 1 }, at(19, 30));
  assert.equal(plan.dischargeNow, true);
  assert.equal(plan.peakNow, true);
  assert.equal(plan.buyNow, false);
});

test('a flat day trades nothing', async () => {
  const plan = await source({ [TODAY]: hourly(DAY, FLAT) }).getPlan({}, at(12));
  assert.equal(plan.spreadPays, false);
  assert.equal(plan.buyNow, false);
  assert.equal(plan.sellNow, false);
  assert.equal(plan.action, 'flat');
});

test('the charge target is the floor plus what the dear hours will draw', async () => {
  // Four dear hours at 1 kW out of a 10 kWh pack is 40% on top of the 30% floor.
  const plan = await shaped().getPlan(
    { loadKw: 1, capacityKwh: 10, floorSoc: 30, sellKw: 0 }, at(12, 30),
  );
  near(plan.energyNeededKwh, 4);
  assert.equal(plan.chargeTarget, 70);
});

test('the charge target counts selling, and never aims at the very top', async () => {
  const plan = await shaped().getPlan(
    { loadKw: 1, capacityKwh: 10, floorSoc: 30, sellKw: 5 }, at(12, 30),
  );
  near(plan.energyNeededKwh, 20);
  assert.equal(plan.chargeTarget, 95);
});

test('without a house load there is no charge target, rather than a guess', async () => {
  const plan = await shaped().getPlan({}, at(12, 30));
  assert.equal(plan.chargeTarget, null);
});

test('a cheap tomorrow lowers the floor for tonight', async () => {
  const prices = source({
    [TODAY]: hourly(DAY, SHAPED),
    [TOMORROW]: hourly(DAY + 24 * HOUR, new Array(24).fill(0.05)),
  });
  const plan = await prices.getPlan({}, at(19));
  assert.equal(plan.tomorrowLow, 0.05);
  assert.equal(plan.referenceLow, 0.05);
  near(plan.dischargeFloor, 0.05 / 0.9 + 0.06 + 0.05);
});

test('no price for this hour means no plan, not the last price standing', async () => {
  const morningOnly = hourly(DAY, SHAPED).slice(0, 6);
  assert.equal(await source({ [TODAY]: morningOnly }).getPlan({}, at(12)), null);
});

test('a price outage yields no plan and never throws', async () => {
  assert.equal(await source({}).getPlan({}, at(12)), null);
});

test('a fetched day is not asked for again', async () => {
  const prices = shaped();
  await prices.getPlan({}, at(9));
  await prices.getPlan({}, at(10));
  assert.equal(prices.asked.filter((date) => date === TODAY).length, 1);
});

test('the curve gives every hour its verdict and marks the one running now', async () => {
  const curve = await shaped().getCurve({}, at(12, 30));
  assert.equal(curve.hours.length, 24);
  assert.equal(curve.date, TODAY);
  assert.deepEqual(curve.hours.map((hour, i) => (hour.now ? i : null)).filter((i) => i !== null), [12]);
  assert.deepEqual(curve.hours.slice(11, 14).map((hour) => hour.buy), [true, true, true]);
  assert.deepEqual(curve.hours.slice(18, 22).map((hour) => hour.discharge), [true, true, true, true]);
  assert.equal(curve.hours[3].buy, false);
});

test('a single quarter just outside a buy run is bridged, not obeyed', () => {
  const list = [0.10, 0.125, 0.10, 0.40];
  const timeline = list.map((price, i) => ({
    from: DAY + i * QUARTER, till: DAY + (i + 1) * QUARTER, price, market: price,
  }));
  const settings = { ...PricePlanner.DEFAULTS };
  const flags = SlotJudge.slotFlags(timeline, settings, { dischargeFloor: 0.2211 });
  assert.deepEqual(flags.buyRaw, [true, false, true, false]);
  assert.deepEqual(flags.buy, [true, true, true, false]);
});

test('a bridged quarter never becomes a trade that loses money', () => {
  // The middle quarter is dear enough to discharge into: no bridge across it.
  const list = [0.10, 0.30, 0.10, 0.40];
  const timeline = list.map((price, i) => ({
    from: DAY + i * QUARTER, till: DAY + (i + 1) * QUARTER, price, market: price,
  }));
  const flags = SlotJudge.slotFlags(timeline, { ...PricePlanner.DEFAULTS }, { dischargeFloor: 0.2211 });
  assert.equal(flags.buy[1], false);
});

test('a market day is the Amsterdam day, whatever clock the process runs on', () => {
  // 22:30 UTC in summer is already half past midnight in Amsterdam.
  assert.equal(PriceClock.localDate(new Date('2026-07-01T22:30:00Z')), '2026-07-02');
  assert.equal(PriceClock.localHour(Date.parse('2026-07-01T22:30:00Z')), 0);
  assert.equal(PriceClock.localDate(new Date('2026-01-14T22:30:00Z')), '2026-01-14');
});

test('the next day is the next day across both clock changes', () => {
  const next = (iso) => PriceClock.localDate(new Date(PriceClock.nextDayStart(Date.parse(iso))));
  assert.equal(next('2026-03-28T12:00:00Z'), '2026-03-29');
  assert.equal(next('2026-03-29T12:00:00Z'), '2026-03-30');
  assert.equal(next('2026-10-24T12:00:00Z'), '2026-10-25');
  assert.equal(next('2026-10-25T00:30:00Z'), '2026-10-26');
});

test('a slot is weighed by its length', () => {
  assert.equal(PriceClock.slotHours({ from: 0, till: QUARTER }), 0.25);
  assert.equal(PriceClock.slotHours({ from: 0, till: HOUR }), 1);
});

// --- storage -----------------------------------------------------------------

function memoryStore() {
  let saved = null;
  return {
    read: () => saved,
    write: (value) => { saved = JSON.parse(JSON.stringify(value)); },
    peek: () => saved,
  };
}

test('a restart carries on with the day it already had', async () => {
  const store = memoryStore();
  await source({ [TODAY]: quarterly(DAY, SHAPED) }, { store }).getPlan({}, at(9));

  const afterRestart = source({}, { store });
  const plan = await afterRestart.getPlan({}, at(12, 30));
  assert.equal(plan.action, 'buy');
  assert.ok(!afterRestart.asked.includes(TODAY));
});

test('a day stored in whole hours is fetched again, and stands in meanwhile', async () => {
  const store = memoryStore();
  await shaped({ store }).getPlan({}, at(9));

  const afterRestart = source({}, { store });
  const plan = await afterRestart.getPlan({}, at(12, 30));
  assert.equal(plan.action, 'buy');
  assert.ok(afterRestart.asked.includes(TODAY));
});

test('a day stored for another zone or surcharge is not reused', async () => {
  const store = memoryStore();
  await shaped({ store, zone: 'DE-LU', surcharge: 0.18, vat: 0.19 }).getPlan({}, at(14));
  assert.equal(store.peek().zone, 'DE-LU|0.18|0.19');

  const sameAgain = source({}, { store, zone: 'DE-LU', surcharge: 0.18, vat: 0.19 });
  assert.ok(await sameAgain.getPlan({}, at(14)));

  const otherZone = source({}, { store, zone: 'AT', surcharge: 0.18, vat: 0.19 });
  assert.equal(await otherZone.getPlan({}, at(14)), null);

  const otherSurcharge = source({}, { store, zone: 'DE-LU', surcharge: 0.2, vat: 0.19 });
  assert.equal(await otherSurcharge.getPlan({}, at(14)), null);

  // And a Dutch source does not take a German day for its own.
  assert.equal(await source({}, { store }).getPlan({}, at(14)), null);
});

// --- zones outside the Netherlands -------------------------------------------

test('outside the Netherlands tomorrow is not asked for before it can be out', async () => {
  const morning = shaped({ zone: 'DE-LU' });
  await morning.getPlan({}, at(10));
  assert.deepEqual(morning.asked, [TODAY]);

  const afternoon = shaped({ zone: 'DE-LU' });
  await afternoon.getPlan({}, at(14));
  assert.deepEqual(afternoon.asked, [TODAY, TOMORROW]);
});

test('a market day is labelled as such, so the page can name its source', async () => {
  const plan = await shaped({ zone: 'DE-LU' }).getPlan({}, at(12));
  assert.equal(plan.source, 'market');
});

test('a failed market day is retried at the slower pace', async () => {
  const prices = source({}, { zone: 'DE-LU' });
  await prices.getPlan({}, at(9));
  await prices.getPlan({}, at(9, 6));   // six minutes later: too soon
  assert.equal(prices.asked.length, 1);
  await prices.getPlan({}, at(9, 16));  // a quarter of an hour later: again
  assert.equal(prices.asked.length, 2);
});

// --- buy moments by energy --------------------------------------------------

const DEAR_MORNING = 0.65;

/**
 * Today dear until 20:00 and `evening` for 20:00-23:00; tomorrow `early` for
 * 00:00-06:00 and `morning` from 07:00 on. Quarter-hour rows.
 */
function night(evening, early, morning = DEAR_MORNING) {
  return source({
    [TODAY]: quarterly(DAY, new Array(20).fill(0.60).concat(evening)),
    [TOMORROW]: quarterly(DAY + 24 * HOUR, early.concat(new Array(17).fill(morning))),
  });
}

/** A 31.2 kWh battery at `socPct`, charged at 6.4 kW, a 3 kW house, no selling. */
const charging = (socPct, extra = {}) => ({
  capacityKwh: 31.2, floorSoc: 30, loadKw: 3, sellKw: 0, chargeKw: 6.4,
  socPct, usableKwh: Math.max(0, (socPct - 30) / 100 * 31.2), ...extra,
});

/** The start times of the buy quarters from now on, as Amsterdam "HH:MM". */
async function buyClock(prices, options, now) {
  const { timeline, index, judged } = await prices.analyse(options, now);
  return timeline
    .filter((row, i) => i >= index && judged.flags.buy[i])
    .map((row) => PriceClock.clockText(row.from));
}

const FLAT_EVENING = [0.47, 0.46, 0.457, 0.455];
const FLAT_EARLY = [0.45, 0.448, 0.445, 0.44, 0.435, 0.431, 0.44];

test('a flat night starts charging now: every quarter is within the tolerance', async () => {
  const plan = await night(FLAT_EVENING, FLAT_EARLY).getPlan(charging(27), at(22));
  assert.equal(plan.chargeTarget, 95);
  // 68% of 31.2 kWh at 80% of 6.4 kW is 16.6 quarters: 17, plus one.
  assert.equal(plan.buyWindow.quartersNeeded, 18);
  assert.equal(plan.buyWindow.until, DAY + 24 * HOUR + 7 * HOUR);
  assert.equal(plan.buyWindow.untilFallback, false);
  assert.equal(plan.buyWindow.tight, false);
  // The dearest quarter it needs is 44.5 ct, so all of 43.1-45.7 ct is a buy.
  assert.equal(plan.buyNow, true);
  assert.equal(plan.action, 'buy');
  assert.equal(plan.buyWindow.buyQuarters, 36);
});

test('without the tolerance a flat night buys exactly the quarters the charge needs', async () => {
  const prices = night(FLAT_EVENING, FLAT_EARLY);
  const options = charging(27, { buyTolerance: 0 });
  const plan = await prices.getPlan(options, at(22));
  assert.equal(plan.buyNow, false);
  assert.equal(plan.action, 'hold');
  assert.equal(plan.nextBuyPrice, 0.445);
  const clock = await buyClock(prices, options, at(22));
  assert.equal(clock.length, 18);
  assert.deepEqual(clock, [
    '02:00', '02:15',
    '03:00', '03:15', '03:30', '03:45',
    '04:00', '04:15', '04:30', '04:45',
    '05:00', '05:15', '05:30', '05:45',
    '06:00', '06:15', '06:30', '06:45',
  ]);
});

test('a night with a clear dip buys in the dip only', async () => {
  const prices = night([0.30, 0.30, 0.30, 0.30], [0.30, 0.30, 0.20, 0.20, 0.20, 0.20, 0.30]);
  // 35% of 31.2 kWh is 8.5 quarters at 5.12 kW: 9, plus one. The other six dip
  // quarters cost the same, so the tolerance takes them along; the 30 ct
  // quarters are 10 ct dearer and wait.
  const options = charging(60);
  const plan = await prices.getPlan(options, at(22));
  assert.equal(plan.buyWindow.quartersNeeded, 10);
  assert.equal(plan.buyNow, false);
  assert.equal(plan.action, 'hold');
  assert.equal(plan.nextBuyFrom, DAY + 24 * HOUR + 2 * HOUR);
  assert.deepEqual(await buyClock(prices, options, at(22)), [
    '02:00', '02:15', '02:30', '02:45', '03:00', '03:15', '03:30', '03:45',
    '04:00', '04:15', '04:30', '04:45', '05:00', '05:15', '05:30', '05:45',
  ]);
  // Without the tolerance: exactly the ten the charge needs, the earliest of equals.
  assert.deepEqual(await buyClock(prices, { ...options, buyTolerance: 0 }, at(22)), [
    '02:00', '02:15', '02:30', '02:45', '03:00', '03:15', '03:30', '03:45', '04:00', '04:15',
  ]);
});

test('when the time left is too short, every quarter before the peak is a buy', async () => {
  const prices = night(FLAT_EVENING, new Array(7).fill(0.44));
  const options = charging(27);
  const plan = await prices.getPlan(options, at(29));   // 05:00 tomorrow
  assert.equal(plan.buyWindow.tight, true);
  assert.equal(plan.buyNow, true);
  assert.deepEqual(await buyClock(prices, options, at(29)),
    ['05:00', '05:15', '05:30', '05:45', '06:00', '06:15', '06:30', '06:45']);
});

test('a night that a modest morning does not pay for buys nothing', async () => {
  // 45 ct after a 90% round trip, wear and margin is 61 ct: more than 50 ct.
  const prices = night([0.45, 0.45, 0.45, 0.45], new Array(7).fill(0.45), 0.50);
  const plan = await prices.getPlan(charging(27), at(22));
  assert.equal(plan.buyWindow.untilFallback, true);
  assert.equal(plan.buyWindow.until, DAY + 24 * HOUR + 7 * HOUR);
  assert.equal(plan.buyNow, false);
  assert.deepEqual(await buyClock(prices, charging(27), at(22)), []);
});

test('a battery at its target has no buy moment before the peak', async () => {
  const prices = night(FLAT_EVENING, FLAT_EARLY);
  const plan = await prices.getPlan(charging(95), at(22));
  assert.equal(plan.buyWindow.quartersNeeded, 0);
  assert.equal(plan.buyNow, false);
  assert.deepEqual(await buyClock(prices, charging(95), at(22)), []);
});

test('without a state of charge the band decides, as before', async () => {
  const prices = night(FLAT_EVENING, FLAT_EARLY);
  const options = charging(27);
  delete options.socPct;
  const plan = await prices.getPlan(options, at(22));
  assert.equal(plan.buyWindow, null);
  assert.equal(plan.buyNow, false);
});

// --- the charge target ceiling -----------------------------------------------

test('the charge target ceiling is a setting: 100% fills to the top', async () => {
  // The same 20 kWh need as above: 30% + 200% wants far more than any ceiling.
  const options = { loadKw: 1, capacityKwh: 10, floorSoc: 30, sellKw: 5 };
  assert.equal((await shaped().getPlan({ ...options, maxChargeTarget: 100 }, at(12, 30))).chargeTarget, 100);
  assert.equal((await shaped().getPlan({ ...options, maxChargeTarget: 80 }, at(12, 30))).chargeTarget, 80);
});

test('the ceiling never goes past 100% or below the discharge floor', () => {
  assert.equal(PricePlanner.chargeCeiling({ floorSoc: 30, maxChargeTarget: 120 }), 100);
  assert.equal(PricePlanner.chargeCeiling({ floorSoc: 30, maxChargeTarget: 20 }), 30);
  assert.equal(PricePlanner.chargeCeiling({ floorSoc: 30 }), 95);
});

test('a higher ceiling makes the buy window plan more quarters', async () => {
  const prices = night(FLAT_EVENING, FLAT_EARLY);
  // 73% of 31.2 kWh at 5.12 kW is 17.8 quarters: 18, plus one.
  const plan = await prices.getPlan(charging(27, { maxChargeTarget: 100 }), at(22));
  assert.equal(plan.chargeTarget, 100);
  assert.equal(plan.buyWindow.quartersNeeded, 19);
});

// --- bridging inside the buy window --------------------------------------------

/** The dip night with one quarter (02:30 tomorrow) set to `price`. */
function dipWithQuarter(price) {
  const early = quarterly(DAY + 24 * HOUR,
    [0.30, 0.30, 0.20, 0.20, 0.20, 0.30, 0.30].concat(new Array(17).fill(DEAR_MORNING)));
  early[10].price = price;
  return source({
    [TODAY]: quarterly(DAY, new Array(20).fill(0.60).concat([0.30, 0.30, 0.30, 0.30])),
    [TOMORROW]: early,
  });
}

const DIP_AFTER_0230 = [
  '02:45', '03:00', '03:15', '03:30', '03:45',
  '04:00', '04:15', '04:30', '04:45',
];

test('a single slightly dearer quarter inside the buy window is bridged', async () => {
  // 23.5 ct is out of the 3 ct tolerance (20 + 3) but within twice the buy
  // band of its neighbours: one charge instead of a stop and a restart.
  const prices = dipWithQuarter(0.235);
  const options = charging(60);
  assert.deepEqual(await buyClock(prices, options, at(22)),
    ['02:00', '02:15', '02:30', ...DIP_AFTER_0230]);
  const plan = await prices.getPlan(options, at(22));
  assert.equal(plan.buyWindow.buyQuarters, 12);
});

test('a real spike inside the buy window is waited out', async () => {
  const prices = dipWithQuarter(0.30);
  assert.deepEqual(await buyClock(prices, charging(60), at(22)),
    ['02:00', '02:15', ...DIP_AFTER_0230]);
});

// --- planning over the whole horizon, holding in Self-Consumption -------------

/** 24 hourly prices in quarters, with single quarters overridden: { 'HH:MM': price }. */
function dayOf(start, hours, quarters = {}) {
  const rows = quarterly(start, hours);
  for (const [clock, price] of Object.entries(quarters)) {
    const [h, m] = clock.split(':').map(Number);
    rows[h * 4 + m / 15].price = price;
  }
  return rows;
}

// 2026-12-05/06 in short: a flat night (38.8-41 ct), a morning that peaks at
// 52.8 ct for one quarter, a day around 45 ct. The new floor is 54.1 ct, so
// nothing is worth buying.
const FLAT_NIGHT = dayOf(DAY, [
  0.41, 0.41, 0.41, 0.388, 0.41, 0.41, 0.45, 0.50, 0.50,
  0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45, 0.45,
], { '07:45': 0.528 });

const onBoard = (socPct, extra = {}) => ({
  capacityKwh: 31.2, floorSoc: 30, loadKw: 1, sellKw: 0, chargeKw: 6.4,
  socPct, usableKwh: Math.max(0, (socPct - 30) / 100 * 31.2), chargeCost: 0.394, ...extra,
});

test('a flat night buys nothing, aims at the charge it has and holds it for the morning peak', async () => {
  const prices = source({ [TODAY]: FLAT_NIGHT });
  const plan = await prices.getPlan(onBoard(32), at(1));
  near(plan.newFloor, 0.388 / 0.9 + 0.11);
  assert.equal(plan.buyNow, false);
  assert.deepEqual(await buyClock(prices, onBoard(32), at(1)), []);
  // Never a target above the charge without buy moments to reach it.
  assert.equal(plan.chargeTarget, 32);
  assert.equal(plan.targetIsCurrent, true);
  // 41 ct now, and the 0.6 kWh above the floor is worth more at 07:45.
  assert.equal(plan.holdNow, true);
  assert.equal(plan.action, 'keep');
  assert.equal(plan.holdFor.from, at(7, 45));
  near(plan.holdFor.price, 0.528);
});

test('at the morning peak of a flat day the charge is used, not held', async () => {
  const plan = await source({ [TODAY]: FLAT_NIGHT }).getPlan(onBoard(32), at(7, 45));
  assert.equal(plan.holdNow, false);
  assert.equal(plan.useNow, true);
  assert.equal(plan.action, 'use');
});

test('below the planning floor a charge cheaper than it cost is still held for a dearer slot', async () => {
  // 23%: nothing above the floor to spread, but 41 ct is less than the 43.8 ct
  // the 39.4 ct charge cost after the round trip, and 07:45 is not.
  const plan = await source({ [TODAY]: FLAT_NIGHT }).getPlan(onBoard(23), at(1));
  assert.equal(plan.chargeTarget, 23);
  assert.equal(plan.holdNow, true);
  assert.equal(plan.holdFor.from, at(7, 45));
});

test('with nothing dearer ahead the charge is used, whatever it cost', async () => {
  // 39.4 ct after an 85% round trip is 46.4 ct, more than the 41 ct now - but
  // no slot ahead is dearer, so keeping it only waits for a price that does not come.
  const today = dayOf(DAY, new Array(20).fill(0.45).concat([0.41, 0.41, 0.41, 0.41]));
  const plan = await source({ [TODAY]: today }).getPlan(onBoard(60, { efficiency: 0.85 }), at(20));
  assert.equal(plan.holdNow, false);
  assert.equal(plan.buyNow, false);
  assert.equal(plan.chargeTarget, 60);
  assert.equal(plan.action, 'flat');
});

test('a flat afternoon before a dear morning buys in the afternoon, enough for the morning', async () => {
  const prices = source({
    [TODAY]: dayOf(DAY, new Array(13).fill(0.45).concat([0.40, 0.40, 0.40], new Array(8).fill(0.45))),
    [TOMORROW]: dayOf(DAY + 24 * HOUR, new Array(7).fill(0.44).concat([0.65, 0.65], new Array(15).fill(0.45))),
  });
  const options = charging(30);
  const plan = await prices.getPlan(options, at(13));
  // Two hours at 3 kW out of 31.2 kWh is 19% on top of the 30% floor.
  assert.equal(plan.chargeTarget, 49);
  assert.equal(plan.buyNow, true);
  assert.deepEqual(plan.buyRun, { from: at(13), till: at(16) });
  assert.equal(plan.buyWindow.peakFrom, DAY + 24 * HOUR + 7 * HOUR);
  near(plan.buyWindow.peakPrice, 0.65);
  const clock = await buyClock(prices, options, at(13));
  assert.equal(clock[0], '13:00');
  assert.equal(clock[clock.length - 1], '15:45');
  assert.equal(clock.length, 12);
});

/** A cheap afternoon today, a 50 ct morning hour already past; tomorrow as given. */
function weatherDay(tomorrow) {
  const days = {
    [TODAY]: dayOf(DAY, new Array(8).fill(0.30).concat([0.50], new Array(4).fill(0.30),
      [0.25, 0.25, 0.25], new Array(8).fill(0.30))),
  };
  if (tomorrow) days[TOMORROW] = tomorrow;
  return source(days);
}

test('a calm, grey tomorrow raises the target before its prices are known', async () => {
  const options = charging(30, { expectDearTomorrow: true, weatherBoostPct: 20 });
  const plan = await weatherDay().getPlan(options, at(10));
  assert.equal(plan.chargeTarget, 50);
  assert.equal(plan.weatherBoostPct, 20);
  assert.equal(plan.action, 'hold');
  // Bought in today's cheapest quarters, paid for by today's high.
  assert.deepEqual((await buyClock(weatherDay(), options, at(10))).slice(0, 2), ['13:00', '13:15']);
  // Without the forecast there is nothing to buy for.
  const plain = await weatherDay().getPlan(charging(30), at(10));
  assert.equal(plain.chargeTarget, 30);
  assert.equal(plain.weatherBoostPct, 0);
});

test('once tomorrow is priced the forecast no longer counts', async () => {
  const options = charging(30, { expectDearTomorrow: true, weatherBoostPct: 20 });
  const prices = weatherDay(dayOf(DAY + 24 * HOUR, new Array(24).fill(0.30)));
  const plan = await prices.getPlan(options, at(10));
  assert.equal(plan.weatherBoostPct, 0);
  assert.equal(plan.chargeTarget, 30);
  assert.deepEqual(await buyClock(prices, options, at(10)), []);
});

test('the boost never passes the highest charge target', async () => {
  const options = charging(30, { expectDearTomorrow: true, weatherBoostPct: 50, maxChargeTarget: 60 });
  const plan = await weatherDay().getPlan(options, at(10));
  assert.equal(plan.chargeTarget, 60);
});

// --- review of 1.1.13 ----------------------------------------------------------

test('a percent below the target does not start a charge, but a running one is finished', async () => {
  const prices = night([0.30, 0.30, 0.30, 0.30], new Array(7).fill(0.30));
  const buys = async (socPct, extra) => (await prices.getPlan(charging(socPct, extra), at(22))).buyNow;
  assert.equal(await buys(95), false);
  assert.equal(await buys(93), false);
  assert.equal(await buys(92), true);
  assert.equal(await buys(94, { charging: true }), true);
  assert.equal(await buys(95, { charging: true }), false);
});

test('a quarter to buy in is never one where discharging pays', async () => {
  // Charge bought at 20 ct has a floor of 33 ct; new charge at 40 ct still pays for 65 ct.
  const prices = night([0.40, 0.40, 0.40, 0.40], new Array(7).fill(0.40));
  const plan = await prices.getPlan(charging(35, { chargeCost: 0.20 }), at(22));
  assert.ok(plan.priceNow > plan.dischargeFloor);
  assert.equal(plan.buyNow, true);
  assert.equal(plan.dischargeNow, false);
});

test('the chart of tomorrow draws the quarters the plan will buy in', async () => {
  const prices = night(FLAT_EVENING, FLAT_EARLY);
  for (const socPct of [27, 60, 95]) {
    const { timeline, judged, plan } = await prices.analyse(charging(socPct), at(22));
    const curve = await prices.getCurve(charging(socPct), at(22), 'tomorrow');
    const planned = timeline.filter((row, i) => row.from >= DAY + 24 * HOUR
      && row.from < plan.buyWindow.until && judged.flags.buy[i]).map((row) => row.from);
    const drawn = curve.hours.filter((row) => row.buy && row.from < plan.buyWindow.until);
    assert.deepEqual(drawn.map((row) => row.from), planned);
    assert.ok(drawn.every((row) => !row.peak && !row.sell && !row.discharge));
  }
});
