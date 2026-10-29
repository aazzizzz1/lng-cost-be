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
const ihoSvc = require('./ihoService');
const { getBatnas, getGebco } = require('./bathymetryService');
const { AsyncLocalStorage } = require('async_hooks');

// Per-request forecast window so the depth check can use the nearest forecast point instead of IHO zones.
const fieldCtx = new AsyncLocalStorage();


const MAX_LPP = 175.0;

// ==============================================================================
// IHO ZONE DYNAMIC DEPTH HELPERS
// ==============================================================================
// Bounding boxes sama persis dengan FALLBACK_ZONES di ihoService.js
// Digunakan untuk dynamic safeD: penambahan wave hanya di lautan terbuka (IHO zone)
const IHO_ZONE_BBOXES = [
  { minLat: -6.97, maxLat: -3.97, minLon: 125.14, maxLon: 128.14 }, // Laut Banda
  { minLat: -9.34, maxLat: -6.34, minLon: 115.90, maxLon: 118.90 }, // Laut Flores
  { minLat: -2.00, maxLat:  1.00, minLon: 123.66, maxLon: 126.66 }, // Laut Maluku
];

/** Cek apakah koordinat (lat, lon) berada di dalam salah satu zona IHO */
function isInIhoZone(lat, lon) {
  for (const bb of IHO_ZONE_BBOXES) {
    if (lat >= bb.minLat && lat <= bb.maxLat && lon >= bb.minLon && lon <= bb.maxLon) return true;
  }
  return false;
}

/**
 * Kembalikan effective safe depth berdasarkan posisi koordinat:
 *   - Dalam zona IHO (laut lepas) → baseSafeD - waveAdj  (lebih dalam, lebih ketat)
 *   - Di luar zona IHO (estuari/teluk/pesisir) → baseSafeD saja (tanpa wave penalty)
 *
 * baseSafeD : negatif  (mis. -11.35 m)
 * waveAdj   : positif  (mis.   1.50 m)  → menggunakan full 1.0x nilai wave tanpa pengali
 */
