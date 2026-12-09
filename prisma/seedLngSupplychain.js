'use strict';
// Seed tunggal data LNG supply chain -> PostgreSQL via Prisma. Idempotent, satu transaksi.
//   node prisma/seedLngSupplychain.js --dry-run   (baca JSON + ringkas, tanpa menulis DB)
//   node prisma/seedLngSupplychain.js             (tulis ke DB; ulangi aman)
//   node prisma/seedLngSupplychain.js --link-lngc-provenance (hanya metadata baris LNGC yang identik)
// Sumber: prisma/seedData/lngSupplychain/*.json (ikut repositori; dibuat oleh scripts/exportLngSupplychainSnapshot.js).
// Jalur opsional --from-workbooks membaca ulang workbook Excel di LNG_SUPPLYCHAIN_DATA_DIR; gabungkan dengan --export-json
// untuk memperbarui file JSON dari Excel. Kurs IDR->USD (jalur Excel): env IDR_PER_USD (default 16000).
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  modelParameters, siteTrestleScenario, trestleExtraPileM, siteNames, receivingConfigs,
} = require('./seedData/modelParameters');

const SNAPSHOT_DIR = path.join(__dirname, 'seedData/lngSupplychain');
const root = process.env.LNG_SUPPLYCHAIN_DATA_DIR
  || [path.join(__dirname, '../../flowchart-dataproject'), path.join(__dirname, '../data')]
    .find((dir) => fs.existsSync(path.join(dir, 'All Database Supply Chain.xlsx')))
  || path.join(__dirname, '../../flowchart-dataproject');
const FX = Number(process.env.IDR_PER_USD) || 16000;
const F = {
  all: 'All Database Supply Chain.xlsx',
  trestle: 'Database Trestle Pipeline Clean (1).xlsx',
  fsru: 'FSRU_V2 (7).xlsx',
  jetty: 'Jetty_Mooring_LNGc_FSRU_Site_Sensitivity_Final01.xlsx',
  engine: 'LNG_Maritime_Decision_Engine_v6_Live_Market_FSU_FSRU_Final01.xlsx',
  trestleEngine: 'Trestle Engine with Site Condition.xlsx',
};
const vesselAliases = { 'Shinju Maru No. 2': 'Shinju Maru', 'Norgas Innovation': 'Norgas' };

// ---- pembaca sel ----
const raw = (ws, addr) => {
  const v = ws.getCell(addr).value;
  if (v && typeof v === 'object') {
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    if ('result' in v) return v.result && typeof v.result === 'object' && !(v.result instanceof Date) ? null : (v.result ?? null);
    if (v.richText) return v.richText.map((t) => t.text).join('');
    if (v.error) return null;
    return v.text ?? null;
  }
  return v ?? null;
};
const num = (ws, addr) => {
  const v = raw(ws, addr);
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) && v !== '' && v !== null ? n : null;
};
const txt = (ws, addr) => { const v = raw(ws, addr); return v == null || v === '' ? null : String(v).trim(); };
const firstNum = (ws, addr) => { const m = /[\d.]+/.exec(String(raw(ws, addr) ?? '')); return m ? parseFloat(m[0]) : null; };
const need = (value, where) => { if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`Nilai numerik wajib ada di ${where}`); return value; };
const sheetOf = (wb, name, file) => { const s = wb.getWorksheet(name); if (!s) throw new Error(`Sheet ${file}#${name} tidak ditemukan`); return s; };
const colLetter = (ws, n) => ws.getColumn(n).letter;

function countErrors(wb) {
  let errors = 0, missingFormulaResults = 0;
  for (const ws of wb.worksheets) {
    ws.eachRow((row) => row.eachCell({ includeEmpty: false }, (cell) => {
      const v = cell.value;
      if (!v || typeof v !== 'object') return;
      if (v.error || (v.result && v.result.error)) errors++;
      else if (('formula' in v || 'sharedFormula' in v) && !('result' in v)) missingFormulaResults++;
    }));
  }
  return { errors, missingFormulaResults };
}

async function openWorkbooks() {
  const ExcelJS = require('exceljs'); // hanya dibutuhkan jalur --from-workbooks
  const books = {};
  const sources = [];
  for (const [key, file] of Object.entries(F)) {
    const full = path.join(root, file);
    if (!fs.existsSync(full)) throw new Error(`Workbook tidak ditemukan: ${full}`);
    const bytes = fs.readFileSync(full);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes);
    const { errors, missingFormulaResults } = countErrors(wb);
    books[key] = wb;
    sources.push({ fileName: file, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), sheetCount: wb.worksheets.length, excelErrorCells: errors, missingFormulaResults });
  }
  return { books, sources };
}

