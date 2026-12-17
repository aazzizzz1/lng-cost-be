'use strict';
// VWRM Rev.06 (koreksi v6) + deret cuaca Copernicus 3 jam dari PostgreSQL.
const test = require('node:test');
const assert = require('node:assert');
const P = require('../services/layered/tom/vwrmPolicy');
const { simulateLeg } = require('../services/layered/tom/vwrmEngine');
const { loadCopernicusSeries, analogMs } = require('../services/layered/tom/copernicusSeries');
const { createWeatherProvider } = require('../services/layered/tom/weatherProvider');

const leg = { from: 'A', to: 'B', nm: 300, waypoints: [[-5, 110], [-5, 115]] };
const ship = (o) => ({ name: 'X', capacityM3: 7500, lpp: 111.2, speedKnot: 13, ...o });
const flat = (hs, windKt) => () => ({ wave: hs, windKt, source: 'test' });

test('K1: profil berbasis LPP menghapus kontradiksi kapasitas Rev.06', () => {
  assert.strictEqual(P.profileFor({ capacityM3: 600, lpp: 78.68 }).profileId, 'P2'); // Oizmendi: Rev.06 P1
  assert.strictEqual(P.profileFor({ capacityM3: 600, lpp: 78.68 }, { basis: 'CAPACITY' }).profileId, 'P1');
  assert.strictEqual(P.profileFor({ capacityM3: 18928, lpp: 124 }).profileId, 'P4'); // AMAN SENDAI: Rev.06 P5
  assert.strictEqual(P.profileFor({ capacityM3: 10000, lpp: 127.16 }).profileId, 'P4'); // Norgas Innovation
  assert.strictEqual(P.profileFor({ capacityM3: 6500 }).basis, 'CAPACITY_FALLBACK'); // Cardissa tanpa LPP
  assert.strictEqual(P.profileFor({ capacityM3: 7500, loa: 117 }).basis, 'LOA');
});

test('Zona Rev.06 §6.1: komparator ≥ dan logika OR', () => {
  const lim = P.limitsFor(P.PROFILES.P4);
  assert.strictEqual(P.zoneOf({ hs: 2.49, windKt: 10, lim }), 'Z0');
  assert.strictEqual(P.zoneOf({ hs: 2.5, windKt: 10, lim }), 'Z2');
  assert.strictEqual(P.zoneOf({ hs: 1.0, windKt: 21, lim }), 'Z3');
  assert.strictEqual(P.zoneOf({ hs: 3.0, windKt: 0, lim }), 'Z3');
  assert.strictEqual(P.zoneOf({ hs: NaN, windKt: 5, lim }), 'UNKNOWN');
  const rv = P.limitsFor(P.PROFILES.P4, { windAvoid: 'REVIEW_ONLY' });
  assert.strictEqual(P.zoneOf({ hs: 1.0, windKt: 25, lim: rv }), 'Z2'); // K2: angin hanya RESTRICTED
});

test('Skenario S0–S4', () => {
  assert.strictEqual(P.limitsFor(P.PROFILES.P4, { scenario: 'S0' }), null);
  assert.strictEqual(P.limitsFor(P.PROFILES.P6, { scenario: 'S1' }).hsAvoid, 3.0);
  assert.strictEqual(P.limitsFor(P.PROFILES.P4, { scenario: 'S3' }).hsAvoid, 2.5);
  assert.strictEqual(P.limitsFor(P.PROFILES.P4, { scenario: 'S4' }).hsAvoid, 3.5);
});

test('K3: 8 dari 17 baris FP minimum Rev.06 melewati batas kecuraman DNV-RP-C205', () => {
  assert.strictEqual(P.maxPhysicalHs(5), 2.6);
  assert.strictEqual(P.maxPhysicalHs(7), 5.1);
  const bad = P.validateFpTable().filter((r) => !r.physical).map((r) => r.vessel);
  assert.strictEqual(bad.length, 8);
  assert.ok(bad.includes('Prima Concord') && bad.includes('Oizmendi') && !bad.includes('Mozah reference'));
});

test('Rev.06 leg: Hs ≥ avoid di semua rute → WAIT_DEPARTURE, lalu DEPART saat reda', () => {
  const wx = (tH) => (tH < 24 ? { wave: 5.0, windKt: 15 } : { wave: 1.0, windKt: 10 });
  const r = simulateLeg({ vessel: ship(), leg, startH: 0, weather: wx, policy: { mode: 'REV06' } });
  const modes = r.events.map((e) => e.mode);
  assert.strictEqual(modes[0], 'WAIT_DEPARTURE');
  assert.ok(modes.includes('DEPART'));
  assert.ok(r.stats.delayDepartureH >= 21);
  assert.strictEqual(r.policy.profile.profileId, 'P4');
});

test('Rev.06 leg: badai di tengah rute → REROUTE/SEEK_SHELTER → RESUME, kecepatan tidak pernah 0 di laut', () => {
  const wx = (tH, lat, lon) => (tH > 6 && tH < 30 && lon > 112 ? { wave: 5, windKt: 35 } : { wave: 0.8, windKt: 10 });
  const r = simulateLeg({ vessel: ship(), leg, startH: 0, weather: wx, policy: { mode: 'REV06' } });
  const modes = r.events.map((e) => e.mode);
  assert.ok(modes.includes('SEEK_SHELTER') || modes.includes('REROUTE'));
  assert.ok(r.track.filter((p) => p.mode !== 'SHELTER').every((p) => p.speedKt > 0));
  assert.ok(r.zoneH.Z3 > 0);
});

