'use strict';

/**
 * Tomorrow's wind and sun from Open-Meteo (no API key), as a stand-in for
 * tomorrow's prices in the morning, before they are published.
 *
 * Day-ahead prices follow the weather over the whole bidding zone: a calm,
 * grey day leaves gas plants setting the price all day long. So the forecast
 * is asked for one fixed point per zone, not for the Homey's own location -
 * that is the better predictor, and no address leaves the Homey.
 *
 * The answer only ever raises the charge target a little, and only until the
 * real prices are in; see PricePlanner (_weatherBoost).
 */

const ENDPOINT = 'https://api.open-meteo.com/v1/forecast';
const REQUEST_TIMEOUT_MS = 15_000;
// The market clock: the day "tomorrow" means, here and in PriceClock.
const MARKET_TIME_ZONE = 'Europe/Amsterdam';

// Roughly the middle of each bidding zone the app knows (see MarketPrices).
const ZONE_POINTS = {
  NL: [52.3, 5.3],
  BE: [50.6, 4.6],
  'DE-LU': [51.2, 10.4],
  AT: [47.6, 14.1],
  FR: [46.6, 2.4],
  CH: [46.8, 8.2],
  PL: [52.1, 19.4],
  CZ: [49.8, 15.5],
  HU: [47.2, 19.4],
  SI: [46.1, 14.8],
  DK1: [56.2, 9.0],
  DK2: [55.5, 11.8],
  NO2: [58.8, 7.5],
  SE4: [56.0, 13.8],
  'IT-North': [45.5, 10.0],
};

const DEFAULTS = {
  windMs: 5,    // mean wind at 100 m below this is "little wind", m/s
  sunKwh: 1.5,  // daily sunshine on a flat square metre below this is "little sun", kWh/m2
  boostPct: 20, // percentage points the charge target goes up on such a day
};

class WeatherOutlook {

  /** The forecast point for a bidding zone, or null for a zone without one. */
  static pointFor(zone) {
    return ZONE_POINTS[zone] || null;
  }

  /** The Open-Meteo request for a zone: hourly wind at 100 m and sunshine. */
  static url(zone) {
    const point = WeatherOutlook.pointFor(zone);
    if (!point) return null;
    const query = new URLSearchParams({
      latitude: String(point[0]),
      longitude: String(point[1]),
      hourly: 'wind_speed_100m,shortwave_radiation',
      wind_speed_unit: 'ms',
      timezone: MARKET_TIME_ZONE,
      forecast_days: '3',
    });
    return `${ENDPOINT}?${query}`;
  }

  /**
   * One day out of an Open-Meteo answer: the mean wind at 100 m (m/s) and the
   * sunshine summed over the day (kWh/m2; each hourly value is the mean W/m2
   * of that hour). Null when the answer holds no hours for that date.
   */
  static summarise(body, date) {
    const hourly = body && body.hourly;
    if (!hourly || !Array.isArray(hourly.time)) return null;
    const wind = [];
    let sunWh = 0;
    let sunHours = 0;
    hourly.time.forEach((time, i) => {
      if (typeof time !== 'string' || !time.startsWith(date)) return;
      const speed = hourly.wind_speed_100m && hourly.wind_speed_100m[i];
      const sun = hourly.shortwave_radiation && hourly.shortwave_radiation[i];
      if (Number.isFinite(speed)) wind.push(speed);
      if (Number.isFinite(sun)) { sunWh += sun; sunHours++; }
    });
    if (!wind.length || !sunHours) return null;
    return {
      date,
      windMs: wind.reduce((sum, v) => sum + v, 0) / wind.length,
      sunKwh: sunWh / 1000,
    };
  }

  /** Little wind and little sun: a day the prices are expected to stay high. */
  static isDear(summary, thresholds = {}) {
    if (!summary) return false;
    const windMs = Number.isFinite(thresholds.windMs) ? thresholds.windMs : DEFAULTS.windMs;
    const sunKwh = Number.isFinite(thresholds.sunKwh) ? thresholds.sunKwh : DEFAULTS.sunKwh;
    return summary.windMs < windMs && summary.sunKwh < sunKwh;
  }

  /** Fetches and summarises `date` (YYYY-MM-DD, market clock) for a zone. */
  static async fetchDay(zone, date) {
    const url = WeatherOutlook.url(zone);
    if (!url) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return WeatherOutlook.summarise(await response.json(), date);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = WeatherOutlook;
module.exports.DEFAULTS = DEFAULTS;
module.exports.ZONE_POINTS = ZONE_POINTS;
