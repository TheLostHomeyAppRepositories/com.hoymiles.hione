'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHomey } = require('./helpers/homey');
const HiOneDevice = require('../drivers/hione/device');

const MINUTE = 60 * 1000;

/** A device that has not been through onInit: only the fields a test sets. */
function device({ settings = {}, capabilities = {}, homey } = {}) {
  const instance = new HiOneDevice();
  if (homey) instance.homey = homey;
  Object.assign(instance.fake.settings, settings);
  Object.assign(instance.fake.capabilities, capabilities);
  return instance;
}

const fired = (instance, card) => instance.homey.flow.getDeviceTriggerCard(card).fired;
const plan = (flags) => ({ priceNow: 0.314, buyNow: false, sellNow: false, peakNow: false, ...flags });

// --- price moment triggers ---------------------------------------------------

test('the first plan of a new device announces nothing', async () => {
  const hione = device();
  await hione._firePriceMomentTriggers(plan({ sellNow: true }));
  assert.equal(fired(hione, 'price_moment_started').length, 0);
  assert.equal(fired(hione, 'price_moment_ended').length, 0);
  assert.deepEqual(hione.getStoreValue('price_moments'), { buy: false, sell: true, peak: false });
});

test('a moment that begins starts a Flow once, with the price as a tag', async () => {
  const hione = device();
  await hione._firePriceMomentTriggers(plan());
  await hione._firePriceMomentTriggers(plan({ sellNow: true }));
  await hione._firePriceMomentTriggers(plan({ sellNow: true }));
  await hione._firePriceMomentTriggers(plan({ sellNow: true }));

  assert.deepEqual(fired(hione, 'price_moment_started'), [
    { tokens: { price: 31.4 }, state: { moment: 'sell' } },
  ]);
  assert.equal(fired(hione, 'price_moment_ended').length, 0);
});

test('a moment that is over ends once', async () => {
  const hione = device();
  await hione._firePriceMomentTriggers(plan({ buyNow: true }));
  await hione._firePriceMomentTriggers(plan());
  await hione._firePriceMomentTriggers(plan());
  assert.deepEqual(fired(hione, 'price_moment_ended'), [
    { tokens: { price: 31.4 }, state: { moment: 'buy' } },
  ]);
});

test('two moments can change in the same minute', async () => {
  const hione = device();
  await hione._firePriceMomentTriggers(plan({ peakNow: true }));
  await hione._firePriceMomentTriggers(plan({ sellNow: true }));
  assert.deepEqual(fired(hione, 'price_moment_started').map((f) => f.state.moment), ['sell']);
  assert.deepEqual(fired(hione, 'price_moment_ended').map((f) => f.state.moment), ['peak']);
});

test('an app restart in the middle of a moment does not announce it again', async () => {
  const before = device();
  await before._firePriceMomentTriggers(plan());
  await before._firePriceMomentTriggers(plan({ sellNow: true }));

  const after = device();
  after.fake.store = before.fake.store; // the device store survives the restart
  await after._firePriceMomentTriggers(plan({ sellNow: true }));
  assert.equal(fired(after, 'price_moment_started').length, 0);
});

test('a moment that began while the app was down is announced afterwards', async () => {
  const before = device();
  await before._firePriceMomentTriggers(plan());

  const after = device();
  after.fake.store = before.fake.store;
  await after._firePriceMomentTriggers(plan({ buyNow: true }));
  assert.deepEqual(fired(after, 'price_moment_started').map((f) => f.state.moment), ['buy']);
});

// --- poll tolerance ----------------------------------------------------------

/** A device whose poll does nothing but succeed or fail on demand. */
function pollable() {
  const hione = device();
  hione._pollFailures = 0;
  hione._pollEverSucceeded = false;
  hione._lastSettingsRefresh = Date.now();
  hione.fail = false;
  hione._hybrid = {
    getData: async () => {
      if (hione.fail) throw new Error('ETIMEDOUT');
      return { batteryPower: 0, batterySoc: 50, source: 'modbus', batteryMode: null };
    },
  };
  for (const step of ['_refreshLocalSettings', '_refreshBmsData', '_refreshPricePlan', '_applyCloudMarkers']) {
    hione[step] = async () => {};
  }
  return hione;
}

