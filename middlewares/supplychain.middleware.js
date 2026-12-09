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

  // Validasi batas jumlah kapal: numVessels tidak boleh lebih dari jumlah lokasi demand
  if (numVessels > normLocations.length) {
    if (rawMethod === 'point-to-point') {
      // Pada point-to-point, batasi otomatis ke jumlah lokasi maksimum
      numVessels = normLocations.length;
    } else {
      return res.status(400).json({ 
        error: `numVessels (${numVessels}) tidak boleh lebih besar dari jumlah lokasi (${normLocations.length})` 
      });
    }
  }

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

  // normalize routingAlgorithm ('permutation' default | 'alns' Destroy & Repair)
  const useAlnsRouting = Boolean(b.useAlnsRouting || b.routingAlgorithm === 'alns' || b.params?.useAlnsRouting || b.params?.routingAlgorithm === 'alns');
  const routingAlgorithm = useAlnsRouting ? 'alns' : 'permutation';

  // canonical body for hashing
  const canonical = stableStringify({
    terminals: [...terminals].sort(),
    terminal_primary: primaryTerminal,
    locations: [...normLocations].sort(),
    params: b.params,
    demand: Object.keys(b.demand).sort().reduce((acc, k) => { acc[k] = b.demand[k]; return acc; }, {}),
    base_year: b.base_year ?? 2022,
    method: rawMethod,
    numVessels,
    routingAlgorithm,
    engineRevision: 'l1-perm-lookahead3p8-v4',
    vesselConfig: b.vesselConfig ? {
      enforceSameVessel: !!b.vesselConfig.enforceSameVessel,
      vesselNames: Array.isArray(b.vesselConfig.vesselNames)
        ? [...new Set(b.vesselConfig.vesselNames.filter((n) => typeof n === 'string').map((n) => n.trim()).filter(Boolean))].sort()
        : undefined,
      shareTerminalORU: !!b.vesselConfig.shareTerminalORU,
    } : undefined,
    risk: b.risk || undefined,
    geo,
    vessels: normVessels,
    bulan: (typeof b.bulan === 'number' && b.bulan >= 1 && b.bulan <= 12) ? b.bulan : null,
    weatherMode: (b.weatherMode === 'mean' ? 'mean' : 'max'),
    weatherEnabled: Boolean(b.weatherEnabled ?? b.params?.weatherEnabled ?? b.params?.weather_enabled),
    // 3-hour forecast window (Layer 2 weather re-run); only hashed when present so Layer 1 run keys are unchanged.
    ...(typeof b.weatherTimestamp === 'string' ? { weatherTimestamp: b.weatherTimestamp } : {}),
    siteWeatherEnabled: b.siteWeatherEnabled !== undefined ? Boolean(b.siteWeatherEnabled) : (b.params?.siteWeatherEnabled !== undefined ? Boolean(b.params.siteWeatherEnabled) : true),
    timeHorizon: b.timeHorizon || b.params?.timeHorizon || undefined,
    demandTimeSeries: (Array.isArray(b.demandTimeSeries) && b.demandTimeSeries.length > 0) ? b.demandTimeSeries : ((Array.isArray(b.params?.demandTimeSeries) && b.params.demandTimeSeries.length > 0) ? b.params.demandTimeSeries : undefined),
    maxJettyM: (typeof b.maxJettyM === 'number' ? b.maxJettyM : 0),
    // bathyEngine: pilih sumber data batimetri (hanya salah satu, bukan kombinasi)
    bathyEngine: (b.bathyEngine === 'batnas' ? 'batnas' : 'gebco'),
    lngProperties: b.lngProperties || undefined,
    pipeDiameterOffshore: b.pipeDiameterOffshore,
    pipeDiameterOnshore: b.pipeDiameterOnshore,
    pipeDiameterByLoc: b.pipeDiameterByLoc,
    trestleFunction: b.trestleFunction || b.params?.trestleFunction || 'auto',
    pileType: b.pileType || b.params?.pileType || 'auto',
    trestleByLoc: b.trestleByLoc,
    bottomTypeInner: b.bottomTypeInner || 'mud',
    bottomTypeOuter: b.bottomTypeOuter || 'mud',
    bottomTypeByLoc: b.bottomTypeByLoc || undefined,
  });
  req.runKey = crypto.createHash('sha256').update(canonical).digest('hex');

  // attach normalized fields
  req.body.method = rawMethod;
  req.body.useAlnsRouting = useAlnsRouting;
  req.body.routingAlgorithm = routingAlgorithm;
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
