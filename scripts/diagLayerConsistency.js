'use strict';
// Diagnostic: compares, for the same vessel, what the Layer 1 engine (A*) says vs what the layered sub-engine (Layer 2/3) says
// (distance, CAPEX/OPEX, RC/site level, route geometry, playback). Nothing is changed in the database except the usual route caches.
//
//   node scripts/diagLayerConsistency.js                         (default scenario, Layer 1-3)
//   node scripts/diagLayerConsistency.js --body=scenario.json    (your own request body, same shape as POST /api/supplychain/layers/3)
//   node scripts/diagLayerConsistency.js --out=diag_consistency.json
//
// Output: diag_consistency.json (send this file back).
const fs = require('fs');
const path = require('path');
const { runLayers } = require('../services/supplychainLayers');
const prisma = require('../config/db');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const outFile = path.resolve(process.cwd(), arg('out', 'diag_consistency.json'));
const bodyFile = arg('body', null);

const defaultBody = {
  terminal: 'Badak NGL Bontang', locations: ['PLTMG Rangko (Flores)', 'PLTMG Sumbawa'], method: 'milk-run', numVessels: 1, base_year: 2022,
  demand: { 'PLTMG Rangko (Flores)': 1, 'PLTMG Sumbawa': 1 },
  params: { harga_bbm: 543, harga_lng: 8, scf_lng: 0.13, scf_mgo: 0.18, loading_hour: 12, maintenance_days: 10, unpumpable_pct: 0.05, bog_pct: 0.0015, filling_pct: 0.98, gross_storage_pct: 1.1, analysis_year: 2028, inflation_rate: 0.025, Penyaluran: 20, heating_value: 1050 },
};

const captured = [];
const origLog = console.log;
const origWarn = console.warn;
const keep = (args) => {
  const s = args.map(String).join(' ');
  if (/Engine Stop|Engine Risk\] Stop|Tidak diuji|Engine Skip|dilewati|GAGAL|melebihi|Batas Optimasi|fallback|Fallback/i.test(s)) captured.push(s.slice(0, 260));
};
console.log = (...a) => keep(a);
console.warn = (...a) => keep(a);

const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : v ?? null);
const nameOf = (row) => row['Nama Kapal'] || [row['M_Nama Kapal'], row['F1_Nama Kapal']].filter(Boolean).join(' -> ');
const scalarKeys = (row) => Object.fromEntries(Object.entries(row)
  .filter(([k, v]) => /CAPEX|OPEX|Jarak|Cost|Speed|RTD|voyages|Kapasitas|Draft|strategy|Strategy|selected/i.test(k) && (v == null || typeof v !== 'object'))
  .map(([k, v]) => [k, typeof v === 'number' ? round(v, 4) : v]));
const wpCount = (row) => Object.entries(row).filter(([k, v]) => /waypoints$/i.test(k) && Array.isArray(v)).map(([k, v]) => `${k}:${v.length}`);

