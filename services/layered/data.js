'use strict';
const prisma = require('../../config/db');
const refCurves = require('./refCurves');
const S = require('./siteData');

const DEFAULT_DEMAND_BBTUD = 2.0;

async function loadVessels() {
  const rows = await prisma.$queryRaw`
    SELECT v."id", v."name", v."capacityM3", v."speedKnot", v."rentPerDayUSD", v."voyageTonPerDay",
           v."ballastTonPerDay", v."berthTonPerDay", v."lpp", v."breadth", v."draft", v."depth",
           v."withBulb", v."capexUSD", v."gt", v."dwt",
           p."vesselName" AS "operatingVesselName", p."fuelType", p."engineTypeImo", p."ttwGhgGco2ePerMj",
           p."maxTransferM3h", p."manoeuvreFuelTCall", p."borPctDay",
           p."pilotMdoVoyageTDay", p."pilotMdoBallastTDay",
           p."sourceFile", p."sourceSheet", p."sourceRow"
    FROM "Vessel" v
    LEFT JOIN "LngcOperatingParam" p ON p."vesselId" = v."id"
    WHERE v."eligibleForOptimization" = TRUE
    ORDER BY v."capacityM3" ASC
  `;
  return rows.map((v) => ({
    id: v.id, name: v.name, capacityM3: v.capacityM3, speedKnot: v.speedKnot || 14, rentPerDayUSD: v.rentPerDayUSD || 0,
    voyageTonPerDay: v.voyageTonPerDay, ballastTonPerDay: v.ballastTonPerDay, berthTonPerDay: v.berthTonPerDay,
    lpp: v.lpp, breadth: v.breadth, draft: v.draft || 7, depth: v.depth, withBulb: v.withBulb, capexUSD: v.capexUSD || 0,
    operatingData: v.operatingVesselName ? {
      vesselName: v.operatingVesselName, fuelType: v.fuelType, engineTypeImo: v.engineTypeImo,
      ttwGhgGco2ePerMj: v.ttwGhgGco2ePerMj,
      maxTransferM3h: v.maxTransferM3h, manoeuvreFuelTCall: v.manoeuvreFuelTCall, borPctDay: v.borPctDay,
      pilotMdoVoyageTDay: v.pilotMdoVoyageTDay, pilotMdoBallastTDay: v.pilotMdoBallastTDay,
      sourceFile: v.sourceFile, sourceSheet: v.sourceSheet, sourceRow: v.sourceRow,
    } : null,
  }));
}

async function loadLocations() {
  const rows = await prisma.location.findMany({ orderBy: { id: 'asc' } });
  return rows.map((l) => ({ id: l.id, name: l.name, type: l.type, latitude: l.latitude, longitude: l.longitude, province: l.province }));
}

// ORF/ORU capex: nearest-capacity reference scaled with the 0.6 power rule and inflated to the analysis year.
async function loadOruScaler({ analysisYear = new Date().getFullYear(), inflation = 0.03, heatingValue = 1050 } = {}) {
  const rows = await prisma.oruCapex.findMany({ where: { capacityValue: { not: null } } });
  const ref = rows.map((r) => ({ bbtud: r.unit === 'MMSCFD' ? (r.capacityValue * heatingValue) / 1000 : r.capacityValue, cost: r.fixCapexUSD, year: r.year || 2022, name: r.plantName }));
  return {
    byName: new Map(ref.map((r) => [r.name, r])),
    capex(demandBbtud) {
      if (!ref.length) return null;
      const best = ref.reduce((a, b) => (Math.abs(b.bbtud - demandBbtud) < Math.abs(a.bbtud - demandBbtud) ? b : a));
      return best.cost * (demandBbtud / best.bbtud) ** 0.6 * (1 + inflation) ** (analysisYear - best.year);
    },
    demandFor(name) { const r = this.byName.get(name); return r ? r.bbtud : null; },
  };
}

// Build the Layer-1 context from a request body.
async function buildContext(body = {}) {
  const [vessels, locations] = await Promise.all([loadVessels(), loadLocations()]);
  const oru = await loadOruScaler({ analysisYear: body.analysisYear, inflation: body.inflationRate, heatingValue: body.heatingValue });
  const source = locations.find((l) => l.id === Number(body.sourceId)) || locations.find((l) => l.type === 'terminal') || locations[0];
  const wanted = Array.isArray(body.stopIds) && body.stopIds.length ? body.stopIds.map(Number) : null;
  const pool = locations.filter((l) => l.type === 'plant' && l.id !== source.id && (wanted ? wanted.includes(l.id) : l.province !== 'Papua'));
  const stops = pool.slice(0, 10).map((l) => ({
    ...l, demandBbtud: Number(body.demands?.[l.id]) || oru.demandFor(l.name) || DEFAULT_DEMAND_BBTUD,
  }));
  const orfCapexByStop = {};
  const orfDetailByStop = {};
  const ref = await refCurves.load();
  const hv = body.heatingValue || 1050;
  const fx = body.idrPerUsd == null ? S.ASSUMPTIONS.fx.idrPerUsd : Number(body.idrPerUsd);
  if (!Number.isFinite(fx) || fx <= 0) throw new Error('idrPerUsd must be a positive number');
  const analysisYear = Number(body.analysisYear) || new Date().getFullYear();
  stops.forEach((s) => {
    const mmscfd = (s.demandBbtud * 1000) / hv;
    const r = refCurves.oruOrfCapexUsd(ref, mmscfd, { idrPerUsd: fx, analysisYear, inflation: body.inflationRate ?? 0.03 });
    if (!r || r.orfCapacityMmscfd == null) throw new Error(`Data CAPEX ORF tidak tersedia untuk ${s.name}`);
    orfCapexByStop[s.id] = r.orfMeteringUsd;
    orfDetailByStop[s.id] = { ...r, demandMmscfd: mmscfd, idrPerUsd: fx, analysisYear };
  });
  let pickVessels = vessels;
  if (Array.isArray(body.vesselNames) && body.vesselNames.length) pickVessels = vessels.filter((v) => body.vesselNames.includes(v.name));
  // allVessels = seluruh armada eligible; layer1.js memakainya hanya bila pool shortlist tidak menghasilkan partisi hybrid yang layak.
  return { source, stops, vessels: pickVessels, allVessels: vessels, locations, orfCapexByStop, orfDetailByStop, heatingValue: body.heatingValue || 1050 };
}

module.exports = { loadVessels, loadLocations, buildContext, DEFAULT_DEMAND_BBTUD };
