const prisma = require('../config/db');
const {
  createJob,
  findRunningJobByRunKey,
  runWithProgressJob,
  updateJobProgress,
  completeJob,
  failJob,
  getJobSnapshot,
} = require('../services/runProgressService');
const { saveByRunKey, withPrismaRetry } = require('../utils/prismaSaveHelper');
const { LAYER1_ONLY } = require('../services/layered/weatherRouteStore'); // rute 3 jam Layer 2 bukan rute nominal
const { BATNAS_BOUNDS, isWithinBatnasBounds } = require('../services/bathymetryService');
const { buildScenarioRecordFromBody } = require('./supplychainScenario.controller');
const {
  compactResultsForStorage,
  compactVesselEvaluationsList,
  compactReportForStorage,
  compactCheckpointPayloadForDb,
  hydrateCheckpointPayloadFromDb,
  hydrateResultsForResponse,
} = require('../utils/resultCompaction');

async function loadResumeCheckpoint(runKey, expectedMethod, expectedNumVessels) {
  if (!runKey || !prisma.supplyChainJobCheckpoint) return null;
  try {
    const cp = await prisma.supplyChainJobCheckpoint.findUnique({ where: { runKey } });
    if (!cp || cp.status !== 'running' || !cp.checkpointPayload) return null;
    if (cp.method !== expectedMethod || cp.numVessels !== expectedNumVessels) return null;
    const processed = BigInt(cp.processedPartitions || '0');
    const total = BigInt(cp.totalPartitions || '0');
    if (processed <= 0n || (total > 0n && processed >= total)) return null;
    const hydratedPayload = hydrateCheckpointPayloadFromDb(cp.checkpointPayload);
    return {
      processedPartitions: cp.processedPartitions,
      totalPartitions: cp.totalPartitions,
      ...(typeof hydratedPayload === 'object' ? hydratedPayload : {}),
    };
  } catch (err) {
    console.warn('[Checkpoint] Warning membaca checkpoint:', err?.message);
    return null;
  }
}

async function persistCheckpoint(runKey, data) {
  if (!runKey || !prisma.supplyChainJobCheckpoint) return;
  try {
    const compactedPayload = data.checkpointPayload
      ? compactCheckpointPayloadForDb(data.checkpointPayload)
      : null;
    await saveByRunKey(prisma.supplyChainJobCheckpoint, runKey, {
      method: data.method || 'milk-run',
      numVessels: Number(data.numVessels || 1),
      status: 'running',
      stage: data.stage || 'optimizing_fleet',
      percent: Math.max(0, Math.min(99, Math.round(Number(data.percent || 0)))),
      message: data.message || null,
      detail: data.detail || null,
      totalPartitions: String(data.totalPartitions || '0'),
      processedPartitions: String(data.processedPartitions || '0'),
      checkpointPayload: compactedPayload,
      errorDetail: null,
    });
  } catch (err) {
    console.warn('[Checkpoint] Warning menyimpan checkpoint:', err?.message);
  }
}

async function markCheckpointCompleted(runKey) {
  if (!runKey || !prisma.supplyChainJobCheckpoint) return;
  try {
    const existing = await prisma.supplyChainJobCheckpoint.findUnique({
      where: { runKey },
      select: { totalPartitions: true, processedPartitions: true },
    });
    const totStr = existing?.totalPartitions && existing.totalPartitions !== '0'
      ? existing.totalPartitions
      : (existing?.processedPartitions && existing.processedPartitions !== '0' ? existing.processedPartitions : '1');
    const doneDetail = existing?.totalPartitions && existing.totalPartitions !== '0'
      ? `Simulasi selesai: partisi ${totStr}/${totStr}`
      : 'Simulasi selesai (100%)';

    await prisma.supplyChainJobCheckpoint.updateMany({
      where: { runKey },
      data: {
        status: 'completed',
        stage: 'done',
        percent: 100,
        processedPartitions: totStr,
        detail: doneDetail,
        message: 'Simulasi selesai dan tersimpan ke SupplyChainRun.',
        checkpointPayload: null,
        errorDetail: null,
      },
    });
  } catch (err) {
    console.warn('[Checkpoint] Warning finalisasi checkpoint:', err?.message);
  }
}

async function markCheckpointFailed(runKey, err) {
  if (!runKey || !prisma.supplyChainJobCheckpoint) return;
  try {
    const existing = await prisma.supplyChainJobCheckpoint.findUnique({
      where: { runKey },
      select: { id: true, method: true, numVessels: true, totalPartitions: true, processedPartitions: true },
    });
    const detail = `${err?.message || 'Unknown error'}\n${err?.stack || ''}`.slice(0, 8000);
    if (existing) {
      await prisma.supplyChainJobCheckpoint.update({
        where: { runKey },
        data: {
          status: 'failed',
          stage: 'error',
          message: err?.message || 'Engine error',
          errorDetail: detail,
        },
      });
    } else {
      await prisma.supplyChainJobCheckpoint.create({
        data: {
          runKey,
          method: 'unknown',
          numVessels: 1,
          status: 'failed',
          stage: 'error',
          percent: 0,
          message: err?.message || 'Engine error',
          errorDetail: detail,
        },
      });
    }
  } catch (_) {
    // Non-fatal
  }
}

/**
 * Resolve horizon days consistently from demandTimeSeries date bounds, timeHorizon {startDate, endDate},
 * numeric horizonDays/charter_days, or fallback 365.
 * D01: Menghapus +1 saat rentang berujung di 00:00 (2028-01-01 s/d 2029-01-01 = 366 hari tepat).
 */
function resolveHorizonDaysFromRequest(body = {}, params = {}) {
  return resolveHorizonMeta({ ...(body || {}), params }, params).effectiveHorizonDays;
}

const {
  ENGINE_VERSION,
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
  resolveEngineLngContext,
  resolveHorizonMeta,
  resolveCalendarYearDays,
} = require('../engine/supplychainEngine');
const { LAYER1_DEFAULT_PRICES } = require('../utils/lngEnergyHelper');
const {
  evaluateAllReferenceCases,
  getTankStorageCapex,
  getOrfCapex,
  getRegasPumpCapex,
  getKursUsdIdr,
} = require('../engine/infrastructureCostEngine');
const ref = require('../services/layer1/referenceData');
const lngcDatabase = ref.lngc;

// Kapal kandidat = katalog LNGC Layer 1 (39 kapal) sesuai urutan katalog. Tabel Vessel bersama dapat berisi baris
// modul lain; baris itu tidak boleh ikut optimasi Layer 1.
async function findLayer1Vessels() {
  await ref.ensureLoaded();
  const names = ref.lngc.map((v) => v.name);
  const rows = await prisma.vessel.findMany({ where: { name: { in: names } } });
  const order = new Map(names.map((n, i) => [n, i]));
  // `eligibleForOptimization` adalah flag modul layered; spesifikasi kapal Layer 1 tidak memakainya.
  return rows
    .sort((a, b) => order.get(a.name) - order.get(b.name))
    .map(({ eligibleForOptimization, ...vessel }) => vessel);
}
const { getAllZones, loadWeatherWindow: getWeatherWindow } = require('../services/weatherService');
const {
  getDynamicOruCapex,
  computeWeatherLegReport,
  makeRouteKey,
  makeLegacyRouteKey,
  calculatePiancUKC,
  analyzeRouteCorridor,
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
      return res.json({
        runKey,
        cached: true,
        results: cached.results,
        topResult: cached.topResult,
        spatial: cached.spatial,
        report: cached.report,
        vesselEvaluations: cached.report?.vesselEvaluations || [],
        fleetChampions: cached.report?.fleetChampions || [],
        engineTerminalLogs: cached.report?.engineTerminalLogs || [],
      });
    }

    // load datasets
    const vessels = await findLayer1Vessels();
    console.log("VESSELS LOADED IN CTRL:", vessels.length);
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

    const { dbResults, dbTopResult } = compactResultsForStorage(results, topResult);
    await saveByRunKey(prisma.supplyChainRun, runKey, {
      terminal,
      locations,
      params,
      demand,
      results: dbResults,
      topResult: dbTopResult,
    }, {
      requiredJsonFallbacks: { locations: [], params: {}, results: [] },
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
    let cached = await prisma.supplyChainRun.findUnique({ where: { runKey } });
    if (!cached) {
      // ⚡ Fallback Integrasi: Jika hasil run belum ada, cek apakah ada draft di SupplyChainScenario & Checkpoint
      const [scenario, checkpoint] = await Promise.all([
        prisma.supplyChainScenario.findUnique({ where: { runKey } }),
        prisma.supplyChainJobCheckpoint.findUnique({
          where: { runKey },
          select: {
            status: true, stage: true, percent: true,
            processedPartitions: true, totalPartitions: true, detail: true, updatedAt: true,
          },
        }).catch(() => null),
      ]);

      if (scenario && req.query?.mode === 'load') {
        const scMethod = scenario.params?.method || 'milk-run';
        const scNumVessels = scenario.params?.numVessels ?? 1;
        return res.json({
          incompleteScenario: true,
          runKey,
          method: scMethod,
          numVessels: scNumVessels,
          input: {
            terminal: scenario.terminal,
            locations: scenario.locations,
            demand: scenario.demand,
            params: scenario.params,
            method: scMethod,
            numVessels: scNumVessels,
            timeHorizon: scenario.params?.timeHorizon,
            demandTimeSeries: scenario.params?.demandTimeSeries,
            lngProperties: scenario.params?.lngProperties,
            base_year: scenario.params?.base_year ?? 2022,
            geo: scenario.params?.geo,
          },
          checkpoint: checkpoint || null,
        });
      }

      if (scenario) {
        console.log(`[getByKey] Skenario ${runKey} ditemukan di SupplyChainScenario. Menjalankan optimasi otomatis...`);
        const fakeReq = {
          runKey,
          query: {},
          body: {
            terminal: scenario.terminal,
            locations: scenario.locations,
            demand: scenario.demand,
            params: scenario.params,
            risk: scenario.params?.risk || (scenario.params?.riskSelections ? { selections: scenario.params.riskSelections, selectedCodes: Object.values(scenario.params.riskSelections).flat() } : undefined),
            method: scenario.params?.method || 'milk-run',
            numVessels: scenario.params?.numVessels ?? 1,
            timeHorizon: scenario.params?.timeHorizon,
            demandTimeSeries: scenario.params?.demandTimeSeries,
            lngProperties: scenario.params?.lngProperties,
            vesselConfig: scenario.params?.vesselConfig,
            geo: scenario.params?.geo,
            weatherEnabled: scenario.params?.weatherEnabled,
            siteWeatherEnabled: scenario.params?.siteWeatherEnabled,
            weatherMode: scenario.params?.weatherMode,
            bulan: scenario.params?.bulan,
            bathyEngine: scenario.params?.bathyEngine,
            maxJettyM: scenario.params?.maxJettyM,
            bottomTypeInner: scenario.params?.bottomTypeInner,
            bottomTypeOuter: scenario.params?.bottomTypeOuter,
            bottomTypeByLoc: scenario.params?.bottomTypeByLoc,
            pipeDiameterOffshore: scenario.params?.pipeDiameterOffshore,
            pipeDiameterOnshore: scenario.params?.pipeDiameterOnshore,
            pipeDiameterByLoc: scenario.params?.pipeDiameterByLoc,
            trestleFunction: scenario.params?.trestleFunction,
            pileType: scenario.params?.pileType,
            trestleByLoc: scenario.params?.trestleByLoc,
            base_year: scenario.params?.base_year ?? 2022,
          }
        };
        return await runUnified(fakeReq, res);
      }
      return res.status(404).json({ error: 'Hasil kalkulasi skenario tidak ditemukan untuk runKey ini' });
    }

    const cachedMethod = cached.params?.method || 'milk-run';
    const cachedNumVessels = cached.params?.numVessels ?? 1;
    const cachedResults = hydrateResultsForResponse(cached.results);

    const { tables } = normalizeResultsForResponse({
      method: cachedMethod,
      numVessels: cachedNumVessels,
      results: cachedResults,
    });

    const cachedRiskSummary = await resolveCachedRiskSummary(cached.params);

    return res.json({
      runKey,
      engineVersion: cached.topResult?.engineVersion || ENGINE_VERSION,
      cached: true,
      method: cachedMethod,
      numVessels: cachedNumVessels,
      mode: cachedNumVessels > 1 ? 'multi-vessel' : 'single',
      results: cachedResults,
      topResult: cached.topResult,
      spatial: cached.spatial,
      report: cached.report,
      tables,
      riskSummary: cachedRiskSummary,
      vesselEvaluations: cached.report?.vesselEvaluations || [],
      fleetChampions: cached.report?.fleetChampions || [],
      engineTerminalLogs: cached.report?.engineTerminalLogs || [],
      input: {
        terminal: cached.terminal,
        locations: cached.locations,
        params: cached.params,
        demand: cached.demand,
        method: cachedMethod,
        numVessels: cachedNumVessels,
        timeHorizon: cached.params?.timeHorizon || undefined,
        demandTimeSeries: cached.params?.demandTimeSeries || undefined,
        lngProperties: cached.params?.lngProperties || undefined,
      }
    });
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
      findLayer1Vessels(),
      prisma.distanceRoute.findMany(),
      prisma.oruCapex.findMany(),
    ]);

    const baseYear = req.body.base_year ?? 2022;
    const inflationFactor = Math.pow(1 + params.inflation_rate, params.analysis_year - baseYear);

    const twinCfg = {
      ratios: (twin && Array.isArray(twin.ratios)) ? twin.ratios : ['50:50', '60:40', '70:30', '80:20', '90:10'],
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

    const { dbResults: dbTwinResults, dbTopResult: dbTwinTopResult } = compactResultsForStorage({ kapal_1, kapal_2, total }, topResult);
    await saveByRunKey(prisma.supplyChainRun, runKey, {
      terminal,
      locations,
      params,
      demand,
      results: dbTwinResults,
      topResult: dbTwinTopResult,
    }, {
      requiredJsonFallbacks: { locations: [], params: {}, results: [] },
    });

    return res.json({ runKey, cached: false, twin: true, results: { kapal_1, kapal_2, total }, topResult });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: 'Engine twin error', detail: e.message });
  }
}

// Helper: reconstruct risk selection summary on cache hit (supports full risk, riskSelections II.1..II.8, and selectedCodes)
async function resolveCachedRiskSummary(cachedParams) {
  const riskInput = cachedParams?.risk
    || (cachedParams?.riskSelections ? { selections: cachedParams.riskSelections, selectedCodes: cachedParams.riskSelectedCodes } : null)
    || (Array.isArray(cachedParams?.riskSelectedCodes) && cachedParams.riskSelectedCodes.length > 0 ? { selectedCodes: cachedParams.riskSelectedCodes } : null);
  if (!riskInput) return [];
  const riskRows = await prisma.riskMatrix.findMany({ orderBy: { riskCode: 'asc' } });
  const summary = buildRiskSelectionSummary(riskInput, riskRows);
  if (summary.length > 0) return summary;
  const fallbackCodes = cachedParams?.riskSelectedCodes || cachedParams?.risk?.selectedCodes || [];
  return Array.isArray(fallbackCodes) && fallbackCodes.length > 0
    ? buildRiskSelectionSummary({ selectedCodes: fallbackCodes }, riskRows)
    : [];
}

