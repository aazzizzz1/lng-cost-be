'use strict';
// Smoke test for the 3-layer mode on top of the legacy engine: node scripts/smokeSupplyLayers.js [1|2|3]
const { runLayers } = require('../services/supplychainLayers');

(async () => {
  const upTo = Number(process.argv[2]) || 1;
  const body = {
    terminal: 'Badak NGL Bontang', locations: ['PLTMG Alor', 'MPP Jeranjang (Lombok Peaker)'], method: 'milk-run', numVessels: 1, base_year: 2022,
    demand: { 'PLTMG Alor': 2, 'MPP Jeranjang (Lombok Peaker)': 1.5 },
    params: { harga_bbm: 543, harga_lng: 350, scf_lng: 0.13, scf_mgo: 0.18, loading_hour: 12, maintenance_days: 10, unpumpable_pct: 0.05, bog_pct: 0.0015, filling_pct: 0.98, gross_storage_pct: 1.1, analysis_year: 2024, inflation_rate: 0.05, Penyaluran: 20, heating_value: 1050 },
  };
  const t = Date.now();
  const r = await runLayers(upTo, body);
  const l = r.layer1;
  console.log('ms', Date.now() - t, 'layers', r.layersExecuted);
  console.log('hybrid', JSON.stringify(l.criticalPoints.cp1_scenario.hybrid));
  console.log(l.criticalPoints.cp1_scenario.scenarios.map((s) => [s.sc, s.topology, s.error || `${s.top[0].vessel} ${s.top[0].costUsdMmbtu.toFixed(3)}`].join('|')));
  console.log('shortlist', l.shortlist.map((s) => s.vessel), 'matrix', l.matrix.length, 'flips', JSON.stringify(l.criticalPoints.cp3_receiving.rcFlips));
  console.log(l.matrix.filter((m) => m.sc === 'SC0' && m.feasible).slice(0, 8).map((m) => `${m.level} ${m.rc} ${m.costUsdMmbtu.toFixed(3)}`));
  if (r.layer2) console.log('L2 engine', r.layer2.engine.scenario, r.layer2.engine.ranking.slice(0, 3).map((x) => `${x.vessel} ${x.costUsdMmbtu.toFixed(3)} ${x.speedKnot}`), 'tom keys', Object.keys(r.layer2.tomInventory));
  const wp = (v) => { const row = v && ((v.tables || {}).milkRun || (v.tables || {}).system || (v.tables || {}).hubSpoke || [])[0]; return row ? Object.keys(row).filter((k) => /waypoints$/.test(k)).map((k) => `${k}:${row[k].length}`) : null; };
  console.log('L1 view', l.viewError || wp(l.view), 'berth/report keys', l.view && Object.keys(l.view.report || {}));
  if (r.layer2) console.log('L2 view', wp(r.layer2.engine.view));
  if (r.layer3) console.log('L3 keys', Object.keys(r.layer3));
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