(async () => {
  const body = bodyFile ? JSON.parse(fs.readFileSync(path.resolve(process.cwd(), bodyFile), 'utf8')) : defaultBody;
  const started = Date.now();
  const r = await runLayers(3, body);
  const out = { seconds: Math.round((Date.now() - started) / 1000), body };

  const l1 = r.layer1;
  out.layer1 = {
    engineShortlist: l1.shortlist.map((s) => `${s.vessel} (${s.sc}/${s.topology}) ${round(s.bestCostUsdMmbtu)}`),
    hybrid: l1.criticalPoints.cp1_scenario.hybrid.map((h) => `${h.sc} ${h.bestTopology} ${h.vessel} ${round(h.costUsdMmbtu)}`),
    infraPlan: l1.infraPlan.map((p) => ({ location: p.name, level: p.level, rc: p.rc, rcName: p.rcName, capexUsd: round(p.capexUsd, 0), opexUsdYr: round(p.opexUsdYr, 0), annualUsd: round(p.annualUsd, 0) })),
  };

  const view = r.layer2?.engine?.view;
  const rows = view?.tables?.milkRun || view?.tables?.system || view?.tables?.hubSpoke || view?.tables?.ranking || [];
  const engineByVessel = new Map();
  rows.forEach((row, i) => { const n = nameOf(row); if (!engineByVessel.has(n)) engineByVessel.set(n, { rank: i + 1, ...scalarKeys(row), waypointArrays: wpCount(row) }); });
  out.layer2Engine = {
    scenario: r.layer2?.engine?.scenario, method: r.layer2?.engine?.method, vesselFilter: r.layer2?.engine?.vesselFilter,
    ranking: [...engineByVessel.entries()].map(([vessel, v]) => ({ vessel, ...v })),
    oruCapexReport: (view?.report?.oruCapex || []).map((o) => ({ location: o.locationName || o.name, capexUsd: round(o.capexFinalUSD ?? o.capexUSD ?? o.finalCapexUSD ?? null, 0) })),
    jettyReport: (view?.report?.jetty || []).map((j) => ({ location: j.locationName, vessel: j.vesselName, landKm: j.landKm, jettyM: j.jettyM, berthDepth: j.berthDepth })),
    weather: view?.report?.weather ? { regionCount: view.report.weather.regionCount, note: view.report.weather.note || null } : null,
  };

  const subByVessel = {};
  for (const c of r.layer2?.tomInventory?.candidates || []) {
    const legs = c.clusters.flatMap((cl) => cl.legs.map((lg) => ({
      mode: cl.mode, vessel: lg.vessel, from: lg.from, to: lg.to,
      segments: (lg.segments || []).map((s) => ({ from: s.from, to: s.to, nm: round(s.nm, 1), routeSource: s.routeSource || null, fallback: !!s.fallback, fallbackReason: s.fallbackReason || null, points: (s.points || []).length })),
      legNm: round((lg.segments || []).reduce((sum, s) => sum + (Number(s.nm) || 0), 0), 1),
      weatherRisk: lg.weatherRisk?.level || null,
    })));
    subByVessel[c.primaryVessel] = {
      layer2: {
        feasible: c.feasible, capexUsd: round(c.capexUsd, 0), annualUsd: round(c.annualUsd, 0), layer1AnnualUsd: round(c.layer1AnnualUsd, 0),
        lcosUsdPerMmbtu: round(c.lcosUsdPerMmbtu, 3), weatherUplift: c.weatherUplift,
        terminals: c.clusters.flatMap((cl) => (cl.terminals || []).map((t) => ({ stop: t.stop, level: t.level, rc: t.rc, rcName: t.rcName, capexUsd: round(t.capexUsd, 0), opexUsdYr: round(t.opexUsdYr, 0) }))),
        legs,
      },
    };
  }
  for (const x of r.layer3?.ranking || []) {
    subByVessel[x.primaryVessel] = {
      ...(subByVessel[x.primaryVessel] || {}),
      layer3: { annualUsd: round(x.annualUsd, 0), capexUsd: round(x.capexUsd, 0), opexUsdYr: round(x.opexUsdYr, 0), lcos: x.lcos || x.lcosUsdPerMmbtu || null, probabilityBest: x.probabilityBest ?? x.probBest ?? null },
    };
  }
  out.subEngineDropped = r.layer2?.tomInventory?.subEngineDropped || [];
  out.subEngine = subByVessel;

  const tracks = r.layer3?.simulation?.tracks || [];
  out.layer3Playback = {
    selected: r.layer3?.selected?.primaryVessel || null,
    tracks: tracks.map((t) => ({ vessel: t.vessel, from: t.from, stops: t.stops, totalNm: t.totalNm, totalHours: t.totalHours, pathPoints: (t.path || t.points || t.frames || []).length })),
  };

  // Side-by-side for each vessel seen by either model
  const vessels = [...new Set([...engineByVessel.keys(), ...Object.keys(subByVessel)])];
  out.comparison = vessels.map((vessel) => {
    const e = engineByVessel.get(vessel);
    const s = subByVessel[vessel];
    return {
      vessel,
      engine: e ? { rank: e.rank, totalNm: e['Total Jarak (NM)'], capexUsd: e['Total CAPEX (USD)'], opexUsdYr: e['Total OPEX (USD/year)'], costUsdMmbtu: e['Total Cost (USD/MMBTU)'], speedKnot: e['Speed (knot)'], strategy: e.selectedStrategyName || e.selectedStrategy } : 'tidak lolos / tidak ada di engine',
      subEngine: s?.layer2 ? { capexUsd: s.layer2.capexUsd, annualUsd: s.layer2.annualUsd, lcos: s.layer2.lcosUsdPerMmbtu, totalNm: round(s.layer2.legs.reduce((sum, l) => sum + l.legNm, 0), 1), fallbackSegments: s.layer2.legs.reduce((n, l) => n + l.segments.filter((x) => x.fallback).length, 0), siteLevelRc: s.layer2.terminals.map((t) => `${t.level}/${t.rc}`).join(', ') } : 'tidak ada di sub-engine',
      layer3: s?.layer3 || null,
    };
  });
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
