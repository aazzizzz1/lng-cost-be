'use strict';
/**
 * MODE B — Audit tabel Vessel (Layer 2) vs master Rev.9.2.2 (data_lngc_2022.json, 39 kapal).
 * READ-ONLY: hanya SELECT + baca JSON; TIDAK mengubah DB. (Audit item 19 — Vessel table parity.)
 *
 *   node scripts/modeB/vesselAudit.js
 *
 * Melaporkan: (a) kapal master yang HILANG di DB, (b) kapal DB di luar master (ekstra),
 * (c) deviasi per-field pada kapal yang cocok (termasuk NULL di DB padahal master punya nilai).
 * Master dibaca dari prisma/seedData/layer1/data_lngc_2022.json (byte-identik dengan Code Layer 1).
 */
const fs = require('fs');
const path = require('path');
const prisma = require('../../config/db');

const MASTER = path.join(__dirname, '..', '..', 'prisma', 'seedData', 'layer1', 'data_lngc_2022.json');

// Field DB Vessel ← master. breadth←beam; lpp fallback loa*0.95 (sama reseedVessels.js Code L1).
const NUM_FIELDS = ['capacityM3', 'speedKnot', 'draft', 'rentPerDayUSD', 'capexUSD', 'voyageTonPerDay', 'ballastTonPerDay', 'berthTonPerDay', 'loa', 'lpp', 'breadth', 'gt', 'dwt', 'borPctDay', 'pilotMDOVoyage', 'pilotMDOBallast', 'unberthFuel', 'gasConsumption', 'builtYear', 'transferRateM3H'];
const STR_FIELDS = ['propulsion', 'fuelType', 'engineTypeIMO'];
const EPS = 1e-6;

function masterToExpected(v) {
  const lpp = v.lpp != null ? v.lpp : (v.loa != null ? +(v.loa * 0.95).toFixed(2) : null);
  return {
    capacityM3: v.capacityM3, speedKnot: v.speedKnot, draft: v.draft, rentPerDayUSD: v.rentPerDayUSD, capexUSD: v.capexUSD,
    voyageTonPerDay: v.voyageTonPerDay ?? 0, ballastTonPerDay: v.ballastTonPerDay ?? 0, berthTonPerDay: v.berthTonPerDay ?? 0,
    loa: v.loa ?? null, lpp, breadth: v.beam ?? null, gt: v.gt ?? null, dwt: v.dwt ?? null,
    borPctDay: v.borPctDay ?? null, propulsion: v.propulsion || 'Mekanis', fuelType: v.fuelType || 'LNG', engineTypeIMO: v.engineTypeIMO || 'Non-LNG',
    pilotMDOVoyage: v.pilotMDOVoyage ?? 0, pilotMDOBallast: v.pilotMDOBallast ?? 0, unberthFuel: v.unberthFuel ?? 0,
    gasConsumption: v.gasConsumption ?? null, builtYear: v.builtYear ?? null, transferRateM3H: v.transferRateM3H ?? null,
  };
}

(async () => {
  const master = JSON.parse(fs.readFileSync(MASTER, 'utf8'));
  const byName = new Map(master.map((v) => [v.name, v]));
  const db = await prisma.vessel.findMany({ include: { operatingParam: true } }).catch(() => prisma.vessel.findMany());
  const dbByName = new Map(db.map((v) => [v.name, v]));

  console.log(`=== AUDIT Vessel vs master Rev.9.2.2 ===`);
  console.log(`master=${master.length} kapal · DB=${db.length} baris`);

  const missing = master.filter((v) => !dbByName.has(v.name)).map((v) => v.name);
  const extra = db.filter((v) => !byName.has(v.name)).map((v) => v.name);
  if (missing.length) console.log(`\n✗ HILANG di DB (${missing.length}): ${missing.join(', ')}`);
  if (extra.length) console.log(`\n⚠ EKSTRA di DB di luar master (${extra.length}): ${extra.join(', ')}`);

  let devVessels = 0, nullCount = 0, devCount = 0;
  console.log('\n--- Deviasi per kapal (cocok nama) ---');
  for (const v of master) {
    const row = dbByName.get(v.name); if (!row) continue;
    const exp = masterToExpected(v);
    const diffs = [];
    for (const f of NUM_FIELDS) {
      const want = exp[f], got = row[f];
      if (want == null) continue;
      if (got == null) { diffs.push(`${f}: NULL→${want}`); nullCount++; }
      else if (Math.abs(Number(got) - Number(want)) > EPS) { diffs.push(`${f}: ${got}→${want}`); devCount++; }
    }
    for (const f of STR_FIELDS) {
      const want = exp[f], got = row[f];
      if (got == null) { diffs.push(`${f}: NULL→"${want}"`); nullCount++; }
      else if (String(got) !== String(want)) { diffs.push(`${f}: "${got}"→"${want}"`); devCount++; }
    }
    if (diffs.length) { devVessels++; console.log(`  ${v.name.padEnd(22)} ${diffs.join('  |  ')}`); }
  }
  if (!devVessels) console.log('  (tidak ada deviasi — semua kapal master sudah sesuai)');

  console.log(`\nRINGKASAN: ${devVessels}/${master.length} kapal menyimpang · ${nullCount} field NULL · ${devCount} field beda nilai · ${missing.length} hilang · ${extra.length} ekstra`);
  console.log(devVessels || missing.length ? '→ Perlu reseed: node scripts/modeB/reseedVesselsFromMaster.js --apply' : '→ Vessel table sudah paritas.');
  await prisma.$disconnect();
})().catch(async (e) => { console.error('FATAL', e && e.stack ? e.stack : e); try { await prisma.$disconnect(); } catch (_) {} process.exit(1); });
