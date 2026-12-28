'use strict';
/**
 * MODE B — Zero-Deviation Acceptance Test (§5 PANDUAN_ZERO_DEVIASI).
 *
 * Membuktikan Layer 2 (horizonSimulator) MEREPRODUKSI basis Layer 1 pada input yang SAMA PERSIS (calm-mode:
 * cuaca jinak, VWRM Rev.06 off, TOM tanpa hold, storage_bor=0). Untuk tiap skenario:
 *   kontrak L1 (handoffLoader) → buildSimConfig (simAdapter) → simulateHorizon → bandingkan ke contract.baseline.
 *
 * Gate (deviasi maksimum):
 *   targetMmbtu   ≤ 0.01%   (energi demand tahunan = demand × horizon × GHV)
 *   servedMmbtu   ≤ 0.50%   (energi tersalurkan)
 *   SL energi     ≤ 0.50 pp (poin persentase)
 *   rtd           ≤ 0.50%   (round-trip days siklus nominal)
 *   biaya SL      ≤ 0.01%   (rekonsiliasi dari biaya L1; calm → ≡ L1)
 *
 * CATATAN: L2 TIDAK punya model biaya independen — reconcileLayer2Cost memakai biaya L1 sebagai basis
 * (calm, fillRate≈1 → biaya L2 ≡ L1). Gate biaya menguji kalm-mode tak menaikkan biaya, bukan model biaya baru.
 *
 * Jalankan (user, BUTUH DB PostgreSQL read-only + results_v2.jsonl):
 *   node scripts/modeBAcceptance.js                       # auto-pilih 3 skenario (P2P/MR, heterogen, H&S)
 *   node scripts/modeBAcceptance.js --run="v2::V2-001::P2P"
 *   node scripts/modeBAcceptance.js --scenario=V2-001 --class=MR-M
 *   node scripts/modeBAcceptance.js --file=path/to/results_v2.jsonl --json
 */
const H = require('./modeB/handoffLoader');
const A = require('./modeB/simAdapter');
const { simulateHorizon, LNG_M3_PER_BBTUD_DAY } = require('../services/layered/tom/horizonSimulator');
const { mmbtuPerM3For } = require('../utils/lngEnergyHelper');
const { reconcileLayer2Cost } = require('../services/layered/tom/layer2Cost');

const GATES = { targetMmbtuPct: 0.01, servedMmbtuPct: 0.5, slEnergyPp: 0.5, rtdPct: 0.5, costPct: 0.01 };

const pctDev = (sim, base) => (base == null || !(Math.abs(base) > 0) ? null : Math.abs(sim - base) / Math.abs(base) * 100);
const ppDev = (sim, base) => (base == null ? null : Math.abs(sim - base));
const fx = (v, d = 2) => (v == null ? '—' : Number(v).toFixed(d));

