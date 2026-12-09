'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const OP = require('../services/layered/layer2Operability');
const { VESSEL_OPERABILITY_LIMITS, TRANSFER_ENVELOPES } = require('../services/layered/layer2Defaults');

const series = (hs, wind = hs.map(() => 10)) => ({ T: hs.length, hs: Float32Array.from(hs), wind: Float32Array.from(wind) });
const env = (mode) => TRANSFER_ENVELOPES.find((e) => e.mode === mode);
const small = OP.limitsFor({ capacityM3: 10000 });
const big = OP.limitsFor({ capacityM3: 170000 });
const calm = series(Array(16).fill(0.5));
const call = (limits, envelope, s, extra = {}) => OP.simulatePortCall({ limits, envelope, series: s, nominalStayHours: 28.8, ...extra });

test('vessel size class selects different wave/wind limits for small and large LNGC', () => {
  assert.equal(small.sizeClass, 'kecil');
  assert.equal(big.sizeClass, 'besar');
  assert.ok(big.tomNHsM > small.tomNHsM, 'large vessel tolerates more Hs in approach');
  assert.ok(big.tomMWindKt < OP.limitsFor({ capacityM3: 60000 }).tomMWindKt, 'large vessel has stricter mooring wind (windage)');
  assert.ok(big.shelterSeekHsM > small.shelterSeekHsM);
});

test('calm weather gives the nominal port stay with no waiting, suspend or disconnect', () => {
  const r = call(small, env('JETTY_MLA'), calm);
  assert.equal(r.extraHours, 0);
  assert.equal(r.berthWaitHours, 0);
  assert.deepEqual([r.events.suspend, r.events.disconnect, r.events.abort], [0, 0, 0]);
  assert.ok(Math.abs(r.totalHours - Math.max(28.8, r.calmTotalHours)) < 1e-9);
});

test('Hs above 2 m suspends loading and above 3 m disconnects with staged overheads', () => {
  const mla = env('JETTY_MLA');
  // frames 3 h each: calm for connect, suspend-level sea for 3 frames, calm again
  const suspendCase = series([0.5, 0.5, 0.5, 2.4, 2.4, 2.4, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  const s = call(OP.limitsFor({ capacityM3: 80000 }), mla, suspendCase, { startHour: 3 });
  assert.ok(s.events.suspend >= 1 && s.events.disconnect === 0);
  assert.ok(s.breakdown.suspend > 0 && s.extraHours > 0);
  const disconnectCase = series([0.5, 0.5, 0.5, 3.4, 3.4, 3.4, 3.4, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  const d = call(OP.limitsFor({ capacityM3: 80000 }), mla, disconnectCase, { startHour: 3 });
  assert.ok(d.events.disconnect >= 1);
  assert.ok(d.breakdown.disconnectAbort >= mla.disconnectOverheadHours);
  assert.ok(d.extraHours > s.extraHours, 'ESD-2 costs more than ESD-1');
});

test('STS adds wave amplification so the same sea suspends STS but not jetty transfer', () => {
  const lim = OP.limitsFor({ capacityM3: 20000 });
  const sea = series([0.5, 0.5, 0.5, 1.4, 1.4, 1.4, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  const jetty = OP.makePredicates({ limits: lim, envelope: env('JETTY_MLA'), series: sea });
  const sts = OP.makePredicates({ limits: lim, envelope: env('STS_FSU_FSRU'), series: sea });
  assert.ok(sts.waveF > jetty.waveF);
  assert.equal(jetty.stageAt(9), 'NORMAL');
  assert.equal(sts.stageAt(9), 'SUSPEND');
  const j = OP.portCallStats({ limits: lim, envelope: env('JETTY_MLA'), series: sea, nominalStayHours: 28.8 });
  const t = OP.portCallStats({ limits: lim, envelope: env('STS_FSU_FSRU'), series: sea, nominalStayHours: 28.8 });
  assert.ok(t.meanExtraHours > j.meanExtraHours);
});

test('berthing waits for the TOM-N window and small vessels wait longer than large ones in the same sea', () => {
  const sea = series([2.4, 2.4, 2.4, 2.4, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5]);
  const s = call(small, env('JETTY_MLA'), sea, { startHour: 0 });
  const l = call(OP.limitsFor({ capacityM3: 170000 }), env('JETTY_MLA'), sea, { startHour: 0 });
  assert.ok(s.berthWaitHours > 0);
  assert.ok(s.berthWaitHours > l.berthWaitHours, 'TOM-N limit is size dependent');
});

test('mooring that cannot start within the abort wait departs and re-approaches', () => {
  const lim = { ...OP.limitsFor({ capacityM3: 60000 }), mooringAbortWaitHours: 3 };
  // N ok but M not ok for a long spell (wind just above the mooring limit, below the approach limit)
  const windy = series(Array(24).fill(0.5), Array(24).fill(0).map((_, i) => (i < 6 ? lim.tomMWindKt + 1 : 8)));
  const r = call(lim, env('JETTY_MLA'), windy, { startHour: 0 });
  assert.ok(r.events.abort >= 1);
  assert.ok(r.breakdown.disconnectAbort >= lim.unberthPilotHours);
});

test('sea state action escalates NORMAL -> RESTRICT -> SHELTER -> HEAVE_TO by vessel class', () => {
  assert.equal(OP.seaStateAction(small, 1, 10), 'NORMAL');
  assert.equal(OP.seaStateAction(small, small.restrictSpeedHsM + 0.1, 10), 'RESTRICT');
  assert.equal(OP.seaStateAction(small, small.shelterSeekHsM + 0.1, 10), 'SHELTER');
  assert.equal(OP.seaStateAction(small, small.stormAbortHsM + 0.1, 10), 'HEAVE_TO');
  assert.equal(OP.seaStateAction(big, small.shelterSeekHsM + 0.1, 10), 'RESTRICT', 'large vessel does not need shelter at the small-vessel threshold');
});

test('shelter hold = transit both ways + max(minimum stay, wait until resume limits)', () => {
  const wave = [4, 4, 4, 1, 1];
  const r = OP.shelterHold({ limits: small, waveAt: (k) => wave[k], windAt: () => 10, startFrame: 0, frameCount: wave.length });
  assert.equal(r.waitHours, 9);
  assert.equal(r.hours, 2 * small.shelterTransitHours + Math.max(small.shelterStayHoursBase, 9));
  assert.equal(r.exhausted, false);
  const none = OP.shelterHold({ limits: small, waveAt: () => 4, windAt: () => 10, startFrame: 0, frameCount: 3 });
  assert.equal(none.exhausted, true);
});

test('default tables cover the three size classes and the three transfer modes', () => {
  assert.deepEqual(VESSEL_OPERABILITY_LIMITS.map((v) => v.sizeClass), ['kecil', 'menengah', 'besar']);
  assert.deepEqual(TRANSFER_ENVELOPES.map((e) => e.mode), ['JETTY_MLA', 'JETTY_HOSE', 'STS_FSU_FSRU']);
  assert.equal(OP.transferModeFor({ receiver: 'LNGC' }), 'JETTY_MLA');
  assert.equal(OP.transferModeFor({ receiver: 'FSRU' }), 'STS_FSU_FSRU');
  assert.equal(OP.transferModeFor({ receiver: 'LNGC', isHub: true }), 'STS_FSU_FSRU');
});