// ---- parser deskripsi site (sheet 80/81) ----
const n = (s) => parseFloat(s);
function parseLngcSite(desc) {
  let m = /^(\S+)\s*\|\s*W([\d.]+)\/Hs([\d.]+)\/C([\d.]+)\/T([\d.]+)\/L([\d.]+)\/D([\d.]+)\/E(\d)\/G(\d)\s*\|\s*Jetty CAPEX x([\d.]+)\s*\|\s*OPEX x([\d.]+)/.exec(desc || '');
  if (m) return { cls: m[1], W: n(m[2]), Hs: n(m[3]), C: n(m[4]), T: n(m[5]), L: n(m[6]), D: n(m[7]), E: +m[8], G: +m[9], capexX: n(m[10]), opexX: n(m[11]) };
  m = /^(\S+)\s*\|.*Trestle default L([\d.]+)m\/D([\d.]+)m\/E(\d)\/G(\d)\s*\|\s*Jetty CAPEX x([\d.]+)\s*\|\s*OPEX x([\d.]+)/.exec(desc || '');
  if (m) return { cls: m[1], base: true, L: n(m[2]), D: n(m[3]), E: +m[4], G: +m[5], capexX: n(m[6]), opexX: n(m[7]) };
  throw new Error(`Deskripsi site LNGC tidak dikenali: ${desc}`);
}
function parseFsruSite(desc) {
  let m = /^(\S+)\s*\|\s*W([\d.]+)\s*\|\s*Hs([\d.]+)\s*\|\s*C([\d.]+)\s*\|\s*Tide([\d.]+)\s*\|\s*L([\d.]+) m\s*\|\s*D([\d.]+) m\s*\|\s*E(\d)-G(\d)/.exec(desc || '');
  if (m) return { cls: m[1], W: n(m[2]), Hs: n(m[3]), C: n(m[4]), T: n(m[5]), L: n(m[6]), D: n(m[7]) };
  m = /^Marine (\S+)/.exec(desc || '');
  if (m) return { cls: m[1], base: true };
  throw new Error(`Deskripsi site FSRU tidak dikenali: ${desc}`);
}

function extractSites(jetty) {
  const lngcSheet = sheetOf(jetty, '80_LNGC_SITE_SENS', F.jetty);
  const fsruSheet = sheetOf(jetty, '81_FSRU_SITE_SENS', F.jetty);
  const levels = [];
  for (let i = 0; i <= 6; i++) {
    const col = colLetter(lngcSheet, 2 + i * 6);
    const l = parseLngcSite(txt(lngcSheet, `${col}5`));
    const f = parseFsruSite(txt(fsruSheet, `${colLetter(fsruSheet, 2 + i * 6)}5`));
    levels.push({ i, l, f });
  }
  const ms2 = levels[2].l;
  const rows = levels.map(({ i, l, f }) => {
    const code = `MS${i}`;
    const eff = l.base ? { ...l, W: ms2.W, Hs: ms2.Hs, C: ms2.C, T: ms2.T } : l;
    const diff = (key, fv) => (!f.base && fv != null && fv !== eff[key] ? fv : null);
    return {
      code, name: siteNames[i], lngcClass: l.cls, fsruClass: f.cls,
      windKt: eff.W, hsM: eff.Hs, currentKt: eff.C, tideM: eff.T, lengthM: eff.L, depthM: eff.D,
      exposureClass: eff.E, geotechClass: eff.G, jettyCapexFactor: l.capexX, jettyOpexFactor: l.opexX,
      trestleScenario: siteTrestleScenario[code],
      fsruWindKt: diff('W', f.W), fsruHsM: diff('Hs', f.Hs), fsruCurrentKt: diff('C', f.C), fsruTideM: diff('T', f.T),
      fsruLengthM: diff('L', f.L), fsruDepthM: diff('D', f.D),
      source: `${F.jetty}#80_LNGC_SITE_SENS/81_FSRU_SITE_SENS row5; MS0 memakai W/Hs/C/T MS2 (trestle default L300/D8/E2/G2); skenario trestle = pemetaan [A]`,
    };
  });
  const sensitivity = [];
  for (const [sheet, assetType] of [[lngcSheet, 'LNGC'], [fsruSheet, 'FSRU']]) {
    for (let r = 7; r <= sheet.rowCount; r++) {
      const name = txt(sheet, `A${r}`);
      if (!name || typeof num(sheet, `C${r}`) !== 'number') continue;
      for (let i = 0; i <= 6; i++) {
        const c0 = 2 + i * 6;
        const at = (k) => `${colLetter(sheet, c0 + k)}${r}`;
        sensitivity.push({
          assetType, assetName: name, level: `MS${i}`,
          description: txt(sheet, `${colLetter(sheet, c0)}5`), typicalDesign: txt(sheet, at(0)),
          jettyCapexUsdM: num(sheet, at(1)), trestleCapexUsdM: num(sheet, at(2)), totalCapexUsdM: num(sheet, at(3)),
          opexUsdMPerYear: num(sheet, at(4)), gate: txt(sheet, at(5)),
          sourceFile: F.jetty, sourceSheet: sheet.name, sourceRow: r,
        });
      }
    }
  }
  if (!sensitivity.length) throw new Error('Tidak ada baris sensitivitas site');
  return { siteConditions: rows, siteSensitivity: sensitivity };
}

