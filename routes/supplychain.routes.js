const express = require('express');
const router = express.Router();
const { validateSupplyChainInput } = require('../middlewares/supplychain.middleware');
const runCtrl = require('../controllers/supplychainRun.controller');
const scenCtrl = require('../controllers/supplychainScenario.controller');
const prisma = require('../config/db');
const { RISK_SECTION_DETAILS } = require('../engine/supplychainEngine');
const refData = require('../services/layer1/referenceData');

// Reference datasets (PostgreSQL -> memory) must be loaded before the engine or catalog endpoints run.
router.use(async (req, res, next) => {
  try { await refData.ensureLoaded(); next(); } catch (e) { next(e); }
});

// Create/Update scenario → return runKey
router.post('/scenario', validateSupplyChainInput, scenCtrl.upsertScenario);

// Unified run: single or twin based on body.twin (supports asyncJob: true -> 202 + polling)
router.post('/run', validateSupplyChainInput, runCtrl.runUnified);

// Poll progress & result of a background job (supplychain run or layer run)
router.get('/jobs/:jobId', runCtrl.getJobStatus);

// 3-layer mode on top of the same engine (Layer 1 critical points, Layer 2 weather/TOM/inventory, Layer 3 emissions/ranking/simulation)
const layersCtrl = require('../controllers/supplychainLayers.controller');
router.get('/layers/catalog', layersCtrl.catalog);
router.get('/layers/result/:key', layersCtrl.savedResult);
router.post('/layers/1', validateSupplyChainInput, layersCtrl.layer(1));
router.post('/layers/2', validateSupplyChainInput, layersCtrl.layer(2));
router.post('/layers/3', validateSupplyChainInput, layersCtrl.layer(3));
router.post('/layers/all', validateSupplyChainInput, layersCtrl.all);
// TOM Rev.03.1: katalog batas (tabel 5.1 final, profil, aktivitas, batas VWRM) dan decision simulator
router.get('/layers/tom/catalog', layersCtrl.tomCatalog);
router.post('/layers/tom/decide', layersCtrl.tomDecide);
router.post('/layers/weather/route-check', layersCtrl.weatherRouteCheck);
router.get('/layers/weather/frames', layersCtrl.weatherFrames);
router.get('/layers/weather/cell', layersCtrl.weatherCell);
router.get('/layers/vessel-weather-limits', layersCtrl.vesselWeatherLimits);
router.get('/layers/layer2-log', layersCtrl.layer2Log);
router.get('/layers/layer2-log/:runId', layersCtrl.layer2Log);
router.get('/layers/layer2-excel/:runId', layersCtrl.layer2Excel);
router.get('/layers/layer2-playback/:runId', layersCtrl.layer2Playback);
 
// Sensitivity analysis (Tornado Chart)
router.post('/sensitivity', runCtrl.runSensitivity);

// Get cached run by key
router.get('/run/:runKey', runCtrl.getByKey);

// Optional helpers to inspect base datasets (fleet = Layer 1 LNGC catalog, in catalog order)
router.get('/vessels', async (req, res) => {
  const names = refData.lngc.map((v) => v.name);
  const rows = await prisma.vessel.findMany({ where: { name: { in: names } } });
  const order = new Map(names.map((n, i) => [n, i]));
  res.json(rows.sort((a, b) => order.get(a.name) - order.get(b.name)));
});
router.get('/routes', async (req, res) => res.json(await prisma.distanceRoute.findMany()));
router.get('/oru', async (req, res) => res.json(await prisma.oruCapex.findMany()));

// Layer 1 reference datasets (stored in PostgreSQL, see prisma/seedLayer1.js)
const fsruData = refData.fsru;
const fsuData = refData.fsu;
const jettyData = refData.jettyLngc;
const jettyFsruData = refData.jettyFsru;
const orf2025Data = refData.orf;
const regasPump2025Data = refData.regasPump;
const offshorePipe2023Data = refData.offshorePipe;
const onshorePipe2027Data = refData.onshorePipe;
const tankStorage2021Data = refData.tank;
const trestleData = refData.trestle;
const kursData = refData.kurs;
const inflasiData = refData.inflasi;

const { calculateReferenceCaseCapex, evaluateAllReferenceCases, getFsuCost, getFsruCost } = require('../engine/infrastructureCostEngine');

