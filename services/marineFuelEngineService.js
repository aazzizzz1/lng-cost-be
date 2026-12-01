/**
 * Standalone Marine Fuel Engine V2 & Cargo Economics Service
 * Mengimplementasikan formula BBM Engine Utama V2:
 *   1. RTD Penuh (tLad + tBal + tBer)
 *   2. Kebutuhan BBM Mesin Langsung dari Rate Kapal (mLad + mBal + mBer)
 *   3. Produksi BOG Tangki Penuh sepanjang 1 RTD (V_BOG = Cap × BOR% × RTD, Non-LNG = 0)
 *   4. Pengurangan Lurus (BOG terpakai = min(Need, BOG), Defisit = max(0, Need - BOG), Surplus = max(0, BOG - Need))
 *   5. Mode Forced LNG ON (defisit ditutup kargo, kas = Pilot MDO khusus Otto-SS) vs OFF (Backup MDO × rasio SFC V2)
 *   6. Susut Kargo & Muatan Tiba (Non-LNG susut = 0; LNG menanggung V_BOG + Forced LNG bila ON)
 */

const EXCEL_PARAMS = {
  sfcNonLng: 0.175,
  sfcOttoMS: 0.156,
  sfcOttoSS: 0.148,
  sfcLngDiesel: 0.135,
  sfcSteam: 0.285,
  sfcStage: 0.218,
  boilerSfcLng: 0.285,
  boilerSfcMdo: 0.32,
  lhvLng: 48.0,
  lhvMdo: 42.7,
};

const FUEL_DEFAULTS = {
  ...EXCEL_PARAMS,
  lhvLngGJTon: EXCEL_PARAMS.lhvLng,
  lhvMdoGJTon: EXCEL_PARAMS.lhvMdo,
  lngHhvMjKg: 54.0,          // Custody transfer HHV LNG (MJ/kg) -> ~51.182 MMBtu/ton
  defaultDensityTonM3: 0.45, // Massa jenis standar LNG (ton/m3)
  defaultGasRatio: 600,      // Rasio ekspansi gas/cair
  defaultBorPctDay: 0.15,    // Boil-off rate default (%/hari)
  allowForcedLng: true,      // Default ON: izinkan Forced LNG Vaporizer untuk menutup defisit BOG
  defaultHargaBbm: 543,      // USD/ton (MDO/MGO)
  defaultHargaLng: 350,      // USD/ton (LNG FOB)
  discountRate: 0.10,
  projectLifeYears: 20,
};

/**
 * Menghitung Capital Recovery Factor (CRF) standar untuk amortisasi modal.
 */
function calculateCRF(discountRate = 0.10, years = 20) {
  const n = Math.max(1, Number(years) || 20);
  const i = Number(discountRate);
  if (!Number.isFinite(i) || i <= 0) return 1 / n;
  const factor = Math.pow(1 + i, n);
  return (i * factor) / (factor - 1);
}

/**
 * Mengembalikan SFC Main Engine V2 berdasarkan tipe mesin IMO.
 */
function getSfcMe(engineType) {
  if (engineType === 'Non-LNG') return EXCEL_PARAMS.sfcNonLng;
  if (engineType === 'Otto-SS') return EXCEL_PARAMS.sfcOttoSS;
  if (engineType === 'LNG-Diesel') return EXCEL_PARAMS.sfcLngDiesel;
  if (engineType === 'Steam Turbine') return EXCEL_PARAMS.sfcSteam;
  if (engineType === 'STaGE') return EXCEL_PARAMS.sfcStage;
  return EXCEL_PARAMS.sfcOttoMS;
}

/**
 * Rasio konversi defisit LNG -> Solar Backup MDO saat Forced LNG OFF.
 */
