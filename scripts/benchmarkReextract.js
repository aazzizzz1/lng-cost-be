'use strict';
/**
 * Re-ekstraksi biaya L2 dari result.json tiap combo yang SUDAH ADA — TANPA menjalankan ulang engine.
 *
 * Kenapa perlu: versi lama benchmarkOne.js membaca `comparison[].l2.costUsdMmbtu` (key yang TIDAK ADA;
 * yang benar `costUsdMmbtuActual`/`costUsdMmbtuIndicative`), sehingga `logisticsCostSL` di l1schema.jsonl
 * (dan `l2CostUsdMmbtu` di kpi.json) selalu null → semua skenario tampil INFEASIBLE di dashboard.
 * result.json menyimpan `comparison` penuh, jadi biaya bisa dipulihkan langsung dari disk.
 *
 * Yang dilakukan per folder combo di logs/benchmark/combos/<key>/:
 *   - baca result.json → peta biaya per kapal (actual ?? indicative ?? costUsdMmbtu ?? lcos ?? biaya L1)
 *   - l1schema.jsonl: isi logisticsCostSL yang masih null (match per kapal) → tulis ulang
 *   - kpi.json      : isi l2CostUsdMmbtu yang masih null (kapal terpilih) → tulis ulang
 *
 * Pemakaian: node scripts/benchmarkReextract.js [--combos=<path>] [--dry]
 * Setelah ini AGREGASI ULANG lalu render dashboard:
 *   node scripts/benchmarkSweep.js --version=v1 --limit=1
 *   node scripts/sensitivitasDashboard.js --version=v1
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

// Peta biaya sistem (USD/MMBTU) per kapal dari result.json, mengikuti presedensi engine (actual ?? indicative).
function costMapFromResult(res) {
  const op = res && res.layer2 && res.layer2.operability;
  if (!op) return new Map();
  const simByV = new Map((op.results || []).map((r) => [r.vessel, r.sim || {}]));
  const m = new Map();
  for (const c of (op.comparison || [])) {
    const l2 = c.l2 || {};
    const sim = simByV.get(c.vessel) || {};
    const t3 = sim.toLayer3 || {};
    const l1 = c.l1 || {};
    m.set(c.vessel, firstNum(
      l2.costUsdMmbtuActual, l2.costUsdMmbtuIndicative, l2.costUsdMmbtu,
      t3.lcosUsdPerMmbtu, sim.lcosUsdPerMmbtu, l1.costUsdMmbtu,
    ));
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
let scanned = 0, noResult = 0, l1Patched = 0, l1AlreadyOk = 0, l1NoCost = 0, kpiPatched = 0, combosTouched = 0;

for (const name of dirs) {
  const dir = path.join(COMBOS_DIR, name);
  const resultPath = path.join(dir, 'result.json');
  if (!fs.existsSync(resultPath)) { noResult++; continue; }
  scanned++;
  let res;
  try { res = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch { continue; }
  const costByV = costMapFromResult(res);
  let touched = false;

  // 1) l1schema.jsonl
  const l1Path = path.join(dir, 'l1schema.jsonl');
  if (fs.existsSync(l1Path)) {
    const lines = fs.readFileSync(l1Path, 'utf8').split('\n').filter((l) => l.trim());
    const out = [];
    let changed = false;
    for (const ln of lines) {
      let rec;
      try { rec = JSON.parse(ln); } catch { out.push(ln); continue; }
      if (rec.logisticsCostSL == null) {
        const cost = costByV.get(vesselOf(rec));
        if (cost != null) { rec.logisticsCostSL = cost; l1Patched++; changed = true; }
        else l1NoCost++;
      } else l1AlreadyOk++;
      out.push(JSON.stringify(rec));
    }
    if (changed && !DRY) { fs.writeFileSync(l1Path, out.join('\n') + '\n'); touched = true; }
    else if (changed) touched = true;
  }

  // 2) kpi.json (biaya pemenang untuk dashboard 7-tab)
  const kpiPath = path.join(dir, 'kpi.json');
  if (fs.existsSync(kpiPath)) {
    try {
      const kpi = JSON.parse(fs.readFileSync(kpiPath, 'utf8'));
      if (kpi.l2CostUsdMmbtu == null && kpi.selectedVessel) {
        const cost = costByV.get(kpi.selectedVessel);
        if (cost != null) { kpi.l2CostUsdMmbtu = cost; kpiPatched++; if (!DRY) fs.writeFileSync(kpiPath, JSON.stringify(kpi, null, 2)); touched = true; }
      }
    } catch { /* abaikan kpi rusak */ }
  }

  if (touched) combosTouched++;
}

console.log(`${DRY ? '[DRY-RUN] ' : ''}Re-ekstraksi biaya L2 dari result.json`);
console.log(`  Folder combos      : ${COMBOS_DIR}`);
console.log(`  Combo dipindai     : ${scanned} (tanpa result.json: ${noResult})`);
console.log(`  l1schema di-patch  : ${l1Patched} baris  (sudah ber-biaya: ${l1AlreadyOk}, tak ada biaya di result: ${l1NoCost})`);
console.log(`  kpi.json di-patch  : ${kpiPatched}`);
console.log(`  Combo tersentuh    : ${combosTouched}`);
console.log(DRY ? '\n(DRY-RUN: tak ada file ditulis. Hapus --dry untuk menerapkan.)'
  : '\nLanjut: node scripts/benchmarkSweep.js --version=v1 --limit=1  →  node scripts/sensitivitasDashboard.js --version=v1');
