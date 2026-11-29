'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../services/layered/gridRouter');
const { Router } = require('../services/layered/routing');
const { weatherRiskForSegments } = require('../services/layered/layer2');

test('simplification retains turns instead of cutting through blocked cells', () => {
  const grid = { width: 5, height: 5, dxNm: 1, dyNm: 1, latStart: 0, latStep: 1, lonStart: 100, lonStep: 1 };
  const path = [0, 1, 6, 11, 12, 13];
  assert.deepEqual(G.simplifyPath(grid, path, 100), [0, 1, 11, 13].map((id) => G.cellToLatLon(grid, id)));
  const straight = G.simplifyPath(grid, [0, 1, 2, 3, 4], 2);
  assert.deepEqual(straight, [0, 2, 4].map((id) => G.cellToLatLon(grid, id)));
  assert.deepEqual(G.simplifyPath(grid, [], 2), []);
});

test('depth screening excludes unscreened snapped connectors and reverses metadata with the route', async () => {
  const data = new Float32Array(25).fill(-20);
  data[0] = 1;
  data[12] = -3;
  const raster = { id: 'routing-test-connectors', width: 5, height: 5, latStart: 0, latStep: 1, lonStart: 100, lonStep: 1, data };
  let calls = 0;
  const pool = { run: async (grid, start, end) => { calls++; return G.bidirectionalAStar(grid, start, end); } };
  const router = new Router({ raster, pool, ukc: 2 });
  const a = { latitude: 0.1, longitude: 100.1 }, b = { latitude: 4.5, longitude: 104.5 };
  const forward = await router.route(a, b, 4.1);
  assert.equal(forward.ok, true);
  assert.equal(forward.startConnector.withinNavigableGridCell, false);
  assert.ok(forward.startConnector.distanceNm > 0);
  assert.equal(forward.endConnector.withinNavigableGridCell, true);
  assert.deepEqual(forward.depthScreening, { minimumDepthM: 20, draftBucketM: 4.5, marginM: 13.5, minimumClearanceM: 2 });
  const reverse = await router.route(b, a, 4.1);
  assert.deepEqual(reverse.waypoints, [...forward.waypoints].reverse());
  assert.deepEqual(reverse.startConnector, forward.endConnector);
  assert.deepEqual(reverse.endConnector, forward.startConnector);
  assert.deepEqual(reverse.depthScreening, forward.depthScreening);
  assert.equal(calls, 1);
  assert.equal((await router.route({ latitude: -0.1, longitude: 100.1 }, b, 4.1)).reason, 'endpoint outside raster');
});

test('rejects invalid worker paths rather than reporting a depth result', async () => {
  const raster = { id: 'routing-test-invalid-path', width: 2, height: 2, latStart: 0, latStep: 1, lonStart: 100, lonStep: 1, data: new Float32Array(4).fill(-20) };
  const router = new Router({ raster, pool: { run: async () => ({ cost: 1, path: [0] }) } });
  await assert.rejects(router.route({ latitude: 0.5, longitude: 100.5 }, { latitude: 1.5, longitude: 101.5 }, 4), /Invalid raster path/);
  const jumped = new Router({ raster: { ...raster, id: 'routing-test-jump', width: 3, data: new Float32Array(6).fill(-20) },
    pool: { run: async () => ({ cost: 1, path: [0, 5] }) } });
  await assert.rejects(jumped.route({ latitude: 0.5, longitude: 100.5 }, { latitude: 1.5, longitude: 102.5 }, 4), /Invalid raster step/);
});

test('missing route or weather does not produce a low-risk result', () => {
  const runs = Array.from({ length: 8 }, () => ({ maxHs: 1, maxWind: 10, exceedNm: 0, weatherMissing: false, worst: null }));
  assert.equal(weatherRiskForSegments([{ runs }]).level, 'LOW');
  for (const segments of [[{ fallback: true }], [{ runs: runs.map((r, i) => ({ ...r, weatherMissing: i === 1 })) }], [{ runs: runs.slice(0, 7) }], [{ runs }, { fallback: true }]]) {
    const risk = weatherRiskForSegments(segments);
    assert.equal(risk.level, 'UNKNOWN');
    assert.equal(risk.exceedProbability, null);
    assert.equal(risk.maxHsM, null);
  }
});
