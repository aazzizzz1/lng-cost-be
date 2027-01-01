'use strict';
// Orchestrator: per-layer and combined runs, server-side run store (so forecast/tensors/internals never go to the client),
// per-run profiler metrics and baseline storage (Stage 1).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createProfiler, canonicalKey, cacheReport, clearCaches, LruCache } = require('./infra');
const { buildContext, loadVessels } = require('./data');
const { runLayer1 } = require('./layer1');
const { runLayer2 } = require('./layer2');
const { runLayer3 } = require('./layer3');
const F = require('./forecast');
const { getPool } = require('./workerPool');
const S = require('./siteData');
const { getConfigSnapshot } = require('./configStore');
const { loadTomLimitsFromDb } = require('./tom/tomLimits');

// Opsi Layer 2 (TOM Rev.03.1 + inventori horizon). Divalidasi juga di middleware; di sini dinormalkan untuk ctx runLayer2.
const TOM_MODES = ['TOM-0', 'TOM-1', 'TOM-2', 'LEGACY-NMT'];
function normLayer2(b = {}) {
  let sl = b.serviceLevelTarget;
  sl = sl === '' || sl == null ? 0.9 : Number(sl);
  if (Number.isFinite(sl) && sl > 1) sl /= 100;
  if (!Number.isFinite(sl) || sl < 0.5 || sl > 1) throw Object.assign(new Error('serviceLevelTarget harus antara 50% dan 100%'), { statusCode: 400 });
  const horizonDays = b.horizonDays == null || b.horizonDays === '' ? 365 : Number(b.horizonDays);
  if (!Number.isInteger(horizonDays) || horizonDays < 1 || horizonDays > 3660) throw Object.assign(new Error('horizonDays harus bilangan bulat 1–3660'), { statusCode: 400 });
  const t = b.tomOptions && typeof b.tomOptions === 'object' ? b.tomOptions : {};
  if (t.tomMode != null && !TOM_MODES.includes(t.tomMode)) throw Object.assign(new Error(`tomOptions.tomMode harus salah satu: ${TOM_MODES.join(', ')}`), { statusCode: 400 });
  const tomOptions = {
    tomMode: t.tomMode || 'TOM-1',
    missingPolicy: t.missingPolicy === 'STRICT' ? 'STRICT' : 'PROXY',
    unknownPolicy: t.unknownPolicy === 'HOLD' ? 'HOLD' : 'PROXY',
    restartStabilizationH: [0.5, 1, 2].includes(Number(t.restartStabilizationH)) ? Number(t.restartStabilizationH) : 1,
    ...(t.fixSensitivity ? { fixSensitivity: t.fixSensitivity } : {}),
    // Batas per kapal (VesselWeatherLimit) untuk approach/mulai sandar; pilihan sama dengan VWRM (vwrmOptions.vesselLimits)
    vesselLimits: b.vwrmOptions?.vesselLimits === 'RULES' ? 'RULES' : 'AUTO',
    ...(t.directional ? { directional: true } : {}),
    ocimfCheck: ['ADVISORY', 'STOP', 'OFF'].includes(t.ocimfCheck) ? t.ocimfCheck : 'ADVISORY',
    tpProxy: t.tpProxy === 'OCIMF_FETCH' ? 'OCIMF_FETCH' : 'SQRT',
    ...(Number(t.fetchKm) > 0 ? { fetchKm: Math.min(1000, Number(t.fetchKm)) } : {}),
  };
  const pairCompatibility = b.pairCompatibility && typeof b.pairCompatibility === 'object' ? b.pairCompatibility : undefined;
  // Batas VWRM sub-engine: bawaan Rev.06 (profil P1–P6 dari Lpp); mode LEGACY = tabel kelas ukuran lama.
  const vwrmPolicy = require('./tom/layer2Operability').normalizeVwrmPolicy(b.vwrmOptions);
  const l1Params = { filling_pct: Number(b.l1Params?.filling_pct) || undefined, unpumpable_pct: b.l1Params?.unpumpable_pct != null ? Number(b.l1Params.unpumpable_pct) : undefined };
  const layer2InitialFillPct = b.layer2InitialFillPct != null && Number(b.layer2InitialFillPct) >= 0 && Number(b.layer2InitialFillPct) <= 1 ? Number(b.layer2InitialFillPct) : undefined;
  const blackoutPriceUsdMmbtu = Number(b.blackoutPriceUsdMmbtu) > 0 ? Number(b.blackoutPriceUsdMmbtu) : undefined;
  return { serviceLevelTarget: sl, horizonDays, tomOptions, pairCompatibility, vwrmPolicy, l1Params, layer2InitialFillPct, blackoutPriceUsdMmbtu };
}
const layer2Key = (o) => JSON.stringify([o.serviceLevelTarget, o.horizonDays, o.tomOptions, o.pairCompatibility || null, o.vwrmPolicy || null, o.l1Params || null, o.layer2InitialFillPct ?? null, o.blackoutPriceUsdMmbtu ?? null]);

