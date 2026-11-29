'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { reconcileReceivingCost } = require('../services/layered/costReconciliation');

test('replace the complete receiver cost while retaining loading terminal and shipping', () => {
  const result = reconcileReceivingCost({
    totalCapex: 1000, totalOpex: 200, receivingCapex: 600, receivingOpex: 90,
    years: 10, newReceivingAnnual: 80,
  });
  assert.equal(result.engineReceivingAnnual, 150);
  assert.equal(result.engineNetAnnual, 150);
  assert.equal(result.totalAnnual, 230);
});

test('refuse missing, inconsistent or invalid cost components', () => {
  const valid = { totalCapex: 1000, totalOpex: 200, receivingCapex: 600, receivingOpex: 90, years: 10, newReceivingAnnual: 80 };
  for (const change of [{ receivingCapex: undefined }, { receivingOpex: 201 }, { receivingCapex: 1001 }, { years: 0 }, { newReceivingAnnual: NaN }]) {
    assert.throws(() => reconcileReceivingCost({ ...valid, ...change }));
  }
});

test('reinstating the same risk-adjusted receiver cost preserves engine annual cost', () => {
  const inputs = { totalCapex: 1250, totalOpex: 260, receivingCapex: 780, receivingOpex: 115, years: 10 };
  const result = reconcileReceivingCost({ ...inputs, newReceivingAnnual: inputs.receivingCapex / inputs.years + inputs.receivingOpex });
  assert.equal(result.totalAnnual, inputs.totalCapex / inputs.years + inputs.totalOpex);
});