function getDynamicSafeD(lat, lon, baseSafeD, waveAdj) {
  const field = fieldCtx.getStore()?.field;
  if (field) {
    const w = field.waveAt(lat, lon);
    return w > 0 ? baseSafeD - w : baseSafeD;
  }
  if (!waveAdj || waveAdj <= 0) return baseSafeD;
  return isInIhoZone(lat, lon) ? (baseSafeD - waveAdj) : baseSafeD;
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

// Grid-bucketed k-nearest search. Numeric cell keys and a bounded insertion list replace the former per-query string keys,
// candidate objects and full sort (580k+ queries per route). Result order is identical (ties keep bucket traversal order).
class KDTree {
  constructor(coords) {
    this.coords = coords;
    this.grid = new Map();
    this.cellSize = 0.05;
    for (let i = 0; i < coords.length; i++) {
      const key = this._key(Math.floor(coords[i][0] / this.cellSize), Math.floor(coords[i][1] / this.cellSize));
      const b = this.grid.get(key);
      if (b) b.push(i); else this.grid.set(key, [i]);
    }
  }
  _key(r, c) { return (r + 20000) * 100000 + (c + 20000); }
  query(point, k = 1, distance_upper_bound = Infinity) {
    const coords = this.coords, p0 = point[0], p1 = point[1];
    const rSq = distance_upper_bound === Infinity ? Infinity : distance_upper_bound * distance_upper_bound;
    const kk = Math.max(1, k);
    const bd = [], bi = []; // ascending by squared distance, at most kk entries
    const offer = (idx) => {
      const c = coords[idx], dl = p0 - c[0], dn = p1 - c[1], d2 = dl * dl + dn * dn;
      if (d2 > rSq) return;
      const n = bd.length;
      if (n >= kk && d2 >= bd[n - 1]) return;
      let j = n < kk ? n : n - 1;
      while (j > 0 && bd[j - 1] > d2) { if (j < kk) { bd[j] = bd[j - 1]; bi[j] = bi[j - 1]; } j--; }
      bd[j] = d2; bi[j] = idx;
    };
    if (distance_upper_bound === Infinity) {
      for (let i = 0; i < coords.length; i++) offer(i);
    } else {
      const rC = Math.floor(p0 / this.cellSize), cC = Math.floor(p1 / this.cellSize);
      const rad = Math.ceil(distance_upper_bound / this.cellSize);
      for (let r = rC - rad; r <= rC + rad; r++) {
        for (let c = cC - rad; c <= cC + rad; c++) {
          const bucket = this.grid.get(this._key(r, c));
          if (bucket) for (let i = 0; i < bucket.length; i++) offer(bucket[i]);
        }
      }
    }
    if (k === 1) return bd.length ? [[Math.sqrt(bd[0])], [bi[0]]] : [[Infinity], [-1]];
    return [bd.map(Math.sqrt), bi];
  }
}

// Original implementation, kept only as the validation reference for KDTree.
class KDTreeReference {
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

function makeRouteKey(origin, destination, draft, vesselName = 'Unknown') {
  // Validasi mutlak: Jika draft kosong, hentikan program!
  if (!draft || isNaN(parseFloat(draft))) {
    throw new Error(`[Sistem Terkunci] Draft eksak kapal belum dikirimkan untuk rute ${origin} ke ${destination}.`);
  }
  
  const draftVal = parseFloat(draft).toFixed(2);
  // Simpan dalam bentuk Plaintext agar terbaca di DB
  return `${origin}|${destination}|${vesselName}|${draftVal}`;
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

    // DYNAMIC DEPTH: tambahkan wave HANYA jika titik berada di dalam zona IHO (laut lepas)
    const effectiveLimit = waveAdj > 0 ? getDynamicSafeD(sLat, sLon, limit_depth, waveAdj) : limit_depth;
    if (getElevationClean(win, r, c) > effectiveLimit) return false;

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

// Bidirectional A* (Ikeda/Pohl average potential). Graph edges are symmetric and weights >= haversine NM,
// so the heuristic is consistent and the returned path is optimal.
function bidirectional_astar_path(G_nodes, G_edges, source, target, heuristic) {
  if (source === target) return [source];
  const hs = (n) => heuristic(G_nodes[n], G_nodes[source]);
  const ht = (n) => heuristic(G_nodes[n], G_nodes[target]);
  const pf = (n) => 0.5 * (ht(n) - hs(n));
  const dist = [new Map([[source, 0]]), new Map([[target, 0]])];
  const parent = [new Map(), new Map()];
  const closed = [new Set(), new Set()];
  const heaps = [new MinHeap(), new MinHeap()];
  heaps[0].push(pf(source), 0, source, null);
  heaps[1].push(-pf(target), 0, target, null);
  let mu = Infinity, meet = null;

  while (heaps[0].size && heaps[1].size) {
    // Sum of both frontier keys lower-bounds any s-t path not yet found; stop when it cannot beat mu.
    if (heaps[0].h[0].priority + heaps[1].h[0].priority >= mu - 1e-9) break;
    const dir = heaps[0].h[0].priority <= heaps[1].h[0].priority ? 0 : 1;
    const other = 1 - dir;
    const { cost, item: u } = heaps[dir].pop();
    if (closed[dir].has(u)) continue;
    closed[dir].add(u);
    for (const e of G_edges.get(u) || []) {
      const v = e.ni;
      const nc = cost + e.w;
      if (closed[dir].has(v) && dist[dir].get(v) <= nc) continue;
      if (!dist[dir].has(v) || nc < dist[dir].get(v)) {
        dist[dir].set(v, nc);
        parent[dir].set(v, u);
        heaps[dir].push(dir === 0 ? nc + pf(v) : nc - pf(v), nc, v, null);
      }
      if (dist[other].has(v) && nc + dist[other].get(v) < mu) { mu = nc + dist[other].get(v); meet = v; }
    }
  }
  if (meet === null) return null;
  const fwd = [];
  for (let n = meet; n !== undefined; n = parent[0].get(n)) fwd.push(n);
  fwd.reverse();
  for (let n = parent[1].get(meet); n !== undefined; n = parent[1].get(n)) fwd.push(n);
  return fwd;
}

function live_astar_path(G_nodes, G_edges, source, target, heuristic) {
  const queue = new MinHeap();
  queue.push(0, 0, source, [source]);
  const visited = new Set();
  
  const start_time = Date.now();
  const start_dist = heuristic(G_nodes[source], G_nodes[target]);
  let nodes_explored = 0;

  process.stdout.write(`        🧭 Memulai inisiasi AI Navigasi...\r`);

  while (queue.size) {
    const { cost, item: curr, path } = queue.pop();
    if (visited.has(curr)) continue;
    visited.add(curr);
    nodes_explored++;

    if (nodes_explored % 100 === 0) {
      const curr_dist = heuristic(G_nodes[curr], G_nodes[target]);
      const pct = Math.max(0.0, Math.min(99.9, 100.0 - (curr_dist / start_dist * 100.0)));
      const elapsed = (Date.now() - start_time) / 1000;
      process.stdout.write(`        🧭 Navigasi AI: ${pct.toFixed(1)}% Selesai | Titik Diproses: ${nodes_explored} | Waktu: ${elapsed.toFixed(1)}s          \r`);
    }

    if (curr === target) {
      const elapsed = (Date.now() - start_time) / 1000;
      console.log(`        🧭 Navigasi AI: 100.0% Selesai | Titik Diproses: ${nodes_explored} | Berhasil dalam ${elapsed.toFixed(1)}s          `);
      return path;
    }

    const neighbors = G_edges.get(curr) || [];
    for (const neighbor of neighbors) {
      if (!visited.has(neighbor.ni)) {
        const new_cost = cost + neighbor.w;
        const priority = new_cost + (1.5 * heuristic(G_nodes[neighbor.ni], G_nodes[target]));
        queue.push(priority, new_cost, neighbor.ni, [...path, neighbor.ni]);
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
async function calculate_access_and_jetty(pt_name, pt_pos, win, weatherCacheByZone, baseSafeD, maxJettyM = 0) {
  if (baseSafeD === undefined || baseSafeD === null) {
    throw new Error(`[Sistem Terkunci] Pengecekan akses pelabuhan ${pt_name} gagal karena kedalaman dinamis kapal (baseSafeD) tidak dikirim!`);
  }

  console.log(`  🏗️ Menganalisis akses pesisir untuk [${pt_name}] di koordinat ${pt_pos[0].toFixed(4)}, ${pt_pos[1].toFixed(4)}`);

  // Ekstrak waveAdj: full 1.0× tinggi ombak (tanpa pengali 0.5)
  const waveAdj = extractMaxWave(weatherCacheByZone);

  // PORT_SAFE_DEPTH = effective safe depth DI TITIK LOKASI INI (untuk referensi log/return)
  const PORT_SAFE_DEPTH = getDynamicSafeD(pt_pos[0], pt_pos[1], baseSafeD, waveAdj);

  // 1. Pemetaan Area Laut Dalam (Validasi Anti-Terkurung via BFS / Connected Components)
  // isDeep sekarang DINAMIS per-piksel: tergantung apakah piksel berada di zona IHO atau tidak
  const numPixels = win.width * win.height;
  const isDeep = new Uint8Array(numPixels);
  for (let i = 0; i < numPixels; i++) {
    if (win.data[i] !== 9999) {
      const row = Math.floor(i / win.width);
      const col = i % win.width;
      const pixLat = win.latStart + row * win.latStep;
      const pixLon = win.lonStart + col * win.lonStep;
      // Kondisi A: dalam IHO zone → safeD lebih ketat (tambah wave)
      // Kondisi B: di luar IHO zone → safeD murni draft + UKC
      const pixSafeD = getDynamicSafeD(pixLat, pixLon, baseSafeD, waveAdj);
      if (win.data[i] <= pixSafeD) isDeep[i] = 1;
    }
  }

  const componentLabels = new Int32Array(numPixels);
  let currentLabel = 1;
  const oceanLabels = new Set(); // <-- KUNCI PERBAIKAN: Menyimpan BANYAK lautan, bukan cuma 1
  const q = new Int32Array(numPixels);

  for (let i = 0; i < numPixels; i++) {
    if (isDeep[i] === 1 && componentLabels[i] === 0) {
      let size = 0;
      let touchesBorder = false; // <-- Deteksi apakah laut ini terhubung ke samudera luar
      q[0] = i;
      componentLabels[i] = currentLabel;
      let head = 0, tail = 1;
      
      while (head < tail) {
        const curr = q[head++];
        size++;
        const r = Math.floor(curr / win.width);
        const c = curr % win.width;
        
        // Jika menyentuh batas tepi peta, ini dipastikan bukan "danau terkurung"
        if (r === 0 || r === win.height - 1 || c === 0 || c === win.width - 1) {
            touchesBorder = true;
        }
        
        // BFS 8-Arah (Diagonal) untuk mencegah buntu di selat sempit/miring
        for (let dr = -1; dr <= 1; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = r + dr, nc = c + dc;
            if (nr >= 0 && nr < win.height && nc >= 0 && nc < win.width) {
              const n = nr * win.width + nc;
              if (isDeep[n] && !componentLabels[n]) {
                componentLabels[n] = currentLabel;
                q[tail++] = n;
              }
            }
          }
        }
      }
      
      // Jika lautan menyentuh pinggir peta ATAU ukurannya super masif, masukkan ke daftar Laut Valid
      if (touchesBorder || size > (numPixels * 0.05)) {
        oceanLabels.add(currentLabel);
      }
      currentLabel++;
    }
  }

  // Ekstraksi Koordinat Murni dari Seluruh Laut Valid
  const ocean_coords = [];
  for (let r = 0; r < win.height; r++) {
    for (let c = 0; c < win.width; c++) {
      if (oceanLabels.has(componentLabels[r * win.width + c])) {
        
        const lat = win.latStart + r * win.latStep;
        const lon = win.lonStart + c * win.lonStep;
        
        // Pembatas radius pencarian agar komputasi kilat (Radius 2 derajat / ~220 KM)
        if (Math.abs(lat - pt_pos[0]) > 2 || Math.abs(lon - pt_pos[1]) > 2) continue;
        
        ocean_coords.push([lat, lon, win.data[r * win.width + c]]);
      }
    }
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
    
    // 🚀 UPGRADE 1: Radar 360 Derajat. Evaluasi 1500 titik terdekat untuk menemukan selat/alur tersembunyi.
    const [d_degs, idxs] = tree.query(pt_pos, Math.min(1500, ocean_coords.length));
    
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
      
      // Resolusi ray-casting super tinggi (tiap ~20 meter)
      const steps = Math.max(20, Math.trunc(c_dist_km * 50)); 
      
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
      
      // 🚀 UPGRADE 3: Penalti Ekstrem. Membelah daratan dihukum 1x lipat lebih mahal daripada pipa laut.
      const penalty = (c_land_m * 1) + c_water_m;
      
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
    console.log(`      🌊 Dynamic Depth (titik forecast terdekat) → effectiveSafeD=${PORT_SAFE_DEPTH.toFixed(2)}m`);
  }
  
  return { berthLat, berthLon, berthDepth, landKm: land_km, jettyM: jetty_m, safeD: PORT_SAFE_DEPTH, maxJettyExceeded };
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
async function run_spatial_core(cu, cv, baseSafeD, waveAdj, win, isBatnas, u, v) {
  const dist_nm_total_log = geodesic_nm(cu, cv); 
  const lat_step_abs = Math.abs(win.latStep);
  const lon_step_abs = Math.abs(win.lonStep);

  console.log(`   --------------------------------------------------------`);
  console.log(`   🚦 Memproses Rute: ${u} <--> ${v} (Jarak Lurus: ${dist_nm_total_log.toFixed(1)} NM)`);

  let auto_waypoints = [];
  
  // =========================================================================
  // STRICT MACRO SATELLITE
  // =========================================================================
  if (isBatnas && dist_nm_total_log > 150.0) {
    const stride_r = Math.max(1, Math.trunc(0.025 / lat_step_abs));
    const stride_c = Math.max(1, Math.trunc(0.025 / lon_step_abs));
    const rA = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((cu[0] - win.latStart) / win.latStep))));
    const cA = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((cu[1] - win.lonStart) / win.lonStep))));
    const rB = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((cv[0] - win.latStart) / win.latStep))));
    const cB = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((cv[1] - win.lonStart) / win.lonStep))));

    const queue_macro = new MinHeap();
    const visited_macro = new Set();
    queue_macro.push(0, 0, `${rA},${cA}`, [[rA, cA]]);
    
    while(queue_macro.size) {
      const { cost, item, path } = queue_macro.pop();
      if (visited_macro.has(item)) continue; visited_macro.add(item);
      const [r, c] = item.split(',').map(Number);

      if (Math.abs(r - rB) <= stride_r * 3 && Math.abs(c - cB) <= stride_c * 3) {
        path.push([rB, cB]);
        const step_size = Math.max(5, Math.trunc(0.83 / (stride_r * lat_step_abs)));
        for (let i = step_size; i < path.length - 1; i += step_size) {
          auto_waypoints.push([win.latStart + path[i][0] * win.latStep, win.lonStart + path[i][1] * win.lonStep]);
        }
        console.log(`      ✅ Satelit Makro memetakan ${auto_waypoints.length} Titik Transit Ultra-Presisi!          `);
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
          if (!visited_macro.has(`${nr},${nc}`)) {
            const elev_next = getElevationClean(win, nr, nc);
            const ptR = [win.latStart + r * win.latStep, win.lonStart + c * win.lonStep];
            const ptNr = [win.latStart + nr * win.latStep, win.lonStart + nc * win.lonStep];
            
            // STRICT AUDIT: Satelit makro wajib mematuhi baseSafeD dan koridor tembus lurus (dynamic depth)
            if (elev_next <= baseSafeD && fast_safe_corridor_numpy(ptR, ptNr, win, baseSafeD, 0, isBatnas, waveAdj)) {
              const penalty = 1.0;
              const ncost = cost + (Math.sqrt(dr*dr + dc*dc) * penalty);
              const heuristic = Math.sqrt((nr - rB)**2 + (nc - cB)**2);
              queue_macro.push(ncost + heuristic, ncost, `${nr},${nc}`, [...path, [nr, nc]]);
            }
          }
        }
      }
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

    while (pad_iter <= 15.0 && !success_micro) {
      const min_lat_iter = Math.min(p_start[0], p_end[0]) - pad_iter, max_lat_iter = Math.max(p_start[0], p_end[0]) + pad_iter;
      const min_lon_iter = Math.min(p_start[1], p_end[1]) - pad_iter, max_lon_iter = Math.max(p_start[1], p_end[1]) + pad_iter;
      
      const idx1 = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((max_lat_iter - win.latStart) / win.latStep))));
      const idx2 = Math.trunc(Math.max(0, Math.min(win.height-1, pyRound((min_lat_iter - win.latStart) / win.latStep))));
      const y_min_idx = Math.min(idx1, idx2), y_max_idx = Math.max(idx1, idx2);
      
      const idx3 = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((min_lon_iter - win.lonStart) / win.lonStep))));
      const idx4 = Math.trunc(Math.max(0, Math.min(win.width-1, pyRound((max_lon_iter - win.lonStart) / win.lonStep))));
      const x_min_idx = Math.min(idx3, idx4), x_max_idx = Math.max(idx3, idx4);

      const B_cells = 10 * c_factor;
      const final_coords = [];

      for (let bi = y_min_idx; bi < y_max_idx; bi += B_cells) {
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

      const valid_nodes = [];
      const G_nodes = {};
      const seen = new Set();
      let nodeIdx = 0;
      let realSi = -1;
      let realEi = -1;

      for (let i = 0; i < final_coords.length; i++) {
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
      const tree_grid = new KDTree(valid_nodes.map(n => G_nodes[n.i]));
      const max_jump_deg = B_cells * Math.max(lat_step_abs, lon_step_abs) * 3.5;

      for (let a = 0; a < valid_nodes.length; a++) {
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
            G_edges.get(nA.i).push({ ni: nB.i, w: d_nm * penalty });
            if (!G_edges.has(nB.i)) G_edges.set(nB.i, []);
            G_edges.get(nB.i).push({ ni: nA.i, w: d_nm * penalty });
          }
        }
      }

      for (const vi of [realSi, realEi]) {
        if (vi === -1) continue;
        if (!G_edges.has(vi)) G_edges.set(vi, []);
        const [dists, indices] = tree_grid.query(G_nodes[vi], 500, Infinity);
        let conn = 0;
        let d_vi = 1.0;
        for (let k = 0; k < valid_nodes.length; k++) if (valid_nodes[k].i === vi) { d_vi = valid_nodes[k].danger; break; }
        
        for (let j = 0; j < indices.length; j++) {
          const nB = valid_nodes[indices[j]];
          if (vi === nB.i) continue;
          
          const pt_A = G_nodes[vi], pt_B = G_nodes[nB.i];

          // STRICT AUDIT: Menghubungkan Terminal (Pusat ke Edge) dgn dynamic safeD
          if (fast_safe_corridor_numpy(pt_A, pt_B, win, baseSafeD, 1, isBatnas, waveAdj)) {
            const w = fast_nm_dist(pt_A, pt_B);
            const penalty = Math.max(d_vi, nB.danger);

            G_edges.get(vi).push({ ni: nB.i, w: w * penalty });
            if (!G_edges.has(nB.i)) G_edges.set(nB.i, []);
            G_edges.get(nB.i).push({ ni: vi, w: w * penalty });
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
                   const penalty = Math.max(d_vi, nB.danger);

                   G_edges.get(vi).push({ ni: nB.i, w: w * penalty });
                   if (!G_edges.has(nB.i)) G_edges.set(nB.i, []);
                   G_edges.get(nB.i).push({ ni: vi, w: w * penalty });
                   if (++conn >= 3) break; 
               }
            }
          }
        }
      }

      const heuristic_dist = (n1_pt, n2_pt) => fast_nm_dist(n1_pt, n2_pt);
      const raw_path = bidirectional_astar_path(G_nodes, G_edges, realSi, realEi, heuristic_dist);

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

