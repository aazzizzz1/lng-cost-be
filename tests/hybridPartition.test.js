'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { solvePartition, solveTopology, bits } = require('../services/layered/optimizer');

test('partition may combine a milk run and point-to-point without duplicating destinations', () => {
  const options = new Map([
    [1, { cost: 5, mode: 'point-to-point' }],
    [2, { cost: 5, mode: 'point-to-point' }],
    [4, { cost: 3, mode: 'point-to-point' }],
    [3, { cost: 4, mode: 'milk-run' }],
    [5, { cost: 12, mode: 'hub-and-spoke' }],
    [6, { cost: 12, mode: 'milk-run' }],
    [7, { cost: 15, mode: 'hub-and-spoke' }],
  ]);
  const result = solvePartition(3, (mask) => options.get(mask) || null);
  assert.equal(result.cost, 7);
  assert.deepEqual(result.parts.map((part) => part.info.mode).sort(), ['milk-run', 'point-to-point']);
  assert.deepEqual(result.parts.flatMap((part) => bits(part.mask, 3)).sort(), [0, 1, 2]);
});

test('fixed modes cannot silently choose a mixed hybrid partition', () => {
  const subset = (mask, mode) => {
    if (mode === 'hybrid') return mask === 3 ? { cost: 1, mode: 'milk-run' } : { cost: mask === 7 ? 20 : 4, mode: 'point-to-point' };
    if (mode === 'milk-run') return { cost: mask === 7 ? 20 : 4, mode: mask === 7 ? 'milk-run' : 'point-to-point' };
    if (mode === 'hub-spoke') return mask === 7 ? { cost: 15, mode: 'hub-and-spoke' } : null;
    throw new Error('unexpected mode');
  };
  const point = solveTopology(3, 'point-to-point', subset);
  assert.equal(point.cost, 12);
  assert.deepEqual(point.parts.map((p) => p.mask), [1, 2, 4]);
  assert.equal(solveTopology(3, 'milk-run', subset).parts[0].info.mode, 'milk-run');
  assert.equal(solveTopology(3, 'hub-spoke', subset).parts[0].info.mode, 'hub-and-spoke');
  const hybrid = solveTopology(3, 'hybrid', subset);
  assert.deepEqual(hybrid.parts.map((p) => p.info.mode).sort(), ['milk-run', 'point-to-point']);
  assert.throws(() => solveTopology(3, 'other', subset), /Topologi tidak valid/);
});

test('fixed topology reports infeasible rather than falling back to another method', () => {
  const subset = (mask, mode) => mode === 'milk-run' && mask === 1 ? { cost: 1 } : null;
  assert.equal(solveTopology(2, 'point-to-point', subset).cost, Infinity);
  assert.equal(solveTopology(2, 'milk-run', subset).cost, Infinity);
  assert.equal(solveTopology(2, 'hub-spoke', subset).cost, Infinity);
});
