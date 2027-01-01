'use strict';
// 3-layer orchestration on top of the existing supply-chain engine (/api/supplychain/run).
// The legacy engine stays the cost core (CAPEX/OPEX, risk matrix, A* routing, weather). This module adds:
//   Layer 1: three critical points  CP1 = SC0/SC1/SC2(+custom) x topology, CP2 = MS0..MS6 access (trestle/offshore/dredging),
//            CP3 = RC-1..RC-4 receiving configuration; every option is evaluated and returned as a comparison matrix.
//   Layer 2: weather-aware re-run of the shortlist (legacy engine + Copernicus + bidirectional A*) plus TOM / dynamic inventory.
//   Layer 3: emissions, Monte Carlo, ranking and the playable cheapest-voyage simulation.
const prisma = require('../config/db');
const crypto = require('crypto');
const runCtrl = require('../controllers/supplychainRun.controller');
const { updateJobProgress } = require('./runProgressService');
const { validateSupplyChainInput } = require('../middlewares/supplychain.middleware');
const S = require('./layered/siteData');
const F = require('./layered/forecast');
const W = require('./weatherService');
const L = require('./layered');
const { getConfigSnapshot } = require('./layered/configStore');
const { getSiteConditions } = require('./layered/siteGeo');
const { criticalPoint, levelById } = require('./layered/siteModel');
const { evaluateRC } = require('./layered/terminalModel');
const refCurves = require('./layered/refCurves');
const { reconcileReceivingCost } = require('./layered/costReconciliation');
const { cachedHistoricalExtremes, DEFAULT_RADIUS_KM } = require('./layered/weatherHistory');
const { historicalSiteWeather } = require('./layered/historicalSiteWeather');
const { validateHybridMatrixInput, buildLegacyHybridMatrix, matrixCandidateForLayer2 } = require('./layered/legacyHybridMatrix');
const { evaluateScheduleLayer2 } = require('./layered/scheduleLayer2');
const { persistLayer2Telemetry } = require('./layered/layer2Telemetry');
// TOM Rev.03.1 + VWRM + inventori sepanjang time horizon (Layer 2) dan playback horizon (Layer 3)
const { runLayer2Operability, normalizeLayer2Options } = require('./layered/tom/layer2Operability');
const { resolveHorizon } = require('./layered/tom/horizonSimulator');
const { ghvBtuScfFor, demandMmscfdOf, demandBbtudOf } = require('./layered/demandUnits');
const { resolveWeatherWindow, describeHorizonWeather, applyHorizonCorridor } = require('./layered/layer2SeaPassage');

const SECTIONS = ['II.1', 'II.2', 'II.3', 'II.4', 'II.5', 'II.6', 'II.7', 'II.8'];
const WEATHER_RISK_CODE = 'R22'; // "Cuaca buruk"
const MAX_TOPOLOGY_COMPARE = 5;
const runs = new Map();

// The Layer 1 engine reports the receiving/origin split as "Location ..." / "Terminal ..." columns; the layered model
// (reconciliation, hybrid matrix, P2P merge) reads them as "Receiving ..." / "Origin ...". Alias only; values are untouched.
const SPLIT_ALIASES = [
  ['Receiving CAPEX (USD)', 'Location CAPEX (USD)'], ['Receiving OPEX (USD/year)', 'Location OPEX (USD/year)'],
  ['Origin CAPEX (USD)', 'Terminal CAPEX (USD)'], ['Origin OPEX (USD/year)', 'Terminal OPEX (USD/year)'],
];
function addSplitAliases(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return;
  for (const [alias, source] of SPLIT_ALIASES) {
    if (Number.isFinite(row[alias])) continue;
    if (Number.isFinite(row[source])) { row[alias] = row[source]; continue; }
    // Hub & spoke: mother (M_) + feeders (F1_..F5_) are separate vessel blocks
    const parts = ['M_', 'F1_', 'F2_', 'F3_', 'F4_', 'F5_'].map((p) => row[`${p}${source}`]).filter(Number.isFinite);
    if (parts.length) row[alias] = parts.reduce((a, b) => a + b, 0);
  }
}
function aliasEngineBody(body) {
  if (!body || typeof body !== 'object') return body;
  for (const rows of Object.values(body.tables || {})) if (Array.isArray(rows)) rows.forEach(addSplitAliases);
  if (Array.isArray(body.results)) body.results.forEach(addSplitAliases);
  addSplitAliases(body.topResult);
  return body;
}

const callRun = async (body) => {
  const version = await prisma.supplyChainDataVersion.findUnique({ where: { id: 1 }, select: { version: true } });
  if (!version) throw Object.assign(new Error('Data supply chain belum di-seed'), { statusCode: 503 });
  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      status(c) { this.statusCode = c; return this; },
      json(o) { resolve({ status: this.statusCode, body: aliasEngineBody(o) }); },
    };
    // Run bersarang selalu sinkron di dalam job layer (asyncJob hanya berlaku untuk request HTTP terluar).
    const { asyncJob: _async, ...syncBody } = body;
    const req = { body: JSON.parse(JSON.stringify(syncBody)), params: {}, headers: {} };
    // Same validation as /run, but isolate layered results by engine/data version.
    validateSupplyChainInput(req, res, () => {
      req.runKey = crypto.createHash('sha256').update(`${req.runKey}|receiving-origin-route-components-4|data-${version.version}`).digest('hex');
      runCtrl.runUnified(req, res).catch((err) => resolve({ status: 500, body: { error: 'Engine run error', detail: err.message } }));
    });
  });
};

const TOPOLOGIES = ['point-to-point', 'milk-run', 'hub-spoke'];

// Nama armada dari engine dapat berformat "KAGUYA (M) -> Coralius (F1)", "3x Shinju Maru No. 2" atau "[K1] A + [K2] B".
// Selalu dinormalkan ke nama kapal di katalog sebelum dicari di database.
const cleanVesselName = (n) => String(n ?? '')
  .replace(/^\s*\d+x\s+/i, '')
  .replace(/^\s*\[K\d+\]\s*/i, '')
  .replace(/\s*\((?:Armada Kembar|M|F\d+)\)\s*$/i, '')
  .trim();
const { designOf, candidateName, designName, vesselsOf } = require('./layered/l1Design');
const splitVesselNames = (vessel) => String(vessel ?? '').split(/ -> | \+ /).map(cleanVesselName).filter(Boolean);
// Topologi dijalankan langsung oleh engine Layer 1 (sama seperti tombol Run): point-to-point = satu kapal dedikasi per
// lokasi (kapal tunggal bila 1 lokasi), milk-run, hub-spoke. Label metode pada log/laporan selalu mengikuti topologi.
async function runEngine(run, topology) {
  const locs = run.locations || [];
  // Jumlah kapal tidak boleh melebihi jumlah lokasi pada run engine itu sendiri (0 = otomatis tetap 0).
  const fleetFor = (count) => (Number(run.numVessels) > 0 ? Math.max(1, Math.min(Number(run.numVessels), count)) : run.numVessels);
  if (topology === 'point-to-point') {
    return callRun({ ...run, method: 'point-to-point', numVessels: Math.max(1, locs.length) });
  }
  return callRun({ ...run, method: topology === 'hub-spoke' ? 'hub-spoke' : 'milk-run', numVessels: fleetFor(locs.length) });
}
const pickRow = (r, keys) => { for (const k of keys) if (r && r[k] != null) return Number(r[k]) || 0; return 0; };