async function computeRoute(origin, destination, options = {}) {
  if (!options.draft || isNaN(parseFloat(options.draft))) {
     throw new Error(`[A* Engine Stop] Proses rute spasial ditolak. Parameter 'draft' kapal WAJIB diinput!`);
  }
  // Rute dihitung per kelas draft 0.5 m (pembulatan ke atas = konservatif), dipakai bersama semua kapal sekelas.
  if (!options.forceRecompute && !options._classed && process.env.ROUTE_DRAFT_CLASS !== '0') {
    const classDraft = Math.ceil(parseFloat(options.draft) * 2) / 2;
    const shared = await computeRoute(origin, destination, { ...options, draft: classDraft, vesselName: 'CLASS', vesselId: null, _classed: true });
    return { ...shared, vesselName: options.vesselName || null, vesselId: options.vesselId || null, draft: parseFloat(options.draft), draftClass: classDraft };
  }
  const vesselDraft = parseFloat(options.draft);
  const key = makeRouteKey(origin.name || `${origin.lat},${origin.lon}`, destination.name || `${destination.lat},${destination.lon}`, vesselDraft, options.vesselName);
  // Cek apakah rute sedang diproses server lain
  if (!options.forceRecompute && _pendingRoutes.has(key)) return _pendingRoutes.get(key);
  // ⚡ [TAMBAHKAN BLOK INI] MEMBACA CACHE DARI DATABASE POSTGRESQL ⚡
  if (!options.forceRecompute) {
    try {
      const cachedRoute = await prisma.spatialRouteCache.findUnique({ where: { routeKey: key } });
      if (cachedRoute && cachedRoute.waypoints && cachedRoute.waypoints.length > 0) {
        console.log(`      ⚡ CACHE DITEMUKAN | Memuat Rute: ${origin.name || 'Origin'} <--> ${destination.name || 'Dest'} dalam 0.0s`);
        return { ...cachedRoute, status: cachedRoute.maxDepth <= cachedRoute.safeDepth ? 'Aman' : 'Rawan Kandas', fromCache: true };
      }
    } catch (e) {
      console.error('[Cache Error] Gagal membaca rute dari database:', e.message);
    }
  }
  // ⚡ [AKHIR BLOK TAMBAHAN] ⚡
  let _res, _rej; const _def = new Promise((r, j) => { _res = r; _rej = j; });
  if (!options.forceRecompute) _pendingRoutes.set(key, _def);
  try {
    const pad = options.bathyEngine === 'batnas' ? 3.0 : 1.0; 
    
    const win = options.bathyEngine === 'batnas'
      ? await getBatnas(Math.min(origin.lat, destination.lat) - pad, Math.max(origin.lat, destination.lat) + pad, Math.min(origin.lon, destination.lon) - pad, Math.max(origin.lon, destination.lon) + pad)
      : await getGebco(Math.min(origin.lat, destination.lat) - pad, Math.max(origin.lat, destination.lat) + pad, Math.min(origin.lon, destination.lon) - pad, Math.max(origin.lon, destination.lon) + pad);

    if (!win) throw new Error(`Data bathymetri gagal dimuat untuk rute ini.`);

    for (let i = 0; i < win.data.length; i++) {
      if (win.data[i] > 8000 || win.data[i] < -11000 || isNaN(win.data[i])) {
        win.data[i] = -9999; 
      }
    }

    const routeField = options.weatherCacheByZone?.field || null;
    let route_max_wave = 0;
    if (routeField) {
       // field present: depth penalty is looked up per point; this value only switches the penalty on
       route_max_wave = 1e-6;
    } else if (options.weatherCacheByZone) {
       for (const z of Object.values(options.weatherCacheByZone)) {
           route_max_wave = Math.max(route_max_wave, z.wave || 0);
       }
    }
    
    // Hitung Under Keel Clearance (10%) langsung dari draft eksak kapal
    const ukcDynamic = vesselDraft * 0.10;
    // baseSafeD: murni draft + UKC, tanpa wave (digunakan untuk A* node eligibility & luar zona IHO)
    const baseSafeD = -(vesselDraft + ukcDynamic);
    // waveAdj: full 1.0× tinggi ombak (tanpa pengali 0.5) — hanya diterapkan di dalam zona IHO
    const waveAdj = route_max_wave;

    console.log(`\n🕸️ MERAKIT JARINGAN NAVIGASI (${routeField ? 'DEPTH DINAMIS PER TITIK FORECAST' : 'DEPTH DINAMIS'})...`);
    console.log(`   ⚓ DRAFT KAPAL AKTIF (DINAMIS): ${vesselDraft.toFixed(1)}m | UKC (10%): ${ukcDynamic.toFixed(2)}m | baseSafeD: ${baseSafeD.toFixed(2)}m`);
    console.log(`   📐 PANJANG KAPAL (LPP) MAKSIMAL  : ${MAX_LPP.toFixed(1)}m`);
    console.log(`\n   🏗️  MENGKALKULASI AKSES PESISIR (DARAT -> PANTAI -> JETTY/KERUK)...`);
    const bOrig = await fieldCtx.run({ field: routeField }, () => calculate_access_and_jetty(origin.name || 'Origin', [origin.lat, origin.lon], win, options.weatherCacheByZone, baseSafeD));
    const bDest = await fieldCtx.run({ field: routeField }, () => calculate_access_and_jetty(destination.name || 'Dest', [destination.lat, destination.lon], win, options.weatherCacheByZone, baseSafeD));

    console.log(`\n   🗺️ MEMULAI KALKULASI RUTE (BIDIRECTIONAL A*)...`);
    
    let routeResult = await fieldCtx.run({ field: routeField }, () => run_spatial_core([bOrig.berthLat, bOrig.berthLon], [bDest.berthLat, bDest.berthLon], baseSafeD, waveAdj, win, options.bathyEngine === 'batnas', origin.name || 'Origin', destination.name || 'Dest'));

    if (!routeResult || routeResult.waypoints.length < 2) {
        console.log(`      ⚠️ RUTE ALAMI BUNTU: Tidak ada jalur murni air yang memenuhi syarat kedalaman baseSafeD=${baseSafeD.toFixed(1)}m.`);
        console.log(`      ⚠️ Mengirimkan data kosong agar rute dicoret dari sistem.`);
        routeResult = { waypoints: [], distanceNm: -1.0 }; 
    }

    let mn = Infinity, mx = -Infinity;
    for (const pt of routeResult.waypoints) {
      const r = Math.round((pt[0]-win.latStart)/win.latStep), c = Math.round((pt[1]-win.lonStart)/win.lonStep);
      const d = getElevationClean(win, r, c);
      if (d !== 9999) { mn = Math.min(mn, d); mx = Math.max(mx, d); }
    }

    const finalSafeD_base = baseSafeD - waveAdj;
    let finalSafeD = finalSafeD_base;
    if (routeField && routeResult.waypoints.length) {
      let rw = 0;
      for (let i = 0; i < routeResult.waypoints.length; i += 3) rw = Math.max(rw, routeField.waveAt(routeResult.waypoints[i][0], routeResult.waypoints[i][1]));
      finalSafeD = baseSafeD - rw;
    }

    // Forecast points (not IHO zones) that the route passes
    const exactZones = new Set();
    if (routeField) {
      for (let i = 0; i < routeResult.waypoints.length; i += 5) {
        const rg = routeField.regionAt(routeResult.waypoints[i][0], routeResult.waypoints[i][1]);
        if (rg) exactZones.add(rg);
      }
    } else if (routeResult.waypoints && routeResult.waypoints.length > 0) {
      // Kita ambil sampel setiap 5 titik agar proses komputasi tetap kilat
      for (let i = 0; i < routeResult.waypoints.length; i += 5) {
        const pt = routeResult.waypoints[i];
        try {
          const zone = await ihoSvc.getActiveZone(pt[0], pt[1]);
          if (zone) exactZones.add(zone);
        } catch (e) {}
      }
      // Pastikan titik pelabuhan tujuan (terakhir) juga selalu terdata
      const lastPt = routeResult.waypoints[routeResult.waypoints.length - 1];
      try {
        const zone = await ihoSvc.getActiveZone(lastPt[0], lastPt[1]);
        if (zone) exactZones.add(zone);
      } catch (e) {}
    }
    const weatherZones = Array.from(exactZones);

    const status = (mx <= finalSafeD) ? 'Aman' : 'Rawan Kandas';
    const dbRecord = {
      routeKey: key, origin: origin.name, destination: destination.name,
      vesselId: options.vesselId || null,
      vesselName: options.vesselName || null,
      draft: vesselDraft,
      waypoints: routeResult.waypoints, 
      distanceNm: parseFloat(routeResult.distanceNm.toFixed(3)), // Ubah ke 3
      minDepth: mn === Infinity ? 0 : parseFloat(mn.toFixed(3)), // Ubah ke 3
      maxDepth: mx === -Infinity ? 0 : parseFloat(mx.toFixed(3)), // Ubah ke 3
      engineUsed: options.bathyEngine,
      safeDepth: parseFloat(finalSafeD.toFixed(3)), // Ubah ke 3
      weatherZones,
      berthOrigin: bOrig,
      berthDest: bDest
    };

    try { 
      await prisma.spatialRouteCache.upsert({ where: { routeKey: key }, update: dbRecord, create: dbRecord }); 
      
      // ⚡ SIMPAN KE JETTY BERTH REPORT DENGAN SKEMA BARU: NamaLokasi|NamaKapal|Draft ⚡
      if (bOrig) {
        const jKey = `${origin.name}|${options.vesselName || 'Unknown'}|${parseFloat(vesselDraft).toFixed(2)}`;
        const jOrig = {
          cacheKey: jKey, locationName: origin.name, vesselName: options.vesselName || 'Unknown', draft: vesselDraft, weatherZones: weatherZones,
          origLat: origin.lat, origLon: origin.lon, shoreLat: origin.lat, shoreLon: origin.lon,
          berthLat: bOrig.berthLat, berthLon: bOrig.berthLon, landKm: parseFloat(bOrig.landKm.toFixed(3)), jettyM: parseFloat(bOrig.jettyM.toFixed(3)),
          berthDepth: parseFloat(bOrig.berthDepth.toFixed(3)), safeDepth: parseFloat(bOrig.safeD.toFixed(3)), status, engineUsed: options.bathyEngine
        };
        await prisma.jettyBerthReport.upsert({ where: { cacheKey: jKey }, update: jOrig, create: jOrig });
      }
      if (bDest) {
        const jKey = `${destination.name}|${options.vesselName || 'Unknown'}|${parseFloat(vesselDraft).toFixed(2)}`;
        const jDest = {
          cacheKey: jKey, locationName: destination.name, vesselName: options.vesselName || 'Unknown', draft: vesselDraft, weatherZones: weatherZones,
          origLat: destination.lat, origLon: destination.lon, shoreLat: destination.lat, shoreLon: destination.lon,
          berthLat: bDest.berthLat, berthLon: bDest.berthLon, landKm: parseFloat(bDest.landKm.toFixed(3)), jettyM: parseFloat(bDest.jettyM.toFixed(3)),
          berthDepth: parseFloat(bDest.berthDepth.toFixed(3)), safeDepth: parseFloat(bDest.safeD.toFixed(3)), status, engineUsed: options.bathyEngine
        };
        await prisma.jettyBerthReport.upsert({ where: { cacheKey: jKey }, update: jDest, create: jDest });
      }
    } catch (e) { console.error('[SpatialRoute] DB upsert error:', e.message); }

    const res = { ...dbRecord, status, fromCache: false };
    if (_res) _res(res); return res;
  } catch (e) {
    if (_rej) _rej(e); throw e;
  } finally {
    if (!options.forceRecompute) _pendingRoutes.delete(key);
  }
}