// Helper: Enrich row with complete vessel technical specifications from database
function enrichRowWithVesselSpecs(row, lngcDatabase) {
  if (!row || typeof row !== 'object') return row;
  const dbList = Array.isArray(lngcDatabase) ? lngcDatabase : (lngcDatabase?.vessels || []);
  const cleanName = (str) => String(str || '').toLowerCase().replace(/\s+no\.?\s*\d+/i, '').replace(/[^a-z0-9]/g, '');

  const findMatch = (name, cap) => {
    if (!name && !cap) return null;
    return dbList.find(v => {
      if (!v.name) return false;
      if (name && v.name.toLowerCase() === String(name).toLowerCase()) return true;
      if (name && cleanName(v.name) === cleanName(name)) return true;
      if (cap > 0 && Math.abs(v.capacityM3 - cap) < 100) return true;
      return false;
    }) || (cap > 0 ? dbList.find(v => Math.abs(v.capacityM3 - cap) < 1000) : null);
  };

  const mapSpecs = (match) => {
    if (!match) return null;
    return {
      name: match.name,
      tier: match.tier || 'PRIMARY',
      capacityM3: match.capacityM3,
      dwt: match.dwt,
      gt: match.gt,
      loa: match.loa,
      lpp: match.lpp,
      beam: match.beam,
      draft: match.draft,
      speedKnot: match.speedKnot,
      borPctDay: match.borPctDay,
      propulsion: match.propulsion,
      builtYear: match.builtYear,
      transferRateM3H: match.transferRateM3H,
      rentPerDayUSD: match.rentPerDayUSD,
      rentPerDayIDR_2022: match.rentPerDayIDR_2022,
      capexUSD: match.capexUSD,
      capexIDR_2022: match.capexIDR_2022,
      voyageTonPerDay: match.voyageTonPerDay,
      ballastTonPerDay: match.ballastTonPerDay,
      berthTonPerDay: match.berthTonPerDay,
    };
  };

  const vName = row['Nama Kapal'] || row['M_Nama Kapal'] || row['F1_Nama Kapal'] || row['V1_Nama Kapal'] || row.vesselName;
  const vCap = Number(row['Kapasitas Kapal (m3)'] || row['M_Kapasitas Kapal (m3)'] || row['Kapasitas (m3)'] || 0);
  const match = findMatch(vName, vCap);

  if (match) {
    if (!row.vesselSpecs) {
      row.vesselSpecs = mapSpecs(match);
    }
    if (row['LOA (m)'] == null && match.loa != null) row['LOA (m)'] = match.loa;
    if (row['LPP (m)'] == null && match.lpp != null) row['LPP (m)'] = match.lpp;
    if (row['Beam (m)'] == null && match.beam != null) row['Beam (m)'] = match.beam;
    if (row['Draft (m)'] == null && match.draft != null) row['Draft (m)'] = match.draft;
    if (row['DWT (ton)'] == null && match.dwt != null) row['DWT (ton)'] = match.dwt;
    if (row['GT'] == null && match.gt != null) row['GT'] = match.gt;
    if (row['BOR (%/day)'] == null && match.borPctDay != null) row['BOR (%/day)'] = match.borPctDay;
    if (row['Propulsion'] == null && match.propulsion != null) row['Propulsion'] = match.propulsion;
    if (row['Built Year'] == null && match.builtYear != null) row['Built Year'] = match.builtYear;
    if (row['Transfer Rate (m3/h)'] == null && match.transferRateM3H != null) row['Transfer Rate (m3/h)'] = match.transferRateM3H;
    if (row['Charter Rate (USD/day)'] == null && match.rentPerDayUSD != null) row['Charter Rate (USD/day)'] = match.rentPerDayUSD;
    if (row['Fuel Layar (ton/day)'] == null && match.voyageTonPerDay != null) row['Fuel Layar (ton/day)'] = match.voyageTonPerDay;
    if (row['Fuel Ballast (ton/day)'] == null && match.ballastTonPerDay != null) row['Fuel Ballast (ton/day)'] = match.ballastTonPerDay;
    if (row['Fuel Sandar (ton/day)'] == null && match.berthTonPerDay != null) row['Fuel Sandar (ton/day)'] = match.berthTonPerDay;
  }

  const enrichPrefixedSpecs = (prefix, specProp, extraAliasProp = null) => {
    const pName = row[`${prefix}_Nama Kapal`];
    if (!pName) return;
    const pCap = Number(row[`${prefix}_Kapasitas Kapal (m3)`] || 0);
    const pMatch = findMatch(pName, pCap);
    if (!pMatch) return;
    const mapped = mapSpecs(pMatch);
    row[specProp] = mapped;
    if (extraAliasProp) row[extraAliasProp] = mapped;
    const fieldMap = [
      ['LOA (m)', 'loa'],
      ['LPP (m)', 'lpp'],
      ['Beam (m)', 'beam'],
      ['Draft (m)', 'draft'],
      ['DWT (ton)', 'dwt'],
      ['GT', 'gt'],
      ['BOR (%/day)', 'borPctDay'],
      ['Propulsion', 'propulsion'],
      ['Built Year', 'builtYear'],
      ['Transfer Rate (m3/h)', 'transferRateM3H'],
      ['Charter Rate (USD/day)', 'rentPerDayUSD'],
      ['Fuel Layar (ton/day)', 'voyageTonPerDay'],
      ['Fuel Ballast (ton/day)', 'ballastTonPerDay'],
      ['Fuel Sandar (ton/day)', 'berthTonPerDay'],
    ];
    for (const [col, prop] of fieldMap) {
      const colKey = `${prefix}_${col}`;
      if (row[colKey] == null && pMatch[prop] != null) row[colKey] = pMatch[prop];
    }
  };

  // ── KHUSUS HUB & SPOKE: Enrich Mother & Feeder 1..10 Specs secara eksplisit ──
  enrichPrefixedSpecs('M', 'motherSpecs');
  for (let fi = 1; fi <= 10; fi++) {
    enrichPrefixedSpecs(`F${fi}`, `feeder${fi}Specs`, fi === 1 ? 'feederSpecs' : null);
  }

  // ── KHUSUS MULTI-VESSEL (P2P / MILK-RUN): Enrich Kapal V1..V10 Specs secara eksplisit ──
  for (let vi = 1; vi <= 10; vi++) {
    enrichPrefixedSpecs(`V${vi}`, `vessel${vi}Specs`);
  }

  return row;
}

