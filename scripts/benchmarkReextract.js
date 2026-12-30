'use strict';
/**
 * Re-ekstraksi biaya L2/L3 dari result.json tiap combo yang SUDAH ADA — TANPA menjalankan ulang engine.
 *
 * Kenapa perlu: versi lama benchmarkOne.js membaca `comparison[].l2.costUsdMmbtu` (key TIDAK ADA; yang benar
 * `costUsdMmbtuActual`/`costUsdMmbtuIndicative`) → `logisticsCostSL` di l1schema.jsonl & `l2CostUsdMmbtu` di
 * kpi.json SELALU null → semua skenario tampil INFEASIBLE di dashboard.
 *
 * PENTING: di result.json, trimResult MERATAKAN `operability` → struktur `layer2.{comparison,results,...}`
 * (bukan `layer2.operability.*`). Biaya aktual tersimpan di `layer2.comparison[].l2.costUsdMmbtuActual`,
 * CAPEX/OPEX/annualized/lcos di `layer3.ranking[]`.
 *
 * Yang dipulihkan per folder logs/benchmark/combos/<key>/ (hanya mengisi field yang NULL):
 *   l1schema.jsonl: logisticsCostSL, logisticsCostCRF, totalCapexUsd, totalOpexUsd, annualizedCostUsd
 *   kpi.json      : l2CostUsdMmbtu (kapal terpilih)
 *
 * Pemakaian: node scripts/benchmarkReextract.js [--combos=<path>] [--dry]
 * Lanjut: node scripts/benchmarkSweep.js --version=v1 --limit=1 → node scripts/sensitivitasDashboard.js --version=v1
 */
const fs = require('fs');
const path = require('path');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const DRY = process.argv.includes('--dry');
const COMBOS_DIR = path.resolve(arg('combos', path.join(__dirname, '..', 'logs', 'benchmark', 'combos')));

function firstNum(...vals) {
  for (const v of vals) { if (v != null && v !== '' && !Number.isNaN(Number(v))) return Number(v); }
  return null;
}

// result.json = trimResult: `operability` diratakan → pakai layer2.operability bila ada, kalau tidak layer2 langsung.
function opOf(res) {
  const l2 = (res && res.layer2) || {};
  return l2.operability || l2;
}

// Biaya sistem (USD/MMBTU) per kapal, presedensi engine: actual ?? indicative ?? costUsdMmbtu ?? lcos ?? biaya L1.
function costMapFromResult(res) {
  const op = opOf(res);
  const simByV = new Map((op.results || []).map((r) => [r.vessel, r.sim || {}]));
  const m = new Map();
  for (const c of (op.comparison || [])) {
    const l2 = c.l2 || {}; const l1 = c.l1 || {};
    const sim = simByV.get(c.vessel) || {}; const t3 = sim.toLayer3 || {};
    m.set(c.vessel, firstNum(
      l2.costUsdMmbtuActual, l2.costUsdMmbtuIndicative, l2.costUsdMmbtu,
      t3.lcosUsdPerMmbtu, sim.lcosUsdPerMmbtu, l1.costUsdMmbtu,
    ));
  }
  return m;
}

// CAPEX/OPEX/annualized/lcos(CRF memo) per kapal dari layer3.ranking (match primaryVessel) + fallback toLayer3.
function l3MapFromResult(res) {
  const m = new Map();
  const op = opOf(res);
  const simByV = new Map((op.results || []).map((r) => [r.vessel, r.sim || {}]));
  for (const rk of ((res && res.layer3 && res.layer3.ranking) || [])) {
    const v = rk.primaryVessel || rk.vessel;
    if (v == null) continue;
    m.set(v, {
      capexUsd: firstNum(rk.capexUsd), opexUsdYr: firstNum(rk.opexUsdYr),
      annualUsd: firstNum(rk.annualUsd), lcosUsdPerMmbtu: firstNum(rk.lcosUsdPerMmbtu, rk.lcosP50),
    });
  }
  // fallback dari sim.toLayer3 per kapal (bila ada)
  for (const [v, sim] of simByV) {
    const t3 = sim.toLayer3 || {};
    if (!m.has(v)) m.set(v, { capexUsd: firstNum(t3.capexUsd), opexUsdYr: firstNum(t3.opexUsdYr), annualUsd: firstNum(t3.annualUsd), lcosUsdPerMmbtu: firstNum(t3.lcosUsdPerMmbtu) });
  }
  return m;
}

function vesselOf(rec) {
  if (rec.selectedVessels) return rec.selectedVessels;
  if (typeof rec.runUid === 'string') { const p = rec.runUid.split('::'); return p[p.length - 1]; }
  return null;
}

