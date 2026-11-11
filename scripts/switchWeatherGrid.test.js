'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { expectedFrames } = require('./switchWeatherGrid');

function monthFile(root, kind, month, frames, revision) {
  const start = new Date(`${month}-01T00:00:00Z`);
  const data = Array.from({ length: frames }, (_, index) =>
    new Date(start.getTime() + index * 3 * 3600000).toISOString());
  const end = data[data.length - 1];
  const meta = {
    schema: 'weather-grid-3h-v1', cadence_hours: 3, wave_scale: 0.01, wind_scale: 0.1,
    cells: 1, frames, start: data[0], end,
    ...(kind === 'forecast' ? { kind: 'forecast' } : { wind_boundary_revision: revision }),
  };
  fs.mkdirSync(path.join(root, kind), { recursive: true });
  fs.writeFileSync(path.join(root, kind, `${month}.json`), `{"_metadata":${JSON.stringify(meta)},"frames":[\n]}\n`);
}

test('reads contiguous complete monthly history and forecast metadata', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weather-grid-cutover-'));
  try {
    monthFile(root, 'history', '2020-01', 2, 1);
    monthFile(root, 'history', '2020-01', 2, 1);
    monthFile(root, 'forecast', '2020-02', 2, 1);
    assert.deepEqual(expectedFrames(root, 'history'), {
      count: 2, start: '2020-01-01T00:00:00.000Z', end: '2020-01-01T03:00:00.000Z',
    });
    assert.deepEqual(expectedFrames(root, 'forecast'), {
      count: 2, start: '2020-02-01T00:00:00.000Z', end: '2020-02-01T03:00:00.000Z',
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects discontinuous months and uncorrected wind history', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weather-grid-cutover-'));
  try {
    monthFile(root, 'history', '2020-01', 2, 1);
    monthFile(root, 'history', '2020-02', 2, 1);
    assert.throws(() => expectedFrames(root, 'history'), /discontinuous/);
    fs.rmSync(path.join(root, 'history', '2020-02.json'));
    monthFile(root, 'history', '2020-01', 2, undefined);
    assert.throws(() => expectedFrames(root, 'history'), /metadata/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
