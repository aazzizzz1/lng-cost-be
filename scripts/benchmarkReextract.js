'use strict';
/**
 * Re-ekstraksi biaya L2/L3 dari result.json tiap combo yang SUDAH ADA — TANPA menjalankan ulang engine.
 *
 * Kenapa perlu: versi lama benchmarkOne.js membaca `comparison[].l2.costUsdMmbtu` (key TIDAK ADA; yang benar
 * `costUsdMmbtuActual`/`costUsdMmbtuIndicative`) → biaya SELALU null di 3 tempat → dashboard INFEASIBLE:
 *   - l1schema.jsonl  : logisticsCostSL          (dashboard gaya-L1 / Python 04-05)
 *   - kpi.json        : l2CostUsdMmbtu           (benchmarkReport.js 7-tab)
 *   - funnel.jsonl    : l2CostUsdMmbtu           (benchmarkReport.js 7-tab — SUMBER UTAMA biaya)
 *
 * PENTING: di result.json, trimResult MERATAKAN `operability` → struktur `layer2.{comparison,results,...}`
 * (bukan `layer2.operability.*`). Biaya aktual tersimpan di `layer2.comparison[].l2.costUsdMmbtuActual`,
 * CAPEX/OPEX/annualized/lcos di `layer3.ranking[]`.
 *
 * Yang dipulihkan (HANYA mengisi field yang NULL):
 *   combos/<key>/l1schema.jsonl : logisticsCostSL, logisticsCostCRF, totalCapexUsd, totalOpexUsd, annualizedCostUsd
 *   combos/<key>/kpi.json       : l2CostUsdMmbtu (kapal terpilih)
 *   combos/<key>/funnel.jsonl   : l2CostUsdMmbtu (tiap kapal kandidat)
 *   logs/benchmark/funnel*.jsonl: l2CostUsdMmbtu (agregat — dicocokkan via runUid)  ← dibaca benchmarkReport.js
 *
 * Pemakaian: node scripts/benchmarkReextract.js [--combos=<path>] [--dry]
 * Lanjut: node scripts/benchmarkSweep.js --version=v1 --limit=1 → node scripts/sensitivitasDashboard.js --version=v1
 *         + node scripts/benchmarkReport.js   (dashboard 7-tab report.html + docs)
 */
const fs = require('fs');
const path = require('path');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const DRY = process.argv.includes('--dry');
const COMBOS_DIR = path.resolve(arg('combos', path.join(__dirname, '..', 'logs', 'benchmark', 'combos')));
const OUT_DIR = path.dirname(COMBOS_DIR); // logs/benchmark — tempat funnel*.jsonl agregat

function firstNum(...vals) {
  for (const v of vals) { if (v != null && v !== '' && !Number.isNaN(Number(v))) return Number(v); }
  return null;
}

// result.json = trimResult: `operability` diratakan → pakai layer2.operability bila ada, kalau tidak layer2 langsung.
function opOf(res) {
  const l2 = (res && res.layer2) || {};
  return l2.operability || l2;
}

// Dua peta biaya per kapal:
//   sl  = logisticsCostSL (actual ?? indicative ?? costUsdMmbtu ?? lcos ?? biaya L1 screening — tak boleh null utk OK)
//   l2  = biaya L2 murni  (actual ?? indicative ?? costUsdMmbtu ?? lcos — TANPA fallback L1, utk kolom l2CostUsdMmbtu)
function costMapsFromResult(res) {
  const op = opOf(res);
  const simByV = new Map((op.results || []).map((r) => [r.vessel, r.sim || {}]));
  const sl = new Map(); const l2 = new Map();
  for (const c of (op.comparison || [])) {
    const L2 = c.l2 || {}; const L1 = c.l1 || {};
    const sim = simByV.get(c.vessel) || {}; const t3 = sim.toLayer3 || {};
    const l2only = firstNum(L2.costUsdMmbtuActual, L2.costUsdMmbtuIndicative, L2.costUsdMmbtu, t3.lcosUsdPerMmbtu, sim.lcosUsdPerMmbtu);
    l2.set(c.vessel, l2only);
    sl.set(c.vessel, l2only != null ? l2only : firstNum(L1.costUsdMmbtu));
  }
  return { sl, l2 };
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
  for (const [v, sim] of simByV) {
    const t3 = sim.toLayer3 || {};
    if (!m.has(v)) m.set(v, { capexUsd: firstNum(t3.capexUsd), opexUsdYr: firstNum(t3.opexUsdYr), annualUsd: firstNum(t3.annualUsd), lcosUsdPerMmbtu: firstNum(t3.lcosUsdPerMmbtu) });
  }
  return m;
}

