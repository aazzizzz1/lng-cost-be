'use strict';
const crypto = require('crypto');
const { haversineNm } = require('./geo');
const { calculateUkc } = require('./ukcAssessment');

const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const number = (raw, name) => {
  if ((typeof raw !== 'number' && typeof raw !== 'string') || (typeof raw === 'string' && !raw.trim())) throw invalid(`${name} wajib diisi`);
  const n = Number(raw);
  if (!Number.isFinite(n)) throw invalid(`${name} tidak valid`);
  return n;
};
const time = (raw, name) => {
  if (typeof raw !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(raw)) throw invalid(`${name} harus menyertakan zona waktu`);
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw invalid(`${name} tidak valid`);
  return ms;
};

function calculateRouteUkc(input) {
  if (input.coverageConfirmed !== true) throw invalid('Konfirmasi cakupan survei koridor, waktu dan batas tiap interval wajib diisi');
  if (!Array.isArray(input.points) || input.points.length < 2 || input.points.length > 10000) throw invalid('Lintasan harus memiliki 2–10000 titik');
  const points = input.points.map((p, i) => {
    if (!Array.isArray(p) || p.length !== 2) throw invalid(`Titik lintasan #${i + 1} tidak valid`);
    const lat = number(p[0], 'latitude'), lon = number(p[1], 'longitude');
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw invalid(`Koordinat lintasan #${i + 1} tidak valid`);
    return [lat, lon];
  });
  let lengthNm = 0;
  for (let i = 1; i < points.length; i++) lengthNm += haversineNm(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
  if (!Number.isFinite(lengthNm) || lengthNm <= 0) throw invalid('Panjang lintasan harus lebih dari nol');
  if (!Array.isArray(input.intervals) || !input.intervals.length || input.intervals.length > 100) throw invalid('Isi 1–100 interval survei');
  const start = time(input.startAt, 'startAt'), end = time(input.endAt, 'endAt');
  if (end <= start) throw invalid('Periode pelayaran tidak valid');
  const validFrom = time(input.validFrom, 'validFrom'), validUntil = time(input.validUntil, 'validUntil');
  if (validFrom > start || validUntil < end) throw invalid('Masa berlaku data tidak mencakup seluruh periode pelayaran');
  let chain = 0, cursor = start;
  const epsilon = 1e-6;
  const rows = input.intervals.map((row, i) => {
    const from = number(row.fromNm, `interval #${i + 1} awal`);
    const to = row.toNm === 'END' && i === input.intervals.length - 1 ? lengthNm : number(row.toNm, `interval #${i + 1} akhir`);
    const entry = time(row.entryAt, `interval #${i + 1} entryAt`), exit = time(row.exitAt, `interval #${i + 1} exitAt`);
    if (Math.abs(from - chain) > epsilon || to <= from || to > lengthNm + epsilon) throw invalid(`Cakupan jarak interval #${i + 1} tidak berurutan atau di luar lintasan`);
    if (entry !== cursor || exit <= entry || exit > end) throw invalid(`Waktu interval #${i + 1} tidak berurutan atau di luar pelayaran`);
    const result = calculateUkc({ ...row, datum: input.datum, datumConfirmed: input.datumConfirmed,
      allowancesSeparate: input.allowancesSeparate, depthSource: input.depthSource, waterSource: input.waterSource,
      vesselSource: input.vesselSource, allowanceSource: input.allowanceSource, bottomSource: input.bottomSource,
      observationTime: new Date(entry).toISOString() });
    chain = to; cursor = exit;
    return { fromNm: from, toNm: to, entryAt: new Date(entry).toISOString(), exitAt: new Date(exit).toISOString(),
      ...result, observationTime: result.observationTime.toISOString() };
  });
  if (Math.abs(chain - lengthNm) > epsilon || cursor !== end) throw invalid('Cakupan jarak atau waktu belum mencakup seluruh lintasan');
  const worst = rows.reduce((a, b) => a.marginM <= b.marginM ? a : b);
  return {
    status: 'UNKNOWN', comparison: worst.marginM < 0 ? 'below_input_threshold' : 'meets_input_threshold',
    routeHash: crypto.createHash('sha256').update(JSON.stringify(points)).digest('hex'),
    routeLengthNm: lengthNm, startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(),
    validFrom: new Date(validFrom).toISOString(), validUntil: new Date(validUntil).toISOString(),
    worstMarginM: worst.marginM, worstFromNm: worst.fromNm, worstToNm: worst.toNm, intervals: rows,
  };
}

module.exports = { calculateRouteUkc };
