'use strict';
/**
 * ORCHESTRATOR uji sensitivitas Layer 1 → Layer 2 (berjalan lama, auto-resume). Satu-satunya jalur benchmark: logs/benchmark_l1.
 * Matriks: SUMBER × JARINGAN × TOPOLOGI × DEMAND × TAHUN cuaca, lingkup jaringan persis sensitivitas Layer 1.
 *   - sumber   : --version memilih paket sumber (default 'tangguh' = Tangguh LNG saja), atau --sources=..
 *   - jaringan : top-N PLTMG menurut demand RUPTL (NT@2 ⊂ NT@4 ⊂ NT@6 ⊂ NT@8); semua topologi bertanding di jaringan yang sama
 *   - topologi : point-to-point, milk-run, hub-spoke, hybrid
 *   - demand   : % dari profil RUPTL per PLTMG (BBTUD) → dikonversi ke MMSCFD dengan GHV terminal pemuat, satuan yang dibaca engine
 *   - tahun    : 2008 (terberat Tangguh–Nusa Tenggara), 2013, 2017, 2022; tahun lain lewat --years=
 *   - kapal    : 100 rancangan termurah Layer 1 (--top=) diuji di Layer 2 memakai rancangan Layer 1 (tangki, urutan singgah, hub, feeder)
 * Tiap kandidat disimulasikan dua kali: laut tenang dan cuaca nyata. Selisihnya = penurunan service level karena cuaca.
 *
 * Tiap job memakai satu proses pekerja (benchmarkOne.js) yang mengerjakan banyak kombinasi. Hasil yang dibuat logika Layer 2 versi lain otomatis dijalankan ulang
 * dan tidak ikut agregat (logicVersion di kpi.json / funnel.jsonl).
 * Output: <out>/combos/<key>/{combo,kpi,result}.json, funnel.jsonl, l1schema.jsonl; agregat <out>/{summary,funnel,results_l2}_<version>.*
 *
 * Pemakaian:
 *   node scripts/benchmarkSweep.js --dry-run         # cetak matriks tanpa menjalankan
 *   node scripts/benchmarkSweep.js --limit=1         # validasi satu kombinasi
 *   node scripts/benchmarkSweep.js --jobs=10         # penuh (resume otomatis)
 *   node scripts/benchmarkSweep.js --aggregate-only  # susun ulang agregat dari kombinasi yang sudah ada
 * Opsi: --version= --sources= --regions=NT --topos= --subnetSizes=2,4,6,8 --demand= --years= --sl=0.8 --top=100 --hubBuffer=1 --out= --no-resume --excel --timeoutMin=
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { BASE_PARAMS, horizonOf } = require('./benchmarkBase');

// ---------- CLI ----------
const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const DRY = flag('dry-run');
const RESUME = !flag('no-resume');
const NO_EXCEL = !flag('excel'); // Excel per kapal berat (ribuan file); aktifkan hanya bila perlu
const AGGREGATE_ONLY = flag('aggregate-only');
const LIMIT = Number(opt('limit', 0)) || 0;
const TIMEOUT_MS = (Number(opt('timeoutMin', 180)) || 180) * 60 * 1000;
const MAX_RETRY = Number(opt('retries', 3)) || 3; // auto-retry HANYA saat crash/OOM/timeout (bukan hasil L2 yang sah)
// worker pool: combo paralel (tiap combo = 1 proses Node 1-thread). Default 1 = sekuensial (perilaku lama).
// Prioritas: --jobs=N (CLI) > env BENCH_JOBS > 1. Env dipakai agar setiap perintah bench:l1 bisa diatur paralelnya
// Tiap job buka koneksi Prisma + decode window BATNAS (~100–200 MB)
// sendiri; pilih <= jumlah core FISIK & sisakan RAM.
const JOBS = Math.max(1, Number(opt('jobs', process.env.BENCH_JOBS || 1)) || 1);
// Batasi pool koneksi Prisma per PROSES. Default pool Prisma = 2×core+1 (~21 koneksi); dgn JOBS proses
// paralel, JOBS×21 cepat menembus max_connections Postgres (default 100) → error "Too many database connections".
// Dgn connection_limit kecil, total ≈ (JOBS+1)×CONN_LIMIT. CLI --connLimit=N > env BENCH_CONN_LIMIT > 5.
// Diterapkan ke DATABASE_URL di process.env SEBELUM require('../config/db') & sebelum spawn → parent + semua anak
// (anak warisi process.env; dotenv default tidak menimpa env yg sudah ada) pakai pool kecil yang sama.
const CONN_LIMIT = Math.max(1, Number(opt('connLimit', process.env.BENCH_CONN_LIMIT || 5)) || 5);
if (process.env.DATABASE_URL && !/[?&]connection_limit=/.test(process.env.DATABASE_URL)) {
  const sep = process.env.DATABASE_URL.includes('?') ? '&' : '?';
  process.env.DATABASE_URL = `${process.env.DATABASE_URL}${sep}connection_limit=${CONN_LIMIT}&pool_timeout=30`;
}
// 2013, 2017, 2022 sama dengan matriks Bontang; 2008 = tahun terberat koridor Tangguh–Nusa Tenggara.
// Hitung ulang peringkat tahun: npm run bench:l1:weather-years
const YEARS = opt('years', '2008,2013,2017,2022').split(',').map((x) => x.trim()).filter(Boolean);
const DEMAND = opt('demand', '5,10,20,30,40,50,60,70,80,90,100,125,150,175,200').split(',').map(Number).filter((x) => x > 0);
// Paket sumber; namanya menjadi akhiran file agregat (funnel_<version>.csv, results_l2_<version>.jsonl).
const VERSION = (opt('version', 'tangguh') || 'tangguh').toLowerCase();
const VERSION_SOURCES = {
  tangguh: ['Tangguh LNG'],
  badak: ['Badak NGL Bontang'],
  v1: ['Badak NGL Bontang', 'Tangguh LNG', 'Donggi Senoro LNG'],
  v2: ['Badak NGL Bontang', 'Tangguh LNG', 'Donggi Senoro LNG', 'Arun LNG'],
};
if (!VERSION_SOURCES[VERSION] && !opt('sources', '')) { console.error(`--version=${VERSION} tidak dikenal (${Object.keys(VERSION_SOURCES).join(', ')}); untuk nama bebas sertakan --sources=`); process.exit(2); }
const SOURCES = (opt('sources', '') ? opt('sources', '').split(',') : VERSION_SOURCES[VERSION]).map((x) => x.trim()).filter(Boolean);
const TOPOS = opt('topos', 'point-to-point,milk-run,hub-spoke,hybrid').split(',').map((x) => x.trim()).filter(Boolean);
// Ukuran jaringan seperti Layer 1: top-N PLTMG urut demand RUPTL, bertingkat (NT@2 ⊂ NT@4 ⊂ ...).
const SUBNET_SIZES = opt('subnetSizes', '2,4,6,8').split(',').map((x) => parseInt(x, 10)).filter((n) => n >= 1);
const NOMINAL = Number(opt('nominal', 10)) || 10; // BBTUD per lokasi pada demand 100% bila tidak ada di RUPTL
const SL_TARGET = Number(opt('sl', 0.8)) || 0.8; // target service level 80% (dapat ditimpa via --sl=0.9)
// Cadangan tangki hub (kargo feeder, hanya hub-spoke): bawaan 1 seperti aplikasi. --hubBuffer=0 = tangki hub Layer 1 apa adanya, folder terpisah.
const HUB_BUFFER = Math.min(3, Math.max(0, Number(opt('hubBuffer', 1))));
// Jumlah rancangan termurah Layer 1 yang diuji per kombinasi. Selain 100, hasilnya masuk folder terpisah.
const TOP_N = Math.min(200, Math.max(20, Math.floor(Number(opt('top', 100))) || 100));
const RSS_LIMIT_MB = Number(opt('rssLimitMb', 2500)) || 2500; // proses pekerja diganti di atas batas ini
const OUT = path.resolve(opt('out', path.join(__dirname, '..', 'logs', `benchmark_l1${HUB_BUFFER === 1 ? '' : `_hub${HUB_BUFFER}`}${TOP_N === 100 ? '' : `_top${TOP_N}`}`)));
const COMBOS_DIR = path.join(OUT, 'combos');
let LOGIC_VERSION = null; // diisi saat mulai (memuat modul engine butuh DATABASE_URL di atas)

// Wilayah: satu run melayani seluruh PLTMG jaringannya.
const REGIONS = [
  // NT = jaringan gabungan 8-node (persis skenario referensi L1 numNodes=8); dipilih via --regions=NT.
  { label: 'NT', provinces: ['Nusa Tenggara Barat', 'Nusa Tenggara Timur'] },
  { label: 'NTB', provinces: ['Nusa Tenggara Barat'] },
  { label: 'NTT', provinces: ['Nusa Tenggara Timur'] },
  { label: 'Papua', provinces: ['Papua', 'Papua Barat', 'Papua Tengah'] },
];
const DEST_PROVINCES = [...new Set(REGIONS.flatMap((r) => r.provinces))];
// Wilayah yang diuji: --regions=NT (default) | NTB | NTT | Papua, boleh lebih dari satu.
const ONLY_REGIONS = opt('regions', 'NT').split(',').map((s) => s.trim()).filter(Boolean);
const ACTIVE_REGIONS = REGIONS.filter((r) => ONLY_REGIONS.includes(r.label));


// Arun = long-haul stress HANYA ke Nusa Tenggara (persis L1 V2 "Arun-LongHaul"); sumber lain ke semua wilayah.
const SOURCE_PROVINCES = { 'Arun LNG': ['Nusa Tenggara Barat', 'Nusa Tenggara Timur'] };
const provincesFor = (source) => SOURCE_PROVINCES[source] || DEST_PROVINCES;

// Demand per-node RUPTL PLN 2025-2034 Tabel 5.174 (ARED 2028), satuan BBTUD pada 100% —
// sumber otoritatif: "Sensitivitas Layer 1/Rincian_Skenario_...FINAL.xlsx" sheet 01_Master_Lokasi_RUPTL.
// benchmarkOne.js mengubahnya ke MMSCFD (GHV terminal pemuat) karena engine membaca body.demand dalam MMSCFD.
// Node di luar daftar ini jatuh ke NOMINAL (flat) sebagai pengaman.
const RUPTL_BBTUD = {
  // Nusa Tenggara (8 node, total 78,70)
  'MPP Jeranjang (Lombok Peaker)': 29.8,
  'PLTMG Sumbawa': 21.1,
  'PLTMG Bima': 5.3,
  'PLTMG Rangko (Flores)': 5.4,
  'PLTMG Waingapu': 5.5,
  'PLTMG Maumere': 4.9,
  'PLTMG Kupang': 5.6,
  'PLTMG Alor': 1.1,
  // Papua (4 node, total 30,90)
  'PLTMG Jayapura': 18.0,
  'PLTMG Manokwari': 6.2,
  'PLTMG Nabire': 3.4,
  'PLTMG Biak': 3.3,
};
const demandAt = (name, pct) => +(((RUPTL_BBTUD[name] != null ? RUPTL_BBTUD[name] : NOMINAL) * pct) / 100).toFixed(4);

const sanitize = (s) => String(s).replace(/[^\w.-]+/g, '_');
const comboKeyOf = (c) => [sanitize(c.terminalName), sanitize(c.groupLabel), c.topology, `d${c.demandPct}`, `y${c.year}`].join('__');

async function loadDestinations(prisma) {
  const rows = await prisma.location.findMany({
    where: { type: 'plant', province: { in: DEST_PROVINCES } },
    select: { name: true, province: true },
    orderBy: [{ province: 'asc' }, { name: 'asc' }],
  });
  // Hanya node demand RUPTL resmi (RUPTL_BBTUD) — buang entri non-demand spt "ORU Papua High/Low".
  const known = rows.filter((r) => RUPTL_BBTUD[r.name] != null);
  const skipped = rows.filter((r) => RUPTL_BBTUD[r.name] == null).map((r) => r.name);
  if (skipped.length) console.log(`  (dilewati ${skipped.length} lokasi non-demand RUPTL: ${skipped.join(', ')})`);
  return known;
}

function networksOf(dests, region, allowed) {
  const demandOf = (n) => (RUPTL_BBTUD[n] != null ? RUPTL_BBTUD[n] : NOMINAL);
  const names = dests.filter((d) => region.provinces.includes(d.province) && allowed.includes(d.province)).map((d) => d.name).sort((a, b) => demandOf(b) - demandOf(a));
  const sizes = [...new Set(SUBNET_SIZES.map((sz) => Math.min(sz, names.length)))].filter((n) => n >= 1);
  return sizes.map((n) => ({ scopeId: `${region.label}@${n}`, names: names.slice(0, n) }));
}

function buildCombos(dests) {
  const combos = [];
  for (const source of SOURCES) for (const topology of TOPOS) for (const region of ACTIVE_REGIONS) for (const net of networksOf(dests, region, provincesFor(source))) {
    if (topology === 'hub-spoke' && net.names.length < 2) continue; // hub-spoke butuh ≥2 tujuan
    for (const demandPct of DEMAND) for (const year of YEARS) {
      combos.push({
        terminalName: source, groupLabel: net.scopeId, scopeId: net.scopeId, locations: net.names, topology, demandPct, year,
        demandBbtud: Object.fromEntries(net.names.map((n) => [n, demandAt(n, demandPct)])),
      });
    }
  }
  // scenarioId tanpa topologi & kapal → kandidat semua topologi bertanding dalam satu skenario
  return combos.map((c) => ({ ...c, comboKey: comboKeyOf(c), scenarioId: `${sanitize(c.terminalName)}__${sanitize(c.scopeId)}__d${c.demandPct}__y${c.year}` }));
}

const SUMMARY_COLS = ['comboKey', 'scenarioId', 'terminalName', 'groupLabel', 'topology', 'outputClass', 'demandPct', 'year', 'status', 'l2Status', 'passedLayer2',
  'l1BestVessel', 'l1CostUsdMmbtu', 'selectedVessel', 'l2CostUsdMmbtu', 'serviceLevelPct', 'serviceLevelTargetPct', 'fillRatePct',
  'vesselAvailPct', 'trips', 'reroutes', 'rerouteNm', 'shelters', 'shelterH', 'waitBerthH', 'stops', 'weatherDowntimeH',
  'calmServiceLevelPct', 'weatherSlDropPct', 'shelterHPerShip', 'downtimePctFleet', 'logicVersion',
  'funnelPool', 'l2Pass', 'l2FailSL', 'l2FailTOM', 'l2FailCompat', 'l2FailTank', 'l2Err',
  'candidatesTested', 'candidatesAvailable', 'durationS', 'error'];

function csvRow(obj) { return SUMMARY_COLS.map((k) => { const v = obj[k]; return v == null ? '' : `"${String(v).replace(/"/g, '""')}"`; }).join(','); }

/** Satu slot paralel = satu proses pekerja yang tetap hidup; diganti bila macet, mati, atau memorinya melewati RSS_LIMIT_MB. */
function createSlot() {
  let child = null;
  const stop = () => { const c = child; child = null; if (c) c.kill('SIGKILL'); };
  const run = (dir) => new Promise((resolve) => {
    if (!child) child = fork(path.join(__dirname, 'benchmarkOne.js'), ['--worker'], { cwd: path.join(__dirname, '..'), silent: true });
    const c = child; let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); c.removeAllListeners('message'); c.removeAllListeners('exit'); resolve(r); };
    const timer = setTimeout(() => { stop(); finish({ code: 'timeout', kpi: null }); }, TIMEOUT_MS);
    c.once('message', ({ kpi, rssMb }) => { if (rssMb > RSS_LIMIT_MB) stop(); finish({ code: kpi.status === 'RUN_ERROR' ? 1 : 0, kpi }); });
    c.once('exit', (code) => { if (child === c) child = null; finish({ code: code ?? 'mati', kpi: null }); });
    c.stdout?.resume(); c.stderr?.resume();
    c.send({ dir });
  });
  return { run, stop };
}

