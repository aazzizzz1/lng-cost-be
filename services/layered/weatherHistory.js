'use strict';

const prisma = require('../../config/db');
const { haversineNm } = require('./geo');

const SLOT_MS = 3 * 60 * 60 * 1000;
const BATCH_SIZE = 128;
const MISSING = -32768;
const HISTORY_YEARS = 20;
// Klasifikasi site otomatis (semua layer): radius bawaan, lalu diperlebar bila tidak ada pusat grid di dalamnya.
const DEFAULT_RADIUS_KM = 25;
const WIDEN_RADII_KM = [50, 100];
const MAX_RADIUS_KM = 100;
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;
let scanActive = false;

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });
const noGridCells = () => Object.assign(badRequest('Tidak ada pusat grid cuaca dalam radius ini; periksa koordinat dan radius terminal'), { noGridCells: true });

function validateTarget({ locationId, radiusKm }) {
  const id = Number(locationId);
  const radius = Number(radiusKm);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('locationId harus berupa ID lokasi yang valid');
  if (radiusKm === '' || radiusKm == null || !Number.isFinite(radius) || radius <= 0 || radius > MAX_RADIUS_KM) {
    throw badRequest('radiusKm harus lebih dari 0 dan paling besar 100 km');
  }
  return { id, radius };
}

/**
 * Satu kali pindai frame history WeatherGridFrame untuk banyak lokasi sekaligus (satu transaksi, satu lintasan frame).
 * Hasil per target: { result } atau { error } sehingga satu lokasi yang gagal tidak menggagalkan lokasi lain.
 * Kesalahan yang berlaku global (frame tidak pada slot 3 jam UTC) tetap dilempar.
 */
async function scanHistoricalExtremes(targets, { db = prisma, now = new Date() } = {}) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw badRequest('Waktu analisis tidak valid');
  if (scanActive) throw Object.assign(new Error('Analisis historis lain sedang berjalan; coba lagi setelah selesai'), { statusCode: 429 });
  scanActive = true;
  try {
    return await db.$transaction(async (tx) => {
      const allCells = await tx.weatherGridCell.findMany({ select: { idx: true, latitude: true, longitude: true }, orderBy: { idx: 'asc' } });
      const end = new Date(Math.floor(now.getTime() / SLOT_MS) * SLOT_MS);
      const start = new Date(end);
      start.setUTCFullYear(start.getUTCFullYear() - HISTORY_YEARS);
      const expectedFrames = Math.floor((end.getTime() - start.getTime()) / SLOT_MS) + 1;

      const plans = [];
      for (const target of targets) {
        const plan = { error: null, cells: [], maxWave: -1, maxWind: -1, result: null };
        plans.push(plan);
        try {
          const { id, radius } = validateTarget(target);
          const location = await tx.location.findUnique({ where: { id }, select: { id: true, name: true, latitude: true, longitude: true } });
          if (!location || !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude)) {
            throw badRequest('Lokasi atau koordinat lokasi tidak tersedia di database');
          }
          plan.cells = allCells
            .map((cell) => ({ ...cell, distanceKm: haversineNm(location.latitude, location.longitude, cell.latitude, cell.longitude) * 1.852 }))
            .filter((cell) => cell.distanceKm <= radius);
          if (!plan.cells.length) throw noGridCells();
          plan.result = {
            source: 'PostgreSQL WeatherGridFrame (history) dan WeatherGridCell',
            location, radiusKm: radius, gridCellCount: plan.cells.length,
            requestedPeriod: { from: start.toISOString(), to: end.toISOString(), expectedFrames },
            availablePeriod: { from: null, to: null, frames: 0 },
            wave: { maximum: null, validFrames: 0, validSamples: 0 },
            wind: { maximum: null, validFrames: 0, validSamples: 0 },
          };
        } catch (e) { plan.error = e; }
      }

      let cursor = null;
      if (plans.some((p) => !p.error)) {
        for (;;) {
          const frames = await tx.weatherGridFrame.findMany({
            where: { kind: 'history', timestamp: { gte: start, lte: end, ...(cursor ? { gt: cursor } : {}) } },
            select: { timestamp: true, wave: true, wind: true },
            orderBy: { timestamp: 'asc' }, take: BATCH_SIZE,
          });
          if (!frames.length) break;
          for (const frame of frames) {
            const time = frame.timestamp.toISOString();
            if (frame.timestamp.getTime() % SLOT_MS !== 0) throw new Error(`Frame cuaca ${time} tidak berada pada slot 3 jam UTC`);
            const wave = new DataView(frame.wave.buffer, frame.wave.byteOffset, frame.wave.byteLength);
            const wind = new DataView(frame.wind.buffer, frame.wind.byteOffset, frame.wind.byteLength);
            for (const plan of plans) {
              if (plan.error) continue;
              const result = plan.result;
              result.availablePeriod.from ||= time;
              result.availablePeriod.to = time;
              result.availablePeriod.frames++;
              let hasWave = false, hasWind = false;
              try {
                for (const cell of plan.cells) {
                  const offset = cell.idx * 2;
                  if (offset < 0 || offset + 2 > wave.byteLength || offset + 2 > wind.byteLength) {
                    throw new Error(`Frame cuaca ${time} tidak mencakup indeks grid ${cell.idx}`);
                  }
                  const w = wave.getInt16(offset, true), s = wind.getInt16(offset, true);
                  if ((w < 0 && w !== MISSING) || (s < 0 && s !== MISSING)) {
                    throw new Error(`Frame cuaca ${time} memiliki nilai negatif pada grid ${cell.idx}`);
                  }
                  const point = { timestamp: time, cell: { idx: cell.idx, latitude: cell.latitude, longitude: cell.longitude, distanceKm: cell.distanceKm } };
                  if (w !== MISSING) {
                    hasWave = true;
                    result.wave.validSamples++;
                    if (w > plan.maxWave) {
                      plan.maxWave = w;
                      result.wave.maximum = { value: w / 100, unit: 'm', ...point };
                    }
                  }
                  if (s !== MISSING) {
                    hasWind = true;
                    result.wind.validSamples++;
                    if (s > plan.maxWind) {
                      plan.maxWind = s;
                      result.wind.maximum = { value: s / 10, unit: 'm/s', ...point };
                    }
                  }
                }
              } catch (e) { plan.error = e; continue; }
              if (hasWave) result.wave.validFrames++;
              if (hasWind) result.wind.validFrames++;
            }
          }
          cursor = frames[frames.length - 1].timestamp;
          if (frames.length < BATCH_SIZE) break;
        }
      }

      return plans.map((plan) => {
        if (plan.error) return { error: plan.error };
        const { result } = plan;
        if (!result.availablePeriod.frames || !result.wave.maximum || !result.wind.maximum) {
          return { error: Object.assign(new Error('Data historis gelombang dan angin tidak lengkap untuk grid dan periode yang dipilih'), { statusCode: 422 }) };
        }
        result.complete = result.availablePeriod.frames === expectedFrames &&
          result.wave.validFrames === expectedFrames && result.wind.validFrames === expectedFrames &&
          result.wave.validSamples === expectedFrames * plan.cells.length && result.wind.validSamples === expectedFrames * plan.cells.length;
        return { result };
      });
    }, { isolationLevel: 'RepeatableRead', maxWait: 30000, timeout: 900000 });
  } finally {
    scanActive = false;
  }
}

