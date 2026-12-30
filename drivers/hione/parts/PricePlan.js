'use strict';

/**
 * The price plan: which prices to fetch, the plan computed from them, the
 * tiles that show it and the Flow triggers that follow it.
 *
 * Part of HiOneDevice. The methods of this class are copied onto the
 * device's prototype at the end of device.js, so `this` is the device itself
 * and they can call, and be called by, everything else on it. This is one
 * class written in several files to keep each readable - nothing here is a
 * separate object at runtime.
 */

const FrankPrices = require('../../../lib/FrankPrices');
const PriceClock = require('../../../lib/prices/PriceClock');
const PricePlanner = require('../../../lib/prices/PricePlanner');
const WeatherOutlook = require('../../../lib/WeatherOutlook');
const MarketPrices = require('../../../lib/MarketPrices');
const ChargeCost = require('../../../lib/ChargeCost');

// The day plan only changes when the clock moves into the next price hour, and
// the prices themselves are fetched once a day. Recomputing every minute would
// be free but pointless; once a minute past the poll is close enough to catch
// the hour change without a burst of capability writes.
const PRICE_REFRESH_MS = 60_000; // 1 min

// Same idea for the charge target: a percent either way is not worth a write.
// The same margin the plan starts a charge at, so the two never disagree.
const TARGET_TOLERANCE_PCT = PricePlanner.CHARGE_MARGIN_PCT;

// The price moments a Flow can be started by, and the plan field behind each.
const PRICE_MOMENTS = { buy: 'buyNow', sell: 'sellNow', peak: 'peakNow' };

const QUARTER_MS = 15 * 60_000;
// The quarter timer fires this long after the boundary, so the new quarter's
// price is certainly the one that counts as "now".
const QUARTER_TICK_DELAY_MS = 3_000;

// The cost of the charge on board is kept every poll but only written to the
// store when it moved this much (EUR/kWh), or after this long: a restart then
// loses at most a few minutes of bookkeeping, not every poll a store write.
const CHARGE_COST_WRITE_STEP = 0.001;
const CHARGE_COST_WRITE_MS = 15 * 60_000;

// Tomorrow's forecast changes slowly; asked again after this long, and only
// while tomorrow's prices are not known yet.
const WEATHER_REFRESH_MS = 3 * 3600_000;
// One failed request is not a different forecast: ask again soon.
const WEATHER_RETRY_MS = 15 * 60_000;

// The measured house load is averaged over about this long. One kettle or oven
// must not move the charge target, and with it start or end a buy moment.
const LOAD_AVERAGE_MS = 60 * 60_000;

// Battery mode 5 is Force Charge: the only mode a grid charge runs in.
const FORCE_CHARGE_MODE = '5';

// What 100% on the Force Charge limit is: the HiOne-16T's rated power. The
// selling power setting is explained in the same terms (32% is about 5.1 kW).
const RATED_CHARGE_KW = 16;
// What the buy-moment Flow charges at when nothing else is known: 40% of 16 kW.
const DEFAULT_CHARGE_KW = 6.4;

// The price tiles that can keep the same value for hours or days. Insights
// only logs a value that differs from the device's current one, and after a
// Homey restart it has been seen logging a stale value (a days-old snapshot)
// while the device itself still held the right one: every write of the right
// value was then "no change", so the graph stayed on the stale value until the
// value really moved - 15 hours for the discharge floor on 18 November. These
// are emptied once per start, just before the first plan is written, so that
// first write is always a change and always lands in Insights.
const PLAN_LOG_CAPABILITIES = [
  'hoymiles_price_charge_target', 'hoymiles_price_low_today', 'hoymiles_price_high_today',
  'hoymiles_price_discharge_floor', 'hoymiles_price_low_ahead', 'hoymiles_price_charge_cost',
];

class PricePlan {

  /**
   * The day's price plan, straight from Frank Energie's public API.
   *
   * Recomputed on every call rather than cached: the prices themselves are
   * fetched once a day, but which of them is 'now' changes on the hour, and a
   * Flow condition must never answer for the previous hour.
   */
  async getPricePlan() {
    if (this.getSetting('price_enabled') === false || !this._prices) return null;
    return this._prices.getPlan(this._priceOptions());
  }

