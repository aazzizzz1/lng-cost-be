const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { normalizeInitialInventoryConfig } = require('../utils/tankSimulationCore');
const { ENGINE_VERSION: SUPPLYCHAIN_LAYER1_ENGINE_VERSION } = require('../engine/supplychainEngine');
// Revisi penggabungan lokal: naikkan setiap perilaku Layer 1 berubah tanpa perubahan ENGINE_VERSION, supaya hasil lama di SupplyChainRun tidak dipakai ulang.
const LOCAL_ENGINE_REVISION = 'l1-rev931-m2';
const SUPPLYCHAIN_FUEL_ENGINE_VERSION = 'BBM Engine V2';
const SUPPLYCHAIN_SEARCH_SPACE_POLICY = 'Best-Found Feasible Solution (Beam Search + Exact Held-Karp TSP)';

// Sumber kebenaran Layer 1 di lng-cost-be: prisma/seedData/layer1/*.json (di-seed ke PostgreSQL) + utils/lngEnergyHelper.js.
function computeMasterDbChecksum() {
  const backendRoot = path.resolve(__dirname, '..');
  const seedDir = path.join(backendRoot, 'prisma', 'seedData', 'layer1');
  const targetFiles = [];
  if (fs.existsSync(seedDir)) {
    const seedFiles = fs.readdirSync(seedDir)
      .filter((name) => name.endsWith('.json'))
      .sort();
    for (const name of seedFiles) {
      targetFiles.push(path.join(seedDir, name));
    }
  }
  const helperFile = path.join(backendRoot, 'utils', 'lngEnergyHelper.js');
  if (fs.existsSync(helperFile)) {
    targetFiles.push(helperFile);
  }
  const hash = crypto.createHash('sha256');
  hash.update(`files:${targetFiles.length}|`);
  for (const filePath of targetFiles) {
    const rel = path.relative(backendRoot, filePath).replace(/\\/g, '/');
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(filePath));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

const MASTER_DB_CHECKSUM = computeMasterDbChecksum();

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `"${k}":${stableStringify(obj[k])}`).join(',')}}`;
}

function validateSupplyChainInput(req, res, next) {
  const b = req.body || {};

  // Default values for automated/engineering params if omitted
  // NOTE: heating_value sengaja TIDAK diberi default 1050 agar controller menyelesaikan GHV GIIGNL dinamis per terminal.
  const defaultParams = {
    loading_hour: 12,
    scf_lng: 165,
    scf_mgo: 190,
    unpumpable_pct: 0.05,
    bog_pct: 0.0015,
    filling_pct: 0.98,
    gross_storage_pct: 1.1,
    analysis_year: 2028,
    inflation_rate: 0.025,
    allow_forced_lng: true,
  };

  if (b.params && typeof b.params === 'object') {
    const mergedParams = { ...defaultParams, ...b.params };
    if (mergedParams.heating_value === undefined || mergedParams.heating_value === null || mergedParams.heating_value === '') {
      delete mergedParams.heating_value;
    }
    b.params = mergedParams;
  }

  // Harga referensi tunggal BBM (USD/ton), semua layer: satu harga untuk LNG, MDO, BOG dan bunker.
  // Kosong = harga bawaan Layer 1 (LAYER1_DEFAULT_PRICES) untuk engine dan harga database untuk sub-engine.
  let singleFuelUsdPerTon = null;
  if (b.layer2FuelUsdPerTon === '' || b.layer2FuelUsdPerTon === null) delete b.layer2FuelUsdPerTon;
  if (b.layer2FuelUsdPerTon !== undefined && b.layer2FuelUsdPerTon !== null && b.layer2FuelUsdPerTon !== '') {
    singleFuelUsdPerTon = Number(b.layer2FuelUsdPerTon);
    if (!Number.isFinite(singleFuelUsdPerTon) || singleFuelUsdPerTon <= 0) {
      return res.status(400).json({ error: 'layer2FuelUsdPerTon (harga referensi tunggal BBM) harus berupa angka lebih besar dari 0 USD/ton' });
    }
    if (b.params && typeof b.params === 'object') {
      b.params.harga_bbm = singleFuelUsdPerTon;
      b.params.harga_lng = singleFuelUsdPerTon;
      // Harga tunggal selalu USD/ton, apa pun satuan harga LNG di form
      b.harga_lng_unit = 'USD_PER_TON';
    }
  }

  // Layer 2: target service level (availability pasokan) — bawaan 90 %, input 0.5–1.0 atau 50–100 (%).
  // Tidak masuk hash runKey engine sehingga cache Layer 1 tetap dipakai ulang.
  if (b.serviceLevelTarget === '' || b.serviceLevelTarget === null) delete b.serviceLevelTarget;
  if (b.serviceLevelTarget !== undefined) {
    let sl = Number(b.serviceLevelTarget);
    if (Number.isFinite(sl) && sl > 1) sl /= 100;
    if (!Number.isFinite(sl) || sl < 0.5 || sl > 1) {
      return res.status(400).json({ error: 'serviceLevelTarget harus antara 50% dan 100% (0.5–1.0)' });
    }
    b.serviceLevelTarget = sl;
  }
  if (b.tomOptions !== undefined && (typeof b.tomOptions !== 'object' || Array.isArray(b.tomOptions))) {
    return res.status(400).json({ error: 'tomOptions harus berupa object' });
  }
  if (b.tomOptions?.tomMode && !['TOM-0', 'TOM-1', 'TOM-2', 'LEGACY-NMT'].includes(b.tomOptions.tomMode)) {
    return res.status(400).json({ error: 'tomOptions.tomMode harus TOM-0, TOM-1, TOM-2 atau LEGACY-NMT' });
  }
  if (b.tomOptions?.ocimfCheck && !['ADVISORY', 'STOP', 'OFF'].includes(b.tomOptions.ocimfCheck)) {
    return res.status(400).json({ error: 'tomOptions.ocimfCheck harus ADVISORY, STOP atau OFF' });
  }
  if (b.tomOptions?.tpProxy && !['SQRT', 'OCIMF_FETCH'].includes(b.tomOptions.tpProxy)) {
    return res.status(400).json({ error: 'tomOptions.tpProxy harus SQRT atau OCIMF_FETCH' });
  }
  if (b.tomOptions?.fetchKm != null && b.tomOptions.fetchKm !== '' && !(Number(b.tomOptions.fetchKm) > 0 && Number(b.tomOptions.fetchKm) <= 1000)) {
    return res.status(400).json({ error: 'tomOptions.fetchKm harus 1–1000 km' });
  }
  if (b.vwrmOptions !== undefined && (typeof b.vwrmOptions !== 'object' || Array.isArray(b.vwrmOptions) || b.vwrmOptions === null)) {
    return res.status(400).json({ error: 'vwrmOptions harus berupa object' });
  }
  if (b.vwrmOptions?.mode && !['REV06', 'LEGACY'].includes(b.vwrmOptions.mode)) return res.status(400).json({ error: 'vwrmOptions.mode harus REV06 atau LEGACY' });
  if (b.vwrmOptions?.scenario && !['S0', 'S1', 'S2', 'S3', 'S4'].includes(b.vwrmOptions.scenario)) return res.status(400).json({ error: 'vwrmOptions.scenario harus S0–S4' });
  if (b.vwrmOptions?.basis && !['LPP', 'CAPACITY'].includes(b.vwrmOptions.basis)) return res.status(400).json({ error: 'vwrmOptions.basis harus LPP atau CAPACITY' });
  if (b.vwrmOptions?.windAvoid && !['AVOID', 'REVIEW_ONLY'].includes(b.vwrmOptions.windAvoid)) return res.status(400).json({ error: 'vwrmOptions.windAvoid harus AVOID atau REVIEW_ONLY' });
  if (b.vwrmOptions?.hsLimitSource && !['ROL', 'HSMAX', 'MIN'].includes(b.vwrmOptions.hsLimitSource)) return res.status(400).json({ error: 'vwrmOptions.hsLimitSource harus ROL, HSMAX atau MIN' });
  const exceedActions = b.vwrmOptions?.exceedActions;
  if (exceedActions != null && !require('../services/layered/tom/exceedResponses').isValidList(exceedActions)) return res.status(400).json({ error: 'vwrmOptions.exceedActions harus berisi minimal satu dari REROUTE, WAIT, SHELTER, MANEUVER' });
  if (exceedActions == null && b.vwrmOptions?.exceedAction && !['AUTO', 'REROUTE', 'SHELTER', 'WAIT', 'MANEUVER'].includes(b.vwrmOptions.exceedAction)) return res.status(400).json({ error: 'vwrmOptions.exceedAction harus AUTO, REROUTE, SHELTER, WAIT atau MANEUVER' });
  if (b.vwrmOptions?.maneuverSpeedFactor != null && !(Number(b.vwrmOptions.maneuverSpeedFactor) >= 0.2 && Number(b.vwrmOptions.maneuverSpeedFactor) <= 0.9)) return res.status(400).json({ error: 'vwrmOptions.maneuverSpeedFactor harus 0,2–0,9' });
  if (b.layer2MaxCandidates != null && b.layer2MaxCandidates !== 'ALL' && !(Number(b.layer2MaxCandidates) >= 1)) return res.status(400).json({ error: "layer2MaxCandidates harus 'ALL' atau angka ≥ 1" });
  if (b.vwrmOptions?.vesselLimits && !['AUTO', 'RULES'].includes(b.vwrmOptions.vesselLimits)) return res.status(400).json({ error: 'vwrmOptions.vesselLimits harus AUTO (batas per kapal bila ada) atau RULES (aturan saja)' });
  if (b.layer2WeatherSource && !['AUTO', 'CLIMATOLOGY'].includes(b.layer2WeatherSource)) return res.status(400).json({ error: 'layer2WeatherSource harus AUTO atau CLIMATOLOGY' });
  if (b.layer2AnalogYear != null && b.layer2AnalogYear !== '' && !(Number.isInteger(Number(b.layer2AnalogYear)) && Number(b.layer2AnalogYear) >= 1990 && Number(b.layer2AnalogYear) <= 2100)) {
    return res.status(400).json({ error: 'layer2AnalogYear harus tahun 1990–2100' });
  }
  if (b.layer2HubBufferParcels != null && b.layer2HubBufferParcels !== '' && !(Number(b.layer2HubBufferParcels) >= 0 && Number(b.layer2HubBufferParcels) <= 3)) return res.status(400).json({ error: 'layer2HubBufferParcels harus 0–3 kargo feeder' });
  if (b.layer2BlackoutPriceUsdMmbtu != null) {
    const given = Object.entries(b.layer2BlackoutPriceUsdMmbtu).filter(([, x]) => x !== '' && x != null);
    const price = require('../services/layered/tom/layer2Cost').blackoutPriceOf(b.layer2BlackoutPriceUsdMmbtu);
    if (given.some(([, x]) => !(Number(x) > 0)) || !(price.low <= price.moderate && price.moderate <= price.high)) return res.status(400).json({ error: 'Harga proksi blackout harus angka > 0 USD/MMBtu dan berurutan: rendah ≤ moderat ≤ tinggi' });
  }
  if (b.layer2WeatherScenario && !['nominal', 'stress', 'both'].includes(b.layer2WeatherScenario)) {
    return res.status(400).json({ error: 'layer2WeatherScenario harus nominal, stress atau both' });
  }

  // Core required structure (heating_value opsional: kosong = auto GIIGNL per terminal)
  const requiredParams = [
    'harga_bbm','harga_lng','scf_lng','scf_mgo','loading_hour','maintenance_days',
    'unpumpable_pct','bog_pct','filling_pct','gross_storage_pct',
    'analysis_year','inflation_rate','Penyaluran',
  ];

  // NEW: dukung terminal string atau array
  let terminals = [];
  if (Array.isArray(b.terminal)) {
    terminals = b.terminal
      .filter((n) => typeof n === 'string')
      .map((n) => n.trim())
      .filter(Boolean);
  } else if (typeof b.terminal === 'string') {
    const t = b.terminal.trim();
    if (t) terminals = [t];
  }

  if (!terminals.length || !Array.isArray(b.locations) || b.locations.length < 1) {
    console.warn('[Validation Error] terminal atau locations[] kosong / tidak valid');
    return res.status(400).json({ error: 'terminal (string atau array) dan locations[] wajib diisi' });
  }

  if (!b.params || requiredParams.some((p) => typeof b.params[p] !== 'number' || !Number.isFinite(b.params[p]))) {
    const missing = requiredParams.filter(p => !b.params || typeof b.params[p] !== 'number' || !Number.isFinite(b.params[p]));
    console.warn('[Validation Error] params tidak lengkap. Missing / non-numeric:', missing);
    return res.status(400).json({ error: 'params is incomplete', missing });
  }

  // Validasi optional override heating_value bila dikirim eksplisit oleh user
  const rawHv = b.params?.heating_value ?? b.heating_value;
  let normHeatingValue = null;
  if (rawHv !== undefined && rawHv !== null && rawHv !== '') {
    const parsedHv = Number(rawHv);
    if (!Number.isFinite(parsedHv) || parsedHv <= 0) {
      return res.status(400).json({ error: `heating_value harus berupa angka > 0 (diterima: ${rawHv})` });
    }
    normHeatingValue = parsedHv;
    b.params.heating_value = parsedHv;
  } else if (b.params) {
    delete b.params.heating_value;
  }

  if (!b.demand || typeof b.demand !== 'object' || Array.isArray(b.demand)) {
    console.warn('[Validation Error] demand object wajib diisi');
    return res.status(400).json({ error: 'demand object is required' });
  }

  const primaryTerminal = terminals[0];

  // normalize locations (unique, dan TIDAK boleh mengandung salah satu terminal)
  const rawLocations = Array.isArray(b.locations) ? b.locations : [];
  const termSet = new Set(terminals);
  const normLocations = [...new Set(rawLocations)].filter(
    (name) => !!name && !termSet.has(name)
  );
  if (normLocations.length < 1) {
    return res.status(400).json({ error: 'locations[] must contain at least one destination different from terminal(s)' });
  }

  // D04: Fail-fast validation — setiap lokasi destinasi aktif wajib memiliki demand angka finite > 0
  const invalidDemands = [];
  const normDemand = {};
  for (const loc of normLocations) {
    const rawVal = b.demand[loc];
    const numVal = typeof rawVal === 'number'
      ? rawVal
      : (typeof rawVal === 'string' && rawVal.trim() !== '' ? Number(rawVal) : NaN);
    if (!Number.isFinite(numVal) || numVal <= 0) {
      invalidDemands.push({ location: loc, value: rawVal === undefined ? null : rawVal });
    } else {
      b.demand[loc] = numVal;
      normDemand[loc] = numVal;
    }
  }
  if (invalidDemands.length > 0) {
    console.warn('[Validation Error D04] demand lokasi aktif tidak valid (<= 0 / NaN / kosong):', invalidDemands);
    return res.status(400).json({
      error: `Setiap lokasi aktif wajib memiliki demand angka > 0 (D04): ${invalidDemands.map(d => `${d.location}=${d.value}`).join(', ')}`,
      code: 'INVALID_DEMAND_D04',
      invalidDemands,
    });
  }

  // normalize method (milk-run | hub-spoke | point-to-point)
  const rawMethod = typeof b.method === 'string' ? b.method.toLowerCase() : 'milk-run';
  if (rawMethod !== 'milk-run' && rawMethod !== 'hub-spoke' && rawMethod !== 'point-to-point') {
    return res.status(400).json({ error: 'method must be "milk-run", "hub-spoke", or "point-to-point"' });
  }

  // optional GEO map
  let geo = undefined;
  if (b.geo && typeof b.geo === 'object') {
    geo = {};
    for (const [name, val] of Object.entries(b.geo)) {
      if (
        val &&
        typeof val.latitude === 'number' &&
        typeof val.longitude === 'number'
      ) {
        geo[name] = {
          latitude: val.latitude,
          longitude: val.longitude,
        };
      }
    }
    if (Object.keys(geo).length === 0) geo = undefined;
  }

  // NORMALISASI numVessels (jumlah kapal):
  // 0 = Otomatis (AI Smart Screening untuk Milk-Run / Hub-Spoke / P2P), 1 = 1 kapal tunggal shuttle, 2 = 2 kapal, dst.
  let numVessels = 1;
  const rawNumVessels = Number(b.numVessels);
  if (!isNaN(rawNumVessels) && Number.isInteger(rawNumVessels)) {
    if (rawNumVessels === 0) {
      numVessels = 0; // 0 = Mode Otomatis (AI Cost Optimizer)
    } else if (rawNumVessels >= 1) {
      numVessels = rawNumVessels;
    }
  } else if (b.numVessels === 0 || b.numVessels === '0') {
    numVessels = 0;
  } else if (typeof b.twin === 'object' && b.twin) {
    // backward compat: jika ada twin object, artinya 2 kapal
    numVessels = 2;
  }

  // Jumlah kapal tidak boleh melebihi jumlah lokasi demand. Nilai berlebih (mis. sisa input 3 kapal setelah lokasi
  // dikurangi) dibatasi otomatis, bukan ditolak, supaya Layer 1-3 tetap berjalan.
  if (numVessels > normLocations.length) {
    console.warn(`[Validation] numVessels (${numVessels}) dibatasi ke jumlah lokasi (${normLocations.length}) untuk metode ${rawMethod}`);
    numVessels = normLocations.length;
  }

  // Algoritma pencarian urutan rute Milk-Run: 'permutation' (eksak, bawaan) atau 'alns' (Destroy & Repair, lebih ringan).
  const useAlnsRouting = Boolean(b.useAlnsRouting || b.routingAlgorithm === 'alns' || b.params?.useAlnsRouting || b.params?.routingAlgorithm === 'alns');
  const routingAlgorithm = useAlnsRouting ? 'alns' : 'permutation';

  // normalize vessels list (optional filter)
  let normVessels = undefined;
  if (Array.isArray(b.vessels) && b.vessels.length > 0) {
    normVessels = [...new Set(
      b.vessels
        .filter((n) => typeof n === 'string')
        .map((n) => n.trim())
        .filter(Boolean)
    )].sort();
  }

  // Strip runtime-computed / injected / top-level-duplicated keys from canonicalParams
  // so fresh Run and Load RunKey -> Run (and top-level vs params.* placement) produce identical SHA-256 runKey.
  const RUNTIME_EPHEMERAL_PARAM_KEYS = new Set([
    'coastalWeatherByLoc',
    'locWaveHeight',
    'locWindSpeed',
    'weather_enabled',
    'demandPeak',
    'vessel_availability',
    'method',
    'numVessels',
    'risk',
    'riskSelections',
    'riskSelectedCodes',
    'vesselConfig',
    'base_year',
    'geo',
    'vessels',
    'bulan',
    'weatherMode',
    'weatherEnabled',
    'siteWeatherEnabled',
    'timeHorizon',
    'demandTimeSeries',
    'maxJettyM',
    'useAlnsRouting',
    'routingAlgorithm',
    'bathyEngine',
    'lngProperties',
    'pipeDiameterOffshore',
    'pipeDiameterOnshore',
    'pipeDiameterByLoc',
    'trestleFunction',
    'pileType',
    'trestleByLoc',
    'bottomTypeInner',
    'bottomTypeOuter',
    'bottomTypeByLoc',
    'twin',
    'outerChannelHs',
    'harga_lng_unit',
    'hargaLngUnit',
    'heating_value',
    'maintenance_replacement_mode',
    'maintenanceReplacementMode',
    'spot_charter_multiplier',
    'spotCharterMultiplier',
    'initial_inventory_mode',
    'initialInventoryMode',
    'initial_tank_pct',
    'initialTankPct',
    'fuelEngineVersion',
    'searchSpacePolicy',
    // Layer 2 operability (TOM/VWRM/inventori) — tidak mengubah hasil engine Layer 1
    'serviceLevelTarget',
    'tomOptions',
    'layer2WeatherScenario',
    'tankCapacityM3ByLoc',
    'rcVariantByLoc',
    'pairCompatibility',
    'berthHeadingByLoc',
    'fetchKmByLoc',
    'vwrmOptions',
    'layer2WeatherSource',
    'layer2AnalogYear',
    'layer2HubBufferParcels',
    'layer2BlackoutPriceUsdMmbtu',
  ]);
  const canonicalParams = (b.params && typeof b.params === 'object' && !Array.isArray(b.params))
    ? Object.fromEntries(Object.entries(b.params).filter(([k]) => !RUNTIME_EPHEMERAL_PARAM_KEYS.has(k)))
    : b.params;

  // FAIL-01: Normalize demandPeak so explicit peak overrides (e.g. ORF/Regas sizing) enter RunKey hash consistently
  const rawTsArr = (Array.isArray(b.demandTimeSeries) && b.demandTimeSeries.length > 0)
    ? b.demandTimeSeries
    : (Array.isArray(b.params?.demandTimeSeries) && b.params.demandTimeSeries.length > 0 ? b.params.demandTimeSeries : null);
  const tsPeakByLoc = {};
  if (rawTsArr) {
    for (const row of rawTsArr) {
      const rLoc = row?.['Nama Lokasi Penerima'] || row?.location || row?.targetLoc;
      let dVal = Number(row?.['Demand (MMSCFD)'] ?? row?.demand ?? NaN);
      if (!Number.isFinite(dVal) || dVal <= 0) {
        const raw3h = Number(row?.['Demand (MMSC / 3-Jam)'] ?? row?.['Demand (MMSCF / 3-Jam)'] ?? NaN);
        if (Number.isFinite(raw3h) && raw3h > 0) dVal = raw3h * 8;
      }
      if (rLoc && Number.isFinite(dVal) && dVal > 0) {
        if (!tsPeakByLoc[rLoc] || dVal > tsPeakByLoc[rLoc]) tsPeakByLoc[rLoc] = dVal;
      }
    }
  }
  const normDemandPeak = {};
  for (const loc of [...normLocations].sort()) {
    const paramPeak = Number(b.params?.demandPeak?.[loc]);
    const bodyPeak = Number(b.demandPeak?.[loc]);
    const tsPeak = Number(tsPeakByLoc[loc]);
    const baseDemand = Number(normDemand[loc]);
    let chosenPeak = baseDemand;
    if (Number.isFinite(tsPeak) && tsPeak > 0) chosenPeak = Math.max(chosenPeak, tsPeak);
    if (Number.isFinite(bodyPeak) && bodyPeak > 0) chosenPeak = bodyPeak;
    if (Number.isFinite(paramPeak) && paramPeak > 0) chosenPeak = paramPeak;
    normDemandPeak[loc] = Number(chosenPeak.toFixed(6));
  }

  // A03: Normalize initial tank inventory mode ('startup' 0% vs 'steady_state' user % default 50%)
  const initInvCfg = normalizeInitialInventoryConfig({
    params: b.params || {},
    initialInventoryMode: b.initialInventoryMode,
    initial_inventory_mode: b.initial_inventory_mode,
    initialTankPct: b.initialTankPct,
    initial_tank_pct: b.initial_tank_pct,
    fillingPct: b.params?.filling_pct,
    unpumpablePct: b.params?.unpumpable_pct,
  });

  const vcSrc = b.vesselConfig || b.params?.vesselConfig || b.twin;
  const rawBulan = b.bulan ?? b.params?.bulan;
  const rawWeatherMode = b.weatherMode || b.params?.weatherMode;
  const rawMaxJetty = b.maxJettyM ?? b.params?.maxJettyM;
  const rawBathy = b.bathyEngine || b.params?.bathyEngine;
  const normBathyEngine = (rawBathy === 'batnas' ? 'batnas' : 'gebco');
  const normSiteWeatherEnabled = b.siteWeatherEnabled !== undefined
    ? Boolean(b.siteWeatherEnabled)
    : (b.params?.siteWeatherEnabled !== undefined ? Boolean(b.params.siteWeatherEnabled) : true);
  const rawOuterHs = b.outerChannelHs ?? b.params?.outerChannelHs;
  const parsedOuterHs = (rawOuterHs !== undefined && rawOuterHs !== null && rawOuterHs !== '') ? Number(rawOuterHs) : NaN;
  const normOuterChannelHs = normSiteWeatherEnabled
    ? null
    : (Number.isFinite(parsedOuterHs) ? Math.max(0, Math.min(15, parsedOuterHs)) : 1.5);
  const rawLngUnit = String(
    b.harga_lng_unit ?? b.hargaLngUnit ?? b.params?.harga_lng_unit ?? b.params?.hargaLngUnit ?? 'USD_PER_TON'
  ).trim().toUpperCase();
  const normHargaLngUnit = rawLngUnit === 'USD_PER_MMBTU' ? 'USD_PER_MMBTU' : 'USD_PER_TON';
  const rawReliefMode = String(
    b.maintenance_replacement_mode ?? b.maintenanceReplacementMode ?? b.params?.maintenance_replacement_mode ?? b.params?.maintenanceReplacementMode ?? 'deficit'
  ).trim().toLowerCase();
  const normReliefMode = (rawReliefMode === 'relief_vessel' || rawReliefMode === 'relief' || rawReliefMode === 'replace')
    ? 'relief_vessel'
    : 'deficit';
  const rawSpotMult = b.spot_charter_multiplier ?? b.spotCharterMultiplier ?? b.params?.spot_charter_multiplier ?? b.params?.spotCharterMultiplier;
  const parsedSpotMult = (rawSpotMult !== undefined && rawSpotMult !== null && rawSpotMult !== '') ? Number(rawSpotMult) : NaN;
  const normSpotMult = (Number.isFinite(parsedSpotMult) && parsedSpotMult >= 0)
    ? Number(Math.min(10, parsedSpotMult).toFixed(4))
    : 2;
  const normVesselConfig = {
    enforceSameVessel: vcSrc ? (vcSrc.enforceSameVessel !== false) : true,
    vesselNames: vcSrc && Array.isArray(vcSrc.vesselNames)
      ? [...new Set(vcSrc.vesselNames.filter((n) => typeof n === 'string').map((n) => n.trim()).filter(Boolean))].sort()
      : undefined,
    shareTerminalORU: vcSrc ? (vcSrc.shareTerminalORU !== false) : true,
  };

  // canonical body for hashing (Q02 / Q03: include engineVersion, dbChecksum, outerChannelHs, harga_lng_unit)
  // Jumlah rancangan yang disimpan engine: hanya dipakai dan masuk hash bila diminta lebih dari 20, sehingga runKey biasa tidak berubah.
  const wideLimit = Math.floor(Number(b.resultLimit));
  if (wideLimit > 20) b.resultLimit = Math.min(200, wideLimit); else delete b.resultLimit;

  const canonical = stableStringify({
    engineVersion: SUPPLYCHAIN_LAYER1_ENGINE_VERSION,
    dbChecksum: MASTER_DB_CHECKSUM,
    terminals: [...terminals].sort(),
    terminal_primary: primaryTerminal,
    locations: [...normLocations].sort(),
    params: canonicalParams,
    demand: Object.keys(normDemand).sort().reduce((acc, k) => { acc[k] = normDemand[k]; return acc; }, {}),
    demandPeak: normDemandPeak,
    base_year: b.base_year ?? b.params?.base_year ?? 2022,
    method: rawMethod,
    numVessels,
    engineRevision: LOCAL_ENGINE_REVISION,
    routingAlgorithm,
    ...(singleFuelUsdPerTon != null ? { layer2FuelUsdPerTon: singleFuelUsdPerTon } : {}),
    vesselConfig: normVesselConfig,
    risk: b.risk || b.params?.risk || undefined,
    geo,
    vessels: normVessels,
    bulan: (typeof rawBulan === 'number' && rawBulan >= 1 && rawBulan <= 12) ? rawBulan : null,
    weatherMode: (rawWeatherMode === 'mean' ? 'mean' : 'max'),
    weatherEnabled: Boolean(b.weatherEnabled ?? b.params?.weatherEnabled ?? b.params?.weather_enabled),
    // Jendela prakiraan 3-jam (hitung ulang cuaca Layer 2); hanya masuk hash bila ada sehingga runKey Layer 1 tidak berubah.
    ...(typeof b.weatherTimestamp === 'string' ? { weatherTimestamp: b.weatherTimestamp } : {}),
    ...(b.resultLimit ? { resultLimit: b.resultLimit } : {}),
    siteWeatherEnabled: normSiteWeatherEnabled,
    outerChannelHs: normOuterChannelHs,
    harga_lng_unit: normHargaLngUnit,
    heating_value: normHeatingValue,
    ...(initInvCfg.mode === 'steady_state' ? {
      initialInventoryMode: 'steady_state',
      initialTankPct: initInvCfg.initialPct,
    } : {}),
    ...(normReliefMode === 'relief_vessel' ? {
      maintenanceReplacementMode: 'relief_vessel',
      spotCharterMultiplier: normSpotMult,
    } : {}),
    timeHorizon: b.timeHorizon || b.params?.timeHorizon || undefined,
    demandTimeSeries: (Array.isArray(b.demandTimeSeries) && b.demandTimeSeries.length > 0) ? b.demandTimeSeries : ((Array.isArray(b.params?.demandTimeSeries) && b.params.demandTimeSeries.length > 0) ? b.params.demandTimeSeries : undefined),
    maxJettyM: (typeof rawMaxJetty === 'number' ? rawMaxJetty : 0),
    // bathyEngine: pilih sumber data batimetri (hanya salah satu, bukan kombinasi)
    bathyEngine: normBathyEngine,
    lngProperties: b.lngProperties || b.params?.lngProperties || undefined,
    pipeDiameterOffshore: b.pipeDiameterOffshore ?? b.params?.pipeDiameterOffshore,
    pipeDiameterOnshore: b.pipeDiameterOnshore ?? b.params?.pipeDiameterOnshore,
    pipeDiameterByLoc: b.pipeDiameterByLoc ?? b.params?.pipeDiameterByLoc,
    trestleFunction: b.trestleFunction || b.params?.trestleFunction || 'auto',
    pileType: b.pileType || b.params?.pileType || 'auto',
    trestleByLoc: b.trestleByLoc ?? b.params?.trestleByLoc,
    bottomTypeInner: b.bottomTypeInner || b.params?.bottomTypeInner || 'mud',
    bottomTypeOuter: b.bottomTypeOuter || b.params?.bottomTypeOuter || 'mud',
    bottomTypeByLoc: b.bottomTypeByLoc || b.params?.bottomTypeByLoc || undefined,
  });
  req.runKey = crypto.createHash('sha256').update(canonical).digest('hex');

  // attach normalized fields
  req.body.method = rawMethod;
  req.body.useAlnsRouting = useAlnsRouting;
  req.body.routingAlgorithm = routingAlgorithm;
  if (singleFuelUsdPerTon != null) req.body.layer2FuelUsdPerTon = singleFuelUsdPerTon;
  req.body.terminals = terminals;
  req.body.terminal = primaryTerminal;
  req.body.locations = normLocations;
  req.body.numVessels = numVessels;
  req.body.vessels = normVessels; // attach normalized vessels
  req.body.bathyEngine = normBathyEngine;
  req.body.siteWeatherEnabled = normSiteWeatherEnabled;
  if (!normSiteWeatherEnabled) {
    req.body.outerChannelHs = normOuterChannelHs;
    req.body.params.outerChannelHs = normOuterChannelHs;
  } else {
    delete req.body.outerChannelHs;
    if (req.body.params) delete req.body.params.outerChannelHs;
  }
  req.body.harga_lng_unit = normHargaLngUnit;
  req.body.params.harga_lng_unit = normHargaLngUnit;
  req.body.demandPeak = normDemandPeak;
  req.body.params.demandPeak = normDemandPeak;
  req.body.initial_inventory_mode = initInvCfg.mode;
  req.body.initial_tank_pct = initInvCfg.initialPct;
  req.body.params.initial_inventory_mode = initInvCfg.mode;
  req.body.params.initial_tank_pct = initInvCfg.initialPct;
  req.body.params.fuelEngineVersion = SUPPLYCHAIN_FUEL_ENGINE_VERSION;
  req.body.params.searchSpacePolicy = SUPPLYCHAIN_SEARCH_SPACE_POLICY;
  req.body.params.maintenance_replacement_mode = normReliefMode;
  req.body.params.spot_charter_multiplier = normSpotMult;
  req.body.trestleFunction = b.trestleFunction || b.params?.trestleFunction || 'auto';
  req.body.pileType = b.pileType || b.params?.pileType || 'auto';
  req.body.trestleByLoc = b.trestleByLoc ?? b.params?.trestleByLoc;
  req.body.bottomTypeInner = b.bottomTypeInner || b.params?.bottomTypeInner || 'mud';
  req.body.bottomTypeOuter = b.bottomTypeOuter || b.params?.bottomTypeOuter || 'mud';
  req.body.bottomTypeByLoc = b.bottomTypeByLoc || b.params?.bottomTypeByLoc || undefined;

  // vesselConfig (pengganti twin)
  req.body.vesselConfig = {
    enforceSameVessel: normVesselConfig.enforceSameVessel,
    vesselNames: normVesselConfig.vesselNames,
    shareTerminalORU: normVesselConfig.shareTerminalORU,
  };

  next();
}

module.exports = {
  validateSupplyChainInput,
  SUPPLYCHAIN_LAYER1_ENGINE_VERSION,
  SUPPLYCHAIN_FUEL_ENGINE_VERSION,
  SUPPLYCHAIN_SEARCH_SPACE_POLICY,
  MASTER_DB_CHECKSUM,
  computeMasterDbChecksum,
};
