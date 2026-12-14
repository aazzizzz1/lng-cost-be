'use strict';
/**
 * Layer 1 reference data store.
 *
 * Replaces the `require('../prisma/data_*.json')` / `fs.readFileSync('data/weather_*.json')` calls of the
 * Code Layer 1 reference implementation with PostgreSQL tables (see prisma/seedLayer1.js). Rows are
 * rebuilt into exactly the same object shapes the engine already consumes, so calculations are unchanged.
 *
 * The containers below are created once and filled IN PLACE by `ensureLoaded()`, which lets engine
 * modules keep a stable reference (`const orfData = ref.orf;`) at require time.
 * `ensureLoaded()` must be awaited before the engine runs (server startup and run controllers do this).
 */
const prisma = require('../../config/db');

// Stable containers (never reassigned)
const tank = {};
const orf = [];
const regasPump = [];
const offshorePipe = [];
const onshorePipe = [];
const lngc = [];
const terminalMaster = [];
const jettyLngc = {};
const jettyFsru = {};
const fsru = {};
const fsu = {};
const trestle = {};
const kurs = {};
const inflasi = {};
// Same shape as `inflasi` but built ONLY from Layer1InflationRate (= data_inflasi_tahunan.json, BPS) like Code Layer 1.
const inflasiReference = {};
const weatherGrid39k = {};
const weatherForecastExtremes = {};
const weatherHistoryExtremes = {};

const state = { loaded: false, promise: null, summary: null };

const replaceArray = (target, rows) => { target.length = 0; for (const r of rows) target.push(r); };
const replaceObject = (target, src) => { for (const k of Object.keys(target)) delete target[k]; Object.assign(target, src); };

/**
 * Reads a whole table as JSON *text* (jsonb_agg -> ::text) and parses it in JavaScript.
 * The Prisma query engine does not round-trip every double exactly (~1 ULP), whereas PostgreSQL's
 * text output + JSON.parse does, which keeps engine output identical to the JSON-file original.
 */
async function readTable(table, orderBy) {
  const out = await prisma.$queryRawUnsafe(
    `SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY ${orderBy}), '[]'::jsonb)::text AS j FROM "${table}" t`,
  );
  return JSON.parse(out[0].j);
}

async function loadMeta() {
  const rows = await readTable('Layer1ReferenceMeta', 't."key"');
  return Object.fromEntries(rows.map((r) => [r.key, r.payload]));
}

