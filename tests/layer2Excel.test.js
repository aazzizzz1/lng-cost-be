'use strict';
// Unduhan Excel perhitungan Layer 2: snapshot dari run operability → workbook .xlsx (rumus) + Hasil_Kode.
const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
process.env.LAYER2_LOG = 'quiet';
const { runLayer2Operability } = require('../services/layered/tom/layer2Operability');
const L2LOG = require('../services/layered/layer2Log');
const X = require('../services/layered/layer2Excel');

const prisma = { vessel: { findMany: async () => ([{ name: 'Small LNGC', capacityM3: 7500, speedKnot: 13, transferRateM3H: 1000, borPctDay: 0.2, loa: 117 }]) } };
const l1 = {
  locations: [{ name: 'Badak NGL', type: 'terminal', latitude: 0.106, longitude: 117.48 }, { name: 'Jeranjang', type: 'plant', latitude: -8.65, longitude: 116.07 }, { name: 'Maumere', type: 'plant', latitude: -8.62, longitude: 122.21 }],
  infraPlan: [{ name: 'Jeranjang', level: 'MS3', rc: 'RC-1' }, { name: 'Maumere', level: 'MS4', rc: 'RC-3' }], criticalPoints: { cp2_site: { sites: [] } },
  shortlist: [{ vessel: 'Small LNGC', bestCostUsdMmbtu: 3.1, sc: 'SC0', topology: 'milk-run', primary: true }],
};
const base = { locations: ['Jeranjang', 'Maumere'], demand: { Jeranjang: 1.2, Maumere: 2.3 }, params: { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 5 },
  timeHorizon: { startDate: '2028-01-01', endDate: '2028-02-15' }, serviceLevelTarget: 92, layer2WeatherScenario: 'nominal', vwrmOptions: { mode: 'REV06' } };

/** Baca satu entri dari zip (cukup untuk uji). */
function unzipEntry(buf, name) {
  let off = 0;
  while (off < buf.length - 30 && buf.readUInt32LE(off) === 0x04034b50) {
    const comp = buf.readUInt32LE(off + 18), nlen = buf.readUInt16LE(off + 26), elen = buf.readUInt16LE(off + 28);
    const fname = buf.slice(off + 30, off + 30 + nlen).toString();
    const data = buf.slice(off + 30 + nlen + elen, off + 30 + nlen + elen + comp);
    if (fname === name) return zlib.inflateRawSync(data).toString();
    off += 30 + nlen + elen + comp;
  }
  return null;
}

test('Layer 2 → snapshot per kapal → workbook Excel berisi rumus simulasi + hasil kode', async () => {
  const log = L2LOG.start('uji-excel', {});
  const op = await runLayer2Operability({ base, l1, engine: { passedVessels: ['Small LNGC'], vesselFilter: { dropped: [] } }, prisma, W: null, runKey: 't', log });
  log.finish();
  assert.ok(op.results[0].excelAvailable, 'kapal punya snapshot Excel');
  assert.deepStrictEqual(X.listLayer2Excel('uji-excel').vessels, ['Small LNGC']);
  const out = await X.generateLayer2Excel('uji-excel', 'Small LNGC');
  assert.ok(out && out.buffer.slice(0, 2).toString() === 'PK');
  const wbXml = unzipEntry(out.buffer, 'xl/workbook.xml');
  for (const s of ['Input', 'Cuaca_3jam', 'Grid', 'Sim', 'TOM_Kunjungan', 'VWRM_Leg', 'KPI', 'Hasil_Kode', 'Pembanding']) assert.ok(wbXml.includes(`name="${s}"`), `sheet ${s}`);
  assert.ok(wbXml.includes('fullCalcOnLoad="1"'));
  const sim = unzipEntry(out.buffer, 'xl/worksheets/sheet7.xml');
  assert.ok(/<f t="shared" ref="[A-Z]+5:[A-Z]+\d+" si="\d+">/.test(sim), 'trace Sim memakai rumus bersama');
  const hk = unzipEntry(out.buffer, 'xl/worksheets/sheet11.xml');
  assert.ok(hk.includes('service_level'), 'Hasil_Kode terisi');
  assert.strictEqual(await X.generateLayer2Excel('tidak-ada'), null);
  // Protected View tidak menghitung rumus: KPI punya nilai cache (hasil kode) + petunjuk Enable Editing
  const kpi = unzipEntry(out.buffer, 'xl/worksheets/sheet10.xml');
  assert.ok(/<f>[^<]+<\/f><v>/.test(kpi), 'sel KPI punya nilai cache');
  assert.ok(unzipEntry(out.buffer, 'xl/worksheets/sheet1.xml').includes('Enable Editing'));
  // Playback memakai geometri rute leg (bukan garis antar sampel 3 jam)
  const pb = op.results[0].sim.playback;
  const sail = pb.vessels[0].segments.find((s) => s.type === 'SAIL');
  assert.ok(sail && sail.nominalNm > 0, 'segmen layar membawa nominalNm');
  assert.ok(pb.routes[`${sail.from}|${sail.to}`]?.waypoints.length >= 2, 'playback.routes berisi geometri leg');
  assert.ok(Array.isArray(pb.exceedActions) && pb.exceedActions.length > 0);
});

test('Rumus bersama tidak memuat rujukan sheet lain / konstanta array (membuat Excel crash)', () => {
  const { Workbook } = require('../services/layered/layer2Excel/xlsxWriter');
  const wb = new Workbook();
  const s = wb.sheet('A'); wb.sheet('B');
  s.block(1, 3, [{ c: 1, f: (r) => `B!A${r}` }, { c: 2, f: (r) => `MATCH(A${r},{1,2},0)` }, { c: 3, f: (r) => `IF(A${r}=1,"a!{b}","")` }]);
  const xml = unzipEntry(wb.toBuffer(), 'xl/worksheets/sheet1.xml');
  const shared = [...xml.matchAll(/<c r="([A-Z]+)\d+"><f t="shared"/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(shared)], ['C']);
  assert.ok(xml.includes('<c r="A3"><f>B!A3</f></c>'));
});
