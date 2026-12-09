'use strict';
// Merakit konfigurasi model dari tabel PostgreSQL (Prisma). Tidak ada JSON/konfigurasi tersimpan; ubah data lewat seed
// (`node prisma/seedLngSupplychain.js`) lalu versi data (SupplyChainDataVersion) naik dan cache otomatis tidak terpakai.
const prisma = require('../../config/db');
const { VESSEL_OPERABILITY_LIMITS, TRANSFER_ENVELOPES } = require('./layer2Defaults');

const ARRAY_KEYS = { CLASSIFICATION: ['weights', 'featureScale'], OPERATIONS: ['depthTargetsM'] };
const configError = (message, statusCode = 503) => Object.assign(new Error(message), { statusCode });
const SEED_HINT = 'Jalankan `node prisma/seedLngSupplychain.js` setelah `npx prisma migrate deploy`.';

function setPath(target, parts, value) {
  let node = target;
  for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]] ??= {};
  node[parts[parts.length - 1]] = value;
}

function parameterGroups(rows) {
  const groups = {};
  for (const p of rows) setPath(groups[p.group] ??= {}, p.key.split('.'), p.valueNum ?? p.valueText);
  for (const [group, keys] of Object.entries(ARRAY_KEYS)) {
    for (const key of keys) {
      const obj = groups[group]?.[key];
      if (obj && !Array.isArray(obj)) groups[group][key] = Object.keys(obj).sort((a, b) => a - b).map((k) => obj[k]);
    }
  }
  return groups;
}

function assemble({ levels, scenarios, bands, modules, assets, fsus, rcs, curves, params, regasPump = [], vesselLimits = [], transferEnvelopes = [] }) {
  const g = parameterGroups(params);
  for (const group of ['ASSUMPTIONS', 'TOM_LIMITS', 'EMISSION', 'CLASSIFICATION', 'OPERATIONS', 'TRESTLE']) {
    if (!g[group]) throw configError(`ModelParameter grup ${group} kosong. ${SEED_HINT}`);
  }
  const ass = g.ASSUMPTIONS;
  ass.jetty = {
    ...ass.jetty,
    lngcCostBands: bands.map((b) => ({ type: b.type, minCapacityM3: b.minCapacityM3, maxCapacityM3: b.maxCapacityM3, capexUsd: b.capexUsd, concept: b.concept, status: b.status, basis: b.basis, source: b.source })),
    fsruModuleCosts: modules.map((m) => ({ sizeClass: m.sizeClass, minStorageM3: m.minStorageM3, maxStorageM3: m.maxStorageM3, capexUsd: m.capexUsd, primaryBenchmark: m.primaryBenchmark, confidence: m.confidence, source: m.source })),
  };
  const override = {};
  const SITE_LEVELS = levels.map((l) => {
    const o = {};
    for (const [key, col] of [['W', 'fsruWindKt'], ['Hs', 'fsruHsM'], ['C', 'fsruCurrentKt'], ['T', 'fsruTideM'], ['L', 'fsruLengthM'], ['D', 'fsruDepthM']]) if (l[col] != null) o[key] = l[col];
    if (Object.keys(o).length) override[l.code] = o;
    return {
      id: l.code, name: l.name, lngc: l.lngcClass, fsru: l.fsruClass, W: l.windKt, Hs: l.hsM, C: l.currentKt, T: l.tideM, L: l.lengthM, D: l.depthM,
      E: l.exposureClass, G: l.geotechClass, capexX: l.jettyCapexFactor, opexX: l.jettyOpexFactor, trestleScenario: l.trestleScenario,
    };
  });
  const curve = (dataset) => curves.filter((c) => c.dataset === dataset).sort((a, b) => a.x - b.x).filter((c) => c.x > 0 && c.y > 0).map((c) => [c.x, c.y]);
  return {
    SITE_LEVELS,
    FSRU_SITE_OVERRIDE: override,
    TRESTLE_SCENARIO: Object.fromEntries(scenarios.map((s) => [s.code, { capex: s.capexFactor, opex: s.opexFactor, pile: s.extraPileM }])),
    TRESTLE_UNIT_USD_PER_M: g.TRESTLE.unitUsdPerM,
    TRESTLE_OPEX_FRAC: g.TRESTLE.opexFrac,
    OFFSHORE_PIPE_CURVE: curve('OFFSHORE_PIPE'),
    ONSHORE_PIPE_CURVE: curve('ONSHORE_PIPE'),
    REGAS_PUMP_CAPEX: regasPump.filter((r) => r.regasPumpIdr > 0 && !r.negative).sort((a, b) => a.capacityMmscfd - b.capacityMmscfd).map((r) => [r.capacityMmscfd, r.regasPumpIdr / ass.fx.idrPerUsd]),
    ASSUMPTIONS: ass, TOM_LIMITS: g.TOM_LIMITS, EMISSION: g.EMISSION, CLASSIFICATION: g.CLASSIFICATION, OPERATIONS: g.OPERATIONS,
    FSRU_ASSETS: assets.map((a) => ({
      id: a.assetId, name: a.name, status: a.status, storageM3: a.storageM3, sendoutMmscfd: a.sendoutMmscfd,
      capexUsd: a.preferredCapex2022UsdM == null ? null : a.preferredCapex2022UsdM * 1e6, capexBasisYear: 2022, tcBasisYear: 2022,
      totalOpexUsdDay: a.preferredOpex2022UsdDay, tcLowUsdDay: a.tcLow2022UsdDay, tcBaseUsdDay: a.tcBase2022UsdDay, tcHighUsdDay: a.tcHigh2022UsdDay,
      draftM: a.draftM ?? a.draftScreeningProxyM ?? null, selectionRole: a.selectionRole,
    })),
    FSU_CANDIDATES: fsus.map((f) => ({
      name: f.name, storageM3: f.storageM3, capexUsd: f.totalCapexUsdM * 1e6, opexUsdYr: f.annualOpexUsdM == null ? null : f.annualOpexUsdM * 1e6,
      scheduleGate: f.scheduleGate, segment: f.segment,
    })),
    RC_DEFS: rcs.map((r) => ({ id: r.code, name: r.name, receiver: r.receiver, access: r.access, tank: r.hasTank, regas: r.regas, components: r.components })),
    LAYER2_VESSEL_LIMITS: (vesselLimits.length ? vesselLimits : VESSEL_OPERABILITY_LIMITS),
    LAYER2_TRANSFER_ENVELOPES: (transferEnvelopes.length ? transferEnvelopes : TRANSFER_ENVELOPES),
  };
}

