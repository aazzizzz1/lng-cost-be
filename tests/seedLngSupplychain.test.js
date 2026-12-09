const test = require('node:test');
const assert = require('node:assert/strict');
const { extract, parseLngcSite, parseFsruSite } = require('../prisma/seedLngSupplychain');

let data;
test.before(async () => { data = await extract(); });

test('parser kondisi site membaca W/Hs/C/T/L/D/E/G dan faktor biaya', () => {
  const l = parseLngcSite('J2 | W25/Hs1.5/C0.8/T2/L600/D12/E2/G2 | Jetty CAPEX x1.15 | OPEX x1.10');
  assert.deepEqual([l.W, l.Hs, l.C, l.T, l.L, l.D, l.E, l.G], [25, 1.5, 0.8, 2, 600, 12, 2, 2]);
  assert.equal(l.capexX, 1.15);
  assert.equal(l.opexX, 1.10);
  const f = parseFsruSite('S3 | W35 | Hs2.5 | C1.2 | Tide3 | L900 m | D18 m | E3-G3');
  assert.deepEqual([f.W, f.Hs, f.L, f.D], [35, 2.5, 900, 18]);
});

test('jumlah baris dan nilai kunci dari snapshot JSON seed', () => {
  assert.equal(data.siteConditions.length, 7);
  assert.equal(data.receivingConfigs.length, 4);
  assert.equal(data.fsruAssets.length, 22);
  assert.equal(data.fsuCandidates.length, 17);
  assert.equal(data.regasPump.length, 13);
  assert.equal(data.trestleScenarios.length, 18900);
  const pelita = data.fsuCandidates.find((f) => f.name === 'Pelita Energy');
  assert.ok(Math.abs(pelita.totalCapexUsdM - 56.776) < 0.001);
  const shinju = data.legacy.lngcParams.find((p) => p.vesselName === 'Shinju Maru No. 2');
  assert.ok(shinju);
  assert.equal(shinju.sourceSheet, 'LNGC');
  assert.equal(shinju.sourceFile, 'All Database Supply Chain.xlsx');
  assert.ok(shinju.sourceRow >= 3);
  assert.ok(data.legacy.vessels.some((v) => v.name === 'Shinju Maru'));
});