async function loadCatalogs(meta) {
  // inflasi (served at /supplychain/inflasi): the "Inflasi" table (CRUD at /api/inflasi, percent) overrides
  // Layer1InflationRate for the years it contains. The Layer 1 engine itself uses `inflasiReference` only.
  const inflasiDbRows = await readTable('Inflasi', 't."year"');
  const [inflationRows, kursRows, orfRows, regasRows, offRows, onRows, termRows, lngcRows, fsruRows, fsuRows, jettyRows, trestleRows] = await Promise.all([
    readTable('Layer1InflationRate', 't."year"'),
    readTable('Layer1ExchangeRate', 't."year"'),
    readTable('Layer1OrfCapex', 't."seq"'),
    readTable('Layer1RegasPumpCapex', 't."seq"'),
    readTable('Layer1OffshorePipelineCost', 't."seq"'),
    readTable('Layer1OnshorePipelineCost', 't."seq"'),
    readTable('Layer1TerminalMaster', 't."seq"'),
    readTable('Layer1LngcCatalog', 't."seq"'),
    readTable('Layer1FsruVessel', 't."seq"'),
    readTable('Layer1FsuCandidate', 't."seq"'),
    readTable('Layer1JettyCatalogRow', 't."dataset", t."section", t."seq"'),
    readTable('Layer1TrestleScenario', 't."seq"'),
  ]);

  replaceObject(tank, meta.tank_storage_2021 || {});

  const inflation = Object.fromEntries(inflationRows.map((r) => [String(r.year), { year: r.year, rate: r.rate, percentage: r.percentage, period: r.period }]));
  // Used by the Layer 1 engine: untouched by the "Inflasi" table so Layer 1 reproduces Code Layer 1.
  replaceObject(inflasiReference, { metadata: meta['inflasi.metadata'] || {}, inflation: structuredClone(inflation) });
  for (const r of inflasiDbRows) {
    inflation[String(r.year)] = { year: r.year, rate: r.rate / 100, percentage: `${r.rate}%`, period: `Desember ${r.year}`, source: 'Inflasi' };
  }
  replaceObject(inflasi, { metadata: meta['inflasi.metadata'] || {}, inflation });
  replaceObject(kurs, {
    metadata: meta['kurs.metadata'] || {},
    rates: Object.fromEntries(kursRows.map((r) => [String(r.year), { year: r.year, avgKurs: r.avgKurs, minKurs: r.minKurs, maxKurs: r.maxKurs, tradingDays: r.tradingDays }])),
  });

  replaceArray(orf, orfRows.map((r) => ({
    capacityMMSCFD: r.capacityMmscfd, capexIDR: r.capexIdr, year: r.year,
    pipelineDiameterDesc: r.pipelineDiameterDesc, pipelineLines: r.pipelineLines,
  })));
  replaceArray(regasPump, regasRows.map((r) => ({ capacityMMSCFD: r.capacityMmscfd, capexRegasPumpIDR: r.capexRegasPumpIdr, year: r.year })));
  replaceArray(offshorePipe, offRows.map((r) => ({
    lengthKm: r.lengthKm, costPerMeterInchUSD: r.costPerMeterInchUsd, baseYear: r.baseYear,
    costPerMeterInchIDR_2023: r.costPerMeterInchIdr2023, kurs_bi_2023: r.kursBi2023,
  })));
  replaceArray(onshorePipe, onRows.map((r) => ({
    lengthMeters: r.lengthMeters, lengthKm: r.lengthKm, costPerDiaInchUSD: r.costPerDiaInchUsd,
    baseYear: r.baseYear, unit: r.unit, note: r.note,
  })));
  replaceArray(terminalMaster, termRows.map((r) => r.payload));
  replaceArray(lngc, lngcRows.map((r) => r.payload));

  replaceObject(fsru, {
    metadata: meta['fsru.metadata'] || {},
    indonesian_original_capex_basis: meta['fsru.indonesian_original_capex_basis'] || [],
    vessels: fsruRows.map((r) => r.payload),
  });
  replaceObject(fsu, { metadata: meta['fsu.metadata'] || {}, candidates: fsuRows.map((r) => r.payload) });

  const pick = (dataset, section) => jettyRows.filter((r) => r.dataset === dataset && r.section === section).map((r) => r.payload);
  const lh = meta['jettyLngc.header'] || {};
  replaceObject(jettyLngc, {
    sheetName: lh.sheetName, sourceFile: lh.sourceFile,
    siteConditions: pick('lngc', 'siteConditions'), vessels: pick('lngc', 'vessels'),
    lngcFleetJettyCapex: pick('lngc', 'fleet'), metadata: lh.metadata,
  });
  const fh = meta['jettyFsru.header'] || {};
  replaceObject(jettyFsru, {
    sheetName: fh.sheetName, sourceFile: fh.sourceFile, metadata: fh.metadata,
    siteConditions: pick('fsru', 'siteConditions'), fsruFleetJettyCapex: pick('fsru', 'fleet'), vessels: pick('fsru', 'vessels'),
  });

  const th = meta['trestle.header'] || {};
  replaceObject(trestle, {
    description: th.description, baseYear: th.baseYear, totalScenarios: th.totalScenarios,
    scenarios: trestleRows.map((s) => ({
      level: s.level, siteCondition: s.siteCondition, depthM: s.depthM, trestleLengthM: s.trestleLengthM,
      engineScenario: s.engineScenario, slopeAngleDeg: s.slopeAngleDeg,
      trestleFunction: s.trestleFunction, pileType: s.pileType, pipelineFunction: s.pipelineFunction,
      diameterPipelineInch: s.diameterPipelineInch,
      upperCapexUSD: s.upperCapexUSD, pilingCapexUSD: s.pilingCapexUSD, substructureCapexUSD: s.substructureCapexUSD,
      totalTrestleCapexUSD: s.totalTrestleCapexUSD, totalPipelineCapexUSD: s.totalPipelineCapexUSD,
      totalTrestlePlusPipelineUSD: s.totalTrestlePlusPipelineUSD,
      pilePenetrationM: s.pilePenetrationM, installedPileM: s.installedPileM,
      upperCapexIDR_2022: s.upperCapexIDR2022, pilingCapexIDR_2022: s.pilingCapexIDR2022,
      substructureCapexIDR_2022: s.substructureCapexIDR2022, totalTrestleCapexIDR_2022: s.totalTrestleCapexIDR2022,
      totalPipelineCapexIDR_2022: s.totalPipelineCapexIDR2022,
      totalTrestlePlusPipelineIDR_2022: s.totalTrestlePlusPipelineIDR2022,
    })),
  });
}