const FUNNEL_COLS = ['runUid', 'scenarioId', 'logicVersion', 'outputClass', 'terminalName', 'scopeLabel', 'numNodes', 'topology', 'designTopology',
  'demandPct', 'demandBbtud', 'year', 'vessel', 'capacityM3', 'units', 'hub', 'feeders', 'hubStorageM3', 'hubBufferM3', 'hubBufferUsdMmbtu', 'tankTotalM3', 'tankCoverDays',
  'l1Rank', 'l1CostUsdMmbtu', 'l1ServiceLevelPct', 'calmServiceLevelPct', 'serviceLevelPct', 'energyServiceLevelPct', 'weatherSlDropPct', 'serviceLevelTargetPct',
  'l2RawStatus', 'funnelStatus', 'tankEmptyN', 'tankEmptyAt', 'weakestSite', 'fillRatePct', 'supplyAvailabilityPct', 'vesselAvailPct', 'utilizationPct', 'idleWeatherPct', 'idleOperationalPct', 'idleUsd', 'blackoutSiteH', 'blackoutUsdModerate',
  'shelterH', 'shelterHPerShip', 'shelterPctSea', 'downtimePctFleet', 'weatherDowntimeH', 'waitBerthH', 'stops', 'shelters', 'reroutes', 'rerouteNm', 'maxHs',
  'l2CostUsdMmbtu', 'selected', 'error'];

