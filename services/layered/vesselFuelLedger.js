'use strict';
const prisma = require('../../config/db');

const invalid = (message) => Object.assign(new Error(message), { statusCode: 400 });
const HOUR_MS = 3600000;
const KINDS = ['WAIT', 'VOYAGE_LADEN', 'VOYAGE_BALLAST', 'APPROACH', 'BERTHING', 'MOORING',
  'PREPARATION', 'LOADING', 'UNLOADING', 'STS', 'COMPLETION', 'UNMOORING', 'UNBERTHING'];

function num(value, name, positive = false) {
  if ((typeof value !== 'string' && typeof value !== 'number') || (typeof value === 'string' && !value.trim())) throw invalid(`${name} wajib diisi`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || (positive && n === 0)) throw invalid(`${name} tidak valid`);
  return n;
}

function time(value, name) {
  if (typeof value !== 'string' || !/(Z|[+-]\d{2}:\d{2})$/i.test(value)) throw invalid(`${name} wajib menyertakan zona waktu`);
  const n = Date.parse(value);
  if (!Number.isFinite(n)) throw invalid(`${name} tidak valid`);
  return n;
}

function source(value, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000) throw invalid(`${name} wajib diisi (maksimal 1000 karakter)`);
  return value.trim();
}

function validateInput(input) {
  if (!Array.isArray(input.planIds) || !input.planIds.length || input.planIds.length > 20 ||
      input.planIds.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(input.planIds).size !== input.planIds.length) {
    throw invalid('Pilih 1–20 rencana berbeda');
  }
  const start = time(input.startAt, 'startAt'), end = time(input.endAt, 'endAt');
  if (end <= start || end - start > 365 * 24 * HOUR_MS) throw invalid('Periode harus lebih dari nol dan paling lama 365 hari');
  const vesselName = source(input.vesselName, 'vesselName');
  const density = num(input.densityTonM3, 'densityTonM3', true);
  const initialM3 = num(input.initialM3, 'initialM3');
  const bor = num(input.borPerDay, 'borPerDay');
  if (bor >= 1) throw invalid('BOR harus di bawah 1 per hari');
  const gasPrice = num(input.gasUsdPerTon, 'gasUsdPerTon');
  const mdoPrice = num(input.mdoUsdPerTon, 'mdoUsdPerTon');
  const dataSource = source(input.dataSource, 'dataSource');
  const rates = {};
  for (const kind of KINDS) {
    const row = input.rates?.[kind];
    if (!row || ((row.gasTonDay == null || row.gasTonDay === '') && (row.mdoTonDay == null || row.mdoTonDay === ''))) continue;
    rates[kind] = {
      gas: num(row.gasTonDay, `${kind}.gasTonDay`) / 24,
      mdo: num(row.mdoTonDay, `${kind}.mdoTonDay`) / 24,
    };
  }
  if (!Array.isArray(input.voyages) || input.voyages.length > 100) throw invalid('voyages wajib berupa array maksimum 100 perjalanan');
  const voyages = input.voyages.map((v, i) => {
    if (!['VOYAGE_LADEN', 'VOYAGE_BALLAST'].includes(v.kind)) throw invalid(`Jenis perjalanan #${i + 1} tidak valid`);
    const from = time(v.startAt, `voyages[${i}].startAt`), to = time(v.endAt, `voyages[${i}].endAt`);
    if (from < start || to > end || to <= from) throw invalid(`Perjalanan #${i + 1} di luar periode atau durasinya tidak valid`);
    return { kind: v.kind, start: from, end: to, planId: null, transferRate: 0 };
  });
  return { planIds: input.planIds, start, end, vesselName, density, initialM3, k: -Math.log1p(-bor) / 24, bor, gasPrice, mdoPrice, dataSource, rates, voyages };
}

