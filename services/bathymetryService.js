/**
 * Bathymetry Service
 * ─────────────────────────────────────────────────────────────────────────────
 * REVISI FINAL: PURE DATA LOADER (I/O OPTIMIZED)
 * File ini sekarang hanya bertugas membaca file BATNAS (TIF) & GEBCO (NetCDF).
 * Seluruh logika matematika (Koridor, Berth, KDTree) sudah dipindah ke 
 * spatialRouteService.js agar 100% identik dengan algoritma Python (Colab).
 * ─────────────────────────────────────────────────────────────────────────────
 */

const path   = require('path');
const fs     = require('fs');
const os     = require('os');
const GeoTIFF = require('geotiff');
const { NetCDFReader: NetCDF } = require('netcdfjs');

const DATA_DIR      = path.join(__dirname, '../data');
const BATNAS_PATH   = path.join(DATA_DIR, 'BATNAS_MASTER_SUPER_MURNI_.tif');
const GEBCO_DIR     = DATA_DIR;
const GEBCO_TIF_PATH = path.join(GEBCO_DIR, 'GEBCO_2026_global.tif');
const GEBCO_ZIP_GLOB = /GEBCO.*\.zip$/i;
const GEBCO_EXTRACT = path.join(os.tmpdir(), 'gebco_lng');

const BATNAS_BOUNDS = {
  minLat: -20,
  maxLat: 20,
  minLon: 90,
  maxLon: 150,
};

function normalizeLonDeg(lon) {
  const num = Number(lon);
  if (!Number.isFinite(num)) return num;
  let x = ((num + 180) % 360 + 360) % 360 - 180;
  if (x === -180 && num > 0) x = 180;
  return x;
}