// Service Level KPI per kapal dari result.json: sl=energyServiceLevel (basis kelulusan), avail=supplyAvailability
// (min-lokasi), target. Dulu emitter salah tulis serviceLevelPct=availability → perlu dikoreksi (migrasi sekali).
function slMapFromResult(res) {
  const op = opOf(res);
  const m = new Map();
  for (const r of (op.results || [])) {
    const sim = r.sim || {};
    const k = sim.kpi || {};
    const sl = firstNum(k.energyServiceLevel != null ? k.energyServiceLevel * 100 : null, sim.fillRate != null ? sim.fillRate * 100 : null);
    const avail = firstNum(k.supplyAvailability != null ? k.supplyAvailability * 100 : null, sim.serviceLevel != null ? sim.serviceLevel * 100 : null);
    const target = firstNum(sim.serviceLevelTarget != null ? sim.serviceLevelTarget * 100 : null);
    m.set(r.vessel, { sl, avail, target });
  }
  return m;
}

// Migrasi SL satu record (idempoten): bila supplyAvailabilityPct belum ada & energi-SL tersedia →
// pindahkan serviceLevelPct lama (=availability) ke supplyAvailabilityPct, set serviceLevelPct=energi-SL.
function migrateSl(rec, slInfo) {
  if (!slInfo) return false;
  let changed = false;
  if (rec.supplyAvailabilityPct == null && slInfo.sl != null) {
    rec.supplyAvailabilityPct = rec.serviceLevelPct != null ? rec.serviceLevelPct : slInfo.avail;
    rec.serviceLevelPct = slInfo.sl;
    changed = true;
  }
  if (rec.serviceLevelTargetPct == null && slInfo.target != null) { rec.serviceLevelTargetPct = slInfo.target; changed = true; }
  return changed;
}

function vesselOf(rec) {
  if (rec.selectedVessels) return rec.selectedVessels;
  if (rec.vessel) return rec.vessel;
  if (typeof rec.runUid === 'string') { const p = rec.runUid.split('::'); return p[p.length - 1]; }
  return null;
}

// Tambal l2CostUsdMmbtu + migrasi SL pada 1 file funnel.jsonl; kembalikan jumlah terisi + baris.
function patchFunnelFile(fp, costByV, globalByUid, slByV, globalSlByUid) {
  if (!fs.existsSync(fp)) return { filled: 0, rows: 0, nullLeft: 0, slFixed: 0 };
  const lines = fs.readFileSync(fp, 'utf8').split('\n').filter((l) => l.trim());
  const out = []; let filled = 0, nullLeft = 0, slFixed = 0; let changed = false;
  for (const ln of lines) {
    let rec; try { rec = JSON.parse(ln); } catch { out.push(ln); continue; }
    if (rec.l2CostUsdMmbtu == null) {
      // peta per-combo (by vessel) → kalau kosong, peta global (by runUid dari pass per-combo sebelumnya)
      let c = costByV ? costByV.get(vesselOf(rec)) : null;
      if (c == null && globalByUid && rec.runUid != null) c = globalByUid.get(rec.runUid);
      if (c != null) { rec.l2CostUsdMmbtu = c; filled++; changed = true; }
    }
    let slInfo = slByV ? slByV.get(vesselOf(rec)) : null;
    if (!slInfo && globalSlByUid && rec.runUid != null) slInfo = globalSlByUid.get(rec.runUid);
    if (migrateSl(rec, slInfo)) { slFixed++; changed = true; }
    if (rec.l2CostUsdMmbtu == null) nullLeft++;
    out.push(JSON.stringify(rec));
  }
  if (changed && !DRY) fs.writeFileSync(fp, out.join('\n') + '\n');
  return { filled, rows: lines.length, nullLeft, slFixed, changed };
}