// Exact piecewise solution for dM/dt = transfer - max(k*M, gas demand).
function advance(mass, transferRate, gasRate, k, hours) {
  let t = 0, natural = 0, forced = 0, surplus = 0;
  while (t < hours) {
    const remaining = hours - t;
    const threshold = k ? gasRate / k : Infinity;
    const below = !k || mass < threshold || (mass === threshold && transferRate < gasRate);
    let dt = remaining, next;
    if (below) {
      const slope = transferRate - gasRate;
      if (k && slope > 0 && mass < threshold) dt = Math.min(dt, (threshold - mass) / slope);
      next = mass + slope * dt;
      const bog = k * (mass * dt + slope * dt * dt / 2);
      natural += bog;
      forced += Math.max(0, gasRate * dt - bog);
    } else {
      if (transferRate < gasRate && k * mass > gasRate) {
        const ratioOffset = (gasRate - k * mass) / (k * mass - transferRate);
        dt = Math.min(dt, -Math.log1p(ratioOffset) / k);
      }
      const x = k * dt, change = -Math.expm1(-x);
      const integratedInput = x < 1e-4
        ? dt * (x / 2 - x * x / 6 + x * x * x / 24)
        : dt - change / k;
      const bog = mass * change + transferRate * integratedInput;
      next = mass + transferRate * dt - bog;
      natural += bog;
      surplus += Math.max(0, bog - gasRate * dt);
    }
    if (!(dt > 0) || t + dt <= t || ![next, natural, forced, surplus].every(Number.isFinite)) throw invalid('Neraca BBM menghasilkan angka tidak valid');
    mass = next;
    t += dt;
    if (dt < remaining) mass = threshold;
  }
  return { closing: mass, natural, forced, gasUsed: gasRate * hours, surplus };
}