// Hasil dari logika Layer 2 versi lain tidak dicampur ke agregat.
const isCurrent = (r) => r.logicVersion === LOGIC_VERSION;
let staleSkipped = 0;

// Agregasi funnel broad-pool (Rule 1/2/3): kumpulkan semua funnel.jsonl per kombinasi → funnel.jsonl + funnel.csv global.
// Dibangun ulang dari file per-kombinasi (resume-safe, tanpa duplikat).
// Filter per paket: hanya baris dari sumber milik paket ini walau folder combos memuat paket lain.
const SRC_SET = new Set(SOURCES);

// Tulis baris JSONL/CSV bertahap agar tak kena RangeError "Invalid string length"
// (Array.join jadi satu string >~512MB saat broad-pool 540+ combo menghasilkan ribuan baris besar).
function writeLinesStreaming(filePath, lines) {
  const fd = fs.openSync(filePath, 'w');
  try {
    let buf = '';
    for (let i = 0; i < lines.length; i++) {
      buf += lines[i] + '\n';
      if (buf.length >= 8 * 1024 * 1024) { fs.writeSync(fd, buf); buf = ''; }
    }
    if (buf) fs.writeSync(fd, buf);
  } finally { fs.closeSync(fd); }
}
function aggregateFunnel() {
  const out = [];
  if (!fs.existsSync(COMBOS_DIR)) return out;
  for (const key of fs.readdirSync(COMBOS_DIR)) {
    const f = path.join(COMBOS_DIR, key, 'funnel.jsonl');
    if (!fs.existsSync(f)) continue;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const s = line.trim(); if (!s) continue;
      try { const r = JSON.parse(s); if (!SRC_SET.has(r.terminalName)) continue; if (isCurrent(r)) out.push(r); else staleSkipped++; } catch (_) { /* abaikan baris rusak */ }
    }
  }
  const jsonlPath = path.join(OUT, `funnel_${VERSION}.jsonl`);
  writeLinesStreaming(jsonlPath, out.map((x) => JSON.stringify(x)));
  const csvPath = path.join(OUT, `funnel_${VERSION}.csv`);
  const esc = (v) => v == null ? '' : `"${String(v).replace(/"/g, '""')}"`;
  writeLinesStreaming(csvPath, [FUNNEL_COLS.join(','), ...out.map((r) => FUNNEL_COLS.map((k) => esc(r[k])).join(','))]);
  return out;
}