function validateConfig(c) {
  if (c.SITE_LEVELS.length !== 7) throw configError(`SiteCondition harus berisi MS0..MS6. ${SEED_HINT}`);
  for (const l of c.SITE_LEVELS) {
    for (const key of ['W', 'Hs', 'C', 'T', 'L', 'D', 'E', 'G', 'capexX', 'opexX']) if (!Number.isFinite(l[key])) throw configError(`SiteCondition ${l.id}.${key} tidak valid`);
    if (!c.TRESTLE_SCENARIO[l.trestleScenario]) throw configError(`TrestleScenarioFactor ${l.trestleScenario} tidak ada`);
  }
  for (const key of ['OFFSHORE_PIPE_CURVE', 'ONSHORE_PIPE_CURVE']) if (c[key].length < 2) throw configError(`${key} membutuhkan minimal dua titik di CapexCurvePoint. ${SEED_HINT}`);
  if (c.RC_DEFS.length !== 4) throw configError(`ReceivingConfig harus berisi RC-1..RC-4. ${SEED_HINT}`);
  if (!Number.isFinite(c.ASSUMPTIONS.finance?.rate) || !Number.isFinite(c.ASSUMPTIONS.finance?.years)) throw configError('ModelParameter ASSUMPTIONS.finance tidak lengkap');
  if (!c.ASSUMPTIONS.jetty.lngcCostBands.length || !c.ASSUMPTIONS.jetty.fsruModuleCosts.length) throw configError(`Tabel biaya jetty kosong. ${SEED_HINT}`);
  if (!c.CLASSIFICATION.weights?.length || c.CLASSIFICATION.weights.length !== c.CLASSIFICATION.featureScale?.length) throw configError('ModelParameter CLASSIFICATION tidak lengkap');
}

let cached = null;

async function getConfigSnapshot(db = prisma) {
  const ver = await db.supplyChainDataVersion.findUnique({ where: { id: 1 } });
  if (!ver) throw configError(`Data supply chain belum di-seed. ${SEED_HINT}`);
  if (cached && cached.version === ver.version && db === prisma) return { config: structuredClone(cached.config), version: ver.version, updatedAt: ver.seededAt };
  const [levels, scenarios, bands, modules, assets, fsus, rcs, curves, params, regasPump, vesselLimits, transferEnvelopes] = await Promise.all([
    db.siteCondition.findMany({ orderBy: { code: 'asc' } }),
    db.trestleScenarioFactor.findMany({ orderBy: { code: 'asc' } }),
    db.jettyLngcCostBand.findMany({ orderBy: { type: 'asc' } }),
    db.fsruModuleCost.findMany({ orderBy: { minStorageM3: 'asc' } }),
    db.fsruAsset.findMany({ orderBy: { storageM3: 'asc' } }),
    db.fsuCandidate.findMany({ orderBy: { storageM3: 'asc' } }),
    db.receivingConfig.findMany({ orderBy: { sortOrder: 'asc' } }),
    db.capexCurvePoint.findMany({ where: { dataset: { in: ['OFFSHORE_PIPE', 'ONSHORE_PIPE'] }, series: 'primary' } }),
    db.modelParameter.findMany(),
    db.regasPumpCapex.findMany(),
    db.layer2VesselOperabilityLimit?.findMany ? db.layer2VesselOperabilityLimit.findMany({ orderBy: { minCapacityM3: 'asc' } }).catch(() => []) : Promise.resolve([]),
    db.layer2TransferEnvelope?.findMany ? db.layer2TransferEnvelope.findMany({ orderBy: { mode: 'asc' } }).catch(() => []) : Promise.resolve([]),
  ]);
  const config = assemble({ levels, scenarios, bands, modules, assets, fsus, rcs, curves, params, regasPump, vesselLimits, transferEnvelopes });
  validateConfig(config);
  if (db === prisma) cached = { version: ver.version, config };
  return { config: structuredClone(config), version: ver.version, updatedAt: ver.seededAt };
}

const resetConfigCache = () => { cached = null; };

module.exports = { getConfigSnapshot, resetConfigCache, assemble, validateConfig };
