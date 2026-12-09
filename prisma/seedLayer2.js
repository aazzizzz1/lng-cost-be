'use strict';
require('dotenv').config();
const prisma = require('../config/db');
const { VESSEL_OPERABILITY_LIMITS, TRANSFER_ENVELOPES } = require('../services/layered/layer2Defaults');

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
  return {
    vesselOperabilityLimits: VESSEL_OPERABILITY_LIMITS.length,
    transferEnvelopes: TRANSFER_ENVELOPES.length,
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
