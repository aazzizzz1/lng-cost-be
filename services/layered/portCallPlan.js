'use strict';
const prisma = require('../../config/db');

const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const phaseFields = [
  ['approachHours', 'APPROACH'], ['berthingHours', 'BERTHING'],
  ['mooringHours', 'MOORING'], ['preparationHours', 'PREPARATION'],
  ['completionHours', 'COMPLETION'], ['unmooringHours', 'UNMOORING'],
  ['unberthingHours', 'UNBERTHING'],
];

function number(input, key, positive = false) {
  const raw = input[key];
  if ((typeof raw !== 'number' && typeof raw !== 'string') || (typeof raw === 'string' && !raw.trim())) throw invalid(`${key} wajib diisi`);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || (positive && value === 0)) throw invalid(`${key} tidak valid`);
  return value;
}

function timestamp(input, key) {
  if (typeof input[key] !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(input[key])) throw invalid(`${key} wajib menyertakan zona waktu`);
  const date = new Date(input[key]);
  if (!Number.isFinite(date.getTime())) throw invalid(`${key} tidak valid`);
  return date;
}

function text(input, key) {
  if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 1000) throw invalid(`${key} wajib diisi (maksimal 1000 karakter)`);
  return input[key].trim();
}

function calculatePortCall(input) {
  if (!['LOADING', 'UNLOADING', 'STS'].includes(input.transferType)) throw invalid('Jenis transfer tidak valid');
  const primaryRole = input.transferType === 'LOADING' ? 'RECEIVER' : input.transferType === 'UNLOADING' ? 'SENDER' : input.primaryRole;
  if (!['SENDER', 'RECEIVER'].includes(primaryRole)) throw invalid('Peran kapal pada STS wajib dipilih');
  const arrivalAt = timestamp(input, 'arrivalAt');
  const resourcesReadyAt = timestamp(input, 'resourcesReadyAt');
  const counterpartArrivalAt = input.transferType === 'STS' ? timestamp(input, 'counterpartArrivalAt') : null;
  const counterpartName = input.transferType === 'STS' ? text(input, 'counterpartName') : null;
  const volumeM3 = number(input, 'volumeM3', true);
  const senderAvailableM3 = number(input, 'senderAvailableM3');
  const receiverFreeM3 = number(input, 'receiverFreeM3');
  if (volumeM3 > senderAvailableM3 || volumeM3 > receiverFreeM3) throw invalid('Volume transfer melampaui muatan pengirim atau ruang penerima');
  const senderRateM3h = number(input, 'senderRateM3h', true);
  const receiverRateM3h = number(input, 'receiverRateM3h', true);
  const pathRateM3h = number(input, 'pathRateM3h', true);
  const effectiveRateM3h = Math.min(senderRateM3h, receiverRateM3h, pathRateM3h);
  const transferHours = volumeM3 / effectiveRateM3h;
  if (!Number.isFinite(transferHours)) throw invalid('Durasi transfer tidak valid');
  const durations = phaseFields.map(([key, kind]) => ({ kind, hours: number(input, key) }));
  durations.splice(4, 0, { kind: input.transferType, hours: transferHours });
  const startMs = Math.max(arrivalAt.getTime(), resourcesReadyAt.getTime(), counterpartArrivalAt?.getTime() ?? -Infinity);
  let ms = startMs;
  const stages = durations.map(({ kind, hours }, sequence) => {
    const startAt = new Date(ms);
    ms += Math.round(hours * 3600000);
    const endAt = new Date(ms);
    if (!Number.isFinite(ms) || !Number.isFinite(endAt.getTime())) throw invalid('Durasi menghasilkan waktu di luar rentang yang didukung');
    return { sequence: sequence + 1, kind, hours, startAt, endAt };
  });
  return {
    transferType: input.transferType, primaryRole, counterpartName, arrivalAt, counterpartArrivalAt, resourcesReadyAt,
    startAt: new Date(startMs), departureAt: new Date(ms), primaryWaitHours: (startMs - arrivalAt.getTime()) / 3600000,
    counterpartWaitHours: counterpartArrivalAt ? (startMs - counterpartArrivalAt.getTime()) / 3600000 : null,
    volumeM3, senderAvailableM3, receiverFreeM3, senderRateM3h, receiverRateM3h, pathRateM3h, effectiveRateM3h, transferHours,
    durationSource: text(input, 'durationSource'), transferSource: text(input, 'transferSource'), readinessSource: text(input, 'readinessSource'),
    status: 'UNKNOWN', stages,
  };
}

async function savePortCallPlan(input, userId, db = prisma) {
  const locationId = Number(input.locationId);
  if (!Number.isInteger(locationId) || locationId <= 0) throw invalid('Lokasi wajib dipilih');
  if (!Number.isInteger(userId) || userId <= 0) throw invalid('Identitas pengguna tidak valid');
  const vesselName = text(input, 'vesselName');
  const plan = calculatePortCall(input);
  if (plan.counterpartName && plan.counterpartName.toLowerCase() === vesselName.toLowerCase()) throw invalid('Kapal dan counterpart STS harus berbeda');
  return db.$transaction(async (tx) => {
    const [location, vessel] = await Promise.all([
      tx.location.findUnique({ where: { id: locationId }, select: { id: true } }),
      tx.vessel.findUnique({ where: { name: vesselName }, select: { id: true, capacityM3: true } }),
    ]);
    if (!location) throw invalid('Lokasi tidak ditemukan di database');
    if (!vessel) throw invalid('Kapal tidak ditemukan di database');
    if (!Number.isFinite(vessel.capacityM3) || vessel.capacityM3 <= 0) throw invalid('Kapasitas kapal tidak valid');
    const quantity = plan.primaryRole === 'SENDER' ? plan.senderAvailableM3 : plan.receiverFreeM3;
    if (quantity > vessel.capacityM3) throw invalid('Muatan atau ruang kapal utama melebihi kapasitas kapal di database');
    const { stages, ...data } = plan;
    return tx.portCallPlan.create({
      data: { ...data, userId, locationId, vesselId: vessel.id, stages: { create: stages } },
      include: { location: { select: { name: true } }, vessel: { select: { name: true } }, stages: { orderBy: { sequence: 'asc' } } },
    });
  });
}

async function listPortCallPlans(userId, db = prisma) {
  if (!Number.isInteger(userId) || userId <= 0) throw invalid('Identitas pengguna tidak valid');
  return db.portCallPlan.findMany({
    where: { userId }, orderBy: { id: 'desc' }, take: 20,
    include: { location: { select: { name: true } }, vessel: { select: { name: true } }, stages: { orderBy: { sequence: 'asc' } } },
  });
}

module.exports = { calculatePortCall, savePortCallPlan, listPortCallPlans };
