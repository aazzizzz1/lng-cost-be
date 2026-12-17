'use strict';
// Validasi angka kode vs dokumen sumber (Toscana SSLNG Rev.01, Toscana Conventional Rev.25, OCIMF STS 2022).
const test = require('node:test');
const assert = require('node:assert');
const { getLimitSet, PROFILES, table51 } = require('../services/layered/tom/tomLimits');
const { validateLimits, sourceReport } = require('../services/layered/tom/tomSources');
const ocimf = require('../services/layered/tom/ocimfSts');
const { resolveProfile, physicalResponse } = require('../services/layered/tom/tomProfile');
const { simulatePortCall } = require('../services/layered/tom/tomPortCallSimulator');

test('Semua batas yang tertulis di dokumen sama dengan kode (tidak ada BERBEDA)', () => {
  const v = validateLimits(getLimitSet);
  const bad = v.rows.filter((r) => r.status === 'BERBEDA' || r.status === 'TIDAK_ADA');
  assert.deepStrictEqual(bad, []);
  assert.ok(v.summary.sesuai >= 40);
});

test('Label sumber SBS-L/SBS-L-R = Rev.25 (29/10/2025), bukan Rev.26', () => {
  for (const id of ['SBS_L', 'SBS_L_R']) {
    assert.match(PROFILES[id].source, /Rev\.25/);
    assert.doesNotMatch(PROFILES[id].source, /Rev\.26/);
  }
  const hs = getLimitSet('SBS_L', 'CARGO_CESSATION').find((r) => r.parameter_id === 'hs');
  assert.deepStrictEqual(hs.ref.pages, [22, 23]);
});

test('SBS-L-R departure Hs = 2,0 m PROSEDURAL (catatan * Rev.25 §3.6)', () => {
  const hs = getLimitSet('SBS_L_R', 'DEPARTURE').find((r) => r.parameter_id === 'hs');
  assert.strictEqual(hs.threshold, 2.0);
  assert.strictEqual(hs.limit_method, 'PROCEDURAL');
  const row = table51().rows.find((r) => r.group.startsWith('DEPARTURE') && r.parameter.startsWith('Hs'));
  assert.strictEqual(row.values.SBS_L_R.value, 2.0);
  assert.ok(row.values.SBS_L_R.ref.includes('hlm. 22'));
});

test('Domain SSLNG §2.3: 7.500 m³/LOA 117 m di dalam; 2.000 m³ di luar → compatibility belum ada', () => {
  const inside = resolveProfile({ name: 'A', capacityM3: 7500, loa: 117 }, { rc: 'RC-3' });
  assert.strictEqual(inside.profileId, 'SBS_S');
  assert.strictEqual(inside.domainCheck.inside, true);
  assert.strictEqual(inside.compatibility, 'PASS');
  const out = resolveProfile({ name: 'B', capacityM3: 2000 }, { rc: 'RC-3' });
  assert.strictEqual(out.domainCheck.inside, false);
  assert.strictEqual(out.status, 'OUTSIDE_REFERENCE_DOMAIN');
  assert.strictEqual(out.compatibility, 'ASSUMED'); // unknownPolicy PROXY
  const hold = resolveProfile({ name: 'B', capacityM3: 2000 }, { rc: 'RC-3', unknownPolicy: 'HOLD' });
  assert.strictEqual(hold.compatibility, 'UNKNOWN');
  const tooLong = resolveProfile({ name: 'C', capacityM3: 8000, loa: 125 }, { rc: 'RC-3' });
  assert.strictEqual(tooLong.domainCheck.inside, false);
});

test('Domain conventional §2.3: beam 55 m di luar', () => {
  const r = resolveProfile({ name: 'L', capacityM3: 170000, loa: 300, breadth: 55 }, { rc: 'RC-3', pair: { restricted_departure_envelope: false } });
  assert.strictEqual(r.domainCheck.inside, false);
  assert.ok(r.domainCheck.items.find((i) => i.label === 'Beam').ok === false);
});

