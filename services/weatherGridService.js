const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');
const prisma = require('../config/db');

const GRID_ROOT = path.resolve(
  process.env.WEATHER_GRID_DIR || path.join(__dirname, '..', '..', 'copernicus-data-pipeline', 'python', 'data', 'grid'),
);
const SOURCES = ['history', 'forecast'];
const MISSING = -32768;
const MONTH_CACHE_LIMIT = 2;
const FRAME_CACHE_LIMIT = 96;
const TILE_SIZE = 256;

const RAMPS = {
  wave: { scale: 0.01, stops: [[0, [30, 60, 200]], [1, [0, 170, 230]], [2, [40, 190, 90]], [3, [240, 220, 40]], [4, [240, 140, 30]], [6, [200, 30, 30]]] },
  wind: { scale: 0.1, stops: [[0, [190, 220, 255]], [5, [90, 190, 230]], [10, [60, 190, 110]], [15, [240, 200, 50]], [20, [220, 60, 40]]] },
  // arus laut (m/s, grid current_scale 0.01) & curah hujan (mm/3 jam, grid precip_scale 0.1). Frame pra-v2 (null) → tile kosong.
  current: { scale: 0.01, stops: [[0, [220, 245, 245]], [0.5, [90, 200, 210]], [1, [70, 150, 220]], [1.5, [120, 90, 210]], [2, [90, 30, 150]]] },
  precip: { scale: 0.1, stops: [[0, [235, 245, 255]], [1, [150, 210, 245]], [5, [70, 160, 230]], [10, [40, 90, 200]], [20, [20, 30, 120]]] },
};

let grid = null;
const monthCache = new Map();
const frameCache = new Map();

function buildGrid(latArr, lonArr) {
  const lats = [...new Set(latArr)].sort((a, b) => a - b);
  const lons = [...new Set(lonArr)].sort((a, b) => a - b);
  const step = (lats[lats.length - 1] - lats[0]) / (lats.length - 1);
  const lookup = new Int32Array(lats.length * lons.length).fill(-1);
  latArr.forEach((lat, i) => {
    lookup[Math.round((lat - lats[0]) / step) * lons.length + Math.round((lonArr[i] - lons[0]) / step)] = i;
  });
  return { lat0: lats[0], lon0: lons[0], step, nLat: lats.length, nLon: lons.length, lookup, cells: latArr.length, lat: latArr, lon: lonArr };
}

function loadGrid() {
  if (grid) return grid;
  const file = path.join(GRID_ROOT, 'grid.json');
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  grid = buildGrid(raw.lat, raw.lon);
  return grid;
}

// Grid geometry normally comes from grid.json; when that file is absent (e.g. a server without the Copernicus pipeline
// folder) it is rebuilt from the WeatherGridCell table, whose idx order matches the frames in WeatherGridFrame.
async function ensureGrid() {
  if (loadGrid()) return grid;
  const cells = await prisma.weatherGridCell.findMany({ orderBy: { idx: 'asc' }, select: { latitude: true, longitude: true } });
  if (!cells.length) return null;
  grid = buildGrid(cells.map((c) => c.latitude), cells.map((c) => c.longitude));
  return grid;
}

function toInt16(values) {
  const out = new Int16Array(values.length);
  for (let i = 0; i < values.length; i += 1) out[i] = values[i] === null ? MISSING : values[i];
  return out;
}

