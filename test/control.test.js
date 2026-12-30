'use strict';

/**
 * What the app writes to the battery, in which order and over which route.
 * No stick and no cloud: both are stand-ins that record what they are asked.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

require('./helpers/homey');
const HiOneDevice = require('../drivers/hione/device');
const HoymilesHybrid = require('../lib/HoymilesHybrid');

/** An object that records every call as [method, ...args]; `failing` ones throw. */
function recorder(answers = {}, failing = []) {
  const calls = [];
  const target = new Proxy({ calls }, {
    get(object, name) {
      if (name in object || typeof name !== 'string' || name === 'then') return object[name];
      return (...args) => {
        if (name in answers) return typeof answers[name] === 'function' ? answers[name](...args) : answers[name];
        calls.push([name, ...args]);
        return failing.includes(name) ? Promise.reject(new Error(`${name} failed`)) : Promise.resolve();
      };
    },
  });
  return target;
}

// --- the device: order of the writes -------------------------------------------

/** A device on a stick, in Self-Consumption unless told otherwise. */
function battery({ mode = 1, settings = {}, modbus = true, failing = [], capabilities = {} } = {}) {
  const hione = new HiOneDevice();
  Object.assign(hione.fake.settings, { connection_mode: 'local', ...settings });
  Object.assign(hione.fake.capabilities, { hoymiles_battery_mode: String(mode), measure_battery: 50, ...capabilities });
  hione._hybrid = recorder({ getKnownMode: () => mode, isModbusActive: () => modbus }, failing);
  hione._lastLocalModeAt = Date.now();
  hione._refreshLocalSettings = async () => {};
  hione._refreshBatterySettings = async () => {};
  hione._scheduleLivePollBurst = () => {};
  return hione;
}

test('a charge sets target, ceiling and power before it switches the mode', async () => {
  const hione = battery();
  assert.equal(await hione.startCharging(80.4, 40), 80);
  assert.deepEqual(hione._hybrid.calls, [
    ['setReserveSocForMode', 5, 80], ['setMaxSocLocal', 100], ['setChargeLimitLocal', 40], ['setBatteryMode', 5],
  ]);
  // The conditions of the next Flow run read the tile.
  assert.equal(hione.getCapabilityValue('hoymiles_battery_mode'), '5');
});

test('a step that fails stops the charge before the mode switch', async () => {
  const hione = battery({ failing: ['setChargeLimitLocal'] });
  await assert.rejects(hione.startCharging(80, 40), /setChargeLimitLocal failed/);
  assert.ok(!hione._hybrid.calls.some(([name]) => name === 'setBatteryMode'));
});

test('a sale sets floor and power before it switches the mode', async () => {
  const hione = battery();
  assert.equal(await hione.startSelling(20, 32), 20);
  assert.deepEqual(hione._hybrid.calls, [
    ['setReserveSocForMode', 6, 20], ['setDischargeLimitLocal', 32], ['setBatteryMode', 6],
  ]);
});

test('a target outside 0-100% is brought back inside', async () => {
  assert.equal(await battery().startCharging(140, 40), 100);
  assert.equal(await battery().startSelling(-5, 32), 0);
});

test('stopping puts the charge power at zero, then goes to Self-Consumption', async () => {
  const hione = battery({ mode: 5 });
  await hione.stopToSelfUse();
  assert.deepEqual(hione._hybrid.calls, [['setChargeLimitLocal', 0], ['setBatteryMode', 1]]);
});

test('without the stick stopping still switches the mode', async () => {
  const hione = battery({ mode: 5, modbus: false });
  await hione.stopToSelfUse();
  assert.deepEqual(hione._hybrid.calls, [['setBatteryMode', 1]]);
});

test('a mode that is already running is not written again', async () => {
  const hione = battery({ mode: 5 });
  await hione.startCharging(80, 40);
  assert.ok(!hione._hybrid.calls.some(([name]) => name === 'setBatteryMode'));
  // Unless the reading is too old to trust.
  hione._lastLocalModeAt = Date.now() - 16 * 60 * 1000;
  await hione.startCharging(80, 40);
  assert.ok(hione._hybrid.calls.some(([name]) => name === 'setBatteryMode'));
});

test('charging to the plan aims at the plan, and never above the charge without a buy moment', async () => {
  const hione = battery({ capabilities: { hoymiles_reserve_soc_forcecharge: 80 } });
  hione.getPricePlan = async () => ({ chargeTarget: 62, targetIsCurrent: false });
  assert.equal(await hione.startChargingToPlan(20), 62);
  hione.getPricePlan = async () => ({ chargeTarget: 60, targetIsCurrent: true });
  assert.equal(await hione.startChargingToPlan(20), 50);
  hione.getPricePlan = async () => null;
  await assert.rejects(hione.startChargingToPlan(20), /no_target/);
});

test('the charge target is only written when it moves more than two percent', async () => {
  const hione = battery({ capabilities: { hoymiles_reserve_soc_forcecharge: 60 } });
  hione.getPricePlan = async () => ({ chargeTarget: 62 });
  assert.equal(await hione.chargeToPlan(), null);
  hione.getPricePlan = async () => ({ chargeTarget: 63 });
  assert.equal(await hione.chargeToPlan(), 63);
  assert.deepEqual(hione._hybrid.calls, [['setReserveSocForMode', 5, 63]]);
});

