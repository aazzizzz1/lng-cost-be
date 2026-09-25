const fs = require('fs');
const path = require('path');
const prisma = require('../config/db');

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

function parseThreeHourRecords(document) {
  if (document?._metadata?.schema !== THREE_HOUR_SCHEMA || !Array.isArray(document.forecasts)) {
    throw new Error(`Expected ${THREE_HOUR_SCHEMA} artifact with forecasts[].`);
  }
  const seen = new Set();
  const records = document.forecasts.map((record, index) => {
    const timestamp = new Date(record.timestamp);
    const values = [record.latitude, record.longitude, record.wave_height, record.wind_speed];
    if (!record.region || Number.isNaN(timestamp.getTime()) || values.some((value) => !Number.isFinite(value)) || record.wave_height < 0 || record.wind_speed < 0) {
      throw new Error(`Invalid 3-hour forecast at forecasts[${index}].`);
    }
    if (timestamp.getUTCMinutes() !== 0 || timestamp.getUTCSeconds() !== 0 || timestamp.getUTCHours() % 3 !== 0) {
      throw new Error(`Forecast timestamp must be aligned to a 3-hour UTC boundary: ${record.timestamp}.`);
    }
    const key = `${record.region}|${timestamp.toISOString()}`;
    if (seen.has(key)) throw new Error(`Duplicate 3-hour forecast: ${key}.`);
    seen.add(key);
    return {
      region: record.region,
      timestamp,
      latitude: record.latitude,
      longitude: record.longitude,
      waveHeight: record.wave_height,
      windSpeed: record.wind_speed,
    };
  });
  if (!records.length) throw new Error('No 3-hour forecast records found.');
  return records;
}

async function importThreeHourRecords(records) {
  for (let index = 0; index < records.length; index += BATCH_SIZE) {
    const batch = records.slice(index, index + BATCH_SIZE);
    await prisma.$transaction(batch.map((record) => prisma.weatherForecast3h.upsert({
      where: { region_timestamp: { region: record.region, timestamp: record.timestamp } },
      update: {
        latitude: record.latitude,
        longitude: record.longitude,
        waveHeight: record.waveHeight,
        windSpeed: record.windSpeed,
      },
      create: record,
    })));
  }
}

async function main() {
  const inputPath = parseArguments();
  const document = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  if (document?._metadata?.schema === THREE_HOUR_SCHEMA) {
    const records = parseThreeHourRecords(document);
    await importThreeHourRecords(records);
    console.log(`Imported ${records.length} three-hour weather forecast records from ${inputPath}.`);
    return;
  }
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

main()
  .catch((error) => {
    console.error(`Weather forecast import failed: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());