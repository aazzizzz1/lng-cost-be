'use strict';
// Kerugian idle per kejadian, BOG saat kapal diam, kerugian blackout, dan service level yang tidak tersedia. Tanpa database.
// Jalankan: node --test tests/layer2Losses.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { simulateHorizon, siteServiceLevel, evaluatePass } = require('../services/layered/tom/horizonSimulator');
const { lossesOf, idlePricesOf, blackoutPriceOf, BLACKOUT_PRICE_USD_MMBTU } = require('../services/layered/tom/layer2Cost');
const { buildComparison, rankLayer2 } = require('../services/layered/tom/layerComparison');
const { causeText } = require('../services/layered/tom/idleLedger');
const { borPctDayOf } = require('../services/layered/tom/boilOff');
const { normalizeLayer2Options, validateLayer2Options } = require('../services/layered/tom/layer2Operability');

const MMBTU = 24;
const rough = { sample: (t) => { const s = Math.max(0, Math.sin(t / 60)) ** 4; return { wave: 0.4 + 3.2 * s, windKt: 6 + 26 * s, waveDirDeg: 90, windDirDeg: 90, currentMs: 0.1, precipMm: 0, source: 'uji' }; } };
const calm = { sample: () => ({ wave: 0.3, windKt: 5, waveDirDeg: 90, windDirDeg: 90, currentMs: 0.1, precipMm: 0, source: 'uji' }) };
const ship = (name, capacityM3, extra = {}) => ({ name, capacityM3, speedKnot: 14, transferRateM3H: 1000, borPctDay: 0.15, loa: 120, lpp: 112, berthTonPerDay: 8, engineType: 'DFDE', fuelType: 'LNG', ...extra });
const site = (name, lon, demandM3Day, tankCapM3) => ({ name, lat: -8, lon, demandM3Day, tankCapM3, heelM3: tankCapM3 * 0.05, initialM3: tankCapM3 * 0.5, siteLevel: 'MS1', rc: 'RC1' });
const run = ({ params, ...over }) => simulateHorizon({ horizonDays: 180, startDate: '2028-01-01', params: { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 10, ...params }, serviceLevelTarget: 0.8,
  terminal: { name: 'T', lat: -2, lon: 118, siteLevel: 'MS1' }, fleetSize: 1, weather: rough, ...over });
const milk = { vessel: ship('K', 7500), topology: 'milk-run', stops: [site('A', 118, 300, 5000), site('B', 119, 400, 6000)] };
const p2p = { ...milk, topology: 'point-to-point', fleetSize: 2 };
const hub = { vessel: ship('Besar', 12000), topology: 'hub-spoke', stops: [site('H', 118, 300, 12000), site('S1', 119, 200, 3000), site('S2', 120, 150, 2500)],
  hub: { location: 'H', storageM3: 12000, feeders: [{ vessel: ship('Kecil', 5000), spokes: ['S1', 'S2'] }] } };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

for (const [name, cfg] of [['milk-run', milk], ['point-to-point', p2p], ['hub-spoke', hub]]) {
  test(`waktu armada terbagi habis dan idle cuaca = downtime cuaca: ${name}`, async () => {
    const s = await run(cfg), i = s.idle;
    near(Object.values(i.pct).reduce((a, b) => a + b, 0), 100, 0.1, 'jumlah persen');
    near(i.pct.other, 0, 0.05, 'waktu tak terjelaskan');
    near(i.hours.weatherIdle, s.weatherDowntimeH, 1, 'idle cuaca');
    near(i.utilizationPct, i.pct.sailing + i.pct.berth, 0.05, 'utilisasi');
    assert.ok(i.events.every((e) => e.label && e.site && e.hours > 0 && e.endH <= s.horizon.hours), 'setiap kejadian punya nama, lokasi, dan lama');
    near(Object.values(i.bogM3).reduce((a, b) => a + b, 0), s.energyBalanceM3.bogVessel, 2, 'BOG terbagi habis');
  });
}

test('BOG saat menunggu: 14 hari dengan BOR 0,15%/hari = 2,1% kapasitas, dan 0 bila faktor pelabuhan 0', async () => {
  const on = await run(milk), off = await run({ ...milk, params: { port_bor_factor: 0 } });
  const e = on.idle.events.find((x) => x.code === 'WAIT_BERTH' && x.cargoM3 > 2000);
  near(e.bogM3, 7500 * 0.0015 * (e.hours / 24), 0.02, 'susut kejadian');
  assert.ok(on.kpi.bogVesselM3 > off.kpi.bogVesselM3);
  assert.equal(off.idle.events.reduce((a, x) => a + x.bogM3 * (['DELAY_DEPARTURE', 'SHELTER'].includes(x.code) ? 0 : 1), 0), 0);
});

test('biaya satu kejadian: LNG menguap + bahan bakar yang belum tertutup uap LNG', async () => {
  for (const [vessel, unitFuel] of [[ship('K', 7500), (need, bog, p) => Math.max(0, need - bog) * p.lngUsdPerTon], [ship('K', 7500, { engineType: 'Diesel', fuelType: 'MDO' }), (need, bog, p) => need * p.shipFuelUsdPerTon]]) {
    const s = await run({ ...milk, vessel });
    const prices = idlePricesOf({ params: { harga_bbm: 1198 }, terminalName: 'Badak NGL Bontang' });
    const l = lossesOf(s, { mmbtuPerM3: MMBTU, idlePrices: prices });
    const e = s.idle.events.find((x) => x.code === 'WAIT_BERTH');
    const bog = e.bogM3 * prices.lngTonPerM3;
    near(e.usd, bog * prices.lngUsdPerTon + unitFuel((8 * e.hours) / 24, bog, prices), 5, 'USD kejadian');
    near(s.idle.byEvent.reduce((a, k) => a + k.usd, 0), l.idle.weather.usd + l.idle.operational.usd, 10, 'jumlah per kejadian = total');
  }
});

