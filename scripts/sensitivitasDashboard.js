'use strict';
/**
 * Dashboard sensitivitas gaya Layer 1 di atas hasil sweep Layer 2 — per PAKET sweep (default 'tangguh').
 * 1) salin logs/benchmark_l1/results_l2_<ver>.jsonl → "<SENS_ROOT>/data/results_l2<ver>.jsonl"
 * 2) jalankan generator Python (ADA DI REPO: scripts/sensitivitas/) 04_analyze_results.py lalu
 *    05_build_charts_and_dashboard.py (--version l2<ver>), dgn env SENS_ROOT = folder kerja.
 *
 * Skrip Python ikut git (scripts/sensitivitas/). DEFAULT folder kerja (data/, output/, config/, .env)
 * = DI DALAM repo: scripts/sensitivitas/ (self-contained; data & output di-gitignore). Override via env
 * SENS_ROOT bila mau pakai folder lain (mis. "Sensitivitas Layer 1" lama; TIDAK wajib ada).
 * Output: "<SENS_ROOT>/output/Dashboard_Sensitivitas_Interaktif_l2<ver>.html" + charts_png_l2<ver>/ dst.
 * Pemakaian: node scripts/sensitivitasDashboard.js --version=tangguh
 * Prasyarat: Python 3 + lib (pandas numpy matplotlib scipy scikit-learn openpyxl pillow).
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const VER = (arg('version', 'tangguh') || 'tangguh').toLowerCase();
const TAG = `l2${VER}`; // tag versi untuk generator Python (hindari tabrakan dengan v1/v2 asli Layer 1)

// Folder hasil sweep. DEFAULT logs/benchmark_l1; override via --out= untuk folder run lain.
const OUT = path.resolve(arg('out', path.join(__dirname, '..', 'logs', 'benchmark_l1')));
const SRC_JSONL = path.join(OUT, `results_l2_${VER}.jsonl`);
// Skrip Python versi-terkontrol ADA DI REPO (ikut git push/pull), bukan di folder kerja eksternal.
const PY_SCRIPTS_DIR = path.join(__dirname, 'sensitivitas');
// Folder kerja (data/, output/, config/, .env). DEFAULT: di dalam repo (scripts/sensitivitas/) agar
// semua self-contained di lng-cost-be. Override via env SENS_ROOT (mis. folder "Sensitivitas Layer 1" lama).
const SENS_DIR = process.env.SENS_ROOT
  ? path.resolve(process.env.SENS_ROOT)
  : PY_SCRIPTS_DIR;
const DST_JSONL = path.join(SENS_DIR, 'data', `results_${TAG}.jsonl`);
const PY = process.env.PYTHON || 'python';

function die(msg) { console.error(`\n[sensitivitasDashboard] ${msg}`); process.exit(1); }

// Hitung jumlah baris tanpa memuat seluruh file jadi 1 string (results_l2 bisa >512MB → ERR_STRING_TOO_LONG).
function countLines(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(1 << 20); // 1MB
    let lines = 0, read = 0, last = 10;
    while ((read = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      for (let i = 0; i < read; i++) { if (buf[i] === 10) lines++; }
      last = buf[read - 1];
    }
    if (last !== 10) lines++; // baris terakhir tanpa newline penutup
    return lines;
  } finally { fs.closeSync(fd); }
}

if (!fs.existsSync(SRC_JSONL)) die(`Belum ada ${SRC_JSONL}. Jalankan 'node scripts/benchmarkSweep.js --version=${VER}' dulu.`);
if (!fs.existsSync(PY_SCRIPTS_DIR)) die(`Skrip Python tidak ditemukan: ${PY_SCRIPTS_DIR} (pastikan sudah 'git pull').`);
fs.mkdirSync(SENS_DIR, { recursive: true }); // folder kerja dibuat bila belum ada (data/output menyusul)
const n = countLines(SRC_JSONL);
if (!n) die(`${SRC_JSONL} kosong (0 baris). Sweep belum menghasilkan kandidat.`);

fs.mkdirSync(path.dirname(DST_JSONL), { recursive: true });
fs.copyFileSync(SRC_JSONL, DST_JSONL);
console.log(`[1/3] Paket ${VER.toUpperCase()}: disalin ${n} baris → ${DST_JSONL}`);

// Funnel broad-pool (lolos/gagal L1→L2 + alasan) — opsional; dashboard menampilkan ringkasannya bila tersedia.
const SRC_FUNNEL = path.join(OUT, `funnel_${VER}.jsonl`);
const DST_FUNNEL = path.join(SENS_DIR, 'data', `funnel_${TAG}.jsonl`);
if (fs.existsSync(SRC_FUNNEL)) {
  fs.copyFileSync(SRC_FUNNEL, DST_FUNNEL);
  console.log(`[1b/3] Funnel disalin (${countLines(SRC_FUNNEL)} kandidat) → ${DST_FUNNEL}`);
} else {
  console.log(`[1b/3] (lewati) funnel_${VER}.jsonl belum ada di ${OUT} — ringkasan funnel akan dikosongkan di dashboard.`);
}

function runPy(script, label) {
  const scriptPath = path.join(PY_SCRIPTS_DIR, script);
  console.log(`\n[${label}] ${PY} ${scriptPath} --version ${TAG}  (SENS_ROOT=${SENS_DIR})`);
  const r = spawnSync(PY, [scriptPath, '--version', TAG], {
    cwd: SENS_DIR,
    stdio: 'inherit',
    env: { ...process.env, SENS_ROOT: SENS_DIR },
  });
  if (r.error) die(`Gagal menjalankan Python (${r.error.message}). Set env PYTHON ke interpreter yang benar, atau jalankan manual.`);
  if (r.status !== 0) die(`${script} keluar dengan kode ${r.status}.`);
}

// Laporan Layer 1 vs Layer 2 (Winner Matrix, grafik, uji hipotesis) → tab 7 dashboard, satu folder dengan dashboard-nya.
const L1L2 = path.join(SENS_DIR, 'output', `Laporan_Layer1_vs_Layer2_${TAG}.html`);
const rep = spawnSync(process.execPath, [path.join(__dirname, 'benchmarkReport.js'), `--out=${OUT}`, `--docs=${L1L2}`], { stdio: 'inherit' });
if (rep.status !== 0) die('benchmarkReport.js gagal membuat laporan Layer 1 vs Layer 2.');

runPy('04_analyze_results.py', '2/3');
runPy('05_build_charts_and_dashboard.py', '3/3');

console.log(`\nSELESAI (${VER.toUpperCase()}). Dashboard: ${path.join(SENS_DIR, 'output', `Dashboard_Sensitivitas_Interaktif_${TAG}.html`)}`);
