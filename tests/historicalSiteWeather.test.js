'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { historicalSiteWeather } = require('../services/layered/historicalSiteWeather');
const levels = [{ id: 'MS6', Hs: 6, W: 50 }];

test('uses separate maxima with an explicit metres-per-second to knots conversion', () => {
  const result = historicalSiteWeather({
    wave: { maximum: { value: 3.25, unit: 'm', timestamp: '2020-01-01' } },
    wind: { maximum: { value: 10, unit: 'm/s', timestamp: '2021-01-01' } },
  }, levels, 'Test');
  assert.equal(result.hs, 3.25);
  assert.ok(Math.abs(result.windKt - 19.4384449244) < 1e-9);
});

test('rejects missing, invalid or wrongly labelled maxima', () => {
  const valid = { wave: { maximum: { value: 1, unit: 'm' } }, wind: { maximum: { value: 10, unit: 'm/s' } } };
  for (const change of [{ wave: {} }, { wind: { maximum: { value: NaN, unit: 'm/s' } } }, { wave: { maximum: { value: -1, unit: 'm' } } }, { wind: { maximum: { value: 10, unit: 'kn' } } }]) {
    assert.throws(() => historicalSiteWeather({ ...valid, ...change }, levels, 'Test'));
  }
});

test('rejects observations beyond the MS6 reference rather than silently classifying them', () => {
  const history = { wave: { maximum: { value: 6, unit: 'm' } }, wind: { maximum: { value: 50 * 1852 / 3600, unit: 'm/s' } } };
  assert.doesNotThrow(() => historicalSiteWeather(history, levels, 'Test'));
  assert.throws(() => historicalSiteWeather({ ...history, wave: { maximum: { value: 6.01, unit: 'm' } } }, levels, 'Test'), /melampaui referensi MS6/);
  assert.throws(() => historicalSiteWeather({ ...history, wind: { maximum: { value: 26, unit: 'm/s' } } }, levels, 'Test'), /melampaui referensi MS6/);
  assert.throws(() => historicalSiteWeather(history, [], 'Test'), /MS6 tidak tersedia/);
});