  /**
   * The bidding zone the prices are fetched for: the one chosen in the
   * settings, or on "automatic" the one Homey's time zone points at. Null when
   * that cannot be told - then there is no plan, and the tile asks for a zone.
   * A Dutch Homey always resolves to the Netherlands, so it keeps Frank
   * Energie without anybody having to set anything.
   */
  _resolvePriceZone(settings) {
    const choice = settings.price_zone || 'auto';
    if (choice !== 'auto') return choice;
    let timezone = null;
    try {
      timezone = this.homey.clock.getTimezone();
    } catch (err) {
      // No clock manager to ask: MarketPrices falls back to the Netherlands.
    }
    return MarketPrices.zoneForTimezone(timezone);
  }

  /**
   * (Re)build the price source from the settings. Called at start and when the
   * zone, surcharge or VAT changes; newSettings because getSettings() still
   * returns the old values while onSettings runs.
   */
  _createPrices(settingsOverride) {
    const settings = settingsOverride || this.getSettings();
    const number = (key) => (Number.isFinite(settings[key]) ? settings[key] : 0);
    this._priceZone = this._resolvePriceZone(settings);
    this._pricePlan = null;
    this._lastPriceRefresh = 0;
    if (!this._priceZone) {
      this.log('[Prices] no bidding zone for this time zone - choose one in the device settings');
      this._prices = null;
      return;
    }
    this.log(`[Prices] zone ${this._priceZone}`);
    this._prices = new FrankPrices({
      log: (...args) => this.log(...args),
      error: (...args) => this.error(...args),
      zone: this._priceZone,
      surcharge: number('price_surcharge') / 100,
      vat: number('price_vat') / 100,
      store: {
        read: () => this.getStoreValue('frank_prices'),
        write: (value) => this.setStoreValue('frank_prices', value),
      },
      // The cheapest-quarter rankings, so a restart does not move a Flow's quarters.
      rankStore: {
        read: () => this.getStoreValue('price_rankings'),
        write: (value) => this.setStoreValue('price_rankings', value),
      },
    });
  }

  /**
   * A whole day for the settings page: today including the hours still to
   * come, or tomorrow once Frank has published it.
   */
  async getPriceCurve(day = 'today') {
    if (this.getSetting('price_enabled') === false || !this._prices) return null;
    const curve = await this._prices.getCurve(this._priceOptions(), Date.now(), day);
    return curve && {
      ...curve,
      zone: this._priceZone,
      // The line on the price plan tile, for the dashboard widget.
      planText: curve.plan ? this._pricePlanText(curve.plan) : null,
    };
  }

  /** The bidding zone in use, or null when none could be told. */
  getPriceZone() {
    return this._priceZone || null;
  }

  /**
   * Aim the Force Charge target at what the coming expensive hours will ask for,
   * instead of at a fixed level. Buying past that costs a cycle for energy the
   * day has no use for, and fills the room the sun was going to use for free.
   */
  async chargeToPlan() {
    const target = await this.plannedChargeTarget();
    const current = this.getCapabilityValue('hoymiles_reserve_soc_forcecharge');
    if (Number.isFinite(current) && Math.abs(current - target) <= TARGET_TOLERANCE_PCT) {
      this.log(`Charge target already ${current}% (plan says ${target}%) - no write`);
      return null;
    }

    await this._hybrid.setReserveSocForMode(5, target);
    this._refreshLocalSettings().catch(() => {});
    this._scheduleLivePollBurst();
    return target;
  }

  /**
   * The level a grid charge may be aimed at now. With no buy moment ahead the
   * plan's target is "where the battery is", which it shows as the higher of
   * the charge and the Self-Consumption reserve. A charge is never started for
   * that difference: it would buy at a price the plan turned down.
   */
  async plannedChargeTarget() {
    const plan = await this.getPricePlan();
    if (!plan || !Number.isFinite(plan.chargeTarget)) {
      throw new Error(this.homey.__('errors.no_target'));
    }
    const soc = this.getCapabilityValue('measure_battery');
    return plan.targetIsCurrent && Number.isFinite(soc)
      ? Math.min(plan.chargeTarget, Math.floor(soc))
      : plan.chargeTarget;
  }

