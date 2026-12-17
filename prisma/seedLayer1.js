/**
 * Seed: data Layer 1 (sumber kebenaran katalog & hasil Layer 1) -> PostgreSQL.
 *
 * Seluruh dataset Layer 1 (backend/prisma/data_*.json, backend/data/weather_*.json, seedSupplyChain.js,
 * reseedVessels.js, seedLngProperties.js, seedRiskMatrix.js) dipindahkan ke tabel Prisma sehingga engine Layer 1
 * menghasilkan keluaran identik sambil membaca dari database.
 *
 * File sumber ada di prisma/seedData/layer1/ (hanya input seed; tidak pernah dibaca saat runtime).
 * Urutan seed penuh: seedLayer1.js -> seedLngSupplychain.js (memanggil seedLayer2). seedLayer1 juga memanggil
 * seedVesselFromLngcXlsx.fillVessels() untuk melengkapi kolom Vessel yang masih NULL dan menghitung Hs maks. Kapal Layer 1 tidak ditimpa oleh seed berikutnya.
 *
 * Run:   node prisma/seedLayer1.js            (idempotent)
 *        node prisma/seedLayer1.js --skip-weather   (skip the 39,891-cell weather grid)
 */
const fs = require('fs');
const path = require('path');
const prisma = require('../config/db');

const DIR = path.join(__dirname, 'seedData', 'layer1');
const read = (...p) => JSON.parse(fs.readFileSync(path.join(DIR, ...p), 'utf8'));
const SKIP_WEATHER = process.argv.includes('--skip-weather');

/*
 * Reference rows are written with raw SQL (`jsonb_populate_recordset`) instead of Prisma `createMany`:
 * the Prisma query engine parses JSON numbers with ~1 ULP error, which would make the stored
 * values differ from the original JSON in the last digit. Passing the batch as JSON *text* lets
 * PostgreSQL parse every number exactly, so engine results stay identical to Code Layer 1.
 */
async function rawBulkInsert(table, rows, columns) {
  if (!rows.length) return;
  const list = (columns || Object.keys(rows[0])).map((c) => `"${c}"`).join(', ');
  await prisma.$executeRawUnsafe(
    `INSERT INTO "${table}" (${list}) SELECT ${list} FROM jsonb_populate_recordset(NULL::"${table}", $1::jsonb)`,
    JSON.stringify(rows),
  );
}

async function batchCreate(table, rows, size = 1000, columns) {
  for (let i = 0; i < rows.length; i += size) {
    await rawBulkInsert(table, rows.slice(i, i + size), columns);
  }
}

async function replaceTable(table, rows, label, size = 1000) {
  await prisma.$executeRawUnsafe(`DELETE FROM "${table}"`);
  await batchCreate(table, rows, size);
  console.log(`  ✓ ${label}: ${rows.length} rows`);
}

async function putMeta(key, payload, sourceFile) {
  await prisma.$executeRawUnsafe(
    `INSERT INTO "Layer1ReferenceMeta" ("key", "payload", "sourceFile", "updatedAt")
     VALUES ($1, $2::jsonb, $3, NOW())
     ON CONFLICT ("key") DO UPDATE SET "payload" = EXCLUDED."payload", "sourceFile" = EXCLUDED."sourceFile", "updatedAt" = NOW()`,
    key, JSON.stringify(payload), sourceFile || null,
  );
}

