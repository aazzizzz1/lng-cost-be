// Playback per kapal yang diuji Layer 2: disimpan di log run (memori → file <id>.playback.json) dan dibentuk ulang
// sama persis dengan layer3.horizonPlayback (horizonPlaybackOf) untuk endpoint GET /layers/layer2-playback/:runId.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

process.env.LAYER2_LOG = 'quiet';
const L2LOG = require('../services/layered/layer2Log');
const { horizonPlaybackOf } = require('../services/layered/tom/layer2Operability');

const entry = (vessel, extra = {}) => ({
  vessel, status: 'LOLOS L2', passedLayer2: true, selected: false, horizon: { days: 30, startDate: '2023-01-01' }, serviceLevelTarget: 0.9,
  serviceLevel: 0.95, keyEvents: [{ tH: 1, layer: 'VWRM', site: 'A', summary: 'x' }],
  playback: { routes: { 'A|B': { nm: 10, waypoints: [[0, 0], [0, 1]] } }, vessels: [{ id: 1, name: `${vessel} #1`, segments: [] }], locations: [], daily: [], exceedActions: ['REROUTE'] },
  stress: null, ...extra,
});

test('horizonPlaybackOf membentuk objek playback sama dengan Layer 3', () => {
  const pb = horizonPlaybackOf(entry('Kapal A', { stress: { serviceLevel: 0.8, keyEvents: [], playback: { vessels: [], routes: {} } } }));
  assert.strictEqual(pb.vessel, 'Kapal A');
  assert.strictEqual(pb.serviceLevelTarget, 0.9);
  assert.ok(pb.routes['A|B'].waypoints.length === 2, 'routes ikut');
  assert.strictEqual(pb.vessels[0].name, 'Kapal A #1');
  assert.strictEqual(pb.stress.serviceLevel, 0.8);
  assert.strictEqual(horizonPlaybackOf(null), null);
  assert.strictEqual(horizonPlaybackOf({ vessel: 'x' }), null);
});

test('playback semua kapal tersimpan di log run lalu dibaca dari file setelah finish', () => {
  const id = `test-pb-${Date.now()}`;
  const log = L2LOG.start(id, {});
  log.attachPlayback('Kapal A', entry('Kapal A', { selected: true }));
  log.attachPlayback('Kapal B', entry('Kapal B', { status: 'GAGAL L2', passedLayer2: false }));
  assert.deepStrictEqual(Object.keys(L2LOG.playbacks(id)).sort(), ['Kapal A', 'Kapal B'], 'dari memori sebelum finish');
  log.finish();
  const file = path.join(L2LOG.LOG_DIR, `${id}.playback.json`);
  try {
    assert.ok(fs.existsSync(file), 'file playback ditulis');
    const all = L2LOG.playbacks(id);
    assert.strictEqual(all['Kapal B'].status, 'GAGAL L2');
    assert.strictEqual(horizonPlaybackOf(all['Kapal B']).passedLayer2, false);
    assert.strictEqual(L2LOG.playbacks('run-tidak-ada'), null);
  } finally {
    for (const f of [file, path.join(L2LOG.LOG_DIR, `${id}.log`)]) try { fs.unlinkSync(f); } catch (_) { /* abaikan */ }
  }
});
