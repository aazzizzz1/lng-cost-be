'use strict';
// Acceptance test TOM Rev.03.1 §12 (AT-01..AT-20) + boundary test. Jalankan: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const { decideTom, directionGate } = require('../services/layered/tom/tomDecision');
const { resolveProfile } = require('../services/layered/tom/tomProfile');
const { kn } = require('../services/layered/tom/tomLimits');

const OK = { hs: 0.8, tp: 6, windMs: 6, currentMs: 0.4, visibilityM: 5000 };
const d = (profileId, state, env = {}, gates = {}) => decideTom({ profileId, state, env: { ...OK, ...env }, gates }).decision;

test('AT-01 SBS-S belum berthing, semua aman → GO', () => assert.strictEqual(d('SBS_S', 'APPROACHING'), 'GO'));
test('AT-02 SBS-S belum berthing Hs 1.15 → WAIT', () => assert.strictEqual(d('SBS_S', 'APPROACHING', { hs: 1.15 }), 'WAIT'));
test('AT-03 SBS-S transfer Hs 1.15 → CONTINUE_WITH_VIGILANCE', () => assert.strictEqual(d('SBS_S', 'TRANSFERRING', { hs: 1.15 }), 'CONTINUE_WITH_VIGILANCE'));
test('AT-04 SBS-S transfer Hs 1.30 → STOP', () => assert.strictEqual(d('SBS_S', 'TRANSFERRING', { hs: 1.3 }), 'STOP_CARGO'));
test('AT-05 SBS-S Hs 0.8 Tp 7.5 → STOP', () => assert.strictEqual(d('SBS_S', 'TRANSFERRING', { tp: 7.5 }), 'STOP_CARGO'));
test('AT-06 SBS-S current 0.55 → STOP', () => assert.strictEqual(d('SBS_S', 'TRANSFERRING', { currentMs: 0.55 }), 'STOP_CARGO'));
test('AT-07 SBS-S wind 11 → STOP', () => assert.strictEqual(d('SBS_S', 'TRANSFERRING', { windMs: 11 }), 'STOP_CARGO'));
test('AT-08 SBS-L transfer Hs 2.2 → CONTINUE_WITH_VIGILANCE', () => assert.strictEqual(d('SBS_L', 'TRANSFERRING', { hs: 2.2, tp: 7 }), 'CONTINUE_WITH_VIGILANCE'));
test('AT-09 SBS-L-R transfer Hs 2.2 → STOP', () => assert.strictEqual(d('SBS_L_R', 'TRANSFERRING', { hs: 2.2, tp: 7 }), 'STOP_CARGO'));
test('AT-10 FIX-D berthing Hs 0.70 → WAIT', () => assert.strictEqual(d('FIX_D', 'APPROACHING', { hs: 0.7, tp: 5 }), 'WAIT'));
const FX = { hs: 0.4, tp: 5, currentMs: 0.3 };
test('AT-11 FIX-D transfer wind 29 kn → PREPARE_TO_STOP', () => assert.strictEqual(d('FIX_D', 'TRANSFERRING', { ...FX, windMs: kn(29) }), 'PREPARE_TO_STOP'));
test('AT-12 FIX-D transfer wind 31 kn → STOP_CARGO', () => assert.strictEqual(d('FIX_D', 'TRANSFERRING', { ...FX, windMs: kn(31) }), 'STOP_CARGO'));
test('AT-13 FIX-D wind 33 kn → CONTROLLED_DISCONNECT', () => assert.strictEqual(d('FIX_D', 'TRANSFERRING', { ...FX, windMs: kn(33) }), 'CONTROLLED_DISCONNECT'));
test('AT-14 lingkungan aman tapi mooring overload → STOP (contingency)', () => {
  for (const p of ['FIX_D', 'SBS_S', 'SBS_L', 'SBS_L_R']) {
    const r = decideTom({ profileId: p, state: 'TRANSFERRING', env: p === 'FIX_D' ? { ...OK, ...FX } : OK, gates: { physical: 'FAIL' } });
    assert.strictEqual(r.decision, 'STOP_CARGO', p); assert.ok(r.contingency);
  }
});
test('AT-15 cuaca tidak tersedia sebelum berthing → UNKNOWN_HOLD', () => {
  for (const p of ['FIX_D', 'SBS_S', 'SBS_L', 'SBS_L_R']) assert.strictEqual(decideTom({ profileId: p, state: 'APPROACHING', env: {} }).decision, 'UNKNOWN_HOLD', p);
});
test('AT-16 cargo stopped, cuaca membaik, clearance belum ada → WAIT_RESTART', () => assert.strictEqual(d('SBS_S', 'CARGO_STOPPED', {}, { restartClearance: 'PENDING', stabilized: 'PASS', physical: 'PASS' }), 'WAIT_RESTART'));
test('AT-16b clearance lengkap → RESTART', () => assert.strictEqual(d('SBS_S', 'CARGO_STOPPED', {}, { restartClearance: 'PASS', stabilized: 'PASS', physical: 'PASS', window: 'PASS' }), 'RESTART'));
test('AT-17 semua memenuhi tapi forecast window kurang → WAIT / PLANNED_EARLY_STOP', () => {
  assert.strictEqual(d('SBS_S', 'APPROACHING', {}, { window: 'FAIL' }), 'WAIT');
  assert.strictEqual(d('SBS_S', 'TRANSFERRING', {}, { window: 'FAIL' }), 'PLANNED_EARLY_STOP');
});
test('AT-18 SSLNG arrival directional gagal → WAIT', () => {
  const g = directionGate({ windDirDeg: 90, currentDirDeg: 95, waveDirDeg: 200 }, 'arrival');
  assert.strictEqual(g.result, 'FAIL');
  assert.strictEqual(d('SBS_S', 'APPROACHING', {}, { direction: g.result }), 'WAIT');
  assert.strictEqual(directionGate({ windDirDeg: 350, currentDirDeg: 10, waveDirDeg: 40 }, 'arrival').result, 'PASS'); // 350 vs 10 = 20°
});
test('AT-19 tanpa status compatibility → UNKNOWN_HOLD', () => assert.strictEqual(d('SBS_L', 'APPROACHING', {}, { compatibility: 'UNKNOWN' }), 'UNKNOWN_HOLD'));
test('AT-20 cessation tercapai, departure tidak aman → CONTINGENCY', () => assert.strictEqual(d('SBS_S', 'TRANSFERRING', { hs: 1.3 }, { departureSafe: 'FAIL' }), 'CONTINGENCY'));