/** Hitung metrik L2 dari hasil simulateHorizon + bandingkan ke baseline L1. */
function evaluate(contract, sim, meta) {
  const ghv = meta.runMmbtuPerM3; // MMBtu/m³ (GIIGNL per-terminal)
  const b = contract.baseline || {};
  const demandMmbtu = (Number(sim.kpi?.demandEnergyM3) || 0) * ghv;
  const unservedMmbtu = (Number(sim.kpi?.unservedEnergyM3) || 0) * ghv;
  const servedMmbtu = demandMmbtu - unservedMmbtu;
  const slEnergyPct = (Number(sim.kpi?.energyServiceLevel) || 0) * 100;
  // rtd: UTAMAKAN bindingActualCycleH (siklus voyage NYATA = (sailing+port)/trip, port via getActivityDurations L1,
  // eksklusif idle/antrean — paritas definisi RTD L1). Fallback bindingCycleH (estimator) / nominalCycleH.
  const rtdDays = (Number(sim.bindingActualCycleH) || Number(sim.bindingCycleH) || Number(sim.nominalCycleH) || 0) / 24;
  // Biaya: reconcileLayer2Cost MEMBAGI biaya DESAIN (nominal) dengan fillRate → biaya SL (served-adjusted).
  // Jadi input = designUnitCostUsdMmbtu L1; hasil costActual dibandingkan ke deliveredUnitCostSL L1 (apel-ke-apel).
  // Fallback bila design tak tersedia: pakai deliveredUnitCostSL dengan fillRate=1 (perbandingan trivial).
  const designCost = b.designUnitCostUsdMmbtu != null ? b.designUnitCostUsdMmbtu : b.deliveredUnitCostSL;
  const frForCost = b.designUnitCostUsdMmbtu != null ? (Number(sim.fillRate) || 0) : 1;
  const costRec = reconcileLayer2Cost({ costL1UsdMmbtu: designCost, fillRate: frForCost, energyServedMMBtu: servedMmbtu, sim, rates: {} });
  const costSL = costRec.costUsdMmbtuActual;

  const rows = [
    { k: 'targetMmbtu', sim: demandMmbtu, base: b.targetMmbtu, dev: pctDev(demandMmbtu, b.targetMmbtu), unit: '%', gate: GATES.targetMmbtuPct },
    { k: 'servedMmbtu', sim: servedMmbtu, base: b.servedMmbtu, dev: pctDev(servedMmbtu, b.servedMmbtu), unit: '%', gate: GATES.servedMmbtuPct },
    { k: 'SL energi', sim: slEnergyPct, base: b.serviceLevelEnergyPct, dev: ppDev(slEnergyPct, b.serviceLevelEnergyPct), unit: 'pp', gate: GATES.slEnergyPp },
    { k: 'rtd (hari)', sim: rtdDays, base: b.rtdDays, dev: pctDev(rtdDays, b.rtdDays), unit: '%', gate: GATES.rtdPct },
    { k: 'biaya SL $/MMBtu', sim: costSL, base: b.deliveredUnitCostSL, dev: pctDev(costSL, b.deliveredUnitCostSL), unit: '%', gate: GATES.costPct },
  ];
  for (const r of rows) r.pass = r.dev == null ? null : r.dev <= r.gate;
  const pass = rows.every((r) => r.pass !== false);
  return { rows, pass, meta: { demandMmbtu, servedMmbtu, slEnergyPct, rtdDays, costSL, costBasis: costRec.basis } };
}

function printResult(contract, sim, meta, res) {
  console.log(`\n=== ${contract.outputClass}  ${contract.runUid}  (${meta.topology}) ===`);
  console.log(`  terminal=${contract.terminal}  stops=${meta.stops.length}  fleet=${meta.fleetSize} [${meta.fleetComposition.map((c) => `${c.vessel}×${c.count}`).join(', ')}]`);
  if (meta.vesselsUnresolved.length) console.log(`  ! kapal tak ter-resolve di DB: ${meta.vesselsUnresolved.join(', ')}`);
  if (meta.missingLocations.length) console.log(`  ! lokasi tak ada di DB: ${meta.missingLocations.join(', ')}`);
  const anc = meta.l1Anchor && meta.l1Anchor.anchored ? `, anchor loop milk-run ×${meta.l1Anchor.scale} (${meta.l1Anchor.interLegs} leg antar-spoke → actualRouteTotalNm)` : '';
  console.log(`  rute: ${meta.legsResolved} leg (${meta.legsFromL1 || 0} dari L1 sourceDist A*, ${meta.legsFromCache} SpatialRouteCache, ${meta.legsWithGeom} bergeometri)${anc}`);
  if ((meta.legsFromL1 || 0) === 0 && meta.legsResolved === 0) console.log(`  ! TAK ADA leg L1/cache → engine pakai haversine×1,15 (rtd TIDAK akan paritas)`);
  console.log(`  horizon=${meta.horizon.days} hari (${meta.horizon.source}) mulai ${meta.horizon.startDate}  GHV=${fx(meta.runMmbtuPerM3, 3)} MMBtu/m³  storageBOR=${meta.storageBorOff ? 'OFF' : 'ON'}  tangki: ${meta.tankSource || '-'}`);
  console.log('  ' + 'metrik'.padEnd(20) + 'L2 (sim)'.padStart(16) + 'L1 (baseline)'.padStart(16) + 'deviasi'.padStart(12) + '  hasil');
  for (const r of res.rows) {
    const dev = r.dev == null ? '—' : `${fx(r.dev, 4)}${r.unit}`;
    const mark = r.pass == null ? '· (baseline -)' : r.pass ? 'LULUS' : `GAGAL (>${r.gate}${r.unit})`;
    console.log('  ' + r.k.padEnd(20) + fx(r.sim, 2).padStart(16) + fx(r.base, 2).padStart(16) + dev.padStart(12) + '  ' + mark);
  }
  console.log(`  → ${res.pass ? '✅ ZERO-DEVIATION LULUS' : '❌ ADA DEVIASI MELEBIHI GATE'}${res.meta.costBasis ? `  (biaya: ${res.meta.costBasis})` : ''}`);
}