function extractJettyCosts(jetty, trestleEngine) {
  const a = sheetOf(jetty, '03_DB_ASSUMPTIONS', F.jetty);
  const cal = sheetOf(jetty, '51_FSRU_COST_CALIBRATION', F.jetty);
  const rules = sheetOf(jetty, '76_FSRU_SITE_RULES_V22', F.jetty);
  const jettyLngcCostBands = [];
  for (let r = 4; r <= 9; r++) {
    const type = txt(a, `A${r}`);
    jettyLngcCostBands.push({
      type, minCapacityM3: need(num(a, `C${r}`), `${type} min`), maxCapacityM3: need(num(a, `D${r}`), `${type} max`),
      concept: txt(a, `E${r}`), status: txt(a, `G${r}`), capexUsd: need(num(a, `H${r}`), `${type} capex`) * 1e6,
      basis: txt(a, `I${r}`), source: `${F.jetty}#03_DB_ASSUMPTIONS!A${r}:I${r}`,
    });
  }
  const bounds = { S: [2500, 10000], M: [10000, 40000], L: [40000, 170000], XL: [170000, 266000] };
  const fsruModuleCosts = [];
  for (let r = 5; r <= 8; r++) {
    const sizeClass = txt(cal, `A${r}`);
    if (!bounds[sizeClass]) throw new Error(`Kelas FSRU tidak dikenali: ${sizeClass}`);
    const topology = txt(cal, `D${r}`) || '';
    fsruModuleCosts.push({
      sizeClass, minStorageM3: bounds[sizeClass][0], maxStorageM3: bounds[sizeClass][1],
      capexUsd: need(num(cal, `H${r}`), `${sizeClass} FSRU module`) * 1e6, primaryBenchmark: txt(cal, `C${r}`), topologySignal: topology,
      confidence: topology.includes('No actual') ? 'low' : 'low-medium', source: `${F.jetty}#51_FSRU_COST_CALIBRATION!A${r}:K${r}`,
    });
  }
  const trestleScenarioFactors = [];
  ['S0', 'S1', 'S2', 'S3', 'S4'].forEach((code, i) => {
    const r = 5 + i;
    trestleScenarioFactors.push({
      code, capexFactor: need(num(rules, `I${r}`), `${code} capex factor`), opexFactor: need(num(rules, `J${r}`), `${code} opex factor`),
      extraPileM: trestleExtraPileM[code], source: `${F.jetty}#76_FSRU_SITE_RULES_V22!I${r}:J${r}; extraPileM = asumsi [A]`,
    });
  });
  const calc = sheetOf(trestleEngine, '09_Engine_Calc', F.trestleEngine);
  const capexSheet = sheetOf(trestleEngine, '04_CAPEX', F.trestleEngine);
  const steel = need(num(calc, 'B18'), 'steel trestle unit cost') * 1000;
  const concrete = need(num(capexSheet, 'J5'), 'concrete CAPEX') / need(num(capexSheet, 'K5'), 'concrete length') * 1000;
  const anchor = {
    opexUsdYr: need(num(a, 'B16'), 'marine OPEX anchor') * 1e6, capexUsd: need(num(a, 'B17'), 'marine CAPEX anchor') * 1e6,
    exponent: need(num(a, 'B18'), 'marine OPEX exponent'),
  };
  const sourceParams = [
    { group: 'TRESTLE', key: 'unitUsdPerM.steel', valueNum: steel, unit: 'USD/m', basis: 'Median referensi Road+Pipe baja (n=2)', source: `${F.trestleEngine}#09_Engine_Calc!B18` },
    { group: 'TRESTLE', key: 'unitUsdPerM.concrete', valueNum: concrete, unit: 'USD/m', basis: 'TR-004 BOQ ternormalisasi (n=1); verifikasi mata uang asli', source: `${F.trestleEngine}#04_CAPEX!J5:K5` },
    { group: 'ASSUMPTIONS', key: 'jetty.marineOpexAnchor.opexUsdYr', valueNum: anchor.opexUsdYr, unit: 'USD/tahun', basis: 'Anchor OPEX marine generik T7; tanpa dredging', source: `${F.jetty}#03_DB_ASSUMPTIONS!B16` },
    { group: 'ASSUMPTIONS', key: 'jetty.marineOpexAnchor.capexUsd', valueNum: anchor.capexUsd, unit: 'USD', basis: 'CAPEX anchor OPEX marine', source: `${F.jetty}#03_DB_ASSUMPTIONS!B17` },
    { group: 'ASSUMPTIONS', key: 'jetty.marineOpexAnchor.exponent', valueNum: anchor.exponent, unit: '-', basis: 'Eksponen skala OPEX marine', source: `${F.jetty}#03_DB_ASSUMPTIONS!B18` },
  ];
  return { jettyLngcCostBands, fsruModuleCosts, trestleScenarioFactors, sourceParams };
}

function extractFsruAssets(wb) {
  const ws = sheetOf(wb, 'Sheet1', F.fsru);
  const assets = [];
  for (let r = 6; r <= ws.rowCount; r++) {
    const name = txt(ws, `C${r}`);
    const storageM3 = num(ws, `P${r}`);
    if (!name || storageM3 == null) continue;
    const basis = raw(ws, `CD${r}`);
    assets.push({
      assetId: txt(ws, `B${r}`), name, status: txt(ws, `H${r}`), selectionRole: txt(ws, `I${r}`), storageM3,
      sendoutMmscfd: num(ws, `S${r}`), draftM: num(ws, `AT${r}`), draftScreeningProxyM: num(ws, `DB${r}`),
      assetCapexValueM: num(ws, `CB${r}`), currency: txt(ws, `CC${r}`), capexBasis: basis == null ? null : String(basis),
      preferredCapex2022UsdM: num(ws, `CK${r}`), preferredOpex2022UsdDay: num(ws, `CL${r}`),
      tcLow2022UsdDay: num(ws, `CN${r}`), tcBase2022UsdDay: num(ws, `CO${r}`), tcHigh2022UsdDay: num(ws, `CP${r}`),
      governingSourceIds: txt(ws, `CS${r}`), lastVerified: txt(ws, `CW${r}`),
      sourceFile: F.fsru, sourceSheet: ws.name, sourceRow: r,
    });
  }
  if (!assets.length) throw new Error('Tidak ada aset FSRU');
  return assets;
}