if (!fs.existsSync(COMBOS_DIR)) { console.error(`Folder combos tidak ditemukan: ${COMBOS_DIR}`); process.exit(1); }
const dirs = fs.readdirSync(COMBOS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

let scanned = 0, noResult = 0, combosTouched = 0, kpiPatched = 0;
const fld = { logisticsCostSL: 0, logisticsCostCRF: 0, totalCapexUsd: 0, totalOpexUsd: 0, annualizedCostUsd: 0 };
const stillNull = { logisticsCostSL: 0, logisticsCostCRF: 0, totalCapexUsd: 0, totalOpexUsd: 0, annualizedCostUsd: 0 };
let l1Rows = 0;

for (const name of dirs) {
  const dir = path.join(COMBOS_DIR, name);
  const resultPath = path.join(dir, 'result.json');
  if (!fs.existsSync(resultPath)) { noResult++; continue; }
  scanned++;
  let res; try { res = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch { continue; }
  const costByV = costMapFromResult(res);
  const l3ByV = l3MapFromResult(res);
  let touched = false;

  const l1Path = path.join(dir, 'l1schema.jsonl');
  if (fs.existsSync(l1Path)) {
    const lines = fs.readFileSync(l1Path, 'utf8').split('\n').filter((l) => l.trim());
    const out = []; let changed = false;
    for (const ln of lines) {
      let rec; try { rec = JSON.parse(ln); } catch { out.push(ln); continue; }
      l1Rows++;
      const v = vesselOf(rec);
      const cost = costByV.get(v);
      const l3 = l3ByV.get(v) || {};
      if (rec.logisticsCostSL == null && cost != null) { rec.logisticsCostSL = cost; fld.logisticsCostSL++; changed = true; }
      if (rec.logisticsCostCRF == null && l3.lcosUsdPerMmbtu != null) { rec.logisticsCostCRF = l3.lcosUsdPerMmbtu; fld.logisticsCostCRF++; changed = true; }
      if (rec.totalCapexUsd == null && l3.capexUsd != null) { rec.totalCapexUsd = l3.capexUsd; fld.totalCapexUsd++; changed = true; }
      if (rec.totalOpexUsd == null && l3.opexUsdYr != null) { rec.totalOpexUsd = l3.opexUsdYr; fld.totalOpexUsd++; changed = true; }
      if (rec.annualizedCostUsd == null && l3.annualUsd != null) { rec.annualizedCostUsd = l3.annualUsd; fld.annualizedCostUsd++; changed = true; }
      for (const k of Object.keys(stillNull)) if (rec[k] == null) stillNull[k]++;
      out.push(JSON.stringify(rec));
    }
    if (changed) { if (!DRY) fs.writeFileSync(l1Path, out.join('\n') + '\n'); touched = true; }
  }

  const kpiPath = path.join(dir, 'kpi.json');
  if (fs.existsSync(kpiPath)) {
    try {
      const kpi = JSON.parse(fs.readFileSync(kpiPath, 'utf8'));
      if (kpi.l2CostUsdMmbtu == null && kpi.selectedVessel && costByV.get(kpi.selectedVessel) != null) {
        kpi.l2CostUsdMmbtu = costByV.get(kpi.selectedVessel); kpiPatched++;
        if (!DRY) fs.writeFileSync(kpiPath, JSON.stringify(kpi, null, 2)); touched = true;
      }
    } catch { /* abaikan */ }
  }
  if (touched) combosTouched++;
}

console.log(`${DRY ? '[DRY-RUN] ' : ''}Re-ekstraksi biaya dari result.json  (${COMBOS_DIR})`);
console.log(`  Combo dipindai     : ${scanned} (tanpa result.json: ${noResult}) | baris l1schema: ${l1Rows} | combo tersentuh: ${combosTouched}`);
console.log(`  Field diisi (dulu null → kini terisi):`);
for (const k of Object.keys(fld)) console.log(`     ${k.padEnd(20)}: +${fld[k]}`);
console.log(`  Masih null setelah patch (kekurangan data di disk):`);
for (const k of Object.keys(stillNull)) console.log(`     ${k.padEnd(20)}: ${stillNull[k]}`);
console.log(`  kpi.json l2CostUsdMmbtu diisi: ${kpiPatched}`);
console.log(DRY ? '\n(DRY-RUN: tak ada file ditulis. Hapus --dry untuk menerapkan.)'
  : '\nLanjut: node scripts/benchmarkSweep.js --version=v1 --limit=1  →  node scripts/sensitivitasDashboard.js --version=v1');
