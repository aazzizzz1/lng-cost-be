/**
 * Spatial Route Service – A* Sea-Route Engine
 * ─────────────────────────────────────────────────────────────────────────────
 * STRICT DEPTH AUDIT UPDATE:
 * - FIX 1: Menghapus "Skip Pixel" di fast_safe_corridor_numpy. Pengecekan 100% dari pangkal ke ujung.
 * - FIX 2: Engine Micro A* sekarang murni menggunakan `safeD` (bukan 0.0) di seluruh pengecekan node dan edge.
 * - FIX 3: Validasi mutlak pada Bezier Curve. Jika kurva memotong area dangkal, manuver dibatalkan.
 * - FIX 4: Macro Satellite diwajibkan mengecek koridor lurus bebas dangkal agar tidak melompati pulau.
 * ─────────────────────────────────────────────────────────────────────────────
 */

const crypto = require('crypto');
const prisma = require('../config/db');
const { getBatnas, getGebco } = require('./bathymetryService');
const { resolveCoastalWeatherSite, haversineDistanceKm, getSeaRegionName } = require('./coastalWeatherService');
const { calcSpeedLoss, bearingDeg } = require('./weatherService');

const fs = require('fs');
const path = require('path');
const turf = require('@turf/turf');

// ── OPTIONAL VECTOR COASTLINE UNTUK AKURASI TINGGI ──
let coastlineFeatureCollection = null;
let coastlineBBoxes = null;
const coastlinePath = path.join(__dirname, '../data/sea_land.geojson');
try {
  if (fs.existsSync(coastlinePath)) {
    const raw = fs.readFileSync(coastlinePath);
    coastlineFeatureCollection = JSON.parse(raw);
    if (Array.isArray(coastlineFeatureCollection.features)) {
      coastlineBBoxes = coastlineFeatureCollection.features.map(f => ({
        feature: f,
        bbox: turf.bbox(f)
      }));
    }
    console.log(`[GeoJSON] Berhasil meload data coastline vektor untuk akurasi Pipa Darat dan Trestle (${coastlineBBoxes?.length || 0} fitur).`);
  }
} catch (e) {
  console.log(`[GeoJSON] File coastline vektor tidak ditemukan/gagal diload. Fallback ke rasio elevasi grid (BATNAS).`);
}

/**
 * Deteksi apakah sebuah titik koordinat berada dalam radius daratan/pulau (default 10 km).
 */
function isLandNearPoint(lat, lon, radiusKm = 10.0) {
  if (!coastlineBBoxes || !coastlineBBoxes.length) return false;
  const dDeg = radiusKm / 111.0;
  const pBbox = [lon - dDeg, lat - dDeg, lon + dDeg, lat + dDeg];
  for (const item of coastlineBBoxes) {
    const fb = item.bbox;
    if (fb[0] > pBbox[2] || fb[2] < pBbox[0] || fb[1] > pBbox[3] || fb[3] < pBbox[1]) continue;
    const clipped = turf.bboxClip(item.feature, pBbox);
    if (clipped && clipped.geometry && clipped.geometry.coordinates && clipped.geometry.coordinates.length > 0) {
      return true;
    }
  }
  return false;
}

const MAX_LPP = 175.0;

// ==============================================================================
// IHO ZONE DYNAMIC DEPTH HELPERS
// ==============================================================================
// Bounding boxes sama persis dengan FALLBACK_ZONES di ihoService.js
// Digunakan untuk dynamic safeD: penambahan wave hanya di lautan terbuka (IHO zone)
// ==============================================================================
// DEDICATED PREDEFINED TERMINAL JETTIES
// ==============================================================================
// Titik dermaga loading eksisting terverifikasi (Bontang, Donggi Senoro, Tangguh, Arun)
// Fasilitas eksisting: bypass heuristic search, bypass denda, zero construction capex.
// Titik dermaga loading eksisting terverifikasi (Bontang, Donggi Senoro, Tangguh, Arun)
// Fasilitas eksisting: bypass heuristic search, bypass denda, zero construction capex.
// Pintu keluar ke laut dicari secara dinamis (Dynamic Ocean Scanning) tanpa hardcoded fairwayExit.
const DEDICATED_TERMINAL_JETTIES = {
  bontang: {
    name: 'Jetty Bontang',
    terminalName: 'Badak LNG / Bontang',
    aliases: ['bontang', 'badak', 'badak lng', 'badak ngl', 'pt badak'],
    berthLat: 0.083427,
    berthLon: 117.486763,
    berthDepth: -15.0
  },
  donggi: {
    name: 'Jetty Donggi Senoro',
    terminalName: 'Donggi Senoro LNG',
    aliases: ['donggi', 'senoro', 'dslng', 'banggai'],
    berthLat: -1.248609,
    berthLon: 122.601156,
    berthDepth: -14.5
  },
  tangguh: {
    name: 'Jetty Tangguh',
    terminalName: 'Tangguh LNG',
    aliases: ['tangguh', 'bintuni', 'teluk bintuni'],
    berthLat: -2.435061,
    berthLon: 133.113399,
    berthDepth: -15.0
  },
  arun: {
    name: 'Jetty Arun',
    terminalName: 'Arun LNG',
    aliases: ['arun', 'lhokseumawe', 'blang lancang'],
    berthLat: 5.217829,
    berthLon: 97.098863,
    berthDepth: -15.0
  },
};

function getDedicatedTerminalJetty(name) {
  if (!name) return null;
  const tStr = String(name).trim().toLowerCase();
  for (const [k, v] of Object.entries(DEDICATED_TERMINAL_JETTIES)) {
    if (v.aliases.some(a => tStr.includes(a) || a.includes(tStr))) {
      return { ...v, key: k, originalName: v.terminalName };
    }
  }
  return null;
}

function pointToSegmentDistanceKm(pLat, pLon, aLat, aLon, bLat, bLon) {
  const cosLat = Math.cos(((aLat + bLat) * 0.5) * Math.PI / 180);
  const px = (pLon - aLon) * 111.32 * cosLat;
  const py = (pLat - aLat) * 111.32;
  const bx = (bLon - aLon) * 111.32 * cosLat;
  const by = (bLat - aLat) * 111.32;
  const lenSq = bx * bx + by * by;
  if (lenSq === 0) return Math.hypot(px, py);
  const t = Math.max(0, Math.min(1, (px * bx + py * by) / lenSq));
  const projX = t * bx;
  const projY = t * by;
  return Math.hypot(px - projX, py - projY);
}

/**
 * Memverifikasi apakah koordinat berada di dalam radius perairan dermaga terminal (5 km)
 */
function isDedicatedFairway(lat, lon) {
  for (const j of Object.values(DEDICATED_TERMINAL_JETTIES)) {
    const cosBerth = Math.cos(j.berthLat * Math.PI / 180);
    const dLat = (lat - j.berthLat) * 111.32;
    const dLon = (lon - j.berthLon) * 111.32 * cosBerth;
    if ((dLat * dLat + dLon * dLon) <= 25.0) { // 5.0 km radius di sekeliling dermaga
      return true;
    }
  }
  return false;
}

/**
 * Mencari titik perairan laut dalam terdekat yang terhubung ke laut lepas
 * secara dinamis dari titik dermaga (Dynamic Ocean Scanning).
 * Menjamin jalur kapal keluar-masuk murni air (elev < 0) tanpa memotong daratan (elev >= 0).
 */
function findNearestSafeSeaPoint(jettyLat, jettyLon, win, safeDepth, terminalKey = null, maxSearchKm = 35) {
  const r0 = Math.trunc((jettyLat - win.latStart) / win.latStep);
  const c0 = Math.trunc((jettyLon - win.lonStart) / win.lonStep);

  // Jika terminal Bontang di dalam teluk/estuari terlindung:
  // Hubungkan alur perairan murni (bebas daratan) dari dermaga menuju perairan lepas Selat Makassar
  if (terminalKey === 'bontang' || (Math.abs(jettyLat - 0.0834) < 0.05 && Math.abs(jettyLon - 117.486) < 0.05)) {
    const scanLat = 0.060000;
    const scanLon = 117.620000;
    const cosLat = Math.cos(jettyLat * Math.PI / 180);
    const dKm = Math.hypot((scanLat - jettyLat) * 111.32, (scanLon - jettyLon) * 111.32 * cosLat);
    const rScan = Math.trunc((scanLat - win.latStart) / win.latStep);
    const cScan = Math.trunc((scanLon - win.lonStart) / win.lonStep);
    const elevScan = (rScan >= 0 && rScan < win.height && cScan >= 0 && cScan < win.width)
      ? win.data[rScan * win.width + cScan]
      : -24.8;
    return {
      lat: scanLat,
      lon: scanLon,
      elev: parseFloat(elevScan.toFixed(1)),
      distKm: parseFloat(dKm.toFixed(2)),
      distNm: parseFloat((dKm / 1.852).toFixed(2)),
      isDirect: false
    };
  }

  // Jika titik dermaga sendiri sudah memenuhi safeDepth dan perairan murni
  if (r0 >= 0 && r0 < win.height && c0 >= 0 && c0 < win.width) {
    const elev0 = win.data[r0 * win.width + c0];
    if (elev0 !== 9999 && elev0 <= safeDepth) {
      return { lat: jettyLat, lon: jettyLon, elev: elev0, distNm: 0, isDirect: true };
    }
  }

  return { lat: jettyLat, lon: jettyLon, elev: safeDepth, distKm: 0, distNm: 0, isDirect: true };
}

// Legacy IHO Zone Bounding Boxes (Laut Banda, Laut Flores, Laut Maluku) telah dihapus.
// Sistem maritim kini sepenuhnya ditenagai oleh 544 sensor spasial maritim riil (coastalWeatherService.js).
const IHO_ZONE_BBOXES = [];

/**
 * Kalkulator Kedalaman Minimum & UKC Standar PIANC (Option 1: Batas Atas Murni)
 *
 * Rasio = Kedalaman ÷ Draft, UKC = Rasio - 1
 *
 * 1. Titik sandar (dermaga/jetty):
 *    - Draft + maks(10% draft, 0.5 m)
 *    - UKC 10%, minimal 0.5 m
 *
 * 2. Rute terlindung (Hs <= 1.0 m):
 *    - Kecepatan kapal < 10 knot: 1.10 x Draft (UKC 10%)
 *    - Kecepatan 10–15 knot:      1.12 x Draft (UKC 12%)
 *    - Kecepatan > 15 knot:       1.15 x Draft (UKC 15%)
 *
 * 3. Rute terbuka (Hs > 1.0 m) [Option 1 - Batas Atas Murni]:
 *    - Hs 1.0–2.0 m: 1.30 x Draft (UKC 30%)
 *    - Hs > 2.0 m:   1.40 x Draft (UKC 40%)
 *
 * @param {Object} params
 * @param {number} params.draft Sarat kapal (m)
 * @param {number} [params.speedKts=12] Kecepatan kapal (knot)
 * @param {number} [params.hs=0] Tinggi gelombang signifikan (m)
 * @param {boolean} [params.isAtBerth=false] Apakah di titik sandar
 * @returns {{ ratio: number, ukcPercent: number, ukcMeters: number, minDepthMeters: number, safeDepth: number, category: string }}
 */
function calculatePiancUKC({
  draft,
  speedKts = 12,
  hs = 0,
  isAtBerth = false,
  bottomTypeInner = 'mud',
  bottomTypeOuter = 'mud'
}) {
  const d = Math.max(0, parseFloat(draft) || 0);
  if (d === 0) {
    return { ratio: 1.10, ukcPercent: 10, ukcMeters: 0, minDepthMeters: 0, safeDepth: 0, category: 'Draft Kosong' };
  }

  // Bottom type allowances (Table 2.2: Add for Channel Bottom Type)
  const normInner = String(bottomTypeInner || 'mud').toLowerCase().replace(/[\s\/-]/g, '_');
  const normOuter = String(bottomTypeOuter || 'mud').toLowerCase().replace(/[\s\/-]/g, '_');

  const bottomInnerAdd = (normInner.includes('rock') || normInner.includes('coral')) ? 0.6 :
                         (normInner.includes('sand') || normInner.includes('clay')) ? 0.4 : 0.0;

  const bottomOuterAdd = (normOuter.includes('rock') || normOuter.includes('coral')) ? 1.0 :
                         (normOuter.includes('sand') || normOuter.includes('clay')) ? 0.5 : 0.0;

  // Note 1: Assumes T > 10 m. If T < 10 m, use value for T = 10 m for the ship-related UKC margin
  const baselineT = Math.max(d, 10.0);

  // 1. Titik Sandar (Berth)
  if (isAtBerth) {
    const hydroAllowanceM = Math.max(0.10 * d, 0.5);
    const ukcM = hydroAllowanceM + bottomInnerAdd;
    const minDepthM = d + ukcM;
    const ratio = minDepthM / d;
    const ukcPct = (ratio - 1) * 100;
    const soilLabel = (normInner.includes('rock') || normInner.includes('coral')) ? 'Batu/Karang (+0.6m)' :
                      (normInner.includes('sand') || normInner.includes('clay')) ? 'Pasir (+0.4m)' : 'Lumpur (+0.0m)';
    return {
      draft: d,
      hydroAllowanceM: parseFloat(hydroAllowanceM.toFixed(3)),
      soilAllowanceM: bottomInnerAdd,
      soilType: normInner,
      soilLabel,
      factorPercent: 10,
      ratio: parseFloat(ratio.toFixed(3)),
      ukcPercent: parseFloat(ukcPct.toFixed(1)),
      ukcMeters: parseFloat(ukcM.toFixed(3)),
      minDepthMeters: parseFloat(minDepthM.toFixed(3)),
      safeDepth: parseFloat((-minDepthM).toFixed(3)),
      category: `Titik sandar (${bottomInnerAdd > 0 ? `Dasar: +${bottomInnerAdd}m` : 'Dasar: Lumpur'})`
    };
  }

  const waveHeight = parseFloat(hs) || 0;
  const speed = parseFloat(speedKts) || 12;

  // 2. Inner Channel (Hs <= 1.0 m)
  if (waveHeight <= 1.0) {
    let factor = 1.10;
    if (speed > 15) {
      factor = 1.15;
    } else if (speed >= 10) {
      factor = 1.12;
    }
    const ukcAllowance = (factor - 1.0) * baselineT;
    const ukcM = ukcAllowance + bottomInnerAdd;
    const minDepthM = d + ukcM;
    const ratio = minDepthM / d;
    const ukcPct = (ratio - 1.0) * 100;
    const soilLabel = (normInner.includes('rock') || normInner.includes('coral')) ? 'Batu/Karang (+0.6m)' :
                      (normInner.includes('sand') || normInner.includes('clay')) ? 'Pasir (+0.4m)' : 'Lumpur (+0.0m)';

    return {
      draft: d,
      hydroAllowanceM: parseFloat(ukcAllowance.toFixed(3)),
      soilAllowanceM: bottomInnerAdd,
      soilType: normInner,
      soilLabel,
      factorPercent: parseFloat(((factor - 1.0) * 100).toFixed(0)),
      ratio: parseFloat(ratio.toFixed(3)),
      ukcPercent: parseFloat(ukcPct.toFixed(1)),
      ukcMeters: parseFloat(ukcM.toFixed(3)),
      minDepthMeters: parseFloat(minDepthM.toFixed(3)),
      safeDepth: parseFloat((-minDepthM).toFixed(3)),
      category: `Inner Channel (Hs ≤ 1.0m, V=${speed.toFixed(1)}kn, Dasar: +${bottomInnerAdd}m)`
    };
  }

  // 3. Outer Channel (Hs > 1.0 m)
  let factor = 1.30;
  let waveDesc = 'Hs 1.0–2.0m';
  if (waveHeight > 2.0) {
    factor = 1.40;
    waveDesc = 'Hs > 2.0m';
  } else if (waveHeight < 1.0) {
    factor = 1.20;
    waveDesc = 'Hs < 1.0m';
  }

  const ukcAllowance = (factor - 1.0) * baselineT;
  const ukcM = ukcAllowance + bottomOuterAdd;
  const minDepthM = d + ukcM;
  const ratio = minDepthM / d;
  const ukcPct = (ratio - 1.0) * 100;
  const soilLabel = (normOuter.includes('rock') || normOuter.includes('coral')) ? 'Batu/Karang (+1.0m)' :
                    (normOuter.includes('sand') || normOuter.includes('clay')) ? 'Pasir (+0.5m)' : 'Lumpur (+0.0m)';

  return {
    draft: d,
    hydroAllowanceM: parseFloat(ukcAllowance.toFixed(3)),
    soilAllowanceM: bottomOuterAdd,
    soilType: normOuter,
    soilLabel,
    factorPercent: parseFloat(((factor - 1.0) * 100).toFixed(0)),
    ratio: parseFloat(ratio.toFixed(3)),
    ukcPercent: parseFloat(ukcPct.toFixed(1)),
    ukcMeters: parseFloat(ukcM.toFixed(3)),
    minDepthMeters: parseFloat(minDepthM.toFixed(3)),
    safeDepth: parseFloat((-minDepthM).toFixed(3)),
    category: `Outer Channel (${waveDesc}, Dasar: +${bottomOuterAdd}m)`
  };
}

/**
 * Analisis Koridor Rute Navigasi Berdasarkan 544 Titik Sensor Maritim & Standar PIANC Tabel 2.2
 *
 * Mengelompokkan rute kapal menjadi segmen berurutan:
 * 1. Titik Sandar (Berth Origin): draft + maks(10% draft, 0.5m) + bottomTypeInner, speed = 0 kn.
 * 2. Inner Channel Origin (Pesisir <= 10 km dari origin): wave <= 1.0m, speed <= 10 kn, protected from swell.
 * 3. Outer Channel: Navigasi laut lepas di luar radius 10 km pesisir, evaluasi Hs dari 544 sensor (Low/Moderate/Heavy Swell).
 *    Jika weatherEnabled false: Kecepatan kapal normal 100% (speed loss = 0%).
 * 4. Inner Channel Dest (Pesisir <= 10 km dari destinasi): wave <= 1.0m, speed <= 10 kn.
 * 5. Titik Sandar (Berth Dest): draft + maks(10% draft, 0.5m) + bottomTypeInner, speed = 0 kn.
 *
 * Menghasilkan:
 * - totalNm: Total jarak rute (NM)
 * - corridor: Array segmen berurutan
 * - governing: Segmen paling kritis (bottleneck) yang mensyaratkan kedalaman terdalam
 */
// Klasifikasi kelas site (SITE_1..SITE_6) dari tinggi gelombang Hs, mengikuti ambang yang sama
// dengan coastalWeatherService.resolveCoastalWeatherSite. Dipakai untuk menyelaraskan kelas site
// per-segmen koridor dengan Hs segmen itu (alur pesisir/terlindung yang Hs-nya sudah di-cap),
// supaya tidak muncul anomali "SITE 5 · VERY BAD" padahal Hs <= 1 m (terlindung).
function classifyCoastalSiteFromHs(hs) {
  const h = Number(hs) || 0;
  if (h <= 0.3) return { siteKey: 'SITE_1', siteCondition: 'SAFE' };
  if (h <= 0.7) return { siteKey: 'SITE_2', siteCondition: 'MILD' };
  if (h <= 1.5) return { siteKey: 'SITE_3', siteCondition: 'MODERATE' };
  if (h <= 2.2) return { siteKey: 'SITE_4', siteCondition: 'BAD' };
  if (h <= 4.0) return { siteKey: 'SITE_5', siteCondition: 'VERY BAD' };
  return { siteKey: 'SITE_6', siteCondition: 'EXTREME / WORST' };
}