async function seedReferenceCatalogs() {
  console.log('Reference catalogs (data_*.json):');

  const tank = read('data_tank_storage_2021.json');
  await putMeta('tank_storage_2021', tank, 'data_tank_storage_2021.json');

  const inflasi = read('data_inflasi_tahunan.json');
  await putMeta('inflasi.metadata', inflasi.metadata, 'data_inflasi_tahunan.json');
  await replaceTable('Layer1InflationRate', Object.values(inflasi.inflation).map((r) => ({
    year: r.year, rate: r.rate, percentage: r.percentage ?? null, period: r.period ?? null,
  })), 'Layer1InflationRate');
  // "Inflasi" is the inflation source at runtime: add only the years it lacks (existing rows are never overwritten).
  const added = await prisma.$executeRawUnsafe(
    `INSERT INTO "Inflasi" ("year", "rate", "updatedAt")
     SELECT l."year", ROUND((l."rate" * 100)::numeric, 4)::float8, NOW() FROM "Layer1InflationRate" l
     ON CONFLICT ("year") DO NOTHING`,
  );
  console.log(`  ✓ Inflasi: ${added} missing year(s) added (existing years kept)`);

  const kurs = read('data_kurs_tahunan.json');
  await putMeta('kurs.metadata', kurs.metadata, 'data_kurs_tahunan.json');
  await replaceTable('Layer1ExchangeRate', Object.values(kurs.rates).map((r) => ({
    year: r.year, avgKurs: r.avgKurs, minKurs: r.minKurs ?? null, maxKurs: r.maxKurs ?? null, tradingDays: r.tradingDays ?? null,
  })), 'Layer1ExchangeRate');

  await replaceTable('Layer1OrfCapex', read('data_orf_2025.json').map((r, seq) => ({
    seq, capacityMmscfd: r.capacityMMSCFD, capexIdr: r.capexIDR, year: r.year,
    pipelineDiameterDesc: r.pipelineDiameterDesc ?? null, pipelineLines: r.pipelineLines ?? [],
  })), 'Layer1OrfCapex');

  await replaceTable('Layer1RegasPumpCapex', read('data_regas_pump_2025.json').map((r, seq) => ({
    seq, capacityMmscfd: r.capacityMMSCFD, capexRegasPumpIdr: r.capexRegasPumpIDR, year: r.year,
  })), 'Layer1RegasPumpCapex');

  await replaceTable('Layer1OffshorePipelineCost', read('data_offshore_pipeline_2023.json').map((r, seq) => ({
    seq, lengthKm: r.lengthKm, costPerMeterInchUsd: r.costPerMeterInchUSD, baseYear: r.baseYear,
    costPerMeterInchIdr2023: r.costPerMeterInchIDR_2023, kursBi2023: r.kurs_bi_2023,
  })), 'Layer1OffshorePipelineCost');

  await replaceTable('Layer1OnshorePipelineCost', read('data_onshore_pipeline_2027.json').map((r, seq) => ({
    seq, lengthMeters: r.lengthMeters, lengthKm: r.lengthKm, costPerDiaInchUsd: r.costPerDiaInchUSD,
    baseYear: r.baseYear, unit: r.unit ?? null, note: r.note ?? null,
  })), 'Layer1OnshorePipelineCost');

  await replaceTable('Layer1TerminalMaster', read('data_terminal_master.json').map((r, seq) => ({
    seq, terminalId: r.terminalId, name: r.name, payload: r,
  })), 'Layer1TerminalMaster');

  await replaceTable('Layer1LngcCatalog', read('data_lngc_2022.json').map((r, seq) => ({
    seq, name: r.name, capacityM3: r.capacityM3, payload: r,
  })), 'Layer1LngcCatalog');

  const fsru = read('data_fsru_v2.json');
  await putMeta('fsru.metadata', fsru.metadata, 'data_fsru_v2.json');
  await putMeta('fsru.indonesian_original_capex_basis', fsru.indonesian_original_capex_basis, 'data_fsru_v2.json');
  await replaceTable('Layer1FsruVessel', fsru.vessels.map((r, seq) => ({
    seq, fsruName: r.fsru_name, storageM3: r.storage_m3 ?? null, payload: r,
  })), 'Layer1FsruVessel');

  const fsu = read('data_fsu_2026.json');
  await putMeta('fsu.metadata', fsu.metadata, 'data_fsu_2026.json');
  await replaceTable('Layer1FsuCandidate', fsu.candidates.map((r, seq) => ({
    seq, candidateName: r.candidate_name, capacityM3: r.capacity_m3 ?? null, payload: r,
  })), 'Layer1FsuCandidate');

  // Jetty matrices (LNGC + FSRU)
  const jettyRows = [];
  const jl = read('data_jetty_lngc_site_sensitivity.json');
  await putMeta('jettyLngc.header', { sheetName: jl.sheetName, sourceFile: jl.sourceFile, metadata: jl.metadata }, 'data_jetty_lngc_site_sensitivity.json');
  jl.siteConditions.forEach((r, seq) => jettyRows.push({ dataset: 'lngc', section: 'siteConditions', seq, name: r.id, capacityM3: null, payload: r }));
  jl.vessels.forEach((r, seq) => jettyRows.push({ dataset: 'lngc', section: 'vessels', seq, name: r.vesselName, capacityM3: r.capacityM3 ?? null, payload: r }));
  jl.lngcFleetJettyCapex.forEach((r, seq) => jettyRows.push({ dataset: 'lngc', section: 'fleet', seq, name: r.vesselName, capacityM3: r.capacityM3 ?? null, payload: r }));
  const jf = read('data_jetty_fsru_site_sensitivity.json');
  await putMeta('jettyFsru.header', { sheetName: jf.sheetName, sourceFile: jf.sourceFile, metadata: jf.metadata }, 'data_jetty_fsru_site_sensitivity.json');
  jf.siteConditions.forEach((r, seq) => jettyRows.push({ dataset: 'fsru', section: 'siteConditions', seq, name: r.siteCode, capacityM3: null, payload: r }));
  jf.vessels.forEach((r, seq) => jettyRows.push({ dataset: 'fsru', section: 'vessels', seq, name: r.vesselName, capacityM3: r.capacityM3 ?? null, payload: r }));
  jf.fsruFleetJettyCapex.forEach((r, seq) => jettyRows.push({ dataset: 'fsru', section: 'fleet', seq, name: r.fsruName, capacityM3: r.fsruCapacityM3 ?? null, payload: r }));
  await replaceTable('Layer1JettyCatalogRow', jettyRows, 'Layer1JettyCatalogRow', 200);

  // Trestle scenarios
  const trestle = read('data_trestle_database_2026.json');
  await putMeta('trestle.header', { description: trestle.description, baseYear: trestle.baseYear, totalScenarios: trestle.totalScenarios }, 'data_trestle_database_2026.json');
  await replaceTable('Layer1TrestleScenario', trestle.scenarios.map((s, seq) => ({
    seq,
    level: s.level, siteCondition: s.siteCondition, depthM: s.depthM, trestleLengthM: s.trestleLengthM,
    engineScenario: s.engineScenario, slopeAngleDeg: s.slopeAngleDeg ?? null,
    trestleFunction: s.trestleFunction, pileType: s.pileType, pipelineFunction: s.pipelineFunction,
    diameterPipelineInch: s.diameterPipelineInch,
    upperCapexUSD: s.upperCapexUSD ?? null, pilingCapexUSD: s.pilingCapexUSD ?? null,
    substructureCapexUSD: s.substructureCapexUSD ?? null, totalTrestleCapexUSD: s.totalTrestleCapexUSD ?? null,
    totalPipelineCapexUSD: s.totalPipelineCapexUSD ?? null, totalTrestlePlusPipelineUSD: s.totalTrestlePlusPipelineUSD ?? null,
    pilePenetrationM: s.pilePenetrationM ?? null, installedPileM: s.installedPileM ?? null,
    upperCapexIDR2022: s.upperCapexIDR_2022 ?? null, pilingCapexIDR2022: s.pilingCapexIDR_2022 ?? null,
    substructureCapexIDR2022: s.substructureCapexIDR_2022 ?? null, totalTrestleCapexIDR2022: s.totalTrestleCapexIDR_2022 ?? null,
    totalPipelineCapexIDR2022: s.totalPipelineCapexIDR_2022 ?? null,
    totalTrestlePlusPipelineIDR2022: s.totalTrestlePlusPipelineIDR_2022 ?? null,
  })), 'Layer1TrestleScenario', 500);
}

