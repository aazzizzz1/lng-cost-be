'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { write, linkLngcProvenance } = require('../prisma/seedLngSupplychain');

test('full seed links source name to canonical vessel id', async () => {
  const saved = [];
  const replace = { deleteMany: async () => {}, createMany: async () => {} };
  const tx = {
    vessel: {
      findMany: async () => [{ id: 12, name: 'Shinju Maru' }],
      upsert: async ({ where }) => ({ id: 12, name: where.name }),
    },
    lngcOperatingParam: { upsert: async (args) => saved.push(args.create) },
    supplyChainDataVersion: { upsert: async () => {} },
    layer2VesselOperabilityLimit: { upsert: async () => {} },
    layer2TransferEnvelope: { upsert: async () => {} },
  };
  for (const name of ['supplyChainSourceFile', 'modelParameter', 'siteCondition', 'trestleScenarioFactor',
    'jettyLngcCostBand', 'fsruModuleCost', 'fsruAsset', 'fsuCandidate', 'trestleScenarioCapex',
    'siteSensitivity', 'receivingConfig', 'regasPumpCapex']) tx[name] = replace;
  const prisma = { $transaction: async (fn) => fn(tx) };
  const data = Object.fromEntries(['sources', 'parameters', 'siteConditions', 'trestleScenarioFactors',
    'jettyLngcCostBands', 'fsruModuleCosts', 'fsruAssets', 'fsuCandidates', 'trestleScenarios',
    'siteSensitivity', 'receivingConfigs', 'regasPump'].map((key) => [key, []]));
  data.legacy = {
    curves: [], oruCapex: [], oruCombos: [], fsruConversion: [], regasModules: [],
    vessels: [{ name: 'Shinju Maru' }],
    lngcParams: [{ vesselName: 'Shinju Maru No. 2', sourceRow: 4 }],
  };
  await write(prisma, data);
  assert.equal(saved[0].vesselId, 12);
  assert.equal(saved[0].vesselName, 'Shinju Maru No. 2');
  assert.equal(saved[0].sourceRow, 4);
});

test('metadata-only seed rejects values differing from workbook without writing', async () => {
  let updates = 0;
  const source = 'All Database Supply Chain.xlsx';
  const tx = {
    supplyChainSourceFile: { findUnique: async () => ({ sha256: 'same' }) },
    vessel: { findMany: async () => [{ id: 12, name: 'Shinju Maru' }] },
    lngcOperatingParam: {
      findMany: async () => [{ id: 2, vesselName: 'Shinju Maru No. 2', vesselId: 12, borPctDay: 4 }],
      update: async () => { updates++; },
    },
  };
  const prisma = { $transaction: async (fn) => fn(tx) };
  const data = {
    sources: [{ fileName: source, sha256: 'same' }],
    legacy: { lngcParams: [{ vesselName: 'Shinju Maru No. 2', borPctDay: 5, sourceFile: source, sourceSheet: 'LNGC', sourceRow: 4 }] },
  };
  await assert.rejects(linkLngcProvenance(prisma, data), /berbeda dari workbook/);
  assert.equal(updates, 0);
});