test('Boundary SBS-S Hs (start ≤ 1.00, stop ≥ 1.25)', () => {
  const exp = { 0.99: ['GO', 'CONTINUE'], 1.0: ['GO', 'CONTINUE'], 1.01: ['WAIT', 'CONTINUE_WITH_VIGILANCE'], 1.24: ['WAIT', 'CONTINUE_WITH_VIGILANCE'], 1.25: ['WAIT', 'STOP_CARGO'], 1.26: ['WAIT', 'STOP_CARGO'] };
  for (const [hs, [a, t]] of Object.entries(exp)) {
    assert.strictEqual(d('SBS_S', 'APPROACHING', { hs: Number(hs) }), a, `approach Hs ${hs}`);
    assert.strictEqual(d('SBS_S', 'TRANSFERRING', { hs: Number(hs) }), t, `transfer Hs ${hs}`);
  }
});
test('STOP memakai OR (satu parameter cukup), START memakai AND', () => {
  assert.strictEqual(d('SBS_L', 'TRANSFERRING', { hs: 0.5, tp: 6, windMs: 5, currentMs: 0.5 }), 'STOP_CARGO'); // hanya current
  assert.strictEqual(d('SBS_L', 'APPROACHING', { hs: 0.5, tp: 6, windMs: 7.6, currentMs: 0.2 }), 'WAIT'); // hanya wind
});
test('Cessation bukan izin memulai: Hs di antara start & cessation → WAIT sebelum berthing', () => assert.strictEqual(d('SBS_L', 'APPROACHING', { hs: 2.0, tp: 7 }), 'WAIT'));
test('Profil: SBS-L-R hanya dari compatibility, bukan kapasitas', () => {
  const v = { name: 'X', capacityM3: 150000 };
  assert.strictEqual(resolveProfile(v, { rc: 'RC-4', pair: { restricted_departure_envelope: true } }).profileId, 'SBS_L_R');
  assert.strictEqual(resolveProfile(v, { rc: 'RC-4', pair: { restricted_departure_envelope: false } }).profileId, 'SBS_L');
  const u = resolveProfile(v, { rc: 'RC-4' });
  assert.strictEqual(u.status, 'UNKNOWN_RESTRICTION'); assert.strictEqual(u.compatibility, 'ASSUMED');
  assert.strictEqual(resolveProfile(v, { rc: 'RC-4', unknownPolicy: 'HOLD' }).compatibility, 'UNKNOWN');
  assert.strictEqual(resolveProfile({ capacityM3: 5000 }, { rc: 'RC-1' }).profileId, 'FIX_D');
  assert.strictEqual(resolveProfile({ capacityM3: 5000 }, { rc: 'RC-3' }).profileId, 'SBS_S');
  assert.strictEqual(resolveProfile({ capacityM3: 40000 }, { rc: 'RC-2' }).status, 'PAIR_SPECIFIC');
  assert.strictEqual(resolveProfile({ capacityM3: 40000 }, { rc: 'RC-3', rcVariant: 'DOUBLE_SIDED_JETTY' }).profileId, 'FIX_D');
  assert.strictEqual(resolveProfile({ capacityM3: 250000 }, { rc: 'RC-1' }).status, 'SPECIALIST_STUDY');
});
test('Null threshold (response-based) tidak dianggap 0 / tak terbatas: FIX-D memakai fallback 0.60', () => {
  assert.strictEqual(d('FIX_D', 'TRANSFERRING', { hs: 0.59, tp: 5, currentMs: 0.3, windMs: 5 }), 'CONTINUE');
  assert.strictEqual(d('FIX_D', 'TRANSFERRING', { hs: 0.6, tp: 5, currentMs: 0.3, windMs: 5 }), 'STOP_CARGO');
});
