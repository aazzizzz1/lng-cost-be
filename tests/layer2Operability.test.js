'use strict';
// Integrasi orkestrator Layer 2 dengan prisma tiruan (tanpa DB) — memastikan komparasi L1→L2 & playback horizon terbentuk.
const test = require('node:test');
const assert = require('node:assert');
const { runLayer2Operability } = require('../services/layered/tom/layer2Operability');

const prisma = {
  vessel: { findMany: async () => ([
    { name: 'Small LNGC', capacityM3: 7500, speedKnot: 13, transferRateM3H: 1000, borPctDay: 0.2, operatingParam: { mblKn: 450 } },
    { name: 'Mini LNGC', capacityM3: 2500, speedKnot: 11, transferRateM3H: 400, borPctDay: 0.25, operatingParam: null },
  ]) },
};
const l1 = {
  locations: [
    { name: 'Badak NGL', type: 'terminal', latitude: 0.106, longitude: 117.48 },
    { name: 'Jeranjang', type: 'plant', latitude: -8.65, longitude: 116.07 },
    { name: 'Maumere', type: 'plant', latitude: -8.62, longitude: 122.21 },
  ],
  infraPlan: [{ name: 'Jeranjang', level: 'MS3', rc: 'RC-1' }, { name: 'Maumere', level: 'MS4', rc: 'RC-3' }],
  criticalPoints: { cp2_site: { sites: [] } },
  shortlist: [
    { vessel: 'Small LNGC', bestCostUsdMmbtu: 3.1, sc: 'SC0', topology: 'milk-run', primary: true },
    { vessel: '3x Mini LNGC', bestCostUsdMmbtu: 3.6, sc: 'SC0', topology: 'milk-run' },
    { vessel: 'Ghost LNGC', bestCostUsdMmbtu: 4.0, sc: 'SC1', topology: 'milk-run' },
  ],
};
const base = { locations: ['Jeranjang', 'Maumere'], demand: { Jeranjang: 1.2, Maumere: 2.3 }, params: { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 10, gross_storage_pct: 1.1 },
  timeHorizon: { startDate: '2028-01-01', endDate: '2028-06-29' }, serviceLevelTarget: 92, layer2WeatherScenario: 'both' };

test('Orkestrator Layer 2: horizon dari input, target 92%, komparasi & playback', async () => {
  const out = await runLayer2Operability({ base, l1, engine: { passedVessels: ['Small LNGC', 'Mini LNGC'], vesselFilter: { dropped: [] } }, prisma, W: null, runKey: 't' });
  assert.strictEqual(out.horizon.days, 180); // aturan Layer 1 (D01): tanpa +1
  assert.strictEqual(out.serviceLevelTarget, 0.92);
  assert.strictEqual(out.comparison.length, 3);
  for (const r of out.comparison) console.log(`  ${r.vessel}: ${r.transition} | SL ${r.l2.serviceLevel} | ${r.failures.map((f) => f.code).join(', ')}`);
  assert.strictEqual(out.comparison[2].l2.status, 'GAGAL L2');
  const withPb = out.results.filter((r) => r.sim?.playback);
  assert.strictEqual(withPb.length, 1);
  const segs = withPb[0].sim.playback.vessels[0].segments;
  assert.ok(Math.max(...segs.map((s) => s.endH)) > 170 * 24, 'playback mencakup seluruh horizon');
  assert.ok(out.results[0].stress, 'skenario stress ikut dihitung');
  console.log(`  payload ≈ ${(JSON.stringify(out).length / 1024).toFixed(0)} KB, terpilih: ${out.selectedVessel}`);
});

test('Kapal yang tidak muncul di re-run engine (tanpa alasan penolakan) = catatan, bukan GAGAL; yang ditolak engine = GAGAL', async () => {
  const out = await runLayer2Operability({ base: { ...base, layer2WeatherScenario: 'nominal' }, l1,
    engine: { scenario: 'SC0', method: 'milk-run', passedVessels: ['Small LNGC'], vesselFilter: { dropped: [{ vessel: 'Ghost LNGC', reason: 'draft melebihi kedalaman berth' }] } }, prisma, W: null, runKey: 't2' });
  const mini = out.comparison.find((r) => r.vessel === 'Mini LNGC');
  assert.strictEqual(mini.l2.engineStatus, 'NOT_LISTED');
  assert.ok(mini.failures.some((f) => f.code === 'L2-ENGINE-NOT-LISTED' && f.severity === 'WARN'));
  assert.ok(!mini.failures.some((f) => f.code === 'L2-ENGINE-WEATHER'));
  assert.ok(mini.l2.mainReason);
  const small = out.comparison.find((r) => r.vessel === 'Small LNGC');
  assert.strictEqual(small.l2.engineStatus, 'PASSED');
});
