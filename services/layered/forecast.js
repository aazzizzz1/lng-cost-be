'use strict';
// Backend-only Copernicus forecast access. One batched query builds a compact typed-array tensor
// (zone x time) that is cached; nothing here is sent to the frontend except derived metrics.
const prisma = require('../../config/db');
const { caches, canonicalKey } = require('./infra');
const gridSvc = require('../weatherGridService');

const MS_TO_KT = 1.94384;

async function loadScenarios({ endTs = null, days = 30, profiler } = {}) {
  let end = endTs ? new Date(endTs) : null;
  if (!end) {
    const gridLatest = await gridSvc.latestFrameBefore(new Date()).catch(() => null);
    const latest = gridLatest ? { timestamp: gridLatest } : await prisma.weatherForecast3h.findFirst({ where: { timestamp: { lte: new Date() } }, orderBy: { timestamp: 'desc' }, select: { timestamp: true } });
    if (!latest) return null;
    end = latest.timestamp;
  }
  const start = new Date(end.getTime() - days * 86400000);
  const key = canonicalKey({ k: 'fc', end: end.toISOString(), days });
  return caches.forecast.getOrCompute(key, async () => {
    const t0 = Date.now();
    const gridTensor = await gridSvc.loadTensor(start, end).catch(() => null);
    if (gridTensor) {
      if (profiler) profiler.count('forecast.rows', gridTensor.T);
      return { ...gridTensor, loadMs: Date.now() - t0, rows: gridTensor.T, start: start.toISOString(), end: end.toISOString() };
    }
    const rows = await prisma.weatherForecast3h.findMany({
      where: { timestamp: { gte: start, lte: end } },
      select: { region: true, timestamp: true, latitude: true, longitude: true, waveHeight: true, windSpeed: true },
      orderBy: { timestamp: 'asc' },
    });
    if (!rows.length) return null;
    const tsList = [...new Set(rows.map((r) => r.timestamp.getTime()))].sort((a, b) => a - b);
    const tIdx = new Map(tsList.map((t, i) => [t, i]));
    const zones = [...new Map(rows.map((r) => [r.region, { region: r.region, lat: r.latitude, lon: r.longitude }])).values()];
    const zIdx = new Map(zones.map((z, i) => [z.region, i]));
    const T = tsList.length;
    const wave = new Float32Array(zones.length * T).fill(NaN), wind = new Float32Array(zones.length * T).fill(NaN);
    for (const r of rows) {
      const i = zIdx.get(r.region) * T + tIdx.get(r.timestamp.getTime());
      wave[i] = r.waveHeight ?? NaN; wind[i] = (r.windSpeed ?? NaN) * MS_TO_KT;
    }
    if (profiler) profiler.count('forecast.rows', rows.length);
    return { zones, T, timestamps: tsList, wave, wind, loadMs: Date.now() - t0, rows: rows.length, start: start.toISOString(), end: end.toISOString() };
  });
}

function nearestZone(fc, lat, lon) {
  if (fc.grid) {
    const i = gridSvc.nearestSeaCell(lat, lon);
    if (i >= 0) return i;
  }
  let best = 0, bd = Infinity;
  fc.zones.forEach((z, i) => {
    const d = (z.lat - lat) ** 2 + ((z.lon - lon) * Math.cos((lat * Math.PI) / 180)) ** 2;
    if (d < bd) { bd = d; best = i; }
  });
  return best;
}

function series(fc, zi) {
  const o = new Float32Array(fc.T), p = new Float32Array(fc.T);
  for (let t = 0; t < fc.T; t++) { o[t] = fc.wave[zi * fc.T + t]; p[t] = fc.wind[zi * fc.T + t]; }
  return { wave: o, wind: p };
}

function quantile(arr, q) {
  const a = Array.from(arr).filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return 0;
  return a[Math.min(a.length - 1, Math.floor(q * (a.length - 1)))];
}

module.exports = { loadScenarios, nearestZone, series, quantile, MS_TO_KT };