function getMdoBackupFactor(engineType) {
  if (engineType === 'Otto-MS') return EXCEL_PARAMS.sfcNonLng / EXCEL_PARAMS.sfcOttoMS;
  if (engineType === 'Otto-SS') return EXCEL_PARAMS.sfcNonLng / EXCEL_PARAMS.sfcOttoSS;
  if (engineType === 'LNG-Diesel') return EXCEL_PARAMS.sfcNonLng / EXCEL_PARAMS.sfcLngDiesel;
  if (engineType === 'Steam Turbine') return EXCEL_PARAMS.boilerSfcMdo / EXCEL_PARAMS.boilerSfcLng;
  return EXCEL_PARAMS.lhvLng / EXCEL_PARAMS.lhvMdo; // e.g. STaGE (48.0 / 42.7)
}

/**
 * Resolusi lengkap klasifikasi mesin IMO & mode operasi BBM Engine V2.
 */
function resolveVesselEngineInfo(vessel) {
  const rawImo = String(vessel?.engineTypeIMO || '').trim();
  const imoLower = rawImo.toLowerCase();
  const fuelType = String(vessel?.fuelType || '').trim().toUpperCase();
  const propulsion = String(vessel?.propulsion || '').trim().toLowerCase();

  let engineTypeV2 = 'Otto-MS';
  let engineMode = 'GAS';

  if (imoLower === 'non-lng') {
    engineTypeV2 = 'Non-LNG';
    engineMode = 'OIL';
  } else if (imoLower === 'otto-ss') {
    engineTypeV2 = 'Otto-SS';
    engineMode = 'GAS';
  } else if (imoLower === 'otto-ms') {
    engineTypeV2 = 'Otto-MS';
    engineMode = 'GAS';
  } else if (imoLower === 'lng-diesel') {
    engineTypeV2 = 'LNG-Diesel';
    engineMode = 'GAS';
  } else if (imoLower.includes('steam turbine')) {
    engineTypeV2 = 'Steam Turbine';
    engineMode = 'STEAM';
  } else if (imoLower === 'stage') {
    engineTypeV2 = 'STaGE';
    engineMode = 'STEAM';
  } else if (fuelType === 'MDO' || fuelType === 'HFO' || propulsion.includes('diesel engine')) {
    engineTypeV2 = 'Non-LNG';
    engineMode = 'OIL';
  } else if (propulsion.includes('stage')) {
    engineTypeV2 = 'STaGE';
    engineMode = 'STEAM';
  } else if (propulsion.includes('steam')) {
    engineTypeV2 = 'Steam Turbine';
    engineMode = 'STEAM';
  } else if (rawImo) {
    engineTypeV2 = rawImo;
    engineMode = 'GAS';
  }

  return {
    engineTypeV2,
    engineMode,
    isNonLng: engineTypeV2 === 'Non-LNG' || engineMode === 'OIL',
    isDualFuel: engineTypeV2 !== 'Non-LNG' && engineMode !== 'OIL',
    isOttoSS: engineTypeV2 === 'Otto-SS',
  };
}

/**
 * Mengklasifikasikan mode mesin kapal menjadi 'OIL' | 'GAS' | 'STEAM'.
 */
function resolveVesselEngineMode(vessel) {
  return resolveVesselEngineInfo(vessel).engineMode;
}

/**
 * Inti perhitungan BBM Engine V2 untuk 1 siklus RTD penuh (Laden + Ballast + Berth).
 */
