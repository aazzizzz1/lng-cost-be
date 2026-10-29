'use strict';
// Impor data CAPEX/modul/LNGC dari "All Database Supply Chain.xlsx" ke Prisma (dipakai hanya saat impor, bukan saat runtime).
// Idempotent. Kurs IDR->USD: env IDR_PER_USD (default 16000).
require('dotenv').config();
const path = require('path');
const ExcelJS = require('exceljs');
const prisma = require('../config/db');

const FILE = path.join(__dirname, '..', '..', 'flowchart-dataproject', 'All Database Supply Chain.xlsx');
const FX = Number(process.env.IDR_PER_USD) || 16000;

const raw = (ws, addr) => {
  const v = ws.getCell(addr).value;
  if (v && typeof v === 'object') return 'result' in v ? v.result : (v.richText ? v.richText.map((t) => t.text).join('') : v.text ?? null);
  return v ?? null;
};
const num = (ws, addr) => { const v = raw(ws, addr); const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(n) ? n : null; };
const txt = (ws, addr) => { const v = raw(ws, addr); return v == null ? null : String(v).trim(); };
const firstNum = (ws, addr) => { const m = /[\d.]+/.exec(String(raw(ws, addr) ?? '')); return m ? parseFloat(m[0]) : null; };

async function upsertCurve(dataset, series, label, x, xUnit, y, yUnit, basisYear, note) {
  await prisma.capexCurvePoint.upsert({
    where: { dataset_series_x_label: { dataset, series, x, label } },
    update: { y, xUnit, yUnit, basisYear, note },
    create: { dataset, series, label, x, y, xUnit, yUnit, basisYear, note },
  });
}

