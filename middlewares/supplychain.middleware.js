const crypto = require('crypto');

function stableStringify(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map((v) => stableStringify(v)).join(',')}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `"${k}":${stableStringify(obj[k])}`).join(',')}}`;
}

function validateSupplyChainInput(req, res, next) {
  const b = req.body || {};

  // Default values for automated/engineering params if omitted
  const defaultParams = {
    loading_hour: 12,
    scf_lng: 0.13,
    scf_mgo: 0.18,
    unpumpable_pct: 0.05,
    bog_pct: 0.0015,
    filling_pct: 0.98,
    gross_storage_pct: 1.1,
    analysis_year: 2028,
    inflation_rate: 0.025,
    heating_value: 1050,
    vessel_availability: 0.9726,
    allow_forced_lng: true,
  };

  if (b.params && typeof b.params === 'object') {
    b.params = { ...defaultParams, ...b.params };
  }

  // Harga referensi tunggal BBM (USD/ton), semua layer: satu harga untuk LNG, MDO, BOG dan bunker.
  // Kosong = harga Code Layer 1 (MDO 543 / LNG 350) untuk engine dan harga database untuk sub-engine.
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
    }
  }

  // Core required structure
  const requiredParams = [
    'harga_bbm','harga_lng','scf_lng','scf_mgo','loading_hour','maintenance_days',
    'unpumpable_pct','bog_pct','filling_pct','gross_storage_pct',
    'analysis_year','inflation_rate','Penyaluran','heating_value',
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

  if (!b.params || requiredParams.some((p) => typeof b.params[p] !== 'number')) {
    const missing = requiredParams.filter(p => !b.params || typeof b.params[p] !== 'number');
    console.warn('[Validation Error] params tidak lengkap. Missing / non-numeric:', missing);
    return res.status(400).json({ error: 'params is incomplete', missing });
  }
  if (!b.demand || typeof b.demand !== 'object') {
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
  ]);
  const canonicalParams = (b.params && typeof b.params === 'object' && !Array.isArray(b.params))
    ? Object.fromEntries(Object.entries(b.params).filter(([k]) => !RUNTIME_EPHEMERAL_PARAM_KEYS.has(k)))
    : b.params;

  const vcSrc = b.vesselConfig || b.params?.vesselConfig;
  const rawBulan = b.bulan ?? b.params?.bulan;
  const rawWeatherMode = b.weatherMode || b.params?.weatherMode;
  const rawMaxJetty = b.maxJettyM ?? b.params?.maxJettyM;
  const rawBathy = b.bathyEngine || b.params?.bathyEngine;

  // canonical body for hashing
  const canonical = stableStringify({
    terminals: [...terminals].sort(),
    terminal_primary: primaryTerminal,
    locations: [...normLocations].sort(),
    params: canonicalParams,
    demand: Object.keys(b.demand).sort().reduce((acc, k) => { acc[k] = b.demand[k]; return acc; }, {}),
    base_year: b.base_year ?? b.params?.base_year ?? 2022,
    method: rawMethod,
    numVessels,
    // Naikkan revisi ini setiap perilaku engine Layer 1 berubah agar hasil lama di SupplyChainRun tidak dipakai ulang.
    engineRevision: 'l1-ref-v1',
    routingAlgorithm,
    ...(singleFuelUsdPerTon != null ? { layer2FuelUsdPerTon: singleFuelUsdPerTon } : {}),
    vesselConfig: vcSrc ? {
      enforceSameVessel: !!vcSrc.enforceSameVessel,
      vesselNames: Array.isArray(vcSrc.vesselNames)
        ? [...new Set(vcSrc.vesselNames.filter((n) => typeof n === 'string').map((n) => n.trim()).filter(Boolean))].sort()
        : undefined,
      shareTerminalORU: !!vcSrc.shareTerminalORU,
    } : undefined,
    risk: b.risk || b.params?.risk || undefined,
    geo,
    vessels: normVessels,
    bulan: (typeof rawBulan === 'number' && rawBulan >= 1 && rawBulan <= 12) ? rawBulan : null,
    weatherMode: (rawWeatherMode === 'mean' ? 'mean' : 'max'),
    weatherEnabled: Boolean(b.weatherEnabled ?? b.params?.weatherEnabled ?? b.params?.weather_enabled),
    // Jendela prakiraan 3-jam (hitung ulang cuaca Layer 2); hanya masuk hash bila ada sehingga runKey Layer 1 tidak berubah.
    ...(typeof b.weatherTimestamp === 'string' ? { weatherTimestamp: b.weatherTimestamp } : {}),
    siteWeatherEnabled: b.siteWeatherEnabled !== undefined ? Boolean(b.siteWeatherEnabled) : (b.params?.siteWeatherEnabled !== undefined ? Boolean(b.params.siteWeatherEnabled) : true),
    timeHorizon: b.timeHorizon || b.params?.timeHorizon || undefined,
    demandTimeSeries: (Array.isArray(b.demandTimeSeries) && b.demandTimeSeries.length > 0) ? b.demandTimeSeries : ((Array.isArray(b.params?.demandTimeSeries) && b.params.demandTimeSeries.length > 0) ? b.params.demandTimeSeries : undefined),
    maxJettyM: (typeof rawMaxJetty === 'number' ? rawMaxJetty : 0),
    // bathyEngine: pilih sumber data batimetri (hanya salah satu, bukan kombinasi)
    bathyEngine: (rawBathy === 'batnas' ? 'batnas' : 'gebco'),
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
  req.body.bathyEngine = (b.bathyEngine === 'batnas' ? 'batnas' : 'gebco');
  req.body.trestleFunction = b.trestleFunction || b.params?.trestleFunction || 'auto';
  req.body.pileType = b.pileType || b.params?.pileType || 'auto';
  req.body.trestleByLoc = b.trestleByLoc;
  req.body.bottomTypeInner = b.bottomTypeInner || 'mud';
  req.body.bottomTypeOuter = b.bottomTypeOuter || 'mud';
  req.body.bottomTypeByLoc = b.bottomTypeByLoc || undefined;

  // vesselConfig (pengganti twin)
  if (b.vesselConfig) {
    req.body.vesselConfig = {
      enforceSameVessel: !!b.vesselConfig.enforceSameVessel,
      vesselNames: Array.isArray(b.vesselConfig.vesselNames) ? b.vesselConfig.vesselNames : undefined,
      shareTerminalORU: !!b.vesselConfig.shareTerminalORU,
    };
  } else if (b.twin) {
    // backward compat
    req.body.vesselConfig = {
      enforceSameVessel: !!b.twin.enforceSameVessel,
      vesselNames: Array.isArray(b.twin.vesselNames) ? b.twin.vesselNames : undefined,
      shareTerminalORU: !!b.twin.shareTerminalORU,
    };
  }

  next();
}

module.exports = { validateSupplyChainInput };