test('a cloud-only device refuses stick work and writes only the reserve of the running mode', async () => {
  const hione = battery({ settings: { connection_mode: 'cloud' }, modbus: false });
  await assert.rejects(hione.startCharging(80, 40), /cloud_only/);
  await assert.rejects(hione.startSelling(20, 32), /cloud_only/);
  await assert.rejects(hione.setChargeLimitLocal(0), /cloud_only/);
  await assert.rejects(hione.setReserveSocForMode(5, 80), /cloud_only_reserve/);
  assert.deepEqual(hione._hybrid.calls, []);
  await hione.setReserveSocForMode(1, 30);
  assert.deepEqual(hione._hybrid.calls, [['setReserveSoc', 30]]);
});

test('the inverter power limit is not rewritten, and at most ten times a day', async () => {
  const hione = battery();
  await hione.setPowerLimit(50);
  await hione.setPowerLimit(50);
  assert.equal(hione._hybrid.calls.length, 1);
  for (let limit = 51; limit < 60; limit++) await hione.setPowerLimit(limit);
  await assert.rejects(hione.setPowerLimit(70), /budget/);
  assert.equal(hione._hybrid.calls.length, 10);
  await assert.rejects(hione.setPowerLimit(1), /Invalid power limit/);
});

// --- the hybrid: stick first, cloud behind it ------------------------------------

/** A hybrid whose stick and cloud are recorders. */
function hybrid({ protocol = 'modbus', stickFails = [], login = true, mode } = {}) {
  const cloud = recorder();
  const instance = new HoymilesHybrid({
    gatewayIp: '192.0.2.1', localProtocol: protocol, modbusUnitId: 1,
    email: login ? 'user' : null, password: login ? 'secret' : null, stationId: 7,
    cloudApi: cloud, log: () => {}, error: () => {},
  });
  const stick = recorder({}, stickFails);
  if (instance._modbus) instance._modbus = stick;
  instance.setKnownMode(mode);
  const sent = () => cloud.calls.filter(([name]) => name !== 'ensureToken');
  return { instance, stick, sent };
}

test('a mode switch goes over the stick, and over the cloud when that fails', async () => {
  const direct = hybrid();
  assert.equal(await direct.instance.setBatteryMode('6'), 'modbus');
  assert.deepEqual(direct.stick.calls, [['setBatteryMode', 6]]);
  assert.deepEqual(direct.sent(), []);
  assert.equal(direct.instance.getKnownMode(), 6);

  const detour = hybrid({ stickFails: ['setBatteryMode'] });
  assert.equal(await detour.instance.setBatteryMode(6), 'cloud');
  assert.deepEqual(detour.sent(), [['setBatteryMode', 7, 6]]);

  const cutOff = hybrid({ stickFails: ['setBatteryMode'], login: false, mode: 1 });
  await assert.rejects(cutOff.instance.setBatteryMode(6), /cloud credentials/);
  assert.equal(cutOff.instance.getKnownMode(), 1); // a failed switch is not remembered
});

test('the reserve goes to the register of the running mode, or to the cloud when that is unknown', async () => {
  const known = hybrid({ mode: 5 });
  assert.equal(await known.instance.setReserveSoc(80), 'modbus');
  assert.deepEqual(known.stick.calls, [['setReserveSoc', 80, 5]]);

  const unknown = hybrid();
  assert.equal(await unknown.instance.setReserveSoc(80), 'cloud');
  assert.deepEqual(unknown.stick.calls, []);
  assert.deepEqual(unknown.sent(), [['setReserveSoc', 7, 80]]);

  // Offline as well: refuse rather than guess which mode's register to write.
  await assert.rejects(hybrid({ login: false }).instance.setReserveSoc(80), /mode is unknown/);
});

test('the reserve of a named mode never goes through the cloud', async () => {
  const { instance, stick, sent } = hybrid({ mode: 1 });
  await instance.setReserveSocForMode(6, 20);
  assert.deepEqual(stick.calls, [['setReserveSoc', 20, 6]]);
  await assert.rejects(instance.setReserveSocForMode(9, 20), /No local reserve-SOC register/);
  const failing = hybrid({ stickFails: ['setReserveSoc'] });
  await assert.rejects(failing.instance.setReserveSocForMode(5, 80), /setReserveSoc failed/);
  assert.deepEqual([...sent(), ...failing.sent()], []);
});

test('the limits that leave the mode alone never fall back to the cloud, which would switch it', async () => {
  const { instance, stick } = hybrid({ mode: 1 });
  await instance.setChargeLimitLocal(0);
  await instance.setDischargeLimitLocal(30);
  assert.deepEqual(stick.calls, [['setMaxChargePower', 0], ['setMaxDischargePower', 30]]);
  const failing = hybrid({ mode: 1, stickFails: ['setMaxChargePower'] });
  await assert.rejects(failing.instance.setChargeLimitLocal(0));
  assert.deepEqual(failing.sent(), []);
  await assert.rejects(hybrid({ protocol: 'native' }).instance.setChargeLimitLocal(0), /local Modbus/);
});

test('a power limit that belongs to a mode is local only when that mode is running', async () => {
  const running = hybrid({ mode: 5 });
  assert.equal(await running.instance.setMaxChargePower(40), 'local');
  assert.deepEqual(running.sent(), []);
  const other = hybrid({ mode: 1 });
  assert.equal(await other.instance.setMaxChargePower(40), 'cloud');
  assert.deepEqual(other.stick.calls, []);
  assert.deepEqual(other.sent(), [['setMaxChargePower', 7, 40]]);
});