test('one failed poll after a good one leaves the device available', async () => {
  const hione = pollable();
  await hione._poll();
  hione.fail = true;
  await hione._poll();
  await hione._poll();
  assert.equal(hione.getAvailable(), true);
});

test('three failed polls in a row mark the device unavailable', async () => {
  const hione = pollable();
  await hione._poll();
  hione.fail = true;
  await hione._poll();
  await hione._poll();
  await hione._poll();
  assert.equal(hione.getAvailable(), false);
});

test('a good poll in between starts the count again', async () => {
  const hione = pollable();
  await hione._poll();
  for (let round = 0; round < 3; round++) {
    hione.fail = true;
    await hione._poll();
    await hione._poll();
    hione.fail = false;
    await hione._poll();
  }
  assert.equal(hione.getAvailable(), true);
});

test('the device comes back as soon as a poll succeeds', async () => {
  const hione = pollable();
  await hione._poll();
  hione.fail = true;
  await hione._poll();
  await hione._poll();
  await hione._poll();
  hione.fail = false;
  await hione._poll();
  assert.equal(hione.getAvailable(), true);
});

test('a device that has never polled shows the failure at once', async () => {
  const hione = pollable();
  hione.fail = true;
  await hione._poll();
  assert.equal(hione.getAvailable(), false);
});

// --- price zone --------------------------------------------------------------

test('on automatic the zone follows the time zone of Homey', () => {
  const zone = (timezone) => device({ homey: createHomey({ timezone }) })._resolvePriceZone({ price_zone: 'auto' });
  assert.equal(zone('Europe/Amsterdam'), 'NL');
  assert.equal(zone('Europe/Berlin'), 'DE-LU');
  assert.equal(zone('Europe/Stockholm'), null);
});

test('a chosen zone wins over the time zone', () => {
  const hione = device({ homey: createHomey({ timezone: 'Europe/Amsterdam' }) });
  assert.equal(hione._resolvePriceZone({ price_zone: 'SE4' }), 'SE4');
  // A device paired before the setting existed has no value for it at all.
  assert.equal(hione._resolvePriceZone({}), 'NL');
});

test('without a zone there is no plan, and no error either', async () => {
  const hione = device({ homey: createHomey({ timezone: 'Europe/Stockholm' }) });
  hione._createPrices({ price_zone: 'auto' });
  assert.equal(hione._priceZone, null);
  assert.equal(await hione.getPricePlan(), null);
  assert.equal(await hione.getPriceCurve(), null);
});

test('outside the Netherlands an exported kWh earns the market price minus the export fee', () => {
  const settings = {
    price_zone: 'DE-LU', price_surcharge: 18, price_vat: 19, price_feed_in_penalty: 5.3, price_export_fee: 1,
  };
  const row = { from: Date.UTC(2026, 0, 15, 12), price: 0.40, market: 0.10 };
  const german = device({ settings });
  german._createPrices(settings);
  assert.ok(Math.abs(german._prices.exportValueOf(row, german._priceOptions()) - 0.09) < 1e-9);

  // In the Netherlands net metering hands the tax back until 2027: only the
  // fees from the invoice count.
  const dutchSettings = { ...settings, price_zone: 'NL' };
  const dutch = device({ settings: dutchSettings });
  dutch._createPrices(dutchSettings);
  assert.ok(Math.abs(dutch._prices.exportValueOf(row, dutch._priceOptions()) - 0.347) < 1e-9);
  const in2027 = { ...row, from: Date.UTC(2027, 0, 15, 12) };
  assert.ok(Math.abs(dutch._prices.exportValueOf(in2027, dutch._priceOptions()) - 0.09) < 1e-9);
});

