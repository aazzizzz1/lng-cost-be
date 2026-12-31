/**
 * Coastal Weather Service for Jetty, Trestle, and Marine Route Sensitivity
 * ─────────────────────────────────────────────────────────────────────────────
 * Menghubungkan titik koordinat dermaga & rute pelayaran kapal dengan 39.891
 * sel data cuaca maritim Copernicus riil (resolusi 0.2° x 0.2°, ~12 NM)
 * mencakup rentang waktu 19.5 tahun (2007-01 s/d 2026-05).
 *
 * Mengambil nilai cuaca terburuk (Worst-Case Max Hs & Max Wind) selama rentang
 * evaluasi untuk menentukan klasifikasi Site Condition:
 * • Site 1 (SAFE):      Hs <= 0.3 m, W <= 15 m/s
 * • Site 2 (MILD):      0.3 < Hs <= 0.7 m, 15 < W <= 20 m/s
 * • Site 3 (MODERATE):  0.7 < Hs <= 1.5 m, 20 < W <= 25 m/s
 * • Site 4 (BAD):       1.5 < Hs <= 2.2 m, 25 < W <= 32 m/s
 * • Site 5 (VERY BAD):  2.2 < Hs <= 4.0 m, 32 < W <= 45 m/s
 * • Site 6 (EXTREME):   Hs > 4.0 m, W > 45 m/s
 */

// Copernicus 39k grid + regional extremes are stored in PostgreSQL (Layer1Weather* tables, seeded by
// prisma/seedLayer1.js) and loaded in place by referenceData.ensureLoaded().
const ref = require('./layer1/referenceData');

// Batas cakupan dataset cuaca laut (Copernicus 39k). Dipakai engine untuk melewati
// pemeriksaan batas cuaca pada rute yang seluruhnya di luar cakupan.
const SEA_WEATHER_BOUNDS = {
  minLat: -11.4,
  maxLat: 28.0,
  minLon: 88.0,
  maxLon: 141.0,
  maxNearestKm: 150,
};

function _normLon180(lon) {
  const n = Number(lon);
  if (!Number.isFinite(n)) return NaN;
  const wrapped = ((n + 180) % 360 + 360) % 360 - 180;
  return (wrapped === -180 && n > 0) ? 180 : wrapped;
}

