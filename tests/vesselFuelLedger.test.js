'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { advance, calculateLedger, validateInput } = require('../services/layered/vesselFuelLedger');

const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
const input = {
  planIds: [1], vesselName: 'Ship', startAt: '2026-01-01T00:00:00Z', endAt: '2026-01-02T00:00:00Z',
  initialM3: 100, densityTonM3: 0.5, borPerDay: 0, gasUsdPerTon: 500, mdoUsdPerTon: 700,
  dataSource: 'verified input', rates: { WAIT: { gasTonDay: 2.4, mdoTonDay: 0.24 }, UNLOADING: { gasTonDay: 2.4, mdoTonDay: 0.24 } }, voyages: [],
};
const stages = ['APPROACH', 'BERTHING', 'MOORING', 'PREPARATION', 'UNLOADING', 'COMPLETION', 'UNMOORING', 'UNBERTHING']
  .map((kind, i) => ({ kind, sequence: i + 1, startAt: i <= 4 ? '2026-01-01T06:00:00Z' : '2026-01-01T10:00:00Z', endAt: i < 4 ? '2026-01-01T06:00:00Z' : '2026-01-01T10:00:00Z' }));
const plan = { id: 1, vesselId: 1, transferType: 'UNLOADING', primaryRole: 'SENDER', volumeM3: 40,
  arrivalAt: '2026-01-01T06:00:00Z', startAt: '2026-01-01T06:00:00Z', departureAt: '2026-01-01T10:00:00Z', stages };

test('scheduled transfer, forced LNG and pilot MDO conserve cargo', () => {
  const result = calculateLedger(validateInput(input), [plan], { id: 1, name: 'Ship', capacityM3: 120 });
  close(result.transferOutM3, 40);
  close(result.forcedLngTon, 2.4);
  close(result.mdoTon, 0.24);
  close(result.closingM3, 55.2);
  close(result.fuelCostUsd, 2.4 * 500 + 0.24 * 700);
});

test('natural BOG and forced LNG switch regimes within one interval', () => {
  const k = 0.01;
  const result = advance(100, 0, 0.8, k, 24);
  close(result.closing + result.natural + result.forced, 100);
  close(result.natural + result.forced - result.surplus, result.gasUsed);
  assert.ok(result.surplus > 0 && result.forced > 0);
});

test('missing rates, overdraft and overlapping voyages are rejected', () => {
  const vessel = { id: 1, name: 'Ship', capacityM3: 120 };
  assert.throws(() => calculateLedger(validateInput({ ...input, rates: {} }), [plan], vessel), /Tarif gas dan MDO/);
  assert.throws(() => calculateLedger(validateInput({ ...input, initialM3: 20 }), [plan], vessel), /Muatan kapal/);
  const voyage = { kind: 'VOYAGE_LADEN', startAt: '2026-01-01T07:00:00Z', endAt: '2026-01-01T09:00:00Z' };
  assert.throws(() => calculateLedger(validateInput({ ...input, voyages: [voyage] }), [plan], vessel), /bertumpuk/);
});