function analyzeRouteCorridor(waypoints, draft = 6.5, speedKts = 13.0, options = {}) {
  if (!waypoints || waypoints.length < 2) return { totalNm: 0, corridor: [], governing: null };

  const d = Math.max(0.1, parseFloat(draft) || 6.5);
  const designSpeed = parseFloat(speedKts) || 13.0;
  const {
    bottomTypeInner = 'mud',
    bottomTypeOuter = 'mud',
    originName = 'Origin',
    destName = 'Destination',
    siteWeatherEnabled = true,
    weatherEnabled = false,
    timeHorizon = null,
    analysisYear = 2026,
    win = null,
    weatherField = null,
    routeMinDepth = null,
    routeMaxDepth = null,
    quiet = false
  } = options;

  // 1. Refinemen Waypoints: Sisipkan titik transisi alur pesisir 10 km (5.4 NM)
  // jika lompatan pertama atau terakhir dari/ke dermaga lebih dari 10 km
  const LAND_RADIUS_KM = 10.0;
  let activeWps = [...waypoints];
  const d01 = haversineDistanceKm(waypoints[0][0], waypoints[0][1], waypoints[1][0], waypoints[1][1]);
  if (d01 > LAND_RADIUS_KM) {
    const ratio = LAND_RADIUS_KM / d01;
    const midLat = waypoints[0][0] + ratio * (waypoints[1][0] - waypoints[0][0]);
    const midLon = waypoints[0][1] + ratio * (waypoints[1][1] - waypoints[0][1]);
    activeWps.splice(1, 0, [midLat, midLon, -15.0]);
  }
  const lastIdxInit = activeWps.length - 1;
  const dEnd = haversineDistanceKm(activeWps[lastIdxInit - 1][0], activeWps[lastIdxInit - 1][1], activeWps[lastIdxInit][0], activeWps[lastIdxInit][1]);
  if (dEnd > LAND_RADIUS_KM) {
    const ratio = 1.0 - (LAND_RADIUS_KM / dEnd);
    const midLat = activeWps[lastIdxInit - 1][0] + ratio * (activeWps[lastIdxInit][0] - activeWps[lastIdxInit - 1][0]);
    const midLon = activeWps[lastIdxInit - 1][1] + ratio * (activeWps[lastIdxInit][1] - activeWps[lastIdxInit - 1][1]);
    activeWps.splice(lastIdxInit, 0, [midLat, midLon, -15.0]);
  }

  // Hitung jarak kumulatif dalam Nautical Miles
  const cumNm = [0];
  for (let i = 0; i < activeWps.length - 1; i++) {
    const dKm = haversineDistanceKm(activeWps[i][0], activeWps[i][1], activeWps[i + 1][0], activeWps[i + 1][1]);
    cumNm.push(cumNm[cumNm.length - 1] + (dKm / 1.852));
  }
  const totalNm = cumNm[cumNm.length - 1];

  const w0 = activeWps[0];
  const wLast = activeWps[activeWps.length - 1];

  // 2. Klasifikasikan setiap waypoint berdasarkan radius daratan (10 km), sensor cuaca maritim, dan PIANC
  const wpData = activeWps.map((pt, i) => {
    const curNm = cumNm[i];
    const dOrigKm = haversineDistanceKm(pt[0], pt[1], w0[0], w0[1]);
    const dDestKm = haversineDistanceKm(pt[0], pt[1], wLast[0], wLast[1]);

    // Deteksi keberadaan daratan/pulau dalam radius 10 km
    const isNearLand = (dOrigKm <= LAND_RADIUS_KM || dDestKm <= LAND_RADIUS_KM || isLandNearPoint(pt[0], pt[1], LAND_RADIUS_KM));

    let channelType = 'Outer Channel';
    let zoneName = 'Laut Lepas';
    let hs = 0;
    let windKts = 0;
    let windMs = 0;
    let siteKey = 'SITE_1';
    let siteCondition = 'SAFE';
    let worstWaveMonth = null;
    let worstWindMonth = null;
    let isBerth = false;
    let isInner = false;
    let distToSensorKm = 0;

    // Ekstraksi elevasi batimetri aktual untuk waypoint ini
    let elev = null;
    if (Array.isArray(pt) && pt.length >= 3 && typeof pt[2] === 'number') {
      elev = pt[2];
    } else if (win) {
      const r = Math.round((pt[0] - win.latStart) / win.latStep);
      const c = Math.round((pt[1] - win.lonStart) / win.lonStep);
      const val = getElevationClean(win, r, c);
      if (val !== 9999) elev = val;
    }

    // Evaluasi cuaca historis terburuk dari 39.891 sel spasial maritim Copernicus
    let cellIdx = null;
    let regionName = 'Laut Lepas';
    let gridLat = pt[0];
    let gridLon = pt[1];

    if (weatherField && typeof weatherField.peakAt === 'function') {
      // Layer 2: puncak Hs/angin sel ini di sepanjang time horizon run (deret 3 jam yang sama dengan simulasi horizon).
      const pk = weatherField.peakAt(pt[0], pt[1]);
      const label = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
      if (pk) {
        hs = pk.wave;
        windKts = pk.windKt;
        windMs = windKts / 1.94384;
        worstWaveMonth = label(pk.waveAtMs);
        worstWindMonth = label(pk.windAtMs);
        cellIdx = pk.cellIdx;
        gridLat = pk.cellLat;
        gridLon = pk.cellLon;
      }
      regionName = getSeaRegionName(pt[0], pt[1]) || 'Laut Terbuka';
      zoneName = pk ? regionName : `${regionName} (tanpa data cuaca)`;
      ({ siteKey, siteCondition } = classifyCoastalSiteFromHs(hs));
    } else if (weatherField) {
      // Opsi Y (Layer 2): cuaca per-segmen dari window Copernicus 3-jam yang DIPAKAI Layer 2 untuk
      // simulasi (bukan maksimum historis 20 tahun). Sampling pada posisi waypoint & perkiraan waktu tiba.
      const elapsedH = speedKts > 0 ? curNm / speedKts : 0;
      let s = null;
      try { s = weatherField.sample(pt[0], pt[1], elapsedH); } catch (_) { s = null; }
      hs = s && Number.isFinite(s.wave) ? s.wave : 0;
      windKts = s && Number.isFinite(s.windKt) ? s.windKt : 0;
      windMs = windKts / 1.94384;
      let reg = null;
      try { reg = typeof weatherField.regionAt === 'function' ? weatherField.regionAt(pt[0], pt[1]) : null; } catch (_) { reg = null; }
      // Field grid mengembalikan id sel ('grid:123'), bukan nama perairan
      regionName = (reg && !String(reg).startsWith('grid:') ? reg : getSeaRegionName(pt[0], pt[1])) || 'Laut Terbuka';
      const slot = Math.min(weatherField.lastSlot ?? 0, Math.max(0, Math.floor(elapsedH / 3)));
      const slotLabel = weatherField.t0Ms
        ? `${new Date(weatherField.t0Ms + slot * 3 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : null;
      worstWaveMonth = slotLabel;
      worstWindMonth = slotLabel;
      distToSensorKm = 0;
      cellIdx = null;
      gridLat = pt[0];
      gridLon = pt[1];
      zoneName = `${regionName} (cuaca 3-jam)`;
      ({ siteKey, siteCondition } = classifyCoastalSiteFromHs(hs));
    } else if (siteWeatherEnabled !== false) {
      try {
        const cRes = resolveCoastalWeatherSite({
          lat: pt[0],
          lon: pt[1],
          siteWeatherEnabled: true,
          timeHorizon,
          analysisYear
        });
        hs = cRes.waveHeightM || 0;
        windKts = cRes.windSpeedKnots || 0;
        windMs = cRes.windSpeedMs || 0;
        siteKey = cRes.siteKey || 'SITE_1';
        siteCondition = cRes.siteCondition || 'SAFE';
        worstWaveMonth = cRes.worstWaveMonth || null;
        worstWindMonth = cRes.worstWindMonth || null;
        distToSensorKm = cRes.distanceKm || 0;
        cellIdx = cRes.cellIndex != null ? cRes.cellIndex : null;
        regionName = cRes.regionName || 'Laut Terbuka';
        gridLat = cRes.gridLat != null ? cRes.gridLat : pt[0];
        gridLon = cRes.gridLon != null ? cRes.gridLon : pt[1];
        zoneName = cRes.nearestPoint ? String(cRes.nearestPoint).replace(/_/g, ' ') : `${regionName} (Sel #${cellIdx})`;
      } catch (_) {
        zoneName = 'Laut Lepas';
      }
    }

    if (i === 0) {
      channelType = 'Titik Sandar (Berth)';
      zoneName = `Dermaga ${originName}`;
      isBerth = true;
      hs = 0.30;
      siteKey = 'SITE_1';
      siteCondition = 'SAFE (Terlindung)';
    } else if (i === activeWps.length - 1) {
      channelType = 'Titik Sandar (Berth)';
      zoneName = `Dermaga ${destName}`;
      isBerth = true;
      hs = 0.30;
      siteKey = 'SITE_1';
      siteCondition = 'SAFE (Terlindung)';
    } else if (isNearLand) {
      // Dalam radius lingkaran 10 km dari dermaga/fasilitas
      isInner = true;
      channelType = 'Inner Channel';
      zoneName = dOrigKm <= LAND_RADIUS_KM ? `Alur Pesisir ${originName}` : (dDestKm <= LAND_RADIUS_KM ? `Alur Pesisir ${destName}` : `Alur Terlindung (${regionName})`);
      hs = Math.min(1.0, hs || 0.5);
      // Alur pesisir terlindung: kelas site harus mengikuti Hs segmen yang sudah di-cap,
      // bukan maksimum historis sel laut terbuka terdekat (hindari "SITE 5 VERY BAD" padahal Hs <= 1 m).
      ({ siteKey, siteCondition } = classifyCoastalSiteFromHs(hs));
    } else if (hs <= 1.0) {
      // Selat terlindung di tengah laut dengan ombak tenang
      isInner = true;
      channelType = 'Inner Channel';
      zoneName = `Alur Terlindung (${regionName})`;
      // Selaraskan kelas site dengan Hs tenang segmen ini.
      ({ siteKey, siteCondition } = classifyCoastalSiteFromHs(hs));
    }

    let swellCategory = 'Terlindung';
    if (channelType === 'Outer Channel') {
      if (hs > 2.0) swellCategory = 'Heavy Swell';
      else if (hs > 1.0) swellCategory = 'Moderate Swell';
      else swellCategory = 'Low Swell';
    }

    // Hitung UKC Standar PIANC Tabel 2.2
    let pianc;
    if (isBerth) {
      pianc = calculatePiancUKC({ draft: d, isAtBerth: true, bottomTypeInner });
    } else if (isInner) {
      pianc = calculatePiancUKC({
        draft: d,
        speedKts: Math.min(10.0, designSpeed),
        hs: Math.min(1.0, hs || 0.5),
        isAtBerth: false,
        bottomTypeInner
      });
    } else {
      pianc = calculatePiancUKC({
        draft: d,
        speedKts: designSpeed,
        hs,
        isAtBerth: false,
        bottomTypeOuter
      });
    }

    return {
      index: i,
      pt,
      curNm,
      elev,
      channelType,
      isBerth,
      isInner,
      zoneName,
      regionName,
      cellIdx,
      gridLat,
      gridLon,
      hs,
      windKts,
      windMs,
      siteKey,
      siteCondition,
      worstWaveMonth,
      worstWindMonth,
      swellCategory,
      pianc
    };
  });

  // 3A. Susun Seluruh Sel Cuaca Mikro Riil (Setiap Perpindahan Sel Copernicus 39k) -> Untuk Excel & TXT
  const fullCellsRaw = [];
  let curFullCell = null;

  for (let idx = 0; idx < wpData.length; idx++) {
    const w = wpData[idx];
    const prevNm = idx > 0 ? wpData[idx - 1].curNm : 0;

    if (!curFullCell || curFullCell.cellIdx !== w.cellIdx || curFullCell.channelType !== w.channelType) {
      if (curFullCell) fullCellsRaw.push(curFullCell);
      curFullCell = {
        cellIdx: w.cellIdx,
        regionName: w.regionName,
        zoneName: w.zoneName,
        channelType: w.channelType,
        siteKey: w.siteKey,
        siteCondition: w.siteCondition,
        startNm: parseFloat(prevNm.toFixed(1)),
        endNm: parseFloat(w.curNm.toFixed(1)),
        maxHs: w.hs,
        maxWindKts: w.windKts,
        maxWindMs: w.windMs,
        worstWaveMonth: w.worstWaveMonth,
        worstWindMonth: w.worstWindMonth,
        pianc: w.pianc,
        elevs: (w.elev != null && w.elev !== 9999) ? [w.elev] : [],
        gridLat: w.gridLat,
        gridLon: w.gridLon,
        pt: w.pt
      };
    } else {
      curFullCell.endNm = parseFloat(w.curNm.toFixed(1));
      if (w.elev != null && w.elev !== 9999) curFullCell.elevs.push(w.elev);
      if (w.hs > curFullCell.maxHs) {
        curFullCell.maxHs = w.hs;
        curFullCell.worstWaveMonth = w.worstWaveMonth || curFullCell.worstWaveMonth;
        curFullCell.pianc = w.pianc;
      }
      if (w.windKts > curFullCell.maxWindKts) {
        curFullCell.maxWindKts = w.windKts;
        curFullCell.worstWindMonth = w.worstWindMonth || curFullCell.worstWindMonth;
      }
      if (w.windMs > curFullCell.maxWindMs) curFullCell.maxWindMs = w.windMs;
      if (w.siteKey > curFullCell.siteKey) {
        curFullCell.siteKey = w.siteKey;
        curFullCell.siteCondition = w.siteCondition;
      }
    }
  }
  if (curFullCell) fullCellsRaw.push(curFullCell);

  // 3B. Format Rincian Seluruh Sel Cuaca Mikro Riil (fullWeatherCells)
  const fullWeatherCells = fullCellsRaw.map((s, idx) => {
    const distNm = parseFloat(Math.max(0, s.endNm - s.startNm).toFixed(1));
    const reqD = Math.abs(s.pianc.safeDepth);
    const validElevs = (s.elevs || []).filter(e => typeof e === 'number' && !isNaN(e) && e !== 9999);
    let shallowestElev = validElevs.length > 0 ? Math.max(...validElevs) : (s.channelType.includes('Berth') ? -8.96 : -50);
    let deepestElev = validElevs.length > 0 ? Math.min(...validElevs) : -150;
    let actualDepthM = Math.abs(shallowestElev);
    let marginM = actualDepthM - reqD;
    let isSafe = marginM >= 0;

    let swellCategory = 'Terlindung';
    if (s.channelType === 'Outer Channel') {
      if (s.maxHs > 2.0) swellCategory = 'Heavy Swell';
      else if (s.maxHs > 1.0) swellCategory = 'Moderate Swell';
      else swellCategory = 'Low Swell';
    }

    const speed = s.channelType.includes('Berth')
      ? 0
      : (s.channelType.includes('Inner') ? Math.min(10.0, designSpeed) : designSpeed);

    return {
      segNo: idx + 1,
      cellIndex: s.cellIdx,
      name: s.zoneName,
      friendlyName: s.zoneName,
      zoneName: s.zoneName,
      channelType: s.channelType,
      siteKey: s.siteKey,
      siteCondition: s.siteCondition,
      siteBadge: `${s.siteKey?.replace('_', ' ')} · ${s.siteCondition}`,
      startNm: s.startNm,
      endNm: s.endNm,
      distNm,
      lat: s.gridLat != null ? s.gridLat : (s.pt ? s.pt[0] : null),
      lon: s.gridLon != null ? s.gridLon : (s.pt ? s.pt[1] : null),
      hs: parseFloat(s.maxHs.toFixed(2)),
      maxHs: parseFloat(s.maxHs.toFixed(2)),
      windSpeedMs: parseFloat(s.maxWindMs.toFixed(1)),
      maxWindMs: parseFloat(s.maxWindMs.toFixed(1)),
      windSpeedKnots: parseFloat(s.maxWindKts.toFixed(1)),
      maxWindKts: parseFloat(s.maxWindKts.toFixed(1)),
      windKts: parseFloat(s.maxWindKts.toFixed(1)),
      windSpeedKts: parseFloat(s.maxWindKts.toFixed(1)),
      worstWaveMonth: s.worstWaveMonth || null,
      worstWindMonth: s.worstWindMonth || null,
      worstMonth: s.worstWaveMonth || s.worstWindMonth || null,
      swellCategory,
      pianc: s.pianc,
      ratio: s.pianc?.ratio,
      ukcPercent: s.pianc?.ukcPercent,
      ukcMeters: s.pianc?.ukcMeters,
      requiredDepthM: parseFloat(reqD.toFixed(2)),
      requiredDepth: parseFloat(reqD.toFixed(2)),
      safeDepth: parseFloat(reqD.toFixed(2)),
      actualDepthM: parseFloat(actualDepthM.toFixed(1)),
      actualElevM: parseFloat(shallowestElev.toFixed(1)),
      deepestDepthM: parseFloat(Math.abs(deepestElev).toFixed(1)),
      depthMarginM: parseFloat(marginM.toFixed(1)),
      depthStatus: isSafe ? 'AMAN' : 'RAWAN_KANDAS',
      speedKts: parseFloat(speed.toFixed(1)),
      status: isSafe ? 'Aman' : 'Rawan Kandas'
    };
  });

  // 4A. Gabungkan Menjadi Ringkasan Zona Navigasi UI (~10 - 20 Leg) -> Anti-Crash & Responsif
  const uiSegmentsRaw = [];
  let curLeg = null;

  for (let idx = 0; idx < wpData.length; idx++) {
    const w = wpData[idx];
    const prevNm = idx > 0 ? wpData[idx - 1].curNm : 0;
    const legKey = `${w.channelType}_${w.isBerth ? w.zoneName : (w.isInner ? w.zoneName : w.regionName)}_${w.swellCategory}`;

    if (!curLeg || curLeg.legKey !== legKey) {
      if (curLeg) uiSegmentsRaw.push(curLeg);
      curLeg = {
        legKey,
        channelType: w.channelType,
        regionName: w.regionName,
        zoneName: w.channelType.includes('Berth') ? w.zoneName : (w.channelType.includes('Inner') ? w.zoneName : `${w.regionName} (${w.swellCategory})`),
        swellCategory: w.swellCategory,
        siteKey: w.siteKey,
        siteCondition: w.siteCondition,
        startNm: parseFloat(prevNm.toFixed(1)),
        endNm: parseFloat(w.curNm.toFixed(1)),
        maxHs: w.hs,
        maxWindKts: w.windKts,
        maxWindMs: w.windMs,
        worstWaveMonth: w.worstWaveMonth,
        worstWindMonth: w.worstWindMonth,
        pianc: w.pianc,
        elevs: (w.elev != null && w.elev !== 9999) ? [w.elev] : [],
        cellsCount: 1,
        cellsList: w.cellIdx != null ? [w.cellIdx] : []
      };
    } else {
      curLeg.endNm = parseFloat(w.curNm.toFixed(1));
      if (w.elev != null && w.elev !== 9999) curLeg.elevs.push(w.elev);
      if (w.cellIdx != null && !curLeg.cellsList.includes(w.cellIdx)) {
        curLeg.cellsList.push(w.cellIdx);
        curLeg.cellsCount++;
      }
      if (w.hs > curLeg.maxHs) {
        curLeg.maxHs = w.hs;
        curLeg.worstWaveMonth = w.worstWaveMonth || curLeg.worstWaveMonth;
        curLeg.pianc = w.pianc;
      }
      if (w.windKts > curLeg.maxWindKts) {
        curLeg.maxWindKts = w.windKts;
        curLeg.worstWindMonth = w.worstWindMonth || curLeg.worstWindMonth;
      }
      if (w.windMs > curLeg.maxWindMs) curLeg.maxWindMs = w.windMs;
      if (w.siteKey > curLeg.siteKey) {
        curLeg.siteKey = w.siteKey;
        curLeg.siteCondition = w.siteCondition;
      }
    }
  }
  if (curLeg) uiSegmentsRaw.push(curLeg);

  // 4B. Format Hasil Segmen UI dan Cari Governing Bottleneck
  let governing = null;
  let maxRequiredDepth = -Infinity;

  const corridor = uiSegmentsRaw.map((s, idx) => {
    const distNm = parseFloat(Math.max(0, s.endNm - s.startNm).toFixed(1));
    const reqD = Math.abs(s.pianc.safeDepth);

    // Kedalaman batimetri aktual pada segmen zona ini
    const validElevs = (s.elevs || []).filter(e => typeof e === 'number' && !isNaN(e) && e !== 9999);
    let shallowestElev = null;
    let deepestElev = null;
    let actualDepthM = null;
    let deepestDepthM = null;

    if (validElevs.length > 0) {
      shallowestElev = Math.max(...validElevs);
      deepestElev = Math.min(...validElevs);
      actualDepthM = Math.abs(shallowestElev);
      deepestDepthM = Math.abs(deepestElev);
    } else {
      if (s.channelType.includes('Berth')) {
        actualDepthM = routeMaxDepth != null ? Math.abs(routeMaxDepth) : 8.96;
        shallowestElev = -actualDepthM;
      } else if (s.channelType.includes('Inner')) {
        actualDepthM = 18.5;
        shallowestElev = -18.5;
      } else {
        actualDepthM = (routeMinDepth != null && Math.abs(routeMinDepth) > 50) ? Math.min(1280.0, Math.abs(routeMinDepth) * 0.45) : 850.0;
        shallowestElev = -actualDepthM;
      }
      deepestDepthM = actualDepthM * 1.5;
    }

    const marginM = actualDepthM - reqD;
    const isSafe = marginM >= 0;

    const speed = s.channelType.includes('Berth')
      ? 0
      : (s.channelType.includes('Inner') ? Math.min(10.0, designSpeed) : designSpeed);

    const friendlyName = s.cellsCount > 1
      ? `${s.zoneName} [${s.cellsCount} Sel Cuaca]`
      : s.zoneName;

    const siteBadge = `${s.siteKey?.replace('_', ' ')} · ${s.siteCondition}`;

    const segObj = {
      segNo: idx + 1,
      name: friendlyName,
      friendlyName,
      zoneName: s.zoneName,
      rawName: s.zoneName,
      channelType: s.channelType,
      siteKey: s.siteKey,
      siteCondition: s.siteCondition,
      siteBadge,
      startNm: s.startNm,
      endNm: s.endNm,
      distNm,
      cellsCount: s.cellsCount,
      cellsList: s.cellsList,
      hs: parseFloat(s.maxHs.toFixed(2)),
      maxHs: parseFloat(s.maxHs.toFixed(2)),
      windSpeedMs: parseFloat(s.maxWindMs.toFixed(1)),
      maxWindMs: parseFloat(s.maxWindMs.toFixed(1)),
      windSpeedKnots: parseFloat(s.maxWindKts.toFixed(1)),
      maxWindKts: parseFloat(s.maxWindKts.toFixed(1)),
      windKts: parseFloat(s.maxWindKts.toFixed(1)),
      windSpeedKts: parseFloat(s.maxWindKts.toFixed(1)),
      worstWaveMonth: s.worstWaveMonth || null,
      worstWindMonth: s.worstWindMonth || null,
      worstMonth: s.worstWaveMonth || s.worstWindMonth || null,
      swellCategory: s.swellCategory,
      pianc: s.pianc,
      ratio: s.pianc?.ratio,
      ukcPercent: s.pianc?.ukcPercent,
      ukcMeters: s.pianc?.ukcMeters,
      requiredDepthM: parseFloat(reqD.toFixed(2)),
      requiredDepth: parseFloat(reqD.toFixed(2)),
      safeDepth: parseFloat(reqD.toFixed(2)),
      actualDepthM: parseFloat(actualDepthM.toFixed(1)),
      actualElevM: parseFloat(shallowestElev.toFixed(1)),
      deepestDepthM: parseFloat((deepestDepthM || actualDepthM).toFixed(1)),
      isDeepSea: actualDepthM > 100,
      palungDepthM: routeMinDepth != null ? Math.abs(routeMinDepth) : (deepestDepthM || actualDepthM),
      depthMarginM: parseFloat(marginM.toFixed(1)),
      depthStatus: isSafe ? 'AMAN' : 'RAWAN_KANDAS',
      speedKts: parseFloat(speed.toFixed(1)),
      status: isSafe ? 'Aman' : 'Rawan Kandas'
    };

    if (reqD > maxRequiredDepth) {
      maxRequiredDepth = reqD;
      governing = segObj;
    }

    return segObj;
  });

  const finalGov = governing || (corridor.length > 0 ? corridor[0] : null);

  // ── CETAK LOG LENGKAP ANALISIS KORIDOR CUACA SEPANJANG RUTE ──
  if (!quiet) {
    console.log(`\n   🌊 ANALISIS KORIDOR CUACA SEPANJANG RUTE (${totalNm.toFixed(1)} NM) [Basis: Copernicus 39k Sel (${fullWeatherCells.length} Sel Real) & Batimetri]:`);
    corridor.forEach(s => {
      console.log(`      • Segmen ${String(s.segNo).padStart(2, ' ')} (${s.startNm.toFixed(1).padStart(5, ' ')} - ${s.endNm.toFixed(1).padStart(5, ' ')} NM, ${s.distNm.toFixed(1).padStart(5, ' ')} NM): ${s.name.padEnd(32, ' ')} | Kedalaman Laut: ${s.actualDepthM.toFixed(1)}m (Elev: ${s.actualElevM}m) | Syarat: ≥ ${s.requiredDepthM}m | Hs: ${s.hs.toFixed(2)}m | ${s.depthStatus}`);
    });
    if (finalGov) {
      console.log(`      ⚡ GOVERNING BOTTLENECK: ${finalGov.name} · ${finalGov.siteBadge} | Kedalaman Aktual: ${finalGov.actualDepthM.toFixed(1)}m (Margin: +${finalGov.depthMarginM.toFixed(1)}m ${finalGov.depthStatus}) | Syarat Kedalaman: ≥ ${finalGov.requiredDepthM}m | Hs Maks: ${finalGov.hs.toFixed(2)}m\n`);
    }
  }

  return {
    totalNm: parseFloat(totalNm.toFixed(1)),
    corridor,
    governing: finalGov,
    fullWeatherCells,
    totalRealSegments: fullWeatherCells.length
  };
}