  /** Settings are kept in ct/kWh and percent; the plan works in EUR/kWh. */
  _priceOptions() {
    const cents = (key, fallback) => {
      const value = this.getSetting(key);
      return Number.isFinite(value) ? value / 100 : fallback;
    };
    const roundTrip = this.getSetting('price_round_trip');
    const capacity = this.getSetting('price_capacity_kwh');
    const tracked = this._chargeCostState();
    return {
      ...this._batteryState(Number.isFinite(capacity) ? capacity : PricePlanner.DEFAULTS.capacityKwh),
      // What the charge on board cost; FrankPrices falls back to the cheapest
      // slot of the last 24 hours when it is not known.
      chargeCost: tracked && Number.isFinite(tracked.avg) ? tracked.avg : undefined,
      wearCost:   cents('price_wear_cost',  PricePlanner.DEFAULTS.wearCost),
      minMargin:  cents('price_min_margin', PricePlanner.DEFAULTS.minMargin),
      buyBand:    cents('price_buy_band',   PricePlanner.DEFAULTS.buyBand),
      sellBand:   cents('price_sell_band',  PricePlanner.DEFAULTS.sellBand),
      // What an exported kWh earns: the all-in price minus the fees while the
      // Netherlands nets, the market price minus the export fee everywhere
      // else and from 2027 (SlotJudge.exportValue decides per quarter).
      feedInPenalty: cents('price_feed_in_penalty', PricePlanner.DEFAULTS.feedInPenalty),
      exportFee:  cents('price_export_fee', PricePlanner.DEFAULTS.exportFee),
      exportVat:  cents('price_export_vat', PricePlanner.DEFAULTS.exportVat),
      sellKw:     Number.isFinite(this.getSetting('price_sell_kw'))
        ? this.getSetting('price_sell_kw')
        : PricePlanner.DEFAULTS.sellKw,
      chargeKw:   this._plannedChargeKw(),
      charging:   this._isForceCharging(),
      reserveSoc: this._selfUseReserve(),
      ...this._weatherOptions(),
      buyTolerance: cents('price_buy_tolerance', PricePlanner.DEFAULTS.buyTolerance),
      floorSoc:   Number.isFinite(this.getSetting('price_floor_soc'))
        ? this.getSetting('price_floor_soc')
        : PricePlanner.DEFAULTS.floorSoc,
      maxChargeTarget: Number.isFinite(this.getSetting('price_max_charge_target'))
        ? this.getSetting('price_max_charge_target')
        : PricePlanner.DEFAULTS.maxChargeTarget,
      capacityKwh: Number.isFinite(this.getSetting('price_capacity_kwh'))
        ? this.getSetting('price_capacity_kwh')
        : PricePlanner.DEFAULTS.capacityKwh,
      efficiency: Number.isFinite(roundTrip) && roundTrip > 0
        ? roundTrip / 100
        : PricePlanner.DEFAULTS.efficiency,
    };
  }

  /**
   * What the battery has to spend and what the house is drawing. Both are
   * needed to work out how many of the coming expensive hours it can cover.
   * Either may be missing right after a restart; the plan then simply does not
   * rank, rather than assuming the battery is empty.
   */
  _batteryState(capacityKwh) {
    const soc = this.getCapabilityValue('measure_battery');
    const load = this.getCapabilityValue('hoymiles_load_power');
    const state = {};

    // Measured against the level the battery is ALLOWED to discharge to, never
    // against the reserve it happens to sit at. Using the live reserve makes the
    // answer depend on the very setting it is meant to drive: a reserve parked
    // above the charge reads as "nothing usable", so no hour is ever dear enough
    // to release it, so the reserve stays parked. Seen live, holding the battery
    // idle straight through the most expensive hour of the day.
    const configured = this.getSetting('price_floor_soc');
    const floor = Number.isFinite(configured) ? configured : 30;
    if (Number.isFinite(soc)) {
      state.usableKwh = Math.max(0, (soc - floor) / 100 * capacityKwh);
      // The buy moments count what is missing up to the target, also below the floor.
      state.socPct = soc;
    }
    // The load reading is taken at the grid connection, so anything else on the
    // meter lands in it — here a set of batteries traded by the supplier on a
    // separate contract. Five kilowatts of somebody else's trade makes the house
    // look ravenous and shrinks the hours this battery thinks it can cover. A
    // configured figure overrides the measurement for exactly that reason.
    const assumed = this.getSetting('price_load_kw');
    if (Number.isFinite(assumed) && assumed > 0) state.loadKw = assumed;
    else if (Number.isFinite(this._averageLoadKw)) state.loadKw = this._averageLoadKw;
    else if (Number.isFinite(load)) state.loadKw = load / 1000;
    return state;
  }

