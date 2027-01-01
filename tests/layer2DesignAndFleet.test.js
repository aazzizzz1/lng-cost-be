'use strict';
// Serah-terima rancangan Layer 1, neraca volume port call, titik pesan ulang, dan hub-spoke fisik. Tanpa database.
// Jalankan: node --test tests/layer2DesignAndFleet.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { designOf, candidateName, designName, vesselsOf } = require('../services/layered/l1Design');
const { hubBufferPlan, bufferParcelsOf } = require('../services/layered/hubBuffer');
const { simulateHorizon, transferredWithinHorizon } = require('../services/layered/tom/horizonSimulator');
const { needsDispatch, fleetWeatherRates } = require('../services/layered/tom/fleetOps');

const leg = (origin, dest, dist = 100) => ({ origin, dest, dist, waypoints: [[0, 0], [0, 1]] });
const calm = { sample: () => ({ wave: 0.3, windKt: 4, waveDirDeg: 90, windDirDeg: 90, currentMs: 0.1, precipMm: 0, source: 'uji' }) };
const ship = (name, capacityM3) => ({ name, capacityM3, speedKnot: 14, transferRateM3H: 1000, borPctDay: 0.15, loa: 120, lpp: 112 });
const site = (name, lon, demandM3Day, tankCapM3) => ({ name, lat: -8, lon, demandM3Day, tankCapM3, heelM3: tankCapM3 * 0.05, initialM3: tankCapM3 * 0.98, siteLevel: 'MS1', rc: 'RC1' });
const run = (over) => simulateHorizon({ horizonDays: 180, startDate: '2028-01-01', params: { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 0 }, serviceLevelTarget: 0.8,
  terminal: { name: 'T', lat: -2, lon: 118, siteLevel: 'MS1' }, fleetSize: 1, weather: calm, recordTrack: false, ...over });

test('rancangan milk-run: urutan singgah dan tangki per lokasi diambil dari baris Layer 1', () => {
  const d = designOf({ routeLegs: [leg('T', 'B'), leg('B', 'A'), leg('A', 'T')], storage_per_location: { A: 1000, B: 2500.4 } }, 'milk-run', 'T');
  assert.deepEqual(d.order, ['B', 'A']);
  assert.deepEqual(d.storageM3ByLoc, { A: 1000, B: 2500 });
  assert.ok(!JSON.stringify(d).includes('waypoints'), 'geometri rute tidak ikut respons JSON');
  assert.ok(d.legs['A|B'].waypoints.length === 2);
});

test('rancangan hub-spoke: mother, feeder, dan satelit terpisah; kandidat dinamai menurut mother', () => {
  const row = { 'M_Nama Kapal': 'Besar', 'Skenario Hub': 'H', selected_storage: 9000, 'F1_Nama Kapal': 'Kecil', F1_routeLegs: [leg('H', 'S2'), leg('S2', 'S1'), leg('S1', 'H')] };
  const d = designOf(row, 'hub-spoke', 'T');
  assert.deepEqual(d.hub, { location: 'H', mother: 'Besar', storageM3: 9000, feeders: [{ vessel: 'Kecil', spokes: ['S2', 'S1'] }] });
  assert.equal(candidateName(d, 'x'), 'Besar');
  assert.match(designName(d, 'x'), /^Besar \| hub .+ \| feeder .+/); // benchmark: satu kapal induk boleh punya beberapa rancangan
  assert.deepEqual(vesselsOf(d), ['Besar', 'Kecil']);
});

test('volume port call: ramp-up ikut dihitung, volume setelah akhir horizon tidak', () => {
  const pc = { arrivalH: 0, transferredRawM3: 1000, milestones: [{ code: 'CARGO_TRANSFER', startH: 5, endH: 9, volumeM3: 600 }] }; // 400 m³ ramp-up
  assert.equal(transferredWithinHorizon(pc, 100), 1000);
  assert.equal(transferredWithinHorizon(pc, 7), 700);
  assert.equal(transferredWithinHorizon(pc, 4), 0);
});