function isWithinSeaWeatherBounds(lat, lon) {
  const la = Number(lat);
  const lo = _normLon180(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  return la >= (SEA_WEATHER_BOUNDS.minLat - 1.5) &&
         la <= (SEA_WEATHER_BOUNDS.maxLat + 1.5) &&
         lo >= (SEA_WEATHER_BOUNDS.minLon - 1.5) &&
         lo <= (SEA_WEATHER_BOUNDS.maxLon + 1.5);
}

let _cached39kData = null;
let _spatialIndex = null;
let _forecastData = null;
let _cachedExtremes = null;

/**
 * Rumus Haversine: Jarak lingkaran besar antara dua titik bumi (km)
 */
function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371; // km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Menentukan nama wilayah perairan Indonesia berdasarkan koordinat geografis
 */
function getSeaRegionName(lat, lon) {
  if (lat >= -5.5 && lat <= 1.5 && lon >= 116.5 && lon <= 120.0) return 'Selat Makassar';
  if (lat >= -9.0 && lat <= -6.5 && lon >= 118.0 && lon <= 124.0) return 'Laut Flores';
  if (lat >= -10.5 && lat <= -8.5 && lon >= 119.0 && lon <= 124.5) return 'Laut Sawu';
  if (lat >= -8.8 && lat <= -7.5 && lon >= 114.5 && lon <= 116.5) return 'Laut Bali';
  if (lat >= -7.5 && lat <= -3.0 && lon >= 106.0 && lon <= 116.5) return 'Laut Jawa';
  if (lat >= -11.5 && lat <= -9.5 && lon >= 123.0 && lon <= 130.0) return 'Laut Timor';
  if (lat >= -7.0 && lat <= -3.5 && lon >= 124.0 && lon <= 132.5) return 'Laut Banda';
  if (lat >= -2.0 && lat <= 2.5 && lon >= 124.5 && lon <= 128.0) return 'Laut Maluku';
  if (lat >= -4.0 && lat <= -2.0 && lon >= 127.0 && lon <= 131.5) return 'Laut Seram';
  if (lat >= -1.5 && lat <= 1.5 && lon >= 128.0 && lon <= 131.5) return 'Laut Halmahera';
  if (lat >= -10.0 && lat <= -5.0 && lon >= 131.5 && lon <= 141.0) return 'Laut Arafura';
  if (lat >= 1.0 && lat <= 6.0 && lon >= 118.0 && lon <= 126.0) return 'Laut Sulawesi';
  if (lat >= 1.0 && lat <= 6.0 && lon >= 98.0 && lon <= 104.5) return 'Selat Malaka';
  if (lat >= 0.0 && lat <= 6.0 && lon >= 104.0 && lon <= 110.0) return 'Laut Natuna';
  if (lat >= -1.0 && lat <= 1.0 && lon >= 120.0 && lon <= 124.0) return 'Teluk Tomini';
  if (lat >= -5.5 && lat <= -2.5 && lon >= 120.0 && lon <= 121.5) return 'Teluk Bone';
  if (lat >= -3.5 && lat <= -1.5 && lon >= 134.0 && lon <= 137.0) return 'Teluk Cenderawasih';
  if (lat < -8.0 && lon < 115.0) return 'Samudera Hindia';
  if (lat > 0.0 && lon > 130.0) return 'Samudera Pasifik';
  return 'Laut Terbuka';
}

/**
 * Muat data 39.891 sel cuaca ekstrem Copernicus & bangun indeks spasial O(1)
 */
function load39kDataset() {
  if (_cached39kData) return _cached39kData;
  if (!ref.isLoaded() || !ref.weatherGrid39k.coords || !ref.weatherGrid39k.coords.length) {
    console.warn('[CoastalWeatherService] Dataset 39k belum termuat dari PostgreSQL (jalankan prisma/seedLayer1.js), fallback ke data lama.');
    return null;
  }
  _cached39kData = ref.weatherGrid39k;

  // Inisialisasi Spatial Hash (Grid 0.2 deg)
  _spatialIndex = new Map();
  const coords = _cached39kData.coords;
  for (let i = 0; i < coords.length; i++) {
    const [cLat, cLon] = coords[i];
    const k = Math.round(cLat * 5) + '_' + Math.round(cLon * 5);
    _spatialIndex.set(k, i);
  }

  // Muat forecast data bila tersedia
  if (Object.keys(ref.weatherForecastExtremes).length) _forecastData = ref.weatherForecastExtremes;

  console.log(`[CoastalWeatherService] 39.891 sel cuaca Copernicus riil termuat & terindeks spasial.`);
  return _cached39kData;
}

/**
 * Fallback dataset lama jika data 39k belum tersedia
 */
function loadExtremesData() {
  if (_cachedExtremes) return _cachedExtremes;
  const merged = {};
  for (const [k, v] of Object.entries(ref.weatherForecastExtremes)) {
    merged[k] = { ...v, months: { ...(v.months || {}) } };
  }
  for (const [k, v] of Object.entries(ref.weatherHistoryExtremes)) {
    if (!merged[k]) {
      merged[k] = { ...v, months: { ...(v.months || {}) } };
    } else {
      merged[k].months = { ...(v.months || {}), ...(merged[k].months || {}) };
    }
  }
  _cachedExtremes = merged;
  return _cachedExtremes;
}

/**
 * Mencari sel cuaca Copernicus 39k terdekat dalam hitungan < 0.1 ms (O(1))
 */
function findNearestCell(lat, lon) {
  const normLon = _normLon180(lon);
  if (!isWithinSeaWeatherBounds(lat, normLon)) return null;

  load39kDataset();
  if (!_cached39kData || !_spatialIndex) return null;

  const cLat = Math.round(lat * 5);
  const cLon = Math.round(normLon * 5);
  const coords = _cached39kData.coords;

  let bestIdx = -1;
  let minKm = Infinity;

  // Pencarian spiral radius 0 s.d. 6 ring (step 0.2 deg ~ 22 km)
  for (let r = 0; r <= 6; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dy), Math.abs(dx)) !== r) continue;
        const k = (cLat + dy) + '_' + (cLon + dx);
        const idx = _spatialIndex.get(k);
        if (idx !== undefined) {
          const pt = coords[idx];
          const dKm = haversineDistanceKm(lat, normLon, pt[0], pt[1]);
          if (dKm < minKm) {
            minKm = dKm;
            bestIdx = idx;
          }
        }
      }
    }
    if (bestIdx !== -1 && r >= 1) break;
  }

  // Fallback scan khusus di dalam cakupan Asia Tenggara saja
  if (bestIdx === -1) {
    for (let i = 0; i < coords.length; i++) {
      const pt = coords[i];
      const dKm = haversineDistanceKm(lat, normLon, pt[0], pt[1]);
      if (dKm < minKm) {
        minKm = dKm;
        bestIdx = i;
      }
    }
  }

  if (bestIdx === -1 || minKm > SEA_WEATHER_BOUNDS.maxNearestKm) {
    return null;
  }

  return { index: bestIdx, distanceKm: minKm, coords: coords[bestIdx] };
}