function mainTable(tables = {}) {
  return tables.milkRun || tables.system || tables.pointToPoint || tables.hubSpoke || tables.ranking || [];
}

function riskFor(code, allCodes, custom) {
  if (code === 'SC0') return null;
  if (code === 'SC-CUSTOM') return { selections: custom };
  const codes = code === 'SC1' ? [WEATHER_RISK_CODE] : allCodes;
  return { selections: Object.fromEntries(SECTIONS.map((s) => [s, codes])) };
}

// Skenario utama (Top Skenario) untuk peta/tabel engine, shortlist Layer 2 dan hitung ulang cuaca.
const primaryScenario = (body, hasCustom) => body.scenario || (hasCustom ? 'SC-CUSTOM' : 'SC0');

const hasSelections = (risk) => risk?.selections && Object.values(risk.selections).some((v) => Array.isArray(v) && v.length);

function summarizeRow(row, pyears) {
  const capex = pickRow(row, ['Total CAPEX (USD)', 'System CAPEX (USD)']);
  const opex = pickRow(row, ['Total OPEX (USD/year)', 'System OPEX (USD/year)']);
  const vessel = row['Nama Kapal'] || [row['M_Nama Kapal'], row['F1_Nama Kapal']].filter(Boolean).join(' -> ');
  return {
    vessel, route: row.Rute || row.route || row.M_Rute, draft: row['Draft (m)'] ?? row['M_Draft (m)'] ?? null,
    capexUsd: capex, opexUsdYr: opex, annualUsd: capex / pyears + opex,
    engineReceivingCapexUsd: row['Receiving CAPEX (USD)'], engineReceivingOpexUsdYr: row['Receiving OPEX (USD/year)'],
    engineOriginCapexUsd: row['Origin CAPEX (USD)'], engineOriginOpexUsdYr: row['Origin OPEX (USD/year)'],
    costUsdMmbtu: pickRow(row, ['Total Cost (USD/MMBTU)', 'Total Cost USD/MMBTU', 'System Cost (USD/MMBTU)']),
    capexUsdMmbtu: pickRow(row, ['Total CAPEX USD/MMBTU']), opexUsdMmbtu: pickRow(row, ['Total OPEX (USD/MMBTU)']),
    distanceNm: pickRow(row, ['Total Jarak (NM)', 'M_Total Jarak (NM)']), speedKnot: pickRow(row, ['Speed (knot)', 'M_Speed (knot)']),
  };
}

async function loadScope(body) {
  const names = [...(body.locations || [])];
  const terminalName = Array.isArray(body.terminal) ? body.terminal[0] : body.terminal;
  const rows = await prisma.location.findMany({ where: { name: { in: [terminalName, ...names].filter(Boolean) } } });
  const byName = new Map(rows.map((r) => [r.name, r]));
  return { byName, terminal: byName.get(terminalName), stops: names.map((n) => byName.get(n)).filter(Boolean) };
}

async function layer1(body) {
  const snap = await getConfigSnapshot();
  return S.withConfig(snap.config, snap.version, () => layer1Inner(body, snap));
}

