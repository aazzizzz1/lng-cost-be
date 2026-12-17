'use strict';
// Validasi rumus "Hs maks LNGC — rumus sederhana" (workbook) dan pemakaiannya di VWRM.
const test = require('node:test');
const assert = require('node:assert');
const { vesselHsMax, rollResonance } = require('../services/layered/tom/vesselHsMax');
const P = require('../services/layered/tom/vwrmPolicy');
const { simulateLeg } = require('../services/layered/tom/vwrmEngine');

const close = (a, b, eps = 0.011) => assert.ok(Math.abs(a - b) <= eps, `${a} ≠ ${b}`);

test('Reproduksi nilai workbook (kolom M)', () => {
  close(vesselHsMax({ lpp: 78.68, loa: 79.99, breadth: 15, draft: 4.2 }).hsMaxM, 3.99);            // Oizmendi
  close(vesselHsMax({ lpp: 80.3, breadth: 15.1, draft: 4.198 }).hsMaxM, 4.02);                     // Shinju Maru No. 2
  close(vesselHsMax({ lpp: 266, breadth: 42.6, draft: 11.97 }).hsMaxM, 7.3);                       // Prima Concord
  const card = vesselHsMax({ loa: 119.9, breadth: 19.4, draft: 5.8 });                             // Cardissa (Lpp = 0,96·LOA)
  close(card.hsMaxM, 4.67); assert.ok(card.inputs.lppAssumed);
  assert.strictEqual(vesselHsMax({ lpp: 78.68, breadth: 15, draft: 4.2 }).governing, 'SAMPING');
});

test('V3: Hs SAMPING sangat sensitif terhadap GM asumsi', () => {
  const s = vesselHsMax({ lpp: 78.68, breadth: 15, draft: 4.2 }).sensitivity;
  close(s[0].hsBeamM, 6.39, 0.02); close(s[2].hsBeamM, 2.66, 0.02);
  const withGm = vesselHsMax({ lpp: 78.68, breadth: 15, draft: 4.2, gm: 1.8 });
  assert.strictEqual(withGm.inputs.gmAssumed, false);
});

test('V4: Hs maks kapal kecil di atas indikator IMO 0,04·L dan batas ROL', () => {
  const h = vesselHsMax({ lpp: 78.68, breadth: 15, draft: 4.2 });
  assert.ok(h.hsMaxM > h.imoIndicatorM);
  assert.ok(h.hsMaxM > P.profileFor({ lpp: 78.68, capacityM3: 600 }).hsAvoid * 1.5);
});

test('Nilai database (Vessel.hsMaxM) didahulukan', () => {
  const h = vesselHsMax({ lpp: 78.68, breadth: 15, draft: 4.2, hsMaxM: 2.5, hsMaxSource: 'MANUAL' });
  assert.strictEqual(h.hsMaxM, 2.5); assert.strictEqual(h.source, 'MANUAL'); close(h.formulaHsMaxM, 3.99);
});

test('Resonansi oleng butuh Tp (MSC.1/Circ.1228 §4.2.3)', () => {
  assert.strictEqual(rollResonance({ tp: null, tn: 11.5 }).status, 'NO_TP_DATA');
  assert.strictEqual(rollResonance({ tp: 11.5, tn: 11.5 }).status, 'SYNCHRONOUS_ROLL_REVIEW');
  assert.strictEqual(rollResonance({ tp: 5.8, tn: 11.5 }).status, 'PARAMETRIC_ROLL_REVIEW');
  assert.strictEqual(rollResonance({ tp: 8, tn: 11.5 }).status, 'OK');
});

test('Sumber batas Hs di VWRM: ROL / HSMAX / MIN', () => {
  const lim = P.limitsFor(P.PROFILES.P2);
  const hm = { hsMaxM: 4.0 };
  assert.strictEqual(P.applyHsLimitSource(lim, hm, 'ROL').hsAvoid, 2.0);
  assert.strictEqual(P.applyHsLimitSource(lim, hm, 'HSMAX').hsAvoid, 4.0);
  assert.strictEqual(P.applyHsLimitSource(lim, hm, 'HSMAX').hsWarn, 3.2);
  assert.strictEqual(P.applyHsLimitSource(lim, hm, 'MIN').hsAvoid, 2.0);
  const leg = { from: 'A', to: 'B', nm: 200, waypoints: [[-5, 110], [-5, 113]] };
  const v = { name: 'O', capacityM3: 600, lpp: 78.68, breadth: 15, draft: 4.2, speedKnot: 11 };
  const wx = () => ({ wave: 3.0, windKt: 10 });
  const rol = simulateLeg({ vessel: v, leg, startH: 0, weather: wx, policy: { mode: 'REV06', allowShelter: false, allowReroute: false } });
  const hs = simulateLeg({ vessel: v, leg, startH: 0, weather: wx, policy: { mode: 'REV06', hsLimitSource: 'HSMAX', allowShelter: false, allowReroute: false } });
  assert.ok(rol.stats.delayDepartureH > 0);   // Hs 3 m ≥ ROL hindari 2 m
  assert.strictEqual(hs.stats.delayDepartureH, 0); // Hs 3 m < Hs maks 3,99 m → hanya waspada
  close(hs.policy.hsMax.hsMaxM, 3.99);
});
