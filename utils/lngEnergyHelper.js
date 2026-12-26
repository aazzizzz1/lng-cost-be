/**
 * Centralized LNG Thermal / Custody Energy & Layer 1 Default Price Helper.
 *
 * Implements GIIGNL Custody Transfer Handbook (HHV / GCV basis) & ISO 6976:2016
 * using terminal-specific properties (lngDensityKgM3, gasDensityKgM3, gasGcvBMjM3,
 * gasGcvCMjM3) with zero hardcoded 24.04 / 54.0 / 52.0 constants.
 */

const MJ_PER_MMBTU = 1055.056; // ISO 6976: 1 MMBTU = 1,055.056 MJ
const M3_PER_SCF = 0.0283168466; // 1 ft^3 in m^3

const LAYER1_DEFAULT_PRICES = Object.freeze({
  lngUsdPerTon: 656,
  mdoUsdPerTon: 1198,
  lngPriceUnit: 'USD_PER_TON',
});

// Exact mirror of prisma/seedLngProperties.js (GIIGNL 0 C Normal GCV-B & 15 C Standard GCV-C)
const TERMINAL_LNG_PROPERTIES_FALLBACK = Object.freeze([
  {
    terminalName: 'Arun LNG',
    origin: 'Indonesia - Arun',
    aliases: ['arun', 'arun lng', 'lhokseumawe', 'blang lancang', 'blang lancang terminal'],
    nitrogenN2: 0.08,
    methaneC1: 91.86,
    ethaneC2: 5.66,
    propaneC3: 1.60,
    c4Plus: 0.79,
    lngDensityKgM3: 450.96,
    gasDensityKgM3: 0.79,
    gasGcvBMjM3: 43.29,
    gasGcvCMjM3: 40.96,
    gasNcvMjKg: 49.4,
    wobbeIndexB: 55.42,
    wobbeIndexC: 52.44,
    methaneNumberD: 75,
    methaneNumberE: 74,
  },
  {
    terminalName: 'Badak NGL Bontang',
    origin: 'Indonesia - Badak',
    aliases: ['bontang', 'badak', 'badak lng', 'badak lng / bontang', 'pt badak', 'badak ngl bontang', 'badak ngl'],
    nitrogenN2: 0.01,
    methaneC1: 90.14,
    ethaneC2: 5.46,
    propaneC3: 2.98,
    c4Plus: 1.40,
    lngDensityKgM3: 461.07,
    gasDensityKgM3: 0.82,
    gasGcvBMjM3: 44.63,
    gasGcvCMjM3: 42.23,
    gasNcvMjKg: 49.3,
    wobbeIndexB: 56.37,
    wobbeIndexC: 53.34,
    methaneNumberD: 69,
    methaneNumberE: 68,
  },
  {
    terminalName: 'Donggi Senoro LNG',
    origin: 'Indonesia - Donggi-Senoro',
    aliases: ['donggi', 'donggi senoro', 'donggi-senoro', 'donggi senoro lng', 'senoro', 'dslng', 'banggai'],
    nitrogenN2: 0.01,
    methaneC1: 90.14,
    ethaneC2: 5.46,
    propaneC3: 2.98,
    c4Plus: 1.40,
    lngDensityKgM3: 461.07,
    gasDensityKgM3: 0.82,
    gasGcvBMjM3: 44.63,
    gasGcvCMjM3: 42.23,
    gasNcvMjKg: 49.3,
    wobbeIndexB: 56.37,
    wobbeIndexC: 53.34,
    methaneNumberD: 69,
    methaneNumberE: 68,
  },
  {
    terminalName: 'Tangguh LNG',
    origin: 'Indonesia - Tangguh',
    aliases: ['tangguh', 'tangguh lng', 'teluk bintuni', 'bintuni'],
    nitrogenN2: 0.14,
    methaneC1: 96.91,
    ethaneC2: 2.37,
    propaneC3: 0.44,
    c4Plus: 0.14,
    lngDensityKgM3: 431.22,
    gasDensityKgM3: 0.74,
    gasGcvBMjM3: 41.00,
    gasGcvCMjM3: 38.79,
    gasNcvMjKg: 49.7,
    wobbeIndexB: 54.44,
    wobbeIndexC: 51.51,
    methaneNumberD: 88,
    methaneNumberE: 87,
  },
]);