function isWithinBatnasBounds(lat, lon) {
  const la = Number(lat);
  const lo = normalizeLonDeg(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  return la >= BATNAS_BOUNDS.minLat && la <= BATNAS_BOUNDS.maxLat &&
         lo >= BATNAS_BOUNDS.minLon && lo <= BATNAS_BOUNDS.maxLon;
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared GeoTIFF windowed reader (used by BATNAS & GEBCO GeoTIFF)
// ─────────────────────────────────────────────────────────────────────────────
const _tiffCache = new Map();

async function _openGeoTiff(filePath) {
  if (_tiffCache.has(filePath)) return _tiffCache.get(filePath);
  if (!fs.existsSync(filePath)) return null;

  const tiff = await GeoTIFF.fromFile(filePath);
  const img  = await tiff.getImage();
  const [west, south, east, north] = img.getBoundingBox();
  const w = img.getWidth();
  const h = img.getHeight();
  const entry = {
    tiff,
    meta: {
      west, south, east, north,
      lonStep: (east - west) / w,
      latStep: (north - south) / h,
      width: w,
      height: h,
    },
  };
  _tiffCache.set(filePath, entry);
  return entry;
}

async function _readGeoTiffWindow(filePath, minLat, maxLat, minLon, maxLon, options = {}) {
  const res = await _openGeoTiff(filePath);
  if (!res) return null;
  const { meta } = res;
  const img = await res.tiff.getImage();

  const left   = Math.max(0, Math.floor((minLon - meta.west)  / meta.lonStep));
  const right  = Math.min(meta.width,  Math.ceil((maxLon - meta.west)  / meta.lonStep));
  const top    = Math.max(0, Math.floor((meta.north - maxLat) / meta.latStep));
  const bottom = Math.min(meta.height, Math.ceil((meta.north - minLat) / meta.latStep));

  if (left >= right || top >= bottom) return null;

  const rawW = right - left;
  const rawH = bottom - top;
  const maxDim = Number(options.maxDim) > 0 ? Math.trunc(Number(options.maxDim)) : 0;

  let targetW = rawW;
  let targetH = rawH;
  if (options.targetW && options.targetH) {
    targetW = Math.max(2, Math.trunc(options.targetW));
    targetH = Math.max(2, Math.trunc(options.targetH));
  } else if (maxDim > 0 && (rawW > maxDim || rawH > maxDim)) {
    const scale = maxDim / Math.max(rawW, rawH);
    targetW = Math.max(2, Math.round(rawW * scale));
    targetH = Math.max(2, Math.round(rawH * scale));
  }

  const readOpts = { window: [left, top, right, bottom] };
  if (targetW !== rawW || targetH !== rawH) {
    readOpts.width = targetW;
    readOpts.height = targetH;
    readOpts.resampleMethod = 'nearest';
  }

  const rasters = await img.readRasters(readOpts);
  const data    = rasters[0];
  const effLonStep = (rawW * meta.lonStep) / targetW;
  const effLatStep = -(rawH * meta.latStep) / targetH;

  return {
    data,
    width:    targetW,
    height:   targetH,
    latStart: meta.north - top * meta.latStep,
    latStep:  effLatStep,
    lonStart: meta.west + left * meta.lonStep,
    lonStep:  effLonStep,
  };
}

/**
 * Membaca window GeoTIFF yang mendukung antimeridian wrap (±180°, mis. Pasifik Indo <-> Amerika)
 * dengan menyambung potongan kiri & kanan secara kontinu dalam satu grid raster.
 */
async function _readGeoTiffWindowWrapped(filePath, minLat, maxLat, minLon, maxLon, options = {}) {
  const res = await _openGeoTiff(filePath);
  if (!res) return null;
  const { meta } = res;
  const coversGlobeLon = (meta.east - meta.west) >= 359.5;
  const crossesAntimeridian = minLon < -180 || maxLon > 180;

  if (!crossesAntimeridian || !coversGlobeLon) {
    return _readGeoTiffWindow(filePath, minLat, maxLat, minLon, maxLon, options);
  }

  const totalSpanLon = maxLon - minLon;
  if (totalSpanLon >= 360) {
    return _readGeoTiffWindow(filePath, minLat, maxLat, -180, 180, options);
  }

  const startWrapped = normalizeLonDeg(minLon);
  const w1Deg = 180 - startWrapped;
  const w2Deg = totalSpanLon - w1Deg;
  if (w1Deg <= 0 || w2Deg <= 0) {
    return _readGeoTiffWindow(filePath, minLat, maxLat, startWrapped, startWrapped + totalSpanLon, options);
  }

  const top = Math.max(0, Math.floor((meta.north - maxLat) / meta.latStep));
  const bottom = Math.min(meta.height, Math.ceil((meta.north - minLat) / meta.latStep));
  const rawH = bottom - top;
  if (rawH <= 0) return null;

  const rawTotalW = Math.max(4, Math.ceil(totalSpanLon / meta.lonStep));
  const maxDim = Number(options.maxDim) > 0 ? Math.trunc(Number(options.maxDim)) : 1200;
  let totalTargetW = rawTotalW;
  let targetH = rawH;
  if (maxDim > 0 && (rawTotalW > maxDim || rawH > maxDim)) {
    const scale = maxDim / Math.max(rawTotalW, rawH);
    totalTargetW = Math.max(4, Math.round(rawTotalW * scale));
    targetH = Math.max(2, Math.round(rawH * scale));
  }

  const targetW1 = Math.max(2, Math.round(totalTargetW * (w1Deg / totalSpanLon)));
  const targetW2 = Math.max(2, totalTargetW - targetW1);

  const [sliceA, sliceB] = await Promise.all([
    _readGeoTiffWindow(filePath, minLat, maxLat, startWrapped, 180, { targetW: targetW1, targetH }),
    _readGeoTiffWindow(filePath, minLat, maxLat, -180, -180 + w2Deg, { targetW: targetW2, targetH }),
  ]);

  if (!sliceA && !sliceB) return null;
  if (!sliceA) return { ...sliceB, lonStart: minLon };
  if (!sliceB) return { ...sliceA, lonStart: minLon };

  const totalW = sliceA.width + sliceB.width;
  const stitched = new Float32Array(totalW * targetH);
  for (let r = 0; r < targetH; r++) {
    const rowOffOut = r * totalW;
    const rowA = sliceA.data.subarray(r * sliceA.width, (r + 1) * sliceA.width);
    const rowB = sliceB.data.subarray(r * sliceB.width, (r + 1) * sliceB.width);
    stitched.set(rowA, rowOffOut);
    stitched.set(rowB, rowOffOut + sliceA.width);
  }

  return {
    data: stitched,
    width: totalW,
    height: targetH,
    latStart: sliceA.latStart,
    latStep: sliceA.latStep,
    lonStart: minLon,
    lonStep: totalSpanLon / totalW,
  };
}

// Dekode satu jendela BATNAS (LZW) sekitar 15 detik; rute O/D yang sama dari kapal mana pun memakai jendela yang sama,
// jadi hasil dekode dibagi. Dua jendela laut besar + beberapa petak pesisir kecil disimpan.
const _batnasWindows = new Map(); // kunci jendela -> { promise, cells }
const BATNAS_CACHE_CELLS = 60e6;

async function getBatnas(minLat, maxLat, minLon, maxLon, options = {}) {
  const key = [minLat, maxLat, minLon, maxLon].map((x) => Number(x).toFixed(5)).join(',') + `|${options.maxDim || 0}`;
  const hit = _batnasWindows.get(key);
  if (hit) { _batnasWindows.delete(key); _batnasWindows.set(key, hit); return hit.promise; }
  const entry = { cells: 0, promise: _readGeoTiffWindow(BATNAS_PATH, minLat, maxLat, minLon, maxLon, options) };
  _batnasWindows.set(key, entry);
  try {
    const win = await entry.promise;
    entry.cells = win ? win.width * win.height : 0;
    let total = [..._batnasWindows.values()].reduce((a, e) => a + e.cells, 0);
    for (const [k, e] of _batnasWindows) {
      if (total <= BATNAS_CACHE_CELLS || k === key) break;
      _batnasWindows.delete(k); total -= e.cells;
    }
    return win;
  } catch (e) { _batnasWindows.delete(key); throw e; }
}

// ─────────────────────────────────────────────────────────────────────────────
// GEBCO reader (prefers global/local GeoTIFF; falls back to NetCDF-3)
// ─────────────────────────────────────────────────────────────────────────────
const _HDF5_MAGIC  = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
const _NC3_CLASSIC = Buffer.from([0x43, 0x44, 0x46, 0x01]);

let _gebcoDs       = null;
let _gebcoIsHDF5   = false;
let _gebcoCache    = null;

function _findGebcoTif() {
  if (fs.existsSync(GEBCO_TIF_PATH)) return GEBCO_TIF_PATH;
  if (!fs.existsSync(GEBCO_DIR)) return null;
  const match = fs.readdirSync(GEBCO_DIR).find((f) => /^GEBCO.*\.tif$/i.test(f));
  return match ? path.join(GEBCO_DIR, match) : null;
}

async function _getGebco() {
  if (_gebcoCache) return _gebcoCache;
  if (_gebcoDs) return _buildGebcoCache(_gebcoDs);

  // Check if an extracted regional/classic .nc already lives directly in Data_GEBCO
  let ncPath = null;
  if (fs.existsSync(GEBCO_DIR)) {
    const directNc = fs.readdirSync(GEBCO_DIR).find((f) => f.endsWith('.nc'));
    if (directNc) ncPath = path.join(GEBCO_DIR, directNc);
  }

  if (!ncPath) {
    const zipFile = fs.existsSync(GEBCO_DIR) ? fs.readdirSync(GEBCO_DIR).find((f) => GEBCO_ZIP_GLOB.test(f)) : null;
    if (!zipFile) return null;

    const hasValidExtractedNc = () => {
      if (!fs.existsSync(GEBCO_EXTRACT)) return null;
      const found = fs.readdirSync(GEBCO_EXTRACT).find((f) => f.endsWith('.nc'));
      if (!found) return null;
      const p = path.join(GEBCO_EXTRACT, found);
      return fs.statSync(p).size > 0 ? p : null;
    };

    ncPath = hasValidExtractedNc();
    if (!ncPath) {
      fs.mkdirSync(GEBCO_EXTRACT, { recursive: true });
      try {
        const AdmZip = require('adm-zip');
        const zip = new AdmZip(path.join(GEBCO_DIR, zipFile));
        zip.extractAllTo(GEBCO_EXTRACT, true);
      } catch (zipErr) {
        console.warn('[BathymetryService] Ekstraksi ZIP GEBCO gagal (gunakan GeoTIFF GEBCO_2026_global.tif):', zipErr.message);
        return null;
      }
      ncPath = hasValidExtractedNc();
    }
  }

  if (!ncPath) return null;

  const fd     = fs.openSync(ncPath, 'r');
  const magic  = Buffer.alloc(8);
  fs.readSync(fd, magic, 0, 8, 0);
  fs.closeSync(fd);

  if (magic.slice(0, 8).equals(_HDF5_MAGIC)) {
    console.warn('[BathymetryService] Format HDF5 tidak didukung netcdfjs. Gunakan GeoTIFF GEBCO_2026_global.tif.');
    _gebcoIsHDF5 = true;
    return null;
  }

  if (!magic.slice(0, 3).equals(_NC3_CLASSIC.slice(0, 3))) return null;

  const buf   = fs.readFileSync(ncPath);
  _gebcoDs    = new NetCDF(buf);
  return _buildGebcoCache(_gebcoDs);
}

function _buildGebcoCache(ds) {
  const latKey  = ds.getDataVariable('lat')       ? 'lat'       : 'latitude';
  const lonKey  = ds.getDataVariable('lon')       ? 'lon'       : 'longitude';
  const elevKey = ds.getDataVariable('elevation') ? 'elevation' : 'z';
  const rawLats = ds.getDataVariable(latKey);
  const rawLons = ds.getDataVariable(lonKey);
  const rawElev = ds.getDataVariable(elevKey);
  if (!rawLats || !rawLons || !rawElev) return null;

  const lats = new Float64Array(rawLats);
  const lons = new Float64Array(rawLons);
  const elev = new Float32Array(rawElev.length);
  for (let i = 0; i < rawElev.length; i++) elev[i] = rawElev[i];

  _gebcoCache = { lats, lons, elev, nLat: lats.length, nLon: lons.length };
  return _gebcoCache;
}

async function getGebco(minLat, maxLat, minLon, maxLon, options = {}) {
  const tifPath = _findGebcoTif();
  if (tifPath) {
    try {
      const win = await _readGeoTiffWindowWrapped(tifPath, minLat, maxLat, minLon, maxLon, options);
      if (win) return win;
    } catch (e) {
      console.warn('[BathymetryService] Gagal membaca GeoTIFF GEBCO:', e.message);
    }
  }

  let cache;
  try { cache = await _getGebco(); } catch (_) { return null; }
  if (!cache) return null;

  const { lats, lons, elev, nLat, nLon } = cache;
  const latAscending = nLat < 2 || lats[1] >= lats[0];

  let latS, latE;
  if (latAscending) {
    latS = 0; while (latS < nLat - 1 && lats[latS] < minLat) latS++;
    latE = nLat - 1; while (latE > 0 && lats[latE] > maxLat) latE--;
  } else {
    latS = 0; while (latS < nLat - 1 && lats[latS] > maxLat) latS++;
    latE = nLat - 1; while (latE > 0 && lats[latE] < minLat) latE--;
  }

  let lonS = 0; while (lonS < nLon - 1 && lons[lonS] < minLon) lonS++;
  let lonE = nLon - 1; while (lonE > 0 && lons[lonE] > maxLon) lonE--;

  const w = lonE - lonS + 1;
  const h = latE - latS + 1;
  if (w <= 0 || h <= 0) return null;

  const data = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    const srcRow = (latS + r) * nLon + lonS;
    data.set(elev.subarray(srcRow, srcRow + w), r * w);
  }

  const latStep = h > 1 ? (lats[latE] - lats[latS]) / (h - 1) : 0;

  return {
    data,
    width:    w,
    height:   h,
    latStart: lats[latS],
    latStep,
    lonStart: lons[lonS],
    lonStep:  w > 1 ? (lons[lonE] - lons[lonS]) / (w - 1) : 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helper for depth queries (Dipakai untuk profiling & interpolasi Jetty)
// ─────────────────────────────────────────────────────────────────────────────
function getElevation(win, lat, lon) {
  const r = Math.round((lat - win.latStart) / win.latStep);
  const c = Math.round((lon - win.lonStart) / win.lonStep);
  if (r < 0 || r >= win.height || c < 0 || c >= win.width) return NaN;
  const v = win.data[r * win.width + c];
  if (v > 8000 || v < -11000) return NaN; // Abaikan anomali/no-data
  return v;
}

module.exports = {
  getBatnas,
  getGebco,
  getElevation,
  BATNAS_BOUNDS,
  isWithinBatnasBounds,
  normalizeLonDeg,
};