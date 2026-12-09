'use strict';
// Layer-2 routing service: coarse BATNAS raster (disk + memory cache), per-draft navigable masks, canonical + single-flight
// route cache, bounded worker pool, bidirectional A*.
const fs = require('fs');
const path = require('path');
const bathy = require('../bathymetryService');
const G = require('./gridRouter');
const { getPool } = require('./workerPool');
const { caches, canonicalKey, LruCache } = require('./infra');
const { haversineNm } = require('./geo');

const CACHE_DIR = path.join(__dirname, '../../data/layered/raster');
const RASTER_VERSION = 'batnas-max-pool-v1';
const rasterCache = new LruCache('raster', 3);
const maskCache = new LruCache('mask', 12);

const snap = (v, step, dir) => (dir < 0 ? Math.floor(v / step) * step : Math.ceil(v / step) * step);

// Coarse "shallowest elevation" raster: max-pooling keeps every shoal/land block blocked (conservative for navigation).
async function loadCoarseRaster(bbox, stride = 6, profiler) {
  const b = { minLat: snap(bbox.minLat, 1, -1), maxLat: snap(bbox.maxLat, 1, 1), minLon: snap(bbox.minLon, 1, -1), maxLon: snap(bbox.maxLon, 1, 1) };
  const id = `${RASTER_VERSION}_${b.minLat}_${b.maxLat}_${b.minLon}_${b.maxLon}_s${stride}`;
  return rasterCache.getOrCompute(id, async () => {
    const file = path.join(CACHE_DIR, `${id}.bin`), metaFile = path.join(CACHE_DIR, `${id}.json`);
    if (fs.existsSync(file) && fs.existsSync(metaFile)) {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      const buf = fs.readFileSync(file);
      if (profiler) profiler.count('raster.diskHit');
      return { ...meta, id, data: new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4) };
    }
    if (profiler) profiler.count('raster.build');
    let out = null, origin = null;
    for (let lat = b.maxLat; lat > b.minLat; lat -= 2) {
      const lo = Math.max(b.minLat, lat - 2);
      const win = await bathy.getBatnas(lo, lat, b.minLon, b.maxLon);
      if (!win) throw new Error('BATNAS window unavailable');
      if (!out) {
        origin = { latStart: win.latStart, lonStart: win.lonStart, latStep: win.latStep, lonStep: win.lonStep };
        const w = Math.ceil(win.width / stride), h = Math.ceil(((b.maxLat - b.minLat) / Math.abs(win.latStep)) / stride) + 1;
        out = { width: w, height: h, data: new Float32Array(w * h).fill(-1e9) };
      }
      const rowOff = Math.round((win.latStart - origin.latStart) / origin.latStep);
      for (let r = 0; r < win.height; r++) {
        const cr = Math.floor((r + rowOff) / stride);
        if (cr >= out.height) break;
        const rowBase = r * win.width, outBase = cr * out.width;
        for (let c = 0; c < win.width; c++) {
          const z = win.data[rowBase + c];
          const v = z < -9000 || z !== z ? 1 : z;
          const cc = (c / stride) | 0;
          if (cc < out.width && v > out.data[outBase + cc]) out.data[outBase + cc] = v;
        }
      }
    }
    const meta = { width: out.width, height: out.height, latStart: origin.latStart, latStep: origin.latStep * stride, lonStart: origin.lonStart, lonStep: origin.lonStep * stride, stride, bbox: b };
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(file, Buffer.from(out.data.buffer));
    fs.writeFileSync(metaFile, JSON.stringify(meta));
    return { ...meta, id, data: out.data };
  });
}

const bboxOf = (points, margin = 0.5) => ({
  minLat: Math.min(...points.map((p) => p.latitude)) - margin, maxLat: Math.max(...points.map((p) => p.latitude)) + margin,
  minLon: Math.min(...points.map((p) => p.longitude)) - margin, maxLon: Math.max(...points.map((p) => p.longitude)) + margin,
});

class Router {
  constructor({ raster, pool = getPool(), ukc = 2 }) { this.raster = raster; this.pool = pool; this.ukc = ukc; }

  grid(draft) {
    const key = `${this.raster.id}|${draft}|${this.ukc}`;
    return maskCache.getOrCompute(key, () => { const g = G.buildGrid(this.raster, { draft, ukc: this.ukc, stride: 1 }); g.lab = G.labelComponents(g); return g; });
  }

  // Canonical key is direction independent, so A->B and B->A share one A* run (OD de-duplication).
  _orient(a, b) {
    const fwd = `${a.latitude.toFixed(4)},${a.longitude.toFixed(4)}` <= `${b.latitude.toFixed(4)},${b.longitude.toFixed(4)}`;
    return { fwd, p: fwd ? a : b, q: fwd ? b : a };
  }

  async route(a, b, draft, { reference = false } = {}) {
    const dKey = Math.ceil(draft * 2) / 2;
    const { fwd, p, q } = this._orient(a, b);
    const key = canonicalKey({ geometry: 'retain-turns-v1', r: this.raster.id, draft: dKey, ukc: this.ukc, p: [p.latitude, p.longitude], q: [q.latitude, q.longitude], reference });
    const res = await caches.route.getOrCompute(key, () => this._solve(p, q, dKey, { reference }));
    if (!res.ok) return res;
    return fwd ? res : { ...res, waypoints: [...res.waypoints].reverse(), startConnector: res.endConnector, endConnector: res.startConnector };
  }