function extractFsu(wb) {
  const ws = sheetOf(wb, '36_Live_FSU_FSRU_Sim', F.engine);
  const rows = [];
  for (let r = 5; r <= ws.rowCount; r++) {
    const name = txt(ws, `A${r}`);
    if (!name) continue;
    const capex = num(ws, `S${r}`);
    if (capex == null) continue;
    rows.push({
      name, segment: txt(ws, `B${r}`), storageM3: need(num(ws, `C${r}`), `FSU ${name} capacity`),
      builtYear: Number.isInteger(num(ws, `D${r}`)) ? num(ws, `D${r}`) : null, propulsion: txt(ws, `H${r}`),
      totalCapexUsdM: capex, annualOpexUsdM: num(ws, `T${r}`), readyYear: num(ws, `W${r}`), scheduleGate: txt(ws, `X${r}`),
      costLowUsdM: num(ws, `AR${r}`), costHighUsdM: num(ws, `AS${r}`), caution: txt(ws, `AV${r}`),
      sourceFile: F.engine, sourceSheet: ws.name, sourceRow: r,
    });
  }
  if (!rows.length) throw new Error('Tidak ada kandidat FSU');
  return rows;
}

function extractTrestle(wb) {
  const ws = sheetOf(wb, 'Database Trestle', F.trestle);
  const rows = [];
  for (let r = 24; r <= ws.rowCount; r++) {
    const depthM = num(ws, `C${r}`), lengthM = num(ws, `D${r}`);
    if (depthM == null || lengthM == null) continue;
    const t = need(num(ws, `N${r}`), `Trestle N${r}`), p = need(num(ws, `O${r}`), `Trestle O${r}`), tot = need(num(ws, `P${r}`), `Trestle P${r}`);
    if (Math.abs(t + p - tot) > 1) throw new Error(`Total trestle+pipa tidak konsisten di baris ${r}`);
    rows.push({
      level: txt(ws, `A${r}`) || '', siteCondition: txt(ws, `B${r}`), depthM, lengthM, engineScenario: txt(ws, `E${r}`), slopeDeg: num(ws, `F${r}`),
      trestleFunction: txt(ws, `G${r}`), pileType: txt(ws, `H${r}`), pipelineFunction: txt(ws, `I${r}`), diameterInch: num(ws, `J${r}`),
      upperUsd: num(ws, `K${r}`), pilingUsd: num(ws, `L${r}`), substructureUsd: num(ws, `M${r}`),
      totalTrestleUsd: t, totalPipelineUsd: p, totalUsd: tot, pilePenetrationM: num(ws, `Q${r}`), installedPileM: num(ws, `R${r}`),
      sourceFile: F.trestle, sourceSheet: ws.name, sourceRow: r,
    });
  }
  if (!rows.length) throw new Error('Tidak ada skenario trestle');
  return rows;
}

function extractRegasPump(wb) {
  const ws = sheetOf(wb, 'Regas dan Pump', F.all);
  const rows = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const cap = num(ws, `S${r}`);
    if (cap == null) continue;
    const oru = need(num(ws, `T${r}`), `Regas dan Pump!T${r}`), orf = need(num(ws, `U${r}`), `U${r}`), reg = need(num(ws, `V${r}`), `V${r}`);
    if (Math.abs(oru - orf - reg) > 1) throw new Error(`ORU != ORF + Regas/Pump di baris ${r}`);
    const flag = (addr) => { const v = raw(ws, addr); return typeof v === 'boolean' ? v : null; };
    rows.push({ capacityMmscfd: cap, oruIdr: oru, orfIdr: orf, regasPumpIdr: reg, extrapolated: flag(`W${r}`), negative: flag(`X${r}`), sourceFile: F.all, sourceSheet: ws.name, sourceRow: r });
  }
  if (!rows.length) throw new Error('Tabel Regas dan Pump kosong');
  return rows;
}