const runs = new LruCache('runs', 20);
const BASELINE_DIR = path.join(__dirname, '../../data/layered/baselines');

const normParams = (b = {}) => {
  const params = {
    sourceId: b.sourceId ?? null, stopIds: b.stopIds ?? null, demands: b.demands ?? {}, vesselNames: b.vesselNames ?? null, topK: Math.min(10, Math.max(1, Number(b.topK) || 5)),
    forecastDays: Math.min(90, Math.max(3, Number(b.forecastDays) || 30)), forecastEnd: b.forecastEnd ?? null, ownership: b.ownership || 'charter', fuelUsdPerTon: b.fuelUsdPerTon ?? null,
    overrides: b.overrides ?? {}, rasterStride: Number(b.rasterStride) || 6, mcSamples: Math.min(10000, Math.max(200, Number(b.mcSamples) || 2000)), heatingValue: b.heatingValue ?? 1050,
    analysisYear: b.analysisYear == null ? new Date().getFullYear() : Number(b.analysisYear),
    inflationRate: b.inflationRate == null ? 0.03 : Number(b.inflationRate),
    topologyMode: b.topologyMode ?? 'hybrid',
    ...normLayer2(b),
  };
  if (!['hybrid', 'point-to-point', 'milk-run', 'hub-spoke'].includes(params.topologyMode)) throw Object.assign(new Error('topologyMode tidak valid'), { statusCode: 400 });
  if (!Number.isInteger(params.analysisYear) || params.analysisYear < 1900 || params.analysisYear > 2200) throw new Error('analysisYear must be an integer from 1900 through 2200');
  if (!Number.isFinite(params.inflationRate) || params.inflationRate < 0 || params.inflationRate > 1) throw new Error('inflationRate must be between 0 and 1');
  if (params.fuelUsdPerTon != null && (!Number.isFinite(params.fuelUsdPerTon) || params.fuelUsdPerTon < 0)) throw new Error('fuelUsdPerTon must be a non-negative number');
  return params;
};

async function prepare(body, profiler) {
  const params = normParams(body);
  const ctx = await profiler.time('data.load', () => buildContext(params));
  // Batas gelombang & angin per kapal (VesselWeatherLimit) ditempel ke objek kapal untuk VWRM & TOM
  await require('./tom/vesselWeatherLimits').attachVesselWeatherLimits(require('../../config/db'), [...new Set([...(ctx.vessels || []), ...(ctx.allVessels || [])])]);
  const fc = await profiler.time('forecast.load', () => F.loadScenarios({ endTs: params.forecastEnd, days: params.forecastDays, profiler }));
  profiler.set('forecast', fc ? { zones: fc.zones.length, steps: fc.T, rows: fc.rows, end: fc.end } : null);
  profiler.set('points', ctx.stops.length + 1);
  profiler.set('vessels', ctx.vessels.length);
  const shipOver = {
    ownership: params.ownership, fuelUsdPerTon: params.fuelUsdPerTon ?? undefined,
    analysisYear: params.analysisYear, inflationRate: params.inflationRate,
  };
  // Energy density per-terminal (GIIGNL) — basis energi tunggal untuk semua layer, sama dengan engine Layer 1.
  const lngEnergyMmbtuPerM3 = S.lngEnergyMmbtuPerM3For(ctx.source?.name);
  return { params, ctx: {
    ...ctx, fc, profiler, params: shipOver, topK: params.topK, topologyMode: params.topologyMode, overrides: params.overrides, rasterStride: params.rasterStride, pool: getPool(), lngEnergyMmbtuPerM3,
    // Layer 2: target service level (bawaan 90 %), panjang time horizon (hari) dan opsi TOM Rev.03.1 → runLayer2
    serviceLevelTarget: params.serviceLevelTarget, horizonDays: params.horizonDays, tomOptions: params.tomOptions, pairCompatibility: params.pairCompatibility,
    vwrmPolicy: params.vwrmPolicy, l1Params: params.l1Params, layer2InitialFillPct: params.layer2InitialFillPct, blackoutPriceUsdMmbtu: params.blackoutPriceUsdMmbtu,
  }, fc };
}