  /**
   * Weather re-route: A* on the same navigable grid but with cells blocked where `blockedAt(lat, lon)` is true
   * (forecast exposure above the vessel's detour limit). The two endpoints stay open (radius `openRadiusCells`).
   * `signature` identifies the exposure field so the result can be cached/de-duplicated.
   */
  async routeAvoiding(a, b, draft, { blockedAt, signature, openRadiusCells = 6 }) {
    const dKey = Math.ceil(draft * 2) / 2;
    const { fwd, p, q } = this._orient(a, b);
    const key = canonicalKey({ geometry: 'weather-avoid-v1', r: this.raster.id, draft: dKey, ukc: this.ukc, p: [p.latitude, p.longitude], q: [q.latitude, q.longitude], avoid: signature });
    const res = await caches.route.getOrCompute(key, () => this._solve(p, q, dKey, { blockedAt, openRadiusCells }));
    if (!res.ok) return res;
    return fwd ? res : { ...res, waypoints: [...res.waypoints].reverse(), startConnector: res.endConnector, endConnector: res.startConnector };
  }

  async _solve(p, q, dKey, { reference = false, blockedAt = null, openRadiusCells = 6 } = {}) {
    const t0 = Date.now();
    const grid = await this.grid(dKey);
    const inside = (location) => {
      const row = (location.latitude - grid.latStart) / grid.latStep;
      const col = (location.longitude - grid.lonStart) / grid.lonStep;
      return Number.isFinite(row) && Number.isFinite(col) && row >= 0 && row < grid.height && col >= 0 && col < grid.width;
    };
    if (!inside(p) || !inside(q)) return { ok: false, reason: 'endpoint outside raster' };
    const s = G.snapToWater(grid, G.latLonToCell(grid, p.latitude, p.longitude), 120, grid.lab), t = G.snapToWater(grid, G.latLonToCell(grid, q.latitude, q.longitude), 120, grid.lab);
    if (!s || !t) return { ok: false, reason: 'endpoint cannot be snapped to navigable water' };
    let mask = grid.mask;
    let blockedCells = 0;
    if (typeof blockedAt === 'function') {
      mask = new Uint8Array(grid.mask);
      for (let i = 0; i < mask.length; i++) {
        if (!mask[i]) continue;
        const [lat, lon] = G.cellToLatLon(grid, i);
        if (blockedAt(lat, lon)) { mask[i] = 0; blockedCells++; }
      }
      for (const cell of [s.idx, t.idx]) {
        const r0 = (cell / grid.width) | 0, c0 = cell - r0 * grid.width;
        for (let dr = -openRadiusCells; dr <= openRadiusCells; dr++) {
          for (let dc = -openRadiusCells; dc <= openRadiusCells; dc++) {
            const r = r0 + dr, c = c0 + dc;
            if (r >= 0 && c >= 0 && r < grid.height && c < grid.width) mask[r * grid.width + c] = grid.mask[r * grid.width + c];
          }
        }
      }
    }
    const lite = { width: grid.width, height: grid.height, mask, dxNm: grid.dxNm, dyNm: grid.dyNm };
    const r = await this.pool.run(lite, s.idx, t.idx, { reference });
    if (!Number.isFinite(r.cost)) return { ok: false, reason: blockedAt ? 'no navigable path avoiding weather exposure' : 'no navigable path', blockedCells };
    const path = Array.from(r.path);
    if (!path.length || path[0] !== s.idx || path[path.length - 1] !== t.idx) throw new Error('Invalid raster path returned by routing worker');
    let minimumDepthM = Infinity;
    for (let i = 0; i < path.length; i++) {
      const cell = path[i];
      if (!Number.isInteger(cell) || cell < 0 || cell >= mask.length || !mask[cell]) throw new Error('Invalid raster cell returned by routing worker');
      if (i) {
        const previous = path[i - 1], row = Math.floor(cell / grid.width), col = cell % grid.width;
        const prevRow = Math.floor(previous / grid.width), prevCol = previous % grid.width;
        const dr = row - prevRow, dc = col - prevCol;
        if (Math.abs(dr) > 1 || Math.abs(dc) > 1 || (!dr && !dc) ||
            (dr && dc && (!mask[prevRow * grid.width + col] || !mask[row * grid.width + prevCol]))) {
          throw new Error('Invalid raster step returned by routing worker');
        }
      }
      minimumDepthM = Math.min(minimumDepthM, -this.raster.data[cell]);
    }
    const connector = (location, snapped) => {
      const [latitude, longitude] = G.cellToLatLon(grid, snapped.idx);
      return { latitude, longitude, distanceNm: haversineNm(location.latitude, location.longitude, latitude, longitude), snappedCells: snapped.ringCells, withinNavigableGridCell: snapped.ringCells === 0 };
    };
    const waypoints = [[p.latitude, p.longitude], ...G.simplifyPath(grid, path, 4), [q.latitude, q.longitude]];
    let nm = 0;
    for (let i = 1; i < waypoints.length; i++) nm += haversineNm(waypoints[i - 1][0], waypoints[i - 1][1], waypoints[i][0], waypoints[i][1]);
    return { ok: true, nm, gridNm: r.cost, waypoints, startConnector: connector(p, s), endConnector: connector(q, t),
      depthScreening: { minimumDepthM, draftBucketM: dKey, marginM: minimumDepthM - dKey - this.ukc, minimumClearanceM: this.ukc },
      expanded: r.expanded, ms: Date.now() - t0, grid: { w: grid.width, h: grid.height }, ...(blockedAt ? { blockedCells } : {}) };
  }
}

module.exports = { loadCoarseRaster, bboxOf, Router };
