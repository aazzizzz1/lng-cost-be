'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateInput, calculateScheduleInventory, simulateSavedPortCalls } = require('../services/layered/portCallInventory');

const input = {
  locationId: 1, planIds: [1], startAt: '2026-01-01T00:00:00Z', endAt: '2026-01-02T00:00:00Z',
  tankM3: 100, initialM3: 20, demandM3Day: 24, borPerDay: 0,
};
const call = {
  id: 1, locationId: 1, transferType: 'UNLOADING', primaryRole: 'SENDER', volumeM3: 40,
  startAt: '2026-01-01T05:00:00Z', departureAt: '2026-01-01T11:00:00Z', vessel: { name: 'Ship' },
  stages: [{ kind: 'UNLOADING', startAt: '2026-01-01T06:00:00Z', endAt: '2026-01-01T10:00:00Z' }],
};
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);

test('scheduled unloading contributes continuously, not at the start of the horizon', () => {
  const result = calculateScheduleInventory(validateInput(input), [call]);
  close(result.intervals[0].closingM3, 14);
  close(result.intervals[1].incomingM3, 40);
  close(result.closingM3, 36);
  close(result.unmetM3, 0);
  assert.equal(result.status, 'UNKNOWN');
  close(result.initialM3 + result.incomingM3 - result.suppliedM3 - result.boilOffM3, result.closingM3);
});

test('demand shortage before transfer and proportional boil-off obey the mass balance', () => {
  const shortage = calculateScheduleInventory(validateInput({ ...input, initialM3: 0 }), [call]);
  close(shortage.unmetM3, 6);
  close(shortage.closingM3, 22);
  assert.equal(shortage.intervals[0].emptyAt, '2026-01-01T00:00:00.000Z');
  const depletion = calculateScheduleInventory(validateInput({ ...input, initialM3: 3 }), [call]);
  close(depletion.unmetM3, 3);
  assert.equal(depletion.intervals[0].emptyAt, '2026-01-01T03:00:00.000Z');
  const withBor = calculateScheduleInventory(validateInput({ ...input, tankM3: 1000, initialM3: 100, demandM3Day: 0, borPerDay: 0.1 }), [call]);
  const k = -Math.log(0.9) / 24;
  const expected = 90 + 10 / k * (1 - Math.exp(-4 * k)) * Math.exp(-14 * k);
  close(withBor.closingM3, expected);
  close(withBor.initialM3 + withBor.incomingM3 - withBor.suppliedM3 - withBor.boilOffM3, withBor.closingM3);
  assert.ok(withBor.boilOffM3 > 0);
});

test('overlapping calls, over-capacity and incomplete or wrong transfers are rejected', () => {
  const config = validateInput(input);
  const overlap = { ...call, id: 2, startAt: '2026-01-01T09:00:00Z', departureAt: '2026-01-01T15:00:00Z', stages: [{ kind: 'UNLOADING', startAt: '2026-01-01T10:00:00Z', endAt: '2026-01-01T14:00:00Z' }] };
  assert.throws(() => calculateScheduleInventory(config, [call, overlap]), /bertumpuk/);
  assert.throws(() => calculateScheduleInventory(validateInput({ ...input, tankM3: 30 }), [call]), /Kapasitas tangki/);
  assert.throws(() => calculateScheduleInventory(config, [{ ...call, transferType: 'STS' }]), /counterpart/);
  assert.throws(() => calculateScheduleInventory(config, [{ ...call, stages: [] }]), /tidak lengkap/);
  assert.throws(() => calculateScheduleInventory(validateInput({ ...input, endAt: '2026-01-01T09:00:00Z' }), [call]), /di luar periode/);
  assert.throws(() => validateInput({ ...input, planIds: [1, 1] }), /berbeda/);
  assert.throws(() => validateInput({ ...input, borPerDay: 1 }), /BOR/);
});

test('loading and both STS directions update the selected asset balance', () => {
  const sts = { ...call, transferType: 'STS', counterpartName: 'FSU A', stages: [{ ...call.stages[0], kind: 'STS' }] };
  const config = validateInput({ ...input, counterpartName: 'FSU A', initialM3: 80, tankM3: 200 });
  const inbound = calculateScheduleInventory(config, [sts]);
  close(inbound.incomingM3, 40);
  close(inbound.outgoingM3, 0);
  close(inbound.closingM3, 96);
  const outbound = calculateScheduleInventory(config, [{ ...sts, primaryRole: 'RECEIVER' }]);
  close(outbound.outgoingM3, 40);
  close(outbound.incomingM3, 0);
  close(outbound.closingM3, 16);
  close(outbound.initialM3 + outbound.incomingM3 - outbound.outgoingM3 - outbound.suppliedM3 - outbound.boilOffM3, outbound.closingM3);
  const loading = { ...call, transferType: 'LOADING', primaryRole: 'RECEIVER', stages: [{ ...call.stages[0], kind: 'LOADING' }] };
  close(calculateScheduleInventory(config, [loading]).closingM3, 16);
});

test('STS requires the explicitly named counterpart and outgoing transfers cannot overdraw inventory', () => {
  const sts = { ...call, transferType: 'STS', primaryRole: 'RECEIVER', counterpartName: 'FSU A', stages: [{ ...call.stages[0], kind: 'STS' }] };
  assert.throws(() => calculateScheduleInventory(validateInput(input), [sts]), /counterpart/);
  assert.throws(() => calculateScheduleInventory(validateInput({ ...input, counterpartName: 'FSU B' }), [sts]), /counterpart/);
  assert.throws(() => calculateScheduleInventory(validateInput({ ...input, counterpartName: 'FSU A' }), [sts]), /Stok tidak cukup/);
  assert.throws(() => validateInput({ ...input, counterpartName: 123 }), /counterpart/);
});

test('sequential unloading and outgoing STS preserve balance with boil-off', () => {
  const sts = {
    ...call, id: 2, transferType: 'STS', primaryRole: 'RECEIVER', counterpartName: 'FSU A', volumeM3: 30,
    startAt: '2026-01-01T14:00:00Z', departureAt: '2026-01-01T20:00:00Z',
    stages: [{ kind: 'STS', startAt: '2026-01-01T15:00:00Z', endAt: '2026-01-01T19:00:00Z' }],
  };
  const result = calculateScheduleInventory(validateInput({ ...input, planIds: [1, 2], initialM3: 50, tankM3: 200, counterpartName: 'FSU A', borPerDay: 0.01 }), [call, sts]);
  close(result.incomingM3, 40);
  close(result.outgoingM3, 30);
  close(result.suppliedM3, 24);
  close(result.initialM3 + result.incomingM3 - result.outgoingM3 - result.suppliedM3 - result.boilOffM3, result.closingM3);
  assert.ok(result.boilOffM3 > 0);
  assert.deepEqual(result.calls.map((item) => item.direction), ['IN', 'OUT']);
});

test('database lookup requires every selected plan to belong to the user and location', async () => {
  let where;
  const db = { portCallPlan: { findMany: async (args) => { where = args.where; return [call]; } } };
  await simulateSavedPortCalls(input, 7, db);
  assert.deepEqual(where, { userId: 7, locationId: 1, id: { in: [1] } });
  db.portCallPlan.findMany = async () => [];
  await assert.rejects(simulateSavedPortCalls(input, 7, db), /tidak ditemukan/);
});