  /**
   * Book one poll into the running average of the house load. Each reading
   * weighs by the time since the one before it, so the pace of the polls does
   * not matter and a long gap counts mostly as the new reading.
   */
  _trackLoad(data, now = Date.now()) {
    if (!data || !Number.isFinite(data.loadPower)) return;
    const kw = data.loadPower / 1000;
    if (!Number.isFinite(this._averageLoadKw)) {
      this._averageLoadKw = kw;
    } else {
      const weight = 1 - Math.exp(-Math.max(0, now - this._averageLoadAt) / LOAD_AVERAGE_MS);
      this._averageLoadKw += weight * (kw - this._averageLoadKw);
    }
    this._averageLoadAt = now;
  }

  /** Whether the battery is in Force Charge, the mode a grid charge runs in. */
  _isForceCharging() {
    return String(this.getCapabilityValue('hoymiles_battery_mode')) === FORCE_CHARGE_MODE;
  }

  /**
   * What a buy moment charges at, in kW. During a Force Charge the limit that
   * is set counts (a Flow may have turned it down for the car). Between charges
   * it says nothing - some leave it at 100%, others park it at 0 as an off
   * switch - and the setting says what the buy-moment Flow will use.
   */
  _plannedChargeKw() {
    const limit = this.getCapabilityValue('hoymiles_max_charge_power_value');
    if (this._isForceCharging() && Number.isFinite(limit) && limit > 0) return limit / 100 * RATED_CHARGE_KW;
    const configured = this.getSetting('price_charge_kw');
    return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_CHARGE_KW;
  }

  /** The Self-Consumption reserve the battery sits at now, in %, or undefined. */
  _selfUseReserve() {
    const tile = this.getCapabilityValue('hoymiles_reserve_soc_selfuse_value');
    if (Number.isFinite(tile)) return tile;
    const slider = this.getCapabilityValue('hoymiles_reserve_soc_selfuse');
    return Number.isFinite(slider) ? slider : undefined;
  }

  /**
   * What the weather says about tomorrow, for the plan: a dear day expected,
   * and by how much the target goes up. Empty when switched off, when the
   * forecast is not for tomorrow in this zone, or when the day does not look dear.
   */
  _weatherOptions(now = Date.now()) {
    if (this.getSetting('price_weather_enabled') !== true) return {};
    const weather = this._weather;
    if (!weather || !weather.summary || weather.zone !== this._priceZone) return {};
    if (weather.date !== PriceClock.localDate(new Date(PriceClock.nextDayStart(now)))) return {};
    const setting = (key, fallback) => (Number.isFinite(this.getSetting(key)) ? this.getSetting(key) : fallback);
    const dear = WeatherOutlook.isDear(weather.summary, {
      windMs: setting('price_weather_wind', WeatherOutlook.DEFAULTS.windMs),
      sunKwh: setting('price_weather_sun', WeatherOutlook.DEFAULTS.sunKwh),
    });
    if (!dear) return {};
    return {
      expectDearTomorrow: true,
      weatherBoostPct: setting('price_weather_boost', WeatherOutlook.DEFAULTS.boostPct),
    };
  }