test('titik pesan ulang: berangkat bila stok habis sebelum kargo berikutnya tiba', () => {
  const s = (inv) => [{ name: 'A', inv, heelM3: 50, demandM3h: 10 }];
  assert.equal(needsDispatch(s(1050), { A: 80 }, 100), false); // stok 100 jam > 80 + 12
  assert.equal(needsDispatch(s(950), { A: 80 }, 100), true);   // stok 90 jam < 92
});

test('tangki kecil tetap terlayani penuh di laut tenang (tidak ada volume yang hilang per kunjungan)', async () => {
  const r = await run({ vessel: ship('K', 7500), topology: 'milk-run', stops: [site('Kecil', 118, 60, 600), site('Besar', 119, 500, 5000)] });
  assert.ok(r.serviceLevel > 0.97, `service level ${r.serviceLevel}`);
  assert.ok(Math.abs(r.energyBalanceM3.siteResidual) <= 1 && Math.abs(r.energyBalanceM3.vesselResidual) <= 1);
});

test('hub-spoke fisik: massa kekal, armada = mother + feeder, satelit dilayani feeder rancangan', async () => {
  const r = await run({ vessel: ship('Besar', 12000), topology: 'hub-spoke', stops: [site('H', 118, 300, 12000), site('S1', 119, 200, 3000), site('S2', 120, 150, 2500)],
    hub: { location: 'H', storageM3: 12000, feeders: [{ vessel: ship('Kecil', 5000), spokes: ['S1', 'S2'] }] } });
  assert.equal(r.hubSpokeModeled, true);
  assert.equal(r.fleetSize, 2);
  assert.ok(Math.abs(r.energyBalanceM3.systemResidual) <= 2, `residual ${r.energyBalanceM3.systemResidual}`);
  assert.equal(r.sites.find((s) => s.name === 'S1').servedBy, 'Kecil');
  assert.ok(r.serviceLevel > 0.95, `service level ${r.serviceLevel}`);
});

test('cadangan tangki hub: satu muatan feeder, dibatasi tangki satelit, modul 500 m³, dan berbiaya', () => {
  const tankCost = (m3) => ({ targetCapexUSD: m3 * 1000, targetAnnualOpexUSD: m3 * 30 });
  const base = { parcels: 1, l1HubM3: 18000, hubTankM3: 18000, feeders: [{ vessel: { capacityM3: 7500 }, spokes: ['A', 'B'] }], tankByLoc: { A: 2000, B: 3200 }, params: { filling_pct: 0.98, unpumpable_pct: 0.05, Penyaluran: 20 }, annualDemandMmbtu: 1e6, tankCost };
  const p = hubBufferPlan(base);
  assert.equal(p.parcelM3, 4836); // ruang kerja satelit 5.200 × 0,93 < kapasitas feeder
  assert.equal(p.addedM3, 5500);
  assert.equal(p.storageM3, 23500);
  assert.equal(p.usdMmbtu, 0.44); // (5,5 jt / 20 + 165 rb) / 1 jt
  assert.equal(hubBufferPlan({ ...base, hubTankM3: 30000 }).addedM3, 0, 'terminal terapung yang sudah cukup besar tidak ditambah');
  assert.equal(hubBufferPlan({ ...base, parcels: 0 }), null);
  assert.deepEqual([undefined, '', 0, 2, 9].map(bufferParcelsOf), [1, 1, 0, 2, 3]);
});

test('metrik cuaca dinormalkan terhadap jumlah kapal', () => {
  const w = fleetWeatherRates({ agg: { vwrm: { shelterH: 100, sailedNm: 0 } }, budget: { sailingH: 900, vwrmStopH: 100 }, fleetH: 2000, units: 2 });
  assert.equal(w.shelterHPerShip, 50);
  assert.equal(w.shelterPctSea, 10);
});
