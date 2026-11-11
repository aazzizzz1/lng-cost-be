'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assertGridCompatible } = require('./weatherGridIdentity');

const grid = { cells: 2, lat: [-6, -5.8], lon: [110, 110.2] };
const cells = [
  { idx: 0, latitude: -6, longitude: 110 },
  { idx: 1, latitude: -5.8, longitude: 110.2 },
];

test('allows an empty database or an identical grid', () => {
  assert.doesNotThrow(() => assertGridCompatible(grid, [], 0));
  assert.doesNotThrow(() => assertGridCompatible(grid, cells, 100));
});

test('rejects reordered or expanded grids, even with no existing frames', () => {
  assert.throws(() => assertGridCompatible(grid, [cells[1], cells[0]], 100), /coordinates differ/);
  assert.throws(() => assertGridCompatible(grid, cells.slice(0, 1), 0), /coordinates differ/);
});

test('rejects missing coordinates and invalid grid metadata', () => {
  assert.throws(() => assertGridCompatible(grid, [], 1), /frames exist/);
  assert.throws(() => assertGridCompatible({ ...grid, lat: [NaN, -5.8] }, [], 0), /Invalid grid/);
});
