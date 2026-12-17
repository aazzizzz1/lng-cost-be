'use strict';
// Cuaca tenang tidak boleh menghasilkan "tunda cuaca": nominal port call = hasil state machine pada cuaca tenang.
// (Sebelumnya ramp-up/down dihitung waktu penuh tanpa transfer dan langkah transfer terakhir dibulatkan 0,5 jam,
//  sehingga kapal kecil tampak tertunda ~1,2 jam/call walau semua gate PASS.)
const test = require('node:test');
const assert = require('node:assert');
const { simulatePortCall } = require('../services/layered/tom/tomPortCallSimulator');
const { resolveProfile } = require('../services/layered/tom/tomProfile');

const calm = () => ({ hs: 0.2, tp: 4, windMs: 3, currentMs: 0.1, waveDirDeg: 0, windDirDeg: 0, visibilityNm: 10 });

for (const [name, vessel, volume, q, rc] of [
  ['Oizmendi 600 m³', { name: 'Oizmendi', capacityM3: 600, lpp: 78.68, loa: 79.99, breadth: 15, draft: 4.2, transferRateM3H: 90 }, 540, 90, 'RC-1'],
  ['LNGC 7.5k', { name: 'Small LNGC 7.5k', capacityM3: 7500, transferRateM3H: 1000 }, 6750, 800, 'RC-1'],
  ['LNGC 30k', { name: 'Mid LNGC 30k', capacityM3: 30000, transferRateM3H: 3000 }, 27000, 2500, 'RC-2'],
]) {
  test(`Port call cuaca tenang tanpa tunda semu — ${name}`, () => {
    const prof = resolveProfile(vessel, { rc });
    const pc = simulatePortCall({ vessel, profile: prof, arrivalH: 0, volumeM3: volume, qEffM3h: q, weather: calm, site: { level: 'MS1' } });
    assert.ok(!pc.aborted, 'tidak abort');
    assert.ok(Math.abs(pc.transferredM3 - volume) < 1, `volume terkirim ${pc.transferredM3}`);
    assert.ok(pc.weatherDelayH < 0.05, `tunda cuaca tenang ${pc.weatherDelayH} j`);
  });
}
