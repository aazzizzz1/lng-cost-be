const prisma = require('../config/db');
const {
  runSupplyChainModel,
  runTwoVesselProbabilityModel,
  buildRiskDB,
  buildRiskSelectionSummary,
  runSupplyChainModelRisk,
  runTwoVesselProbabilityModelRisk,
  runHubSpokeSingleModel,
  runHubSpokeSingleModelRisk,
  runHubSpokeTwoVesselModel,
  runHubSpokeTwoVesselModelRisk,
  // NEW: N-vessel engines
  runNVesselProbabilityModel,
  runNVesselProbabilityModelRisk,
  runHubSpokeNVesselModel,
  runHubSpokeNVesselModelRisk,
  // NEW: helpers
  runSensitivityAnalysis,
  hitungBiayaPelabuhan,
} = require('../services/supplychainEngine');
const { getAllZones, loadWeatherWindow: getWeatherWindow } = require('../services/weatherService');
const {
  getDynamicOruCapex,
  computeWeatherLegReport,
  makeRouteKey,
} = require('../services/spatialRouteService');

async function run(req, res) {
  try {
    const runKey = req.runKey;
    const { terminal, locations, params, demand } = req.body;
    // check cache
    const cached = await prisma.supplyChainRun.findUnique({ where: { runKey } });
    if (cached) {
      await prisma.supplyChainRun.update({
        where: { runKey },
        data: { reuseCount: cached.reuseCount + 1 },
      });
      return res.json({ runKey, cached: true, results: cached.results, topResult: cached.topResult });
    }

    // load datasets
    const vessels = await prisma.vessel.findMany();
    const routes = await prisma.distanceRoute.findMany();
    const oru = await prisma.oruCapex.findMany();

    // Spatial distances: convert request array to Map for engine lookup
    // Format in body: [{ origin, destination, nauticalMiles }]
    let sdMap = null;
    if (Array.isArray(req.body.spatialDistances) && req.body.spatialDistances.length) {
      sdMap = new Map();
      for (const { origin, destination, nauticalMiles } of req.body.spatialDistances) {
        if (origin && destination && typeof nauticalMiles === 'number') {
          sdMap.set(`${origin}|${destination}`, nauticalMiles);
          sdMap.set(`${destination}|${origin}`, nauticalMiles);
        }
      }
    }

    // compute
    const baseYear = req.body.base_year ?? 2022;
    const inflationFactor = Math.pow(1 + params.inflation_rate, params.analysis_year - baseYear);
    const results = await runSupplyChainModel({
      vessels,
      routes,
      oru,
      terminal,
      selectedLocations: locations,
      demandBBTUD: demand,
      params,
      inflationFactor,
      geoMap: req.body.geoMap || null,
      spatialDistances: sdMap,
    });

    const sorted = [...results].sort((a, b) => a['Total Cost USD/MMBTU'] - b['Total Cost USD/MMBTU']);
    const topResult = sorted[0] || null;

    await prisma.supplyChainRun.upsert({
      where: { runKey },
      update: { terminal, locations, params, demand, results, topResult },
      create: { runKey, terminal, locations, params, demand, results, topResult },
    });

    return res.json({ runKey, cached: false, results, topResult });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Engine error', detail: e.message });
  }
}

async function getByKey(req, res) {
  try {
    const runKey = req.params.runKey;
    const cached = await prisma.supplyChainRun.findUnique({ where: { runKey } });
    if (!cached) return res.status(404).json({ error: 'Not found' });
    return res.json({ runKey, cached: true, results: cached.results, topResult: cached.topResult });
  } catch (e) {
    return res.status(500).json({ error: 'Fetch error', detail: e.message });
  }
}