test('OCIMF: nilai tabel 23a (hlm.71) dan interpolasi', () => {
  assert.strictEqual(ocimf.thresholdFor('23a', 0, 7), 2.5);
  assert.strictEqual(ocimf.thresholdFor('23a', 90, 7), 0.7);
  assert.strictEqual(ocimf.thresholdFor('23a', 180, 15), 0.5);
  assert.strictEqual(ocimf.thresholdFor('24a', 270, 11), 0.2);
  assert.strictEqual(ocimf.thresholdFor('23a', 0, 8), 2.2); // antara 2.5 (7 s) dan 1.9 (9 s)
  assert.strictEqual(ocimf.thresholdFor('23a', 22.5, 7), 2.05); // antara 0° 2.5 dan 45° 1.6
  assert.strictEqual(ocimf.thresholdFor('23a', 0, 5), 2.5); // Tp < 7 s → kolom 7 s
});

test('OCIMF: kriteria analisis dinamis §2.1 (Hs > 0,5 & Tp > 6, atau Hs > 0,2 & Tp > 14)', () => {
  assert.strictEqual(ocimf.screeningRequired(0.6, 6.5), true);
  assert.strictEqual(ocimf.screeningRequired(0.5, 8), false);
  assert.strictEqual(ocimf.screeningRequired(0.3, 15), true);
  assert.strictEqual(ocimf.evaluate({ hs: 0.4, tp: 7 }).status, 'BELOW_SCREENING');
  assert.strictEqual(ocimf.evaluate({ hs: 1.0, tp: 9, waveDirDeg: 90, headingDeg: 0 }).status, 'EXCEED'); // beam 0.5 m
  assert.strictEqual(ocimf.evaluate({ hs: 1.0, tp: 9, waveDirDeg: 0, headingDeg: 0 }).status, 'PASS'); // haluan 1.9 m
  assert.strictEqual(ocimf.evaluate({ hs: 1.0, tp: 9 }).status, 'BEAM_RISK'); // arah tidak diketahui
});

test('OCIMF Tabel 2.2: Tp dari angin & fetch', () => {
  assert.strictEqual(ocimf.tpFromWind(20 * 0.514444, 100), 6);
  assert.strictEqual(ocimf.hsFromWind(25 * 0.514444, 50), 1.8);
});

test('WLL tali: 55% MBL baja vs 50% MBL sintetis (OCIMF §2.1 / MEG4)', () => {
  const env = { hs: 0.8, windMs: 10, currentMs: 0.4 };
  const syn = physicalResponse({ capacityM3: 7500 }, env, 'SBS_S');
  const steel = physicalResponse({ capacityM3: 7500, mooringLineType: 'STEEL' }, env, 'SBS_S');
  assert.strictEqual(syn.wllPct, 0.5); assert.strictEqual(steel.wllPct, 0.55);
  assert.ok(steel.U_M < syn.U_M);
});

test('Port call SBS: OCIMF STOP menghentikan transfer saat beam sea, ADVISORY hanya mencatat', () => {
  const v = { name: 'S', capacityM3: 7500, loa: 117 };
  const prof = resolveProfile(v, { rc: 'RC-3' });
  // Hs lokal 0.9 m (MS6 faktor 1.0), Tp 6.5 s (di bawah start SBS-S 7 s; ambang OCIMF beam 0.7 m), gelombang dari samping
  const weather = (tH) => ({ hs: tH >= 12 && tH < 18 ? 0.9 : 0.4, tp: 6.5, windKt: 8, waveDirDeg: 90, windDirDeg: 90, currentDirDeg: 90 });
  const base = { vessel: v, profile: prof, arrivalH: 0, volumeM3: 6000, qEffM3h: 300, weather, site: { level: 'MS6', headingDeg: 0 } };
  const adv = simulatePortCall({ ...base, options: { ocimfCheck: 'ADVISORY' } });
  const stop = simulatePortCall({ ...base, options: { ocimfCheck: 'STOP' } });
  assert.ok(adv.ocimf.exceedH > 0);
  assert.strictEqual(adv.stats.ocimfStops, 0);
  assert.ok(stop.stats.ocimfStops >= 1);
  assert.ok(stop.portStayH > adv.portStayH);
  const fix = simulatePortCall({ ...base, profile: resolveProfile(v, { rc: 'RC-1' }) });
  assert.strictEqual(fix.ocimf, null); // fixed jetty: OCIMF STS tidak berlaku
});

test('sourceReport lengkap untuk UI', () => {
  const r = sourceReport(getLimitSet);
  assert.ok(r.documents.find((d) => d.id === 'TOSCANA_CONV_R25' && d.pages === 118));
  assert.ok(r.revisions.length >= 7);
  assert.deepStrictEqual(r.clauses.SSLNG_3_6.pages, [23, 24]);
});
