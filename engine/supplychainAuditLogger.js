/**
 * supplychainAuditLogger.js
 * 
 * Modul Audit Trail & Pencatatan Perhitungan Matematis Terperinci
 * Menyediakan:
 * 1. Log konsol terminal backend dengan format matematis terperinci (rumus, substitusi angka riil, status).
 * 2. Objek data terstruktur (auditTrail) untuk dikirim ke frontend dan diekspor ke Excel (.xlsx).
 */

const { getLngEnergyFactors } = require('../utils/lngEnergyHelper');

function formatAuditBox(title, lines) {
  const width = 110;
  const border = '═'.repeat(width);
  const thinBorder = '─'.repeat(width);
  const out = [];
  out.push(`\n╔${border}╗`);
  out.push(`║ ${title.padEnd(width - 2)} ║`);
  out.push(`╠${border}╣`);
  lines.forEach(line => {
    if (line === '---') {
      out.push(`╟${thinBorder}╢`);
    } else {
      // Potong jika melebihi lebar
      const safeLine = line.length > (width - 2) ? line.substring(0, width - 5) + '...' : line;
      out.push(`║ ${safeLine.padEnd(width - 2)} ║`);
    }
  });
  out.push(`╚${border}╝\n`);
  return out.join('\n');
}

/**
 * Menghasilkan data audit lengkap dan mencetaknya ke konsol terminal
 */