function normalizeKey(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function buildTerminalPropertyMap(rows = TERMINAL_LNG_PROPERTIES_FALLBACK) {
  const map = new Map();
  const aliasIndex = new Map();
  for (const fallback of TERMINAL_LNG_PROPERTIES_FALLBACK) {
    for (const a of [fallback.terminalName, ...(fallback.aliases || [])]) {
      aliasIndex.set(normalizeKey(a), normalizeKey(fallback.terminalName));
    }
  }
  for (const row of rows) {
    if (!row || !row.terminalName) continue;
    const key = normalizeKey(row.terminalName);
    map.set(key, row);
    const matchedFallback = TERMINAL_LNG_PROPERTIES_FALLBACK.find(
      (f) => normalizeKey(f.terminalName) === key
    );
    if (matchedFallback) {
      for (const a of matchedFallback.aliases || []) {
        map.set(normalizeKey(a), row);
      }
    }
  }
  for (const [alias, canonical] of aliasIndex.entries()) {
    if (!map.has(alias) && map.has(canonical)) {
      map.set(alias, map.get(canonical));
    }
  }
  return map;
}

const DEFAULT_TERMINAL_MAP = buildTerminalPropertyMap(TERMINAL_LNG_PROPERTIES_FALLBACK);

/**
 * Load live LngProperty rows from PostgreSQL, falling back gracefully when offline.
 */
async function loadTerminalLngPropertiesMap(prismaClient) {
  if (!prismaClient || !prismaClient.lngProperty) {
    return DEFAULT_TERMINAL_MAP;
  }
  try {
    const rows = await prismaClient.lngProperty.findMany();
    if (Array.isArray(rows) && rows.length > 0) {
      return buildTerminalPropertyMap(rows);
    }
  } catch {
    // Offline/unit-test fallback uses canonical seed values
  }
  return DEFAULT_TERMINAL_MAP;
}

/**
 * Resolve terminal LNG properties from either a property object or terminal name/alias.
 */
function resolveTerminalLngProperties(terminalOrProps, dbMap = DEFAULT_TERMINAL_MAP) {
  if (terminalOrProps && typeof terminalOrProps === 'object') {
    if (
      Number(terminalOrProps.lngDensityKgM3) > 0 &&
      Number(terminalOrProps.gasDensityKgM3) > 0 &&
      Number(terminalOrProps.gasGcvBMjM3) > 0
    ) {
      return terminalOrProps;
    }
    if (terminalOrProps.terminalName || terminalOrProps.terminal || terminalOrProps.name) {
      return resolveTerminalLngProperties(
        terminalOrProps.terminalName || terminalOrProps.terminal || terminalOrProps.name,
        dbMap
      );
    }
  }

  const key = normalizeKey(terminalOrProps);
  const mapToUse = dbMap instanceof Map ? dbMap : DEFAULT_TERMINAL_MAP;
  if (key && mapToUse.has(key)) {
    return mapToUse.get(key);
  }
  // Substring fallback only for recognized known terminal tokens (e.g. 'PT Badak Bontang')
  if (key) {
    for (const [aliasKey, prop] of mapToUse.entries()) {
      if (key.includes(aliasKey) || aliasKey.includes(key)) {
        return prop;
      }
    }
  }
  throw new Error(
    `[LngEnergyHelper] Terminal LNG properties tidak ditemukan untuk "${String(terminalOrProps || '')}". Pastikan terminal terdaftar di LngProperty DB.`
  );
}

/**
 * Compute dynamic GIIGNL / ISO 6976 energy conversion factors (HHV / GCV 0 C basis).
 */
function getLngEnergyFactors(terminalOrProps, dbMap = DEFAULT_TERMINAL_MAP) {
  const props = resolveTerminalLngProperties(terminalOrProps, dbMap);
  const lngDensityKgM3 = Number(props.lngDensityKgM3);
  const gasDensityKgM3 = Number(props.gasDensityKgM3);
  const gasGcvBMjM3 = Number(props.gasGcvBMjM3);
  const gasGcvCMjM3 = Number(props.gasGcvCMjM3);
  const gasNcvMjKg = Number(props.gasNcvMjKg);

  if (!(lngDensityKgM3 > 0) || !(gasDensityKgM3 > 0) || !(gasGcvBMjM3 > 0)) {
    throw new Error(
      `[LngEnergyHelper] Properti fisik LNG tidak valid pada "${props.terminalName}": lngDensity=${lngDensityKgM3}, gasDensity=${gasDensityKgM3}, gasGcvB=${gasGcvBMjM3}`
    );
  }

  // Paired Normal 0 C ratio: MJ/Nm^3 / (kg/Nm^3) -> HHV MJ/kg
  const hhvMassMjKg = gasGcvBMjM3 / gasDensityKgM3;
  const mmbtuPerTon = (hhvMassMjKg * 1000) / MJ_PER_MMBTU;
  const tonPerM3 = lngDensityKgM3 / 1000;
  const mmbtuPerM3 = mmbtuPerTon * tonPerM3;

  // Standard 15 C GHV (BTU/SCF): 1 MJ = 1,000,000 / 1,055.056 BTU
  const ghvBtuScf =
    gasGcvCMjM3 > 0
      ? ((gasGcvCMjM3 * M3_PER_SCF) * 1000000) / MJ_PER_MMBTU
      : ((gasGcvBMjM3 * M3_PER_SCF) * 1000000) / MJ_PER_MMBTU;

  const ncvMmbtuPerTon = gasNcvMjKg > 0 ? (gasNcvMjKg * 1000) / MJ_PER_MMBTU : null;

  return {
    terminalName: props.terminalName,
    energyBasis: 'HHV_GCV_GIIGNL_0C',
    lngDensityKgM3,
    tonPerM3,
    gasDensityKgM3,
    gasGcvBMjM3,
    gasGcvCMjM3: gasGcvCMjM3 > 0 ? gasGcvCMjM3 : null,
    gasNcvMjKg: gasNcvMjKg > 0 ? gasNcvMjKg : null,
    hhvMassMjKg,
    mmbtuPerTon,
    mmbtuPerM3,
    ghvBtuScf,
    ncvMmbtuPerTon,
  };
}

function convertMmscfdToBbtud(mmscfd, ghvBtuScfOrTerminal, dbMap = DEFAULT_TERMINAL_MAP) {
  const flow = Number(mmscfd);
  if (!Number.isFinite(flow)) return 0;
  const ghv =
    typeof ghvBtuScfOrTerminal === 'number' && ghvBtuScfOrTerminal > 0
      ? ghvBtuScfOrTerminal
      : getLngEnergyFactors(ghvBtuScfOrTerminal, dbMap).ghvBtuScf;
  return (flow * ghv) / 1000;
}

function convertBbtudToM3PerDay(bbtud, terminalOrProps, dbMap = DEFAULT_TERMINAL_MAP) {
  const energyBbtud = Number(bbtud);
  if (!Number.isFinite(energyBbtud)) return 0;
  const { mmbtuPerM3 } = getLngEnergyFactors(terminalOrProps, dbMap);
  return (energyBbtud * 1000) / mmbtuPerM3;
}

/**
 * Resolve the dynamic per-terminal energy density (MMBtu/m³, GIIGNL — identical basis to the Layer 1 cost engine).
 * Returns `fallback` when the terminal is not in the LNG property map (unknown/unseeded terminal), so callers in the
 * layered Layer 2/3 model never crash and simply keep their prior proxy for unrecognized terminals.
 */
function mmbtuPerM3For(terminalOrName, fallback, dbMap = DEFAULT_TERMINAL_MAP) {
  try {
    const { mmbtuPerM3 } = getLngEnergyFactors(terminalOrName, dbMap);
    if (Number(mmbtuPerM3) > 0) return Number(mmbtuPerM3);
  } catch (_) { /* terminal tak terdaftar → fallback */ }
  return fallback;
}

function convertVolumeM3ToTon(volumeM3, terminalOrProps, dbMap = DEFAULT_TERMINAL_MAP) {
  const v = Number(volumeM3);
  if (!Number.isFinite(v)) return 0;
  return v * getLngEnergyFactors(terminalOrProps, dbMap).tonPerM3;
}

function convertVolumeM3ToMmbtu(volumeM3, terminalOrProps, dbMap = DEFAULT_TERMINAL_MAP) {
  const v = Number(volumeM3);
  if (!Number.isFinite(v)) return 0;
  return v * getLngEnergyFactors(terminalOrProps, dbMap).mmbtuPerM3;
}

function convertMassTonToMmbtu(massTon, terminalOrProps, dbMap = DEFAULT_TERMINAL_MAP) {
  const t = Number(massTon);
  if (!Number.isFinite(t)) return 0;
  return t * getLngEnergyFactors(terminalOrProps, dbMap).mmbtuPerTon;
}

/**
 * Explicitly normalize LNG price using declared unit ('USD_PER_TON' | 'USD_PER_MMBTU').
 * Eliminates fragile heuristic guesses such as raw > 50.
 */
function normalizeLngPrice({
  value,
  unit = LAYER1_DEFAULT_PRICES.lngPriceUnit,
  terminalOrProps,
  dbMap = DEFAULT_TERMINAL_MAP,
}) {
  const rawProvided = value !== undefined && value !== null && value !== '';
  const numericVal = rawProvided ? Number(value) : LAYER1_DEFAULT_PRICES.lngUsdPerTon;
  if (!Number.isFinite(numericVal) || numericVal < 0) {
    throw new Error(`[LngEnergyHelper] Nilai harga LNG tidak valid: "${value}"`);
  }

  const normalizedUnit = String(unit || LAYER1_DEFAULT_PRICES.lngPriceUnit)
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '_');

  const factors = getLngEnergyFactors(terminalOrProps, dbMap);

  if (normalizedUnit === 'USD_PER_TON' || normalizedUnit === 'USD/TON') {
    return {
      inputValue: numericVal,
      inputUnit: 'USD_PER_TON',
      priceUsdPerTon: numericVal,
      priceUsdPerMmbtu: numericVal / factors.mmbtuPerTon,
      mmbtuPerTon: factors.mmbtuPerTon,
      terminalName: factors.terminalName,
    };
  }

  if (normalizedUnit === 'USD_PER_MMBTU' || normalizedUnit === 'USD/MMBTU') {
    return {
      inputValue: numericVal,
      inputUnit: 'USD_PER_MMBTU',
      priceUsdPerTon: numericVal * factors.mmbtuPerTon,
      priceUsdPerMmbtu: numericVal,
      mmbtuPerTon: factors.mmbtuPerTon,
      terminalName: factors.terminalName,
    };
  }

  throw new Error(
    `[LngEnergyHelper] Satuan harga LNG tidak dikenali: "${unit}". Gunakan "USD_PER_TON" atau "USD_PER_MMBTU".`
  );
}

module.exports = {
  MJ_PER_MMBTU,
  M3_PER_SCF,
  LAYER1_DEFAULT_PRICES,
  TERMINAL_LNG_PROPERTIES_FALLBACK,
  buildTerminalPropertyMap,
  loadTerminalLngPropertiesMap,
  resolveTerminalLngProperties,
  getLngEnergyFactors,
  mmbtuPerM3For,
  convertMmscfdToBbtud,
  convertBbtudToM3PerDay,
  convertVolumeM3ToTon,
  convertVolumeM3ToMmbtu,
  convertMassTonToMmbtu,
  normalizeLngPrice,
};
