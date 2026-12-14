'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { permutations, heldKarpOrders, solveAlnsRoutes } = require('../engine/routing');

const stops = ['A', 'B', 'C', 'D', 'E'];
// H[0] = terminal, H[1..m] = stops; jam asimetris laden vs ballast. Rute optimal terminal -> A -> B -> C -> D -> E.
const buildMatrices = () => {
  const n = stops.length + 1;
  const H = Array.from({ length: n }, () => new Float64Array(n).fill(50));
  const D = Array.from({ length: n }, () => new Float64Array(n).fill(500));
  for (let i = 0; i < n - 1; i++) { H[i][i + 1] = 5; D[i][i + 1] = 50; }
  for (let i = 0; i < n; i++) { H[i][i] = Infinity; D[i][i] = Infinity; }
  return { H, D };
};

test('permutations enumerates m! orders', () => {
  assert.equal(permutations(['A', 'B', 'C', 'D']).length, 24);
});

test('Held-Karp returns the globally shortest order first', () => {
  const { H } = buildMatrices();
  const { routes, bestHours } = heldKarpOrders(stops, H);
  assert.deepEqual(routes[0], stops);
  assert.equal(bestHours, 5 * 5 + 50);
});

test('ALNS returns a feasible order containing every stop', () => {
  const { H, D } = buildMatrices();
  const { routes } = solveAlnsRoutes({ selectedLocations: stops, H, D, maxCandidates: 3 });
  assert.ok(routes.length >= 1);
  for (const r of routes) assert.deepEqual([...r].sort(), [...stops].sort());
});
