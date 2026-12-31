'use strict';
/**
 * Workbook Excel perhitungan Layer 2 diunduh dari aplikasi (tombol "Excel perhitungan" di samping "Unduh log Layer 2",
 * GET /supplychain/layers/layer2-excel/:runId?vessel=…) dan sudah berisi Hasil_Kode. Skrip ini dipakai bila Input/Cuaca
 * di workbook DIUBAH: menjalankan ulang ENGINE KODE (horizonSimulator + VWRM Rev.06 + TOM Rev.03.1) dengan input & cuaca
 * yang sama persis dengan workbook "Layer2_Validasi_Excel.xlsx", lalu menulis hasilnya untuk ditempel ke sheet
 * "Hasil_Kode" pada workbook. Sheet "Pembanding" di workbook menghitung selisih Excel vs kode secara otomatis.
 *
 * Pemakaian (dari folder backend):
 *   node scripts/layer2ExcelValidate.js "C:\path\Layer2_Validasi_Excel.xlsx"
 *     → menulis  <nama>_hasil_kode.tsv  (buka, Ctrl+A, Ctrl+C → tempel di sel A1 sheet Hasil_Kode)
 *     → menulis  <nama>_hasil_kode.json (hasil lengkap engine)
 *   node scripts/layer2ExcelValidate.js input.json        (format JSON: { input: {...}, weather: [[...]] })
 *
 * Membaca .xlsx memakai paket `exceljs` (npm i -D exceljs) atau `xlsx`; salah satu cukup.
 *
 * Konfigurasi validasi (sama dengan rumus Excel):
 *   - 1 unit kapal (armada N kapal dibandingkan per unit), topologi milk-run Terminal → Lokasi 1..K → Terminal.
 *   - Cuaca: slot 3 jam = floor(t/3); port memakai kolom lokasi, laut memakai kolom titik laut leg (tidak bergantung posisi).
 *   - TOM-1 (tanpa TOM-2 fisik), OCIMF OFF, directional OFF, missingPolicy PROXY, Tp proxy SQRT (Tp = max(3; 5·√Hs)).
 *   - Model kecepatan: V = V0·(1 − min(0,6; 0,02·Hs² + 0,0004·U²)) (U knot) — sama di Excel dan kode.
 */
const fs = require('fs');
const path = require('path');

const { run, toTsv, buildConfig, POINTS } = require('../services/layered/layer2Excel/validationRun');

// ── baca input ─────────────────────────────────────────────────────────────────────────────────────────────────────
function cellVal(v) {
  if (v == null) return null;
  if (typeof v === 'object') {
    if (v instanceof Date) return v;
    if ('result' in v) return cellVal(v.result);
    if ('text' in v) return v.text;
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
  }
  return v;
}

async function readXlsx(file) {
  let rowsInput = [], rowsWx = [];
  try {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const si = wb.getWorksheet('Input'), sw = wb.getWorksheet('Cuaca_3jam');
    si.eachRow((row) => rowsInput.push([1, 2, 3, 4, 5, 6].map((c) => cellVal(row.getCell(c).value))));
    sw.eachRow((row) => rowsWx.push(Array.from({ length: 18 }, (_, k) => cellVal(row.getCell(k + 1).value))));
  } catch (e1) {
    let XLSX;
    try { XLSX = require('xlsx'); } catch (e2) { throw new Error(`Tidak bisa membaca .xlsx: pasang salah satu paket → npm i -D exceljs  (${e1.message})`); }
    const wb = XLSX.readFile(file, { cellDates: true });
    rowsInput = XLSX.utils.sheet_to_json(wb.Sheets.Input, { header: 1, raw: true, defval: null }).map((r) => r.slice(0, 6));
    rowsWx = XLSX.utils.sheet_to_json(wb.Sheets.Cuaca_3jam, { header: 1, raw: true, defval: null }).map((r) => r.slice(0, 18));
  }
  const input = {};
  for (const r of rowsInput) {
    const k = typeof r[0] === 'string' ? r[0].trim() : null;
    if (!k || !/^[a-z]/.test(k)) continue;
    input[k] = k.startsWith('loc_') || k === 'leg_nm' ? r.slice(2, 6) : r[2];
  }
  const weather = rowsWx.filter((r) => typeof r[0] === 'number' && r[0] >= 0 && Number.isFinite(Number(r[2]))).sort((a, b) => a[0] - b[0]).map((r) => r.slice(2, 18).map(Number));
  return { input, weather };
}

async function main() {
  const file = process.argv[2];
  if (!file) { console.error('Pakai: node scripts/layer2ExcelValidate.js <workbook.xlsx | input.json>'); process.exit(1); }
  const data = file.toLowerCase().endsWith('.json') ? JSON.parse(fs.readFileSync(file, 'utf8')) : await readXlsx(file);
  const { meta, sim } = await run(data.input, data.weather);
  const base = file.replace(/\.(xlsx|json)$/i, '');
  fs.writeFileSync(`${base}_hasil_kode.tsv`, toTsv(meta, sim));
  fs.writeFileSync(`${base}_hasil_kode.json`, JSON.stringify({ meta, kpi: { serviceLevel: sim.serviceLevel, fillRate: sim.fillRate, vesselAvailability: sim.vesselAvailability, trips: sim.trips }, timeBudgetH: sim.timeBudgetH, vwrm: sim.vwrm, tom: sim.tom, sites: sim.sites.map((s) => ({ ...s, daily: undefined })), tomCalls: sim.tomCalls.map((c) => ({ ...c, milestones: undefined, envSeries: undefined })), vwrmLegs: sim.vwrmLegs }, null, 1));
  console.log(`Engine kode: ${meta.days} hari, ${meta.K} lokasi, ${meta.NS} slot cuaca, respons ${meta.act}, batas ${meta.limMode}`);
  console.log(`  service level ${(sim.serviceLevel * 100).toFixed(2)}% · fill rate ${(sim.fillRate * 100).toFixed(2)}% · availability kapal ${(sim.vesselAvailability * 100).toFixed(2)}% · ${sim.trips} trip · ${sim.tomCalls.length} call · ${sim.vwrmLegs.length} leg`);
  console.log(`  → ${base}_hasil_kode.tsv  (tempel ke sheet Hasil_Kode sel A1)`);
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
module.exports = { buildConfig, run, toTsv, readXlsx, POINTS };
