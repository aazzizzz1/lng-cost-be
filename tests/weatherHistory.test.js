'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { historicalExtremes } = require('../services/layered/weatherHistory');

const pack = (values) => {
  const buffer = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => buffer.writeInt16LE(value, i * 2));
  return buffer;
};

function fakeDb(frames, cells = [{ idx: 0, latitude: -8, longitude: 120 }, { idx: 1, latitude: -8.1, longitude: 120 }]) {
  const tx = {
    location: { findUnique: async () => ({ id: 1, name: 'Test', latitude: -8, longitude: 120 }) },
    weatherGridCell: { findMany: async () => cells },
    weatherGridFrame: { findMany: async ({ where, take }) => frames.filter((f) =>
      f.kind === where.kind && f.timestamp >= where.timestamp.gte && f.timestamp <= where.timestamp.lte &&
      (!where.timestamp.gt || f.timestamp > where.timestamp.gt)).slice(0, take) },
  };
  return { $transaction: async (cb) => cb(tx) };
}

test('separate historical maxima retain time and grid, exclude forecast and missing values', async () => {
  const frames = [
    { timestamp: new Date('2020-01-01T00:00:00Z'), kind: 'history', wave: pack([120, 400]), wind: pack([100, -32768]) },
    { timestamp: new Date('2021-01-01T00:00:00Z'), kind: 'history', wave: pack([300, -32768]), wind: pack([250, 150]) },
    { timestamp: new Date('2022-01-01T00:00:00Z'), kind: 'forecast', wave: pack([900, 900]), wind: pack([900, 900]) },
  ];
  const r = await historicalExtremes({ locationId: 1, radiusKm: 20 }, { db: fakeDb(frames), now: new Date('2022-01-01T00:00:00Z') });
  assert.equal(r.wave.maximum.value, 4);
  assert.equal(r.wave.maximum.cell.idx, 1);
  assert.equal(r.wave.maximum.timestamp, '2020-01-01T00:00:00.000Z');
  assert.equal(r.wind.maximum.value, 25);
  assert.equal(r.wind.maximum.cell.idx, 0);
  assert.equal(r.wind.maximum.timestamp, '2021-01-01T00:00:00.000Z');
  assert.equal(r.availablePeriod.frames, 2);
  assert.equal(r.wave.validSamples, 3);
  assert.equal(r.wind.validSamples, 3);
  assert.equal(r.complete, false);
  const narrow = await historicalExtremes({ locationId: 1, radiusKm: 1 }, { db: fakeDb(frames), now: new Date('2022-01-01T00:00:00Z') });
  assert.equal(narrow.gridCellCount, 1);
  assert.equal(narrow.wave.maximum.value, 3);
});

test('rejects invalid radius, absent cells and corrupt frame instead of fabricating data', async () => {
  const db = fakeDb([]);
  await assert.rejects(historicalExtremes({ locationId: 1, radiusKm: 0 }, { db }), /radiusKm/);
  await assert.rejects(historicalExtremes({ locationId: 1, radiusKm: 101 }, { db }), /radiusKm/);
  await assert.rejects(historicalExtremes({ locationId: 1, radiusKm: 2 }, { db: fakeDb([], []) }), /Tidak ada pusat grid/);
  const frames = [{ timestamp: new Date('2020-01-01T00:00:00Z'), kind: 'history', wave: pack([100]), wind: pack([100]) }];
  await assert.rejects(historicalExtremes({ locationId: 1, radiusKm: 20 }, { db: fakeDb(frames), now: new Date('2022-01-01T00:00:00Z') }), /tidak mencakup indeks grid/);
  await assert.rejects(historicalExtremes({ locationId: 1, radiusKm: 1 }, { db: fakeDb([]) }), /Data historis/);
});

test('scans all batches and excludes frames outside the 20-year window', async () => {
  const start = Date.parse('2020-01-01T00:00:00Z');
  const frames = Array.from({ length: 130 }, (_, i) => ({
    timestamp: new Date(start + i * 3 * 60 * 60 * 1000), kind: 'history',
    wave: pack([i]), wind: pack([i]),
  }));
  frames.unshift({ timestamp: new Date('1999-01-01T00:00:00Z'), kind: 'history', wave: pack([1000]), wind: pack([1000]) });
  const result = await historicalExtremes({ locationId: 1, radiusKm: 1 }, {
    db: fakeDb(frames), now: new Date('2022-01-01T00:00:00Z'),
  });
  assert.equal(result.availablePeriod.frames, 130);
  assert.equal(result.wave.maximum.value, 1.29);
  assert.equal(result.wind.maximum.value, 12.9);
  assert.equal(result.wave.maximum.timestamp, frames[130].timestamp.toISOString());
});