function bufferToInt16(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  const out = new Int16Array(b.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = b.readInt16LE(i * 2);
  return out;
}

function loadMonth(source, month) {
  const key = `${source}/${month}`;
  if (monthCache.has(key)) {
    const hit = monthCache.get(key);
    monthCache.delete(key);
    monthCache.set(key, hit);
    return hit;
  }
  const file = path.join(GRID_ROOT, source, `${month}.json`);
  if (!fs.existsSync(file)) return null;
  const frames = new Map();
  for (const rawLine of fs.readFileSync(file, 'utf8').split('\n')) {
    const line = rawLine.replace(/^,/, '').trim();
    if (!line.startsWith('{"t"')) continue;
    const frame = JSON.parse(line);
    frames.set(frame.t, { w: toInt16(frame.w), s: toInt16(frame.s), c: Array.isArray(frame.c) ? toInt16(frame.c) : null, p: Array.isArray(frame.p) ? toInt16(frame.p) : null });
  }
  monthCache.set(key, frames);
  if (monthCache.size > MONTH_CACHE_LIMIT) monthCache.delete(monthCache.keys().next().value);
  return frames;
}

// Frames come from the WeatherGridFrame table (history + forecast); JSON files are only a fallback.
async function getFrame(timestamp) {
  if (frameCache.has(timestamp)) {
    const hit = frameCache.get(timestamp);
    frameCache.delete(timestamp);
    frameCache.set(timestamp, hit);
    return hit;
  }
  let frame = null;
  try {
    // Raw SQL (bukan findUnique) agar kolom current/precip selalu terbaca walau Prisma client belum di-generate ulang
    // setelah ALTER TABLE menambah kolom — findUnique hanya mengembalikan field yang dikenal client.
    const rows = await prisma.$queryRawUnsafe(
      'SELECT "wave", "wind", "current", "precip", "kind" FROM "WeatherGridFrame" WHERE "timestamp" = $1::timestamp LIMIT 1',
      new Date(timestamp).toISOString(),
    );
    const row = Array.isArray(rows) ? rows[0] : null;
    if (row) {
      frame = {
        w: bufferToInt16(row.wave), s: bufferToInt16(row.wind),
        c: row.current ? bufferToInt16(row.current) : null, p: row.precip ? bufferToInt16(row.precip) : null,
        kind: row.kind,
      };
    }
  } catch (err) {
    frame = null;
  }
  if (!frame) {
    const month = timestamp.slice(0, 7);
    for (const source of SOURCES) {
      const hit = loadMonth(source, month)?.get(timestamp);
      if (hit) {
        frame = { ...hit, kind: source };
        break;
      }
    }
  }
  if (frame) {
    frameCache.set(timestamp, frame);
    if (frameCache.size > FRAME_CACHE_LIMIT) frameCache.delete(frameCache.keys().next().value);
  }
  return frame;
}

function color(ramp, value) {
  const { stops } = ramp;
  if (value <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i += 1) {
    if (value <= stops[i][0]) {
      const [v0, c0] = stops[i - 1];
      const [v1, c1] = stops[i];
      const f = (value - v0) / (v1 - v0);
      return [0, 1, 2].map((k) => Math.round(c0[k] + (c1[k] - c0[k]) * f));
    }
  }
  return stops[stops.length - 1][1];
}

const rampTables = {};
for (const [name, ramp] of Object.entries(RAMPS)) {
  const max = ramp.stops[ramp.stops.length - 1][0];
  rampTables[name] = Array.from({ length: 256 }, (_, i) => color(ramp, (i / 255) * max));
}

const blankTile = (() => {
  const png = new PNG({ width: TILE_SIZE, height: TILE_SIZE });
  return PNG.sync.write(png, { deflateLevel: 1 });
})();

function sample(g, values, lat, lon) {
  const fy = (lat - g.lat0) / g.step;
  const fx = (lon - g.lon0) / g.step;
  const y0 = Math.floor(fy);
  const x0 = Math.floor(fx);
  let sum = 0;
  let weight = 0;
  for (let dy = 0; dy <= 1; dy += 1) {
    for (let dx = 0; dx <= 1; dx += 1) {
      const y = y0 + dy;
      const x = x0 + dx;
      if (y < 0 || x < 0 || y >= g.nLat || x >= g.nLon) continue;
      const cell = g.lookup[y * g.nLon + x];
      if (cell < 0 || values[cell] === MISSING) continue;
      const w = (1 - Math.abs(fy - y)) * (1 - Math.abs(fx - x));
      sum += values[cell] * w;
      weight += w;
    }
  }
  return weight > 0.35 ? sum / weight : null;
}

async function renderTile(layer, timestamp, z, x, y) {
  const g = await ensureGrid();
  if (!g) return { error: 'grid_unavailable' };
  const frame = await getFrame(timestamp);
  if (!frame) return { error: 'timestamp_unavailable' };

  const ramp = RAMPS[layer];
  const values = { wave: frame.w, wind: frame.s, current: frame.c, precip: frame.p }[layer];
  if (!values) return { png: blankTile }; // frame pra-v2 tanpa arus/hujan
  const max = ramp.stops[ramp.stops.length - 1][0];
  const world = TILE_SIZE * 2 ** z;
  const lonOf = (px) => ((x * TILE_SIZE + px) / world) * 360 - 180;
  const latOf = (py) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y * TILE_SIZE + py)) / world))) * 180) / Math.PI;
  const west = lonOf(0);
  const east = lonOf(TILE_SIZE);
  const north = latOf(0);
  const south = latOf(TILE_SIZE);
  const gridNorth = g.lat0 + (g.nLat - 1) * g.step + g.step;
  const gridEast = g.lon0 + (g.nLon - 1) * g.step + g.step;
  if (east < g.lon0 - g.step || west > gridEast || north < g.lat0 - g.step || south > gridNorth) {
    return { png: blankTile };
  }

  const png = new PNG({ width: TILE_SIZE, height: TILE_SIZE });
  const lons = Array.from({ length: TILE_SIZE }, (_, px) => lonOf(px + 0.5));
  for (let py = 0; py < TILE_SIZE; py += 1) {
    const lat = latOf(py + 0.5);
    for (let px = 0; px < TILE_SIZE; px += 1) {
      const raw = sample(g, values, lat, lons[px]);
      if (raw === null) continue;
      const physical = raw * ramp.scale;
      const [r, gr, b] = rampTables[layer][Math.min(255, Math.max(0, Math.round((physical / max) * 255)))];
      const o = (py * TILE_SIZE + px) * 4;
      png.data[o] = r;
      png.data[o + 1] = gr;
      png.data[o + 2] = b;
      png.data[o + 3] = 200;
    }
  }
  return { png: PNG.sync.write(png, { deflateLevel: 1 }) };
}

