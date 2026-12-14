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
  const fc = await profiler.time('forecast.load', () => F.loadScenarios({ endTs: params.forecastEnd, days: params.forecastDays, profiler }));
  profiler.set('forecast', fc ? { zones: fc.zones.length, steps: fc.T, rows: fc.rows, end: fc.end } : null);
  profiler.set('points', ctx.stops.length + 1);
  profiler.set('vessels', ctx.vessels.length);
  const shipOver = {
    ownership: params.ownership, fuelUsdPerTon: params.fuelUsdPerTon ?? undefined,
    analysisYear: params.analysisYear, inflationRate: params.inflationRate,
  };
  return { params, ctx: { ...ctx, fc, profiler, params: shipOver, topK: params.topK, topologyMode: params.topologyMode, overrides: params.overrides, rasterStride: params.rasterStride, pool: getPool() }, fc };
}

const finish = (profiler, extra = {}) => ({ ...profiler.snapshot(), caches: cacheReport(), pool: getPool().report(), ...extra });

async function doLayer(layer, body, { configSnapshot, matrixCandidate } = {}) {
  const profiler = createProfiler();
  const runId = body.runId && runs.get(body.runId) ? body.runId : null;
  let rec = runId ? runs.get(runId) : null;
  let prep;
  if (rec) { prep = rec.prep; prep.ctx.profiler = profiler; } else { prep = await prepare(body, profiler); rec = { id: crypto.randomBytes(6).toString('hex'), prep, configSnapshot, l1: null, l2: null, l3: null, createdAt: Date.now() }; runs.set(rec.id, rec); }
  const ctx = prep.ctx;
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

module.exports = { runLayer, runAll, listBaselines, clearCaches, cacheReport, normParams };
