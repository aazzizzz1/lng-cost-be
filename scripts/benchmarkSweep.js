'use strict';
/**
 * ORCHESTRATOR benchmark menyeluruh LNG supply chain (bisa berjalan BERHARI-HARI, auto-resume).
 * Matriks: SUMBER × TUJUAN × TOPOLOGI × DEMAND(bertingkat) × TAHUN cuaca terburuk.
 *   - sumber   : Badak NGL Bontang, Tangguh LNG, Donggi Senoro LNG
 *   - tujuan   : seluruh Location type='plant' di NTB / NTT / Papua (otomatis dari DB)
 *   - topologi : point-to-point (per 1 tujuan) + milk-run / hub-spoke / hybrid (per WILAYAH, banyak tujuan)
 *   - demand   : 5,10,20,30,40,50,60,70,80,90,100,125,150,175,200 % dari profil RUPTL per-PLTMG (BBTUD @100%)
 *   - tahun    : 2013, 2017, 2022 (data cuaca 3-jam tersedia 2007+; dipilih tahun terganas per koridor rute)
 *   - kapal    : shortlist Layer 1 (53 kapal disaring penuh di L1, shortlist diuji di L2)
 *
 * Tiap kombinasi dijalankan di PROSES ANAK (benchmarkOne.js) → isolasi memori, resume otomatis.
 * Output per kombinasi: logs/benchmark/combos/<key>/ { combo.json, kpi.json, result.json, layer2-log.txt, *.xlsx }
 * Agregat: logs/benchmark/summary.csv (inkremental) + summary.xlsx (akhir) + manifest tersirat dari kpi.json.
 *
 * Pemakaian:
 *   node scripts/benchmarkSweep.js --dry-run         # cetak matriks + jumlah run + contoh body (TANPA menjalankan)
 *   node scripts/benchmarkSweep.js --limit=1         # jalankan 1 kombinasi dulu untuk validasi
 *   node scripts/benchmarkSweep.js                   # jalankan penuh (resume otomatis kombinasi yang sudah ada kpi.json)
 *   node scripts/benchmarkSweep.js --no-resume       # ulang semua
 *   node scripts/benchmarkSweep.js --no-excel        # lewati Excel per-kapal (lebih cepat/ringan)
 * Opsi: --years=2010,2019  --demand=5,10,...  --sources=..  --topos=..  --nominal=10  --sl=0.9  --out=path  --timeoutMin=120
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// ---------- CLI ----------
const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const DRY = flag('dry-run');
const RESUME = !flag('no-resume');
const NO_EXCEL = flag('no-excel');
const LIMIT = Number(opt('limit', 0)) || 0;
const TIMEOUT_MS = (Number(opt('timeoutMin', 180)) || 180) * 60 * 1000;
const MAX_RETRY = Number(opt('retries', 3)) || 3; // auto-retry HANYA saat crash/OOM/timeout (bukan hasil L2 yang sah)
// worker pool: combo paralel (tiap combo = 1 proses Node 1-thread). Default 1 = sekuensial (perilaku lama).
// Prioritas: --jobs=N (CLI) > env BENCH_JOBS > 1. Env dipakai agar `bench:all` (rantai v1&&v2&&...) ikut paralel
// via `$env:BENCH_JOBS=10; npm run bench:all`. Tiap job buka koneksi Prisma + decode window BATNAS (~100–200 MB)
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
// Tahun cuaca TERBURUK di KORIDOR rute kita (sumber→PLTMG, TERMASUK Arun→NT di V2), BUKAN seluruh grid!
// Dihitung scripts/weatherWorstYears.js (sel grid <=50 NM dari garis sumber→tiap PLTMG). Gabungan V2:
//   2022 = terganas gabungan (Hs #1 & angin #2), 2013 = angin #1 + Hs kuat (dominan NT),
//   2017 = Hs terganas koridor Papua. Trio stabil walau Arun dimasukkan.
// (history 3-jam hanya 2007-2026; 2004 tak ada.) Hitung ulang: node scripts/weatherWorstYears.js --all
const YEARS = opt('years', '2013,2017,2022').split(',').map((x) => x.trim()).filter(Boolean);
const DEMAND = opt('demand', '5,10,20,30,40,50,60,70,80,90,100,125,150,175,200').split(',').map(Number).filter((x) => x > 0);
// Dua paket seperti L1: v1 = TERKONTROL (3 sumber), v2 = KOMPREHENSIF (+ Arun LNG long-haul stress, NT saja).
// V2 mewarisi V1 otomatis (COMBOS_DIR dipakai bersama + resume): run v1 lalu v2 → v2 hanya menjalankan delta Arun.
const VERSION = (opt('version', 'v2') || 'v2').toLowerCase();
const VERSION_SOURCES = {
  v1: ['Badak NGL Bontang', 'Tangguh LNG', 'Donggi Senoro LNG'],
  v2: ['Badak NGL Bontang', 'Tangguh LNG', 'Donggi Senoro LNG', 'Arun LNG'],
};
const SOURCES = (opt('sources', '') ? opt('sources', '').split(',') : (VERSION_SOURCES[VERSION] || VERSION_SOURCES.v2)).map((x) => x.trim()).filter(Boolean);
const TOPOS = opt('topos', 'point-to-point,milk-run,hub-spoke,hybrid').split(',').map((x) => x.trim()).filter(Boolean);
// Lingkup point-to-point:
//   'node'    (default) → 1 combo per PLTMG (P2P-D 1-node, per lokasi) — dipakai analisis biaya per lokasi.
//   'network' (persis L1) → p2p se-JARINGAN (semua node wilayah dilayani kapal dedicated per node = P2P-D N-node),
//              berbagi scopeId dengan milk-run/hub-spoke → BERTANDING di Winner Matrix & Peta Fase seperti referensi L1.
const P2P_SCOPE = (opt('p2pScope', 'node') || 'node').toLowerCase();
// Sub-jaringan bertingkat (PERSIS L1): L1 menyapu ukuran jaringan 2/4/6/8 node untuk mengisi sumbu R_D (sebaran)
// pada Peta Fase. --subnetSizes=2,4,6,8 → tiap wilayah dibentuk jaringan top-N node (urut demand RUPTL desc, NESTED:
// top-2 ⊂ top-4 ⊂ ...). Kosong = nonaktif (jaringan wilayah penuh). Mode ini OTOMATIS p2p scope-network
// (P2P-D se-jaringan) agar semua topologi bertanding di tiap ukuran jaringan.
const SUBNET_SIZES = (opt('subnetSizes', '') || '').split(',').map((x) => parseInt(x, 10)).filter((n) => n >= 1);
const SUBNET_MODE = SUBNET_SIZES.length > 0;
const NOMINAL = Number(opt('nominal', 10)) || 10; // mmscfd per lokasi pada demand 100%
const SL_TARGET = Number(opt('sl', 0.8)) || 0.8; // target service level 80% (dapat ditimpa via --sl=0.9)
const OUT = path.resolve(opt('out', path.join(__dirname, '..', 'logs', 'benchmark')));
const COMBOS_DIR = path.join(OUT, 'combos');

// Wilayah untuk topologi milk-run/hub-spoke/hybrid (satu run menyinggahi banyak tujuan).
const REGIONS = [
  // NT = jaringan gabungan 8-node (persis skenario referensi L1 numNodes=8); dipilih via --regions=NT.
  { label: 'NT', provinces: ['Nusa Tenggara Barat', 'Nusa Tenggara Timur'] },
  { label: 'NTB', provinces: ['Nusa Tenggara Barat'] },
  { label: 'NTT', provinces: ['Nusa Tenggara Timur'] },
  { label: 'Papua', provinces: ['Papua', 'Papua Barat', 'Papua Tengah'] },
];
const GROUP_TOPOS = TOPOS.filter((t) => t !== 'point-to-point');
const DEST_PROVINCES = [...new Set(REGIONS.flatMap((r) => r.provinces))];
// Filter wilayah opsional: --regions=NTB,NTT (label REGIONS). Membatasi p2p (via provinsi) & topologi grup.
const ONLY_REGIONS = opt('regions', '') ? opt('regions', '').split(',').map((s) => s.trim()).filter(Boolean) : null;
const ACTIVE_REGIONS = ONLY_REGIONS ? REGIONS.filter((r) => ONLY_REGIONS.includes(r.label)) : REGIONS;
const REGION_PROVINCES = new Set(ACTIVE_REGIONS.flatMap((r) => r.provinces));

// Arun = long-haul stress HANYA ke Nusa Tenggara (persis L1 V2 "Arun-LongHaul"); sumber lain ke semua wilayah.
const SOURCE_PROVINCES = { 'Arun LNG': ['Nusa Tenggara Barat', 'Nusa Tenggara Timur'] };
const provincesFor = (source) => SOURCE_PROVINCES[source] || DEST_PROVINCES;

// Demand per-node RUPTL PLN 2025-2034 Tabel 5.174 (ARED 2028), satuan BBTUD pada 100% —
// sumber otoritatif: "Sensitivitas Layer 1/Rincian_Skenario_...FINAL.xlsx" sheet 01_Master_Lokasi_RUPTL.
// Engine membaca body.demand[nama] sebagai BBTUD (supplychainLayers.js demandOf→demandBbtud).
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
// GHV terminal (BTU/SCF) untuk konversi BBTUD→MMSCFD internal (sizing ORF) agar MMSCFD sama persis L1.
// Donggi Senoro memakai proxy properti Bontang (dicatat di Excel). Default 1050 bila sumber tak dikenal.
const TERMINAL_GHV = {
  'Badak NGL Bontang': 1133.4189,
  'Donggi Senoro LNG': 1133.4189,
  'Tangguh LNG': 1041.0921,
  'Arun LNG': 1099.3332,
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

function buildCombos(dests) {
  const byRegion = (label, allowed) => {
    const provs = REGIONS.find((r) => r.label === label).provinces;
    return dests.filter((d) => provs.includes(d.province) && allowed.includes(d.province)).map((d) => d.name);
  };
  const combos = [];
  const demandMap = (names, pct) => Object.fromEntries(names.map((n) => [n, demandAt(n, pct)]));
  let pct; // diisi di loop
  for (const source of SOURCES) {
    const heatingValue = TERMINAL_GHV[source] || null; // GHV per terminal sumber (BTU/SCF)
    const allowed = provincesFor(source);              // Arun → NT saja; sumber lain → semua wilayah
    // point-to-point per-NODE (lingkup 'node'): 1 PLTMG per run (analisis biaya per lokasi) —
    // hanya bila BUKAN sub-jaringan dan p2pScope=node.
    if (TOPOS.includes('point-to-point') && P2P_SCOPE === 'node' && !SUBNET_MODE) {
      for (const d of dests.filter((x) => allowed.includes(x.province) && REGION_PROVINCES.has(x.province))) {
        for (pct of DEMAND) for (const year of YEARS) {
          combos.push({ terminalName: source, heatingValue, groupLabel: d.name, scopeId: d.name, locations: [d.name], demand: { [d.name]: demandAt(d.name, pct) }, topology: 'point-to-point', demandPct: pct, year });
        }
      }
    }
    // Topologi se-JARINGAN: milk-run/hub-spoke/hybrid SELALU; point-to-point IKUT bila lingkup 'network'
    // ATAU mode sub-jaringan → P2P-D se-jaringan, scopeId=jaringan → BERTANDING lintas topologi (Winner Matrix L1).
    const NETWORK_TOPOS = ((P2P_SCOPE === 'network' || SUBNET_MODE) && TOPOS.includes('point-to-point'))
      ? ['point-to-point', ...GROUP_TOPOS] : GROUP_TOPOS;
    // Daftar jaringan per wilayah: mode normal = 1 jaringan penuh; mode sub-jaringan = top-N node bertingkat (R_D sweep).
    const networksOf = (regionLabel) => {
      const names = byRegion(regionLabel, allowed);
      if (!SUBNET_MODE) return names.length ? [{ scopeId: regionLabel, label: `${regionLabel}(${names.length})`, names }] : [];
      const sorted = [...names].sort((a, b) => (RUPTL_BBTUD[b] != null ? RUPTL_BBTUD[b] : NOMINAL) - (RUPTL_BBTUD[a] != null ? RUPTL_BBTUD[a] : NOMINAL));
      const nets = []; const seen = new Set();
      for (const sz of SUBNET_SIZES) {
        const n = Math.min(sz, sorted.length);
        if (n < 1 || seen.has(n)) continue; // skip ukuran duplikat (mis. 8 bila wilayah hanya 8)
        seen.add(n);
        nets.push({ scopeId: `${regionLabel}@${n}`, label: `${regionLabel}@${n}`, names: sorted.slice(0, n) });
      }
      return nets;
    };
    for (const topo of NETWORK_TOPOS) {
      for (const region of ACTIVE_REGIONS) {
        for (const net of networksOf(region.label)) {
          if (net.names.length < 1) continue;
          if (topo === 'hub-spoke' && net.names.length < 2) continue; // hub-spoke butuh ≥2 tujuan
          for (pct of DEMAND) for (const year of YEARS) {
            combos.push({ terminalName: source, heatingValue, groupLabel: net.label, scopeId: net.scopeId, locations: net.names, demand: demandMap(net.names, pct), topology: topo, demandPct: pct, year });
          }
        }
      }
    }
  }
  // scenarioId (Rule 3): identitas skenario TANPA topologi & kapal → kandidat lintas-topologi/kapal berbagi scenarioId (broad pool).
  return combos.map((c) => ({ ...c, comboKey: comboKeyOf(c), scenarioId: `${sanitize(c.terminalName)}__${sanitize(c.scopeId)}__d${c.demandPct}__y${c.year}` }));
}

const SUMMARY_COLS = ['comboKey', 'scenarioId', 'terminalName', 'groupLabel', 'topology', 'outputClass', 'demandPct', 'year', 'status', 'l2Status', 'passedLayer2',
  'l1BestVessel', 'l1CostUsdMmbtu', 'selectedVessel', 'l2CostUsdMmbtu', 'serviceLevelPct', 'serviceLevelTargetPct', 'fillRatePct',
  'vesselAvailPct', 'trips', 'reroutes', 'rerouteNm', 'shelters', 'shelterH', 'waitBerthH', 'stops', 'weatherDowntimeH',
  'funnelPool', 'l2Pass', 'l2FailSL', 'l2FailTOM', 'l2FailCompat', 'l2Err',
  'candidatesTested', 'candidatesAvailable', 'durationS', 'error'];

function csvRow(obj) { return SUMMARY_COLS.map((k) => { const v = obj[k]; return v == null ? '' : `"${String(v).replace(/"/g, '""')}"`; }).join(','); }

function runChild(dir) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'benchmarkOne.js'), dir], { cwd: path.join(__dirname, '..') });
    let kpiLine = null, stdoutBuf = '';
    const logStream = fs.createWriteStream(path.join(dir, 'stdout.log'));
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, TIMEOUT_MS);
    child.stdout.on('data', (b) => { const s = b.toString(); stdoutBuf += s; logStream.write(s); const m = s.split('\n').find((l) => l.startsWith('KPI ')); if (m) kpiLine = m.slice(4); });
    child.stderr.on('data', (b) => logStream.write(b));
    child.on('close', (code) => {
      clearTimeout(timer); logStream.end();
      let kpi = null;
      try { kpi = kpiLine ? JSON.parse(kpiLine) : JSON.parse(fs.readFileSync(path.join(dir, 'kpi.json'), 'utf8')); } catch (_) { /* */ }
      resolve({ code, kpi });
    });
  });
}