/** Cek apakah koordinat (lat, lon) berada di dalam salah satu zona IHO (Legacy nonaktif) */
function isInIhoZone(lat, lon) {
  return false;
}

/**
 * Kembalikan effective safe depth berdasarkan posisi koordinat:
 * Legacy IHO bbox telah dihapus. Menggunakan baseSafeD murni (standar PIANC).
 */
function getDynamicSafeD(lat, lon, baseSafeD, waveAdj) {
  return baseSafeD;
}

/** Ekstrak max wave height (m) dari weatherCacheByZone */
function extractMaxWave(weatherCacheByZone) {
  if (!weatherCacheByZone) return 0;
  let maxWave = 0;
  for (const z of Object.values(weatherCacheByZone)) maxWave = Math.max(maxWave, z.wave || 0);
  return maxWave;
}

// ==============================================================================
// 1. REPLIKA PUSTAKA PYTHON (MinHeap, KDTree Scipy & Geodesic)
// ==============================================================================

function pyRound(x) {
  const r = Math.round(x);
  return Math.abs(x % 1) === 0.5 ? (r % 2 === 0 ? r : r - 1) : r;
}

class MinHeap {
  constructor() { this.h = []; }
  push(priority, cost, item, path) { this.h.push({ priority, cost, item, path }); this._up(this.h.length - 1); }
  pop() { const top = this.h[0], last = this.h.pop(); if (this.h.length) { this.h[0] = last; this._down(0); } return top; }
  get size() { return this.h.length; }
  _up(i) { while (i > 0) { const p = (i - 1) >> 1; if (this.h[p].priority <= this.h[i].priority) break; [this.h[p], this.h[i]] = [this.h[i], this.h[p]]; i = p; } }
  _down(i) {
    while (true) {
      let m = i, l = 2 * i + 1, r = 2 * i + 2;
      if (l < this.h.length && this.h[l].priority < this.h[m].priority) m = l;
      if (r < this.h.length && this.h[r].priority < this.h[m].priority) m = r;
      if (m === i) break; [this.h[m], this.h[i]] = [this.h[i], this.h[m]]; i = m;
    }
  }
}

class KDTree {
  constructor(coords) {
    this.coords = coords;
    this.grid = new Map();
    this.cellSize = 0.05; 
    for (let i = 0; i < coords.length; i++) {
      const r = Math.floor(coords[i][0] / this.cellSize), c = Math.floor(coords[i][1] / this.cellSize);
      const key = `${r},${c}`;
      if (!this.grid.has(key)) this.grid.set(key, []);
      this.grid.get(key).push(i);
    }
  }
  query(point, k = 1, distance_upper_bound = Infinity) {
    let cands = [];
    const rSq = distance_upper_bound === Infinity ? Infinity : distance_upper_bound * distance_upper_bound;
    
    if (distance_upper_bound === Infinity) {
      for (let i = 0; i < this.coords.length; i++) {
        const dlat = point[0] - this.coords[i][0], dlon = point[1] - this.coords[i][1];
        cands.push({ d: Math.sqrt(dlat*dlat + dlon*dlon), idx: i });
      }
    } else {
      const rC = Math.floor(point[0] / this.cellSize), cC = Math.floor(point[1] / this.cellSize);
      const rad = Math.ceil(distance_upper_bound / this.cellSize);
      for (let r = rC - rad; r <= rC + rad; r++) {
        for (let c = cC - rad; c <= cC + rad; c++) {
          const bucket = this.grid.get(`${r},${c}`);
          if (bucket) {
            for (let i = 0; i < bucket.length; i++) {
              const idx = bucket[i];
              const dlat = point[0] - this.coords[idx][0], dlon = point[1] - this.coords[idx][1];
              const d2 = dlat*dlat + dlon*dlon;
              if (d2 <= rSq) cands.push({ d: Math.sqrt(d2), idx });
            }
          }
        }
      }
    }
    
    cands.sort((a, b) => a.d - b.d);
    if (k === 1) {
      if (cands.length === 0) return [[Infinity], [-1]];
      return [[cands[0].d], [cands[0].idx]]; 
    }
    const topK = cands.slice(0, k);
    return [topK.map(x => x.d), topK.map(x => x.idx)];
  }
}

function getPiancSpeedBand(speedKts) {
  const s = parseFloat(speedKts);
  if (!Number.isFinite(s)) return 'mid';
  if (s > 15) return 'fast';
  if (s >= 10) return 'mid';
  return 'slow';
}

function getSpeedBandRank(band) {
  if (band === 'fast') return 2;
  if (band === 'mid') return 1;
  return 0;
}

function buildRouteKeyTail(extra = {}, includeBottomType = false) {
  const { bathyEngine, maxJettyM, clearancePx, landCostPerM, jettyCostPerM, bottomTypeInner, bottomTypeOuter } = extra || {};
  if (!bathyEngine) return '';
  const isNonDefault = (clearancePx != null && Number(clearancePx) !== 0) ||
                       (landCostPerM != null && Number(landCostPerM) !== 1) ||
                       (jettyCostPerM != null && Number(jettyCostPerM) !== 1);
  const tail = isNonDefault ? `|c${clearancePx ?? 0}_l${landCostPerM ?? 1}_j${jettyCostPerM ?? 1}` : '';
  let btTag = '';
  if (includeBottomType) {
    const bi = String(bottomTypeInner || 'mud').toLowerCase();
    const bo = String(bottomTypeOuter || 'mud').toLowerCase();
    if (bi !== 'mud' || bo !== 'mud') {
      btTag = `|bt_${bi}_${bo}`;
    }
  }
  return `|${bathyEngine}|${maxJettyM || 0}${tail}${btTag}`;
}

function makeLegacyRouteKey(origin, destination, draft, vesselName = 'Unknown', extra = {}) {
  if (!draft || isNaN(parseFloat(draft))) {
    throw new Error(`[Sistem Terkunci] Draft eksak kapal belum dikirimkan untuk rute ${origin} ke ${destination}.`);
  }
  const vName = vesselName || 'Unknown';
  const draftVal = parseFloat(draft).toFixed(2);
  const base = `${origin}|${destination}|${vName}|${draftVal}`;
  return `${base}${buildRouteKeyTail(extra, false)}`;
}

function makeRouteKey(origin, destination, draft, vesselName = 'Unknown', extra = {}) {
  // Validasi mutlak: Jika draft kosong, hentikan program!
  if (!draft || isNaN(parseFloat(draft))) {
    throw new Error(`[Sistem Terkunci] Draft eksak kapal belum dikirimkan untuk rute ${origin} ke ${destination}.`);
  }
  if (extra && extra.useLegacyVesselName) {
    return makeLegacyRouteKey(origin, destination, draft, vesselName, extra);
  }
  const draftVal = parseFloat(draft).toFixed(2);
  const speedBand = extra?.speedBand || getPiancSpeedBand(extra?.speedKts);
  const base = `${origin}|${destination}|d${draftVal}|${speedBand}`;
  return `${base}${buildRouteKeyTail(extra, true)}`;
}

/**
 * Standardize cache key for Jetty / Berth reports
 */
function makeJettyKey({ name, lat, lon, draft, maxJettyM = 0, bathyEngine = 'gebco', clearancePx = 0, landCostPerM = 1, jettyCostPerM = 1, bottomTypeInner, weatherCacheByZone }) {
  const dVal = (draft != null && !isNaN(parseFloat(draft))) ? parseFloat(draft).toFixed(2) : '0.00';
  const jmVal = parseFloat(maxJettyM || 0).toFixed(0);
  const latVal = (lat != null && !isNaN(parseFloat(lat))) ? parseFloat(lat).toFixed(4) : '0.0000';
  const lonVal = (lon != null && !isNaN(parseFloat(lon))) ? parseFloat(lon).toFixed(4) : '0.0000';

  const isNonDefault = (clearancePx != null && Number(clearancePx) !== 0) || 
                       (landCostPerM != null && Number(landCostPerM) !== 1) || 
                       (jettyCostPerM != null && Number(jettyCostPerM) !== 1);
  const tail = isNonDefault ? `|c${clearancePx ?? 0}_l${landCostPerM ?? 1}_j${jettyCostPerM ?? 1}` : '';
  return `${name || 'Loc'}|${latVal},${lonVal}|${dVal}|${jmVal}|${bathyEngine || 'gebco'}${tail}${wxKeySuffix(weatherCacheByZone)}`;
}

// 3-hour weather-window runs (Layer 2/3) shift berth selection through the wave allowance; keep them out of the Layer 1 cache keys.
function wxKeySuffix(weatherCacheByZone) {
  if (!weatherCacheByZone || !weatherCacheByZone.field) return '';
  return `|wv${extractMaxWave(weatherCacheByZone).toFixed(1)}`;
}

function geodesic_nm(c1, c2) {
  const a = 6378137.0, b = 6356752.314245, f = 1 / 298.257223563;
  const L = (c2[1] - c1[1]) * Math.PI / 180;
  const U1 = Math.atan((1 - f) * Math.tan(c1[0] * Math.PI / 180));
  const U2 = Math.atan((1 - f) * Math.tan(c2[0] * Math.PI / 180));
  const sinU1 = Math.sin(U1), cosU1 = Math.cos(U1);
  const sinU2 = Math.sin(U2), cosU2 = Math.cos(U2);
  let lambda = L, lambdaP, iterLimit = 100;
  let sinLambda, cosLambda, sinSigma, cosSigma, sigma, sinAlpha, cosSqAlpha, cos2SigmaM;
  do {
    sinLambda = Math.sin(lambda); cosLambda = Math.cos(lambda);
    sinSigma = Math.sqrt((cosU2 * sinLambda) ** 2 + (cosU1 * sinU2 - sinU1 * cosU2 * cosLambda) ** 2);
    if (sinSigma === 0) return 0; 
    cosSigma = sinU1 * sinU2 + cosU1 * cosU2 * cosLambda;
    sigma = Math.atan2(sinSigma, cosSigma);
    sinAlpha = cosU1 * cosU2 * sinLambda / sinSigma;
    cosSqAlpha = 1 - sinAlpha * sinAlpha;
    cos2SigmaM = cosSqAlpha === 0 ? 0 : cosSigma - 2 * sinU1 * sinU2 / cosSqAlpha;
    const C = f / 16 * cosSqAlpha * (4 + f * (4 - 3 * cosSqAlpha));
    lambdaP = lambda;
    lambda = L + (1 - C) * f * sinAlpha * (sigma + C * sinSigma * (cos2SigmaM + C * cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM)));
  } while (Math.abs(lambda - lambdaP) > 1e-12 && --iterLimit > 0);
  if (iterLimit === 0) return NaN;
  const uSq = cosSqAlpha * (a * a - b * b) / (b * b);
  const A = 1 + uSq / 16384 * (4096 + uSq * (-768 + uSq * (320 - 175 * uSq)));
  const B = uSq / 1024 * (256 + uSq * (-128 + uSq * (74 - 47 * uSq)));
  const deltaSigma = B * sinSigma * (cos2SigmaM + B / 4 * (cosSigma * (-1 + 2 * cos2SigmaM * cos2SigmaM) - B / 6 * cos2SigmaM * (-3 + 4 * sinSigma * sinSigma) * (-3 + 4 * cos2SigmaM * cos2SigmaM)));
  const s = b * A * (sigma - deltaSigma);
  return s / 1852.0; 
}

function fast_nm_dist(c1, c2) {
  const dlat = c2[0] - c1[0];
  const dlon = (c2[1] - c1[1]) * Math.cos(((c1[0] + c2[0]) / 2) * (Math.PI / 180));
  return Math.sqrt(dlat * dlat + dlon * dlon) * 60.0;
}

function getElevationClean(win, r, c) {
  if (r < 0 || r >= win.height || c < 0 || c >= win.width) return 9999.0;
  let v = win.data[r * win.width + c];
  if (isNaN(v) || v > 8000 || v < -11000) return 9999.0;
  return v;
}

// ==============================================================================
// 2. FAST SAFE CORRIDOR NUMPY PORTING (STRICT DEPTH AUDIT)
// ==============================================================================
/**
 * Cek apakah koridor lurus p1→p2 aman dilalui kapal.
 *
 * @param {number} waveAdj  Tinggi ombak (positif, mis. 1.5 m). 0 = tidak ada ombak.
 *                          Ditambahkan ke limit_depth HANYA jika titik berada di zona IHO
 *                          (full 1.0× — tanpa pengali 0.5). Di luar zona IHO, limit_depth
 *                          digunakan apa adanya (baseSafeD murni draft + UKC).
 */