async function layer1Inner(body, snap) {
  const pyears = Number(body.params?.Penyaluran) || 20;
  const demandOf = (n) => demandBbtudOf(body, n); // input MMSCFD → BBTUD
  // Klasifikasi site penerima selalu memakai maksimum historis angin dan gelombang (WeatherGridFrame), tanpa centang.
  // Radius kosong = 25 km; bila tidak ada pusat grid di dalamnya dicoba 50 km lalu 100 km (weatherHistory.js).
  const radiusInput = body.historicalWeatherRadiusKm;
  const historyRadius = radiusInput === undefined || radiusInput === null || radiusInput === '' ? DEFAULT_RADIUS_KM : Number(radiusInput);
  if (!Number.isFinite(historyRadius) || historyRadius <= 0 || historyRadius > 100) {
    throw Object.assign(new Error('Radius cuaca historis harus lebih dari 0 dan paling besar 100 km'), { statusCode: 400 });
  }
  const totalBbtud = (body.locations || []).reduce((s, n) => s + demandOf(n), 0);
  if (!totalBbtud) throw Object.assign(new Error('demand per lokasi wajib diisi'), { statusCode: 400 });
  const hybridMatrixConfig = validateHybridMatrixInput(body.hybridMatrix, body.locations || []);
  if (hybridMatrixConfig && body.topologyMode && body.topologyMode !== 'hybrid') {
    throw Object.assign(new Error('Matriks hybrid gabungan memerlukan topologyMode hybrid'), { statusCode: 400 });
  }
  if (hybridMatrixConfig && (!Number.isFinite(Number(body.params?.Penyaluran)) || Number(body.params.Penyaluran) <= 0 ||
      new Set(body.locations).size !== body.locations.length ||
      body.locations.some((name) => !Number.isFinite(Number(body.demand?.[name])) || Number(body.demand[name]) <= 0))) {
    throw Object.assign(new Error('Matriks hybrid memerlukan demand positif tiap lokasi berbeda dan periode penyaluran positif'), { statusCode: 400 });
  }

  const riskRows = await prisma.riskMatrix.findMany({ select: { riskCode: true } });
  const allCodes = riskRows.map((r) => r.riskCode);
  const custom = hasSelections(body.risk) ? body.risk.selections : null;
  const scDefs = [
    { id: 'SC0', name: 'Tanpa risiko (nominal)' },
    { id: 'SC1', name: 'Risiko cuaca saja (R22)' },
    { id: 'SC2', name: 'Seluruh risiko terintegrasi' },
    ...(custom ? [{ id: 'SC-CUSTOM', name: 'Risiko pilihan modal' }] : []),
  ];
  const n = (body.locations || []).length;
  if (body.topologyMode === 'hub-spoke' && n < 2) throw Object.assign(new Error('Hub-spoke memerlukan minimal dua lokasi penerima'), { statusCode: 400 });
  // topologyMode: point-to-point | milk-run | hub-spoke | hybrid (compare all, keep the cheapest per SC)
  const mode = TOPOLOGIES.includes(body.topologyMode) ? body.topologyMode : 'hybrid';
  const topologies = n === 1 ? ['milk-run'] : mode === 'hybrid' ? TOPOLOGIES : [mode];
  const pick = (all, ids) => { const f = Array.isArray(ids) && ids.length ? all.filter((x) => ids.includes(x.id)) : all; return f.length ? f : all; };
  let LV = pick(S.SITE_LEVELS, body.siteLevels);
  const RCD = pick(S.RC_DEFS, body.receivingConfigs);

  // Uji sensitivitas dapat meminta lebih dari 20 rancangan termurah per skenario (body.layer1TopN); kosong = 20 seperti referensi.
  const wideLimit = Number(body.layer1TopN) > 20 ? Math.min(200, Math.floor(Number(body.layer1TopN))) : null;
  const cp1 = [];
  for (const sc of scDefs) {
    for (const method of topologies) {
      if (method === 'hub-spoke' && n < 2) continue;
      const risk = riskFor(sc.id, allCodes, custom);
      updateJobProgress({ stage: 'layer1_topology', message: `Layer 1: skenario ${sc.id} · topologi ${method}`, detail: `Evaluasi ${cp1.length + 1} dari ${scDefs.length * topologies.length} kombinasi skenario x topologi` });
      // Layer 1 is nominal-weather screening; weather is only applied from Layer 2
      const { weatherTimestamp: _w, weatherEnabled: _we, ...nominal } = body;
      const { status, body: out } = await runEngine({ ...nominal, numVessels: 1, risk: risk || undefined, screening: true, ...(wideLimit ? { resultLimit: wideLimit } : {}) }, method);
      if (status !== 200) { cp1.push({ sc: sc.id, scName: sc.name, topology: method, error: out?.error || out?.detail || `HTTP ${status}` }); continue; }
      const rows = mainTable(out.tables);
      cp1.push({
        sc: sc.id, scName: sc.name, topology: n === 1 ? 'point-to-point' : method, runKey: out.runKey,
        top: rows.slice(0, 5).map((r) => summarizeRow(r, pyears)),
        all: rows.map((r) => Object.defineProperty(summarizeRow(r, pyears), 'row', { value: r, enumerable: false })), // seluruh kapal layak (untuk Layer 2: semua kapal diuji); dibuang sebelum respons
      });
    }
  }
  const okRows = cp1.filter((r) => r.top?.length);
  if (!okRows.length) throw Object.assign(new Error(cp1[0]?.error || 'tidak ada skenario layak dari engine'), { statusCode: 422 });

  // hybrid = cheapest topology per SC (the point at which the preferred topology flips is the critical point)
  const hybrid = scDefs.map((sc) => {
    const c = okRows.filter((r) => r.sc === sc.id).sort((a, b) => a.top[0].costUsdMmbtu - b.top[0].costUsdMmbtu);
    return c.length ? { sc: sc.id, bestTopology: c[0].topology, vessel: c[0].top[0].vessel, costUsdMmbtu: c[0].top[0].costUsdMmbtu,
      alternatives: c.map((x) => ({ topology: x.topology, costUsdMmbtu: x.top[0].costUsdMmbtu })) } : null;
  }).filter(Boolean);

  // CP2 + CP3 : site level MS0..MS6 x RC-1..RC-4 for each demand point, reference vessel = best of SC0
  return (async () => {
    const scope = await loadScope(body);

    // Klasifikasi site: maksimum historis per lokasi (satu lintasan frame untuk semua lokasi, cache 12 jam).
    // Bila histori tidak tersedia / tidak lengkap / melampaui MS6, lokasi itu memakai P90 prakiraan dan alasannya dicatat.
    let historyResults;
    try {
      historyResults = await cachedHistoricalExtremes(scope.stops.map((l) => l.id), { radiusKm: historyRadius });
    } catch (e) {
      if (e.statusCode === 400) throw e;
      historyResults = scope.stops.map(() => ({ error: e }));
    }
    let fc = null;
    let fcLoaded = false;
    const forecastFallback = async () => {
      if (!fcLoaded) {
        fcLoaded = true;
        try { fc = await F.loadScenarios({ days: Number(body.forecastDays) || 30 }); } catch (_) { fc = null; }
      }
      return fc;
    };
    const detections = [];
    for (let k = 0; k < scope.stops.length; k++) {
      const loc = scope.stops[k];
      const outcome = historyResults[k] || { error: new Error('hasil histori tidak tersedia') };
      let history = outcome.history || null;
      let weatherOverrides = {};
      let historyNote = null;
      if (history) {
        try { weatherOverrides = historicalSiteWeather(history, S.SITE_LEVELS, loc.name); }
        catch (e) { historyNote = e.message; history = null; }
      } else {
        historyNote = outcome.error?.message || 'histori tidak tersedia';
      }
      if (history && outcome.widened) historyNote = `radius diperlebar ke ${outcome.radiusKm} km karena tidak ada pusat grid dalam ${outcome.requestedRadiusKm} km`;
      const forecast = history ? null : await forecastFallback();
      const site = await getSiteConditions({ id: loc.id, name: loc.name, latitude: loc.latitude, longitude: loc.longitude }, { fc: forecast, overrides: weatherOverrides });
      detections.push({ loc, site, history, historyNote, forecast });
    }

    // Level yang terdeteksi (atau dipilih pengguna) selalu ikut dievaluasi walau di luar filter MS yang dipilih.
    const neededLevels = new Set(detections.map((d) => body.infraByLocation?.[d.loc.name]?.level || d.site.level));
    if (S.SITE_LEVELS.some((l) => neededLevels.has(l.id) && !LV.some((x) => x.id === l.id))) {
      LV = S.SITE_LEVELS.filter((l) => neededLevels.has(l.id) || LV.some((x) => x.id === l.id));
    }

    const refName = splitVesselNames(hybrid.find((h) => h.sc === 'SC0')?.vessel || okRows[0].top[0].vessel)[0];
    const refV = await prisma.vessel.findFirst({ where: { name: refName } });
    if (!refV) throw Object.assign(new Error(`Kapal referensi tidak ditemukan: ${refName}`), { statusCode: 422 });
    const vessel = {
      name: refV.name, capacityM3: refV.capacityM3, draft: refV.draft || 8, speedKnot: refV.speedKnot,
    };
    const ctxYear = { analysisYear: body.params?.analysis_year, inflationRate: body.params?.inflation_rate };
    const ref = await refCurves.load(true);
    const fx = S.ASSUMPTIONS.fx.idrPerUsd;
    const sites = [];
    const siteCosts = new Map();
    for (const { loc, site, history, historyNote, forecast } of detections) {
      const bbtud = demandOf(loc.name);
      const dailyM3 = (bbtud * 1000) / S.lngEnergyMmbtuPerM3For(scope.terminal?.name);
      const mmscfd = demandMmscfdOf(body, loc.name);
      const analysisYear = ctxYear.analysisYear ?? new Date().getFullYear();
      const orf = refCurves.oruOrfCapexUsd(ref, mmscfd, { idrPerUsd: fx, analysisYear, inflation: ctxYear.inflationRate ?? 0.03 });
      if (!orf || orf.orfCapacityMmscfd == null) throw new Error(`Data CAPEX ORF tidak tersedia untuk ${loc.name}`);
      const orfDetail = { ...orf, idrPerUsd: fx, analysisYear };
      siteCosts.set(loc.name, { dailyM3, mmscfd, orfDetail });
      const dReq = vessel.draft + 2;
      const critical = ['LNGC', 'FSRU', 'FSU'].map((rcv) => criticalPoint({
        name: loc.name, site, dReq: rcv !== 'LNGC' ? Math.max(dReq, 11) : dReq, receiver: rcv, vesselCapacityM3: vessel.capacityM3,
      }));
      const levels = LV.map((lv) => {
        const forced = { level: lv.id, profile: null };
        const rcs = RCD.map((rc) => {
          const r = evaluateRC({ site: forced, vessel, dailyM3, demandMmscfd: mmscfd, rc, orfCapexUsd: orf.orfMeteringUsd, orfDetail, ...ctxYear });
          return r.feasible
            ? { rc: rc.id, name: rc.name, receiver: rc.receiver, capexUsd: r.capexUsd, opexUsdYr: r.opexUsdYr, annualUsd: r.annualUsd,
              items: r.items, requiredLengthM: r.requiredLengthM, storageM3: r.storageM3, fsruCostMode: r.fsruCostMode || null, fsruAssetName: r.fsruAssetName || null, fsuName: r.fsuName || null,
              fsruCostAlternatives: r.fsruCostAlternatives || null }
            : { rc: rc.id, name: rc.name, receiver: rc.receiver, feasible: false, reason: r.reason };
        });
        return { level: lv.id, name: lv.name, W: lv.W, Hs: lv.Hs, C: lv.C, T: lv.T, L: lv.L, D: lv.D, E: lv.E, G: lv.G, rcs };
      });
      sites.push({
        locationId: loc.id, name: loc.name, demandBbtud: bbtud,
        detected: { level: site.level, levelName: levelById(site.level).name, hsM: site.hs, windKt: site.windKt, currentKt: site.currentKt, tideM: site.tideM, lPerD: site.lPerD, source: site.source, confidence: site.classification?.confidence, weatherBasis: history ? 'historical-maxima' : (forecast ? 'forecast-p90' : 'default'), historyNote, history },
        critical, levels,
      });
    }

    let combinedHybridMatrix = null;
    if (hybridMatrixConfig) {
      if (scope.stops.length !== n || (Array.isArray(body.terminal) && body.terminal.length !== 1)) {
        throw Object.assign(new Error('Matriks hybrid memerlukan satu terminal dan lokasi penerima yang lengkap di database'), { statusCode: 400 });
      }
      const { weatherTimestamp: _w, weatherEnabled: _we, ...nominal } = body;
      const vessels = await prisma.vessel.findMany({ where: { eligibleForOptimization: true } });
      combinedHybridMatrix = await buildLegacyHybridMatrix({
        config: hybridMatrixConfig, body, scenarios: scDefs, levels: LV, rcDefs: RCD, years: pyears, siteCosts, vessels,
        runSubset: async (sc, method, members) => {
          const risk = riskFor(sc, allCodes, custom);
          const result = await runEngine({
            ...nominal, locations: members, demand: Object.fromEntries(members.map((name) => [name, body.demand[name]])),
            numVessels: 1, risk: risk || undefined, screening: true,
          }, method);
          return { ...result, rows: result.status === 200 ? mainTable(result.body.tables) : [] };
        },
      });
    }

    // Replace receiver-side engine costs only; preserve loading-terminal and shipping costs.
    const denom = totalBbtud * 1000 * 365;
    const matrix = [];
    for (const h of hybrid) {
      const sel = okRows.find((r) => r.sc === h.sc && r.topology === h.bestTopology);
      const top = sel.top[0];
      for (const lv of LV) {
        for (const rcDef of RCD) {
          let rcAnnual = 0, feasible = true, capex = 0, opex = 0;
          for (const s of sites) {
            const r = s.levels.find((x) => x.level === lv.id).rcs.find((x) => x.rc === rcDef.id);
            if (r.feasible === false) { feasible = false; break; }
            rcAnnual += r.annualUsd; capex += r.capexUsd; opex += r.opexUsdYr;
          }
          if (!feasible) { matrix.push({ sc: h.sc, level: lv.id, rc: rcDef.id, feasible: false }); continue; }
          const reconciliation = reconcileReceivingCost({
            totalCapex: top.capexUsd, totalOpex: top.opexUsdYr,
            receivingCapex: top.engineReceivingCapexUsd, receivingOpex: top.engineReceivingOpexUsdYr,
            years: pyears, newReceivingAnnual: rcAnnual,
          });
          matrix.push({
            sc: h.sc, topology: h.bestTopology, vessel: top.vessel, level: lv.id, rc: rcDef.id, feasible: true,
            terminalCapexUsd: capex, terminalOpexUsdYr: opex, terminalAnnualUsd: rcAnnual,
            engineReceivingCapexUsd: top.engineReceivingCapexUsd, engineReceivingOpexUsdYr: top.engineReceivingOpexUsdYr,
            engineReceivingAnnualUsd: reconciliation.engineReceivingAnnual, engineNetAnnualUsd: reconciliation.engineNetAnnual,
            totalAnnualUsd: reconciliation.totalAnnual, costUsdMmbtu: reconciliation.totalAnnual / denom,
            rcRiskApplied: false,
          });
        }
      }
    }
    const feasibleM = matrix.filter((m) => m.feasible);
    const bestBySc = scDefs.map((sc) => feasibleM.filter((m) => m.sc === sc.id).sort((a, b) => a.costUsdMmbtu - b.costUsdMmbtu)[0]).filter(Boolean);
    const bestByLevel = LV.map((lv) => feasibleM.filter((m) => m.level === lv.id && m.sc === (bestBySc[0]?.sc)).sort((a, b) => a.costUsdMmbtu - b.costUsdMmbtu)[0]).filter(Boolean);
    const flips = bestByLevel.filter((m, i) => i > 0 && m.rc !== bestByLevel[i - 1].rc).map((m) => ({ atLevel: m.level, newBestRc: m.rc }));

    // Shortlist = kapal Top Skenario (skenario + topologi yang sama dengan engineView, biaya persis sama) lebih dulu,
    // lalu kapal tambahan dari run lain dengan biaya termurahnya masing-masing (label SC/topologi dari run termurah itu).
    const vesselNamesOf = splitVesselNames;
    const primarySc = primaryScenario(body, scDefs.some((s) => s.id === 'SC-CUSTOM'));
    const primaryBest = hybrid.find((h) => h.sc === primarySc) || hybrid.slice().sort((a, b) => a.costUsdMmbtu - b.costUsdMmbtu)[0];
    const primaryRun = primaryBest && okRows.find((r) => r.sc === primaryBest.sc && r.topology === primaryBest.bestTopology);
    const shortlist = [];
    const seen = new Set();
    const push = (vessel, cost, sc, topology, primary) => { shortlist.push({ vessel, bestCostUsdMmbtu: cost, sc, topology, primary }); seen.add(vessel); };
    for (const t of primaryRun?.top || []) {
      for (const vn of vesselNamesOf(t.vessel)) if (!seen.has(vn)) push(vn, t.costUsdMmbtu, primaryRun.sc, primaryRun.topology, true);
    }
    const cheapest = new Map();
    for (const r of okRows) for (const t of r.top) for (const vn of vesselNamesOf(t.vessel)) {
      if (seen.has(vn)) continue;
      const cur = cheapest.get(vn);
      if (!cur || t.costUsdMmbtu < cur.bestCostUsdMmbtu) cheapest.set(vn, { vessel: vn, bestCostUsdMmbtu: t.costUsdMmbtu, sc: r.sc, topology: r.topology, primary: false });
    }
    shortlist.push(...[...cheapest.values()].sort((a, b) => a.bestCostUsdMmbtu - b.bestCostUsdMmbtu));

    // Kandidat Layer 2 = SEMUA kapal yang layak di salah satu skenario × topologi Layer 1 (biaya termurahnya),
    // urut: kapal Top Skenario dulu lalu termurah. Shortlist top-K tetap dipakai sub-engine (A* + forecast) yang lebih berat.
    // Tiap kandidat membawa rancangan Layer 1 termurahnya (hub, feeder, urutan rute, storage per lokasi); hub-spoke = satu kandidat per mother.
    const l2Candidates = [];
    const terminalName = scope.terminal?.name;
    const seenAll = new Set();
    const addCandidates = (list, primary) => {
      for (const { r, t } of list) {
        const design = designOf(t.row, r.topology, terminalName);
        const vessel = (wideLimit ? designName : candidateName)(design, t.vessel);
        if (!vessel || seenAll.has(vessel)) continue; seenAll.add(vessel);
        l2Candidates.push({ vessel, bestCostUsdMmbtu: t.costUsdMmbtu, sc: r.sc, topology: r.topology, primary, fleetCount: design?.partitions?.length || (String(t.vessel || '').match(/^\s*(\d+)x\s+/) || [])[1] * 1 || null, design });
      }
    };
    // Batas diperlebar: urut biaya dari semua topologi pada skenario utama, supaya mode hybrid tidak terisi satu topologi saja.
    if (wideLimit) addCandidates(okRows.filter((r) => r.sc === primarySc).flatMap((r) => (r.all || []).map((t) => ({ r, t }))).sort((a, b) => a.t.costUsdMmbtu - b.t.costUsdMmbtu), true);
    addCandidates((primaryRun?.all || []).map((t) => ({ r: primaryRun, t })), true);
    addCandidates(okRows.flatMap((r) => (r.all || []).map((t) => ({ r, t }))).sort((a, b) => a.t.costUsdMmbtu - b.t.costUsdMmbtu), false);
    for (const r of cp1) delete r.all;

    // per-location infra choice (map selector): user choice via body.infraByLocation, otherwise detected level + cheapest feasible RC
    const infraPlan = sites.map((s) => {
      const want = body.infraByLocation?.[s.name] || {};
      const lvId = want.level || s.detected.level;
      const lvRow = s.levels.find((x) => x.level === lvId) || s.levels.find((x) => x.level === s.detected.level) || s.levels[0];
      const feas = (lvRow?.rcs || []).filter((r) => r.feasible !== false);
      const chosen = (want.rc && feas.find((r) => r.rc === want.rc)) || [...feas].sort((a, b) => a.annualUsd - b.annualUsd)[0] || null;
      return {
        locationId: s.locationId, name: s.name, level: lvRow?.level, rc: chosen?.rc || null, rcName: chosen?.name || null, userSelected: !!(want.level || want.rc),
        weatherBasis: s.detected.weatherBasis, historyNote: s.detected.historyNote || null,
        capexUsd: chosen?.capexUsd ?? null, opexUsdYr: chosen?.opexUsdYr ?? null, annualUsd: chosen?.annualUsd ?? null,
        options: (lvRow?.rcs || []).map((r) => ({ rc: r.rc, name: r.name, feasible: r.feasible !== false, annualUsd: r.annualUsd ?? null, capexUsd: r.capexUsd ?? null, reason: r.reason || null })),
      };
    });

    const currentVersion = await prisma.supplyChainDataVersion.findUnique({ where: { id: 1 }, select: { version: true } });
    if (!currentVersion || currentVersion.version !== snap.version) {
      throw Object.assign(new Error('Data supply chain berubah selama perhitungan; jalankan kembali Layer 1'), { statusCode: 409 });
    }

    return {
      infraPlan,
      criticalPoints: {
        cp1_scenario: { description: 'SC0/SC1/SC2 x topologi; hybrid = topologi termurah per SC', scenarios: cp1, hybrid, best: bestBySc.sort((a, b) => a.costUsdMmbtu - b.costUsdMmbtu)[0] || null },
        cp2_site: { description: 'MS0..MS6 : trestle vs offshore pipeline vs dredging; breakeven panjang trestle', sites },
        cp3_receiving: { description: 'RC-1..RC-4 per level site', bestByLevel, rcFlips: flips },
      },
      matrix, combinedHybridMatrix, shortlist: shortlist.slice(0, Math.max(3, Math.min(10, Number(body.topK) || 5))), l2Candidates,
      referenceVessel: vessel, dataVersion: S.DATA_VERSION, configVersion: snap.version,
      locations: [scope.terminal, ...scope.stops].filter(Boolean).map((l) => ({ id: l.id, name: l.name, type: l.type, latitude: l.latitude, longitude: l.longitude })),
    };
  })();
}