async function listAvailability() {
  const result = {};
  try {
    const rows = await prisma.weatherGridFrame.groupBy({
      by: ['kind'], _min: { timestamp: true }, _max: { timestamp: true }, _count: { _all: true },
    });
    for (const r of rows) {
      result[r.kind] = { from: r._min.timestamp.toISOString(), to: r._max.timestamp.toISOString(), frames: r._count._all };
    }
  } catch (err) {
    // table not migrated yet: fall back to files below
  }
  for (const source of SOURCES) {
    if (result[source]) continue;
    const dir = path.join(GRID_ROOT, source);
    const months = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.json$/.test(f)).sort() : [];
    result[source] = months.length
      ? { from: `${months[0].slice(0, 7)}-01T00:00:00.000Z`, to: `${months[months.length - 1].slice(0, 7)}-28T00:00:00.000Z`, frames: null }
      : null;
  }
  return result;
}

function nearestCell(lat, lon) {
  const g = loadGrid();
  if (!g) return null;
  const y0 = Math.round((lat - g.lat0) / g.step);
  const x0 = Math.round((lon - g.lon0) / g.step);
  let best = null;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const y = y0 + dy;
      const x = x0 + dx;
      if (y < 0 || x < 0 || y >= g.nLat || x >= g.nLon) continue;
      const idx = g.lookup[y * g.nLon + x];
      if (idx < 0) continue;
      const cLat = g.lat0 + y * g.step;
      const cLon = g.lon0 + x * g.step;
      const d = (cLat - lat) ** 2 + (cLon - lon) ** 2;
      if (!best || d < best.d) best = { idx, d, latitude: cLat, longitude: cLon };
    }
  }
  return best && Math.sqrt(best.d) <= g.step * 1.5 ? best : null;
}

// Time series of one grid cell across history and forecast, read straight from the packed frames.
async function pointSeries(lat, lon, from, to) {
  await ensureGrid();
  const cell = nearestCell(lat, lon);
  if (!cell) return null;
  const offset = cell.idx * 2 + 1; // high byte of the little-endian Int16 (get_byte is 0-based)
  const rows = await prisma.$queryRaw`
    SELECT "timestamp", "kind",
      get_byte("wave", ${cell.idx * 2}::int) + get_byte("wave", ${offset}::int) * 256 AS w,
      get_byte("wind", ${cell.idx * 2}::int) + get_byte("wind", ${offset}::int) * 256 AS s,
      CASE WHEN "current" IS NULL THEN NULL ELSE get_byte("current", ${cell.idx * 2}::int) + get_byte("current", ${offset}::int) * 256 END AS c,
      CASE WHEN "precip"  IS NULL THEN NULL ELSE get_byte("precip",  ${cell.idx * 2}::int) + get_byte("precip",  ${offset}::int) * 256 END AS p
    FROM "WeatherGridFrame"
    WHERE "timestamp" >= ${from.toISOString()}::timestamp AND "timestamp" <= ${to.toISOString()}::timestamp
    ORDER BY "timestamp"`;
  const signed = (v) => (v >= 32768 ? v - 65536 : v);
  return {
    cell: { latitude: cell.latitude, longitude: cell.longitude },
    series: rows.map((r) => {
      const w = signed(Number(r.w));
      const s = signed(Number(r.s));
      const c = r.c == null ? null : signed(Number(r.c));
      const p = r.p == null ? null : signed(Number(r.p));
      return {
        timestamp: r.timestamp.toISOString(),
        kind: r.kind,
        waveHeight: w === MISSING ? null : w / 100,
        windSpeed: s === MISSING ? null : s / 10,
        currentSpeed: c == null || c === MISSING ? null : c / 100, // cm/s → m/s
        precip: p == null || p === MISSING ? null : p / 10,        // 0.1 mm → mm / 3 jam
      };
    }),
  };
}

