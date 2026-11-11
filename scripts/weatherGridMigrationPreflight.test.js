'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assessSpace, checkMetadata } = require('./weatherGridMigrationPreflight');

const meta = {
  schema: 'weather-grid-3h-v1', cells: 2, cadence_hours: 3, wave_scale: 0.01, wind_scale: 0.1,
  wind_boundary_revision: 1, frames: 2, start: '2020-01-31T18:00:00Z', end: '2020-01-31T21:00:00Z',
};

test('requires a continuous, corrected and correctly scaled history', () => {
  const end = checkMetadata(meta, 'history', '2020-01', 2, null);
  assert.equal(end, Date.parse(meta.end));
  assert.throws(() => checkMetadata({ ...meta, wind_boundary_revision: undefined }, 'history', '2020-01', 2, null), /Invalid/);
  assert.throws(() => checkMetadata(meta, 'history', '2020-01', 2, end), /discontinuous/);
  assert.throws(() => checkMetadata({ ...meta, wave_scale: 1 }, 'history', '2020-01', 2, null), /Invalid/);
});

test('checks forecast metadata and reserves disk beyond packed frame data', () => {
  const start = '2020-02-01T00:00:00Z';
  const forecast = { ...meta, kind: 'forecast', start, end: start, frames: 1 };
  assert.equal(checkMetadata(forecast, 'forecast', '2020-02', 2, Date.parse(meta.end)), Date.parse(start));
  assert.throws(() => checkMetadata({ ...forecast, kind: 'history' }, 'forecast', '2020-02', 2, Date.parse(meta.end)), /Invalid/);
  const required = assessSpace(0, 100, 100);
  assert.equal(required.packedBytes, 40000);
  assert.equal(assessSpace(required.reserveBytes + 39999, 100, 100).sufficient, false);
  assert.equal(assessSpace(required.reserveBytes + 40000, 100, 100).sufficient, true);
});