function extractLegacy(wb) {
  const out = { curves: [], oruCapex: [], oruCombos: [], fsruConversion: [], regasModules: [], lngcParams: [], vessels: [] };
  const curve = (dataset, series, label, x, xUnit, y, yUnit, basisYear, note) => out.curves.push({ dataset, series, label, x, y, xUnit, yUnit, basisYear, note });

  const oru = sheetOf(wb, 'ORU', F.all);
  for (let r = 4; r <= 40; r++) {
    const cap = num(oru, `B${r}`), idr = num(oru, `C${r}`);
    if (cap == null || idr == null) continue;
    curve('ORU_RESET', 'primary', '', cap, 'MMSCFD', idr, 'IDR', 2025, 'CAPEX reset 2025, IKK 100%');
    out.oruCapex.push({ plantName: `ORU Reset ${cap} MMSCFD (2025)`, fixCapexUSD: idr / FX, capexIdr: idr, province: 'IKK100', capacityValue: cap, unit: 'MMSCFD', year: 2025, basisNote: 'ORU CAPEX Reset 2025 (IKK 100%)' });
  }
  for (let r = 3; r <= 20; r++) {
    const name = txt(oru, `E${r}`), cap = num(oru, `F${r}`), idr = num(oru, `G${r}`);
    if (!name || cap == null || idr == null) continue;
    curve('ORU_PLANT', 'primary', name, cap, 'MMSCFD', idr, 'IDR', 2025, 'Plant referensi');
    out.oruCapex.push({ plantName: `${name} (Reset 2025)`, fixCapexUSD: idr / FX, capexIdr: idr, province: 'IKK100', capacityValue: cap, unit: 'MMSCFD', year: 2025, basisNote: 'Plant referensi, CAPEX reset 2025 (IKK 100%)' });
  }
  for (let r = 4; r <= 40; r++) {
    const cap = num(oru, `L${r}`), idr = num(oru, `R${r}`);
    if (cap == null || idr == null) continue;
    out.oruCombos.push({ capacityMmscfd: cap, moduleSet: txt(oru, `M${r}`), vaporizer: txt(oru, `N${r}`), pumpPower: txt(oru, `O${r}`), totalPumps: Math.round(num(oru, `P${r}`) ?? 0), totalPowerKw: num(oru, `Q${r}`) ?? 0, capexIdr: idr });
  }

  const orf = sheetOf(wb, 'ORF', F.all);
  const primary = new Map();
  for (let r = 3; r <= 40; r++) {
    const x = num(orf, `B${r}`), y = num(orf, `C${r}`);
    if (x == null || y == null) continue;
    primary.set(x, y);
    curve('ORF', 'primary', '', x, 'MMSCFD', y, 'IDR', 2025, 'Kolom Total CAPEX');
  }
  for (let r = 3; r <= 40; r++) {
    const x = num(orf, `F${r}`), y = num(orf, `G${r}`);
    if (x != null && y != null) curve('ORF', 'alt', '', x, 'MMSCFD', y, 'IDR', 2025, 'Tabel 2');
  }
  for (let r = 3; r <= 40; r++) {
    const x = num(orf, `K${r}`), y = num(orf, `L${r}`);
    if (x == null || y == null) continue;
    if (!(primary.has(x) && Math.abs(primary.get(x) - y) < 1)) curve('ORF', 'outlier', '', x, 'MMSCFD', y, 'IDR', 2025, 'Tabel 3, menyimpang dari seri utama; tidak dipakai');
  }
  const off = sheetOf(wb, 'Offshore Pipeline', F.all), on = sheetOf(wb, 'Onshore Pipeline', F.all);
  for (let r = 3; r <= 40; r++) {
    const x = num(off, `B${r}`), y = num(off, `C${r}`);
    if (x != null && y != null) curve('OFFSHORE_PIPE', 'primary', `row${r}`, x, 'km', y, 'USD_PER_M_INCH', 2023, txt(off, 'B1'));
  }
  for (let r = 3; r <= 40; r++) {
    const x = num(on, `B${r}`), y = num(on, `C${r}`);
    if (x != null && y != null) curve('ONSHORE_PIPE', 'primary', `row${r}`, x, 'm', y, 'USD_PER_INCH', 2027, txt(on, 'B1'));
  }

  const fs = sheetOf(wb, 'FSRU', F.all);
  for (let r = 3; r <= 60; r++) {
    const cap = num(fs, `A${r}`), rawIdr = num(fs, `E${r}`);
    if (cap == null || rawIdr == null) continue;
    out.fsruConversion.push({
      capacityM3: cap, regasMmscfd: num(fs, `B${r}`) ?? 0, configuration: txt(fs, `C${r}`) || '', totalVessels: Math.round(num(fs, `D${r}`) ?? 1), capexIdrRaw: rawIdr,
      linearIdr: num(fs, `F${r}`) ?? rawIdr, poly2Idr: num(fs, `H${r}`) ?? rawIdr, poly3Idr: num(fs, `J${r}`) ?? rawIdr, separateIdr: num(fs, `L${r}`) ?? rawIdr,
    });
  }

  const rg = sheetOf(wb, 'Regas dan Pump', F.all), mt = sheetOf(wb, 'Metering ORF', F.all);
  for (const m of [
    { module: 'C1A', c: 'C', k: 'D', mGen: 'D13', mCapCell: 'C5', mCapx: 'C15' },
    { module: 'C1B', c: 'H', k: 'I', mGen: 'I23', mCapCell: 'H15', mCapx: 'H25' },
    { module: 'C2', c: 'M', k: 'N', mGen: 'N23', mCapCell: 'M15', mCapx: 'M25' },
  ]) {
    out.regasModules.push({
      module: m.module, pumpMinM3h: need(num(rg, `${m.k}5`), `${m.module} pump min`), pumpMaxM3h: need(num(rg, `${m.k}6`), `${m.module} pump max`), pumpPowerKw: need(num(rg, `${m.k}7`), `${m.module} pump kW`),
      vaporizerCapacity: txt(rg, `${m.c}14`) || '', gensetKva: firstNum(rg, `${m.c}20`), gensetKw: num(rg, `${m.k}20`),
      regasCapexIdr: need(num(rg, `${m.c}22`), `${m.module} regas CAPEX`), meteringCapacity: txt(mt, m.mCapCell), meteringGensetKw: num(mt, m.mGen), meteringCapexIdr: need(num(mt, m.mCapx), `${m.module} metering CAPEX`),
    });
  }

  const lg = sheetOf(wb, 'LNGC', F.all);
  for (let r = 3; r <= lg.rowCount; r++) {
    const name = txt(lg, `B${r}`);
    if (!name) continue;
    const tier = txt(lg, `A${r}`) || '';
    const v = {
      capacityM3: num(lg, `C${r}`), speedKnot: num(lg, `M${r}`), rentPerDayUSD: num(lg, `AB${r}`), voyageTonPerDay: num(lg, `AC${r}`),
      ballastTonPerDay: num(lg, `AD${r}`), berthTonPerDay: num(lg, `AE${r}`), capexUSD: num(lg, `AA${r}`), draft: num(lg, `U${r}`),
    };
    for (const [k, val] of Object.entries(v)) if (val == null || val < 0) throw new Error(`Data LNGC tidak lengkap: ${name} ${k} (baris ${r})`);
    out.vessels.push({ name: vesselAliases[name] || name, eligibleForOptimization: !/COMPARATOR/i.test(tier), ...v, lpp: num(lg, `S${r}`), breadth: num(lg, `T${r}`), gt: num(lg, `P${r}`), dwt: num(lg, `Q${r}`) });
    out.lngcParams.push({
      vesselName: name, tier, engineTypeImo: txt(lg, `K${r}`), propulsion: txt(lg, `AT${r}`), mainPowerKw: num(lg, `L${r}`),
      aeSeaKw: num(lg, `AF${r}`), aeManoeuvreKw: num(lg, `AG${r}`), aeBerthKw: num(lg, `AH${r}`), aeBasis: txt(lg, `AI${r}`),
      gasConsumptionTDay: num(lg, `AJ${r}`), slipGCh4PerKwh: num(lg, `AK${r}`), ttwGhgGco2ePerMj: num(lg, `AL${r}`), fuelType: txt(lg, `AM${r}`),
      generatorKva: num(lg, `AN${r}`), generatorKw: num(lg, `AO${r}`), manoeuvreFuelTCall: num(lg, `AP${r}`),
      pilotMdoVoyageTDay: num(lg, `AQ${r}`), pilotMdoBallastTDay: num(lg, `AR${r}`), maxTransferM3h: num(lg, `X${r}`),
      manifoldHeightM: num(lg, `Y${r}`), mblKn: num(lg, `Z${r}`), borPctDay: num(lg, `N${r}`), note: txt(lg, `AS${r}`),
      sourceFile: F.all, sourceSheet: lg.name, sourceRow: r,
    });
  }
  if (!out.vessels.length) throw new Error('Tidak ada data LNGC');
  return out;
}

