'use strict';
const prisma = require('../../config/db');

const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const HOUR_MS = 3600000;

function numeric(input, key, min, exclusive = false) {
  const raw = input[key];
  if ((typeof raw !== 'number' && typeof raw !== 'string') || (typeof raw === 'string' && !raw.trim())) throw invalid(`${key} wajib diisi`);
  const value = Number(raw);
  if (!Number.isFinite(value) || (exclusive ? value <= min : value < min)) throw invalid(`${key} tidak valid`);
  return value;
}

function time(input, key) {
  if (typeof input[key] !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(input[key])) throw invalid(`${key} wajib menyertakan zona waktu`);
  const ms = Date.parse(input[key]);
  if (!Number.isFinite(ms)) throw invalid(`${key} tidak valid`);
  return ms;
}

function validateInput(input) {
  const locationId = numeric(input, 'locationId', 0, true);
  if (!Number.isSafeInteger(locationId)) throw invalid('locationId tidak valid');
  if (!Array.isArray(input.planIds) || input.planIds.length < 1 || input.planIds.length > 20 ||
      input.planIds.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(input.planIds).size !== input.planIds.length) {
    throw invalid('Pilih 1–20 rencana berbeda yang valid');
  }
  const start = time(input, 'startAt'), end = time(input, 'endAt');
  if (end <= start || end - start > 365 * 24 * HOUR_MS) throw invalid('Periode harus lebih dari nol dan paling lama 365 hari');
  const tankM3 = numeric(input, 'tankM3', 0, true);
  const initialM3 = numeric(input, 'initialM3', 0);
  const demandM3Day = numeric(input, 'demandM3Day', 0);
  const borPerDay = numeric(input, 'borPerDay', 0);
  if (initialM3 > tankM3 || borPerDay >= 1) throw invalid('Stok awal melampaui kapasitas atau BOR harus di bawah 1 per hari');
  if (input.counterpartName != null && typeof input.counterpartName !== 'string') throw invalid('Nama counterpart tidak valid');
  const counterpartName = typeof input.counterpartName === 'string' ? input.counterpartName.trim() : '';
  if (counterpartName.length > 1000) throw invalid('Nama counterpart terlalu panjang');
  return { locationId, planIds: input.planIds, start, end, tankM3, initialM3, demandM3Day, borPerDay, counterpartName };
}

// The demand rate passed here includes any scheduled outgoing transfer.
function advance(inventory, incomingRate, demandRate, k, hours) {
  const net = incomingRate - demandRate;
  const calculate = (h) => k === 0 ? inventory + net * h : inventory * Math.exp(-k * h) + net * (-Math.expm1(-k * h)) / k;
  let closing = calculate(hours), unmet = 0, emptyAt;
  if (closing < 0) {
    emptyAt = k === 0 ? inventory / -net : Math.log1p(k * inventory / -net) / k;
    unmet = -net * Math.max(0, hours - Math.min(hours, emptyAt));
    closing = 0;
  }
  const incoming = incomingRate * hours, demand = demandRate * hours, supplied = demand - unmet;
  const boilOff = inventory + incoming - supplied - closing;
  if (boilOff < -1e-8 * Math.max(1, inventory, incoming, supplied)) throw invalid('Neraca boil-off tidak valid');
  return { closing, incoming, demand, supplied, unmet, boilOff: Math.max(0, boilOff), ...(emptyAt == null ? {} : { emptyAt }) };
}

