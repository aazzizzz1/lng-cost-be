'use strict';
// Uji Layer 2: aturan VWRM ≠ TOM, TOM per ukuran kapal, horizon penuh, service level target, dan stress test cuaca buruk.
const test = require('node:test');
const assert = require('node:assert');
const { simulateLeg } = require('../services/layered/tom/vwrmEngine');
const { simulatePortCall } = require('../services/layered/tom/tomPortCallSimulator');
const { resolveProfile, effectiveHsLimitTom2 } = require('../services/layered/tom/tomProfile');
const { simulateHorizon } = require('../services/layered/tom/horizonSimulator');
const { createWeatherProvider, buildStressStorms } = require('../services/layered/tom/weatherProvider');
const { buildComparison } = require('../services/layered/tom/layerComparison');

const SMALL = { name: 'Small LNGC 7.5k', capacityM3: 7500, speedKnot: 13, rentPerDayUSD: 20000, transferRateM3H: 1000, borPctDay: 0.2 };
const LARGE = { name: 'Large LNGC 150k', capacityM3: 150000, speedKnot: 18, rentPerDayUSD: 70000, transferRateM3H: 10000, borPctDay: 0.1 };
const BADAK = [0.106, 117.48], JERANJANG = [-8.65, 116.07], MAUMERE = [-8.62, 122.21];
const calm = () => ({ wave: 0.6, windKt: 10 });

test('VWRM: badai di tengah rute memicu REROUTE lalu SHELTER, lalu kapal lanjut (bukan aturan TOM)', () => {
  const leg = { from: 'Badak', to: 'Jeranjang', nm: 560, waypoints: [BADAK, [-4.3, 116.9], JERANJANG] };
  const wx = createWeatherProvider({ startDate: '2028-03-01', seed: 't', storms: [{ name: 'S1', center: [-4.3, 116.9], radiusKm: 220, peakHs: 6, peakWindKt: 48, startH: 10, durationH: 30 }] });
  const r = simulateLeg({ vessel: SMALL, leg, startH: 0, weather: wx.sample });
  const modes = r.events.map((e) => e.mode);
  console.log('  VWRM events:', r.events.map((e) => `${e.tH}h ${e.mode} Hs${e.hs}`).join(' | '));
  assert.ok(modes.includes('REROUTE'), 'harus reroute'); assert.ok(modes.includes('SHELTER'), 'harus shelter');
  assert.ok(r.stats.shelterH >= 6); assert.ok(r.weatherExtraH > 10);
  const calmLeg = simulateLeg({ vessel: SMALL, leg, startH: 0, weather: calm });
  assert.strictEqual(calmLeg.stats.shelters, 0);
});

test('VWRM per ukuran: badai Hs 4.5 m → kapal kecil shelter, kapal besar hanya restricted', () => {
  const leg = { from: 'A', to: 'B', nm: 300, waypoints: [BADAK, [-2.6, 117.0]] };
  const storm = () => ({ wave: 4.5, windKt: 30 });
  const s = simulateLeg({ vessel: SMALL, leg, startH: 0, weather: storm, options: { allowReroute: false } });
  const l = simulateLeg({ vessel: LARGE, leg, startH: 0, weather: storm, options: { allowReroute: false } });
  assert.ok(s.stats.shelters > 0 || s.stats.delayDepartureH > 0, 'kecil shelter/delay');
  assert.strictEqual(l.stats.shelters, 0); assert.ok(l.stats.restrictedH > 0, 'besar restricted');
});

test('TOM per ukuran: kelas LNGC → profil berbeda, TOM-2 batas Hs efektif berbeda per ukuran', () => {
  assert.strictEqual(resolveProfile(SMALL, { rc: 'RC-3' }).profileId, 'SBS_S');
  assert.strictEqual(resolveProfile(LARGE, { rc: 'RC-3', pair: { restricted_departure_envelope: false } }).profileId, 'SBS_L');
  const hsS = effectiveHsLimitTom2(SMALL, 'SBS_S', { windMs: 8, currentMs: 0.3 });
  const hsL = effectiveHsLimitTom2(LARGE, 'SBS_L', { windMs: 8, currentMs: 0.3 });
  console.log(`  TOM-2 Hs efektif: kecil ${hsS} m, besar ${hsL} m`);
  assert.ok(hsL > hsS);
});

test('TOM port call: badai saat transfer → STOP_CARGO, tunggu, RESTART/disconnect, lalu selesai', () => {
  const prof = resolveProfile(SMALL, { rc: 'RC-3' }); // SBS-S
  const weather = (tH) => (tH >= 30 && tH < 42 ? { hs: 3.0, windKt: 30 } : { hs: 0.8, windKt: 10 });
  const pc = simulatePortCall({ vessel: SMALL, profile: prof, arrivalH: 0, volumeM3: 6500, qEffM3h: 200, weather, site: { level: 'MS4' } });
  const ds = pc.events.map((e) => e.decision);
  console.log('  TOM decisions:', [...new Set(ds)].join(' → '));
  assert.ok(ds.includes('STOP_CARGO') || ds.includes('PLANNED_EARLY_STOP'));
  assert.ok(ds.includes('RESTART') || ds.includes('DISCONNECT_WAIT_ALONGSIDE'));
  assert.ok(!pc.aborted); assert.ok(Math.abs(pc.transferredM3 - 6500) < 1); assert.ok(pc.weatherDelayH > 5);
});