async function extractFromWorkbooks() {
  const { books, sources } = await openWorkbooks();
  const sites = extractSites(books.jetty);
  const jetty = extractJettyCosts(books.jetty, books.trestleEngine);
  const data = {
    sources, ...sites, ...jetty,
    parameters: [...modelParameters, ...jetty.sourceParams],
    fsruAssets: extractFsruAssets(books.fsru), fsuCandidates: extractFsu(books.engine),
    trestleScenarios: extractTrestle(books.trestle), regasPump: extractRegasPump(books.all),
    legacy: extractLegacy(books.all),
    receivingConfigs: receivingConfigs.map((rc, i) => ({ ...rc, sortOrder: i + 1 })),
  };
  return data;
}

// Membaca snapshot JSON repositori menjadi objek `data` yang sama dengan hasil ekstraksi workbook.
async function extract(dir = SNAPSHOT_DIR) {
  const load = (key) => {
    const file = path.join(dir, `${key}.json`);
    if (!fs.existsSync(file)) throw new Error(`Berkas seed tidak ditemukan: ${file}. Jalankan: node scripts/exportLngSupplychainSnapshot.js`);
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const data = { legacy: {} };
  for (const key of ['sources', 'parameters', 'siteConditions', 'trestleScenarioFactors', 'jettyLngcCostBands', 'fsruModuleCosts',
    'siteSensitivity', 'fsruAssets', 'fsuCandidates', 'trestleScenarios', 'regasPump', 'receivingConfigs']) data[key] = load(key);
  for (const key of ['curves', 'oruCapex', 'oruCombos', 'fsruConversion', 'regasModules', 'vessels', 'lngcParams']) data.legacy[key] = load(`legacy.${key}`);
  return data;
}

function writeSnapshot(data, dir = SNAPSHOT_DIR) {
  fs.mkdirSync(dir, { recursive: true });
  const dump = (key, rows) => fs.writeFileSync(path.join(dir, `${key}.json`), `[\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]\n`);
  for (const [key, value] of Object.entries(data)) {
    if (key === 'legacy') for (const [k, rows] of Object.entries(value)) dump(`legacy.${k}`, rows);
    else if (Array.isArray(value)) dump(key, value);
  }
}

const batches = (rows, size = 1000) => Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => rows.slice(i * size, (i + 1) * size));

