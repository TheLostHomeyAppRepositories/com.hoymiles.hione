'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const i18n = require('../settings/i18n');
const PricePlanner = require('../lib/prices/PricePlanner');

const LANGUAGES = ['en', 'nl', 'de'];
const root = path.join(__dirname, '..');
const locale = (language) => JSON.parse(fs.readFileSync(path.join(root, 'locales', `${language}.json`), 'utf8'));

/** Every key of a nested object, as "a.b.c", with the text behind it. */
function texts(object, prefix = '') {
  return Object.entries(object).flatMap(([key, value]) => (value && typeof value === 'object'
    ? texts(value, `${prefix}${key}.`)
    : [[prefix + key, value]]));
}
const keys = (object) => texts(object).map(([key]) => key).sort();

/** Every action the plan can come to, by asking it for all combinations. */
function planActions() {
  const flags = ['buyNow', 'sellNow', 'peakNow', 'dischargeNow', 'buyAhead', 'horizonPays', 'holdNow', 'useNow'];
  const found = new Set();
  for (let bits = 0; bits < 2 ** flags.length; bits++) {
    const on = Object.fromEntries(flags.map((flag, i) => [flag, Boolean(bits & (2 ** i))]));
    found.add(PricePlanner._action({ ...on, hold: on }));
  }
  return [...found];
}

test('the settings page has every text in every language', () => {
  for (const language of LANGUAGES) {
    assert.deepEqual(keys(i18n[language]), keys(i18n.en), language);
    for (const [key, text] of texts(i18n[language])) assert.ok(text, `${language} ${key} is empty`);
  }
});

test('the locales have every text in every language', () => {
  for (const language of LANGUAGES) assert.deepEqual(keys(locale(language)), keys(locale('en')), language);
});

test('every action of the plan is explained on the settings page and on the tile', () => {
  const actions = planActions();
  assert.equal(actions.length, 8);
  for (const language of LANGUAGES) {
    for (const action of actions) {
      assert.ok(i18n[language].priceActions[action], `settings page, ${language}: ${action}`);
      assert.ok(locale(language).price[action], `tile, ${language}: ${action}`);
    }
  }
});

test('the page loads its texts before the script that uses them', () => {
  const page = fs.readFileSync(path.join(root, 'settings', 'index.html'), 'utf8');
  assert.ok(page.indexOf("src='i18n.js'") > 0);
  assert.ok(page.indexOf("src='i18n.js'") < page.indexOf('i18n[_lang]'));
  // Each text the page asks for by a fixed name exists.
  for (const [, key] of page.matchAll(/\bt\.([a-zA-Z]\w*)/g)) {
    assert.ok(key in i18n.en, `index.html uses t.${key}`);
  }
});
