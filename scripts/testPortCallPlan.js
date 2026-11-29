'use strict';
const assert = require('node:assert/strict');
const db = require('../config/db');
const { savePortCallPlan, listPortCallPlans } = require('../services/layered/portCallPlan');
const { simulateSavedPortCalls } = require('../services/layered/portCallInventory');

(async () => {
  const [user, location, vessel] = await Promise.all([
    db.user.findFirst({ select: { id: true } }),
    db.location.findFirst({ select: { id: true } }),
    db.vessel.findFirst({ where: { capacityM3: { gte: 2 } }, select: { name: true } }),
  ]);
  if (!user || !location || !vessel) throw new Error('Integrasi memerlukan minimal satu user, lokasi dan kapal di PostgreSQL');
  const rollback = new Error('ROLLBACK_PORT_CALL_TEST');
  let createdId;
  try {
    await db.$transaction(async (tx) => {
      const input = {
        locationId: location.id, vesselName: vessel.name, transferType: 'STS', primaryRole: 'SENDER', counterpartName: 'Test counterpart',
        arrivalAt: '2026-11-13T00:00:00Z', resourcesReadyAt: '2026-11-13T01:00:00Z', counterpartArrivalAt: '2026-11-13T02:00:00Z',
        volumeM3: 1, senderAvailableM3: 2, receiverFreeM3: 2, senderRateM3h: 2, receiverRateM3h: 1, pathRateM3h: 2,
        approachHours: 1, berthingHours: 1, mooringHours: 1, preparationHours: 1, completionHours: 1, unmooringHours: 1, unberthingHours: 1,
        durationSource: 'Test', transferSource: 'Test', readinessSource: 'Test',
      };
      const saved = await savePortCallPlan(input, user.id, { $transaction: (fn) => fn(tx) });
      createdId = saved.id;
      assert.equal(saved.stages.length, 8);
      assert.equal(saved.transferHours, 1);
      assert.equal(saved.status, 'UNKNOWN');
      const rows = await listPortCallPlans(user.id, tx);
      assert.ok(rows.some((r) => r.id === saved.id && r.stages.length === 8));
      const unloading = await savePortCallPlan({ ...input, transferType: 'UNLOADING' }, user.id, { $transaction: (fn) => fn(tx) });
      const simulation = await simulateSavedPortCalls({
        locationId: location.id, planIds: [unloading.id], startAt: '2026-11-13T00:00:00Z', endAt: '2026-11-14T00:00:00Z',
        tankM3: 10, initialM3: 2, demandM3Day: 1, borPerDay: 0,
      }, user.id, tx);
      assert.equal(simulation.incomingM3, 1);
      assert.ok(Math.abs(simulation.closingM3 - 2) < 1e-9);
      await assert.rejects(simulateSavedPortCalls({
        locationId: location.id, planIds: [unloading.id], startAt: '2026-11-13T00:00:00Z', endAt: '2026-11-14T00:00:00Z',
        tankM3: 10, initialM3: 2, demandM3Day: 1, borPerDay: 0,
      }, user.id + 1000000000, tx), /tidak ditemukan/);
      throw rollback;
    });
  } catch (e) {
    if (e !== rollback) throw e;
  }
  assert.ok(createdId);
  assert.equal(await db.portCallPlan.findUnique({ where: { id: createdId } }), null);
  console.log('PASS PostgreSQL port-call plan, ordered phases, user scope, and rollback');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => db.$disconnect());
