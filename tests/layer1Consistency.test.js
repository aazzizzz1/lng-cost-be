'use strict';
// Layer 2 tidak melanggar asumsi Layer 1: isi tangki ≤ filling_pct, tidak diambil di bawah unpumpable_pct (heel),
// jumlah kapal mengikuti hasil L1 ("Nx Nama"), maintenance_days dipakai per horizon seperti engine L1.
const test = require('node:test');
const assert = require('node:assert');
const { runLayer2Operability } = require('../services/layered/tom/layer2Operability');

const prisma = { vessel: { findMany: async () => ([{ name: 'Mini LNGC', capacityM3: 2500, speedKnot: 11, transferRateM3H: 400, borPctDay: 0.25, lpp: 80 }]) } };
const l1 = {
  locations: [{ name: 'Badak NGL', type: 'terminal', latitude: 0.106, longitude: 117.48 }, { name: 'Jeranjang', type: 'plant', latitude: -8.65, longitude: 116.07 }],
  infraPlan: [{ name: 'Jeranjang', level: 'MS3', rc: 'RC-1' }], criticalPoints: { cp2_site: { sites: [] } },
  shortlist: [{ vessel: 'Mini LNGC', bestCostUsdMmbtu: 3.6, sc: 'SC0', topology: 'milk-run', primary: true }],
  l2Candidates: [{ vessel: 'Mini LNGC', bestCostUsdMmbtu: 3.6, sc: 'SC0', topology: 'milk-run', primary: true, fleetCount: 3 }],
};
const params = { filling_pct: 0.9, unpumpable_pct: 0.1, maintenance_days: 10, gross_storage_pct: 1.1 };
const base = { locations: ['Jeranjang'], demand: { Jeranjang: 1.2 }, params, timeHorizon: { startDate: '2028-01-01', endDate: '2028-04-01' }, serviceLevelTarget: 90, layer2WeatherScenario: 'nominal' };

test('Inventori horizon mengikuti filling_pct & unpumpable_pct L1; armada = 3 kapal dari hasil L1', async () => {
  const out = await runLayer2Operability({ base, l1, engine: { passedVessels: ['Mini LNGC'] }, prisma, W: null, runKey: 'c' });
  const sim = out.results[0].sim;
  assert.strictEqual(sim.fleetSize, 3);
  const site = sim.sites[0];
  const tank = site.tankCapM3;
  for (const d of sim.playback.daily[0].series) {
    const max = d.endM3;
    if (Number.isFinite(max)) assert.ok(max <= tank * 0.9 + 1, `isi ${max} > 90% tangki ${tank}`);
    const min = d.minM3;
    if (Number.isFinite(min)) assert.ok(min >= tank * 0.1 - 1, `isi ${min} < heel 10%`);
  }
  assert.ok(sim.vesselAvailability <= 1);
});
