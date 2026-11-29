'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { calculateRouteUkc } = require('../services/layered/routeUkc');

const row = { fromNm: 0, toNm: 'END', entryAt: '2026-01-01T00:00:00Z', exitAt: '2026-01-01T10:00:00Z',
  bottomType: 'mud', chartDepthM: 12, waterLevelM: 1, actualDraftM: 8, squatM: 0.5, motionM: 0.5,
  otherAllowanceM: 0, uncertaintyM: 0.5, minimumUkcM: 1, bottomAllowanceM: 0.5 };
const input = { points: [[0, 0], [0, 1]], startAt: row.entryAt, endAt: row.exitAt,
  validFrom: row.entryAt, validUntil: row.exitAt, datum: 'CD', datumConfirmed: true, allowancesSeparate: true, coverageConfirmed: true,
  depthSource: 'survey', waterSource: 'tide', vesselSource: 'draft', allowanceSource: 'limits', bottomSource: 'survey', intervals: [row] };

test('full route audit reports input margin and unknown operational status', () => {
  const result = calculateRouteUkc(input);
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.comparison, 'meets_input_threshold');
  assert.equal(result.worstMarginM, 2);
  assert.ok(result.routeLengthNm > 60 && result.routeLengthNm < 61);
});

test('incomplete coverage, expired data and negative margins are explicit', () => {
  assert.throws(() => calculateRouteUkc({ ...input, coverageConfirmed: false }), /cakupan/);
  assert.throws(() => calculateRouteUkc({ ...input, validUntil: '2026-01-01T09:00:00Z' }), /tidak mencakup/);
  assert.throws(() => calculateRouteUkc({ ...input, intervals: [{ ...row, fromNm: 1 }] }), /Cakupan jarak/);
  assert.equal(calculateRouteUkc({ ...input, intervals: [{ ...row, chartDepthM: 9 }] }).comparison, 'below_input_threshold');
});
