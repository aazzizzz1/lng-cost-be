'use strict';
// PostgreSQL-backed integration test: node scripts/testReceivingReconciliation.js
const assert = require('node:assert/strict');
const prisma = require('../config/db');
const { layer1, callRun } = require('../services/supplychainLayers');

const body = {
  terminal: 'Badak NGL Bontang', locations: ['PLTMG Alor', 'MPP Jeranjang (Lombok Peaker)'],
  method: 'milk-run', numVessels: 1, base_year: 2022,
  demand: { 'PLTMG Alor': 2, 'MPP Jeranjang (Lombok Peaker)': 1.5 },
  params: { harga_bbm: 543, harga_lng: 350, scf_lng: 0.13, scf_mgo: 0.18, loading_hour: 12, maintenance_days: 10, unpumpable_pct: 0.05, bog_pct: 0.0015, filling_pct: 0.98, gross_storage_pct: 1.1, analysis_year: 2024, inflation_rate: 0.05, Penyaluran: 20, heating_value: 1050 },
};
const sections = ['II.1', 'II.2', 'II.3', 'II.4', 'II.5', 'II.6', 'II.7', 'II.8'];
const near = (a, b) => assert.ok(Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-7 * Math.max(1, Math.abs(b)), `${a} != ${b}`);
function equivalent(a, b) {
  if (typeof a === 'number' && typeof b === 'number') return near(a, b);
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    assert.deepEqual(Object.keys(a), Object.keys(b));
    for (const key of Object.keys(a)) equivalent(a[key], b[key]);
  } else assert.deepEqual(a, b);
}

async function main() {
  const codes = (await prisma.riskMatrix.findMany({ select: { riskCode: true } })).map((r) => r.riskCode);
  for (const topology of ['point-to-point', 'milk-run', 'hub-spoke']) {
    const request = { ...body, topologyMode: topology };
    const cold = await layer1(request);
    const warm = await layer1(request);
    equivalent(warm.criticalPoints.cp1_scenario.scenarios, cold.criticalPoints.cp1_scenario.scenarios);
    equivalent(warm.matrix, cold.matrix);
    for (const sc of ['SC0', 'SC1', 'SC2']) {
      const selected = cold.criticalPoints.cp1_scenario.scenarios.find((x) => x.sc === sc && x.topology === topology);
      assert.ok(selected?.top?.length, `${topology} ${sc}: ${selected?.error || 'no candidates'}`);
      const top = selected.top[0];
      const riskCodes = sc === 'SC1' ? ['R22'] : codes;
      const risk = sc === 'SC0' ? undefined : { selections: Object.fromEntries(sections.map((s) => [s, riskCodes])) };
      const base = { ...request, numVessels: 1, risk, screening: true };
      if (topology === 'point-to-point') {
        const parts = [];
        for (const location of body.locations) {
          const result = await callRun({ ...base, method: 'milk-run', locations: [location], demand: { [location]: body.demand[location] } });
          assert.equal(result.status, 200);
          parts.push(result.body.tables.milkRun[0]);
        }
        near(top.engineReceivingCapexUsd, parts.reduce((s, p) => s + p['Receiving CAPEX (USD)'], 0));
        near(top.engineReceivingOpexUsdYr, parts.reduce((s, p) => s + p['Receiving OPEX (USD/year)'], 0));
        near(top.engineOriginCapexUsd, parts.reduce((s, p) => s + p['Origin CAPEX (USD)'], 0));
        near(top.engineOriginOpexUsdYr, parts.reduce((s, p) => s + p['Origin OPEX (USD/year)'], 0));
      } else {
        const result = await callRun({ ...base, method: topology });
        assert.equal(result.status, 200);
        const tables = result.body.tables;
        const row = (topology === 'milk-run' ? tables.milkRun : tables.system)[0];
        near(top.engineReceivingCapexUsd, row['Receiving CAPEX (USD)']);
        near(top.engineReceivingOpexUsdYr, row['Receiving OPEX (USD/year)']);
        near(top.engineOriginCapexUsd, row['Origin CAPEX (USD)']);
        near(top.engineOriginOpexUsdYr, row['Origin OPEX (USD/year)']);
        if (topology === 'hub-spoke') {
          for (const [component, unit] of [['CAPEX', 'USD'], ['OPEX', 'USD/year']]) {
            const receiving = `Receiving ${component} (${unit})`, origin = `Origin ${component} (${unit})`;
            near(row[receiving], tables.mother[0][receiving] + tables.feeder1[0][receiving] + tables.feeder1[0][origin]);
            near(row[origin], tables.mother[0][origin]);
          }
        }
      }
      const rows = cold.matrix.filter((m) => m.sc === sc && m.feasible);
      assert.ok(rows.length, `${topology} ${sc}: no feasible RC`);
      for (const row of rows) {
        near(row.engineReceivingAnnualUsd, top.engineReceivingCapexUsd / 20 + top.engineReceivingOpexUsdYr);
        near(row.totalAnnualUsd, top.annualUsd - row.engineReceivingAnnualUsd + row.terminalAnnualUsd);
        near(row.costUsdMmbtu, row.totalAnnualUsd / (3.5 * 1000 * 365));
        assert.equal(row.rcRiskApplied, false);
      }
    }
    for (const site of cold.criticalPoints.cp2_site.sites) {
      for (const rc of site.levels[0].rcs.filter((r) => r.feasible !== false)) {
        const orf = rc.items.find((item) => item.name === 'ORF');
        assert.equal(orf.source, 'CapexCurvePoint ORF primary');
        assert.ok(orf.capacityMmscfd > 0 && orf.idrPerUsd > 0 && orf.analysisYear === 2024);
      }
    }
    console.log(`PASS ${topology}: SC0/1/2, receiving reconciliation, warm cache, ORF provenance`);
  }
}

main().then(() => prisma.$disconnect()).catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exitCode = 1;
});
