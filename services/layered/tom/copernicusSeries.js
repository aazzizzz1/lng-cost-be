'use strict';
/**
 * Deret cuaca 3-jam Copernicus untuk horizon simulation Layer 2 (per titik lokasi & titik rute tiap kapal).
 *
 * Sumber (PostgreSQL, sama dengan peta cuaca & engine Layer 1):
 *   - WeatherGridFrame  : grid Copernicus 0,2° per slot 3 jam (kind 'history' | 'forecast'); wave cm, wind dm/s (Int16 LE)
 *   - WeatherGridCell   : posisi sel (idx = posisi di frame); dipakai lewat weatherGridService.ensureGrid/nearestSeaCell
 *   - WeatherForecast3h : prakiraan per region (cadangan bila frame grid untuk slot prakiraan tidak ada)
 *
 * Urutan pengisian setiap slot horizon:
 *   1. Frame grid AKTUAL pada timestamp yang sama (history atau forecast).
 *   2. WeatherForecast3h pada timestamp yang sama (region terdekat).
 *   3. ANALOG kronologis: frame history pada tanggal & jam yang sama dari tahun history lengkap terakhir (tahun ke-2 horizon
 *      memakai tahun sebelumnya, dst.). Urutan badai, persistensi & musim tetap nyata — bukan sinus sintetis.
 *   4. Celah ≤ 24 jam diisi interpolasi linear; sisanya kosong (provider memakai klimatologi dan menandainya).
 * Hanya kolom byte sel yang diperlukan yang dibaca (get_byte), sehingga 1 tahun × ratusan titik tetap ringan.
 */

const SLOT_MS = 3 * 3600 * 1000;
const MS_TO_KT = 1.94384;
const MISSING = -32768;
const SRC = { NONE: 0, FORECAST: 1, HISTORY: 2, F3H: 3, ANALOG: 4, INTERP: 5 };
const SRC_NAME = ['none', 'copernicus-forecast', 'copernicus-history', 'copernicus-forecast3h', 'copernicus-analog', 'copernicus-interp'];

const signed = (v) => (v >= 32768 ? v - 65536 : v);
const floorSlot = (ms) => Math.floor(ms / SLOT_MS) * SLOT_MS;

