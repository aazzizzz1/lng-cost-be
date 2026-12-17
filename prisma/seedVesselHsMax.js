/* eslint-disable no-console */
// Isi Vessel.hsMaxM & Vessel.rollPeriodS dari rumus sederhana (Hs_Max_LNGC_Rumus_Sederhana.xlsx), Grade D.
// Hanya mengisi kapal yang hsMaxSource-nya kosong atau FORMULA_XLSX_GRADE_D; nilai MANUAL / VESSEL_STUDY tidak disentuh.
// Pemakaian: node prisma/seedVesselHsMax.js [--dry]
const { PrismaClient } = require('@prisma/client');
const { vesselHsMax } = require('../services/layered/tom/vesselHsMax');

(async () => {
  const prisma = new PrismaClient();
  const dry = process.argv.includes('--dry');
  const rows = await prisma.vessel.findMany();
  let n = 0;
  for (const v of rows) {
    if (v.hsMaxSource && v.hsMaxSource !== 'FORMULA_XLSX_GRADE_D') continue;
    const r = vesselHsMax({ ...v, hsMaxM: null });
    if (!r) { console.log(`- ${v.name}: dimensi (Lpp/LOA, B, T) belum lengkap, dilewati`); continue; }
    console.log(`${dry ? '[dry] ' : ''}${v.name}: Hs maks ${r.hsMaxM} m (${r.governing}), Tn ${r.rollPeriodS} s${r.inputs.gmAssumed ? ', GM asumsi 0,08B' : ''}`);
    if (!dry) await prisma.vessel.update({ where: { id: v.id }, data: { hsMaxM: r.hsMaxM, rollPeriodS: r.rollPeriodS, hsMaxSource: 'FORMULA_XLSX_GRADE_D' } });
    n++;
  }
  console.log(`${n} kapal ${dry ? 'akan diisi' : 'diisi'}.`);
  await prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
