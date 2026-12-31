'use strict';
/**
 * Layer 2: cuaca mengikuti TIME HORIZON run (bukan "hari ini" dan bukan ekstrem historis 2007–2026).
 *
 *  - resolveWeatherWindow : jendela 3 jam di awal horizon untuk re-run engine cuaca & sub-engine TOM/VWRM.
 *  - applyHorizonCorridor : hitung ulang tabel "Profil Sea Passage" & popup rute peta dari deret 3 jam yang sama dengan
 *                           simulasi horizon. Hs/angin per segmen = puncak sel itu di sepanjang horizon + waktu terjadinya.
 */
const { analogMs, latestFullYear } = require('./tom/copernicusSeries');

const SLOT_MS = 3 * 3600 * 1000;
const DAY_MS = 864e5;
// Forecast grid melewati hari ke-60 sepenuhnya klimatologi harmonik (copernicus-data-pipeline/README.md): tanpa badai.
const FORECAST_SKILL_DAYS = 60;

/**
 * @returns {{ timestamp, forecastEnd, forecastDays, analog }|null} null bila data grid tidak lengkap (pemanggil memakai perilaku lama)
 */
async function resolveWeatherWindow({ prisma, gridSvc, horizon, forecastDays, analogYear = null }) {
  const start = Math.floor(new Date(horizon.startDate).getTime() / SLOT_MS) * SLOT_MS;
  if (!Number.isFinite(start)) return null;
  const days = Math.min(90, Math.max(3, Number(forecastDays) || 30)); // sama dengan normParams di layered/index.js
  const complete = async (t) => (await prisma.weatherGridFrame.count({
    where: { timestamp: { gte: new Date(t), lte: new Date(t + days * DAY_MS) } },
  })) === days * 8 + 1;
  const out = (t, analog) => ({ timestamp: new Date(t).toISOString(), forecastEnd: new Date(t + days * DAY_MS).toISOString(), forecastDays: days, analog });
  try {
    if (await complete(start)) return out(start, false);
    const { history } = await gridSvc.listAvailability();
    const year = Number(analogYear) || latestFullYear(history);
    if (!year) return null;
    const t = analogMs(start, new Date(start).getUTCFullYear(), year, new Date(history.from).getUTCFullYear());
    return (await complete(t)) ? out(t, true) : null;
  } catch (e) {
    console.warn(`[Layer2] jendela cuaca horizon tidak dapat ditentukan: ${e.message}`);
    return null;
  }
}

/** Keterangan sumber cuaca horizon untuk UI/log. */
function describeHorizonWeather(series, horizon) {
  const d = series.describe();
  const fcFrom = Date.parse(d.availability?.forecast?.from);
  const longRange = !!d.slotCounts['copernicus-forecast'] && Number.isFinite(fcFrom)
    && new Date(horizon.endDate).getTime() > fcFrom + FORECAST_SKILL_DAYS * DAY_MS;
  return {
    mode: 'HORIZON_3H', startDate: horizon.startDate, endDate: horizon.endDate, days: horizon.days,
    slotCounts: d.slotCounts, analogYears: d.analogYears,
    longRangeForecast: longRange,
    note: longRange ? 'Forecast jangka panjang ini berupa klimatologi (pola musiman rata-rata), sehingga badai individual tidak muncul dan Hs puncak cenderung lebih rendah dari kondisi nyata.' : null,
  };
}

const norm = (s) => String(s || '').trim().toLowerCase();
const samePair = (leg, o, d) => norm(leg.origin) === norm(o) && norm(leg.dest || leg.destination) === norm(d);