async function seedWeather() {
  console.log('Weather datasets (Copernicus):');
  const g = read('weather', 'weather_grid_monthly_extremes_39k.json');
  await putMeta('weather.grid39k.metadata', g.metadata, 'weather_grid_monthly_extremes_39k.json');
  const months = Array.from({ length: 12 }, (_, i) => String(i + 1));
  const cells = g.coords.map((c, i) => ({
    idx: i, latitude: c[0], longitude: c[1],
    maxHs: g.all_time.max_hs[i] ?? null, maxHsDate: g.all_time.date_hs[i] ?? null,
    maxWind: g.all_time.max_wind[i] ?? null, maxWindDate: g.all_time.date_wind[i] ?? null,
    monthlyHs: months.map((m) => g.monthly_hs[m][i] ?? null),
    monthlyWind: months.map((m) => g.monthly_wind[m][i] ?? null),
  }));
  await replaceTable('Layer1WeatherGridCell', cells, 'Layer1WeatherGridCell', 1000);

  await prisma.$executeRawUnsafe('DELETE FROM "Layer1WeatherRegionExtreme"');
  for (const kind of ['forecast', 'history']) {
    const data = read('weather', `weather_${kind}_monthly_extremes.json`);
    const rows = Object.entries(data).map(([key, v]) => ({
      kind, region: key, latitude: v.lat, longitude: v.lon, months: v.months || {},
      allTimeMaxWave: v.all_time_max_wave ?? null, allTimeMaxWind: v.all_time_max_wind ?? null,
      worstWaveMonth: v.worst_wave_month ?? null, worstWindMonth: v.worst_wind_month ?? null,
    }));
    await batchCreate('Layer1WeatherRegionExtreme', rows, 100);
    console.log(`  ✓ Layer1WeatherRegionExtreme[${kind}]: ${rows.length} rows`);
  }
}

