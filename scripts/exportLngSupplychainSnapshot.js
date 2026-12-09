'use strict';
// Mengekspor tabel supply chain PostgreSQL menjadi file JSON seed (prisma/seedData/lngSupplychain/*.json).
// File inilah sumber seed tunggal (prisma/seedLngSupplychain.js) sehingga repositori cukup untuk mengisi database dari nol.
//   node scripts/exportLngSupplychainSnapshot.js
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Prisma } = require('@prisma/client');
const prisma = require('../config/db');

const OUT = path.join(__dirname, '../prisma/seedData/lngSupplychain');

// key berkas -> model Prisma (urutan dan nama key mengikuti objek `data` pada seedLngSupplychain.js)
const TABLES = {
  sources: 'SupplyChainSourceFile',
  parameters: 'ModelParameter',
  siteConditions: 'SiteCondition',
  trestleScenarioFactors: 'TrestleScenarioFactor',
  jettyLngcCostBands: 'JettyLngcCostBand',
  fsruModuleCosts: 'FsruModuleCost',
  siteSensitivity: 'SiteSensitivity',
  fsruAssets: 'FsruAsset',
  fsuCandidates: 'FsuCandidate',
  trestleScenarios: 'TrestleScenarioCapex',
  regasPump: 'RegasPumpCapex',
  receivingConfigs: 'ReceivingConfig',
  'legacy.curves': 'CapexCurvePoint',
  'legacy.oruCapex': 'OruCapex',
  'legacy.oruCombos': 'OruModuleCombo',
  'legacy.fsruConversion': 'FsruConversionOption',
  'legacy.regasModules': 'RegasModuleSpec',
  'legacy.vessels': 'Vessel',
  'legacy.lngcParams': 'LngcOperatingParam',
};
// Kolom yang diisi ulang saat seed (relasi ke Vessel ditautkan berdasarkan nama kapal).
const EXTRA_DROP = { LngcOperatingParam: ['vesselId'] };

const models = Object.fromEntries(Prisma.dmmf.datamodel.models.map((m) => [m.name, m]));

function seedColumns(model) {
  const drop = new Set(EXTRA_DROP[model.name] || []);
  return model.fields.filter((f) => f.kind !== 'object' && !drop.has(f.name)
    && !(f.isId && f.hasDefaultValue) && !f.isUpdatedAt
    && !(f.hasDefaultValue && f.type === 'DateTime' && /^(createdAt|updatedAt|seededAt)$/.test(f.name))).map((f) => f.name);
}

async function readRows(model) {
  const cols = seedColumns(model);
  const dateCols = new Set(model.fields.filter((f) => f.type === 'DateTime').map((f) => f.name));
  const order = model.primaryKey ? model.primaryKey.fields : [model.fields.find((f) => f.isId)?.name].filter(Boolean);
  const orderBy = order.length ? `ORDER BY ${order.map((c) => `t."${c}"`).join(', ')}` : '';
  const select = cols.map((c) => `'${c}', t."${c}"`).join(', ');
  // jsonb -> teks -> JSON.parse menjaga nilai double persis seperti di database.
  const out = await prisma.$queryRawUnsafe(
    `SELECT COALESCE(jsonb_agg(jsonb_build_object(${select}) ${orderBy}), '[]'::jsonb)::text AS j FROM "${model.name}" t`,
  );
  const rows = JSON.parse(out[0].j);
  // Nama kapal harus unik tanpa membedakan huruf besar/kecil; pertahankan baris hasil workbook (eligible) bila ada duplikat.
  if (model.name === 'Vessel') {
    const best = new Map();
    for (const r of rows) {
      const key = r.name.trim().toLowerCase();
      const cur = best.get(key);
      if (!cur || (r.eligibleForOptimization && !cur.eligibleForOptimization)) best.set(key, r);
    }
    rows.splice(0, rows.length, ...best.values());
  }
  // Kolom timestamp(3) disimpan sebagai UTC tanpa zona; Prisma mewajibkan ISO-8601 dengan "Z".
  if (dateCols.size) for (const r of rows) for (const c of dateCols) if (typeof r[c] === 'string' && !/(Z|[+-]\d\d:?\d\d)$/.test(r[c])) r[c] += 'Z';
  return rows;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const summary = {};
  for (const [key, name] of Object.entries(TABLES)) {
    const rows = await readRows(models[name]);
    const body = `[\n${rows.map((r) => JSON.stringify(r)).join(',\n')}\n]\n`;
    fs.writeFileSync(path.join(OUT, `${key}.json`), body);
    summary[key] = rows.length;
  }
  console.log('Snapshot seed ditulis ke', OUT, JSON.stringify(summary));
}

main().catch((e) => { console.error('Ekspor snapshot gagal:', e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