// NEW: twin vessels probability run
async function runTwin(req, res) {
  try {
    const runKey = req.runKey;
    const { terminal, locations, params, demand, twin } = req.body;

    // check cache
    const cached = await prisma.supplyChainRun.findUnique({ where: { runKey } });
    if (cached) {
      await prisma.supplyChainRun.update({
        where: { runKey },
        data: { reuseCount: cached.reuseCount + 1 },
      });
      return res.json({ runKey, cached: true, twin: true, results: cached.results, topResult: cached.topResult });
    }

    // load datasets
    const [vessels, routes, oru] = await Promise.all([
      prisma.vessel.findMany(),
      prisma.distanceRoute.findMany(),
      prisma.oruCapex.findMany(),
    ]);

    const baseYear = req.body.base_year ?? 2022;
    const inflationFactor = Math.pow(1 + params.inflation_rate, params.analysis_year - baseYear);

    const twinCfg = {
      ratios: (twin && Array.isArray(twin.ratios)) ? twin.ratios : ['50:50','60:40','70:30','80:20','90:10'],
      enforceSameVessel: twin ? !!twin.enforceSameVessel : true,
      vesselNames: twin && Array.isArray(twin.vesselNames) ? twin.vesselNames : undefined,
      shareTerminalORU: twin ? !!twin.shareTerminalORU : true,
    };

    const { kapal_1, kapal_2, total } = await runTwoVesselProbabilityModel({
      vessels, routes, oru, terminal,
      selectedLocations: locations, demandBBTUD: demand,
      params, inflationFactor,
      ...twinCfg,
    });

    const topResult = total[0] || null;

    await prisma.supplyChainRun.upsert({
      where: { runKey },
      update: { terminal, locations, params, demand, results: { kapal_1, kapal_2, total }, topResult },
      create: { runKey, terminal, locations, params, demand, results: { kapal_1, kapal_2, total }, topResult },
    });

    return res.json({ runKey, cached: false, twin: true, results: { kapal_1, kapal_2, total }, topResult });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Engine twin error', detail: e.message });
  }
}

// NEW: normalisasi hasil menjadi tabel-tabel untuk response
function normalizeResultsForResponse({ method, numVessels, results }) {
  const addScenarioIndex = (rows) =>
    (Array.isArray(rows) ? rows : []).map((r, i) =>
      Object.prototype.hasOwnProperty.call(r, 'No. Skenario')
        ? r
        : { 'No. Skenario': i + 1, ...r }
    );

  if (results && Array.isArray(results.rankings)) {
    const tables = {
      ranking: addScenarioIndex(results.rankings),
    };

    if (method === 'hub-spoke' && results.mother) {
      tables.mother = addScenarioIndex(results.mother);
      for (let i = 1; i <= 10; i++) {
        const key = `feeder${i}`;
        if (Array.isArray(results[key])) tables[key] = addScenarioIndex(results[key]);
      }
      if (Array.isArray(results.system)) tables.system = addScenarioIndex(results.system);
      return { tables };
    }

    for (let i = 1; i <= numVessels; i++) {
      const key = `kapal_${i}`;
      if (Array.isArray(results[key])) tables[key] = addScenarioIndex(results[key]);
    }
    if (Array.isArray(results.total) || Array.isArray(results.system)) {
      tables.system = addScenarioIndex(results.total || results.system);
    }
    return { tables };
  }

  // === CASE: Hub & Spoke dengan N-kapal (Mother + N Feeders) ===
  if (method === 'hub-spoke' && results && results.mother) {
    const tables = {
      mother: addScenarioIndex(results.mother),
    };
    // Tambahkan feeder1, feeder2, ..., feederN
    for (let i = 1; i <= 10; i++) {
      const key = `feeder${i}`;
      if (results[key] && Array.isArray(results[key])) {
        tables[key] = addScenarioIndex(results[key]);
      }
    }
    if (results.system) {
      tables.system = addScenarioIndex(results.system);
    }
    return { tables };
  }

  // === CASE: Milk-Run N-kapal (kapal_1, kapal_2, ..., kapal_N + system) ===
  if (numVessels > 1 && results) {
    const tables = {};
    for (let i = 1; i <= numVessels; i++) {
      const key = `kapal_${i}`;
      if (results[key] && Array.isArray(results[key])) {
        tables[key] = addScenarioIndex(results[key]);
      }
    }
    if (results.total || results.system) {
      tables.system = addScenarioIndex(results.total || results.system);
    }
    return { tables };
  }

  // === CASE: Single-vessel (array of rows) ===
  const rows = Array.isArray(results) ? results : [];
  const indexed = addScenarioIndex(rows);

  if (method === 'hub-spoke') {
    return { tables: { hubSpoke: indexed } };
  }
  return { tables: { milkRun: indexed } };
}

