'use strict';
// Referensi CAPEX dari Prisma (ORU/ORF/konversi FSRU). Biaya dipilih dengan kendala kapasitas eksplisit:
// kombinasi termurah yang kapasitasnya >= demand; di atas rentang data dipakai aturan pangkat 0.6.
const prisma = require('../../config/db');

const REF_YEAR = 2025;
const DEFAULT_IDR_PER_USD = 16000;
const EXTRAPOLATION_EXPONENT = 0.6;
const TTL_MS = 5 * 60 * 1000;
let cache = null;

async function load(force = false) {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.data;
  const [combos, curves, conv, lngc] = await Promise.all([
    prisma.oruModuleCombo.findMany({ orderBy: { capacityMmscfd: 'asc' } }),
    prisma.capexCurvePoint.findMany({ where: { dataset: { in: ['ORU_RESET', 'ORF'] }, series: 'primary' }, orderBy: { x: 'asc' } }),
    prisma.fsruConversionOption.findMany({ orderBy: { capacityM3: 'asc' } }),
    prisma.lngcOperatingParam.findMany(),
  ]);
  const oru = combos.length
    ? combos.map((c) => ({ cap: c.capacityMmscfd, idr: c.capexIdr, moduleSet: c.moduleSet, powerKw: c.totalPowerKw }))
    : curves.filter((c) => c.dataset === 'ORU_RESET').map((c) => ({ cap: c.x, idr: c.y }));
  const orf = curves.filter((c) => c.dataset === 'ORF').map((c) => ({ cap: c.x, idr: c.y }));
  const lngcByName = new Map(lngc.map((p) => [p.vesselName.toLowerCase(), p]));
  const data = { oru, orf, conv, lngcByName };
  cache = { at: Date.now(), data };
  return data;
}

const LCV_MJ_PER_KG = { lng: 49.5, liquid: 42.7 };
function shipEmissionFactorDetails(p) {
  const fuelType = p?.fuelType?.trim().toUpperCase();
  const lcv = fuelType === 'LNG' ? LCV_MJ_PER_KG.lng : ['HFO', 'MDO'].includes(fuelType) ? LCV_MJ_PER_KG.liquid : null;
  if (!Number.isFinite(p?.ttwGhgGco2ePerMj) || p.ttwGhgGco2ePerMj <= 0 || lcv == null) return null;
  return { factorTco2ePerTon: p.ttwGhgGco2ePerMj * lcv / 1000, lcvMjPerKg: lcv };
}
// Faktor emisi kapal (tCO2e per ton bahan bakar) = TtW GHG (gCO2e/MJ) x LCV (MJ/kg) / 1000; null bila data kapal tidak ada.
function shipEmissionFactor(vesselName) {
  const p = cache?.data?.lngcByName?.get(String(vesselName || '').toLowerCase());
  if (!p || !(p.ttwGhgGco2ePerMj > 0)) return null;
  const lcv = /lng|gas/i.test(p.fuelType || '') ? LCV_MJ_PER_KG.lng : LCV_MJ_PER_KG.liquid;
  return p.ttwGhgGco2ePerMj * lcv / 1000;
}

// Biaya IDR termurah dari opsi dengan kapasitas >= demand; di luar rentang: skala 0.6 dari opsi terbesar.
function pickIdr(options, demandMmscfd) {
  if (!options.length || !(demandMmscfd > 0)) return null;
  const feasible = options.filter((o) => o.cap >= demandMmscfd);
  if (feasible.length) return feasible.reduce((a, b) => (b.idr < a.idr ? b : a));
  const top = options[options.length - 1];
  return { ...top, idr: top.idr * (demandMmscfd / top.cap) ** EXTRAPOLATION_EXPONENT, extrapolated: true };
}

const yearFactor = (analysisYear, inflation) => (1 + inflation) ** Math.max(0, (analysisYear || REF_YEAR) - REF_YEAR);

// ORU sudah memuat modul metering ORF (mis. C1A: regas 96,99 M + metering 19,07 M = 116,06 M), jadi ORF tidak dijumlahkan lagi.
function oruOrfCapexUsd(ref, demandMmscfd, { idrPerUsd = DEFAULT_IDR_PER_USD, analysisYear = REF_YEAR, inflation = 0.03 } = {}) {
  const oru = pickIdr(ref.oru, demandMmscfd);
  const orf = pickIdr(ref.orf, demandMmscfd);
  if (!oru && !orf) return null;
  const f = yearFactor(analysisYear, inflation) / idrPerUsd;
  const basis = oru || orf;
  return {
    oruUsd: oru ? oru.idr * f : 0, orfMeteringUsd: orf ? orf.idr * f : 0,
    totalUsd: basis.idr * f, orfIncludedInOru: Boolean(oru),
    oruModuleSet: oru?.moduleSet || null, oruCapacityMmscfd: oru?.cap || null, orfCapacityMmscfd: orf?.cap || null,
    orfExtrapolated: Boolean(orf?.extrapolated),
  };
}

// Konversi LNGC->FSRU: bebas = regresi linear; user pilih 1-2 kapal = polinomial derajat 2 (interpolasi linear antar baris).
function fsruConversionCapexUsd(ref, storageM3, { vessels = null, idrPerUsd = DEFAULT_IDR_PER_USD, analysisYear = REF_YEAR, inflation = 0.03 } = {}) {
  const rows = ref.conv;
  if (!rows.length || !(storageM3 > 0)) return null;
  const col = vessels && vessels <= 2 ? 'poly2Idr' : 'linearIdr';
  const pts = rows.map((r) => [r.capacityM3, r[col]]);
  let idr;
  if (storageM3 <= pts[0][0]) idr = pts[0][1] * (storageM3 / pts[0][0]) ** EXTRAPOLATION_EXPONENT;
  else if (storageM3 >= pts[pts.length - 1][0]) idr = pts[pts.length - 1][1] * (storageM3 / pts[pts.length - 1][0]) ** EXTRAPOLATION_EXPONENT;
  else {
    const i = pts.findIndex((p) => p[0] >= storageM3);
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    idr = y0 + ((storageM3 - x0) / (x1 - x0)) * (y1 - y0);
  }
  return { capexUsd: idr * yearFactor(analysisYear, inflation) / idrPerUsd, column: col };
}

module.exports = { load, peek: () => cache?.data || null, shipEmissionFactor, shipEmissionFactorDetails, pickIdr, oruOrfCapexUsd, fsruConversionCapexUsd, DEFAULT_IDR_PER_USD, REF_YEAR };
