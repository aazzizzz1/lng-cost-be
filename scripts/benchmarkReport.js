'use strict';
/**
 * REPORT SENSITIVITAS LAYER 1 → LAYER 2: satu file HTML mandiri (offline) dari hasil benchmarkSweep.js.
 * Isi: ringkasan + uji hipotesis, Layer 1 vs Layer 2, Winner Matrix (top 1/top 2, lolos/tidak), funnel, peta demand, data mentah.
 * Semua tabel bisa disortir dan dikelompokkan; target service level bisa diubah tanpa menjalankan ulang simulasi.
 *
 * Hanya memerlukan <out>/combos/ (kpi.json + funnel.jsonl). Tidak membaca folder di luar lng-cost-be dan tidak memerlukan database.
 *
 * Pemakaian: node scripts/benchmarkReport.js                (logs/benchmark_l1 → report.html)
 *            node scripts/benchmarkReport.js --out=path      (folder hasil sweep lain)
 *            node scripts/benchmarkReport.js --docs=path     (tulis salinan kedua)
 *            node scripts/benchmarkReport.js --include-old   (ikutkan hasil logika Layer 2 versi lama)
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const OUT = path.resolve(opt('out', path.join(__dirname, '..', 'logs', 'benchmark_l1')));
const COMBOS_DIR = path.join(OUT, 'combos');
const VIEW = path.join(__dirname, 'benchmarkReport.view');
const INCLUDE_OLD = args.includes('--include-old');

const COLS = ['scenarioId', 'terminalName', 'scopeLabel', 'numNodes', 'topology', 'demandPct', 'demandBbtud', 'year', 'vessel', 'capacityM3', 'units', 'hub', 'feeders', 'tankCoverDays',
  'l1CostUsdMmbtu', 'l1ServiceLevelPct', 'calmServiceLevelPct', 'serviceLevelPct', 'weatherSlDropPct', 'serviceLevelTargetPct', 'funnelStatus', 'weakestSite',
  'utilizationPct', 'shelterH', 'shelterHPerShip', 'shelterPctSea', 'downtimePctFleet', 'reroutes', 'maxHs', 'l2CostUsdMmbtu'];
const TEXT = new Set(['scenarioId', 'terminalName', 'scopeLabel', 'topology', 'year', 'vessel', 'hub', 'feeders', 'funnelStatus', 'weakestSite']);

function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } }
function readLines(f) { try { return fs.readFileSync(f, 'utf8').split('\n').filter((s) => s.trim()).flatMap((s) => { try { return [JSON.parse(s)]; } catch (_) { return []; } }); } catch (_) { return []; } }
const versionNo = (v) => Number((/v(\d+)/.exec(v || '') || [])[1]) || 0;

function load() {
  const combos = (fs.existsSync(COMBOS_DIR) ? fs.readdirSync(COMBOS_DIR) : []).map((k) => ({ kpi: readJson(path.join(COMBOS_DIR, k, 'kpi.json')), file: path.join(COMBOS_DIR, k, 'funnel.jsonl') })).filter((c) => c.kpi);
  const latest = combos.map((c) => c.kpi.logicVersion).sort((a, b) => versionNo(b) - versionNo(a))[0] || null;
  const used = INCLUDE_OLD ? combos : combos.filter((c) => c.kpi.logicVersion === latest);
  return { used, latest, stale: combos.length - used.length, rows: used.flatMap((c) => readLines(c.file)) };
}

/** Kolom teks disimpan sebagai indeks kamus agar puluhan ribu kandidat tetap menjadi satu file yang ringan. */
function encode(rows) {
  const dict = {}, index = {};
  for (const c of TEXT) { dict[c] = []; index[c] = new Map(); }
  const code = (c, v) => { if (v == null || v === '') return null; const s = String(v); if (!index[c].has(s)) { index[c].set(s, dict[c].length); dict[c].push(s); } return index[c].get(s); };
  return { cols: COLS, dict, rows: rows.map((r) => COLS.map((c) => (TEXT.has(c) ? code(c, r[c]) : r[c] ?? null))) };
}

function build({ used, latest, rows }) {
  const problem = used.filter((c) => ['RUN_ERROR', 'NO_KPI', 'OPERABILITY_ERROR'].includes(c.kpi.status)).length;
  const data = JSON.stringify({ ...encode(rows), kpi: { total: used.length, problem } }).replace(/</g, '\\u003c');
  const read = (f) => fs.readFileSync(path.join(VIEW, f), 'utf8');
  const when = new Date().toLocaleString('id-ID', { dateStyle: 'long', timeStyle: 'short' });
  return `<!DOCTYPE html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sensitivitas Layer 1 dan Layer 2</title><style>${read('style.css')}</style></head><body>
<header><div><h1>Sensitivitas Layer 1 dan Layer 2</h1><p>${used.length} kombinasi, ${rows.length} kandidat. Logika ${INCLUDE_OLD ? 'campuran (termasuk versi lama)' : latest || 'belum ada'}. Dibuat ${when}.</p></div><button class="btn" id="theme">Terang/gelap</button></header>
<nav id="nav"></nav><div class="filters" id="filters"></div><main id="view"></main><div id="tip" role="status"></div>
<script id="data" type="application/json">${data}</script><script>${read('client.js')}</script></body></html>`;
}

const d = load();
const html = build(d);
fs.mkdirSync(OUT, { recursive: true });
for (const f of [path.join(OUT, 'report.html'), opt('docs', '') && path.resolve(opt('docs', ''))].filter(Boolean)) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, html);
  console.log(`HTML : ${f}  (${d.used.length} kombinasi, ${d.rows.length} kandidat, ${(html.length / 1e6).toFixed(1)} MB)`);
}
if (d.stale) console.log(`Catatan: ${d.stale} kombinasi dari logika Layer 2 versi lama TIDAK ditampilkan. Jalankan ulang sweep, atau pakai --include-old untuk melihatnya.`);
if (!d.rows.length) console.log('Catatan: belum ada hasil sweep; report dibuat kosong.');
