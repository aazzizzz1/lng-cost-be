'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../services/layered/siteData');
const { sail, simulateLegSegments, weatherRiskForSegments, buildPlayback } = require('../services/layered/layer2');

const vessel = { name: 'Weather timing test', speedKnot: 10, draft: 4, lpp: 80, breadth: 16, depth: 8 };
const forecast = (waves) => ({ T: waves.length, wave: Float32Array.from(waves), wind: new Float32Array(waves.length), zones: [{ lat: 0, lon: 100 }] });

test('fractional elapsed time carries into the next weather frame within a segment', () => {
  const fc = forecast([0, 3, 3]);
  const points = [{ lat: 0, lon: 100, d: 10, zi: 0 }, { lat: 0, lon: 100, d: 1, zi: 0 }];
  const capture = [];
  sail(points, vessel, 4, fc, 0, capture, 2.5);
  assert.equal(capture[0].hs, 0);
  assert.equal(capture[1].hs, 3);
});

test('later segments use previous sailing and port time for each scenario', () => {
  const fc = forecast([0, 0, ...new Array(14).fill(3)]);
  const a = { id: 1, latitude: 0, longitude: 100 }, b = { id: 2, latitude: 0, longitude: 100.01 };
  const segs = [
    { a: 1, b: 2, loaded: true, route: { ok: true, waypoints: [[0, 100], [0, 100.01]] } },
    { a: 2, b: 1, loaded: false, route: { ok: true, waypoints: [[0, 100.01], [0, 100]] } },
  ];
  const args = { segs, vessel, fc, nodes: new Map([[1, a], [2, b]]), circuity: 1, ballastDraftFactor: 0.5 };
  const noWait = simulateLegSegments({ ...args, portDaysByStop: new Map([[2, 0]]) });
  const wait = simulateLegSegments({ ...args, portDaysByStop: new Map([[2, 0.25]]) });
  assert.equal(noWait.results[1].runs[0].maxHs, 0);
  assert.equal(wait.results[1].runs[0].maxHs, 3);
  assert.ok(Math.abs(wait.completionHoursByStop.get(2)[0] - noWait.completionHoursByStop.get(2)[0] - 6) < 1e-10);
  assert.equal(weatherRiskForSegments(wait.results).level, 'UNKNOWN');
});

test('forecast is not wrapped and missing conditions are not shown as calm weather', () => {
  const capture = [];
  const run = sail([{ lat: 0, lon: 100, d: 10, zi: 0 }], vessel, 4, forecast([3, 3]), 1, capture, 3);
  assert.equal(run.weatherMissing, true);
  assert.equal(capture[0].weatherMissing, true);
  assert.equal(capture[0].hs, null);
  assert.equal(capture[0].windKt, null);
  assert.equal(capture[0].lossPct, null);
  assert.equal(capture[0].speedKt, vessel.speedKnot);
});

test('fallback advances time, and multi-drop completion times are per terminal', () => {
  const fc = forecast(new Array(24).fill(0));
  const nodes = new Map([
    [1, { id: 1, latitude: 0, longitude: 100 }],
    [2, { id: 2, latitude: 0, longitude: 100.1 }],
    [3, { id: 3, latitude: 0, longitude: 100.2 }],
  ]);
  const segs = [
    { a: 1, b: 2, loaded: true, route: { ok: false } },
    { a: 2, b: 3, loaded: true, route: { ok: true, waypoints: [[0, 100.1], [0, 100.2]] } },
    { a: 3, b: 1, loaded: false, route: { ok: true, waypoints: [[0, 100.2], [0, 100]] } },
  ];
  const result = simulateLegSegments({ segs, vessel, fc, nodes, circuity: 1.25, ballastDraftFactor: 0.5, portDaysByStop: new Map([[2, 0.25], [3, 0.5]]) });
  assert.ok(result.results[0].hours[0] > 0);
  assert.ok(result.completionHoursByStop.get(3)[0] > result.completionHoursByStop.get(2)[0] + 12);
  assert.equal(weatherRiskForSegments(result.results).level, 'UNKNOWN');
});

test('playback uses the same nominal fallback distance and port time as the model', async () => {
  const config = { OPERATIONS: { ballastDraftFactor: 0.5 }, ASSUMPTIONS: { circuity: 1.25, finance: {} } };
  const source = { id: 1, latitude: 0, longitude: 100 };
  const stop = { id: 2, latitude: 0, longitude: 100.1 };
  const fc = forecast(new Array(24).fill(3));
  const routes = new Map([
    [`${vessel.name}|0|0|0`, { ok: false }],
    [`${vessel.name}|0|0|1`, { ok: true, waypoints: [[0, 100.1], [0, 100]] }],
  ]);
  const cand = { primaryVessel: vessel.name, clusters: [{ tom: [{ stopId: 2, vessel: vessel.name, waitDaysPerCall: 0.25 }], legs: [{ vessel: vessel.name, from: 1, to: [2] }] }] };
  const args = { cand, routes, ctx: { source, stops: [stop], vessels: [vessel], fc, params: { portDaysPerCall: 0.25 } } };
  const track = (await S.withConfig(config, 1, () => buildPlayback(args))).tracks[0];
  const segs = [
    { a: 1, b: 2, loaded: true, route: { ok: false } },
    { a: 2, b: 1, loaded: false, route: routes.get(`${vessel.name}|0|0|1`) },
  ];
  const simulation = simulateLegSegments({ segs, vessel, fc, nodes: new Map([[1, source], [2, stop]]), circuity: 1.25, ballastDraftFactor: 0.5, portDaysByStop: new Map([[2, 0.5]]) });
  const scenarioHours = simulation.results.reduce((sum, segment) => sum + (segment.hours[4] ?? segment.hours[0]), 12);
  assert.ok(Math.abs(track.totalHours - scenarioHours) <= 0.051);
  assert.equal(track.routeFallback, true);
  assert.equal(track.weatherIncomplete, true);
  assert.equal(track.points[0].hs, null);
  assert.equal(track.points[0].speedKt, vessel.speedKnot);
});
