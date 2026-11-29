'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../services/layered/siteData');
const { emissions, shipEmissionsByLeg } = require('../services/layered/layer3');

const config = {
  ASSUMPTIONS: { finance: { years: 20 } },
  EMISSION: { fuelTco2PerTon: 3.114, lngSlipFrac: 0.001, ch4TonPerM3Lng: 0.4, gwpCh4: 28, regasKgPerMmbtu: 1, embodiedKgPerUsdCapex: 0.01, mjPerMmbtu: 1055.06 },
};
const withConfig = (fn) => S.withConfig(config, 1, fn);

test('mother and feeder emissions use linked vessel data for each leg', () => withConfig(() => {
  const vessels = [
    { name: 'Mother', operatingData: { vesselName: 'Mother source alias', fuelType: 'LNG', ttwGhgGco2ePerMj: 80, sourceFile: 'source.xlsx', sourceSheet: 'LNGC', sourceRow: 10 } },
    { name: 'Feeder', operatingData: { vesselName: 'Feeder', fuelType: 'MDO', ttwGhgGco2ePerMj: 70 } },
  ];
  const clusters = [{ fuelT: 30, legs: [{ vessel: 'Mother', from: 1, to: [2], fuelT: 10 }, { vessel: 'Feeder', from: 2, to: [3], fuelT: 20 }] }];
  const breakdown = shipEmissionsByLeg(clusters, vessels);
  assert.ok(Math.abs(breakdown.totalTco2e - (10 * 80 * 49.5 / 1000 + 20 * 70 * 42.7 / 1000)) < 1e-10);
  assert.equal(breakdown.legs[0].sourceRow, 10);
  assert.equal(breakdown.legs[0].factorSource, 'CATALOG_TTW_ASSUMED_LCV');
  assert.notEqual(breakdown.legs[0].factorTco2ePerTon, breakdown.legs[1].factorTco2ePerTon);
  const result = emissions({ annualM3: 100, capexUsd: 1000, energyMmbtu: 200, shipBreakdown: breakdown });
  assert.equal(result.status, 'UNKNOWN');
  assert.equal(result.shipCo2T, breakdown.totalTco2e);
  assert.equal(result.screeningSubtotalTco2eYr, result.shipCo2T + result.regasCo2eT + result.embodiedCo2eTYr);
  assert.equal(result.methaneSlipCo2eT, 100 * 0.001 * 0.4 * 28);
  assert.equal(result.screeningSubtotalIntensityGco2ePerMj, result.screeningSubtotalTco2eYr * 1e6 / (200 * 1055.06));
  assert.equal(result.totalCo2eTYr, null);
  assert.equal(result.intensityGco2ePerMj, null);
  assert.match(result.totalUnavailableReason, /hitung ganda/);
}));

test('missing or ambiguous catalog data is explicitly identified as a generic assumption', () => withConfig(() => {
  const vessels = [
    { name: 'Missing', operatingData: null },
    { name: 'Mixed', operatingData: { fuelType: 'LNG/MDO', ttwGhgGco2ePerMj: 70 } },
  ];
  const result = shipEmissionsByLeg([{ legs: [{ vessel: 'Missing', fuelT: 2 }, { vessel: 'Mixed', fuelT: 3 }] }], vessels);
  assert.ok(Math.abs(result.totalTco2e - 5 * 3.114) < 1e-10);
  assert.ok(result.legs.every((leg) => leg.factorSource === 'GENERIC_ASSUMPTION' && leg.fallbackReason));
  assert.equal(result.legs[1].lcvMjPerKg, null);
}));

test('invalid fuel and inconsistent cluster totals are rejected', () => withConfig(() => {
  const vessels = [{ name: 'Ship' }];
  assert.throws(() => shipEmissionsByLeg([{ legs: [{ vessel: 'Ship', fuelT: -1 }] }], vessels), /BBM leg/);
  assert.throws(() => shipEmissionsByLeg([{ fuelT: 5, legs: [{ vessel: 'Ship', fuelT: 4 }] }], vessels), /Total BBM cluster/);
  assert.throws(() => shipEmissionsByLeg([{ legs: [{ vessel: 'Unknown', fuelT: 4 }] }], vessels), /tidak ditemukan/);
}));