// Same alias list as seedLngSupplychain.js (Layer 1 catalog name -> name used by the layered workbook).
// Names that only differ in case, spaces or punctuation are matched automatically and do not need an entry here.
const VESSEL_ALIASES = { 'Shinju Maru No. 2': 'Shinju Maru', 'Norgas Innovation': 'Norgas' };

/*
 * Layer 2/3 read operating data (fuel, BOR, transfer rate, emission factors) through LngcOperatingParam.vesselId.
 * Some Layer 1 vessels are the same ship as an older row that only differs in case or by alias (e.g. "Shinju Maru" vs
 * "Shinju Maru No. 2"); upserting by name creates a second row without operating data and the old row stays eligible.
 * Move the operating-data link to the Layer 1 row and retire the older duplicate from optimisation (rows are kept).
 */
async function alignLayeredVesselAliases(layer1Names) {
  const vessels = await prisma.$queryRawUnsafe(`SELECT "id", "name" FROM "Vessel"`);
  const byName = new Map(vessels.map((v) => [v.name, v]));
  let changed = 0;
  for (const name of layer1Names) {
    const current = byName.get(name);
    if (!current) continue;
    const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
    const key = norm(name);
    const olderNames = new Set(vessels.filter((v) => v.id !== current.id && norm(v.name) === key).map((v) => v.name));
    if (VESSEL_ALIASES[name] && byName.has(VESSEL_ALIASES[name])) olderNames.add(VESSEL_ALIASES[name]);
    for (const olderName of olderNames) {
      const older = byName.get(olderName);
      const moved = await prisma.$executeRawUnsafe(
        `UPDATE "LngcOperatingParam" SET "vesselId" = $1 WHERE "vesselId" = $2
           AND NOT EXISTS (SELECT 1 FROM "LngcOperatingParam" x WHERE x."vesselId" = $1)`,
        current.id, older.id,
      );
      const retired = await prisma.$executeRawUnsafe(
        `UPDATE "Vessel" SET "eligibleForOptimization" = FALSE WHERE "id" = $1 AND "eligibleForOptimization" = TRUE`, older.id,
      );
      if (moved || retired) { changed++; console.log(`  ✓ Vessel alias: "${olderName}" -> "${name}" (operating data moved: ${moved ? 'yes' : 'no'}, older row retired: ${retired ? 'yes' : 'no'})`); }
    }
  }
  if (changed) {
    await prisma.$executeRawUnsafe(`UPDATE "SupplyChainDataVersion" SET "version" = "version" + 1, "seededAt" = NOW(), "note" = 'align vessel aliases' WHERE "id" = 1`);
  }
}

