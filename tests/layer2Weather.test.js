'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const routingPath = require.resolve('../services/layered/routing');
const routeCalls = { nominal: 0, avoiding: 0 };
const ok = (a, b, waypoints) => ({
  ok: true, waypoints, nm: 0, startConnector: { withinNavigableGridCell: true }, endConnector: { withinNavigableGridCell: true },
  depthScreening: null,
});
require.cache[routingPath] = {
  id: routingPath, filename: routingPath, loaded: true,
  exports: {
    bboxOf: () => ({}),
    loadCoarseRaster: async () => ({ width: 1, height: 1, lonStep: 1 }),
    Router: class {
      // nominal route bends away from the straight line (longer); the weather-avoiding route is the direct one
      async route(a, b) {
        routeCalls.nominal++;
        const mid = [(a.latitude + b.latitude) / 2 + 0.6, (a.longitude + b.longitude) / 2];
        return ok(a, b, [[a.latitude, a.longitude], mid, [b.latitude, b.longitude]]);
      }
      async routeAvoiding(a, b) {
        routeCalls.avoiding++;
        return { ...ok(a, b, [[a.latitude, a.longitude], [b.latitude, b.longitude]]), blockedCells: 12 };
      }
    },
  },
};
const S = require('../services/layered/siteData');
const { runLayer2, tomFor } = require('../services/layered/layer2');
const { VESSEL_OPERABILITY_LIMITS, TRANSFER_ENVELOPES } = require('../services/layered/layer2Defaults');
const { matrixCandidateForLayer2 } = require('../services/layered/legacyHybridMatrix');

const vessel = (name, capacityM3) => ({ name, capacityM3, speedKnot: 15, draft: 5, rentPerDayUSD: 1000, voyageTonPerDay: 10, ballastTonPerDay: 5, berthTonPerDay: 2 });
const config = {
  SITE_LEVELS: [{ id: 'MS1', E: 1 }],
  OPERATIONS: { ballastDraftFactor: 0.5, shelterFactors: { 1: 1 }, stockoutPenaltyUsdPerMmbtu: 1 },
  TOM_LIMITS: { N: { ukcFactor: 1, Hs: 5, windKt: 50 }, M: { Hs: 5, windKt: 50, currentKt: 5 }, T: { Hs: 5, windKt: 50 }, stormMeanDays: 1 },
  ASSUMPTIONS: { circuity: 1, lngEnergyMmbtuPerM3: 20, tank: { borPerDay: 0 },
    finance: { daysOperating: 350, rate: 0.1, years: 20 }, fuelUsdPerTon: 100, portCallUsd: 100, portDaysPerCall: 1.2, loadFactor: 0.9 },
  RC_DEFS: [{ id: 'RC-1', receiver: 'LNGC' }, { id: 'RC-3', receiver: 'FSRU' }],
  LAYER2_VESSEL_LIMITS: VESSEL_OPERABILITY_LIMITS,
  LAYER2_TRANSFER_ENVELOPES: TRANSFER_ENVELOPES,
};
const forecast = (waveOf) => {
  const count = 512, start = Date.UTC(2026, 0, 1);
  return { T: count, timestamps: Array.from({ length: count }, (_, i) => start + i * 10800000),
    wave: Float32Array.from({ length: count }, (_, i) => waveOf(i)), wind: new Float32Array(count).fill(12), zones: [{ lat: 0, lon: 100, region: 'test' }] };
};