// Nearest sea cell by expanding rings (ships start/end in ports that sit on land cells of the 0.2 deg grid).
function nearestSeaCell(lat, lon, maxRing = 15) {
  const g = loadGrid();
  if (!g) return -1;
  const y0 = Math.round((lat - g.lat0) / g.step);
  const x0 = Math.round((lon - g.lon0) / g.step);
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let best = -1;
  let bd = Infinity;
  for (let ring = 0; ring <= maxRing; ring += 1) {
    for (let y = y0 - ring; y <= y0 + ring; y += 1) {
      for (let x = x0 - ring; x <= x0 + ring; x += 1) {
        if (ring > 0 && Math.abs(y - y0) !== ring && Math.abs(x - x0) !== ring) continue;
        if (y < 0 || x < 0 || y >= g.nLat || x >= g.nLon) continue;
        const idx = g.lookup[y * g.nLon + x];
        if (idx < 0) continue;
        const d = (y - y0) ** 2 + ((x - x0) * cosLat) ** 2;
        if (d < bd) { bd = d; best = idx; }
      }
    }
    if (best >= 0 && ring >= Math.ceil(Math.sqrt(bd)) + 1) break;
  }
  return best;
}

const SLOT_MS = 3 * 3600 * 1000;
const MS_TO_KT = 1.94384;
const windowCache = new Map();

/**
 * Backend-only routing window from the grid table: consecutive 3-hour frames loaded with one query.
 * Same interface as weatherService.loadWeatherWindow (wave in m, wind in knots); null if no frames.
 */
function loadWindow(t0, hours = 120) {
  const key = `${t0.getTime()}|${hours}`;
  if (windowCache.has(key)) return windowCache.get(key);
  const p = (async () => {
    const g = await ensureGrid();
    if (!g) return null;
    const nSlots = Math.max(1, Math.ceil(hours / 3) + 1);
    const end = new Date(t0.getTime() + (nSlots - 1) * SLOT_MS);
    const rows = await prisma.weatherGridFrame.findMany({
      where: { timestamp: { gte: t0, lte: end } },
      select: { timestamp: true, wave: true, wind: true },
    });
    if (!rows.length) return null;
    const P = g.cells;
    const wave = new Float32Array(P * nSlots).fill(NaN);
    const wind = new Float32Array(P * nSlots).fill(NaN);
    let lastSlot = 0;
    for (const r of rows) {
      const s = Math.round((r.timestamp.getTime() - t0.getTime()) / SLOT_MS);
      if (s < 0 || s >= nSlots) continue;
      const ws = bufferToInt16(r.wave);
      const vs = bufferToInt16(r.wind);
      for (let i = 0; i < P; i += 1) {
        const w = ws[i];
        const v = vs[i];
        if (w !== MISSING) wave[s * P + i] = w / 100;
        if (v !== MISSING) wind[s * P + i] = (v / 10) * MS_TO_KT;
      }
      if (s > lastSlot) lastSlot = s;
    }
    let sw = 0;
    let sv = 0;
    let sn = 0;
    for (let i = 0; i < P; i += 1) {
      if (Number.isFinite(wave[i]) && Number.isFinite(wind[i])) { sw += wave[i]; sv += wind[i]; sn += 1; }
    }
    const nearestCache = new Map();
    const nearest = (lat, lon) => {
      const ck = `${Math.round(lat * 20)},${Math.round(lon * 20)}`;
      let hit = nearestCache.get(ck);
      if (hit === undefined) {
        hit = nearestSeaCell(lat, lon);
        if (nearestCache.size > 200000) nearestCache.clear();
        nearestCache.set(ck, hit);
      }
      return hit;
    };
    return {
      source: 'grid', t0Ms: t0.getTime(), nSlots, lastSlot, points: P,
      meanWave0: sn ? sw / sn : 0, meanWind0: sn ? sv / sn : 0,
      nearest,
      regionAt: (lat, lon) => { const i = nearest(lat, lon); return i < 0 ? null : `grid:${i}`; },
      sample(lat, lon, hoursElapsed = 0) {
        const i = nearest(lat, lon);
        if (i < 0) return { wave: 0, windKt: 0 };
        const s = Math.min(lastSlot, Math.max(0, Math.floor(hoursElapsed / 3)));
        let w = wave[s * P + i];
        let v = wind[s * P + i];
        if (!Number.isFinite(w) || !Number.isFinite(v)) { w = wave[i]; v = wind[i]; }
        return { wave: Number.isFinite(w) ? w : 0, windKt: Number.isFinite(v) ? v : 0 };
      },
      waveAt(lat, lon) { return this.sample(lat, lon, 0).wave; },
    };
  })();
  windowCache.set(key, p);
  if (windowCache.size > 6) windowCache.delete(windowCache.keys().next().value);
  p.catch(() => windowCache.delete(key));
  return p;
}