test('the cheapest-quarter rankings survive a restart', async () => {
  const settings = { price_zone: 'NL' };
  const hione = device({ settings });
  hione._createPrices(settings);
  await hione._prices._ranking._store.write({ '8|07:00': { chosen: [1], known: 4 } });
  const restarted = device({ settings });
  restarted.fake.store = hione.fake.store;
  restarted._createPrices(settings);
  assert.deepEqual(await restarted._prices._ranking._store.read(), { '8|07:00': { chosen: [1], known: 4 } });
});

// --- trusted state of charge -------------------------------------------------

test('a reading that fits the energy that flowed is believed', () => {
  const hione = device({ settings: { price_capacity_kwh: 10 } });
  const t0 = Date.UTC(2026, 9, 10, 10);
  assert.equal(hione._trustedSoc({ batterySoc: 80, batteryPower: 0, source: 'modbus' }, t0), 80);
  assert.equal(hione._trustedSoc({ batterySoc: 81, batteryPower: 0, source: 'modbus' }, t0 + MINUTE), 81);
});

test('a reading the battery cannot have reached is replaced by an estimate', () => {
  const hione = device({ settings: { price_capacity_kwh: 10 } });
  const t0 = Date.UTC(2026, 9, 10, 10);
  hione._trustedSoc({ batterySoc: 85, batteryPower: 0, source: 'modbus' }, t0);
  // An idle pack does not drop 41 points in a minute (seen live on 2026-10-10).
  assert.equal(hione._trustedSoc({ batterySoc: 44, batteryPower: 0, source: 'modbus' }, t0 + MINUTE), 85);
});

test('right after a start a cloud reading is not taken as the reference', () => {
  const hione = device({ settings: { price_capacity_kwh: 10 } });
  assert.equal(hione._trustedSoc({ batterySoc: 44, batteryPower: 0, source: 'cloud' }, Date.now()), null);
});

// --- the cost of the charge on board ----------------------------------------

/** A plan for the quarter `now` is in, as far as the device reads one. */
const livePlan = (now, extra = {}) => ({
  from: now - 5 * MINUTE, till: now + 10 * MINUTE, priceNow: 0.21, costBasis: 0.30,
  buyNow: false, sellNow: false, peakNow: false, action: 'hold', dayLow: 0.21, dayHigh: 0.44,
  dischargeFloor: 0.3433, lowAhead: 0.15, lowAheadFrom: Date.UTC(2026, 0, 16, 0), ...extra,
});

test('a charge from the grid is booked at the price of its quarter, and kept over a restart', async () => {
  const t0 = Date.UTC(2026, 0, 15, 2);
  const settings = { price_floor_soc: 30, price_capacity_kwh: 10 };
  const hione = device({ settings, capabilities: { measure_battery: 30.5 } });
  hione._pricePlan = livePlan(t0);
  const data = { batteryPower: 5000, gridPower: 5500, source: 'modbus' };
  hione._trackChargeCost(data, t0);
  hione._trackChargeCost(data, t0 + MINUTE);
  // Charged from (nearly) the floor: the purchase is the whole average.
  assert.ok(Math.abs(hione._priceOptions().chargeCost - 0.21) < 1e-9);
  assert.ok(Math.abs(hione.getStoreValue('charge_cost').avg - 0.21) < 1e-9);

  const restarted = device({ settings, capabilities: { measure_battery: 31 } });
  restarted.fake.store = hione.fake.store;
  assert.ok(Math.abs(restarted._priceOptions().chargeCost - 0.21) < 1e-9);
});

test('while the other battery discharges, a charge counts as bought from the grid', () => {
  const t0 = Date.UTC(2026, 0, 15, 12);
  const settings = { price_floor_soc: 30, price_capacity_kwh: 10 };
  // The meter shows export: the other battery's 5 kW hides our 5 kW import.
  const data = { batteryPower: 5000, gridPower: -200, source: 'modbus' };
  const book = (otherDischarging) => {
    const hione = device({ settings, capabilities: { measure_battery: 30.5 } });
    hione._otherBatteryReports = { charging: 0, discharging: otherDischarging ? Date.now() : 0 };
    hione._pricePlan = livePlan(t0, { priceNow: 0.30, marketNow: 0.10 });
    hione._prices = { exportValueOf: () => 0.25 };
    hione._trackChargeCost(data, t0);
    hione._trackChargeCost(data, t0 + MINUTE);
    return hione._priceOptions().chargeCost;
  };
  assert.ok(Math.abs(book(false) - 0.25) < 1e-9, 'looks like sun');
  assert.ok(Math.abs(book(true) - 0.30) < 1e-9, 'is the grid');
});

