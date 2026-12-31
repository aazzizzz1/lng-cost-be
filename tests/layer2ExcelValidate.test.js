'use strict';
// Skrip validasi Excel: engine kode dijalankan dengan input & cuaca workbook (tanpa DB).
const test = require('node:test');
const assert = require('node:assert');
const { run, toTsv } = require('../scripts/layer2ExcelValidate');

const input = {
  start_date: '2028-01-01', horizon_days: 40, sl_target: 0.92, v_name: 'Uji', v_cap: 7500, v_speed: 15, v_rate: 1000, v_bor: 0.15, v_lpp: 111,
  v_limits_mode: 'AUTO', v_transit_hs: 3, v_transit_wind: 21, v_vwrm_profile: 'P4', fill_pct: 0.98, unpump_pct: 0.05, maint_days: 2,
  vw_scenario: 'S2', vw_basis: 'LPP', vw_wind_avoid: 'AVOID', vw_action: 'AUTO', vw_maneuver: 0.5, n_sites: 2,
  loc_name: ['T', 'A', 'B', 'C'], loc_lat: [-2, -8, -8.5, -8], loc_lon: [133, 124, 122, 120], loc_demand_bbtud: [0, 9, 12, 0], loc_tank_m3: [0, 15000, 15000, 0],
  loc_init_pct: [0.98, 0.98, 0.98, 0.98], loc_profile: ['FIX_D', 'SBS_S', 'FIX_D', 'FIX_D'], loc_rc: ['RC1', 'RC2', 'RC1', 'RC1'], loc_level: ['MS2', 'MS3', 'MS3', 'MS3'],
  loc_current: [0.3, 0.3, 0.3, 0.3], loc_qshore: [null, null, null, null], leg_nm: [600, 160, 0, 700],
};
// 8 titik × (Hs, angin); badai di titik laut S01 pada hari ke-10
const weather = Array.from({ length: 70 * 8 }, (_, i) => Array.from({ length: 16 }, (_, k) => (k % 2 === 0 ? (k === 8 && i >= 80 && i < 96 ? 3.5 : 0.4) : (k === 9 && i >= 80 && i < 96 ? 18 : 8))));

test('Validasi Excel: engine kode berjalan dengan cuaca per lokasi/leg dan profil TOM paksa', async () => {
  const { meta, sim } = await run(input, weather);
  assert.strictEqual(meta.K, 2);
  assert.ok(sim.tomCalls.length > 3 && sim.vwrmLegs.length > 3);
  assert.strictEqual(sim.sites.find((s) => s.name === 'A').profileId, 'SBS_S', 'profil lokasi dari workbook dipakai');
  // waktu kapal tidak dibulatkan → leg berikut mulai tepat di waktu berangkat mentah
  const legs = sim.vwrmLegs;
  assert.ok(legs.every((l) => Number.isFinite(l.startH) && l.endH >= l.startH));
  const tsv = toTsv(meta, sim).split('\n');
  assert.ok(tsv[0].startsWith('kunci\tnilai'));
  assert.ok(tsv.some((l) => l.startsWith('service_level\t')));
});
