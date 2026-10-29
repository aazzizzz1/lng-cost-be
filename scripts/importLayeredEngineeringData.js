'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ExcelJS = require('exceljs');
const prisma = require('../config/db');
const S = require('../services/layered/siteData');
const { getConfigSnapshot, saveConfig } = require('../services/layered/configStore');

const DATA_DIR = path.join(__dirname, '../../flowchart-dataproject');
const FILES = {
  jetty: 'Jetty_Mooring_LNGc_FSRU_Site_Sensitivity_Final01.xlsx',
  supply: 'All Database Supply Chain.xlsx',
  trestle: 'Trestle Engine with Site Condition.xlsx',
  marine: 'LNG_Marine_Facility_Master_Data.xlsx',
  redesign: 'FSRU_Site_Weather_Physical_Redesign_v21.xlsx',
  jettyLegacy: 'JETTY ENERGIS Bismillah.xlsx',
};
const value = (sheet, address) => {
  let v = sheet.getCell(address).value;
  if (v && typeof v === 'object') v = v.result ?? v.text ?? null;
  return v;
};
const number = (sheet, address, label) => {
  const v = value(sheet, address);
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${sheet.name}!${address} is not a numeric value (${label})`);
  return v;
};
const text = (sheet, address) => String(value(sheet, address) ?? '').trim();
function jsonValue(raw) {
  if (raw instanceof Date) return raw.toISOString();
  if (raw && typeof raw === 'object') {
    if (raw.formula) return { formula: raw.formula, result: raw.result ?? null };
    if ('result' in raw) return jsonValue(raw.result);
    if (Array.isArray(raw.richText)) return raw.richText.map((part) => part.text || '').join('');
    if (raw.text) return raw.text;
    if (raw.hyperlink) return { text: raw.text || '', hyperlink: raw.hyperlink };
    return JSON.stringify(raw);
  }
  return raw === undefined ? null : raw;
}
function makeHeaders(sheet, headerRow) {
  const headers = [];
  const seen = new Map();
  for (let col = 1; col <= sheet.columnCount; col++) {
    const raw = jsonValue(sheet.getRow(headerRow).getCell(col).value);
    const base = String(raw ?? '').trim() || `column_${col}`;
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    headers.push(count === 1 ? base : `${base}_${count}`);
  }
  return headers;
}
function makeRowObject(sheet, row, headerRow) {
  const headers = makeHeaders(sheet, headerRow);
  const result = {};
  for (let col = 1; col <= sheet.columnCount; col++) {
    const v = jsonValue(sheet.getRow(row).getCell(col).value);
    if (v !== null && v !== '') result[headers[col - 1]] = v;
  }
  return result;
}
function referenceRecord({ file, sheet, dataset, recordKey, name, capacityM3 = null, sourceRow, data }) {
  const id = crypto.createHash('sha256').update(`${file}\0${dataset}\0${recordKey}`).digest('hex');
  return { id, dataset, recordKey, name: name || null, capacityM3, sourceFile: file, sourceSheet: sheet, sourceRow, data };
}
function workbookSheetRecords({ file, workbook, dataset, sheets }) {
  const records = [];
  for (const sheetName of sheets) {
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) throw new Error(`Required engineering worksheet not found: ${file}#${sheetName}`);
    const rows = [];
    for (let row = 1; row <= sheet.rowCount; row++) {
      const cells = {};
      for (let col = 1; col <= sheet.columnCount; col++) {
        const cell = sheet.getRow(row).getCell(col);
        const v = jsonValue(cell.value);
        if (v !== null && v !== '') cells[cell.address.replace(/\d+/g, '')] = v;
      }
      if (Object.keys(cells).length) rows.push({ row, cells });
    }
    records.push(referenceRecord({
      file, sheet: sheetName, dataset, recordKey: `${file}#${sheetName}`, name: sheetName, sourceRow: 1,
      data: { headers: makeHeaders(sheet, 1), rows },
    }));
  }
  return records;
}
async function workbook(name) {
  const fullPath = path.join(DATA_DIR, name);
  if (!fs.existsSync(fullPath)) throw new Error(`Engineering workbook not found: ${fullPath}`);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(fullPath);
  return { wb, fullPath };
}