  /**
   * Fetch tomorrow's forecast for the bidding zone, at most every few hours
   * and only while it can matter: switched on, and tomorrow not priced yet.
   * Never throws and never waits for the plan. A failure keeps the forecast
   * already in hand for that day and is retried after a quarter of an hour.
   */
  async _refreshWeather(now = Date.now()) {
    if (this.getSetting('price_weather_enabled') !== true || !this._priceZone) return;
    if (this._pricePlan && this._pricePlan.tomorrowLow !== null && this._pricePlan.tomorrowLow !== undefined) return;
    const date = PriceClock.localDate(new Date(PriceClock.nextDayStart(now)));
    const zone = this._priceZone;
    // A forecast for another day or another zone says nothing about this one.
    const known = this._weather && this._weather.date === date && this._weather.zone === zone
      ? this._weather : null;
    if (known && now < known.nextAt) return;
    if (this._weatherInFlight) return;
    this._weatherInFlight = this._fetchWeather(zone, date)
      .then((summary) => {
        this._weather = { date, zone, nextAt: now + WEATHER_REFRESH_MS, summary };
        if (summary) {
          this.log(`[Weather] ${date}: wind ${summary.windMs.toFixed(1)} m/s at 100 m, sun ${summary.sunKwh.toFixed(2)} kWh/m2`);
        }
      })
      .catch((err) => {
        this._weather = { date, zone, nextAt: now + WEATHER_RETRY_MS, summary: known ? known.summary : null };
        this.error('Weather forecast failed: ' + err.message);
      })
      .finally(() => { this._weatherInFlight = null; });
    await this._weatherInFlight;
  }

  /** Apart, so a test can stand in for the network. */
  async _fetchWeather(zone, date) {
    return WeatherOutlook.fetchDay(zone, date);
  }

  async _refreshPricePlan({ force = false } = {}) {
    if (this.getSetting('price_enabled') === false) return;
    // The poll and the quarter timer can both ask at the boundary; the second
    // waits for the first rather than announcing the same moment twice.
    if (this._priceRefreshInFlight) {
      await this._priceRefreshInFlight;
      if (!force) return;
    }
    const now = Date.now();
    if (!force && now - this._lastPriceRefresh < PRICE_REFRESH_MS) return;
    this._lastPriceRefresh = now;
    this._priceRefreshInFlight = this._doRefreshPricePlan()
      .finally(() => { this._priceRefreshInFlight = null; });
    await this._priceRefreshInFlight;
  }

  async _doRefreshPricePlan() {
    // In the background: the forecast is for the next plan, never this one's wait.
    this._refreshWeather().catch(() => {});
    const plan = await this.getPricePlan().catch((err) => {
      this.error('Price plan failed: ' + err.message);
      return null;
    });
    this._pricePlan = plan;

    if (!plan) {
      await this._setCapabilitySafe('hoymiles_price_plan',
        this.homey.__(this._prices ? 'price.unknown' : 'price.no_zone'));
      // Empty the price tiles rather than leave the last price standing: a
      // frozen number looks like a real one (it did, 00:00-02:00 every night
      // before 1.1.9), an empty tile and a gap in Insights do not.
      for (const capability of [
        'hoymiles_price_now', 'hoymiles_price_market_now', 'hoymiles_price_discharge_floor',
        'hoymiles_price_buy_moment', 'hoymiles_price_sell_moment',
        'hoymiles_price_low_ahead', 'hoymiles_price_low_ahead_time', 'hoymiles_price_charge_cost',
      ]) {
        if (!this.hasCapability(capability) || this.getCapabilityValue(capability) === null) continue;
        await this.setCapabilityValue(capability, null)
          .catch((err) => this.error(`Could not clear ${capability}: ${err.message}`));
      }
      return;
    }

    if (!this._planLogsReset) {
      this._planLogsReset = true;
      await this._resetPlanLogs();
    }

    const ct = (value) => Math.round(value * 1000) / 10;
    await this._setCapabilitySafe('hoymiles_price_now',        ct(plan.priceNow));
    await this._setCapabilitySafe('hoymiles_price_market_now', ct(plan.feedInNow));
    await this._setCapabilitySafe('hoymiles_price_charge_target', plan.chargeTarget);
    await this._setCapabilitySafe('hoymiles_price_low_today',  ct(plan.dayLow));
    await this._setCapabilitySafe('hoymiles_price_high_today', ct(plan.dayHigh));
    await this._setCapabilitySafe('hoymiles_price_plan',       this._pricePlanText(plan));
    // For Insights: what the plan wanted, and the floor it judged against.
    await this._setCapabilitySafe('hoymiles_price_discharge_floor', ct(plan.dischargeFloor));
    await this._setCapabilitySafe('hoymiles_price_buy_moment',  Boolean(plan.buyNow));
    await this._setCapabilitySafe('hoymiles_price_sell_moment', Boolean(plan.sellNow));
    // The cheapest quarter still to come, today or tomorrow, and when it starts.
    await this._setCapabilitySafe('hoymiles_price_low_ahead', ct(plan.lowAhead));
    await this._setCapabilitySafe('hoymiles_price_low_ahead_time',
      PriceClock.clockText(plan.lowAheadFrom, this._clockTimeZone()));
    // What the charge on board cost (tracked, or the fallback estimate).
    await this._setCapabilitySafe('hoymiles_price_charge_cost', ct(plan.costBasis));
    await this._firePriceMomentTriggers(plan);
  }