const FUNNEL_COLS = ['runUid', 'scenarioId', 'versionTag', 'outputClass', 'terminalName', 'scopeLabel', 'topology',
  'demandPct', 'year', 'vessel', 'l1Rank', 'l1CostUsdMmbtu', 'l2RawStatus', 'funnelStatus',
  'serviceLevelPct', 'serviceLevelTargetPct', 'fillRatePct', 'vesselAvailPct',
  'reroutes', 'rerouteNm', 'shelters', 'shelterH', 'waitBerthH', 'stops', 'weatherDowntimeH',
  'l2CostUsdMmbtu', 'selected', 'error'];

// Agregasi funnel broad-pool (Rule 1/2/3): kumpulkan semua funnel.jsonl per kombinasi → funnel.jsonl + funnel.csv global.
// Dibangun ulang dari file per-kombinasi (resume-safe, tanpa duplikat).
// Filter per paket: hanya baris dari sumber milik VERSION ini (v1 TANPA Arun walau combos dir sudah memuatnya).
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
      try { const r = JSON.parse(s); if (SRC_SET.has(r.terminalName)) out.push(r); } catch (_) { /* abaikan baris rusak */ }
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
        if (!SRC_SET.has(r.terminal)) continue;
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
  ws.autoFilter = { from: 'A1', to: `${String.fromCharCode(64 + SUMMARY_COLS.length)}1` };
  if (funnelRows && funnelRows.length) {
    const wf = wb.addWorksheet('Funnel L1-L2 (broad pool)');
    wf.addRow(FUNNEL_COLS);
    wf.getRow(1).font = { bold: true };
    for (const r of funnelRows) wf.addRow(FUNNEL_COLS.map((k) => r[k] ?? null));
    wf.columns.forEach((c) => { c.width = 15; });
    wf.autoFilter = { from: 'A1', to: `${String.fromCharCode(64 + FUNNEL_COLS.length)}1` };
  }
  await wb.xlsx.writeFile(path.join(OUT, `summary_${VERSION}.xlsx`));
}