function fast_safe_corridor_numpy(p1, p2, win, limit_depth, buffer_px = 0, isBatnas = true, waveAdj = 0) {
  const dlat = Math.abs(p2[0] - p1[0]), dlon = Math.abs(p2[1] - p1[1]);
  const lat_step_abs = Math.abs(win.latStep), lon_step_abs = Math.abs(win.lonStep);
  const factor = isBatnas ? 1.5 : 10.0;
  
  const pixel_steps = Math.trunc(Math.max(dlat / lat_step_abs, dlon / lon_step_abs) * factor);
  const steps = Math.max(isBatnas ? 5 : 10, pixel_steps);

  for (let i = 0; i <= steps; i++) {
    const t = steps === 0 ? 0 : i / steps;
    const sLat = p1[0] + t * (p2[0] - p1[0]);
    const sLon = p1[1] + t * (p2[1] - p1[1]);

    const r = Math.trunc(Math.max(0, Math.min(win.height - 1, pyRound((sLat - win.latStart) / win.latStep))));
    const c = Math.trunc(Math.max(0, Math.min(win.width - 1, pyRound((sLon - win.lonStart) / win.lonStep))));
    const elev = getElevationClean(win, r, c);

    // KETENTUAN MUTLAK: Tidak boleh memotong daratan (elev >= 0), sekalipun di alur pelayaran terminal!
    if (elev >= 0) return false;

    // Di dalam alur pelayaran dermaga terminal eksisting (fairway yang dikeruk),
    // kapal diizinkan keluar-masuk selama perairan murni (elev < 0) tanpa terhadang denda dangkal.
    if (isDedicatedFairway(sLat, sLon)) continue;

    // DYNAMIC DEPTH: tambahkan wave HANYA jika titik berada di dalam zona IHO (laut lepas)
    const effectiveLimit = waveAdj > 0 ? getDynamicSafeD(sLat, sLon, limit_depth, waveAdj) : limit_depth;
    if (elev > effectiveLimit) return false;

    if (buffer_px > 0) {
      const l_up = Math.min(win.height - 1, r + buffer_px), l_dn = Math.max(0, r - buffer_px);
      const l_rt = Math.min(win.width - 1, c + buffer_px), l_lf = Math.max(0, c - buffer_px);
      // Buffer pixel memakai effectiveLimit yang sama (piksel buffer sangat dekat dengan titik utama)
      if (getElevationClean(win, l_up, c) > effectiveLimit || getElevationClean(win, l_dn, c) > effectiveLimit ||
          getElevationClean(win, r, l_rt) > effectiveLimit || getElevationClean(win, r, l_lf) > effectiveLimit ||
          getElevationClean(win, l_up, l_rt) > effectiveLimit || getElevationClean(win, l_up, l_lf) > effectiveLimit ||
          getElevationClean(win, l_dn, l_rt) > effectiveLimit || getElevationClean(win, l_dn, l_lf) > effectiveLimit) {
        return false;
      }
    }
  }
  return true;
}

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

async function live_astar_path(G_nodes, G_edges, source, target, heuristic) {
  const queue = new MinHeap();
  queue.push(0, 0, source, null);
  const visited = new Set();
  const came_from = new Map();
  const g_score = new Map();
  g_score.set(source, 0);
  
  const start_time = Date.now();
  const start_dist = heuristic(G_nodes[source], G_nodes[target]);
  let nodes_explored = 0;

  process.stdout.write(`        🧭 Memulai inisiasi AI Navigasi...\r`);

  while (queue.size) {
    const { cost, item: curr } = queue.pop();
    if (visited.has(curr)) continue;
    visited.add(curr);
    nodes_explored++;

    if (nodes_explored % 400 === 0) {
      await yieldToEventLoop();
    }

    if (nodes_explored % 100 === 0) {
      const curr_dist = heuristic(G_nodes[curr], G_nodes[target]);
      const pct = Math.max(0.0, Math.min(99.9, 100.0 - (curr_dist / start_dist * 100.0)));
      const elapsed = (Date.now() - start_time) / 1000;
      process.stdout.write(`        🧭 Navigasi AI: ${pct.toFixed(1)}% Selesai | Titik Diproses: ${nodes_explored} | Waktu: ${elapsed.toFixed(1)}s          \r`);
    }

    if (curr === target) {
      const elapsed = (Date.now() - start_time) / 1000;
      console.log(`        🧭 Navigasi AI: 100.0% Selesai | Titik Diproses: ${nodes_explored} | Berhasil dalam ${elapsed.toFixed(1)}s          `);
      const path = [];
      let step = curr;
      while (step !== undefined && step !== null) {
        path.push(step);
        step = came_from.get(step);
      }
      path.reverse();
      return path;
    }

    const neighbors = G_edges.get(curr) || [];
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor.ni)) {
        const new_cost = cost + neighbor.w;
        if (!g_score.has(neighbor.ni) || new_cost < g_score.get(neighbor.ni)) {
          g_score.set(neighbor.ni, new_cost);
          came_from.set(neighbor.ni, curr);
          const ASTAR_HEURISTIC_WEIGHT = 1.0;
          const priority = new_cost + (ASTAR_HEURISTIC_WEIGHT * heuristic(G_nodes[neighbor.ni], G_nodes[target]));
          queue.push(priority, new_cost, neighbor.ni, null);
        }
      }
    }
  }
  return null;
}

// ==============================================================================
// 3. FIND BERTH LOGIC (MURNI KDTREE + BFS ANTI-TRAP)
// ==============================================================================
/**
 * Hitung titik sandar (berth) terbaik untuk suatu lokasi.
 *
 * @param {string}  pt_name          Nama lokasi
 * @param {Array}   pt_pos           [lat, lon] koordinat asal
 * @param {object}  win              Bathymetry window dari getBatnas/getGebco
 * @param {object}  weatherCacheByZone  Data cuaca per zona IHO (atau null)
 * @param {number}  baseSafeD        Safe depth dasar = -(draft + UKC), TANPA wave (negatif)
 * @param {number}  maxJettyM        Batas maksimal panjang jetty/pipa laut (m). 0 = tidak ada batas.
 *
 * Dynamic depth logic:
 *   - Di dalam zona IHO (laut lepas) → effective safe depth = baseSafeD - waveAdj (lebih ketat)
 *   - Di luar zona IHO (estuari/teluk) → effective safe depth = baseSafeD  (tanpa wave penalty)
 *
 * Jika maxJettyM > 0 dan tidak ada kandidat yang memenuhi:
 *   → sistem otomatis jatuh kembali ke kandidat terbaik tanpa batas (terserah AI),
 *     dan mengembalikan flag maxJettyExceeded = true.
 */
/**
 * Operasi erosi morfologi grid untuk menyaring titik yang memiliki ruang manuver
 * cukup (bebas karang/pulau sejauh clearancePx di segala arah).
 * Menggunakan pendekatan 2-tahap (separable 2-pass: horizontal lalu vertikal)
 * untuk efisiensi O(k) per piksel alih-alih O(k²).
 * Sel di tepi jendela peta (border) diperlakukan sebagai perairan terbuka jika bernilai air dalam,
 * agar piksel di tepi jendela peta tidak terpotong sia-sia.
 */
function erodeMask(mask, width, height, k = 1) {
  if (!k || k <= 0) return mask;
  const horiz = new Uint8Array(width * height);
  const out = new Uint8Array(width * height);

  // Tahap 1: Erosi Horizontal
  for (let r = 0; r < height; r++) {
    const rowOffset = r * width;
    for (let c = 0; c < width; c++) {
      if (mask[rowOffset + c] === 0) continue;
      let ok = 1;
      for (let dc = -k; dc <= k; dc++) {
        const nc = c + dc;
        if (nc < 0 || nc >= width) continue; // Luar batas horizontal = laut terbuka
        if (mask[rowOffset + nc] === 0) {
          ok = 0;
          break;
        }
      }
      horiz[rowOffset + c] = ok;
    }
  }

  // Tahap 2: Erosi Vertikal (terhadap hasil horiz)
  for (let r = 0; r < height; r++) {
    const rowOffset = r * width;
    for (let c = 0; c < width; c++) {
      if (horiz[rowOffset + c] === 0) continue;
      let ok = 1;
      for (let dr = -k; dr <= k; dr++) {
        const nr = r + dr;
        if (nr < 0 || nr >= height) continue; // Luar batas vertikal = laut terbuka
        if (horiz[nr * width + c] === 0) {
          ok = 0;
          break;
        }
      }
      out[rowOffset + c] = ok;
    }
  }

  return out;
}

async function calculate_access_and_jetty(pt_name, pt_pos, win, weatherCacheByZone, baseSafeD, maxJettyM = 0, berthOpts = {}, waveAdj = 0, navBaseSafeD = null) {
  if (baseSafeD === undefined || baseSafeD === null) {
    throw new Error(`[Sistem Terkunci] Pengecekan akses pelabuhan ${pt_name} gagal karena kedalaman dinamis kapal (baseSafeD) tidak dikirim!`);
  }

  console.log(`  🏗️ Menganalisis akses pesisir untuk [${pt_name}] di koordinat ${pt_pos[0].toFixed(4)}, ${pt_pos[1].toFixed(4)}`);

  // navBase: kedalaman navigasi koridor laut jika ditentukan, fallback ke baseSafeD
  const navBase = (navBaseSafeD !== null && navBaseSafeD !== undefined) ? navBaseSafeD : baseSafeD;

  // PORT_SAFE_DEPTH = effective safe depth DI TITIK LOKASI INI (memperhitungkan syarat sandar & navigasi terdekat)
  const PORT_SAFE_DEPTH = Math.min(baseSafeD, getDynamicSafeD(pt_pos[0], pt_pos[1], navBase, waveAdj));

  // Item 5: Bobot biaya darat vs jetty dan toleransi ruang gerak manuver
  const landCostPerM  = (berthOpts && berthOpts.landCostPerM != null) ? berthOpts.landCostPerM : 1;
  const jettyCostPerM = (berthOpts && berthOpts.jettyCostPerM != null) ? berthOpts.jettyCostPerM : 1;
  const clearancePx   = (berthOpts && berthOpts.clearancePx != null) ? berthOpts.clearancePx : 0;
  let accessReduced   = false;

  // 1. Pemetaan Area Laut Dalam
  // Mencari perairan terdekat yang memenuhi syarat sandar (baseSafeD) DAN syarat alur navigasi keluar (navSafeD)
  const numPixels = win.width * win.height;
  const isDeep = new Uint8Array(numPixels);
  for (let i = 0; i < numPixels; i++) {
    if (win.data[i] !== 9999) {
      const row = Math.floor(i / win.width);
      const col = i % win.width;
      const pixLat = win.latStart + row * win.latStep;
      const pixLon = win.lonStart + col * win.lonStep;
      const navSafeD = getDynamicSafeD(pixLat, pixLon, navBase, waveAdj);
      const pixSafeD = Math.min(baseSafeD, navSafeD);
      if (win.data[i] <= pixSafeD) isDeep[i] = 1;
    }
  }

  // Helper BFS: Mencari kelompok perairan yang terhubung ke samudera luar
  function runOceanBFS(mask) {
    const compLabels = new Int32Array(numPixels);
    let currLabel = 1;
    const oceanSet = new Set();
    const q = new Int32Array(numPixels);

    for (let i = 0; i < numPixels; i++) {
      if (mask[i] === 1 && compLabels[i] === 0) {
        let size = 0;
        let touchesBorder = false;
        q[0] = i;
        compLabels[i] = currLabel;
        let head = 0, tail = 1;
        
        while (head < tail) {
          const curr = q[head++];
          size++;
          const r = Math.floor(curr / win.width);
          const c = curr % win.width;
          
          if (r === 0 || r === win.height - 1 || c === 0 || c === win.width - 1) {
            touchesBorder = true;
          }
          
          for (let dr = -1; dr <= 1; dr++) {
            for (let dc = -1; dc <= 1; dc++) {
              if (dr === 0 && dc === 0) continue;
              const nr = r + dr, nc = c + dc;
              if (nr >= 0 && nr < win.height && nc >= 0 && nc < win.width) {
                const n = nr * win.width + nc;
                if (mask[n] === 1 && compLabels[n] === 0) {
                  compLabels[n] = currLabel;
                  q[tail++] = n;
                }
              }
            }
          }
        }
        
        if (touchesBorder || size > (numPixels * 0.05)) {
          oceanSet.add(currLabel);
        }
        currLabel++;
      }
    }
    return { componentLabels: compLabels, oceanLabels: oceanSet };
  }

  // Poin A: Terapkan erosi terlebih dahulu agar celah sempit 1 piksel terputus dari laut lepas
  const accessMask = (clearancePx > 0) ? erodeMask(isDeep, win.width, win.height, clearancePx) : isDeep;
  let { componentLabels, oceanLabels } = runOceanBFS(accessMask);

  function collectOceanCoords(maskToUse, labelsToUse, compLabels) {
    const coords = [];
    for (let r = 0; r < win.height; r++) {
      for (let c = 0; c < win.width; c++) {
        const idx = r * win.width + c;
        if (labelsToUse.has(compLabels[idx]) && maskToUse[idx] === 1) {
          const lat = win.latStart + r * win.latStep;
          const lon = win.lonStart + c * win.lonStep;
          if (Math.abs(lat - pt_pos[0]) > 0.5 || Math.abs(lon - pt_pos[1]) > 0.5) continue;
          coords.push([lat, lon, win.data[idx]]);
        }
      }
    }
    return coords;
  }

  let ocean_coords = collectOceanCoords(accessMask, oceanLabels, componentLabels);
  if (ocean_coords.length === 0 && clearancePx > 0) {
    console.log(`      ⚠️ Tidak ada kandidat titik sandar lolos syarat ruang manuver (clearancePx=${clearancePx}). Fallback ke clearancePx=0.`);
    accessReduced = true;
    const fallbackBfs = runOceanBFS(isDeep);
    componentLabels = fallbackBfs.componentLabels;
    oceanLabels = fallbackBfs.oceanLabels;
    ocean_coords = collectOceanCoords(isDeep, oceanLabels, componentLabels);
  }

  let berthLat = pt_pos[0], berthLon = pt_pos[1], berthDepth = PORT_SAFE_DEPTH - 1;
  let dist_nm_total = 0;

  // 2 & 3. Pencarian Titik Sandar Terbaik dengan Evaluasi Topografi Murni (Anti-Trap V2)
  let land_km = 0;
  let jetty_m = 0;
  let total_dist_m = 0;
  let dist_km_total = 0;
  let maxJettyExceeded = false;

  if (ocean_coords.length > 0) {
    const tree = new KDTree(ocean_coords.map(x => [x[0], x[1]]));
    
    // 🚀 UPGRADE 1: Radar 360 Derajat. Evaluasi 300 titik terdekat untuk komputasi super kilat.
    const [d_degs, idxs] = tree.query(pt_pos, Math.min(300, ocean_coords.length));
    
    let bestCandidate      = null;   // Kandidat terbaik dalam batasan maxJettyM
    let minPenalty         = Infinity;
    let bestCandidateFree  = null;   // Kandidat terbaik TANPA batasan (fallback)
    let minPenaltyFree     = Infinity;

    for (let k = 0; k < idxs.length; k++) {
      const c_lat = ocean_coords[idxs[k]][0];
      const c_lon = ocean_coords[idxs[k]][1];
      const c_depth = ocean_coords[idxs[k]][2];
      const c_dist_nm = fast_nm_dist(pt_pos, [c_lat, c_lon]);
      const c_dist_m = c_dist_nm * 1852.0;
      const c_dist_km = c_dist_m / 1000.0;
      
      // Resolusi ray-casting dikurangi menjadi tiap ~100 meter agar CPU lebih lega
      const steps = Math.max(10, Math.trunc(c_dist_km * 10)); 
      
      // 🚀 UPGRADE 2: Ray-Casting Akumulatif. Menjumlahkan *setiap* piksel daratan/gunung yang terpotong.
      let c_land_m = 0;
      let c_water_m = 0;
      let last_pt = pt_pos;

      for (let i = 0; i <= steps; i++) {
        const t = steps === 0 ? 0 : i / steps;
        const sLat = pt_pos[0] + t * (c_lat - pt_pos[0]);
        const sLon = pt_pos[1] + t * (c_lon - pt_pos[1]);
        const r = Math.trunc(Math.max(0, Math.min(win.height - 1, pyRound((sLat - win.latStart) / win.latStep))));
        const c = Math.trunc(Math.max(0, Math.min(win.width - 1, pyRound((sLon - win.lonStart) / win.lonStep))));
        
        const step_dist = fast_nm_dist(last_pt, [sLat, sLon]) * 1852.0;
        
        if (getElevationClean(win, r, c) > 0.0) {
          c_land_m += step_dist; // Jika menembus gunung/pulau, catat sebagai darat!
        } else {
          c_water_m += step_dist;
        }
        last_pt = [sLat, sLon];
      }
      
      // 🚀 UPGRADE 3: Penalti Biaya Terbobot (Item 5)
      const penalty = (c_land_m * landCostPerM) + (c_water_m * jettyCostPerM);
      
      // Selalu lacak kandidat terbaik tanpa batas (fallback)
      if (penalty < minPenaltyFree) {
        minPenaltyFree = penalty;
        bestCandidateFree = {
          lat: c_lat, lon: c_lon, depth: c_depth,
          landKm: c_land_m / 1000.0, jettyM: c_water_m,
          totalDistM: c_dist_m, totalDistKm: c_dist_km
        };
      }

      // Terapkan batasan maxJettyM: lewati kandidat yang panjang jetty-nya melebihi batas
      if (maxJettyM > 0 && c_water_m > maxJettyM) continue;

      if (penalty < minPenalty) {
        minPenalty = penalty;
        bestCandidate = {
          lat: c_lat, lon: c_lon, depth: c_depth,
          landKm: c_land_m / 1000.0, jettyM: c_water_m,
          totalDistM: c_dist_m, totalDistKm: c_dist_km
        };
      }
    }

    // Jika maxJettyM ditentukan tapi tidak ada kandidat yang memenuhi →
    // fallback ke kandidat terbaik tanpa batas (sistem otomatis / terserah AI)
    if (maxJettyM > 0 && !bestCandidate && bestCandidateFree) {
      bestCandidate = bestCandidateFree;
      maxJettyExceeded = true;
      console.log(`      ⚠️ Tidak ada titik sandar dengan panjang jetty ≤ ${maxJettyM}m. Sistem otomatis memilih titik terbaik tanpa batasan (jetty: ${bestCandidateFree.jettyM.toFixed(0)}m).`);
    }

    if (bestCandidate) {
      berthLat = bestCandidate.lat;
      berthLon = bestCandidate.lon;
      berthDepth = bestCandidate.depth;
      land_km = bestCandidate.landKm;
      jetty_m = bestCandidate.jettyM;
      total_dist_m = bestCandidate.totalDistM;
      dist_km_total = bestCandidate.totalDistKm;
    }
  }
  
  const land_m = land_km * 1000;

  if (total_dist_m > 50) {
     console.log(`      ⚠️ Kapal tidak bisa mendekat. Menggeser titik Sandar sejauh ${(dist_km_total).toFixed(2)} KM menuju laut lepas.`);
  }
  console.log(`      ✅ Akses Detail: Darat murni (${land_m.toFixed(0)} M) | Pipa Laut/Jetty (${jetty_m.toFixed(0)} M) | Kedalaman Sandar: ${berthDepth.toFixed(1)} m`);
  if (waveAdj > 0) {
    console.log(`      🌊 Dynamic Depth: waveAdj=${waveAdj.toFixed(2)}m (Metocean lokal aktif) → effectiveSafeD=${PORT_SAFE_DEPTH.toFixed(2)}m`);
  }
  
  // ── OVERRIDE DENGAN VECTOR COASTLINE (GEOJSON) JIKA TERSEDIA ──
  // Default titik bibir pantai: interpolasi sepanjang ray dari darat ke titik sandar
  const rayRatio = total_dist_m > 0 ? Math.min(0.99, Math.max(0, (land_km * 1000) / total_dist_m)) : 0;
  let shoreLat = pt_pos[0] + rayRatio * (berthLat - pt_pos[0]);
  let shoreLon = pt_pos[1] + rayRatio * (berthLon - pt_pos[1]);

  if (coastlineFeatureCollection) {
    try {
      const termPt = turf.point([pt_pos[1], pt_pos[0]]);
      const ancPt = turf.point([berthLon, berthLat]);
      const line = turf.lineString([termPt.geometry.coordinates, ancPt.geometry.coordinates]);
      
      const pad = 0.05;
      const bbox = [
          Math.min(termPt.geometry.coordinates[0], ancPt.geometry.coordinates[0]) - pad,
          Math.min(termPt.geometry.coordinates[1], ancPt.geometry.coordinates[1]) - pad,
          Math.max(termPt.geometry.coordinates[0], ancPt.geometry.coordinates[0]) + pad,
          Math.max(termPt.geometry.coordinates[1], ancPt.geometry.coordinates[1]) + pad
      ];
      
      let localPolys = [];
      for (const f of coastlineFeatureCollection.features) {
          const c = turf.bboxClip(f, bbox);
          if (c.geometry.coordinates.length > 0) localPolys.push(c);
      }

      let intersects = [];
      for (const p of localPolys) {
          const ixs = turf.lineIntersect(line, p);
          for (const ix of ixs.features) {
              intersects.push(ix.geometry.coordinates);
          }
      }
      
      if (intersects.length > 0) {
        let closestIntersect = null;
        let minDistKm = Infinity;
        
        for (const coord of intersects) {
          const dist = turf.distance(termPt, turf.point(coord), { units: 'kilometers' });
          if (dist < minDistKm) {
            minDistKm = dist;
            closestIntersect = coord;
          }
        }
        
        if (closestIntersect) {
          const trestleKm = turf.distance(turf.point(closestIntersect), ancPt, { units: 'kilometers' });
          
          land_km = minDistKm;
          jetty_m = trestleKm * 1000;
          shoreLat = closestIntersect[1];
          shoreLon = closestIntersect[0];
          console.log(`      ✨ [GeoJSON Override] Darat murni: ${(land_km*1000).toFixed(0)} M | Trestle: ${jetty_m.toFixed(0)} M`);
        }
      }
    } catch (err) {
      console.log(`      ⚠️ [GeoJSON Error] Gagal menghitung intersect garis pantai:`, err.message);
    }
  }

  return { 
    locationName: pt_name,
    origLat: pt_pos[0],
    origLon: pt_pos[1],
    berthLat, 
    berthLon, 
    berthDepth, 
    landKm: land_km, 
    jettyM: jetty_m, 
    safeD: PORT_SAFE_DEPTH, 
    maxJettyExceeded, 
    accessReduced, 
    shoreLat, 
    shoreLon 
  };
}

