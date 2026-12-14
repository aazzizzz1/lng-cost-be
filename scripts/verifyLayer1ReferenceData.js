/**
 * Verifies that the Layer 1 reference data loaded from PostgreSQL is value-identical to the original
 * Code Layer 1 JSON files (prisma/seedData/layer1). Exit code 1 on any difference.
 *
 * Run: node scripts/verifyLayer1ReferenceData.js
 */
const fs = require('fs');
const path = require('path');
const ref = require('../services/layer1/referenceData');
const prisma = require('../config/db');

const DIR = path.join(__dirname, '..', 'prisma', 'seedData', 'layer1');
const read = (...p) => JSON.parse(fs.readFileSync(path.join(DIR, ...p), 'utf8'));

function firstDiff(a, b, p = '$') {
  if (a === b) return null;
  if (typeof a === 'number' && typeof b === 'number') return a === b ? null : `${p}: ${a} !== ${b}`;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return `${p}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${p}: array/object mismatch`;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${p}: length ${a.length} !== ${b.length}`;
    for (let i = 0; i < a.length; i++) { const d = firstDiff(a[i], b[i], `${p}[${i}]`); if (d) return d; }
    return null;
  }
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  if (ka.join('|') !== kb.join('|')) {
    const sa = new Set(ka), sb = new Set(kb);
    return `${p}: keys differ (only DB: ${ka.filter((k) => !sb.has(k)).join(',')}; only JSON: ${kb.filter((k) => !sa.has(k)).join(',')})`;
  }
  for (const k of ka) { const d = firstDiff(a[k], b[k], `${p}.${k}`); if (d) return d; }
  return null;
}

(async () => {
  await ref.ensureLoaded();
  const checks = [
    ['tank', ref.tank, read('data_tank_storage_2021.json')],
    ['orf', ref.orf, read('data_orf_2025.json')],
    ['regasPump', ref.regasPump, read('data_regas_pump_2025.json')],
    ['offshorePipe', ref.offshorePipe, read('data_offshore_pipeline_2023.json')],
    ['onshorePipe', ref.onshorePipe, read('data_onshore_pipeline_2027.json')],
    ['lngc', ref.lngc, read('data_lngc_2022.json')],
    ['terminalMaster', ref.terminalMaster, read('data_terminal_master.json')],
    ['jettyLngc', ref.jettyLngc, read('data_jetty_lngc_site_sensitivity.json')],
    ['jettyFsru', ref.jettyFsru, read('data_jetty_fsru_site_sensitivity.json')],
    ['fsru', ref.fsru, read('data_fsru_v2.json')],
    ['fsu', ref.fsu, read('data_fsu_2026.json')],
    ['trestle', ref.trestle, read('data_trestle_database_2026.json')],
    ['kurs', ref.kurs, read('data_kurs_tahunan.json')],
    // Mode paritas Code Layer 1 memakai tabel BPS murni dari JSON (ref.inflasiReference); wajib identik dengan data_inflasi_tahunan.json.
    // ref.inflasi (tabel "Inflasi", mode terintegrasi) sengaja tidak dibandingkan; selisihnya dilaporkan di bawah.
    ['inflasiReference', ref.inflasiReference, read('data_inflasi_tahunan.json')],
    ['weatherGrid39k', ref.weatherGrid39k, read('weather', 'weather_grid_monthly_extremes_39k.json')],
    ['weatherForecastExtremes', ref.weatherForecastExtremes, read('weather', 'weather_forecast_monthly_extremes.json')],
    ['weatherHistoryExtremes', ref.weatherHistoryExtremes, read('weather', 'weather_history_monthly_extremes.json')],
  ];
  let failed = 0;
  for (const [name, db, json] of checks) {
    const d = firstDiff(db, json);
    console.log(`${d ? '✗' : '✓'} ${name}${d ? '  -> ' + d : ''}`);
    if (d) failed++;
  }
  // Informasi: tahun yang nilainya berbeda antara tabel "Inflasi" (mode terintegrasi) dan BPS Code Layer 1 (mode paritas).
  const bps = read('data_inflasi_tahunan.json').inflation;
  const differing = Object.keys(ref.inflasi.inflation).filter((y) => bps[y] && Math.abs(ref.inflasi.inflation[y].rate - bps[y].rate) > 1e-9)
    .map((y) => `${y}: Inflasi ${(ref.inflasi.inflation[y].rate * 100).toFixed(2)}% vs BPS ${(bps[y].rate * 100).toFixed(2)}%`);
  if (differing.length) {
    console.log('i  tahun inflasi yang berbeda (tabel Inflasi dipakai modul lain; Layer 1 selalu memakai tabel BPS referensi):');
    for (const line of differing) console.log(`   ${line}`);
  } else {
    console.log('i  tabel Inflasi sama dengan BPS Code Layer 1');
  }
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
