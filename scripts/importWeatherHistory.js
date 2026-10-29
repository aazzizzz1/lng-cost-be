const fs = require('fs');
const path = require('path');
const readline = require('readline');
const prisma = require('../config/db');
const { Prisma } = require('@prisma/client');

const BATCH_SIZE = 2000;
const SCHEMA = 'weather-history-3h-v1';
const METADATA_PREFIX = '{"_metadata":';
const RECORDS_SUFFIX = ',"records":[';

function parseRecord(record, lineNumber) {
  const timestamp = new Date(record?.timestamp);
  const { latitude, longitude, wave_height: waveHeight, wind_speed: windSpeed } = record || {};
  if (typeof record?.region !== 'string' || !record.region || Number.isNaN(timestamp.getTime())
    || [latitude, longitude, waveHeight, windSpeed].some((v) => !Number.isFinite(v))
    || waveHeight < 0 || windSpeed < 0
    || timestamp.getUTCMinutes() !== 0 || timestamp.getUTCHours() % 3 !== 0) {
    throw new Error(`Invalid history row at line ${lineNumber}.`);
  }
  return { region: record.region, latitude, longitude, timestamp, waveHeight, windSpeed };
}

async function importBatch(batch) {
  const values = Prisma.join(batch.map((r) => Prisma.sql`(
    ${r.region}, (${r.timestamp.toISOString()}::timestamptz AT TIME ZONE 'UTC'), ${r.latitude}, ${r.longitude},
    ${r.waveHeight}, ${r.windSpeed}, NOW(), NOW()
  )`));
  // Same table as the forecast so history + forecast form one continuous timeline.
  await prisma.$executeRaw(Prisma.sql`
    INSERT INTO "WeatherForecast3h"
      ("region", "timestamp", "latitude", "longitude", "waveHeight", "windSpeed", "importedAt", "updatedAt")
    VALUES ${values}
    ON CONFLICT ("region", "timestamp") DO UPDATE SET
      "latitude" = EXCLUDED."latitude",
      "longitude" = EXCLUDED."longitude",
      "waveHeight" = EXCLUDED."waveHeight",
      "windSpeed" = EXCLUDED."windSpeed",
      "updatedAt" = NOW()
  `);
}

async function importHistory(inputPath) {
  const reader = readline.createInterface({ input: fs.createReadStream(inputPath), crlfDelay: Infinity });
  let batch = [];
  let imported = 0;
  let lineNumber = 0;
  let nextLog = 100000;
  let foundRecords = false;
  let foundEnd = false;
  for await (const rawLine of reader) {
    lineNumber += 1;
    const line = rawLine.trim();
    if (!foundRecords) {
      if (!line.startsWith(METADATA_PREFIX) || !line.endsWith(RECORDS_SUFFIX)) continue;
      const metadata = JSON.parse(line.slice(METADATA_PREFIX.length, -RECORDS_SUFFIX.length));
      if (metadata?.schema !== SCHEMA) throw new Error(`Expected ${SCHEMA} artifact with records[].`);
      foundRecords = true;
      continue;
    }
    if (line === ']}') {
      foundEnd = true;
      break;
    }
    if (!line) continue;
    batch.push(parseRecord(JSON.parse(line.replace(/^,/, '')), lineNumber));
    if (batch.length < BATCH_SIZE) continue;
    await importBatch(batch);
    imported += batch.length;
    batch = [];
    if (imported >= nextLog) {
      console.log(`Imported ${imported.toLocaleString()} historical weather rows...`);
      nextLog += 100000;
    }
  }
  if (!foundRecords) throw new Error(`Expected ${SCHEMA} artifact with records[].`);
  if (!foundEnd) throw new Error('History artifact ended before the records array was closed.');
  if (batch.length) {
    await importBatch(batch);
    imported += batch.length;
  }
  if (!imported) throw new Error('No historical weather rows found.');
  return imported;
}

async function main() {
  const inputArg = process.argv[2];
  if (!inputArg) {
    throw new Error('Usage: npm run import:weather-history -- <weather_history.json>');
  }
  const inputPath = path.resolve(process.cwd(), inputArg);
  const imported = await importHistory(inputPath);
  console.log(`Imported ${imported.toLocaleString()} historical weather rows from ${inputPath}.`);
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(`Weather history import failed: ${error.message}`);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = { importHistory };
