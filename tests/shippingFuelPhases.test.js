'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { shipCostCore } = require('../services/layered/shipping');
const { phaseSeaDays } = require('../services/layered/layer2');
const { normParams } = require('../services/layered');

const vessel = { name: 'Test', capacityM3: 1000, voyageTonPerDay: 30, ballastTonPerDay: 10, berthTonPerDay: 4, rentPerDayUSD: 100 };
const p = { loadFactor: 1, operatingDays: 350, portDaysPerCall: 0.5, portCallUsd: 200, fuelUsdPerTon: 500, ownership: 'charter' };

test('phase durations use the actual mean for each loaded and ballast segment', () => {
  const result = phaseSeaDays([
    { sg: { loaded: true }, hours: [24, 48, 24, 48, 24, 48, 24, 48] },
    { sg: { loaded: true }, hours: [12] },
    { sg: { loaded: false }, hours: [48] },
  ]);
  assert.deepEqual(result, { laden: 2, ballast: 2 });
  assert.throws(() => phaseSeaDays([{ sg: { loaded: false }, hours: [] }]), /Durasi segmen/);
});

test('fuel and price reconcile for unequal laden and ballast times', () => {
  const result = shipCostCore({ vessel, totalM3: 2000, cycleSeaDays: 5, seaDaysByPhase: { laden: 1, ballast: 4 }, calls: 2, extraDays: 1, p });
  assert.equal(result.cycles, 2);
  assert.equal(result.fuelBreakdown.laden.tonPerYear, 60);
  assert.equal(result.fuelBreakdown.ballast.tonPerYear, 80);
  assert.equal(result.fuelBreakdown.berth.tonPerYear, 16);
  assert.equal(result.fuelT, 156);
  assert.equal(result.fuelUsd, 78000);
  assert.equal(result.annualUsd, result.fixedUsd + result.fuelUsd + result.portUsd);
});

test('Layer 1 retains its previous average and invalid phase durations are rejected', () => {
  const result = shipCostCore({ vessel, totalM3: 2000, cycleSeaDays: 5, calls: 2, extraDays: 1, p });
  assert.equal(result.fuelT, 216);
  assert.equal(result.fuelBreakdown, null);
  assert.throws(() => shipCostCore({ vessel, totalM3: 2000, cycleSeaDays: 5, seaDaysByPhase: { laden: 2, ballast: 2 }, calls: 2, p }), /Durasi laden/);
  assert.throws(() => shipCostCore({ vessel: { ...vessel, berthTonPerDay: null }, totalM3: 2000, cycleSeaDays: 5, calls: 2, p }), /konsumsi kapal/);
  assert.throws(() => shipCostCore({ vessel, totalM3: 2000, cycleSeaDays: NaN, calls: 2, p }), /Durasi pelayaran/);
  assert.throws(() => shipCostCore({ vessel, totalM3: 2000, cycleSeaDays: 5, calls: 2, extraDays: -1, p }), /durasi sandar/);
  const zero = shipCostCore({ vessel, totalM3: 2000, cycleSeaDays: 0, seaDaysByPhase: { laden: 0, ballast: 0 }, calls: 0, p });
  assert.equal(zero.fuelT, 0);
});

test('optional Layer 2 fuel price rejects invalid inputs', () => {
  assert.equal(normParams({ fuelUsdPerTon: 0 }).fuelUsdPerTon, 0);
  assert.throws(() => normParams({ fuelUsdPerTon: -1 }), /fuelUsdPerTon/);
  assert.throws(() => normParams({ fuelUsdPerTon: 'bad' }), /fuelUsdPerTon/);
});
