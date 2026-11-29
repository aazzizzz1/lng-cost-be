'use strict';

const prisma = require('../../config/db');
const { haversineNm } = require('./geo');

const SLOT_MS = 3 * 60 * 60 * 1000;
const BATCH_SIZE = 128;
const MISSING = -32768;
let scanActive = false;

const badRequest = (message) => Object.assign(new Error(message), { statusCode: 400 });

async function historicalExtremes({ locationId, radiusKm }, { db = prisma, now = new Date() } = {}) {
  const id = Number(locationId);
  const radius = Number(radiusKm);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('locationId harus berupa ID lokasi yang valid');
  if (radiusKm === '' || radiusKm == null || !Number.isFinite(radius) || radius <= 0 || radius > 100) {
    throw badRequest('radiusKm harus lebih dari 0 dan paling besar 100 km');
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw badRequest('Waktu analisis tidak valid');
  if (scanActive) throw Object.assign(new Error('Analisis historis lain sedang berjalan; coba lagi setelah selesai'), { statusCode: 429 });
  scanActive = true;
  try {
    return await db.$transaction(async (tx) => {
      const location = await tx.location.findUnique({ where: { id }, select: { id: true, name: true, latitude: true, longitude: true } });
      if (!location || !Number.isFinite(location.latitude) || !Number.isFinite(location.longitude)) {
        throw badRequest('Lokasi atau koordinat lokasi tidak tersedia di database');
      }
      const cells = (await tx.weatherGridCell.findMany({ select: { idx: true, latitude: true, longitude: true }, orderBy: { idx: 'asc' } }))
        .map((cell) => ({ ...cell, distanceKm: haversineNm(location.latitude, location.longitude, cell.latitude, cell.longitude) * 1.852 }))
        .filter((cell) => cell.distanceKm <= radius);
      if (!cells.length) throw badRequest('Tidak ada pusat grid cuaca dalam radius ini; periksa koordinat dan radius terminal');

      const end = new Date(Math.floor(now.getTime() / SLOT_MS) * SLOT_MS);
      const start = new Date(end);
      start.setUTCFullYear(start.getUTCFullYear() - 20);
      const expectedFrames = Math.floor((end.getTime() - start.getTime()) / SLOT_MS) + 1;
      const result = {
        source: 'PostgreSQL WeatherGridFrame (history) dan WeatherGridCell',
        location, radiusKm: radius, gridCellCount: cells.length,
        requestedPeriod: { from: start.toISOString(), to: end.toISOString(), expectedFrames },
        availablePeriod: { from: null, to: null, frames: 0 },
        wave: { maximum: null, validFrames: 0, validSamples: 0 },
        wind: { maximum: null, validFrames: 0, validSamples: 0 },
      };
      let cursor = null;
      let maxWave = -1, maxWind = -1;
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
          result.availablePeriod.from ||= time;
          result.availablePeriod.to = time;
          result.availablePeriod.frames++;
          const wave = new DataView(frame.wave.buffer, frame.wave.byteOffset, frame.wave.byteLength);
          const wind = new DataView(frame.wind.buffer, frame.wind.byteOffset, frame.wind.byteLength);
          let hasWave = false, hasWind = false;
          for (const cell of cells) {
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
              if (w > maxWave) {
                maxWave = w;
                result.wave.maximum = { value: w / 100, unit: 'm', ...point };
              }
            }
            if (s !== MISSING) {
              hasWind = true;
              result.wind.validSamples++;
              if (s > maxWind) {
                maxWind = s;
                result.wind.maximum = { value: s / 10, unit: 'm/s', ...point };
              }
            }
          }
          if (hasWave) result.wave.validFrames++;
          if (hasWind) result.wind.validFrames++;
        }
        cursor = frames[frames.length - 1].timestamp;
        if (frames.length < BATCH_SIZE) break;
      }
      if (!result.availablePeriod.frames || !result.wave.maximum || !result.wind.maximum) {
        throw Object.assign(new Error('Data historis gelombang dan angin tidak lengkap untuk grid dan periode yang dipilih'), { statusCode: 422 });
      }
      result.complete = result.availablePeriod.frames === expectedFrames &&
        result.wave.validFrames === expectedFrames && result.wind.validFrames === expectedFrames &&
        result.wave.validSamples === expectedFrames * cells.length && result.wind.validSamples === expectedFrames * cells.length;
      return result;
    }, { isolationLevel: 'RepeatableRead', maxWait: 30000, timeout: 900000 });
  } finally {
    scanActive = false;
  }
}

module.exports = { historicalExtremes };