(async () => {
  const prisma = require('../config/db');
  const dests = await loadDestinations(prisma);
  const combos = buildCombos(dests);
  const toRun = LIMIT > 0 ? combos.slice(0, LIMIT) : combos;

  console.log(`=== BENCHMARK SWEEP LNG SUPPLY CHAIN · PAKET ${VERSION.toUpperCase()} ${VERSION === 'v1' ? '(terkontrol)' : '(komprehensif +Arun NT)'} ===`);
  console.log(`Sumber   : ${SOURCES.join(' | ')}`);
  console.log(`Tujuan   : ${dests.length} lokasi (${DEST_PROVINCES.join(', ')})`);
  dests.forEach((d) => console.log(`           - ${d.name} [${d.province}]`));
  console.log(`Topologi : ${TOPOS.join(', ')}`);
  console.log(`Lingkup p2p: ${(P2P_SCOPE === 'network' || SUBNET_MODE) ? 'NETWORK (persis L1 — P2P-D se-jaringan, bertanding lintas topologi)' : 'NODE (per-PLTMG, 1 lokasi per run)'}`);
  console.log(`Wilayah  : ${ACTIVE_REGIONS.map((r) => r.label).join(', ')}`);
  if (SUBNET_MODE) console.log(`Sub-jaringan: ukuran ${SUBNET_SIZES.join('/')} node (top-N demand RUPTL, nested) → sweep R_D untuk Peta Fase L1`);
  console.log(`Demand % : ${DEMAND.join(', ')} (% dari profil RUPTL per-PLTMG; BBTUD @100%, fallback nominal ${NOMINAL})`);
  console.log(`Tahun    : ${YEARS.join(', ')}  |  target SL ${(SL_TARGET * 100).toFixed(0)}%`);
  const nScenarios = new Set(combos.map((c) => c.scenarioId)).size;
  console.log(`TOTAL kombinasi: ${combos.length}${LIMIT ? ` (dibatasi --limit=${LIMIT})` : ''}  ·  ${nScenarios} skenario (scenarioId)`);
  console.log(`Broad pool : tiap kombinasi menguji SEMUA kapal kandidat L1 di L2 → funnel per kapal (Rule 1/2/3 handoff)`);
  console.log(`Output   : ${OUT}`);

  if (DRY) {
    const sample = toRun[0];
    console.log('\n--- CONTOH 5 kombinasi pertama ---');
    toRun.slice(0, 5).forEach((c, i) => console.log(`${i + 1}. ${c.comboKey}  → locations: [${c.locations.join(', ')}] demand ${JSON.stringify(c.demand)}`));
    console.log('\n(DRY-RUN: tidak menjalankan engine. Jalankan tanpa --dry-run, atau --limit=1 untuk uji satu.)');
    if (sample) console.log('\nContoh timeHorizon kombinasi #1:', JSON.stringify({ startDate: `${sample.year}-01-01`, endDate: `${sample.year}-12-31` }));
    await prisma.$disconnect?.();
    return;
  }

  // Template body: scenario tersimpan terbaru → params engine (filling_pct, bog, harga, bathyEngine, dll).
  const tpl = await prisma.supplyChainScenario.findFirst({ orderBy: { id: 'desc' }, select: { params: true } });
  if (!tpl) { console.error('ERR: tidak ada SupplyChainScenario sebagai template. Jalankan minimal 1 skenario dari UI dulu.'); process.exit(2); }
  const baseParams = tpl.params || {};

  fs.mkdirSync(COMBOS_DIR, { recursive: true });
  const csvPath = path.join(OUT, `summary_${VERSION}.csv`);
  if (!fs.existsSync(csvPath)) fs.writeFileSync(csvPath, SUMMARY_COLS.join(',') + '\n');

  const allRows = [];
  // muat kembali baris lama (resume) dari kpi.json yang sudah ada
  let done = 0, failed = 0, finished = 0; const t0 = Date.now(); const durations = [];
  if (JOBS > 1) console.log(`Paralel : ${JOBS} job serentak (tiap combo = 1 proses Node 1-thread) · Prisma connection_limit=${CONN_LIMIT}/proses (~${(JOBS + 1) * CONN_LIMIT} koneksi total)\n`);

  // Proses 1 combo: resume-skip → tulis combo.json → jalankan (auto-retry) → catat csv. Aman dipanggil paralel:
  // tiap combo menulis folder sendiri, appendFileSync atomik per baris, dan semua bookkeeping JS 1-thread (hanya child yang paralel).
  async function processCombo(c, i) {
    const dir = path.join(COMBOS_DIR, c.comboKey);
    fs.mkdirSync(dir, { recursive: true });
    const kpiPath = path.join(dir, 'kpi.json');
    if (RESUME && fs.existsSync(kpiPath)) {
      try {
        const prev = JSON.parse(fs.readFileSync(kpiPath, 'utf8'));
        // SKIP hanya hasil SAH (OK / NO_SELECTION / L2_FAIL_* = output valid). Hasil CRASH (RUN_ERROR/NO_KPI)
        // JANGAN di-skip → jalankan ulang, supaya kegagalan transient (mis. koneksi DB) sembuh saat restart.
        if (prev.status !== 'RUN_ERROR' && prev.status !== 'NO_KPI') {
          console.log(`[${i + 1}/${toRun.length}] SKIP (sudah ada) ${c.comboKey}`);
          return { ...c, ...prev };
        }
        console.log(`[${i + 1}/${toRun.length}] ULANG (hasil lama ${prev.status}) ${c.comboKey}`);
      } catch (_) { /* kpi.json rusak → jalankan ulang */ }
    }
    fs.writeFileSync(path.join(dir, 'combo.json'), JSON.stringify({
      ...c, baseParams, serviceLevelTarget: SL_TARGET, noExcel: NO_EXCEL,
      timeHorizon: { startDate: `${c.year}-01-01`, endDate: `${c.year}-12-31` },
    }, null, 2));

    // ETA: rata-rata durasi × sisa combo ÷ jumlah job (wall-clock perkiraan dgn paralelisasi).
    const eta = durations.length ? `${((durations.reduce((a, b) => a + b, 0) / durations.length) * (toRun.length - finished) / JOBS / 60).toFixed(0)} mnt tersisa (est)` : '';
    console.log(`[${i + 1}/${toRun.length}] RUN ${c.comboKey} ... ${eta}`);
    // Auto-retry (seperti supervisor L1): ulang HANYA bila crash/OOM/timeout — bukan hasil L2 yang sah
    // (NO_SELECTION / service level gagal adalah output valid, tidak diulang).
    let code, kpi, attempt = 0;
    for (;;) {
      attempt++;
      ({ code, kpi } = await runChild(dir));
      const crashed = !kpi || code !== 0 || kpi.status === 'RUN_ERROR' || kpi.status === 'NO_KPI';
      if (!crashed || attempt > MAX_RETRY) break;
      console.log(`     ↻ retry ${attempt}/${MAX_RETRY} (crash/timeout · exit ${code})`);
    }
    if (kpi) { kpi.attempts = attempt; durations.push(kpi.durationS || 0); }
    const row = { ...c, ...(kpi || { status: 'NO_KPI', error: `exit ${code}`, attempts: attempt }) };
    fs.appendFileSync(csvPath, csvRow(row) + '\n');
    console.log(`     → ${row.status}${row.selectedVessel ? ` · kapal ${row.selectedVessel}` : ''}${row.serviceLevelPct != null ? ` · SL ${row.serviceLevelPct}%` : ''}${row.error ? ` · ${String(row.error).slice(0, 80)}` : ''} (${row.durationS || '?'}s)`);
    return row;
  }

  // Worker pool: hingga JOBS combo berjalan serentak; tiap worker ambil indeks berikutnya sampai habis.
  let nextIdx = 0;
  async function worker() {
    for (;;) {
      const i = nextIdx++;
      if (i >= toRun.length) return;
      const row = await processCombo(toRun[i], i);
      allRows.push(row);
      finished++;
      if (row.status === 'OK') done++; else failed++;
    }
  }
  await Promise.all(Array.from({ length: Math.min(JOBS, toRun.length) || 1 }, () => worker()));

  const funnelRows = aggregateFunnel();
  const nL1 = aggregateL1Schema();
  try { await writeSummaryXlsx(allRows, funnelRows); } catch (e) { console.error('Gagal tulis summary.xlsx:', e.message); }
  const passUid = funnelRows.filter((r) => r.funnelStatus === 'L2_PASS').length;
  console.log(`\nSELESAI. ${done} sukses, ${failed} gagal, total ${(((Date.now() - t0) / 3600000)).toFixed(2)} jam.`);
  console.log(`Broad pool funnel: ${funnelRows.length} kandidat (kapal×topologi) → ${passUid} lolos L2.`);
  console.log(`Ringkasan: ${csvPath}\n           ${path.join(OUT, `summary_${VERSION}.xlsx`)}\n           ${path.join(OUT, `funnel_${VERSION}.csv`)} / funnel_${VERSION}.jsonl`);
  console.log(`Buat dashboard 7-tab: node scripts/benchmarkReport.js`);
  console.log(`JSONL skema-L1 (paket ${VERSION.toUpperCase()}): ${path.join(OUT, `results_l2_${VERSION}.jsonl`)} (${nL1} baris)`);
  console.log(`  → dashboard gaya L1: node scripts/sensitivitasDashboard.js --version=${VERSION}`);
  if (VERSION === 'v1') console.log(`  → lanjut paket komprehensif: node scripts/benchmarkSweep.js --version=v2  (mewarisi V1, hanya jalankan delta Arun)`);
  await prisma.$disconnect?.();
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(1); });
