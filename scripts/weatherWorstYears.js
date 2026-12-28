'use strict';
/**
 * READ-ONLY diag: tahun cuaca TERBURUK — khusus KORIDOR rute kita (sumber→PLTMG), bukan seluruh grid.
 * Tidak menulis apa pun. Pemakaian: node scripts/weatherWorstYears.js [--halfwidthNm=50] [--all]
 *
 * Koridor = sel grid Layer1WeatherGridCell yang berjarak <= halfwidth NM dari garis
 * (great-circle tersampel) tiap pasangan terminal-sumber → PLTMG tujuan.
 * Metrik "terburuk" = distribusi tahun maxHsDate / maxWindDate (rekor all-time per sel) di koridor.
 * --all : tampilkan juga agregat seluruh grid (pembanding).
 */
require('dotenv').config();
const prisma = require('../config/db');

const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const HALF_NM = Number(arg('halfwidthNm', 50)) || 50;
const SHOW_ALL = process.argv.includes('--all');

// Koordinat otoritatif (Excel sheet 01_Master_Lokasi_RUPTL)
const SOURCES = [
  { name: 'Badak NGL Bontang', lat: 0.096989, lon: 117.477606 },
  { name: 'Donggi Senoro LNG', lat: -1.254369, lon: 122.58559 },
  { name: 'Tangguh LNG', lat: -2.44314, lon: 133.139 },
];
// Arun (V2) = long-haul HANYA ke Nusa Tenggara (Aceh); tidak ke Papua.
const ARUN = { name: 'Arun LNG', lat: 5.2234, lon: 97.083 };
const DEST_NT = [
  { name: 'MPP Jeranjang', lat: -8.659828, lon: 116.073925 },
  { name: 'PLTMG Sumbawa', lat: -8.447617, lon: 117.336522 },
  { name: 'PLTMG Bima', lat: -8.408975, lon: 118.699328 },
  { name: 'PLTMG Rangko', lat: -8.460847, lon: 119.944175 },
  { name: 'PLTMG Waingapu', lat: -9.476673, lon: 120.153197 },
  { name: 'PLTMG Maumere', lat: -8.619886, lon: 122.339192 },
  { name: 'PLTMG Kupang', lat: -10.353614, lon: 123.458081 },
  { name: 'PLTMG Alor', lat: -8.242778, lon: 124.529975 },
];
const DEST_PAPUA = [
  { name: 'PLTMG Jayapura', lat: -2.616453, lon: 140.789125 },
  { name: 'PLTMG Manokwari', lat: -0.934939, lon: 134.015524 },
  { name: 'PLTMG Nabire', lat: -3.378473, lon: 135.457711 },
  { name: 'PLTMG Biak', lat: -1.144538, lon: 135.950707 },
];
const DESTS = [...DEST_NT, ...DEST_PAPUA];

const R = 3440.065; // radius bumi (NM)
const rad = (d) => (d * Math.PI) / 180;
function hav(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
// Titik sampel sepanjang segmen (interpolasi linear lat/lon ~cukup utk jarak koridor)
function samples(a, b, stepNm = 25) {
  const d = hav(a, b); const n = Math.max(2, Math.ceil(d / stepNm));
  const out = [];
  for (let i = 0; i <= n; i++) { const t = i / n; out.push({ lat: a.lat + (b.lat - a.lat) * t, lon: a.lon + (b.lon - a.lon) * t }); }
  return out;
}

const yearOf = (s) => { const m = String(s || '').match(/(19|20)\d{2}/); return m ? m[0] : null; };
const tally = (arr) => arr.reduce((a, y) => { if (y) a[y] = (a[y] || 0) + 1; return a; }, {});
const top = (obj, n = 10) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);

function corridorCells(cells, srcs, destSet, label) {
  const pts = [];
  for (const s of srcs) for (const d of destSet) pts.push(...samples(s, d));
  // bbox prefilter
  let latMin = 99, latMax = -99, lonMin = 999, lonMax = -999;
  for (const p of pts) { latMin = Math.min(latMin, p.lat); latMax = Math.max(latMax, p.lat); lonMin = Math.min(lonMin, p.lon); lonMax = Math.max(lonMax, p.lon); }
  const padDeg = HALF_NM / 60 + 0.3;
  const inBox = (c) => c.latitude >= latMin - padDeg && c.latitude <= latMax + padDeg && c.longitude >= lonMin - padDeg && c.longitude <= lonMax + padDeg;
  const picked = [];
  for (const c of cells) {
    if (!inBox(c)) continue;
    const cc = { lat: c.latitude, lon: c.longitude };
    let near = false;
    for (let i = 0; i < pts.length; i++) { if (hav(cc, pts[i]) <= HALF_NM) { near = true; break; } }
    if (near) picked.push(c);
  }
  console.log(`\n===== KORIDOR ${label} (half-width ${HALF_NM} NM) → ${picked.length} sel =====`);
  console.log('Tahun rekor Hs tertinggi (jumlah sel koridor):', top(tally(picked.map((c) => yearOf(c.maxHsDate)))));
  console.log('Tahun rekor angin tertinggi (jumlah sel koridor):', top(tally(picked.map((c) => yearOf(c.maxWindDate)))));
  return picked;
}

(async () => {
  // Cakupan frame (konfirmasi tahun yang ada)
  try {
    const rows = await prisma.$queryRawUnsafe(`SELECT MIN(timestamp) mn, MAX(timestamp) mx, COUNT(*)::int n FROM "WeatherGridFrame" WHERE kind='history'`);
    console.log('WeatherGridFrame history:', rows[0]);
  } catch (e) { console.log('WeatherGridFrame absen:', e.message); }

  const n = await prisma.layer1WeatherGridCell.count();
  console.log(`Layer1WeatherGridCell total: ${n} sel`);
  const cells = await prisma.layer1WeatherGridCell.findMany({ select: { latitude: true, longitude: true, maxHsDate: true, maxWindDate: true } });

  // NT: V2 = 3 sumber + Arun (long-haul). Papua: 3 sumber (Arun tak ke Papua).
  const nt = corridorCells(cells, [...SOURCES, ARUN], DEST_NT, 'NUSA TENGGARA (Bontang/Donggi/Tangguh/Arun → 8 PLTMG)');
  const pap = corridorCells(cells, SOURCES, DEST_PAPUA, 'PAPUA (3 sumber → 4 PLTMG)');
  const ntNoArun = corridorCells(cells, SOURCES, DEST_NT, 'NUSA TENGGARA (V1, tanpa Arun → 8 PLTMG)');
  // Gabungan sweep V2 = union sel (NT+Arun) ∪ Papua
  const seen = new Set(); const union = [];
  for (const c of [...nt, ...pap]) { const k = `${c.latitude},${c.longitude}`; if (!seen.has(k)) { seen.add(k); union.push(c); } }
  console.log(`\n===== GABUNGAN V2 ((NT+Arun) ∪ Papua) → ${union.length} sel =====`);
  console.log('Tahun rekor Hs tertinggi:', top(tally(union.map((c) => yearOf(c.maxHsDate)))));
  console.log('Tahun rekor angin tertinggi:', top(tally(union.map((c) => yearOf(c.maxWindDate)))));

  if (SHOW_ALL) {
    console.log('\n===== SELURUH GRID (pembanding, BUKAN koridor) =====');
    console.log('Hs:', top(tally(cells.map((c) => yearOf(c.maxHsDate)))));
    console.log('Angin:', top(tally(cells.map((c) => yearOf(c.maxWindDate)))));
  }
  await prisma.$disconnect?.();
})().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