async function pickScenarios(file) {
  const want = [
    { label: 'P2P/MR homogen', test: (c) => c.outputClass === 'P2P-D' || c.outputClass === 'MR-S' },
    { label: 'armada heterogen', test: (c) => c.outputClass === 'MR-M' || String(c.outputClass).startsWith('HYB') },
    { label: 'Hub & Spoke', test: (c) => c.outputClass === 'H&S' },
  ].map((w) => ({ ...w, hit: null }));
  await H.streamRuns(file, (r) => {
    if (r.status !== 'OK' || want.every((p) => p.hit)) return;
    const c = H.parseContract(r);
    for (const p of want) if (!p.hit && p.test(c)) p.hit = c;
  });
  return want.map((p) => p.hit).filter(Boolean);
}

async function runOne(prisma, contract) {
  const { common, meta } = await A.buildSimConfig(contract, { prisma, calm: true, serviceLevelTarget: 0.97 });
  // mmbtuPerM3 dipakai evaluate (meta sudah membawanya); pastikan konsisten dgn engine.
  if (meta.runMmbtuPerM3 == null) meta.runMmbtuPerM3 = mmbtuPerM3For(contract.terminal, 1000 / LNG_M3_PER_BBTUD_DAY);
  const sim = await simulateHorizon(common);
  const res = evaluate(contract, sim, meta);
  return { sim, meta, res };
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes(`--${n}`);
  const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
  const file = opt('file', H.DEFAULT_PATH);

  let contracts;
  if (opt('run') || opt('scenario')) {
    const c = await H.getContract(file, { runUid: opt('run', null), scenarioId: opt('scenario', null) });
    if (!c) { console.error('Skenario/run tidak ditemukan.'); process.exit(1); }
    contracts = [c];
  } else {
    contracts = await pickScenarios(file);
    if (!contracts.length) { console.error('Tak ada skenario OK ditemukan.'); process.exit(1); }
  }

  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  const out = [];
  let allPass = true;
  try {
    console.log('ZERO-DEVIATION ACCEPTANCE TEST (Mode B, calm-mode) — gate:', JSON.stringify(GATES));
    for (const c of contracts) {
      try {
        const { sim, meta, res } = await runOne(prisma, c);
        if (!flag('json')) printResult(c, sim, meta, res);
        out.push({ runUid: c.runUid, outputClass: c.outputClass, pass: res.pass, rows: res.rows, meta: res.meta });
        allPass = allPass && res.pass;
      } catch (e) {
        console.error(`\n✗ ${c.outputClass} ${c.runUid}: ${e.message}`);
        out.push({ runUid: c.runUid, outputClass: c.outputClass, error: e.message });
        allPass = false;
      }
    }
  } finally { await prisma.$disconnect(); }

  if (flag('json')) console.log(JSON.stringify(out, null, 2));
  else console.log(`\n${'='.repeat(50)}\nRINGKASAN: ${out.filter((o) => o.pass).length}/${out.length} LULUS  →  ${allPass ? '✅ SEMUA ZERO-DEVIATION' : '❌ ADA YANG GAGAL / ERROR'}`);
  process.exit(allPass ? 0 : 1);
}

if (require.main === module) main().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });

module.exports = { evaluate, runOne, pickScenarios, GATES };
