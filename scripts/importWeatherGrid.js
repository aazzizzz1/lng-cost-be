/* eslint-disable no-console */
// Imports the native Copernicus grid frames (history + forecast) into WeatherGridFrame / WeatherGridCell.
//
//   npm run import:weather-grid                       # grid cells + history + forecast
//   npm run import:weather-grid -- --only forecast    # only one kind
//   npm run import:weather-grid -- --from 2026-01     # months >= YYYY-MM
//   npm run import:weather-grid -- --dir <grid dir>   # default WEATHER_GRID_DIR or the pipeline's data\grid
//   node scripts/importWeatherGrid.js --staging --dir <validated regional grid>
//
// Re-running replaces the frames of every month it touches, so a regenerated forecast simply overwrites the old one.
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const prisma = require('../config/db');
const { assertGridCompatible } = require('./weatherGridIdentity');

const MISSING = -32768;
const BATCH = 60;
const STAGING_BATCH = 12;
const SLOT_MS = 3 * 60 * 60 * 1000;
const DISK_RESERVE_BYTES = 15 * 1024 ** 3;

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const root = path.resolve(arg('dir', process.env.WEATHER_GRID_DIR
  || path.join(__dirname, '..', '..', 'copernicus-data-pipeline', 'python', 'data', 'grid')));
const only = arg('only');
const fromMonth = arg('from', '0000-00');
const staging = process.argv.includes('--staging');
let stagedCells = 0;

function pack(values, cells) {
  if (values.length !== cells) throw new Error(`Frame has ${values.length} values, expected ${cells}`);
  const buf = Buffer.allocUnsafe(cells * 2);
  for (let i = 0; i < cells; i += 1) buf.writeInt16LE(values[i] === null ? MISSING : values[i], i * 2);
  return buf;
}

async function importCells() {
  const grid = JSON.parse(fs.readFileSync(path.join(root, 'grid.json'), 'utf8'));
  const [existingCells, frameCount] = await Promise.all([
    prisma.weatherGridCell.findMany({ orderBy: { idx: 'asc' }, select: { idx: true, latitude: true, longitude: true } }),
    prisma.weatherGridFrame.count(),
  ]);
  assertGridCompatible(grid, existingCells, frameCount);
  if (existingCells.length) {
    console.log(`Cells: ${existingCells.length.toLocaleString()} (existing grid verified)`);
    return grid.cells;
  }
  const rows = grid.lat.map((latitude, idx) => ({ idx, latitude, longitude: grid.lon[idx] }));
  await prisma.$transaction(async (tx) => {
    for (let i = 0; i < rows.length; i += 5000) await tx.weatherGridCell.createMany({ data: rows.slice(i, i + 5000) });
  });
  console.log(`Cells: ${rows.length.toLocaleString()}`);
  return grid.cells;
}