/**
 * Menghasilkan daftar bulan 'YYYY-MM' yang dicakup oleh Time Horizon
 */
function getMonthsInRange(startDateStr, endDateStr, fallbackYear = 2026) {
  const months = [];
  let sDate = startDateStr ? new Date(startDateStr) : null;
  let eDate = endDateStr ? new Date(endDateStr) : null;

  if (!sDate || isNaN(sDate.getTime()) || !eDate || isNaN(eDate.getTime()) || eDate < sDate) {
    const yr = Number(fallbackYear) || 2026;
    for (let m = 1; m <= 12; m++) {
      months.push(`${yr}-${String(m).padStart(2, '0')}`);
    }
    return months;
  }

  const cur = new Date(sDate.getFullYear(), sDate.getMonth(), 1);
  const end = new Date(eDate.getFullYear(), eDate.getMonth(), 1);

  while (cur <= end) {
    const ym = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}`;
    months.push(ym);
    cur.setMonth(cur.getMonth() + 1);
  }

  return months.length > 0 ? months : [`${fallbackYear}-06`];
}

/**
 * Mencari titik cuaca maritim terdekat dan mengekstrak kondisi Worst-Case
 * selama rentang Time Horizon pengguna.
 */
function resolveCoastalWeatherSite(latOrOptions, lonArg, timeHorizonArg, analysisYearArg, siteWeatherEnabledArg) {
  let lat, lon, timeHorizon, analysisYear, siteWeatherEnabled;
  if (typeof latOrOptions === 'object' && latOrOptions !== null) {
    lat = latOrOptions.lat;
    lon = latOrOptions.lon;
    timeHorizon = latOrOptions.timeHorizon || null;
    analysisYear = latOrOptions.analysisYear || 2026;
    siteWeatherEnabled = latOrOptions.siteWeatherEnabled !== false;
  } else {
    lat = latOrOptions;
    lon = lonArg;
    timeHorizon = timeHorizonArg || null;
    analysisYear = analysisYearArg || 2026;
    siteWeatherEnabled = siteWeatherEnabledArg !== false;
  }

  // Jika toggle cuaca dimatikan
  if (!siteWeatherEnabled) {
    return {
      siteWeatherEnabled: false,
      siteKey: 'BASE',
      siteCondition: 'No Site',
      waveHeightM: 0,
      windSpeedKnots: 0,
      windSpeedMs: 0,
      description: 'Sensitivitas Cuaca Lokasi Dimatikan (Kondisi Dasar / BASE)',
      nearestPoint: null,
      distanceKm: null,
    };
  }

  if (typeof lat !== 'number' || isNaN(lat) || typeof lon !== 'number' || isNaN(lon)) {
    return {
      siteWeatherEnabled: true,
      siteKey: 'SITE_2',
      siteCondition: 'MILD',
      waveHeightM: 0.5,
      windSpeedKnots: 10,
      windSpeedMs: 5.14,
      description: 'Koordinat tidak tersedia: Default Site 2 / MILD',
      nearestPoint: null,
      distanceKm: null,
    };
  }

  const ds = load39kDataset();
  if (!ds) {
    // Fallback lama jika dataset 39k belum siap
    return {
      siteWeatherEnabled: true,
      siteKey: 'SITE_2',
      siteCondition: 'MILD',
      waveHeightM: 0.5,
      windSpeedKnots: 10,
      windSpeedMs: 5.14,
      description: 'Dataset 39k tidak termuat: Fallback Site 2 / MILD',
      nearestPoint: null,
      distanceKm: null,
    };
  }

  const nearest = findNearestCell(lat, lon);
  if (!nearest || nearest.index === -1) {
    const outOfCoverage = !isWithinSeaWeatherBounds(lat, lon);
    return {
      siteWeatherEnabled: false,
      outOfSeaCoverage: true,
      siteKey: 'BASE',
      siteCondition: outOfCoverage ? 'No Site (Non-ASEAN)' : 'No Site',
      waveHeightM: 0,
      windSpeedKnots: 0,
      windSpeedMs: 0,
      description: outOfCoverage
        ? 'Di luar cakupan cuaca Asia Tenggara (Copernicus 39k): Site Condition non-aktif (BASE)'
        : 'Titik di luar radius sel Copernicus (> 150 km): Site Condition non-aktif (BASE)',
      nearestPoint: null,
      distanceKm: null,
    };
  }

  const cellIdx = nearest.index;
  const gridPt = nearest.coords;
  const distKm = nearest.distanceKm;
  const regName = getSeaRegionName(gridPt[0], gridPt[1]);
  const nearestPoint = `${regName} (Sel #${cellIdx})`;

  // Ambil data ekstrem historis all-time (2007-01 s/d 2026-05)
  let maxWave = ds.all_time.max_hs[cellIdx] || 0.5;
  let maxWind = ds.all_time.max_wind[cellIdx] || 5.0;
  let worstWaveMonth = ds.all_time.date_hs[cellIdx] ? ds.all_time.date_hs[cellIdx].slice(0, 7) : '2020-10';
  let worstWindMonth = ds.all_time.date_wind[cellIdx] ? ds.all_time.date_wind[cellIdx].slice(0, 7) : '2013-10';

  // Periksa apakah masa depan (> 2026-05) tercakup dalam time horizon
  let isFromForecast = false;
  if (_forecastData) {
    const fKeys = Object.keys(_forecastData);
    let fMatch = null;
    let minFDist = Infinity;
    for (const fk of fKeys) {
      const fpt = _forecastData[fk];
      if (fpt && typeof fpt.lat === 'number' && typeof fpt.lon === 'number') {
        const d = haversineDistanceKm(lat, lon, fpt.lat, fpt.lon);
        if (d < minFDist && d <= 50) {
          minFDist = d;
          fMatch = fpt;
        }
      }
    }
    if (fMatch && fMatch.months) {
      for (const [ym, rec] of Object.entries(fMatch.months)) {
        if (ym > '2026-05' && rec.max_wave > maxWave) {
          maxWave = rec.max_wave;
          worstWaveMonth = ym;
          isFromForecast = true;
        }
        if (ym > '2026-05' && rec.max_wind > maxWind) {
          maxWind = rec.max_wind;
          worstWindMonth = ym;
        }
      }
    }
  }

  // Klasifikasi Site Condition PIANC
  let siteKey = 'SITE_1';
  let siteCondition = 'SAFE';

  if (maxWave <= 0.3) {
    siteKey = 'SITE_1';
    siteCondition = 'SAFE';
  } else if (maxWave <= 0.7) {
    siteKey = 'SITE_2';
    siteCondition = 'MILD';
  } else if (maxWave <= 1.5) {
    siteKey = 'SITE_3';
    siteCondition = 'MODERATE';
  } else if (maxWave <= 2.2) {
    siteKey = 'SITE_4';
    siteCondition = 'BAD';
  } else if (maxWave <= 4.0) {
    siteKey = 'SITE_5';
    siteCondition = 'VERY BAD';
  } else {
    siteKey = 'SITE_6';
    siteCondition = 'EXTREME / WORST';
  }

  const maxWindKnots = maxWind * 1.94384;

  return {
    siteWeatherEnabled: true,
    siteKey,
    siteCondition,
    waveHeightM: parseFloat(maxWave.toFixed(2)),
    windSpeedMs: parseFloat(maxWind.toFixed(2)),
    windSpeedKnots: parseFloat(maxWindKnots.toFixed(1)),
    nearestPoint,
    gridLat: gridPt[0],
    gridLon: gridPt[1],
    targetLat: lat,
    targetLon: lon,
    distanceKm: parseFloat(distKm.toFixed(1)),
    cellIndex: cellIdx,
    regionName: regName,
    evaluationSpan: '2007-01 s/d 2026-05 (Copernicus 39k Sel)',
    startYM: '2007-01',
    endYM: '2026-05',
    worstWaveMonth,
    worstWindMonth,
    isFromForecast,
    description: `${siteCondition} (Hs Maks: ${maxWave.toFixed(2)}m [${worstWaveMonth || '-'}], Angin: ${maxWind.toFixed(1)} m/s [${maxWindKnots.toFixed(1)} kts] pada ${nearestPoint}, jarak ${distKm.toFixed(1)} km)`,
  };
}

module.exports = {
  loadExtremesData,
  load39kDataset,
  findNearestCell,
  getSeaRegionName,
  haversineDistanceKm,
  getMonthsInRange,
  resolveCoastalWeatherSite,
  SEA_WEATHER_BOUNDS,
  isWithinSeaWeatherBounds,
};