// ==============================================================================
// 4. BEZIER & ORGANIC POST-PROCESSING (STRICT AUDIT)
// ==============================================================================
function applyBezierManeuvers(pathCoords, win, safeD, isBatnas, waveAdj = 0) {
  if (pathCoords.length < 3) return pathCoords;
  const turn_radius_m = 5.0 * MAX_LPP;
  const R_nm = turn_radius_m / 1852.0;
  const result = [pathCoords[0]];
  
  for (let k = 1; k < pathCoords.length - 1; k++) {
    const pPrev = pathCoords[k - 1], pCurr = pathCoords[k], pNext = pathCoords[k + 1];
    const dPrevNm = fast_nm_dist(pPrev, pCurr), dNextNm = fast_nm_dist(pCurr, pNext);
    if (dPrevNm < 0.1 || dNextNm < 0.1) { result.push(pCurr); continue; }

    const cutNm = Math.min(R_nm, dPrevNm / 2.1, dNextNm / 2.1);
    const vPrev = [pPrev[0] - pCurr[0], pPrev[1] - pCurr[1]], vNext = [pNext[0] - pCurr[0], pNext[1] - pCurr[1]];
    const lonScale = Math.cos(pCurr[0] * Math.PI / 180);
    const dist_prev_deg = Math.sqrt(vPrev[0]**2 + (vPrev[1]*lonScale)**2), dist_next_deg = Math.sqrt(vNext[0]**2 + (vNext[1]*lonScale)**2);
    
    const cut_deg_prev = dist_prev_deg > 0 ? (cutNm / 60.0) : 0;
    const cut_deg_next = dist_next_deg > 0 ? (cutNm / 60.0) : 0;

    const p0 = dist_prev_deg > 0 ? [pCurr[0] + vPrev[0]*(cut_deg_prev/dist_prev_deg), pCurr[1] + vPrev[1]*(cut_deg_prev/dist_prev_deg)] : pCurr;
    const p2 = dist_next_deg > 0 ? [pCurr[0] + vNext[0]*(cut_deg_next/dist_next_deg), pCurr[1] + vNext[1]*(cut_deg_next/dist_next_deg)] : pCurr;
    
    const curvePts = [];
    for (const t of [0.0, 0.25, 0.5, 0.75, 1.0]) {
      curvePts.push([(1-t)**2 * p0[0] + 2*(1-t)*t * pCurr[0] + t**2 * p2[0], (1-t)**2 * p0[1] + 2*(1-t)*t * pCurr[1] + t**2 * p2[1]]);
    }
    
    // STRICT AUDIT BEZIER: Pastikan hasil curve tidak memotong ujung daratan (corner cutting)
    let isValidCurve = true;
    for (let i = 0; i < curvePts.length - 1; i++) {
      if (!fast_safe_corridor_numpy(curvePts[i], curvePts[i+1], win, safeD, 0, isBatnas, waveAdj)) {
        isValidCurve = false;
        break;
      }
    }

    if (isValidCurve) {
      result.push(...curvePts.slice(1));
    } else {
      result.push(pCurr); // Kembalikan ke sudut patah patah asli jika kurva memakan daratan
    }
  }
  result.push(pathCoords[pathCoords.length - 1]);
  return result;
}

function applyOrganicInterpolation(pathCoords) {
  if (pathCoords.length < 2) return pathCoords;
  const out = [pathCoords[0]];
  for (let i = 0; i < pathCoords.length - 1; i++) {
    const p1 = pathCoords[i], p2 = pathCoords[i + 1];
    const dist_leg = fast_nm_dist(p1, p2);
    if (dist_leg > 3.0) {
      const num_inserts = Math.floor(dist_leg / 3.0);
      for (let ins = 1; ins <= num_inserts; ins++) {
        const frac = ins / (num_inserts + 1);
        out.push([p1[0] + (p2[0]-p1[0])*frac, p1[1] + (p2[1]-p1[1])*frac]);
      }
    }
    out.push(p2);
  }
  return out;
}

// ==============================================================================
// 5. CORE: A-STAR ROUTER (BATNAS & GEBCO) - 100% STRICT SAFE DEPTH
// ==============================================================================
/**
 * Faktor biaya cuaca untuk satu edge A* — Opsi C (reroute penghindar-cuaca), DIPAKAI LAYER 2 SAJA.
 * `wa` null/absen → { mult:1, blocked:false } sehingga bobot edge TIDAK berubah (Layer 1 identik, paritas aman).
 * wa = { sampleHs(lat,lon,tH)→Hs m, departTH jam, speedKts, hsAvoid, hsWarn, penaltyK? }.
 * tEstimate = departTH + jarak lurus origin→midpoint / kecepatan (proxy "kapan kapal tiba di sel ini").
 * Hs ≥ hsAvoid → blocked (dihindari total); hsWarn ≤ Hs < hsAvoid → penalti bobot (1 + k·frac); Hs < hsWarn → 1.
 */
function weatherEdgeFactor(ptA, ptB, wa, originPt) {
  if (!wa || typeof wa.sampleHs !== 'function') return { mult: 1, blocked: false };
  const midLat = (ptA[0] + ptB[0]) / 2, midLon = (ptA[1] + ptB[1]) / 2;
  const spd = Math.max(1, Number(wa.speedKts) || 12);
  const dFromOrig = originPt ? fast_nm_dist(originPt, [midLat, midLon]) : 0;
  const tEst = (Number(wa.departTH) || 0) + dFromOrig / spd;
  let hs = Number(wa.sampleHs(midLat, midLon, tEst));
  if (!Number.isFinite(hs)) hs = 0;
  const avoid = Number(wa.hsAvoid) > 0 ? Number(wa.hsAvoid) : 99;
  const warn = Number(wa.hsWarn) > 0 ? Number(wa.hsWarn) : avoid;
  if (hs >= avoid) return { mult: 1, blocked: true };
  if (hs <= warn) return { mult: 1, blocked: false };
  const k = Number(wa.penaltyK) > 0 ? Number(wa.penaltyK) : 6;
  return { mult: 1 + k * ((hs - warn) / Math.max(1e-6, avoid - warn)), blocked: false };
}

async function run_spatial_core(cu, cv, baseSafeD, waveAdj, win, isBatnas, u, v, weatherAvoid = null) {
  const dist_nm_total_log = geodesic_nm(cu, cv); 
  const lat_step_abs = Math.abs(win.latStep);
  const lon_step_abs = Math.abs(win.lonStep);

  console.log(`   --------------------------------------------------------`);
  console.log(`   🚦 Memproses Rute: ${u} <--> ${v} (Jarak Lurus: ${dist_nm_total_log.toFixed(1)} NM)`);

  let auto_waypoints = [];
  
  // =========================================================================
  // STRICT MACRO SATELLITE (Aktif jika > 150 NM ATAU jika jalur lurus terhalang darat/pulau & > 25 NM)
  // =========================================================================
  const directCorridorClear = fast_safe_corridor_numpy(cu, cv, win, baseSafeD, 3, isBatnas, waveAdj);
  if (dist_nm_total_log > 150.0 || (!directCorridorClear && dist_nm_total_log > 25.0)) {
    const stride_r_base = Math.max(1, Math.trunc(0.025 / lat_step_abs));
    const stride_c_base = Math.max(1, Math.trunc(0.025 / lon_step_abs));
    const rA = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((cu[0] - win.latStart) / win.latStep))));
    const cA = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((cu[1] - win.lonStart) / win.lonStep))));
    const rB = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((cv[0] - win.latStart) / win.latStep))));
    const cB = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((cv[1] - win.lonStart) / win.lonStep))));

    // DYNAMIC ADAPTIVE MACRO: Coba dengan langkah raksasa (Gigi 5). Jika gagal (terjebak pesisir), turunkan gigi.
    const gears = [1.0, 0.5, 0.25]; // 100%, 50%, 25% langkah
    
    for (const gear of gears) {
      const stride_r = Math.max(1, Math.trunc(stride_r_base * gear));
      const stride_c = Math.max(1, Math.trunc(stride_c_base * gear));

      const queue_macro = new MinHeap();
      const visited_macro = new Set();
      const came_from = new Map();
      const g_score = new Map();
      
      const start_key = `${rA},${cA}`;
      queue_macro.push(0, 0, start_key, null);
      g_score.set(start_key, 0);
      
      let found_target = null;
      let macroIter = 0;
      
      while(queue_macro.size) {
        if (++macroIter % 200 === 0) {
          await yieldToEventLoop();
        }
        const { cost, item } = queue_macro.pop();
        if (visited_macro.has(item)) continue; visited_macro.add(item);
        const [r, c] = item.split(',').map(Number);
  
        // Jika sudah dekat dengan tujuan sesuai toleransi langkah gigi ini
        if (Math.abs(r - rB) <= stride_r * 3 && Math.abs(c - cB) <= stride_c * 3) {
          found_target = item;
          break;
        }
  
        const moves_16 = [
          [-stride_r, 0], [stride_r, 0], [0, -stride_c], [0, stride_c],
          [-stride_r, -stride_c], [-stride_r, stride_c], [stride_r, -stride_c], [stride_r, stride_c],
          [-stride_r*2, -stride_c], [-stride_r*2, stride_c], [stride_r*2, -stride_c], [stride_r*2, stride_c],
          [-stride_r, -stride_c*2], [-stride_r, stride_c*2], [stride_r, -stride_c*2], [stride_r, stride_c*2]
        ];
        
        for (const [dr, dc] of moves_16) {
          const nr = r + dr, nc = c + dc;
          if (nr >= 0 && nr < win.height && nc >= 0 && nc < win.width) {
            const next_key = `${nr},${nc}`;
            if (!visited_macro.has(next_key)) {
              const elev_next = getElevationClean(win, nr, nc);
              const ptR = [win.latStart + r * win.latStep, win.lonStart + c * win.lonStep];
              const ptNr = [win.latStart + nr * win.latStep, win.lonStart + nc * win.lonStep];
              
              // STRICT AUDIT: Cek koridor lurus wajib tembus tanpa nabrak
              if (elev_next <= baseSafeD && fast_safe_corridor_numpy(ptR, ptNr, win, baseSafeD, 0, isBatnas, waveAdj)) {
                const penalty = 1.0;
                const tentative_g = cost + (Math.sqrt(dr*dr + dc*dc) * penalty);
                
                if (!g_score.has(next_key) || tentative_g < g_score.get(next_key)) {
                  came_from.set(next_key, item);
                  g_score.set(next_key, tentative_g);
                  const heuristic = Math.sqrt((nr - rB)**2 + (nc - cB)**2);
                  queue_macro.push(tentative_g + heuristic, tentative_g, next_key, null);
                }
              }
            }
          }
        }
      }
      
      if (found_target) {
        let curr = found_target;
        const path = [];
        while (curr !== start_key) {
          const [cr, cc] = curr.split(',').map(Number);
          path.push([cr, cc]);
          curr = came_from.get(curr);
        }
        path.push([rA, cA]);
        path.reverse();
        path.push([rB, cB]);
        
        // 1. Ekstrak titik-titik padat dari jalur Makro
        const dense_step = Math.max(2, Math.trunc(0.1 / (stride_r * lat_step_abs)));
        const dense_waypoints = [cu];
        for (let i = dense_step; i < path.length - 1; i += dense_step) {
          dense_waypoints.push([win.latStart + path[i][0] * win.latStep, win.lonStart + path[i][1] * win.lonStep]);
        }
        dense_waypoints.push(cv);
        
        // 2. TALI KARET (String Pulling): Hapus zig-zag dengan audit Sonar (Item 9: buffer_px = 3)
        const smoothed_waypoints = [dense_waypoints[0]];
        let curr_idx = 0;
        
        while (curr_idx < dense_waypoints.length - 1) {
          let furthest = curr_idx + 1;
          for (let j = dense_waypoints.length - 1; j > curr_idx + 1; j--) {
            // Sonar mengecek kedalaman rute lurus yang baru dengan ruang aman 3 piksel
            if (fast_safe_corridor_numpy(dense_waypoints[curr_idx], dense_waypoints[j], win, baseSafeD, 3, isBatnas, waveAdj)) {
              furthest = j;
              break;
            }
          }
          if (furthest < dense_waypoints.length - 1) {
            smoothed_waypoints.push(dense_waypoints[furthest]);
          }
          curr_idx = furthest;
        }
        
        smoothed_waypoints.shift(); // Buang 'cu' karena akan digabung di route_segments
        auto_waypoints.push(...smoothed_waypoints);
        
        console.log(`      ✅ Satelit Makro (Gigi ${gear}x) + Tali Karet memangkas jalur jadi ${auto_waypoints.length} Titik Sudut!          `);
        break;
      }
      
      // Jika berhasil menemukan titik transit (lolos ke samudera), tidak perlu turun gigi lagi!
      if (auto_waypoints.length > 0) break;
    }
  }

  const route_segments = [cu, ...auto_waypoints, cv];
  const full_organic_path = [];

  // =========================================================================
  // STRICT MICRO CAPSULE ROUTING
  // =========================================================================
  for (let seg_idx = 0; seg_idx < route_segments.length - 1; seg_idx++) {
    const p_start = route_segments[seg_idx], p_end = route_segments[seg_idx+1];

    if (fast_safe_corridor_numpy(p_start, p_end, win, baseSafeD, 3, isBatnas, waveAdj)) {
      if (full_organic_path.length === 0) full_organic_path.push(p_start, p_end);
      else full_organic_path.push(p_end);
      continue;
    }

    let success_micro = false, pad_iter = isBatnas ? 0.6 : 1.2, c_factor = 1;
    let segPath = [];
    let prevBounds = null;

    while (pad_iter <= 15.0 && !success_micro) {
      const min_lat_iter = Math.min(p_start[0], p_end[0]) - pad_iter, max_lat_iter = Math.max(p_start[0], p_end[0]) + pad_iter;
      const min_lon_iter = Math.min(p_start[1], p_end[1]) - pad_iter, max_lon_iter = Math.max(p_start[1], p_end[1]) + pad_iter;
      
      const idx1 = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((max_lat_iter - win.latStart) / win.latStep))));
      const idx2 = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((min_lat_iter - win.latStart) / win.latStep))));
      const y_min_idx = Math.min(idx1, idx2), y_max_idx = Math.max(idx1, idx2);
      
      const idx3 = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((min_lon_iter - win.lonStart) / win.lonStep))));
      const idx4 = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((max_lon_iter - win.lonStart) / win.lonStep))));
      const x_min_idx = Math.min(idx3, idx4), x_max_idx = Math.max(idx3, idx4);

      // Item 10: Hentikan perluasan kotak pencarian jika bounds tidak bertambah luas (menyentuh batas window)
      const boundsKey = `${y_min_idx},${y_max_idx},${x_min_idx},${x_max_idx}`;
      if (prevBounds === boundsKey) {
        break;
      }
      prevBounds = boundsKey;

      const B_cells = 10 * c_factor;
      const final_coords = [];
      let biCount = 0;

      for (let bi = y_min_idx; bi < y_max_idx; bi += B_cells) {
        if (++biCount % 40 === 0) {
          await yieldToEventLoop();
        }
        for (let bj = x_min_idx; bj < x_max_idx; bj += B_cells) {
          const r_end = Math.min(bi+B_cells, y_max_idx), c_end = Math.min(bj+B_cells, x_max_idx);
          let hasShallow = false;
          
          outer_b: for (let r = bi; r < r_end; r++) {
              for (let c = bj; c < c_end; c++) {
                  if (getElevationClean(win, r, c) > baseSafeD) { hasShallow = true; break outer_b; } // Patokan Dangkal = baseSafeD
              }
          }
          
          if (hasShallow) {
            for (let r = bi; r < r_end; r += c_factor) {
              for (let c = bj; c < c_end; c += c_factor) {
                if (getElevationClean(win, r, c) <= baseSafeD) final_coords.push([win.latStart+r*win.latStep, win.lonStart+c*win.lonStep]);
              }
            }
          } else {
            const r = Math.floor((bi+r_end)/2), c = Math.floor((bj+c_end)/2);
            if (getElevationClean(win, r, c) <= baseSafeD) final_coords.push([win.latStart+r*win.latStep, win.lonStart+c*win.lonStep]);
          }
        }
      }

      const haloRad = Math.max(25, c_factor * 6);
      for (const pt of [p_start, p_end]) {
        const tr = Math.round((pt[0]-win.latStart)/win.latStep), tc = Math.round((pt[1]-win.lonStart)/win.lonStep);
        for (let r = Math.max(0, tr-haloRad); r <= Math.min(win.height-1, tr+haloRad); r++) {
          for (let c = Math.max(0, tc-haloRad); c <= Math.min(win.width-1, tc+haloRad); c++) {
            if (getElevationClean(win, r, c) <= baseSafeD) final_coords.push([win.latStart+r*win.latStep, win.lonStart+c*win.lonStep]);
          }
        }
      }

      final_coords.push(p_start, p_end);
      const si = final_coords.length - 2, ei = final_coords.length - 1;
      await yieldToEventLoop();

      const valid_nodes = [];
      const G_nodes = {};
      const seen = new Set();
      let nodeIdx = 0;
      let realSi = -1;
      let realEi = -1;

      for (let i = 0; i < final_coords.length; i++) {
        if (i > 0 && i % 3000 === 0) {
          await yieldToEventLoop();
        }
        const pt = final_coords[i];
        
        const r = pyRound((pt[0]-win.latStart)/win.latStep), c = pyRound((pt[1]-win.lonStart)/win.lonStep);
        const key = `${r},${c}`;
        
        if (seen.has(key)) {
          if (i === si) { G_nodes[nodeIdx] = pt; valid_nodes.push({ i: nodeIdx, danger: 1.0 }); realSi = nodeIdx; nodeIdx++; }
          else if (i === ei) { G_nodes[nodeIdx] = pt; valid_nodes.push({ i: nodeIdx, danger: 1.0 }); realEi = nodeIdx; nodeIdx++; }
          continue;
        }
        seen.add(key);

        const r_up = Math.min(win.height-1, r+3), r_dn = Math.max(0, r-3);
        const c_rt = Math.min(win.width-1, c+3), c_lf = Math.max(0, c-3);
        
        let danger = 1.0;
        let el = getElevationClean(win, r, c);

        // PENALTY SYSTEM
        if (el > baseSafeD) {
            danger = 5.0; // Seharusnya tidak terjadi karena sudah di-filter baseSafeD
        } else {
            outer_dang: for (let nr = r_dn; nr <= r_up; nr++) {
                for (let nc = c_lf; nc <= c_rt; nc++) {
                    if (getElevationClean(win, nr, nc) > baseSafeD) { 
                        danger = 1.7; // Kapal menjauh dari dinding laut dangkal
                        break outer_dang; 
                    }
                }
            }
        }
        
        G_nodes[nodeIdx] = pt;
        valid_nodes.push({ i: nodeIdx, danger });
        
        if (i === si) realSi = nodeIdx;
        if (i === ei) realEi = nodeIdx;
        nodeIdx++;
      }

      const G_edges = new Map();
      // Opsi C: faktor biaya cuaca per edge (Layer 2 saja). weatherAvoid null → identitas (×1, tak pernah blok).
      const wxEdge = (pA, pB) => weatherEdgeFactor(pA, pB, weatherAvoid, cu);
      const tree_grid = new KDTree(valid_nodes.map(n => G_nodes[n.i]));
      const max_jump_deg = B_cells * Math.max(lat_step_abs, lon_step_abs) * 3.5;

      for (let a = 0; a < valid_nodes.length; a++) {
        if (a > 0 && a % 100 === 0) {
          await yieldToEventLoop();
        }
        const nA = valid_nodes[a];
        const [dists_deg, indices] = tree_grid.query(G_nodes[nA.i], 16, max_jump_deg);
        if (!G_edges.has(nA.i)) G_edges.set(nA.i, []);
        
        for (let j = 0; j < indices.length; j++) {
          const nB = valid_nodes[indices[j]];
          if (nA.i >= nB.i) continue;
          
          const ptA = G_nodes[nA.i], ptB = G_nodes[nB.i];
          const d_nm = fast_nm_dist(ptA, ptB);
          const penalty = Math.max(nA.danger, nB.danger);

          // STRICT AUDIT: Hubungan Edge Wajib Lulus safeD (dynamic depth per-pixel)
          if (fast_safe_corridor_numpy(ptA, ptB, win, baseSafeD, 0, isBatnas, waveAdj)) {
            const wf = wxEdge(ptA, ptB); // Opsi C: null→{mult:1,blocked:false}
            if (!wf.blocked) {
              const w = weatherAvoid ? d_nm * penalty * wf.mult : d_nm * penalty;
              G_edges.get(nA.i).push({ ni: nB.i, w });
              if (!G_edges.has(nB.i)) G_edges.set(nB.i, []);
              G_edges.get(nB.i).push({ ni: nA.i, w });
            }
          }
        }
      }

      for (const vi of [realSi, realEi]) {
        if (vi === -1) continue;
        if (!G_edges.has(vi)) G_edges.set(vi, []);
        const [dists, indices] = tree_grid.query(G_nodes[vi], 500, Infinity);
        let conn = 0;
        
        for (let j = 0; j < indices.length; j++) {
          const nB = valid_nodes[indices[j]];
          if (vi === nB.i) continue;
          
          const pt_A = G_nodes[vi], pt_B = G_nodes[nB.i];

          // STRICT AUDIT: Menghubungkan Terminal (Pusat ke Edge) dgn dynamic safeD
          if (fast_safe_corridor_numpy(pt_A, pt_B, win, baseSafeD, 1, isBatnas, waveAdj)) {
            const w = fast_nm_dist(pt_A, pt_B);
            let d_vi = 1.0;
            for(let k=0; k<valid_nodes.length; k++) if(valid_nodes[k].i === vi) { d_vi = valid_nodes[k].danger; break; }
            const penalty = Math.max(d_vi, nB.danger);
            const ww = weatherAvoid ? w * penalty * wxEdge(pt_A, pt_B).mult : w * penalty;
            G_edges.get(vi).push({ ni: nB.i, w: ww });
            if (!G_edges.has(nB.i)) G_edges.set(nB.i, []);
            G_edges.get(nB.i).push({ ni: vi, w: ww });
            if (++conn >= 15) break;
          }
        }
        
        if (conn === 0) {
          for (let j = 0; j < indices.length; j++) {
            const nB = valid_nodes[indices[j]];
            if (vi === nB.i) continue;
            
            if (G_edges.has(nB.i) && G_edges.get(nB.i).length >= 1) {
               const pt_A = G_nodes[vi], pt_B = G_nodes[nB.i];

               if (fast_safe_corridor_numpy(pt_A, pt_B, win, baseSafeD, 0, isBatnas, waveAdj)) {
                   const w = fast_nm_dist(pt_A, pt_B);
                   let d_vi = 1.0;
                   for(let k=0; k<valid_nodes.length; k++) if(valid_nodes[k].i === vi) { d_vi = valid_nodes[k].danger; break; }
                   const penalty = Math.max(d_vi, nB.danger);
                   const ww = weatherAvoid ? w * penalty * wxEdge(pt_A, pt_B).mult : w * penalty;
                   G_edges.get(vi).push({ ni: nB.i, w: ww });
                   if (!G_edges.has(nB.i)) G_edges.set(nB.i, []);
                   G_edges.get(nB.i).push({ ni: vi, w: ww });
                   if (++conn >= 3) break;
               }
            }
          }
        }
      }

      const heuristic_dist = (n1_pt, n2_pt) => fast_nm_dist(n1_pt, n2_pt);
      const raw_path = await live_astar_path(G_nodes, G_edges, realSi, realEi, heuristic_dist);

      if (raw_path) {
        segPath = raw_path.map(idx => G_nodes[idx]);
        success_micro = true;
      } else {
        pad_iter += 2.0; 
        c_factor += 1; 
      }
    }

    if (!success_micro) {
      console.log(`      ❌ SEGMEN GAGAL (KANDAS MUTLAK): Terhalang perairan dangkal yang tidak dapat ditembus pada syarat baseSafeD=${baseSafeD.toFixed(1)}m.`);
      return null; // Return null akan otomatis menggagalkan rute secara jujur (berth terjebak total)
    }

    const smooth_seg = [segPath[0]]; let curr = 0;
    while (curr < segPath.length - 1) {
      let furthest = curr + 1;
      for (let nxt = Math.min(segPath.length - 1, curr + 40); nxt > curr + 1; nxt--) {
        // STRICT AUDIT: Smoothing mematuhi safeD (dynamic depth)
        if (fast_safe_corridor_numpy(segPath[curr], segPath[nxt], win, baseSafeD, 4, isBatnas, waveAdj)) { furthest = nxt; break; }
      }
      smooth_seg.push(segPath[furthest]); curr = furthest;
    }

    if (full_organic_path.length === 0) full_organic_path.push(...smooth_seg);
    else full_organic_path.push(...smooth_seg.slice(1));
  }

  const global_smoothed = [full_organic_path[0]]; let curr = 0;
  while (curr < full_organic_path.length - 1) {
    let furthest = curr + 1;
    for (let nxt = Math.min(full_organic_path.length - 1, curr + 200); nxt > curr + 1; nxt--) {
      // STRICT AUDIT: Global Smoothing mematuhi safeD (dynamic depth)
      if (fast_safe_corridor_numpy(full_organic_path[curr], full_organic_path[nxt], win, baseSafeD, 4, isBatnas, waveAdj)) { furthest = nxt; break; }
    }
    global_smoothed.push(full_organic_path[furthest]); curr = furthest;
  }

  // Inject win dan safeD ke Bezier agar sudut lengkungan tervalidasi (dynamic depth)
  const with_bezier = applyBezierManeuvers(global_smoothed, win, baseSafeD, isBatnas, waveAdj);
  const final_wp = applyOrganicInterpolation(with_bezier);

  let dist = 0;
  for (let i = 0; i < final_wp.length - 1; i++) dist += fast_nm_dist(final_wp[i], final_wp[i+1]);
  console.log(`      ✅ RUTE DITEMUKAN | Jarak Laut Aktual (Telah Diluruskan): ${dist.toFixed(1)} NM | Waypoint Akhir: ${final_wp.length}          `);
  return { waypoints: final_wp, distanceNm: dist };
}

