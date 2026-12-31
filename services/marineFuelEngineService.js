/**
 * Standalone Marine Fuel Engine V2 & Cargo Economics Service
 * Mengimplementasikan formula BBM Engine Utama V2:
 *   1. RTD Penuh (tLad + tBal + tBer)
 *   2. Kebutuhan BBM Mesin Langsung dari Rate Kapal (mLad + mBal + mBer)
 *   3. Produksi BOG Tangki Penuh sepanjang 1 RTD (V_BOG = Cap × BOR% × RTD, berlaku termasuk tangki Non-LNG)
 *   4. Pengurangan Lurus (BOG terpakai = min(Need, BOG), Defisit = max(0, Need - BOG), Surplus = max(0, BOG - Need))
 *      dan routing surplus BOG: reliqTon (hasReliquefaction=true) vs gcuTon (flared / cargo loss)
 *   5. Pilot MDO untuk (Otto-SS || LNG-Diesel) saat berlayar (fallback 6 g/kWh untuk LNG-Diesel),
 *      Forced LNG ON (defisit ditutup kargo) vs OFF (Backup MDO × rasio SFC V2)
 *   6. Konservasi massa tangki >= minHeelTon (defisit ekstrem dialihkan ke MDO backup) & validasi DATA BBM KOSONG
 *   7. Sifat fisik LNG & konversi unit harga dinamis via GIIGNL HHV/GCV 0 C helper (D02 / E04)
 *   8. Logistics Cost mencakup BBM cash + BOG engine + GCU + Forced LNG bebas double-counting (F03 / Q04)
 */

const {
  LAYER1_DEFAULT_PRICES,
  getLngEnergyFactors,
  normalizeLngPrice,
} = require('../utils/lngEnergyHelper');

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
  defaultDensityTonM3: 0.46107, // Densitas referensi Badak NGL Bontang jika properti tidak lengkap
  defaultGasRatio: 600,         // Rasio ekspansi gas/cair
  defaultBorPctDay: 0.15,       // Boil-off rate default (%/hari)
  minHeelPct: 0.05,             // Batas minimum LNG heel tangki (5%) untuk konservasi massa F10
  pilotSfcOttoSSGPerKwh: 0.8,   // Referensi Excel Otto-SS: 0.8 g/kWh
  pilotSfcLngDieselGPerKwh: 6.0,// Referensi IMO / Stage 3 F07: 6.0 g/kWh fallback LNG-Diesel
  allowForcedLng: true,         // Default ON: izinkan Forced LNG Vaporizer untuk menutup defisit BOG
  defaultHargaBbm: LAYER1_DEFAULT_PRICES.mdoUsdPerTon, // 1,198 USD/ton (MDO/MGO Layer 1)
  defaultHargaLng: LAYER1_DEFAULT_PRICES.lngUsdPerTon, // 656 USD/ton (LNG Layer 1)
  discountRate: 0.10,
  projectLifeYears: 20,
};

/**
 * Resolusi properti energi LNG terminal berbasis GIIGNL HHV/GCV (0 C) dari helper terpusat.
 */
function resolveEnergyFactorsSafe(terminalLngProps, config = {}, vessel = {}) {
  const candidate = terminalLngProps || config?.terminalLngProps || config?.terminalName || config?.terminal || vessel?.terminal;
  if (candidate) {
    try {
      return getLngEnergyFactors(candidate, config?.lngPropsMap);
    } catch {
      if (typeof candidate === 'object' && Number(candidate.lngDensityKgM3) > 0) {
        const base = getLngEnergyFactors('Badak NGL Bontang', config?.lngPropsMap);
        return getLngEnergyFactors({
          terminalName: candidate.terminalName || base.terminalName,
          lngDensityKgM3: Number(candidate.lngDensityKgM3),
          gasDensityKgM3: Number(candidate.gasDensityKgM3) > 0 ? Number(candidate.gasDensityKgM3) : base.gasDensityKgM3,
          gasGcvBMjM3: Number(candidate.gasGcvBMjM3) > 0 ? Number(candidate.gasGcvBMjM3) : base.gasGcvBMjM3,
          gasGcvCMjM3: Number(candidate.gasGcvCMjM3) > 0 ? Number(candidate.gasGcvCMjM3) : base.gasGcvCMjM3,
          gasNcvMjKg: Number(candidate.gasNcvMjKg) > 0 ? Number(candidate.gasNcvMjKg) : base.gasNcvMjKg,
        });
      }
    }
  }
  return getLngEnergyFactors('Badak NGL Bontang', config?.lngPropsMap);
}