test('a stale cloud snapshot is not booked as a charge', () => {
  const t0 = Date.UTC(2026, 0, 15, 2);
  const hione = device({ settings: { price_floor_soc: 30 }, capabilities: { measure_battery: 31 } });
  hione._isCloudOnly = () => false;
  hione._pricePlan = livePlan(t0);
  hione._trackChargeCost({ batteryPower: 5000, gridPower: 5500, source: 'modbus' }, t0);
  hione._trackChargeCost({ batteryPower: 5000, gridPower: 5500, source: 'cloud' }, t0 + MINUTE);
  assert.equal(hione._priceOptions().chargeCost, undefined);
});

// --- quarters ---------------------------------------------------------------

test('a new quarter refreshes the tiles and starts the cheapest-quarter Flows once', async () => {
  const now = Date.UTC(2026, 0, 15, 14, 0, 3);
  const hione = device({ capabilities: {
    hoymiles_price_low_ahead: null, hoymiles_price_low_ahead_time: null, hoymiles_price_charge_cost: null,
  } });
  hione._lastPriceRefresh = 0;
  hione._prices = {};
  hione.getPricePlan = async () => livePlan(now);
  await hione._onQuarter(now);
  await hione._onQuarter(now + MINUTE);

  assert.deepEqual(fired(hione, 'price_cheapest_quarters_start'), [
    { tokens: { price: 21 }, state: { from: Date.UTC(2026, 0, 15, 14) } },
  ]);
  assert.equal(hione.getCapabilityValue('hoymiles_price_low_ahead'), 15);
  assert.equal(hione.getCapabilityValue('hoymiles_price_low_ahead_time'), '01:00');
  assert.equal(hione.getCapabilityValue('hoymiles_price_charge_cost'), 30);
});

test('nothing to charge is never a cheap quarter, and no power is an error', async () => {
  const hione = device();
  hione._prices = { cheapestQuarters: async () => ({ chosen: new Set(), known: 4 }) };
  assert.equal(await hione.priceIsNeededForEnergy(0, 6.9, '07:00'), false);
  await assert.rejects(hione.priceIsNeededForEnergy(5, 0, '07:00'), /invalid_power/);
});

test('a quarter is cheap when the ranking chose it', async () => {
  const now = Date.UTC(2026, 0, 15, 14, 7);
  const asked = [];
  const hione = device();
  hione._prices = {
    cheapestQuarters: async (count, until, at) => {
      asked.push({ count, until, at });
      return { chosen: new Set([Date.UTC(2026, 0, 15, 14)]), known: 40 };
    },
  };
  assert.equal(await hione.priceIsCheapestQuarter(12, '07:00', now), true);
  // 5 kWh at 6.9 kW is three quarters.
  await hione.priceIsNeededForEnergy(5, 6.9, '07:00', now);
  assert.deepEqual(asked.map((a) => a.count), [12, 3]);
  assert.equal(asked[0].until, Date.UTC(2026, 0, 16, 6));

  hione._prices = { cheapestQuarters: async () => ({ chosen: new Set(), known: 0 }) };
  await assert.rejects(hione.priceIsCheapestQuarter(12, '07:00', now), /no_prices/);
});

// --- Insights after a restart ------------------------------------------------

