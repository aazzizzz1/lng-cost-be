'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateHybridMatrixInput, buildLegacyHybridMatrix, matrixCandidateForLayer2 } = require('../services/layered/legacyHybridMatrix');

test('shared origin and every candidate hub require explicit sourced cost', () => {
  const input = { enabled: true, sharedOriginConfirmed: true, source: 'design', originCapexUsd: 100, originOpexUsdYr: 10, hubAnnualUsd: { A: 0, B: 5 } };
  assert.equal(validateHybridMatrixInput(input, ['A', 'B']).hubCosts.A, 0);
  assert.throws(() => validateHybridMatrixInput({ ...input, hubAnnualUsd: { A: 0 } }, ['A', 'B']), /hub B/);
  assert.throws(() => validateHybridMatrixInput({ ...input, sharedOriginConfirmed: false }, ['A', 'B']), /Konfirmasi/);
  assert.throws(() => validateHybridMatrixInput({ ...input, useForLayer2: true }, ['A', 'B']), /skenario/);
});

test('selected matrix cell preserves hub, vessels, exact route order and cost components', () => {
  const scope = { terminal: { id: 1, name: 'Origin' }, stops: [
    { id: 2, name: 'Hub' }, { id: 3, name: 'A - B' }, { id: 4, name: 'C' }, { id: 5, name: 'D' },
  ] };
  const receiving = (names) => names.map((location) => ({ location, rc: 'RC-1', storageM3: 100, annualUsd: 4 }));
  const matrix = { source: 'design', originCapexUsd: 100, originOpexUsdYr: 3, matrix: [{
    sc: 'SC1', level: 'MS2', rc: 'RC-1', feasible: true, totalAnnualUsd: 86, costUsdMmbtu: 2,
    originAnnualUsd: 8, terminalCapexUsd: 40, terminalOpexUsdYr: 12, clusters: [
      { stops: ['Hub', 'A - B', 'C'], hub: 'Hub', mainVessel: 'Mother', feederVessel: 'Feeder',
        mainRouteNodes: ['Origin', 'Hub', 'Origin'], feederRouteNodes: ['Hub', 'C', 'A - B', 'Hub'],
        engineNetAnnualUsd: 30, engineNetCapexUsd: 20, engineNetOpexUsdYr: 29, hubTransferAnnualUsd: 7,
        receiving: receiving(['Hub', 'A - B', 'C']) },
      { mode: 'point-to-point', stops: ['D'], hub: null, mainVessel: 'Other', feederVessel: null,
        mainRouteNodes: ['Origin', 'D', 'Origin'], engineNetAnnualUsd: 25, engineNetCapexUsd: 0,
        engineNetOpexUsdYr: 25, hubTransferAnnualUsd: 0, receiving: receiving(['D']) },
    ],
  }] };
  const selection = { sc: 'SC1', level: 'MS2', rc: 'RC-1' };
  const candidate = matrixCandidateForLayer2(matrix, selection, scope);
  assert.deepEqual(candidate.clusters[0].legs, [
    { from: 1, to: [2], vessel: 'Mother' }, { from: 2, to: [4, 3], vessel: 'Feeder' },
  ]);
  assert.deepEqual(candidate.clusters[1].legs, [{ from: 1, to: [5], vessel: 'Other' }]);
  assert.equal(candidate.annualUsd, 86);
  assert.equal(candidate.matrixSelection.originAnnualUsd, 8);
  assert.equal(candidate.capexUsd, 160);
  assert.equal(candidate.opexUsdYr, 76);
  matrix.matrix[0].clusters[0].feederRouteNodes = ['Hub', 'C', 'Hub'];
  assert.throws(() => matrixCandidateForLayer2(matrix, selection, scope), /Urutan rute/);
  assert.throws(() => matrixCandidateForLayer2(matrix, { ...selection, rc: 'RC-2' }, scope), /tidak ada/);
});

test('partition mixes milk-run and point-to-point without duplicating origin or destinations', async () => {
  const names = ['A', 'B', 'C'];
  const config = validateHybridMatrixInput({ enabled: true, sharedOriginConfirmed: true, source: 'design', originCapexUsd: 100, originOpexUsdYr: 0, hubAnnualUsd: { A: 0, B: 0, C: 0 } }, names);
  const vessel = { name: 'Ship', draft: 5, capacityM3: 100 };
  const row = (members, mode) => ({
    'Nama Kapal': 'Ship', 'M_Nama Kapal': 'Ship', 'F1_Nama Kapal': 'Ship', 'Skenario Hub': members[0],
    'Total CAPEX (USD)': 0, 'Total OPEX (USD/year)': mode === 'hub-spoke' ? 1000 : members.length === 1 ? 10 : members.join('') === 'AB' ? 5 : 100,
    'Receiving CAPEX (USD)': 0, 'Receiving OPEX (USD/year)': 0, 'Origin CAPEX (USD)': 0, 'Origin OPEX (USD/year)': 0,
  });
  const output = await buildLegacyHybridMatrix({
    config, body: { locations: names, demand: { A: 1, B: 1, C: 1 }, params: {} },
    scenarios: [{ id: 'SC0' }], levels: [{ id: 'MS1' }], rcDefs: [{ id: 'RC-1' }], years: 20,
    siteCosts: new Map(names.map((name) => [name, { dailyM3: 1, mmscfd: 1, orfDetail: { orfMeteringUsd: 1 } }])),
    vessels: [vessel], runSubset: async (_, mode, members) => ({ status: 200, rows: [row(members, mode)] }),
    rcEvaluator: () => ({ feasible: true, annualUsd: 1, capexUsd: 0, opexUsdYr: 1 }),
  });
  const result = output.matrix[0];
  assert.equal(result.totalAnnualUsd, 23);
  assert.deepEqual(result.clusters.map((c) => c.mode).sort(), ['milk-run', 'point-to-point']);
  assert.deepEqual(result.clusters.flatMap((c) => c.stops).sort(), names);
});