async function main() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(FILE);
  const counts = {};

  // ---- ORU: reset curve (B:C), reference plants (E:G), SENA module combinations (L:R)
  const oru = wb.getWorksheet('ORU');
  let n = 0;
  for (let r = 4; r <= 40; r++) {
    const cap = num(oru, `B${r}`), idr = num(oru, `C${r}`);
    if (cap == null || idr == null) continue;
    await upsertCurve('ORU_RESET', 'primary', '', cap, 'MMSCFD', idr, 'IDR', 2025, 'CAPEX reset 2025, IKK 100%');
    const d = { plantName: `ORU Reset ${cap} MMSCFD (2025)`, fixCapexUSD: idr / FX, capexIdr: idr, province: 'IKK100', capacityValue: cap, unit: 'MMSCFD', year: 2025, basisNote: 'ORU CAPEX Reset 2025 (IKK 100%)' };
    await prisma.oruCapex.upsert({ where: { plantName: d.plantName }, update: d, create: d });
    n++;
  }
  counts.oruReset = n; n = 0;
  for (let r = 3; r <= 20; r++) {
    const name = txt(oru, `E${r}`), cap = num(oru, `F${r}`), idr = num(oru, `G${r}`);
    if (!name || cap == null || idr == null) continue;
    await upsertCurve('ORU_PLANT', 'primary', name, cap, 'MMSCFD', idr, 'IDR', 2025, 'Plant referensi');
    const d = { plantName: `${name} (Reset 2025)`, fixCapexUSD: idr / FX, capexIdr: idr, province: 'IKK100', capacityValue: cap, unit: 'MMSCFD', year: 2025, basisNote: 'Plant referensi, CAPEX reset 2025 (IKK 100%)' };
    await prisma.oruCapex.upsert({ where: { plantName: d.plantName }, update: d, create: d });
    n++;
  }
  counts.oruPlants = n; n = 0;
  for (let r = 4; r <= 40; r++) {
    const cap = num(oru, `L${r}`), idr = num(oru, `R${r}`);
    if (cap == null || idr == null) continue;
    const d = {
      moduleSet: txt(oru, `M${r}`), vaporizer: txt(oru, `N${r}`), pumpPower: txt(oru, `O${r}`),
      totalPumps: Math.round(num(oru, `P${r}`) ?? 0), totalPowerKw: num(oru, `Q${r}`) ?? 0, capexIdr: idr,
    };
    await prisma.oruModuleCombo.upsert({ where: { capacityMmscfd: cap }, update: d, create: { capacityMmscfd: cap, ...d } });
    n++;
  }
  counts.oruCombos = n; n = 0;

  // ---- ORF: B:C = primary; F:G = alt; K:L = third table (rows deviating from primary are flagged outlier)
  const orf = wb.getWorksheet('ORF');
  const primary = new Map();
  for (let r = 3; r <= 40; r++) {
    const x = num(orf, `B${r}`), y = num(orf, `C${r}`);
    if (x == null || y == null) continue;
    primary.set(x, y);
    await upsertCurve('ORF', 'primary', '', x, 'MMSCFD', y, 'IDR', 2025, 'Kolom Total CAPEX'); n++;
  }
  for (let r = 3; r <= 40; r++) {
    const x = num(orf, `F${r}`), y = num(orf, `G${r}`);
    if (x != null && y != null) await upsertCurve('ORF', 'alt', '', x, 'MMSCFD', y, 'IDR', 2025, 'Tabel 2');
  }
  for (let r = 3; r <= 40; r++) {
    const x = num(orf, `K${r}`), y = num(orf, `L${r}`);
    if (x == null || y == null) continue;
    const same = primary.has(x) && Math.abs(primary.get(x) - y) < 1;
    if (!same) await upsertCurve('ORF', 'outlier', '', x, 'MMSCFD', y, 'IDR', 2025, 'Tabel 3, menyimpang dari seri utama; tidak dipakai');
  }
  counts.orfPrimary = n; n = 0;

  // ---- Pipa
  const off = wb.getWorksheet('Offshore Pipeline'), on = wb.getWorksheet('Onshore Pipeline');
  for (let r = 3; r <= 40; r++) {
    const x = num(off, `B${r}`), y = num(off, `C${r}`);
    if (x != null && y != null) { await upsertCurve('OFFSHORE_PIPE', 'primary', `row${r}`, x, 'km', y, 'USD_PER_M_INCH', 2023, txt(off, 'B1')); n++; }
  }
  counts.offshorePipe = n; n = 0;
  for (let r = 3; r <= 40; r++) {
    const x = num(on, `B${r}`), y = num(on, `C${r}`);
    if (x != null && y != null) { await upsertCurve('ONSHORE_PIPE', 'primary', `row${r}`, x, 'm', y, 'USD_PER_INCH', 2027, txt(on, 'B1')); n++; }
  }
  counts.onshorePipe = n; n = 0;

  // ---- Konversi LNGC -> FSRU
  const fs = wb.getWorksheet('FSRU');
  for (let r = 3; r <= 60; r++) {
    const cap = num(fs, `A${r}`), rawIdr = num(fs, `E${r}`);
    if (cap == null || rawIdr == null) continue;
    const d = {
      regasMmscfd: num(fs, `B${r}`) ?? 0, configuration: txt(fs, `C${r}`) || '', totalVessels: Math.round(num(fs, `D${r}`) ?? 1), capexIdrRaw: rawIdr,
      linearIdr: num(fs, `F${r}`) ?? rawIdr, poly2Idr: num(fs, `H${r}`) ?? rawIdr, poly3Idr: num(fs, `J${r}`) ?? rawIdr, separateIdr: num(fs, `L${r}`) ?? rawIdr,
    };
    await prisma.fsruConversionOption.upsert({ where: { capacityM3: cap }, update: d, create: { capacityM3: cap, ...d } });
    n++;
  }
  counts.fsruConversion = n; n = 0;

  // ---- Modul regas (ORU) dan metering (ORF)
  const rg = wb.getWorksheet('Regas dan Pump'), mt = wb.getWorksheet('Metering ORF');
  const mods = [
    { module: 'C1A', c: 'C', k: 'D', mC: 'C', mG: 'D', mCap: 'C15', mCapx: 'C15', mGen: 'D13', mCapCell: 'C5' },
    { module: 'C1B', c: 'H', k: 'I', mC: 'H', mG: 'I', mCap: 'H25', mCapx: 'H25', mGen: 'I23', mCapCell: 'H15' },
    { module: 'C2', c: 'M', k: 'N', mC: 'M', mG: 'N', mCap: 'M25', mCapx: 'M25', mGen: 'N23', mCapCell: 'M15' },
  ];
  for (const m of mods) {
    const d = {
      pumpMinM3h: num(rg, `${m.k}5`) ?? 0, pumpMaxM3h: num(rg, `${m.k}6`) ?? 0, pumpPowerKw: num(rg, `${m.k}7`) ?? 0,
      vaporizerCapacity: txt(rg, `${m.c}14`) || '', gensetKva: firstNum(rg, `${m.c}20`), gensetKw: num(rg, `${m.k}20`),
      regasCapexIdr: num(rg, `${m.c}22`) ?? 0, meteringCapacity: txt(mt, m.mCapCell), meteringGensetKw: num(mt, m.mGen), meteringCapexIdr: num(mt, m.mCapx) ?? 0,
    };
    await prisma.regasModuleSpec.upsert({ where: { module: m.module }, update: d, create: { module: m.module, ...d } });
    n++;
  }
  counts.regasModules = n; n = 0;

  // ---- Parameter operasi LNGC (kolom revisi)
  const lg = wb.getWorksheet('LNGC');
  for (let r = 3; r <= lg.rowCount; r++) {
    const name = txt(lg, `B${r}`);
    if (!name) continue;
    const d = {
      tier: txt(lg, `A${r}`), engineTypeImo: txt(lg, `K${r}`), propulsion: txt(lg, `AT${r}`), mainPowerKw: num(lg, `L${r}`),
      aeSeaKw: num(lg, `AF${r}`), aeManoeuvreKw: num(lg, `AG${r}`), aeBerthKw: num(lg, `AH${r}`), aeBasis: txt(lg, `AI${r}`),
      gasConsumptionTDay: num(lg, `AJ${r}`), slipGCh4PerKwh: num(lg, `AK${r}`), ttwGhgGco2ePerMj: num(lg, `AL${r}`), fuelType: txt(lg, `AM${r}`),
      generatorKva: num(lg, `AN${r}`), generatorKw: num(lg, `AO${r}`), manoeuvreFuelTCall: num(lg, `AP${r}`),
      pilotMdoVoyageTDay: num(lg, `AQ${r}`), pilotMdoBallastTDay: num(lg, `AR${r}`), maxTransferM3h: num(lg, `X${r}`),
      manifoldHeightM: num(lg, `Y${r}`), mblKn: num(lg, `Z${r}`), borPctDay: num(lg, `N${r}`), note: txt(lg, `AS${r}`),
    };
    await prisma.lngcOperatingParam.upsert({ where: { vesselName: name }, update: d, create: { vesselName: name, ...d } });
    n++;
  }
  counts.lngcParams = n;

  console.log(`Kurs IDR/USD = ${FX}`);
  console.log('Diimpor:', counts);
  console.log('Total DB:', {
    OruCapex: await prisma.oruCapex.count(), CapexCurvePoint: await prisma.capexCurvePoint.count(), OruModuleCombo: await prisma.oruModuleCombo.count(),
    FsruConversionOption: await prisma.fsruConversionOption.count(), RegasModuleSpec: await prisma.regasModuleSpec.count(), LngcOperatingParam: await prisma.lngcOperatingParam.count(),
  });
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
