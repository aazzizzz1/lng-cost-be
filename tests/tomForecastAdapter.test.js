'use strict';
// Adapter TOM Rev.03.1 untuk sub-engine layered (layer2.js tomFor) pada tensor forecast 3 jam.
const test = require('node:test');
const assert = require('node:assert');
const { tomForRev031 } = require('../services/layered/tom/tomForecastAdapter');

const T = 240;
const mkFc = (f) => { const wave = new Float32Array(T), wind = new Float32Array(T); for (let k = 0; k < T; k++) [wave[k], wind[k]] = f(k); return { T, wave, wind, zones: [{ region: 'z' }] }; };
const calm = mkFc(() => [0.5, 10]);
const stormy = mkFc((k) => (k % 40 < 16 ? [2.8, 30] : [0.6, 12]));
const SMALL = { name: 'S', capacityM3: 7500, transferRateM3H: 1000 };
const C6 = { name: 'L', capacityM3: 150000, transferRateM3H: 10000 };
const base = { stop: { id: 1, name: 'X' }, site: { level: 'MS3', currentKt: 0.5 }, zi: 0, nominalStayHours: 24 };

test('Output kompatibel dengan layer2Outputs/telemetry/panel', () => {
  const t = tomForRev031({ ...base, vessel: SMALL, fc: calm, rc: 'RC-1' });
  for (const k of ['opN', 'opM', 'opT', 'opAll', 'waitDaysPerCall', 'portCall', 'tomProfile', 'limits']) assert.ok(k in t, k);
  assert.ok(Array.isArray(t._extraHoursSamples) && !Object.keys(t).includes('_extraHoursSamples'));
  assert.strictEqual(t.opAll, 1); assert.strictEqual(t.tomProfile.profileId, 'FIX_D');
});
test('Cuaca buruk periodik menurunkan operabilitas & menambah tunda', () => {
  const a = tomForRev031({ ...base, vessel: SMALL, fc: calm, rc: 'RC-3' });
  const b = tomForRev031({ ...base, vessel: SMALL, fc: stormy, rc: 'RC-3' });
  assert.ok(b.opAll < a.opAll && b.waitDaysPerCall > a.waitDaysPerCall);
});
test('Kapal C6 tanpa compatibility: HOLD bila unknownPolicy=HOLD (tidak lagi melempar error 422)', () => {
  const t = tomForRev031({ ...base, vessel: C6, fc: calm, rc: 'RC-4', tomOptions: { unknownPolicy: 'HOLD' } });
  assert.strictEqual(t.blocked, true); assert.strictEqual(t.opAll, 0); assert.strictEqual(t.portCall.blockedShare, 1);
  const p = tomForRev031({ ...base, vessel: C6, fc: calm, rc: 'RC-4' });
  assert.strictEqual(p.tomProfile.profileId, 'SBS_L_R'); assert.strictEqual(p.tomProfile.compatibility, 'ASSUMED');
});
test('UKC tidak terpenuhi → port call tertahan', () => {
  const t = tomForRev031({ ...base, vessel: SMALL, fc: calm, rc: 'RC-1', ukcOk: false });
  assert.strictEqual(t.blocked, true);
});