// NEW: normalisasi hasil menjadi tabel-tabel untuk response
function normalizeResultsForResponse({ method, numVessels, results: rawResults }) {
  const results = hydrateResultsForResponse(rawResults);
  const addScenarioIndex = (rows) =>
    (Array.isArray(rows) ? rows : []).map((r, i) => {
      const enriched = enrichRowWithVesselSpecs(r, lngcDatabase);
      return Object.prototype.hasOwnProperty.call(enriched, 'No. Skenario')
        ? enriched
        : { 'No. Skenario': i + 1, ...enriched };
    });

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
  if (method === 'point-to-point') {
    return { tables: { pointToPoint: indexed } };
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
async function executeRunUnified(req, res) {
  try {
    const runKey = req.runKey;
    const { locations, params, demand, vesselConfig, risk, timeHorizon, demandTimeSeries, lngProperties } = req.body;
    const method = req.body.method || 'milk-run';
    const numVessels = req.body.numVessels ?? 1;
    const baseYear = req.body.base_year ?? 2022;
    const rawGeo = req.body.geo || undefined;
    const primaryTerminal = req.body.terminal;
    const terminals = Array.isArray(req.body.terminals) && req.body.terminals.length
      ? req.body.terminals
      : (primaryTerminal ? [primaryTerminal] : []);

    if (!terminals.length) {
      return res.status(400).json({ error: 'terminal (string atau array) wajib diisi' });
    }

    console.log(`\n${'─'.repeat(80)}`);
    console.log(`[SupplyChain Engine] 🚀 Menerima Permintaan Run Skenario:`);
    console.log(`   • Terminal    : ${terminals.join(', ')}`);
    console.log(`   • Lokasi (${locations?.length || 0}) : ${Array.isArray(locations) ? locations.join(', ') : '-'}`);
    console.log(`   • Metode / N  : ${method} (${numVessels === 0 ? 'Otomatis (AI Smart Screening)' : numVessels + ' kapal'})`);
    console.log(`   • RunKey Hash : ${runKey}`);
    if (params?.timeHorizon?.startDate) {
      console.log(`   • Time Horizon: ${params.timeHorizon.startDate} s/d ${params.timeHorizon.endDate}`);
    }

    // Detail Transparan Konversi Laju Demand (D02 dinamis sesuai terminal)
    const ctrlLngCtx = resolveEngineLngContext(lngProperties?.[terminals[0]] || lngProperties, params, terminals[0]);
    const hvAudit = (params?.heating_value != null && Number(params.heating_value) > 0)
      ? Number(params.heating_value)
      : ctrlLngCtx.ghvBtuScf;
    const edAudit = ctrlLngCtx.mmbtuPerM3;
    const totDemandMmscfdAudit = (typeof demand === 'object' && demand !== null)
      ? Object.values(demand).reduce((a, b) => a + Number(b || 0), 0)
      : 0;
    const totDemandBbtudAudit = (totDemandMmscfdAudit * hvAudit) / 1000;
    const totDemandM3DayAudit = edAudit > 0 ? ((totDemandBbtudAudit * 1000) / edAudit) : 0;
    const totDemandM3_3HAudit = totDemandM3DayAudit / 8;
    console.log(`   • Laju Kebutuhan Gas & Konversi LNG Cair (${ctrlLngCtx.energyFactors.terminalName}):`);
    console.log(`     - Gas Alam Pembangkit : ${totDemandMmscfdAudit.toFixed(2)} MMSCFD (~${(totDemandMmscfdAudit / 8).toFixed(2)} MMSC / 3-Jam)`);
    console.log(`     - Kandungan Energi    : ${totDemandBbtudAudit.toFixed(2)} BBTUD (Gross Heating Value = ${hvAudit.toFixed(2)} BTU/SCF)`);
    console.log(`     - Volume Cairan LNG   : ${totDemandM3DayAudit.toFixed(1)} m³/hari (~${totDemandM3_3HAudit.toFixed(1)} m³ / 3-Jam)`);
    console.log(`     - Formula Perhitungan : V_LNG (m³/3-jam) = (MMSC/3-Jam × GHV BTU/SCF) / ${edAudit.toFixed(4)} MMBTU/m³`);
    console.log(`${'─'.repeat(80)}`);

    // ======================
    // 1. Cek CACHE
    // ======================
    const isForceRerun = Boolean(req?.body?.forceRerun || req?.body?.forceRecompute || req?.body?.refresh || req?.query?.fresh);
    const cached = isForceRerun
      ? null
      : await withPrismaRetry(() => prisma.supplyChainRun.findUnique({ where: { runKey } }), { label: 'supplyChainRun.findUnique' });
    const hasCompleteSeaPassage = Boolean(cached?.report?.seaPassage && Array.isArray(cached.report.seaPassage) && cached.report.seaPassage.length > 0);
    const isTrestleSynced = Boolean(
      cached?.report?.jetty &&
      cached?.report?.referenceCases &&
      !cached.report.referenceCases.some(rc => {
        const bM = cached?.topResult?.berthData?.[rc.locationName]?.jettyM;
        return bM != null && Math.abs(bM - (rc.trestleLengthM || 0)) > 50 && rc.trestleLengthM === 300;
      })
    );
    if (cached && hasCompleteSeaPassage && isTrestleSynced) {
      console.log(`[SupplyChain Engine] ⚡ CACHE HIT! Hasil skenario runKey "${runKey}" ditemukan di database.`);
      console.log(`   Mengembalikan data tersimpan secara instan (Reuse count: ${cached.reuseCount + 1})...\n`);
      await prisma.supplyChainRun.update({
        where: { runKey },
        data: { reuseCount: cached.reuseCount + 1 },
      });

      const cachedMethod = cached.params?.method || method || 'milk-run';
      const cachedNumVessels = cached.params?.numVessels ?? 1;
      const cachedResults = hydrateResultsForResponse(cached.results);

      updateJobProgress({
        stage: 'cache_hit',
        percent: 95,
        message: 'Cache ditemukan di PostgreSQL! Memuat hasil...',
        detail: `RunKey: ${runKey}`,
      });

      const { tables } = normalizeResultsForResponse({
        method: cachedMethod,
        numVessels: cachedNumVessels,
        results: cachedResults,
      });
      if (cached.topResult) {
        enrichRowWithVesselSpecs(cached.topResult, lngcDatabase);
      }
      const cachedRiskSummary = await resolveCachedRiskSummary(cached.params);

      return res.json({
        runKey,
        cached: true,
        engineVersion: cached.topResult?.engineVersion || ENGINE_VERSION,
        method: cachedMethod,
        numVessels: cachedNumVessels,
        mode: cachedNumVessels > 1 ? 'multi-vessel' : 'single',
        input: {
          terminal: cached.terminal,
          locations: cached.locations,
          params: cached.params,
          demand: cached.demand,
          bottomTypeInner: cached.params?.bottomTypeInner || 'mud',
          bottomTypeOuter: cached.params?.bottomTypeOuter || 'mud',
          bottomTypeByLoc: cached.params?.bottomTypeByLoc || undefined,
          timeHorizon: cached.params?.timeHorizon || undefined,
          demandTimeSeries: cached.params?.demandTimeSeries || undefined,
          lngProperties: cached.params?.lngProperties || undefined,
          base_year: baseYear,
        },
        tables,
        riskSummary: cachedRiskSummary,
        topResult: cached.topResult,
        report: cached.report,
        results: cachedResults,
        auditTrail: cached.topResult?.auditTrail || [],
        vesselEvaluations: cached.report?.vesselEvaluations || [],
        fleetChampions: cached.report?.fleetChampions || [],
        engineTerminalLogs: cached.report?.engineTerminalLogs || [],
      });
    }

    console.log(`[SupplyChain Engine] 🔄 CACHE MISS. Memulai proses optimasi rantai pasok baru...\n`);

    // ======================
    // 2. Load master data
    // ======================
    // Sequential retried master loading avoids bursting 5 cold DB sockets at once (prevents P1001 blips)
    const loadedMaster = [];
    for (const [label, queryFn] of [
      ['vessel.findMany', () => findLayer1Vessels()],
      ['distanceRoute.findMany', () => prisma.distanceRoute.findMany()],
      ['oruCapex.findMany', () => prisma.oruCapex.findMany()],
      ['location.findMany', () => prisma.location.findMany({
        where: {
          name: { in: [...terminals, ...(Array.isArray(locations) ? locations : [])] },
        },
      })],
      ['riskMatrix.findMany', () => prisma.riskMatrix.findMany()],
    ]) {
      loadedMaster.push(await withPrismaRetry(queryFn, { label }));
    }
    const [rawVessels, routes, oruRaw, locRows, riskRows] = loadedMaster;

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
    const geoMap = rawGeo ? { ...dbGeo, ...rawGeo } : dbGeo;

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
    // W01: Resolve weatherEnabled BEFORE building riskDB agar R22 otomatis dikecualikan bila Holtrop ON
    const isHoltropWeatherActive = Boolean(req.body.weatherEnabled ?? params.weatherEnabled ?? params.weather_enabled ?? (typeof req.body.weatherTimestamp === 'string'));
    params.weather_enabled = isHoltropWeatherActive;
    params.weatherEnabled = isHoltropWeatherActive;
    // E04: Harga default resmi Layer 1 (LNG = 656 USD/ton, MDO = 1.198 USD/ton)
    if (!(Number(params.harga_bbm) > 0)) params.harga_bbm = LAYER1_DEFAULT_PRICES.mdoUsdPerTon;
    if (!(Number(params.harga_lng) > 0)) params.harga_lng = LAYER1_DEFAULT_PRICES.lngUsdPerTon;
    if (!params.harga_lng_unit && !params.hargaLngUnit) params.harga_lng_unit = LAYER1_DEFAULT_PRICES.lngPriceUnit;

    const hasRisk = Boolean(
      risk && (
        (Array.isArray(risk.selectedCodes) && risk.selectedCodes.length > 0) ||
        (risk.selections && typeof risk.selections === 'object' && Object.keys(risk.selections).length > 0) ||
        (Array.isArray(risk) && risk.length > 0)
      )
    );
    const riskDB = hasRisk ? buildRiskDB(risk, riskRows, { weatherEnabled: isHoltropWeatherActive }) : null;
    if (hasRisk && isHoltropWeatherActive) {
      console.log('[Proteksi Cuaca W01] Holtrop Speed Loss aktif -> R22 dikecualikan otomatis dari Risk Matrix untuk mencegah double-penalty cuaca.');
    }

    // Hitung peak demand per lokasi jika time-series demand tersedia
    const peakDemandMmscfdMap = {};
    if (Array.isArray(req.body.demandTimeSeries) && req.body.demandTimeSeries.length > 0) {
      for (const row of req.body.demandTimeSeries) {
        const loc = row['Nama Lokasi Penerima'] || row.location || row.targetLoc;
        let dVal = Number(row['Demand (MMSCFD)'] ?? row.demand ?? NaN);
        if (!Number.isFinite(dVal) || dVal <= 0) {
          const raw3h = Number(row['Demand (MMSC / 3-Jam)'] ?? row['Demand (MMSCF / 3-Jam)'] ?? NaN);
          if (Number.isFinite(raw3h) && raw3h > 0) dVal = raw3h * 8;
        }
        if (loc && Number.isFinite(dVal) && dVal > 0) {
          if (!peakDemandMmscfdMap[loc] || dVal > peakDemandMmscfdMap[loc]) {
            peakDemandMmscfdMap[loc] = dVal;
          }
        }
      }
    }
    if (req.body.demandPeak && typeof req.body.demandPeak === 'object') {
      for (const [k, v] of Object.entries(req.body.demandPeak)) {
        const nv = Number(v);
        if (Number.isFinite(nv) && nv > 0) peakDemandMmscfdMap[k] = nv;
      }
    }
    if (params.demandPeak && typeof params.demandPeak === 'object') {
      for (const [k, v] of Object.entries(params.demandPeak)) {
        const nv = Number(v);
        if (Number.isFinite(nv) && nv > 0) peakDemandMmscfdMap[k] = nv;
      }
    }
    params.demandPeak = peakDemandMmscfdMap;
    const rawInitModeCtrl = String(req.body.initial_inventory_mode || params.initial_inventory_mode || 'startup').trim().toLowerCase();
    const isSteadyCtrl = rawInitModeCtrl === 'steady_state' || rawInitModeCtrl === 'steady-state' || rawInitModeCtrl === 'steady' || rawInitModeCtrl === 'steady_state_pct';
    params.initial_inventory_mode = isSteadyCtrl ? 'steady_state' : 'startup';
    const rawInitPctCtrl = req.body.initial_tank_pct ?? params.initial_tank_pct;
    params.initial_tank_pct = isSteadyCtrl
      ? (rawInitPctCtrl != null && rawInitPctCtrl !== '' && Number.isFinite(Number(rawInitPctCtrl)) ? Number(rawInitPctCtrl) : 50)
      : 0;
    params.fuelEngineVersion = params.fuelEngineVersion || 'BBM Engine V2';
    params.searchSpacePolicy = params.searchSpacePolicy || 'Best-Found Feasible Solution (Beam Search + Exact Held-Karp TSP)';
    // A 3-hour forecast timestamp (Layer 2 weather re-run / 3-hour Copernicus grid in PostgreSQL) also switches weather on.
    const weatherTimestamp = typeof req.body.weatherTimestamp === 'string' && req.body.weatherEnabled !== false ? req.body.weatherTimestamp : null;
    params.weather_enabled = Boolean(req.body.weatherEnabled ?? params.weatherEnabled ?? weatherTimestamp);
    params.weatherEnabled = params.weather_enabled;
    params.siteWeatherEnabled = Boolean(req.body.siteWeatherEnabled ?? params.siteWeatherEnabled ?? true);
    if (req.body.outerChannelHs !== undefined || params.outerChannelHs !== undefined) {
      const rawOuterHs = parseFloat(req.body.outerChannelHs ?? params.outerChannelHs);
      params.outerChannelHs = Number.isFinite(rawOuterHs) ? Math.max(0, Math.min(15, rawOuterHs)) : 1.5;
    } else if (params.siteWeatherEnabled === false) {
      params.outerChannelHs = 1.5;
    }
    if (req.body.pipeDiameterOffshore !== undefined) params.pipeDiameterOffshore = req.body.pipeDiameterOffshore;
    if (req.body.pipeDiameterOnshore !== undefined) params.pipeDiameterOnshore = req.body.pipeDiameterOnshore;
    if (req.body.pipeDiameterByLoc !== undefined) params.pipeDiameterByLoc = req.body.pipeDiameterByLoc;
    params.bottomTypeInner = req.body.bottomTypeInner || params.bottomTypeInner || 'mud';
    params.bottomTypeOuter = req.body.bottomTypeOuter || params.bottomTypeOuter || 'mud';
    if (req.body.bottomTypeByLoc !== undefined) params.bottomTypeByLoc = req.body.bottomTypeByLoc;
    params.bathyEngine = req.body.bathyEngine || params.bathyEngine || 'gebco';
    params.maxJettyM = req.body.maxJettyM !== undefined ? (parseFloat(req.body.maxJettyM) || 0) : (params.maxJettyM ?? 0);
    if (req.body.vesselConfig || vesselConfig) params.vesselConfig = req.body.vesselConfig || vesselConfig;
    if (req.body.bulan !== undefined) params.bulan = req.body.bulan;
    if (req.body.weatherMode !== undefined) params.weatherMode = req.body.weatherMode;
    params.trestleFunction = req.body.trestleFunction || params.trestleFunction || 'auto';
    params.pileType = req.body.pileType || params.pileType || 'auto';
    if (req.body.trestleByLoc !== undefined) params.trestleByLoc = req.body.trestleByLoc;
    params.base_year = baseYear;
    if (rawGeo) params.geo = rawGeo;
    params.timeHorizon = timeHorizon || req.body.timeHorizon || params.timeHorizon || undefined;
    if (Array.isArray(demandTimeSeries) && demandTimeSeries.length > 0) {
      params.demandTimeSeries = demandTimeSeries;
    }
    const horizonMeta = resolveHorizonMeta({
      demandTimeSeries,
      timeHorizon: params.timeHorizon,
      horizonDays: req.body.horizonDays ?? params.horizonDays,
      params,
    });
    params.rawHorizonDays = horizonMeta.rawInputDays;
    params.calendarYearDays = horizonMeta.calendarYearDays;
    params.isSubAnnual = horizonMeta.isSubAnnual;
    params.effectiveHorizonDays = horizonMeta.effectiveHorizonDays;
    params.repetitionFactor = horizonMeta.repetitionFactor;
    params.horizonDays = horizonMeta.effectiveHorizonDays;
    if (horizonMeta.isSubAnnual) {
      console.log(`[Horizon D05 & I03] Input ${horizonMeta.rawInputDays} hari (< ${horizonMeta.calendarYearDays} hari) -> direpetisi otomatis menjadi ${horizonMeta.effectiveHorizonDays} hari (faktor ${horizonMeta.repetitionFactor.toFixed(3)}x) untuk output tahunan konsisten.`);
    }

    // Resolusi Cuaca Pesisir Maritim Dinamis (Nearest Point & Worst-Case Time Horizon)
    const { resolveCoastalWeatherSite } = require('../services/coastalWeatherService');
    const coastalWeatherByLoc = {};
    const locWaveHeight = { ...(params.locWaveHeight || {}) };
    const locWindSpeed = { ...(params.locWindSpeed || {}) };
    const allUniqueLocs = [...new Set([...terminals, ...(Array.isArray(locations) ? locations : [])])];

    if (params.bathyEngine === 'batnas') {
      const outOfBatnasLocs = [];
      for (const lName of allUniqueLocs) {
        const g = geoMap[lName];
        const latVal = Number(g?.latitude ?? g?.lat);
        const lonVal = Number(g?.longitude ?? g?.lon);
        if (g && Number.isFinite(latVal) && Number.isFinite(lonVal)) {
          if (!isWithinBatnasBounds(latVal, lonVal)) {
            outOfBatnasLocs.push(`${lName} (${latVal.toFixed(2)}°, ${lonVal.toFixed(2)}°)`);
          }
        }
      }
      if (outOfBatnasLocs.length > 0) {
        const msg = `Lokasi ${outOfBatnasLocs.join(', ')} berada di luar cakupan peta BATNAS (${BATNAS_BOUNDS.minLon}°E–${BATNAS_BOUNDS.maxLon}°E, ${Math.abs(BATNAS_BOUNDS.minLat)}°S–${BATNAS_BOUNDS.maxLat}°N). Harap ganti opsi Batimetri ke GEBCO (Global).`;
        await markCheckpointFailed(req.runKey, new Error(msg));
        return res.status(400).json({ error: msg, code: 'BATNAS_OUT_OF_BOUNDS', outOfBatnasLocs });
      }
    }

    for (const lName of allUniqueLocs) {
      const g = geoMap[lName] || {};
      const cRes = resolveCoastalWeatherSite({
        lat: g.latitude ?? g.lat,
        lon: g.longitude ?? g.lon,
        timeHorizon: params.timeHorizon,
        analysisYear: params.analysis_year || 2026,
        siteWeatherEnabled: params.siteWeatherEnabled,
      });
      coastalWeatherByLoc[lName] = cRes;
      locWaveHeight[lName] = cRes.waveHeightM;
      locWindSpeed[lName] = cRes.windSpeedKnots;
    }
    params.locWaveHeight = locWaveHeight;
    params.locWindSpeed = locWindSpeed;
    params.coastalWeatherByLoc = coastalWeatherByLoc;

    // ======================
    // 2d. Fasilitas Darat Regasifikasi (Modular 2025: Tangki, Regas & Pompa, ORF)
    // Sesuai arsitektur 2025, kalkulasi biaya fasilitas darat dihitung langsung per komponen
    // dari database 2025 (bukan paket gelondongan ORU lama Papua/Nusra).
    // ======================
    let oru = [];
    const oruProvince = resolvedOruProvince;
    const heatingValue = (params.heating_value != null && Number(params.heating_value) > 0)
      ? Number(params.heating_value)
      : ctrlLngCtx.ghvBtuScf;

    // Sinkronisasi Satuan: Frontend mengirim demand dalam satuan MMSCFD.
    // Konversikan MMSCFD -> BBTUD dengan GHV terminal dinamis (tanpa 24.04)
    const demandMmscfd = { ...(demand || {}) };
    const demandBbtud = {};
    for (const [locName, val] of Object.entries(demand || {})) {
      demandBbtud[locName] = parseFloat(((Number(val) * heatingValue) / 1000).toFixed(4));
    }

    // ======================
    // 2c. Weather cache
    // ======================
    let weatherCacheByZone = req.body.weatherCacheByZone || null;
    if (!weatherCacheByZone && weatherTimestamp) {
      try {
        const win = await getWeatherWindow(weatherTimestamp);
        if (!win) {
          return res.status(404).json({ error: 'No 3-hour forecast found for weatherTimestamp.' });
        }
        // Compact aggregate for legacy callers; the window itself is attached non-enumerably so voyage hours use the
        // nearest forecast point per position and elapsed time.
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
      for (const { origin, destination, distanceNm, waypoints, berthOrigin, berthDest } of req.body.spatialWaypoints) {
        if (origin && destination) {
          const entry = { distanceNm, waypoints, berthOrigin, berthDest };
          spatialWaypointsMap.set(`${origin}|${destination}`, entry);
          spatialWaypointsMap.set(`${destination}|${origin}`, entry);
        }
      }
    }

    const useAlnsRouting = Boolean(req.body.useAlnsRouting || req.body.routingAlgorithm === 'alns' || params?.useAlnsRouting);
    const routingAlgorithm = useAlnsRouting ? 'alns' : 'permutation';
    if (params) {
      params.useAlnsRouting = useAlnsRouting;
      params.routingAlgorithm = routingAlgorithm;
    }

    const paramsWithMethod = {
      ...params,
      method,
      numVessels,
      risk: risk || undefined,
      riskSelections: risk?.selections || undefined,
      riskSelectedCodes: Array.isArray(risk?.selectedCodes) ? risk.selectedCodes : (Array.isArray(risk) ? risk : undefined),
      timeHorizon: timeHorizon || undefined,
      demandTimeSeries: demandTimeSeries || undefined,
      lngProperties: lngProperties || undefined,
    };
    const riskSummary = hasRisk ? buildRiskSelectionSummary(risk, riskRows, { weatherEnabled: isHoltropWeatherActive }) : [];

    // Helper: save and respond
    async function saveAndRespond({ resultsObj, topResult, mode, finalNumVessels }) {
      const activeNumVessels = finalNumVessels !== undefined ? finalNumVessels : numVessels;
      const terminalLabel = terminals.length > 1 ? terminals.join(', ') : terminals[0];
      const spatialRoutes = Array.isArray(req.body.spatialWaypoints) ? req.body.spatialWaypoints : [];

      const isHsMode = Boolean(
        topResult?.['Skenario Hub'] ||
        topResult?.['M_Nama Kapal'] ||
        topResult?.method === 'hub-spoke' ||
        params?.method === 'hub-spoke' ||
        method === 'hub-spoke'
      );
      const hubLocation = isHsMode
        ? (topResult?.['Skenario Hub'] || topResult?.hub || topResult?.hubLocation || (Array.isArray(locations) && locations.length > 0 ? locations[locations.length - 1] : null))
        : null;

      // ── Build Report ────────────────────────────────────────────────────────
      const report = {};

      // 1. Onshore Facilities CAPEX breakdown per demand location (Database 2025: Modular Tank, Regas & Pump, ORF)
      const heatingValue = (params.heating_value != null && Number(params.heating_value) > 0)
        ? Number(params.heating_value)
        : ctrlLngCtx.ghvBtuScf;
      const oruCapexItems = [];
      const analysisYear = params.analysis_year || 2025;
      const inflationPct = (params.inflation_rate != null ? Number(params.inflation_rate) * 100 : 2.5);
      const kursTarget = getKursUsdIdr(analysisYear, params.future_kurs || 16500);

      for (const [locName, bbtud] of Object.entries(demandBbtud || {})) {
        const mmscfd = demandMmscfd[locName] != null ? demandMmscfd[locName] : parseFloat((bbtud * 1000 / heatingValue).toFixed(4));
        const province = resolvedOruProvince[locName] || null;
        const peakMmscfd = (params.demandPeak && params.demandPeak[locName]) ? Number(params.demandPeak[locName]) : mmscfd;

        let storageM3 = 500;
        let matchedFeederStore = null;
        if (topResult) {
          for (let fi = 1; fi <= 10; fi++) {
            const fLocMap = topResult[`F${fi}_storage_per_loc`] || topResult[`F${fi}_storage_per_location`];
            if (fLocMap && fLocMap[locName]) { matchedFeederStore = Number(fLocMap[locName]); break; }
            const fComp = topResult[`F${fi}_strategyComparison`];
            if (fComp) {
              const fWin = topResult[`F${fi}_winningStrategy`] || fComp.selected || 'A';
              const fStrat = fComp[`strategy${fWin}`] || fComp.strategyC || fComp.strategyA;
              if (fStrat?.storage_per_loc?.[locName]) { matchedFeederStore = Number(fStrat.storage_per_loc[locName]); break; }
            }
          }
        }
        if (topResult && topResult.storage_per_location && topResult.storage_per_location[locName]) {
          storageM3 = Number(topResult.storage_per_location[locName]);
        } else if (topResult && (topResult.selected_storage || topResult['selected_storage Total']) && locName === (topResult['Skenario Hub'] || topResult.hub)) {
          storageM3 = Number(topResult.selected_storage || topResult['selected_storage Total']);
        } else if (matchedFeederStore != null && matchedFeederStore > 0) {
          storageM3 = matchedFeederStore;
        } else {
          const dailyLngM3 = ((mmscfd * heatingValue) / 1000) / (ctrlLngCtx.mmbtuPerM3 / 1000);
          const rtdVal = Number(topResult?.RTD || 4.5);
          const localHorizon = horizonMeta.effectiveHorizonDays;
          const calYearDaysRef = horizonMeta.calendarYearDays;
          const bufVal = ((params.maintenance_days !== undefined ? Number(params.maintenance_days) : 10) / calYearDaysRef) * rtdVal;
          const unpumpPctRef = Number(params.unpumpable_pct ?? 0.05);
          const fillPctRef = Number(params.filling_pct ?? 0.98);
          const grossPct = (params.useExplicitGrossStoragePct && Number(params.gross_storage_pct) > 1)
            ? Number(params.gross_storage_pct)
            : (1 / Math.max(0.1, fillPctRef - unpumpPctRef));
          storageM3 = Math.max(500, Math.ceil(((dailyLngM3 * rtdVal + bufVal * dailyLngM3) * grossPct) / 500) * 500);
        }

        const tankRes = getTankStorageCapex(storageM3, analysisYear, inflationPct, kursTarget);
        const rpRes = getRegasPumpCapex(peakMmscfd, analysisYear, inflationPct, kursTarget);
        const orfRes = getOrfCapex(peakMmscfd, analysisYear, inflationPct, kursTarget);

        const totalCapexUSD = tankRes.targetCapexUSD + rpRes.targetCapexUSD + orfRes.targetCapexUSD;
        const totalCapexIDR = tankRes.targetCapexIDR + rpRes.targetCapexIDR + orfRes.targetCapexIDR;
        const totalAnnualOpexUSD = tankRes.targetAnnualOpexUSD + rpRes.targetAnnualOpexUSD + orfRes.targetAnnualOpexUSD;
        const totalAnnualOpexIDR = tankRes.targetAnnualOpexIDR + rpRes.targetAnnualOpexIDR + orfRes.targetAnnualOpexIDR;

        oruCapexItems.push({
          locationName: locName,
          province,
          demandBbtud: bbtud,
          demandMmscfd: mmscfd,
          peakMmscfd,
          storageM3,
          tankStorage: tankRes,
          regasPump: rpRes,
          orf: orfRes,
          finalCapexUsd: totalCapexUSD,
          totalCapexIDR,
          totalAnnualOpexUSD,
          totalAnnualOpexIDR,
        });
      }
      if (oruCapexItems.length) report.oruCapex = oruCapexItems;

      // 2. Jetty / coastal infrastructure for all locations
      const allLocationNames = [...new Set([...terminals, ...(Array.isArray(locations) ? locations : [])])];
      const isHubSpokeRun = method === 'hub-spoke' || Boolean(topResult?.['Skenario Hub'] || topResult?.['M_Nama Kapal']);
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
        const allVesselNames = [...new Set(_allResultRows.flatMap(r => {
          const names = [r['Nama Kapal'], r['M_Nama Kapal']];
          for (let i = 1; i <= 10; i++) {
            if (r[`F${i}_Nama Kapal`]) names.push(r[`F${i}_Nama Kapal`]);
            if (r[`V${i}_Nama Kapal`]) names.push(r[`V${i}_Nama Kapal`]);
          }
          return names;
        }).filter(Boolean))];
        const activeBathyEngine = req.body.bathyEngine || req.body.params?.bathyEngine || 'gebco';
        const jettyWhere = { locationName: { in: allLocationNames } };
        if (allVesselNames.length > 0) jettyWhere.vesselName = { in: allVesselNames };
        if (activeBathyEngine) jettyWhere.engineUsed = activeBathyEngine;

        let jettyRows = await prisma.jettyBerthReport.findMany({
          where: jettyWhere,
          orderBy: { updatedAt: 'desc' }
        });

        // Fallback jika belum ada cache dengan engineUsed spesifik ini
        if (jettyRows.length === 0) {
          delete jettyWhere.engineUsed;
          jettyRows = await prisma.jettyBerthReport.findMany({
            where: jettyWhere,
            orderBy: { updatedAt: 'desc' }
          });
          if (jettyRows.length === 0) {
            delete jettyWhere.vesselName;
            jettyRows = await prisma.jettyBerthReport.findMany({
              where: jettyWhere,
              orderBy: { updatedAt: 'desc' }
            });
          }
        }

        // Deduplikasi: Ambil baris paling baru per kombinasi locationName dan vesselName
        const seenJetty = new Set();
        const dedupedJettyRows = [];
        for (const row of jettyRows) {
          const key = `${row.locationName}|${row.vesselName || ''}`;
          if (!seenJetty.has(key)) {
            seenJetty.add(key);
            dedupedJettyRows.push(row);
          }
        }

        const isHubSpokeRun = method === 'hub-spoke' || Boolean(topResult?.['Skenario Hub'] || topResult?.['M_Nama Kapal']);
        const motherVesselName = topResult?.['M_Nama Kapal'] || topResult?.['Nama Kapal'];
        const feederVesselNames = [];
        for (let fi = 1; fi <= 10; fi++) {
          const fName = topResult?.['F' + fi + '_Nama Kapal'];
          if (fName && !feederVesselNames.includes(fName)) feederVesselNames.push(fName);
        }
        const hubLocName = topResult?.['Skenario Hub'] || topResult?.hubLocation || null;

        const filteredJettyRows = dedupedJettyRows.filter(row => {
          if (!isHubSpokeRun) return true;
          const vName = row.vesselName;
          const isMother = vName === motherVesselName;
          const isFeeder = feederVesselNames.includes(vName);
          if (isMother && isFeeder) {
            // Ketika Mother dan Feeder adalah tipe/nama kapal yang sama (e.g. Shinju Maru No. 2),
            // kapal tersebut melayani Terminal Muat, Hub, dan seluruh Spokes
            return row.locationName === terminalLabel || row.locationName === hubLocName || (locations || []).includes(row.locationName);
          }
          if (isMother) {
            // Kapal Mother hanya berlayar antara Terminal Pemuat dan Terminal Hub
            return row.locationName === terminalLabel || row.locationName === hubLocName;
          }
          if (isFeeder) {
            // Kapal Feeder hanya berlayar antara Terminal Hub dan Spoke
            // Di lokasi Hub, dermaga/jetty disatukan mengikuti kapal dengan draft terbesar (Mother Vessel)
            if (row.locationName === hubLocName) return false;
            return (locations || []).includes(row.locationName);
          }
          return true;
        });

        // Pastikan topResult memiliki berthData yang terpadu
        if (topResult && !topResult.berthData) {
          const bData = {};
          if (topResult.M_berthData) Object.assign(bData, topResult.M_berthData);
          for (let fi = 1; fi <= 10; fi++) {
            const fb = topResult[`F${fi}_berthData`];
            if (fb) {
              for (const [k, v] of Object.entries(fb)) {
                if (k === hubLocName && bData[hubLocName]) continue;
                if (!bData[k]) bData[k] = v;
              }
            }
          }
          // Fallback dari dedupedJettyRows jika berthData belum ada
          if (Object.keys(bData).length === 0 && Array.isArray(dedupedJettyRows)) {
            for (const r of dedupedJettyRows) {
              if (r.locationName && !bData[r.locationName]) {
                bData[r.locationName] = {
                  locationName: r.locationName,
                  jettyM: r.jettyM,
                  berthDepth: r.berthDepth,
                  landKm: r.landKm,
                  berthLat: r.berthLat,
                  berthLon: r.berthLon,
                  origLat: r.origLat,
                  origLon: r.origLon,
                  shoreLat: r.shoreLat,
                  shoreLon: r.shoreLon,
                };
              }
            }
          }
          if (Object.keys(bData).length > 0) {
            topResult.berthData = bData;
          }
        }

        report.jetty = filteredJettyRows.map(row => {
          const locBottomType = req.body.bottomTypeByLoc?.[row.locationName];
          const bInner = locBottomType?.inner || req.body.bottomTypeInner || 'mud';
          const bOuter = locBottomType?.outer || req.body.bottomTypeOuter || 'mud';
          const berthPianc = calculatePiancUKC({
            draft: row.draft || topResult?.['Draft (m)'] || 5.0,
            isAtBerth: true,
            bottomTypeInner: bInner,
            bottomTypeOuter: bOuter
          });
          const isMother = isHubSpokeRun && row.vesselName === motherVesselName;
          const isFeeder = isHubSpokeRun && feederVesselNames.includes(row.vesselName);
          let vesselRole = 'Armada LNGC';
          if (isMother) vesselRole = 'Mother Vessel (Trunk)';
          else if (isFeeder) vesselRole = 'Feeder Vessel (Spoke)';

          return {
            locationName: row.locationName,
            vesselName: row.vesselName,
            vesselRole,
            isMother,
            isFeeder,
            landKm: row.landKm,
            jettyM: row.jettyM,
            berthDepth: row.berthDepth,
            berthLat: row.berthLat,
            berthLon: row.berthLon,
            origLat: row.origLat,
            origLon: row.origLon,
            shoreLat: row.shoreLat,
            shoreLon: row.shoreLon,
            safeDepth: berthPianc.safeDepth,
            requiredDepth: berthPianc.safeDepth,
            ukcPercent: berthPianc.ukcPercent,
            ukcMeters: berthPianc.ukcMeters,
            piancCategory: berthPianc.category,
            engineUsed: row.engineUsed,
            accessReduced: !!row.accessReduced,
            maxJettyExceeded: !!row.maxJettyExceeded,
            coastalWeather: coastalWeatherByLoc[row.locationName] || null,
          };
        });
      } catch (err) { console.error('[Report] Gagal generate jetty array:', err.message); }

      // 3. Sea passage profiles from SpatialRouteCache
      let activeSeaPassageRoutes = spatialRoutes;
      if ((!activeSeaPassageRoutes || activeSeaPassageRoutes.length === 0) && topResult) {
        // Fallback otomatis ke routeLegs dari topResult jika spatialWaypoints tidak dikirim dari UI
        let candidateLegs = [];
        if (isHubSpokeRun) {
          candidateLegs = (topResult.M_routeLegs || []).concat(topResult.F1_routeLegs || []);
          for (let fi = 2; fi <= 10; fi++) {
            if (topResult[`F${fi}_routeLegs`]) candidateLegs = candidateLegs.concat(topResult[`F${fi}_routeLegs`]);
          }
        } else if (topResult.routeLegs && Array.isArray(topResult.routeLegs) && topResult.routeLegs.length > 0) {
          candidateLegs = topResult.routeLegs;
        } else {
          const mvLegs = [];
          for (let vi = 1; vi <= 10; vi++) {
            if (Array.isArray(topResult[`V${vi}_routeLegs`])) mvLegs.push(...topResult[`V${vi}_routeLegs`]);
          }
          candidateLegs = mvLegs.length > 0 ? mvLegs : (topResult.legs || []);
        }
        if (Array.isArray(candidateLegs) && candidateLegs.length > 0) {
          activeSeaPassageRoutes = candidateLegs.map(l => ({
            origin: l.origin,
            destination: l.dest || l.destination,
            distanceNm: l.dist || l.distanceNm || 0,
            waypoints: l.waypoints || [],
            weatherCorridor: l.weatherCorridor || [],
            governingSegment: l.governingSegment || null,
            fullWeatherCells: l.fullWeatherCells || null,
            totalRealSegments: l.totalRealSegments || null
          }));
        }
      }

      if (activeSeaPassageRoutes && activeSeaPassageRoutes.length > 0) {
        const topDraft = topResult?.['Draft (m)'] ?? null;
        const seaPassage = [];
        const runExtra = {
          bathyEngine: req.body.bathyEngine || req.body.params?.bathyEngine || 'gebco',
          maxJettyM: req.body.maxJettyM || 0,
          clearancePx: req.body.clearancePx != null ? Number(req.body.clearancePx) : 0,
          landCostPerM: req.body.landCostPerM != null ? Number(req.body.landCostPerM) : 1,
          jettyCostPerM: req.body.jettyCostPerM != null ? Number(req.body.jettyCostPerM) : 1,
          speedKts: topResult?.['Kecepatan (knot)'] || topResult?.speedKnot,
          bottomTypeInner: req.body.bottomTypeInner || req.body.params?.bottomTypeInner,
          bottomTypeOuter: req.body.bottomTypeOuter || req.body.params?.bottomTypeOuter,
        };

        for (const leg of activeSeaPassageRoutes) {
          const { origin, destination, distanceNm } = leg;
          let minDepth = null, maxDepth = null, ihoZones = null;
          try {
            const vName = topResult?.['Nama Kapal'] || topResult?.vesselName || 'Unknown';
            const cacheKey = makeRouteKey(origin, destination, topDraft, vName, runExtra);
            const legacyCacheKey = makeLegacyRouteKey(origin, destination, topDraft, vName, runExtra);
            let cached = await prisma.spatialRouteCache.findFirst({
              where: { routeKey: { in: [cacheKey, legacyCacheKey] } },
            });
            if (!cached && topDraft != null) {
              const numDraft = parseFloat(topDraft);
              cached = await prisma.spatialRouteCache.findFirst({
                where: {
                  OR: [
                    { origin, destination },
                    { origin: destination, destination: origin }
                  ],
                  draft: numDraft,
                  engineUsed: runExtra.bathyEngine,
                },
                orderBy: { createdAt: 'desc' }
              });
              if (!cached) {
                cached = await prisma.spatialRouteCache.findFirst({
                  where: {
                    OR: [
                      { origin, destination },
                      { origin: destination, destination: origin }
                    ],
                    draft: numDraft,
                    ...LAYER1_ONLY,
                  },
                  orderBy: { createdAt: 'desc' }
                });
              }
              if (!cached) {
                cached = await prisma.spatialRouteCache.findFirst({
                  where: {
                    OR: [
                      { origin, destination },
                      { origin: destination, destination: origin }
                    ],
                    ...LAYER1_ONLY,
                  },
                  orderBy: { createdAt: 'desc' }
                });
              }
            }
            if (cached) {
              minDepth = cached.minDepth;
              maxDepth = cached.maxDepth;
              ihoZones = Array.isArray(cached.weatherZones) ? cached.weatherZones : null;
              if ((!leg.waypoints || leg.waypoints.length < 2) && Array.isArray(cached.waypoints) && cached.waypoints.length >= 2) {
                leg.waypoints = cached.waypoints;
              }
            }
          } catch (_) { }
          // Hitung UKC Standar PIANC (Option 1: Batas Atas Murni)
          let legMaxWave = 0;
          if (ihoZones && Array.isArray(ihoZones) && weatherCacheByZone) {
            for (const z of ihoZones) {
              if (weatherCacheByZone[z] && weatherCacheByZone[z].wave > legMaxWave) {
                legMaxWave = weatherCacheByZone[z].wave;
              }
            }
          }
          const isTraversingOpenSea = (ihoZones && ihoZones.length > 0) || (legMaxWave > 1.0);
          const topSpeed = topResult?.['Kecepatan (knot)'] || topResult?.speedKnot || 12;
          const locBottomType = req.body.bottomTypeByLoc?.[destination] || req.body.bottomTypeByLoc?.[origin];
          const bInner = locBottomType?.inner || req.body.bottomTypeInner || 'mud';
          const bOuter = locBottomType?.outer || req.body.bottomTypeOuter || 'mud';
          const isSiteWxOff = (req.body.siteWeatherEnabled === false) || (params.siteWeatherEnabled === false);
          const userOuterHs = (req.body.outerChannelHs ?? params.outerChannelHs) !== undefined
            ? Math.max(0, Math.min(15, parseFloat(req.body.outerChannelHs ?? params.outerChannelHs) || 1.5))
            : 1.5;
          const piancSea = calculatePiancUKC({
            draft: topDraft,
            speedKts: topSpeed,
            hs: isSiteWxOff ? userOuterHs : (isTraversingOpenSea ? (legMaxWave > 0 ? legMaxWave : userOuterHs) : Math.min(1.0, legMaxWave || 0.5)),
            isAtBerth: false,
            isOuterChannel: isSiteWxOff || isTraversingOpenSea,
            bottomTypeInner: bInner,
            bottomTypeOuter: bOuter
          });
          const requiredDepth = piancSea.safeDepth;
          let legCorridor = leg.weatherCorridor || null;
          let legGoverning = leg.governingSegment || null;
          let legFullCells = leg.fullWeatherCells || null;
          let legTotalReal = leg.totalRealSegments || null;
          // Layer 2 (window cuaca 3-jam tersedia): SELALU hitung ulang koridor dengan field agar
          // Hs/angin/kelas-site per-segmen = cuaca 3-jam yang dipakai Layer 2, bukan koridor historis yang mungkin ter-cache.
          const wField = weatherCacheByZone?.field || null;
          if ((wField || !legCorridor || !legFullCells) && Array.isArray(leg.waypoints) && leg.waypoints.length >= 2) {
            try {
              const ca = analyzeRouteCorridor(leg.waypoints, topDraft, topSpeed, {
                originName: origin,
                destName: destination,
                bottomTypeInner: bInner,
                bottomTypeOuter: bOuter,
                siteWeatherEnabled: req.body.siteWeatherEnabled !== false,
                outerChannelHs: req.body.outerChannelHs ?? params.outerChannelHs,
                weatherEnabled: req.body.weather_enabled === true || req.body.weatherEnabled === true,
                weatherField: wField,
                timeHorizon: req.body.timeHorizon,
                analysisYear: req.body.analysisYear || 2026,
                routeMinDepth: minDepth,
                routeMaxDepth: maxDepth
              });
              legCorridor = ca.corridor;
              legGoverning = ca.governing;
              legFullCells = ca.fullWeatherCells;
              legTotalReal = ca.totalRealSegments;
            } catch (_) { }
          }
          // Evaluasi Kelayakan Navigasi Terintegrasi: Jika koridor multi-segmen tersedia, kelayakan ditentukan oleh seluruh segmen koridor
          // (menghindari kerancuan titik kolam dermaga terlindung yang salah dibandingkan dengan kriteria laut lepas terbuka)
          const safe = (Array.isArray(legCorridor) && legCorridor.length > 0)
            ? legCorridor.every(s => s.depthStatus !== 'RAWAN_KANDAS')
            : ((maxDepth != null && requiredDepth != null) ? (maxDepth <= requiredDepth) : null);
          const realSegCount = legTotalReal
            || (legFullCells ? legFullCells.length : null)
            || (Array.isArray(legCorridor) ? legCorridor.reduce((sum, c) => sum + (c.cellsCount || 1), 0) : 0);

          seaPassage.push({
            origin,
            destination,
            distanceNm,
            requiredDepth,
            minDepth,
            maxDepth,
            safe,
            ihoZones,
            ukcPercent: piancSea.ukcPercent,
            ukcMeters: piancSea.ukcMeters,
            piancCategory: piancSea.category,
            ratio: piancSea.ratio,
            weatherCorridor: legCorridor,
            governingSegment: legGoverning,
            fullWeatherCells: legFullCells,
            totalRealSegments: realSegCount
          });
        }
        report.seaPassage = seaPassage;
      }

      // 4. Weather zones and per-segment speed effects
      if (weatherCacheByZone && (req.body.bulan || weatherTimestamp)) {
        const zoneData = {};
        for (const [zone, wx] of Object.entries(weatherCacheByZone)) {
          zoneData[zone] = { waveMax: wx.wave, windMax: wx.wind };
        }
        const legsWithWaypoints = activeSeaPassageRoutes.filter(
          leg => Array.isArray(leg.waypoints) && leg.waypoints.length >= 2,
        );
        let segmentEffects = [];
        if (legsWithWaypoints.length && topResult) {
          const topVesselName = topResult['Nama Kapal'];
          const topVessel = vessels.find(v => v.name === topVesselName);
          if (topVessel) {
            try {
              const effects = await computeWeatherLegReport(legsWithWaypoints, topVessel, weatherCacheByZone, {
                weatherEnabled: req.body.weather_enabled === true || req.body.weatherEnabled === true,
                siteWeatherEnabled: req.body.siteWeatherEnabled !== false,
                outerChannelHs: req.body.outerChannelHs ?? params.outerChannelHs,
                timeHorizon: req.body.timeHorizon,
                analysisYear: req.body.analysisYear,
                bottomTypeInner: req.body.bottomTypeInner,
                bottomTypeOuter: req.body.bottomTypeOuter,
              });
              segmentEffects = effects.filter(s => s.zonesAffected && s.zonesAffected.length > 0);
            } catch (_) { }
          }
        }
        report.weather = {
          timestamp: weatherTimestamp || null,
          bulan: req.body.bulan || null,
          year: weatherTimestamp ? null : params.analysis_year,
          regionCount: weatherCacheByZone.field ? weatherCacheByZone.field.points : Object.keys(weatherCacheByZone).length,
          zones: zoneData,
          segmentEffects,
        };
      }

      // 5. Reference Cases Optimizer & Comparative Evaluation (RC-1 s/d RC-4) per destination location
      // ── ENRICH TOPRESULT & ALL RESULTS WITH FULL LNGC TECHNICAL SPECS ────────
      let vesselSpecs = null;
      if (topResult) {
        enrichRowWithVesselSpecs(topResult, lngcDatabase);
        vesselSpecs = topResult.vesselSpecs;
      }
      if (Array.isArray(resultsObj)) {
        resultsObj.forEach(r => enrichRowWithVesselSpecs(r, lngcDatabase));
      } else if (resultsObj && typeof resultsObj === 'object') {
        Object.values(resultsObj).forEach(val => {
          if (Array.isArray(val)) val.forEach(r => enrichRowWithVesselSpecs(r, lngcDatabase));
        });
      }

      // 5. Reference Cases Optimizer & Comparative Evaluation (RC-1 s/d RC-4) per destination location
      const refCasesPerLoc = [];
      const demandLocs = Array.isArray(locations) ? locations : [];
      const heatingVal = (params.heating_value != null && Number(params.heating_value) > 0)
        ? Number(params.heating_value)
        : ctrlLngCtx.ghvBtuScf;
      const targetYr = params.analysis_year || params.targetYear || 2026;
      const projYrs = params.Penyaluran || 20;
      const futKurs = params.futureKurs || params.kurs || 16500;
      const futInf = typeof params.futureInflationPct === 'number'
        ? params.futureInflationPct
        : (params.inflation_rate != null ? Number(params.inflation_rate) * 100 : 2.5);

      const horizonMetaRef = resolveHorizonMeta({
        demandTimeSeries,
        timeHorizon: timeHorizon || req.body.timeHorizon,
        horizonDays: req.body.horizonDays ?? params.horizonDays,
        params,
      });
      const horizonDays = horizonMetaRef.effectiveHorizonDays;
      const calendarYearDaysRef = horizonMetaRef.calendarYearDays;

      const activeVesselName = vesselSpecs?.name || (topResult ? (topResult['Nama Kapal'] || topResult.vesselName) : 'Shinju Maru No. 2');
      const activeVesselCap = vesselSpecs?.capacityM3 || (topResult ? Number(topResult['Kapasitas Kapal (m3)'] || topResult['Kapasitas (m3)'] || 2536) : 2536);
      const activeVesselDraft = vesselSpecs?.draft || (topResult ? Number(topResult['Draft (m)'] || 4.2) : 4.2);
      const activeVesselTransferRate = vesselSpecs?.transferRateM3H || (topResult ? Number(topResult['Transfer Rate (m3/h)'] || topResult.transferRateM3H || 1000) : 1000);

      for (const locName of demandLocs) {
        const isThisLocHub = isHsMode && (locName === hubLocation);

        // Alokasikan spesifikasi kapal sesuai peran dermaga (Mother di Hub vs Feeder di Spoke vs Multi-Kapal)
        let locVesselName = activeVesselName;
        let locVesselCap = activeVesselCap;
        let locVesselDraft = activeVesselDraft;
        let locVesselTransferRate = activeVesselTransferRate;

        if (isThisLocHub) {
          locVesselName = topResult?.['M_Nama Kapal'] || locVesselName;
          locVesselCap = Number(topResult?.['M_Kapasitas Kapal (m3)'] || locVesselCap);
          locVesselDraft = Number(topResult?.['M_Draft (m)'] || locVesselDraft);
          locVesselTransferRate = Number(topResult?.['M_Transfer Rate (m3/h)'] || locVesselTransferRate);
        } else if (isHsMode) {
          let matchedFeederIdx = 1;
          for (let fi = 1; fi <= 10; fi++) {
            const fSpokes = String(topResult?.[`F${fi}_Spokes`] || '');
            if (fSpokes && fSpokes.includes(locName)) {
              matchedFeederIdx = fi;
              break;
            }
          }
          locVesselName = topResult?.[`F${matchedFeederIdx}_Nama Kapal`] || topResult?.['F1_Nama Kapal'] || locVesselName;
          locVesselCap = Number(topResult?.[`F${matchedFeederIdx}_Kapasitas Kapal (m3)`] || topResult?.['F1_Kapasitas Kapal (m3)'] || locVesselCap);
          locVesselDraft = Number(topResult?.[`F${matchedFeederIdx}_Draft (m)`] || topResult?.['F1_Draft (m)'] || locVesselDraft);
          locVesselTransferRate = Number(topResult?.[`F${matchedFeederIdx}_Transfer Rate (m3/h)`] || topResult?.['F1_Transfer Rate (m3/h)'] || locVesselTransferRate);
        } else if (Number(topResult?.numVessels || params?.numVessels) > 1 || topResult?.['V1_Nama Kapal']) {
          for (let vi = 1; vi <= 10; vi++) {
            const vSpokes = String(topResult?.[`V${vi}_Spokes`] || '');
            if (vSpokes && vSpokes.includes(locName)) {
              locVesselName = topResult?.[`V${vi}_Nama Kapal`] || locVesselName;
              locVesselCap = Number(topResult?.[`V${vi}_Kapasitas Kapal (m3)`] || locVesselCap);
              locVesselDraft = Number(topResult?.[`V${vi}_Draft (m)`] || locVesselDraft);
              locVesselTransferRate = Number(topResult?.[`V${vi}_Transfer Rate (m3/h)`] || locVesselTransferRate);
              break;
            }
          }
        }

        const bbtud = demandBbtud ? demandBbtud[locName] : 0;
        const mmscfd = demandMmscfd && demandMmscfd[locName] != null
          ? demandMmscfd[locName]
          : parseFloat(((bbtud || 1) * 1000 / heatingVal).toFixed(4));

        const bData = topResult?.berthData?.[locName];
        const jInfo = (report.jetty || []).find(j => j.locationName === locName && j.vesselName === locVesselName)
          || (report.jetty || []).find(j => j.locationName === locName);

        const wDepth = bData && bData.berthDepth != null ? Math.abs(bData.berthDepth) : (jInfo && jInfo.berthDepth != null ? Math.abs(jInfo.berthDepth) : 8);
        const tLen = bData && bData.jettyM != null ? bData.jettyM : (jInfo && jInfo.jettyM != null ? jInfo.jettyM : 300);
        const onMeters = bData && typeof bData.landKm === 'number' ? bData.landKm * 1000 : (jInfo && typeof jInfo.landKm === 'number' ? jInfo.landKm * 1000 : 5000);
        const peakMmscfd = peakDemandMmscfdMap[locName] || mmscfd;
        // D06: Tangki darat memakai beban RATA-RATA siklus RTD; ORF & Regas Pump pakai Peak
        const dailyLngM3 = ((mmscfd * (heatingVal || ctrlLngCtx.ghvBtuScf)) / 1000) / (ctrlLngCtx.mmbtuPerM3 / 1000);
        const rtdVal = Number(topResult?.RTD || topResult?.['RTD'] || 4.5);
        const bufferDayVal = ((params.maintenance_days !== undefined ? Number(params.maintenance_days) : 10) / (calendarYearDaysRef || 365)) * rtdVal;
        const unpumpPctRC = (params.unpumpable_pct != null && Number.isFinite(Number(params.unpumpable_pct))) ? Number(params.unpumpable_pct) : 0.05;
        const fillPctRC = (params.filling_pct != null && Number.isFinite(Number(params.filling_pct)) && Number(params.filling_pct) > 0) ? Number(params.filling_pct) : 0.98;
        const grossPct = (params.useExplicitGrossStoragePct && Number(params.gross_storage_pct) > 1)
          ? Number(params.gross_storage_pct)
          : (1 / Math.max(0.1, fillPctRC - unpumpPctRC));

        // Tangki: jika lokasi adalah Terminal Hub, gunakan kapasitas tangki Hub dari Skenario Terpilih (misal 5,500 m³), bukan hitungan lokal 2,500 m³!
        let matchedFeederStoreRC = null;
        if (topResult && !isThisLocHub) {
          for (let fi = 1; fi <= 10; fi++) {
            const fLocMap = topResult[`F${fi}_storage_per_loc`] || topResult[`F${fi}_storage_per_location`];
            if (fLocMap && fLocMap[locName]) { matchedFeederStoreRC = Number(fLocMap[locName]); break; }
            const fComp = topResult[`F${fi}_strategyComparison`];
            if (fComp) {
              const fWin = topResult[`F${fi}_winningStrategy`] || fComp.selected || 'A';
              const fStrat = fComp[`strategy${fWin}`] || fComp.strategyC || fComp.strategyA;
              if (fStrat?.storage_per_loc?.[locName]) { matchedFeederStoreRC = Number(fStrat.storage_per_loc[locName]); break; }
            }
          }
        }
        let storeM3 = 1000;
        if (isThisLocHub) {
          storeM3 = Number(
            topResult?.selected_storage ||
            topResult?.['selected_storage Total'] ||
            topResult?.['M_selected_storage Total'] ||
            topResult?.storage_per_location?.[locName] ||
            5500
          );
        } else if (topResult?.storage_per_location && topResult.storage_per_location[locName]) {
          storeM3 = Number(topResult.storage_per_location[locName]);
        } else if (matchedFeederStoreRC != null && matchedFeederStoreRC > 0) {
          storeM3 = matchedFeederStoreRC;
        } else {
          storeM3 = Math.max(1000, Math.ceil(((dailyLngM3 * rtdVal + bufferDayVal * dailyLngM3) * grossPct) / 500) * 500);
        }
        const locPipeConfig = (req.body.pipeDiameterByLoc && req.body.pipeDiameterByLoc[locName])
          || (params.pipeDiameterByLoc && params.pipeDiameterByLoc[locName])
          || {};

        let offshorePipeDia = locPipeConfig.offshore !== undefined
          ? locPipeConfig.offshore
          : (req.body.pipeDiameterOffshore ?? params.pipeDiameterOffshore ?? req.body.offshorePipelineDiameterInch);
        if (offshorePipeDia !== 'auto' && offshorePipeDia != null && !isNaN(parseFloat(offshorePipeDia))) {
          offshorePipeDia = Math.max(0.01, parseFloat(offshorePipeDia));
        }
        let onshorePipeDia = locPipeConfig.onshore !== undefined
          ? locPipeConfig.onshore
          : (req.body.pipeDiameterOnshore ?? params.pipeDiameterOnshore ?? req.body.onshorePipelineDiameterInch);
        if (onshorePipeDia !== 'auto' && onshorePipeDia != null && !isNaN(parseFloat(onshorePipeDia))) {
          onshorePipeDia = Math.max(0.01, parseFloat(onshorePipeDia));
        }
        const isWeatherActive = Boolean(req.body.weatherEnabled ?? params.weatherEnabled);
        const isSiteWeatherActive = req.body.siteWeatherEnabled !== undefined
          ? Boolean(req.body.siteWeatherEnabled)
          : (params.siteWeatherEnabled !== undefined ? Boolean(params.siteWeatherEnabled) : true);

        const targetLat = bData?.berthLat ?? bData?.origLat ?? jInfo?.berthLat ?? jInfo?.origLat ?? geoMap[locName]?.latitude;
        const targetLon = bData?.berthLon ?? bData?.origLon ?? jInfo?.berthLon ?? jInfo?.origLon ?? geoMap[locName]?.longitude;
        const locCoastalWeather = resolveCoastalWeatherSite({
          lat: targetLat,
          lon: targetLon,
          timeHorizon: params.timeHorizon,
          analysisYear: targetYr,
          siteWeatherEnabled: isSiteWeatherActive,
        });

        const effectiveSiteWeatherActive = isSiteWeatherActive && !locCoastalWeather.outOfSeaCoverage && locCoastalWeather.siteWeatherEnabled !== false;
        let locWaveHeight = effectiveSiteWeatherActive ? locCoastalWeather.waveHeightM : 0;
        let locWindSpeed = effectiveSiteWeatherActive ? locCoastalWeather.windSpeedKnots : 0;
        if (!isSiteWeatherActive && !locCoastalWeather.outOfSeaCoverage && jInfo) {
          if (jInfo.waveHeight != null) locWaveHeight = jInfo.waveHeight;
          if (jInfo.windSpeed != null) locWindSpeed = jInfo.windSpeed;
        }

        const locTrestleConfig = (req.body.trestleByLoc && req.body.trestleByLoc[locName])
          || (params.trestleByLoc && params.trestleByLoc[locName])
          || {};

        const userTrestleFunction = locTrestleConfig.trestleFunction
          || req.body.trestleFunction
          || req.body.params?.trestleFunction
          || 'auto';

        const userPileType = locTrestleConfig.pileType
          || req.body.pileType
          || req.body.params?.pileType
          || 'auto';

        try {
          const comparison = evaluateAllReferenceCases({
            demandMmscfd: mmscfd,
            peakDemandMmscfd: peakMmscfd,
            demandBbtud: bbtud,
            heatingValue: heatingVal,
            storageVolumeM3: storeM3,
            vesselName: locVesselName,
            vesselCapacityM3: locVesselCap,
            vesselDraft: locVesselDraft,
            vesselTransferRateM3H: locVesselTransferRate,
            waterDepthM: wDepth,
            trestleLengthM: tLen,
            onshorePipelineMeters: onMeters,
            offshorePipelineDiameterInch: offshorePipeDia,
            onshorePipelineDiameterInch: onshorePipeDia,
            trestleFunction: userTrestleFunction,
            pileType: userPileType,
            weatherEnabled: effectiveSiteWeatherActive,
            waveHeightM: locWaveHeight,
            windSpeedKnots: locWindSpeed,
            siteCondition: effectiveSiteWeatherActive ? locCoastalWeather.siteKey : 'BASE',
            coastalWeather: locCoastalWeather,
            targetYear: targetYr,
            projectYears: projYrs,
            futureKurs: futKurs,
            futureInflationPct: futInf,
            horizonDays,
            calendarYearDays: calendarYearDaysRef,
            terminalName: terminals[0],
            impactCapex: topResult?.riskImpacts?.impact_capex_start || 0,
            impactOpex: topResult?.riskImpacts?.impact_opex_start || 0,
          });

          const slopeRatio = tLen > 0 ? (wDepth / tLen) : 0;
          const slopeTanTheta = slopeRatio.toFixed(4);
          const slopeAngleDegExact = Math.atan(slopeRatio) * (180 / Math.PI);
          const slopeAngleDeg = slopeAngleDegExact.toFixed(2);
          const recTrestle = comparison?.recommendedCase?.items?.trestle;
          const locAnnualMmbtu = Math.round(((bbtud ? bbtud * 1000 : mmscfd * heatingVal) * horizonDays));
          refCasesPerLoc.push({
            locationName: locName,
            demandBbtud: bbtud,
            demandMmscfd: mmscfd,
            peakDemandMmscfd: peakMmscfd,
            annualMmbtu: locAnnualMmbtu,
            storageVolumeM3: storeM3,
            waterDepthM: wDepth,
            trestleLengthM: tLen,
            onshorePipelineMeters: onMeters,
            offshorePipelineDiameterInch: comparison?.recommendedCase?.sizingParameters?.offshoreDiameterInch || (typeof offshorePipeDia === 'number' ? offshorePipeDia : null),
            onshorePipelineDiameterInch: comparison?.recommendedCase?.sizingParameters?.onshoreDiameterInch || (typeof onshorePipeDia === 'number' ? onshorePipeDia : null),
            pipelineDiameterDesc: comparison?.recommendedCase?.sizingParameters?.pipelineDiameterDesc || comparison?.recommendedCase?.items?.orfFacility?.pipelineDiameterDesc || null,
            pipeCount: comparison?.recommendedCase?.sizingParameters?.pipeCount || comparison?.recommendedCase?.items?.orfFacility?.pipeCount || 1,
            isCappedAtMax: comparison?.recommendedCase?.sizingParameters?.isCappedAtMax || comparison?.recommendedCase?.items?.orfFacility?.isCappedAtMax || false,
            isAutoOffshoreDiameter: offshorePipeDia === 'auto' || !offshorePipeDia,
            isAutoOnshoreDiameter: onshorePipeDia === 'auto' || !onshorePipeDia,
            trestleFunction: recTrestle?.trestleFunction || (userTrestleFunction !== 'auto' ? userTrestleFunction : 'Vehicle / Road + Pipe'),
            pileType: recTrestle?.pileType || (userPileType !== 'auto' ? userPileType : 'Concrete Spun Pile K-600'),
            isAutoTrestleFunction: userTrestleFunction === 'auto' || !userTrestleFunction,
            isAutoPileType: userPileType === 'auto' || !userPileType,
            slopeTanTheta,
            slopeAngleDeg,
            slopeAngleDegExact,
            horizonDays,
            coastalWeather: locCoastalWeather,
            activeVesselName: locVesselName,
            activeVesselCap: locVesselCap,
            activeVesselDraft: locVesselDraft,
            activeVesselTransferRate: locVesselTransferRate,
            isHub: isThisLocHub,
            hubLocation: hubLocation,
            comparison,
          });
        } catch (errRef) {
          console.error(`[ReferenceCase] Gagal evaluasi untuk ${locName}:`, errRef.message);
        }
      }

      if (refCasesPerLoc.length > 0) {
        report.referenceCases = refCasesPerLoc;
      }

      // 6. Port Operations Breakdown (Berth, Unberth, Pre-Cargo, Cargo Transfer, Post-Cargo for RC1-RC4)
      if (topResult?.portStaySummary || topResult?.portCallsBreakdown) {
        report.portOperations = {
          portStaySummary: topResult.portStaySummary,
          portCallsBreakdown: topResult.portCallsBreakdown,
          vesselSizeClass: topResult.portStaySummary?.vesselSizeClass,
          cappedVesselPumpRateM3H: topResult.portStaySummary?.cappedVesselPumpRateM3H,
        };
      }

      // 7. Standalone Marine Fuel Engine & Thermodynamic Analysis (Dual Unit Cost & Cargo Balance)
      if (topResult?.fuelAnalysis) {
        report.fuelAnalysis = topResult.fuelAnalysis;
      }
      if (topResult?.crfSummary) {
        report.crfSummary = topResult.crfSummary;
      }
      report.horizonMeta = horizonMeta;
      if (topResult?.optimizationPolicy) {
        report.optimizationPolicy = topResult.optimizationPolicy;
      }
      if (topResult?.maintenanceSchedule) {
        report.maintenanceSchedule = topResult.maintenanceSchedule;
      }
      if (isHoltropWeatherActive && hasRisk) {
        report.w01WeatherProtection = {
          active: true,
          excludedCodes: ['R22'],
          note: 'R22 otomatis dikecualikan dari Risk Matrix karena Holtrop Speed Loss cuaca aktif.',
        };
      }
      if (userNumVessels >= 4) {
        report.fleetWarning = `Mode Manual ${userNumVessels} kapal/feeder dijalankan: waktu tunggu optimasi lebih lama namun seluruh partisi tetap diproses tanpa error.`;
      }

      // ── LOG DETAIL TRANSPARAN KE TERMINAL BACKEND ────────────────────────────
      console.log('\n' + '═'.repeat(110));
      console.log('       🚢 ENERGIS SUPPLY CHAIN ENGINE: OPTIMASI LOGISTIK & INFRASTRUKTUR TERMINAL');
      console.log('═'.repeat(110));

      if (topResult) {
        const v = topResult.vesselSpecs || {};
        console.log(`\n[1] ARMADA LNGC TERPILIH (SKENARIO OPTIMAL):`);
        console.log(`   • Nama Kapal          : ${v.name || topResult['Nama Kapal'] || topResult.vesselName || 'LNGC'}`);
        console.log(`   • Kapasitas / Bobot   : ${(v.capacityM3 || topResult['Kapasitas (m3)'] || topResult['Kapasitas Kapal (m3)'] || 0).toLocaleString()} m³ | DWT: ${v.dwt ? v.dwt.toLocaleString() + ' ton' : '-'} | GT: ${v.gt ? v.gt.toLocaleString() : '-'}`);
        console.log(`   • Dimensi Utama       : LOA ${v.loa || '-'} m | LPP ${v.lpp || topResult['LPP (m)'] || '-'} m | Lebar ${v.beam || '-'} m | Draft ${v.draft || topResult['Draft (m)'] || '-'} m`);
        console.log(`   • Performa Kapal      : Kecepatan ${v.speedKnot || topResult['Kecepatan (knot)'] || topResult['Speed (knot)'] || '-'} knot | BOR: ${v.borPctDay || '-'} %/hari | Propulsi: ${v.propulsion || 'Mekanis'} (Tahun: ${v.builtYear || '-'})`);
        console.log(`   • Konsumsi BBM        : Layar ${v.voyageTonPerDay ? v.voyageTonPerDay.toFixed(2) : '-'} ton/hari | Ballast ${v.ballastTonPerDay ? v.ballastTonPerDay.toFixed(2) : '-'} ton/hari | Sandar ${v.berthTonPerDay ? v.berthTonPerDay.toFixed(2) : '-'} ton/hari`);
        console.log(`   • Transfer Rate Pompa : ${v.transferRateM3H || '-'} m³/jam`);
        console.log(`   • Sewa Kapal (Charter): $${v.rentPerDayUSD ? Math.round(v.rentPerDayUSD).toLocaleString() : '-'} USD/hari (Nilai Aset: $${v.capexUSD ? (v.capexUSD / 1e6).toFixed(2) + 'M USD' : '-'})`);
        console.log(`   • Total Cost Rantai   : $${Number(topResult['Total Cost USD/MMBTU'] || topResult['Total Cost (USD/MMBTU)'] || 0).toFixed(4)} / MMBTU`);
        console.log(`   • Total CAPEX Rantai  : $${Number(topResult['Total CAPEX (USD)'] || 0).toLocaleString()} USD`);
        console.log(`   • Total OPEX Rantai   : $${Number(topResult['Total OPEX (USD/year)'] || 0).toLocaleString()} USD/${horizonDays >= 365 ? 'tahun' : `${horizonDays} hari`}`);
        const utilFactor = Number(topResult['Utilitasi_Factor_LNGC'] || 0);
        const maxUtilFactor = Number(topResult['Batas_Maksimum_Utilisasi_LNGC'] || ((1 - (Number(params?.maintenance_days ?? 10) / (calendarYearDaysRef || 365))) * 100));
        const slEnergyLog = topResult?.service_level_energy_pct ?? topResult?.tankSimSummary?.serviceLevelEnergyPct ?? topResult?.deliveredMetrics?.service_level_energy_pct;
        const availLog = topResult?.vessel_availability_pct ?? topResult?.tankSimSummary?.vesselAvailabilityPct ?? topResult?.deliveredMetrics?.vessel_availability_pct ?? maxUtilFactor;
        const blkNormLog = Number(topResult?.tankSimSummary?.normalBlackoutHours ?? 0);
        const blkMaintLog = Number(topResult?.tankSimSummary?.maintBlackoutHours ?? 0);
        console.log(`   • Pola & Jadwal Rute  : ${topResult['Rute'] || terminalLabel + ' ➔ ' + demandLocs.join(', ')} (RTD: ${Number(topResult['RTD'] || 0).toFixed(2)} hari, ${Math.round(topResult['voyages_year'] || 0)} voyages/${horizonDays >= 365 ? 'thn' : `${horizonDays}h`})`);
        console.log(`   • Utilisasi Kapal     : ${utilFactor.toFixed(1)}% (Batas Maksimum: ${maxUtilFactor.toFixed(1)}% | Status: ${utilFactor <= maxUtilFactor ? '✓ Aman' : '⚠️ Over-utilisasi'})`);
        console.log(`   • Service Level Energi: ${slEnergyLog != null ? `${Number(slEnergyLog).toFixed(2)}%` : '-'} | Vessel Availability: ${Number(availLog).toFixed(2)}% | Blackout Normal: ${blkNormLog.toFixed(1)} jam | Maint: ${blkMaintLog.toFixed(1)} jam`);

        if (topResult.fuelAnalysis) {
          const fa = topResult.fuelAnalysis;
          console.log(`\n   ⚓ ANALISIS KONSUMSI BBM & TERMODINAMIKA (BBM ENGINE V2):`);
          console.log(`      • Propulsi & Mesin    : ${fa.engineTypeV2 || fa.engineMode || '-'} (${fa.description || '-'}) | Dual-Fuel: ${fa.isDualFuel ? 'Ya' : 'Tidak'} | Forced LNG: ${fa.allowForcedLng !== false ? 'ON' : 'OFF (Backup MDO)'}`);
          if (fa.cargoPerTrip && fa.fuelPerTrip) {
            console.log(`      • Neraca Kargo/Trip   : Muat: ${fa.cargoPerTrip.loadedLngTon?.toFixed(2) || '-'} ton (${fa.cargoPerTrip.loadedM3?.toFixed(0) || '-'} m³) ➔ Susut: ${(fa.fuelPerTrip.cargoLossTon || 0).toFixed(2)} ton ➔ Tiba: ${fa.cargoPerTrip.deliveredLngTon?.toFixed(2) || '-'} ton`);
            console.log(`      • Kebutuhan & BOG V2  : Mesin: ${fa.fuelPerTrip.fuelNeedTotalTon?.toFixed(2) || '-'} t | BOG Tangki (1 RTD): ${fa.fuelPerTrip.naturalBogGenTon?.toFixed(2) || '-'} t | Surplus BOG: ${(fa.fuelPerTrip.surplusBogTon || 0).toFixed(2)} t | Defisit: ${(fa.fuelPerTrip.defLngTon || 0).toFixed(2)} t`);
            console.log(`      • Bahan Bakar/Trip    : Pilot MDO: ${fa.fuelPerTrip.pilotMdoTon?.toFixed(2) || '-'} t | BOG Mesin: ${fa.fuelPerTrip.bogToEngineTon?.toFixed(2) || '-'} t | Forced LNG: ${fa.fuelPerTrip.forcedLngTon?.toFixed(2) || '-'} t | Backup/MDO: ${fa.fuelPerTrip.oilBackupTon?.toFixed(2) || '-'} t`);
            console.log(`      • Cash Bunker/Trip    : ${Math.round(fa.fuelPerTrip.fuelCashUsd || 0).toLocaleString()} USD/trip`);
          }
          if (fa.financialSummary) {
            console.log(`      • Unit Cost (CRF)     : Logistics Cost: ${fa.financialSummary.logisticsCostUsdMmbtu?.toFixed(4) || '-'} / MMBTU`);
          }
          if (fa.fleetMetrics) {
            console.log(`      • Kebutuhan Armada    : ${fa.fleetMetrics.requiredFleetSize || 1} Kapal (Frekuensi: ${fa.fleetMetrics.requiredTrips || topResult.voyages_year || '-'} trip/periode)`);
          }
        }
      }

      if (refCasesPerLoc.length > 0) {
        console.log(`\n[2] EVALUASI ARSITEKTUR TERMINAL PENERIMA (RC-1 s/d RC-4) & RINCIAN INFRASTRUKTUR TRANSPARAN:`);
        for (const rcItem of refCasesPerLoc) {
          const comp = rcItem.comparison;
          console.log(`\n   📍 Lokasi: ${rcItem.locationName} (Demand: ${rcItem.demandMmscfd} MMSCFD | Storage: ${rcItem.storageVolumeM3.toLocaleString()} m³)`);
          console.log(`      Batimetri Alami : Kedalaman ${rcItem.waterDepthM} m | Trestle ${rcItem.trestleLengthM.toFixed(0)} m | Slope (tan θ): ${rcItem.slopeTanTheta} | Pipa Onshore ${rcItem.onshorePipelineMeters.toFixed(0)} m`);
          console.log(`      Konfigurasi Pipa: ${rcItem.pipelineDiameterDesc || (rcItem.onshorePipelineDiameterInch + ' inch')} ${rcItem.isCappedAtMax ? '[⚠️ CAPPED MAX 31.88 MMSCFD]' : ''} | Onshore Darat Ø ${rcItem.onshorePipelineDiameterInch}" ${rcItem.isAutoOnshoreDiameter ? '(Auto)' : '(Custom)'}`);
          console.log(`      Struktur Trestle: ${rcItem.trestleFunction} ${rcItem.isAutoTrestleFunction ? '(Auto AI)' : '(Custom)'} | Tiang Pancang: ${rcItem.pileType} ${rcItem.isAutoPileType ? '(Auto AI)' : '(Custom)'}`);
          console.log(`      Kapal Sandar    : ${rcItem.activeVesselName} (${rcItem.activeVesselCap.toLocaleString()} m³, Draft ${rcItem.activeVesselDraft}m)`);
          console.log(`      ┌──────┬──────────────────────┬─────────────┬─────────────┬─────────────────┬──────────────┬───────────┐`);
          console.log(`      │ Rank │ Arsitektur           │ CAPEX (USD) │ OPEX (USD/y)│ Tot Annual Cost │ Unit Cost    │ Status    │`);
          console.log(`      ├──────┼──────────────────────┼─────────────┼─────────────┼─────────────────┼──────────────┼───────────┤`);
          for (const c of comp.rankedCases) {
            const rankEmoji = c.rank === 1 ? '🥇' : c.rank === 2 ? '🥈' : c.rank === 3 ? '🥉' : '4 ';
            const statusLabel = c.rank === 1 ? 'RECOM.    ' : `+${c.costSavingVsHighestPct}%   `.slice(0, 10);
            const titleShort = (c.rcType + ': ' + (c.rcTitle.split(':')[1] || c.rcTitle)).padEnd(20).slice(0, 20);
            console.log(`      │  ${rankEmoji}  │ ${titleShort} │ $${(Math.round(c.totalCapexUSD / 1e3) / 1e3 + 'M').padStart(9)} │ $${(Math.round(c.totalAnnualOpexUSD / 1e3) / 1e3 + 'M').padStart(9)} │ $${(Math.round(c.totalAnnualCostUSD / 1e3) / 1e3 + 'M/thn').padStart(13)} │ $${c.unitCostUSDperMMBTU.toFixed(4).padStart(6)}/MMBTU │ ${statusLabel} │`);
          }
          console.log(`      └──────┴──────────────────────┴─────────────┴─────────────┴─────────────────┴──────────────┴───────────┘`);
          console.log(`      🏆 Rekomendasi : ${comp.recommendedCase.rcType} (${comp.recommendedCase.rcTitle})`);
          console.log(`         Penghematan : Hemat $${Math.round(comp.recommendedCase.annualSavingsVsWorstUSD).toLocaleString()} USD/tahun (${comp.recommendedCase.percentSavingsVsWorst}% vs skenario termahal)`);

          // Rincian Komponen Transparan untuk Kasus Rekomendasi (dan kasus lainnya)
          for (const c of comp.rankedCases) {
            console.log(`\n      📋 Rincian Komponen Engineering: ${c.rcType} (${c.rcTitle.replace(/RC-\d:\s*/, '')})`);
            if (c.navigationSafetyShift && c.navigationSafetyShift.applied) {
              console.log(`         ⚠️ [Draft & Navigation Safety Shift]:`);
              console.log(`            • Defisit Draft   : Kedalaman alami ${c.navigationSafetyShift.naturalDepthM}m < Syarat aman ${c.navigationSafetyShift.requiredSafeDepthM}m (Defisit: ${c.navigationSafetyShift.depthDeficitM}m)`);
              console.log(`            • Shift Lepas Laut: Pergeseran +${c.navigationSafetyShift.shiftDistanceM}m berdasarkan slope pantai tan θ = ${c.navigationSafetyShift.slopeTanTheta}`);
              console.log(`            • Dampak Fasilitas: ${c.navigationSafetyShift.note}`);
            } else if (c.navigationSafetyShift) {
              console.log(`         ✓ [Draft Navigasi Aman]: ${c.navigationSafetyShift.note}`);
            }

            console.log(`         ──────────────────────────────────────────────────────────────────────────────────────────`);
            for (const [k, it] of Object.entries(c.items || {})) {
              const costUSD = it.targetCapexUSD || (it.targetCapexIDR ? it.targetCapexIDR / c.kursTarget : 0);
              const costIDR = it.targetCapexIDR || (costUSD * c.kursTarget);
              const opexUSD = it.targetAnnualOpexUSD || (costUSD * (it.opexRatePct ? it.opexRatePct / 100 : 0.05));
              const opexIDR = it.targetAnnualOpexIDR || (opexUSD * c.kursTarget);

              console.log(`         • [${it.description || k}]`);
              console.log(`           - Kebutuhan Sizing : ${it.calculatedNeeded || '-'}`);
              console.log(`           - Database Acuan   : ${it.dbReference || '-'}`);
              console.log(`           - Klasifikasi Biaya: ${it.locationType || '-'} (OPEX: ${it.opexRatePct || 5}%/thn)`);
              console.log(`           - CAPEX            : $${Math.round(costUSD).toLocaleString()} USD (Rp ${(costIDR / 1e9).toFixed(2)} Miliar)`);
              console.log(`           - OPEX Tahunan     : $${Math.round(opexUSD).toLocaleString()} USD/thn (Rp ${(opexIDR / 1e9).toFixed(2)} Miliar/thn)`);
            }
            console.log(`         ──────────────────────────────────────────────────────────────────────────────────────────`);
          }
        }
      }

      const seaPassageList = report?.seaPassage || [];
      if (Array.isArray(seaPassageList) && seaPassageList.length > 0) {
        console.log(`\n[3] KORIDOR NAVIGASI & JALUR PERLINTASAN LAUT YANG DILEWATI KAPAL:`);
        for (let lIdx = 0; lIdx < seaPassageList.length; lIdx++) {
          const leg = seaPassageList[lIdx];
          console.log(`\n   ⚓ Leg ${lIdx + 1}: ${leg.origin} ➔ ${leg.destination} (Jarak: ${leg.distanceNm != null ? Number(leg.distanceNm).toFixed(1) : '-'} NM)`);
          if (Array.isArray(leg.ihoZones) && leg.ihoZones.length > 0) {
            console.log(`      • Zona / Selat Dilintasi  : ${leg.ihoZones.map(z => z.replace(/_/g, ' ')).join(', ')}`);
          }
          console.log(`      • Kedalaman Batimetri     : Terdangkal ${leg.maxDepth != null ? Number(leg.maxDepth).toFixed(2) : '-'}m | Terdalam ${leg.minDepth != null ? Number(leg.minDepth).toFixed(2) : '-'}m`);
          console.log(`      • Syarat PIANC UKC Dinamis: ${leg.requiredDepth != null ? Number(leg.requiredDepth).toFixed(2) : '-'}m (${leg.piancCategory || 'Outer Fairway'}, UKC: ${leg.ukcPercent || '-'}%)`);
          console.log(`      • Status Keamanan Alur    : ${leg.safe ? '✓ AMAN LOLOS' : '⚠️ RAWAN KANDAS'}`);

          const corridor = leg.weatherCorridor || [];
          if (Array.isArray(corridor) && corridor.length > 0) {
            console.log(`      • Rincian Segmen Lintasan Laut & Profil Site Cuaca (${corridor.length} Segmen):`);
            for (const s of corridor) {
              const segNum = String(s.segNo || s.idx || '-').padStart(2);
              const zone = (s.friendlyName || s.zoneName || s.channelType || 'Alur').padEnd(25).slice(0, 25);
              const span = `${s.startNm != null ? Number(s.startNm).toFixed(1) : '0'}-${s.endNm != null ? Number(s.endNm).toFixed(1) : '-'} NM (${s.distNm != null ? Number(s.distNm).toFixed(1) : '-'} NM)`.padEnd(18);
              const siteStr = (s.siteKey ? `${s.siteKey.replace('_', ' ')}: ${s.siteCondition || ''}` : (s.siteBadge || 'SITE 1')).padEnd(25);
              const wave = s.maxHs != null ? `Hs: ${Number(s.maxHs).toFixed(2)}m` : 'Hs: -';
              const wind = s.maxWindKts != null ? `${Number(s.maxWindKts).toFixed(1)} kt` : '';
              console.log(`        - Segmen #${segNum} [${span}] ${zone} | [${siteStr}] | ${wave} | ${wind}`);
            }
          }
          if (leg.governingSegment) {
            const gov = leg.governingSegment;
            console.log(`      • Titik Bottleneck Kritis : Segmen #${gov.segNo || '-'} (${gov.zoneName || '-'}) ➔ Syarat kedalaman: ${gov.requiredDepth != null ? Number(gov.requiredDepth).toFixed(2) : '-'}m, Ombak: ${gov.maxHs != null ? Number(gov.maxHs).toFixed(2) : '-'}m`);
          }
        }
      }
      console.log('═'.repeat(110) + '\n');
      // ── End Report ──────────────────────────────────────────────────────────
      const vesselEvaluations = compactVesselEvaluationsList(resultsObj?.vesselEvaluations || [], { maxEntries: 600 });
      const engineTerminalLogs = Array.isArray(resultsObj?.engineTerminalLogs)
        ? resultsObj.engineTerminalLogs.slice(0, 300)
        : [];
      const fleetChampions = Array.isArray(resultsObj?.fleetChampions)
        ? resultsObj.fleetChampions.slice(0, 80)
        : [];
      report.vesselEvaluations = vesselEvaluations;
      report.fleetChampions = fleetChampions;
      report.engineTerminalLogs = engineTerminalLogs;

      const reportObj = Object.keys(report).length ? report : null;

      const runParams = {
        ...paramsWithMethod,
        numVessels: activeNumVessels,
      };

      updateJobProgress({
        stage: 'compacting',
        percent: 84,
        message: 'Meringkas & menduplikasi katalog rute...',
        detail: 'Mempersiapkan penyimpanan PostgreSQL',
      });
      const { dbResults, dbTopResult, stats } = compactResultsForStorage(resultsObj, topResult, {
        omitTopLevelReportDuplicates: true,
      });
      const dbStartMs = Date.now();
      console.log(`[DB Save] 💾 Menyimpan hasil skenario ke PostgreSQL (runKey: ${runKey}, ukuran JSONB: ${stats.afterMb} MB, ${stats.uniqueLegs} leg unik)...`);
      updateJobProgress({
        stage: 'saving_db',
        percent: 90,
        message: 'Menyimpan hasil skenario ke PostgreSQL...',
        detail: `Payload ${stats.afterMb} MB (${stats.uniqueLegs} leg rute unik)`,
      });

      const safeReportObj = compactReportForStorage(reportObj);
      await saveByRunKey(prisma.supplyChainRun, runKey, {
        terminal: terminalLabel,
        locations,
        params: runParams,
        demand,
        results: dbResults,
        topResult: dbTopResult,
        report: safeReportObj,
      }, {
        requiredJsonFallbacks: { locations: [], params: {}, results: [] },
      });
      const dbElapsedSec = ((Date.now() - dbStartMs) / 1000).toFixed(2);
      console.log(`[DB Save] ✅ Hasil tersimpan di SupplyChainRun (${dbElapsedSec}s). Sinkronisasi SupplyChainScenario...`);

      // ⚡ Auto-sync ke SupplyChainScenario agar konsisten saat di-reload via runKey
      try {
        await saveByRunKey(prisma.supplyChainScenario, runKey, {
          terminal: terminalLabel,
          locations,
          params: runParams,
          demand,
        }, {
          requiredJsonFallbacks: { locations: [], params: {}, demand: {} },
        });
      } catch (scenarioSyncErr) {
        console.warn(`[SupplyChain Engine] Warning saat auto-sync scenario (${runKey}):`, scenarioSyncErr?.message);
      }

      await markCheckpointCompleted(runKey);

      updateJobProgress({
        stage: 'building_response',
        percent: 97,
        message: 'Menyusun tabel & grafik untuk UI...',
        detail: `Tersimpan ke DB (${stats.afterMb} MB dalam ${dbElapsedSec}s)`,
      });
      console.log(`[DB Save] 📤 Selesai tersimpan. Mengirim tabel & laporan ke UI...`);

      const { tables } = normalizeResultsForResponse({
        method,
        numVessels: activeNumVessels,
        results: dbResults,
      });
      return res.json({
        runKey,
        engineVersion: ENGINE_VERSION,
        cached: false,
        method,
        numVessels: activeNumVessels,
        mode: activeNumVessels > 1 ? 'multi-vessel' : 'single',
        input: {
          method,
          routingAlgorithm,
          useAlnsRouting,
          terminal: terminalLabel,
          terminals,
          locations,
          params: runParams,
          demand: demandMmscfd,
          demandBbtud,
          bottomTypeInner: req.body.bottomTypeInner || 'mud',
          bottomTypeOuter: req.body.bottomTypeOuter || 'mud',
          bottomTypeByLoc: req.body.bottomTypeByLoc || undefined,
          timeHorizon: timeHorizon || undefined,
          demandTimeSeries: demandTimeSeries || undefined,
          lngProperties: lngProperties || undefined,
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
        auditTrail: topResult?.auditTrail || [],
        vesselEvaluations,
        fleetChampions,
        engineTerminalLogs,
      });
    }

    const vesselCfg = vesselConfig || {};
    const engineConfig = {
      maxJettyM: req.body.maxJettyM !== undefined ? parseFloat(req.body.maxJettyM) : 0,
      enforceSameVessel: vesselCfg.enforceSameVessel !== false,
      vesselNames: Array.isArray(vesselCfg.vesselNames) ? vesselCfg.vesselNames : undefined,
      shareTerminalORU: vesselCfg.shareTerminalORU !== false,
      resultLimit: req.body.resultLimit, // kosong = 20 rancangan (referensi)
    };

    const userNumVessels = Number(req.body.numVessels) || 0; // 0 = Auto / AI Smart Engine
    const horizonDays = horizonMeta.effectiveHorizonDays;
    const maintDays = params?.maintenance_days !== undefined ? Number(params.maintenance_days) : 10;
    const dynamicAvailability = Math.max(0.1, Math.min(1.0, 1 - (maintDays / horizonMeta.calendarYearDays)));
    if (params) params.vessel_availability = dynamicAvailability;
    const healthyThreshold = dynamicAvailability * 100;

    const makeEngineCheckpointOpts = async (targetMethod, targetK) => {
      const resumeState = req.body.forceRecompute === true
        ? null
        : await loadResumeCheckpoint(runKey, targetMethod, targetK);
      return {
        resumeState,
        onCheckpoint: (cpData) => persistCheckpoint(runKey, {
          method: targetMethod,
          numVessels: targetK,
          stage: targetMethod === 'hub-spoke' ? 'optimizing_hub_spoke' : 'optimizing_fleet',
          message: `Menyimpan checkpoint (${targetMethod}, ${targetK} kapal)...`,
          ...cpData,
        }),
      };
    };

    const resolveScenarioMetrics = (resObj) => {
      if (!resObj) return { topResult: null, cost: Infinity, util: 100 };
      const top = Array.isArray(resObj)
        ? (resObj[0] || null)
        : (resObj.rankings?.[0] || resObj.system?.[0] || resObj.total?.[0] || null);
      if (!top) return { topResult: null, cost: Infinity, util: 100 };
      const rawCost = Number(top['System Cost (USD/MMBTU)'] ?? top['Total Cost (USD/MMBTU)'] ?? top['Total Cost USD/MMBTU']);
      const feederUtils = [];
      for (let fi = 1; fi <= 10; fi++) {
        const fu = Number(top[`F${fi}_Utilitasi_Factor_LNGC`]);
        if (Number.isFinite(fu) && fu > 0) feederUtils.push(fu);
      }
      const avgFeederUtil = feederUtils.length > 0
        ? feederUtils.reduce((s, v) => s + v, 0) / feederUtils.length
        : null;
      const rawUtil = Number(top['Utilitasi_Factor_LNGC'] ?? avgFeederUtil ?? 100);
      return {
        topResult: top,
        cost: Number.isFinite(rawCost) && rawCost > 0 ? rawCost : Infinity,
        util: Number.isFinite(rawUtil) ? rawUtil : 100,
      };
    };

    const runUCurveFleetOptimizer = async ({ label, minK = 1, maxK, evaluateK }) => {
      const trials = [];
      let best = null;
      let consecutiveWorse = 0;
      for (let k = minK; k <= maxK; k++) {
        const hadFeasibleBefore = best !== null;
        const resultsObj = await evaluateK(k);
        const metrics = resolveScenarioMetrics(resultsObj);
        trials.push({ k, ...metrics, resultsObj });
        console.log(
          `[AI Cost Optimizer ${label}] k=${k}: ` +
          `${metrics.cost < Infinity ? `$${metrics.cost.toFixed(4)}/MMBTU (util ${metrics.util.toFixed(1)}%)` : 'Tidak Layak'}`
        );
        if (metrics.topResult && metrics.cost < (best?.cost ?? Infinity)) {
          best = { k, ...metrics, resultsObj };
          consecutiveWorse = 0;
        } else if (hadFeasibleBefore) {
          consecutiveWorse += 1;
          // O01: Jangan berhenti di local trough pertama — berhenti hanya jika 2 kenaikan beruntun, lonjakan >15%, atau tak layak
          const jumpedOverMargin = metrics.cost > best.cost * 1.15;
          if (consecutiveWorse >= 2 || metrics.cost === Infinity || jumpedOverMargin) {
            console.log(`[AI Cost Optimizer ${label}] Kurva biaya berbalik naik di k=${k} (${consecutiveWorse}x kenaikan / ${metrics.cost === Infinity ? 'infeasible' : 'margin >15%'}); berhenti dan pilih k=${best.k} ($${best.cost.toFixed(4)}/MMBTU).`);
            break;
        }
        }
      }
      return { best, trials };
    };

    // ======================
    // 3. HUB & SPOKE (AI COST OPTIMIZER & FEEDER SIZING)
    // ======================
    if (method === 'hub-spoke') {
      if (terminals.length > 1) {
        return res.status(400).json({ error: 'Multiple terminals belum didukung untuk metode hub-spoke' });
      }
      const maxPossibleFeeders = Math.max(1, locations.length - 1);

      // CASE A: User memilih 1 feeder atau lokasi <= 2 (1 Hub + 1 Spoke)
      if (locations.length <= 2 || userNumVessels === 1) {
        console.log(`[Hub-Spoke] Menjalankan 1 armada Feeder tunggal...`);
        const results = hasRisk
          ? await runHubSpokeSingleModelRisk({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, riskDB, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            ...engineConfig,
          })
          : await runHubSpokeSingleModel({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            ...engineConfig,
          });
        const topResult = results.rankings?.[0] || results.system?.[0] || null;
        if (topResult) topResult.method = 'hub-spoke';
        return await saveAndRespond({ resultsObj: results, topResult, mode: 'single', finalNumVessels: 1 });
      }

      // CASE B: User secara eksplisit menentukan multi-feeder (>= 2, termasuk Manual 4, 5+)
      if (userNumVessels >= 2) {
        const targetFeeders = Math.min(maxPossibleFeeders, userNumVessels);
        if (targetFeeders >= 4) {
          console.log(`[Hub-Spoke Multi-Feeder WARNING C-01] Menjalankan Manual ${targetFeeders} feeder — waktu tunggu optimasi bisa sangat lama, namun sistem memproses stabil dengan checkpoint.`);
        } else {
        console.log(`[Hub-Spoke Multi-Feeder] Menjalankan ${targetFeeders} feeder atas pilihan user...`);
        }
        const cpOptsHs = await makeEngineCheckpointOpts('hub-spoke', targetFeeders);
        const results = hasRisk
          ? await runHubSpokeNVesselModelRisk({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, riskDB, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            numFeeders: targetFeeders,
            ...engineConfig,
            ...cpOptsHs,
          })
          : await runHubSpokeNVesselModel({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            numFeeders: targetFeeders,
            ...engineConfig,
            ...cpOptsHs,
          });
        const topResult = results.rankings?.[0] || results.system?.[0] || null;
        if (topResult) topResult.method = 'hub-spoke';
        return await saveAndRespond({ resultsObj: results, topResult, mode: 'multi-vessel', finalNumVessels: targetFeeders });
      }

      // CASE C: Mode Otomatis (AI Smart U-Curve Hub-Spoke)
      const aiMaxFeeders = Math.min(maxPossibleFeeders, 3);
      console.log(`[AI Cost Optimizer Hub-Spoke] Evaluasi bertahap U-Curve (1 s/d ${aiMaxFeeders} feeder) untuk ${locations.length} lokasi...`);
      const { best, trials } = await runUCurveFleetOptimizer({
        label: 'Hub-Spoke',
        minK: 1,
        maxK: aiMaxFeeders,
        evaluateK: async (k) => {
          let r;
          if (k === 1) {
            r = hasRisk
              ? await runHubSpokeSingleModelRisk({
                vessels, routes, oru, terminal,
                selectedLocations: locations, demandBBTUD: demandBbtud,
                params, inflationFactor, riskDB, geoMap,
                weatherCacheByZone, spatialWaypointsMap,
                ...engineConfig,
              })
              : await runHubSpokeSingleModel({
                vessels, routes, oru, terminal,
                selectedLocations: locations, demandBBTUD: demandBbtud,
                params, inflationFactor, geoMap,
                weatherCacheByZone, spatialWaypointsMap,
                ...engineConfig,
              });
          } else {
            const cpOptsUcHs = await makeEngineCheckpointOpts('hub-spoke', k);
            r = hasRisk
              ? await runHubSpokeNVesselModelRisk({
                vessels, routes, oru, terminal,
                selectedLocations: locations, demandBBTUD: demandBbtud,
                params, inflationFactor, riskDB, geoMap,
                weatherCacheByZone, spatialWaypointsMap,
                numFeeders: k,
                ...engineConfig,
                ...cpOptsUcHs,
              })
              : await runHubSpokeNVesselModel({
                vessels, routes, oru, terminal,
                selectedLocations: locations, demandBBTUD: demandBbtud,
                params, inflationFactor, geoMap,
                weatherCacheByZone, spatialWaypointsMap,
                numFeeders: k,
                ...engineConfig,
                ...cpOptsUcHs,
              });
          }
          const top = r?.rankings?.[0] || r?.system?.[0] || null;
          if (top) top.method = 'hub-spoke';
          return r;
        },
      });

      if (best) {
        console.log(`[AI Optimizer Hub-Spoke] 🏆 Terpilih: ${best.k} Feeder ($${best.cost.toFixed(4)}/MMBTU).`);
        return await saveAndRespond({
          resultsObj: best.resultsObj,
          topResult: best.topResult,
          mode: best.k > 1 ? 'multi-vessel' : 'single',
          finalNumVessels: best.k,
        });
      }
      const fallback = trials[0]?.resultsObj || {};
      return await saveAndRespond({ resultsObj: fallback, topResult: null, mode: 'single', finalNumVessels: 1 });
    }

    // ======================
    // 4. POINT-TO-POINT (DEDICATED SHUTTLE FLEET: 1 TITIK DEMAND = 1 KAPAL)
    // ======================
    if (method === 'point-to-point') {
      const targetVessels = Math.max(1, locations.length);
      console.log(`[P2P Dedicated Shuttle] Mengalokasikan ${targetVessels} kapal terdedikasi untuk ${locations.length} titik demand...`);

      if (targetVessels === 1) {
        // 1 titik demand = 1 kapal tunggal shuttle bolak-balik
        const results = hasRisk
          ? await runSupplyChainModelRisk({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, riskDB, geoMap,
            weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM, resultLimit: engineConfig.resultLimit,
            method,
          })
          : await runSupplyChainModel({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, geoMap,
            weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM, resultLimit: engineConfig.resultLimit,
            method,
          });
        const topResult = results[0] || null;
        return await saveAndRespond({ resultsObj: results, topResult, mode: 'single', finalNumVessels: 1 });
      } else {
        // >= 2 titik demand = N kapal terdedikasi (1 kapal melayani 1 spoke secara langsung)
        const cpOptsP2P = await makeEngineCheckpointOpts(method, targetVessels);
        const multiResults = hasRisk
          ? await runNVesselProbabilityModelRisk({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, riskDB, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            numVessels: targetVessels,
            method,
            ...engineConfig,
            ...cpOptsP2P,
          })
          : await runNVesselProbabilityModel({
            vessels, routes, oru, terminal,
            selectedLocations: locations, demandBBTUD: demandBbtud,
            params, inflationFactor, geoMap,
            weatherCacheByZone, spatialWaypointsMap,
            numVessels: targetVessels,
            method,
            ...engineConfig,
            ...cpOptsP2P,
          });
        const bestMulti = multiResults?.rankings?.[0] || multiResults?.system?.[0] || multiResults?.total?.[0] || null;
        return await saveAndRespond({ resultsObj: multiResults, topResult: bestMulti, mode: 'multi-vessel', finalNumVessels: targetVessels });
      }
    }

    // ======================
    // 5. MILK-RUN (AI COST OPTIMIZER & ROUTE PARTITIONING)
    // ======================
    // CASE A: User memilih 1 kapal atau hanya 1 lokasi demand
    if (locations.length <= 1 || userNumVessels === 1) {
      console.log(`[Milk-Run] Menjalankan 1 kapal tunggal (1 loop rute penuh)...`);
      const results = hasRisk
        ? await runSupplyChainModelRisk({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demandBbtud,
          params, inflationFactor, riskDB, geoMap,
          weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM, resultLimit: engineConfig.resultLimit,
          method,
        })
        : await runSupplyChainModel({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demandBbtud,
          params, inflationFactor, geoMap,
          weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM, resultLimit: engineConfig.resultLimit,
          method,
        });
      const topResult = results[0] || null;
      return await saveAndRespond({ resultsObj: results, topResult, mode: 'single', finalNumVessels: 1 });
    }

    // CASE B: User secara eksplisit menentukan multi-kapal (>= 2, termasuk Manual 4, 5+)
    if (userNumVessels >= 2) {
      const targetVessels = Math.min(locations.length, userNumVessels);
      if (targetVessels >= 4) {
        console.log(`[Milk-Run Multi-Vessel WARNING C-01] Menjalankan Manual ${targetVessels} kapal — waktu tunggu optimasi bisa sangat lama, namun sistem memproses stabil dengan checkpoint.`);
      } else {
      console.log(`[Milk-Run Multi-Vessel] Menjalankan ${targetVessels} kapal atas pilihan user...`);
      }
      const cpOptsMR = await makeEngineCheckpointOpts(method, targetVessels);
      const results = hasRisk
        ? await runNVesselProbabilityModelRisk({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demandBbtud,
          params, inflationFactor, riskDB, geoMap,
          weatherCacheByZone, spatialWaypointsMap,
          numVessels: targetVessels,
          method,
          ...engineConfig,
          ...cpOptsMR,
        })
        : await runNVesselProbabilityModel({
          vessels, routes, oru, terminal,
          selectedLocations: locations, demandBBTUD: demandBbtud,
          params, inflationFactor, geoMap,
          weatherCacheByZone, spatialWaypointsMap,
          numVessels: targetVessels,
          method,
          ...engineConfig,
          ...cpOptsMR,
        });
      const topResult = results.rankings?.[0] || results.system?.[0] || results.total?.[0] || null;
      return await saveAndRespond({ resultsObj: results, topResult, mode: 'multi-vessel', finalNumVessels: targetVessels });
    }

    // CASE C: Mode Otomatis (AI Smart U-Curve Milk-Run - O02/C-01 disamakan max 3 kapal)
    const aiMaxVesselsMR = Math.min(locations.length, 3);
    console.log(`[AI Cost Optimizer Milk-Run] Evaluasi bertahap U-Curve (1 s/d ${aiMaxVesselsMR} kapal) untuk ${locations.length} lokasi...`);
    const { best: bestMR, trials: trialsMR } = await runUCurveFleetOptimizer({
      label: 'Milk-Run',
      minK: 1,
      maxK: aiMaxVesselsMR,
      evaluateK: async (k) => (
        k === 1
          ? (hasRisk
            ? await runSupplyChainModelRisk({
              vessels, routes, oru, terminal,
              selectedLocations: locations, demandBBTUD: demandBbtud,
              params, inflationFactor, riskDB, geoMap,
              weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM, resultLimit: engineConfig.resultLimit,
              method,
            })
            : await runSupplyChainModel({
              vessels, routes, oru, terminal,
              selectedLocations: locations, demandBBTUD: demandBbtud,
              params, inflationFactor, geoMap,
              weatherCacheByZone, spatialWaypointsMap, maxJettyM: engineConfig.maxJettyM, resultLimit: engineConfig.resultLimit,
              method,
            }))
          : await (async () => {
            const cpOptsUcMR = await makeEngineCheckpointOpts(method, k);
            return hasRisk
              ? runNVesselProbabilityModelRisk({
                vessels, routes, oru, terminal,
                selectedLocations: locations, demandBBTUD: demandBbtud,
                params, inflationFactor, riskDB, geoMap,
                weatherCacheByZone, spatialWaypointsMap,
                numVessels: k,
                method,
                ...engineConfig,
                ...cpOptsUcMR,
              })
              : runNVesselProbabilityModel({
                vessels, routes, oru, terminal,
                selectedLocations: locations, demandBBTUD: demandBbtud,
                params, inflationFactor, geoMap,
                weatherCacheByZone, spatialWaypointsMap,
                numVessels: k,
                method,
                ...engineConfig,
                ...cpOptsUcMR,
              });
          })()
      ),
    });

    if (bestMR) {
      console.log(`[AI Optimizer Milk-Run] 🏆 Terpilih: ${bestMR.k} Kapal ($${bestMR.cost.toFixed(4)}/MMBTU).`);
      return await saveAndRespond({
        resultsObj: bestMR.resultsObj,
        topResult: bestMR.topResult,
        mode: bestMR.k > 1 ? 'multi-vessel' : 'single',
        finalNumVessels: bestMR.k,
      });
    }
    return await saveAndRespond({ resultsObj: trialsMR[0]?.resultsObj || [], topResult: null, mode: 'single', finalNumVessels: 1 });

  } catch (e) {
    console.error('runUnified error:', e);
    await markCheckpointFailed(req.runKey, e);
    return res.status(500).json({ error: 'Engine run error', detail: e.message, stack: e.stack });
  }
}

async function runSensitivity(req, res) {
  try {
    const { locations, params, demand, terminal, base_year, testVars, variations } = req.body;

    if (!terminal || !Array.isArray(locations) || locations.length < 1 || !params || !demand || typeof demand !== 'object' || Array.isArray(demand)) {
      return res.status(400).json({ error: 'terminal, locations[], params, demand wajib diisi' });
    }
    const invalidSensDemands = locations.filter((loc) => {
      const n = Number(demand[loc]);
      return !Number.isFinite(n) || n <= 0;
    });
    if (invalidSensDemands.length > 0) {
      return res.status(400).json({ error: `Setiap lokasi aktif wajib memiliki demand > 0 (D04): ${invalidSensDemands.join(', ')}` });
    }

    const baseYear = base_year ?? 2022;
    const [vessels, routes, oru, locRows] = await Promise.all([
      findLayer1Vessels(),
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
    const inflationFactor = Math.pow(1 + (params.inflation_rate ?? 0.025), (params.analysis_year || 2028) - baseYear);
    const sensLngCtx = resolveEngineLngContext(params?.lngProperties?.[terminal] || params?.lngProperties, params, terminal);
    const sensHv = (params?.heating_value != null && Number(params.heating_value) > 0)
      ? Number(params.heating_value)
      : sensLngCtx.ghvBtuScf;
    const demandBBTUD = {};
    for (const [loc, val] of Object.entries(demand)) {
      demandBBTUD[loc] = (Number(val) * sensHv) / 1000;
    }

    const baseInput = {
      vessels, routes, oru, terminal,
      selectedLocations: locations,
      demandBBTUD,
      params, inflationFactor, geoMap,
    };

    const result = await runSensitivityAnalysis(baseInput, testVars, variations);
    return res.json(result);
  } catch (e) {
    console.error('runSensitivity error:', e);
    return res.status(500).json({ error: 'Sensitivity error', detail: e.message });
  }
}

/**
 * Wrapper mendukung synchronous call & asynchronous polling job (`asyncJob: true`).
 */
async function runUnified(req, res) {
  const wantsAsync = Boolean(req?.body?.asyncJob);
  if (!wantsAsync) {
    return await executeRunUnified(req, res);
  }

  const primaryTerminal = req.body.terminal;
  const terminals = Array.isArray(req.body.terminals) && req.body.terminals.length
    ? req.body.terminals
    : (primaryTerminal ? [primaryTerminal] : []);
  if (!terminals.length) {
    return res.status(400).json({ error: 'terminal (string atau array) wajib diisi' });
  }

  // Cegah duplikasi proses berat jika runKey yang sama masih berjalan di background
  const existingRunning = findRunningJobByRunKey(req.runKey);
  if (existingRunning) {
    return res.status(202).json({
      asyncJob: true,
      jobId: existingRunning.jobId,
      status: existingRunning.status,
      runKey: req.runKey,
      reattached: true,
    });
  }

  // Simpan draf SupplyChainScenario secara non-blocking bila belum ada,
  // sehingga POST /api/supplychain/run langsung merespons 202 tanpa tertahan I/O DB.
  setImmediate(() => {
    withPrismaRetry(
      async () => {
        const exists = await prisma.supplyChainScenario.findUnique({
          where: { runKey: req.runKey },
          select: { id: true },
        });
        if (exists) return exists;
        const draftScenario = buildScenarioRecordFromBody(req.body);
        return saveByRunKey(prisma.supplyChainScenario, req.runKey, draftScenario, {
          requiredJsonFallbacks: { locations: [], params: {}, demand: {} },
        });
      },
      { label: 'draftScenario' }
    ).catch((draftErr) => {
      console.warn(`[SupplyChainScenario] Warning menyimpan draf awal (${req.runKey}):`, draftErr?.message);
    });
  });

  const job = createJob({
    runKey: req.runKey,
    meta: {
      terminal: terminals.join(', '),
      method: req.body.method || 'milk-run',
      locationsCount: Array.isArray(req.body.locations) ? req.body.locations.length : 0,
    },
  });

  const jobRes = {
    _statusCode: 200,
    status(code) {
      this._statusCode = code;
      return this;
    },
    json(payload) {
      if (this._statusCode >= 400) {
        failJob(job, payload, this._statusCode);
      } else {
        completeJob(job, payload);
      }
      return payload;
    },
  };

  runWithProgressJob(job, () => executeRunUnified(req, jobRes))
    .catch(async (err) => {
      console.error(`[Job ${job.jobId}] Unexpected failure:`, err);
      await markCheckpointFailed(req.runKey, err);
      failJob(job, { error: err?.message || 'Engine run error', stack: err?.stack }, 500);
    });

  return res.status(202).json({
    asyncJob: true,
    jobId: job.jobId,
    status: job.status,
    runKey: req.runKey,
  });
}

async function getJobStatus(req, res) {
  const snapshot = getJobSnapshot(req.params.jobId);
  if (snapshot) {
    return res.json(snapshot);
  }

  // Fallback via runKey in PostgreSQL if backend restarted or RAM job expired
  const runKey = req.query?.runKey;
  if (runKey) {
    try {
      const doneRun = await prisma.supplyChainRun.findUnique({ where: { runKey }, select: { runKey: true } });
      if (doneRun) {
        return res.json({
          jobId: req.params.jobId,
          runKey,
          status: 'completed_in_db',
          stage: 'done',
          percent: 100,
          message: 'Hasil sudah tersimpan di database! Memuat...',
        });
      }
      const cp = await prisma.supplyChainJobCheckpoint.findUnique({ where: { runKey } });
      if (cp) {
        if (cp.status === 'failed') {
          return res.json({
            jobId: req.params.jobId,
            runKey,
            status: 'failed',
            stage: 'error',
            statusCode: 500,
            error: { error: cp.message || 'Engine run error', detail: cp.errorDetail || undefined },
          });
        }
        return res.status(409).json({
          error: 'Backend sempat restart di tengah jalan. Checkpoint tersimpan di DB — klik Run lagi untuk melanjutkan otomatis.',
          resumable: true,
          processedPartitions: cp.processedPartitions,
          totalPartitions: cp.totalPartitions,
        });
      }
    } catch (_) {
      // ignore fallback error
    }
  }

  return res.status(404).json({ error: 'Job simulasi tidak ditemukan atau sudah kedaluwarsa' });
}

module.exports = { run, getByKey, runTwin, runUnified, getJobStatus, runSensitivity, resolveHorizonDaysFromRequest };
