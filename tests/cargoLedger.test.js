'use strict';
// Deret "Muatan LNGC (m³)" per 3 jam: hanya merekam, neracanya tertutup, dan BOG cuaca terpisah. Tanpa database.
// Jalankan: node --test tests/cargoLedger.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { simulateHorizon } = require('../services/layered/tom/horizonSimulator');
const { recordSail, buildCargoSeries } = require('../services/layered/tom/cargoLedger');

const wx = (wave, windKt) => ({ wave, windKt, waveDirDeg: 90, windDirDeg: 90, currentMs: 0.1, precipMm: 0, source: 'uji' });
const calm = { sample: () => wx(0.3, 4) };
const rough = { sample: (t) => { const s = Math.max(0, Math.sin(t / 60)) ** 4; return wx(0.4 + 3.2 * s, 6 + 26 * s); } };
const ship = (name, capacityM3) => ({ name, capacityM3, speedKnot: 14, transferRateM3H: 1000, borPctDay: 0.15, loa: 120, lpp: 112 });
const site = (name, lon, demandM3Day, tankCapM3) => ({ name, lat: -8, lon, demandM3Day, tankCapM3, heelM3: tankCapM3 * 0.05, initialM3: tankCapM3 * 0.5, siteLevel: 'MS1', rc: 'RC1' });
const run = (over) => simulateHorizon({ horizonDays: 90, startDate: '2028-01-01', params: { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 0 }, serviceLevelTarget: 0.8,
  terminal: { name: 'T', lat: -2, lon: 118, siteLevel: 'MS1' }, fleetSize: 1, recordTrack: true, ...over });
const milk = { vessel: ship('K', 7500), topology: 'milk-run', stops: [site('A', 118, 300, 5000), site('B', 119, 400, 6000)] };
const hub = { vessel: ship('Besar', 12000), topology: 'hub-spoke', stops: [site('H', 118, 300, 12000), site('S1', 119, 200, 3000), site('S2', 120, 150, 2500)],
  hub: { location: 'H', storageM3: 12000, feeders: [{ vessel: ship('Kecil', 5000), spokes: ['S1', 'S2'] }] } };

for (const [name, cfg] of [['milk-run cuaca tenang', { ...milk, weather: calm }], ['milk-run cuaca buruk', { ...milk, weather: rough }], ['hub-spoke', { ...hub, weather: rough }]]) {
  test(`neraca muatan tertutup: ${name}`, async () => {
    const { cargo, horizon } = await run(cfg);
    for (const u of cargo.units) {
      const t = u.totals;
      assert.equal(u.level.length, Math.ceil(horizon.hours / 3));
      assert.equal(u.state.length, u.level.length);
      assert.ok(t.loadedM3 > 0 && t.bogM3 > 0, `${u.unit} harus berlayar bermuatan`);
      assert.ok(Math.abs(t.loadedM3 - t.unloadedM3 - t.bogM3 - t.endM3) <= 2, `${u.unit}: muat − bongkar − BOG = sisa`);
      assert.ok(u.level.every((m3) => m3 >= 0 && m3 <= u.capacityM3), `${u.unit}: isi di dalam kapasitas`);
      assert.ok(Math.max(...u.bog) <= (u.capacityM3 * u.borPctDay) / 100 / 8 + 0.01, `${u.unit}: susut 3 jam tidak melebihi laju BOR`);
    }
  });
}

test('hub-spoke: mother dan feeder punya deret sendiri', async () => {
  const { cargo } = await run({ ...hub, weather: calm });
  assert.deepEqual(cargo.units.map((u) => u.kind), ['mother', 'feeder']);
});

test('merekam muatan tidak mengubah hasil simulasi', async () => {
  const a = await run({ ...milk, weather: rough });
  const b = await run({ ...milk, weather: rough, recordTrack: false });
  assert.equal(b.cargo, null);
  assert.deepEqual(a.energyBalanceM3, b.energyBalanceM3);
  assert.deepEqual(a.sites.map((s) => s.serviceLevel), b.sites.map((s) => s.serviceLevel));
});

test('BOG cuaca = tambahan terhadap waktu nominal; shelter menandai slotnya', () => {
  const v = { name: 'K', cap: 8000, borDay: 0.0015, loadM3: 7840, heelOnboard: 400 }; // 0,5 m³/jam
  // nominal 10 jam, nyata 16 jam karena shelter 6 jam → 8 m³, 3 m³ di antaranya karena cuaca
  recordSail(v, { startH: 0, endH: 16, endRawH: 16, nominalH: 10, nm: 140, stats: {}, track: [{ tH: 0, mode: 'NORMAL', hs: 1 }, { tH: 12, mode: 'SHELTER', heldH: 6, hs: 3.2 }] }, 7840, 7832);
  const u = buildCargoSeries([v], 24).units[0];
  assert.equal(u.totals.bogM3, 8);
  assert.equal(u.totals.bogWeatherM3, 3);
  assert.equal(u.state.slice(0, 5), 'NNSSN');
  assert.deepEqual(u.bog.slice(0, 6), [1.5, 1.5, 1.5, 1.5, 1.5, 0.5]);
});