  /**
   * Empties the slow price tiles, so the plan written right after is a change
   * Insights logs (see PLAN_LOG_CAPABILITIES). The gap this leaves in Insights
   * lasts as long as the writes in between: milliseconds.
   */
  async _resetPlanLogs() {
    for (const capability of PLAN_LOG_CAPABILITIES) {
      if (!this.hasCapability(capability) || this.getCapabilityValue(capability) === null) continue;
      await this.setCapabilityValue(capability, null)
        .catch((err) => this.error(`Could not reset ${capability}: ${err.message}`));
    }
  }

  /** Homey's own time zone: the one the times on Flow cards are meant in. */
  _clockTimeZone() {
    try {
      return this.homey.clock.getTimezone() || 'Europe/Amsterdam';
    } catch (err) {
      return 'Europe/Amsterdam';
    }
  }

  // --- the cost of the charge on board -------------------------------------

  /** The tracked average, loaded from the store on first use. */
  _chargeCostState() {
    if (this._chargeCost === undefined) {
      const stored = this.getStoreValue('charge_cost');
      const avg = stored && Number.isFinite(stored.avg) ? stored.avg : null;
      // lastAt starts empty: the time the app was down is not bridged.
      this._chargeCost = { avg, lastAt: null, savedAvg: avg, savedAt: Date.now() };
    }
    return this._chargeCost;
  }

  /**
   * Book one poll into the cost of the charge on board (see ChargeCost). Needs
   * the price of the running quarter, from the last plan; without one the
   * charge in this poll is not priced, rather than priced at a guess.
   */
  _trackChargeCost(data, now = Date.now()) {
    if (this.getSetting('price_enabled') === false) return;
    const state = this._chargeCostState();
    // A cloud snapshot on a device that normally reads the stick may be hours
    // old; its power must not be counted as if it flowed just now.
    if (data.source === 'cloud' && !this._isCloudOnly()) {
      state.lastAt = null;
      return;
    }
    const plan = this._pricePlan;
    const live = Boolean(plan) && now >= plan.from && now < plan.till;
    const options = this._priceOptions();
    // While the other battery on the meter discharges, the grid reading hides
    // what this one takes from the grid: its export cancels our import. The
    // sun cannot be told apart then, so the whole charge is booked as grid.
    const gridW = this.otherBatteryIs('discharging') && Number.isFinite(data.batteryPower)
      ? data.batteryPower
      : data.gridPower;
    const next = ChargeCost.step(state, {
      now,
      batteryW: data.batteryPower,
      gridW,
      price: live ? plan.priceNow : null,
      exportValue: live && this._prices
        ? this._prices.exportValueOf({ from: plan.from, price: plan.priceNow, market: plan.marketNow }, options)
        : null,
      usableKwh: options.usableKwh,
      fallback: plan ? plan.costBasis : null,
    });
    state.avg = next.avg;
    state.lastAt = next.lastAt;

    if (!Number.isFinite(state.avg) || state.avg === state.savedAvg) return;
    const moved = state.savedAvg === null || Math.abs(state.avg - state.savedAvg) >= CHARGE_COST_WRITE_STEP;
    if (!moved && now - state.savedAt < CHARGE_COST_WRITE_MS) return;
    state.savedAvg = state.avg;
    state.savedAt = now;
    this.setStoreValue('charge_cost', { avg: state.avg, at: now })
      .catch((err) => this.error('Could not store the charge cost: ' + err.message));
  }

  // --- the cheapest quarters -----------------------------------------------

