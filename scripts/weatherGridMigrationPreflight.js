'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const prisma = require('../config/db');
const { assertGridCompatible } = require('./weatherGridIdentity');

const SLOT_MS = 3 * 60 * 60 * 1000;
const GIB = 1024 ** 3;
const RESERVE_BYTES = 15 * GIB;

function checkMetadata(meta, kind, month, cells, previousEnd) {
  const start = Date.parse(meta.start);
  const end = Date.parse(meta.end);
  if (meta.schema !== 'weather-grid-3h-v1' || meta.cells !== cells ||
      meta.cadence_hours !== 3 || meta.wave_scale !== 0.01 || meta.wind_scale !== 0.1 ||
      (kind === 'forecast' && meta.kind !== kind) ||
      (kind === 'history' && meta.wind_boundary_revision !== 1) ||
      !Number.isInteger(meta.frames) || meta.frames <= 0 ||
      !Number.isFinite(start) || !Number.isFinite(end) ||
      start % SLOT_MS !== 0 || end !== start + (meta.frames - 1) * SLOT_MS ||
      new Date(start).toISOString().slice(0, 7) !== month ||
      new Date(end).toISOString().slice(0, 7) !== month ||
      (previousEnd !== null && start !== previousEnd + SLOT_MS)) {
    throw new Error(`Invalid or discontinuous ${kind} metadata for ${month}`);
  }
  return end;
}

async function readMetadata(file) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const match = line.match(/^\{"_metadata":(.*),"frames":\[$/);
      if (!match) throw new Error(`Invalid grid frame header: ${file}`);
      return JSON.parse(match[1]);
    }
    throw new Error(`Empty grid frame file: ${file}`);
  } finally {
    lines.close();
    stream.destroy();
  }
}

async function inspectFiles(root, cells) {
  let end = null;
  const totals = {};
  for (const kind of ['history', 'forecast']) {
    const dir = path.join(root, kind);
    const files = fs.readdirSync(dir).filter((file) => /^\d{4}-\d{2}\.json$/.test(file)).sort();
    if (!files.length) throw new Error(`No ${kind} files in ${dir}`);
    totals[kind] = 0;
    for (const file of files) {
      const meta = await readMetadata(path.join(dir, file));
      end = checkMetadata(meta, kind, file.slice(0, 7), cells, end);
      totals[kind] += meta.frames;
    }
  }
  return totals;
}

function assessSpace(freeBytes, cells, frames) {
  const packedBytes = cells * frames * 4;
  if (!Number.isSafeInteger(packedBytes)) throw new Error('Grid is too large to calculate safely');
  return { packedBytes, reserveBytes: RESERVE_BYTES, sufficient: freeBytes >= packedBytes + RESERVE_BYTES };
}

function postgresFreeSpace(directory) {
  try {
    const stats = fs.statfsSync(directory, { bigint: true });
    return Number(stats.bavail * stats.bsize);
  } catch (err) {
    if (process.platform !== 'win32' || err.code !== 'EPERM') throw err;
    let current = path.resolve(directory);
    const root = path.parse(current).root;
    if (!root || root.startsWith('\\\\')) throw new Error('Cannot verify the PostgreSQL data volume');
    while (current !== root) {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new Error(`Cannot verify disk space through a linked data-directory path: ${current}`);
      }
      current = path.dirname(current);
    }
    const stats = fs.statfsSync(root, { bigint: true });
    return Number(stats.bavail * stats.bsize);
  }
}

async function main() {
  const index = process.argv.indexOf('--dir');
  if (index >= 0 && !process.argv[index + 1]) throw new Error('--dir requires a path');
  const root = path.resolve(index < 0
    ? path.join(__dirname, '..', '..', 'copernicus-data-pipeline', 'python', 'data', 'grid_regional_corrected')
    : process.argv[index + 1]);
  const grid = JSON.parse(fs.readFileSync(path.join(root, 'grid.json'), 'utf8'));
  assertGridCompatible(grid, [], 0);
  const counts = await inspectFiles(root, grid.cells);
  const [server] = await prisma.$queryRaw`
    SELECT current_setting('data_directory') AS data_directory,
           host(inet_server_addr()) AS server_address,
           current_setting('archive_mode') AS archive_mode`;
  if (!['127.0.0.1', '::1'].includes(server.server_address)) {
    throw new Error('PostgreSQL is not connected through loopback; cannot safely measure its disk locally');
  }
  const free = postgresFreeSpace(server.data_directory);
  const result = assessSpace(free, grid.cells, counts.history + counts.forecast);
  console.log(`Cells: ${grid.cells.toLocaleString()}; history: ${counts.history.toLocaleString()} frames; forecast: ${counts.forecast.toLocaleString()} frames`);
  console.log(`PostgreSQL disk free: ${(free / GIB).toFixed(2)} GiB; packed payload: ${(result.packedBytes / GIB).toFixed(2)} GiB; safety reserve: ${(result.reserveBytes / GIB).toFixed(2)} GiB`);
  console.log(`PostgreSQL archive_mode: ${server.archive_mode}. Payload estimate excludes indexes, WAL and storage overhead.`);
  if (!result.sufficient) throw new Error('Insufficient disk for staged import with the safety reserve; no data was changed');
  console.log('Space preflight passed. This does not import data, validate every frame, or perform a cutover.');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Weather grid migration preflight failed: ${err.message}`);
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}

module.exports = { assessSpace, checkMetadata };