/**
 * Unified Supply Chain Runner (API /api/supplychain/run)
 * ======================================================
 * Body (ringkasan):
 *
 * {
 *   // Terminal bisa 1 atau lebih dari 1
 *   "terminal": "Badak NGL Bontang" | ["Badak NGL Bontang","Terminal X"],   // string ATAU array
 *
 *   // Arsitektur perhitungan
 *   "method": "milk-run" | "hub-spoke",
 *
 *   // Daftar lokasi demand (plant)
 *   "locations": ["MPP Jeranjang (Lombok Peaker)", "PLTMG Alor", ...],
 *
 *   // Parameter teknis & ekonomi (disamakan dengan notebook / Colab)
 *   "params": {
 *     "harga_bbm": 543,
 *     "harga_lng": 350,
 *     "scf_lng": 0.13,
 *     "scf_mgo": 0.18,
 *     "loading_hour": 12,
 *     "maintenance_days": 10,
 *     "unpumpable_pct": 0.05,
 *     "bog_pct": 0.0015,
 *     "filling_pct": 0.98,
 *     "gross_storage_pct": 1.1,
 *     "analysis_year": 2024,
 *     "inflation_rate": 0.05,
 *     "Penyaluran": 20,
 *     "heating_value": 1050
 *     // NOTE: ukuran_tangki_500m3 dan harga_tangki_500m3 sudah dihapus dari input —
 *     //       nilai ini sekarang hardcoded (500 m3, USD 1,030,000) sesuai referensi Python
 *   },
 *
 *   // Demand gas (BBTUD) per lokasi
 *   "demand": { "MPP Jeranjang (Lombok Peaker)": 1.5, "PLTMG Alor": 2.0, ... },
 *
 *   // Tahun basis inflasi (sama dengan BASE_YEAR di Colab)
 *   "base_year": 2022,
 *
 *   // OPTIONAL: pilih kapal yang boleh dipakai engine (multi-select dari library Vessel)
 *   // Jika tidak diisi → semua kapal di master Vessel akan dipakai sebagai kandidat.
 *   "vessels": ["Shinju Maru","WSD59 3K","WSD59 5K"],
 *
 *   // OPTIONAL: konfigurasi multi-kapal (N ≥ 2) – konsepnya sama dengan "Twin Constraint" di Colab.
 *   //   - Backend yang mengerjakan semua kombinasi pembagian lokasi (generate_partitions),
 *   //     jadi TIDAK perlu dan TIDAK ada lagi input "ratio" dari frontend.
 *   //   - Untuk saat ini implementasi penuh di backend masih fokus ke:
 *   //       • Milk Run 1 kapal (NO-RISK / RISK)
 *   //       • Milk Run 2 kapal (N=2, NO-RISK / RISK) → pakai engine twin-*VesselProbabilityModel*
 *   //       • Hub & Spoke 2 kapal (Mother + 2 Feeder, RISK) → runHubSpokeTwoVesselModelRisk
 *   //
 *   // Field "twin" di sini dibaca sebagai opsi/constraint untuk kasus N > 1
 *   // (misalnya N=2 sekarang, nanti bisa diperluas untuk N-kapal) – bukan berarti
 *   // sistem cuma boleh 2 kapal saja.
 *   "twin": {
 *     // Jika true → semua kapal pemecah rute wajib tipe yang sama (twin_constraint di Colab).
 *     "enforceSameVessel": true,
 *
 *     // Jika diisi → backend hanya membentuk kombinasi nama kapal sesuai daftar ini
 *     // (misalnya ["Shinju Maru","WSD59 3K"]) dan mengabaikan kapal lain.
 *     "vesselNames": ["Kapal1","Kapal2"],
 *
 *     // Jika true → CAPEX ORU di terminal dibagi antara kapal-kapal pemecah rute
 *     // (untuk N=2 sekarang, artinya ORU terminal / 2).
 *     "shareTerminalORU": true
 *   },
 *
 *   // OPTIONAL: Risk (II.1–II.8, pilih kode R1..R32 – sama persis dengan wizard di Colab)
 *   // Frontend cukup menampilkan 8 section (II.1 s/d II.8) dengan penjelasan teks,
 *   // lalu user memilih beberapa kode risiko (R1..R32) per section.
 *   "risk": {
 *     "selections": {
 *       "II.1": ["R7"],              // contoh: risiko untuk pemuatan LNG
 *       "II.2": ["R1","R2"],         // aktivitas sandar & lepas sandar (loading)
 *       "II.3": ["R22"],             // pengiriman LNG
 *       "II.4": ["R7"],              // pembongkaran LNG
 *       "II.5": ["R7"],              // aktivitas sandar & lepas sandar (unloading)
 *       "II.6": ["R7"],              // penyimpanan LNG darat
 *       "II.7": ["R7"],              // regasifikasi
 *       "II.8": ["R7"]               // distribusi gas ke pelanggan
 *     }
 *   }
 * }
 *
 * Catatan penting:
 * - Backend sudah menghitung sendiri seluruh kombinasi pembagian lokasi ke beberapa kapal
 *   (menggunakan generatePartitions di sisi JS, mirip fungsi run_simulation di Colab),
 *   sehingga TIDAK ada lagi input "rasio" (% atau 50:50, 60:40, dst.) dari frontend.
 * - Jumlah kapal pemecah rute (N) dikontrol oleh engine berdasarkan konfigurasi yang
 *   disepakati (saat ini: 1 kapal & 2 kapal yang sudah siap pakai di backend JS).
 * - Field "twin.enforceSameVessel" bersifat generik untuk N-kapal (bukan hanya 2 kapal),
 *   sama seperti "Twin Constraint (y/n)" pada STEP 6 di Colab.
 */
