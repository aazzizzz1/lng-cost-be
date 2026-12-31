'use strict';
// Regresi topologi Layer 2:
//  - layer2Outputs tidak crash saat ada port call TOM tertahan / profil TOM belum PASS
//    (dulu: "ReferenceError: Cannot access 'notes' before initialization" di hub-and-spoke / point-to-point)
//  - Excel perhitungan tersedia untuk point-to-point (satu workbook per lokasi tujuan) dan hub-spoke
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
process.env.LAYER2_LOG = 'quiet';
const { layer2Outputs } = require('../services/layered/layer2');
const { runLayer2Operability } = require('../services/layered/tom/layer2Operability');
const L2LOG = require('../services/layered/layer2Log');
const X = require('../services/layered/layer2Excel');

test('layer2Outputs: port call tertahan + profil belum PASS → catatan rekomendasi, bukan ReferenceError', () => {
  const cand = {
    feasible: true, primaryVessel: 'Kapal', annualUsd: 1, capexUsd: 1, opexUsdYr: 1,
    clusters: [{
      legs: [],
      inventory: [{ deliveredM3: 10, unmetM3: 0, stockoutDays: 0, serviceLevel: 1, utilisationAvg: 0.5, horizonDays: 30 }],
      tom: [
        { stop: 'Hub', opAll: 0.95, blocked: true, blockedReason: 'compatibility UNKNOWN (HOLD)', tomProfile: { compatibility: 'UNKNOWN' } },
        { stop: 'Spoke', opAll: 0.7, blocked: false, tomProfile: { compatibility: 'PASS' } },
      ],
    }],
  };
  const out = layer2Outputs(cand, { lngEnergyMmbtuPerM3: 24 }, { serviceLevelTarget: 0.9 });
  assert.match(out.recommendation, /port call TOM tertahan: Hub/);
  assert.match(out.recommendation, /profil TOM belum terverifikasi .*Hub/);
  assert.match(out.recommendation, /operabilitas terminal rendah .*Spoke/);
});

const prisma = { vessel: { findMany: async () => ([{ name: 'Small LNGC', capacityM3: 7500, speedKnot: 13, transferRateM3H: 1000, borPctDay: 0.2, loa: 117 }]) } };
const l1For = (topology) => ({
  locations: [{ name: 'Badak NGL', type: 'terminal', latitude: 0.106, longitude: 117.48 }, { name: 'Jeranjang', type: 'plant', latitude: -8.65, longitude: 116.07 }, { name: 'Maumere', type: 'plant', latitude: -8.62, longitude: 122.21 }],
  infraPlan: [{ name: 'Jeranjang', level: 'MS3', rc: 'RC-1' }, { name: 'Maumere', level: 'MS4', rc: 'RC-3' }], criticalPoints: { cp2_site: { sites: [] } },
  shortlist: [{ vessel: 'Small LNGC', bestCostUsdMmbtu: 3.1, sc: 'SC0', topology, primary: true }],
});
const baseFor = (topologyMode) => ({ topologyMode, locations: ['Jeranjang', 'Maumere'], demand: { Jeranjang: 1.2, Maumere: 2.3 }, params: { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 5 },
  timeHorizon: { startDate: '2028-01-01', endDate: '2028-02-15' }, serviceLevelTarget: 92, layer2WeatherScenario: 'nominal', vwrmOptions: { mode: 'REV06' } });
const cleanup = (id) => { for (const ext of ['log', 'excel.json', 'playback.json']) try { fs.unlinkSync(path.join(L2LOG.LOG_DIR, `${id}.${ext}`)); } catch (_) { /* abaikan */ } };

test('Point-to-point 2 lokasi → Excel per lokasi tujuan (Kapal → Lokasi), workbook valid', async () => {
  const id = `uji-p2p-${Date.now()}`;
  try {
    const log = L2LOG.start(id, {});
    const op = await runLayer2Operability({ base: baseFor('point-to-point'), l1: l1For('point-to-point'), engine: { passedVessels: ['Small LNGC'], vesselFilter: { dropped: [] } }, prisma, W: null, runKey: 't', log });
    log.finish();
    const r = op.results[0];
    assert.ok(r.excelAvailable, `Excel tersedia (catatan: ${r.excelNote || '-'})`);
    assert.deepStrictEqual(r.excelKeys, ['Small LNGC → Jeranjang', 'Small LNGC → Maumere']);
    assert.deepStrictEqual(X.listLayer2Excel(id).vessels, r.excelKeys);
    const out = await X.generateLayer2Excel(id, 'Small LNGC → Maumere');
    assert.ok(out && out.buffer.slice(0, 2).toString() === 'PK', 'xlsx terbentuk');
    assert.strictEqual(out.vessel, 'Small LNGC → Maumere');
    assert.ok(Number.isFinite(out.codeServiceLevel));
  } finally { cleanup(id); }
});

test('Hub-spoke → Excel tersedia (disimulasikan sebagai milk-run) dan Layer 2 operability tidak error', async () => {
  const id = `uji-hub-${Date.now()}`;
  try {
    const log = L2LOG.start(id, {});
    const op = await runLayer2Operability({ base: baseFor('hub-spoke'), l1: l1For('hub-spoke'), engine: { passedVessels: ['Small LNGC'], vesselFilter: { dropped: [] } }, prisma, W: null, runKey: 't', log });
    log.finish();
    const r = op.results[0];
    assert.ok(!r.error, `tanpa error simulasi (${r.error || '-'})`);
    assert.ok(r.excelAvailable, `Excel tersedia (catatan: ${r.excelNote || '-'})`);
    assert.deepStrictEqual(r.excelKeys, ['Small LNGC']);
  } finally { cleanup(id); }
});