function computeEngineV2CycleCore({
  vessel,
  terminalLngProps,
  hoursLaden = 0,
  hoursBallast = 0,
  hoursBerth = 0,
  config = {},
}) {
  const engineInfo = resolveVesselEngineInfo(vessel);
  const { engineTypeV2, engineMode, isNonLng, isDualFuel, isOttoSS } = engineInfo;

  const densityTonM3 = Number(terminalLngProps?.lngDensityKgM3) > 0
    ? Number(terminalLngProps.lngDensityKgM3) / 1000
    : Number(vessel?.cargoDensityKgM3) > 0
    ? Number(vessel.cargoDensityKgM3) / 1000
    : Number(config.lng_density) > 0
    ? Number(config.lng_density) / 1000
    : FUEL_DEFAULTS.defaultDensityTonM3;
  const safeDensity = densityTonM3 > 0 ? densityTonM3 : FUEL_DEFAULTS.defaultDensityTonM3;

  const capM3 = Number(vessel?.capacityM3) || 5000;
  const borPct = Number(vessel?.borPctDay) > 0
    ? Number(vessel.borPctDay)
    : (Number(config.bog_pct) > 0 ? Number(config.bog_pct) * 100 : FUEL_DEFAULTS.defaultBorPctDay);

  const daysLaden = Math.max(0, Number(hoursLaden) || 0) / 24;
  const daysBallast = Math.max(0, Number(hoursBallast) || 0) / 24;
  const daysBerth = Math.max(0, Number(hoursBerth) || 0) / 24;
  const rtdDays = daysLaden + daysBallast + daysBerth;

  const rateVoy = Number(vessel?.voyageTonPerDay ?? vessel?.fuelConsSea) || 0;
  const rateBal = Number(vessel?.ballastTonPerDay ?? vessel?.fuelConsSea) || 0;
  const rateBer = Number(vessel?.berthTonPerDay ?? vessel?.fuelConsPort) || 0;

  // Step 2: Total kebutuhan BBM mesin 1 RTD langsung dari rate harian AC/AD/AE
  const mLad = rateVoy * daysLaden;
  const mBal = rateBal * daysBallast;
  const mBer = rateBer * daysBerth;
  const mNeedTotal = mLad + mBal + mBer;

  // Pilot MDO V2: KHUSUS tipe Otto-SS dan HANYA saat berlayar (Laden & Ballast, 0 di Berth)
  const pilotVoyRate = isOttoSS ? Math.max(0, Number(vessel?.pilotMDOVoyage) || 0) : 0;
  const pilotBalRate = isOttoSS ? Math.max(0, Number(vessel?.pilotMDOBallast) || 0) : 0;
  const pilotLadTon = pilotVoyRate * daysLaden;
  const pilotBalTon = pilotBalRate * daysBallast;
  const pilotTripTon = pilotLadTon + pilotBalTon;

  // Step 3: Produksi BOG tangki penuh sepanjang 1 RTD penuh (Non-LNG = 0)
  const bogPerDayCairM3 = isNonLng ? 0 : (capM3 * (borPct / 100));
  const bogCairM3 = isNonLng ? 0 : (bogPerDayCairM3 * rtdDays);
  const bogTon = bogCairM3 * safeDensity;

  // Step 4: Pengurangan lurus (V_butuh vs V_BOG)
  const bogUsedMachineTon = isNonLng ? 0 : Math.min(mNeedTotal, bogTon);
  const defLngTon = isNonLng ? 0 : Math.max(0, mNeedTotal - bogTon);
  const surplusBogTon = isNonLng ? 0 : Math.max(0, bogTon - mNeedTotal);

  // Step 5: Mode Forced LNG ON vs Solar Backup MDO OFF
  const allowForcedLng = (config.allow_forced_lng !== undefined)
    ? Boolean(config.allow_forced_lng)
    : (config.allowForcedLng !== undefined ? Boolean(config.allowForcedLng) : FUEL_DEFAULTS.allowForcedLng);

  const sfcMe = getSfcMe(engineTypeV2);
  const sfcFactor = isNonLng ? 1.0 : getMdoBackupFactor(engineTypeV2);

  let forcedLngTon = 0;
  let oilBackupTon = 0;
  let rawCargoLossTon = 0;
  let mdoCashTon = 0;

  if (isNonLng) {
    oilBackupTon = mNeedTotal;
    mdoCashTon = mNeedTotal;
    rawCargoLossTon = 0;
  } else if (allowForcedLng) {
    forcedLngTon = defLngTon;
    mdoCashTon = pilotTripTon;
    rawCargoLossTon = bogTon + forcedLngTon;
  } else {
    oilBackupTon = defLngTon * sfcFactor;
    mdoCashTon = oilBackupTon + pilotTripTon;
    rawCargoLossTon = bogTon;
  }

  return {
    engineTypeV2,
    engineMode,
    isNonLng,
    isDualFuel,
    isOttoSS,
    densityTonM3: safeDensity,
    capM3,
    borPct,
    daysLaden,
    daysBallast,
    daysBerth,
    rtdDays,
    rateVoy,
    rateBal,
    rateBer,
    mLad,
    mBal,
    mBer,
    mNeedTotal,
    pilotVoyRate,
    pilotBalRate,
    pilotLadTon,
    pilotBalTon,
    pilotTripTon,
    bogPerDayCairM3,
    bogCairM3,
    bogTon,
    bogUsedMachineTon,
    defLngTon,
    surplusBogTon,
    allowForcedLng,
    sfcMe,
    sfcFactor,
    forcedLngTon,
    oilBackupTon,
    rawCargoLossTon,
    mdoCashTon,
  };
}