/** Sampel titik rute tiap ~stepDeg derajat. */
function densify(waypoints, stepDeg = 0.4) {
  const out = [];
  for (let i = 0; i < waypoints.length; i++) {
    const a = waypoints[i];
    out.push(a);
    const b = waypoints[i + 1];
    if (!b) break;
    const n = Math.ceil(Math.max(Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])) / stepDeg);
    for (let k = 1; k < n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

async function availability(prisma) {
  const out = {};
  try {
    const rows = await prisma.weatherGridFrame.groupBy({ by: ['kind'], _min: { timestamp: true }, _max: { timestamp: true }, _count: { _all: true } });
    for (const r of rows) out[r.kind] = { from: r._min.timestamp, to: r._max.timestamp, frames: r._count._all };
  } catch (_) { /* tabel belum ada */ }
  return out;
}

/** Tahun history lengkap terakhir (1 Jan – 31 Des tercakup). */
function latestFullYear(hist) {
  if (!hist) return null;
  const from = new Date(hist.from), to = new Date(hist.to);
  let y = to.getUTCFullYear();
  if (to.getTime() < Date.UTC(y, 11, 31, 21)) y -= 1;
  return y >= from.getUTCFullYear() + (from.getTime() > Date.UTC(from.getUTCFullYear(), 0, 1) ? 1 : 0) ? y : null;
}

/** Baca kolom sel tertentu dari frame dalam rentang waktu; cb(tsMs, kind, cellPos, waveM, windKt). */
// Kinerja: get_byte() langsung pada kolom bytea TOAST men-detoast (dan dekompresi) SELURUH frame pada setiap pemanggilan
// (2 × 2 × jumlah sel per baris) — penyebab Layer 2 lambat ±8 menit. Subquery "OFFSET 0" + `wave || ''::bytea` memaksa
// detoast SEKALI per baris; get_byte kemudian membaca nilai di memori (uji lokal: ±40× lebih cepat).
async function readCells(prisma, cellIdx, fromMs, toMs, cb, chunk = 250) {
  if (process.env.LAYER2_WEATHER_CACHE !== '1') return queryCells(prisma, cellIdx, fromMs, toMs, cb, chunk);
  // Benchmark: sel cuaca yang sudah dibaca disimpan di memori proses (±12 kB per sel per tahun), kombinasi berikutnya tidak membaca database lagi.
  const key = `${fromMs}|${toMs}`;
  let e = cellCache.get(key);
  if (e) cellCache.delete(key); else e = { rows: new Map(), cells: new Map() };
  cellCache.set(key, e); // terakhir dipakai di belakang
  while (cellCache.size > 4) cellCache.delete(cellCache.keys().next().value);
  const need = [...new Set(cellIdx)].filter((idx) => !e.cells.has(idx));
  if (need.length) {
    for (const idx of need) e.cells.set(idx, []);
    await queryCells(prisma, need, fromMs, toMs, (ts, kind, pos, w, v, cu, pr) => {
      const rk = `${ts}|${kind}`;
      let r = e.rows.get(rk); if (!r) e.rows.set(rk, r = { ts, kind, i: e.rows.size });
      const a = e.cells.get(need[pos]); a[r.i * 4] = w; a[r.i * 4 + 1] = v; a[r.i * 4 + 2] = cu; a[r.i * 4 + 3] = pr;
    }, chunk);
    for (const idx of need) e.cells.set(idx, Float64Array.from(e.cells.get(idx)));
  }
  for (const r of e.rows.values()) cellIdx.forEach((idx, pos) => { const a = e.cells.get(idx), o = r.i * 4; cb(r.ts, r.kind, pos, a[o], a[o + 1], a[o + 2], a[o + 3]); });
}
const cellCache = new Map();

async function queryCells(prisma, cellIdx, fromMs, toMs, cb, chunk) {
  for (let c = 0; c < cellIdx.length; c += chunk) {
    const part = cellIdx.slice(c, c + chunk);
    // wave/wind selalu ada; current/precip nullable (frame pra-v2) → flag hc/hp + get_byte (NULL bytea → NULL).
    const cols = part.map((idx, k) => `get_byte(w, ${idx * 2}) + get_byte(w, ${idx * 2 + 1}) * 256 AS w${k}, get_byte(v, ${idx * 2}) + get_byte(v, ${idx * 2 + 1}) * 256 AS s${k}, get_byte(cu, ${idx * 2}) + get_byte(cu, ${idx * 2 + 1}) * 256 AS c${k}, get_byte(pr, ${idx * 2}) + get_byte(pr, ${idx * 2 + 1}) * 256 AS p${k}`).join(', ');
    const sql = `SELECT "timestamp", "kind", (cu IS NOT NULL) AS hc, (pr IS NOT NULL) AS hp, ${cols} FROM (SELECT "timestamp", "kind", "wave" || ''::bytea AS w, "wind" || ''::bytea AS v, "current" || ''::bytea AS cu, "precip" || ''::bytea AS pr FROM "WeatherGridFrame" WHERE "timestamp" >= $1::timestamp AND "timestamp" <= $2::timestamp OFFSET 0) f ORDER BY "timestamp"`;
    const rows = await prisma.$queryRawUnsafe(sql, new Date(fromMs).toISOString(), new Date(toMs).toISOString());
    for (const r of rows) {
      const ts = new Date(r.timestamp).getTime();
      const hc = r.hc === true || r.hc === 't', hp = r.hp === true || r.hp === 't';
      part.forEach((idx, k) => {
        const w = signed(Number(r[`w${k}`])), s = signed(Number(r[`s${k}`]));
        const cu = hc ? signed(Number(r[`c${k}`])) : MISSING;
        const pr = hp ? signed(Number(r[`p${k}`])) : MISSING;
        cb(ts, r.kind, c + k,
          w === MISSING ? NaN : w / 100,
          s === MISSING ? NaN : (s / 10) * MS_TO_KT,
          cu === MISSING ? NaN : cu / 100, // current cm/s → m/s
          pr === MISSING ? NaN : pr / 10); // precip 0.1 mm → mm / 3 jam
      });
    }
  }
}

/** Petakan timestamp horizon ke timestamp analog pada tahun history. */
function analogMs(ms, startYear, analogYear, histFromYear) {
  const d = new Date(ms);
  const yOff = d.getUTCFullYear() - startYear;
  let y = analogYear - yOff;
  if (histFromYear != null && y < histFromYear) y = analogYear - (yOff % Math.max(1, analogYear - histFromYear + 1));
  let mo = d.getUTCMonth(), day = d.getUTCDate();
  if (mo === 1 && day === 29 && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0))) day = 28;
  return Date.UTC(y, mo, day, d.getUTCHours());
}