async function seedMasterData() {
  console.log('Master data (Location, OruCapex, DistanceRoute, Vessel, LngProperty, RiskMatrix):');
  const master = read('masterData.json');

  for (const l of master.locations) {
    await prisma.location.upsert({
      where: { name: l.name },
      update: { type: l.type, latitude: l.latitude, longitude: l.longitude, province: l.province, year: l.year },
      create: l,
    });
  }
  console.log(`  ✓ Location: ${master.locations.length} upserted`);

  for (const o of master.oruPlants) {
    await prisma.oruCapex.upsert({
      where: { plantName: o.plantName },
      update: { fixCapexUSD: o.fixCapexUSD, province: o.province, capacityValue: o.capacityValue, unit: o.unit, year: o.year },
      create: o,
    });
  }
  console.log(`  ✓ OruCapex: ${master.oruPlants.length} upserted`);

  for (const r of master.routes) {
    for (const [origin, destination] of [[r.origin, r.destination], [r.destination, r.origin]]) {
      await prisma.distanceRoute.upsert({
        where: { origin_destination: { origin, destination } },
        update: { nauticalMiles: r.nauticalMiles },
        create: { origin, destination, nauticalMiles: r.nauticalMiles },
      });
    }
  }
  console.log(`  ✓ DistanceRoute: ${master.routes.length * 2} directional rows upserted`);

  // Fleet: identical field mapping to Code Layer 1 reseedVessels.js. `depth` is intentionally null
  // (reseedVessels never set it) so Holtrop & Mennen defaults match the reference results.
  const fleet = read('data_lngc_2022.json');
  for (const v of fleet) {
    const lpp = v.lpp != null ? v.lpp : (v.loa != null ? parseFloat((v.loa * 0.95).toFixed(2)) : null);
    const data = {
      capacityM3: v.capacityM3, speedKnot: v.speedKnot, draft: v.draft,
      rentPerDayUSD: v.rentPerDayUSD, capexUSD: v.capexUSD,
      voyageTonPerDay: v.voyageTonPerDay || 0.0, ballastTonPerDay: v.ballastTonPerDay || 0.0, berthTonPerDay: v.berthTonPerDay || 0.0,
      loa: v.loa || null, lpp, breadth: v.beam || null, depth: null,
      gt: v.gt || null, dwt: v.dwt || null, borPctDay: v.borPctDay || null,
      propulsion: v.propulsion || 'Mekanis', fuelType: v.fuelType || 'LNG', engineTypeIMO: v.engineTypeIMO || 'Non-LNG',
      pilotMDOVoyage: v.pilotMDOVoyage || 0.0, pilotMDOBallast: v.pilotMDOBallast || 0.0, unberthFuel: v.unberthFuel || 0.0,
      gasConsumption: v.gasConsumption || null, builtYear: v.builtYear || null, transferRateM3H: v.transferRateM3H || null,
      withBulb: true, portCostLTP: 0, portCostDelay: 0, portCostPerLocation: 0, eligibleForOptimization: true,
    };
    await prisma.vessel.upsert({ where: { name: v.name }, update: data, create: { name: v.name, ...data } });
  }
  console.log(`  ✓ Vessel: ${fleet.length} Layer 1 LNGC upserted`);
  await alignLayeredVesselAliases(fleet.map((v) => v.name));

  for (const item of master.lngProperties) {
    const { terminalName, ...rest } = item;
    await prisma.lngProperty.upsert({ where: { terminalName }, update: rest, create: item });
  }
  console.log(`  ✓ LngProperty: ${master.lngProperties.length} upserted`);

  const risks = read('riskMatrixData.json');
  for (const r of risks) {
    await prisma.riskMatrix.upsert({
      where: { riskCode: r.riskCode },
      update: { variable: r.variable, values: r.values },
      create: { riskCode: r.riskCode, variable: r.variable, values: r.values },
    });
  }
  console.log(`  ✓ RiskMatrix: ${risks.length} upserted`);
}

async function main() {
  console.log('Seeding Layer 1 reference data...');
  await seedReferenceCatalogs();
  if (!SKIP_WEATHER) await seedWeather();
  await seedMasterData();
  // Lengkapi kolom Vessel yang masih NULL (duplikat/alias lama) dari data LNGC_Final_10 tertanam + hitung Hs maks.
  await require('./seedVesselFromLngcXlsx').fillVessels(prisma);
  // Batas gelombang & angin per kapal (VWRM transit + TOM per fase) dari HS_MAX_LNGC_ENERGIS_VWRM_dan_TOM (tertanam).
  await require('./seedVesselWeatherLimit').fillVesselWeatherLimits(prisma);

  // Vessel/fleet data changed: bump the catalog version so cached layered results are not reused.
  await prisma.supplyChainDataVersion.upsert({
    where: { id: 1 },
    update: { version: { increment: 1 }, seededAt: new Date(), note: 'Layer 1 reference data seeded (seedLayer1.js)' },
    create: { id: 1, version: 1, note: 'Layer 1 reference data seeded (seedLayer1.js)' },
  });
  console.log('\n✅ Layer 1 seed complete.');
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