if (!fs.existsSync(COMBOS_DIR)) { console.error(`Folder combos tidak ditemukan: ${COMBOS_DIR}`); process.exit(1); }
const dirs = fs.readdirSync(COMBOS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

let scanned = 0, noResult = 0, combosTouched = 0, kpiPatched = 0;
let funnelComboFilled = 0, funnelComboRows = 0;
const fld = { logisticsCostSL: 0, logisticsCostCRF: 0, totalCapexUsd: 0, totalOpexUsd: 0, annualizedCostUsd: 0 };
const stillNull = { logisticsCostSL: 0, logisticsCostCRF: 0, totalCapexUsd: 0, totalOpexUsd: 0, annualizedCostUsd: 0 };
let l1Rows = 0, l1SlFixed = 0, funnelSlFixed = 0;
const globalByUid = new Map(); // runUid → biaya L2 (utk tambal funnel agregat di logs/benchmark)
const globalSlByUid = new Map(); // runUid → {sl,avail,target} (utk migrasi SL funnel agregat)

for (const name of dirs) {
  const dir = path.join(COMBOS_DIR, name);
  const resultPath = path.join(dir, 'result.json');
  if (!fs.existsSync(resultPath)) { noResult++; continue; }
  scanned++;
  let res; try { res = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch { continue; }
  const { sl: slCostByV, l2: l2ByV } = costMapsFromResult(res);
  const l3ByV = l3MapFromResult(res);
  const slKpiByV = slMapFromResult(res); // {sl=energi, avail, target} per kapal
  let touched = false;

  // l1schema.jsonl
  const l1Path = path.join(dir, 'l1schema.jsonl');
  if (fs.existsSync(l1Path)) {
    const lines = fs.readFileSync(l1Path, 'utf8').split('\n').filter((l) => l.trim());
    const out = []; let changed = false;
    for (const ln of lines) {
      let rec; try { rec = JSON.parse(ln); } catch { out.push(ln); continue; }
      l1Rows++;
      const v = vesselOf(rec);
      const cost = slCostByV.get(v);
      const l3 = l3ByV.get(v) || {};
      if (migrateSl(rec, slKpiByV.get(v))) { l1SlFixed++; changed = true; }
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

  // kpi.json (biaya kapal terpilih — L2 murni)
  const kpiPath = path.join(dir, 'kpi.json');
  if (fs.existsSync(kpiPath)) {
    try {
      const kpi = JSON.parse(fs.readFileSync(kpiPath, 'utf8'));
      const sel = kpi.selectedVessel;
      if (kpi.l2CostUsdMmbtu == null && sel && l2ByV.get(sel) != null) {
        kpi.l2CostUsdMmbtu = l2ByV.get(sel); kpiPatched++;
        if (!DRY) fs.writeFileSync(kpiPath, JSON.stringify(kpi, null, 2)); touched = true;
      }
    } catch { /* abaikan */ }
  }

  // funnel.jsonl per-combo (sekaligus kumpulkan runUid → biaya ke peta global utk file agregat)
  const funPath = path.join(dir, 'funnel.jsonl');
  if (fs.existsSync(funPath)) {
    // isi globalByUid (biaya) + globalSlByUid (SL) dari baris funnel ini (runUid persis) sebelum menambal
    for (const ln of fs.readFileSync(funPath, 'utf8').split('\n')) {
      const s = ln.trim(); if (!s) continue;
      let rec; try { rec = JSON.parse(s); } catch { continue; }
      const vv = vesselOf(rec);
      const c = l2ByV.get(vv);
      if (c != null && rec.runUid != null && !globalByUid.has(rec.runUid)) globalByUid.set(rec.runUid, c);
      const sInfo = slKpiByV.get(vv);
      if (sInfo && rec.runUid != null && !globalSlByUid.has(rec.runUid)) globalSlByUid.set(rec.runUid, sInfo);
    }
    const r = patchFunnelFile(funPath, l2ByV, null, slKpiByV, null);
    funnelComboFilled += r.filled; funnelComboRows += r.rows; funnelSlFixed += (r.slFixed || 0);
    if (r.changed) touched = true;
  }

  if (touched) combosTouched++;
}

// funnel agregat di logs/benchmark/ (dibaca duluan oleh benchmarkReport.js) — tambal via runUid.
let aggReport = [];
if (fs.existsSync(OUT_DIR)) {
  for (const fn of fs.readdirSync(OUT_DIR)) {
    if (/^funnel.*\.jsonl$/i.test(fn)) {
      const r = patchFunnelFile(path.join(OUT_DIR, fn), null, globalByUid, null, globalSlByUid);
      aggReport.push({ fn, ...r });
    }
  }
}

console.log(`${DRY ? '[DRY-RUN] ' : ''}Re-ekstraksi biaya dari result.json  (${COMBOS_DIR})`);
console.log(`  Combo dipindai     : ${scanned} (tanpa result.json: ${noResult}) | baris l1schema: ${l1Rows} | combo tersentuh: ${combosTouched}`);
console.log(`  [l1schema] field diisi (dulu null → kini terisi):`);
for (const k of Object.keys(fld)) console.log(`     ${k.padEnd(20)}: +${fld[k]}`);
console.log(`  [l1schema] masih null setelah patch (kekurangan data di disk):`);
for (const k of Object.keys(stillNull)) console.log(`     ${k.padEnd(20)}: ${stillNull[k]}`);
console.log(`  [l1schema] SL dikoreksi (serviceLevelPct→energi; lama→supplyAvailabilityPct): +${l1SlFixed}`);
console.log(`  [kpi.json]  l2CostUsdMmbtu diisi: ${kpiPatched}`);
console.log(`  [funnel per-combo] l2CostUsdMmbtu diisi: +${funnelComboFilled} dari ${funnelComboRows} baris | SL dikoreksi: +${funnelSlFixed}`);
if (aggReport.length) {
  console.log(`  [funnel agregat di ${OUT_DIR}]:`);
  for (const a of aggReport) console.log(`     ${a.fn.padEnd(20)}: +${a.filled} biaya / SL +${a.slFixed || 0} / ${a.rows} baris (sisa null ${a.nullLeft})`);
} else {
  console.log(`  [funnel agregat] tidak ada funnel*.jsonl di ${OUT_DIR} (benchmarkReport akan pindai per-combo)`);
}
console.log(DRY ? '\n(DRY-RUN: tak ada file ditulis. Hapus --dry untuk menerapkan.)'
  : '\nLanjut: node scripts/benchmarkReport.js  (dashboard 7-tab)  +  node scripts/sensitivitasDashboard.js --version=v1  (dashboard gaya-L1)');