function calculateLedger(config, plans, vessel) {
  if (!vessel || vessel.name !== config.vesselName || !Number.isFinite(vessel.capacityM3) || vessel.capacityM3 <= 0) throw invalid('Kapal atau kapasitas kapal tidak valid');
  const maxMass = vessel.capacityM3 * config.density;
  if (config.initialM3 > vessel.capacityM3) throw invalid('Muatan awal melebihi kapasitas kapal');
  const events = [...config.voyages];
  for (const plan of plans) {
    if (plan.vesselId !== vessel.id || !['SENDER', 'RECEIVER'].includes(plan.primaryRole) ||
        !['LOADING', 'UNLOADING', 'STS'].includes(plan.transferType) ||
        (plan.transferType === 'LOADING' && plan.primaryRole !== 'RECEIVER') ||
        (plan.transferType === 'UNLOADING' && plan.primaryRole !== 'SENDER')) throw invalid(`Kapal atau peran rencana #${plan.id} tidak sesuai`);
    const arrival = new Date(plan.arrivalAt).getTime(), start = new Date(plan.startAt).getTime(), departure = new Date(plan.departureAt).getTime();
    if (![arrival, start, departure, plan.volumeM3].every(Number.isFinite) || arrival < config.start || departure > config.end || start < arrival || departure < start || plan.volumeM3 <= 0) throw invalid(`Waktu atau volume rencana #${plan.id} tidak valid atau di luar periode`);
    if (start > arrival) events.push({ kind: 'WAIT', start: arrival, end: start, planId: plan.id, transferRate: 0 });
    const expected = ['APPROACH', 'BERTHING', 'MOORING', 'PREPARATION', plan.transferType, 'COMPLETION', 'UNMOORING', 'UNBERTHING'];
    if (plan.stages.length !== expected.length || plan.stages.some((stage, i) => stage.kind !== expected[i] || stage.sequence !== i + 1)) {
      throw invalid(`Urutan tahap rencana #${plan.id} tidak lengkap`);
    }
    let cursor = start, transferCount = 0;
    for (const stage of plan.stages) {
      const a = new Date(stage.startAt).getTime(), b = new Date(stage.endAt).getTime();
      if (!KINDS.includes(stage.kind) || stage.kind.startsWith('VOYAGE_') || stage.kind === 'WAIT' ||
          !Number.isFinite(a) || !Number.isFinite(b) || a !== cursor || b < a) throw invalid(`Tahap rencana #${plan.id} tidak lengkap atau tidak berurutan`);
      let transferRate = 0;
      if (stage.kind === plan.transferType) {
        if (b <= a) throw invalid(`Durasi transfer rencana #${plan.id} tidak valid`);
        transferCount++;
        transferRate = (plan.primaryRole === 'RECEIVER' ? 1 : -1) * plan.volumeM3 * config.density / ((b - a) / HOUR_MS);
      } else if (['LOADING', 'UNLOADING', 'STS'].includes(stage.kind)) throw invalid(`Tahap transfer rencana #${plan.id} tidak sesuai`);
      if (b > a) events.push({ kind: stage.kind, start: a, end: b, planId: plan.id, transferRate });
      cursor = b;
    }
    if (cursor !== departure || transferCount !== 1) throw invalid(`Tahap rencana #${plan.id} tidak lengkap`);
  }
  events.sort((a, b) => a.start - b.start || a.end - b.end);
  const timeline = [];
  let cursor = config.start;
  for (const event of events) {
    if (event.start < cursor) throw invalid('Perjalanan atau rencana kapal bertumpuk');
    if (event.start > cursor) timeline.push({ kind: 'WAIT', start: cursor, end: event.start, planId: null, transferRate: 0 });
    timeline.push(event);
    cursor = event.end;
  }
  if (cursor < config.end) timeline.push({ kind: 'WAIT', start: cursor, end: config.end, planId: null, transferRate: 0 });
  let mass = config.initialM3 * config.density;
  const totals = { transferInM3: 0, transferOutM3: 0, naturalBogTon: 0, forcedLngTon: 0, gasUsedTon: 0, surplusBogTon: 0, mdoTon: 0, fuelCostUsd: 0 };
  const intervals = timeline.map((event) => {
    const h = (event.end - event.start) / HOUR_MS, rate = config.rates[event.kind], opening = mass;
    if (!rate) throw invalid(`Tarif gas dan MDO untuk fase ${event.kind} wajib diisi`);
    const result = advance(mass, event.transferRate, rate.gas, config.k, h);
    const tol = 1e-9 * Math.max(1, maxMass);
    if (result.closing < -tol || result.closing > maxMass + tol) throw invalid(`Muatan kapal di luar kapasitas pada ${event.kind}${event.planId ? ` rencana #${event.planId}` : ''}`);
    mass = Math.max(0, Math.min(maxMass, result.closing));
    const volume = event.transferRate * h / config.density;
    const mdo = rate.mdo * h, fuelCost = result.gasUsed * config.gasPrice + mdo * config.mdoPrice;
    if (![volume, mdo, fuelCost, result.gasUsed].every(Number.isFinite)) throw invalid('Neraca BBM menghasilkan angka tidak valid');
    totals.transferInM3 += Math.max(0, volume); totals.transferOutM3 += Math.max(0, -volume);
    totals.naturalBogTon += result.natural; totals.forcedLngTon += result.forced; totals.gasUsedTon += result.gasUsed;
    totals.surplusBogTon += result.surplus; totals.mdoTon += mdo; totals.fuelCostUsd += fuelCost;
    return { kind: event.kind, planId: event.planId, startAt: new Date(event.start).toISOString(), endAt: new Date(event.end).toISOString(), hours: h,
      openingM3: opening / config.density, closingM3: mass / config.density, transferM3: volume,
      naturalBogTon: result.natural, forcedLngTon: result.forced, gasUsedTon: result.gasUsed, surplusBogTon: result.surplus, mdoTon: mdo, fuelCostUsd: fuelCost };
  });
  if (!Object.values(totals).every(Number.isFinite)) throw invalid('Total neraca BBM tidak valid');
  return {
    status: 'UNKNOWN', vessel: { name: vessel.name, capacityM3: vessel.capacityM3 }, startAt: new Date(config.start).toISOString(), endAt: new Date(config.end).toISOString(),
    initialM3: config.initialM3, closingM3: mass / config.density, densityTonM3: config.density, borPerDay: config.bor, dataSource: config.dataSource,
    gasUsdPerTon: config.gasPrice, mdoUsdPerTon: config.mdoPrice, ...totals, intervals,
  };
}

async function simulateVesselFuelLedger(input, userId, db = prisma) {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw invalid('Identitas pengguna tidak valid');
  const config = validateInput(input);
  const [vessel, plans] = await Promise.all([
    db.vessel.findUnique({ where: { name: config.vesselName }, select: { id: true, name: true, capacityM3: true } }),
    db.portCallPlan.findMany({ where: { userId, id: { in: config.planIds } }, include: { stages: { orderBy: { sequence: 'asc' } } } }),
  ]);
  if (plans.length !== config.planIds.length) throw invalid('Rencana tidak ditemukan untuk pengguna');
  return calculateLedger(config, plans, vessel);
}

module.exports = { simulateVesselFuelLedger, calculateLedger, validateInput, advance, KINDS };
