'use strict';
// Rute 3 jam Layer 2 di SpatialRouteCache, satuan demand, dan demand 3 jam. Database tiruan di memori.
// Jalankan: node --test tests/layer2RoutesAndDemand.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const WRS = require('../services/layered/weatherRouteStore');
const { demandBbtudOf, ghvBtuScfFor } = require('../services/layered/demandUnits');
const { resolveHorizon, demandRateAt, evaluatePass, siteServiceLevel } = require('../services/layered/tom/horizonSimulator');
const core = require('../utils/tankSimulationCore');
const { normalizeLayer2Options } = require('../services/layered/tom/layer2Operability');
const { simulateInventory } = require('../services/layered/layer2');
const { resolveHubContract } = require('../services/layered/tom/hubSpokeSimulator');
const { rankLayer2, diagnose } = require('../services/layered/tom/layerComparison');

function fakePrisma() {
  const db = new Map();
  return { db, spatialRouteCache: {
    upsert: async ({ where, create }) => { db.set(where.routeKey, JSON.parse(JSON.stringify(create))); },
    findUnique: async ({ where }) => db.get(where.routeKey) || null,
    findMany: async ({ where }) => [...db.values()].filter((r) => r.engineUsed === where.engineUsed && r.vesselName === where.vesselName && r.routeKey.startsWith(where.routeKey.startsWith)),
    deleteMany: async ({ where }) => {
      let count = 0;
      for (const [k, r] of [...db]) if (r.engineUsed === where.engineUsed && where.OR.some((o) => k.startsWith(o.routeKey.startsWith))) { db.delete(k); count++; }
      return { count };
    },
  } };
}

const playback = { routes: {}, vessels: [{ id: 1, segments: [
  { type: 'PORT' },
  { type: 'SAIL', from: 'A', to: 'B', startH: 1, endH: 9, nm: 80, nominalNm: 78, weatherRerouted: true, sailedWaypoints: [[0, 1], [1, 1], [0, 2]],
    track: [{ tH: 1, lat: 0, lon: 1, sNm: 0, hs: 1.2, windKt: 10, speedKt: 12, zone: 'Z0', mode: 'NORMAL', src: 'copernicus-history' }, { tH: 3, lat: 0, lon: 1.5, mode: 'SHELTER', heldH: 3 }] },
  { type: 'SAIL', from: 'B', to: 'A', startH: 20, endH: 28, nm: 78, nominalNm: 78, track: [{ tH: 20, lat: 0, lon: 2 }] },
] }] };

test('pelayaran 3 jam disimpan per kapal × arah, lalu dipasang kembali utuh', async () => {
  const prisma = fakePrisma();
  assert.equal(await WRS.saveVoyages(prisma, { runId: 'sc1', vessel: 'Kapal 1', draft: 5, startDate: '2028-01-01', playback }), 2);
  assert.deepEqual([...prisma.db.keys()], ['L2|sc1|nominal|Kapal 1|A|B', 'L2|sc1|nominal|Kapal 1|B|A']);
  const light = WRS.withoutTracks(playback);
  assert.equal(light.vessels[0].segments[1].track, undefined);
  assert.deepEqual(await WRS.attachVoyages(prisma, { runId: 'sc1', vessel: 'Kapal 1', playback: light }), playback);
  assert.equal((await WRS.removeRuns(prisma, ['sc1'])).count, 2);
});

test('rute Layer 2 dikecualikan dari pembacaan Layer 1', () => {
  assert.deepEqual([...WRS.LAYER1_ONLY.engineUsed.notIn].sort(), [WRS.VOYAGE, WRS.DETOUR].sort());
});

test('demand MMSCFD dikonversi dengan GHV terminal, atau GHV isian pengguna', () => {
  const body = { terminal: 'Badak NGL Bontang', demand: { X: 10 }, params: {} };
  assert.equal(demandBbtudOf(body, 'X'), (10 * ghvBtuScfFor(body)) / 1000);
  assert.ok(ghvBtuScfFor(body) > 1100);
  assert.equal(demandBbtudOf({ ...body, params: { heating_value: 1050 } }, 'X'), 10.5);
});

test('horizon mengikuti aturan hari Layer 1', () => {
  assert.equal(resolveHorizon({ timeHorizon: { startDate: '2028-01-01', endDate: '2029-01-01' } }).days, 366);
  assert.equal(resolveHorizon({ params: { analysis_year: 2028 } }).days, 366);
  assert.equal(resolveHorizon({ params: { analysis_year: 2027 } }).days, 365);
});

test('deret demand 3 jam: indeks per lokasi memberi hasil sama dengan penguraian langsung', () => {
  const rows = [];
  for (let d = 1; d <= 9; d++) for (let h = 0; h < 24; h += 3) rows.push({ location: 'A', date: `2028-01-0${d}`, Jam: h, demand: 5 + h / 3 + d });
  const arg = { stop: { loc: 'A', demandMmscfd: 8 }, horizonDays: 9, startDate: '2028-01-01', hvBtuScf: 1100, mmbtuPerM3: 23.5 };
  const direct = core.buildStepTargetArrayForStop({ ...arg, expandedTimeSeries: rows });
  const indexed = core.buildStepTargetArrayForStop({ ...arg, preindexedTsMap: core.preindexTimeSeriesByLocation(rows, arg) });
  assert.ok(direct.usedTimeSeries);
  assert.deepEqual(indexed.targets, direct.targets);
  assert.equal(demandRateAt(99, null, 4, direct.targets), direct.targets[1] / 3);
});

