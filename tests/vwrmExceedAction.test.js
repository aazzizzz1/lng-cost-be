'use strict';
// Respons pilihan pengguna bila Hs/angin melewati batas hindari VWRM (exceedAction).
const test = require('node:test');
const assert = require('node:assert');
const { simulateLeg } = require('../services/layered/tom/vwrmEngine');

const ship = () => ({ name: 'Uji', capacityM3: 30000, lpp: 160, loa: 170, breadth: 28, draft: 8, speedKnot: 14 });
const leg = { from: 'A', to: 'B', nm: 300, fromPos: [-6, 110], toPos: [-6, 115] };
// Badai di tengah pelayaran (jam 6–18), tenang di awal (kapal sudah berangkat)
const storm = (tH) => (tH > 6 && tH < 18 ? { wave: 4.6, windKt: 30, source: 'test' } : { wave: 0.8, windKt: 8, source: 'test' });
const run = (exceedAction) => simulateLeg({ vessel: ship(), leg, startH: 0, weather: storm, policy: { mode: 'REV06', exceedAction } });

test('MANEUVER: tanpa shelter/reroute, kecepatan diturunkan tetapi tidak berhenti', () => {
  const r = run('MANEUVER');
  assert.strictEqual(r.stats.shelters, 0);
  assert.strictEqual(r.stats.reroutes, 0);
  assert.ok(r.stats.maneuverH > 0);
  assert.ok(r.events.some((e) => e.mode === 'MANEUVER'));
  assert.ok(r.track.every((p) => p.mode === 'SHELTER' || p.speedKt > 0));
});

test('SHELTER: berlindung, tanpa reroute', () => {
  const r = run('SHELTER');
  assert.ok(r.stats.shelters >= 1);
  assert.strictEqual(r.stats.reroutes, 0);
  assert.ok(r.events.some((e) => e.mode === 'SEEK_SHELTER') && r.events.some((e) => e.mode === 'RESUME'));
});

test('WAIT: badai sebelum berangkat → tunda berangkat, bukan reroute', () => {
  const r = simulateLeg({ vessel: ship(), leg, startH: 0, weather: (tH) => (tH < 12 ? { wave: 4.6, windKt: 30, source: 'test' } : { wave: 0.8, windKt: 8, source: 'test' }), policy: { mode: 'REV06', exceedAction: 'WAIT' } });
  assert.ok(r.stats.delayDepartureH > 0);
  assert.strictEqual(r.stats.reroutes, 0);
});

test('AUTO tetap memakai urutan Rev.06 (event tercatat dengan catatan)', () => {
  const r = run('AUTO');
  assert.ok(r.events.length > 0);
  assert.ok(r.events.every((e) => typeof e.tH === 'number'));
});