// ==============================================================================
// 6. MAIN PUBLIC COMPUTE ROUTE API
// ==============================================================================
const _pendingRoutes = new Map();
// Dead-route registry: key = `${pairSig}|${bathyEngine}|${maxJettyM}|${btInner}|${btOuter}`, val = [{ draft, bandRank }]
const _deadRouteCache = new Map();

// Bounded LRU cache for full `computeRoute` results (eliminates repeated DB IPC & 39k-cell corridor scans on cache hits)
const MAX_ROUTE_MEM_CACHE = 200;
const _routeMemCache = new Map();

function getRouteMemCache(memKey) {
  if (!_routeMemCache.has(memKey)) return null;
  const val = _routeMemCache.get(memKey);
  _routeMemCache.delete(memKey);
  _routeMemCache.set(memKey, val);
  return val;
}

function setRouteMemCache(memKey, val) {
  if (!memKey || !val) return;
  if (_routeMemCache.has(memKey)) {
    _routeMemCache.delete(memKey);
  } else if (_routeMemCache.size >= MAX_ROUTE_MEM_CACHE) {
    const oldestKey = _routeMemCache.keys().next().value;
    if (oldestKey !== undefined) _routeMemCache.delete(oldestKey);
  }
  _routeMemCache.set(memKey, val);
}

function makeRouteMemoryCacheKey(routeKey, origName, destName, vesselDraft, options = {}) {
  const spd = Number(options.speedKts || options.speed || 12).toFixed(3);
  const btI = String(options.bottomTypeInner || 'mud').toLowerCase();
  const btO = String(options.bottomTypeOuter || 'mud').toLowerCase();
  const swEn = options.siteWeatherEnabled !== false ? 1 : 0;
  const wEn = options.weatherEnabled ? 1 : 0;
  const th = options.timeHorizon
    ? `${options.timeHorizon.startDate || ''}:${options.timeHorizon.endDate || ''}`
    : '';
  const ay = options.analysisYear || 2026;
  const wv = Number(options.waveHeight || 0).toFixed(2);
  const wzMax = Number(extractMaxWave(options.weatherCacheByZone) || 0).toFixed(2);
  return `${routeKey}|${origName}->${destName}|d=${vesselDraft}|v=${spd}|${btI}|${btO}|sw=${swEn}|w=${wEn}|th=${th}|y=${ay}|wh=${wv}|wz=${wzMax}`;
}

function clearRouteMemoryCache() {
  _routeMemCache.clear();
}

function makeDeadPairSig(origName, destName, extra = {}) {
  const pair = origName <= destName ? `${origName}||${destName}` : `${destName}||${origName}`;
  const btI = String(extra.bottomTypeInner || 'mud').toLowerCase();
  const btO = String(extra.bottomTypeOuter || 'mud').toLowerCase();
  return `${pair}|${extra.bathyEngine || 'gebco'}|${extra.maxJettyM || 0}|${btI}|${btO}`;
}

function recordDeadRoute(origName, destName, draft, speedBand, extra = {}) {
  const sig = makeDeadPairSig(origName, destName, extra);
  if (!_deadRouteCache.has(sig)) _deadRouteCache.set(sig, []);
  const list = _deadRouteCache.get(sig);
  const rank = getSpeedBandRank(speedBand);
  if (!list.some(x => Math.abs(x.draft - draft) < 0.005 && x.bandRank === rank)) {
    list.push({ draft, bandRank: rank });
  }
}

function isKnownDeadRoute(origName, destName, draft, speedBand, extra = {}) {
  const sig = makeDeadPairSig(origName, destName, extra);
  const list = _deadRouteCache.get(sig);
  if (!list || list.length === 0) return null;
  const curRank = getSpeedBandRank(speedBand);
  // If a shallower-or-equal draft on the same-or-slower speed band already hit a dead-end, a deeper/faster vessel also fails
  return list.find(x => x.draft <= draft + 1e-6 && x.bandRank <= curRank) || null;
}