test('konsumsi BBM sandar kosong dilaporkan, bukan dianggap nol', async () => {
  const s = await run({ ...milk, vessel: ship('K', 7500, { berthTonPerDay: null }) });
  assert.deepEqual(lossesOf(s, { mmbtuPerM3: MMBTU, idlePrices: idlePricesOf({ terminalName: 'Badak NGL Bontang' }) }).idle.fuelDataMissing, ['K']);
});

test('kerugian blackout = energi tak terlayani × harga proksi; terpisah dari biaya dan peringkat', async () => {
  const sim = await run(p2p);
  sim.losses = lossesOf(sim, { mmbtuPerM3: MMBTU, idlePrices: idlePricesOf({ terminalName: 'Badak NGL Bontang' }) });
  const b = sim.losses.blackout;
  assert.ok(b.unservedMmbtu > 0);
  for (const k of ['low', 'moderate', 'high']) near(b.usd[k], b.unservedMmbtu * BLACKOUT_PRICE_USD_MMBTU[k], 200, k);
  near(b.unservedMmbtu + b.startupUnservedMmbtu, sim.kpi.unservedEnergyM3 * MMBTU, 60, 'energi tak terlayani');
  const [row] = rankLayer2(buildComparison([{ vessel: 'K', l1: { rank: 1, costUsdMmbtu: 15, sc: 'x', topology: 'p2p' }, sim }], 0.8, {}, MMBTU));
  assert.ok(row.l2.costUsdMmbtuActual > row.l2.costUsdMmbtuIndicative, 'idle masuk biaya');
  assert.ok(row.l2.costWithBlackoutUsdMmbtu.moderate > row.l2.costUsdMmbtuActual, 'blackout hanya di kolom pembanding');
});

test('harga proksi: bawaan, isian sebagian, dan urutan', () => {
  assert.deepEqual(blackoutPriceOf(), { low: 31.52, moderate: 39.04, high: 52.64 });
  assert.deepEqual(blackoutPriceOf({ high: 60, low: '' }), { low: 31.52, moderate: 39.04, high: 60 });
  assert.match(validateLayer2Options(normalizeLayer2Options({ layer2BlackoutPriceUsdMmbtu: { low: 50 } })), /berurutan/);
});

test('service level tanpa demand = tidak tersedia (null), tidak lolos, bukan 100%', () => {
  assert.equal(siteServiceLevel({ consumedM3: 0, unmetM3: 0 }), null);
  assert.deepEqual(evaluatePass({ serviceLevel: null, target: 0.9 }), { pass: false, reasons: ['SERVICE_LEVEL_UNAVAILABLE'] });
});

test('penyebab ditulis dengan nama parameter dan satuan', () => assert.equal(causeText('WAIT: hs 0.61 vs 0.6; hs 0.61 vs 0.6'), 'ombak 0.61 m, batas 0.6 m'));

test('BOR: data kapal, lalu bog_pct, lalu 0,15%/hari untuk semua ukuran (urutan Layer 1)', async () => {
  for (const capacityM3 of [1000, 7500, 40000, 174000]) assert.equal(borPctDayOf({ capacityM3, borPctDay: null }), 0.15);
  assert.equal(borPctDayOf({ capacityM3: 7500, borPctDay: null }, 0.002), 0.2);
  assert.equal(borPctDayOf({ capacityM3: 7500, borPctDay: 0.1 }, 0.002), 0.1);
  const empty = await run({ ...milk, vessel: ship('K', 7500, { borPctDay: null }) }), filled = await run(milk);
  assert.equal(empty.kpi.bogVesselM3, filled.kpi.bogVesselM3);
});

test('BOG sepanjang siklus seperti Layer 1: kapasitas × BOR × (berlayar bermuatan + kosong + sandar)', async () => {
  const s = await run({ ...milk, weather: calm, params: { maintenance_days: 0 } }), h = s.idle.hours;
  const perHour = (7500 * 0.0015) / 24;
  near(s.idle.bogM3.sailing / (h.sailing * perHour), 1, 0.03, 'berlayar, termasuk kosong');
  near(s.idle.bogM3.berth / (h.berth * perHour), 1, 0.03, 'muat dan bongkar');
});

test('tangki kapal habis 0% = gagal, dengan kapal, waktu, dan kegiatannya', async () => {
  const ok = await run({ ...milk, weather: calm });
  assert.deepEqual(ok.tankEmpty, []);
  const s = await run({ ...milk, weather: calm, vessel: ship('K', 7500, { borPctDay: 20 }) });
  assert.ok(s.tankEmpty.length > 0 && !s.pass && s.passReasons.includes('VESSEL_TANK_EMPTY'));
  const e = s.tankEmpty[0];
  assert.ok(e.unit && e.label && e.site && e.tH > 0 && e.tH <= s.horizon.hours);
  const [row] = buildComparison([{ vessel: 'K', l1: { rank: 1, costUsdMmbtu: 15, sc: 'x', topology: 'milk-run' }, sim: s }], 0.8, {}, MMBTU);
  assert.equal(row.l2.mainReason.code, 'L2-VESSEL-TANK-EMPTY');
});