// Map legacy location names to layered ids so TOM / inventory / emissions reuse the same locations.
async function layeredBody(body, shortlist, infraPlan = []) {
  const scope = await loadScope(body);
  const names = body.locations || [];
  if (!scope.terminal || !Array.isArray(names) || !names.length || names.length > 10 || new Set(names).size !== names.length ||
      scope.stops.length !== names.length || scope.stops.some((stop) => stop.type !== 'plant' || stop.id === scope.terminal.id)) {
    throw Object.assign(new Error('Sub-engine memerlukan terminal valid dan 1–10 lokasi plant berbeda yang tersedia di database'), { statusCode: 422 });
  }
  if (scope.stops.some((stop) => !Number.isFinite(Number(body.demand?.[stop.name])) || Number(body.demand?.[stop.name]) <= 0)) {
    throw Object.assign(new Error('Demand positif wajib diisi untuk setiap lokasi sub-engine'), { statusCode: 422 });
  }
  const demands = {};
  scope.stops.forEach((s) => { demands[s.id] = demandBbtudOf(body, s.name, scope.terminal.name) || undefined; });
  const overrides = {};
  for (const s of scope.stops) {
    const o = body.infraByLocation?.[s.name] || {};
    // Level dari klasifikasi historis otomatis diteruskan ke sub-engine agar semua layer memakai kelas site yang sama.
    const plan = infraPlan.find((p) => p.name === s.name);
    const level = o.level || (plan?.weatherBasis === 'historical-maxima' ? plan.level : null);
    if (level || o.rc) overrides[s.id] = { ...(level ? { level } : {}), ...(o.rc ? { rc: o.rc } : {}) };
  }
  return {
    sourceId: scope.terminal?.id, stopIds: scope.stops.map((s) => s.id), demands, vesselNames: shortlist.map((s) => s.vessel), overrides,
    topK: body.topK, forecastDays: body.forecastDays, mcSamples: body.mcSamples,
    topologyMode: body.topologyMode || 'hybrid',
    analysisYear: body.params?.analysis_year, inflationRate: body.params?.inflation_rate, heatingValue: ghvBtuScfFor(body, scope.terminal.name),
    fuelUsdPerTon: body.layer2FuelUsdPerTon,
    ownership: 'charter',
    // Layer 2 (TOM Rev.03.1 + inventori horizon): diteruskan ke ctx runLayer2 oleh services/layered/index.js
    serviceLevelTarget: normalizeLayer2Options(body).serviceLevelTarget,
    horizonDays: resolveHorizon(body).days,
    tomOptions: normalizeLayer2Options(body).tomOptions,
    pairCompatibility: body.pairCompatibility || undefined,
    vwrmOptions: body.vwrmOptions || undefined,
    // Parameter tangki & muatan Layer 1 agar inventori sub-engine tidak melanggar asumsi L1
    l1Params: { filling_pct: body.params?.filling_pct, unpumpable_pct: body.params?.unpumpable_pct, maintenance_days: body.params?.maintenance_days },
    layer2InitialFillPct: normalizeLayer2Options(body).initialFillPct,
    blackoutPriceUsdMmbtu: normalizeLayer2Options(body).blackoutPrice.moderate,
  };
}

