/**
 * INFRASTRUCTURE COST ENGINE
 * ============================================================================
 * Modul kalkulasi CAPEX infrastruktur rantai pasok LNG terintegrasi:
 * 1. Tangki Penyimpanan LNG 500 m3 (Basis 2021 IDR)
 * 2. Onshore Regasification Facility / ORF (Basis 2025 IDR, 13 kapasitas)
 * 3. Regas & Pompa (Basis 2025 IDR, 13 kapasitas)
 * 4. Matriks Jetty LNGC (Basis 2022 IDR, 7 kondisi site S0-S6)
 * 5. Matriks Jetty FSRU (Basis 2022 IDR, 7 kondisi site S0-S6)
 * 6. Database Trestle (Basis 2022 IDR, 3.780 skenario, panjang 50-1000m, kedalaman 4-12m)
 * 7. Offshore Subsea Pipeline (Basis 2023 IDR via Kurs BI 2023)
 * 8. Onshore Gas Pipeline (Basis 2027 USD, konversi via asumsi kurs masa depan)
 * 9. Armada FSRU (Basis 2022 IDR untuk global, basis proyek riil untuk lokal)
 * 10. Multiplier Inflasi & Kurs Bank Indonesia / BPS (2010 - 2025 + proyeksi)
 * ============================================================================
 */

const { getLngEnergyFactors } = require('../utils/lngEnergyHelper');
// Reference datasets are stored in PostgreSQL (prisma/seedLayer1.js) and loaded in place by
// services/layer1/referenceData.js (await ensureLoaded() before running the engine). The objects/arrays
// below are the SAME shapes Code Layer 1 loads from prisma/data_*.json, so calculations are unchanged.
const ref = require('../services/layer1/referenceData');
const tankData = ref.tank;
const orfData = ref.orf;
const regasPumpData = ref.regasPump;
const offshorePipeData = ref.offshorePipe;
const onshorePipeData = ref.onshorePipe;
const lngcData = ref.lngc;
const jettyLngcData = ref.jettyLngc;
const fsruData = ref.fsru;
const fsuData = ref.fsu;
const jettyFsruData = ref.jettyFsru;
const trestleData = ref.trestle;
const kursData = ref.kurs;
// Code Layer 1 loads data_inflasi_tahunan.json (BPS/BI) here; the Layer 1 engine uses that BPS series
// only (ref.inflasiReference), untouched by the editable "Inflasi" CRUD table.
const inflasiData = ref.inflasiReference;

/**
 * Menghitung faktor pengali inflasi kumulatif antar-tahun menggunakan data resmi BPS/BI.
 * Untuk tahun > 2025, menggunakan asumsi proyeksi tahunan yang diberikan pengguna.
 */
function getInflationMultiplier(fromYear, toYear, futureInflationPct = 2.5) {
  if (fromYear === toYear) return 1.0;
  let mult = 1.0;
  const fRate = typeof futureInflationPct === 'number' ? futureInflationPct / 100 : 0.025;

  if (toYear > fromYear) {
    for (let y = fromYear + 1; y <= toYear; y++) {
      if (y <= 2025 && inflasiData.inflation[String(y)]) {
        mult *= (1 + inflasiData.inflation[String(y)].rate);
      } else {
        mult *= (1 + fRate);
      }
    }
  } else {
    for (let y = fromYear; y > toYear; y--) {
      if (y <= 2025 && inflasiData.inflation[String(y)]) {
        mult /= (1 + inflasiData.inflation[String(y)].rate);
      } else {
        mult /= (1 + fRate);
      }
    }
  }
  return mult;
}

/**
 * Mengambil kurs transaksi USD/IDR rata-rata tahunan Bank Indonesia.
 * Jika tahun > 2025, menggunakan asumsi kurs masa depan dari pengguna.
 */
function getKursUsdIdr(year, futureKurs = 16500) {
  if (year <= 2025 && kursData.rates[String(year)]) {
    return kursData.rates[String(year)].avgKurs;
  }
  return typeof futureKurs === 'number' ? futureKurs : 16500;
}

/**
 * Standar pelabelan transparansi asumsi/fallback DB CAPEX (Audit E09 & E07/E08).
 */
function resolveStandardizedAssumptionStatus(flags = []) {
  const uniqueFlags = Array.from(new Set((flags || []).filter(Boolean)));
  if (uniqueFlags.length === 0) return 'EXACT_DATABASE';
  if (uniqueFlags.some((f) => /EXTRAPOLATED|DEEP_WATER/i.test(f))) return 'EXTRAPOLATED';
  if (uniqueFlags.some((f) => /CLAMP|CAPPED/i.test(f))) return 'CLAMPED';
  return 'INTERPOLATED';
}

function buildCostAssumptionMeta(flags = [], notes = []) {
  const uniqueFlags = Array.from(new Set((flags || []).filter(Boolean)));
  const uniqueNotes = Array.from(new Set((notes || []).filter(Boolean)));
  const status = resolveStandardizedAssumptionStatus(uniqueFlags);
  return {
    assumptionStatus: status,
    assumptionFlags: uniqueFlags,
    costAssumptions: uniqueNotes,
  };
}

/**
 * Rekomendasi konfigurasi jalur dan diameter pipa gas berdasarkan kapasitas ORF
 * Sesuai matriks engineering riil 13 kapasitas ORF (data_orf_2025.json):
 * - 2.2 MMSCFD      -> 4 inch (1 Line)
 * - 3.0 - 13.68     -> 6 inch (1 Line)
 * - 42.5 - 87.0     -> 16 inch (1 Line)
 * - 89.2 MMSCFD     -> 16 inch + 4 inch (2 Lines)
 * - 90.0 MMSCFD     -> 16 inch + 6 inch (2 Lines)
 * - 95.2 - 100.68   -> 16 inch + 6 inch + 6 inch (3 Lines)
 * - 129.5 - 174.0   -> 16 inch + 16 inch (2 Lines)
 */
function recommendPipelineConfig(demandMmscfd) {
  const d = Math.max(0.1, Number(demandMmscfd) || 1);
  let matched = orfData.find(o => o.capacityMMSCFD >= d);
  const isCappedAtMax = !matched;
  if (!matched) matched = orfData[orfData.length - 1];
  const lines = Array.isArray(matched.pipelineLines) ? matched.pipelineLines : [6];
  const rawDesc = matched.pipelineDiameterDesc || lines.map(x => x + ' inch').join(' + ');
  const desc = lines.length > 1 ? `${rawDesc} (${lines.length}x Multi-Line)` : rawDesc;

  return {
    desc,
    rawDesc,
    lines,
    pipeCount: lines.length,
    totalDiameterInch: lines.reduce((a, b) => a + b, 0),
    isCappedAtMax,
    matchedCapacityMMSCFD: matched.capacityMMSCFD,
  };
}

function recommendPipelineDiameter(demandMmscfd) {
  return recommendPipelineConfig(demandMmscfd).totalDiameterInch;
}

function parsePipelineConfig(config) {
  if (Array.isArray(config)) {
    const lines = config.map(Number).filter(n => n > 0);
    return {
      lines: lines.length ? lines : [6],
      desc: lines.map(d => `${d} inch`).join(' + ')
    };
  }
  if (typeof config === 'object' && config !== null) {
    if (Array.isArray(config.lines) && config.lines.length > 0) {
      return {
        lines: config.lines.map(Number).filter(n => n > 0),
        desc: config.desc || config.lines.map(d => `${d} inch`).join(' + ')
      };
    }
    const d = Number(config.diameterInch) || 6;
    return { lines: [d], desc: config.desc || `${d} inch` };
  }
  if (typeof config === 'string') {
    const s = config.trim();
    const multMatch = s.match(/(\d+(?:\.\d+)?)\s*inch\s*[xX*]\s*(\d+)/i);
    if (multMatch) {
      const dia = parseFloat(multMatch[1]);
      const count = parseInt(multMatch[2], 10);
      return { lines: Array(count).fill(dia), desc: s };
    }
    const parts = s.split('+').map(p => {
      const m = p.match(/(\d+(?:\.\d+)?)/);
      return m ? parseFloat(m[1]) : null;
    }).filter(n => n !== null && n > 0);
    if (parts.length > 0) {
      return { lines: parts, desc: s };
    }
  }
  const d = Math.max(0.5, Number(config) || 6);
  return { lines: [d], desc: `${d} inch` };
}

/**
 * Resolusi Kondisi Site Dinamis untuk Trestle & Dermaga Jetty LNGC/FSRU.
 * Jika Fitur Cuaca Tidak Aktif (weatherEnabled = false / null):
 * - Trestle: 'No Site' (Kondisi baseline unburdened tanpa amplifikasi gelombang eksternal)
 * - Jetty: 'BASE' (Tanpa koefisien amplifikasi beban laut dinamis)
 *
 * Jika Fitur Cuaca Aktif (weatherEnabled = true):
 * Menghubungkan tinggi gelombang signifikan (Hs) & kecepatan angin ke 6 tingkatan site sensitivitas:
 * - Hs <= 0.3m -> SITE_1 / 'SAFE'
 * - 0.3 < Hs <= 0.7m -> SITE_2 / 'MILD'
 * - 0.7 < Hs <= 1.5m -> SITE_3 / 'MODERATE'
 * - 1.5 < Hs <= 2.2m -> SITE_4 / 'BAD'
 * - 2.2 < Hs <= 4.0m -> SITE_5 / 'VERY BAD'
 * - Hs > 4.0m -> SITE_6 / 'EXTREME / WORST'
 */
function resolveSiteConditionAndKey(weatherEnabled = false, waveHeightM = null, windSpeedKnots = null, explicitSite = null) {
  if (explicitSite) {
    const s = String(explicitSite).toUpperCase();
    if (['SITE_1', 'SAFE'].includes(s)) return { siteKey: 'SITE_1', siteCondition: 'SAFE', description: 'Explicit: Site 1 / SAFE' };
    if (['SITE_2', 'MILD'].includes(s)) return { siteKey: 'SITE_2', siteCondition: 'MILD', description: 'Explicit: Site 2 / MILD' };
    if (['SITE_3', 'MODERATE'].includes(s)) return { siteKey: 'SITE_3', siteCondition: 'MODERATE', description: 'Explicit: Site 3 / MODERATE' };
    if (['SITE_4', 'BAD'].includes(s)) return { siteKey: 'SITE_4', siteCondition: 'BAD', description: 'Explicit: Site 4 / BAD' };
    if (['SITE_5', 'VERY BAD'].includes(s)) return { siteKey: 'SITE_5', siteCondition: 'VERY BAD', description: 'Explicit: Site 5 / VERY BAD' };
    if (['SITE_6', 'EXTREME', 'EXTREME / WORST'].includes(s)) return { siteKey: 'SITE_6', siteCondition: 'EXTREME / WORST', description: 'Explicit: Site 6 / EXTREME' };
    if (['BASE', 'NO SITE'].includes(s)) return { siteKey: 'BASE', siteCondition: 'No Site', description: 'Explicit: BASE / No Site' };
  }

  if (!weatherEnabled) {
    return {
      siteKey: 'BASE',
      siteCondition: 'No Site',
      waveHeightM: 0,
      windSpeedKnots: 0,
      description: 'Cuaca Nonaktif: Kondisi Dasar (No Site / BASE)',
    };
  }

  const hs = typeof waveHeightM === 'number' && !isNaN(waveHeightM) ? Math.max(0, waveHeightM) : 0.5;
  const wind = typeof windSpeedKnots === 'number' && !isNaN(windSpeedKnots) ? Math.max(0, windSpeedKnots) : 10;

  if (hs <= 0.3) {
    return { siteKey: 'SITE_1', siteCondition: 'SAFE', waveHeightM: hs, windSpeedKnots: wind, description: `Site 1 / SAFE (Hs ${hs.toFixed(2)}m <= 0.3m)` };
  } else if (hs <= 0.7) {
    return { siteKey: 'SITE_2', siteCondition: 'MILD', waveHeightM: hs, windSpeedKnots: wind, description: `Site 2 / MILD (Hs ${hs.toFixed(2)}m <= 0.7m)` };
  } else if (hs <= 1.5) {
    return { siteKey: 'SITE_3', siteCondition: 'MODERATE', waveHeightM: hs, windSpeedKnots: wind, description: `Site 3 / MODERATE (Hs ${hs.toFixed(2)}m <= 1.5m)` };
  } else if (hs <= 2.2) {
    return { siteKey: 'SITE_4', siteCondition: 'BAD', waveHeightM: hs, windSpeedKnots: wind, description: `Site 4 / BAD (Hs ${hs.toFixed(2)}m <= 2.2m)` };
  } else if (hs <= 4.0) {
    return { siteKey: 'SITE_5', siteCondition: 'VERY BAD', waveHeightM: hs, windSpeedKnots: wind, description: `Site 5 / VERY BAD (Hs ${hs.toFixed(2)}m <= 4.0m)` };
  } else {
    return { siteKey: 'SITE_6', siteCondition: 'EXTREME / WORST', waveHeightM: hs, windSpeedKnots: wind, description: `Site 6 / EXTREME (Hs ${hs.toFixed(2)}m > 4.0m)` };
  }
}

/**
 * 1. Tangki Penyimpanan LNG Darat (Unit modular 500 m3)
 * Basis: Rp 18.873.918.955,16 per unit (Tahun 2021)
 */