router.get('/fsru', (req, res) => res.json(fsruData));
router.get('/fsu', (req, res) => res.json(fsuData));
router.get('/jetty-matrix', (req, res) => res.json(jettyData));
router.get('/jetty-fsru-matrix', (req, res) => res.json(jettyFsruData));
router.get('/orf-2025', (req, res) => res.json(orf2025Data));
router.get('/regas-pump-2025', (req, res) => res.json(regasPump2025Data));
router.get('/pipelines', (req, res) => res.json({ offshore: offshorePipe2023Data, onshore: onshorePipe2027Data }));
router.get('/tank-storage-2021', (req, res) => res.json(tankStorage2021Data));
router.get('/trestle', (req, res) => res.json(trestleData));
router.get('/kurs', (req, res) => res.json(kursData));
router.get('/inflasi', (req, res) => res.json(inflasiData));

// Master Evaluator: Single RC atau Otomatis Komparasi Seluruh RC (RC-1 s/d RC-4)
const handleReferenceCase = async (req, res) => {
  try {
    const params = { ...(req.query || {}), ...(req.body || {}) };
    let { rcType, locationName, lat, lon, ...options } = params;

    // Otomatisasi data dari GIS jika locationName atau lat/lon diberikan
    if (locationName || (lat && lon)) {
      let berthReport = null;
      if (locationName) {
        berthReport = await prisma.jettyBerthReport.findFirst({
          where: { locationName: { contains: locationName, mode: 'insensitive' } },
        });
      }
      if (!berthReport && lat && lon) {
        berthReport = await prisma.jettyBerthReport.findFirst({
          where: {
            origLat: { gte: parseFloat(lat) - 0.05, lte: parseFloat(lat) + 0.05 },
            origLon: { gte: parseFloat(lon) - 0.05, lte: parseFloat(lon) + 0.05 },
          },
        });
      }

      if (berthReport) {
        if (!options.waterDepthM && berthReport.berthDepth) {
          options.waterDepthM = Math.abs(berthReport.berthDepth);
        }
        if (!options.trestleLengthM && berthReport.jettyM) {
          options.trestleLengthM = berthReport.jettyM;
        }
        if (!options.onshorePipelineMeters && berthReport.landKm) {
          options.onshorePipelineMeters = berthReport.landKm * 1000;
        }
        options.gisSource = {
          locationName: berthReport.locationName,
          berthDepth: berthReport.berthDepth,
          jettyM: berthReport.jettyM,
          landKm: berthReport.landKm,
          status: berthReport.status,
        };
      }
    }

    if (String(rcType).toUpperCase() === 'ALL' || !rcType) {
      const comparison = evaluateAllReferenceCases(options);
      return res.json({ success: true, data: comparison });
    }

    const result = calculateReferenceCaseCapex(rcType, options);
    res.json({ success: true, data: result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};
router.post('/reference-case', handleReferenceCase);
router.get('/reference-case', handleReferenceCase);

// Endpoint Khusus Optimizer: Komparasi Looping RC-1 s/d RC-4 Menentukan Rekomendasi Termurah
const handleReferenceCaseCompare = async (req, res) => {
  try {
    const params = { ...(req.query || {}), ...(req.body || {}) };
    let { locationName, lat, lon, ...options } = params;

    if (locationName || (lat && lon)) {
      let berthReport = null;
      if (locationName) {
        berthReport = await prisma.jettyBerthReport.findFirst({
          where: { locationName: { contains: locationName, mode: 'insensitive' } },
        });
      }
      if (!berthReport && lat && lon) {
        berthReport = await prisma.jettyBerthReport.findFirst({
          where: {
            origLat: { gte: parseFloat(lat) - 0.05, lte: parseFloat(lat) + 0.05 },
            origLon: { gte: parseFloat(lon) - 0.05, lte: parseFloat(lon) + 0.05 },
          },
        });
      }

      if (berthReport) {
        if (!options.waterDepthM && berthReport.berthDepth) {
          options.waterDepthM = Math.abs(berthReport.berthDepth);
        }
        if (!options.trestleLengthM && berthReport.jettyM) {
          options.trestleLengthM = berthReport.jettyM;
        }
        if (!options.onshorePipelineMeters && berthReport.landKm) {
          options.onshorePipelineMeters = berthReport.landKm * 1000;
        }
        options.gisSource = {
          locationName: berthReport.locationName,
          berthDepth: berthReport.berthDepth,
          jettyM: berthReport.jettyM,
          landKm: berthReport.landKm,
        };
      }
    }

    const comparison = evaluateAllReferenceCases(options);
    res.json({ success: true, data: comparison });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};
router.post('/reference-case/compare', handleReferenceCaseCompare);
router.get('/reference-case/compare', handleReferenceCaseCompare);

// REPLACED: single endpoint for terminals + locations with coordinates
router.get('/places', async (req, res) => {
  const [locRows, distRows] = await Promise.all([
    prisma.location.findMany(),
    prisma.distanceRoute.findMany(),
  ]);

  const locMap = new Map(locRows.map(l => [l.name, l]));
  const uniqueNames = new Set();
  for (const r of distRows) {
    uniqueNames.add(r.origin);
    uniqueNames.add(r.destination);
  }

  const merged = Array.from(uniqueNames).map(name => {
    const l = locMap.get(name);
    return {
      name,
      type: l?.type || (name.includes('Badak NGL') ? 'terminal' : 'plant'),
      latitude: l?.latitude ?? null,
      longitude: l?.longitude ?? null,
    };
  });

  // ensure seeded Location rows also included
  for (const l of locRows) {
    if (!uniqueNames.has(l.name)) {
      merged.push({
        name: l.name,
        type: l.type,
        latitude: l.latitude ?? null,
        longitude: l.longitude ?? null,
      });
    }
  }
  res.json(merged);
});

router.get('/places/catalog', async (req, res) => {
  const [locRows, distRows] = await Promise.all([
    prisma.location.findMany(),
    prisma.distanceRoute.findMany(),
  ]);

  const locMap = new Map(locRows.map(l => [l.name, l]));
  const uniqueNames = new Set();
  for (const r of distRows) {
    uniqueNames.add(r.origin);
    uniqueNames.add(r.destination);
  }

  const places = Array.from(uniqueNames).map(name => {
    const l = locMap.get(name);
    return {
      name,
      type: l?.type || (name.includes('Badak NGL') ? 'terminal' : 'plant'),
      latitude: l?.latitude ?? null,
      longitude: l?.longitude ?? null,
    };
  });

  for (const l of locRows) {
    if (!uniqueNames.has(l.name)) {
      places.push({
        name: l.name,
        type: l.type,
        latitude: l.latitude ?? null,
        longitude: l.longitude ?? null,
      });
    }
  }

  res.json({
    places,
    terminals: places.filter((place) => place.type === 'terminal'),
    demands: places.filter((place) => place.type !== 'terminal'),
  });
});

// Risk section descriptions (II.1 - II.8)
router.get('/risk-sections', (req, res) => {
  res.json(Object.values(RISK_SECTION_DETAILS));
});

router.get('/risk-matrix/sections', async (req, res) => {
  try {
    const rows = await prisma.riskMatrix.findMany({ orderBy: { riskCode: 'asc' } });
    const groups = Object.values(RISK_SECTION_DETAILS).map((section) => ({
      ...section,
      risks: rows.map((row) => {
        const impacts = Object.fromEntries(
          Object.entries(row.values || {})
            .filter(([key]) => key.startsWith(`${section.code} `))
            .map(([key, value]) => [key.replace(`${section.code} `, ''), value])
        );

        return {
          riskCode: row.riskCode,
          variable: row.variable,
          impacts,
        };
      }).filter((risk) => Object.keys(risk.impacts).length > 0),
    }));

    res.json(groups);
  } catch (e) {
    res.status(500).json({ error: 'RiskMatrix section fetch error', detail: e.message });
  }
});

// NEW: RiskMatrix list (for dynamic frontend)
router.get('/risk-matrix', async (req, res) => {
  try {
    const rows = await prisma.riskMatrix.findMany({ orderBy: { riskCode: 'asc' } });
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: 'RiskMatrix fetch error', detail: e.message });
  }
});

// NEW: RiskMatrix by code
router.get('/risk-matrix/:riskCode', async (req, res) => {
  try {
    const row = await prisma.riskMatrix.findUnique({ where: { riskCode: req.params.riskCode } });
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json(row);
  } catch (e) {
    res.status(500).json({ error: 'RiskMatrix fetch error', detail: e.message });
  }
});

// LNG Properties for terminals
router.get('/lng-properties', async (req, res) => {
  try {
    const rows = await prisma.$queryRawUnsafe(`SELECT * FROM "LngProperty" ORDER BY "terminalName" ASC`);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch LNG properties', detail: err.message });
  }
});

module.exports = router;