// Full legacy engine run (same response shape as POST /run: tables with waypoints, berth/port report, riskSummary) so every layer can draw on the one map.
async function engineView(body, l1, { weather, vessels, topN, restrict = true }) {
  const cp1 = l1.criticalPoints.cp1_scenario;
  // Skenario utama mengikuti input pengguna (paritas Code Layer 1): SC-CUSTOM bila risiko dicentang di modal, selain itu
  // SC0 nominal; `scenario` pada body menimpa.
  const sc = primaryScenario(body, cp1.scenarios.some((s) => s.sc === 'SC-CUSTOM'));
  const best = cp1.hybrid.find((h) => h.sc === sc) || cp1.best;
  const riskRows = await prisma.riskMatrix.findMany({ select: { riskCode: true } });
  const custom = hasSelections(body.risk) ? body.risk.selections : null;
  const risk = riskFor(sc, riskRows.map((r) => r.riskCode), custom);
  const topo = best?.bestTopology || best?.topology;
  const method = TOPOLOGIES.includes(topo) ? topo : 'milk-run';
  const names = vessels || l1.shortlist.map((s) => s.vessel);
  // restrict=true (hitung ulang cuaca Layer 2/3): hanya kapal shortlist. restrict=false (tampilan Layer 1): seluruh armada
  // seperti tombol Run sehingga tabel dan peta identik dengan Code Layer 1 untuk input yang sama.
  const run = { ...body, numVessels: body.numVessels ?? 1, risk: risk || undefined, vessels: restrict ? names.slice(0, topN || names.length) : body.vessels };
  if (weather) {
    // Centang "Aktifkan Cuaca" di form hanya untuk Layer 1. Re-run Layer 2 selalu memakai cuaca; tanpa baris ini
    // weatherEnabled=false dari form membuat engine membuang weatherTimestamp dan Layer 2 berjalan tanpa cuaca.
    run.weatherEnabled = true;
    run.weatherTimestamp = body.weatherTimestamp || weather.timestamp || W.currentSlot().toISOString();
  } else { delete run.weatherTimestamp; delete run.weatherEnabled; }
  const { status, body: out } = await runEngine(run, method);
  if (status !== 200) throw Object.assign(new Error(out?.error || `engine HTTP ${status}`), { statusCode: 422 });
  return { sc, method, out };
}