test('the first plan after a start empties the slow tiles once, so Insights logs it', async () => {
  const now = Date.UTC(2026, 0, 15, 14, 7);
  // The device already holds the right floor; Insights may hold a stale one.
  const hione = device({ capabilities: {
    hoymiles_price_discharge_floor: 34.3, hoymiles_price_low_today: 21, hoymiles_price_now: 21,
  } });
  hione._prices = {};
  hione.getPricePlan = async () => livePlan(now);
  const writes = [];
  const write = hione.setCapabilityValue.bind(hione);
  hione.setCapabilityValue = async (capability, value) => {
    writes.push([capability, value]);
    return write(capability, value);
  };

  await hione._doRefreshPricePlan();
  await hione._doRefreshPricePlan();

  const floor = writes.filter(([capability]) => capability === 'hoymiles_price_discharge_floor');
  assert.deepEqual(floor.map(([, value]) => value), [null, 34.3, 34.3]);
  assert.deepEqual(writes.filter(([c]) => c === 'hoymiles_price_low_today').map(([, v]) => v), [null, 21, 21]);
  // The price itself moves every quarter: no gap needed there.
  assert.ok(!writes.some(([c, v]) => c === 'hoymiles_price_now' && v === null));
  assert.equal(hione.getCapabilityValue('hoymiles_price_discharge_floor'), 34.3);
});

// --- buy moments by energy ---------------------------------------------------

test('the planned charge power is the running limit, else the setting, else 6.4 kW', () => {
  assert.equal(device()._plannedChargeKw(), 6.4);
  assert.equal(device({ settings: { price_charge_kw: 5 } })._plannedChargeKw(), 5);
  // A Flow turned the charge down to 20% for the car: 3.2 kW is what counts.
  const limited = (mode, limit) => device({
    settings: { price_charge_kw: 5 },
    capabilities: { hoymiles_battery_mode: mode, hoymiles_max_charge_power_value: limit },
  });
  assert.ok(Math.abs(limited('5', 20)._plannedChargeKw() - 3.2) < 1e-9);
  // Outside Force Charge the limit is not what the next charge will run at.
  assert.equal(limited('1', 100)._plannedChargeKw(), 5);
  // Between charges the limit is 0, the deliberate off switch: the setting counts.
  const idle = device({ settings: { price_charge_kw: 5 }, capabilities: { hoymiles_max_charge_power_value: 0 } });
  assert.equal(idle._plannedChargeKw(), 5);
});

test('the plan gets the state of charge, also below the discharge floor', () => {
  const hione = device({ settings: { price_floor_soc: 30 }, capabilities: { measure_battery: 27 } });
  const options = hione._priceOptions();
  assert.equal(options.socPct, 27);
  assert.equal(options.usableKwh, 0);
  assert.ok(Math.abs(options.buyTolerance - 0.03) < 1e-9);
  assert.equal(options.chargeKw, 6.4);
});

test('the tile says how much charging is left while buying, and how much is missing while waiting', () => {
  const hione = device({ capabilities: { measure_battery: 27 } });
  const window = { until: Date.UTC(2026, 0, 16, 5, 45), buyQuarters: 13, quartersNeeded: 9 };
  const base = { dayLow: 0.431, dischargeFloor: 0.589, priceNow: 0.457 };
  assert.equal(hione._pricePlanText({ ...base, action: 'buy', buyWindow: window }), 'price.buy_window');
  assert.equal(hione._pricePlanText({
    ...base, action: 'hold', buyWindow: window, nextBuyPrice: 0.443, nextBuyFrom: window.until - 3600000,
  }), 'price.hold_window');
  // A next buy past the window's deadline was the band's verdict: the plain text.
  assert.equal(hione._pricePlanText({
    ...base, action: 'hold', buyWindow: window, nextBuyPrice: 0.20, nextBuyFrom: window.until + 3600000,
  }), 'price.hold');
});

// --- the charge target ceiling -------------------------------------------------

test('the plan gets the charge target ceiling from the settings, 95% by default', () => {
  assert.equal(device()._priceOptions().maxChargeTarget, 95);
  assert.equal(device({ settings: { price_max_charge_target: 100 } })._priceOptions().maxChargeTarget, 100);
});

// --- horizon planning: reserve, weather, tile texts ----------------------------

const PriceClock = require('../lib/prices/PriceClock');

