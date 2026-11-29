'use strict';
const prisma = require('../../config/db');

async function getVesselFuelProvenance(vesselName, db = prisma) {
  if (typeof vesselName !== 'string' || !vesselName.trim() || vesselName.length > 1000) {
    throw Object.assign(new Error('Nama kapal wajib diisi'), { statusCode: 400 });
  }
  const vessel = await db.vessel.findUnique({
    where: { name: vesselName.trim() },
    select: {
      name: true, capacityM3: true, voyageTonPerDay: true, ballastTonPerDay: true, berthTonPerDay: true,
      operatingParam: { select: {
        vesselName: true, fuelType: true, engineTypeImo: true, gasConsumptionTDay: true,
        pilotMdoVoyageTDay: true, pilotMdoBallastTDay: true, manoeuvreFuelTCall: true, borPctDay: true,
        sourceFile: true, sourceSheet: true, sourceRow: true,
      } },
    },
  });
  if (!vessel) throw Object.assign(new Error('Kapal tidak ditemukan'), { statusCode: 404 });
  const sourceRecord = vessel.operatingParam?.sourceFile
    ? await db.supplyChainSourceFile.findUnique({
      where: { fileName: vessel.operatingParam.sourceFile },
      select: { fileName: true, sha256: true, importedAt: true },
    }) : null;
  const fields = ['gasConsumptionTDay', 'pilotMdoVoyageTDay', 'pilotMdoBallastTDay', 'manoeuvreFuelTCall', 'borPctDay'];
  return {
    status: 'UNKNOWN', vessel, sourceRecord,
    missingOperatingFields: fields.filter((field) => vessel.operatingParam?.[field] == null),
    note: 'Nilai katalog dan referensi workbook bukan pengukuran aktual; unit, basis operasi, identitas kapal fisik dan masa berlaku belum diverifikasi.',
  };
}

module.exports = { getVesselFuelProvenance };