// ---------------------------------------------------------------------------------------------------------------
// Klasifikasi site otomatis: satu pindai untuk banyak lokasi, pelebaran radius, cache.
// ---------------------------------------------------------------------------------------------------------------
const { scanHistoricalExtremes, cachedHistoricalExtremes, clearHistoryCache } = require('../services/layered/weatherHistory');

function fakeMultiDb(frames, locations, cells) {
  let frameQueries = 0;
  const tx = {
    location: { findUnique: async ({ where }) => locations.find((l) => l.id === where.id) || null },
    weatherGridCell: { findMany: async () => cells },
    weatherGridFrame: { findMany: async ({ where, take }) => {
      frameQueries++;
      return frames.filter((f) => f.kind === where.kind && f.timestamp >= where.timestamp.gte && f.timestamp <= where.timestamp.lte &&
        (!where.timestamp.gt || f.timestamp > where.timestamp.gt)).slice(0, take);
    } },
  };
  return { db: { $transaction: async (cb) => cb(tx) }, frameQueries: () => frameQueries };
}

const GRID = [
  { idx: 0, latitude: -8.0, longitude: 120 },
  { idx: 1, latitude: -8.1, longitude: 120 },
  { idx: 2, latitude: -8.6, longitude: 120 },
  { idx: 3, latitude: -20, longitude: 120 },
];
const PLACES = [
  { id: 1, name: 'Dekat', latitude: -8.0, longitude: 120 },
  { id: 2, name: 'Agak jauh', latitude: -9.0, longitude: 120 },
  { id: 3, name: 'Tanpa grid', latitude: 40, longitude: 10 },
];
const HIST_FRAMES = [
  { timestamp: new Date('2020-01-01T00:00:00Z'), kind: 'history', wave: pack([150, 90, 250, 0]), wind: pack([100, 80, 300, 0]) },
  { timestamp: new Date('2021-01-01T00:00:00Z'), kind: 'history', wave: pack([200, 120, 100, 0]), wind: pack([150, 60, 120, 0]) },
];
const NOW = new Date('2022-01-01T00:00:00Z');

test('one frame pass serves several locations and keeps per-location maxima', async () => {
  const { db, frameQueries } = fakeMultiDb(HIST_FRAMES, PLACES, GRID);
  const out = await scanHistoricalExtremes([{ locationId: 1, radiusKm: 20 }, { locationId: 2, radiusKm: 100 }], { db, now: NOW });
  assert.equal(frameQueries(), 1, 'frames are read once for both targets');
  assert.equal(out[0].result.wave.maximum.value, 2);
  assert.equal(out[0].result.gridCellCount, 2);
  assert.equal(out[1].result.wave.maximum.value, 2.5, 'cell idx 2 (-8.6) is within 100 km of the second place');
  assert.equal(out[1].result.wind.maximum.value, 30);
});

test('a failing location does not fail the others', async () => {
  const { db } = fakeMultiDb(HIST_FRAMES, PLACES, GRID);
  const out = await scanHistoricalExtremes([{ locationId: 3, radiusKm: 25 }, { locationId: 1, radiusKm: 20 }, { locationId: 99, radiusKm: 20 }], { db, now: NOW });
  assert.equal(out[0].error.noGridCells, true);
  assert.equal(out[1].result.wave.maximum.value, 2);
  assert.match(out[2].error.message, /Lokasi atau koordinat/);
});

test('automatic history uses 25 km first, widens to 50/100 km when no grid centre is inside, and caches the result', async () => {
  clearHistoryCache();
  const fake = fakeMultiDb(HIST_FRAMES, PLACES, GRID);
  const first = await cachedHistoricalExtremes([1, 2, 3], { db: fake.db, now: NOW });
  assert.equal(first[0].radiusKm, 25);
  assert.equal(first[0].widened, false);
  assert.equal(first[1].radiusKm, 50, '"Agak jauh" has no cell within 25 km but idx 2 lies 44 km away');
  assert.equal(first[1].widened, true);
  assert.equal(first[1].history.wave.maximum.value, 2.5);
  assert.ok(first[2].error, 'a place with no grid centre even at 100 km reports an error (caller falls back to forecast P90)');
  const queriesAfterFirst = fake.frameQueries();
  const second = await cachedHistoricalExtremes([1, 2], { db: fake.db, now: NOW });
  assert.equal(second[0].history.wave.maximum.value, first[0].history.wave.maximum.value);
  assert.equal(fake.frameQueries(), queriesAfterFirst, 'cached within 12 hours: no new frame scan');
  await assert.rejects(cachedHistoricalExtremes([1], { radiusKm: 101, db: fake.db, now: NOW }), /Radius cuaca historis/);
  clearHistoryCache();
});