// Agregasi JSONL skema-Layer1: kumpulkan l1schema.jsonl per kombinasi → results_l2.jsonl global.
// Skema baris IDENTIK dengan hasil Layer 1 (Sensitivitas_Layer1/data/results_v2.jsonl) agar bisa langsung
// diolah generator Python L1 (04_analyze_results.py + 05_build_charts_and_dashboard.py --version l2).
function aggregateL1Schema() {
  if (!fs.existsSync(COMBOS_DIR)) return 0;
  // Stream langsung ke file (tanpa menumpuk semua baris di RAM) — results_l2 skema-L1 bisa >1GB di broad-pool besar.
  const p = path.join(OUT, `results_l2_${VERSION}.jsonl`);
  const fd = fs.openSync(p, 'w');
  let count = 0, buf = '';
  try {
    for (const key of fs.readdirSync(COMBOS_DIR)) {
      const f = path.join(COMBOS_DIR, key, 'l1schema.jsonl');
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const s = line.trim(); if (!s) continue;
        let r; try { r = JSON.parse(s); } catch (_) { continue; } // abaikan baris rusak
        if (!SRC_SET.has(r.terminal) || !isCurrent(r)) continue;
        count++;
        if (r.fullMetricsJson != null) r.fullMetricsJson = null; // buang payload sim berat (~215KB/baris) dari data lama — tak dipakai Python, cegah agregat >512MB
        buf += JSON.stringify({ ...r, id: r.id ?? String(count) }) + '\n';
        if (buf.length >= 8 * 1024 * 1024) { fs.writeSync(fd, buf); buf = ''; }
      }
    }
    if (buf) fs.writeSync(fd, buf);
  } finally { fs.closeSync(fd); }
  return count;
}

