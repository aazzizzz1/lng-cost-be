'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../services/layered/siteData');
const { tomFor } = require('../services/layered/layer2');

const config = {
  SITE_LEVELS: [{ id: 'MS1', E: 1 }],
  OPERATIONS: { shelterFactors: { 1: 1 } },
  TOM_LIMITS: {
    N: { ukcFactor: 1, Hs: 2, windKt: 30 },
    M: { Hs: 2, windKt: 30, currentKt: 2 },
    T: { Hs: 2, windKt: 30 },
    stormMeanDays: 0.5,
  },
};
const stop = { id: 1, name: 'Test terminal', latitude: 0, longitude: 0 };
const vessel = { name: 'Test vessel', capacityM3: 24000, draft: 4 };
const site = { level: 'MS1', tideM: 0, currentKt: 0 };
const fc = (wave, wind) => ({ T: wave.length, timestamps: wave.map((_, i) => i * 3 * 3600000), zones: [{ region: 'test', lat: 0, lon: 0 }], wave, wind });
const compute = (forecast) => S.withConfig(config, 1, () => tomFor(stop, vessel, site, forecast, 6));

test('TOM computes synchronous availability from complete data without clipping', () => {
  const result = compute(fc([1, 3], [10, 10]));
  assert.equal(result.opAll, 0.5);
  assert.equal(result.waitDaysPerCall, 0.5);
});

test('TOM rejects missing and incomplete weather rather than assuming 100% operability', () => {
  for (const forecast of [null, fc([], []), fc([NaN], [10]), fc([1, 1], [10, NaN])]) {
    assert.throws(() => compute(forecast), (error) => error.statusCode === 422 && /cuaca/.test(error.message));
  }
});

test('TOM rejects zero usable weather frames rather than inventing 5% availability', () => {
  assert.throws(() => compute(fc([4], [40])), (error) => error.statusCode === 422 && /Tidak ada frame/.test(error.message));
});

test('TOM rejects missing whole intervals and incomplete requested coverage', () => {
  const gap = fc([1, 1], [10, 10]);
  gap.timestamps[1] = 6 * 3600000;
  assert.throws(() => compute(gap), (error) => error.statusCode === 422 && /rentang waktu/.test(error.message));
  const incomplete = fc([1, 1], [10, 10]);
  incomplete.start = new Date(0).toISOString();
  incomplete.end = new Date(6 * 3600000).toISOString();
  assert.throws(() => compute(incomplete), (error) => error.statusCode === 422 && /rentang waktu/.test(error.message));
});
