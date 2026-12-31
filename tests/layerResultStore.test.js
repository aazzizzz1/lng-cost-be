'use strict';
// Penyimpanan hasil Layer 2/3 ke file (folder sementara, tanpa database).
// Jalankan: node --test tests/layerResultStore.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createStore } = require('../services/layered/layerResultStore');

const result = (id, l1Key, l2Key) => ({ runId: id, layer1: { view: { runKey: l1Key } }, layer2: { engine: { view: { runKey: l2Key }, seaPassage: [{ weatherBasis: 'HORIZON_3H' }] } }, layer3: null });

test('hasil dapat dimuat lewat runId maupun runKey, dan hasil lama dibuang', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'layer-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir, 2);
  await store.save(result('run1', 'a1', 'b1'));
  fs.utimesSync(path.join(dir, 'run1.json.gz'), 1, 1);
  for (const key of ['run1', 'a1', 'b1']) {
    assert.equal((await store.load(key)).layer2.engine.seaPassage[0].weatherBasis, 'HORIZON_3H');
  }
  await store.save(result('run2', 'a2', 'b2'));
  assert.deepEqual(await store.save(result('run3', 'a3', 'b3')), ['run1']);
  assert.equal(await store.load('run1'), null);
  assert.equal(await store.load('b1'), null);
  assert.equal((await store.load('b3')).runId, 'run3');
});

test('key tidak dikenal atau berbahaya menghasilkan null', async () => {
  const store = createStore(path.join(os.tmpdir(), 'layer-store-tidak-ada'));
  assert.equal(await store.load('tidakada'), null);
  assert.equal(await store.load('../../.env'), null);
});