test('peringkat Layer 2: lolos dulu menurut biaya aktual lalu gangguan, gagal menurut service level', () => {
  const row = (vessel, rank, status, cost, disruptionScore, serviceLevel) => ({ vessel, l1: { rank }, l2: { status, costUsdMmbtuActual: cost, disruptionScore, serviceLevel } });
  const rows = [
    row('A', 1, 'GAGAL L2', 9, 0, 0.7), row('B', 2, 'LOLOS L2', 11, 5, 1), row('C', 3, 'LOLOS L2', 11, 2, 1),
    row('D', 4, 'LOLOS L2', 12, 0, 1), row('E', 5, 'GAGAL L2', 8, 0, 0.6),
  ];
  assert.deepEqual(rankLayer2(rows).map((r) => r.vessel), ['C', 'B', 'D', 'A', 'E']);
  assert.deepEqual(rows.map((r) => r.l2.rank), [4, 2, 1, 3, 5]);
});

test('kelulusan per lokasi: lokasi kecil yang kekurangan tidak tertutup lokasi besar', () => {
  const A = { name: 'A', consumedM3: 9000, unmetM3: 0 }, B = { name: 'B', consumedM3: 500, unmetM3: 500 };
  assert.deepEqual([A, B].map(siteServiceLevel), [1, 0.5]);
  assert.equal(siteServiceLevel({ consumedM3: 0, unmetM3: 0 }), null); // tanpa demand = tidak tersedia, bukan 100%
  assert.deepEqual(evaluatePass({ serviceLevel: 0.5, target: 0.9 }), { pass: false, reasons: ['SERVICE_LEVEL_BELOW_TARGET'] });
  assert.deepEqual(evaluatePass({ serviceLevel: 0.9, target: 0.9 }), { pass: true, reasons: [] });
  assert.equal(evaluatePass({ serviceLevel: 1, target: 0.9, aborted: 1 }).pass, false);

  const site = (name, serviceLevel) => ({ name, serviceLevel, stockoutDays: 1, maxStockoutRunH: 24, demandM3Day: 10, profileId: 'SBS_S', compatibility: 'PASS' });
  const sim = (a, b) => ({
    horizon: { hours: 100 }, fleetSize: 1, serviceLevel: Math.min(a, b), kpi: { energyServiceLevel: 0.95 }, abortsByReason: {}, sites: [site('A', a), site('B', b)],
    vwrm: { shelterH: 0, contingencyH: 0, shelters: 0, reroutes: 0, delayDepartureH: 0 },
    tom: { waitBerthH: 0, waitConnectH: 0, departureWaitH: 0, stops: 0, aborted: 0, assumedDataPct: 0 },
  });
  const found = (s) => diagnose(s, { target: 0.9 }).filter((x) => x.layer === 'Inventori');
  const [f] = found(sim(1, 0.5));
  assert.equal(`${f.code}:${f.severity}`, 'L2-SERVICE-LEVEL:FAIL');
  assert.match(f.why, /1 dari 2 lokasi.*B 50\.0%/);
  assert.deepEqual(found(sim(0.95, 0.9)), []);
});

test('isi awal tangki Layer 2 mengikuti pilihan Layer 1', () => {
  const fill = (b) => normalizeLayer2Options(b).initialFillPct;
  assert.equal(fill({ initial_inventory_mode: 'startup', params: {} }), 0);
  assert.equal(fill({ initial_inventory_mode: 'steady_state', initial_tank_pct: 70, params: {} }), 0.7);
  assert.equal(fill({ params: { initial_inventory_mode: 'steady_state' } }), 0.5);
  assert.equal(fill({ params: { filling_pct: 0.98 } }), 0.98);
});

test('startup: hari sebelum kargo pertama bukan stockout, tetapi mengurangi service level', () => {
  const r = simulateInventory({ stop: { id: 1, name: 'X' }, tank: 1000, dailyM3: 10, cargoM3: 100, intervalDays: 10, delaysDays: [], rng: () => 0, bor: 0, horizonDays: 100, initialPct: 0 });
  assert.equal(r.commissioningUnmetM3, 100);
  assert.equal(r.unmetM3 + r.commissioningUnmetM3 + r.dailySeries.reduce((s, d) => s + d.suppliedM3, 0), 1000);
  assert.ok(r.serviceLevel < 1);
});

test('hub-spoke: isi awal hub mengikuti lokasi hub, kecuali ditetapkan di kontrak hub', () => {
  const stops = (frac) => [{ name: 'Hub', tankCapM3: 1000, initialM3: 1000 * frac }, { name: 'S', tankCapM3: 100, initialM3: 100 * frac }];
  const init = (frac, hub) => resolveHubContract({ stops: stops(frac), hub, vessel: { name: 'X', capacityM3: 6000 }, params: { filling_pct: 0.98 } }).initialFrac;
  assert.equal(init(0), 0);
  assert.equal(init(0.5), 0.5);
  assert.equal(init(0, { initialFrac: 0.7 }), 0.7);
});