// Legs already routed by the Layer 1 engine for each vessel, keyed "vessel|from|to" (reverse direction derived), so Layer 2/3 reuse them.
function engineRouteMap(rows) {
  const routes = {};
  const put = (vessel, from, to, nm, waypoints) => {
    const key = `${vessel}|${from}|${to}`;
    if (!routes[key]) routes[key] = { nm, waypoints };
  };
  for (const row of rows) {
    for (const [key, legs] of Object.entries(row)) {
      const m = key.match(/^((?:M|F\d+|V\d+)_)?routeLegs$/);
      if (!m || !Array.isArray(legs)) continue;
      const vessel = row[`${m[1] || ''}Nama Kapal`];
      if (!vessel) continue;
      for (const leg of legs) {
        if (!leg?.origin || !leg?.dest || !Array.isArray(leg.waypoints) || leg.waypoints.length < 2 || !Number.isFinite(leg.dist)) continue;
        put(vessel, leg.origin, leg.dest, leg.dist, leg.waypoints);
        put(vessel, leg.dest, leg.origin, leg.dist, [...leg.waypoints].reverse());
      }
    }
  }
  return routes;
}

async function weatherRerun(body, l1, weatherWindow) {
  // Layer 2 menguji SEMUA kapal dengan cuaca 3 jam: early stopping engine (target 3 kapal layak / +8) dimatikan di sini saja;
  // tombol Run & tampilan Layer 1 tetap memakai early stopping (paritas Code Layer 1). params ikut hash runKey → cache terpisah.
  const { sc, method, out } = await engineView({ ...body, params: { ...(body.params || {}), exhaustiveVesselScan: true } }, l1, { weather: weatherWindow || {} });
  const pyears = Number(body.params?.Penyaluran) || 20;
  const rows = mainTable(out.tables);
  const clean = cleanVesselName;
  const passedVessels = [...new Set(rows.flatMap((r) => splitVesselNames(summarizeRow(r, pyears).vessel)).filter(Boolean))];
  const passed = new Set(passedVessels);
  const evaluations = out.vesselEvaluations || out.report?.vesselEvaluations || [];
  const dropped = [];
  for (const e of evaluations) {
    const name = clean(e.vesselName || e.vessel || '');
    if (!name || passed.has(name) || dropped.some((d) => d.vessel === name)) continue;
    dropped.push({ vessel: name, status: e.status || null, reason: String(e.notes || '').slice(0, 300) });
  }
  const result = {
    scenario: sc, method, runKey: out.runKey,
    ranking: rows.slice(0, 10).map((r) => ({ ...summarizeRow(r, pyears), waypoints: r.waypoints ? r.waypoints.length : 0 })),
    // Vessels that pass the Layer 1 engine with the 3-hour weather window; Layer 2/3 evaluate exactly this set.
    passedVessels, vesselFilter: { passed: passedVessels, dropped },
    weatherReport: out.report?.weather || null, seaPassage: out.report?.seaPassage || null,
    spatial: out.spatial || null,
    view: out,
  };
  Object.defineProperty(result, 'engineRoutes', { value: engineRouteMap(rows), enumerable: false });
  return result;
}

