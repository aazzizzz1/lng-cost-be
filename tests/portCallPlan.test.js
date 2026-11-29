'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePortCall, savePortCallPlan, listPortCallPlans } = require('../services/layered/portCallPlan');

const valid = {
  locationId: 1, vesselName: 'LNGC', transferType: 'STS', primaryRole: 'SENDER', counterpartName: 'FSU',
  arrivalAt: '2026-11-13T00:00:00Z', resourcesReadyAt: '2026-11-13T02:00:00Z', counterpartArrivalAt: '2026-11-13T03:00:00Z',
  volumeM3: 9000, senderAvailableM3: 10000, receiverFreeM3: 9000,
  senderRateM3h: 1000, receiverRateM3h: 700, pathRateM3h: 500,
  approachHours: 1, berthingHours: 1, mooringHours: 0.5, preparationHours: 1,
  completionHours: 1, unmooringHours: 0.5, unberthingHours: 1,
  durationSource: 'Port study', transferSource: 'Transfer study', readinessSource: 'Scheduling study',
};

test('STS synchronizes both arrivals and calculates sequential events and limiting rate', () => {
  const result = calculatePortCall(valid);
  assert.equal(result.startAt.toISOString(), '2026-11-13T03:00:00.000Z');
  assert.equal(result.departureAt.toISOString(), '2026-11-14T03:00:00.000Z');
  assert.equal(result.primaryWaitHours, 3);
  assert.equal(result.counterpartWaitHours, 0);
  assert.equal(result.effectiveRateM3h, 500);
  assert.equal(result.transferHours, 18);
  assert.equal(result.status, 'UNKNOWN');
  assert.deepEqual(result.stages.map((s) => s.kind), ['APPROACH', 'BERTHING', 'MOORING', 'PREPARATION', 'STS', 'COMPLETION', 'UNMOORING', 'UNBERTHING']);
  for (let i = 1; i < result.stages.length; i++) assert.equal(result.stages[i].startAt.getTime(), result.stages[i - 1].endAt.getTime());
});

test('loading and unloading determine the primary vessel role', () => {
  assert.equal(calculatePortCall({ ...valid, transferType: 'LOADING' }).primaryRole, 'RECEIVER');
  assert.equal(calculatePortCall({ ...valid, transferType: 'UNLOADING' }).primaryRole, 'SENDER');
  assert.equal(calculatePortCall({ ...valid, transferType: 'LOADING' }).counterpartWaitHours, null);
});

test('missing data, infeasible volume and invalid rates are rejected', () => {
  for (const change of [
    { volumeM3: 10001 }, { receiverFreeM3: 8999 }, { senderRateM3h: 0 }, { pathRateM3h: '' },
    { berthingHours: -1 }, { arrivalAt: '2026-11-13T00:00:00' }, { counterpartName: '' },
    { durationSource: '' }, { primaryRole: 'OTHER' },
  ]) assert.throws(() => calculatePortCall({ ...valid, ...change }));
});

test('persistence checks vessel capacity and scopes plans to current user', async () => {
  let created, where;
  const tx = {
    location: { findUnique: async () => ({ id: 1 }) },
    vessel: { findUnique: async () => ({ id: 2, capacityM3: 10000 }) },
    portCallPlan: { create: async ({ data }) => { created = data; return data; } },
  };
  const db = { $transaction: async (cb) => cb(tx), portCallPlan: { findMany: async (args) => { where = args.where; return []; } } };
  await savePortCallPlan(valid, 7, db);
  assert.equal(created.userId, 7);
  assert.equal(created.vesselId, 2);
  assert.equal(created.stages.create.length, 8);
  await listPortCallPlans(7, db);
  assert.deepEqual(where, { userId: 7 });
  tx.vessel.findUnique = async () => ({ id: 2, capacityM3: 8000 });
  await assert.rejects(savePortCallPlan(valid, 7, db), /melebihi kapasitas kapal/);
  await assert.rejects(savePortCallPlan({ ...valid, counterpartName: 'lngc' }, 7, db), /harus berbeda/);
});
