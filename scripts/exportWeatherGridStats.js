'use strict';

const fs = require('fs');
const path = require('path');
const prisma = require('../config/db');

const START = new Date('2026-05-22T00:00:00.000Z');
const END = new Date('2040-05-22T00:00:00.000Z');
const BATCH_SIZE = 400;
const MISSING = -32768;
const GRID_PATH = path.resolve(__dirname, '..', '..', 'copernicus-data-pipeline', 'python', 'data', 'grid', 'grid.json');
const OUTPUT_PATH = path.resolve(__dirname, '..', '..', 'copernicus-data-pipeline', 'python', 'data', 'processed', 'grid_diagnostics', 'forecast_grid_cell_stats_2026-2040.csv');

async function main() {
  const grid = JSON.parse(fs.readFileSync(GRID_PATH, 'utf8'));
  const cells = grid.cells;
  const stats = {
    waveSum: new Float64Array(cells),
    waveCount: new Uint32Array(cells),
    waveMax: new Int16Array(cells).fill(MISSING),
    windSum: new Float64Array(cells),
    windCount: new Uint32Array(cells),
    windMax: new Int16Array(cells).fill(MISSING),
  };
  let cursor = new Date(START.getTime() - 1);
  let frames = 0;

  while (true) {
    const rows = await prisma.weatherGridFrame.findMany({
      where: { timestamp: { gt: cursor, gte: START, lte: END }, kind: 'forecast' },
      orderBy: { timestamp: 'asc' },
      take: BATCH_SIZE,
      select: { timestamp: true, wave: true, wind: true },
    });
    if (!rows.length) break;

    for (const row of rows) {
      const wave = Buffer.from(row.wave.buffer, row.wave.byteOffset, row.wave.byteLength);
      const wind = Buffer.from(row.wind.buffer, row.wind.byteOffset, row.wind.byteLength);
      if (wave.length !== cells * 2 || wind.length !== cells * 2) {
        throw new Error(`Unexpected frame size at ${row.timestamp.toISOString()}`);
      }
      for (let i = 0; i < cells; i += 1) {
        const w = wave.readInt16LE(i * 2);
        const s = wind.readInt16LE(i * 2);
        if (w !== MISSING) {
          stats.waveSum[i] += w;
          stats.waveCount[i] += 1;
          if (stats.waveMax[i] === MISSING || w > stats.waveMax[i]) stats.waveMax[i] = w;
        }
        if (s !== MISSING) {
          stats.windSum[i] += s;
          stats.windCount[i] += 1;
          if (stats.windMax[i] === MISSING || s > stats.windMax[i]) stats.windMax[i] = s;
        }
      }
      frames += 1;
    }

    cursor = rows[rows.length - 1].timestamp;
    if (frames % 4000 < rows.length) console.log(`Processed ${frames} frames through ${cursor.toISOString()}`);
  }

  const out = fs.createWriteStream(OUTPUT_PATH, { encoding: 'utf8' });
  out.write('cell_index,latitude,longitude,wave_valid_frames,wave_mean_m,wave_max_m,wind_valid_frames,wind_mean_mps,wind_max_mps\n');
  for (let i = 0; i < cells; i += 1) {
    const waveMean = stats.waveCount[i] ? (stats.waveSum[i] / stats.waveCount[i] / 100).toFixed(3) : '';
    const waveMax = stats.waveMax[i] === MISSING ? '' : (stats.waveMax[i] / 100).toFixed(2);
    const windMean = stats.windCount[i] ? (stats.windSum[i] / stats.windCount[i] / 10).toFixed(3) : '';
    const windMax = stats.windMax[i] === MISSING ? '' : (stats.windMax[i] / 10).toFixed(1);
    out.write(`${i},${grid.lat[i]},${grid.lon[i]},${stats.waveCount[i]},${waveMean},${waveMax},${stats.windCount[i]},${windMean},${windMax}\n`);
  }
  await new Promise((resolve, reject) => {
    out.end(resolve);
    out.on('error', reject);
  });
  console.log(`Frames: ${frames}; cells: ${cells}; output: ${OUTPUT_PATH}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