function calculateScheduleInventory(config, plans) {
  const calls = plans.map((plan) => {
    if (plan.locationId !== config.locationId) throw invalid(`Lokasi rencana #${plan.id} tidak sesuai`);
    let direction;
    if (plan.transferType === 'UNLOADING' && plan.primaryRole === 'SENDER') direction = 'IN';
    else if (plan.transferType === 'LOADING' && plan.primaryRole === 'RECEIVER') direction = 'OUT';
    else if (plan.transferType === 'STS' && ['SENDER', 'RECEIVER'].includes(plan.primaryRole)) {
      if (!config.counterpartName || plan.counterpartName !== config.counterpartName) {
        throw invalid(`Nama counterpart STS rencana #${plan.id} harus sama persis dengan aset inventori yang dipilih`);
      }
      direction = plan.primaryRole === 'SENDER' ? 'IN' : 'OUT';
    } else throw invalid(`Jenis atau peran transfer rencana #${plan.id} tidak valid`);
    const transfer = plan.stages.filter((stage) => stage.kind === plan.transferType);
    if (transfer.length !== 1) throw invalid(`Tahap transfer rencana #${plan.id} tidak lengkap`);
    const start = new Date(transfer[0].startAt).getTime(), end = new Date(transfer[0].endAt).getTime();
    const callStart = new Date(plan.startAt).getTime(), departure = new Date(plan.departureAt).getTime();
    if (![start, end, callStart, departure, plan.volumeM3].every(Number.isFinite) || plan.volumeM3 <= 0 ||
        callStart > start || end > departure || end <= start || start < config.start || end > config.end) {
      throw invalid(`Waktu atau volume transfer rencana #${plan.id} tidak valid atau di luar periode`);
    }
    return { id: plan.id, vessel: plan.vessel.name, type: plan.transferType, direction, start, end, callStart, departure, volumeM3: plan.volumeM3, rate: plan.volumeM3 / ((end - start) / HOUR_MS) };
  }).sort((a, b) => a.callStart - b.callStart || a.id - b.id);
  for (let i = 1; i < calls.length; i++) {
    if (calls[i].callStart < calls[i - 1].departure) throw invalid(`Rencana #${calls[i - 1].id} dan #${calls[i].id} bertumpuk pada fasilitas tunggal`);
  }
  const boundaries = new Set([config.start, config.end]);
  for (let t = config.start + 24 * HOUR_MS; t < config.end; t += 24 * HOUR_MS) boundaries.add(t);
  for (const call of calls) { boundaries.add(call.start); boundaries.add(call.end); }
  const times = [...boundaries].sort((a, b) => a - b);
  const k = -Math.log1p(-config.borPerDay) / 24;
  const demandRate = config.demandM3Day / 24;
  let inventory = config.initialM3;
  const totals = { incomingM3: 0, outgoingM3: 0, demandM3: 0, suppliedM3: 0, unmetM3: 0, boilOffM3: 0 };
  const intervals = [];
  for (let i = 1; i < times.length; i++) {
    const start = times[i - 1], end = times[i];
    const call = calls.find((item) => item.start <= start && end <= item.end);
    const openingM3 = inventory;
    const incomingRate = call?.direction === 'IN' ? call.rate : 0;
    const outgoingRate = call?.direction === 'OUT' ? call.rate : 0;
    const result = advance(inventory, incomingRate, demandRate + outgoingRate, k, (end - start) / HOUR_MS);
    if (!Object.values(result).every(Number.isFinite)) throw invalid('Neraca inventori menghasilkan angka tidak valid');
    if (outgoingRate && result.unmet > 0) {
      throw invalid(`Stok tidak cukup untuk transfer keluar dan demand pada rencana #${call.id}; ubah rencana atau input inventori`);
    }
    if (result.closing > config.tankM3 + 1e-8 * Math.max(1, config.tankM3)) {
      throw invalid(`Kapasitas tangki terlampaui saat transfer masuk rencana #${call?.id}; ubah rencana atau input inventori`);
    }
    inventory = result.closing;
    const outgoingM3 = outgoingRate * (end - start) / HOUR_MS;
    const demandM3 = demandRate * (end - start) / HOUR_MS;
    totals.incomingM3 += result.incoming; totals.outgoingM3 += outgoingM3; totals.demandM3 += demandM3; totals.suppliedM3 += result.supplied - outgoingM3;
    totals.unmetM3 += result.unmet; totals.boilOffM3 += result.boilOff;
    intervals.push({
      startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(), planId: call?.id ?? null,
      openingM3, incomingM3: result.incoming, outgoingM3, demandM3, suppliedM3: result.supplied - outgoingM3,
      unmetM3: result.unmet, boilOffM3: result.boilOff, closingM3: inventory,
      emptyAt: result.emptyAt == null ? null : new Date(Math.round(start + result.emptyAt * HOUR_MS)).toISOString(),
    });
  }
  return {
    status: 'UNKNOWN', locationId: config.locationId, startAt: new Date(config.start).toISOString(), endAt: new Date(config.end).toISOString(),
    tankM3: config.tankM3, initialM3: config.initialM3, demandM3Day: config.demandM3Day, borPerDay: config.borPerDay,
    counterpartName: config.counterpartName || null,
    closingM3: inventory, ...totals, calls: calls.map(({ id, vessel, type, direction, start, end, volumeM3 }) => ({ id, vessel, type, direction, startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(), volumeM3 })),
    intervals,
  };
}

async function simulateSavedPortCalls(input, userId, db = prisma) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw invalid('Identitas pengguna tidak valid');
  const config = validateInput(input);
  const plans = await db.portCallPlan.findMany({
    where: { userId, locationId: config.locationId, id: { in: config.planIds } },
    include: { vessel: { select: { name: true } }, stages: { orderBy: { sequence: 'asc' } } },
  });
  if (plans.length !== config.planIds.length) throw invalid('Rencana tidak ditemukan untuk pengguna dan lokasi yang dipilih');
  return calculateScheduleInventory(config, plans);
}

module.exports = { simulateSavedPortCalls, calculateScheduleInventory, validateInput };
