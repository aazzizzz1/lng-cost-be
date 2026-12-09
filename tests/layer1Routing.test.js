'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../engine/supplychainEngine');
const { solveAlnsRoutes } = require('../engine/alnsRoutingService');

test.after(() => setTimeout(() => process.exit(), 50).unref());

test('Milk-Run route search enumerates every permutation when ALNS is off', async () => {
  const locations = ['A', 'B', 'C', 'D'];
  const routes = await engine.solveExactOptimalRoutesForVessel({ terminal: 'T', selectedLocations: locations, isP2P: false, vessel: { name: 'V' }, params: {} });
  assert.equal(routes.length, 24);
  assert.equal(new Set(routes.map((r) => r.join('|'))).size, 24);
  assert.match(routes.telemetry.algorithm, /permutation/);
  const five = await engine.solveExactOptimalRoutesForVessel({ terminal: 'T', selectedLocations: [...locations, 'E'], isP2P: false, vessel: { name: 'V' }, params: { fullEvalRoutes: 120 } });
  assert.equal(five.length, 120, 'no Held-Karp shortcut: all 5! orders are evaluated when the full-evaluation limit allows it');
});

test('Milk-Run with 5+ locations enumerates all m! orders but fully evaluates only the shortest-sailing ones', async () => {
  const names = ['A', 'B', 'C', 'D', 'E'];
  const pos = { T: 0, A: 10, B: 20, C: 30, D: 40, E: 50 };
  const distanceMap = new Map();
  const legHoursCache = new Map();
  for (const a of Object.keys(pos)) for (const b of Object.keys(pos)) {
    if (a === b) continue;
    distanceMap.set(`${a} - ${b}`, Math.abs(pos[a] - pos[b]));
    legHoursCache.set(`V|${a}|${b}`, Math.abs(pos[a] - pos[b]) / 10);
  }
  const routes = await engine.solveExactOptimalRoutesForVessel({
    terminal: 'T', selectedLocations: names, isP2P: false, vessel: { name: 'V', speedKnot: 10, draft: 5 },
    vesselLegMemory: new Map(), savedSwKeys: new Set(), legHoursCache, distanceMap, params: { fullEvalRoutes: 6 },
  });
  assert.equal(routes.length, 6);
  assert.deepEqual(routes[0], names, 'the monotone outward order has the shortest round trip');
  assert.equal(routes.telemetry.enumeratedRoutes, 120);
  assert.equal(routes.telemetry.evaluatedRoutes, 6);
});

test('Point-to-Point needs a single visiting order (symmetric distance/duration)', async () => {
  const routes = await engine.solveExactOptimalRoutesForVessel({ terminal: 'T', selectedLocations: ['A', 'B', 'C'], isP2P: true, vessel: { name: 'V' }, params: {} });
  assert.deepEqual(routes, [['A', 'B', 'C']]);
});

test('look-ahead stops after 3 feasible vessels plus the 8 next top vessels', () => {
  const stop = engine.shouldStopLookAhead;
  assert.equal(engine.LOOKAHEAD_TARGET_FEASIBLE, 3);
  assert.equal(engine.LOOKAHEAD_MAX_INDEX_GAP, 8);
  assert.equal(stop(-1, 5, 0), false, 'never stops before a feasible vessel is found');
  // 3rd feasible vessel found at index 2 -> keep scanning through index 10, stop at 11
  assert.equal(stop(0, 3, 2, 3, 8, 2), false);
  assert.equal(stop(0, 10, 3, 3, 8, 2), false);
  assert.equal(stop(0, 11, 3, 3, 8, 2), true);
  // fewer than 3 feasible: hard safety cap at first + 3 + 8
  assert.equal(stop(4, 15, 1, 3, 8, -1), false);
  assert.equal(stop(4, 16, 1, 3, 8, -1), true);
});

test('ALNS (destroy & repair) reaches the brute-force optimum on a small asymmetric milk-run', () => {
  const m = 6;
  const locs = Array.from({ length: m }, (_, i) => `L${i}`);
  const pts = [[0, 0], [10, 0], [14, 6], [3, 9], [-6, 12], [-9, 3], [5, -8]];
  const hours = (a, b) => Math.hypot(pts[a][0] - pts[b][0], pts[a][1] - pts[b][1]) * (a > b ? 1.07 : 1);
  const H = pts.map((_, a) => Float64Array.from(pts.map((__, b) => (a === b ? Infinity : hours(a, b)))));
  const D = H;
  const tour = (order) => order.reduce((s, idx, k) => s + H[k === 0 ? 0 : order[k - 1] + 1][idx + 1], 0) + H[order[order.length - 1] + 1][0];
  let best = Infinity;
  for (const p of engine.permutations(Array.from({ length: m }, (_, i) => i))) best = Math.min(best, tour(p));
  const { routes, telemetry } = solveAlnsRoutes({ selectedLocations: locs, H, D, demandBBTUD: {}, vesselName: 'V', maxCandidates: 5 });
  const idxOf = (r) => r.map((l) => Number(l.slice(1)));
  assert.ok(Math.abs(tour(idxOf(routes[0])) - best) < 1e-6);
  assert.ok(routes.length >= 2 && routes.length <= 5);
  assert.match(telemetry.algorithm, /ALNS/);
});