async function runUnified(req, res) {
  try {
    const runKey = req.runKey;
    const { locations, params, demand, vesselConfig, risk } = req.body;
    const method = req.body.method || 'milk-run';
    const numVessels = req.body.numVessels || 1;
    const baseYear = req.body.base_year ?? 2022;
    const demandSchedule3h = req.body.demandSchedule3h || null;
    const rawGeo = req.body.geo || undefined;
    const primaryTerminal = req.body.terminal;
    const terminals = Array.isArray(req.body.terminals) && req.body.terminals.length
      ? req.body.terminals
      : (primaryTerminal ? [primaryTerminal] : []);

    if (!terminals.length) {
      return res.status(400).json({ error: 'terminal (string atau array) wajib diisi' });
    }

    if (demandSchedule3h) {
      const start = new Date(demandSchedule3h.start);
      const isAligned = !Number.isNaN(start.getTime())
        && start.getUTCMinutes() === 0
        && start.getUTCSeconds() === 0
        && start.getUTCHours() % 3 === 0;
      if (demandSchedule3h.cadenceHours !== 3 || !isAligned || !demandSchedule3h.values || typeof demandSchedule3h.values !== 'object') {
        return res.status(400).json({ error: 'demandSchedule3h harus memiliki start UTC pada batas 3 jam, cadenceHours=3, dan values.' });
      }
      for (const [location, values] of Object.entries(demandSchedule3h.values)) {
        if (!Array.isArray(locations) || !locations.includes(location) || typeof values !== 'object') {
          return res.status(400).json({ error: `Jadwal kapasitas tidak valid untuk lokasi ${location}.` });
        }
        if (Object.values(values).some((value) => !Number.isFinite(value) || value < 0)) {
          return res.status(400).json({ error: `Nilai jadwal kapasitas harus angka positif untuk lokasi ${location}.` });
        }
      }
    }

    // ======================
    // 1. Cek CACHE
    // ======================
    const cached = await prisma.supplyChainRun.findUnique({ where: { runKey } });
    if (cached) {
      await prisma.supplyChainRun.update({
        where: { runKey },
        data: { reuseCount: cached.reuseCount + 1 },
      });

      const cachedMethod = cached.params?.method || method || 'milk-run';
      const cachedNumVessels = cached.params?.numVessels || 1;
      const cachedResults = cached.results;

      const { tables } = normalizeResultsForResponse({
        method: cachedMethod,
        numVessels: cachedNumVessels,
        results: cachedResults,
      });
      const cachedRiskSelections = cached.params?.riskSelections;
      const cachedRiskSummary = cachedRiskSelections
        ? buildRiskSelectionSummary(
            { selections: cachedRiskSelections },
            await prisma.riskMatrix.findMany({ orderBy: { riskCode: 'asc' } })
          )
        : [];

      return res.json({
        runKey,
        cached: true,
        method: cachedMethod,
        numVessels: cachedNumVessels,
        mode: cachedNumVessels > 1 ? 'multi-vessel' : 'single',
        input: {
          terminal: cached.terminal,
          locations: cached.locations,
          params: cached.params,
          demand: cached.demand,
          base_year: baseYear,
        },
        tables,
        riskSummary: cachedRiskSummary,
        topResult: cached.topResult,
      });
    }

    // ======================
    // 2. Load master data
    // ======================
    const [rawVessels, routes, oruRaw, locRows, riskRows] = await Promise.all([
      prisma.vessel.findMany(),
      prisma.distanceRoute.findMany(),
      prisma.oruCapex.findMany(),
      prisma.location.findMany({
        where: {
          name: { in: [...terminals, ...(Array.isArray(locations) ? locations : [])] },
        },
      }),
      prisma.riskMatrix.findMany(), // NEW: load risk matrix for buildRiskDB
    ]);

    // Filter vessels jika ada req.body.vessels
    let vessels = rawVessels;
    const bodyVessels = Array.isArray(req.body.vessels)
      ? req.body.vessels
          .filter((n) => typeof n === 'string')
          .map((n) => n.trim())
          .filter(Boolean)
      : [];
    if (bodyVessels.length) {
      const vset = new Set(bodyVessels);
      vessels = rawVessels.filter((v) => vset.has(v.name));
      if (!vessels.length) {
        return res.status(400).json({ error: 'Daftar vessels[] tidak cocok dengan data master kapal' });
      }
    }

    // build geoMap gabungan
    const dbGeo = {};
    for (const l of locRows) {
      if (typeof l.latitude === 'number' && typeof l.longitude === 'number') {
        dbGeo[l.name] = { latitude: l.latitude, longitude: l.longitude };
      }
    }
    // screening (Layer 1): skip raster A*, use tabulated/haversine distances; Layer 2 re-runs the shortlist with real routing
    const geoMap = req.body.screening === true ? {} : (rawGeo ? { ...dbGeo, ...rawGeo } : dbGeo);

    // Auto-detect province for demand locations from Location table.
    // Merges explicitly-provided oruProvince (frontend) with province field
    // stored in the Location table, so frontend does not need to send it.
    const resolvedOruProvince = { ...(req.body.oruProvince || {}) };
    for (const loc of locRows) {
      if (loc.province && !resolvedOruProvince[loc.name]) {
        resolvedOruProvince[loc.name] = loc.province;
      }
    }

    const inflationFactor = Math.pow(1 + params.inflation_rate, params.analysis_year - baseYear);
    const terminal = terminals[0];
    const hasRisk = risk && risk.selections;
    const riskDB = hasRisk ? buildRiskDB(risk, riskRows) : null;

    // ======================
    // 2d. Dynamic ORU CAPEX override
    // For each demand location, province is auto-resolved from Location table
    // (or from req.body.oruProvince if explicitly provided). Calls getDynamicOruCapex
    // (capacity scaling + IKK adjustment) and injects into oru.
    // ======================
    let oru = oruRaw;
    const oruProvince = resolvedOruProvince;
    const heatingValue = params.heating_value || 1050;
    if (Object.keys(oruProvince).length > 0 && inflationFactor > 0) {
      const overrideResults = await Promise.allSettled(
        Object.entries(demand || {}).map(async ([locName, bbtud]) => {
          const province = oruProvince[locName];
          if (!province) return null;
          const detail = await getDynamicOruCapex(
            bbtud, province, params.analysis_year, params.inflation_rate, heatingValue
          );
          // Engine multiplies fixCapexUSD * inflationFactor; divide here so result = finalCapexUsd
          return { plantName: locName, fixCapexUSD: detail.finalCapexUsd / inflationFactor };
        })
      );
      const overrideMap = new Map(
        overrideResults
          .filter(r => r.status === 'fulfilled' && r.value)
          .map(r => [r.value.plantName, r.value])
      );
      if (overrideMap.size > 0) {
        const newOru = oru.map(o =>
          overrideMap.has(o.plantName) ? { ...o, fixCapexUSD: overrideMap.get(o.plantName).fixCapexUSD } : o
        );
        for (const [name, entry] of overrideMap) {
          if (!newOru.some(o => o.plantName === name)) newOru.push(entry);
        }
        oru = newOru;
      }
    }

    // ======================
    // 2c. Weather cache
    // ======================
    let weatherCacheByZone = req.body.weatherCacheByZone || null;
    const weatherTimestamp = req.body.weatherTimestamp || null;
    if (!weatherCacheByZone && weatherTimestamp) {
      try {
        const win = await getWeatherWindow(weatherTimestamp);
        if (!win) {
          return res.status(404).json({ error: 'No 3-hour forecast found for weatherTimestamp.' });
        }
        // Compact per-point aggregate (max over all points at t0) kept for legacy callers; the window itself is
        // attached non-enumerably so route depth and voyage hours use the nearest forecast point per position/time.
        weatherCacheByZone = { __mean: { wave: win.meanWave0, wind: win.meanWind0 } };
        Object.defineProperty(weatherCacheByZone, 'field', { value: win, enumerable: false });
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }
    if (!weatherCacheByZone && req.body.bulan) {
      try {
        weatherCacheByZone = await getAllZones(req.body.bulan, params.analysis_year, req.body.weatherMode || 'max');
      } catch (_) {
        // non-fatal — engine falls back to static speed
      }
    }

    // ======================
    // 2c. Spatial waypoints map
    // ======================
    let spatialWaypointsMap = null;
    if (Array.isArray(req.body.spatialWaypoints) && req.body.spatialWaypoints.length) {
      spatialWaypointsMap = new Map();
      for (const { origin, destination, distanceNm, waypoints } of req.body.spatialWaypoints) {
        if (origin && destination) {
          const entry = { distanceNm, waypoints };
          spatialWaypointsMap.set(`${origin}|${destination}`, entry);
          spatialWaypointsMap.set(`${destination}|${origin}`, entry);
        }
      }
    }

    const paramsWithMethod = {
      ...params,
      method,
      numVessels,
      riskSelections: risk?.selections || undefined,
      demandSchedule3h,
    };
    const riskSummary = hasRisk ? buildRiskSelectionSummary(risk, riskRows) : [];

    // Helper: save and respond
    async function saveAndRespond({ resultsObj, topResult, mode }) {
      const terminalLabel = terminals.length > 1 ? terminals.join(', ') : terminals[0];
      const spatialRoutes = Array.isArray(req.body.spatialWaypoints) ? req.body.spatialWaypoints : [];

      // ── Build Report ────────────────────────────────────────────────────────
      const report = {};

      // 1. ORU CAPEX breakdown per demand location
      // Use resolvedOruProvince (already merged with Location table provinces)
      const heatingValue  = params.heating_value || 1050;
      const oruCapexItems = [];
      for (const [locName, bbtud] of Object.entries(demand || {})) {
        const mmscfd   = parseFloat((bbtud * 1000 / heatingValue).toFixed(4));
        const province = resolvedOruProvince[locName] || null;
        if (province) {
          try {
            const detail = await getDynamicOruCapex(bbtud, province, params.analysis_year, params.inflation_rate, heatingValue);
            oruCapexItems.push({ locationName: locName, province, demandBbtud: bbtud, demandMmscfd: mmscfd, ...detail });
          } catch (_) {
            oruCapexItems.push({ locationName: locName, province, demandBbtud: bbtud, demandMmscfd: mmscfd });
          }
        } else {
          oruCapexItems.push({ locationName: locName, province: null, demandBbtud: bbtud, demandMmscfd: mmscfd });
        }
      }
      if (oruCapexItems.length) report.oruCapex = oruCapexItems;

      // 2. Jetty / coastal infrastructure for all locations
      const allLocationNames = [...new Set([...terminals, ...(Array.isArray(locations) ? locations : [])])];
      try {
        // Flatten all result rows across any engine output shape (array, N-vessel, hub-spoke)
        let _allResultRows = [];
        if (Array.isArray(resultsObj)) {
          _allResultRows = resultsObj;
        } else if (resultsObj && typeof resultsObj === 'object') {
          for (const key of Object.keys(resultsObj)) {
            if (Array.isArray(resultsObj[key])) _allResultRows.push(...resultsObj[key]);
          }
        }
        const allVesselNames = [...new Set(_allResultRows.map(r =>
          r['Nama Kapal'] || r['M_Nama Kapal'] || r['F1_Nama Kapal']
        ).filter(Boolean))];
        const jettyWhere = { locationName: { in: allLocationNames } };
        if (allVesselNames.length > 0) jettyWhere.vesselName = { in: allVesselNames };
        const jettyRows = await prisma.jettyBerthReport.findMany({ where: jettyWhere });
        report.jetty = jettyRows.map(row => ({
            locationName:  row.locationName,
            vesselName:    row.vesselName,
            landKm:        row.landKm,
            jettyM:        row.jettyM,
            berthDepth:    row.berthDepth,
            berthLat:      row.berthLat,
            berthLon:      row.berthLon,
            origLat:       row.origLat,
            origLon:       row.origLon,
            safeDepth:     row.safeDepth,
            requiredDepth: row.draft != null ? parseFloat((-(row.draft + (row.draft * 0.10))).toFixed(2)) : null,
            engineUsed:    row.engineUsed,
        }));
      } catch (err) { console.error('[Report] Gagal generate jetty array:', err.message); }

      // 3. Sea passage profiles from SpatialRouteCache
      if (spatialRoutes.length) {
        const topDraft = topResult?.['Draft (m)'] ?? null;
        const seaPassage = [];
        for (const leg of spatialRoutes) {
          const { origin, destination, distanceNm } = leg;
          let minDepth = null, maxDepth = null, ihoZones = null;
          try {
            const cacheKey = makeRouteKey(origin, destination, topDraft);
            const cached = await prisma.spatialRouteCache.findUnique({ where: { routeKey: cacheKey } });
            if (cached) {
              minDepth = cached.minDepth;
              maxDepth = cached.maxDepth;
              ihoZones = Array.isArray(cached.weatherZones) ? cached.weatherZones : null;
            }
          } catch (_) { }
          // Hitung UKC 10% langsung secara dinamis dari topDraft
          const requiredDepth = topDraft != null ? parseFloat((-(topDraft + (topDraft * 0.10))).toFixed(2)) : null;
          const safe = (minDepth != null && requiredDepth != null) ? (minDepth <= requiredDepth) : null;
          seaPassage.push({ origin, destination, distanceNm, requiredDepth, minDepth, maxDepth, safe, ihoZones });
        }
        report.seaPassage = seaPassage;
      }

      // 4. Weather zones and per-segment speed effects
      if (weatherCacheByZone && (weatherTimestamp || req.body.bulan)) {
        const legsWithWaypoints = spatialRoutes.filter(
          leg => Array.isArray(leg.waypoints) && leg.waypoints.length >= 2,
        );
        let segmentEffects = [];
        if (legsWithWaypoints.length && topResult) {
          const topVesselName = topResult['Nama Kapal'];
          const topVessel = vessels.find(v => v.name === topVesselName);
          if (topVessel) {
            try {
              const effects = await computeWeatherLegReport(legsWithWaypoints, topVessel, weatherCacheByZone);
              segmentEffects = effects.filter(s => s.zonesAffected && s.zonesAffected.length > 0);
            } catch (_) { }
          }
        }
        report.weather = {
          timestamp:      weatherTimestamp || null,
          bulan:          req.body.bulan || null,
          year:           weatherTimestamp ? null : params.analysis_year,
          regionCount:    weatherCacheByZone.field ? weatherCacheByZone.field.points : Object.keys(weatherCacheByZone).length,
          segmentEffects,
        };
      }
      // ── End Report ──────────────────────────────────────────────────────────

      await prisma.supplyChainRun.upsert({
        where: { runKey },
        update: {
          terminal: terminalLabel,
          locations,
          params: paramsWithMethod,
          demand,
          results: resultsObj,
          topResult,
        },
        create: {
          runKey,
          terminal: terminalLabel,
          locations,
          params: paramsWithMethod,
          demand,
          results: resultsObj,
          topResult,
        },
      });

      const { tables } = normalizeResultsForResponse({
        method,
        numVessels,
        results: resultsObj,
      });
      return res.json({
        runKey,
        cached: false,
        method,
        numVessels,
        mode,
        input: {
          terminal: terminalLabel,
          terminals,
          locations,
          params: paramsWithMethod,
          demand,
          base_year: baseYear,
          geo: geoMap,
        },
        spatial: spatialRoutes.length ? {
          routeCount: spatialRoutes.length,
          routes: spatialRoutes,
        } : null,
        report: Object.keys(report).length ? report : undefined,
        tables,
        riskSummary,
        topResult,
      });
    }

    const vesselCfg = vesselConfig || {};
    const engineConfig = {
      maxJettyM: req.body.maxJettyM !== undefined ? parseFloat(req.body.maxJettyM) : 0,
      enforceSameVessel: vesselCfg.enforceSameVessel !== false,
      vesselNames: Array.isArray(vesselCfg.vesselNames) ? vesselCfg.vesselNames : undefined,
      shareTerminalORU: vesselCfg.shareTerminalORU !== false,
    };

    // ======================
    // 3. HUB & SPOKE
    // ======================
    if (method === 'hub-spoke') {
      if (terminals.length > 1) {
        return res.status(400).json({ error: 'Multiple terminals belum didukung untuk metode hub-spoke' });
      }

      if (numVessels === 1) {
        // Single feeder
        if (hasRisk) {
          const results = await runHubSpokeSingleModelRisk({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demand,
            params, inflationFactor, riskDB, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
          });
          const topResult = results.system?.[0] || null;
          return saveAndRespond({ resultsObj: results, topResult, mode: 'single' });
        } else {
          const results = await runHubSpokeSingleModel({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demand,
            params, inflationFactor, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
          });
          const topResult = results.system?.[0] || null;
          return saveAndRespond({ resultsObj: results, topResult, mode: 'single' });
        }
      } else {
        // N feeders (numVessels >= 2)
        if (hasRisk) {
          const results = await runHubSpokeNVesselModelRisk({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demand,
            params, inflationFactor, riskDB, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            numFeeders: numVessels,
            ...engineConfig,
          });
          const topResult = results.system?.[0] || null;
          return saveAndRespond({ resultsObj: results, topResult, mode: 'multi-vessel' });
        } else {
          const results = await runHubSpokeNVesselModel({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demand,
            params, inflationFactor, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            numFeeders: numVessels,
            ...engineConfig,
          });
          const topResult = results.system?.[0] || null;
          return saveAndRespond({ resultsObj: results, topResult, mode: 'multi-vessel' });
        }
      }
    }

    // ======================
    // 4. MILK-RUN
    // ======================
    if (numVessels === 1) {
      // Single vessel
      if (hasRisk) {
        const results = await runSupplyChainModelRisk({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demand,
          params, inflationFactor, riskDB, geoMap,
          weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM,
        });
        const topResult = results[0] || null;
        return saveAndRespond({ resultsObj: results, topResult, mode: 'single' });
      } else {
        const results = await runSupplyChainModel({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demand,
          params, inflationFactor, geoMap,
          weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM,
        });
        const topResult = results[0] || null;
        return saveAndRespond({ resultsObj: results, topResult, mode: 'single' });
      }
    } else {
      // N vessels (numVessels >= 2)
      if (hasRisk) {
        const results = await runNVesselProbabilityModelRisk({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demand,
          params, inflationFactor, riskDB, geoMap,
          weatherCacheByZone, spatialWaypointsMap,
          numVessels,
          ...engineConfig,
        });
        const topResult = results.system?.[0] || results.total?.[0] || null;
        return saveAndRespond({ resultsObj: results, topResult, mode: 'multi-vessel' });
      } else {
        const results = await runNVesselProbabilityModel({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demand,
          params, inflationFactor, geoMap,
          weatherCacheByZone, spatialWaypointsMap,
          numVessels,
          ...engineConfig,
        });
        const topResult = results.system?.[0] || results.total?.[0] || null;
        return saveAndRespond({ resultsObj: results, topResult, mode: 'multi-vessel' });
      }
    }

  } catch (e) {
    console.error('runUnified error:', e);
    return res.status(500).json({ error: 'Engine run error', detail: e.message, stack: e.stack });
  }
}

async function runSensitivity(req, res) {
  try {
    const { locations, params, demand, terminal, base_year, testVars, variations } = req.body;

    if (!terminal || !locations || !params || !demand) {
      return res.status(400).json({ error: 'terminal, locations, params, demand wajib diisi' });
    }

    const baseYear = base_year ?? 2022;
    const [vessels, routes, oru, locRows] = await Promise.all([
      prisma.vessel.findMany(),
      prisma.distanceRoute.findMany(),
      prisma.oruCapex.findMany(),
      prisma.location.findMany({ where: { name: { in: [terminal, ...(locations || [])] } } }),
    ]);

    const dbGeo = {};
    for (const l of locRows) {
      if (typeof l.latitude === 'number' && typeof l.longitude === 'number') {
        dbGeo[l.name] = { latitude: l.latitude, longitude: l.longitude };
      }
    }
    const geoMap = req.body.geo ? { ...dbGeo, ...req.body.geo } : dbGeo;
    const inflationFactor = Math.pow(1 + params.inflation_rate, params.analysis_year - baseYear);

    const baseInput = {
      vessels, routes, oru, terminal,
      selectedLocations: locations,
      demandBBTUD: demand,
      params, inflationFactor, geoMap,
    };

    const result = await runSensitivityAnalysis(baseInput, testVars, variations);
    return res.json(result);
  } catch (e) {
    console.error('runSensitivity error:', e);
    return res.status(500).json({ error: 'Sensitivity error', detail: e.message });
  }
}

module.exports = { run, getByKey, runTwin, runUnified, runSensitivity };
