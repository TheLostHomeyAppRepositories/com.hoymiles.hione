'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const WeatherOutlook = require('../lib/WeatherOutlook');

/** An Open-Meteo answer: two days of hours, the second calm and grey. */
function answer() {
  const time = [];
  const wind = [];
  const sun = [];
  for (const [date, speed, light] of [['2026-12-07', 9, 120], ['2026-12-08', 3, 40]]) {
    for (let h = 0; h < 24; h++) {
      time.push(`${date}T${String(h).padStart(2, '0')}:00`);
      wind.push(speed);
      sun.push(h >= 9 && h < 16 ? light : 0);
    }
  }
  return { hourly: { time, wind_speed_100m: wind, shortwave_radiation: sun } };
}

test('a day is summarised as its mean wind and its sunshine in kWh/m2', () => {
  const day = WeatherOutlook.summarise(answer(), '2026-12-08');
  assert.equal(day.windMs, 3);
  assert.ok(Math.abs(day.sunKwh - 0.28) < 1e-9); // 7 hours at 40 W/m2
  assert.equal(WeatherOutlook.summarise(answer(), '2026-12-09'), null);
});

test('little wind and little sun is a dear day; either one alone is not', () => {
  assert.equal(WeatherOutlook.isDear({ windMs: 3, sunKwh: 0.3 }), true);
  assert.equal(WeatherOutlook.isDear({ windMs: 8, sunKwh: 0.3 }), false);
  assert.equal(WeatherOutlook.isDear({ windMs: 3, sunKwh: 4 }), false);
  assert.equal(WeatherOutlook.isDear({ windMs: 6, sunKwh: 0.3 }, { windMs: 7 }), true);
  assert.equal(WeatherOutlook.isDear(null), false);
});

test('the forecast is asked for the middle of the price zone, never an address', () => {
  const url = new URL(WeatherOutlook.url('NL'));
  assert.equal(url.hostname, 'api.open-meteo.com');
  assert.equal(url.searchParams.get('latitude'), '52.3');
  assert.equal(url.searchParams.get('longitude'), '5.3');
  assert.equal(url.searchParams.get('hourly'), 'wind_speed_100m,shortwave_radiation');
  assert.equal(WeatherOutlook.url('XX'), null);
});