test('the plan gets the Self-Consumption reserve', () => {
  assert.equal(device({ capabilities: { hoymiles_reserve_soc_selfuse_value: 23 } })._priceOptions().reserveSoc, 23);
  assert.equal(device()._priceOptions().reserveSoc, undefined);
});

test('a calm, grey tomorrow reaches the plan only when switched on', () => {
  const tomorrow = PriceClock.localDate(new Date(PriceClock.nextDayStart(Date.now())));
  const calm = { date: tomorrow, zone: undefined, summary: { date: tomorrow, windMs: 3.1, sunKwh: 0.6 } };
  const off = device();
  off._weather = calm;
  assert.deepEqual(off._weatherOptions(), {});
  const on = device({ settings: { price_weather_enabled: true } });
  on._weather = calm;
  assert.deepEqual(on._weatherOptions(), { expectDearTomorrow: true, weatherBoostPct: 20 });
  const windy = device({ settings: { price_weather_enabled: true } });
  windy._weather = { ...calm, summary: { date: tomorrow, windMs: 9, sunKwh: 0.6 } };
  assert.deepEqual(windy._weatherOptions(), {});
  // A forecast for another day than tomorrow is stale.
  const stale = device({ settings: { price_weather_enabled: true } });
  stale._weather = { ...calm, date: '2000-01-01' };
  assert.deepEqual(stale._weatherOptions(), {});
  const moved = device({ settings: { price_weather_enabled: true } });
  moved._weather = { ...calm, zone: 'NL' };
  moved._priceZone = 'IT-North';
  assert.deepEqual(moved._weatherOptions(), {});
});

test('the tile says why: holding, using, flat at the current charge, charging for a peak, the weather', () => {
  const hione = device();
  const base = { dayLow: 0.388, dischargeFloor: 0.541, priceNow: 0.41, from: Date.UTC(2026, 11, 5, 23) };
  assert.equal(hione._pricePlanText({ ...base, action: 'keep', holdFor: { from: base.from + 7.75 * 3600000, price: 0.528 } }), 'price.keep');
  assert.equal(hione._pricePlanText({ ...base, action: 'use' }), 'price.use');
  assert.equal(hione._pricePlanText({ ...base, action: 'flat', targetIsCurrent: true }), 'price.flat_current');
  assert.equal(hione._pricePlanText({ ...base, action: 'flat' }), 'price.flat');
  const window = { until: base.from + 7 * 3600000, buyQuarters: 12, quartersNeeded: 6, peakFrom: base.from + 31 * 3600000, peakPrice: 0.65 };
  const buyRun = { from: base.from + 13 * 3600000, till: base.from + 16 * 3600000 };
  assert.equal(hione._pricePlanText({ ...base, from: buyRun.from, action: 'buy', buyWindow: window, buyRun }), 'price.buy_for_tomorrow');
  assert.equal(hione._pricePlanText({ ...base, from: buyRun.from, action: 'buy', buyWindow: { ...window, peakFrom: buyRun.till + 3600000 }, buyRun }), 'price.buy_for');
  assert.equal(hione._pricePlanText({ ...base, action: 'hold', weatherBoostPct: 20, buyWindow: window }), 'price.weather');
});

// --- cards a Flow calls every minute: no needless writes ------------------------

/** A device whose reserve writes are recorded instead of sent to a stick. */
function holdable({ soc, reserve, power = 0, mode = '1' }) {
  const hione = device({
    settings: { connection_mode: 'local' },
    capabilities: {
      measure_battery: soc,
      hoymiles_reserve_soc_selfuse_value: reserve,
      measure_power: power,
      hoymiles_battery_mode: mode,
    },
  });
  hione.writes = [];
  hione._hybrid = { setReserveSocForMode: async (...args) => { hione.writes.push(args); } };
  hione._refreshLocalSettings = async () => {};
  hione._scheduleLivePollBurst = () => {};
  return hione;
}

