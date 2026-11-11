'use strict';

const fs = require('fs');
const path = require('path');
const prisma = require('../config/db');
const { assertGridCompatible } = require('./weatherGridIdentity');

const SLOT_MS = 3 * 60 * 60 * 1000;
const ACTIVE_FRAMES = 'WeatherGridFrame';
const ACTIVE_CELLS = 'WeatherGridCell';
const STAGING_FRAMES = 'WeatherGridFrameRegionalStaging';
const STAGING_CELLS = 'WeatherGridCellRegionalStaging';
const BACKUP_FRAMES = 'WeatherGridFrameIndonesiaBackup';
const BACKUP_CELLS = 'WeatherGridCellIndonesiaBackup';
const backendRoot = path.resolve(__dirname, '..');
const envPath = path.join(backendRoot, '.env');
const statePath = path.join(backendRoot, '.weather-grid-cutover.json');

function requireFlag(name) {
  if (!process.argv.includes(name)) throw new Error(`Explicit confirmation required: ${name}`);
}

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  if (!process.argv[index + 1] || process.argv[index + 1].startsWith('--')) {
    throw new Error(`${name} requires a path`);
  }
  return process.argv[index + 1];
}

function readEnvGridDir() {
  if (!fs.existsSync(envPath)) return null;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  const values = lines.filter((line) => /^\s*WEATHER_GRID_DIR\s*=/.test(line));
  if (values.length > 1) throw new Error('Backend .env has multiple WEATHER_GRID_DIR settings');
  if (!values.length) return null;
  return values[0].replace(/^\s*WEATHER_GRID_DIR\s*=\s*/, '').replace(/^(['"])(.*)\1$/, '$2');
}

function rejectConflictingGridDirEnvironment() {
  const environmentDir = process.env.WEATHER_GRID_DIR;
  const configuredDir = readEnvGridDir();
  if (environmentDir && (!configuredDir || path.resolve(environmentDir) !== path.resolve(configuredDir))) {
    throw new Error('WEATHER_GRID_DIR is set outside the backend .env; clear the conflicting environment value');
  }
}

function writeEnvGridDir(value) {
  const previous = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const eol = previous.includes('\r\n') ? '\r\n' : '\n';
  const lines = previous.split(/\r?\n/).filter((line) => !/^\s*WEATHER_GRID_DIR\s*=/.test(line));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  if (value) lines.push(`WEATHER_GRID_DIR=${value.replace(/\\/g, '/')}`);
  const next = lines.length ? `${lines.join(eol)}${eol}` : '';
  const temporary = `${envPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, next, { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temporary, envPath);
}

function writeState(state) {
  const temporary = `${statePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2), { encoding: 'utf8', flag: 'wx' });
  fs.renameSync(temporary, statePath);
}

function filesForKind(root, kind) {
  const dir = path.join(root, kind);
  return fs.readdirSync(dir).filter((file) => /^\d{4}-\d{2}\.json$/.test(file)).sort();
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

function expectedFrames(root, kind) {
  const files = filesForKind(root, kind);
  if (!files.length) throw new Error(`No ${kind} files in ${root}`);
  let total = 0;
  let firstTimestamp = null;
  let previousEnd = null;
  for (const file of files) {
    const firstLine = readHeader(path.join(root, kind, file));
    const match = firstLine.match(/^\{"_metadata":(.*),"frames":\[$/);
    if (!match) throw new Error(`Invalid ${kind} header: ${file}`);
    const meta = JSON.parse(match[1]);
    const start = Date.parse(meta.start);
    const end = Date.parse(meta.end);
    if (meta.schema !== 'weather-grid-3h-v1' || meta.kind !== (kind === 'forecast' ? 'forecast' : undefined) ||
        (kind === 'history' && meta.wind_boundary_revision !== 1) || meta.cadence_hours !== 3 ||
        meta.wave_scale !== 0.01 || meta.wind_scale !== 0.1 ||
        !Number.isInteger(meta.frames) || meta.frames <= 0 ||
        !Number.isFinite(start) || end !== start + (meta.frames - 1) * SLOT_MS ||
        new Date(start).toISOString().slice(0, 7) !== file.slice(0, 7) ||
        new Date(end).toISOString().slice(0, 7) !== file.slice(0, 7) ||
        (previousEnd !== null && start !== previousEnd + SLOT_MS)) {
      throw new Error(`Invalid or discontinuous ${kind} file metadata: ${file}`);
    }
    if (firstTimestamp === null) firstTimestamp = start;
    previousEnd = end;
    total += meta.frames;
  }
  return { count: total, start: new Date(firstTimestamp).toISOString(), end: new Date(previousEnd).toISOString() };
}

async function validateStaging(root) {
  const grid = JSON.parse(fs.readFileSync(path.join(root, 'grid.json'), 'utf8'));
  const expected = {
    history: expectedFrames(root, 'history'),
    forecast: expectedFrames(root, 'forecast'),
  };
  const [cells, groups, invalidRows, gaps] = await Promise.all([
    prisma.weatherGridCellRegionalStaging.findMany({
      orderBy: { idx: 'asc' }, select: { idx: true, latitude: true, longitude: true },
    }),
    prisma.weatherGridFrameRegionalStaging.groupBy({
      by: ['kind'], _count: { _all: true }, _min: { timestamp: true }, _max: { timestamp: true },
    }),
    prisma.$queryRaw`
      SELECT count(*) FILTER (
        WHERE octet_length("wave") <> ${grid.cells * 2}
           OR octet_length("wind") <> ${grid.cells * 2}
           OR "kind" NOT IN ('history', 'forecast')
      )::int AS invalid
      FROM "WeatherGridFrameRegionalStaging"`,
    prisma.$queryRaw`
      SELECT count(*)::int AS gaps
      FROM (
        SELECT "timestamp", lag("timestamp") OVER (ORDER BY "timestamp") AS previous
        FROM "WeatherGridFrameRegionalStaging"
      ) f
      WHERE previous IS NOT NULL AND "timestamp" - previous <> interval '3 hours'`,
  ]);
  const frameCount = groups.reduce((sum, group) => sum + group._count._all, 0);
  assertGridCompatible(grid, cells, frameCount);
  if (invalidRows[0].invalid || gaps[0].gaps) throw new Error('Staging has invalid frame payloads or timestamp gaps');
  for (const kind of ['history', 'forecast']) {
    const actual = groups.find((group) => group.kind === kind);
    const wanted = expected[kind];
    if (!actual || actual._count._all !== wanted.count ||
        actual._min.timestamp.toISOString() !== wanted.start ||
        actual._max.timestamp.toISOString() !== wanted.end) {
      throw new Error(`${kind} staging does not match the complete regional files`);
    }
  }
  return { grid, frameCount };
}

async function activate(root) {
  requireFlag('--confirm-regional-cutover');
  requireFlag('--confirm-backend-stopped');
  rejectConflictingGridDirEnvironment();
  if (fs.existsSync(statePath)) {
    const previousState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (previousState.status !== 'rolled_back') {
      throw new Error('Cutover state already exists; recover or inspect it before activating again');
    }
  }
  const { grid, frameCount } = await validateStaging(root);
  const activeCellCount = await prisma.weatherGridCell.count();
  const activeFrameCount = await prisma.weatherGridFrame.count();
  if (activeCellCount === grid.cells) throw new Error('Active grid already has this cell count; refusing ambiguous cutover');

  const state = {
    status: 'prepared',
    regionalGrid: root,
    previousWeatherGridDir: readEnvGridDir(),
    previousActiveCells: activeCellCount,
    previousActiveFrames: activeFrameCount,
    regionalCells: grid.cells,
    regionalFrames: frameCount,
    preparedAt: new Date().toISOString(),
  };
  writeState(state);
  try {
    writeEnvGridDir(root);
    await prisma.$transaction(async (tx) => {
      const backup = await tx.$queryRaw`
        SELECT to_regclass('public."WeatherGridFrameIndonesiaBackup"')::text AS frames,
               to_regclass('public."WeatherGridCellIndonesiaBackup"')::text AS cells`;
      if (backup[0].frames || backup[0].cells) throw new Error('Indonesia backup tables already exist');
      const [cells, frames] = await Promise.all([
        tx.weatherGridCell.count(),
        tx.weatherGridFrame.count(),
      ]);
      if (cells !== activeCellCount || frames !== activeFrameCount) throw new Error('Active grid changed after validation');
      await tx.$executeRawUnsafe(`ALTER TABLE "WeatherGridFrame" RENAME TO "${BACKUP_FRAMES}"`);
      await tx.$executeRawUnsafe(`ALTER TABLE "${STAGING_FRAMES}" RENAME TO "${ACTIVE_FRAMES}"`);
      await tx.$executeRawUnsafe(`ALTER TABLE "WeatherGridCell" RENAME TO "${BACKUP_CELLS}"`);
      await tx.$executeRawUnsafe(`ALTER TABLE "${STAGING_CELLS}" RENAME TO "${ACTIVE_CELLS}"`);
    }, { maxWait: 10000, timeout: 120000 });
    state.status = 'active';
    state.activatedAt = new Date().toISOString();
    writeState(state);
    console.log(`Regional grid active in PostgreSQL: ${grid.cells.toLocaleString()} cells; ${frameCount.toLocaleString()} frames.`);
    console.log(`Backend WEATHER_GRID_DIR set to ${root}. Restart the backend before serving requests.`);
  } catch (error) {
    const tables = await prisma.$queryRaw`
      SELECT to_regclass('public."WeatherGridFrameIndonesiaBackup"')::text AS frames,
             to_regclass('public."WeatherGridCellIndonesiaBackup"')::text AS cells`;
    if (!tables[0].frames && !tables[0].cells) writeEnvGridDir(state.previousWeatherGridDir);
    state.status = 'activation_failed';
    state.error = error.message;
    writeState(state);
    throw error;
  }
}

async function rollback() {
  requireFlag('--confirm-rollback');
  requireFlag('--confirm-backend-stopped');
  rejectConflictingGridDirEnvironment();
  if (!fs.existsSync(statePath)) throw new Error('No cutover state found; cannot safely infer rollback table names');
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (!['active', 'prepared', 'activation_failed'].includes(state.status)) {
    throw new Error(`Cutover is not recoverable (${state.status})`);
  }
  await prisma.$transaction(async (tx) => {
    const tables = await tx.$queryRaw`
      SELECT to_regclass('public."WeatherGridFrameIndonesiaBackup"')::text AS frames,
             to_regclass('public."WeatherGridCellIndonesiaBackup"')::text AS cells`;
    if (!tables[0].frames && !tables[0].cells) {
      const [activeCells, activeFrames] = await Promise.all([
        tx.weatherGridCell.count(), tx.weatherGridFrame.count(),
      ]);
      if (activeCells !== state.previousActiveCells || activeFrames !== state.previousActiveFrames) {
        throw new Error('Backup tables missing and active counts differ from the cutover record');
      }
      return;
    }
    if (!tables[0].frames || !tables[0].cells) throw new Error('Only one backup table exists; refusing rollback');
    const [activeCells, activeFrames, backupCells, backupFrames] = await Promise.all([
      tx.weatherGridCell.count(), tx.weatherGridFrame.count(),
      tx.$queryRaw`SELECT count(*)::int AS count FROM "WeatherGridCellIndonesiaBackup"`,
      tx.$queryRaw`SELECT count(*)::int AS count FROM "WeatherGridFrameIndonesiaBackup"`,
    ]);
    if (activeCells !== state.regionalCells || activeFrames !== state.regionalFrames ||
        backupCells[0].count !== state.previousActiveCells || backupFrames[0].count !== state.previousActiveFrames) {
      throw new Error('Active/backup counts differ from the cutover record; refusing rollback');
    }
    await tx.$executeRawUnsafe(`ALTER TABLE "${ACTIVE_FRAMES}" RENAME TO "${STAGING_FRAMES}"`);
    await tx.$executeRawUnsafe(`ALTER TABLE "${BACKUP_FRAMES}" RENAME TO "${ACTIVE_FRAMES}"`);
    await tx.$executeRawUnsafe(`ALTER TABLE "${ACTIVE_CELLS}" RENAME TO "${STAGING_CELLS}"`);
    await tx.$executeRawUnsafe(`ALTER TABLE "${BACKUP_CELLS}" RENAME TO "${ACTIVE_CELLS}"`);
  }, { maxWait: 10000, timeout: 120000 });
  writeEnvGridDir(state.previousWeatherGridDir);
  state.status = 'rolled_back';
  state.rolledBackAt = new Date().toISOString();
  writeState(state);
  console.log('Original grid restored in PostgreSQL; backend WEATHER_GRID_DIR restored. Restart the backend before serving requests.');
}

async function main() {
  if (process.argv.includes('--activate')) {
    const root = path.resolve(option('--dir', path.join(
      __dirname, '..', '..', 'copernicus-data-pipeline', 'python', 'data', 'grid_regional_corrected',
    )));
    await activate(root);
    return;
  }
  if (process.argv.includes('--rollback')) {
    await rollback();
    return;
  }
  throw new Error('Choose --activate or --rollback');
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Weather grid switch failed: ${err.message}`);
    process.exitCode = 1;
  }).finally(() => prisma.$disconnect());
}

module.exports = { expectedFrames };