test('TOM port call: cuaca buruk saat tiba → WAIT (tidak berthing), bukan STOP', () => {
  const prof = resolveProfile(SMALL, { rc: 'RC-1' });
  const weather = (tH) => (tH < 20 ? { hs: 2.0, windKt: 15 } : { hs: 0.6, windKt: 10 });
  const pc = simulatePortCall({ vessel: SMALL, profile: prof, arrivalH: 0, volumeM3: 5000, qEffM3h: 800, weather, site: { level: 'MS3' } });
  assert.strictEqual(pc.events[0].decision, 'WAIT'); assert.ok(pc.stats.waitBerthH >= 15); assert.strictEqual(pc.stats.stops, 0);
});

async function scenario(horizonDays, storms = [], target = 0.9, vessel = SMALL) {
  const wx = createWeatherProvider({ startDate: '2028-01-01', seed: 'demo', storms });
  return simulateHorizon({
    startDate: '2028-01-01', horizonDays, vessel, fleetSize: 1, topology: 'milk-run',
    terminal: { name: 'Badak NGL', lat: BADAK[0], lon: BADAK[1], siteLevel: 'MS2' },
    stops: [
      { name: 'Jeranjang', lat: JERANJANG[0], lon: JERANJANG[1], demandM3Day: 1.2 * 41.6, tankCapM3: 1.2 * 41.6 * 16, heelM3: 30, initialM3: 1.2 * 41.6 * 12, siteLevel: 'MS3', rc: 'RC-1' },
      { name: 'Maumere', lat: MAUMERE[0], lon: MAUMERE[1], demandM3Day: 2.3 * 41.6, tankCapM3: 2.3 * 41.6 * 16, heelM3: 50, initialM3: 2.3 * 41.6 * 12, siteLevel: 'MS4', rc: 'RC-3' },
    ],
    legs: {}, params: { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 10 }, serviceLevelTarget: target, weather: wx,
  });
}

test('Horizon: simulasi mengikuti time horizon pengguna (90 vs 365 hari), bukan satu siklus', async () => {
  const a = await scenario(90), b = await scenario(365);
  const end = (s) => Math.max(...s.playback.vessels[0].segments.map((x) => x.endH));
  console.log(`  90 hari: trips ${a.trips}, SL ${a.serviceLevel}; 365 hari: trips ${b.trips}, SL ${b.serviceLevel}, avail ${b.vesselAvailability}`);
  assert.ok(end(a) >= 90 * 24 - 24 * 8 && end(a) <= 90 * 24 + 24 * 25);
  assert.ok(end(b) >= 365 * 24 - 24 * 8);
  assert.ok(b.trips > a.trips * 3);
  assert.strictEqual(b.sites[0].daily.length, 365);
});

test('Service level target: input pengguna menentukan lolos/gagal', async () => {
  const s = await scenario(180);
  const lo = await scenario(180, [], Math.max(0.5, s.serviceLevel - 0.01));
  const hi = await scenario(180, [], Math.min(1, s.serviceLevel + 0.0001));
  assert.strictEqual(lo.pass, true);
  if (s.serviceLevel < 1) assert.strictEqual(hi.pass, false);
});

test('STRESS: cuaca buruk → shelter/reroute (VWRM) + wait/stop (TOM) + availability & service level turun + komparasi L1→L2', async () => {
  const nominal = await scenario(365);
  const legs = [{ nm: 560, fromPos: BADAK, toPos: JERANJANG, waypoints: [BADAK, [-4.3, 116.9], JERANJANG] }, { nm: 330, fromPos: JERANJANG, toPos: MAUMERE }];
  const storms = buildStressStorms({ legs, sites: [{ name: 'Jeranjang', lat: JERANJANG[0], lon: JERANJANG[1] }, { name: 'Maumere', lat: MAUMERE[0], lon: MAUMERE[1] }], horizonH: 365 * 24 });
  // badai panjang (stress berat) di lokasi Maumere untuk memaksa stockout
  storms.push({ name: 'Cuaca buruk panjang Maumere', center: MAUMERE, radiusKm: 80, peakHs: 3.5, peakWindKt: 36, startH: 24 * 150, durationH: 24 * 12 });
  const stress = await scenario(365, storms);
  const fmt = (s) => `downtime ${s.weatherDowntimeH}h SL ${s.serviceLevel} fill ${s.fillRate} avail ${s.vesselAvailability} | VWRM shelter ${s.vwrm.shelters}×/${s.vwrm.shelterH}h reroute ${s.vwrm.reroutes}× | TOM waitBerth ${s.tom.waitBerthH}h stops ${s.tom.stops} restarts ${s.tom.restarts} aborts ${s.tom.aborted}`;
  console.log('  NOMINAL:', fmt(nominal));
  console.log('  STRESS :', fmt(stress));
  stress.keyEvents.filter((e) => e.layer !== 'FLEET').slice(0, 8).forEach((e) => console.log(`    [${e.layer}] t=${(e.tH / 24).toFixed(1)}d ${e.site}: ${e.summary}`));
  assert.ok(stress.vwrm.shelters + stress.vwrm.reroutes > nominal.vwrm.shelters + nominal.vwrm.reroutes);
  assert.ok(stress.weatherDowntimeH > nominal.weatherDowntimeH, 'downtime cuaca (TOM + VWRM) naik');
  assert.ok(stress.vesselAvailability < nominal.vesselAvailability);
  assert.ok(stress.serviceLevel <= nominal.serviceLevel);
  const cmp = buildComparison([
    { vessel: SMALL.name, l1: { rank: 1, costUsdMmbtu: 3.2, sc: 'SC0', topology: 'milk-run', primary: true }, sim: stress },
  ], 0.995);
  console.log('  Komparasi:', cmp[0].transition); cmp[0].failures.forEach((f) => console.log(`    ${f.code} [${f.severity}] ${f.why}\n      → ${f.how}`));
  assert.ok(cmp[0].failures.length > 0);
});