// persistRoutes: simpan rute 3 jam tiap kapal ke SpatialRouteCache. Hanya dari UI; skrip benchmark tidak memenuhi database.
// headless: untuk benchmark (upTo ≤ 2). Melewati peta/tabel Layer 1, sub-engine kurva biaya dan telemetri, yang hanya untuk tampilan;
// kandidat, uji operability dan peringkatnya sama. Hasil run tidak disimpan di memori proses.
async function runLayers(upTo, body = {}, { persistRoutes = false, headless = false } = {}) {
  if (headless && upTo > 2) throw new Error('headless hanya untuk Layer 1 dan 2');
  const key = body.runId || null;
  if (key && !runs.has(key)) throw Object.assign(new Error('Hasil run kedaluwarsa atau tidak ditemukan; jalankan kembali Layer 1'), { statusCode: 409 });
  const rec = key ? runs.get(key) : { id: `sc${crypto.randomBytes(12).toString('hex')}`, l1: null, l2: null, l3: null, body };
  const base = key ? rec.body : body;
  const matrixSelection = base.hybridMatrix?.enabled && base.hybridMatrix?.useForLayer2 ? base.hybridMatrix : null;
  if (matrixSelection && upTo >= 3) throw Object.assign(new Error('Handoff matriks hybrid saat ini hanya mendukung Layer 1 dan 2; Layer 3 menggunakan basis annualisasi berbeda'), { statusCode: 422 });
  if (matrixSelection && TOPOLOGIES.includes(base.topologyMode)) throw Object.assign(new Error('Handoff matriks memerlukan mode topologi hybrid'), { statusCode: 400 });
  const done = [];
  if (!rec.l1 || upTo === 1) {
    const l1 = await layer1(base);
    const hybridMode = !TOPOLOGIES.includes(base.topologyMode);
    let layeredRunId = null;
    if (hybridMode && !headless) {
      let candidate = null, subBody;
      if (matrixSelection) {
        candidate = matrixCandidateForLayer2(l1.combinedHybridMatrix, matrixSelection, await loadScope(base));
        const names = [...new Set(candidate.clusters.flatMap((cluster) => cluster.legs.map((leg) => leg.vessel)))];
        subBody = await layeredBody(base, names.map((vessel) => ({ vessel })), l1.infraPlan);
        for (const id of subBody.stopIds) subBody.overrides[id] = { level: matrixSelection.level, rc: matrixSelection.rc };
        l1.matrixHandoff = candidate;
      } else subBody = await layeredBody(base, l1.shortlist, l1.infraPlan);
      const lay = await L.runLayer(1, subBody, { matrixCandidate: candidate });
      if (lay.metrics.dataVersion !== l1.dataVersion) throw Object.assign(new Error('Data supply chain berubah selama Layer 1; jalankan kembali'), { statusCode: 409 });
      layeredRunId = lay.runId;
      l1.layeredHybrid = {
        hybrid: lay.layer1.hybrid, shortlist: lay.layer1.shortlist,
        optimizer: lay.layer1.optimizer, assumptions: lay.layer1.assumptions, status: lay.layer1.hybridStatus || null,
      };
    }
    // Layer 1 juga mengembalikan hasil engine penuh (cuaca nominal, seluruh armada) untuk peta/tabel bersama; input sama = hasil Run.
    if (!headless) try { l1.view = (await engineView(base, l1, { weather: false, restrict: false })).out; }
    catch (e) { l1.viewError = e.message; }
    rec.l1 = l1; rec.layeredRunId = layeredRunId; rec.l2 = null; rec.l3 = null; done.push(1);
  }
  if (upTo >= 2 && (!rec.l2 || upTo === 2)) {
    const currentVersion = await prisma.supplyChainDataVersion.findUnique({ where: { id: 1 }, select: { version: true } });
    if (!currentVersion || currentVersion.version !== rec.l1.configVersion) throw Object.assign(new Error('Data supply chain berubah; jalankan kembali Layer 1'), { statusCode: 409 });
    // Cuaca Layer 2 dimulai di awal time horizon pengguna (mis. 2028-01-01), bukan slot 3 jam saat ini
    const weatherWindow = await resolveWeatherWindow({
      prisma, gridSvc: require('./weatherGridService'), horizon: resolveHorizon(base), forecastDays: base.forecastDays, analogYear: base.layer2AnalogYear,
    });
    const wxBody = weatherWindow ? { forecastEnd: weatherWindow.forecastEnd, forecastDays: weatherWindow.forecastDays } : {};
    const engine = matrixSelection
      ? { scenario: matrixSelection.sc, method: 'hybrid', ranking: [], matrixHandoff: true }
      : await weatherRerun(base, rec.l1, weatherWindow);
    const lb = headless ? null : await layeredBody(base, rec.l1.shortlist, rec.l1.infraPlan);
    const restrictVessels = engine.passedVessels?.length ? engine.passedVessels : null;
    const l2SubT0 = Date.now();
    const lay = headless ? {} : await L.runLayer(2, { ...lb, ...wxBody, ...(restrictVessels ? { restrictVessels } : {}), ...(engine.engineRoutes && Object.keys(engine.engineRoutes).length ? { engineRoutes: engine.engineRoutes } : {}), ...(rec.layeredRunId ? { runId: rec.layeredRunId } : {}) });
    if (rec.layeredRunId && lay.runId !== rec.layeredRunId) throw Object.assign(new Error('Hasil sub-engine Layer 1 kedaluwarsa; jalankan kembali Layer 1'), { statusCode: 409 });
    rec.layeredRunId = lay.runId;
    // Kelayakan operasional sepanjang horizon: VWRM (laut) dan TOM (port) dievaluasi dengan aturan masing-masing,
    // inventori per lokasi → service level vs target pengguna (bawaan 90 %), plus tabel komparasi L1 → L2.
    updateJobProgress({ stage: 'layer2_operability', message: 'Layer 2: simulasi TOM Rev.03.1 + VWRM + inventori sepanjang time horizon', detail: 'Port call per fase (start AND / stop OR), shelter/reroute, service level' });
    // Log perhitungan Layer 2: tampil di terminal backend + disimpan (GET /supplychain/layers/layer2-log/:runId)
    const L2LOG = require('./layered/layer2Log');
    const l2log = L2LOG.start(rec.id, { dimulai: new Date().toISOString(), topologi: base.topologyMode || '-', horizon: (() => { try { const hz = require('./layered/tom/horizonSimulator').resolveHorizon(base); return `${hz.days} hari · ${hz.startDate} s.d. ${hz.endDate} (sumber ${hz.source})`; } catch (_) { return '-'; } })(), targetServiceLevel: base.serviceLevelTarget ?? 0.9, vwrmOptions: base.vwrmOptions || {}, tomOptions: base.tomOptions || {} });
    l2log.kv('Durasi sub-engine', `${((Date.now() - l2SubT0) / 1000).toFixed(1)} s (A* + forecast + TOM per lokasi, sebelum log ini)`);
    if (weatherWindow) l2log.kv('Jendela cuaca engine & sub-engine', `${weatherWindow.timestamp} s.d. ${weatherWindow.forecastEnd}${weatherWindow.analog ? ' (analog history)' : ''}`);
    else l2log.warn('Frame grid untuk awal horizon tidak lengkap: engine & sub-engine memakai cuaca terbaru, bukan cuaca horizon');
    if (!headless) try { L2LOG.logSubEngine(l2log, lay.layer2, engine); } catch (e) { l2log.warn(`log sub-engine gagal: ${e.message}`); }
    let operability = null;
    try {
      operability = await runLayer2Operability({
        base, l1: rec.l1, engine, prisma, W, runKey: rec.id, log: l2log, persistRoutes,
        onSeries: ({ series, horizon }) => {
          if (headless || !engine.view) return;
          engine.view = applyHorizonCorridor({ view: engine.view, series, horizon, body: base });
          engine.seaPassage = engine.view.report?.seaPassage || null;
          engine.seaPassageWeather = describeHorizonWeather(series, horizon);
          if (engine.seaPassageWeather.note) l2log.warn(engine.seaPassageWeather.note);
        },
        onProgress: ({ index, total, vessel }) => updateJobProgress({ stage: 'layer2_operability', message: `Layer 2: kapal ${index}/${total} — ${vessel}`, detail: 'VWRM per leg + TOM per kunjungan + inventori (lihat log terminal)' }),
      });
    } catch (e) {
      l2log.warn(`Operability gagal: ${e.message}`);
      if (e.statusCode === 400) { l2log.finish(); throw e; }
      operability = { error: e.message };
    }
    l2log.finish(operability && !operability.error ? {
      'Kapal diuji': `${operability.candidatesTested} dari ${operability.candidatesAvailable}`,
      'Lolos L2': (operability.passedVessels || []).join(', ') || 'tidak ada',
      'Terpilih': operability.selectedVessel || '-',
    } : { Error: operability?.error || '-' });
    if (operability) operability.logId = rec.id;
    rec.l2 = { engine, tomInventory: lay.layer2, metrics: lay.metrics, operability, logId: rec.id, weatherWindow };
    if (!headless) await persistLayer2Telemetry({ runKey: `${rec.id}-L2`, layer2: lay.layer2, topologyMode: base.topologyMode, routingAlgorithm: base.useAlnsRouting ? 'alns' : 'permutation' });
    rec.l3 = null; done.push(2);
  }
  if (upTo >= 3) {
    const currentVersion = await prisma.supplyChainDataVersion.findUnique({ where: { id: 1 }, select: { version: true } });
    if (!currentVersion || currentVersion.version !== rec.l1.configVersion) throw Object.assign(new Error('Data supply chain berubah; jalankan kembali Layer 1'), { statusCode: 409 });
    // Layer 3 hanya meranking kapal yang lolos engine cuaca DAN lolos service level horizon Layer 2 (bila ada yang lolos).
    const enginePassed = rec.l2?.engine?.passedVessels || [];
    // Armada campuran ("A + B") dan hub-spoke diteruskan sebagai kapal penyusunnya (mother beserta feeder).
    const opResults = rec.l2?.operability?.results || [];
    const opPassed = [...new Set((rec.l2?.operability?.passedVessels || []).flatMap((v) => [...splitVesselNames(v), ...vesselsOf(opResults.find((x) => x.vessel === v)?.l1?.design)]))];
    const both = enginePassed.length ? opPassed.filter((v) => enginePassed.includes(v)) : opPassed;
    const restrictL3 = both.length ? both : enginePassed;
    const lay = await L.runLayer(3, { ...(await layeredBody(base, rec.l1.shortlist, rec.l1.infraPlan)), ...(rec.l2?.weatherWindow ? { forecastEnd: rec.l2.weatherWindow.forecastEnd, forecastDays: rec.l2.weatherWindow.forecastDays } : {}), ...(restrictL3.length ? { restrictVessels: restrictL3 } : {}), ...(rec.l2?.engine?.engineRoutes && Object.keys(rec.l2.engine.engineRoutes).length ? { engineRoutes: rec.l2.engine.engineRoutes } : {}), runId: rec.layeredRunId });
    if (rec.layeredRunId && lay.runId !== rec.layeredRunId) throw Object.assign(new Error('Hasil sub-engine Layer 2 kedaluwarsa; jalankan kembali Layer 1'), { statusCode: 409 });
    rec.layeredRunId = lay.runId;
    // Playback Layer 3 = seluruh time horizon pengguna (bukan satu siklus trip): kandidat terpilih Layer 2.
    const op = rec.l2?.operability;
    const chosen = op?.results?.find((r) => r.vessel === op.selectedVessel) || op?.results?.find((r) => r.sim?.playback);
    const horizonPlayback = chosen?.sim?.playback ? {
      vessel: chosen.vessel, horizon: op.horizon, serviceLevel: chosen.sim.serviceLevel, serviceLevelTarget: op.serviceLevelTarget,
      passedLayer2: op.selectedVessel === chosen.vessel, keyEvents: chosen.sim.keyEvents, ...chosen.sim.playback,
      stress: chosen.stress?.playback ? { serviceLevel: chosen.stress.serviceLevel, keyEvents: chosen.stress.keyEvents, ...chosen.stress.playback } : null,
      // pilihan playback per kapal yang diuji Layer 2 (dimuat sesuai permintaan dari log run: GET /layers/layer2-playback/:runId)
      runId: op.logId || rec.id,
      candidates: (op.results || []).map((r) => ({
        vessel: r.vessel, playbackAvailable: !!(r.playbackAvailable || r.sim?.playback), serviceLevel: r.sim?.serviceLevel ?? null,
        status: op.comparison?.find((c) => c.vessel === r.vessel)?.l2?.status || null, selected: r.vessel === op.selectedVessel, error: r.error || null,
      })),
    } : null;
    rec.l3 = { ...lay.layer3, metrics: lay.metrics, horizonPlayback };
    done.push(3);
  }
  if (!key && !headless) runs.set(rec.id, rec);
  while (runs.size > 20) runs.delete(runs.keys().next().value);
  return { runId: rec.id, layersExecuted: done, layer1: rec.l1, layer2: upTo >= 2 ? rec.l2 : null, layer3: upTo >= 3 ? rec.l3 : null };
}

async function runScheduleLayer2(input, userId) {
  const rec = typeof input.runId === 'string' ? runs.get(input.runId) : null;
  if (!rec?.l2) throw Object.assign(new Error('Layer 2 tidak ditemukan atau kedaluwarsa; jalankan kembali'), { statusCode: 409 });
  const currentVersion = await prisma.supplyChainDataVersion.findUnique({ where: { id: 1 }, select: { version: true } });
  if (!currentVersion || currentVersion.version !== rec.l1.configVersion) throw Object.assign(new Error('Data supply chain berubah; jalankan kembali Layer 1 dan 2'), { statusCode: 409 });
  return evaluateScheduleLayer2(input, userId, rec.l2.tomInventory);
}

module.exports = { runLayers, layer1, callRun, layeredBody, runScheduleLayer2 };