const finish = (profiler, extra = {}) => ({ ...profiler.snapshot(), caches: cacheReport(), pool: getPool().report(), ...extra });

async function doLayer(layer, body, { configSnapshot, matrixCandidate } = {}) {
  const profiler = createProfiler();
  const runId = body.runId && runs.get(body.runId) ? body.runId : null;
  let rec = runId ? runs.get(runId) : null;
  let prep;
  if (rec) { prep = rec.prep; prep.ctx.profiler = profiler; } else { prep = await prepare(body, profiler); rec = { id: crypto.randomBytes(6).toString('hex'), prep, configSnapshot, l1: null, l2: null, l3: null, createdAt: Date.now() }; runs.set(rec.id, rec); }
  const ctx = prep.ctx;
  // Batas TOM dari PostgreSQL (TomOperationalLimit) bila tabel sudah di-seed; bawaan kode bila belum.
  await loadTomLimitsFromDb();
  // Run yang dipakai ulang (runId) dapat membawa target/horizon/opsi TOM baru: Layer 2/3 dihitung ulang, Layer 1 tidak.
  if (layer >= 2) {
    const l2 = normLayer2(body);
    const key = layer2Key(l2);
    if (rec.layer2OptionsKey !== undefined && rec.layer2OptionsKey !== key) { rec.l2 = null; rec.l3 = null; }
    rec.layer2OptionsKey = key;
    Object.assign(ctx, l2);
    // Run Layer 1 yang dipakai ulang membawa forecast lama: muat ulang untuk jendela awal horizon (Layer 1 tidak dihitung ulang).
    if (body.forecastEnd && prep.fc?.end !== new Date(body.forecastEnd).toISOString()) {
      const w = normParams(body);
      const fc = await profiler.time('forecast.load', () => F.loadScenarios({ endTs: w.forecastEnd, days: w.forecastDays, profiler }));
      if (fc) { prep.fc = fc; ctx.fc = fc; rec.l2 = null; rec.l3 = null; }
    }
  }
  if (layer >= 2 && body.engineRoutes && typeof body.engineRoutes === 'object') {
    // Routes already computed by the Layer 1 engine (key "vessel|from|to"), reused by Layer 2/3 instead of the coarse grid route.
    const key = Object.keys(body.engineRoutes).sort().join('~');
    if (rec.engineRoutesKey !== key) {
      ctx.engineRoutes = new Map(Object.entries(body.engineRoutes));
      rec.engineRoutesKey = key;
      rec.l2 = null; rec.l3 = null;
    }
  }
  const done = [];
  if (layer >= 1 && (layer === 1 || !rec.l1)) {
    rec.l1 = await runLayer1(ctx);
    if (matrixCandidate) rec.l1.shortlist = [matrixCandidate];
    rec.l2 = null; rec.l3 = null; done.push(1);
  }
  if (layer >= 3 && rec.l1.shortlist.some((candidate) => candidate.matrixSelection)) {
    throw Object.assign(new Error('Handoff matriks hybrid belum mendukung Layer 3'), { statusCode: 422 });
  }
  // Layer 2/3 prefer the vessels that passed the Layer 1 engine re-run (capacity, draft, utilisation, weather window);
  // the sub-engine Layer 1 is recomputed once for that vessel set so every layer ranks the same ships.
  // The sub-engine has its own screening (delivery interval vs demand), so when no engine-approved vessel passes it,
  // fall back to the original shortlist vessels instead of failing, and record why.
  if (layer >= 2 && Array.isArray(body.restrictVessels) && body.restrictVessels.length && !rec.l1.shortlist.some((candidate) => candidate.matrixSelection)) {
    const allowed = new Set(body.restrictVessels);
    const key = [...allowed].sort().join('|');
    if (rec.restrictKey !== key) {
      const original = ctx.vessels;
      const originalAll = ctx.allVessels;
      const originalL1 = rec.l1;
      const picked = (await loadVessels()).filter((v) => allowed.has(v.name));
      // Kapal dimuat ulang → tempel lagi batas per kapal (VesselWeatherLimit); tanpa ini sub-engine jatuh ke RULES
      await require('./tom/vesselWeatherLimits').attachVesselWeatherLimits(require('../../config/db'), picked);
      let restriction = null;
      if (!picked.length) {
        restriction = { applied: false, reason: 'tidak ada kapal lolos engine yang tersedia di data kapal Layer 2/3' };
      } else {
        ctx.vessels = picked;
        ctx.allVessels = picked; // kapal lolos engine saja; tanpa perluasan pool ke armada lain
        try {
          rec.l1 = await runLayer1(ctx);
          restriction = { applied: true, vessels: picked.map((v) => v.name) };
        } catch (e) {
          if (e.statusCode !== 422) throw e;
          restriction = { applied: false, reason: `kapal lolos engine (${picked.map((v) => v.name).join(', ')}) tidak memenuhi screening sub-engine: ${e.message}` };
        }
      }
      if (!restriction.applied) { ctx.vessels = original; ctx.allVessels = originalAll; rec.l1 = originalL1; }
      rec.l1.vesselRestriction = restriction;
      rec.restrictKey = key;
      rec.l2 = null; rec.l3 = null;
    }
  }
  if (layer >= 2 && (layer === 2 || !rec.l2)) { rec.l2 = await runLayer2({ ...ctx, layer1: rec.l1 }); rec.l3 = null; done.push(2); }
  if (layer >= 3) { rec.l3 = await runLayer3({ ...ctx, layer1: rec.l1, layer2: rec.l2, params: { ...ctx.params, mcSamples: prep.params.mcSamples } }); done.push(3); }
  const metrics = finish(profiler, { dataVersion: S.DATA_VERSION, layersExecuted: done });
  if (body.saveBaseline) { fs.mkdirSync(BASELINE_DIR, { recursive: true }); fs.writeFileSync(path.join(BASELINE_DIR, `baseline_${Date.now()}.json`), JSON.stringify({ params: prep.params, metrics }, null, 1)); }
  return { runId: rec.id, layer, layersExecuted: done, [`layer${layer}`]: layer === 1 ? rec.l1 : layer === 2 ? rec.l2 : rec.l3, metrics };
}

async function snapshotFor(body) {
  const existing = body?.runId ? runs.get(body.runId) : null;
  return existing?.configSnapshot || getConfigSnapshot();
}

const runLayer = async (n, body = {}, { matrixCandidate } = {}) => {
  const configSnapshot = await snapshotFor(body);
  return S.withConfig(configSnapshot.config, configSnapshot.version, () => doLayer(n, body, { configSnapshot, matrixCandidate }));
};
const runAll = async (body) => {
  const request = body || {};
  const configSnapshot = await snapshotFor(request);
  return S.withConfig(configSnapshot.config, configSnapshot.version, async () => {
    const r = await doLayer(3, request, { configSnapshot });
    const rec = runs.get(r.runId);
    return { runId: r.runId, layer1: rec.l1, layer2: rec.l2, layer3: rec.l3, metrics: r.metrics };
  });
};

const listBaselines = () => (fs.existsSync(BASELINE_DIR) ? fs.readdirSync(BASELINE_DIR).sort().slice(-20) : []);

module.exports = { runLayer, runAll, listBaselines, clearCaches, cacheReport, normParams, normLayer2 };