/**
 * Validasi ketersediaan rate BBM kapal agar rate kosong tidak diperlakukan sebagai 0 BBM (F11).
 */
function validateVesselFuelData(vessel) {
  const voyVal = Number(vessel?.voyageTonPerDay ?? vessel?.fuelConsSea);
  const berVal = Number(vessel?.berthTonPerDay ?? vessel?.fuelConsPort);
  const hasVoy = Number.isFinite(voyVal) && voyVal > 0;
  const hasBer = Number.isFinite(berVal) && berVal > 0;
  const reasons = [];
  if (!hasVoy) reasons.push('voyageTonPerDay <= 0 atau kosong');
  if (!hasBer) reasons.push('berthTonPerDay <= 0 atau kosong');
  const isValid = hasVoy && hasBer;
  return {
    isValid,
    isMissingFuelData: !isValid,
    status: isValid ? 'VALID' : 'DATA BBM KOSONG',
    reason: isValid ? null : `DATA BBM KOSONG (${reasons.join(', ')})`,
  };
}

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
  const fuelValidation = validateVesselFuelData(vessel);
  if (fuelValidation.isMissingFuelData && config?.strictFuelValidation) {
    throw new Error(`[MarineFuelEngine] ${vessel?.name || 'Kapal'}: ${fuelValidation.reason}`);
  }

  const engineInfo = resolveVesselEngineInfo(vessel);
  const { engineTypeV2, engineMode, isNonLng, isDualFuel, isOttoSS } = engineInfo;
  const isLngDiesel = engineTypeV2 === 'LNG-Diesel';
  const requiresPilotMdo = isOttoSS || isLngDiesel;
  const hasReliquefactionMeta = Boolean(vessel?.hasReliquefaction ?? vessel?.has_reliquefaction);
  // F01 / F09 (Kesepakatan Layer 1): seluruh sisa BOG & BOR tangki diarahkan ke GCU (reliquefaction tidak menggratiskan GCU di Layer 1)
  const enforceReliqExemption = Boolean(config?.useReliquefactionInLayer2);
  const hasReliquefaction = enforceReliqExemption && hasReliquefactionMeta;

  const energyFactors = resolveEnergyFactorsSafe(terminalLngProps, config, vessel);
  const densityTonM3 = Number(terminalLngProps?.lngDensityKgM3) > 0
    ? Number(terminalLngProps.lngDensityKgM3) / 1000
    : (Number(energyFactors?.tonPerM3) > 0
      ? Number(energyFactors.tonPerM3)
      : (Number(vessel?.cargoDensityKgM3) > 0
        ? Number(vessel.cargoDensityKgM3) / 1000
        : (Number(config.lng_density) > 0 ? Number(config.lng_density) / 1000 : FUEL_DEFAULTS.defaultDensityTonM3)));
  const safeDensity = densityTonM3 > 0 ? densityTonM3 : FUEL_DEFAULTS.defaultDensityTonM3;

  const capM3 = Number(vessel?.capacityM3) || 5000;
  const borPct = (vessel?.borPctDay != null && vessel.borPctDay !== '' && Number.isFinite(Number(vessel.borPctDay)) && Number(vessel.borPctDay) >= 0)
    ? Number(vessel.borPctDay)
    : ((config.bog_pct != null && config.bog_pct !== '' && Number.isFinite(Number(config.bog_pct)) && Number(config.bog_pct) >= 0)
      ? Number(config.bog_pct) * 100
      : FUEL_DEFAULTS.defaultBorPctDay);

  const daysLaden = Math.max(0, Number(hoursLaden) || 0) / 24;
  const daysBallast = Math.max(0, Number(hoursBallast) || 0) / 24;
  const daysBerth = Math.max(0, Number(hoursBerth) || 0) / 24;
  const rtdDays = daysLaden + daysBallast + daysBerth;

  const rateVoy = fuelValidation.isValid ? Number(vessel?.voyageTonPerDay ?? vessel?.fuelConsSea) : 0;
  const rawBal = Number(vessel?.ballastTonPerDay ?? vessel?.fuelConsSea);
  const rateBal = fuelValidation.isValid
    ? (Number.isFinite(rawBal) && rawBal > 0 ? rawBal : rateVoy)
    : 0;
  const rateBer = fuelValidation.isValid ? Number(vessel?.berthTonPerDay ?? vessel?.fuelConsPort) : 0;

  // Step 2: Total kebutuhan BBM mesin 1 RTD langsung dari rate harian AC/AD/AE
  const mLad = rateVoy * daysLaden;
  const mBal = rateBal * daysBallast;
  const mBer = rateBer * daysBerth;
  const mNeedTotal = mLad + mBal + mBer;

  // Pilot MDO V2 (F07): Berlaku untuk Otto-SS maupun LNG-Diesel saat berlayar (Laden & Ballast, 0 di Berth)
  let pilotVoyRate = 0;
  let pilotBalRate = 0;
  if (requiresPilotMdo && fuelValidation.isValid) {
    const dbPilotVoy = Number(vessel?.pilotMDOVoyage);
    const dbPilotBal = Number(vessel?.pilotMDOBallast);
    const mainPowerKW = Math.max(0, Number(vessel?.mainPowerKW) || 0);
    const fallbackPilotSfcGPerKwh = isLngDiesel
      ? FUEL_DEFAULTS.pilotSfcLngDieselGPerKwh
      : FUEL_DEFAULTS.pilotSfcOttoSSGPerKwh;
    const lfVoy = Number(vessel?.lfVoyage) > 0 ? Number(vessel.lfVoyage) : 0.85;
    const lfBal = Number(vessel?.lfBallast) > 0 ? Number(vessel.lfBallast) : 0.73;
    pilotVoyRate = (Number.isFinite(dbPilotVoy) && dbPilotVoy > 0)
      ? dbPilotVoy
      : (mainPowerKW > 0 ? (fallbackPilotSfcGPerKwh * 1e-6) * mainPowerKW * lfVoy * 24 : 0);
    pilotBalRate = (Number.isFinite(dbPilotBal) && dbPilotBal > 0)
      ? dbPilotBal
      : (mainPowerKW > 0 ? (fallbackPilotSfcGPerKwh * 1e-6) * mainPowerKW * lfBal * 24 : 0);
  }
  const pilotLadTon = pilotVoyRate * daysLaden;
  const pilotBalTon = pilotBalRate * daysBallast;
  const pilotTripTon = pilotLadTon + pilotBalTon;

  // Step 3: Produksi BOG tangki alami sepanjang 1 RTD penuh (terjadi pada tangki LNG termasuk kapal Non-LNG)
  const bogPerDayCairM3 = capM3 * (borPct / 100);
  const bogCairM3 = bogPerDayCairM3 * rtdDays;
  const bogTon = bogCairM3 * safeDensity;

  // Step 4: Pengurangan lurus (V_butuh vs V_BOG) & routing surplus BOG (F09 / C-04)
  const bogUsedMachineTon = isNonLng ? 0 : Math.min(mNeedTotal, bogTon);
  const defLngTon = isNonLng ? 0 : Math.max(0, mNeedTotal - bogTon);
  const surplusBogTon = isNonLng ? bogTon : Math.max(0, bogTon - mNeedTotal);

  const reliqTon = hasReliquefaction ? surplusBogTon : 0;
  const gcuTon = hasReliquefaction ? 0 : surplusBogTon;
  const unroutedBogTon = 0;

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
    // Non-LNG tanpa reliquefaction tetap kehilangan BOG melalui GCU; bila hasReliquefaction=true -> 0 cargo loss
    rawCargoLossTon = gcuTon;
  } else if (allowForcedLng) {
    forcedLngTon = defLngTon;
    mdoCashTon = pilotTripTon;
    rawCargoLossTon = bogUsedMachineTon + forcedLngTon + gcuTon;
  } else {
    oilBackupTon = defLngTon * sfcFactor;
    mdoCashTon = oilBackupTon + pilotTripTon;
    rawCargoLossTon = bogUsedMachineTon + gcuTon;
  }

  return {
    engineTypeV2,
    engineMode,
    isNonLng,
    isDualFuel,
    isOttoSS,
    isLngDiesel,
    requiresPilotMdo,
    hasReliquefaction,
    hasReliquefactionMeta,
    isMissingFuelData: fuelValidation.isMissingFuelData,
    vesselFuelStatus: fuelValidation.status,
    vesselFuelInvalidReason: fuelValidation.reason,
    energyFactors,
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
    reliqTon,
    gcuTon,
    unroutedBogTon,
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

  const nbogLadenBerthTon = (core.isNonLng && core.hasReliquefaction) ? 0 : (core.bogUsedMachineTon + core.gcuTon);
  const forcedLadenBerthTon = core.forcedLngTon;
  const totalLossTon = core.rawCargoLossTon;

  return {
    densityTonM3: core.densityTonM3,
    nbogLadenBerthTon,
    forcedLadenBerthTon,
    reliqTon: core.reliqTon,
    gcuTon: core.gcuTon,
    nbogLadenBerthVolM3: nbogLadenBerthTon / core.densityTonM3,
    forcedLadenBerthVolM3: forcedLadenBerthTon / core.densityTonM3,
    totalCargoLossVolM3: totalLossTon / core.densityTonM3,
    bogTon: core.bogTon,
    mNeedTotal: core.mNeedTotal,
    defLngTon: core.defLngTon,
    surplusBogTon: core.surplusBogTon,
    allowForcedLng: core.allowForcedLng,
    engineTypeV2: core.engineTypeV2,
    isMissingFuelData: core.isMissingFuelData,
    vesselFuelStatus: core.vesselFuelStatus,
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
  shoreOpexAlreadyProrated = false,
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
  const lngPriceUnit = pricing.hargaLngUnit || pricing.lngPriceUnit || config.harga_lng_unit || LAYER1_DEFAULT_PRICES.lngPriceUnit;
  const rawLngInput = (Number(pricing.hargaLng) > 0) ? Number(pricing.hargaLng) : LAYER1_DEFAULT_PRICES.lngUsdPerTon;
  const normalizedLngPrice = normalizeLngPrice({
    value: rawLngInput,
    unit: lngPriceUnit,
    terminalOrProps: core.energyFactors,
    dbMap: config?.lngPropsMap,
  });
  const hargaLng = normalizedLngPrice.priceUsdPerTon;
  const hargaLngUsdPerMmbtu = normalizedLngPrice.priceUsdPerMmbtu;
  const mmbtuPerTon = core.energyFactors.mmbtuPerTon;
  const mmbtuPerM3 = core.energyFactors.mmbtuPerM3;
  const hhvMassMjKg = core.energyFactors.hhvMassMjKg;

  const lhvCargoLng = Number(core.energyFactors?.gasNcvMjKg) > 0
    ? Number(core.energyFactors.gasNcvMjKg)
    : FUEL_DEFAULTS.lhvLngGJTon;

  const fillPct = Number(config.filling_pct) > 0 ? Number(config.filling_pct) : 0.98;
  const loadedM3 = Number(cargoLoadedM3) > 0 ? Number(cargoLoadedM3) : (core.capM3 * fillPct);
  const loadedLngTon = loadedM3 * core.densityTonM3;

  // Konservasi massa (F10): batasi konsumsi LNG dari tangki <= (loadedLngTon - minHeelTon)
  const rawHeelPct = (config.min_heel_pct !== undefined && Number(config.min_heel_pct) >= 0)
    ? Number(config.min_heel_pct)
    : FUEL_DEFAULTS.minHeelPct;
  const minHeelPct = Math.max(0, Math.min(0.5, rawHeelPct));
  const minHeelTon = (vessel?.minHeelTon !== undefined && Number(vessel.minHeelTon) >= 0)
    ? Math.min(loadedLngTon, Number(vessel.minHeelTon))
    : (loadedLngTon * minHeelPct);
  const usableCargoMassTon = Math.max(0, loadedLngTon - minHeelTon);

  const isFuelMassConstrained = core.rawCargoLossTon > usableCargoMassTon;
  const actualBogUsedTon = core.isNonLng ? 0 : Math.min(core.bogUsedMachineTon, usableCargoMassTon);
  const remAfterBogTon = Math.max(0, usableCargoMassTon - actualBogUsedTon);
  const actualForcedLngTon = core.isNonLng ? 0 : Math.min(core.forcedLngTon, remAfterBogTon);
  const remAfterForcedTon = Math.max(0, remAfterBogTon - actualForcedLngTon);
  const actualGcuTon = Math.min(core.gcuTon, remAfterForcedTon);
  const actualCargoLossTon = actualBogUsedTon + actualForcedLngTon + actualGcuTon;

  // Bila kargo LNG tangki habis di rute ekstrem, alihkan defisit energi propulsi ke solar backup MDO
  const desiredEngineGasTon = core.bogUsedMachineTon + core.forcedLngTon;
  const actualEngineGasTon = actualBogUsedTon + actualForcedLngTon;
  const gasPropulsionDeficitTon = core.isNonLng ? 0 : Math.max(0, desiredEngineGasTon - actualEngineGasTon);
  const extraOilBackupTon = gasPropulsionDeficitTon * core.sfcFactor;
  const actualOilBackupTon = core.oilBackupTon + extraOilBackupTon;
  const actualMdoCashTon = core.pilotTripTon + actualOilBackupTon;

  // Rincian 3 fase yang terjamin menjumlah tepat ke total siklus V2
  const phaseSpecs = [
    { name: 'LADEN', days: core.daysLaden, need: core.mLad, pilot: core.pilotLadTon },
    { name: 'BALLAST', days: core.daysBallast, need: core.mBal, pilot: core.pilotBalTon },
    { name: 'BERTH', days: core.daysBerth, need: core.mBer, pilot: 0 },
  ];

  const needDenom = core.mNeedTotal > 0 ? core.mNeedTotal : 1;
  const daysDenom = core.rtdDays > 0 ? core.rtdDays : 1;
  const phaseResults = phaseSpecs.map((ph) => {
    const share = core.mNeedTotal > 0 ? (ph.need / needDenom) : (ph.days / daysDenom);
    const bogGenTon = core.capM3 * (core.borPct / 100) * ph.days * core.densityTonM3;
    const bogShare = core.bogTon > 0 ? (bogGenTon / core.bogTon) : share;
    const bogToEngineTon = actualBogUsedTon * share;
    const forcedLngTon = actualForcedLngTon * share;
    const oilBackupTon = actualOilBackupTon * share;
    const reliqTonPhase = core.reliqTon * bogShare;
    const gcuTonPhase = actualGcuTon * bogShare;
    const cargoLossTon = bogToEngineTon + forcedLngTon + gcuTonPhase;
    const fuelCashUsd = (ph.pilot + oilBackupTon) * hargaBbm;
    const bogOppUsd = (bogToEngineTon + forcedLngTon + gcuTonPhase) * hargaLng;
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
      reliqTon: parseFloat(reliqTonPhase.toFixed(3)),
      gcuTon: parseFloat(gcuTonPhase.toFixed(3)),
      unroutedBogTon: 0,
      cargoLossTon: parseFloat(cargoLossTon.toFixed(3)),
      fuelCashUsd: parseFloat(fuelCashUsd.toFixed(2)),
      bogOppUsd: parseFloat(bogOppUsd.toFixed(2)),
    };
  });

  // Step 6: Neraca kargo & energi serah terima (D02 GIIGNL 0 C HHV/GCV dinamis)
  const deliveredLngTon = Math.max(0, loadedLngTon - actualCargoLossTon);
  const deliverableAboveHeelTon = Math.max(0, deliveredLngTon - minHeelTon);
  const isCargoExhausted = isFuelMassConstrained && deliverableAboveHeelTon <= 1e-6;
  const isFeasible = !core.isMissingFuelData && !isCargoExhausted;
  const deliveredM3 = core.densityTonM3 > 0 ? (deliveredLngTon / core.densityTonM3) : 0;
  const deliveredMmbruHhv = deliveredLngTon * mmbtuPerTon;

  const fuelCashPerTripUsd = actualMdoCashTon * hargaBbm;
  const bogUsedPerTripUsd = actualBogUsedTon * hargaLng;
  const gcuPerTripUsd = actualGcuTon * hargaLng;
  const forcedLngPerTripUsd = actualForcedLngTon * hargaLng;
  const gasEnergyPerTripUsd = bogUsedPerTripUsd + gcuPerTripUsd + forcedLngPerTripUsd;
  const bogOpportunityPerTripUsd = bogUsedPerTripUsd + forcedLngPerTripUsd;

  // Analisis frekuensi voyage & kebutuhan armada (D05 / I03: availability selalu berbasis tahun kalender 365/366)
  const effectiveHorizonDays = Math.max(1, Number(horizonDays) || 365);
  const calendarYearDays = Math.max(365, Number(config.calendarYearDays) || (effectiveHorizonDays === 366 ? 366 : 365));
  const maintDays = config.maintenance_days !== undefined ? Number(config.maintenance_days) : 10;
  const dynamicAvailability = Math.max(0.1, Math.min(1.0, 1 - (maintDays / calendarYearDays)));
  const availability = Number(config.vessel_availability ?? config.vesselAvailability) > 0
    ? Number(config.vessel_availability ?? config.vesselAvailability)
    : dynamicAvailability;

  let targetDemandTonPeriod = 0;
  let targetDemandMmbtuPeriod = 0;
  if (demandTargetBbtud > 0) {
    targetDemandMmbtuPeriod = demandTargetBbtud * 1000 * effectiveHorizonDays;
    targetDemandTonPeriod = mmbtuPerTon > 0 ? (targetDemandMmbtuPeriod / mmbtuPerTon) : 0;
  } else {
    targetDemandTonPeriod = (60000 / 365) * effectiveHorizonDays;
    targetDemandMmbtuPeriod = targetDemandTonPeriod * mmbtuPerTon;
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
  const annualizedTrips = parseFloat((effectiveTripsPeriod * (calendarYearDays / effectiveHorizonDays)).toFixed(1));

  // Dual Unit Cost (F03 + Q04)
  const discountRate = Number(config.discountRate) >= 0 ? Number(config.discountRate) : FUEL_DEFAULTS.discountRate;
  const projectLifeYears = Number(config.projectLifeYears) || FUEL_DEFAULTS.projectLifeYears;
  const crf = calculateCRF(discountRate, projectLifeYears);

  const totalGasBurnedTon = actualBogUsedTon + actualForcedLngTon;
  const ballastPhase = phaseResults.find(p => p.phase === 'BALLAST');
  const ballastGasTon = ballastPhase ? (ballastPhase.bogToEngineTon + ballastPhase.forcedLngTon) : 0;
  const ballastHeelBogTon = ballastPhase ? ballastPhase.bogToEngineTon : 0;
  const ballastNbogTon = ballastPhase ? ballastPhase.nbogGenTon : 0;

  const totalCapexUsd = terminalCapexUsd + shoreStorageCapexUsd;
  const capexPeriodUsd = (totalCapexUsd * crf) * (effectiveHorizonDays / calendarYearDays);

  const charterCostPeriodUsd = fleetRequired * (Number(vessel?.rentPerDayUSD) || 8000) * effectiveHorizonDays;
  const portCostPeriodUsd = effectiveTripsPeriod * portCostPerTripUsd;
  const shoreOpexPeriodUsd = shoreOpexAlreadyProrated
    ? Number(shoreAnnualOpexUsd || 0)
    : Number(shoreAnnualOpexUsd || 0) * (effectiveHorizonDays / calendarYearDays);
  const fuelCashPeriodUsd = effectiveTripsPeriod * fuelCashPerTripUsd;
  const bogUsedPeriodUsd = effectiveTripsPeriod * bogUsedPerTripUsd;
  const gcuPeriodUsd = effectiveTripsPeriod * gcuPerTripUsd;
  const forcedLngPeriodUsd = effectiveTripsPeriod * forcedLngPerTripUsd;
  const gasEnergyPeriodUsd = bogUsedPeriodUsd + gcuPeriodUsd + forcedLngPeriodUsd;

  const logisticsCashPeriodUsd = fuelCashPeriodUsd + charterCostPeriodUsd + portCostPeriodUsd + shoreOpexPeriodUsd + capexPeriodUsd;
  const logisticsTotalUsd = logisticsCashPeriodUsd + gasEnergyPeriodUsd;
  const loadedLngPurchasePeriodUsd = effectiveTripsPeriod * loadedLngTon * hargaLng;

  const deliveredPotentialMmbtuPeriod = effectiveTripsPeriod * deliveredMmbruHhv;
  const totalDeliveredMmbruPeriod = (targetDemandMmbtuPeriod > 0 && deliveredPotentialMmbtuPeriod >= targetDemandMmbtuPeriod * 0.995)
    ? targetDemandMmbtuPeriod
    : Math.min(targetDemandMmbtuPeriod, deliveredPotentialMmbtuPeriod);

  const logisticsCostUsdMmbtu = totalDeliveredMmbruPeriod > 0 ? (logisticsTotalUsd / totalDeliveredMmbruPeriod) : 0;

  const description = core.isMissingFuelData
    ? `INFEASIBLE (${core.vesselFuelInvalidReason})`
    : core.isNonLng
      ? 'BBM Engine V2 (' + core.engineTypeV2 + ' | 100% MDO, Tank BOR -> GCU)'
      : core.allowForcedLng
        ? `BBM Engine V2 (${core.engineTypeV2} | Sisa BOG -> GCU & Forced LNG ON)`
        : `BBM Engine V2 (${core.engineTypeV2} | Sisa BOG -> GCU & Forced LNG OFF, MDO x${core.sfcFactor.toFixed(3)})`;

  return {
    engineVersion: 'V2',
    engineMode: core.engineMode,
    engineTypeV2: core.engineTypeV2,
    isDualFuel: core.isDualFuel,
    isNonLng: core.isNonLng,
    isOttoSS: core.isOttoSS,
    isLngDiesel: core.isLngDiesel,
    requiresPilotMdo: core.requiresPilotMdo,
    hasReliquefaction: core.hasReliquefaction,
    isMissingFuelData: core.isMissingFuelData,
    vesselFuelStatus: core.vesselFuelStatus,
    vesselFuelInvalidReason: core.vesselFuelInvalidReason,
    isFuelMassConstrained,
    isCargoExhausted,
    isFeasible,
    allowForcedLng: core.allowForcedLng,
    borPctDay: parseFloat(core.borPct.toFixed(4)),
    sfcMe: core.sfcMe,
    sfcBackupFactor: parseFloat(core.sfcFactor.toFixed(4)),
    description,
    vesselName: vessel?.name,
    terminalName: core.energyFactors.terminalName,
    energyBasis: core.energyFactors.energyBasis,
    hhvMassMjKg: parseFloat(hhvMassMjKg.toFixed(4)),
    mmbtuPerTon: parseFloat(mmbtuPerTon.toFixed(4)),
    mmbtuPerM3: parseFloat(mmbtuPerM3.toFixed(4)),
    loadedM3: parseFloat(loadedM3.toFixed(1)),
    loadedLngTon: parseFloat(loadedLngTon.toFixed(2)),
    minHeelTon: parseFloat(minHeelTon.toFixed(2)),
    usableCargoMassTon: parseFloat(usableCargoMassTon.toFixed(2)),
    densityTonM3: parseFloat(core.densityTonM3.toFixed(5)),
    lhvCargoLng: parseFloat(lhvCargoLng.toFixed(2)),
    tCycleDays: parseFloat(core.rtdDays.toFixed(3)),
    tripsPeriod,
    effectiveTripsPeriod,
    annualizedTrips,
    fleetRequired,
    fleetMetrics: {
      requiredFleetSize: fleetRequired,
      requiredTrips: tripsPeriod,
      effectiveTripsPeriod,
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
      bogToEngineTon: parseFloat(actualBogUsedTon.toFixed(3)),
      defLngTon: parseFloat(core.defLngTon.toFixed(3)),
      surplusBogTon: parseFloat(core.surplusBogTon.toFixed(3)),
      forcedLngTon: parseFloat(actualForcedLngTon.toFixed(3)),
      oilBackupTon: parseFloat(actualOilBackupTon.toFixed(3)),
      mdoCashTon: parseFloat(actualMdoCashTon.toFixed(3)),
      gasPropulsionDeficitTon: parseFloat(gasPropulsionDeficitTon.toFixed(3)),
      sfcBackupFactor: parseFloat(core.sfcFactor.toFixed(4)),
      reliqTon: parseFloat(core.reliqTon.toFixed(3)),
      gcuTon: parseFloat(actualGcuTon.toFixed(3)),
      unroutedBogTon: 0,
      cargoLossTon: parseFloat(actualCargoLossTon.toFixed(3)),
      ballastNbogTon: parseFloat(ballastNbogTon.toFixed(3)),
      ballastHeelBogTon: parseFloat(ballastHeelBogTon.toFixed(3)),
      ballastGasTon: parseFloat(ballastGasTon.toFixed(3)),
      totalGasBurnedTon: parseFloat(totalGasBurnedTon.toFixed(3)),
      fuelCashUsd: parseFloat(fuelCashPerTripUsd.toFixed(2)),
      bogUsedUsd: parseFloat(bogUsedPerTripUsd.toFixed(2)),
      gcuUsd: parseFloat(gcuPerTripUsd.toFixed(2)),
      forcedLngUsd: parseFloat(forcedLngPerTripUsd.toFixed(2)),
      gasEnergyUsd: parseFloat(gasEnergyPerTripUsd.toFixed(2)),
      bogOpportunityUsd: parseFloat(bogOpportunityPerTripUsd.toFixed(2)),
    },
    cargoPerTrip: {
      loadedLngTon: parseFloat(loadedLngTon.toFixed(2)),
      loadedM3: parseFloat(loadedM3.toFixed(1)),
      minHeelTon: parseFloat(minHeelTon.toFixed(2)),
      deliveredLngTon: parseFloat(deliveredLngTon.toFixed(2)),
      deliverableAboveHeelTon: parseFloat(deliverableAboveHeelTon.toFixed(2)),
      deliveredM3: parseFloat(deliveredM3.toFixed(1)),
      deliveredMmbruHhv: parseFloat(deliveredMmbruHhv.toFixed(1)),
    },
    phaseResults,
    financialSummary: {
      effectiveHorizonDays,
      effectiveTripsPeriod,
      fleetRequired,
      hargaBbmUsdPerTon: parseFloat(hargaBbm.toFixed(2)),
      hargaLngUsdPerTon: parseFloat(hargaLng.toFixed(2)),
      hargaLngUsdPerMmbtu: parseFloat(hargaLngUsdPerMmbtu.toFixed(4)),
      crf: parseFloat(crf.toFixed(5)),
      capexTotalUsd: parseFloat(totalCapexUsd.toFixed(2)),
      capexPeriodUsd: parseFloat(capexPeriodUsd.toFixed(2)),
      fuelCashPeriodUsd: parseFloat(fuelCashPeriodUsd.toFixed(2)),
      bogUsedPeriodUsd: parseFloat(bogUsedPeriodUsd.toFixed(2)),
      gcuPeriodUsd: parseFloat(gcuPeriodUsd.toFixed(2)),
      forcedLngPeriodUsd: parseFloat(forcedLngPeriodUsd.toFixed(2)),
      gasEnergyPeriodUsd: parseFloat(gasEnergyPeriodUsd.toFixed(2)),
      charterCostPeriodUsd: parseFloat(charterCostPeriodUsd.toFixed(2)),
      portCostPeriodUsd: parseFloat(portCostPeriodUsd.toFixed(2)),
      shoreOpexPeriodUsd: parseFloat(shoreOpexPeriodUsd.toFixed(2)),
      logisticsCashPeriodUsd: parseFloat(logisticsCashPeriodUsd.toFixed(2)),
      loadedLngPurchasePeriodUsd: parseFloat(loadedLngPurchasePeriodUsd.toFixed(2)),
      logisticsTotalUsd: parseFloat(logisticsTotalUsd.toFixed(2)),
      totalDeliveredMmbruPeriod: parseFloat(totalDeliveredMmbruPeriod.toFixed(1)),
      logisticsCostUsdMmbtu: parseFloat(logisticsCostUsdMmbtu.toFixed(4)),
    },
  };
}

module.exports = {
  EXCEL_PARAMS,
  FUEL_DEFAULTS,
  getSfcMe,
  getMdoBackupFactor,
  calculateCRF,
  validateVesselFuelData,
  resolveVesselEngineInfo,
  resolveVesselEngineMode,
  estimateCargoPhaseLossesM3,
  evaluateMarineFuelAndVoyageEconomics,
};