test('Rev.06 leg: tanpa shelter → CONTINGENCY (Z4), bukan berhenti', () => {
  const r = simulateLeg({ vessel: ship(), leg, startH: 0, weather: (tH) => (tH > 3 ? { wave: 3.4, windKt: 15 } : { wave: 0.5, windKt: 5 }), policy: { mode: 'REV06', allowShelter: false, allowReroute: false } });
  assert.ok(r.stats.contingencyH > 0);
  assert.ok(r.events.some((e) => e.mode === 'CONTINGENCY'));
});

test('S0 (speed loss saja) tidak pernah shelter/reroute; LEGACY tetap memakai kelas ukuran', () => {
  const r0 = simulateLeg({ vessel: ship(), leg, startH: 0, weather: flat(3.5, 25), policy: { mode: 'REV06', scenario: 'S0' } });
  assert.strictEqual(r0.stats.shelters + r0.stats.reroutes + r0.stats.delayDepartureH, 0);
  const lg = simulateLeg({ vessel: ship(), leg, startH: 0, weather: flat(1, 10) });
  assert.strictEqual(lg.policy, undefined);
});

// ── Copernicus 3 jam (mock PostgreSQL) ──
function mockDb({ frames }) {
  const g = { lat: [-5, -5, -5], lon: [110, 112.5, 115] };
  const gridSvc = { ensureGrid: async () => g, nearestSeaCell: (lat, lon) => (lon < 111.25 ? 0 : lon < 113.75 ? 1 : 2) };
  const enc = (v) => (v < 0 ? v + 65536 : v);
  const prisma = {
    weatherGridFrame: { groupBy: async () => [{ kind: 'history', _min: { timestamp: new Date('2020-01-01T00:00:00Z') }, _max: { timestamp: new Date('2025-12-31T21:00:00Z') }, _count: { _all: 1 } }, { kind: 'forecast', _min: { timestamp: new Date('2026-12-15T00:00:00Z') }, _max: { timestamp: new Date('2026-12-25T00:00:00Z') }, _count: { _all: 1 } }] },
    weatherForecast3h: { findMany: async () => [] },
    async $queryRawUnsafe(sql, from, to) {
      const idx = [...sql.matchAll(/get_byte\("wave", (\d+)\) \+/g)].map((m) => Number(m[1]) / 2);
      const a = Date.parse(from), b = Date.parse(to);
      return frames.filter((f) => f.t >= a && f.t <= b).map((f) => {
        const row = { timestamp: new Date(f.t), kind: f.kind };
        idx.forEach((cell, k) => { row[`w${k}`] = enc(Math.round(f.wave(cell) * 100)); row[`s${k}`] = enc(Math.round(f.windMs(cell) * 10)); });
        return row;
      });
    },
  };
  return { prisma, gridSvc };
}

test('Copernicus: frame aktual dipakai bila ada, analog tahun history untuk slot masa depan', async () => {
  const frames = [];
  const t0 = Date.parse('2026-12-15T00:00:00Z');
  for (let k = 0; k < 8; k++) frames.push({ t: t0 + k * 3 * 3600e3, kind: 'forecast', wave: (c) => 1 + c, windMs: () => 5 });
  // analog 2025: tanggal & jam sama
  for (let k = 0; k < 40; k++) frames.push({ t: Date.parse('2025-12-15T00:00:00Z') + k * 3 * 3600e3, kind: 'history', wave: () => 2.2, windMs: () => 8 });
  const { prisma, gridSvc } = mockDb({ frames });
  const s = await loadCopernicusSeries({ prisma, gridSvc, points: [[-5, 110], [-5, 115]], startDate: '2026-12-15T00:00:00Z', hours: 96 });
  assert.ok(s);
  const a = s.sample(0, -5, 115);
  assert.strictEqual(a.source, 'copernicus-forecast');
  assert.ok(Math.abs(a.wave - 3) < 1e-6); // sel 2 → 1 + 2
  assert.ok(Math.abs(a.windKt - 5 * 1.94384) < 1e-3);
  const b = s.sample(60, -5, 110);
  assert.strictEqual(b.source, 'copernicus-analog');
  assert.ok(Math.abs(b.wave - 2.2) < 1e-6);
  const d = s.describe();
  assert.deepStrictEqual(d.analogYears, [2025]);
  assert.deepStrictEqual(d.tables, ['WeatherGridFrame', 'WeatherGridCell', 'WeatherForecast3h']);
  const wx = createWeatherProvider({ startDate: '2026-12-15T00:00:00Z', series: s });
  assert.strictEqual(wx.sample(3, -5, 115).source, 'copernicus-forecast');
  assert.strictEqual(wx.describe().mode, 'copernicus-3h');
});

test('Analog: tahun ke-2 horizon memakai tahun history sebelumnya; 29 Feb aman', () => {
  assert.strictEqual(new Date(analogMs(Date.parse('2028-03-01T06:00:00Z'), 2028, 2025, 2007)).toISOString(), '2025-03-01T06:00:00.000Z');
  assert.strictEqual(new Date(analogMs(Date.parse('2029-03-01T06:00:00Z'), 2028, 2025, 2007)).toISOString(), '2024-03-01T06:00:00.000Z');
  assert.strictEqual(new Date(analogMs(Date.parse('2028-02-29T00:00:00Z'), 2028, 2025, 2007)).toISOString(), '2025-02-28T00:00:00.000Z');
});

test('Tanpa tabel grid → null (provider memakai klimatologi dan menandainya)', async () => {
  assert.strictEqual(await loadCopernicusSeries({ prisma: {}, gridSvc: null, points: [[0, 0]], startDate: '2026-01-01', hours: 24 }), null);
});