async function importData() {
  const [j, d, t, marine, redesign, jettyLegacy] = await Promise.all([
    workbook(FILES.jetty), workbook(FILES.supply), workbook(FILES.trestle),
    workbook(FILES.marine), workbook(FILES.redesign), workbook(FILES.jettyLegacy),
  ]);
  const assumptions = j.wb.getWorksheet('03_DB_ASSUMPTIONS');
  const combined = j.wb.getWorksheet('25_COMBINED_CAPEX_MATRIX');
  const fsruCalibration = j.wb.getWorksheet('51_FSRU_COST_CALIBRATION');
  const lngcValidation = j.wb.getWorksheet('72_LNGC_REVALIDATION');
  const fsruAssets = d.wb.getWorksheet('FSRU_V2');
  const offshore = d.wb.getWorksheet('Offshore Pipeline');
  const onshore = d.wb.getWorksheet('Onshore Pipeline');
  const trestleCalc = t.wb.getWorksheet('09_Engine_Calc');
  const trestleCapex = t.wb.getWorksheet('04_CAPEX');
  const siteRules = j.wb.getWorksheet('76_FSRU_SITE_RULES_V22');

  const lngcCostBands = [];
  for (let row = 4; row <= 9; row++) {
    const type = text(assumptions, `A${row}`);
    lngcCostBands.push({
      type,
      minCapacityM3: number(assumptions, `C${row}`, `${type} min capacity`),
      maxCapacityM3: number(assumptions, `D${row}`, `${type} max capacity`),
      concept: text(assumptions, `E${row}`),
      status: text(assumptions, `G${row}`),
      capexUsd: number(assumptions, `H${row}`, `${type} CAPEX`) * 1e6,
      basis: text(assumptions, `I${row}`),
      source: `${FILES.jetty}#03_DB_ASSUMPTIONS!A${row}:I${row}`,
    });
  }
  const fsruClassBounds = { S: [2500, 10000], M: [10000, 40000], L: [40000, 170000], XL: [170000, 266000] };
  const fsruModuleCosts = [];
  for (let row = 5; row <= 8; row++) {
    const sizeClass = text(fsruCalibration, `A${row}`);
    const bounds = fsruClassBounds[sizeClass];
    if (!bounds) throw new Error(`Unexpected FSRU size class ${sizeClass}`);
    fsruModuleCosts.push({
      sizeClass, minStorageM3: bounds[0], maxStorageM3: bounds[1],
      capexUsd: number(fsruCalibration, `H${row}`, `${sizeClass} FSRU module CAPEX`) * 1e6,
      primaryBenchmark: text(fsruCalibration, `C${row}`),
      topologySignal: text(fsruCalibration, `D${row}`),
      confidence: text(fsruCalibration, `D${row}`).includes('No actual') ? 'low' : 'low-medium',
      source: `${FILES.jetty}#51_FSRU_COST_CALIBRATION!A${row}:K${row}`,
    });
  }

  const jettyBreakdown = [];
  for (let row = 4; row <= assumptions.rowCount; row++) {
    const key = text(assumptions, `V${row}`);
    const match = /^(T[1-6])\|(\d+)$/.exec(key);
    if (!match) continue;
    const amount = value(assumptions, `X${row}`);
    jettyBreakdown.push({
      type: match[1], itemNo: Number(match[2]), item: text(assumptions, `W${row}`),
      capexUsd: typeof amount === 'number' && Number.isFinite(amount) ? amount * 1e6 : null,
      status: text(assumptions, `Y${row}`), basis: text(assumptions, `Z${row}`), confidence: text(assumptions, `AA${row}`),
      source: `${FILES.jetty}#03_DB_ASSUMPTIONS!V${row}:AA${row}`,
    });
  }

  const combinedCapexMatrix = [];
  for (let row = 5; row <= 8; row++) {
    const fsruClass = text(combined, `A${row}`);
    combinedCapexMatrix.push({
      fsruClass, fsruModuleBaseUsd: number(combined, `B${row}`, `${fsruClass} module`) * 1e6,
      lngcJettyTypeUsd: Array.from({ length: 6 }, (_, i) => number(combined, `${String.fromCharCode(69 + i)}${row}`, `${fsruClass} T${i + 1}`) * 1e6),
      source: `${FILES.jetty}#25_COMBINED_CAPEX_MATRIX!A${row}:J${row}`,
    });
  }

  const fsruAssetBenchmarks = [];
  for (let row = 6; row <= fsruAssets.rowCount; row++) {
    const capacityM3 = value(fsruAssets, `P${row}`);
    const capex = value(fsruAssets, `CJ${row}`);
    const opex = value(fsruAssets, `CK${row}`);
    const charter = value(fsruAssets, `CN${row}`);
    if (![capacityM3, capex, opex, charter].every((x) => typeof x === 'number' && Number.isFinite(x))) continue;
    fsruAssetBenchmarks.push({
      sourceRow: row,
      id: text(fsruAssets, `B${row}`), name: text(fsruAssets, `C${row}`), status: text(fsruAssets, `H${row}`),
      storageM3: capacityM3, sendoutMmscfd: value(fsruAssets, `S${row}`) || null,
      capexUsd: capex * 1e6, capexBasisYear: 2022, opexBasisYear: 2022, tcBasisYear: 2022,
      totalOpexUsdDay: opex, tcLowUsdDay: value(fsruAssets, `CM${row}`), tcBaseUsdDay: charter, tcHighUsdDay: value(fsruAssets, `CO${row}`),
      draftM: value(fsruAssets, `DA${row}`), selectionRole: text(fsruAssets, `I${row}`),
      sourceIds: text(fsruAssets, `CR${row}`), lastVerified: value(fsruAssets, `CV${row}`) || null,
      source: `${FILES.supply}#FSRU_V2!B${row}:CO${row}`,
    });
  }

  const lngcVessels = [];
  const lngcRecords = [];
  const lngcSheet = d.wb.getWorksheet('LNGC');
  for (let row = 3; row <= lngcSheet.rowCount; row++) {
    const name = text(lngcSheet, `B${row}`);
    if (!name) continue;
    const tier = text(lngcSheet, `A${row}`);
    const required = {
      capacityM3: value(lngcSheet, `C${row}`),
      speedKnot: value(lngcSheet, `M${row}`),
      rentPerDayUSD: value(lngcSheet, `AB${row}`),
      voyageTonPerDay: value(lngcSheet, `AC${row}`),
      ballastTonPerDay: value(lngcSheet, `AD${row}`),
      berthTonPerDay: value(lngcSheet, `AE${row}`),
      capexUSD: value(lngcSheet, `AA${row}`),
      draft: value(lngcSheet, `U${row}`),
    };
    if (!Object.values(required).every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) {
      throw new Error(`Incomplete LNGC operating/cost data at ${FILES.supply}#LNGC row ${row}`);
    }
    lngcVessels.push({
      name, tier, eligibleForOptimization: !/COMPARATOR/i.test(tier), ...required,
      lpp: value(lngcSheet, `S${row}`), breadth: value(lngcSheet, `T${row}`),
      gt: value(lngcSheet, `P${row}`), dwt: value(lngcSheet, `Q${row}`),
    });
    lngcRecords.push(referenceRecord({
      file: FILES.supply, sheet: 'LNGC', dataset: 'LNGC_VESSEL',
      recordKey: name, name, capacityM3: required.capacityM3, sourceRow: row,
      data: makeRowObject(lngcSheet, row, 2),
    }));
  }

  const marineMaster = marine.wb.getWorksheet('Master Data');
  const marineFacilityRecords = [];
  for (let row = 2; row <= marineMaster.rowCount; row++) {
    const data = makeRowObject(marineMaster, row, 1);
    if (!Object.keys(data).length) continue;
    const name = String(value(marineMaster, `A${row}`) || '').trim();
    const recordKey = [name, value(marineMaster, `B${row}`), value(marineMaster, `C${row}`)].map((x) => String(x ?? '').trim()).join('|');
    marineFacilityRecords.push(referenceRecord({
      file: FILES.marine, sheet: 'Master Data', dataset: 'MARINE_FACILITY_PARAMETER',
      recordKey, name, sourceRow: row, data,
    }));
  }

  const lngcRevalidation = [];
  for (let row = 5; row <= lngcValidation.rowCount; row++) {
    const id = text(lngcValidation, `A${row}`);
    if (!id.startsWith('LNGC-')) continue;
    lngcRevalidation.push({
      id, family: text(lngcValidation, `B${row}`), reference: text(lngcValidation, `C${row}`),
      capacityM3: value(lngcValidation, `D${row}`), referenceLoaM: value(lngcValidation, `E${row}`),
      validatedLoaM: value(lngcValidation, `G${row}`), result: text(lngcValidation, `J${row}`),
      source: `${FILES.jetty}#72_LNGC_REVALIDATION!A${row}:J${row}`,
    });
  }

  const pipeCurve = (sheet, lengthCol, costCol, startRow) => {
    const points = [];
    for (let row = startRow; row <= sheet.rowCount; row++) {
      const length = value(sheet, `${lengthCol}${row}`), cost = value(sheet, `${costCol}${row}`);
      if (typeof length === 'number' && Number.isFinite(length) && typeof cost === 'number' && Number.isFinite(cost) && length > 0 && cost > 0) points.push([length, cost]);
    }
    if (points.length < 2) throw new Error(`Insufficient cost points in ${sheet.name}`);
    return points.sort((a, b) => a[0] - b[0]);
  };
  const offshoreCurve = pipeCurve(offshore, 'B', 'C', 3);
  const onshoreCurve = pipeCurve(onshore, 'B', 'C', 3);
  const steelUsdPerM = number(trestleCalc, 'B18', 'steel trestle unit cost') * 1000;
  const concreteUsdPerM = number(trestleCapex, 'J5', 'concrete trestle CAPEX') / number(trestleCapex, 'K5', 'concrete trestle length') * 1000;
  const scenarioMap = { S0: 5, S1: 6, S2: 7, S3: 8, S4: 9 };
  const trestleScenarios = { ...S.DEFAULT_CONFIG.TRESTLE_SCENARIO };
  for (const [id, row] of Object.entries(scenarioMap)) {
    trestleScenarios[id] = {
      ...trestleScenarios[id],
      capex: number(siteRules, `I${row}`, `${id} CAPEX factor`),
      opex: number(siteRules, `J${row}`, `${id} OPEX factor`),
    };
  }
  const opexAnchor = {
    opexUsdYr: number(assumptions, 'B16', 'marine OPEX anchor') * 1e6,
    capexUsd: number(assumptions, 'B17', 'marine OPEX CAPEX anchor') * 1e6,
    exponent: number(assumptions, 'B18', 'marine OPEX scale exponent'),
    confidence: 'low',
    basis: 'Generic T7/fixed marine-facility anchor; excludes dredging; screening inference.',
    source: `${FILES.jetty}#03_DB_ASSUMPTIONS!A16:F19`,
  };

  const sourceSheets = [
    ...workbookSheetRecords({ file: FILES.supply, workbook: d.wb, dataset: 'SUPPLYCHAIN_WORKBOOK_SHEET', sheets: d.wb.worksheets.map((s) => s.name) }),
    ...workbookSheetRecords({ file: FILES.jetty, workbook: j.wb, dataset: 'JETTY_ENGINEERING_WORKSHEET', sheets: [
      '03_DB_ASSUMPTIONS', '05_LNGC_DATABASE', '10_SITE_ENV_DB', '11_SITE_ENV_RAW', '14_FSRU_ENGINE_DB',
      '15_FSRU_RECOMMENDED', '17_LNGC_RECOMMENDED', '18_LNGC_CAPACITY_LADDER', '20_FSRU_CLASS_RULES',
      '23_FSRU_SIDE_MTO', '24_FSRU_SIDE_COST_BASIS', '25_COMBINED_CAPEX_MATRIX', '26_FSRU_LOAD_MOORING',
      '27_FSRU_LAYOUT_SIZING', '28_MOORING_LINE_MODEL', '43_PILE_MTO_CAPEX_SCHED', '47_REAL_CASE_VALIDATION_DB',
      '48_ENGINE_CALIBRATION', '50_FSRU_REAL_CASE_DB', '51_FSRU_COST_CALIBRATION', '72_LNGC_REVALIDATION',
      '73_FSRU_REVALIDATION', '76_FSRU_SITE_RULES_V22', '77_FSRU_SITE_V22', '78_JETTY_SITE_PHYS_GATE',
      '80_LNGC_SITE_SENS', '81_FSRU_SITE_SENS',
    ] }),
    ...workbookSheetRecords({ file: FILES.trestle, workbook: t.wb, dataset: 'TRESTLE_ENGINEERING_WORKSHEET', sheets: t.wb.worksheets.map((s) => s.name) }),
    ...workbookSheetRecords({ file: FILES.marine, workbook: marine.wb, dataset: 'MARINE_FACILITY_WORKSHEET', sheets: marine.wb.worksheets.map((s) => s.name) }),
    ...workbookSheetRecords({ file: FILES.redesign, workbook: redesign.wb, dataset: 'FSRU_SITE_REDESIGN_WORKSHEET', sheets: redesign.wb.worksheets.map((s) => s.name) }),
    ...workbookSheetRecords({ file: FILES.jettyLegacy, workbook: jettyLegacy.wb, dataset: 'JETTY_REFERENCE_WORKSHEET', sheets: jettyLegacy.wb.worksheets.map((s) => s.name) }),
  ];
  const engineeringRecords = [...sourceSheets, ...lngcRecords, ...marineFacilityRecords];
  for (const asset of fsruAssetBenchmarks) {
    engineeringRecords.push(referenceRecord({
      file: FILES.supply, sheet: 'FSRU_V2', dataset: 'FSRU_ASSET',
      recordKey: asset.id || asset.name, name: asset.name, capacityM3: asset.storageM3, sourceRow: asset.sourceRow,
      data: makeRowObject(fsruAssets, asset.sourceRow, 5),
    }));
  }

  const snapshot = await getConfigSnapshot();
  const config = snapshot.config;
  config.OFFSHORE_PIPE_CURVE = offshoreCurve;
  config.ONSHORE_PIPE_CURVE = onshoreCurve;
  config.TRESTLE_UNIT_USD_PER_M = { steel: steelUsdPerM, concrete: concreteUsdPerM };
  config.TRESTLE_SCENARIO = trestleScenarios;
  config.ASSUMPTIONS.jetty.lngcCostBands = lngcCostBands;
  config.ASSUMPTIONS.jetty.fsruModuleCosts = fsruModuleCosts;
  config.ASSUMPTIONS.jetty.marineOpexAnchor = opexAnchor;
  config.ENGINEERING_REFERENCE_DATA = {
    sources: Object.entries(FILES).map(([key, file]) => {
      const fullPath = path.join(DATA_DIR, file);
      const stat = fs.statSync(fullPath);
      return { key, file, modifiedAt: stat.mtime.toISOString(), importedAt: new Date().toISOString() };
    }),
    jettyBreakdown, fsruAssets: fsruAssetBenchmarks, combinedCapexMatrix, lngcRevalidation,
    trestleCostReferences: [
      { family: 'RP-STEEL', unitCostUsdPerM: steelUsdPerM, basis: 'Median of calibrated steel Road+Pipe references; n=2', source: `${FILES.trestle}#09_Engine_Calc!B18` },
      { family: 'RP-CONCRETE', unitCostUsdPerM: concreteUsdPerM, basis: 'TR-004 normalized BOQ; n=1; verify original currency/FX', source: `${FILES.trestle}#04_CAPEX!J5:K5` },
    ],
    catalogImports: [
      { dataset: 'LNGC_VESSEL', total: lngcVessels.length, eligible: lngcVessels.filter((x) => x.eligibleForOptimization).length, referenceOnly: lngcVessels.filter((x) => !x.eligibleForOptimization).length, activeFields: ['capacityM3', 'speedKnot', 'rentPerDayUSD', 'voyageTonPerDay', 'ballastTonPerDay', 'berthTonPerDay', 'draft', 'capexUSD (own mode)'], storedOnlyFields: ['lpp', 'breadth', 'gt', 'dwt'], source: `${FILES.supply}#LNGC!A2:AW${lngcSheet.rowCount}` },
      { dataset: 'FSRU_ASSET', total: fsruAssetBenchmarks.length, activeInFormula: true, activeFields: ['storageM3', 'sendoutMmscfd', 'capexUsd', 'totalOpexUsdDay', 'tcBaseUsdDay', 'draftM'], note: 'Compatible asset candidates are compared as own (annualised CAPEX + operating OPEX) versus charter (TC only); asset draft is used when numeric, otherwise the 9 m screening proxy remains.', source: `${FILES.supply}#FSRU_V2` },
      { dataset: 'ENGINEERING_WORKSHEETS', total: sourceSheets.length, activeInFormula: false, note: 'Workbook sheet snapshots are archived in Prisma for traceability; only explicitly mapped model inputs feed formulas.' },
      { dataset: 'MARINE_FACILITY_PARAMETER', total: marineFacilityRecords.length, activeInFormula: false, source: `${FILES.marine}#Master Data` },
    ],
  };
  const vesselAliases = { 'Shinju Maru No. 2': 'Shinju Maru', 'Norgas Innovation': 'Norgas' };
  const saved = await prisma.$transaction(async (tx) => {
    const existing = await tx.$queryRaw`SELECT "name" FROM "Vessel"`;
    const existingNames = new Map(existing.map((x) => [x.name.toLowerCase(), x.name]));
    for (const imported of lngcVessels) {
      const proposedName = vesselAliases[imported.name] || imported.name;
      const name = existingNames.get(proposedName.toLowerCase()) || proposedName;
      await tx.$executeRaw`
        INSERT INTO "Vessel"
          ("name", "capacityM3", "speedKnot", "rentPerDayUSD", "voyageTonPerDay", "ballastTonPerDay",
           "berthTonPerDay", "lpp", "breadth", "draft", "gt", "dwt", "capexUSD", "eligibleForOptimization")
        VALUES
          (${name}, ${imported.capacityM3}, ${imported.speedKnot}, ${imported.rentPerDayUSD},
           ${imported.voyageTonPerDay}, ${imported.ballastTonPerDay}, ${imported.berthTonPerDay},
           ${imported.lpp}, ${imported.breadth}, ${imported.draft}, ${imported.gt}, ${imported.dwt},
           ${imported.capexUSD}, ${imported.eligibleForOptimization})
        ON CONFLICT ("name") DO UPDATE SET
          "capacityM3" = EXCLUDED."capacityM3",
          "speedKnot" = EXCLUDED."speedKnot",
          "rentPerDayUSD" = EXCLUDED."rentPerDayUSD",
          "voyageTonPerDay" = EXCLUDED."voyageTonPerDay",
          "ballastTonPerDay" = EXCLUDED."ballastTonPerDay",
          "berthTonPerDay" = EXCLUDED."berthTonPerDay",
          "lpp" = COALESCE(EXCLUDED."lpp", "Vessel"."lpp"),
          "breadth" = COALESCE(EXCLUDED."breadth", "Vessel"."breadth"),
          "draft" = EXCLUDED."draft",
          "gt" = COALESCE(EXCLUDED."gt", "Vessel"."gt"),
          "dwt" = COALESCE(EXCLUDED."dwt", "Vessel"."dwt"),
          "capexUSD" = EXCLUDED."capexUSD",
          "eligibleForOptimization" = EXCLUDED."eligibleForOptimization"
      `;
      existingNames.set(name.toLowerCase(), name);
    }
    for (const record of engineeringRecords) {
      await tx.$executeRaw`
        INSERT INTO "LNGEngineeringReference"
          ("id", "dataset", "recordKey", "name", "capacityM3", "sourceFile", "sourceSheet", "sourceRow", "data", "importedAt")
        VALUES
          (${record.id}, ${record.dataset}, ${record.recordKey}, ${record.name}, ${record.capacityM3},
           ${record.sourceFile}, ${record.sourceSheet}, ${record.sourceRow}, ${JSON.stringify(record.data)}::jsonb, NOW())
        ON CONFLICT ("id") DO UPDATE SET
          "dataset" = EXCLUDED."dataset",
          "recordKey" = EXCLUDED."recordKey",
          "name" = EXCLUDED."name",
          "capacityM3" = EXCLUDED."capacityM3",
          "sourceFile" = EXCLUDED."sourceFile",
          "sourceSheet" = EXCLUDED."sourceSheet",
          "sourceRow" = EXCLUDED."sourceRow",
          "data" = EXCLUDED."data",
          "importedAt" = NOW()
      `;
    }
    return saveConfig(config, null, snapshot.version, tx);
  });
  return {
    ...saved,
    importedVessels: lngcVessels.length,
    eligibleVessels: lngcVessels.filter((x) => x.eligibleForOptimization).length,
    referenceRecords: engineeringRecords.length,
  };
}

importData()
  .then((saved) => {
    console.log(`Imported engineering reference data into LayeredSupplyChainConfig v${saved.version}.`);
    console.log(`Includes ${saved.config.ASSUMPTIONS.jetty.lngcCostBands.length} LNGC jetty bands, ${saved.config.ASSUMPTIONS.jetty.fsruModuleCosts.length} FSRU module classes, ${saved.config.ENGINEERING_REFERENCE_DATA.fsruAssets.length} FSRU asset benchmarks, ${saved.config.OFFSHORE_PIPE_CURVE.length} offshore pipe points and ${saved.config.ONSHORE_PIPE_CURVE.length} onshore pipe points.`);
    console.log(`Seeded ${saved.eligibleVessels}/${saved.importedVessels} eligible LNGC candidates into Vessel and ${saved.referenceRecords} engineering records into LNGEngineeringReference.`);
  })
  .catch((error) => {
    console.error('Failed to import engineering workbook data:', error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