/**
 * Mengestimasi kebutuhan Forced LNG & susut BOG sepanjang siklus RTD untuk
 * kompensasi muatan CHECK 1 & muat awal pada engine rantai pasok.
 */
function estimateCargoPhaseLossesM3({
  vessel,
  terminalLngProps,
  hoursLaden = 0,
  hoursBallast = 0,
  hoursBerth = 0,
  config = {},
}) {
  const core = computeEngineV2CycleCore({
    vessel,
    terminalLngProps,
    hoursLaden,
    hoursBallast,
    hoursBerth,
    config,
  });

  const nbogLadenBerthTon = core.isNonLng ? 0 : core.bogTon;
  const forcedLadenBerthTon = core.forcedLngTon;
  const totalLossTon = core.rawCargoLossTon;

  return {
    densityTonM3: core.densityTonM3,
    nbogLadenBerthTon,
    forcedLadenBerthTon,
    nbogLadenBerthVolM3: nbogLadenBerthTon / core.densityTonM3,
    forcedLadenBerthVolM3: forcedLadenBerthTon / core.densityTonM3,
    totalCargoLossVolM3: totalLossTon / core.densityTonM3,
    bogTon: core.bogTon,
    mNeedTotal: core.mNeedTotal,
    defLngTon: core.defLngTon,
    surplusBogTon: core.surplusBogTon,
    allowForcedLng: core.allowForcedLng,
    engineTypeV2: core.engineTypeV2,
  };
}

/**
 * Inti Kalkulasi Evaluasi Bahan Bakar V2 (Laden, Ballast, Berth) & Ekonomi Pelayaran.
 */