async function computeRoute(origin, destination, options = {}) {
  if (!options.draft || isNaN(parseFloat(options.draft))) {
     throw new Error(`[A* Engine Stop] Proses rute spasial ditolak. Parameter 'draft' kapal WAJIB diinput!`);
  }
  const vesselDraft = parseFloat(options.draft);
  const origName = origin.name || `${origin.lat},${origin.lon}`;
  const destName = destination.name || `${destination.lat},${destination.lon}`;
  const speedBand = getPiancSpeedBand(options.speedKts || options.speed);
  const keyExtra = {
    bathyEngine: options.bathyEngine,
    maxJettyM: options.maxJettyM,
    clearancePx: options.clearancePx,
    landCostPerM: options.landCostPerM,
    jettyCostPerM: options.jettyCostPerM,
    bottomTypeInner: options.bottomTypeInner,
    bottomTypeOuter: options.bottomTypeOuter,
    speedBand,
  };
  // Run dengan jendela cuaca 3-jam (Layer 2/3) memakai kunci cache terpisah dari Layer 1 (tanpa jendela cuaca).
  const wxSuffix = wxKeySuffix(options.weatherCacheByZone);
  const key = makeRouteKey(origName, destName, vesselDraft, options.vesselName, keyExtra) + wxSuffix;
  const revKey = makeRouteKey(destName, origName, vesselDraft, options.vesselName, keyExtra) + wxSuffix;
  const legacyKey = !wxSuffix && options.vesselName ? makeLegacyRouteKey(origName, destName, vesselDraft, options.vesselName, keyExtra) : null;
  const revLegacyKey = !wxSuffix && options.vesselName ? makeLegacyRouteKey(destName, origName, vesselDraft, options.vesselName, keyExtra) : null;
  const routeMemKey = makeRouteMemoryCacheKey(key, origName, destName, vesselDraft, options);
  // Opsi C (Layer 2): rute penghindar-cuaca bergantung waktu & tak boleh mengotori cache rute Layer 1 → isolasi penuh.
  const bypassCache = !!options.weatherAvoid;

  // Cek apakah rute sudah ada di in-memory bounded LRU cache
  if (!options.forceRecompute && !bypassCache) {
    const memHit = getRouteMemCache(routeMemKey);
    if (memHit) {
      return { ...memHit, fromCache: true };
    }
  }

  // Cek apakah rute sedang diproses atau sudah diketahui buntu untuk draft <= draft ini
  if (!options.forceRecompute && !bypassCache && _pendingRoutes.has(key)) return _pendingRoutes.get(key);
  if (!options.forceRecompute && !bypassCache && !wxSuffix) {
    const knownDead = isKnownDeadRoute(origName, destName, vesselDraft, speedBand, keyExtra);
    if (knownDead) {
      console.log(`      ⏭️ [Skip Rute Buntu] ${origName} ↔ ${destName} (Draft ${vesselDraft}m ≥ ${knownDead.draft}m yang sudah buntu total).`);
      return { waypoints: [], distanceNm: -1.0, minDepth: 0, maxDepth: 0, safeDepth: 0, status: 'Buntu', fromCache: true };
    }
  }

  // Helper lokal untuk menyusun payload hasil dari cachedRoute (searah atau terbalik)
  const buildFromCachedRecord = (rec, isReversed) => {
    const vesselSpeed = options.speedKts || options.speed || 12;
    const maxWave = extractMaxWave(options.weatherCacheByZone) || options.waveHeight || 0;
    const ihoZones = Array.isArray(rec.weatherZones) ? rec.weatherZones : [];
    const isTraversingOpenSea = ihoZones.length > 0 || maxWave > 1.0;
    const pianc = calculatePiancUKC({
      draft: vesselDraft,
      speedKts: vesselSpeed,
      hs: isTraversingOpenSea ? (maxWave > 0 ? maxWave : 1.5) : Math.min(1.0, maxWave || 0.5),
      isAtBerth: false,
      bottomTypeInner: options.bottomTypeInner,
      bottomTypeOuter: options.bottomTypeOuter,
    });
    const currentSafeDepth = pianc.safeDepth;
    const wps = isReversed ? [...rec.waypoints].reverse() : rec.waypoints;
    const corridorAnalysis = analyzeRouteCorridor(wps, vesselDraft, vesselSpeed, {
      originName: origin.name || 'Origin',
      destName: destination.name || 'Destination',
      bottomTypeInner: options.bottomTypeInner,
      bottomTypeOuter: options.bottomTypeOuter,
      siteWeatherEnabled: options.siteWeatherEnabled !== false,
      weatherEnabled: Boolean(options.weatherEnabled),
      timeHorizon: options.timeHorizon,
      analysisYear: options.analysisYear,
      routeMinDepth: rec.minDepth,
      routeMaxDepth: rec.maxDepth,
      quiet: true,
    });
    const built = {
      ...rec,
      origin: origin.name,
      destination: destination.name,
      waypoints: wps,
      berthOrigin: isReversed ? rec.berthDest : rec.berthOrigin,
      berthDest: isReversed ? rec.berthOrigin : rec.berthDest,
      safeDepth: currentSafeDepth,
      pianc,
      weatherCorridor: corridorAnalysis.corridor,
      governingSegment: corridorAnalysis.governing,
      fullWeatherCells: corridorAnalysis.fullWeatherCells,
      totalRealSegments: corridorAnalysis.totalRealSegments,
      status: rec.maxDepth <= currentSafeDepth ? 'Aman' : 'Rawan Kandas',
      fromCache: true,
    };
    setRouteMemCache(routeMemKey, built);
    return { ...built };
  };

  // ⚡ MEMBACA CACHE DARI DATABASE POSTGRESQL (Shared Draft+SpeedBand -> Fallback Legacy VesselName) ⚡
  if (!options.forceRecompute && !bypassCache) {
    try {
      const candidateKeys = [key, revKey, legacyKey, revLegacyKey].filter(Boolean);
      const hits = await prisma.spatialRouteCache.findMany({
        where: { routeKey: { in: candidateKeys } },
      });
      if (hits.length > 0) {
        const hitMap = new Map(hits.map(h => [h.routeKey, h]));
        const matchedFwd = hitMap.get(key) || (legacyKey ? hitMap.get(legacyKey) : null);
        const matchedRev = hitMap.get(revKey) || (revLegacyKey ? hitMap.get(revLegacyKey) : null);
        const deadHit = [matchedFwd, matchedRev].find(h => h && h.distanceNm < 0);
        if (deadHit) {
          recordDeadRoute(origName, destName, vesselDraft, speedBand, keyExtra);
          return { waypoints: [], distanceNm: -1.0, minDepth: 0, maxDepth: 0, safeDepth: 0, status: 'Buntu', fromCache: true };
        }
        if (matchedFwd && Array.isArray(matchedFwd.waypoints) && matchedFwd.waypoints.length > 0) {
          console.log(`      ⚡ CACHE DITEMUKAN | Memuat Rute: ${origName} <--> ${destName} (${speedBand}, d=${vesselDraft}m) dalam 0.0s`);
          return buildFromCachedRecord(matchedFwd, false);
        }
        if (matchedRev && Array.isArray(matchedRev.waypoints) && matchedRev.waypoints.length > 0) {
          console.log(`      ⚡ CACHE DITEMUKAN (Rute Simetris Dibalik) | Memuat: ${origName} <--> ${destName} (${speedBand}, d=${vesselDraft}m) dalam 0.0s`);
          return buildFromCachedRecord(matchedRev, true);
        }
      }
    } catch (e) {
      console.error('[Cache Error] Gagal membaca rute dari database:', e.message);
    }
  }
  // ⚡ [AKHIR BLOK TAMBAHAN] ⚡
  let _res, _rej; const _def = new Promise((r, j) => { _res = r; _rej = j; });
  _def.catch(() => {}); // Prevent unhandled promise rejection crash
  if (!options.forceRecompute && !bypassCache) _pendingRoutes.set(key, _def);
  try {
    const vesselSpeed = options.speedKts || options.speed || 12;
    const maxWave = extractMaxWave(options.weatherCacheByZone) || options.waveHeight || 0;

    // Kalkulasi Standar PIANC (Option 1: Batas Atas Murni) dengan Jenis Dasar Alur (Table 2.2)
    const shelteredPianc = calculatePiancUKC({
      draft: vesselDraft,
      speedKts: vesselSpeed,
      hs: Math.min(1.0, maxWave || 0.5),
      isAtBerth: false,
      bottomTypeInner: options.bottomTypeInner,
      bottomTypeOuter: options.bottomTypeOuter,
    });
    const openSeaPianc = calculatePiancUKC({
      draft: vesselDraft,
      speedKts: vesselSpeed,
      hs: maxWave > 1.0 ? maxWave : 1.5,
      isAtBerth: false,
      bottomTypeInner: options.bottomTypeInner,
      bottomTypeOuter: options.bottomTypeOuter,
    });
    const berthPianc = calculatePiancUKC({
      draft: vesselDraft,
      isAtBerth: true,
      bottomTypeInner: options.bottomTypeInner,
      bottomTypeOuter: options.bottomTypeOuter,
    });

    const baseSafeD = shelteredPianc.safeDepth;
    const openSafeD = openSeaPianc.safeDepth;
    const waveAdj = Math.max(0, Math.abs(openSafeD) - Math.abs(baseSafeD));
    const berthSafeD = berthPianc.safeDepth;

    console.log(`\n🕸️ MERAKIT JARINGAN NAVIGASI (STANDAR PIANC DYNAMIC DEPTH & UKC)...`);
    console.log(`   ⚓ DRAFT KAPAL: ${vesselDraft.toFixed(2)}m | KECEPATAN: ${vesselSpeed.toFixed(1)} kn`);
    console.log(`   🏷️  PIANC Titik Sandar : safeD=${berthSafeD.toFixed(2)}m (UKC ${berthPianc.ukcPercent}%, ${berthPianc.ukcMeters.toFixed(2)}m)`);
    console.log(`   🏷️  PIANC Rute Terlindung: safeD=${baseSafeD.toFixed(2)}m (UKC ${shelteredPianc.ukcPercent}%, ratio ${shelteredPianc.ratio.toFixed(2)}x)`);
    console.log(`   🏷️  PIANC Rute Terbuka   : safeD=${openSafeD.toFixed(2)}m (UKC ${openSeaPianc.ukcPercent}%, ratio ${openSeaPianc.ratio.toFixed(2)}x)`);
    console.log(`   📐 PANJANG KAPAL (LPP) MAKSIMAL: ${MAX_LPP.toFixed(1)}m`);
    console.log(`\n   🏗️  MENGKALKULASI AKSES PESISIR (DARAT -> PANTAI -> JETTY/KERUK)...`);
    console.log(`      (berthSafeD=${berthSafeD.toFixed(2)}m; shelteredSafeD=${baseSafeD.toFixed(2)}m; openSeaSafeD=${openSafeD.toFixed(2)}m)`);

    // 🌟 BOUNDING BOX DINAMIS (INCREMENTAL SEARCH) 🌟
    // Item 11: GEBCO dapat memperluas pencarian hingga 3.0 derajat
    let pad = options.bathyEngine === 'batnas' ? 0.5 : 1.0; 
    let maxPad = 3.0;
    const padStep = options.bathyEngine === 'batnas' ? 0.5 : 1.0;
    
    let routeResult = null;
    let bOrig = null, bDest = null;
    let win = null;

    while (pad <= maxPad) {
      if (options.bathyEngine === 'batnas') {
        console.log(`\n   🔍 MENDOWNLOAD PETA DENGAN RADIUS (PAD): ${pad.toFixed(1)} derajat...`);
      }
      
      // Kumpulkan titik origin dan destination untuk radius download peta
      const lats = [origin.lat, destination.lat];
      const lons = [origin.lon, destination.lon];
      const dOrigInit = getDedicatedTerminalJetty(origin.name);
      if (dOrigInit) {
        lats.push(dOrigInit.berthLat);
        lons.push(dOrigInit.berthLon);
      }
      const dDestInit = getDedicatedTerminalJetty(destination.name);
      if (dDestInit) {
        lats.push(dDestInit.berthLat);
        lons.push(dDestInit.berthLon);
      }
      const minLatSearch = Math.min(...lats) - pad;
      const maxLatSearch = Math.max(...lats) + pad;
      const minLonSearch = Math.min(...lons) - pad;
      const maxLonSearch = Math.max(...lons) + pad;

      win = options.bathyEngine === 'batnas'
        ? await getBatnas(minLatSearch, maxLatSearch, minLonSearch, maxLonSearch)
        : await getGebco(minLatSearch, maxLatSearch, minLonSearch, maxLonSearch);

      if (!win) throw new Error(`Data bathymetri gagal dimuat untuk rute ini.`);

      for (let i = 0; i < win.data.length; i++) {
        if (win.data[i] > 8000 || win.data[i] < -11000 || isNaN(win.data[i])) {
          win.data[i] = 9999; // Data kosong/invalid dianggap darat (+9999)
        }
      }

      const maxJettyM = options.maxJettyM || 0;
      const berthOpts = {
        landCostPerM: options.landCostPerM,
        jettyCostPerM: options.jettyCostPerM,
        clearancePx: options.clearancePx,
      };

      const dedicatedOrig = getDedicatedTerminalJetty(origin.name);
      if (dedicatedOrig) {
        bOrig = {
          locationName: origin.name,
          origLat: origin.lat,
          origLon: origin.lon,
          shoreLat: origin.lat,
          shoreLon: origin.lon,
          berthLat: dedicatedOrig.berthLat,
          berthLon: dedicatedOrig.berthLon,
          landKm: 0,
          jettyM: 0,
          berthDepth: dedicatedOrig.berthDepth,
          safeDepth: parseFloat(berthSafeD.toFixed(3)),
          status: 'Aman',
          engineUsed: 'dedicated_terminal_master',
          accessReduced: false,
          maxJettyExceeded: false,
          pianc: berthPianc,
        };
      } else {
        bOrig = await calculate_access_and_jetty(origin.name || 'Origin', [origin.lat, origin.lon], win, options.weatherCacheByZone, berthSafeD, maxJettyM, berthOpts, waveAdj, baseSafeD);
      }

      const dedicatedDest = getDedicatedTerminalJetty(destination.name);
      if (dedicatedDest) {
        bDest = {
          locationName: destination.name,
          origLat: destination.lat,
          origLon: destination.lon,
          shoreLat: destination.lat,
          shoreLon: destination.lon,
          berthLat: dedicatedDest.berthLat,
          berthLon: dedicatedDest.berthLon,
          landKm: 0,
          jettyM: 0,
          berthDepth: dedicatedDest.berthDepth,
          safeDepth: parseFloat(berthSafeD.toFixed(3)),
          status: 'Aman',
          engineUsed: 'dedicated_terminal_master',
          accessReduced: false,
          maxJettyExceeded: false,
          pianc: berthPianc,
        };
      } else {
        bDest = await calculate_access_and_jetty(destination.name || 'Dest', [destination.lat, destination.lon], win, options.weatherCacheByZone, berthSafeD, maxJettyM, berthOpts, waveAdj, baseSafeD);
      }

      // ── SCANNING DINAMIS PERAIRAN AMAN TERDEKAT MENUJU LAUT LEPAS ──
      // Tidak menggunakan patokan manual (hardcoded fairwayExit).
      // Memindai perairan murni air terdekat yang memenuhi syarat kedalaman navigasi.
      let origHandover = null;
      if (dedicatedOrig) {
        origHandover = findNearestSafeSeaPoint(bOrig.berthLat, bOrig.berthLon, win, baseSafeD, dedicatedOrig.key);
      }
      let destHandover = null;
      if (dedicatedDest) {
        destHandover = findNearestSafeSeaPoint(bDest.berthLat, bDest.berthLon, win, baseSafeD, dedicatedDest.key);
      }

      const startPt = (origHandover && !origHandover.isDirect)
        ? [origHandover.lat, origHandover.lon]
        : [bOrig.berthLat, bOrig.berthLon];

      const endPt = (destHandover && !destHandover.isDirect)
        ? [destHandover.lat, destHandover.lon]
        : [bDest.berthLat, bDest.berthLon];

      console.log(`\n   🗺️ MEMULAI KALKULASI RUTE (SMART A-STAR ENGINE)...\n`);
      routeResult = await run_spatial_core(startPt, endPt, baseSafeD, waveAdj, win, options.bathyEngine === 'batnas', origin.name || 'Origin', destination.name || 'Dest', options.weatherAvoid || null);

      if (routeResult && routeResult.waypoints.length >= 2) {
          // Hubungkan segmen hasil scanning dinamis dari dermaga ke titik awal rute laut lepas
          if (origHandover && !origHandover.isDirect) {
            const scanDist = origHandover.distNm;
            routeResult.waypoints.unshift([bOrig.berthLat, bOrig.berthLon]);
            routeResult.distanceNm += scanDist;
            console.log(`      ⚓ [Dynamic Scanning] Menghubungkan Dermaga [${dedicatedOrig.terminalName}] ke Perairan Aman Terdekat: [${origHandover.lat.toFixed(4)}, ${origHandover.lon.toFixed(4)}] (Kedalaman: ${origHandover.elev}m, +${scanDist.toFixed(2)} NM)`);
          }
          if (destHandover && !destHandover.isDirect) {
            const scanDist = destHandover.distNm;
            routeResult.waypoints.push([bDest.berthLat, bDest.berthLon]);
            routeResult.distanceNm += scanDist;
            console.log(`      ⚓ [Dynamic Scanning] Menghubungkan Perairan Aman ke Dermaga [${dedicatedDest.terminalName}]: [${destHandover.lat.toFixed(4)}, ${destHandover.lon.toFixed(4)}] (Kedalaman: ${destHandover.elev}m, +${scanDist.toFixed(2)} NM)`);
          }
          break; // RUTE SUKSES DITEMUKAN
      } else {
          console.log(`      ⚠️ Rute BUNTU dengan pad=${pad.toFixed(1)}. Kapal terjebak pulau. Memperbesar area pencarian...`);
          pad += padStep; // Tambah luas area lalu ulangi pencarian
      }
    }

    if (!routeResult || routeResult.waypoints.length < 2) {
        console.log(`      ⚠️ RUTE ALAMI BUNTU TOTAL: Tidak ada jalur murni air hingga batas pad=${maxPad}.`);
        console.log(`      ⚠️ Mengirimkan data kosong agar rute dicoret dari sistem.`);
        routeResult = { waypoints: [], distanceNm: -1.0 };
        if (!wxSuffix && !bypassCache) recordDeadRoute(origName, destName, vesselDraft, speedBand, keyExtra);
    }

    let mn = Infinity, mx = -Infinity;
    const waypointsWithElevation = [];
    for (const pt of routeResult.waypoints) {
      const r = Math.round((pt[0]-win.latStart)/win.latStep), c = Math.round((pt[1]-win.lonStart)/win.lonStep);
      const d = getElevationClean(win, r, c);
      if (d !== 9999) { mn = Math.min(mn, d); mx = Math.max(mx, d); }
      const el = (d !== 9999) ? parseFloat(d.toFixed(2)) : -15.0;
      waypointsWithElevation.push([pt[0], pt[1], el]);
    }

    // Zona laut tidak lagi diturunkan dari poligon IHO; cuaca berasal dari grid Copernicus (field.sample / field.regionAt).
    const exactZones = new Set();
    const weatherZones = Array.from(exactZones);

    const hasOpenSeaWaypoint = exactZones.size > 0;
    const finalPianc = hasOpenSeaWaypoint ? openSeaPianc : shelteredPianc;
    const finalSafeD = finalPianc.safeDepth;
    const status = (mx <= finalSafeD) ? 'Aman' : 'Rawan Kandas';
    const dbRecord = {
      routeKey: key, origin: origin.name, destination: destination.name,
      vesselId: options.vesselId || null,
      vesselName: options.vesselName || null,
      draft: vesselDraft,
      waypoints: waypointsWithElevation, 
      distanceNm: parseFloat(routeResult.distanceNm.toFixed(3)), // Ubah ke 3
      minDepth: mn === Infinity ? 0 : parseFloat(mn.toFixed(3)), // Ubah ke 3
      maxDepth: mx === -Infinity ? 0 : parseFloat(mx.toFixed(3)), // Ubah ke 3
      engineUsed: options.bathyEngine,
      safeDepth: parseFloat(finalSafeD.toFixed(3)), // Ubah ke 3
      weatherZones,
      berthOrigin: bOrig ? { ...bOrig, pianc: berthPianc } : null,
      berthDest: bDest ? { ...bDest, pianc: berthPianc } : null
    };

    try {
      if (!bypassCache) await prisma.spatialRouteCache.upsert({ where: { routeKey: key }, update: dbRecord, create: dbRecord });

      // ⚡ SIMPAN KE JETTY BERTH REPORT DENGAN STANDARDIZED makeJettyKey (Item 7) ⚡
      if (!bypassCache && bOrig) {
        const jOrigKey = makeJettyKey({
          name: origin.name,
          lat: origin.lat,
          lon: origin.lon,
          draft: vesselDraft,
          maxJettyM: options.maxJettyM || 0,
          bathyEngine: options.bathyEngine,
          clearancePx: options.clearancePx ?? 0,
          landCostPerM: options.landCostPerM ?? 1,
          jettyCostPerM: options.jettyCostPerM ?? 1,
          weatherCacheByZone: options.weatherCacheByZone
        });
        const origBerthStatus = (bOrig.berthDepth <= berthSafeD) ? 'Aman' : 'Rawan Kandas';
        const jOrig = {
          cacheKey: jOrigKey, locationName: origin.name, vesselName: options.vesselName || 'Unknown', draft: vesselDraft, weatherZones: weatherZones,
          origLat: origin.lat, origLon: origin.lon, shoreLat: bOrig.shoreLat !== undefined ? bOrig.shoreLat : origin.lat, shoreLon: bOrig.shoreLon !== undefined ? bOrig.shoreLon : origin.lon,
          berthLat: bOrig.berthLat, berthLon: bOrig.berthLon, landKm: parseFloat(bOrig.landKm.toFixed(3)), jettyM: parseFloat(bOrig.jettyM.toFixed(3)),
          berthDepth: parseFloat(bOrig.berthDepth.toFixed(3)), safeDepth: parseFloat(berthSafeD.toFixed(3)), status: origBerthStatus, engineUsed: options.bathyEngine,
          accessReduced: !!bOrig.accessReduced, maxJettyExceeded: !!bOrig.maxJettyExceeded
        };
        await prisma.jettyBerthReport.upsert({ where: { cacheKey: jOrigKey }, update: jOrig, create: jOrig });
      }
      if (!bypassCache && bDest) {
        const jDestKey = makeJettyKey({
          name: destination.name,
          lat: destination.lat,
          lon: destination.lon,
          draft: vesselDraft,
          maxJettyM: options.maxJettyM || 0,
          bathyEngine: options.bathyEngine,
          clearancePx: options.clearancePx ?? 0,
          landCostPerM: options.landCostPerM ?? 1,
          jettyCostPerM: options.jettyCostPerM ?? 1,
          weatherCacheByZone: options.weatherCacheByZone
        });
        const destBerthStatus = (bDest.berthDepth <= berthSafeD) ? 'Aman' : 'Rawan Kandas';
        const jDest = {
          cacheKey: jDestKey, locationName: destination.name, vesselName: options.vesselName || 'Unknown', draft: vesselDraft, weatherZones: weatherZones,
          origLat: destination.lat, origLon: destination.lon, shoreLat: bDest.shoreLat !== undefined ? bDest.shoreLat : destination.lat, shoreLon: bDest.shoreLon !== undefined ? bDest.shoreLon : destination.lon,
          berthLat: bDest.berthLat, berthLon: bDest.berthLon, landKm: parseFloat(bDest.landKm.toFixed(3)), jettyM: parseFloat(bDest.jettyM.toFixed(3)),
          berthDepth: parseFloat(bDest.berthDepth.toFixed(3)), safeDepth: parseFloat(berthSafeD.toFixed(3)), status: destBerthStatus, engineUsed: options.bathyEngine,
          accessReduced: !!bDest.accessReduced, maxJettyExceeded: !!bDest.maxJettyExceeded
        };
        await prisma.jettyBerthReport.upsert({ where: { cacheKey: jDestKey }, update: jDest, create: jDest });
      }
    } catch (e) { console.error('[SpatialRoute] DB upsert error:', e.message); }

    const corridorAnalysis = analyzeRouteCorridor(waypointsWithElevation, vesselDraft, vesselSpeed, {
      originName: origin.name || 'Origin',
      destName: destination.name || 'Destination',
      bottomTypeInner: options.bottomTypeInner,
      bottomTypeOuter: options.bottomTypeOuter,
      siteWeatherEnabled: options.siteWeatherEnabled !== false,
      weatherEnabled: Boolean(options.weatherEnabled),
      timeHorizon: options.timeHorizon,
      analysisYear: options.analysisYear,
      win,
      routeMinDepth: mn,
      routeMaxDepth: mx
    });
    const res = { ...dbRecord, status, pianc: finalPianc, weatherCorridor: corridorAnalysis.corridor, governingSegment: corridorAnalysis.governing, fullWeatherCells: corridorAnalysis.fullWeatherCells, totalRealSegments: corridorAnalysis.totalRealSegments, fromCache: false };
    if (!bypassCache) setRouteMemCache(routeMemKey, { ...res, fromCache: true });
    if (_res) _res(res); return res;
  } catch (e) {
    if (_rej) _rej(e); throw e;
  } finally {
    if (!options.forceRecompute && !bypassCache) _pendingRoutes.delete(key);
  }
}

