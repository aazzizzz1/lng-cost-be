'use strict';
// Layer 2: tabel Sea Passage & jendela cuaca mengikuti time horizon run. Tanpa database.
// Jalankan: node --test tests/layer2SeaPassage.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveWeatherWindow, describeHorizonWeather, applyHorizonCorridor } = require('../services/layered/layer2SeaPassage');
const { loadCopernicusSeries } = require('../services/layered/tom/copernicusSeries');

const SLOT = 3 * 3600e3;
const horizon = { startDate: '2028-01-01', endDate: '2028-01-10', days: 10 };
const t0 = Date.UTC(2028, 0, 1);

// Satu sel; Hs 1,00 m kecuali slot 5 (2,50 m) dan slot 100 (9,00 m, di luar horizon 80 slot)
const prisma = {
  weatherGridFrame: { groupBy: async () => [{ kind: 'forecast', _min: { timestamp: new Date('2026-06-21') }, _max: { timestamp: new Date('2040-05-22') }, _count: { _all: 1 } }] },
  $queryRawUnsafe: async () => Array.from({ length: 200 }, (_, s) => ({
    timestamp: new Date(t0 + s * SLOT), kind: 'forecast', hc: false, hp: false, w0: s === 5 ? 250 : s === 100 ? 900 : 100, s0: s === 7 ? 120 : 50,
  })),
};
const gridSvc = { ensureGrid: async () => ({ lat: [-4], lon: [118] }), nearestSeaCell: () => 0 };
const loadSeries = () => loadCopernicusSeries({ prisma, gridSvc, points: [[-4, 118]], startDate: horizon.startDate, hours: 31 * 24 });

test('peakAt mengambil puncak di dalam horizon beserta waktunya', async () => {
  const pk = (await loadSeries()).peakAt(-4, 118, 240);
  assert.equal(pk.wave, 2.5);
  assert.equal(new Date(pk.waveAtMs).toISOString(), '2028-01-01T15:00:00.000Z');
  assert.equal(new Date(pk.windAtMs).toISOString(), '2028-01-01T21:00:00.000Z');
});

test('forecast lebih dari 60 hari ditandai klimatologi', async () => {
  const d = describeHorizonWeather(await loadSeries(), horizon);
  assert.equal(d.longRangeForecast, true);
  assert.ok(d.note);
});

test('koridor memakai tanggal horizon dan tidak mengubah view asli', async () => {
  const waypoints = [[-2, 118, -13], [-3, 118, -500], [-4, 118, -800], [-5, 118, -500], [-6, 118, -13]];
  const row = { 'Draft (m)': 4.2, 'Speed (knot)': 12, routeLegs: [{ origin: 'A', dest: 'B', waypoints, weatherCorridor: [{ worstWaveMonth: '2016-03' }] }] };
  const view = { topResult: row, tables: { ranking: [row] }, results: [row],
    report: { seaPassage: [{ origin: 'A', destination: 'B', weatherCorridor: [{ worstWaveMonth: '2016-03' }] }] } };
  const out = applyHorizonCorridor({ view, series: await loadSeries(), horizon });
  const sp = out.report.seaPassage[0];
  assert.equal(sp.weatherBasis, 'HORIZON_3H');
  for (const seg of [...sp.weatherCorridor, ...out.tables.ranking[0].routeLegs[0].weatherCorridor]) {
    assert.equal(seg.worstWaveMonth, '2028-01-01 15:00 UTC');
    assert.equal(seg.maxHs, 2.5, 'Hs asli periode run, tanpa pembatasan alur 1 m');
    assert.equal(seg.siteKey, null, 'kelas site hanya dari histori');
  }
  assert.equal(view.report.seaPassage[0].weatherCorridor[0].worstWaveMonth, '2016-03');
  assert.equal(view.topResult.routeLegs[0].weatherCorridor[0].worstWaveMonth, '2016-03');
});

test('jendela cuaca: awal horizon, analog bila frame tidak ada, null bila tidak lengkap', async () => {
  const history = { from: '2007-01-11T03:00:00.000Z', to: '2026-06-20T21:00:00.000Z' };
  const svc = { listAvailability: async () => ({ history }) };
  const db = (ok) => ({ weatherGridFrame: { count: async ({ where }) => (ok(where.timestamp.gte.getUTCFullYear()) ? 241 : 0) } });
  const run = (ok) => resolveWeatherWindow({ prisma: db(ok), gridSvc: svc, horizon });
  const actual = await run((y) => y === 2028);
  assert.deepEqual([actual.timestamp, actual.forecastEnd, actual.analog], ['2028-01-01T00:00:00.000Z', '2028-01-31T00:00:00.000Z', false]);
  const analog = await run((y) => y === 2025);
  assert.deepEqual([analog.timestamp, analog.analog], ['2025-01-01T00:00:00.000Z', true]);
  assert.equal(await run(() => false), null);
});
