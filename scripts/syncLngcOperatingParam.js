'use strict';
// Moves LngcOperatingParam between databases by vessel NAME (vessel ids differ between databases).
//   node scripts/syncLngcOperatingParam.js export lngc_operating_param.json    (source database = DATABASE_URL in .env)
//   node scripts/syncLngcOperatingParam.js import lngc_operating_param.json    (target database; run AFTER node prisma/seedLayer1.js)
// import: upserts each parameter row by vesselName and links it to the Vessel with the same name; rows whose vessel does not exist are reported.
const fs = require('fs');
const path = require('path');
const prisma = require('../config/db');

(async () => {
  const [mode, fileArg] = process.argv.slice(2);
  if (!['export', 'import'].includes(mode) || !fileArg) {
    console.error('Usage: node scripts/syncLngcOperatingParam.js <export|import> <file.json>');
    process.exit(1);
  }
  const file = path.resolve(process.cwd(), fileArg);

  if (mode === 'export') {
    const rows = await prisma.lngcOperatingParam.findMany({ include: { vessel: { select: { name: true } } }, orderBy: { vesselName: 'asc' } });
    const out = rows.map(({ id, vesselId, vessel, ...rest }) => ({ ...rest, linkedVesselName: vessel?.name || null }));
    fs.writeFileSync(file, JSON.stringify(out, null, 1));
    console.log(`Exported ${out.length} rows (${out.filter((r) => r.linkedVesselName).length} linked to a vessel) -> ${file}`);
  } else {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    const vessels = new Map((await prisma.vessel.findMany({ select: { id: true, name: true } })).map((v) => [v.name, v.id]));
    let upserted = 0;
    const problems = [];
    for (const { linkedVesselName, createdAt, ...data } of rows) {
      const vesselId = linkedVesselName ? vessels.get(linkedVesselName) ?? null : null;
      if (linkedVesselName && vesselId == null) problems.push(`${data.vesselName}: vessel "${linkedVesselName}" tidak ada di database ini`);
      try {
        // a vesselId can be linked to one row only; free it first if another parameter row holds it
        if (vesselId != null) await prisma.lngcOperatingParam.updateMany({ where: { vesselId, NOT: { vesselName: data.vesselName } }, data: { vesselId: null } });
        await prisma.lngcOperatingParam.upsert({
          where: { vesselName: data.vesselName },
          update: { ...data, vesselId },
          create: { ...data, vesselId, ...(createdAt ? { createdAt: new Date(createdAt) } : {}) },
        });
        upserted++;
      } catch (e) {
        problems.push(`${data.vesselName}: ${e.message.split('\n').pop()}`);
      }
    }
    await prisma.$executeRawUnsafe(`UPDATE "SupplyChainDataVersion" SET "version" = "version" + 1, "seededAt" = NOW(), "note" = 'sync LngcOperatingParam' WHERE "id" = 1`);
    console.log(`Imported ${upserted}/${rows.length} rows.`);
    if (problems.length) console.log('Perlu dicek:\n - ' + problems.join('\n - '));
  }
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