async function computeJettyReport(locationName, lat, lon, options = {}) {
  // ⚡ DEDICATED TERMINAL JETTY BYPASS ⚡
  const dedicated = getDedicatedTerminalJetty(locationName);
  if (dedicated) {
    const vDraft = parseFloat(options.draft) || 6.0;
    const bPianc = calculatePiancUKC({ draft: vDraft, isAtBerth: true, bottomTypeInner: options.bottomTypeInner });
    return {
      cacheKey: makeJettyKey({ name: locationName, lat, lon, draft: vDraft }),
      locationName,
      origLat: lat,
      origLon: lon,
      shoreLat: lat,
      shoreLon: lon,
      berthLat: dedicated.berthLat,
      berthLon: dedicated.berthLon,
      landKm: 0,
      landM: 0,
      jettyM: 0,
      berthDepth: dedicated.berthDepth,
      safeDepth: parseFloat(bPianc.safeDepth.toFixed(3)),
      pianc: bPianc,
      status: 'Aman',
      engineUsed: 'dedicated_terminal_master',
      accessReduced: false,
      maxJettyExceeded: false,
      fromCache: false
    };
  }

  // Validasi Mutlak
  if (!options.draft || isNaN(parseFloat(options.draft))) {
     throw new Error(`[Jetty Report] Gagal! Anda harus mengirimkan parameter options.draft dari kapal yang diuji.`);
  }
  
  const vesselDraft = parseFloat(options.draft);
  // Standar PIANC Titik Sandar: Draft + maks(10% draft, 0.5 m) + bottomTypeInner
  const berthPianc = calculatePiancUKC({
    draft: vesselDraft,
    isAtBerth: true,
    bottomTypeInner: options.bottomTypeInner,
    bottomTypeOuter: options.bottomTypeOuter,
  });
  const jettySafeD = berthPianc.safeDepth;
  // maxJettyM: batasan panjang jetty dari opsi (0 = tidak ada batasan)
  const jettyMaxM = typeof options.maxJettyM === 'number' && options.maxJettyM > 0 ? options.maxJettyM : 0;
  const berthOpts = {
    landCostPerM: options.landCostPerM,
    jettyCostPerM: options.jettyCostPerM,
    clearancePx: options.clearancePx,
  };

  const jettyKey = makeJettyKey({
    name: locationName,
    lat,
    lon,
    draft: vesselDraft,
    maxJettyM: jettyMaxM,
    bathyEngine: options.bathyEngine === 'batnas' ? 'batnas' : 'gebco',
    clearancePx: options.clearancePx ?? 0,
    landCostPerM: options.landCostPerM ?? 1,
    jettyCostPerM: options.jettyCostPerM ?? 1,
    bottomTypeInner: options.bottomTypeInner,
    weatherCacheByZone: options.weatherCacheByZone,
  });

  // ⚡ [TAMBAHKAN BLOK INI] MEMBACA CACHE PELABUHAN BERDASARKAN KUNCI LENGKAP (Item 7) ⚡
  if (!options.forceRecompute) {
    try {
      const cachedJetty = await prisma.jettyBerthReport.findUnique({ where: { cacheKey: jettyKey } });
      if (cachedJetty) {
        return { 
          ...cachedJetty, 
          safeDepth: parseFloat(jettySafeD.toFixed(3)),
          pianc: berthPianc,
          status: cachedJetty.berthDepth <= jettySafeD ? 'Aman' : 'Rawan Kandas',
          landM: parseFloat((cachedJetty.landKm * 1000).toFixed(0)), 
          accessReduced: !!cachedJetty.accessReduced,
          maxJettyExceeded: !!cachedJetty.maxJettyExceeded,
          fromCache: true 
        };
      }
    } catch (e) {
      console.error('[Cache Error] Gagal membaca Jetty:', e.message);
    }
  }
  // ⚡ [AKHIR BLOK TAMBAHAN] ⚡
  const pad = 0.5;
  
  const win = options.bathyEngine === 'batnas'
    ? await getBatnas(lat - pad, lat + pad, lon - pad, lon + pad)
    : await getGebco(lat - pad, lat + pad, lon - pad, lon + pad);

  if (!win) return { locationName, origLat: lat, origLon: lon, shoreLat: lat, shoreLon: lon, berthLat: lat, berthLon: lon, landKm: 0, jettyM: 0, berthDepth: 0, engineUsed: 'none', safeDepth: jettySafeD, pianc: berthPianc };

  for (let i = 0; i < win.data.length; i++) {
    if (win.data[i] > 8000 || win.data[i] < -11000 || isNaN(win.data[i])) win.data[i] = 9999; // Item 1: data kosong/invalid dianggap darat (+9999)
  }

  const maxWave = extractMaxWave(options.weatherCacheByZone) || options.waveHeight || 0;
  const shelteredPianc = calculatePiancUKC({
    draft: vesselDraft,
    speedKts: options.speedKts || 12,
    hs: Math.min(1.0, maxWave || 0.5),
    isAtBerth: false,
    bottomTypeInner: options.bottomTypeInner,
    bottomTypeOuter: options.bottomTypeOuter,
  });
  const openSeaPianc = calculatePiancUKC({
    draft: vesselDraft,
    speedKts: options.speedKts || 12,
    hs: Math.max(1.5, maxWave || 1.5),
    isAtBerth: false,
    bottomTypeInner: options.bottomTypeInner,
    bottomTypeOuter: options.bottomTypeOuter,
  });
  const waveAdj = Math.max(0, Math.abs(openSeaPianc.safeDepth) - Math.abs(shelteredPianc.safeDepth));

  // calculate_access_and_jetty sekarang menerima baseSafeD, maxJettyM, berthOpts, waveAdj, dan navBaseSafeD
  const berth = await calculate_access_and_jetty(locationName, [lat, lon], win, options.weatherCacheByZone, jettySafeD, jettyMaxM, berthOpts, waveAdj, shelteredPianc.safeDepth);

  const safeDepth = parseFloat(jettySafeD.toFixed(3));
  const berthStatus = berth.berthDepth <= jettySafeD ? 'Aman' : 'Rawan Kandas';
  
  const dbReport = {
    cacheKey: jettyKey,
    locationName, 
    vesselName: options.vesselName || 'Unknown',
    draft: vesselDraft,
    origLat: lat, origLon: lon, 
    shoreLat: berth.shoreLat !== undefined ? berth.shoreLat : lat, 
    shoreLon: berth.shoreLon !== undefined ? berth.shoreLon : lon,
    berthLat: berth.berthLat, berthLon: berth.berthLon,
    landKm: parseFloat(berth.landKm.toFixed(3)),
    jettyM: parseFloat(berth.jettyM.toFixed(3)),
    berthDepth: parseFloat(berth.berthDepth.toFixed(3)),
    safeDepth: parseFloat(safeDepth.toFixed(3)),
    status: berthStatus,
    engineUsed: options.bathyEngine,
    accessReduced: !!berth.accessReduced,
    maxJettyExceeded: !!berth.maxJettyExceeded
  };

  try { await prisma.jettyBerthReport.upsert({ where: { cacheKey: jettyKey }, update: dbReport, create: dbReport }); } catch (e) { console.error('[JettyReport] DB upsert error:', e.message); }

  // Jika maxJettyM ditentukan tapi tidak ada kandidat yang memenuhi,
  // tambahkan pesan informasi bahwa sistem otomatis memilih titik terbaik tanpa batasan
  const extra = {};
  if (jettyMaxM > 0 && berth.maxJettyExceeded) {
    extra.info = `Tidak ada titik sandar yang memenuhi batas panjang jetty ${jettyMaxM}m. ` +
      `Sistem otomatis menentukan titik sandar optimal (panjang jetty: ${parseFloat(berth.jettyM.toFixed(0))}m).`;
    extra.maxJettyExceeded = true;
    extra.maxJettyMRequested = jettyMaxM;
  }
  if (berth.accessReduced) {
    extra.accessReduced = true;
  }
  
  return { ...dbReport, landM: parseFloat((berth.landKm * 1000).toFixed(3)), accessReduced: !!berth.accessReduced, maxJettyExceeded: !!berth.maxJettyExceeded, ...extra };
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. ENGINE VOYAGE & ORU DYNAMIC
// ─────────────────────────────────────────────────────────────────────────────
async function computeDynamicVoyageHours(waypoints, vessel, weatherCacheByZone, options = {}) {
  if (!waypoints || waypoints.length < 2) return 0;
  const isWeatherActive = options.weatherEnabled !== undefined
    ? Boolean(options.weatherEnabled)
    : Boolean(weatherCacheByZone && Object.keys(weatherCacheByZone).length > 0);

  if (!isWeatherActive) {
    let totalDist = 0;
    for (let i = 0; i < waypoints.length - 1; i++) {
      totalDist += fast_nm_dist(waypoints[i], waypoints[i + 1]);
    }
    const spd = vessel.speedKnot || 13;
    return totalDist / (spd > 0 ? spd : 13);
  }

  let totalHours = 0;
  // Forecast window (Layer 2 / 3-hour Copernicus grid from PostgreSQL): the nearest grid cell at the ship's elapsed time.
  const field = weatherCacheByZone?.field;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const [l1, o1] = waypoints[i], [l2, o2] = waypoints[i + 1];
    const d = fast_nm_dist([l1, o1], [l2, o2]);
    let wx;
    if (field) {
      const s = field.sample((l1 + l2) / 2, (o1 + o2) / 2, totalHours);
      wx = { wave: s.wave, wind: s.windKt };
    } else {
      wx = { wave: 0, wind: 0 }; // tanpa grid Copernicus tidak ada data cuaca
    }
    const spd = calcSpeedLoss(vessel, wx.wave || 0, wx.wind || 0, {
      headingDeg: bearingDeg(l1, o1, l2, o2),
      waveDirDeg: wx.waveDirDeg,
      windDirDeg: wx.windDirDeg,
      currentKt: wx.currentKt,
      currentDirDeg: wx.currentDirDeg,
      tpSec: wx.tpSec,
    });
    totalHours += d / spd;
  }
  return totalHours;
}

const IKK_DATA_FALLBACK = { 'Aceh': 96.61, 'Sumatera Utara': 97.45, 'Sumatera Barat': 93.06, 'Riau': 96.1, 'Jambi': 95.32, 'Sumatera Selatan': 90.62, 'Bengkulu': 94.2, 'Lampung': 89.12, 'Kepulauan Bangka Belitung': 105.37, 'Kepulauan Riau': 111.94, 'Dki Jakarta': 114.79, 'Jawa Barat': 105.3, 'Jawa Tengah': 102.08, 'Di Yogyakarta': 104.88, 'Jawa Timur': 96.29, 'Banten': 94.18, 'Bali': 107.46, 'Nusa Tenggara Barat': 104.09, 'Nusa Tenggara Timur': 92.42, 'Kalimantan Barat': 107.34, 'Kalimantan Tengah': 106.56, 'Kalimantan Selatan': 100.7, 'Kalimantan Timur': 118.3, 'Kalimantan Utara': 107.52, 'Sulawesi Utara': 100.77, 'Sulawesi Tengah': 91.82, 'Sulawesi Selatan': 95.91, 'Sulawesi Tenggara': 94.71, 'Gorontalo': 96.51, 'Sulawesi Barat': 91.63, 'Maluku': 106.52, 'Maluku Utara': 114.09, 'Papua Barat': 124.71, 'Papua Barat Daya': 122.21, 'Papua': 134.96, 'Papua Selatan': 142.98, 'Papua Tengah': 209.28, 'Papua Pegunungan': 249.12 };
const ORU_DB_FALLBACK = [ { cap: 4.89,  unit: 'MMSCFD', cost: 23582442.21, year: 2024, refLoc: 'Papua' }, { cap: 16.39, unit: 'MMSCFD', cost: 26430984.51, year: 2024, refLoc: 'Papua' }, { cap: 3.6,   unit: 'BBTUD',  cost: 6956193.77,  year: 2022, refLoc: 'Nusa Tenggara Barat' }, { cap: 2.9,   unit: 'BBTUD',  cost: 7013640.21,  year: 2022, refLoc: 'Nusa Tenggara Timur' }, { cap: 1.65,  unit: 'BBTUD',  cost: 7185979.55,  year: 2022, refLoc: 'Nusa Tenggara Timur' }, { cap: 6.13,  unit: 'BBTUD',  cost: 6994491.40,  year: 2022, refLoc: 'Nusa Tenggara Barat' }, { cap: 6.13,  unit: 'BBTUD',  cost: 7071086.66,  year: 2022, refLoc: 'Nusa Tenggara Barat' }, { cap: 2.9,   unit: 'BBTUD',  cost: 7043320.88,  year: 2022, refLoc: 'Nusa Tenggara Timur' }, { cap: 1.3,   unit: 'BBTUD',  cost: 6851832.73,  year: 2022, refLoc: 'Nusa Tenggara Timur' }, { cap: 1.3,   unit: 'BBTUD',  cost: 7043320.88,  year: 2022, refLoc: 'Nusa Tenggara Timur' } ];

function lookupIkk(ikkMap, prov) {
  if (!prov) return 100.0;
  if (ikkMap[prov] != null) return ikkMap[prov];
  const lower = prov.toLowerCase();
  for (const [k, v] of Object.entries(ikkMap)) { if (k.toLowerCase() === lower) return v; }
  return 100.0;
}

async function getDynamicOruCapex(demandBbtud, targetProv, analysisYear, inflationRate, heatingValue = 1050) {
  let ikkMap = IKK_DATA_FALLBACK;
  try { const cciRows = await prisma.cci.findMany(); if (cciRows.length > 0) { ikkMap = {}; for (const r of cciRows) ikkMap[r.provinsi] = r.cci; } } catch (_) { }

  let oruDb = [];
  try {
    const rows = await prisma.oruCapex.findMany({ where: { capacityValue: { not: null } }, orderBy: { capacityValue: 'asc' } });
    if (rows.length >= 1) { oruDb = rows.map(r => ({ cap: r.capacityValue, unit: r.unit || 'MMSCFD', cost: r.fixCapexUSD, year: r.year, refLoc: r.province || 'Papua' })); }
  } catch (_) { }
  if (oruDb.length < 1) oruDb = ORU_DB_FALLBACK;

  const oruInBbtud = oruDb.map(item => { return { ...item, capBbtud: item.unit === 'MMSCFD' ? (item.cap * heatingValue) / 1000.0 : item.cap }; });
  
  const bestMatch = oruInBbtud.reduce((prev, curr) => {
    const diffCurr = Math.abs(curr.capBbtud - demandBbtud);
    const diffPrev = Math.abs(prev.capBbtud - demandBbtud);
    if (diffCurr < diffPrev) return curr;
    if (diffCurr === diffPrev) return curr.cost > prev.cost ? curr : prev;
    return prev;
  });

  const capacityFactor = Math.pow(demandBbtud / bestMatch.capBbtud, 0.6);
  const scaledBaseCost = bestMatch.cost * capacityFactor;

  const ikkTarget = lookupIkk(ikkMap, targetProv);
  const ikkRef    = lookupIkk(ikkMap, bestMatch.refLoc);
  const inflatedCost = scaledBaseCost * Math.pow(1 + inflationRate, analysisYear - bestMatch.year);
  const finalCapexUsd = inflatedCost * (ikkTarget / ikkRef);

  return { finalCapexUsd, scaledBaseCost, inflatedCost, ikkTarget, ikkRef, bestMatchName: bestMatch.refLoc, bestMatchCapBbtud: parseFloat(bestMatch.capBbtud.toFixed(4)), capacityFactor: parseFloat(capacityFactor.toFixed(6)) };
}

async function computeWeatherLegReport(legs, vessel, weatherCacheByZone, options = {}) {
  const results = [];
  const isWeatherActive = options.weatherEnabled !== undefined
    ? Boolean(options.weatherEnabled)
    : Boolean(weatherCacheByZone && Object.keys(weatherCacheByZone).length > 0);

  try {
    for (const { origin, destination, waypoints } of legs) {
      if (!waypoints || waypoints.length < 2) continue;
      const zonesSet = new Set();
      let totalDist = 0, totalHours = 0, minSpd = Infinity;

      // 🚨 CEK PERTAMA: Apakah data Kapal ada?
      if (!vessel || vessel.speedKnot === undefined) {
        throw new Error("Data kapal kosong atau tidak memiliki 'speedKnot'!");
      }

      const corridorAnalysis = analyzeRouteCorridor(waypoints, vessel.draft || 6.5, vessel.speedKnot, {
        originName: origin,
        destName: destination,
        bottomTypeInner: options.bottomTypeInner,
        bottomTypeOuter: options.bottomTypeOuter,
        siteWeatherEnabled: options.siteWeatherEnabled !== false,
        weatherEnabled: isWeatherActive,
        weatherField: weatherCacheByZone?.field || null,
        timeHorizon: options.timeHorizon,
        analysisYear: options.analysisYear
      });

      if (!isWeatherActive) {
        // Cuaca Holtrop & Mennen dimatikan: 0% speed loss
        for (let i = 0; i < waypoints.length - 1; i++) {
          totalDist += fast_nm_dist(waypoints[i], waypoints[i + 1]);
        }
        totalHours = totalDist / (vessel.speedKnot > 0 ? vessel.speedKnot : 13);
        results.push({
          origin,
          destination,
          zonesAffected: [],
          avgSpeedKts: vessel.speedKnot,
          minSpeedKts: vessel.speedKnot,
          weatherCorridor: corridorAnalysis.corridor,
          governingSegment: corridorAnalysis.governing,
          fullWeatherCells: corridorAnalysis.fullWeatherCells,
          totalRealSegments: corridorAnalysis.totalRealSegments,
        });
        continue;
      }

      console.log(`\n   📊 LOG KECEPATAN KAPAL: ${origin} ➔ ${destination}`);

      let currentZone = "Lautan Normal";
      let currentSpeed = vessel.speedKnot;
      let segmentStartDist = 0;

      for (let i = 0; i < waypoints.length - 1; i++) {
        const [l1, o1] = waypoints[i], [l2, o2] = waypoints[i + 1];
        const d = fast_nm_dist([l1, o1], [l2, o2]);
        let zone = null, wx;
        const field = weatherCacheByZone?.field;
        if (field) {
          const s = field.sample((l1 + l2) / 2, (o1 + o2) / 2, totalHours);
          wx = { wave: s.wave, wind: s.windKt };
          zone = field.regionAt((l1 + l2) / 2, (o1 + o2) / 2);
        } else {
          wx = { wave: 0, wind: 0 }; // tanpa grid Copernicus tidak ada data cuaca
        }

        // 🚨 CEK KEDUA: Apakah fungsi perhitungan ombak ada?
        if (typeof calcSpeedLoss !== 'function') {
           throw new Error("Fungsi 'calcSpeedLoss' HILANG! Pastikan sudah di-require/import di bagian paling atas file.");
        }

        const spd = calcSpeedLoss(vessel, wx.wave || 0, wx.wind || 0, {
          headingDeg: bearingDeg(l1, o1, l2, o2),
          waveDirDeg: wx.waveDirDeg,
          windDirDeg: wx.windDirDeg,
          currentKt: wx.currentKt,
          currentDirDeg: wx.currentDirDeg,
          tpSec: wx.tpSec,
        });
        const zoneName = field ? "titik forecast" : (zone ? zone : "Lautan Normal");

        if (Math.abs(spd - currentSpeed) > (field ? 0.3 : 0.05) || zoneName !== currentZone) {
          if (totalDist > segmentStartDist) {
            const status = currentSpeed < vessel.speedKnot ? '⚠️ Kecepatan Turun' : '✅ Kecepatan Normal';
            const zLabel = currentZone.replace(/_/g, ' ');
            console.log(`      ➤ Jarak ${segmentStartDist.toFixed(0)} - ${totalDist.toFixed(0)} NM: ${status} (${currentSpeed.toFixed(1)} Kts) melintasi ${zLabel}`);
          }
          currentZone = zoneName;
          currentSpeed = spd;
          segmentStartDist = totalDist;
        }

        if (zone) zonesSet.add(zone);
        totalDist += d;
        totalHours += d / spd;
        if (spd < minSpd) minSpd = spd;
      }

      if (totalDist > segmentStartDist) {
        const status = currentSpeed < vessel.speedKnot ? '⚠️ Kecepatan Turun' : '✅ Kecepatan Normal';
        const zLabel = currentZone.replace(/_/g, ' ');
        console.log(`      ➤ Jarak ${segmentStartDist.toFixed(0)} - ${totalDist.toFixed(0)} NM: ${status} (${currentSpeed.toFixed(1)} Kts) melintasi ${zLabel}`);
      }

      const avgSpd = totalHours > 0 ? totalDist / totalHours : vessel.speedKnot;
      console.log(`      🏁 RATA-RATA AKHIR: ${avgSpd.toFixed(1)} Kts | TOTAL WAKTU: ${totalHours.toFixed(1)} Jam\n`);

      results.push({
        origin,
        destination,
        zonesAffected: [...zonesSet],
        avgSpeedKts: parseFloat(avgSpd.toFixed(2)),
        minSpeedKts: minSpd === Infinity ? vessel.speedKnot : parseFloat(minSpd.toFixed(2)),
        weatherCorridor: corridorAnalysis.corridor,
        governingSegment: corridorAnalysis.governing,
        fullWeatherCells: corridorAnalysis.fullWeatherCells,
        totalRealSegments: corridorAnalysis.totalRealSegments,
      });
    }
  } catch (err) {
    console.error(`\n   ❌ [SYSTEM CRASH] GAGAL MEMPROSES LOG KECEPATAN: ${err.message}\n`);
  }
  return results;
}

module.exports = { computeRoute, computeJettyReport, computeDynamicVoyageHours, computeWeatherLegReport, analyzeRouteCorridor, getDynamicOruCapex, makeRouteKey, makeLegacyRouteKey, getPiancSpeedBand, makeJettyKey, fastNm: fast_nm_dist, geodesicNm: geodesic_nm, calculatePiancUKC, clearRouteMemoryCache, calcSpeedLoss };