function recordAndPrintAuditTrail(ctx) {
  const {
    scenarioId = 1,
    vessel,
    route,
    fullRoute,
    isP2P = false,
    silentConsole = false,
    terminal,
    selectedLocations,
    demandBBTUD = {},
    params = {},
    totalDistance = 0,
    sailingTime = 0,
    legs = [],
    effectiveLoadingRate = 1000,
    effectiveUnloadingRate = 1000,
    totalLoadingTime = 0,
    totalTimeHour = 0,
    RTD = 0,
    demand_m3_day = 0,
    working_volume_lngc = 0,
    unpumpable_vol = 0,
    bog_vol = 0,
    max_fill = 0,
    nominal_capacity = 0,
    kapasitas_kapal = 0,
    isFeasible = true,
    feasibilityReason = 'Memenuhi Kapasitas & Utilitas',
    buffer_day = 0,
    days_stock = 0,
    voyages_year = 0,
    Utilitasi_Factor_LNGC = 0,
    Batas_Maksimum_Utilisasi_LNGC = 0,
    selected_storage_total = 0,
    cap_locs = 0,
    cap_term = 0,
    total_capex = 0,
    capex_usd_mmbtu = 0,
    total_jetty_capex = 0,
    total_trestle_capex = 0,
    appliesModCharge = false,
    total_fuel_cost = 0,
    isPureBBM = false,
    fuel_voyage = 0,
    fuel_ballast = 0,
    fuel_berth = 0,
    bogGeneratedTon = 0,
    bogFuelCreditTon = 0,
    netFuelVoyageTon = 0,
    fuel_lng_ton = 0,
    cost_lng = 0,
    fuel_pilot_mdo_ton = 0,
    cost_pilot_mdo = 0,
    fuel_mdo_pure_ton = 0,
    cost_mdo_pure = 0,
    hargaBBM = 1198,
    hargaLNG = 656,
    scfFactor = 1.15,
    sailingDaysLaden = 0,
    sailingDaysBallast = 0,
    port_cost = 0,
    rent_cost = 0,
    relief_charter_cost = 0,
    reliefCharterInfo = null,
    op_locs = 0,
    op_term = 0,
    total_opex = 0,
    opex_usd_mmbtu = 0,
    total_cost = 0,
    kursTarget = 16500,
    analysisYear = 2028,
    isWeatherActive = false,
    horizonDays = 365,
    strategyComparison = null,
    termMaster = null,
    termEval = null,
    terminalPumpRate = 0,
    terminalOpexSurchargePerTrip = 0,
    activeFuelRes = null,
    vesselLosses = null,
    ghvBtuScf: passedGhvBtuScf = null,
    mmbtuPerM3: passedMmbtuPerM3 = null,
    calendarYearDays = null,
    tankSimSummary = null,
    deliveredMetrics = null,
    maxVesselCargoM3 = null,
  } = ctx;

  let hv = (params.heating_value != null && Number(params.heating_value) > 0)
    ? Number(params.heating_value)
    : (Number(passedGhvBtuScf) > 0 ? Number(passedGhvBtuScf) : null);
  let resolvedEdM3 = Number(passedMmbtuPerM3) > 0 ? Number(passedMmbtuPerM3) : null;
  const hvCandidates = [
    params?.lngProperties?.[terminal],
    params?.lngProperties,
    params?.originTerminal,
    terminal,
    termMaster?.terminalName,
  ];
  for (const cand of hvCandidates) {
    if (!cand) continue;
    try {
      const ef = getLngEnergyFactors(cand);
      if (!(hv > 0) && ef?.ghvBtuScf > 0) hv = ef.ghvBtuScf;
      if (!(resolvedEdM3 > 0) && ef?.mmbtuPerM3 > 0) resolvedEdM3 = ef.mmbtuPerM3;
      if (hv > 0 && resolvedEdM3 > 0) break;
    } catch (_) { /* lanjut ke kandidat fallback */ }
  }
  const defaultFactors = getLngEnergyFactors('Badak NGL Bontang');
  if (!(hv > 0)) hv = defaultFactors.ghvBtuScf;
  if (!(resolvedEdM3 > 0)) resolvedEdM3 = defaultFactors.mmbtuPerM3;
  const fillingPct = Number(params.filling_pct) > 0 ? Number(params.filling_pct) : 0.98;
  const unpumpPct = (params.unpumpable_pct != null && Number.isFinite(Number(params.unpumpable_pct)) && Number(params.unpumpable_pct) >= 0)
    ? Number(params.unpumpable_pct)
    : 0.05;
  const grossStoragePct = (params.useExplicitGrossStoragePct && Number(params.gross_storage_pct) > 1)
    ? Number(params.gross_storage_pct)
    : (1 / Math.max(0.1, fillingPct - unpumpPct));
  const bogPct = (vessel?.borPctDay != null && Number.isFinite(Number(vessel.borPctDay)) && Number(vessel.borPctDay) >= 0)
    ? (Number(vessel.borPctDay) / 100)
    : ((params.bog_pct != null && Number.isFinite(Number(params.bog_pct)) && Number(params.bog_pct) >= 0) ? Number(params.bog_pct) : 0.0015);
  const Pyears = Number(params.Penyaluran) || 20;
  const totDemandBBTUD = Object.values(demandBBTUD).reduce((a, b) => a + b, 0);
  const totDemandMMSCFD = totDemandBBTUD / (hv / 1000);

  const steps = [];
  let stepNo = 1;

  // 1. Konversi Demand Energi & LNG
  steps.push({
    stepNo: stepNo++,
    category: '1. Konversi Demand',
    parameter: 'Total Demand Gas Input',
    formula: 'Σ Demand Tiap Lokasi',
    substitution: Object.entries(demandBBTUD).map(([loc, d]) => `${loc}: ${(d / (hv / 1000)).toFixed(2)} MMSCFD`).join(' + '),
    result: totDemandMMSCFD.toFixed(3),
    unit: 'MMSCFD',
    status: 'Valid',
    notes: `Total dari ${Object.keys(demandBBTUD).length} lokasi demand`
  });

  steps.push({
    stepNo: stepNo++,
    category: '1. Konversi Demand',
    parameter: 'Demand Energi Ekivalen',
    formula: 'Demand_MMSCFD × (Gross_Heating_Value / 1000)',
    substitution: `${totDemandMMSCFD.toFixed(3)} × (${hv} / 1000)`,
    result: totDemandBBTUD.toFixed(3),
    unit: 'BBTUD',
    status: 'Valid',
    notes: `Gross Heating Value = ${hv} BTU/SCF`
  });

  steps.push({
    stepNo: stepNo++,
    category: '1. Konversi Demand',
    parameter: 'Laju Kebutuhan Volume LNG Harian',
    formula: '(Demand_BBTUD × 1000) / Densitas_Energi_LNG',
    substitution: `(${totDemandBBTUD.toFixed(3)} × 1000) / ${resolvedEdM3.toFixed(4)}`,
    result: demand_m3_day.toFixed(2),
    unit: 'm³/hari',
    status: 'Valid',
    notes: `Kandungan energi LNG dinamis terminal = ${resolvedEdM3.toFixed(4)} MMBTU/m³`
  });

  steps.push({
    stepNo: stepNo++,
    category: '1. Konversi Demand',
    parameter: 'Laju Kebutuhan LNG per 3-Jam',
    formula: 'Demand_LNG_Harian / 8 Periode',
    substitution: `${demand_m3_day.toFixed(2)} / 8`,
    result: (demand_m3_day / 8).toFixed(2),
    unit: 'm³/3-jam',
    status: 'Valid',
    notes: 'Untuk interval time-series operasional 3-jam'
  });

  // 2. Analisis Spasial & Kecepatan Layar
  steps.push({
    stepNo: stepNo++,
    category: '2. Spasial & Rute',
    parameter: 'Total Jarak Pelayaran Putaran Penuh',
    formula: 'Σ Jarak Nautical Miles (NM) Seluruh Leg',
    substitution: legs.map(l => `${l.origin}➔${l.dest} (${l.dist} NM)`).join(' + '),
    result: totalDistance.toFixed(2),
    unit: 'NM',
    status: 'Valid',
    notes: `Total ${legs.length} leg pelayaran (${isP2P ? 'Point-to-Point' : 'Milk-Run'})`
  });

  const avgSpeedKts = sailingTime > 0 ? (totalDistance / sailingTime) : (vessel.speedKnot || 12);
  steps.push({
    stepNo: stepNo++,
    category: '2. Spasial & Rute',
    parameter: 'Kecepatan Efektif Kapal (Netto Cuaca)',
    formula: 'Total_Jarak_NM / Total_Jam_Layar',
    substitution: `${totalDistance.toFixed(2)} / ${sailingTime.toFixed(2)}`,
    result: avgSpeedKts.toFixed(2),
    unit: 'knot',
    status: 'Valid',
    notes: isWeatherActive ? 'Termasuk penurunan kecepatan Holtrop & Mennen akibat gelombang & angin' : 'Kecepatan normal (tanpa perlambatan cuaca ekstrem)'
  });

  steps.push({
    stepNo: stepNo++,
    category: '2. Spasial & Rute',
    parameter: 'Total Durasi Berlayar Bersih',
    formula: 'Σ Durasi Jam Layar per Leg',
    substitution: legs.map(l => `${l.origin}➔${l.dest} (${l.hours} jam)`).join(' + '),
    result: sailingTime.toFixed(2),
    unit: 'jam',
    status: 'Valid',
    notes: 'Hanya waktu pelayaran murni di laut bebas'
  });

  // 3. Operasional Sandar & Pompa
  steps.push({
    stepNo: stepNo++,
    category: '3. Operasional Sandar',
    parameter: 'Laju Pompa Efektif Muat (Terminal)',
    formula: 'min(Kapasitas_Pompa_Kapal, Kapasitas_Pompa_Terminal)',
    substitution: `min(${vessel.transferRateM3H || 1000}, ${terminalPumpRate || params.terminalPumpRateM3H || 5000})`,
    result: effectiveLoadingRate.toFixed(0),
    unit: 'm³/jam',
    status: 'Valid',
    notes: `Bottleneck rate pemompaan di terminal muat [${termMaster?.name || terminal}] (Kapasitas dermaga: ${terminalPumpRate || 5000} m³/jam)`
  });

  steps.push({
    stepNo: stepNo++,
    category: '3. Operasional Sandar',
    parameter: 'Laju Pompa Efektif Bongkar (Demand)',
    formula: 'min(Kapasitas_Pompa_Kapal, Kapasitas_Pompa_Destinasi)',
    substitution: `Efektif rata-rata dermaga tujuan = ${effectiveUnloadingRate.toFixed(0)} m³/jam (Kapal: ${vessel.transferRateM3H || 1000} m³/jam)`,
    result: effectiveUnloadingRate.toFixed(0),
    unit: 'm³/jam',
    status: 'Valid',
    notes: 'Bottleneck rate pemompaan di dermaga pembongkaran'
  });

  steps.push({
    stepNo: stepNo++,
    category: '3. Operasional Sandar',
    parameter: 'Total Durasi Sandar Pemompaan',
    formula: 'Σ (Volume_Muat / Laju_Muat) + Σ (Volume_Bongkar / Laju_Bongkar)',
    substitution: `Muat di ${terminal} + Bongkar di [${route.join(', ')}]`,
    result: totalLoadingTime.toFixed(2),
    unit: 'jam',
    status: 'Valid',
    notes: 'Pemompaan murni transfer LNG'
  });

  // 4. Round Trip Duration (RTD)
  steps.push({
    stepNo: stepNo++,
    category: '4. Siklus Pelayaran',
    parameter: 'Total Durasi 1 Siklus Lengkap',
    formula: 'Total_Jam_Layar + Total_Jam_Sandar',
    substitution: `${sailingTime.toFixed(2)} + ${totalLoadingTime.toFixed(2)}`,
    result: totalTimeHour.toFixed(2),
    unit: 'jam',
    status: 'Valid',
    notes: 'Satu putaran penuh kembali ke terminal awal'
  });

  steps.push({
    stepNo: stepNo++,
    category: '4. Siklus Pelayaran',
    parameter: 'Round Trip Duration (RTD)',
    formula: 'Total_Durasi_Siklus_Jam / 24',
    substitution: `${totalTimeHour.toFixed(2)} / 24`,
    result: RTD.toFixed(2),
    unit: 'hari',
    status: 'Valid',
    notes: 'Durasi siklus interval pengisian ulang LNG'
  });

  // 5. Uji Kapasitas & Kelayakan Kapal
  const calDaysAudit = Math.max(365, Number(calendarYearDays) || (horizonDays === 366 ? 366 : 365));
  const trip_cargo = isP2P ? working_volume_lngc : (demand_m3_day * RTD);
  const maintDaysAudit = params.maintenance_days !== undefined ? Number(params.maintenance_days) : 10;
  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: 'Volume Kargo Trip Bersih',
    formula: isP2P ? 'max(Demand_Leg_i × RTD)' : 'Demand_LNG_Harian × RTD',
    substitution: isP2P
      ? `Kargo leg maksimum P2P = ${trip_cargo.toFixed(2)} m³`
      : `${demand_m3_day.toFixed(2)} m³/hari × ${RTD.toFixed(2)} hari`,
    result: trip_cargo.toFixed(2),
    unit: 'm³/trip',
    status: 'Valid',
    notes: 'Kebutuhan konsumsi gas riil pembangkit (PLTMG) selama kapal berlayar bolak-balik 1 siklus RTD (murni 1 RTD tanpa buffer maintenance di kargo kapal)'
  });

  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: 'Buffer Cadangan Perawatan (Tangki Darat M11W2)',
    formula: `Buffer_Day = ceil((Maintenance_Days / ${calDaysAudit}) × RTD)`,
    substitution: `(${maintDaysAudit} / ${calDaysAudit}) × ${RTD.toFixed(2)} = ${buffer_day.toFixed(2)} hari (diterapkan ke tangki darat, 0 m³ pada kargo kapal rutin)`,
    result: '0.00',
    unit: 'm³',
    status: 'Valid',
    notes: `Cadangan dry-dock M11W2 (${maintDaysAudit}/${calDaysAudit} hari) diakomodir melalui sizing tangki darat & pre-maintenance top-up`
  });

  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: 'Working Volume LNG',
    formula: 'Kargo_Trip_1_RTD (+ Peak_Surge_3Jam bila fluktuatif)',
    substitution: `${working_volume_lngc.toFixed(2)} m³`,
    result: working_volume_lngc.toFixed(2),
    unit: 'm³',
    status: 'Valid',
    notes: 'Total volume kerja dinamis LNG yang wajib dibawa kapal untuk 1 siklus RTD'
  });

  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: 'Boil-Off Gas (BOG) Trip',
    formula: '((1 / (1 - BOR_Day × RTD)) - 1) × Working_Volume',
    substitution: `((1 / (1 - ${bogPct.toFixed(4)} × ${RTD.toFixed(2)})) - 1) × ${working_volume_lngc.toFixed(2)}`,
    result: bog_vol.toFixed(2),
    unit: 'm³',
    status: 'Valid',
    notes: `Kompensasi penguapan alami kargo cryogenic (-162°C) di laut tropis (BOR ${(bogPct * 100).toFixed(2)}%/hari)`
  });

  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: 'Unpumpable Volume (Heel)',
    formula: '((1 / (1 - Heel%)) - 1) × Working_Volume',
    substitution: `((1 / (1 - ${unpumpPct})) - 1) × ${working_volume_lngc.toFixed(2)}`,
    result: unpumpable_vol.toFixed(2),
    unit: 'm³',
    status: 'Valid',
    notes: `Cadangan sisa ${(unpumpPct * 100).toFixed(0)}% cairan dasar untuk menjaga tangki tetap dingin (-162°C) & mencegah kavitasi pompa kargo`
  });

  const forcedVolCheckM3 = Number(vesselLosses?.singleTripForcedVolM3 || 0);
  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: 'Total Cairan Butuh Muat (Max Fill Liquid)',
    formula: 'Working_Volume + Heel_Vol + BOG_Vol + Forced_LNG_Vol',
    substitution: `${working_volume_lngc.toFixed(2)} + ${unpumpable_vol.toFixed(2)} + ${bog_vol.toFixed(2)} + ${forcedVolCheckM3.toFixed(2)}`,
    result: max_fill.toFixed(2),
    unit: 'm³',
    status: 'Valid',
    notes: 'Total volume fisik cairan LNG yang wajib ditampung di tangki kapal saat meninggalkan terminal muat (sudah mencakup kompensasi Forced LNG V2 bila aktif)'
  });

  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: 'Kebutuhan Kapasitas Nominal Kapal',
    formula: 'Total_Cairan_Muat / Filling_Capacity_%',
    substitution: `${max_fill.toFixed(2)} / ${fillingPct}`,
    result: nominal_capacity.toFixed(2),
    unit: 'm³',
    status: 'Valid',
    notes: `Batas keselamatan pengisian maksimum ${(fillingPct * 100).toFixed(0)}% sesuai regulasi maritim IMO IGC Code (ruang ekspansi termal)`
  });

  const spareVolume = kapasitas_kapal - nominal_capacity;
  steps.push({
    stepNo: stepNo++,
    category: '5. Kapasitas Kapal',
    parameter: `Uji Kapasitas Kapal: ${vessel.name}`,
    formula: 'Kapasitas_Kapal ≥ Kebutuhan_Nominal',
    substitution: `${kapasitas_kapal.toFixed(2)} ≥ ${nominal_capacity.toFixed(2)} (Margin/Spare: ${spareVolume.toFixed(2)} m³)`,
    result: kapasitas_kapal.toFixed(2),
    unit: 'm³',
    status: isFeasible ? 'LOLOS (PASS)' : 'GAGAL (FAIL)',
    notes: isFeasible ? `Kapasitas tangki memadai dengan ruang sisa ${spareVolume.toFixed(2)} m³` : `Defisit ${Math.abs(spareVolume).toFixed(2)} m³. Risiko: PLTMG kehabisan gas (blackout) sebelum kapal kembali!`
  });

  // 6. Frekuensi Pelayaran & Utilitas Kapal
  const periodLabel = horizonDays >= 365 ? `Tahunan (${calDaysAudit} Hari)` : `Periode Horizon (${horizonDays} Hari)`;
  const periodShort = horizonDays >= 365 ? 'tahun' : `${horizonDays}h`;
  const periodUnit = horizonDays >= 365 ? 'USD/tahun' : `USD/${horizonDays} hari`;

  steps.push({
    stepNo: stepNo++,
    category: '6. Utilitas Kapal',
    parameter: 'Hari Ketahanan Stok per Trip (Siklus RTD)',
    formula: 'RTD (Strategi 1 Lean RTD)',
    substitution: `${RTD.toFixed(2)} hari`,
    result: days_stock.toFixed(2),
    unit: 'hari',
    status: 'Valid',
    notes: 'Interval waktu antar kedatangan kargo (Strategi 1 Lean RTD = 1× RTD)'
  });

  steps.push({
    stepNo: stepNo++,
    category: '6. Utilitas Kapal',
    parameter: `Frekuensi Pelayaran ${periodLabel}`,
    formula: `${horizonDays} Hari / Hari_Ketahanan_Stok`,
    substitution: `${horizonDays} / ${days_stock.toFixed(2)}`,
    result: voyages_year.toFixed(2),
    unit: `trip/${periodShort}`,
    status: 'Valid',
    notes: `Total trip kapal dalam periode ${horizonDays} hari = ${Math.floor(voyages_year)} trip penuh`
  });

  const maxVesselCargoAudit = (Number(maxVesselCargoM3) > 0)
    ? Number(maxVesselCargoM3)
    : (kapasitas_kapal * Math.max(0.01, (fillingPct - unpumpPct)));
  steps.push({
    stepNo: stepNo++,
    category: '6. Utilitas Kapal',
    parameter: 'Faktor Utilitas Kapal (LNGC Utilization)',
    formula: maintDaysAudit > 0 ? '(Working_Volume / Max_Deliverable_Cargo_Kapal) × 100%' : `(RTD × Voyages / ${horizonDays}) × 100%`,
    substitution: maintDaysAudit > 0
      ? `(${working_volume_lngc.toFixed(2)} / ${maxVesselCargoAudit.toFixed(2)}) × 100%`
      : `(${RTD.toFixed(2)} × ${voyages_year.toFixed(2)} / ${horizonDays}) × 100%`,
    result: Utilitasi_Factor_LNGC.toFixed(2),
    unit: '%',
    status: Utilitasi_Factor_LNGC <= Batas_Maksimum_Utilisasi_LNGC ? 'LOLOS (PASS)' : 'GAGAL (FAIL)',
    notes: `Batas utilitas maksimum (Vessel Availability 1 - ${maintDaysAudit}/${calDaysAudit}) = ${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%`
  });

  const slEnergyAudit = deliveredMetrics?.service_level_energy_pct ?? tankSimSummary?.serviceLevelEnergyPct ?? null;
  const availAudit = deliveredMetrics?.vessel_availability_pct ?? tankSimSummary?.vesselAvailabilityPct ?? Batas_Maksimum_Utilisasi_LNGC;
  const blkNormAudit = Number(tankSimSummary?.normalBlackoutHours ?? 0);
  const blkMaintAudit = Number(tankSimSummary?.maintBlackoutHours ?? 0);
  if (slEnergyAudit != null) {
    steps.push({
      stepNo: stepNo++,
      category: '6. Utilitas Kapal',
      parameter: 'Service Level Energi (HHV) & Vessel Availability',
      formula: 'SL_Energi = (Served_MMBTU / Target_MMBTU) × 100% | Avail = (1 - Maint / CalDays) × 100%',
      substitution: `SL = ${Number(slEnergyAudit).toFixed(2)}% | Avail = ${Number(availAudit).toFixed(2)}% | Blk Normal = ${blkNormAudit.toFixed(1)} jam | Blk Maint = ${blkMaintAudit.toFixed(1)} jam`,
      result: Number(slEnergyAudit).toFixed(2),
      unit: '%',
      status: Number(slEnergyAudit) >= Number(availAudit) - 0.5 ? 'TERJAGA' : 'PERLU PERHATIAN',
      notes: 'Keandalan pasokan energi riil hasil simulasi tangki 3-jam (terpisah dari Vessel Availability kapal)'
    });
  }

  // 7. Sizing Tangki Darat & Fasilitas Pelabuhan
  if (strategyComparison) {
    const sA = strategyComparison.strategyA || strategyComparison.strategy1;
    const sC = strategyComparison.strategyC || strategyComparison.strategy2;
    const isStrat2Disabled = sC?.isFeasible === false || /DISABLED/i.test(String(sC?.status || ''));
    steps.push({
      stepNo: stepNo++,
      category: '7. Tangki & Infrastruktur',
      parameter: 'Strategi Penyaluran Aktif (Rev.9.3: Strategi 1 Lean RTD)',
      formula: isStrat2Disabled ? 'Strategi 1 (Lean RTD) Aktif — Strategi 2 NONAKTIF (CORE-04 Rev.9.3.0)' : 'min(Unit_Cost_Strat_1, Unit_Cost_Strat_2)',
      substitution: isStrat2Disabled
        ? `Strat 1 (Lean RTD): $${sA?.unitCostUsdMmbtu?.toFixed(4)}/MMBTU (${sA?.voyages?.toFixed(1)} trip) | Strat 2: NONAKTIF (CORE-04 Rev.9.3.0)`
        : `Strat 1 (Lean RTD): $${sA?.unitCostUsdMmbtu?.toFixed(4)}/MMBTU (${sA?.voyages?.toFixed(1)} trip) | Strat 2 (Existing-Tank): $${sC?.unitCostUsdMmbtu?.toFixed(4)}/MMBTU (${sC?.voyages?.toFixed(1)} trip)`,
      result: strategyComparison.winnerName || strategyComparison.winningStrategyName,
      unit: 'Strategi Terpilih',
      status: 'TERPILIH OPTIMAL',
      notes: strategyComparison.recommendationReason || strategyComparison.reason
    });
  }

  steps.push({
    stepNo: stepNo++,
    category: '7. Tangki & Infrastruktur',
    parameter: 'Kapasitas Tangki Darat Modular (500 m³)',
    formula: 'ceil(((Demand_Harian × RTD + Buffer) × Gross_Storage%) / 500) × 500',
    substitution: `ceil(((${demand_m3_day.toFixed(2)} × ${RTD.toFixed(2)} + Buffer) × ${grossStoragePct}) / 500) × 500`,
    result: selected_storage_total.toFixed(0),
    unit: 'm³',
    status: 'Valid',
    notes: `Modul tangki kelipatan 500 m³ (${Math.round(selected_storage_total / 500)} unit tangki)`
  });

  const deadStockBufferM3 = selected_storage_total * unpumpPct;
  steps.push({
    stepNo: stepNo++,
    category: '7. Tangki & Infrastruktur',
    parameter: `Batas Kritis Minimum Tangki (Heel ${(unpumpPct * 100).toFixed(0)}%)`,
    formula: 'Kapasitas_Tangki × Unpumpable_Heel_%',
    substitution: `${selected_storage_total} × ${unpumpPct}`,
    result: deadStockBufferM3.toFixed(2),
    unit: 'm³',
    status: 'Valid',
    notes: `Batas heel fisik tangki darat (${(unpumpPct * 100).toFixed(0)}%) yang tidak boleh dilanggar`
  });

  const maxSafeFillM3 = selected_storage_total * fillingPct;
  steps.push({
    stepNo: stepNo++,
    category: '7. Tangki & Infrastruktur',
    parameter: 'Batas Maksimum Pengisian Aman Tangki',
    formula: 'Kapasitas_Tangki × Filling_Capacity_%',
    substitution: `${selected_storage_total} × ${fillingPct}`,
    result: maxSafeFillM3.toFixed(2),
    unit: 'm³',
    status: 'Valid',
    notes: `Batas pengisian maksimum ${(fillingPct * 100).toFixed(0)}% (tidak boleh diisi 100% full)`
  });

  const termStatusVal = termEval?.status || 'IN_ENVELOPE';
  const termResultLabel = termStatusVal === 'IN_ENVELOPE'
    ? 'BEBAS DENDA ($0)'
    : (termStatusVal === 'CUSTOM_GREENFIELD_TERMINAL'
      ? `GREENFIELD TERMINAL (USD ${Math.round(cap_term).toLocaleString()})`
      : (termStatusVal === 'UNDER_MIN'
        ? `PENYESUAIAN KAPAL KECIL (USD ${Math.round(cap_term).toLocaleString()})`
        : `PENYESUAIAN KAPAL BESAR (USD ${Math.round(cap_term).toLocaleString()})`));
  const termUnitLabel = termStatusVal === 'IN_ENVELOPE' ? 'Bebas Denda' : 'USD (CAPEX)';
  const termStatusLabel = termStatusVal === 'IN_ENVELOPE'
    ? 'SESUAI ENVELOPE'
    : (termStatusVal === 'CUSTOM_GREENFIELD_TERMINAL' ? 'TERMINAL BARU (GREENFIELD)' : 'DEVIASI DIIZINKAN (KENA CHARGE)');
  steps.push({
    stepNo: stepNo++,
    category: '7. Tangki & Infrastruktur',
    parameter: 'Kebijakan Amplop & Denda Terminal (Benchmark LNGC Min/Max)',
    formula: 'Evaluasi Amplop LNGC_Min_m3 s/d LNGC_Max_m3; LOA & Draft Informasional (Bukan Blokir)',
    substitution: `${termMaster?.name || terminal} (Amplop: ${termEval?.minEnvelopeM3 ? termEval.minEnvelopeM3.toLocaleString() : '0'} - ${termEval?.maxEnvelopeM3 ? termEval.maxEnvelopeM3.toLocaleString() : '∞'} m³) vs Kapal: ${kapasitas_kapal.toLocaleString()} m³ | Draft: ${vessel.draft || '-'} m (Max: ${termEval?.draftMaxM || '-'} m) | LOA: ${vessel.loa || '-'} m (Max: ${termEval?.loaMaxM || '-'} m)`,
    result: termResultLabel,
    unit: termUnitLabel,
    status: termStatusLabel,
    notes: termEval?.description || 'Kebijakan amplop dan charge terminal Indonesia'
  });

  // 8. Breakdown Biaya CAPEX & OPEX
  steps.push({
    stepNo: stepNo++,
    category: '8. Biaya (CAPEX/OPEX)',
    parameter: 'Total Biaya Investasi (CAPEX)',
    formula: 'CAPEX_Fasilitas_Darat + Fasilitas_Laut + Modifikasi_Terminal',
    substitution: `USD ${(cap_locs).toLocaleString(undefined, { maximumFractionDigits: 0 })} + USD ${(cap_term).toLocaleString(undefined, { maximumFractionDigits: 0 })}`,
    result: total_capex.toFixed(2),
    unit: 'USD',
    status: 'Valid',
    notes: `Setara Rp ${((total_capex * kursTarget) / 1e9).toFixed(2)} Miliar (Kurs: Rp ${kursTarget.toLocaleString()}/USD)`
  });

  steps.push({
    stepNo: stepNo++,
    category: '8. Biaya (CAPEX/OPEX)',
    parameter: `Biaya Sewa Kapal Tahunan (${periodLabel}) (Charter Hire)`,
    formula: `Tarif_Sewa_Harian × ${horizonDays} Hari × Inflasi`,
    substitution: `USD ${vessel.rentPerDayUSD || 0} × ${horizonDays} × Faktor_Inflasi`,
    result: rent_cost.toFixed(2),
    unit: periodUnit,
    status: 'Valid',
    notes: `Sewa kapal basis time-charter penuh ${horizonDays} hari`
  });

  if (reliefCharterInfo && (relief_charter_cost > 0 || reliefCharterInfo.mode === 'relief_vessel')) {
    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: 'Biaya Sewa Kapal Pengganti (Relief Vessel / Spot Charter M11W2)',
      formula: reliefCharterInfo.reliefApplied
        ? `(Sewa_Periode / ${horizonDays}) × Maintenance_Days × Spot_Multiplier`
        : 'Rp/USD 0 (Tangki cukup menahan batas heel 5% saat dry-dock)',
      substitution: reliefCharterInfo.reliefApplied
        ? `USD ${reliefCharterInfo.ratePerDayCOD?.toLocaleString()} × ${reliefCharterInfo.maintDays} hr × ${reliefCharterInfo.spotMultiplier}× (Trigger: ${reliefCharterInfo.triggerLocations?.join(', ') || '-'})`
        : `Ketahanan aman terendah = ${reliefCharterInfo.minAutonomySafeDays ?? '-'} hr >= ${reliefCharterInfo.maintDays ?? 10} hr`,
      result: Number(relief_charter_cost || 0).toFixed(2),
      unit: periodUnit,
      status: reliefCharterInfo.reliefApplied ? 'AKTIF (OPEX SPOT)' : 'TIDAK PERLU ($0)',
      notes: reliefCharterInfo.reliefApplied
        ? `Kapal pengganti setara/lebih besar menjaga stok di atas heel 5% selama M11W2 (masuk OPEX, bukan CAPEX)`
        : 'Tangki darat eksisting sanggup menahan batas aman heel 5% selama maintenance'
    });
  }

  const faTrip = activeFuelRes?.fuelPerTrip || {};
  const fuelNeedTotalV2 = Number(faTrip.fuelNeedTotalTon ?? (fuel_voyage + fuel_ballast + fuel_berth));
  const forcedLngV2 = Number(faTrip.forcedLngTon || 0);
  const surplusBogV2 = Number(faTrip.surplusBogTon || 0);
  const defLngV2 = Number(faTrip.defLngTon || 0);
  const sfcFactorV2 = Number(activeFuelRes?.sfcBackupFactor || faTrip.sfcBackupFactor || 1);
  const allowForcedV2 = activeFuelRes?.allowForcedLng !== undefined
    ? Boolean(activeFuelRes.allowForcedLng)
    : (params.allow_forced_lng !== false);
  const engineTypeLabelV2 = activeFuelRes?.engineTypeV2 || vessel.engineTypeIMO || (isPureBBM ? 'Non-LNG' : 'Otto-MS');
  const rhoV2 = Number(activeFuelRes?.densityTonM3 || 0.45);
  const cargoLossV2 = Number(faTrip.cargoLossTon || 0);

  if (isPureBBM) {
    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: `Kebutuhan BBM Mesin V2 (${engineTypeLabelV2} - 100% ${vessel.fuelType || 'MDO'})`,
      formula: 'mLad (Voyage × tLad) + mBal (Ballast × tBal) + mBer (Berth × tBer)',
      substitution: `${fuel_voyage.toFixed(2)} + ${fuel_ballast.toFixed(2)} + ${fuel_berth.toFixed(2)} (Susut Kargo LNG = 0 ton)`,
      result: fuel_mdo_pure_ton.toFixed(2),
      unit: 'ton MDO/trip',
      status: 'Valid',
      notes: 'Kapal Non-LNG (BBM Engine V2): tidak membakar BOG dan susut penguapan kargo = 0 ton'
    });

    const costPerTripBBM = fuel_mdo_pure_ton * hargaBBM;
    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: `Biaya Bahan Bakar per Trip (${vessel.fuelType || 'MDO'})`,
      formula: 'Total_Fuel_Trip × Harga_MDO',
      substitution: `${fuel_mdo_pure_ton.toFixed(2)} ton × USD ${hargaBBM}/ton`,
      result: costPerTripBBM.toFixed(2),
      unit: 'USD/trip',
      status: 'Valid',
      notes: `Harga bahan bakar ${vessel.fuelType || 'MDO'}: USD ${hargaBBM}/ton`
    });

    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: `Total Biaya Bahan Bakar Bunker (${periodLabel}) (${vessel.fuelType || 'MDO'})`,
      formula: 'Voyages × Biaya_Fuel_Per_Trip',
      substitution: `${voyages_year.toFixed(1)} trip/${periodShort} × USD ${costPerTripBBM.toFixed(2)}`,
      result: total_fuel_cost.toFixed(2),
      unit: periodUnit,
      status: 'Valid',
      notes: `Total pengeluaran bunker cair per ${periodLabel} untuk armada ${vessel.name}`
    });
  } else {
    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: `Kebutuhan BBM Mesin Total 1 RTD (V2 - ${engineTypeLabelV2})`,
      formula: '(Rate_Voy × tLad) + (Rate_Bal × tBal) + (Rate_Ber × tBer)',
      substitution: `${fuel_voyage.toFixed(2)} + ${fuel_ballast.toFixed(2)} + ${fuel_berth.toFixed(2)}`,
      result: fuelNeedTotalV2.toFixed(2),
      unit: 'ton/trip',
      status: 'Valid',
      notes: 'BBM Engine V2 Step 2: dihitung langsung dari rate konsumsi harian kapal (ME+AE) tiap fase'
    });

    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: 'Produksi BOG Tangki Penuh 1 RTD (BBM Engine V2)',
      formula: 'Kapasitas_Kapal × BOR_%/hari × RTD_Penuh × Rho_LNG',
      substitution: `${kapasitas_kapal.toLocaleString()} m³ × ${(bogPct * 100).toFixed(3)}% × ${RTD.toFixed(2)} hari × ${rhoV2.toFixed(2)} t/m³`,
      result: bogGeneratedTon.toFixed(2),
      unit: 'ton/trip',
      status: 'Valid',
      notes: 'BBM Engine V2 Step 3: total penguapan alami tangki penuh sepanjang 1 siklus RTD (Laden + Ballast + Berth)'
    });

    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: 'Pengurangan Lurus: BOG Digunakan Mesin & Surplus/Defisit V2',
      formula: 'BOG_Mesin = min(Kebutuhan_Mesin, V_BOG) | Defisit = max(0, Need - V_BOG)',
      substitution: `min(${fuelNeedTotalV2.toFixed(2)}, ${bogGeneratedTon.toFixed(2)}) -> BOG: ${bogFuelCreditTon.toFixed(2)} t | Defisit: ${defLngV2.toFixed(2)} t | Surplus: ${surplusBogV2.toFixed(2)} t`,
      result: bogFuelCreditTon.toFixed(2),
      unit: 'ton/trip',
      status: 'Valid',
      notes: 'BBM Engine V2 Step 4: pemanfaatan langsung BOG alami sebelum pemenuhan defisit'
    });

    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: allowForcedV2 ? 'Pemenuhan Defisit: Forced LNG Vaporizer (Mode ON)' : 'Pemenuhan Defisit: Solar Backup MDO (Mode Forced OFF)',
      formula: allowForcedV2 ? 'Forced_LNG = Defisit | Susut_Tangki = min(Muatan, V_BOG + Forced_LNG)' : 'Backup_MDO = Defisit × Rasio_SFC_V2 | Susut_Tangki = min(Muatan, V_BOG)',
      substitution: allowForcedV2
        ? `Forced LNG = ${forcedLngV2.toFixed(2)} t | Total Susut Kargo V2 = ${cargoLossV2.toFixed(2)} t`
        : `Backup MDO = ${defLngV2.toFixed(2)} × ${sfcFactorV2.toFixed(4)} = ${fuel_mdo_pure_ton.toFixed(2)} t | Susut Kargo V2 = ${cargoLossV2.toFixed(2)} t`,
      result: (allowForcedV2 ? forcedLngV2 : fuel_mdo_pure_ton).toFixed(2),
      unit: allowForcedV2 ? 'ton LNG/trip' : 'ton MDO/trip',
      status: 'Valid',
      notes: allowForcedV2
        ? `Mode Forced LNG ON: kekurangan ${defLngV2.toFixed(2)} t dipasok kargo onboard (terefleksi pada Logistics Cost)`
        : `Mode Forced LNG OFF: kekurangan ${defLngV2.toFixed(2)} t dipasok MDO eksternal (faktor SFC ${sfcFactorV2.toFixed(4)})`
    });

    const pilotFormulaV2 = engineTypeLabelV2 === 'Otto-SS'
      ? '(Hari_Laden × Pilot_Voyage) + (Hari_Ballast × Pilot_Ballast) [0 di Berth]'
      : `0 ton (Khusus Otto-SS; ${engineTypeLabelV2} tidak menggunakan Pilot MDO)`;
    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: `Konsumsi Minyak Pemicu (Pilot MDO V2 - ${engineTypeLabelV2})`,
      formula: pilotFormulaV2,
      substitution: engineTypeLabelV2 === 'Otto-SS'
        ? `(${sailingDaysLaden.toFixed(2)} × ${vessel.pilotMDOVoyage || 0}) + (${sailingDaysBallast.toFixed(2)} × ${vessel.pilotMDOBallast || 0})`
        : '0 (Non Otto-SS)',
      result: fuel_pilot_mdo_ton.toFixed(2),
      unit: 'ton MDO/trip',
      status: 'Valid',
      notes: 'Aturan Pilot MDO BBM Engine V2: hanya aktif pada mesin Otto-SS saat berlayar (Laden & Ballast)'
    });

    const mdoCashPerTripV2 = Number(faTrip.mdoCashTon ?? (allowForcedV2 ? fuel_pilot_mdo_ton : (fuel_mdo_pure_ton + fuel_pilot_mdo_ton)));
    const fuelCashTripUsdV2 = Number(faTrip.fuelCashUsd ?? (mdoCashPerTripV2 * hargaBBM));
    const gasEnergyTripUsdV2 = Number(faTrip.gasEnergyUsd ?? 0);
    const fuelCashPeriodUsdV2 = voyages_year * fuelCashTripUsdV2;
    const gasEnergyPeriodUsdV2 = voyages_year * gasEnergyTripUsdV2;
    steps.push({
      stepNo: stepNo++,
      category: '8. Biaya (CAPEX/OPEX)',
      parameter: `Total Biaya Bahan Bakar & Energi Gas (${periodLabel}) (MDO Cash + Gas BOG/Forced V2)`,
      formula: 'Voyages × (Biaya_Kas_MDO_Trip + Biaya_Energi_Gas_BOG_Forced_Trip)',
      substitution: `${voyages_year.toFixed(2)} trip × ($${fuelCashTripUsdV2.toFixed(2)} kas MDO + $${gasEnergyTripUsdV2.toFixed(2)} energi gas) = $${Math.round(fuelCashPeriodUsdV2).toLocaleString()} + $${Math.round(gasEnergyPeriodUsdV2).toLocaleString()}`,
      result: total_fuel_cost.toFixed(2),
      unit: periodUnit,
      status: 'Valid',
      notes: allowForcedV2
        ? `Kas MDO (${mdoCashPerTripV2.toFixed(2)} t/trip × $${hargaBBM}): $${Math.round(fuelCashPeriodUsdV2).toLocaleString()} + Energi Gas (BOG ${bogFuelCreditTon.toFixed(2)} t + Forced ${forcedLngV2.toFixed(2)} t + GCU): $${Math.round(gasEnergyPeriodUsdV2).toLocaleString()}/${periodShort}.`
        : `Kas MDO Backup+Pilot (${mdoCashPerTripV2.toFixed(2)} t/trip × $${hargaBBM}): $${Math.round(fuelCashPeriodUsdV2).toLocaleString()} + Energi Gas BOG (${bogFuelCreditTon.toFixed(2)} t/trip): $${Math.round(gasEnergyPeriodUsdV2).toLocaleString()}/${periodShort}.`
    });
  }

  steps.push({
    stepNo: stepNo++,
    category: '8. Biaya (CAPEX/OPEX)',
    parameter: `Biaya Sandar Pelabuhan (${periodLabel})`,
    formula: 'Voyages × Jumlah_Port_Call × Tarif_Pelabuhan',
    substitution: `${voyages_year.toFixed(1)} trip × ${isP2P ? 2 * route.length : 1 + route.length} call × Tarif`,
    result: port_cost.toFixed(2),
    unit: periodUnit,
    status: 'Valid',
    notes: 'Biaya tambat, labuh, dan jasa kepelabuhanan'
  });

  const maintenanceFacilityCost = (op_locs + op_term) > 0 ? (op_locs + op_term) : Math.max(0, total_opex - (rent_cost + relief_charter_cost + total_fuel_cost + port_cost));

  steps.push({
    stepNo: stepNo++,
    category: '8. Biaya (CAPEX/OPEX)',
    parameter: `Total Biaya Operasional (${periodLabel}) (OPEX)`,
    formula: relief_charter_cost > 0
      ? 'Sewa_Kapal + Kapal_Pengganti + Bahan_Bakar + Pelabuhan + Maintenance_Fasilitas'
      : 'Sewa_Kapal + Bahan_Bakar + Pelabuhan + Maintenance_Fasilitas',
    substitution: relief_charter_cost > 0
      ? `USD ${rent_cost.toLocaleString()} + USD ${relief_charter_cost.toLocaleString()} + USD ${total_fuel_cost.toLocaleString()} + USD ${port_cost.toLocaleString()} + USD ${maintenanceFacilityCost.toLocaleString()}`
      : `USD ${rent_cost.toLocaleString()} + USD ${total_fuel_cost.toLocaleString()} + USD ${port_cost.toLocaleString()} + USD ${maintenanceFacilityCost.toLocaleString()}`,
    result: total_opex.toFixed(2),
    unit: periodUnit,
    status: 'Valid',
    notes: `Setara Rp ${((total_opex * kursTarget) / 1e9).toFixed(2)} Miliar/${periodLabel}`
  });

  // 9. Final Unit Cost ($/MMBTU)
  const annualEnergyMMBTU = totDemandBBTUD * 1000 * calDaysAudit;
  const periodEnergyMMBTU = totDemandBBTUD * 1000 * horizonDays;
  steps.push({
    stepNo: stepNo++,
    category: '9. Unit Cost $/MMBTU',
    parameter: `Volume Energi Tersalurkan (${periodLabel})`,
    formula: `Demand_BBTUD × 1000 × ${horizonDays} Hari`,
    substitution: `${totDemandBBTUD.toFixed(3)} × 1000 × ${horizonDays}`,
    result: periodEnergyMMBTU.toFixed(0),
    unit: `MMBTU/${periodShort}`,
    status: 'Valid',
    notes: `Total penyerapan energi pembangkit listrik selama periode ${horizonDays} hari`
  });

  steps.push({
    stepNo: stepNo++,
    category: '9. Unit Cost $/MMBTU',
    parameter: 'Biaya Modal Satuan (Unit CAPEX)',
    formula: 'Total_CAPEX / (Energi_Tahunan × Tahun_Penyaluran)',
    substitution: `USD ${total_capex.toFixed(0)} / (${annualEnergyMMBTU.toFixed(0)} × ${Pyears})`,
    result: capex_usd_mmbtu.toFixed(4),
    unit: 'USD/MMBTU',
    status: 'Valid',
    notes: `Biaya pengembalian modal investasi (${Pyears} tahun)`
  });

  steps.push({
    stepNo: stepNo++,
    category: '9. Unit Cost $/MMBTU',
    parameter: `Biaya Operasional Satuan (Unit OPEX)`,
    formula: `Total_OPEX_${periodShort} / Energi_${periodShort}`,
    substitution: `USD ${total_opex.toFixed(0)} / ${periodEnergyMMBTU.toFixed(0)}`,
    result: opex_usd_mmbtu.toFixed(4),
    unit: 'USD/MMBTU',
    status: 'Valid',
    notes: 'Biaya operasional penyaluran gas per MMBTU'
  });

  steps.push({
    stepNo: stepNo++,
    category: '9. Unit Cost $/MMBTU',
    parameter: 'TOTAL BIAYA PENYALURAN (UNIT COST)',
    formula: 'Unit_CAPEX + Unit_OPEX',
    substitution: `${capex_usd_mmbtu.toFixed(4)} + ${opex_usd_mmbtu.toFixed(4)}`,
    result: total_cost.toFixed(4),
    unit: 'USD/MMBTU',
    status: 'FINAL',
    notes: `Total biaya per satuan energi gas yang disalurkan: $${total_cost.toFixed(2)}/MMBTU`
  });

  // Tampilkan Log Konsol Terminal yang Sangat Rapi & Informatif
  const consoleLines = [
    `SKENARIO ID     : #${scenarioId} | METODE: ${isP2P ? 'Point-to-Point' : 'Milk-Run'} | TAHUN: ${analysisYear} | HORIZON: ${horizonDays} HARI`,
    `KAPAL           : ${vessel.name} (Kapasitas: ${kapasitas_kapal} m³, Draft: ${vessel.draft} m, Speed: ${vessel.speedKnot} kts)`,
    `TERMINAL SUMBER : ${terminal}`,
    `LOKASI DEMAND   : ${route.join(', ')}`,
    `RUTE LENGKAP    : ${fullRoute.join(' ➔ ')}`,
    '---',
    `1. KONVERSI DEMAND ENERGI & LNG:`,
    `   • Total Gas     = ${totDemandMMSCFD.toFixed(2)} MMSCFD × (${hv.toFixed(2)}/1000) = ${totDemandBBTUD.toFixed(3)} BBTUD`,
    `   • Volume Cair   = (${totDemandBBTUD.toFixed(3)} × 1000) / ${resolvedEdM3.toFixed(4)} = ${demand_m3_day.toFixed(2)} m³/hari (atau ${(demand_m3_day/8).toFixed(2)} m³/3-jam)`,
    '---',
    `2. SPASIAL, CUACA & KECEPATAN:`,
    `   • Jarak Total   = ${totalDistance.toFixed(2)} NM (${legs.length} leg pelayaran)`,
    `   • Kecepatan     = ${avgSpeedKts.toFixed(2)} knot (Netto cuaca Holtrop & Mennen)`,
    `   • Jam Berlayar  = ${sailingTime.toFixed(2)} jam`,
    '---',
    `3. SANDAR, POMPA & ROUND TRIP DURATION (RTD):`,
    `   • Laju Pompa    = Muat: ${effectiveLoadingRate.toFixed(2)} m³/jam | Bongkar: ${effectiveUnloadingRate.toFixed(2)} m³/jam`,
    `   • Jam Sandar    = ${totalLoadingTime.toFixed(2)} jam`,
    `   • Total Jam     = ${sailingTime.toFixed(2)} (layar) + ${totalLoadingTime.toFixed(2)} (sandar) = ${totalTimeHour.toFixed(2)} jam`,
    `   • RTD           = ${totalTimeHour.toFixed(2)} / 24 = ${RTD.toFixed(2)} hari`,
    '---',
    `4. UJI KELAYAKAN KAPASITAS KAPAL:`,
    `   • Working Vol   = ${working_volume_lngc.toFixed(2)} m³ (murni 1 siklus RTD)`,
    `   • BOG Volume    = ${bog_vol.toFixed(2)} m³ (BOR: ${(bogPct*100).toFixed(2)}%/hari)`,
    `   • Heel Volume   = ${unpumpable_vol.toFixed(2)} m³ (Unpumpable: ${(unpumpPct*100).toFixed(0)}%)`,
    `   • Forced LNG Vol= ${forcedVolCheckM3.toFixed(2)} m³ (V2 Comp.)`,
    `   • Max Fill Cair = ${max_fill.toFixed(2)} m³`,
    `   • Nominal Butuh = ${max_fill.toFixed(2)} / ${fillingPct} = ${nominal_capacity.toFixed(2)} m³`,
    `   • Uji Kapasitas = ${kapasitas_kapal} m³ ≥ ${nominal_capacity.toFixed(2)} m³ ➔ [${isFeasible ? 'PASS / LOLOS' : 'FAIL / GAGAL'}] (Spare: ${spareVolume.toFixed(2)} m³)`,
    '---',
    `5. UTILITAS, SERVICE LEVEL & TANGKI DARAT:`,
    `   • Hari Stok     = ${days_stock.toFixed(2)} hari ➔ ${voyages_year.toFixed(2)} trip/${periodShort}`,
    `   • Utilitas LNGC = ${Utilitasi_Factor_LNGC.toFixed(2)}% (Maks Vessel Avail: ${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%) ➔ [${Utilitasi_Factor_LNGC <= Batas_Maksimum_Utilisasi_LNGC ? 'PASS' : 'FAIL'}]`,
    ...(slEnergyAudit != null ? [`   • Service Level = ${Number(slEnergyAudit).toFixed(2)}% Energi HHV | Vessel Avail: ${Number(availAudit).toFixed(2)}% | Blk Normal: ${blkNormAudit.toFixed(1)}h | Blk Maint: ${blkMaintAudit.toFixed(1)}h`] : []),
    `   • Tangki Darat  = ${selected_storage_total} m³ (Modular 500 m³: ${Math.round(selected_storage_total/500)} tangki)`,
    `   • Batas Kritis  = ${deadStockBufferM3.toFixed(2)} m³ (Heel ${(unpumpPct*100).toFixed(0)}%) | Batas Aman Pengisian: ${maxSafeFillM3.toFixed(2)} m³ (${(fillingPct*100).toFixed(0)}%)`,
    `   • Kebijakan Term= [${termMaster?.name || terminal}] ${termEval?.description || 'Bebas Denda ($0)'} (LOA/Draft: Acuan Navigasi, Kapal Diizinkan Sandar)`
  ];

  if (strategyComparison) {
    const sA = strategyComparison.strategyA || strategyComparison.strategy1;
    const sC = strategyComparison.strategyC || strategyComparison.strategy2;
    const isS2Off = sC?.isFeasible === false || /DISABLED/i.test(String(sC?.status || ''));
    consoleLines.push('---');
    consoleLines.push(`⚖️  STRATEGI TANGKI DARAT & MUATAN KAPAL:`);
    if (sA) {
      consoleLines.push(`   • Strategi 1 (Lean RTD - Capex Saver)    : Tangki ${sA.storageTotalM3?.toLocaleString()} m³ | Muatan: ${sA.cargoPerTripM3?.toFixed(0)} m³ | Trip: ${sA.voyages?.toFixed(1)}/${periodShort} | Cost: $${sA.unitCostUsdMmbtu?.toFixed(4)}/MMBTU`);
    }
    if (sC) {
      consoleLines.push(isS2Off
        ? `   • Strategi 2 (Optimal Existing-Tank)     : NONAKTIF (CORE-04 Rev.9.3.0)`
        : `   • Strategi 2 (Optimal Existing-Tank)     : Tangki ${sC.storageTotalM3?.toLocaleString()} m³ | Muatan: ${sC.cargoPerTripM3?.toFixed(0)} m³ | Trip: ${sC.voyages?.toFixed(1)}/${periodShort} | Cost: $${sC.unitCostUsdMmbtu?.toFixed(4)}/MMBTU`);
    }
    consoleLines.push(`   >>> STRATEGI TERPILIH: ${(strategyComparison.winnerName || strategyComparison.winningStrategyName || '').toUpperCase()}`);
    consoleLines.push(`   >>> JUSTIFIKASI: ${strategyComparison.recommendationReason || strategyComparison.reason}`);
  }

  consoleLines.push(
    '---',
    `6. BREAKDOWN BIAYA & UNIT COST ($/MMBTU):`,
    `   • Total CAPEX   = USD ${total_capex.toLocaleString(undefined, { maximumFractionDigits: 0 })} (Rp ${((total_capex*kursTarget)/1e9).toFixed(2)} Miliar)`,
    `   • Total OPEX    = USD ${total_opex.toLocaleString(undefined, { maximumFractionDigits: 0 })}/${periodShort} (Rp ${((total_opex*kursTarget)/1e9).toFixed(2)} Miliar/${periodShort})`,
    `     - Charter Rent: USD ${rent_cost.toLocaleString()}/${periodShort}`,
    `     - Bunker Fuel : USD ${total_fuel_cost.toLocaleString()}/${periodShort} (${isPureBBM ? `Non-LNG 100% ${vessel.fuelType || 'MDO'}: ${fuel_mdo_pure_ton.toFixed(2)} t/trip | Susut: 0` : `BBM V2 (${engineTypeLabelV2} | Forced ${allowForcedV2 ? 'ON' : 'OFF'}): BOG ${bogFuelCreditTon.toFixed(2)} t | Forced ${forcedLngV2.toFixed(2)} t | Backup MDO ${fuel_mdo_pure_ton.toFixed(2)} t | Pilot ${fuel_pilot_mdo_ton.toFixed(2)} t`})`,
    `     - Port Dues   : USD ${port_cost.toLocaleString()}/${periodShort}`,
    `     - Maintenance : USD ${maintenanceFacilityCost.toLocaleString()}/${periodShort}`,
    `   • Unit CAPEX    = $ ${capex_usd_mmbtu.toFixed(4)} / MMBTU`,
    `   • Unit OPEX     = $ ${opex_usd_mmbtu.toFixed(4)} / MMBTU`,
    `   • TOTAL COST    = $ ${total_cost.toFixed(4)} / MMBTU  (>>> ${isFeasible ? 'REKOMENDASI VALID' : 'TIDAK VALID'} <<<)`
  );

  const terminalOutput = formatAuditBox(`DETAIL PERHITUNGAN AUDIT SUPPLY CHAIN: ${vessel.name}`, consoleLines);
  if (!silentConsole) {
    console.log(terminalOutput);
  }

  return {
    steps,
    summary: {
      scenarioId,
      vesselName: vessel.name,
      capacityM3: kapasitas_kapal,
      route: fullRoute.join(' - '),
      rtd: RTD,
      totalCostUsdMmbtu: total_cost,
      capexUsdMmbtu: capex_usd_mmbtu,
      opexUsdMmbtu: opex_usd_mmbtu,
      totalCapexUSD: total_capex,
      totalOpexUSD: total_opex,
      isFeasible,
      strategyComparison,
      selectedStrategy: strategyComparison?.winningStrategy || 'A',
    },
    consoleLines,
  };
}

module.exports = {
  recordAndPrintAuditTrail,
};
