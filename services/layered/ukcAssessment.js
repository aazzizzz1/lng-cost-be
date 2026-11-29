'use strict';

const prisma = require('../../config/db');

const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const numericFields = ['chartDepthM', 'waterLevelM', 'actualDraftM', 'squatM', 'motionM', 'otherAllowanceM', 'uncertaintyM', 'minimumUkcM', 'bottomAllowanceM'];
const sourceFields = ['depthSource', 'waterSource', 'vesselSource', 'allowanceSource', 'bottomSource'];

function calculateUkc(input) {
  const values = {};
  for (const key of numericFields) {
    const raw = input[key];
    if ((typeof raw !== 'number' && typeof raw !== 'string') || (typeof raw === 'string' && !raw.trim())) throw invalid(`${key} wajib diisi`);
    const value = Number(raw);
    if (!Number.isFinite(value) || (key !== 'waterLevelM' && value < 0)) throw invalid(`${key} tidak valid`);
    values[key] = value;
  }
  if (values.chartDepthM <= 0 || values.actualDraftM <= 0) throw invalid('Kedalaman dan draft aktual harus lebih besar dari nol');
  if (input.datumConfirmed !== true) throw invalid('Konfirmasi kesamaan datum kedalaman dan muka air wajib diisi');
  if (input.allowancesSeparate !== true) throw invalid('Konfirmasi allowance tidak saling tumpang tindih wajib diisi');
  if (!['mud', 'sand', 'rock', 'other'].includes(input.bottomType)) throw invalid('Jenis dasar laut wajib dipilih');
  const text = {};
  for (const key of ['datum', ...sourceFields]) {
    if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 1000) throw invalid(`${key} wajib diisi (maksimal 1000 karakter)`);
    text[key] = input[key].trim();
  }
  if (typeof input.observationTime !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(input.observationTime)) throw invalid('Waktu pengamatan harus menyertakan zona waktu');
  const observationTime = new Date(input.observationTime);
  if (!Number.isFinite(observationTime.getTime())) throw invalid('Waktu pengamatan tidak valid');
  const availableUkcM = values.chartDepthM + values.waterLevelM - values.actualDraftM - values.squatM - values.motionM - values.otherAllowanceM - values.uncertaintyM;
  const requiredUkcM = values.minimumUkcM + values.bottomAllowanceM;
  const marginM = availableUkcM - requiredUkcM;
  if (![availableUkcM, requiredUkcM, marginM].every(Number.isFinite)) throw invalid('Hasil UKC tidak valid');
  return {
    ...values, ...text, observationTime, bottomType: input.bottomType, datumConfirmed: true, allowancesSeparate: true,
    availableUkcM, requiredUkcM, marginM, result: marginM >= 0 ? 'meets_input_threshold' : 'below_input_threshold',
  };
}

async function saveAssessment(input, userId, db = prisma) {
  const locationId = Number(input.locationId);
  if (!Number.isInteger(locationId) || locationId <= 0) throw invalid('Lokasi wajib dipilih');
  if (typeof input.vesselName !== 'string' || !input.vesselName.trim()) throw invalid('Nama kapal wajib diisi');
  if (!Number.isInteger(userId) || userId <= 0) throw invalid('Identitas pengguna tidak valid');
  const assessment = calculateUkc(input);
  return db.$transaction(async (tx) => {
    const [location, vessel] = await Promise.all([
      tx.location.findUnique({ where: { id: locationId }, select: { id: true } }),
      tx.vessel.findUnique({ where: { name: input.vesselName.trim() }, select: { id: true } }),
    ]);
    if (!location) throw invalid('Lokasi tidak ditemukan di database');
    if (!vessel) throw invalid('Kapal tidak ditemukan di database');
    return tx.ukcAssessment.create({
      data: { ...assessment, userId, locationId, vesselId: vessel.id },
      include: { location: { select: { name: true } }, vessel: { select: { name: true } } },
    });
  });
}

async function listAssessments(userId, db = prisma) {
  if (!Number.isInteger(userId) || userId <= 0) throw invalid('Identitas pengguna tidak valid');
  return db.ukcAssessment.findMany({
    where: { userId }, orderBy: { id: 'desc' }, take: 20,
    include: { location: { select: { name: true } }, vessel: { select: { name: true } } },
  });
}

module.exports = { calculateUkc, saveAssessment, listAssessments };
