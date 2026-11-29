'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const routingPath = require.resolve('../services/layered/routing');
const routes = [];
require.cache[routingPath] = {
  id: routingPath, filename: routingPath, loaded: true,
  exports: {
    bboxOf: () => ({}),
    loadCoarseRaster: async () => ({ width: 1, height: 1, lonStep: 1 }),
    Router: class {
      async route(a, b) {
        routes.push([a.id, b.id]);
        return { ok: true, waypoints: [[a.latitude, a.longitude], [b.latitude, b.longitude]],
          startConnector: { withinNavigableGridCell: true }, endConnector: { withinNavigableGridCell: true } };
      }
    },
  },
};
const S = require('../services/layered/siteData');
const { runLayer2 } = require('../services/layered/layer2');
const { matrixCandidateForLayer2 } = require('../services/layered/legacyHybridMatrix');

test('Layer 2 evaluates the selected hybrid legs and adds matrix origin and hub costs once', async () => {
  const source = { id: 1, name: 'Origin', latitude: 0, longitude: 100 };
  const stops = [
    { id: 2, name: 'Hub', latitude: 0, longitude: 100.1, demandBbtud: 1 },
    { id: 3, name: 'A', latitude: 0, longitude: 100.2, demandBbtud: 1 },
  ];
  const receiving = stops.map((s) => ({ location: s.name, rc: 'RC-1', storageM3: 100000, annualUsd: 4 }));
  const matrix = { source: 'design', originCapexUsd: 100, originOpexUsdYr: 3, matrix: [{
    sc: 'SC0', level: 'MS1', rc: 'RC-1', feasible: true, totalAnnualUsd: 53, costUsdMmbtu: 1,
    originAnnualUsd: 8, terminalCapexUsd: 20, terminalOpexUsdYr: 4,
    clusters: [{ stops: ['Hub', 'A'], hub: 'Hub', mainVessel: 'Mother', feederVessel: 'Feeder',
      mainRouteNodes: ['Origin', 'Hub', 'Origin'], feederRouteNodes: ['Hub', 'A', 'Hub'],
      engineNetAnnualUsd: 30, engineNetCapexUsd: 20, engineNetOpexUsdYr: 29, hubTransferAnnualUsd: 7, receiving }],
  }] };
  const candidate = matrixCandidateForLayer2(matrix, { sc: 'SC0', level: 'MS1', rc: 'RC-1' }, { terminal: source, stops });
  const vessel = (name) => ({ name, capacityM3: 50000, speedKnot: 15, draft: 5, rentPerDayUSD: 1000,
    voyageTonPerDay: 10, ballastTonPerDay: 5, berthTonPerDay: 2 });
  const count = 512, start = Date.UTC(2026, 0, 1);
  const fc = { T: count, timestamps: Array.from({ length: count }, (_, i) => start + i * 10800000),
    wave: new Float32Array(count), wind: new Float32Array(count), zones: [{ lat: 0, lon: 100, region: 'test' }] };
  const config = {
    SITE_LEVELS: [{ id: 'MS1', E: 1 }],
    OPERATIONS: { ballastDraftFactor: 0.5, shelterFactors: { 1: 1 }, stockoutPenaltyUsdPerMmbtu: 1 },
    TOM_LIMITS: { N: { ukcFactor: 1, Hs: 5, windKt: 50 }, M: { Hs: 5, windKt: 50, currentKt: 5 }, T: { Hs: 5, windKt: 50 }, stormMeanDays: 1 },
    ASSUMPTIONS: { circuity: 1, lngEnergyMmbtuPerM3: 20, tank: { borPerDay: 0 },
      finance: { daysOperating: 350, rate: 0.1, years: 20 }, fuelUsdPerTon: 100, portCallUsd: 100, portDaysPerCall: 0.1, loadFactor: 0.9 },
  };
  const profiler = { time: async (_, fn) => fn(), set() {} };
  const ctx = { source, stops, vessels: [vessel('Mother'), vessel('Feeder')], fc, profiler,
    layer1: { shortlist: [candidate], topologyMode: 'hybrid', sites: stops.map((s) => ({ stopId: s.id, level: 'MS1', tideM: 0, currentKt: 0 })) } };
  const result = await S.withConfig(config, 1, () => runLayer2(ctx));
  const selected = result.candidates[0], cluster = selected.clusters[0];
  assert.deepEqual(routes, [[1, 2], [2, 1], [2, 3], [3, 2]]);
  assert.deepEqual(cluster.legs.map((leg) => leg.vessel), ['Mother', 'Feeder']);
  assert.ok(Math.abs(cluster.weatherIncrementUsd) < 1e-8);
  assert.equal(cluster.transshipUsd, 7);
  assert.ok(Math.abs(selected.annualUsd - (53 + cluster.stockoutPenaltyUsd)) < 1e-8);
  assert.equal(selected.matrixSelection.originAnnualUsd, 8);
  assert.equal(result.operationalReadiness.status, 'UNKNOWN');

  fc.wave.fill(2);
  fc.wind.fill(10);
  const withWeather = (await S.withConfig(config, 1, () => runLayer2(ctx))).candidates[0];
  const weatherCluster = withWeather.clusters[0];
  assert.ok(weatherCluster.weatherIncrementUsd > 0);
  assert.ok(Math.abs(withWeather.annualUsd - (53 + weatherCluster.weatherIncrementUsd + weatherCluster.stockoutPenaltyUsd)) < 1e-8);
});