/** Salinan `view` engine dengan koridor cuaca horizon. Objek asli tidak diubah (dapat dipakai bersama cache Layer 1). */
function applyHorizonCorridor({ view, series, horizon, body = {}, analyze = require('../spatialRouteService').analyzeRouteCorridor }) {
  const field = { peakAt: (lat, lon) => series.peakAt(lat, lon, horizon.days * 24) };
  const memo = new Map();

  const corridorOf = (leg, row, prefix = '', extra = {}) => {
    const origin = leg.origin, dest = leg.dest || leg.destination;
    const draft = row?.[`${prefix}Draft (m)`] ?? row?.['Draft (m)'];
    const speed = row?.[`${prefix}Speed (knot)`] ?? row?.['Speed (knot)'] ?? 12;
    const w = leg.waypoints;
    const key = [origin, dest, draft, speed, w.length, w[0], w[w.length - 1], extra.routeMinDepth, extra.routeMaxDepth].join('|');
    if (!memo.has(key)) {
      const byLoc = body.bottomTypeByLoc?.[dest] || body.bottomTypeByLoc?.[origin];
      memo.set(key, analyze(w, draft, speed, {
        originName: origin, destName: dest, weatherField: field, quiet: true,
        bottomTypeInner: byLoc?.inner || body.bottomTypeInner || 'mud',
        bottomTypeOuter: byLoc?.outer || body.bottomTypeOuter || 'mud',
        ...extra,
      }));
    }
    const ca = memo.get(key);
    return { weatherCorridor: ca.corridor, governingSegment: ca.governing, fullWeatherCells: ca.fullWeatherCells, totalRealSegments: ca.totalRealSegments };
  };

  const LEGS = /^((?:M|F\d+|V\d+)_)?routeLegs$/;
  const usable = (leg) => Array.isArray(leg?.waypoints) && leg.waypoints.length >= 2;
  const rowMemo = new Map();
  const mapRow = (row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    if (rowMemo.has(row)) return rowMemo.get(row);
    const out = { ...row };
    for (const [k, legs] of Object.entries(row)) {
      const m = k.match(LEGS);
      if (m && Array.isArray(legs)) out[k] = legs.map((leg) => (usable(leg) ? { ...leg, ...corridorOf(leg, row, m[1]), weatherBasis: 'HORIZON_3H' } : leg));
    }
    rowMemo.set(row, out);
    return out;
  };
  const mapRows = (x) => (Array.isArray(x) ? x.map(mapRow)
    : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, Array.isArray(v) ? v.map(mapRow) : v])) : x);

  // report.seaPassage tidak menyimpan waypoint: ambil dari leg kapal teratas (searah, atau dibalik)
  const topLegs = Object.entries(view.topResult || {}).flatMap(([k, legs]) => {
    const m = k.match(LEGS);
    return m && Array.isArray(legs) ? legs.filter(usable).map((leg) => ({ leg, prefix: m[1] || '' })) : [];
  });
  const seaPassage = (view.report?.seaPassage || []).map((sp) => {
    const fwd = topLegs.find(({ leg }) => samePair(leg, sp.origin, sp.destination));
    const rev = fwd ? null : topLegs.find(({ leg }) => samePair(leg, sp.destination, sp.origin));
    const hit = fwd || rev;
    if (!hit) return { ...sp, weatherBasis: 'HISTORICAL' };
    const leg = { origin: sp.origin, dest: sp.destination, waypoints: rev ? [...rev.leg.waypoints].reverse() : hit.leg.waypoints };
    const c = corridorOf(leg, view.topResult, hit.prefix, { routeMinDepth: sp.minDepth ?? null, routeMaxDepth: sp.maxDepth ?? null });
    return { ...sp, ...c, safe: c.weatherCorridor.every((s) => s.depthStatus === 'AMAN'), weatherBasis: 'HORIZON_3H' };
  });

  return {
    ...view,
    topResult: mapRow(view.topResult), results: mapRows(view.results), tables: mapRows(view.tables),
    report: view.report ? { ...view.report, seaPassage } : view.report,
  };
}

module.exports = { resolveWeatherWindow, describeHorizonWeather, applyHorizonCorridor };