test('holding writes only when the reserve does not hold the charge yet', async () => {
  const cases = [
    // [state, level written or null]
    [{ soc: 50, reserve: 50 }, null],
    [{ soc: 50, reserve: 47 }, null],                            // within the slack
    [{ soc: 50, reserve: 46 }, 50],
    [{ soc: 50, reserve: 49, power: -500 }, 50],                 // draining: no slack
    [{ soc: 50, reserve: 51, power: -500 }, null],               // whole-number SOC
    [{ soc: 50, reserve: 52 }, 50],                              // would buy up to it
    [{ soc: 50, reserve: 20, power: 6000, mode: '5' }, null],    // Force Charge
    [{ soc: 50, reserve: 20, power: -500, mode: '5' }, 50],      // mode tile lags
  ];
  for (const [state, level] of cases) {
    const hione = holdable(state);
    assert.equal(await hione.holdBatteryHere(), level, JSON.stringify(state));
    assert.deepEqual(hione.writes, level === null ? [] : [[1, level]], JSON.stringify(state));
    assert.equal(fired(hione, 'battery_held').length, hione.writes.length);
  }
});

test('reporting another battery only remembers the time, for three minutes', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 14, 12) });
  const hione = holdable({ soc: 50, reserve: 20 });
  hione._otherBatteryReports = { charging: 0, discharging: 0 };
  hione.reportOtherBattery('charging');
  assert.equal(hione.otherBatteryIs('charging'), true);
  assert.equal(hione.otherBatteryIs('discharging'), false);
  t.mock.timers.tick(3 * MINUTE);
  assert.equal(hione.otherBatteryIs('charging'), false);
  assert.deepEqual(hione.writes, []);
  assert.throws(() => hione.reportOtherBattery('idle'), /Unknown battery state/);
});

// --- review of 1.1.13 ----------------------------------------------------------

test('a failed forecast keeps the one in hand and is asked again after a quarter of an hour', async () => {
  const hione = device({ settings: { price_weather_enabled: true } });
  hione._priceZone = 'NL';
  let asked = 0;
  let answer = async () => ({ windMs: 3, sunKwh: 0.5 });
  hione._fetchWeather = async () => { asked++; return answer(); };
  const start = Date.UTC(2026, 11, 7, 6);
  await hione._refreshWeather(start);
  answer = async () => { throw new Error('timeout'); };
  await hione._refreshWeather(start + 181 * MINUTE);
  assert.equal(hione._weather.summary.windMs, 3);
  await hione._refreshWeather(start + 190 * MINUTE);
  assert.equal(asked, 2);
  await hione._refreshWeather(start + 197 * MINUTE);
  assert.equal(asked, 3);
  // Another zone never waits for the pace of the old one.
  hione._priceZone = 'BE';
  await hione._refreshWeather(start + 198 * MINUTE);
  assert.equal(asked, 4);
  assert.equal(hione._weather.summary, null);
});

test('one appliance hardly moves the measured house load, an hour of it does', () => {
  const hione = device({ capabilities: { hoymiles_load_power: 3000 } });
  assert.equal(hione._priceOptions().loadKw, 3); // nothing averaged yet: the live reading
  for (let minute = 0; minute <= 60; minute++) hione._trackLoad({ loadPower: 500 }, minute * MINUTE);
  hione._trackLoad({ loadPower: 3500 }, 61 * MINUTE);
  assert.ok(hione._priceOptions().loadKw < 0.6);
  for (let minute = 62; minute <= 181; minute++) hione._trackLoad({ loadPower: 3500 }, minute * MINUTE);
  assert.ok(hione._priceOptions().loadKw > 3);
  hione._trackLoad({ loadPower: undefined }, 182 * MINUTE);
  assert.ok(Number.isFinite(hione._priceOptions().loadKw));
});

test('without a buy moment ahead a charge is never aimed above what is on board', async () => {
  const hione = device({ capabilities: { measure_battery: 20.4 } });
  hione.getPricePlan = async () => ({ chargeTarget: 30, targetIsCurrent: true });
  assert.equal(await hione.plannedChargeTarget(), 20);
  hione.getPricePlan = async () => ({ chargeTarget: 62, targetIsCurrent: false });
  assert.equal(await hione.plannedChargeTarget(), 62);
});
