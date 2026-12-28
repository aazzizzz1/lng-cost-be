'use strict';
/**
 * MODE B — Reseed tabel Vessel (Layer 2) dari master Rev.9.2.2 (data_lngc_2022.json, 39 kapal).
 * NON-DESTRUKTIF: upsert BY NAME (update bila ada, create bila belum) — TIDAK deleteMany (tak merusak FK
 * SpatialRouteCache/UkcAssessment/PortCallPlan, dan tak menghapus baris ekstra non-master).
 * Memperbaiki NULL/deviasi field BBM Rev.9.2.2 (borPctDay, transferRateM3H, engineTypeIMO, fuelType, loa, dll.)
 * yang membuat spec kapal Layer 2 salah. (Audit item 19.)
 *
 *   node scripts/modeB/reseedVesselsFromMaster.js            # DRY-RUN (hanya tampilkan rencana, tak menulis)
 *   node scripts/modeB/reseedVesselsFromMaster.js --apply    # TULIS ke DB (upsert 39 kapal)
 *
 * Catatan: field L1-khusus Code L1 (basisDayaUtama/hasReliquefaction/borSource/benchmarkDataTag) TIDAK ada di
 * skema Vessel lng-cost-be → sengaja diabaikan. operatingParam/weatherLimit tidak disentuh (atribut L2 terpisah).
 */
const fs = require('fs');
const path = require('path');
const prisma = require('../../config/db');

const MASTER = path.join(__dirname, '..', '..', 'prisma', 'seedData', 'layer1', 'data_lngc_2022.json');
const APPLY = process.argv.includes('--apply');

function mapVessel(v) {
  const lpp = v.lpp != null ? v.lpp : (v.loa != null ? +(v.loa * 0.95).toFixed(2) : null);
  return {
    name: v.name,
    capacityM3: v.capacityM3, speedKnot: v.speedKnot, draft: v.draft,
    rentPerDayUSD: v.rentPerDayUSD, capexUSD: v.capexUSD ?? null,
    voyageTonPerDay: v.voyageTonPerDay ?? 0, ballastTonPerDay: v.ballastTonPerDay ?? 0, berthTonPerDay: v.berthTonPerDay ?? 0,
    loa: v.loa ?? null, lpp, breadth: v.beam ?? null, gt: v.gt ?? null, dwt: v.dwt ?? null,
    borPctDay: v.borPctDay ?? null, propulsion: v.propulsion || 'Mekanis',
    fuelType: v.fuelType || 'LNG', engineTypeIMO: v.engineTypeIMO || 'Non-LNG',
    pilotMDOVoyage: v.pilotMDOVoyage ?? 0, pilotMDOBallast: v.pilotMDOBallast ?? 0, unberthFuel: v.unberthFuel ?? 0,
    gasConsumption: v.gasConsumption ?? null, builtYear: v.builtYear ?? null, transferRateM3H: v.transferRateM3H ?? null,
  };
}

(async () => {
  const master = JSON.parse(fs.readFileSync(MASTER, 'utf8'));
  const existing = new Set((await prisma.vessel.findMany({ select: { name: true } })).map((v) => v.name));
  console.log(`=== RESEED Vessel dari master Rev.9.2.2 (${master.length} kapal) ===`);
  console.log(APPLY ? 'MODE: --apply (MENULIS ke DB)\n' : 'MODE: DRY-RUN (tak menulis; tambah --apply untuk eksekusi)\n');

  let upd = 0, cre = 0;
  for (const v of master) {
    const data = mapVessel(v);
    const isNew = !existing.has(v.name);
    if (APPLY) {
      await prisma.vessel.upsert({
        where: { name: v.name },
        update: data,
        create: { ...data, withBulb: true, portCostLTP: 0, portCostDelay: 0, portCostPerLocation: 0, eligibleForOptimization: true },
      });
    }
    isNew ? cre++ : upd++;
    console.log(`  ${isNew ? '＋create' : '↻update'} ${v.name.padEnd(22)} cap=${data.capacityM3} bor=${data.borPctDay} xfer=${data.transferRateM3H} fuel=${data.fuelType}/${data.engineTypeIMO}`);
  }

  const extra = [...existing].filter((n) => !master.some((v) => v.name === n));
  if (extra.length) console.log(`\n⚠ ${extra.length} baris EKSTRA di DB dibiarkan (non-destruktif): ${extra.join(', ')}\n  (bila ingin dikecualikan dari optimasi, set eligibleForOptimization=false — putuskan manual)`);

  console.log(`\n${APPLY ? 'SELESAI' : 'RENCANA'}: ${upd} update + ${cre} create = ${master.length} kapal master.`);
  if (!APPLY) console.log('Jalankan ulang dengan --apply untuk menerapkan. Lalu verifikasi: node scripts/modeB/vesselAudit.js');
  await prisma.$disconnect();
})().catch(async (e) => { console.error('FATAL', e && e.stack ? e.stack : e); try { await prisma.$disconnect(); } catch (_) {} process.exit(1); });