  /**
   * True when the quarter `at` falls in is one of the `count` cheapest known
   * quarters from now until the next `time` ("07:00"). Throws when there is
   * no price at all in that window, like the other price conditions.
   */
  async priceIsCheapestQuarter(count, time, at = Date.now()) {
    if (this.getSetting('price_enabled') === false || !this._prices) {
      throw new Error(this.homey.__('errors.no_prices'));
    }
    const n = Math.max(1, Math.round(Number(count) || 0));
    const until = PriceClock.nextClockTime(at, time, this._clockTimeZone());
    const { chosen, known } = await this._prices.cheapestQuarters(n, until, at);
    if (!known) throw new Error(this.homey.__('errors.no_prices'));
    return chosen.has(PriceClock.quarterStart(at));
  }

  /**
   * True when the quarter now is one of the cheapest it takes to put `kwh` in
   * at `kw` before `time`. Nothing to charge is never a yes.
   */
  async priceIsNeededForEnergy(kwh, kw, time, at = Date.now()) {
    if (!(Number(kwh) > 0)) return false;
    if (!(Number(kw) > 0)) throw new Error(this.homey.__('errors.invalid_power'));
    return this.priceIsCheapestQuarter(PriceClock.quartersFor(Number(kwh), Number(kw)), time, at);
  }

  /** Wake up just after every quarter boundary, for as long as the device lives. */
  _startQuarterTimer() {
    this._stopQuarterTimer();
    this._quarterTimerOn = true;
    const delay = QUARTER_MS - (Date.now() % QUARTER_MS) + QUARTER_TICK_DELAY_MS;
    this._quarterTimer = this.homey.setTimeout(() => {
      this._quarterTimer = null;
      this._onQuarter()
        .catch((err) => this.error('Quarter tick failed: ' + err.message))
        .finally(() => { if (this._quarterTimerOn) this._startQuarterTimer(); });
    }, delay);
  }

  _stopQuarterTimer() {
    this._quarterTimerOn = false;
    if (this._quarterTimer) this.homey.clearTimeout(this._quarterTimer);
    this._quarterTimer = null;
  }

  /**
   * A new quarter: bring the price tiles up to date right away, then tell the
   * Flows that wait for one of the cheapest quarters. Each of those Flows
   * decides for itself, with its own count and time, whether this one counts.
   */
  async _onQuarter(now = Date.now()) {
    const from = PriceClock.quarterStart(now);
    if (this._lastQuarterTick === from) return;
    this._lastQuarterTick = from;
    await this._refreshPricePlan({ force: true });
    const plan = this._pricePlan;
    if (!plan || !(now >= plan.from && now < plan.till)) return;
    const tokens = { price: Math.round(plan.priceNow * 1000) / 10 };
    await this.homey.flow.getDeviceTriggerCard('price_cheapest_quarters_start')
      .trigger(this, tokens, { from })
      .catch((err) => this.error('Trigger failed: ' + err.message));
  }

  /**
   * Start a Flow at the minute a buy, sell or peak moment begins or ends, so
   * nobody has to ask "is it a sell moment?" every five minutes.
   *
   * The last known state lives in the device store, not in memory: an app
   * restart in the middle of a sell moment must not announce it a second time,
   * and a moment that began while the app was down is still announced by the
   * first plan after it. A missing plan changes nothing - "no prices" is not
   * "the moment ended", and a Flow that stops selling on a guess is the kind
   * of mistake the conditions already refuse to make.
   */
  async _firePriceMomentTriggers(plan) {
    const stored = this.getStoreValue('price_moments');
    const previous = stored && typeof stored === 'object' ? stored : null;
    const current = {};
    for (const [moment, field] of Object.entries(PRICE_MOMENTS)) current[moment] = Boolean(plan[field]);

    const changed = Object.keys(current).filter((moment) => !previous || previous[moment] !== current[moment]);
    if (!changed.length) return;
    await this.setStoreValue('price_moments', current)
      .catch((err) => this.error('Could not store price moments: ' + err.message));
    // Nothing to compare with on the very first plan of a new device: saying
    // "ended" for three moments that never began would only start Flows.
    if (!previous) return;

    const tokens = { price: Math.round(plan.priceNow * 1000) / 10 };
    for (const moment of changed) {
      const card = current[moment] ? 'price_moment_started' : 'price_moment_ended';
      this.log(`Price moment: ${moment} ${current[moment] ? 'started' : 'ended'} at ${tokens.price} ct`);
      this.homey.flow.getDeviceTriggerCard(card)
        .trigger(this, tokens, { moment })
        .catch((err) => this.error('Trigger failed: ' + err.message));
    }
  }

