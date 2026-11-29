'use strict';
// Validation tests (konfigurasi model dibaca dari PostgreSQL; jalankan seed lebih dulu): node scripts/testLayered.js
const assert = require('assert');
const { bidirectionalAStar, referenceAStar } = require('../services/layered/gridRouter');
const { RoutePool } = require('../services/layered/workerPool');
const { LruCache, canonicalKey } = require('../services/layered/infra');
const { mulberry32 } = require('../services/layered/geo');
const { solvePartition } = require('../services/layered/optimizer');
const { accessOptions } = require('../services/layered/siteModel');
const siteData = require('../services/layered/siteData');
const { getConfigSnapshot, validateConfig } = require('../services/layered/configStore');
const { evaluateRC } = require('../services/layered/terminalModel');

function randomGrid(w, h, density, seed) {
  const rnd = mulberry32(seed);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < mask.length; i++) mask[i] = rnd() > density ? 1 : 0;
  return { width: w, height: h, mask, dxNm: 1, dyNm: 1.1, latStart: 0, latStep: -0.01, lonStart: 100, lonStep: 0.01 };
}

(async () => {
  const base = (await getConfigSnapshot()).config;
  // 1. Route validity: bidirectional A* cost == reference A* cost
  let compared = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const g = randomGrid(120, 90, 0.28, seed);
    const rnd = mulberry32(seed * 7);
    const pick = () => { for (;;) { const i = Math.floor(rnd() * g.mask.length); if (g.mask[i]) return i; } };
    const s = pick(), t = pick();
    const a = bidirectionalAStar(g, s, t), b = referenceAStar(g, s, t);
    if (!Number.isFinite(b.cost)) { assert.ok(!Number.isFinite(a.cost), `seed ${seed}: reference unreachable but bidir found a path`); continue; }
    assert.ok(Math.abs(a.cost - b.cost) < 1e-6, `seed ${seed}: bidir ${a.cost} vs ref ${b.cost}`);
    assert.strictEqual(a.path[0], s); assert.strictEqual(a.path[a.path.length - 1], t);
    compared++;
  }
  console.log(`PASS route validity (${compared} reachable pairs equal to reference)`);

  // 2. Worker pool bounded + same result as in-process
  const pool = new RoutePool({ size: 2, maxQueue: 4 });
  const g = randomGrid(200, 150, 0.2, 99);
  const idx = []; for (let i = 0; idx.length < 10; i += 137) if (g.mask[i]) idx.push(i);
  const jobs = [];
  let rejected = 0;
  for (let i = 0; i + 1 < idx.length; i++) jobs.push(pool.run(g, idx[i], idx[i + 1]).catch((e) => { rejected++; return null; }));
  const res = await Promise.all(jobs);
  res.forEach((r, i) => { if (r) assert.ok(Math.abs(r.cost - bidirectionalAStar(g, idx[i], idx[i + 1]).cost) < 1e-6); });
  assert.ok(pool.report().spawned <= 2, 'pool exceeded size');
  console.log(`PASS worker pool (spawned<=2, rejected=${rejected}, peakQueue=${pool.report().peakQueue})`);
  await pool.close();

  // 3. Cache: canonical key, single-flight, warm == cold
  assert.strictEqual(canonicalKey({ a: 1.0000001, b: [1, 2] }), canonicalKey({ b: [1, 2], a: 1.0000004 }));
  const c = new LruCache('t', 10);
  let calls = 0;
  const compute = async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return { v: 42 }; };
  const [x, y] = await Promise.all([c.getOrCompute('k', compute), c.getOrCompute('k', compute)]);
  const z = await c.getOrCompute('k', compute);
  assert.strictEqual(calls, 1); assert.deepStrictEqual(x, y); assert.deepStrictEqual(x, z);
  assert.strictEqual(c.stats.joined, 1); assert.strictEqual(c.stats.hit, 1);
  console.log('PASS cache (single-flight, hit/miss, warm==cold)');

  // 3b. Legacy router KDTree: optimized k-NN returns exactly the reference result (indices and distances)
  {
    const { KDTree, KDTreeReference } = require('../services/spatialRouteService');
    const r = mulberry32(11);
    const pts = Array.from({ length: 4000 }, () => [Math.round((-8 + r() * 4) * 400) / 400, Math.round((117 + r() * 4) * 400) / 400]); // lattice → many exact ties
    const fast = new KDTree(pts), ref = new KDTreeReference(pts);
    let cmp = 0;
    for (let q = 0; q < 300; q++) {
      const pt = [-8 + r() * 4, 117 + r() * 4];
      for (const [k, ub] of [[16, 0.12], [1, Infinity], [500, Infinity], [3, 0.03]]) {
        const a = fast.query(pt, k, ub), b = ref.query(pt, k, ub);
        assert.deepStrictEqual(a[1].map((i) => pts[i].join()), b[1].map((i) => pts[i].join()), `kd idx k=${k} ub=${ub}`);
        assert.deepStrictEqual(a[0].map((d) => +d.toFixed(9)), b[0].map((d) => +d.toFixed(9)));
        cmp++;
      }
    }
    console.log(`PASS legacy KDTree == reference (${cmp} queries)`);
  }

  // 4. Optimizer partition equals brute force on a small instance
  const n = 5, rnd = mulberry32(5);
  const costs = new Map();
  for (let m = 1; m < 1 << n; m++) costs.set(m, { cost: 10 + rnd() * 50 + (m & (m - 1) ? 5 : 0), label: m });
  const best = solvePartition(n, (m) => costs.get(m));
  let brute = Infinity;
  const rec = (rem, acc) => { if (!rem) { brute = Math.min(brute, acc); return; } const low = rem & -rem; for (let s = rem; s; s = (s - 1) & rem) if (s & low) rec(rem ^ s, acc + costs.get(s).cost); };
  rec((1 << n) - 1, 0);
  assert.ok(Math.abs(best.cost - brute) < 1e-9);
  console.log('PASS optimizer partition == brute force');

  // 5. Configuration snapshots stay isolated across concurrent runs
  const changed = structuredClone(base);
  changed.ASSUMPTIONS.fuelUsdPerTon = 1234;
  const snapshots = await Promise.all([
    siteData.withConfig(changed, 2, async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { fuel: siteData.ASSUMPTIONS.fuelUsdPerTon, version: siteData.DATA_VERSION };
    }),
    siteData.withConfig(base, 1, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return { fuel: siteData.ASSUMPTIONS.fuelUsdPerTon, version: siteData.DATA_VERSION };
    }),
  ]);
  assert.deepStrictEqual(snapshots, [
    { fuel: 1234, version: 'supplychain-db-v2' },
    { fuel: base.ASSUMPTIONS.fuelUsdPerTon, version: 'supplychain-db-v1' },
  ]);
  console.log('PASS database configuration snapshots isolated by async context');

  // 6. Database configuration has a complete, typed shape
  assert.doesNotThrow(() => validateConfig(base));
  const invalidConfig = structuredClone(base);
  delete invalidConfig.ASSUMPTIONS.finance;
  assert.throws(() => validateConfig(invalidConfig), /finance/);
  console.log('PASS database configuration validation');

  // 7. Dredging OPEX applies to dredging works; marine OPEX is charged once for the jetty.
  const costConfig = structuredClone(base);
  costConfig.ASSUMPTIONS.jetty.marineOpexAnchor = { opexUsdYr: 3.07e6, capexUsd: 28.513128e6, exponent: 0.6 };
  const access = await siteData.withConfig(costConfig, 3, async () => accessOptions({
    site: { level: 'MS2', profile: [[0, 300], [10, 300]] }, dReq: 8, vesselCapacityM3: 20000,
  }));
  const level = costConfig.SITE_LEVELS.find((x) => x.id === 'MS2');
  const band = costConfig.ASSUMPTIONS.jetty.lngcCostBands.find((x) => 20000 >= x.minCapacityM3 && 20000 < x.maxCapacityM3);
  const marineOpex = 3.07e6 * (band.capexUsd / 28.513128e6) ** 0.6 * level.opexX;
  const dredgeOnlyOpex = access.options.dredging.dredgingWorksCapex * costConfig.ASSUMPTIONS.dredging.opexFrac * level.opexX;
  assert.ok(Math.abs(access.options.dredging.opex - marineOpex - dredgeOnlyOpex) < 1e-6);
  console.log('PASS dredging and marine OPEX are not double-counted');

  // 8. FSRU owned and chartered alternatives satisfy terminal constraints and never combine vessel CAPEX with charter TC.
  const fsruConfig = structuredClone(base);
  fsruConfig.FSRU_ASSETS = [{
    id: 'test-fsru', name: 'Test FSRU', storageM3: 200000, sendoutMmscfd: 100,
    capexUsd: 100e6, capexBasisYear: 2022, totalOpexUsdDay: 10000, tcBaseUsdDay: 20000,
    draftM: null,
  }];
  const fsruArgs = {
    rc: fsruConfig.RC_DEFS.find((item) => item.receiver === 'FSRU'),
    site: { level: 'MS1', shoreDistM: 300, profile: [[0, 300], [10, 300]] },
    vessel: { capacityM3: 174000, draft: 9 }, dailyM3: 300, demandMmscfd: 10,
    analysisYear: 2022, inflationRate: 0.03,
  };
  const fsruResult = await siteData.withConfig(fsruConfig, 4, async () => evaluateRC(fsruArgs));
  assert.strictEqual(fsruResult.feasible, true);
  assert.strictEqual(fsruResult.storageM3, 200000, 'FSRU storage must use the receiving asset capacity');
  assert.strictEqual(fsruResult.fsruCostMode, 'charter', 'lower-cost charter alternative should be selected');
  assert.strictEqual(fsruResult.fsruCostAlternatives.length, 2);
  const own = fsruResult.fsruCostAlternatives.find((item) => item.mode === 'own');
  const charter = fsruResult.fsruCostAlternatives.find((item) => item.mode === 'charter');
  assert.strictEqual(own.vesselCapexUsd, 100e6);
  assert.strictEqual(own.vesselOpexUsdYr, 3.65e6);
  assert.strictEqual(charter.vesselCapexUsd, 0);
  assert.strictEqual(charter.vesselOpexUsdYr, 7.3e6);
  const selectedVesselCost = fsruResult.items.find((item) => item.fsruCostMode);
  assert.strictEqual(selectedVesselCost.capex, 0, 'charter must not include FSRU vessel CAPEX');
  assert.strictEqual(selectedVesselCost.opex, 7.3e6, 'charter must use annual TC without also adding owned OPEX');
  const infeasibleFsru = await siteData.withConfig(fsruConfig, 4, async () => evaluateRC({ ...fsruArgs, demandMmscfd: 101 }));
  assert.strictEqual(infeasibleFsru.feasible, false, 'FSRU sendout limit must be enforced');
  const undersizedFsruConfig = structuredClone(fsruConfig);
  undersizedFsruConfig.FSRU_ASSETS[0].storageM3 = 150000;
  const undersizedFsru = await siteData.withConfig(undersizedFsruConfig, 4, async () => evaluateRC(fsruArgs));
  assert.strictEqual(undersizedFsru.feasible, false, 'FSRU must be able to receive one loaded LNGC cargo');
  console.log('PASS FSRU own/charter alternatives, storage/sendout constraints, and no double-counting');

  // 9. RC-2 (FSU) tanpa trestle: biaya FSU milik sendiri + jetty + regas/pump tabel; kandidat FSU difilter storage.
  const fsuConfig = structuredClone(base);
  fsuConfig.FSU_CANDIDATES = [{ name: 'Test FSU', storageM3: 20000, capexUsd: 50e6, opexUsdYr: 3e6, scheduleGate: 'PASS' }];
  const fsuArgs = { rc: fsuConfig.RC_DEFS.find((r) => r.receiver === 'FSU'), site: { level: 'MS1', shoreDistM: 300, profile: [[0, 300], [10, 300]] }, vessel: { capacityM3: 5000, draft: 6 }, dailyM3: 100, demandMmscfd: 3, analysisYear: 2030, inflationRate: 0.1 };
  const fsuRes = await siteData.withConfig(fsuConfig, 5, async () => evaluateRC(fsuArgs));
  assert.strictEqual(fsuRes.feasible, true);
  assert.ok(!fsuRes.items.some((i) => /trestle|tank/i.test(i.name)), 'RC-2 tidak memakai trestle/LNG tank');
  const fsuItem = fsuRes.items.find((i) => i.name === 'FSU vessel (owned)');
  assert.strictEqual(fsuItem.capex, 50e6); assert.strictEqual(fsuItem.opex, 3e6);
  assert.ok(fsuRes.items.some((i) => i.name === 'Regasification + pump' && i.source === 'RegasPumpCapex'));
  const fsuTooBig = await siteData.withConfig(fsuConfig, 5, async () => evaluateRC({ ...fsuArgs, vessel: { capacityM3: 30000, draft: 8 }, dailyM3: 5000 }));
  assert.strictEqual(fsuTooBig.feasible, false, 'storage FSU harus mencukupi');
  const incompleteFsu = structuredClone(fsuConfig);
  incompleteFsu.FSU_CANDIDATES[0].opexUsdYr = null;
  assert.strictEqual((await siteData.withConfig(incompleteFsu, 5, async () => evaluateRC(fsuArgs))).feasible, false, 'OPEX FSU tidak boleh diasumsikan nol');
  incompleteFsu.FSU_CANDIDATES[0].opexUsdYr = 3e6;
  incompleteFsu.FSU_CANDIDATES[0].scheduleGate = null;
  assert.strictEqual((await siteData.withConfig(incompleteFsu, 5, async () => evaluateRC(fsuArgs))).feasible, false, 'gate FSU harus PASS');
  console.log('PASS RC-2 FSU (tanpa trestle, CAPEX/OPEX FSU, regas dari RegasPumpCapex, filter storage)');

  const refCurves = require('../services/layered/refCurves');
  const ref = await refCurves.load(true);
  assert.strictEqual(ref.oru.length, 13);
  assert.strictEqual(ref.orf.length, 13);
  assert.strictEqual(ref.conv.length, 21);
  const oruPick = refCurves.pickIdr(ref.oru, 5);
  assert.strictEqual(oruPick.cap, 6.84, 'cheapest ORU option with capacity >= demand');
  assert.ok(oruPick.cap >= 5);
  const big = refCurves.pickIdr(ref.oru, 54.72);
  assert.ok(big.extrapolated && Math.abs(big.idr / ref.oru[12].idr - 2 ** 0.6) < 1e-9, 'beyond range uses 0.6 power rule');
  const usd = refCurves.oruOrfCapexUsd(ref, 5, { idrPerUsd: 16000, analysisYear: 2025 });
  assert.ok(Math.abs(usd.totalUsd - 93253838026.09 / 16000) < 1, 'ORU already includes ORF metering (no double count)');
  assert.ok(Math.abs(usd.orfMeteringUsd - 22692013013.94 / 16000) < 1);
  assert.strictEqual(usd.orfExtrapolated, false);
  const orfBeyond = refCurves.oruOrfCapexUsd(ref, ref.orf[ref.orf.length - 1].cap * 2, { idrPerUsd: 16000, analysisYear: 2025 });
  assert.strictEqual(orfBeyond.orfExtrapolated, true);
  assert.ok(Math.abs(orfBeyond.orfMeteringUsd / (ref.orf[ref.orf.length - 1].idr / 16000) - 2 ** 0.6) < 1e-9);
  const later = refCurves.oruOrfCapexUsd(ref, 5, { idrPerUsd: 16000, analysisYear: 2027, inflation: 0.03 });
  assert.ok(Math.abs(later.totalUsd / usd.totalUsd - 1.03 ** 2) < 1e-9);
  const { buildContext } = require('../services/layered/data');
  const context = await siteData.withConfig(base, 5, () => buildContext({ analysisYear: 2025 }));
  assert.ok(context.stops.length > 0, 'test requires at least one demand location');
  for (const stop of context.stops) {
    assert.strictEqual(context.orfCapexByStop[stop.id], context.orfDetailByStop[stop.id].orfMeteringUsd, 'RC must receive ORF only, not the combined ORU');
  }
  const firstStop = context.stops[0];
  const rc1 = base.RC_DEFS.find((r) => r.id === 'RC-1');
  const rc1Result = await siteData.withConfig(base, 5, () => evaluateRC({
    rc: rc1, site: fsuArgs.site, vessel: fsuArgs.vessel, dailyM3: 100, demandMmscfd: 3,
    orfCapexUsd: context.orfCapexByStop[firstStop.id], orfDetail: context.orfDetailByStop[firstStop.id],
  }));
  assert.strictEqual(rc1Result.items.find((item) => item.name === 'ORF').capex, context.orfDetailByStop[firstStop.id].orfMeteringUsd);
  assert.strictEqual(rc1Result.items.find((item) => item.name === 'ORF').source, 'CapexCurvePoint ORF primary');
  assert.ok(rc1Result.items.some((item) => item.name === 'Regasification + pump'));
  const conv1 = refCurves.fsruConversionCapexUsd(ref, 26600, { vessels: 1, idrPerUsd: 16000 });
  assert.strictEqual(conv1.column, 'poly2Idr');
  assert.ok(Math.abs(conv1.capexUsd - 2067477951799.89 / 16000) < 1);
  assert.strictEqual(refCurves.fsruConversionCapexUsd(ref, 26600, { idrPerUsd: 16000 }).column, 'linearIdr');
  console.log('PASS ORU/ORF/FSRU-conversion reference data from Prisma (capacity-feasible pick, 0.6 extrapolation, inflation)');
  process.exit(0);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