function getTankStorageCapex(volumeM3, targetYear = 2025, futureInflationPct = 2.5, futureKurs = 16500) {
  const unitSize = tankData.unitSizeM3 || 500;
  const unitPrice2021 = tankData.priceIDR || 18873918955.16;
  const numUnits = Math.ceil(Math.max(1, volumeM3) / unitSize);
  const totalStorageM3 = numUnits * unitSize;
  const baseCapex2021 = numUnits * unitPrice2021;
  const inflMult = getInflationMultiplier(2021, targetYear, futureInflationPct);
  const targetCapexIDR = baseCapex2021 * inflMult;
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);
  const targetCapexUSD = targetCapexIDR / kursTarget;
  const targetAnnualOpexIDR = targetCapexIDR * 0.03;
  const targetAnnualOpexUSD = targetCapexUSD * 0.03;

  const meta = buildCostAssumptionMeta([], totalStorageM3 > volumeM3 ? [`Modular 500m3 step-up (${Math.round(volumeM3)} -> ${totalStorageM3} m3)`] : []);
  return {
    description: `Tangki Penyimpanan LNG Darat (Modular ${unitSize} m³)`,
    calculatedNeeded: `Kebutuhan Storage Aktual: ${Math.round(volumeM3).toLocaleString()} m³`,
    dbReference: `${numUnits} Unit Modular @ ${unitSize} m³ = Total ${totalStorageM3.toLocaleString()} m³ (Basis Rp 18,87 M/unit 2021)`,
    locationType: 'Darat (Onshore)',
    opexRatePct: 3,
    numUnits,
    unitSizeM3: unitSize,
    totalStorageM3,
    baseYear: 2021,
    targetYear,
    baseCapexIDR: baseCapex2021,
    baseCapexUSD: baseCapex2021 / getKursUsdIdr(2021),
    targetCapexIDR,
    targetCapexUSD,
    targetAnnualOpexIDR,
    targetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 2. Total CAPEX ORF (Onshore Regasification Facility)
 * Basis: 2025 IDR (13 kapasitas: 2.2 MMSCFD s.d. 174 MMSCFD)
 */
function getOrfCapex(demandMmscfd, targetYear = 2025, futureInflationPct = 2.5, futureKurs = 16500) {
  const d = Math.max(0.1, demandMmscfd);
  let matched = orfData.find(o => o.capacityMMSCFD >= d);
  const isCappedAtMax = !matched;
  if (!matched) {
    matched = orfData[orfData.length - 1]; // kapasitas terbesar 31.88 MMSCFD
  }
  const inflMult = getInflationMultiplier(2025, targetYear, futureInflationPct);
  const targetCapexIDR = matched.capexIDR * inflMult;
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);
  const targetCapexUSD = targetCapexIDR / kursTarget;
  const targetAnnualOpexIDR = targetCapexIDR * 0.03;
  const targetAnnualOpexUSD = targetCapexUSD * 0.03;

  const lines = matched.pipelineLines || [6];
  const rawDesc = matched.pipelineDiameterDesc || lines.map(x => x + ' inch').join(' + ');
  const desc = lines.length > 1 ? `${rawDesc} (${lines.length}x Multi-Line)` : rawDesc;

  const meta = buildCostAssumptionMeta(
    isCappedAtMax ? ['CAPPED_AT_MAX_MMSCFD'] : [],
    isCappedAtMax ? [`Demand ${d.toFixed(2)} MMSCFD melebihi tier maks ORF (${matched.capacityMMSCFD} MMSCFD)`] : []
  );
  return {
    description: 'Onshore Receiving Facility (ORF)',
    calculatedNeeded: isCappedAtMax
      ? `Throughput Gas Demand: ${d.toFixed(2)} MMSCFD (Capped di batas maks ${matched.capacityMMSCFD} MMSCFD)`
      : `Throughput Gas Demand: ${d.toFixed(2)} MMSCFD`,
    dbReference: isCappedAtMax
      ? `Matriks ORF 2025: Capped di batas maksimum ${matched.capacityMMSCFD} MMSCFD (Basis 2025 IDR)`
      : `Matriks ORF 2025: Step-up ke ${matched.capacityMMSCFD} MMSCFD (Basis 2025 IDR)`,
    note: isCappedAtMax
      ? `Kapasitas demand (${d.toFixed(2)} MMSCFD) melebihi tier maksimum ORF (31.88 MMSCFD), diclamp ke batas maksimum desain ORF 31.88 MMSCFD.`
      : undefined,
    locationType: 'Darat (Onshore)',
    opexRatePct: 3,
    demandMmscfd: d,
    matchedCapacityMMSCFD: matched.capacityMMSCFD,
    isCappedAtMax,
    pipelineDiameterDesc: desc,
    rawPipelineDiameterDesc: rawDesc,
    pipelineLines: lines,
    pipeCount: lines.length,
    totalDiameterInch: lines.reduce((a, b) => a + b, 0),
    baseYear: 2025,
    targetYear,
    baseCapexIDR: matched.capexIDR,
    baseCapexUSD: matched.capexIDR / getKursUsdIdr(2025),
    targetCapexIDR,
    targetCapexUSD,
    targetAnnualOpexIDR,
    targetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 3. CAPEX Regas & Pompa
 * Basis: 2025 IDR (13 kapasitas: 1.1 MMSCFD s.d. 27.36 MMSCFD)
 */
function getRegasPumpCapex(demandMmscfd, targetYear = 2025, futureInflationPct = 2.5, futureKurs = 16500) {
  const d = Math.max(0.1, demandMmscfd);
  let matched = regasPumpData.find(r => r.capacityMMSCFD >= d);
  const isCappedAtMax = !matched;
  if (!matched) {
    matched = regasPumpData[regasPumpData.length - 1];
  }
  const inflMult = getInflationMultiplier(2025, targetYear, futureInflationPct);
  const targetCapexIDR = matched.capexRegasPumpIDR * inflMult;
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);
  const targetCapexUSD = targetCapexIDR / kursTarget;
  const targetAnnualOpexIDR = targetCapexIDR * 0.03;
  const targetAnnualOpexUSD = targetCapexUSD * 0.03;
  const meta = buildCostAssumptionMeta(
    isCappedAtMax ? ['CAPPED_AT_MAX_MMSCFD'] : [],
    isCappedAtMax ? [`Regas demand ${d.toFixed(2)} MMSCFD melebihi tier maks (${matched.capacityMMSCFD} MMSCFD)`] : []
  );

  return {
    description: 'Fasilitas Regasifikasi & Pompa LNG Darat',
    calculatedNeeded: `Kebutuhan Regasifikasi: ${d.toFixed(2)} MMSCFD`,
    dbReference: `Matriks Regas & Pompa 2025: Step-up ke ${matched.capacityMMSCFD} MMSCFD`,
    locationType: 'Darat (Onshore)',
    opexRatePct: 3,
    demandMmscfd: d,
    matchedCapacityMMSCFD: matched.capacityMMSCFD,
    isCappedAtMax,
    baseYear: 2025,
    targetYear,
    baseCapexIDR: matched.capexRegasPumpIDR,
    baseCapexUSD: matched.capexRegasPumpIDR / getKursUsdIdr(2025),
    targetCapexIDR,
    targetCapexUSD,
    targetAnnualOpexIDR,
    targetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 4. Matriks Jetty LNGC (Site Sensitivity BASE s.d. SITE 6)
 * Basis: 2022 IDR (dikonversi via Kurs BI 2022 = Rp 14.870,61)
 */
function getJettyLngcCapex(vesselName, capacityM3, siteKey = 'BASE', targetYear = 2025, futureInflationPct = 2.5, futureKurs = 16500) {
  const isValidSite = ['BASE', 'SITE_1', 'SITE_2', 'SITE_3', 'SITE_4', 'SITE_5', 'SITE_6'].includes(siteKey);
  const validSite = isValidSite ? siteKey : 'BASE';
  const flags = [];
  const notes = [];
  if (!isValidSite && siteKey) {
    flags.push('SITE_FALLBACK');
    notes.push(`Site key "${siteKey}" fallback ke BASE`);
  }

  // 1. Cari exact vessel name
  let matched = jettyLngcData.vessels.find(v => v.vesselName.toLowerCase() === (vesselName || '').toLowerCase());

  // 2. Jika tidak ada nama pas, cari kapal dengan kapasitas terdekat round-up
  if (!matched && typeof capacityM3 === 'number') {
    const sorted = [...jettyLngcData.vessels].sort((a, b) => a.capacityM3 - b.capacityM3);
    matched = sorted.find(v => v.capacityM3 >= capacityM3) || sorted[sorted.length - 1];
    flags.push('TIER_APPROXIMATION');
    notes.push(`Jetty LNGC diproksikan via kapasitas (${capacityM3} m3 -> ${matched.vesselName})`);
  }
  if (!matched) {
    matched = jettyLngcData.vessels[0];
    flags.push('FALLBACK_DEFAULT');
    notes.push(`Jetty LNGC fallback ke ${matched.vesselName}`);
  }

  const siteInfo = matched.siteCapex[validSite] || matched.siteCapex.BASE;
  const baseCapex2022 = siteInfo.jettyCapexIDR_2022;
  const inflMult = getInflationMultiplier(2022, targetYear, futureInflationPct);
  const targetCapexIDR = baseCapex2022 * inflMult;
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);
  const targetCapexUSD = targetCapexIDR / kursTarget;
  const targetAnnualOpexIDR = targetCapexIDR * 0.05;
  const targetAnnualOpexUSD = targetCapexUSD * 0.05;
  const meta = buildCostAssumptionMeta(flags, notes);

  return {
    description: 'Dermaga Sandar (Jetty) LNGC',
    calculatedNeeded: `Kapal Sandar LNGC: ${vesselName || matched.vesselName} (${Math.round(capacityM3 || matched.capacityM3).toLocaleString()} m³)`,
    dbReference: `Matriks Jetty LNGC 2022 (${validSite}): Tier Kapasitas ${matched.capacityM3.toLocaleString()} m³ (${siteInfo.typicalDesign || 'Dolphin Jetty'})`,
    locationType: 'Laut (Marine)',
    opexRatePct: 5,
    vesselName: matched.vesselName,
    capacityM3: matched.capacityM3,
    siteKey: validSite,
    siteName: siteInfo.siteName,
    typicalDesign: siteInfo.typicalDesign,
    baseYear: 2022,
    targetYear,
    baseCapexUSD: siteInfo.jettyCapexUSD,
    baseCapexIDR: baseCapex2022,
    targetCapexIDR,
    targetCapexUSD,
    targetAnnualOpexIDR,
    targetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 5. Matriks Jetty FSRU (Site Sensitivity BASE s.d. SITE 6)
 * Basis: 2022 IDR (dikonversi via Kurs BI 2022 = Rp 14.870,61)
 */
function getJettyFsruCapex(fsruName, capacityM3, siteKey = 'BASE', targetYear = 2025, futureInflationPct = 2.5, futureKurs = 16500) {
  const isValidSite = ['BASE', 'SITE_1', 'SITE_2', 'SITE_3', 'SITE_4', 'SITE_5', 'SITE_6'].includes(siteKey);
  const validSite = isValidSite ? siteKey : 'BASE';
  const flags = [];
  const notes = [];
  if (!isValidSite && siteKey) {
    flags.push('SITE_FALLBACK');
    notes.push(`Site key "${siteKey}" fallback ke BASE`);
  }

  let matched = jettyFsruData.vessels.find(v => v.vesselName.toLowerCase() === (fsruName || '').toLowerCase());
  if (!matched && typeof capacityM3 === 'number') {
    const sorted = [...jettyFsruData.vessels].sort((a, b) => a.capacityM3 - b.capacityM3);
    matched = sorted.find(v => v.capacityM3 >= capacityM3) || sorted[sorted.length - 1];
    flags.push('TIER_APPROXIMATION');
    notes.push(`Jetty FSRU diproksikan via kapasitas (${capacityM3} m3 -> ${matched.vesselName})`);
  }
  if (!matched) {
    matched = jettyFsruData.vessels[0];
    flags.push('FALLBACK_DEFAULT');
    notes.push(`Jetty FSRU fallback ke ${matched.vesselName}`);
  }

  const siteInfo = matched.siteCapex[validSite] || matched.siteCapex.BASE;
  const baseCapex2022 = siteInfo.jettyCapexIDR_2022;
  const inflMult = getInflationMultiplier(2022, targetYear, futureInflationPct);
  const targetCapexIDR = baseCapex2022 * inflMult;
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);
  const targetCapexUSD = targetCapexIDR / kursTarget;
  const targetAnnualOpexIDR = targetCapexIDR * 0.05;
  const targetAnnualOpexUSD = targetCapexUSD * 0.05;
  const meta = buildCostAssumptionMeta(flags, notes);

  return {
    description: 'Dermaga Sandar (Jetty) FSRU',
    calculatedNeeded: `Armada FSRU Sandar: ${fsruName || matched.vesselName} (${Math.round(capacityM3 || matched.capacityM3).toLocaleString()} m³)`,
    dbReference: `Matriks Jetty FSRU 2022 (${validSite}): Tier Kapasitas ${matched.capacityM3.toLocaleString()} m³ (${siteInfo.typicalDesign || 'Island Berth'})`,
    locationType: 'Laut (Marine)',
    opexRatePct: 5,
    vesselName: matched.vesselName,
    capacityM3: matched.capacityM3,
    siteKey: validSite,
    siteName: siteInfo.siteName,
    typicalDesign: siteInfo.typicalDesign,
    baseYear: 2022,
    targetYear,
    baseCapexUSD: siteInfo.jettyCapexUSD,
    baseCapexIDR: baseCapex2022,
    targetCapexIDR,
    targetCapexUSD,
    targetAnnualOpexIDR,
    targetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 6. Database Trestle (3.780 Skenario Slope-Aware)
 * Basis: 2022 IDR (dikonversi via Kurs BI 2022)
 * Parameters:
 * - lengthM: 50 s.d. 1000m (jika > 1000m clamp ke nilai ujung 1000m, snap ceil kelipatan 50m)
 * - depthM: 4 s.d. 12m (jika > 12m clamp ke nilai ujung 12m, snap ceil 1m untuk safety UKC)
 * - siteCondition: 'No Site', 'SAFE', 'MILD', 'MODERATE', 'BAD', 'VERY BAD', 'EXTREME / WORST'
 * - trestleFunction: 'Vehicle / Road + Pipe' atau 'People + Pipe'
 * - pileType: 'Steel Pipe' atau 'Concrete Spun Pile K-600'
 */
/**
 * Helper internal: cari baris tepat di trestleData.scenarios untuk kombinasi tertentu,
 * sekaligus melacak jika siteCondition fallback ke entri terdekat.
 */
function findTrestleScenarioRow(lengthM, depthM, siteCondition, trestleFunction, pileType) {
  let pool = (trestleData.scenarios || []).filter(
    s => s.trestleLengthM === lengthM && s.depthM === depthM
  );
  let siteFallback = false;
  if (siteCondition) {
    const exactSite = pool.filter(s => s.siteCondition.toLowerCase() === siteCondition.toLowerCase());
    if (exactSite.length > 0) {
      pool = exactSite;
    } else {
      siteFallback = true;
    }
  }
  if (trestleFunction && trestleFunction !== 'auto') {
    const isPeople = trestleFunction.toLowerCase().includes('people');
    const filtered = pool.filter(s => s.trestleFunction.toLowerCase().includes(isPeople ? 'people' : 'vehicle'));
    if (filtered.length > 0) pool = filtered;
  }
  if (pileType && pileType !== 'auto') {
    const isConcrete = pileType.toLowerCase().includes('concrete');
    const filtered = pool.filter(s => s.pileType.toLowerCase().includes(isConcrete ? 'concrete' : 'steel'));
    if (filtered.length > 0) pool = filtered;
  }
  return { pool, siteFallback };
}

/**
 * Hitung satu kombinasi (trestleFunction, pileType) pada (effectiveLength, effectiveDepth)
 * memakai lookup eksak (<=1000m & <=12m) atau Ekstrapolasi Bilinear Inkremental (C-05).
 */
function evaluateTrestleStructureAtTarget({
  effectiveLength,
  effectiveDepth,
  siteCondition,
  trestleFunction,
  pileType,
}) {
  const extrapolateAxis = (valL1, valL2, l1, l2, targetL) =>
    valL2 + ((valL2 - valL1) / (l2 - l1)) * (targetL - l2);

  // Jika L <= 1000 & D <= 12: lookup langsung dari DB
  if (effectiveLength <= 1000 && effectiveDepth <= 12) {
    const { pool, siteFallback } = findTrestleScenarioRow(
      effectiveLength, effectiveDepth, siteCondition, trestleFunction, pileType
    );
    const sorted = [...pool].sort((a, b) => a.totalTrestleCapexUSD - b.totalTrestleCapexUSD);
    if (sorted[0]) {
      return {
        row: sorted[0],
        siteFallback,
        method: 'EXACT_DB_LOOKUP',
      };
    }
  }

  // Untuk L > 1000m dan/atau D > 12m: evaluasi setiap kombinasi unik (trestleFunction, pileType)
  const baseL = effectiveLength <= 1000 ? effectiveLength : 1000;
  const { pool: samplePool, siteFallback } = findTrestleScenarioRow(
    baseL, 8, siteCondition, trestleFunction, pileType
  );
  const comboMap = new Map();
  for (const s of samplePool) {
    const key = `${s.siteCondition}||${s.trestleFunction}||${s.pileType}`;
    if (!comboMap.has(key)) comboMap.set(key, s);
  }
  const combos = Array.from(comboMap.values());
  const results = [];

  for (const c of combos) {
    const getAt = (L, D) =>
      (trestleData.scenarios || []).find(
        s =>
          s.trestleLengthM === L &&
          s.depthM === D &&
          s.siteCondition === c.siteCondition &&
          s.trestleFunction === c.trestleFunction &&
          s.pileType === c.pileType
      );

    const buildLengthExtrapolated = (D) => {
      if (effectiveLength <= 1000) return getAt(effectiveLength, D);
      const r500 = getAt(500, D);
      const r1000 = getAt(1000, D);
      if (!r500 || !r1000) return null;
      const fields = [
        'upperCapexUSD', 'upperCapexIDR_2022',
        'pilingCapexUSD', 'pilingCapexIDR_2022',
        'substructureCapexUSD', 'substructureCapexIDR_2022',
        'totalTrestleCapexUSD', 'totalTrestleCapexIDR_2022',
        'installedPileM',
      ];
      const out = { ...r1000, trestleLengthM: effectiveLength, depthM: D };
      for (const f of fields) {
        const v500 = Number(r500[f] || (f.endsWith('IDR_2022') ? r500[f.replace('IDR_2022', 'USD')] * 14870.61 : 0));
        const v1000 = Number(r1000[f] || (f.endsWith('IDR_2022') ? r1000[f.replace('IDR_2022', 'USD')] * 14870.61 : 0));
        out[f] = extrapolateAxis(v500, v1000, 500, 1000, effectiveLength);
      }
      return out;
    };

    let finalRow = null;
    if (effectiveDepth <= 12) {
      finalRow = buildLengthExtrapolated(effectiveDepth);
    } else {
      const r8 = buildLengthExtrapolated(8);
      const r12 = buildLengthExtrapolated(12);
      if (r8 && r12) {
        const fields = [
          'upperCapexUSD', 'upperCapexIDR_2022',
          'pilingCapexUSD', 'pilingCapexIDR_2022',
          'substructureCapexUSD', 'substructureCapexIDR_2022',
          'totalTrestleCapexUSD', 'totalTrestleCapexIDR_2022',
          'installedPileM',
        ];
        finalRow = { ...r12, trestleLengthM: effectiveLength, depthM: effectiveDepth };
        for (const f of fields) {
          const v8 = Number(r8[f] || (f.endsWith('IDR_2022') ? r8[f.replace('IDR_2022', 'USD')] * 14870.61 : 0));
          const v12 = Number(r12[f] || (f.endsWith('IDR_2022') ? r12[f.replace('IDR_2022', 'USD')] * 14870.61 : 0));
          finalRow[f] = extrapolateAxis(v8, v12, 8, 12, effectiveDepth);
        }
      }
    }
    if (finalRow) results.push(finalRow);
  }

  results.sort((a, b) => a.totalTrestleCapexUSD - b.totalTrestleCapexUSD);
  if (results[0]) {
    return {
      row: results[0],
      siteFallback,
      method: 'BILINEAR_INCREMENTAL_EXTRAPOLATION',
    };
  }

  const fallbackRow =
    (trestleData.scenarios || []).find(s => s.trestleLengthM === 300 && s.depthM === 8) ||
    trestleData.scenarios[0];
  return {
    row: fallbackRow,
    siteFallback: true,
    method: 'FALLBACK_DEFAULT_300_8',
  };
}

function getTrestleCapex({
  lengthM = 300,
  depthM = 8,
  siteCondition = 'MILD',
  trestleFunction = 'auto',
  pileType = 'auto',
  targetYear = 2025,
  futureInflationPct = 2.5,
  futureKurs = 16500,
}) {
  const rawDepth = typeof depthM === 'number' && !isNaN(depthM) ? depthM : 8;
  const effectiveDepth = rawDepth < 4 ? 4 : Math.ceil(rawDepth);
  const rawLength = typeof lengthM === 'number' && !isNaN(lengthM) ? lengthM : 300;
  const effectiveLength = rawLength < 50 ? 50 : Math.ceil(rawLength / 50) * 50;

  const isTrestleLengthExtended = rawLength > 1000;
  const isDeepWater = rawDepth > 12;

  const slopeTan = effectiveLength > 0 ? (effectiveDepth / effectiveLength) : 0;
  const slopeAngleDeg = Math.atan(slopeTan) * (180 / Math.PI);

  const isAutoFunc = !trestleFunction || trestleFunction === 'auto';
  const isAutoPile = !pileType || pileType === 'auto';

  const evalRes = evaluateTrestleStructureAtTarget({
    effectiveLength,
    effectiveDepth,
    siteCondition,
    trestleFunction,
    pileType,
  });
  const matched = evalRes.row;

  const inflMult = getInflationMultiplier(2022, targetYear, futureInflationPct);
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);

  const upperCapexIDR = (matched.upperCapexIDR_2022 || (matched.upperCapexUSD * 14870.61)) * inflMult;
  const pilingCapexIDR = (matched.pilingCapexIDR_2022 || (matched.pilingCapexUSD * 14870.61)) * inflMult;
  const substructureCapexIDR = (matched.substructureCapexIDR_2022 || (matched.substructureCapexUSD * 14870.61)) * inflMult;
  const targetCapexIDR = (matched.totalTrestleCapexIDR_2022 || (matched.totalTrestleCapexUSD * 14870.61)) * inflMult;

  const upperCapexUSD = upperCapexIDR / kursTarget;
  const pilingCapexUSD = pilingCapexIDR / kursTarget;
  const substructureCapexUSD = substructureCapexIDR / kursTarget;
  const targetCapexUSD = targetCapexIDR / kursTarget;

  const targetAnnualOpexIDR = targetCapexIDR * 0.05;
  const targetAnnualOpexUSD = targetCapexUSD * 0.05;

  const funcLabel = matched.trestleFunction.includes('People') ? 'People + Pipe' : 'Vehicle / Road + Pipe';
  const pileLabel = matched.pileType.includes('Concrete') ? 'Concrete Spun Pile' : 'Steel Pipe';

  const flags = [];
  const notes = [];
  if (isTrestleLengthExtended) {
    flags.push('EXTENDED_TRESTLE (>1000m)');
    notes.push(`Trestle ${effectiveLength}m > 1.000m diekstrapolasi Bilinear Inkremental (pertimbangkan RC-2/RC-4)`);
  }
  if (isDeepWater) {
    flags.push('CONDITIONAL / DEEP_WATER (>12m)');
    notes.push(`CONDITIONAL / DEEP_WATER (>12m): Kedalaman ${effectiveDepth}m > 12m (risiko tekuk tiang panjang — bandingkan dengan RC-2 FSU / RC-4 Subsea)`);
  }
  if (evalRes.siteFallback) {
    flags.push('SITE_FALLBACK');
    notes.push(`Site condition "${siteCondition}" fallback ke "${matched.siteCondition}"`);
  }
  if (evalRes.method === 'FALLBACK_DEFAULT_300_8') {
    flags.push('FALLBACK_DEFAULT');
    notes.push('Trestle fallback ke titik default L=300m, D=8m');
  }
  const meta = buildCostAssumptionMeta(flags, notes);
  const engineeringWarning =
    isDeepWater
      ? `CONDITIONAL / DEEP_WATER (>12m): D=${effectiveDepth}m (>12m)${isTrestleLengthExtended ? `, L=${effectiveLength}m (>1000m)` : ''} — pertimbangkan RC-2 (FSU) / RC-4 (Subsea).`
      : (isTrestleLengthExtended ? `EXTENDED_TRESTLE: L=${effectiveLength}m (>1000m) — bandingkan dengan RC-4 (Subsea).` : null);

  return {
    description: `Jembatan Trestle & Pipe Rack (${funcLabel} · ${pileLabel})`,
    calculatedNeeded: `Kedalaman Alami: ${rawDepth.toFixed(1)}m | Panjang Trestle: ${rawLength.toFixed(0)}m | Slope tan θ: ${slopeTan.toFixed(4)} (θ: ${slopeAngleDeg.toFixed(2)}°)`,
    dbReference: `Database 2026 (${evalRes.method}): L=${effectiveLength}m, D=${effectiveDepth}m | ${funcLabel} ${isAutoFunc ? '(AI Auto)' : ''} | Tiang: ${pileLabel} ${isAutoPile ? '(AI Auto)' : ''} (${matched.pilePenetrationM}m penetrasi, total ${Math.round(matched.installedPileM)}m tiang) | Upper: $${Math.round(upperCapexUSD).toLocaleString()}, Piling: $${Math.round(pilingCapexUSD).toLocaleString()}`,
    locationType: 'Laut (Marine)',
    opexRatePct: 5,
    inputLengthM: rawLength,
    inputDepthM: rawDepth,
    snappedLengthM: effectiveLength,
    snappedDepthM: effectiveDepth,
    isTrestleLengthExtended,
    isDeepWater,
    isTrestleLengthCapped: false,
    isDepthCapped: false,
    extrapolationMethod: evalRes.method,
    engineeringWarning,
    slopeTan: parseFloat(slopeTan.toFixed(4)),
    slopeAngleDeg: parseFloat(slopeAngleDeg.toFixed(2)),
    siteCondition: matched.siteCondition,
    trestleFunction: matched.trestleFunction,
    pileType: matched.pileType,
    isAutoTrestleFunction: isAutoFunc,
    isAutoPileType: isAutoPile,
    pilePenetrationM: matched.pilePenetrationM,
    installedPileM: matched.installedPileM,
    upperCapexUSD,
    upperCapexIDR,
    pilingCapexUSD,
    pilingCapexIDR,
    substructureCapexUSD,
    substructureCapexIDR,
    baseYear: 2022,
    targetYear,
    baseCapexUSD: matched.totalTrestleCapexUSD,
    baseCapexIDR: matched.totalTrestleCapexIDR_2022,
    targetCapexUSD,
    targetCapexIDR,
    targetAnnualOpexUSD,
    targetAnnualOpexIDR,
    totalTrestleCapexUSD: targetCapexUSD,
    totalTrestleCapexIDR: targetCapexIDR,
    inflationMultiplier: inflMult,
    ...meta,
  };
}


/**
 * 6b. Pipa di Atas Trestle (Trestle Pipeline - Basis Database Trestle Pipeline Clean 2026)
 * - RC 1 & RC 2: Pipa LNG (Cryogenic SS A312 TP304/304L SMLS Sch 40S + PU Insulation)
 *   Benchmark (IDR/inch-m):
 *   - 2 inch: Rp 991.541/inch-m
 *   - 4 inch: Rp 644.422,5/inch-m
 *   - 6 inch: Rp 1.294.814,67/inch-m
 *   - 10 inch: Rp 1.555.198,7/inch-m
 *   Formula: Length (m) × Diameter (inch) × Benchmark (IDR/inch-m)
 *
 * - RC 3: Pipa Gas (Non-Cryogenic API 5L Gr. B PSL 1 HF-ERW + NORSOK System 1A)
 *   Benchmark: $42.27368270791327 USD / inch-m (basis 6 inch)
 *   Formula: Length (m) × Diameter (inch) × $42.27368270791327
 *
 * Mendukung Multi-Line (Paralel) sesuai konfigurasi ORF (misal 6" + 6", 4" + 6" + 6").
 */
const TRESTLE_LNG_PIPE_BENCHMARKS_IDR = {
  2: 991541.0,
  4: 644422.5,
  6: 1294814.66666667,
  10: 1555198.7,
};
const TRESTLE_GAS_PIPE_BENCHMARK_USD_PER_INCH_M = 42.27368270791327;

function getTrestlePipelineCapex({
  lengthM = 300,
  depthM = 8,
  siteCondition = 'MILD',
  diameterConfig = 6,
  pipelineType = 'GAS', // 'LNG' atau 'GAS'
  targetYear = 2025,
  futureInflationPct = 2.5,
  futureKurs = 16500,
}) {
  const rawDepth = typeof depthM === 'number' && !isNaN(depthM) ? depthM : 8;
  const effectiveDepth = rawDepth < 4 ? 4 : Math.ceil(rawDepth);
  const lookupDepth = effectiveDepth > 12 ? 12 : effectiveDepth;

  const rawLength = typeof lengthM === 'number' && !isNaN(lengthM) ? lengthM : 300;
  const effectiveLength = rawLength < 50 ? 50 : Math.ceil(rawLength / 50) * 50;
  const lookupLength = effectiveLength > 1000 ? 1000 : effectiveLength;
  const lengthScale = effectiveLength > 1000 ? (effectiveLength / 1000) : 1;

  const isTrestleLengthExtended = rawLength > 1000;
  const isDeepWater = rawDepth > 12;

  const L = effectiveLength;
  const { lines, desc } = parsePipelineConfig(diameterConfig);
  const isLng = String(pipelineType).toUpperCase().includes('LNG');
  const funcKeyword = isLng ? 'lng' : 'gas';

  const baseYear = 2022; // Basis Database Trestle & Pipeline Clean
  const kurs2022 = getKursUsdIdr(2022); // Rp 14.870,61
  const inflMult = getInflationMultiplier(baseYear, targetYear, futureInflationPct);
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);

  const linesBreakdown = [];
  const flags = [];
  const notes = [];
  if (isTrestleLengthExtended) {
    flags.push('EXTENDED_TRESTLE_PIPE_SCALE (>1000m)');
    notes.push(`Pipa trestle ${L}m > 1.000m diskalakan linier eksak terhadap baris 1.000m (faktor ${lengthScale.toFixed(4)}x)`);
  }
  if (isDeepWater) {
    flags.push('CONDITIONAL / DEEP_WATER (>12m)');
    notes.push(`Pipa trestle berada pada kedalaman ${effectiveDepth}m (>12m)`);
  }

  let totalBaseCapexUSD = 0;
  let totalBaseCapexIDR = 0;
  let totalTargetCapexIDR = 0;
  let totalTargetCapexUSD = 0;
  let totalTargetAnnualOpexIDR = 0;
  let totalTargetAnnualOpexUSD = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const d = lines[idx];
    let lineBaseCapexUSD = 0;
    let lineBaseCapexIDR = 0;
    let unitRateDesc = '';

    // Direct Exact Row Query from trestleData.scenarios (at lookupLength <= 1000m, scaled cleanly for L > 1000m)
    const siteStr = String(siteCondition || 'No Site').toLowerCase();
    const isBase = siteStr.includes('base') || siteStr.includes('no site');
    const exactSiteRow = (trestleData.scenarios || []).find(s =>
      s.trestleLengthM === lookupLength &&
      s.depthM === lookupDepth &&
      (isBase ? (String(s.siteCondition || '').toLowerCase() === 'no site' || String(s.level || '').toLowerCase() === 'base') : String(s.siteCondition || '').toLowerCase().includes(siteStr)) &&
      String(s.pipelineFunction || '').toLowerCase().includes(funcKeyword) &&
      s.diameterPipelineInch === d
    );
    const anySiteRow = exactSiteRow || (trestleData.scenarios || []).find(s =>
      s.trestleLengthM === lookupLength &&
      s.depthM === lookupDepth &&
      String(s.pipelineFunction || '').toLowerCase().includes(funcKeyword) &&
      s.diameterPipelineInch === d
    );
    if (!exactSiteRow && anySiteRow) {
      flags.push('SITE_FALLBACK');
      notes.push(`Pipa trestle Ø ${d}" fallback ke kondisi "${anySiteRow.siteCondition}"`);
    }

    if (anySiteRow) {
      lineBaseCapexUSD = anySiteRow.totalPipelineCapexUSD * lengthScale;
      const baseIdr1000 = anySiteRow.totalPipelineCapexIDR_2022 || (anySiteRow.totalPipelineCapexUSD * kurs2022);
      lineBaseCapexIDR = baseIdr1000 * lengthScale;
      unitRateDesc = `Row DB 2026${lengthScale > 1 ? ` × ${lengthScale.toFixed(2)}` : ''}: ${anySiteRow.pipelineFunction} Ø ${anySiteRow.diameterPipelineInch}" (${anySiteRow.siteCondition})`;
    } else {
      flags.push('BENCHMARK_FORMULA_FALLBACK');
      notes.push(`Pipa trestle Ø ${d}" menggunakan rumus benchmark per inch-meter`);
      if (isLng) {
        let rateIdrPerInchM = TRESTLE_LNG_PIPE_BENCHMARKS_IDR[d];
        if (!rateIdrPerInchM) {
          if (d <= 2) rateIdrPerInchM = TRESTLE_LNG_PIPE_BENCHMARKS_IDR[2];
          else if (d <= 4) rateIdrPerInchM = TRESTLE_LNG_PIPE_BENCHMARKS_IDR[4];
          else if (d <= 6) rateIdrPerInchM = TRESTLE_LNG_PIPE_BENCHMARKS_IDR[6];
          else rateIdrPerInchM = TRESTLE_LNG_PIPE_BENCHMARKS_IDR[10];
        }
        lineBaseCapexIDR = L * d * rateIdrPerInchM;
        lineBaseCapexUSD = lineBaseCapexIDR / kurs2022;
        unitRateDesc = `Rp ${Math.round(rateIdrPerInchM).toLocaleString('id-ID')}/inch-m (LNG Cryogenic SS304L)`;
      } else {
        const unitCostUsdPerInchM = TRESTLE_GAS_PIPE_BENCHMARK_USD_PER_INCH_M;
        lineBaseCapexUSD = L * d * unitCostUsdPerInchM;
        lineBaseCapexIDR = lineBaseCapexUSD * kurs2022;
        unitRateDesc = `$${unitCostUsdPerInchM.toFixed(2)}/inch-m (Gas API 5L Gr. B)`;
      }
    }

    const lineTargetCapexIDR = lineBaseCapexIDR * inflMult;
    const lineTargetCapexUSD = lineTargetCapexIDR / kursTarget;
    const lineTargetAnnualOpexIDR = lineTargetCapexIDR * 0.05;
    const lineTargetAnnualOpexUSD = lineTargetCapexUSD * 0.05;

    linesBreakdown.push({
      lineIndex: idx + 1,
      diameterInch: d,
      diameterLabel: `${d} inch`,
      unitRateDesc,
      baseCapexUSD: lineBaseCapexUSD,
      baseCapexIDR: lineBaseCapexIDR,
      targetCapexIDR: lineTargetCapexIDR,
      targetCapexUSD: lineTargetCapexUSD,
      targetAnnualOpexIDR: lineTargetAnnualOpexIDR,
      targetAnnualOpexUSD: lineTargetAnnualOpexUSD,
    });

    totalBaseCapexUSD += lineBaseCapexUSD;
    totalBaseCapexIDR += lineBaseCapexIDR;
    totalTargetCapexIDR += lineTargetCapexIDR;
    totalTargetCapexUSD += lineTargetCapexUSD;
    totalTargetAnnualOpexIDR += lineTargetAnnualOpexIDR;
    totalTargetAnnualOpexUSD += lineTargetAnnualOpexUSD;
  }

  const totalDia = lines.reduce((a, b) => a + b, 0);
  const typeLabel = isLng ? 'Pipa LNG di Trestle (Cryogenic SS304L + PU)' : 'Pipa Gas di Trestle (Carbon Steel API 5L Gr. B)';
  const meta = buildCostAssumptionMeta(flags, notes);

  return {
    description: typeLabel,
    calculatedNeeded: `Panjang Pipa di Trestle: ${L.toFixed(0)} m | Konfigurasi: ${desc} (${lines.length} Jalur)`,
    dbReference: `Database Trestle Pipeline 2026${lengthScale > 1 ? ` (Linear Scale ${lengthScale.toFixed(2)}x)` : ''}: ${isLng ? 'LNG Pipeline' : 'Gas Pipeline'} (${lines.length} Jalur: ${desc})`,
    locationType: 'Laut (Marine)',
    opexRatePct: 5,
    lengthMeters: L,
    isTrestleLengthExtended,
    isDeepWater,
    scalingMethod: isTrestleLengthExtended ? 'EXACT_LINEAR_1000M_SCALE' : 'EXACT_DB_LOOKUP',
    diameterDesc: desc,
    pipeCount: lines.length,
    lines,
    totalDiameterInch: totalDia,
    diameterInch: totalDia,
    pipelineType: isLng ? 'LNG' : 'GAS',
    linesBreakdown,
    baseYear,
    targetYear,
    baseCapexUSD: totalBaseCapexUSD,
    baseCapexIDR: totalBaseCapexIDR,
    targetCapexIDR: totalTargetCapexIDR,
    targetCapexUSD: totalTargetCapexUSD,
    targetAnnualOpexIDR: totalTargetAnnualOpexIDR,
    targetAnnualOpexUSD: totalTargetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 7. Offshore Subsea Pipeline (RC-4)
 * Basis: 2023 IDR (dikonversi via Kurs BI 2023 = Rp 15.255,05)
 * Formula interpolasi kurva biaya log-log dari 12 titik kalibrasi (0.15 km s.d. 207 km)
 * Mendukung kalkulasi per cabang (multi-pipe / parallel lines) dijumlahkan secara transparan.
 */
function getOffshorePipelineCapex(lengthKm, diameterConfig = 16, targetYear = 2025, futureInflationPct = 2.5, futureKurs = 16500) {
  const L = Math.max(0.05, lengthKm);
  const { lines, desc } = parsePipelineConfig(diameterConfig);

  let unitCostUSD = 150.0;
  if (L <= offshorePipeData[0].lengthKm) {
    unitCostUSD = offshorePipeData[0].costPerMeterInchUSD;
  } else if (L >= offshorePipeData[offshorePipeData.length - 1].lengthKm) {
    unitCostUSD = offshorePipeData[offshorePipeData.length - 1].costPerMeterInchUSD;
  } else {
    for (let i = 0; i < offshorePipeData.length - 1; i++) {
      const p1 = offshorePipeData[i];
      const p2 = offshorePipeData[i + 1];
      if (L >= p1.lengthKm && L <= p2.lengthKm) {
        const t = (Math.log(L) - Math.log(p1.lengthKm)) / (Math.log(p2.lengthKm) - Math.log(p1.lengthKm));
        unitCostUSD = Math.exp(Math.log(p1.costPerMeterInchUSD) + t * (Math.log(p2.costPerMeterInchUSD) - Math.log(p1.costPerMeterInchUSD)));
        break;
      }
    }
  }

  const lengthMeters = L * 1000;
  const kurs2023 = getKursUsdIdr(2023);
  const inflMult = getInflationMultiplier(2023, targetYear, futureInflationPct);
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);

  const linesBreakdown = [];
  let totalBaseCapexUSD2023 = 0;
  let totalBaseCapexIDR2023 = 0;
  let totalTargetCapexIDR = 0;
  let totalTargetCapexUSD = 0;
  let totalTargetAnnualOpexIDR = 0;
  let totalTargetAnnualOpexUSD = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const d = lines[idx];
    const lineCapexUSD2023 = lengthMeters * d * unitCostUSD;
    const lineBaseCapexIDR2023 = lineCapexUSD2023 * kurs2023;
    const lineTargetCapexIDR = lineBaseCapexIDR2023 * inflMult;
    const lineTargetCapexUSD = lineTargetCapexIDR / kursTarget;
    const lineTargetAnnualOpexIDR = lineTargetCapexIDR * 0.05;
    const lineTargetAnnualOpexUSD = lineTargetCapexUSD * 0.05;

    linesBreakdown.push({
      lineIndex: idx + 1,
      diameterInch: d,
      diameterLabel: `${d} inch`,
      baseCapexUSD: lineCapexUSD2023,
      baseCapexIDR: lineBaseCapexIDR2023,
      targetCapexIDR: lineTargetCapexIDR,
      targetCapexUSD: lineTargetCapexUSD,
      targetAnnualOpexIDR: lineTargetAnnualOpexIDR,
      targetAnnualOpexUSD: lineTargetAnnualOpexUSD,
    });

    totalBaseCapexUSD2023 += lineCapexUSD2023;
    totalBaseCapexIDR2023 += lineBaseCapexIDR2023;
    totalTargetCapexIDR += lineTargetCapexIDR;
    totalTargetCapexUSD += lineTargetCapexUSD;
    totalTargetAnnualOpexIDR += lineTargetAnnualOpexIDR;
    totalTargetAnnualOpexUSD += lineTargetAnnualOpexUSD;
  }

  const totalDia = lines.reduce((a, b) => a + b, 0);
  const isOutOfCurve = L < offshorePipeData[0].lengthKm || L > offshorePipeData[offshorePipeData.length - 1].lengthKm;
  const meta = buildCostAssumptionMeta(
    isOutOfCurve ? ['CURVE_BOUNDARY_CLAMP'] : [],
    isOutOfCurve ? [`Panjang pipa subsea ${L.toFixed(2)} km di luar rentang kalibrasi kurva; memakai unit cost ujung`] : []
  );

  return {
    description: 'Pipa Offshore Subsea (Cryogenic / Gas Subsea)',
    calculatedNeeded: `Panjang Rute Subsea: ${L.toFixed(2)} km (${lengthMeters.toFixed(0)} m), Konfigurasi: ${desc} (${lines.length} Jalur)`,
    dbReference: `Kurva Subsea 2023: Unit Cost ${unitCostUSD.toFixed(1)}/m-inch (${lines.length} Jalur: ${desc})`,
    locationType: 'Laut (Marine)',
    opexRatePct: 5,
    lengthKm: L,
    lengthMeters,
    diameterDesc: desc,
    pipeCount: lines.length,
    lines,
    totalDiameterInch: totalDia,
    diameterInch: totalDia,
    linesBreakdown,
    costPerMeterInchUSD: unitCostUSD,
    baseYear: 2023,
    targetYear,
    baseCapexUSD: totalBaseCapexUSD2023,
    baseCapexIDR: totalBaseCapexIDR2023,
    targetCapexIDR: totalTargetCapexIDR,
    targetCapexUSD: totalTargetCapexUSD,
    targetAnnualOpexIDR: totalTargetAnnualOpexIDR,
    targetAnnualOpexUSD: totalTargetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 8. Onshore Gas Pipeline
 * Basis: 2027 USD (5 titik panjang: 1 km s.d. 10 km)
 * Untuk tahun > 2025, kurs dan inflasi dihitung berdasarkan asumsi proyeksi pengguna.
 * Mendukung kalkulasi per cabang (multi-pipe / parallel lines) dijumlahkan secara transparan.
 */
function getOnshorePipelineCapex(lengthMeters, diameterConfig = 16, targetYear = 2025, futureKurs = 16500, futureInflationPct = 2.5) {
  const L = Math.max(100, lengthMeters);
  const { lines, desc } = parsePipelineConfig(diameterConfig);

  let unitCostUSD = 38.0;
  if (L <= onshorePipeData[0].lengthMeters) {
    unitCostUSD = onshorePipeData[0].costPerDiaInchUSD;
  } else if (L >= onshorePipeData[onshorePipeData.length - 1].lengthMeters) {
    unitCostUSD = onshorePipeData[onshorePipeData.length - 1].costPerDiaInchUSD;
  } else {
    for (let i = 0; i < onshorePipeData.length - 1; i++) {
      const p1 = onshorePipeData[i];
      const p2 = onshorePipeData[i + 1];
      if (L >= p1.lengthMeters && L <= p2.lengthMeters) {
        const t = (L - p1.lengthMeters) / (p2.lengthMeters - p1.lengthMeters);
        unitCostUSD = p1.costPerDiaInchUSD + t * (p2.costPerDiaInchUSD - p1.costPerDiaInchUSD);
        break;
      }
    }
  }

  const kurs = getKursUsdIdr(targetYear, futureKurs);
  const inflMult = getInflationMultiplier(2027, targetYear, futureInflationPct);

  const linesBreakdown = [];
  let totalCapexUSD2027 = 0;
  let totalTargetCapexIDR = 0;
  let totalTargetCapexUSD = 0;
  let totalTargetAnnualOpexIDR = 0;
  let totalTargetAnnualOpexUSD = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const d = lines[idx];
    const lineCapexUSD2027 = L * d * unitCostUSD;
    const lineCapexIDR2027 = lineCapexUSD2027 * kurs;
    const lineTargetCapexIDR = lineCapexIDR2027 * inflMult;
    const lineTargetCapexUSD = lineTargetCapexIDR / kurs;
    const lineTargetAnnualOpexIDR = lineTargetCapexIDR * 0.03;
    const lineTargetAnnualOpexUSD = lineTargetCapexUSD * 0.03;

    linesBreakdown.push({
      lineIndex: idx + 1,
      diameterInch: d,
      diameterLabel: `${d} inch`,
      capexUSD2027: lineCapexUSD2027,
      targetCapexIDR: lineTargetCapexIDR,
      targetCapexUSD: lineTargetCapexUSD,
      targetAnnualOpexIDR: lineTargetAnnualOpexIDR,
      targetAnnualOpexUSD: lineTargetAnnualOpexUSD,
    });

    totalCapexUSD2027 += lineCapexUSD2027;
    totalTargetCapexIDR += lineTargetCapexIDR;
    totalTargetCapexUSD += lineTargetCapexUSD;
    totalTargetAnnualOpexIDR += lineTargetAnnualOpexIDR;
    totalTargetAnnualOpexUSD += lineTargetAnnualOpexUSD;
  }

  const totalDia = lines.reduce((a, b) => a + b, 0);
  const isOutOfCurve = L < onshorePipeData[0].lengthMeters || L > onshorePipeData[onshorePipeData.length - 1].lengthMeters;
  const meta = buildCostAssumptionMeta(
    isOutOfCurve ? ['CURVE_BOUNDARY_CLAMP'] : [],
    isOutOfCurve ? [`Panjang pipa darat ${L}m di luar rentang kalibrasi kurva (1-10 km)`] : []
  );

  return {
    description: 'Pipa Transmisi Gas Onshore (Bibir Pantai ke Demand)',
    calculatedNeeded: `Jarak Darat ke Demand: ${(L / 1000).toFixed(2)} km (${L.toFixed(0)} m), Konfigurasi: ${desc} (${lines.length} Jalur)`,
    dbReference: `Kurva Onshore 2027: Unit Cost ${unitCostUSD.toFixed(1)}/inch-m (${lines.length} Jalur: ${desc})`,
    locationType: 'Darat (Onshore)',
    opexRatePct: 3,
    lengthMeters: L,
    diameterDesc: desc,
    pipeCount: lines.length,
    lines,
    totalDiameterInch: totalDia,
    diameterInch: totalDia,
    linesBreakdown,
    costPerDiaInchUSD: unitCostUSD,
    baseYear: 2027,
    targetYear,
    totalCapexUSD: totalTargetCapexUSD,
    targetKurs: kurs,
    targetCapexIDR: totalTargetCapexIDR,
    targetCapexUSD: totalTargetCapexUSD,
    targetAnnualOpexIDR: totalTargetAnnualOpexIDR,
    targetAnnualOpexUSD: totalTargetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 9. Armada FSRU (Kalkulasi CAPEX & Time Charter IDR)
 */
function getFsruCost(fsruName, capacityM3, targetYear = 2025, futureInflationPct = 2.5, futureKurs = 16500, lngcCapacityM3 = null, requiredSendoutMmscfd = null) {
  if (typeof fsruName === 'object' && fsruName !== null) {
    const opts = fsruName;
    fsruName = opts.fsruName;
    capacityM3 = opts.capacityM3 ?? opts.storageM3 ?? opts.storageVolumeM3;
    targetYear = opts.targetYear || 2025;
    futureInflationPct = opts.futureInflationPct ?? 2.5;
    futureKurs = opts.futureKurs || 16500;
    lngcCapacityM3 = opts.lngcCapacityM3 ?? opts.vesselCapacityM3;
    requiredSendoutMmscfd = opts.requiredSendoutMmscfd ?? opts.sizingMmscfd ?? opts.peakDemandMmscfd;
  }
  let matched = typeof fsruName === 'string' && fsruName.trim()
    ? fsruData.vessels.find(v => v.fsru_name.toLowerCase() === fsruName.trim().toLowerCase())
    : null;
  if (!matched && (typeof capacityM3 === 'number' || typeof requiredSendoutMmscfd === 'number')) {
    let candidates = fsruData.vessels;
    // 1. Saring kandidat FSRU yang mampu melayani STS LNGC (design_lngc_max_m3 >= lngcCapacityM3)
    if (typeof lngcCapacityM3 === 'number' && lngcCapacityM3 > 0) {
      const filtered = candidates.filter(v => (v.design_lngc_max_m3 || 999999) >= lngcCapacityM3);
      if (filtered.length > 0) candidates = filtered;
    }
    // 2. Saring kandidat FSRU yang memenuhi kapasitas sendout regasifikasi (peak_sendout_mmscfd >= requiredSendoutMmscfd)
    if (typeof requiredSendoutMmscfd === 'number' && requiredSendoutMmscfd > 0) {
      const filtered = candidates.filter(v => (v.peak_sendout_mmscfd || 9999) >= requiredSendoutMmscfd);
      if (filtered.length > 0) candidates = filtered;
    }
    // 3. Urutkan berdasarkan kapasitas tangki storage dan pilih yang memenuhi kebutuhan volume storage
    const targetCap = Math.max(0, Number(capacityM3) || 0);
    const sorted = [...candidates].sort((a, b) => a.storage_m3 - b.storage_m3);
    matched = sorted.find(v => v.storage_m3 >= targetCap) || sorted[sorted.length - 1];
  }
  if (!matched) {
    matched = fsruData.vessels[0];
  }

  const borPct = matched.bor_base_pct_day || 0.15;
  const regasType = matched.regas_type || 'Onboard Regasification Unit (Vaporizer)';
  const beamM = matched.beam_m || 22.7;
  const loaM = matched.loa_m || 125.8;
  const draftM = matched.draft_m || 7.2;
  const containment = matched.containment || 'Membrane / Type-C';
  const sendoutMMSCFD = matched.peak_sendout_mmscfd || 24;
  const transferRate = matched.max_lng_transfer_rate_m3h || (matched.raw_attributes && matched.raw_attributes.Max_LNG_Transfer_Rate_m3h) || 3000;

  const stsCompatible = !lngcCapacityM3 || ((matched.design_lngc_max_m3 || 999999) >= lngcCapacityM3);
  const stsClearanceNote = stsCompatible
    ? `STS Clearance Aman: Max LNGC ${matched.design_lngc_max_m3 ? matched.design_lngc_max_m3.toLocaleString() : 'N/A'} m³ >= LNGC Aktif ${Math.round(lngcCapacityM3 || 0).toLocaleString()} m³`
    : `STS Clearance Peringatan: Max LNGC ${matched.design_lngc_max_m3 || 'N/A'} m³ < LNGC Aktif ${Math.round(lngcCapacityM3 || 0).toLocaleString()} m³`;

  let baseCapexIDR = 0;
  let baseYear = 2022;
  let tcPerDayIDR = null;

  if (matched.capex_idr_2022) {
    baseCapexIDR = matched.capex_idr_2022;
    baseYear = 2022;
    tcPerDayIDR = matched.tc_idr_day_2022;
  } else if (matched.capex_idr_actual) {
    baseCapexIDR = matched.capex_idr_actual;
    baseYear = matched.capex_idr_base_year || 2024;
  }

  const inflMult = getInflationMultiplier(baseYear, targetYear, futureInflationPct);
  const targetCapexIDR = baseCapexIDR * inflMult;
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);
  const targetCapexUSD = targetCapexIDR / kursTarget;
  // Standarisasi OPEX Fasilitas Laut: 5% dari CAPEX (Revisi Konsistensi 2026)
  const targetAnnualOpexUSD = targetCapexUSD * 0.05;
  const targetAnnualOpexIDR = targetCapexIDR * 0.05;
  const targetTcPerDayUSD = targetAnnualOpexUSD / 365;
  const targetTcPerDayIDR = targetAnnualOpexIDR / 365;
  const fsruFlags = [];
  const fsruNotes = [];
  if (!stsCompatible) {
    fsruFlags.push('STS_LIMIT_WARNING');
    fsruNotes.push(stsClearanceNote);
  }
  const meta = buildCostAssumptionMeta(fsruFlags, fsruNotes);

  return {
    description: `Armada FSRU (${matched.fsru_name})`,
    calculatedNeeded: `Kapasitas FSRU: ${matched.storage_m3.toLocaleString()} m³, Sendout ${sendoutMMSCFD} MMSCFD | BOR: ${borPct}%/hari | Regas: ${regasType.split(';')[0]} | ${stsClearanceNote}`,
    dbReference: `Armada FSRU Basis 2022: Draft ${draftM}m, LOA ${loaM}m, Lebar ${beamM}m, STS Max LNGC ${matched.design_lngc_max_m3 ? matched.design_lngc_max_m3.toLocaleString() : 'N/A'} m³, OPEX Standar Laut (5% CAPEX: ${Math.round(targetAnnualOpexUSD).toLocaleString()}/thn)`,
    locationType: 'Laut (Marine)',
    opexRatePct: 5,
    fsruName: matched.fsru_name,
    capacityM3: matched.storage_m3,
    peakSendoutMMSCFD: sendoutMMSCFD,
    borPctDay: borPct,
    regasType,
    beamM,
    loaM,
    draftM,
    containment,
    maxLngTransferRateM3H: transferRate,
    builtYear: matched.built_year,
    designLNGCMaxM3: matched.design_lngc_max_m3,
    stsCompatible,
    stsClearanceNote,
    vesselAgeAtTarget: targetYear - (matched.built_year || 2020),
    baseYear,
    targetYear,
    baseCapexIDR,
    baseCapexUSD: baseCapexIDR / getKursUsdIdr(baseYear),
    targetCapexIDR,
    targetCapexUSD,
    targetTcPerDayIDR,
    targetTcPerDayUSD,
    targetAnnualOpexIDR,
    targetAnnualOpexUSD,
    inflationMultiplier: inflMult,
    ...meta,
  };
}

/**
 * 9B. Armada FSU (Floating Storage Unit) & Opsi Konversi FSRU Live Donor
 */
function getFsuCost(candidateName, capacityM3, targetYear = 2026, futureInflationPct = 2.5, futureKurs = 16500) {
  if (typeof candidateName === 'object' && candidateName !== null) {
    const opts = candidateName;
    candidateName = opts.candidateName || opts.fsuName;
    capacityM3 = opts.capacityM3 ?? opts.storageM3 ?? opts.storageVolumeM3;
    targetYear = opts.targetYear || 2026;
    futureInflationPct = opts.futureInflationPct ?? 2.5;
    futureKurs = opts.futureKurs || 16500;
  }
  let matched = null;
  const candidates = fsuData.candidates || [];

  if (candidateName) {
    const q = String(candidateName).trim().toLowerCase();
    matched = candidates.find(c => c.candidate_name.toLowerCase() === q || c.candidate_name.toLowerCase().includes(q));
  }

  if (!matched && typeof capacityM3 === 'number') {
    const sorted = [...candidates].sort((a, b) => a.capacity_m3 - b.capacity_m3);
    matched = sorted.find(c => c.capacity_m3 >= capacityM3) || sorted[sorted.length - 1];
  }

  if (!matched) {
    matched = candidates[0];
  }

  const baseYear = 2026;
  const inflMult = getInflationMultiplier(baseYear, targetYear, futureInflationPct);
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);

  const baseCapexUSD = (matched.fsu_total_capex_usdm || 0) * 1e6;
  const baseOpexAnnualUSD = (matched.fsu_annual_opex_usdm_y || 0) * 1e6;
  const baseOpexDayUSD = baseOpexAnnualUSD / 365;

  const baseCapexIDR = matched.fsu_total_capex_idr_2025 || (baseCapexUSD * 16475.14);
  const baseOpexAnnualIDR = matched.fsu_annual_opex_idr_2025 || (baseOpexAnnualUSD * 16475.14);
  const baseOpexDayIDR = matched.fsu_day_opex_idr_2025 || (baseOpexAnnualIDR / 365);

  const targetCapexIDR = baseCapexIDR * inflMult;
  const targetCapexUSD = targetCapexIDR / kursTarget;

  // Standarisasi OPEX Fasilitas Laut: 5% dari CAPEX (Revisi Konsistensi 2026)
  const targetOpexAnnualUSD = targetCapexUSD * 0.05;
  const targetOpexAnnualIDR = targetCapexIDR * 0.05;
  const targetOpexDayUSD = targetOpexAnnualUSD / 365;
  const targetOpexDayIDR = targetOpexAnnualIDR / 365;

  return {
    description: `Armada FSU (Floating Storage Unit: ${matched.candidate_name})`,
    calculatedNeeded: `Kapasitas FSU: ${matched.capacity_m3.toLocaleString()} m³ (Usable: ${(matched.usable_lng_m3 || matched.capacity_m3 * 0.9).toLocaleString()} m³) · Ketahanan Pasok: ${(matched.autonomy_days || 15).toFixed(1)} Hari`,
    dbReference: `Donor FSU 2026: Segmen ${matched.segment || 'Small'}, Draft/Nav Depth ${(matched.nav_depth_screen_m || 9.3).toFixed(1)}m, Pompa ${matched.effective_unload_m3_h || 12000} m³/jam, OPEX Standar Laut (5% CAPEX: ${Math.round(targetOpexAnnualUSD).toLocaleString()}/thn)`,
    locationType: 'Laut (Marine)',
    opexRatePct: 5,
    candidateName: matched.candidate_name,
    segment: matched.segment,
    capacityM3: matched.capacity_m3,
    usableLngM3: matched.usable_lng_m3,
    buildYear: matched.build_year,
    age2026: matched.age_2026,
    vesselAgeAtTarget: targetYear - (matched.build_year || 2026),
    propulsion: matched.propulsion,
    regasScreenMMSCFD: matched.regas_screen_mmscfd,
    marketGrade: matched.market_grade,
    fsuScheduleGate: matched.fsu_schedule_gate,
    autonomyDays: matched.autonomy_days,
    effectiveUnloadM3H: matched.effective_unload_m3_h,
    dischargeTimeH: matched.discharge_time_h,
    navDepthScreenM: matched.nav_depth_screen_m,
    berthEnvelopeM: matched.berth_envelope_m,
    turningBasinM: matched.turning_basin_m,
    keyCaution: matched.key_caution,
    baseYear,
    targetYear,
    inflationMultiplier: inflMult,
    baseCapexUSD,
    baseCapexIDR,
    targetCapexUSD,
    targetCapexIDR,
    baseOpexAnnualUSD,
    baseOpexAnnualIDR,
    baseOpexDayUSD,
    baseOpexDayIDR,
    targetOpexAnnualUSD,
    targetOpexAnnualIDR,
    targetOpexDayUSD,
    targetOpexDayIDR,
    fsruConversionComparison: {
      capexUSD: (matched.fsru_total_capex_usdm || 0) * 1e6 * inflMult,
      capexIDR: (matched.fsru_total_capex_idr_2025 || 0) * inflMult,
      opexAnnualUSD: (matched.fsru_annual_opex_usdm_y || 0) * 1e6 * inflMult,
      opexAnnualIDR: (matched.fsru_annual_opex_idr_2025 || 0) * inflMult,
      scheduleGate: matched.fsru_schedule_gate,
    },
    raw: matched,
    ...buildCostAssumptionMeta(),
  };
}

const { resolveCoastalWeatherSite } = require('../services/coastalWeatherService');

const DEFAULT_SITE_COORDINATES = {
  'site 1': { lat: -8.7, lon: 115.2, name: 'Site 1 (Bali/Lombok)' },
  'site 2': { lat: -8.3, lon: 116.0, name: 'Site 2 (Lombok)' },
  'site 3': { lat: -8.5, lon: 117.4, name: 'Site 3 (Sumbawa)' },
  'site 4': { lat: -8.6, lon: 119.8, name: 'Site 4 (Flores)' },
  'site 5': { lat: -10.1, lon: 123.6, name: 'Site 5 (Kupang/Timor)' },
  'site 6': { lat: -10.5, lon: 124.5, name: 'Site 6 (Laut Terbuka)' },
  'pltmg kupang': { lat: -10.177, lon: 123.607, name: 'PLTMG Kupang' },
  'mpp jeranjang': { lat: -8.683, lon: 116.116, name: 'MPP Jeranjang' },
  'pltmg rangko': { lat: -8.483, lon: 119.883, name: 'PLTMG Rangko' },
  'pltmg sumbawa': { lat: -8.500, lon: 117.416, name: 'PLTMG Sumbawa' },
  'pltmg bima': { lat: -8.450, lon: 118.716, name: 'PLTMG Bima' },
  'pltmg maumere': { lat: -8.616, lon: 122.216, name: 'PLTMG Maumere' },
  'pltmg alor': { lat: -8.216, lon: 124.516, name: 'PLTMG Alor' },
};

function resolveSiteConditionAndKey(weatherEnabled, waveHeightM, windSpeedKnots, siteCondition, coastalWeather) {
  if (coastalWeather && coastalWeather.siteCondition) {
    return {
      siteKey: coastalWeather.siteKey || 'SITE_1',
      siteCondition: coastalWeather.siteCondition,
      description: coastalWeather.description || `${coastalWeather.siteCondition} (Sensitivitas Cuaca Pesisir)`,
    };
  }

  if (siteCondition) {
    const scUpper = String(siteCondition).toUpperCase().trim();
    const map = {
      'SITE 1': { siteKey: 'SITE_1', siteCondition: 'SAFE' },
      'SITE_1': { siteKey: 'SITE_1', siteCondition: 'SAFE' },
      'SAFE': { siteKey: 'SITE_1', siteCondition: 'SAFE' },
      'SITE 2': { siteKey: 'SITE_2', siteCondition: 'MILD' },
      'SITE_2': { siteKey: 'SITE_2', siteCondition: 'MILD' },
      'MILD': { siteKey: 'SITE_2', siteCondition: 'MILD' },
      'SITE 3': { siteKey: 'SITE_3', siteCondition: 'MODERATE' },
      'SITE_3': { siteKey: 'SITE_3', siteCondition: 'MODERATE' },
      'MODERATE': { siteKey: 'SITE_3', siteCondition: 'MODERATE' },
      'SITE 4': { siteKey: 'SITE_4', siteCondition: 'BAD' },
      'SITE_4': { siteKey: 'SITE_4', siteCondition: 'BAD' },
      'BAD': { siteKey: 'SITE_4', siteCondition: 'BAD' },
      'SITE 5': { siteKey: 'SITE_5', siteCondition: 'VERY BAD' },
      'SITE_5': { siteKey: 'SITE_5', siteCondition: 'VERY BAD' },
      'VERY BAD': { siteKey: 'SITE_5', siteCondition: 'VERY BAD' },
      'VERYBAD': { siteKey: 'SITE_5', siteCondition: 'VERY BAD' },
      'SITE 6': { siteKey: 'SITE_6', siteCondition: 'EXTREME' },
      'SITE_6': { siteKey: 'SITE_6', siteCondition: 'EXTREME' },
      'EXTREME': { siteKey: 'SITE_6', siteCondition: 'EXTREME' },
    };
    if (map[scUpper]) {
      return {
        ...map[scUpper],
        description: `Manual Selection: ${map[scUpper].siteCondition}`,
      };
    }
  }

  if (!weatherEnabled) {
    return {
      siteKey: 'BASE',
      siteCondition: 'No Site',
      description: 'Cuaca OFF — Kondisi Dasar / Standar Lapangan (BASE / No Site)',
    };
  }

  const hs = typeof waveHeightM === 'number' && !isNaN(waveHeightM) ? waveHeightM : 0.5;
  const wind = typeof windSpeedKnots === 'number' && !isNaN(windSpeedKnots) ? windSpeedKnots : 15;

  if (hs <= 0.3) {
    return { siteKey: 'SITE_1', siteCondition: 'SAFE', description: `SAFE (Hs: ${hs}m, Angin: ${wind} kts)` };
  } else if (hs <= 0.7) {
    return { siteKey: 'SITE_2', siteCondition: 'MILD', description: `MILD (Hs: ${hs}m, Angin: ${wind} kts)` };
  } else if (hs <= 1.5) {
    return { siteKey: 'SITE_3', siteCondition: 'MODERATE', description: `MODERATE (Hs: ${hs}m, Angin: ${wind} kts)` };
  } else if (hs <= 2.2) {
    return { siteKey: 'SITE_4', siteCondition: 'BAD', description: `BAD (Hs: ${hs}m, Angin: ${wind} kts)` };
  } else if (hs <= 4.0) {
    return { siteKey: 'SITE_5', siteCondition: 'VERY BAD', description: `VERY BAD (Hs: ${hs}m, Angin: ${wind} kts)` };
  } else {
    return { siteKey: 'SITE_6', siteCondition: 'EXTREME', description: `EXTREME (Hs: ${hs}m, Angin: ${wind} kts)` };
  }
}

/**
 * 10. Master Reference Case Evaluator (RC-1 s/d RC-4)
 * Menghitung CAPEX terperinci per opsi arsitektur receiving terminal:
 * - RC-1: Jetty LNGC + Trestle + Tangki Darat + Regas & Pompa + ORF + Pipa Offshore + Pipa Onshore
 * - RC-2: FSU Vessel + Jetty FSU + Trestle + Regas & Pompa + ORF + Pipa Offshore + Pipa Onshore
 * - RC-3: FSRU Vessel + Jetty FSRU + Trestle + ORF Receiving + Pipa Offshore + Pipa Onshore
 * - RC-4: FSRU Vessel + Dermaga Sandar (Jetty) FSRU + Pipa Offshore Subsea + ORF Bibir Pantai + Pipa Onshore
 * 
 * Standar OPEX Tahunan:
 * - Infrastruktur Darat: 3% dari CAPEX per tahun
 * - Infrastruktur Laut (Marine): 5% dari CAPEX per tahun
 * - Armada (FSU / FSRU): Berdasarkan data OPEX armada kapal donor / time charter
 * 
 * Aturan Verifikasi Draft & Pergeseran Jarak (Navigation Safety Shift):
 * - RC-1 (Land Terminal): LNGC sandar di kedalaman alami jetty darat (tanpa shift).
 * - RC-2, RC-3, RC-4 (Opsi FSU / FSRU): Jika kedalaman alami < draft aman kapal + 1.5m UKC,
 *   posisi sandar/mooring digeser menjauh ke laut sejauh ΔL = Δd / tan(θ),
 *   sehingga panjang Trestle (RC-2, RC-3) atau Subsea Pipeline (RC-4) disesuaikan.
 */
function calculateReferenceCaseCapex(rcType, {
  demandMmscfd = 10,
  peakDemandMmscfd = null,
  storageVolumeM3 = 5000,
  vesselName = 'Shinju Maru No. 2',
  vesselCapacityM3 = 2536,
  vesselDraft = 4.2,
  vesselTransferRateM3H = null,
  fsruName = null,
  fsuName = null,
  trestleLengthM = 300,
  waterDepthM = 8,
  siteCondition = null,
  weatherEnabled = false,
  siteWeatherEnabled = true,
  waveHeightM = null,
  windSpeedKnots = null,
  coastalWeather = null,
  locationName = null,
  lat = null,
  lon = null,
  timeHorizon = null,
  onshorePipelineMeters = 2000,
  offshorePipelineKm = null,
  pipelineDiameterInch = null,
  offshorePipelineDiameterInch = null,
  onshorePipelineDiameterInch = null,
  targetYear = 2025,
  futureKurs = 16500,
  futureInflationPct = 2.5,
  projectYears = 20,
  trestleFunction = 'auto',
  pileType = 'auto',
  horizonDays = 365,
  calendarYearDays = null,
  demandBbtud = null,
  heatingValue = null,
  terminalName = null,
  impactCapex = 0,
  impactOpex = 0,
} = {}) {
  const rc = String(rcType || 'RC-1').toUpperCase();
  const resolvedHv = (heatingValue != null && Number(heatingValue) > 0)
    ? Number(heatingValue)
    : getLngEnergyFactors(terminalName || 'Badak NGL Bontang').ghvBtuScf;
  const kursTarget = getKursUsdIdr(targetYear, futureKurs);

  // 1. Resolusi Peak vs Avg Demand:
  // Continuous process equipment (ORF, Regas & Pompa) di-sizing memakai Peak (Maksimum) Demand.
  // Throughput tahunan energi (MMBTU/thn) & Unit Cost ($/MMBTU) memakai Average Demand.
  const sizingMmscfd = (typeof peakDemandMmscfd === 'number' && peakDemandMmscfd > 0) ? peakDemandMmscfd : demandMmscfd;

  // 2. Resolusi Konfigurasi Diameter Pipa Gas Otomatis dari Matriks ORF:
  const pipeConfig = recommendPipelineConfig(sizingMmscfd);
  const autoDia = pipeConfig.totalDiameterInch;
  const offDia = pipeConfig;
  const onDia = pipeConfig;

  // 3. Resolusi Site Condition Dinamis (Sensitivitas Cuaca):
  let resolvedCoastalWeather = coastalWeather;
  if (!resolvedCoastalWeather && siteWeatherEnabled !== false) {
    let resolvedLat = lat;
    let resolvedLon = lon;
    if ((!resolvedLat || !resolvedLon) && locationName) {
      const q = String(locationName).trim().toLowerCase();
      const matchedCoord = DEFAULT_SITE_COORDINATES[q] || Object.entries(DEFAULT_SITE_COORDINATES).find(([k]) => q.includes(k))?.[1];
      if (matchedCoord) {
        resolvedLat = matchedCoord.lat;
        resolvedLon = matchedCoord.lon;
      }
    }
    if (resolvedLat && resolvedLon) {
      try {
        resolvedCoastalWeather = resolveCoastalWeatherSite(resolvedLat, resolvedLon, timeHorizon, targetYear);
      } catch (e) {
        console.warn('[calculateReferenceCaseCapex] Gagal resolve coastal weather:', e.message);
      }
    }
  }

  const { siteKey: resolvedSiteKey, siteCondition: resolvedSiteCond, description: resolvedSiteDesc } =
    resolveSiteConditionAndKey(weatherEnabled, waveHeightM, windSpeedKnots, siteCondition, resolvedCoastalWeather);

  const naturalDepth = Math.max(1, typeof waterDepthM === 'number' && !isNaN(waterDepthM) ? waterDepthM : 8);
  const naturalLength = Math.max(50, typeof trestleLengthM === 'number' && !isNaN(trestleLengthM) ? trestleLengthM : 300);
  const naturalSlopeTan = naturalLength > 0 ? (naturalDepth / naturalLength) : 0.01;
  const slopeTanSafe = naturalSlopeTan > 0 ? naturalSlopeTan : 0.01;

  // Laju alir pompa transfer kargo LNGC
  const matchedLNGC = lngcData.vessels?.find(v => v.name.toLowerCase() === (vesselName || '').toLowerCase());
  const lngcPumpRate = Number(vesselTransferRateM3H) || matchedLNGC?.transferRateM3H || (vesselCapacityM3 ? Math.max(200, vesselCapacityM3 / 10) : 1000);

  const userTrestleFunction = trestleFunction || 'auto';
  const userPileType = pileType || 'auto';

  const breakdown = {
    rcType: rc,
    rcTitle: '',
    targetYear,
    projectYears,
    kursTarget,
    siteWeatherSensitivity: resolvedCoastalWeather || null,
    sizingParameters: {
      averageDemandMmscfd: demandMmscfd,
      peakDemandMmscfd: sizingMmscfd,
      isPeakSized: sizingMmscfd > demandMmscfd,
      pipeDiameterConfig: pipeConfig,
      pipelineDiameterDesc: pipeConfig.desc,
      pipeCount: pipeConfig.lines.length,
      pipelineLines: pipeConfig.lines,
      offshoreDiameterInch: pipeConfig.totalDiameterInch,
      onshoreDiameterInch: pipeConfig.totalDiameterInch,
      isAutoDiameter: true,
      isAutoOffshoreDiameter: true,
      isAutoOnshoreDiameter: true,
      weatherEnabled: !!weatherEnabled,
      siteWeatherEnabled: siteWeatherEnabled !== false,
      resolvedSiteKey,
      resolvedSiteCondition: resolvedSiteCond,
      siteDescription: resolvedSiteDesc,
      coastalWeather: resolvedCoastalWeather || null,
      vesselTransferRateM3H: lngcPumpRate,
      trestleFunction: userTrestleFunction,
      pileType: userPileType,
    },
    navigationSafetyShift: null,
    stsOperation: null,
    items: {},
    capexBreakdown: {
      daratIDR: 0,
      lautIDR: 0,
      floatingAssetIDR: 0,
      totalCapexIDR: 0,
      totalCapexUSD: 0,
    },
    opexBreakdown: {
      opexDaratAnnualIDR: 0,
      opexLautAnnualIDR: 0,
      opexVesselAnnualIDR: 0,
      totalOpexAnnualIDR: 0,
      totalOpexAnnualUSD: 0,
    },
    totalCapexIDR: 0,
    totalCapexUSD: 0,
    annualizedCapexIDR: 0,
    annualizedCapexUSD: 0,
    totalAnnualOpexIDR: 0,
    totalAnnualOpexUSD: 0,
    totalAnnualCostIDR: 0,
    totalAnnualCostUSD: 0,
    unitCostUSDperMMBTU: null,
  };

  if (rc === 'RC-1') {
    breakdown.rcTitle = 'RC-1: Land-based LNG Storage';
    // RC-1: Kapal LNGC sandar di kedalaman alami pantai. Tidak berlaku pergeseran FSRU/FSU.
    breakdown.navigationSafetyShift = {
      applied: false,
      vesselRole: 'LNGC Aktif',
      vesselName: vesselName || 'LNGC',
      vesselDraftM: vesselDraft || 4.2,
      naturalDepthM: naturalDepth,
      requiredSafeDepthM: (vesselDraft || 4.2) + 1.5,
      depthDeficitM: 0,
      shiftDistanceM: 0,
      adjustedTrestleLengthM: naturalLength,
      adjustedDepthM: naturalDepth,
      note: `RC-1 sandar kapal LNGC (${vesselName || 'LNGC'}, draft ${vesselDraft || 4.2}m) langsung di kedalaman alami jetty (${naturalDepth}m). Tidak ada pergeseran lokasi.`
    };

    const jetty = getJettyLngcCapex(vesselName, vesselCapacityM3, resolvedSiteKey, targetYear, futureInflationPct, futureKurs);
    const trestle = getTrestleCapex({
      lengthM: naturalLength,
      depthM: naturalDepth,
      siteCondition: resolvedSiteCond,
      trestleFunction: userTrestleFunction,
      pileType: userPileType,
      targetYear,
      futureInflationPct,
      futureKurs,
    });
    const tank = getTankStorageCapex(storageVolumeM3, targetYear, futureInflationPct, futureKurs);
    const regasPump = getRegasPumpCapex(sizingMmscfd, targetYear, futureInflationPct, futureKurs);
    const orf = getOrfCapex(sizingMmscfd, targetYear, futureInflationPct, futureKurs);
    const orfPipeConfig = { lines: orf.pipelineLines || pipeConfig.lines, desc: orf.pipelineDiameterDesc || pipeConfig.desc };
    const trestlePipe = getTrestlePipelineCapex({
      lengthM: naturalLength,
      depthM: naturalDepth,
      siteCondition: resolvedSiteCond,
      diameterConfig: orfPipeConfig,
      pipelineType: 'LNG',
      targetYear,
      futureInflationPct,
      futureKurs
    });
    const onPipe = getOnshorePipelineCapex(onshorePipelineMeters, orfPipeConfig, targetYear, futureKurs, futureInflationPct);

    // Keterangan Sizing Transparan
    if (sizingMmscfd > demandMmscfd) {
      orf.calculatedNeeded = `Kapasitas Puncak (Peak): ${sizingMmscfd.toFixed(2)} MMSCFD (Avg: ${demandMmscfd.toFixed(2)} MMSCFD)`;
      regasPump.calculatedNeeded = `Kebutuhan Regas Puncak: ${sizingMmscfd.toFixed(2)} MMSCFD (Avg: ${demandMmscfd.toFixed(2)} MMSCFD)`;
    }

    jetty.standardName = 'Jetty LNGC';
    trestle.standardName = 'Trestle';
    trestlePipe.standardName = 'Pipeline LNG di Trestle';
    tank.standardName = 'LNG Tank';
    regasPump.standardName = 'Regas & Pump';
    orf.standardName = 'Onshore receiving facility (ORF)';
    onPipe.standardName = 'Onshore Pipeline Demand';

    breakdown.items = {
      jettyLNGC: jetty,
      trestle: trestle,
      trestlePipeline: trestlePipe,
      tankStorage: tank,
      regasAndPump: regasPump,
      orfFacility: orf,
      onshorePipeline: onPipe,
    };

    const capexDaratIDR = tank.targetCapexIDR + regasPump.targetCapexIDR + orf.targetCapexIDR + onPipe.targetCapexIDR;
    const capexLautIDR = jetty.targetCapexIDR + trestle.targetCapexIDR + trestlePipe.targetCapexIDR;
    const capexFloatingIDR = 0;

    const opexDaratIDR = tank.targetAnnualOpexIDR + regasPump.targetAnnualOpexIDR + orf.targetAnnualOpexIDR + onPipe.targetAnnualOpexIDR;
    const opexLautIDR = jetty.targetAnnualOpexIDR + trestle.targetAnnualOpexIDR + trestlePipe.targetAnnualOpexIDR;
    const opexVesselIDR = 0;

    breakdown.capexBreakdown = {
      daratIDR: capexDaratIDR,
      lautIDR: capexLautIDR,
      floatingAssetIDR: capexFloatingIDR,
      totalCapexIDR: capexDaratIDR + capexLautIDR + capexFloatingIDR,
      totalCapexUSD: (capexDaratIDR + capexLautIDR + capexFloatingIDR) / kursTarget,
    };

    breakdown.opexBreakdown = {
      opexDaratAnnualIDR: opexDaratIDR,
      opexLautAnnualIDR: opexLautIDR,
      opexVesselAnnualIDR: opexVesselIDR,
      totalOpexAnnualIDR: opexDaratIDR + opexLautIDR + opexVesselIDR,
      totalOpexAnnualUSD: (opexDaratIDR + opexLautIDR + opexVesselIDR) / kursTarget,
    };

  } else if (rc === 'RC-2') {
    breakdown.rcTitle = 'RC-2: FSU + Land Regas';
    // RC-2: Verifikasi draft navigasi & sandar aman untuk armada FSU
    const fsu = getFsuCost(fsuName, storageVolumeM3 || vesselCapacityM3, targetYear, futureInflationPct, futureKurs);
    const requiredDepthFSU = fsu.navDepthScreenM || 9.3; // Standar draft navigasi FSU donor
    const depthDeficit = Math.max(0, requiredDepthFSU - naturalDepth);
    const shiftDistanceM = depthDeficit > 0 ? Math.round(depthDeficit / slopeTanSafe) : 0;
    const adjustedTrestleM = naturalLength + shiftDistanceM;
    const adjustedDepthM = depthDeficit > 0 ? requiredDepthFSU : naturalDepth;

    breakdown.navigationSafetyShift = {
      applied: depthDeficit > 0,
      vesselRole: 'FSU (Floating Storage Unit)',
      vesselName: fsu.candidateName,
      vesselDraftM: parseFloat((requiredDepthFSU - 1.5).toFixed(2)),
      naturalDepthM: naturalDepth,
      requiredSafeDepthM: requiredDepthFSU,
      depthDeficitM: parseFloat(depthDeficit.toFixed(2)),
      slopeTanTheta: parseFloat(slopeTanSafe.toFixed(4)),
      shiftDistanceM,
      adjustedTrestleLengthM: adjustedTrestleM,
      adjustedDepthM,
      note: depthDeficit > 0
        ? `Kedalaman alami (${naturalDepth}m) kurang dari syarat aman navigasi FSU (${requiredDepthFSU}m). Dermaga & Trestle digeser ke laut sejauh +${shiftDistanceM}m (total panjang ${adjustedTrestleM}m).`
        : `Kedalaman alami (${naturalDepth}m) telah memenuhi syarat aman sandar FSU (${requiredDepthFSU}m). Tidak ada pergeseran.`
    };

    const jetty = getJettyLngcCapex(vesselName, vesselCapacityM3, resolvedSiteKey, targetYear, futureInflationPct, futureKurs);
    const trestle = getTrestleCapex({
      lengthM: adjustedTrestleM,
      depthM: adjustedDepthM,
      siteCondition: resolvedSiteCond,
      trestleFunction: userTrestleFunction,
      pileType: userPileType,
      targetYear,
      futureInflationPct,
      futureKurs,
    });
    const regasPump = getRegasPumpCapex(sizingMmscfd, targetYear, futureInflationPct, futureKurs);
    const orf = getOrfCapex(sizingMmscfd, targetYear, futureInflationPct, futureKurs);
    const orfPipeConfig = { lines: orf.pipelineLines || pipeConfig.lines, desc: orf.pipelineDiameterDesc || pipeConfig.desc };
    const trestlePipe = getTrestlePipelineCapex({
      lengthM: adjustedTrestleM,
      depthM: adjustedDepthM,
      siteCondition: resolvedSiteCond,
      diameterConfig: orfPipeConfig,
      pipelineType: 'LNG',
      targetYear,
      futureInflationPct,
      futureKurs
    });
    const onPipe = getOnshorePipelineCapex(onshorePipelineMeters, orfPipeConfig, targetYear, futureKurs, futureInflationPct);

    // Perhitungan Laju Transfer STS & Durasi Sandar Bongkar LNGC -> FSU
    const fsuPumpRate = fsu.effectiveUnloadM3H || 12000;
    const effectiveStsRate = Math.min(lngcPumpRate, fsuPumpRate);
    const stsCargoM3 = vesselCapacityM3 || 2500;
    const stsMooringArmHours = 2.0;
    const stsPumpingHours = parseFloat((stsCargoM3 / effectiveStsRate).toFixed(2));
    const stsTotalDurationHours = parseFloat((stsPumpingHours + stsMooringArmHours).toFixed(2));
    const stsBottleneck = lngcPumpRate <= fsuPumpRate ? `LNGC ${vesselName || 'Armada'}` : `FSU ${fsu.candidateName}`;
    const stsOperation = {
      receivingType: 'FSU',
      vesselName: vesselName || 'LNGC',
      lngcPumpRateM3H: lngcPumpRate,
      fsuPumpRateM3H: fsuPumpRate,
      effectiveStsRateM3H: effectiveStsRate,
      stsCargoM3,
      stsPumpingHours,
      stsMooringArmHours,
      stsTotalDurationHours,
      bottleneck: stsBottleneck,
    };
    breakdown.stsOperation = stsOperation;
    fsu.stsOperation = stsOperation;
    fsu.calculatedNeeded += ` | STS Transfer: ${effectiveStsRate.toLocaleString()} m³/jam (Bottleneck: ${stsBottleneck}) · Durasi STS: ${stsTotalDurationHours} jam (${stsPumpingHours}j pompa + 2j mooring)`;

    if (sizingMmscfd > demandMmscfd) {
      orf.calculatedNeeded = `Kapasitas Puncak (Peak): ${sizingMmscfd.toFixed(2)} MMSCFD (Avg: ${demandMmscfd.toFixed(2)} MMSCFD)`;
      regasPump.calculatedNeeded = `Kebutuhan Regas Puncak: ${sizingMmscfd.toFixed(2)} MMSCFD (Avg: ${demandMmscfd.toFixed(2)} MMSCFD)`;
    }

    fsu.standardName = 'Floating Storage (FSU)';
    jetty.standardName = 'Jetty LNGC';
    trestle.standardName = 'Trestle';
    trestlePipe.standardName = 'Pipeline LNG di Trestle';
    regasPump.standardName = 'Regas & Pump';
    orf.standardName = 'Onshore receiving facility (ORF)';
    onPipe.standardName = 'Onshore Pipeline Demand';

    breakdown.items = {
      fsuVessel: fsu,
      jettyFSU: jetty,
      trestle: trestle,
      trestlePipeline: trestlePipe,
      regasAndPump: regasPump,
      orfFacility: orf,
      onshorePipeline: onPipe,
    };

    const capexDaratIDR = regasPump.targetCapexIDR + orf.targetCapexIDR + onPipe.targetCapexIDR;
    const capexLautIDR = jetty.targetCapexIDR + trestle.targetCapexIDR + trestlePipe.targetCapexIDR;
    const capexFloatingIDR = fsu.targetCapexIDR;

    const opexDaratIDR = regasPump.targetAnnualOpexIDR + orf.targetAnnualOpexIDR + onPipe.targetAnnualOpexIDR;
    const opexLautIDR = jetty.targetAnnualOpexIDR + trestle.targetAnnualOpexIDR + trestlePipe.targetAnnualOpexIDR;
    const opexVesselIDR = fsu.targetOpexAnnualIDR;

    breakdown.capexBreakdown = {
      daratIDR: capexDaratIDR,
      lautIDR: capexLautIDR,
      floatingAssetIDR: capexFloatingIDR,
      totalCapexIDR: capexDaratIDR + capexLautIDR + capexFloatingIDR,
      totalCapexUSD: (capexDaratIDR + capexLautIDR + capexFloatingIDR) / kursTarget,
    };

    breakdown.opexBreakdown = {
      opexDaratAnnualIDR: opexDaratIDR,
      opexLautAnnualIDR: opexLautIDR,
      opexVesselAnnualIDR: opexVesselIDR,
      totalOpexAnnualIDR: opexDaratIDR + opexLautIDR + opexVesselIDR,
      totalOpexAnnualUSD: (opexDaratIDR + opexLautIDR + opexVesselIDR) / kursTarget,
    };

  } else if (rc === 'RC-3') {
    breakdown.rcTitle = 'RC-3: FSRU + Jetty';
    // RC-3: Verifikasi draft sandar aman untuk armada FSRU di Jetty & STS clearance dengan LNGC
    const fsru = getFsruCost({
      fsruName,
      capacityM3: storageVolumeM3,
      targetYear,
      futureInflationPct,
      futureKurs,
      lngcCapacityM3: vesselCapacityM3,
      requiredSendoutMmscfd: sizingMmscfd,
    });
    const requiredDepthFSRU = (fsru.draftM || 7.2) + 1.5; // Draft FSRU + 1.5m UKC (8.7m)
    const depthDeficit = Math.max(0, requiredDepthFSRU - naturalDepth);
    const shiftDistanceM = depthDeficit > 0 ? Math.round(depthDeficit / slopeTanSafe) : 0;
    const adjustedTrestleM = naturalLength + shiftDistanceM;
    const adjustedDepthM = depthDeficit > 0 ? requiredDepthFSRU : naturalDepth;

    breakdown.navigationSafetyShift = {
      applied: depthDeficit > 0,
      vesselRole: 'FSRU Jetty',
      vesselName: fsru.fsruName,
      vesselDraftM: fsru.draftM || 7.2,
      naturalDepthM: naturalDepth,
      requiredSafeDepthM: requiredDepthFSRU,
      depthDeficitM: parseFloat(depthDeficit.toFixed(2)),
      slopeTanTheta: parseFloat(slopeTanSafe.toFixed(4)),
      shiftDistanceM,
      adjustedTrestleLengthM: adjustedTrestleM,
      adjustedDepthM,
      note: depthDeficit > 0
        ? `Kedalaman alami (${naturalDepth}m) kurang dari syarat aman sandar FSRU (${requiredDepthFSRU}m). Trestle dermaga FSRU digeser ke laut sejauh +${shiftDistanceM}m (total panjang ${adjustedTrestleM}m).`
        : `Kedalaman alami (${naturalDepth}m) telah memenuhi syarat aman sandar FSRU (${requiredDepthFSRU}m). Tidak ada pergeseran.`
    };

    const jetty = getJettyFsruCapex(fsruName || fsru.fsruName, storageVolumeM3 || vesselCapacityM3, resolvedSiteKey, targetYear, futureInflationPct, futureKurs);
    const trestle = getTrestleCapex({
      lengthM: adjustedTrestleM,
      depthM: adjustedDepthM,
      siteCondition: resolvedSiteCond,
      trestleFunction: userTrestleFunction,
      pileType: userPileType,
      targetYear,
      futureInflationPct,
      futureKurs,
    });
    const orf = getOrfCapex(sizingMmscfd, targetYear, futureInflationPct, futureKurs);
    const orfPipeConfig = { lines: orf.pipelineLines || pipeConfig.lines, desc: orf.pipelineDiameterDesc || pipeConfig.desc };
    const trestlePipe = getTrestlePipelineCapex({
      lengthM: adjustedTrestleM,
      depthM: adjustedDepthM,
      siteCondition: resolvedSiteCond,
      diameterConfig: orfPipeConfig,
      pipelineType: 'GAS',
      targetYear,
      futureInflationPct,
      futureKurs
    });
    const onPipe = getOnshorePipelineCapex(onshorePipelineMeters, orfPipeConfig, targetYear, futureKurs, futureInflationPct);

    // Perhitungan Laju Transfer STS & Durasi Sandar Bongkar LNGC -> FSRU
    const fsruPumpRate = fsru.maxLngTransferRateM3H || 3000;
    const effectiveStsRate = Math.min(lngcPumpRate, fsruPumpRate);
    const stsCargoM3 = vesselCapacityM3 || 2500;
    const stsMooringArmHours = 2.0;
    const stsPumpingHours = parseFloat((stsCargoM3 / effectiveStsRate).toFixed(2));
    const stsTotalDurationHours = parseFloat((stsPumpingHours + stsMooringArmHours).toFixed(2));
    const stsBottleneck = lngcPumpRate <= fsruPumpRate ? `LNGC ${vesselName || 'Armada'}` : `FSRU ${fsru.fsruName}`;
    const stsOperation = {
      receivingType: 'FSRU',
      vesselName: vesselName || 'LNGC',
      lngcPumpRateM3H: lngcPumpRate,
      fsruPumpRateM3H: fsruPumpRate,
      effectiveStsRateM3H: effectiveStsRate,
      stsCargoM3,
      stsPumpingHours,
      stsMooringArmHours,
      stsTotalDurationHours,
      bottleneck: stsBottleneck,
    };
    breakdown.stsOperation = stsOperation;
    fsru.stsOperation = stsOperation;
    fsru.calculatedNeeded += ` | STS Transfer: ${effectiveStsRate.toLocaleString()} m³/jam (Bottleneck: ${stsBottleneck}) · Durasi STS: ${stsTotalDurationHours} jam (${stsPumpingHours}j pompa + 2j mooring)`;

    if (sizingMmscfd > demandMmscfd) {
      orf.calculatedNeeded = `Kapasitas Puncak (Peak): ${sizingMmscfd.toFixed(2)} MMSCFD (Avg: ${demandMmscfd.toFixed(2)} MMSCFD)`;
    }

    fsru.standardName = 'FSRU';
    jetty.standardName = 'Jetty FSRU';
    trestle.standardName = 'Trestle';
    trestlePipe.standardName = 'Pipeline Gas di Trestle';
    orf.standardName = 'Onshore receiving facility (ORF)';
    onPipe.standardName = 'Onshore Pipeline Demand';

    breakdown.items = {
      fsruVessel: fsru,
      jettyFSRU: jetty,
      trestle: trestle,
      trestlePipeline: trestlePipe,
      orfFacility: orf,
      onshorePipeline: onPipe,
    };

    const capexDaratIDR = orf.targetCapexIDR + onPipe.targetCapexIDR;
    const capexLautIDR = jetty.targetCapexIDR + trestle.targetCapexIDR + trestlePipe.targetCapexIDR;
    const capexFloatingIDR = fsru.targetCapexIDR;

    const opexDaratIDR = orf.targetAnnualOpexIDR + onPipe.targetAnnualOpexIDR;
    const opexLautIDR = jetty.targetAnnualOpexIDR + trestle.targetAnnualOpexIDR + trestlePipe.targetAnnualOpexIDR;
    const opexVesselIDR = fsru.targetAnnualOpexIDR;

    breakdown.capexBreakdown = {
      daratIDR: capexDaratIDR,
      lautIDR: capexLautIDR,
      floatingAssetIDR: capexFloatingIDR,
      totalCapexIDR: capexDaratIDR + capexLautIDR + capexFloatingIDR,
      totalCapexUSD: (capexDaratIDR + capexLautIDR + capexFloatingIDR) / kursTarget,
    };

    breakdown.opexBreakdown = {
      opexDaratAnnualIDR: opexDaratIDR,
      opexLautAnnualIDR: opexLautIDR,
      opexVesselAnnualIDR: opexVesselIDR,
      totalOpexAnnualIDR: opexDaratIDR + opexLautIDR + opexVesselIDR,
      totalOpexAnnualUSD: (opexDaratIDR + opexLautIDR + opexVesselIDR) / kursTarget,
    };

  } else if (rc === 'RC-4') {
    breakdown.rcTitle = 'RC-4: FSRU + Jetty (Offshore Pipeline)';
    // RC-4: Armada FSRU sandar di Dermaga Sandar (Jetty) FSRU Lepas Pantai dengan Pipa Offshore Subsea langsung ke ORF di pantai
    const fsru = getFsruCost({
      fsruName,
      capacityM3: storageVolumeM3,
      targetYear,
      futureInflationPct,
      futureKurs,
      lngcCapacityM3: vesselCapacityM3,
      requiredSendoutMmscfd: sizingMmscfd,
    });

    const requiredDepthFSRU = (fsru.draftM || 7.2) + 1.5; // Draft FSRU + 1.5m UKC
    const depthDeficit = Math.max(0, requiredDepthFSRU - naturalDepth);
    const shiftDistanceM = depthDeficit > 0 ? Math.round(depthDeficit / slopeTanSafe) : 0;
    const naturalPipeKm = typeof offshorePipelineKm === 'number' && offshorePipelineKm > 0 ? offshorePipelineKm : (naturalLength / 1000);
    const adjustedSubseaPipeKm = parseFloat((naturalPipeKm + (shiftDistanceM / 1000)).toFixed(2));

    breakdown.navigationSafetyShift = {
      applied: depthDeficit > 0,
      vesselRole: 'FSRU Jetty (Offshore Subsea Pipeline)',
      vesselName: fsru.fsruName,
      vesselDraftM: fsru.draftM || 7.2,
      naturalDepthM: naturalDepth,
      requiredSafeDepthM: requiredDepthFSRU,
      depthDeficitM: parseFloat(depthDeficit.toFixed(2)),
      slopeTanTheta: parseFloat(slopeTanSafe.toFixed(4)),
      shiftDistanceM,
      adjustedSubseaPipeKm,
      adjustedDepthM: depthDeficit > 0 ? requiredDepthFSRU : naturalDepth,
      note: depthDeficit > 0
        ? `Kedalaman alami (${naturalDepth}m) kurang dari syarat aman sandar FSRU (${requiredDepthFSRU}m). Dermaga Sandar (Jetty) FSRU digeser ke laut sejauh +${shiftDistanceM}m (total panjang pipa subsea ${adjustedSubseaPipeKm} km).`
        : `Kedalaman alami (${naturalDepth}m) telah memenuhi syarat aman sandar FSRU (${requiredDepthFSRU}m). Tidak ada pergeseran.`
    };

    // Matriks CAPEX Dermaga Sandar (Jetty) FSRU (Site Sensitivity BASE s.d. SITE_6)
    const jetty = getJettyFsruCapex(fsruName || fsru.fsruName, storageVolumeM3 || vesselCapacityM3, resolvedSiteKey, targetYear, futureInflationPct, futureKurs);
    jetty.calculatedNeeded = `Dermaga Sandar (Jetty) FSRU Offshore: ${fsru.fsruName || jetty.vesselName} (${Math.round(storageVolumeM3 || fsru.capacityM3).toLocaleString()} m³) | Terhubung Pipa Subsea`;

    const orf = getOrfCapex(sizingMmscfd, targetYear, futureInflationPct, futureKurs);
    const orfPipeConfig = { lines: orf.pipelineLines || pipeConfig.lines, desc: orf.pipelineDiameterDesc || pipeConfig.desc };
    const offPipe = getOffshorePipelineCapex(adjustedSubseaPipeKm, orfPipeConfig, targetYear, futureInflationPct, futureKurs);
    const onPipe = getOnshorePipelineCapex(onshorePipelineMeters, orfPipeConfig, targetYear, futureKurs, futureInflationPct);

    // Perhitungan Laju Transfer STS & Durasi Sandar Bongkar LNGC -> FSRU
    const fsruPumpRate = fsru.maxLngTransferRateM3H || 3000;
    const effectiveStsRate = Math.min(lngcPumpRate, fsruPumpRate);
    const stsCargoM3 = vesselCapacityM3 || 2500;
    const stsMooringArmHours = 2.0;
    const stsPumpingHours = parseFloat((stsCargoM3 / effectiveStsRate).toFixed(2));
    const stsTotalDurationHours = parseFloat((stsPumpingHours + stsMooringArmHours).toFixed(2));
    const stsBottleneck = lngcPumpRate <= fsruPumpRate ? `LNGC ${vesselName || 'Armada'}` : `FSRU ${fsru.fsruName}`;
    const stsOperation = {
      receivingType: 'FSRU',
      vesselName: vesselName || 'LNGC',
      lngcPumpRateM3H: lngcPumpRate,
      fsruPumpRateM3H: fsruPumpRate,
      effectiveStsRateM3H: effectiveStsRate,
      stsCargoM3,
      stsPumpingHours,
      stsMooringArmHours,
      stsTotalDurationHours,
      bottleneck: stsBottleneck,
    };
    breakdown.stsOperation = stsOperation;
    fsru.stsOperation = stsOperation;
    fsru.calculatedNeeded += ` | STS Transfer: ${effectiveStsRate.toLocaleString()} m³/jam (Bottleneck: ${stsBottleneck}) · Durasi STS: ${stsTotalDurationHours} jam (${stsPumpingHours}j pompa + 2j mooring)`;

    if (sizingMmscfd > demandMmscfd) {
      orf.calculatedNeeded = `Kapasitas Puncak (Peak): ${sizingMmscfd.toFixed(2)} MMSCFD (Avg: ${demandMmscfd.toFixed(2)} MMSCFD)`;
    }

    fsru.standardName = 'FSRU';
    jetty.standardName = 'Jetty FSRU';
    offPipe.standardName = 'Offshore Pipeline Gas';
    orf.standardName = 'Onshore receiving facility (ORF)';
    onPipe.standardName = 'Onshore Pipeline Demand';

    breakdown.items = {
      fsruVessel: fsru,
      jettyFSRU: jetty,
      offshorePipeline: offPipe,
      orfFacility: orf,
      onshorePipeline: onPipe,
    };

    const capexDaratIDR = orf.targetCapexIDR + onPipe.targetCapexIDR;
    const capexLautIDR = jetty.targetCapexIDR + offPipe.targetCapexIDR;
    const capexFloatingIDR = fsru.targetCapexIDR;

    const opexDaratIDR = orf.targetAnnualOpexIDR + onPipe.targetAnnualOpexIDR;
    const opexLautIDR = jetty.targetAnnualOpexIDR + offPipe.targetAnnualOpexIDR;
    const opexVesselIDR = fsru.targetAnnualOpexIDR;

    breakdown.capexBreakdown = {
      daratIDR: capexDaratIDR,
      lautIDR: capexLautIDR,
      floatingAssetIDR: capexFloatingIDR,
      totalCapexIDR: capexDaratIDR + capexLautIDR + capexFloatingIDR,
      totalCapexUSD: (capexDaratIDR + capexLautIDR + capexFloatingIDR) / kursTarget,
    };

    breakdown.opexBreakdown = {
      opexDaratAnnualIDR: opexDaratIDR,
      opexLautAnnualIDR: opexLautIDR,
      opexVesselAnnualIDR: opexVesselIDR,
      totalOpexAnnualIDR: opexDaratIDR + opexLautIDR + opexVesselIDR,
      totalOpexAnnualUSD: (opexDaratIDR + opexLautIDR + opexVesselIDR) / kursTarget,
    };
  }

  // Ringkasan Total Biaya & Annualized Cost (mengakomodir faktor risiko bila aktif)
  const multCapex = 1 + (Number(impactCapex) || 0);
  const multOpex = 1 + (Number(impactOpex) || 0);

  breakdown.totalCapexIDR = breakdown.capexBreakdown.totalCapexIDR * multCapex;
  breakdown.totalCapexUSD = breakdown.capexBreakdown.totalCapexUSD * multCapex;
  breakdown.totalAnnualOpexIDR = breakdown.opexBreakdown.totalOpexAnnualIDR * multOpex;
  breakdown.totalAnnualOpexUSD = breakdown.opexBreakdown.totalOpexAnnualUSD * multOpex;

  const pYears = projectYears > 0 ? projectYears : 20;
  breakdown.annualizedCapexIDR = breakdown.totalCapexIDR / pYears;
  breakdown.annualizedCapexUSD = breakdown.totalCapexUSD / pYears;

  breakdown.totalAnnualCostIDR = breakdown.annualizedCapexIDR + breakdown.totalAnnualOpexIDR;
  breakdown.totalAnnualCostUSD = breakdown.annualizedCapexUSD + breakdown.totalAnnualOpexUSD;

  const periodDays = (typeof horizonDays === 'number' && horizonDays > 0) ? horizonDays : 365;
  const calDays = Math.max(365, Number(calendarYearDays) || (periodDays === 366 ? 366 : 365));
  const heatVal = (typeof heatingValue === 'number' && heatingValue > 0) ? heatingValue : resolvedHv;
  const mmbtuPerDay = (typeof demandBbtud === 'number' && demandBbtud > 0)
    ? (demandBbtud * 1000)
    : ((demandMmscfd || 10) * heatVal);
  const annualMmbtu = mmbtuPerDay * periodDays;
  const totalEnergyContractMmbtu = mmbtuPerDay * calDays * pYears;

  const unitCapexUSDperMMBTU = totalEnergyContractMmbtu > 0
    ? parseFloat((breakdown.totalCapexUSD / totalEnergyContractMmbtu).toFixed(4))
    : 0;
  const periodOpexUSD = breakdown.totalAnnualOpexUSD * (periodDays / calDays);
  const unitOpexUSDperMMBTU = annualMmbtu > 0
    ? parseFloat((periodOpexUSD / annualMmbtu).toFixed(4))
    : 0;
  if (annualMmbtu > 0) {
    breakdown.unitCostUSDperMMBTU = parseFloat((unitCapexUSDperMMBTU + unitOpexUSDperMMBTU).toFixed(4));
  } else {
    breakdown.unitCostUSDperMMBTU = 0;
  }
  breakdown.unitCapexUSDperMMBTU = unitCapexUSDperMMBTU;
  breakdown.unitOpexUSDperMMBTU = unitOpexUSDperMMBTU;
  breakdown.annualMmbtu = annualMmbtu;
  breakdown.periodDays = periodDays;
  breakdown.periodOpexUSD = periodOpexUSD;
  breakdown.mmbtuPerDay = mmbtuPerDay;

  // Walkthrough & Detailing Kalkulasi Biaya (Matematis Transparan & Detail Utuh)
  const annualMillionMmbtu = parseFloat((annualMmbtu / 1e6).toFixed(3));
  const periodUnit = periodDays >= 365 ? (periodDays === 365 ? 'thn' : `${periodDays}h`) : `${periodDays}h`;
  breakdown.costWalkthrough = {
    projectYears: pYears,
    demandMmscfd: demandMmscfd,
    demandBbtud: demandBbtud,
    heatingValue: heatVal,
    sizingMmscfd: sizingMmscfd,
    annualMmbtu: annualMmbtu,
    annualMillionMmbtu,
    horizonDays: periodDays,
    throughputFormula: `${(demandMmscfd || 10).toFixed(2)} MMSCFD × ${heatVal} MMBTU/MMSCF × ${periodDays} hari = ${Math.round(annualMmbtu).toLocaleString()} MMBTU/${periodUnit} (${annualMillionMmbtu} Juta MMBTU)`,
    kursTarget: kursTarget,
    totalCapexUSD: breakdown.totalCapexUSD,
    totalCapexIDR: breakdown.totalCapexIDR,
    annualizedCapexUSD: breakdown.annualizedCapexUSD,
    annualizedCapexIDR: breakdown.annualizedCapexIDR,
    unitCapexUSDperMMBTU: unitCapexUSDperMMBTU,
    totalAnnualOpexUSD: breakdown.totalAnnualOpexUSD,
    periodOpexUSD: periodOpexUSD,
    totalAnnualOpexIDR: breakdown.totalAnnualOpexIDR,
    unitOpexUSDperMMBTU: unitOpexUSDperMMBTU,
    totalAnnualCostUSD: breakdown.totalAnnualCostUSD,
    totalAnnualCostIDR: breakdown.totalAnnualCostIDR,
    unitCostUSDperMMBTU: breakdown.unitCostUSDperMMBTU,
    formulaCapex: `Total CAPEX ($${(breakdown.totalCapexUSD / 1e6).toFixed(2)}M) ÷ Total Kontrak (${pYears} thn @ ${Math.round(mmbtuPerDay * 365).toLocaleString()} MMBTU/thn = ${Math.round(totalEnergyContractMmbtu).toLocaleString()} MMBTU) = $${unitCapexUSDperMMBTU.toFixed(4)}/MMBTU`,
    formulaUnitCapex: `Total CAPEX ($${Math.round(breakdown.totalCapexUSD).toLocaleString()}) ÷ Total Kontrak (${Math.round(totalEnergyContractMmbtu).toLocaleString()} MMBTU) = $${unitCapexUSDperMMBTU.toFixed(4)}/MMBTU`,
    formulaUnitOpex: `Periode OPEX ($${Math.round(periodOpexUSD).toLocaleString()}) ÷ Throughput Periode (${Math.round(annualMmbtu).toLocaleString()} MMBTU/${periodUnit}) = $${unitOpexUSDperMMBTU.toFixed(4)}/MMBTU`,
    formulaTotalCost: `Unit CAPEX ($${unitCapexUSDperMMBTU.toFixed(4)}) + Unit OPEX ($${unitOpexUSDperMMBTU.toFixed(4)}) = $${breakdown.unitCostUSDperMMBTU.toFixed(4)}/MMBTU`,
  };

  // Agregasi status asumsi & fallback item (Audit E09 & E07/E08)
  const itemList = Object.values(breakdown.items || {});
  const allFlags = [];
  const allNotes = [];
  let hasDeepWater = false;
  let hasExtendedTrestle = false;
  for (const it of itemList) {
    if (it && Array.isArray(it.assumptionFlags)) allFlags.push(...it.assumptionFlags);
    if (it && Array.isArray(it.costAssumptions)) allNotes.push(...it.costAssumptions);
    if (it && it.isDeepWater) hasDeepWater = true;
    if (it && it.isTrestleLengthExtended) hasExtendedTrestle = true;
  }
  const aggMeta = buildCostAssumptionMeta(allFlags, allNotes);
  breakdown.assumptionStatus = aggMeta.assumptionStatus;
  breakdown.assumptionFlags = aggMeta.assumptionFlags;
  breakdown.costAssumptions = aggMeta.costAssumptions;
  breakdown.isDeepWater = hasDeepWater;
  breakdown.isExtendedTrestle = hasExtendedTrestle;

  return breakdown;
}

/**
 * Helper E06: Pilih kapal terbesar penentu spesifikasi aset bersama (Terminal Muat / Hub)
 * dan hitung CAPEX Jetty/Terminal bersama TEPAT 1x di level sistem.
 */
function getSharedAssetMaxVessel(vessels = []) {
  const valid = (vessels || []).filter(v => v && (Number(v.capacityM3) > 0 || Number(v.draft) > 0));
  if (valid.length === 0) return null;
  return [...valid].sort((a, b) => {
    const capDiff = (Number(b.capacityM3) || 0) - (Number(a.capacityM3) || 0);
    if (capDiff !== 0) return capDiff;
    return (Number(b.draft) || 0) - (Number(a.draft) || 0);
  })[0];
}

function computeSharedTerminalSystemCapex({
  vessels = [],
  siteKey = 'BASE',
  targetYear = 2025,
  futureInflationPct = 2.5,
  futureKurs = 16500,
  includeJettyLngc = true,
  baseTerminalCapexUSD = 0,
}) {
  const governingVessel = getSharedAssetMaxVessel(vessels);
  if (!governingVessel) {
    return {
      governingVesselName: null,
      governingCapacityM3: 0,
      jettyCapexUSD: 0,
      jettyAnnualOpexUSD: 0,
      terminalBaseCapexUSD: baseTerminalCapexUSD,
      totalSharedCapexUSD: baseTerminalCapexUSD,
      ...buildCostAssumptionMeta(['FALLBACK_DEFAULT'], ['Tidak ada kapal valid untuk sizing aset bersama']),
    };
  }
  const jetty = includeJettyLngc
    ? getJettyLngcCapex(
        governingVessel.name || governingVessel.vesselName,
        Number(governingVessel.capacityM3) || 0,
        siteKey,
        targetYear,
        futureInflationPct,
        futureKurs
      )
    : null;
  const jettyCapexUSD = jetty ? jetty.targetCapexUSD : 0;
  const jettyAnnualOpexUSD = jetty ? jetty.targetAnnualOpexUSD : 0;
  return {
    governingVesselName: governingVessel.name || governingVessel.vesselName || null,
    governingCapacityM3: Number(governingVessel.capacityM3) || 0,
    governingDraftM: Number(governingVessel.draft) || 0,
    fleetCountSharingAsset: vessels.length,
    jettyCapexUSD,
    jettyAnnualOpexUSD,
    terminalBaseCapexUSD: Number(baseTerminalCapexUSD) || 0,
    totalSharedCapexUSD: jettyCapexUSD + (Number(baseTerminalCapexUSD) || 0),
    jettyDetail: jetty,
    ...buildCostAssumptionMeta(
      jetty ? jetty.assumptionFlags : [],
      [
        `Aset bersama di-size 1x berdasar kapal terbesar (${governingVessel.name || governingVessel.vesselName || 'Unknown'}, ${Math.round(Number(governingVessel.capacityM3) || 0).toLocaleString()} m3)`,
        ...(jetty ? jetty.costAssumptions : []),
      ]
    ),
  };
}

/**
 * 11. Reference Case Optimizer & Comparative Evaluator
 * Melakukan proses looping otomatis terhadap ke-4 Reference Case (RC-1 s/d RC-4)
 * Menentukan opsi yang paling murah (Rank 1 / Optimal) dan rincian selisih biaya penghematan.
 */
function evaluateAllReferenceCases(options = {}) {
  const rcList = ['RC-1', 'RC-2', 'RC-3', 'RC-4'];
  const evaluatedCases = rcList.map(rcType => calculateReferenceCaseCapex(rcType, options));

  // Urutkan dari totalAnnualCostIDR terendah ke tertinggi
  const sorted = [...evaluatedCases].sort((a, b) => a.totalAnnualCostIDR - b.totalAnnualCostIDR);
  const highest = sorted[sorted.length - 1];
  const lowest = sorted[0];

  const rankedCases = sorted.map((c, idx) => {
    const costSavingVsHighestIDR = highest.totalAnnualCostIDR - c.totalAnnualCostIDR;
    const costSavingVsHighestUSD = highest.totalAnnualCostUSD - c.totalAnnualCostUSD;
    const costSavingVsHighestPct = highest.totalAnnualCostIDR > 0
      ? (costSavingVsHighestIDR / highest.totalAnnualCostIDR) * 100
      : 0;

    return {
      rank: idx + 1,
      isRecommended: idx === 0,
      ...c,
      costSavingVsHighestIDR,
      costSavingVsHighestUSD,
      costSavingVsHighestPct: parseFloat(costSavingVsHighestPct.toFixed(2)),
    };
  });

  const hasRcSwitchOverRc1 = lowest.rcType !== 'RC-1';
  const twoStageArchitectureNote = hasRcSwitchOverRc1
    ? `Catatan Arsitektur 2-Tahap (E10): Tahap 1 memilih armada di atas RC-1, sedangkan Tahap 2 merekomendasikan ${lowest.rcType} (${lowest.rcTitle}). Pada arsitektur terminal baru, ko-optimasi penuh armada + FSRU/Subsea menjadi cakupan Layer 2.`
    : `Catatan Arsitektur 2-Tahap (E10): Tahap 1 dan Tahap 2 sama-sama optimal pada RC-1.`;

  return {
    evaluatedCount: rankedCases.length,
    targetYear: lowest.targetYear,
    projectYears: lowest.projectYears,
    hasRcSwitchOverRc1,
    twoStageArchitectureNote,
    recommendedCase: {
      rcType: lowest.rcType,
      rcTitle: lowest.rcTitle,
      rank: 1,
      assumptionStatus: lowest.assumptionStatus,
      assumptionFlags: lowest.assumptionFlags,
      costAssumptions: lowest.costAssumptions,
      isDeepWater: lowest.isDeepWater,
      isExtendedTrestle: lowest.isExtendedTrestle,
      totalCapexIDR: lowest.totalCapexIDR,
      totalCapexUSD: lowest.totalCapexUSD,
      totalAnnualOpexIDR: lowest.totalAnnualOpexIDR,
      totalAnnualOpexUSD: lowest.totalAnnualOpexUSD,
      totalAnnualCostIDR: lowest.totalAnnualCostIDR,
      totalAnnualCostUSD: lowest.totalAnnualCostUSD,
      unitCostUSDperMMBTU: lowest.unitCostUSDperMMBTU,
      unitCapexUSDperMMBTU: lowest.unitCapexUSDperMMBTU,
      unitOpexUSDperMMBTU: lowest.unitOpexUSDperMMBTU,
      costWalkthrough: lowest.costWalkthrough,
      items: lowest.items,
      stsOperation: lowest.stsOperation,
      sizingParameters: lowest.sizingParameters,
      annualSavingsVsWorstIDR: highest.totalAnnualCostIDR - lowest.totalAnnualCostIDR,
      annualSavingsVsWorstUSD: highest.totalAnnualCostUSD - lowest.totalAnnualCostUSD,
      percentSavingsVsWorst: parseFloat((((highest.totalAnnualCostIDR - lowest.totalAnnualCostIDR) / highest.totalAnnualCostIDR) * 100).toFixed(2)),
    },
    rankedCases,
  };
}

module.exports = {
  getInflationMultiplier,
  getKursUsdIdr,
  buildCostAssumptionMeta,
  recommendPipelineConfig,
  recommendPipelineDiameter,
  parsePipelineConfig,
  resolveSiteConditionAndKey,
  getTankStorageCapex,
  getOrfCapex,
  getRegasPumpCapex,
  getJettyLngcCapex,
  getJettyFsruCapex,
  getTrestleCapex,
  getTrestlePipelineCapex,
  getOffshorePipelineCapex,
  getOnshorePipelineCapex,
  getFsruCost,
  getFsuCost,
  getSharedAssetMaxVessel,
  computeSharedTerminalSystemCapex,
  fsruData,
  fsuData,
  trestleData,
  calculateReferenceCaseCapex,
  evaluateAllReferenceCases,
};