  /** One line for the tile: what to do, and the price that decides it. */
  _pricePlanText(plan) {
    // Buying is no longer tied to the day low (it can be the night before a
    // dear morning), so "buy" shows what is being paid now and "hold" the
    // price of the next buy moment, when there is one.
    const buyCeiling = plan.dayLow + (this._priceOptions().buyBand || 0);
    // With buy moments by energy the tile says how much charging is left, and
    // until when: "Charging: 13 quarters until 06:45", "Wait for 44.3 (9 quarters
    // needed)". Only for a buy before the window's deadline; past it the band
    // verdict decided, and the plain text says so.
    const window = plan.buyWindow;
    const clock = (ms) => PriceClock.clockText(ms, this._clockTimeZone());
    const say = (key, values) => Object.entries(values).reduce(
      (text, [name, value]) => text.replace(`{{${name}}}`, value), String(this.homey.__(key)));
    // Every line says why: what the charge is for, what is held for, and when
    // there is nothing to gain, that the target is simply where the battery is.
    if (plan.weatherBoostPct > 0 && (plan.action === 'buy' || plan.action === 'hold')) {
      return say('price.weather', { pct: String(plan.weatherBoostPct) });
    }
    if (plan.action === 'buy' && plan.buyRun && window && Number.isFinite(window.peakFrom)
        && Number.isFinite(window.peakPrice)) {
      const tomorrow = PriceClock.localDate(new Date(window.peakFrom)) !== PriceClock.localDate(new Date(plan.from));
      return say(tomorrow ? 'price.buy_for_tomorrow' : 'price.buy_for', {
        from: clock(plan.buyRun.from),
        till: clock(plan.buyRun.till),
        time: clock(window.peakFrom),
        price: this._formatCents(window.peakPrice),
      });
    }
    if (plan.action === 'keep' && plan.holdFor) {
      return say('price.keep', { time: clock(plan.holdFor.from), price: this._formatCents(plan.holdFor.price) });
    }
    if (plan.action === 'use') return say('price.use', { price: this._formatCents(plan.priceNow) });
    if (plan.action === 'flat' && plan.targetIsCurrent) return say('price.flat_current', {});
    if (window && plan.action === 'buy' && window.buyQuarters > 0) {
      return String(this.homey.__('price.buy_window'))
        .replace('{{count}}', String(window.buyQuarters))
        .replace('{{time}}', PriceClock.clockText(window.until, this._clockTimeZone()));
    }
    if (window && plan.action === 'hold' && window.quartersNeeded > 0
        && Number.isFinite(plan.nextBuyPrice) && plan.nextBuyFrom < window.until) {
      return String(this.homey.__('price.hold_window'))
        .replace('{{price}}', this._formatCents(plan.nextBuyPrice))
        .replace('{{count}}', String(window.quartersNeeded));
    }
    let price = plan.dischargeFloor;
    if (plan.action === 'buy') price = plan.priceNow;
    else if (plan.action === 'hold') price = Number.isFinite(plan.nextBuyPrice) ? plan.nextBuyPrice : buyCeiling;
    // Substituted here rather than handed to __(): Homey's i18n leaves the
    // {{price}} placeholder standing, which put it on the tile verbatim.
    return String(this.homey.__('price.' + plan.action))
      .replace('{{price}}', this._formatCents(price));
  }

  _formatCents(euroPerKwh) {
    const text = (euroPerKwh * 100).toFixed(1);
    let language = 'en';
    try {
      language = this.homey.i18n.getLanguage() || 'en';
    } catch (err) {
      // Older firmware without i18n.getLanguage: the dot is a safe default.
    }
    return ['nl', 'de'].includes(language) ? text.replace('.', ',') : text;
  }

}

module.exports = PricePlan;
