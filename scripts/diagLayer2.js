'use strict';
// Diagnostic: how the Layer 2 engine re-run and the layered sub-engine choose vessels.
//   node scripts/diagLayer2.js [1|2|3] [--out=diag_layer2_result.json]
// Writes a JSON report (no database changes besides the normal route/jetty caches).
const fs = require('fs');
const path = require('path');
const { runLayers } = require('../services/supplychainLayers');
const prisma = require('../config/db');

const outArg = process.argv.find((a) => a.startsWith('--out='));
const outFile = path.resolve(process.cwd(), outArg ? outArg.slice(6) : 'diag_layer2_result.json');

const captured = [];
const origLog = console.log;
const origWarn = console.warn;
const keep = (args) => {
  const s = args.map(String).join(' ');
  if (/Engine Stop|Engine Risk\] Stop|Tidak diuji|Engine Skip|dilewati|Kelayakan Kapal|LOLOS|GAGAL|melebihi|Batas Optimasi/i.test(s)) captured.push(s.slice(0, 260));
};
console.log = (...a) => keep(a);
console.warn = (...a) => keep(a);

(async () => {
  const upTo = Number(process.argv[2]) || 2;
  const body = {
    terminal: 'Badak NGL Bontang', locations: ['PLTMG Rangko (Flores)', 'PLTMG Sumbawa'], method: 'milk-run', numVessels: 1, base_year: 2022,
    demand: { 'PLTMG Rangko (Flores)': 1, 'PLTMG Sumbawa': 1 },
    params: { harga_bbm: 543, harga_lng: 8, scf_lng: 0.13, scf_mgo: 0.18, loading_hour: 12, maintenance_days: 10, unpumpable_pct: 0.05, bog_pct: 0.0015, filling_pct: 0.98, gross_storage_pct: 1.1, analysis_year: 2028, inflation_rate: 0.025, Penyaluran: 20, heating_value: 1050 },
  };
  const started = Date.now();
  const r = await runLayers(upTo, body);
  const out = { seconds: Math.round((Date.now() - started) / 1000), body };
  out.l1Shortlist = r.layer1.shortlist.map((s) => `${s.vessel} (${s.sc}/${s.topology}) ${s.bestCostUsdMmbtu.toFixed(2)}`);
  out.l1LayeredHybridShortlist = (r.layer1.layeredHybrid?.shortlist || []).map((s) => s.primaryVessel);
  out.l1Hybrid = r.layer1.criticalPoints.cp1_scenario.hybrid.map((h) => `${h.sc} ${h.bestTopology} ${h.vessel} ${h.costUsdMmbtu.toFixed(2)}`);
  out.l1InfraPlan = r.layer1.infraPlan.map((p) => `${p.name}: ${p.level}/${p.rc}`);
  if (r.layer2) {
    const view = r.layer2.engine.view;
    const rows = view?.tables?.milkRun || view?.tables?.system || view?.tables?.hubSpoke || [];
    out.l2Engine = { scenario: r.layer2.engine.scenario, method: r.layer2.engine.method, ranking: (r.layer2.engine.ranking || []).map((x) => `${x.vessel} ${x.costUsdMmbtu.toFixed(2)} ${x.distanceNm.toFixed(0)}NM`) };
    out.l2EngineViewVessels = rows.map((x) => x['Nama Kapal'] || x['M_Nama Kapal']);
    out.l2EngineVesselEvaluations = (view?.vesselEvaluations || view?.report?.vesselEvaluations || []).slice(0, 40).map((e) => `${e.vesselName || e.vessel}: ${e.status ?? e.isFeasible} ${e.notes || ''}`.slice(0, 220));
    out.l2SubEngineCandidates = r.layer2.tomInventory.candidates.map((c) => c.primaryVessel);
  }
  if (r.layer3) out.l3Ranking = r.layer3.ranking.map((x) => `${x.primaryVessel} P50=${x.lcos?.p50 ?? x.lcosP50 ?? '-'}`);
  out.engineLogLines = [...new Set(captured)].slice(0, 80);
  console.log = origLog;
  console.warn = origWarn;
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
  console.log(`\nSelesai. Hasil ditulis ke ${outFile}`);
  await prisma.$disconnect();
})().catch((e) => {
  console.log = origLog;
  console.error(e);
  process.exit(1);
});