// Whether a 3-hour frame exists (used by the supplychain weather endpoint).
async function hasFrame(timestamp) {
  return (await prisma.weatherGridFrame.count({ where: { timestamp } })) > 0;
}

// Wave/wind at the nearest sea cell for one timestamp.
async function sampleAt(lat, lon, timestamp) {
  await ensureGrid();
  const frame = await getFrame(timestamp.toISOString());
  const idx = nearestSeaCell(lat, lon);
  if (!frame || idx < 0) return null;
  const w = frame.w[idx];
  const s = frame.s[idx];
  const c = frame.c ? frame.c[idx] : null;
  const p = frame.p ? frame.p[idx] : null;
  return {
    timestamp, kind: frame.kind, cellIndex: idx,
    wave: w === MISSING ? null : w / 100,
    wind: s === MISSING ? null : s / 10,
    current: c == null || c === MISSING ? null : c / 100, // m/s
    precip: p == null || p === MISSING ? null : p / 10,   // mm / 3 jam
  };
}

// Zone x time tensor for the layered optimizer (wave in m, wind in knots), one query for the whole range.
async function loadTensor(start, end) {
  const g = await ensureGrid();
  if (!g) return null;
  const rows = await prisma.weatherGridFrame.findMany({
    where: { timestamp: { gte: start, lte: end } },
    select: { timestamp: true, wave: true, wind: true },
    orderBy: { timestamp: 'asc' },
  });
  if (!rows.length) return null;
  const P = g.cells;
  const T = rows.length;
  const wave = new Float32Array(P * T).fill(NaN);
  const wind = new Float32Array(P * T).fill(NaN);
  rows.forEach((r, t) => {
    const ws = bufferToInt16(r.wave);
    const vs = bufferToInt16(r.wind);
    for (let i = 0; i < P; i += 1) {
      const w = ws[i];
      const v = vs[i];
      if (w !== MISSING) wave[i * T + t] = w / 100;
      if (v !== MISSING) wind[i * T + t] = (v / 10) * MS_TO_KT;
    }
  });
  const zones = new Array(P);
  for (let i = 0; i < P; i += 1) zones[i] = { region: `grid:${i}`, lat: g.lat[i], lon: g.lon[i] };
  return { zones, T, timestamps: rows.map((r) => r.timestamp.getTime()), wave, wind, grid: true };
}

async function latestFrameBefore(date) {
  const row = await prisma.weatherGridFrame.findFirst({ where: { timestamp: { lte: date } }, orderBy: { timestamp: 'desc' }, select: { timestamp: true } });
  return row ? row.timestamp : null;
}

module.exports = { renderTile, listAvailability, loadGrid, ensureGrid, pointSeries, loadWindow, loadTensor, latestFrameBefore, hasFrame, sampleAt, nearestSeaCell, LAYERS: Object.keys(RAMPS) };