async function importKind(kind, cells) {
  const dir = path.join(root, kind);
  if (!fs.existsSync(dir)) return 0;
  const files = fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.json$/.test(f) && f.slice(0, 7) >= fromMonth).sort();
  let total = 0;
  for (const file of files) {
    const started = Date.now();
    const frames = [];
    for (const rawLine of fs.readFileSync(path.join(dir, file), 'utf8').split('\n')) {
      const line = rawLine.replace(/^,/, '').trim();
      if (!line.startsWith('{"t"')) continue;
      const f = JSON.parse(line);
      frames.push({
        timestamp: new Date(f.t), kind,
        wave: pack(f.w, cells), wind: pack(f.s, cells),
        // arus + curah hujan (grid v2). File grid lama tanpa c/p -> null.
        current: Array.isArray(f.c) ? pack(f.c, cells) : null,
        precip: Array.isArray(f.p) ? pack(f.p, cells) : null,
      });
    }
    if (!frames.length) continue;
    await prisma.weatherGridFrame.deleteMany({
      where: { timestamp: { gte: frames[0].timestamp, lte: frames[frames.length - 1].timestamp } },
    });
    for (let i = 0; i < frames.length; i += BATCH) {
      await prisma.weatherGridFrame.createMany({ data: frames.slice(i, i + BATCH) });
    }
    total += frames.length;
    console.log(`${kind} ${file.slice(0, 7)}: ${frames.length} frames (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  }
  return total;
}

function validatePackedValues(values, label, file, timestamp) {
  if (!Array.isArray(values)) throw new Error(`${file} ${timestamp}: ${label} must be an array`);
  for (const value of values) {
    if (value !== null && (!Number.isInteger(value) || value <= MISSING || value > 32767)) {
      throw new Error(`${file} ${timestamp}: invalid ${label} packed value ${value}`);
    }
  }
}

function metadataFromHeader(line, file) {
  const clean = line.replace(/^\uFEFF/, '');
  const marker = ',"frames":[';
  const markerIndex = clean.lastIndexOf(marker);
  const prefix = '{"_metadata":';
  if (!clean.startsWith(prefix) || markerIndex < prefix.length || markerIndex + marker.length !== clean.length) {
    throw new Error(`${file}: invalid frame header ${JSON.stringify(clean.slice(0, 100))}`);
  }
  return JSON.parse(clean.slice(prefix.length, markerIndex));
}

function readHeader(filePath) {
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(4096);
    let content = '';
    while (!content.includes('\n')) {
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      content += buffer.toString('utf8', 0, bytesRead);
      if (content.length > 16384) throw new Error(`Metadata header is too large: ${filePath}`);
    }
    return content.split(/\r?\n/, 1)[0].replace(/^\uFEFF/, '');
  } finally {
    fs.closeSync(descriptor);
  }
}

function validateMonthMetadata(meta, kind, month, cells, previousTimestamp) {
  const first = Date.parse(meta.start);
  const last = Date.parse(meta.end);
  if (meta.schema !== 'weather-grid-3h-v1' || meta.cells !== cells ||
      meta.cadence_hours !== 3 || meta.wave_scale !== 0.01 || meta.wind_scale !== 0.1 ||
      (kind === 'forecast' && meta.kind !== kind) ||
      (kind === 'history' && meta.wind_boundary_revision !== 1) ||
      !Number.isInteger(meta.frames) || meta.frames <= 0 ||
      !Number.isFinite(first) || !Number.isFinite(last) ||
      first % SLOT_MS !== 0 || last !== first + (meta.frames - 1) * SLOT_MS ||
      new Date(first).toISOString().slice(0, 7) !== month ||
      new Date(last).toISOString().slice(0, 7) !== month ||
      (previousTimestamp !== null && first !== previousTimestamp + SLOT_MS)) {
    throw new Error(`Invalid or discontinuous ${kind} metadata in ${month}`);
  }
  return { first: new Date(first), last: new Date(last), firstMs: first, lastMs: last };
}

async function importStagingMonth(kind, file, cells, previousTimestamp) {
  const disk = fs.statfsSync(path.parse(root).root, { bigint: true });
  const freeBytes = disk.bavail * disk.bsize;
  if (freeBytes < BigInt(DISK_RESERVE_BYTES)) {
    throw new Error('Regional staging stopped before import: less than 15 GiB remains free');
  }
  const filePath = path.join(root, kind, file);
  const metadata = metadataFromHeader(readHeader(filePath), filePath);
  const range = validateMonthMetadata(metadata, kind, file.slice(0, 7), cells, previousTimestamp);
  const where = { kind, timestamp: { gte: range.first, lte: range.last } };
  const existing = await prisma.weatherGridFrameRegionalStaging.aggregate({
    where,
    _count: { _all: true },
    _min: { timestamp: true },
    _max: { timestamp: true },
  });
  const invalid = await prisma.$queryRaw`
    SELECT count(*) FILTER (
      WHERE octet_length("wave") <> ${cells * 2}
         OR octet_length("wind") <> ${cells * 2}
    )::int AS invalid
    FROM "WeatherGridFrameRegionalStaging"
    WHERE "kind" = ${kind} AND "timestamp" >= ${range.first} AND "timestamp" <= ${range.last}`;
  if (existing._count._all === metadata.frames &&
      existing._min.timestamp?.getTime() === range.firstMs &&
      existing._max.timestamp?.getTime() === range.lastMs &&
      invalid[0].invalid === 0) {
    console.log(`staging ${kind} ${file.slice(0, 7)}: ${metadata.frames} frames (already verified)`);
    return { count: metadata.frames, lastTimestamp: range.lastMs };
  }

  let input;
  let lines;
  let lineNumber = 0;
  let count = 0;
  let batch = [];
  let closed = false;
  const started = Date.now();

  try {
    await prisma.$transaction(async (tx) => {
      const txModel = tx.weatherGridFrameRegionalStaging;
      await txModel.deleteMany({ where });
      input = fs.createReadStream(filePath, { encoding: 'utf8' });
      lines = readline.createInterface({ input, crlfDelay: Infinity });
      for await (const rawLine of lines) {
        lineNumber += 1;
        const line = rawLine.trim();
        if (lineNumber === 1) continue;
        if (line === ']}') {
          closed = true;
          break;
        }
        if (!line) continue;
        const frame = JSON.parse(line.replace(/^,/, ''));
        const timestamp = Date.parse(frame.t);
        if (!Number.isFinite(timestamp) || timestamp % SLOT_MS !== 0 ||
            timestamp !== range.firstMs + count * SLOT_MS ||
            frame.w?.length !== cells || frame.s?.length !== cells) {
          throw new Error(`${filePath}:${lineNumber}: invalid frame timestamp or grid size ` +
            JSON.stringify({
              timestamp: frame.t,
              expectedTimestamp: new Date(range.firstMs + count * SLOT_MS).toISOString(),
              waveLength: frame.w?.length,
              windLength: frame.s?.length,
              expectedCells: cells,
            }));
        }
        validatePackedValues(frame.w, 'wave', filePath, frame.t);
        validatePackedValues(frame.s, 'wind', filePath, frame.t);
        batch.push({
          timestamp: new Date(timestamp), kind,
          wave: pack(frame.w, cells), wind: pack(frame.s, cells),
          current: Array.isArray(frame.c) ? pack(frame.c, cells) : null,
          precip: Array.isArray(frame.p) ? pack(frame.p, cells) : null,
        });
        count += 1;
        if (batch.length >= STAGING_BATCH) {
          await txModel.createMany({ data: batch });
          batch = [];
        }
      }
      if (batch.length) await txModel.createMany({ data: batch });
      if (!metadata || !range || !closed || count !== metadata.frames) {
        throw new Error(`${filePath}: expected ${metadata?.frames} frames, read ${count}`);
      }
    }, { maxWait: 10000, timeout: 15 * 60 * 1000 });
  } finally {
    lines?.close();
    input?.destroy();
  }
  console.log(`staging ${kind} ${file.slice(0, 7)}: ${count} frames (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  return { count, lastTimestamp: range.lastMs };
}

async function importStagingKind(kind) {
  const dir = path.join(root, kind);
  const files = fs.readdirSync(dir)
    .filter((file) => /^\d{4}-\d{2}\.json$/.test(file))
    .sort();
  if (!files.length) throw new Error(`No ${kind} month files found in ${dir}`);
  let previousTimestamp = null;
  let total = 0;
  for (const file of files) {
    const result = await importStagingMonth(kind, file, stagedCells, previousTimestamp);
    previousTimestamp = result.lastTimestamp;
    total += result.count;
  }
  return total;
}

async function importStagingCells(grid) {
  const existing = await prisma.weatherGridCellRegionalStaging.findMany({
    orderBy: { idx: 'asc' }, select: { idx: true, latitude: true, longitude: true },
  });
  const frameCount = await prisma.weatherGridFrameRegionalStaging.count();
  if (existing.length) {
    assertGridCompatible(grid, existing, frameCount);
    console.log(`Staging cells: ${existing.length.toLocaleString()} (grid verified)`);
    return;
  }
  if (frameCount) throw new Error('Regional staging frames exist without cells; refusing to import');
  const rows = grid.lat.map((latitude, idx) => ({ idx, latitude, longitude: grid.lon[idx] }));
  for (let i = 0; i < rows.length; i += 5000) {
    await prisma.weatherGridCellRegionalStaging.createMany({ data: rows.slice(i, i + 5000) });
  }
  console.log(`Staging cells: ${rows.length.toLocaleString()}`);
}

async function verifyStaging(grid, totals) {
  const [cells, count, groups] = await Promise.all([
    prisma.weatherGridCellRegionalStaging.count(),
    prisma.weatherGridFrameRegionalStaging.count(),
    prisma.weatherGridFrameRegionalStaging.groupBy({
      by: ['kind'],
      _min: { timestamp: true },
      _max: { timestamp: true },
      _count: { _all: true },
    }),
  ]);
  if (cells !== grid.cells || count !== totals.history + totals.forecast) {
    throw new Error(`Staging count mismatch: cells=${cells}/${grid.cells}, frames=${count}/${totals.history + totals.forecast}`);
  }
  const byKind = Object.fromEntries(groups.map((group) => [group.kind, group]));
  for (const [kind, expected] of Object.entries({
    history: { count: totals.history, start: '2007-01-11T03:00:00.000Z', end: '2026-06-20T21:00:00.000Z' },
    forecast: { count: totals.forecast, start: '2026-06-21T00:00:00.000Z', end: '2040-05-22T00:00:00.000Z' },
  })) {
    const actual = byKind[kind];
    if (!actual || actual._count._all !== expected.count ||
        actual._min.timestamp.toISOString() !== expected.start ||
        actual._max.timestamp.toISOString() !== expected.end) {
      throw new Error(`${kind} staging range/count does not match the validated regional dataset`);
    }
  }
  console.log(`Verified staging: ${cells.toLocaleString()} cells; ${count.toLocaleString()} frames; regional history + forecast ranges match.`);
}

(async () => {
  if (staging) {
    if (only) throw new Error('--only is not supported in regional staging mode');
    if (fromMonth !== '0000-00') throw new Error('--from is not supported in regional staging mode; resume validates all months');
    const grid = JSON.parse(fs.readFileSync(path.join(root, 'grid.json'), 'utf8'));
    assertGridCompatible(grid, [], 0);
    await importStagingCells(grid);
    stagedCells = grid.cells;
    const totals = {};
    for (const kind of ['history', 'forecast']) totals[kind] = await importStagingKind(kind);
    await verifyStaging(grid, totals);
    return;
  }
  const cells = await importCells();
  let total = 0;
  for (const kind of ['history', 'forecast']) {
    if (only && only !== kind) continue;
    total += await importKind(kind, cells);
  }
  const n = await prisma.weatherGridFrame.count();
  console.log(`Imported ${total.toLocaleString()} frames; WeatherGridFrame now has ${n.toLocaleString()} rows.`);
})()
  .catch((err) => {
    console.error('Weather grid import failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
