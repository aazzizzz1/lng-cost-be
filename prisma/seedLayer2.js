'use strict';
require('dotenv').config();
const prisma = require('../config/db');
const { VESSEL_OPERABILITY_LIMITS, TRANSFER_ENVELOPES } = require('../services/layered/layer2Defaults');
const { exportTomLimitRows } = require('../services/layered/tom/tomLimits');

async function seedLayer2(db = prisma) {
  for (const row of VESSEL_OPERABILITY_LIMITS) {
    await db.layer2VesselOperabilityLimit.upsert({
      where: { sizeClass: row.sizeClass },
      update: row,
      create: row,
    });
  }
  for (const env of TRANSFER_ENVELOPES) {
    await db.layer2TransferEnvelope.upsert({
      where: { mode: env.mode },
      update: env,
      create: env,
    });
  }
  // TOM Rev.03.1 — batas per profil × limit set × parameter. Baris yang sudah disetujui untuk terminal target
  // (approvedForTargetTerminal = true) tidak ditimpa agar kalibrasi terminal tidak hilang saat seed ulang.
  let tomRows = 0, tomKept = 0;
  if (db.tomOperationalLimit?.upsert) {
    for (const row of exportTomLimitRows()) {
      const where = { profileId_limitSet_parameterId: { profileId: row.profileId, limitSet: row.limitSet, parameterId: row.parameterId } };
      const existing = await db.tomOperationalLimit.findUnique({ where });
      if (existing?.approvedForTargetTerminal) { tomKept++; continue; }
      await db.tomOperationalLimit.upsert({ where, update: row, create: row });
      tomRows++;
    }
  } else {
    console.warn('[Seed Layer 2] Model TomOperationalLimit belum ada di Prisma Client: jalankan prisma migrate + generate terlebih dahulu');
  }
  return {
    vesselOperabilityLimits: VESSEL_OPERABILITY_LIMITS.length,
    transferEnvelopes: TRANSFER_ENVELOPES.length,
    tomOperationalLimits: tomRows,
    tomOperationalLimitsKeptApproved: tomKept,
  };
}

if (require.main === module) {
  seedLayer2(prisma)
    .then((res) => {
      console.log('[Seed Layer 2] Selesai:', JSON.stringify(res));
      return prisma.$disconnect();
    })
    .catch((err) => {
      console.error('[Seed Layer 2] Gagal:', err.message);
      process.exitCode = 1;
      return prisma.$disconnect();
    });
}

module.exports = { seedLayer2 };