/**
 * @param {object} a { prisma, gridSvc, points: [[lat, lon], ...], startDate, hours, analogYear? }
 * @returns provider { sample(tH, lat, lon) → { wave, windKt, current, precip, source } | null, describe() } atau null bila tidak ada data
 *   current = arus m/s (null bila frame tak punya kolom current), precip = curah hujan mm/3jam (null bila tak ada)
 */
async function loadCopernicusSeries({ prisma, gridSvc, points, startDate, hours, analogYear = null, log = () => {} }) {
  if (!prisma?.$queryRawUnsafe || !gridSvc?.ensureGrid || !gridSvc?.nearestSeaCell) return null;
  const g = await gridSvc.ensureGrid().catch(() => null);
  if (!g) return null;
  const avail = await availability(prisma);
  if (!avail.history && !avail.forecast) return null;

  // Sel unik untuk semua titik
  const cellOfPoint = [];
  const cells = [], cellPos = new Map();
  for (const [lat, lon] of points) {
    const idx = gridSvc.nearestSeaCell(lat, lon);
    if (idx == null || idx < 0) { cellOfPoint.push(-1); continue; }
    if (!cellPos.has(idx)) { cellPos.set(idx, cells.length); cells.push({ idx, lat: g.lat[idx], lon: g.lon[idx] }); }
    cellOfPoint.push(cellPos.get(idx));
  }
  if (!cells.length) return null;

  const t0 = floorSlot(new Date(startDate).getTime());
  const N = Math.ceil(hours / 3) + 2;
  const C = cells.length;
  const wave = new Float32Array(C * N).fill(NaN), wind = new Float32Array(C * N).fill(NaN);
  const current = new Float32Array(C * N).fill(NaN), precip = new Float32Array(C * N).fill(NaN);
  const src = new Uint8Array(N);
  const slotOf = (ms) => Math.round((ms - t0) / SLOT_MS);

  // 1. Frame aktual
  const tEnd = t0 + (N - 1) * SLOT_MS;
  await readCells(prisma, cells.map((c) => c.idx), t0, tEnd, (ts, kind, pos, w, v, cu, pr) => {
    const s = slotOf(ts); if (s < 0 || s >= N) return;
    wave[pos * N + s] = w; wind[pos * N + s] = v;
    current[pos * N + s] = cu; precip[pos * N + s] = pr;
    src[s] = kind === 'forecast' ? SRC.FORECAST : SRC.HISTORY;
  });

  // 2. WeatherForecast3h untuk slot yang masih kosong di rentang prakiraan
  const missing = () => { const m = []; for (let s = 0; s < N; s++) if (!src[s]) m.push(s); return m; };
  let miss = missing();
  if (miss.length && prisma.weatherForecast3h?.findMany) {
    try {
      const rows = await prisma.weatherForecast3h.findMany({
        where: { timestamp: { gte: new Date(t0 + miss[0] * SLOT_MS), lte: new Date(t0 + miss[miss.length - 1] * SLOT_MS) } },
        select: { region: true, timestamp: true, latitude: true, longitude: true, waveHeight: true, windSpeed: true },
      });
      if (rows.length) {
        const regions = [...new Map(rows.map((r) => [r.region, [r.latitude, r.longitude]])).entries()];
        const nearestRegion = cells.map((c) => { let best = null, bd = Infinity; for (const [rg, [la, lo]] of regions) { const d = (la - c.lat) ** 2 + (lo - c.lon) ** 2; if (d < bd) { bd = d; best = rg; } } return bd <= 4 ? best : null; });
        const byKey = new Map(rows.map((r) => [`${r.region}|${r.timestamp.getTime()}`, r]));
        for (const s of miss) {
          const ts = t0 + s * SLOT_MS; let any = false;
          cells.forEach((c, pos) => { const r = nearestRegion[pos] && byKey.get(`${nearestRegion[pos]}|${ts}`); if (r) { wave[pos * N + s] = r.waveHeight; wind[pos * N + s] = r.windSpeed * MS_TO_KT; any = true; } });
          if (any) src[s] = SRC.F3H;
        }
      }
    } catch (_) { /* tabel belum ada */ }
  }

  // 3. Analog kronologis dari tahun history lengkap
  miss = missing();
  let usedAnalogYears = [];
  const hist = avail.history;
  const aYear = Number(analogYear) || latestFullYear(hist);
  if (miss.length && hist && aYear) {
    const startYear = new Date(t0).getUTCFullYear();
    const histFromYear = new Date(hist.from).getUTCFullYear();
    const want = new Map(); // analogMs → [slot...]
    for (const s of miss) { const a = analogMs(t0 + s * SLOT_MS, startYear, aYear, histFromYear); if (!want.has(a)) want.set(a, []); want.get(a).push(s); }
    const sorted = [...want.keys()].sort((a, b) => a - b);
    // kelompokkan menjadi rentang kontinu agar query sedikit
    const ranges = []; let r0 = sorted[0], prev = sorted[0];
    for (let i = 1; i <= sorted.length; i++) { const x = sorted[i]; if (x == null || x - prev > SLOT_MS * 8) { ranges.push([r0, prev]); r0 = x; } prev = x; }
    for (const [a, b] of ranges) {
      await readCells(prisma, cells.map((c) => c.idx), a, b, (ts, kind, pos, w, v, cu, pr) => {
        const slots = want.get(ts); if (!slots) return;
        for (const s of slots) { wave[pos * N + s] = w; wind[pos * N + s] = v; current[pos * N + s] = cu; precip[pos * N + s] = pr; src[s] = SRC.ANALOG; }
      });
    }
    usedAnalogYears = [...new Set(sorted.map((x) => new Date(x).getUTCFullYear()))];
  }

  // 4. Interpolasi celah ≤ 8 slot (24 jam) per sel
  for (let pos = 0; pos < C; pos++) {
    for (const arr of [wave, wind, current, precip]) {
      let last = -1;
      for (let s = 0; s < N; s++) {
        if (!Number.isFinite(arr[pos * N + s])) continue;
        if (last >= 0 && s - last > 1 && s - last <= 9) for (let k = last + 1; k < s; k++) { const f = (k - last) / (s - last); arr[pos * N + k] = arr[pos * N + last] + f * (arr[pos * N + s] - arr[pos * N + last]); if (!src[k]) src[k] = SRC.INTERP; }
        last = s;
      }
    }
  }

  const counts = {}; for (let s = 0; s < N; s++) counts[SRC_NAME[src[s]]] = (counts[SRC_NAME[src[s]]] || 0) + 1;
  if (!counts['copernicus-forecast'] && !counts['copernicus-history'] && !counts['copernicus-forecast3h'] && !counts['copernicus-analog']) return null;

  const nearestCache = new Map();
  const nearestPos = (lat, lon) => {
    const k = `${Math.round(lat * 10)},${Math.round(lon * 10)}`;
    let p = nearestCache.get(k);
    if (p === undefined) {
      const idx = gridSvc.nearestSeaCell(lat, lon);
      p = cellPos.has(idx) ? cellPos.get(idx) : -1;
      if (p < 0) { let bd = Infinity; cells.forEach((c, i) => { const d = (c.lat - lat) ** 2 + (c.lon - lon) ** 2; if (d < bd) { bd = d; p = i; } }); if (bd > 1) p = -1; }
      nearestCache.set(k, p);
    }
    return p;
  };
  log(`[Layer2] Copernicus 3h: ${C} sel, ${N} slot`, counts);
  const peakCache = new Map();
  return {
    /** Puncak Hs & angin sel terdekat pada SELURUH slot 3 jam dalam `hours` jam pertama, beserta waktu terjadinya. */
    peakAt(lat, lon, horizonHours) {
      const pos = nearestPos(lat, lon);
      if (pos < 0) return null;
      const n = Math.min(N, Math.max(1, Math.ceil(horizonHours / 3)));
      const key = `${pos}|${n}`;
      if (peakCache.has(key)) return peakCache.get(key);
      let iw = -1, iv = -1;
      for (let s = 0; s < n; s++) {
        const w = wave[pos * N + s], v = wind[pos * N + s];
        if (Number.isFinite(w) && (iw < 0 || w > wave[pos * N + iw])) iw = s;
        if (Number.isFinite(v) && (iv < 0 || v > wind[pos * N + iv])) iv = s;
      }
      const out = iw < 0 || iv < 0 ? null : {
        wave: wave[pos * N + iw], waveAtMs: t0 + iw * SLOT_MS, windKt: wind[pos * N + iv], windAtMs: t0 + iv * SLOT_MS,
        cellIdx: cells[pos].idx, cellLat: cells[pos].lat, cellLon: cells[pos].lon,
      };
      peakCache.set(key, out);
      return out;
    },
    sample(tH, lat, lon) {
      const pos = nearestPos(lat, lon);
      if (pos < 0) return null;
      const f = tH / 3, s0 = Math.max(0, Math.min(N - 1, Math.floor(f))), s1 = Math.min(N - 1, s0 + 1), a = Math.max(0, Math.min(1, f - s0));
      const w0 = wave[pos * N + s0], w1 = wave[pos * N + s1], v0 = wind[pos * N + s0], v1 = wind[pos * N + s1];
      if (!Number.isFinite(w0) || !Number.isFinite(v0)) return null;
      const w = Number.isFinite(w1) ? w0 + a * (w1 - w0) : w0, v = Number.isFinite(v1) ? v0 + a * (v1 - v0) : v0;
      const lerp = (arr) => { const x0 = arr[pos * N + s0], x1 = arr[pos * N + s1]; if (!Number.isFinite(x0)) return null; return Number.isFinite(x1) ? x0 + a * (x1 - x0) : x0; };
      return { wave: w, windKt: v, current: lerp(current), precip: lerp(precip), source: SRC_NAME[src[s0]] };
    },
    describe() {
      return {
        mode: 'copernicus-3h', cells: C, slots: N, slotCounts: counts, analogYears: usedAnalogYears,
        availability: Object.fromEntries(Object.entries(avail).map(([k, v]) => [k, { from: v.from?.toISOString?.() || v.from, to: v.to?.toISOString?.() || v.to, frames: v.frames }])),
        tables: ['WeatherGridFrame', 'WeatherGridCell', 'WeatherForecast3h'],
      };
    },
  };
}

module.exports = { loadCopernicusSeries, densify, analogMs, latestFullYear, SRC_NAME };