// Nama kapal yang hanya beda huruf besar/kecil dapat muncul ganda (seedLayer1 menonaktifkan baris lama, tidak menghapusnya).
// Baris yang masih eligible untuk optimasi (baris Layer 1) dipilih sebagai baris kanonik.
function canonicalVessels(rows) {
  const byKey = new Map();
  for (const vessel of rows) {
    const key = vessel.name.trim().toLowerCase();
    const current = byKey.get(key);
    if (!current || (vessel.eligibleForOptimization && !current.eligibleForOptimization)) byKey.set(key, vessel);
  }
  return byKey;
}

// Kapal yang didefinisikan katalog Layer 1 (data_lngc_2022.json) dimiliki seedLayer1.js dan tidak ditimpa di sini.
function layer1VesselKeys() {
  const file = path.join(__dirname, 'seedData/layer1/data_lngc_2022.json');
  if (!fs.existsSync(file)) return new Set();
  return new Set(JSON.parse(fs.readFileSync(file, 'utf8')).map((v) => v.name.trim().toLowerCase()));
}

async function linkLngcProvenance(prisma, d) {
  return prisma.$transaction(async (tx) => {
    const source = d.sources.find((s) => s.fileName === F.all);
    const recorded = await tx.supplyChainSourceFile.findUnique({ where: { fileName: F.all } });
    if (!source || !recorded || source.sha256 !== recorded.sha256) {
      throw new Error('Hash workbook LNGC berbeda atau belum tercatat; jalankan audit sebelum mengaitkan sumber');
    }
    const vessels = await tx.vessel.findMany({ select: { id: true, name: true, eligibleForOptimization: true } });
    const byName = canonicalVessels(vessels);
    const existing = new Map((await tx.lngcOperatingParam.findMany()).map((p) => [p.vesselName, p]));
    let updated = 0;
    for (const row of d.legacy.lngcParams) {
      const current = existing.get(row.vesselName);
      const vessel = byName.get((vesselAliases[row.vesselName] || row.vesselName).trim().toLowerCase());
      if (!current || !vessel) throw new Error(`Data kapal atau parameter operasi tidak ditemukan: ${row.vesselName}`);
      if (current.vesselId != null && current.vesselId !== vessel.id) throw new Error(`Kapal tertaut berbeda untuk ${row.vesselName}`);
      for (const [field, expected] of Object.entries(row)) {
        if (['sourceFile', 'sourceSheet', 'sourceRow'].includes(field)) continue;
        const actual = current[field];
        const equalNumber = typeof actual === 'number' && typeof expected === 'number' &&
          Math.abs(actual - expected) <= 1e-12 * Math.max(1, Math.abs(actual), Math.abs(expected));
        if (actual !== expected && !equalNumber) throw new Error(`Data ${row.vesselName}.${field} berbeda dari workbook; sumber tidak dikaitkan`);
      }
      for (const field of ['sourceFile', 'sourceSheet', 'sourceRow']) {
        if (current[field] != null && current[field] !== row[field]) throw new Error(`Sumber ${row.vesselName}.${field} sudah berbeda; perlu audit`);
      }
      if (current.vesselId !== vessel.id || current.sourceFile !== row.sourceFile ||
          current.sourceSheet !== row.sourceSheet || current.sourceRow !== row.sourceRow) {
        await tx.lngcOperatingParam.update({ where: { id: current.id }, data: {
          vesselId: vessel.id, sourceFile: row.sourceFile, sourceSheet: row.sourceSheet, sourceRow: row.sourceRow,
        } });
        updated++;
      }
    }
    if (updated) await tx.supplyChainDataVersion.update({ where: { id: 1 }, data: { version: { increment: 1 }, seededAt: new Date(), note: 'link LNGC provenance' } });
    return updated;
  }, { maxWait: 30000, timeout: 600000 });
}