async function computeJettyReport(locationName, lat, lon, options = {}) {
  // Validasi Mutlak
  if (!options.draft || isNaN(parseFloat(options.draft))) {
     throw new Error(`[Jetty Report] Gagal! Anda harus mengirimkan parameter options.draft dari kapal yang diuji.`);
  }
  
  const vesselDraft = parseFloat(options.draft);
  // baseSafeD = murni draft + UKC 10%, tanpa wave
  const jettySafeD = -(vesselDraft + (vesselDraft * 0.10));
  // maxJettyM: batasan panjang jetty dari opsi (0 = tidak ada batasan)
  const jettyMaxM = typeof options.maxJettyM === 'number' && options.maxJettyM > 0 ? options.maxJettyM : 0;

  // ⚡ [TAMBAHKAN BLOK INI] MEMBACA CACHE PELABUHAN ⚡
  if (!options.forceRecompute) {
    try {
      const cachedJetty = await prisma.jettyBerthReport.findFirst({ where: { locationName } });
      if (cachedJetty) {
        return { ...cachedJetty, landM: parseFloat((cachedJetty.landKm * 1000).toFixed(0)), fromCache: true };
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

  if (!win) return { locationName, origLat: lat, origLon: lon, shoreLat: lat, shoreLon: lon, berthLat: lat, berthLon: lon, landKm: 0, jettyM: 0, berthDepth: 0, engineUsed: 'none' };

  for (let i = 0; i < win.data.length; i++) {
    if (win.data[i] > 8000 || win.data[i] < -11000 || isNaN(win.data[i])) win.data[i] = -9999;
  }

  // calculate_access_and_jetty sekarang menerima baseSafeD (tanpa wave) dan maxJettyM
  // Wave adjustment dihitung internal berdasarkan weatherCacheByZone + zona IHO
  const berth = await calculate_access_and_jetty(locationName, [lat, lon], win, options.weatherCacheByZone, jettySafeD, jettyMaxM);

  const safeDepth = parseFloat(berth.safeD.toFixed(1));
  const berthStatus = berth.berthDepth <= berth.safeD ? 'Aman' : 'Rawan Kandas';
  
  const dbReport = {
    cacheKey: `${locationName}_${safeDepth}`,
    locationName, origLat: lat, origLon: lon, shoreLat: lat, shoreLon: lon,
    berthLat: berth.berthLat, berthLon: berth.berthLon,
    landKm: parseFloat(berth.landKm.toFixed(3)),
    jettyM: parseFloat(berth.jettyM.toFixed(3)),
    berthDepth: parseFloat(berth.berthDepth.toFixed(3)),
    safeDepth: parseFloat(safeDepth.toFixed(3)),
    status: berthStatus,
    engineUsed: options.bathyEngine
  };

  try { await prisma.jettyBerthReport.upsert({ where: { cacheKey: dbReport.cacheKey }, update: dbReport, create: dbReport }); } catch (e) { console.error('[JettyReport] DB upsert error:', e.message); }

  // Jika maxJettyM ditentukan tapi tidak ada kandidat yang memenuhi,
  // tambahkan pesan informasi bahwa sistem otomatis memilih titik terbaik tanpa batasan
  const extra = {};
  if (jettyMaxM > 0 && berth.maxJettyExceeded) {
    extra.info = `Tidak ada titik sandar yang memenuhi batas panjang jetty ${jettyMaxM}m. ` +
      `Sistem otomatis menentukan titik sandar optimal (panjang jetty: ${parseFloat(berth.jettyM.toFixed(0))}m).`;
    extra.maxJettyExceeded = true;
    extra.maxJettyMRequested = jettyMaxM;
  }
  
  return { ...dbReport, landM: parseFloat((berth.landKm * 1000).toFixed(3)), ...extra };
}

// ─────────────────────────────────────────────────────────────────────────────
// 7. ENGINE VOYAGE & ORU DYNAMIC
// ─────────────────────────────────────────────────────────────────────────────
async function computeDynamicVoyageHours(waypoints, vessel, weatherCacheByZone) {
  if (!waypoints || waypoints.length < 2) return 0;
  const field = weatherCacheByZone?.field;
  let totalHours = 0;
  let lastW = -1, lastV = -1, lastSpd = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    const [l1, o1] = waypoints[i], [l2, o2] = waypoints[i + 1];
    const d = fast_nm_dist([l1, o1], [l2, o2]);
    let wave = 0, wind = 0;
    if (field) {
      const s = field.sample((l1 + l2) / 2, (o1 + o2) / 2, totalHours);
      wave = s.wave; wind = s.windKt;
    } else {
      const zone = await ihoSvc.getActiveZone((l1 + l2) / 2, (o1 + o2) / 2);
      const wx = (zone && weatherCacheByZone && weatherCacheByZone[zone]) || { wave: 0, wind: 0 };
      wave = wx.wave || 0; wind = wx.wind || 0;
    }
    if (wave !== lastW || wind !== lastV) { lastSpd = calcSpeedLoss(vessel, wave, wind); lastW = wave; lastV = wind; }
    totalHours += d / lastSpd;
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

async function computeWeatherLegReport(legs, vessel, weatherCacheByZone) {
  const results = [];
  try {
    for (const { origin, destination, waypoints } of legs) {
      if (!waypoints || waypoints.length < 2) continue;
      const zonesSet = new Set();
      let totalDist = 0, totalHours = 0, minSpd = Infinity;
      
      console.log(`\n   📊 LOG KECEPATAN KAPAL: ${origin} ➔ ${destination}`);
      
      // 🚨 CEK PERTAMA: Apakah data Kapal ada?
      if (!vessel || vessel.speedKnot === undefined) {
        throw new Error("Data kapal (vessel) kosong atau tidak memiliki 'speedKnot'!");
      }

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
          try { zone = await ihoSvc.getActiveZone((l1 + l2) / 2, (o1 + o2) / 2); } catch (_) { }
          wx = (zone && weatherCacheByZone && weatherCacheByZone[zone]) || { wave: 0, wind: 0 };
        }
        
        // 🚨 CEK KEDUA: Apakah fungsi perhitungan ombak ada?
        if (typeof calcSpeedLoss !== 'function') {
           throw new Error("Fungsi 'calcSpeedLoss' HILANG! Pastikan sudah di-require/import di bagian paling atas file.");
        }
        
        const spd = calcSpeedLoss(vessel, wx.wave || 0, wx.wind || 0);
        const zoneName = field ? "titik forecast" : (zone ? zone : "Lautan Normal");

        if (Math.abs(spd - currentSpeed) > (field ? 0.3 : 0.05) || zoneName !== currentZone) {
          if (totalDist > segmentStartDist) {
            const status = currentSpeed < vessel.speedKnot ? '⚠️ Kecepatan Turun' : '✅ Kecepatan Normal';
            const zLabel = currentZone.replace('_', ' ');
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
        const zLabel = currentZone.replace('_', ' ');
        console.log(`      ➤ Jarak ${segmentStartDist.toFixed(0)} - ${totalDist.toFixed(0)} NM: ${status} (${currentSpeed.toFixed(1)} Kts) melintasi ${zLabel}`);
      }

      const avgSpd = totalHours > 0 ? totalDist / totalHours : vessel.speedKnot;
      console.log(`      🏁 RATA-RATA AKHIR: ${avgSpd.toFixed(1)} Kts | TOTAL WAKTU: ${totalHours.toFixed(1)} Jam\n`);

      results.push({ origin, destination, zonesAffected: [...zonesSet], avgSpeedKts: parseFloat(avgSpd.toFixed(2)), minSpeedKts: minSpd === Infinity ? vessel.speedKnot : parseFloat(minSpd.toFixed(2)) });
    }
  } catch (err) {
    // 🔥 Jika terjadi Error, terminal akan teriak warna merah!
    console.error(`\n   ❌ [SYSTEM CRASH] GAGAL MEMPROSES LOG KECEPATAN: ${err.message}\n`);
  }
  return results;
}

// ─────────────────────────────────────────────────────────────────────────────
// MODEL FISIKA: HOLTROP & MENNEN SPEED-LOSS
// ─────────────────────────────────────────────────────────────────────────────
function calcSpeedLoss(vessel, waveH, windKt) {
  const Vs_knot = vessel.speedKnot || vessel.Kecepatan || 14;
  if (waveH === 0 && windKt === 0) return Vs_knot;

  const Vs   = Vs_knot * 0.5144;       // m/s
  const LPP  = vessel.lpp   || vessel.LPP  || 120;
  const B    = vessel.breadth || vessel.B  || 22;
  const T    = vessel.draft  || vessel.T   || 7;
  const D    = vessel.depth  || vessel.D   || 14;
  const withBulb = vessel.withBulb !== undefined ? vessel.withBulb : true;

  const g           = 9.81;
  const rho_sea_ton = 1.025;
  const rho_sea_kg  = 1025.0;
  const rho_air     = 1.225;
  const nu          = 1.18831e-6;

  if (Vs <= 0.1) return Vs_knot;

  const LWL = 1.04 * LPP;
  const Fn  = Vs / Math.sqrt(g * LWL);
  const Cb  = Math.max(0.4, Math.min(0.9, -4.22 + 27.8 * Math.sqrt(Fn) - 39.1 * Fn + 46.6 * Fn ** 3));
  const Cm  = 0.977 + 0.085 * (Cb - 0.60);
  const Cp  = Cb / Cm;
  const CWP = Cb / (0.471 + 0.551 * Cb);

  const lcb_min = 9.7 - (45 * Fn) - 0.8;
  const Vol_Disp = LWL * B * T * Cb;
  const Rn  = LWL * (Vs / nu);
  const Cf0 = 0.075 / (Math.log10(Rn) - 2) ** 2;

  const Lr_L = Math.max(0.01, 1 - Cp + 0.06 * Cp * lcb_min / (4 * Cp - 1));
  const Cp_safe = Math.max(0.01, Math.min(0.99, Cp));
  const k1_base = 0.93 + 0.4871 * 1.0 * Math.pow(B / LPP, 1.0681) * Math.pow(T / LPP, 0.4611) * Math.pow(1 / Lr_L, 0.1216) * Math.pow(LPP ** 3 / Vol_Disp, 0.3649) * Math.pow(1 - Cp_safe, -0.6042);

  const S_main = LWL * (2 * T + B) * Math.sqrt(Cm) * (0.4530 + 0.4425 * Cb - 0.2862 * Cm - 0.003467 * (B / T) + 0.3696 * CWP) + (withBulb ? (2.38 * (0.10 * B * T * Cm) / Cb) : 0);
  const S_tot = S_main + (1.75 * LPP * T) / 100 + 0.6 * Cb * LPP * 0.18 / Math.max(Cb - 0.2, 0.01) * 4;

  const iE_safe = Math.max(0.1, Math.min(89.9, 125.67 * (B / LPP) - 162.25 * Cp ** 2 + 234.32 * Cp ** 3 + 0.1551 * lcb_min ** 3));
  const C11 = 2223105 * Math.pow(B / LPP, 3.7861) * Math.pow(T / B, 1.0796) * Math.pow(90 - iE_safe, -1.3757);

  const m1 = 0.01404 * (LPP / T) - 1.7525 * Math.pow(Vol_Disp, 1 / 3) / LPP - 4.7932 * (B / LPP) - (8.0789 * Cp - 13.8673 * Cp ** 2 + 6.9844 * Cp ** 3);

  const bulbABT = withBulb ? 0.10 * B * T * Cm : 0;
  const r_b = 0.56 * Math.sqrt(bulbABT);
  const h_b = 0.5 * T;
  const i_val = T - h_b - 0.4464 * r_b;
  let C12 = 1.0;
  if (withBulb && r_b > 0 && (r_b + i_val) > 0) C12 = (Math.exp(1.89) * bulbABT * r_b) / (B * T * (r_b + i_val));
  const C13 = 1.0;

  const Rw_W = Math.max(0.0, C11 * C12 * C13 * Math.exp(m1 * Math.pow(Fn, -0.9) + (-1.69385 * 0.4 * Math.exp(-0.034 * Math.pow(Fn, -3.29)) * Math.cos((1.446 * Cp - 0.03 * (LPP / B)) * Math.pow(Fn, -2)))));

  const R_calm_kN = Math.max(0.1, 0.5 * rho_sea_ton * Vs ** 2 * S_tot * (Cf0 * k1_base + (0.006 * Math.pow(LWL + 100, -0.16) - 0.00205)) + Rw_W * (rho_sea_ton * g * Vol_Disp));
  const R_wave_kN = (0.64 * waveH ** 2 * B ** 2 * Cb * rho_sea_kg * g / LPP) / 1000.0;
  const R_wind_kN = (0.5 * rho_air * (LPP * (D - T) + 0.6 * LPP * B) * 0.9 * (windKt * 0.5144) ** 2) / 1000.0;

  const speed_loss_pct = 1 - Math.pow(1 / (1 + (R_wave_kN + R_wind_kN) / R_calm_kN), 1 / 3);
  return Math.max(0.1, Vs_knot - Vs_knot * speed_loss_pct);
}

module.exports = { computeRoute, KDTree, KDTreeReference, computeJettyReport, computeDynamicVoyageHours, computeWeatherLegReport, getDynamicOruCapex, makeRouteKey, fastNm: fast_nm_dist, bidirectional_astar_path, live_astar_path };