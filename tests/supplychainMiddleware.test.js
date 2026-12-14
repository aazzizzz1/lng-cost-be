'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSupplyChainInput } = require('../middlewares/supplychain.middleware');

test.after(() => setTimeout(() => process.exit(), 50).unref());

const baseBody = (over = {}) => ({
  terminal: 'Badak NGL Bontang',
  method: 'milk-run',
  locations: ['A'],
  demand: { A: 1.2 },
  params: {
    harga_bbm: 543, harga_lng: 350, scf_lng: 0.13, scf_mgo: 0.18, loading_hour: 12, maintenance_days: 10, unpumpable_pct: 0.05,
    bog_pct: 0.0015, filling_pct: 0.98, gross_storage_pct: 1.1, analysis_year: 2030, inflation_rate: 0.03, Penyaluran: 20, heating_value: 1050,
  },
  ...over,
});

function run(body) {
  return new Promise((resolve) => {
    const out = { status: 200, nextCalled: false };
    const res = { status(code) { out.status = code; return this; }, json(payload) { out.payload = payload; resolve(out); } };
    const req = { body };
    validateSupplyChainInput(req, res, () => { out.nextCalled = true; out.req = req; resolve(out); });
  });
}

test('numVessels larger than the number of locations is clamped instead of rejected (milk-run and point-to-point)', async () => {
  for (const method of ['milk-run', 'point-to-point', 'hub-spoke']) {
    const out = await run(baseBody({ method, numVessels: 3 }));
    assert.equal(out.nextCalled, true, `${method} must not return HTTP 400`);
    assert.equal(out.req.body.numVessels, 1);
  }
  const auto = await run(baseBody({ numVessels: 0 }));
  assert.equal(auto.req.body.numVessels, 0, '0 = automatic fleet stays automatic');
});

test('single reference fuel price overrides both engine fuel prices and joins the run key', async () => {
  const plain = await run(baseBody());
  assert.equal(plain.req.body.params.harga_bbm, 543);
  assert.equal(plain.req.body.params.harga_lng, 350);
  assert.equal(plain.req.body.layer2FuelUsdPerTon, undefined);

  const priced = await run(baseBody({ layer2FuelUsdPerTon: 650 }));
  assert.equal(priced.req.body.params.harga_bbm, 650);
  assert.equal(priced.req.body.params.harga_lng, 650);
  assert.equal(priced.req.body.layer2FuelUsdPerTon, 650);
  assert.notEqual(priced.req.runKey, plain.req.runKey);

  const other = await run(baseBody({ layer2FuelUsdPerTon: 700 }));
  assert.notEqual(other.req.runKey, priced.req.runKey);
  const blank = await run(baseBody({ layer2FuelUsdPerTon: '' }));
  assert.equal(blank.req.runKey, plain.req.runKey, 'blank input = Code Layer 1 prices');
});

test('invalid single fuel price is rejected with HTTP 400', async () => {
  for (const bad of [0, -5, 'abc', NaN]) {
    const out = await run(baseBody({ layer2FuelUsdPerTon: bad }));
    assert.equal(out.status, 400);
    assert.match(out.payload.error, /layer2FuelUsdPerTon/);
    assert.equal(out.nextCalled, false);
  }
});

test('point-to-point keeps its method and yields a stable run key for the same body', async () => {
  const a = await run(baseBody({ method: 'point-to-point' }));
  const b = await run(baseBody({ method: 'point-to-point' }));
  assert.equal(a.req.body.method, 'point-to-point');
  assert.equal(a.req.runKey, b.req.runKey);
});

test('ALNS option is normalised and changes the run key', async () => {
  const plain = await run(baseBody());
  const alns = await run(baseBody({ useAlnsRouting: true }));
  assert.equal(plain.req.body.routingAlgorithm, 'permutation');
  assert.equal(alns.req.body.routingAlgorithm, 'alns');
  assert.notEqual(alns.req.runKey, plain.req.runKey);
});
