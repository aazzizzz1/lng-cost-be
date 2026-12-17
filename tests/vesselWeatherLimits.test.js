'use strict';
// Batas gelombang & angin per kapal (VesselWeatherLimit) — VWRM transit & TOM approach/mulai sandar.
const test = require('node:test');
const assert = require('node:assert');
const VWL = require('../services/layered/tom/vesselWeatherLimits');
const P = require('../services/layered/tom/vwrmPolicy');
const TL = require('../services/layered/tom/tomLimits');
const { decideTom } = require('../services/layered/tom/tomDecision');
const { ROWS, VWRM_PROFILES } = require('../prisma/seedVesselWeatherLimit');

const deps = { getLimitSet: TL.getLimitSet, effectiveThreshold: TL.effectiveThreshold };
const asRow = (r) => ({ ...r, vesselName: r.name, sourceRow: r.row, vwrmProfile: (VWRM_PROFILES.find((p) => p.hsAvoid === r.vwrmHsAvoidM) || {}).id });
const row = (name) => asRow(ROWS.find((r) => r.name === name));
const oiz = { name: 'Oizmendi', capacityM3: 600, lpp: 78.68, loa: 79.99, breadth: 15, draft: 4.2, weatherLimit: row('Oizmendi') };

test('VWRM: Oizmendi per kapal = transit 1,5 m / 16 kn (profil P1), aturan Lpp = P2 2,0 m / 21 kn', () => {
  const prof = P.profileFor(oiz, { basis: 'LPP' });
  assert.strictEqual(prof.profileId, 'P2');
  const rules = P.limitsFor(prof, { scenario: 'S2' });
  const v = VWL.vwrmLimitsForVessel(rules, oiz, { scenario: 'S2', vesselLimits: 'AUTO' });
  assert.strictEqual(v.limitSource, 'VESSEL');
  assert.strictEqual(v.vesselProfile, 'P1');
  assert.deepStrictEqual([v.hsWarn, v.hsAvoid, v.windWarnKt, v.windAvoidKt], [1.0, 1.5, 11, 16]);
  const r = VWL.vwrmLimitsForVessel(rules, oiz, { scenario: 'S2', vesselLimits: 'RULES' });
  assert.strictEqual(r.limitSource, 'RULES');
  assert.strictEqual(r.hsAvoid, 2.0);
});

test('VWRM: angin transit Coral Energy = angin model kapal 26,65 kn (< 27 kn VWRM)', () => {
  const v = { name: 'Coral Energy', capacityM3: 15600, loa: 155, weatherLimit: row('Coral Energy') };
  const lim = VWL.vwrmLimitsForVessel(P.limitsFor(P.profileFor(v), {}), v, {});
  assert.strictEqual(lim.windAvoidKt, 26.65);
  assert.strictEqual(lim.hsAvoid, 3.5);
});

test('VWRM: skenario S0 tetap tanpa batas; kapal tanpa baris -> aturan', () => {
  assert.strictEqual(VWL.vwrmLimitsForVessel(null, oiz, { scenario: 'S0' }), null);
  const plain = { name: 'X', capacityM3: 600, lpp: 78.68 };
  assert.strictEqual(VWL.vwrmLimitsForVessel(P.limitsFor(P.profileFor(plain), {}), plain, {}).limitSource, 'RULES');
});

test('TOM: cap per kapal hanya untuk approach PBS & mulai sandar; fase tertambat tetap TOM', () => {
  const caps = VWL.tomCapsForVessel(oiz, 'AUTO');
  const berth = TL.getLimitSet('FIX_D', 'BERTHING_START', { vesselCaps: caps });
  const w = berth.find((r) => r.parameter_id === 'wind');
  assert.strictEqual(w.limit_method, 'VESSEL_CAP');
  assert.ok(Math.abs(w.threshold - 16 * VWL.KN) < 0.01);
  assert.strictEqual(berth.find((r) => r.parameter_id === 'hs').threshold, 0.6); // TOM 0,6 m < transit 1,5 m
  const pilot = TL.getLimitSet('FIX_D', 'PILOT', { vesselCaps: caps });
  assert.strictEqual(pilot.find((r) => r.parameter_id === 'hs').threshold, 1.5);
  const stop = TL.getLimitSet('FIX_D', 'CARGO_CESSATION', { vesselCaps: caps });
  assert.ok(!stop.some((r) => r.limit_method === 'VESSEL_CAP'));
  assert.strictEqual(VWL.tomCapsForVessel(oiz, 'RULES'), null);
});

test('TOM decideTom: angin 10 m/s (19,4 kn) — aturan GO, per kapal Oizmendi WAIT (≤ 16 kn)', () => {
  const env = { hs: 0.4, tp: 5, windMs: 10, currentMs: 0.2, visibilityM: 5000 };
  const gates = { compatibility: 'PASS', window: 'PASS', physical: 'PASS' };
  const rules = decideTom({ profileId: 'FIX_D', state: 'APPROACHING', env, gates, options: {} });
  const vessel = decideTom({ profileId: 'FIX_D', state: 'APPROACHING', env, gates, options: { vesselCaps: VWL.tomCapsForVessel(oiz, 'AUTO') } });
  assert.ok(['GO', 'ALERT_GO'].includes(rules.decision), rules.decision);
  assert.strictEqual(vessel.decision, 'WAIT');
});

test('Cek silang 39 kapal: nilai TOM workbook = batas efektif engine (FIX-D & profil SBS kapal)', () => {
  const bad = [];
  for (const r of ROWS) {
    const v = { name: r.name, weatherLimit: asRow(r) };
    const sbs = String(r.sbsProfile).replace(/-/g, '_');
    for (const c of [...VWL.crossCheck('FIX_D', v, 'AUTO', deps), ...VWL.crossCheck(sbs, v, 'AUTO', deps)]) if (!c.ok) bad.push(`${r.name} ${c.item}: engine ${c.engine} vs workbook ${c.workbook}`);
  }
  assert.deepStrictEqual(bad, []);
});
