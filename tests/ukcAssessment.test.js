'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateUkc, saveAssessment, listAssessments } = require('../services/layered/ukcAssessment');

const valid = {
  locationId: 1, vesselName: 'Test LNGC', observationTime: '2026-11-12T12:00:00Z',
  datum: 'Chart datum', bottomType: 'mud', datumConfirmed: true, allowancesSeparate: true,
  depthSource: 'Survey', waterSource: 'Gauge', vesselSource: 'Loading condition',
  allowanceSource: 'Port requirement', bottomSource: 'Seabed survey',
  chartDepthM: 12, waterLevelM: -0.5, actualDraftM: 8, squatM: 0.3,
  motionM: 0.4, otherAllowanceM: 0.2, uncertaintyM: 0.1, minimumUkcM: 1, bottomAllowanceM: 0.2,
};

test('UKC arithmetic accounts for negative tide and separately supplied bottom margin', () => {
  const result = calculateUkc(valid);
  assert.ok(Math.abs(result.availableUkcM - 2.5) < 1e-10);
  assert.ok(Math.abs(result.requiredUkcM - 1.2) < 1e-10);
  assert.ok(Math.abs(result.marginM - 1.3) < 1e-10);
  assert.equal(result.result, 'meets_input_threshold');
  assert.equal(calculateUkc({ ...valid, chartDepthM: 10 }).result, 'below_input_threshold');
});

test('missing evidence, invalid values and unconfirmed datum are rejected', () => {
  for (const change of [
    { squatM: '' }, { motionM: -1 }, { waterLevelM: null }, { bottomSource: ' ' },
    { datumConfirmed: false }, { allowancesSeparate: false }, { bottomType: 'unknown' },
    { observationTime: '2026-11-12T12:00:00' },
  ]) assert.throws(() => calculateUkc({ ...valid, ...change }));
});

test('assessments resolve database entities and history is scoped to the current user', async () => {
  let created;
  let historyWhere;
  const tx = {
    location: { findUnique: async () => ({ id: 1 }) },
    vessel: { findUnique: async () => ({ id: 2 }) },
    ukcAssessment: { create: async ({ data }) => { created = data; return data; } },
  };
  const db = {
    $transaction: async (cb) => cb(tx),
    ukcAssessment: { findMany: async ({ where }) => { historyWhere = where; return []; } },
  };
  await saveAssessment(valid, 7, db);
  assert.equal(created.userId, 7);
  assert.equal(created.locationId, 1);
  assert.equal(created.vesselId, 2);
  await listAssessments(7, db);
  assert.deepEqual(historyWhere, { userId: 7 });
  tx.vessel.findUnique = async () => null;
  await assert.rejects(saveAssessment(valid, 7, db), /Kapal tidak ditemukan/);
});
