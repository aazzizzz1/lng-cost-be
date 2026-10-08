const fs = require('fs');
const path = require('path');
const readline = require('readline');
const prisma = require('../config/db');
const { Prisma } = require('@prisma/client');

const requiredMetrics = ['wave_max', 'wave_mean', 'wind_max', 'wind_mean'];
const THREE_HOUR_SCHEMA = 'weather-forecast-3h-v2';
const BATCH_SIZE = 500;

function parseArguments() {
  const inputPath = process.argv[2];
  if (!inputPath) {
    throw new Error('Usage: npm run import:weather-forecast -- <forecast-json-path>');
  }
  return path.resolve(process.cwd(), inputPath);
}

function validateMetric(value, name, zone, year, month) {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid ${name} for ${zone}/${year}/${month}.`);
  }
  return value;
}

function parseRecords(document) {
  const records = [];
  for (const [zone, years] of Object.entries(document)) {
    if (zone.startsWith('_')) continue;
    if (!years || typeof years !== 'object') {
      throw new Error(`Invalid forecast zone: ${zone}.`);
    }
    for (const [yearText, months] of Object.entries(years)) {
      const year = Number.parseInt(yearText, 10);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        throw new Error(`Invalid year: ${yearText}.`);
      }
      for (const [monthText, values] of Object.entries(months)) {
        const month = Number.parseInt(monthText, 10);
        if (!Number.isInteger(month) || month < 1 || month > 12 || !values) {
          throw new Error(`Invalid month: ${zone}/${yearText}/${monthText}.`);
        }
        for (const metric of requiredMetrics) {
          validateMetric(values[metric], metric, zone, year, month);
        }
        records.push({
          zone,
          year,
          month,
          waveMax: values.wave_max,
          waveMean: values.wave_mean,
          windMax: values.wind_max,
          windMean: values.wind_mean,
        });
      }
    }
  }
  if (!records.length) throw new Error('No forecast records found.');
  return records;
}

function parseThreeHourRecord(record, index) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`Invalid 3-hour forecast at forecasts[${index}].`);
  }
  const timestamp = new Date(record.timestamp);
  const values = [record.latitude, record.longitude, record.wave_height, record.wind_speed];
  if (typeof record.region !== 'string' || !record.region.trim() || Number.isNaN(timestamp.getTime())
    || values.some((value) => !Number.isFinite(value)) || record.wave_height < 0 || record.wind_speed < 0) {
    throw new Error(`Invalid 3-hour forecast at forecasts[${index}].`);
  }
  if (timestamp.getUTCMinutes() !== 0 || timestamp.getUTCSeconds() !== 0 || timestamp.getUTCHours() % 3 !== 0) {
    throw new Error(`Forecast timestamp must be aligned to a 3-hour UTC boundary: ${record.timestamp}.`);
  }
  return {
    region: record.region,
    timestamp,
    latitude: record.latitude,
    longitude: record.longitude,
    waveHeight: record.wave_height,
    windSpeed: record.wind_speed,
  };
}

async function* readThreeHourRecords(inputPath) {
  const reader = readline.createInterface({
    input: fs.createReadStream(inputPath),
    crlfDelay: Infinity,
  });
  const metadataPrefix = '{"_metadata":';
  const forecastSuffix = ',"forecasts":[';
  let foundForecasts = false;
  let foundEnd = false;
  let count = 0;

  for await (const rawLine of reader) {
    const line = rawLine.trim();
    if (!foundForecasts) {
      if (!line.startsWith(metadataPrefix) || !line.endsWith(forecastSuffix)) continue;
      const metadata = JSON.parse(line.slice(metadataPrefix.length, -forecastSuffix.length));
      if (metadata?.schema !== THREE_HOUR_SCHEMA) {
        throw new Error(`Expected ${THREE_HOUR_SCHEMA} artifact with forecasts[].`);
      }
      foundForecasts = true;
      continue;
    }
    if (line === ']}') {
      foundEnd = true;
      break;
    }
    if (!line) continue;

    const recordText = line.replace(/^,/, '').replace(/,$/, '').trim();
    if (!recordText || recordText === '[') continue;
    const record = parseThreeHourRecord(JSON.parse(recordText), count);
    count += 1;
    yield record;
  }
  if (!foundForecasts) throw new Error(`Expected ${THREE_HOUR_SCHEMA} artifact with forecasts[].`);
  if (!foundEnd) throw new Error('Forecast artifact ended before the forecasts array was closed.');
  if (!count) throw new Error('No 3-hour forecast records found.');
}

async function importThreeHourBatch(batch) {
  const keys = new Set();
  for (const record of batch) {
    const key = `${record.region}|${record.timestamp.toISOString()}`;
    if (keys.has(key)) throw new Error(`Duplicate 3-hour forecast: ${key}.`);
    keys.add(key);
  }
  const values = Prisma.join(batch.map((record) => Prisma.sql`(
    ${record.region}, (${record.timestamp.toISOString()}::timestamptz AT TIME ZONE 'UTC'), ${record.latitude}, ${record.longitude},
    ${record.waveHeight}, ${record.windSpeed}, NOW(), NOW()
  )`));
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

async function importThreeHourRecords(inputPath) {
  let batch = [];
  let imported = 0;
  for await (const record of readThreeHourRecords(inputPath)) {
    batch.push(record);
    if (batch.length < BATCH_SIZE) continue;
    await importThreeHourBatch(batch);
    imported += batch.length;
    batch = [];
    if (imported % 100000 === 0) {
      console.log(`Imported ${imported.toLocaleString()} three-hour forecast records...`);
    }
  }
  if (batch.length) {
    await importThreeHourBatch(batch);
    imported += batch.length;
  }
  return imported;
}

async function main() {
  const inputPath = parseArguments();
  const descriptor = fs.openSync(inputPath, 'r');
  const header = Buffer.alloc(4096);
  let headerText;
  try {
    const bytesRead = fs.readSync(descriptor, header, 0, header.length, 0);
    headerText = header.toString('utf8', 0, bytesRead);
  } finally {
    fs.closeSync(descriptor);
  }
  if (headerText.startsWith('{"_metadata":')) {
    const imported = await importThreeHourRecords(inputPath);
    console.log(`Imported ${imported.toLocaleString()} three-hour weather forecast records from ${inputPath}.`);
    return;
  }
  const document = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  const records = parseRecords(document);
  await prisma.$transaction(records.map((record) => prisma.weatherZoneCache.upsert({
    where: {
      zone_month_year: {
        zone: record.zone,
        month: record.month,
        year: record.year,
      },
    },
    update: {
      waveMax: record.waveMax,
      waveMean: record.waveMean,
      windMax: record.windMax,
      windMean: record.windMean,
    },
    create: record,
  })));
  console.log(`Imported ${records.length} weather forecast records from ${inputPath}.`);
}

if (require.main === module) {
  main()
    .catch((error) => {
      console.error(`Weather forecast import failed: ${error.message}`);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}

module.exports = { importThreeHourRecords, readThreeHourRecords };