async function historicalExtremes({ locationId, radiusKm }, { db = prisma, now = new Date() } = {}) {
  validateTarget({ locationId, radiusKm });
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw badRequest('Waktu analisis tidak valid');
  const [outcome] = await scanHistoricalExtremes([{ locationId, radiusKm }], { db, now });
  if (outcome.error) throw outcome.error;
  return outcome.result;
}

// ---------------------------------------------------------------------------------------------------------------
// Klasifikasi site otomatis untuk Layer 1-3: maksimum historis per lokasi, di-cache dan diserialkan.
// ---------------------------------------------------------------------------------------------------------------
const cache = new Map(); // `${locationId}|${radiusKm}` -> { at, entry }
let queue = Promise.resolve();

const cacheKey = (id, radiusKm) => `${Number(id)}|${Number(radiusKm)}`;
const fresh = (hit, nowMs) => hit && nowMs - hit.at < CACHE_TTL_MS;

/**
 * Maksimum historis untuk banyak lokasi penerima (tanpa centang pengguna).
 * - radius default 25 km; lokasi tanpa pusat grid di radius itu dicoba lagi pada 50 km lalu 100 km;
 * - hasil di-cache 12 jam per (lokasi, radius); lokasi yang belum ter-cache dipindai dalam satu lintasan frame;
 * - pemanggilan serentak diantrekan, bukan ditolak 429.
 * Mengembalikan array sejajar dengan `locationIds`: { history, radiusKm, widened } atau { error }.
 */
function cachedHistoricalExtremes(locationIds, { radiusKm, db, now } = {}) {
  const run = queue.then(() => resolveMany(locationIds, { radiusKm, db, now }));
  queue = run.catch(() => {});
  return run;
}

async function resolveMany(locationIds, { radiusKm, db = prisma, now = new Date() } = {}) {
  const requested = radiusKm === undefined || radiusKm === null || radiusKm === '' ? DEFAULT_RADIUS_KM : Number(radiusKm);
  if (!Number.isFinite(requested) || requested <= 0 || requested > MAX_RADIUS_KM) throw badRequest('Radius cuaca historis harus lebih dari 0 dan paling besar 100 km');
  const ladder = [requested, ...WIDEN_RADII_KM.filter((r) => r > requested)];
  const nowMs = now.getTime();
  const out = new Array(locationIds.length).fill(null);

  let pending = [];
  locationIds.forEach((id, i) => {
    const hit = cache.get(cacheKey(id, requested));
    if (fresh(hit, nowMs)) out[i] = hit.entry; else pending.push(i);
  });

  for (const radius of ladder) {
    if (!pending.length) break;
    const outcomes = await scanHistoricalExtremes(pending.map((i) => ({ locationId: locationIds[i], radiusKm: radius })), { db, now });
    const stillNoCells = [];
    outcomes.forEach((outcome, k) => {
      const i = pending[k];
      if (outcome.error?.noGridCells && radius !== ladder[ladder.length - 1]) { stillNoCells.push(i); return; }
      if (outcome.error) { out[i] = { error: outcome.error }; return; }
      const entry = { history: outcome.result, radiusKm: radius, requestedRadiusKm: requested, widened: radius !== requested };
      out[i] = entry;
      cache.set(cacheKey(locationIds[i], requested), { at: nowMs, entry });
    });
    pending = stillNoCells;
  }
  return out;
}

const clearHistoryCache = () => { cache.clear(); };

module.exports = {
  historicalExtremes, scanHistoricalExtremes, cachedHistoricalExtremes, clearHistoryCache,
  DEFAULT_RADIUS_KM, WIDEN_RADII_KM, CACHE_TTL_MS,
};