function evaluateMarineFuelAndVoyageEconomics({
  vessel,
  terminalLngProps,
  phasesDuration, // { hoursLaden, hoursBallast, hoursBerth }
  cargoLoadedM3,
  pricing = {},   // { hargaBbm, hargaLng }
  config = {},    // { discountRate, allowForcedLng / allow_forced_lng, projectLifeYears, vessel_availability, ... }
  horizonDays = 365,
  demandTargetBbtud = 0,
  terminalCapexUsd = 0,
  shoreStorageCapexUsd = 0,
  portCostPerTripUsd = 0,
  shoreAnnualOpexUsd = 0,
  numVessels,
  voyagesCount,
}) {
  const core = computeEngineV2CycleCore({
    vessel,
    terminalLngProps,
    hoursLaden: phasesDuration?.hoursLaden || 0,
    hoursBallast: phasesDuration?.hoursBallast || 0,
    hoursBerth: phasesDuration?.hoursBerth || 0,
    config,
  });

  const hargaBbm = Number(pricing.hargaBbm) > 0 ? Number(pricing.hargaBbm) : FUEL_DEFAULTS.defaultHargaBbm;
  const hargaLng = Number(pricing.hargaLng) > 0 ? Number(pricing.hargaLng) : FUEL_DEFAULTS.defaultHargaLng;
  const lhvCargoLng = Number(terminalLngProps?.gasNcvMjKg) > 0
    ? Number(terminalLngProps.gasNcvMjKg)
    : FUEL_DEFAULTS.lhvLngGJTon;

  const fillPct = Number(config.filling_pct) > 0 ? Number(config.filling_pct) : 0.98;
  const loadedM3 = Number(cargoLoadedM3) > 0 ? Number(cargoLoadedM3) : (core.capM3 * fillPct);
  const loadedLngTon = loadedM3 * core.densityTonM3;

  // Guard fisik agar susut kargo pada muatan parsial tidak melebihi total kargo dimuat
  const actualCargoLossTon = core.isNonLng ? 0 : Math.min(loadedLngTon, core.rawCargoLossTon);

  // Rincian 3 fase yang terjamin menjumlah tepat ke total siklus V2
  const phaseSpecs = [
    { name: 'LADEN', days: core.daysLaden, need: core.mLad, pilot: core.pilotLadTon },
    { name: 'BALLAST', days: core.daysBallast, need: core.mBal, pilot: core.pilotBalTon },
    { name: 'BERTH', days: core.daysBerth, need: core.mBer, pilot: 0 },
  ];

  const needDenom = core.mNeedTotal > 0 ? core.mNeedTotal : 1;
  const phaseResults = phaseSpecs.map((ph) => {
    const share = core.mNeedTotal > 0 ? (ph.need / needDenom) : 0;
    const bogGenTon = core.isNonLng ? 0 : (core.capM3 * (core.borPct / 100) * ph.days * core.densityTonM3);
    const bogShare = core.bogTon > 0 ? (bogGenTon / core.bogTon) : 0;
    const bogToEngineTon = core.bogUsedMachineTon * share;
    const forcedLngTon = core.forcedLngTon * share;
    const oilBackupTon = core.oilBackupTon * share;
    const phaseRawLoss = core.isNonLng ? 0 : (bogGenTon + forcedLngTon);
    const lossScale = core.rawCargoLossTon > 0 ? (actualCargoLossTon / core.rawCargoLossTon) : 0;
    const cargoLossTon = phaseRawLoss * lossScale;
    const fuelCashUsd = (ph.pilot + oilBackupTon) * hargaBbm;
    const bogOppUsd = (bogToEngineTon + forcedLngTon) * hargaLng;
    const energyGJ = ph.need * (core.isNonLng ? FUEL_DEFAULTS.lhvMdoGJTon : FUEL_DEFAULTS.lhvLngGJTon);

    return {
      phase: ph.name,
      days: parseFloat(ph.days.toFixed(3)),
      mdoEqTon: parseFloat(ph.need.toFixed(3)),
      usefulGJ: parseFloat(energyGJ.toFixed(2)),
      bogGenTon: parseFloat(bogGenTon.toFixed(3)),
      nbogGenTon: parseFloat(bogGenTon.toFixed(3)),
      pilotMdoTon: parseFloat(ph.pilot.toFixed(3)),
      bogToEngineTon: parseFloat(bogToEngineTon.toFixed(3)),
      forcedLngTon: parseFloat(forcedLngTon.toFixed(3)),
      oilBackupTon: parseFloat(oilBackupTon.toFixed(3)),
      reliqTon: 0,
      gcuTon: 0,
      unroutedBogTon: parseFloat((core.surplusBogTon * bogShare).toFixed(3)),
      cargoLossTon: parseFloat(cargoLossTon.toFixed(3)),
      fuelCashUsd: parseFloat(fuelCashUsd.toFixed(2)),
      bogOppUsd: parseFloat(bogOppUsd.toFixed(2)),
    };
  });

  // Step 6: Neraca kargo & energi serah terima
  const deliveredLngTon = Math.max(0, loadedLngTon - actualCargoLossTon);
  const deliveredM3 = core.densityTonM3 > 0 ? (deliveredLngTon / core.densityTonM3) : 0;
  const deliveredMmbruHhv = (deliveredLngTon * FUEL_DEFAULTS.lngHhvMjKg * 1000) / 1055.056;

  const fuelCashPerTripUsd = core.mdoCashTon * hargaBbm;
  const bogOpportunityPerTripUsd = (core.bogUsedMachineTon + core.forcedLngTon) * hargaLng;

  // Analisis frekuensi voyage & kebutuhan armada
  const effectiveHorizonDays = Math.max(1, Number(horizonDays) || 365);
  const maintDays = config.maintenance_days !== undefined ? Number(config.maintenance_days) : 10;
  const dynamicAvailability = Math.max(0.1, Math.min(1.0, 1 - (maintDays / effectiveHorizonDays)));
  const availability = Number(config.vessel_availability ?? config.vesselAvailability) > 0
    ? Number(config.vessel_availability ?? config.vesselAvailability)
    : dynamicAvailability;

  let targetDemandTonPeriod = 0;
  if (demandTargetBbtud > 0) {
    const tonPerBbtud = (1000000000 / (FUEL_DEFAULTS.lngHhvMjKg * 1000000 / 1055.056)) / 1000;
    targetDemandTonPeriod = demandTargetBbtud * tonPerBbtud * effectiveHorizonDays;
  } else {
    targetDemandTonPeriod = (60000 / 365) * effectiveHorizonDays;
  }

  let effectiveTripsPeriod = 0;
  if (Number(voyagesCount) > 0) {
    effectiveTripsPeriod = Number(voyagesCount);
  } else {
    effectiveTripsPeriod = deliveredLngTon > 0 ? Math.ceil(targetDemandTonPeriod / deliveredLngTon) : 1;
  }
  const tripsPeriod = Math.max(1, Math.round(effectiveTripsPeriod));

  const maxTripsPerVesselPeriod = core.rtdDays > 0
    ? Math.floor((effectiveHorizonDays * availability) / core.rtdDays)
    : 1;

  let fleetRequired = 1;
  if (numVessels !== undefined && Number(numVessels) > 0) {
    fleetRequired = Number(numVessels);
  } else if (maxTripsPerVesselPeriod > 0) {
    fleetRequired = Math.max(1, Math.ceil(tripsPeriod / maxTripsPerVesselPeriod));
  }
  const annualizedTrips = parseFloat((effectiveTripsPeriod * (365 / effectiveHorizonDays)).toFixed(1));

  // Dual Unit Cost
  const discountRate = Number(config.discountRate) >= 0 ? Number(config.discountRate) : FUEL_DEFAULTS.discountRate;
  const projectLifeYears = Number(config.projectLifeYears) || FUEL_DEFAULTS.projectLifeYears;
  const crf = calculateCRF(discountRate, projectLifeYears);

  const totalGasBurnedTon = core.isNonLng ? 0 : (core.bogUsedMachineTon + core.forcedLngTon);
  const ballastPhase = phaseResults.find(p => p.phase === 'BALLAST');
  const ballastGasTon = ballastPhase ? (ballastPhase.bogToEngineTon + ballastPhase.forcedLngTon) : 0;
  const ballastHeelBogTon = ballastPhase ? ballastPhase.bogToEngineTon : 0;
  const ballastNbogTon = ballastPhase ? ballastPhase.nbogGenTon : 0;

  const totalCapexUsd = terminalCapexUsd + shoreStorageCapexUsd;
  const capexPeriodUsd = (totalCapexUsd * crf) * (effectiveHorizonDays / 365);

  const charterCostPeriodUsd = fleetRequired * (Number(vessel?.rentPerDayUSD) || 8000) * effectiveHorizonDays;
  const portCostPeriodUsd = effectiveTripsPeriod * portCostPerTripUsd;
  const shoreOpexPeriodUsd = Number(shoreAnnualOpexUsd || 0) * (effectiveHorizonDays / 365);
  const fuelCashPeriodUsd = effectiveTripsPeriod * fuelCashPerTripUsd;

  const logisticsTotalUsd = fuelCashPeriodUsd + charterCostPeriodUsd + portCostPeriodUsd + shoreOpexPeriodUsd + capexPeriodUsd;
  const loadedLngPurchasePeriodUsd = effectiveTripsPeriod * loadedLngTon * hargaLng;
  const deliveredTotalUsd = logisticsTotalUsd + loadedLngPurchasePeriodUsd;

  const targetDemandMmbtuPeriod = (targetDemandTonPeriod * FUEL_DEFAULTS.lngHhvMjKg * 1000) / 1055.056;
  const deliveredPotentialMmbtuPeriod = effectiveTripsPeriod * deliveredMmbruHhv;
  const totalDeliveredMmbruPeriod = (targetDemandMmbtuPeriod > 0 && deliveredPotentialMmbtuPeriod >= targetDemandMmbtuPeriod * 0.995)
    ? targetDemandMmbtuPeriod
    : Math.min(targetDemandMmbtuPeriod, deliveredPotentialMmbtuPeriod);

  const logisticsCostUsdMmbtu = totalDeliveredMmbruPeriod > 0 ? (logisticsTotalUsd / totalDeliveredMmbruPeriod) : 0;
  const deliveredCostUsdMmbtu = totalDeliveredMmbruPeriod > 0 ? (deliveredTotalUsd / totalDeliveredMmbruPeriod) : 0;

  const description = core.isNonLng
    ? `BBM Engine V2 (${core.engineTypeV2} | 100% MDO, Susut Kargo = 0)`
    : core.allowForcedLng
      ? `BBM Engine V2 (${core.engineTypeV2} | Forced LNG ON)`
      : `BBM Engine V2 (${core.engineTypeV2} | Forced LNG OFF, MDO Backup x${core.sfcFactor.toFixed(3)})`;

  return {
    engineVersion: 'V2',
    engineMode: core.engineMode,
    engineTypeV2: core.engineTypeV2,
    isDualFuel: core.isDualFuel,
    isNonLng: core.isNonLng,
    isOttoSS: core.isOttoSS,
    allowForcedLng: core.allowForcedLng,
    borPctDay: parseFloat(core.borPct.toFixed(4)),
    sfcMe: core.sfcMe,
    sfcBackupFactor: parseFloat(core.sfcFactor.toFixed(4)),
    description,
    vesselName: vessel?.name,
    loadedM3: parseFloat(loadedM3.toFixed(1)),
    loadedLngTon: parseFloat(loadedLngTon.toFixed(2)),
    densityTonM3: parseFloat(core.densityTonM3.toFixed(4)),
    lhvCargoLng: parseFloat(lhvCargoLng.toFixed(1)),
    tCycleDays: parseFloat(core.rtdDays.toFixed(3)),
    tripsPeriod,
    annualizedTrips,
    fleetRequired,
    fleetMetrics: {
      requiredFleetSize: fleetRequired,
      requiredTrips: tripsPeriod,
      maxTripsPerVessel: maxTripsPerVesselPeriod,
      annualizedTrips,
    },
    fuelPerTrip: {
      fuelNeedTotalTon: parseFloat(core.mNeedTotal.toFixed(3)),
      mdoEqDemandTon: parseFloat(core.mNeedTotal.toFixed(3)),
      usefulEnergyGJ: parseFloat((core.mNeedTotal * (core.isNonLng ? FUEL_DEFAULTS.lhvMdoGJTon : FUEL_DEFAULTS.lhvLngGJTon)).toFixed(2)),
      naturalBogGenTon: parseFloat(core.bogTon.toFixed(3)),
      bogCairM3: parseFloat(core.bogCairM3.toFixed(2)),
      pilotMdoTon: parseFloat(core.pilotTripTon.toFixed(3)),
      bogToEngineTon: parseFloat(core.bogUsedMachineTon.toFixed(3)),
      defLngTon: parseFloat(core.defLngTon.toFixed(3)),
      surplusBogTon: parseFloat(core.surplusBogTon.toFixed(3)),
      forcedLngTon: parseFloat(core.forcedLngTon.toFixed(3)),
      oilBackupTon: parseFloat(core.oilBackupTon.toFixed(3)),
      mdoCashTon: parseFloat(core.mdoCashTon.toFixed(3)),
      sfcBackupFactor: parseFloat(core.sfcFactor.toFixed(4)),
      reliqTon: 0,
      gcuTon: 0,
      unroutedBogTon: parseFloat(core.surplusBogTon.toFixed(3)),
      cargoLossTon: parseFloat(actualCargoLossTon.toFixed(3)),
      ballastNbogTon: parseFloat(ballastNbogTon.toFixed(3)),
      ballastHeelBogTon: parseFloat(ballastHeelBogTon.toFixed(3)),
      ballastGasTon: parseFloat(ballastGasTon.toFixed(3)),
      totalGasBurnedTon: parseFloat(totalGasBurnedTon.toFixed(3)),
      fuelCashUsd: parseFloat(fuelCashPerTripUsd.toFixed(2)),
      bogOpportunityUsd: parseFloat(bogOpportunityPerTripUsd.toFixed(2)),
    },
    cargoPerTrip: {
      loadedLngTon: parseFloat(loadedLngTon.toFixed(2)),
      loadedM3: parseFloat(loadedM3.toFixed(1)),
      deliveredLngTon: parseFloat(deliveredLngTon.toFixed(2)),
      deliveredM3: parseFloat(deliveredM3.toFixed(1)),
      deliveredMmbruHhv: parseFloat(deliveredMmbruHhv.toFixed(1)),
    },
    phaseResults,
    financialSummary: {
      effectiveHorizonDays,
      crf: parseFloat(crf.toFixed(5)),
      capexTotalUsd: parseFloat(totalCapexUsd.toFixed(2)),
      capexPeriodUsd: parseFloat(capexPeriodUsd.toFixed(2)),
      fuelCashPeriodUsd: parseFloat(fuelCashPeriodUsd.toFixed(2)),
      charterCostPeriodUsd: parseFloat(charterCostPeriodUsd.toFixed(2)),
      portCostPeriodUsd: parseFloat(portCostPeriodUsd.toFixed(2)),
      shoreOpexPeriodUsd: parseFloat(shoreOpexPeriodUsd.toFixed(2)),
      loadedLngPurchasePeriodUsd: parseFloat(loadedLngPurchasePeriodUsd.toFixed(2)),
      logisticsTotalUsd: parseFloat(logisticsTotalUsd.toFixed(2)),
      deliveredTotalUsd: parseFloat(deliveredTotalUsd.toFixed(2)),
      totalDeliveredMmbruPeriod: parseFloat(totalDeliveredMmbruPeriod.toFixed(1)),
      effectiveMoleculePriceUsdMmbtu: parseFloat(((effectiveTripsPeriod * loadedLngTon * hargaLng) / Math.max(1, totalDeliveredMmbruPeriod)).toFixed(4)),
      logisticsCostUsdMmbtu: parseFloat(logisticsCostUsdMmbtu.toFixed(4)),
      deliveredCostUsdMmbtu: parseFloat(deliveredCostUsdMmbtu.toFixed(4)),
    },
  };
}

module.exports = {
  EXCEL_PARAMS,
  FUEL_DEFAULTS,
  getSfcMe,
  getMdoBackupFactor,
  calculateCRF,
  resolveVesselEngineInfo,
  resolveVesselEngineMode,
  estimateCargoPhaseLossesM3,
  evaluateMarineFuelAndVoyageEconomics,
};
