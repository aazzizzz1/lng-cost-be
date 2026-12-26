/**
 * Layer 1 parity harness — Reference-Case RC CAPEX/OPEX path.
 * ---------------------------------------------------------------------------
 * Membandingkan output `evaluateAllReferenceCases(options)` antara:
 *   - REFERENCE : Code Layer 1/backend/engine/infrastructureCostEngine.js  (data dari prisma/data_*.json, TANPA DB)
 *   - LOCAL     : lng-cost-be/engine/infrastructureCostEngine.js           (data dari PostgreSQL via referenceData)
 *
 * Jalur ini mencakup klasifikasi RC-1..RC-4 + CAPEX/OPEX infrastruktur + konversi energi/kurs/inflasi,
 * TANPA menyentuh optimizer pelayaran atau routing A* — jadi mengisolasi paritas infra+energi+data.
 * Prinsip: input dikirim IDENTIK ke kedua engine, sehingga output harus identik bila logika & data cocok
 * (nilai fixture tidak harus "realistis", cukup sama untuk kedua sisi).
 *
 * Prasyarat: DB sudah di-seed (node prisma/seedLngSupplychain.js) agar sisi LOCAL punya data.
 * Jalankan : node scripts/parity/compareReferenceCases.js [pathKeCodeLayer1Backend]
 *   default pathKeCodeLayer1Backend = ../../../Code Layer 1/backend (relatif dari file ini)
 *
 * Toleransi IDENTIK: selisih relatif <= 1e-9 untuk angka.
 */
'use strict';
const path = require('path');

const REF_BACKEND = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(__dirname, '..', '..', '..', 'Code Layer 1', 'backend');

const TOL = 1e-9;

// Fixture options — satu set nilai yang dikirim sama persis ke kedua engine.
const FIXTURES = [
  {
    label: 'RC baseline (demand 10 BBTUD, trestle 500m @10m)',
    options: {
      demandMmscfd: 10 * 1000 / 1050,
      peakDemandMmscfd: 12 * 1000 / 1050,
      demandBbtud: 10,
      heatingValue: 1050,
      storageVolumeM3: 50000,
      vesselName: 'Oizmendi',
      vesselCapacityM3: 145000,
      vesselDraft: 11.5,
      vesselTransferRateM3H: 10000,
      waterDepthM: 10,
      trestleLengthM: 500,
      onshorePipelineMeters: 5000,
      offshorePipelineDiameterInch: 16,
      onshorePipelineDiameterInch: 16,
      analysisYear: 2026,
    },
  },
  {
    label: 'RC deep-water (demand 25 BBTUD, trestle 1000m @12m)',
    options: {
      demandMmscfd: 25 * 1000 / 1050,
      peakDemandMmscfd: 30 * 1000 / 1050,
      demandBbtud: 25,
      heatingValue: 1050,
      storageVolumeM3: 120000,
      vesselName: 'Oizmendi',
      vesselCapacityM3: 174000,
      vesselDraft: 12.5,
      vesselTransferRateM3H: 12000,
      waterDepthM: 12,
      trestleLengthM: 1000,
      onshorePipelineMeters: 12000,
      offshorePipelineDiameterInch: 20,
      onshorePipelineDiameterInch: 20,
      analysisYear: 2026,
    },
  },
];

function firstDiff(a, b, p = '$') {
  if (a === b) return null;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return null;
    const denom = Math.max(Math.abs(a), Math.abs(b), 1);
    return Math.abs(a - b) / denom <= TOL ? null : `${p}: ${a} !== ${b} (relΔ=${(Math.abs(a - b) / denom).toExponential(3)})`;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return `${p}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${p}: array/object mismatch`;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return `${p}: length ${a.length} !== ${b.length}`;
    for (let i = 0; i < a.length; i++) { const d = firstDiff(a[i], b[i], `${p}[${i}]`); if (d) return d; }
    return null;
  }
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.join('|') !== kb.join('|')) {
    const sa = new Set(ka);
    const sb = new Set(kb);
    return `${p}: keys differ (only REF: ${ka.filter((k) => !sb.has(k)).join(',')}; only LOCAL: ${kb.filter((k) => !sa.has(k)).join(',')})`;
  }
  for (const k of ka) { const d = firstDiff(a[k], b[k], `${p}.${k}`); if (d) return d; }
  return null;
}

(async () => {
  console.log(`[parity] REFERENCE backend: ${REF_BACKEND}`);
  let refInfra;
  try {
    refInfra = require(path.join(REF_BACKEND, 'engine', 'infrastructureCostEngine.js'));
  } catch (e) {
    console.error(`[parity] GAGAL memuat engine REFERENCE dari ${REF_BACKEND}:`, e.message);
    console.error('        Pastikan folder "Code Layer 1/backend" ada beserta node_modules & prisma/data_*.json, atau beri path sebagai argumen.');
    process.exit(2);
  }

  const locInfra = require('../../engine/infrastructureCostEngine.js');
  const refData = require('../../services/layer1/referenceData');
  try {
    await refData.ensureLoaded();
  } catch (e) {
    console.error('[parity] GAGAL memuat referenceData LOCAL dari PostgreSQL:', e.message);
    console.error('        Jalankan seed dulu: node prisma/seedLngSupplychain.js');
    process.exit(3);
  }

  let allOk = true;
  for (const fx of FIXTURES) {
    let a;
    let b;
    try { a = refInfra.evaluateAllReferenceCases(fx.options); } catch (e) { console.error(`[parity] REF error "${fx.label}": ${e.message}`); allOk = false; continue; }
    try { b = locInfra.evaluateAllReferenceCases(fx.options); } catch (e) { console.error(`[parity] LOCAL error "${fx.label}": ${e.message}`); allOk = false; continue; }
    const diff = firstDiff(a, b);
    if (diff) {
      allOk = false;
      console.log(`  ✗ BEDA   ${fx.label}\n          ${diff}`);
    } else {
      console.log(`  ✓ IDENTIK ${fx.label}`);
    }
  }

  console.log(allOk ? '\n[parity] HASIL: SEMUA IDENTIK (rel-tol 1e-9)' : '\n[parity] HASIL: ADA PERBEDAAN (lihat di atas)');
  process.exit(allOk ? 0 : 1);
})();