async function writeSummaryXlsx(rows, funnelRows) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Ringkasan');
  ws.addRow(SUMMARY_COLS);
  ws.getRow(1).font = { bold: true };
  for (const r of rows) ws.addRow(SUMMARY_COLS.map((k) => r[k] ?? null));
  ws.columns.forEach((c) => { c.width = 16; });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: SUMMARY_COLS.length } };
  if (funnelRows && funnelRows.length) {
    const wf = wb.addWorksheet('Funnel L1-L2 (broad pool)');
    wf.addRow(FUNNEL_COLS);
    wf.getRow(1).font = { bold: true };
    for (const r of funnelRows) wf.addRow(FUNNEL_COLS.map((k) => r[k] ?? null));
    wf.columns.forEach((c) => { c.width = 15; });
    wf.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: FUNNEL_COLS.length } };
  }
  await wb.xlsx.writeFile(path.join(OUT, `summary_${VERSION}.xlsx`));
}

function readKpi(c) {
  try { return { ...c, ...JSON.parse(fs.readFileSync(path.join(COMBOS_DIR, c.comboKey, 'kpi.json'), 'utf8')) }; } catch (_) { return null; }
}

/** Susun agregat paket ini dari folder combos: ringkasan, funnel per kandidat, dan JSONL skema Layer 1. */
async function finish(rows) {
  const current = rows.filter((r) => isCurrent(r) || r.status === 'NO_KPI' || r.status === 'RUN_ERROR');
  const csvPath = path.join(OUT, `summary_${VERSION}.csv`);
  writeLinesStreaming(csvPath, [SUMMARY_COLS.join(','), ...current.map(csvRow)]);
  const funnelRows = aggregateFunnel();
  const nL1 = aggregateL1Schema();
  try { await writeSummaryXlsx(current, funnelRows); } catch (e) { console.error('Gagal tulis summary.xlsx:', e.message); }
  const pass = funnelRows.filter((r) => r.funnelStatus === 'L2_PASS').length;
  console.log(`\nAgregat ${VERSION}: ${current.length} kombinasi, ${funnelRows.length} kandidat → ${pass} lolos Layer 2, ${nL1} baris skema Layer 1.`);
  if (staleSkipped) console.log(`  ${staleSkipped} kandidat dari logika lama TIDAK diikutkan (jalankan sweep lagi untuk memperbaruinya).`);
  console.log(`  ${csvPath}\n  ${path.join(OUT, `funnel_${VERSION}.csv`)}`);
  console.log(`Lanjut: npm run bench:l1:report  lalu  npm run bench:l1:dashboard`);
}