async function loadWeather(meta) {
  const [cells, regions] = await Promise.all([
    readTable('Layer1WeatherGridCell', 't."idx"'),
    readTable('Layer1WeatherRegionExtreme', 't."id"'),
  ]);

  if (cells.length) {
    const n = cells.length;
    const coords = new Array(n), maxHs = new Array(n), dateHs = new Array(n), maxWind = new Array(n), dateWind = new Array(n);
    cells.forEach((c, i) => {
      coords[i] = [c.latitude, c.longitude];
      maxHs[i] = c.maxHs; dateHs[i] = c.maxHsDate; maxWind[i] = c.maxWind; dateWind[i] = c.maxWindDate;
    });
    const monthlyHs = {}, monthlyWind = {}, monthly = {};
    for (let m = 1; m <= 12; m++) {
      monthlyHs[m] = cells.map((c) => c.monthlyHs[m - 1]);
      monthlyWind[m] = cells.map((c) => c.monthlyWind[m - 1]);
      monthly[m] = { max_hs: monthlyHs[m], max_wind: monthlyWind[m] };
    }
    replaceObject(weatherGrid39k, {
      metadata: meta['weather.grid39k.metadata'] || {},
      all_time: { max_hs: maxHs, date_hs: dateHs, max_wind: maxWind, date_wind: dateWind },
      monthly, coords, monthly_hs: monthlyHs, monthly_wind: monthlyWind,
    });
  } else {
    replaceObject(weatherGrid39k, {});
  }

  const build = (kind) => {
    const out = {};
    for (const r of regions.filter((x) => x.kind === kind)) {
      const rec = { region: r.region, lat: r.latitude, lon: r.longitude, months: r.months };
      if (r.allTimeMaxWave != null) rec.all_time_max_wave = r.allTimeMaxWave;
      if (r.allTimeMaxWind != null) rec.all_time_max_wind = r.allTimeMaxWind;
      if (r.worstWaveMonth != null) rec.worst_wave_month = r.worstWaveMonth;
      if (r.worstWindMonth != null) rec.worst_wind_month = r.worstWindMonth;
      out[r.region] = rec;
    }
    return out;
  };
  replaceObject(weatherForecastExtremes, build('forecast'));
  replaceObject(weatherHistoryExtremes, build('history'));
}

async function load() {
  const started = Date.now();
  const meta = await loadMeta();
  await loadCatalogs(meta);
  await loadWeather(meta);
  state.loaded = true;
  state.summary = {
    trestleScenarios: trestle.scenarios?.length || 0,
    weatherCells: weatherGrid39k.coords?.length || 0,
    lngc: lngc.length,
    fsru: fsru.vessels?.length || 0,
    fsu: fsu.candidates?.length || 0,
    loadedMs: Date.now() - started,
  };
  console.log(`[Layer1 ReferenceData] loaded from PostgreSQL in ${state.summary.loadedMs} ms`, state.summary);
  return state.summary;
}

/** Idempotent; concurrent callers share one load. */
function ensureLoaded() {
  if (state.loaded) return Promise.resolve(state.summary);
  if (!state.promise) {
    state.promise = load().catch((e) => { state.promise = null; throw e; });
  }
  return state.promise;
}

/** Force a re-read (e.g. after re-seeding). */
function reload() {
  state.loaded = false;
  state.promise = null;
  return ensureLoaded();
}

module.exports = {
  ensureLoaded,
  reload,
  isLoaded: () => state.loaded,
  tank, orf, regasPump, offshorePipe, onshorePipe, lngc, terminalMaster,
  jettyLngc, jettyFsru, fsru, fsu, trestle, kurs, inflasi, inflasiReference,
  weatherGrid39k, weatherForecastExtremes, weatherHistoryExtremes,
};