async function write(prisma, d) {
  const counts = {};
  await prisma.$transaction(async (tx) => {
    const replace = async (model, rows) => {
      await tx[model].deleteMany({});
      for (const b of batches(rows)) await tx[model].createMany({ data: b });
      counts[model] = rows.length;
    };
    await replace('supplyChainSourceFile', d.sources);
    await replace('modelParameter', d.parameters);
    await replace('siteCondition', d.siteConditions);
    await replace('trestleScenarioFactor', d.trestleScenarioFactors);
    await replace('jettyLngcCostBand', d.jettyLngcCostBands);
    await replace('fsruModuleCost', d.fsruModuleCosts);
    await replace('fsruAsset', d.fsruAssets);
    await replace('fsuCandidate', d.fsuCandidates);
    await replace('trestleScenarioCapex', d.trestleScenarios);
    await replace('siteSensitivity', d.siteSensitivity);
    await replace('receivingConfig', d.receivingConfigs);
    await replace('regasPumpCapex', d.regasPump);

    // Tabel referensi lama (sudah terstruktur): di-refresh dari workbook terbaru, baris di luar workbook dipertahankan.
    const L = d.legacy;
    for (const c of L.curves) {
      await tx.capexCurvePoint.upsert({
        where: { dataset_series_x_label: { dataset: c.dataset, series: c.series, x: c.x, label: c.label } },
        update: { y: c.y, xUnit: c.xUnit, yUnit: c.yUnit, basisYear: c.basisYear, note: c.note }, create: c,
      });
    }
    for (const o of L.oruCapex) await tx.oruCapex.upsert({ where: { plantName: o.plantName }, update: o, create: o });
    for (const { capacityMmscfd, ...rest } of L.oruCombos) await tx.oruModuleCombo.upsert({ where: { capacityMmscfd }, update: rest, create: { capacityMmscfd, ...rest } });
    for (const { capacityM3, ...rest } of L.fsruConversion) await tx.fsruConversionOption.upsert({ where: { capacityM3 }, update: rest, create: { capacityM3, ...rest } });
    for (const { module, ...rest } of L.regasModules) await tx.regasModuleSpec.upsert({ where: { module }, update: rest, create: { module, ...rest } });
    const existing = canonicalVessels(await tx.vessel.findMany({ select: { id: true, name: true, eligibleForOptimization: true } }));
    const layer1Owned = layer1VesselKeys();
    for (const v of L.vessels) {
      const key = v.name.trim().toLowerCase();
      if (existing.has(key) && layer1Owned.has(key)) continue;
      const name = existing.get(key)?.name || v.name;
      const { name: _n, ...rest } = v;
      const saved = await tx.vessel.upsert({ where: { name }, update: rest, create: { name, ...rest }, select: { id: true, name: true } });
      existing.set(key, saved);
    }
    const linked = new Set();
    for (const { vesselName, ...rest } of L.lngcParams) {
      const vessel = existing.get((vesselAliases[vesselName] || vesselName).trim().toLowerCase());
      if (!vessel) throw new Error(`Kapal untuk parameter operasi tidak ditemukan: ${vesselName}`);
      if (linked.has(vessel.id)) throw new Error(`Lebih dari satu parameter operasi terhubung ke kapal ${vessel.name}`);
      linked.add(vessel.id);
      const data = { ...rest, vesselId: vessel.id };
      await tx.lngcOperatingParam.upsert({ where: { vesselName }, update: data, create: { vesselName, ...data } });
    }
    counts.legacy = { capexCurvePoint: L.curves.length, oruCapex: L.oruCapex.length, oruModuleCombo: L.oruCombos.length, fsruConversionOption: L.fsruConversion.length, regasModuleSpec: L.regasModules.length, lngcOperatingParam: L.lngcParams.length, vessel: L.vessels.length };

    counts.layer2 = await require('./seedLayer2').seedLayer2(tx);

    const note = `seed ${new Date().toISOString()}`;
    await tx.supplyChainDataVersion.upsert({ where: { id: 1 }, update: { version: { increment: 1 }, seededAt: new Date(), note }, create: { id: 1, version: 1, note } });
  }, { maxWait: 30000, timeout: 600000 });
  return counts;
}

function summarize(d) {
  return {
    files: Object.fromEntries(d.sources.map((s) => [s.fileName, { sheets: s.sheetCount, excelErrorCells: s.excelErrorCells, formulasWithoutCache: s.missingFormulaResults }])),
    rows: {
      modelParameter: d.parameters.length, siteCondition: d.siteConditions.length, trestleScenarioFactor: d.trestleScenarioFactors.length,
      jettyLngcCostBand: d.jettyLngcCostBands.length, fsruModuleCost: d.fsruModuleCosts.length, fsruAsset: d.fsruAssets.length,
      fsuCandidate: d.fsuCandidates.length, trestleScenarioCapex: d.trestleScenarios.length, siteSensitivity: d.siteSensitivity.length,
      receivingConfig: d.receivingConfigs.length, regasPumpCapex: d.regasPump.length, ...Object.fromEntries(Object.entries(d.legacy).map(([k, v]) => [`legacy.${k}`, v.length])),
    },
  };
}

async function main() {
  const fromWorkbooks = process.argv.includes('--from-workbooks');
  const data = fromWorkbooks ? await extractFromWorkbooks() : await extract();
  if (process.argv.includes('--export-json')) {
    if (!fromWorkbooks) throw new Error('--export-json membutuhkan --from-workbooks');
    writeSnapshot(data);
    console.log('Snapshot JSON diperbarui di', SNAPSHOT_DIR);
  }
  console.log(JSON.stringify(summarize(data), null, 2));
  if (process.argv.includes('--dry-run')) { console.log('Dry run: tidak ada perubahan database.'); return; }
  const prisma = require('../config/db');
  try {
    if (process.argv.includes('--link-lngc-provenance')) {
      const updated = await linkLngcProvenance(prisma, data);
      console.log(`Metadata sumber dan identitas LNGC diperbarui: ${updated} baris; nilai operasi dan katalog lain tidak diubah.`);
      return;
    }
    const counts = await write(prisma, data);
    console.log('Seed LNG supply chain selesai (atomik):', JSON.stringify(counts));
  } finally { await prisma.$disconnect(); }
}

if (require.main === module) main().catch((e) => { console.error('Seed LNG supply chain gagal:', e); process.exitCode = 1; });

module.exports = { extract, extractFromWorkbooks, summarize, parseLngcSite, parseFsruSite, write, linkLngcProvenance };