async function run(fc) {
  const source = { id: 1, name: 'Origin', latitude: 0, longitude: 100 };
  const stops = [{ id: 2, name: 'Hub', latitude: 0, longitude: 100.1, demandBbtud: 1 }, { id: 3, name: 'A', latitude: 0, longitude: 100.2, demandBbtud: 1 }];
  const receiving = stops.map((s) => ({ location: s.name, rc: 'RC-1', storageM3: 100000, annualUsd: 4 }));
  const matrix = { source: 'design', originCapexUsd: 100, originOpexUsdYr: 3, matrix: [{
    sc: 'SC0', level: 'MS1', rc: 'RC-1', feasible: true, totalAnnualUsd: 53, costUsdMmbtu: 1, originAnnualUsd: 8, terminalCapexUsd: 20, terminalOpexUsdYr: 4,
    clusters: [{ stops: ['Hub', 'A'], hub: 'Hub', mainVessel: 'Mother', feederVessel: 'Feeder', mainRouteNodes: ['Origin', 'Hub', 'Origin'], feederRouteNodes: ['Hub', 'A', 'Hub'],
      engineNetAnnualUsd: 30, engineNetCapexUsd: 20, engineNetOpexUsdYr: 29, hubTransferAnnualUsd: 7, receiving }],
  }] };
  const candidate = matrixCandidateForLayer2(matrix, { sc: 'SC0', level: 'MS1', rc: 'RC-1' }, { terminal: source, stops });
  const profiler = { time: async (_, fn) => fn(), set() {} };
  const ctx = { source, stops, vessels: [vessel('Mother', 50000), vessel('Feeder', 50000)], fc, profiler,
    layer1: { shortlist: [candidate], topologyMode: 'hybrid', sites: stops.map((s) => ({ stopId: s.id, level: 'MS1', tideM: 0, currentKt: 0 })) } };
  return (await S.withConfig(config, 1, () => runLayer2(ctx))).candidates[0];
}

test('storm forecast triggers shelter hold, weather re-route, restricted fuel burn and port-call waits by vessel class', async () => {
  const stormy = await run(forecast((i) => (i < 60 ? 4.4 : 0.5)));
  const calm = await run(forecast(() => 0.4));
  const leg = stormy.clusters[0].legs[0];
  assert.equal(leg.vwrm.sizeClass, 'menengah');
  assert.ok(leg.shelterHoldHours > 0, 'ship seeks shelter and holds');
  assert.ok(leg.weatherEvents.some((e) => e.type === 'SHELTER_HOLD' || e.type === 'HEAVE_TO'));
  assert.ok(leg.fuelWeatherFactor >= 1);
  assert.equal(leg.reroute.applied, true);
  assert.equal(leg.reroute.segments[0].decision, 'REROUTE');
  assert.ok(routeCalls.avoiding > 0);
  assert.ok(stormy.outputs.shelterHoldHoursYr > calm.outputs.shelterHoldHoursYr);
  assert.ok(stormy.outputs.berthWaitHoursYr >= calm.outputs.berthWaitHoursYr);
  assert.equal(calm.clusters[0].legs[0].shelterHoldHours, 0);
  assert.equal(calm.clusters[0].legs[0].reroute.considered, false);
  assert.ok(stormy.annualUsd > calm.annualUsd, 'weather cost uplift is reflected in the annual cost');
});

test('TOM uses vessel-size limits and the STS envelope for FSRU/FSU receiving configurations', () => {
  const stop = { id: 9, name: 'Dest', latitude: 0, longitude: 100 };
  const site = { level: 'MS1', tideM: 0, currentKt: 0 };
  const fc = forecast((i) => (i % 8 < 5 ? 0.8 : 1.5));
  const compute = (cap, opts) => S.withConfig(config, 1, () => tomFor(stop, { name: 'V', capacityM3: cap, draft: 5 }, site, fc, 9, { nominalStayHours: 28.8, ...opts }));
  const jettySmall = compute(10000, { receiver: 'LNGC' });
  const jettyBig = compute(170000, { receiver: 'LNGC' });
  const stsSmall = compute(10000, { receiver: 'FSRU' });
  assert.equal(jettySmall.sizeClass, 'kecil');
  assert.equal(jettyBig.sizeClass, 'besar');
  assert.equal(jettySmall.transferMode, 'JETTY_MLA');
  assert.equal(stsSmall.transferMode, 'STS_FSU_FSRU');
  assert.notEqual(jettySmall.limits.N.hsM, jettyBig.limits.N.hsM);
  assert.ok(stsSmall.limits.T.waveFactor > jettySmall.limits.T.waveFactor);
  assert.ok(stsSmall.waitDaysPerCall >= jettySmall.waitDaysPerCall);
  assert.ok(jettySmall.portCall.calmHours > 0 && jettySmall.berthing.tugAssistCount >= 2);
});