(async () => {
  const prisma = require('../config/db');
  LOGIC_VERSION = require('../services/layered/tom/layer2Operability').LAYER2_LOGIC_VERSION;
  const dests = await loadDestinations(prisma);
  const combos = buildCombos(dests);
  const toRun = LIMIT > 0 ? combos.slice(0, LIMIT) : combos;

  console.log(`=== BENCHMARK SWEEP LNG SUPPLY CHAIN · PAKET ${VERSION.toUpperCase()} · ${LOGIC_VERSION} ===`);
  console.log(`Sumber   : ${SOURCES.join(' | ')}`);
  console.log(`Tujuan   : ${dests.length} lokasi (${DEST_PROVINCES.join(', ')})`);
  dests.forEach((d) => console.log(`           - ${d.name} [${d.province}]`));
  console.log(`Topologi : ${TOPOS.join(', ')}`);
  console.log(`Wilayah  : ${ACTIVE_REGIONS.map((r) => r.label).join(', ')}`);
  console.log(`Jaringan : ${SUBNET_SIZES.join('/')} PLTMG terbesar (bertingkat); semua topologi bertanding di jaringan yang sama`);
  console.log(`Demand % : ${DEMAND.join(', ')} (% dari profil RUPTL per PLTMG, BBTUD)`);
  console.log(`Tahun    : ${YEARS.join(', ')}  |  target SL ${(SL_TARGET * 100).toFixed(0)}%`);
  const nScenarios = new Set(combos.map((c) => c.scenarioId)).size;
  console.log(`TOTAL kombinasi: ${combos.length}${LIMIT ? ` (dibatasi --limit=${LIMIT})` : ''}  ·  ${nScenarios} skenario (scenarioId)`);
  console.log(`Broad pool : tiap kombinasi menguji ${TOP_N} rancangan termurah L1 di L2 → funnel per kapal (Rule 1/2/3 handoff)`);
  console.log(`Output   : ${OUT}`);

  if (DRY) {
    const sample = toRun[0];
    console.log('\n--- CONTOH 5 kombinasi pertama ---');
    toRun.slice(0, 5).forEach((c, i) => console.log(`${i + 1}. ${c.comboKey}  → locations: [${c.locations.join(', ')}] demand ${JSON.stringify(c.demandBbtud)} BBTUD`));
    console.log('\n(DRY-RUN: tidak menjalankan engine. Jalankan tanpa --dry-run, atau --limit=1 untuk uji satu.)');
    if (sample) console.log('\nContoh timeHorizon kombinasi #1:', JSON.stringify(horizonOf(sample.year)));
    await prisma.$disconnect?.();
    return;
  }

  if (AGGREGATE_ONLY) { await finish(combos.map((c) => readKpi(c)).filter(Boolean)); await prisma.$disconnect?.(); return; }

  fs.mkdirSync(COMBOS_DIR, { recursive: true });

  const allRows = [];
  // muat kembali baris lama (resume) dari kpi.json yang sudah ada
  let done = 0, failed = 0, finished = 0; const t0 = Date.now(); const durations = [];
  if (JOBS > 1) console.log(`Paralel : ${JOBS} job serentak (tiap combo = 1 proses Node 1-thread) · Prisma connection_limit=${CONN_LIMIT}/proses (~${(JOBS + 1) * CONN_LIMIT} koneksi total)\n`);

  // Proses 1 combo: resume-skip → tulis combo.json → jalankan (auto-retry) → catat csv. Aman dipanggil paralel:
  // tiap combo menulis folder sendiri dan semua bookkeeping JS 1-thread (hanya child yang paralel).
  async function processCombo(c, i, slot) {
    const dir = path.join(COMBOS_DIR, c.comboKey);
    fs.mkdirSync(dir, { recursive: true });
    const kpiPath = path.join(dir, 'kpi.json');
    if (RESUME && fs.existsSync(kpiPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(kpiPath, 'utf8'));
        // SKIP hanya hasil SAH (OK / NO_SELECTION / L2_FAIL_* = output valid). Hasil CRASH (RUN_ERROR/NO_KPI)
        // JANGAN di-skip → jalankan ulang, supaya kegagalan transient (mis. koneksi DB) sembuh saat restart.
        if (prev.status !== 'RUN_ERROR' && prev.status !== 'NO_KPI' && isCurrent(prev)) {
          console.log(`[${i + 1}/${toRun.length}] SKIP (sudah ada) ${c.comboKey}`);
          return { ...c, ...prev };
        }
        console.log(`[${i + 1}/${toRun.length}] ULANG (${isCurrent(prev) ? prev.status : `logika lama ${prev.logicVersion || 'tanpa versi'}`}) ${c.comboKey}`);
      } catch (_) { /* kpi.json rusak → jalankan ulang */ }
    }
    for (const f of ['funnel.jsonl', 'l1schema.jsonl', 'kpi.json', 'error.txt', 'infeasible.txt']) fs.rmSync(path.join(dir, f), { force: true }); // sisa run lama
    fs.writeFileSync(path.join(dir, 'combo.json'), JSON.stringify({
      ...c, logicVersion: LOGIC_VERSION, hubBuffer: HUB_BUFFER, topN: TOP_N, baseParams: BASE_PARAMS, serviceLevelTarget: SL_TARGET, noExcel: NO_EXCEL,
      timeHorizon: horizonOf(c.year),
    }, null, 2));

    // ETA: rata-rata durasi × sisa combo ÷ jumlah job (wall-clock perkiraan dgn paralelisasi).
    const eta = durations.length ? `${((durations.reduce((a, b) => a + b, 0) / durations.length) * (toRun.length - finished) / JOBS / 60).toFixed(0)} mnt tersisa (est)` : '';
    console.log(`[${i + 1}/${toRun.length}] RUN ${c.comboKey} ... ${eta}`);
    // Auto-retry (seperti supervisor L1): ulang HANYA bila crash/OOM/timeout — bukan hasil L2 yang sah
    // (NO_SELECTION / service level gagal adalah output valid, tidak diulang).
    let code, kpi, attempt = 0;
    for (;;) {
      attempt++;
      ({ code, kpi } = await slot.run(dir));
      const crashed = !kpi || code !== 0 || kpi.status === 'RUN_ERROR' || kpi.status === 'NO_KPI';
      if (!crashed || attempt > MAX_RETRY) break;
      console.log(`     ↻ retry ${attempt}/${MAX_RETRY} (crash/timeout · exit ${code})`);
    }
    if (kpi) { kpi.attempts = attempt; durations.push(kpi.durationS || 0); }
    const row = { ...c, ...(kpi || { status: 'NO_KPI', error: `exit ${code}`, attempts: attempt }) };
    console.log(`     → ${row.status}${row.selectedVessel ? ` · kapal ${row.selectedVessel}` : ''}${row.serviceLevelPct != null ? ` · SL ${row.serviceLevelPct}%` : ''}${row.error ? ` · ${String(row.error).slice(0, 80)}` : ''} (${row.durationS || '?'}s)`);
    return row;
  }

  // Worker pool: hingga JOBS combo berjalan serentak; tiap worker ambil indeks berikutnya sampai habis.
  let nextIdx = 0;
  async function worker() {
    const slot = createSlot();
    for (;;) {
      const i = nextIdx++;
      if (i >= toRun.length) { slot.stop(); return; }
      const row = await processCombo(toRun[i], i, slot);
      allRows.push(row);
      finished++;
      if (row.status === 'OK') done++; else failed++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(JOBS, toRun.length) || 1 }, () => worker()));

  await finish(allRows);
  console.log(`\nSELESAI. ${done} sukses, ${failed} tanpa pemenang/gagal, total ${(((Date.now() - t0) / 3600000)).toFixed(2)} jam.`);
  await prisma.$disconnect?.();
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
