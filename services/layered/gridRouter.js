'use strict';
// Stage 3: raster router. Typed-array grid, binary heap on typed arrays, generation-stamped reset
// (no O(N) array clearing between queries), bidirectional A* plus a unidirectional reference for validation.

const SQRT2 = Math.SQRT2;
const DR = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
const DC = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);

class MinHeap {
  constructor(cap = 1024) { this.keys = new Float64Array(cap); this.vals = new Int32Array(cap); this.n = 0; }
  clear() { this.n = 0; }
  top() { return this.n ? this.keys[0] : Infinity; }
  push(key, val) {
    if (this.n === this.keys.length) {
      const k = new Float64Array(this.n * 2); k.set(this.keys); this.keys = k;
      const v = new Int32Array(this.n * 2); v.set(this.vals); this.vals = v;
    }
    let i = this.n++;
    const keys = this.keys, vals = this.vals;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p]; vals[i] = vals[p]; i = p;
    }
    keys[i] = key; vals[i] = val;
  }
  pop() {
    const keys = this.keys, vals = this.vals;
    const out = vals[0];
    const n = --this.n;
    if (n > 0) {
      const key = keys[n], val = vals[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        keys[i] = keys[c]; vals[i] = vals[c]; i = c;
      }
      keys[i] = key; vals[i] = val;
    }
    return out;
  }
}

class Workspace {
  constructor(size) {
    this.size = size; this.gen = 0;
    this.gF = new Float64Array(size); this.gB = new Float64Array(size);
    this.sF = new Uint32Array(size); this.sB = new Uint32Array(size);   // reached stamp
    this.cF = new Uint32Array(size); this.cB = new Uint32Array(size);   // closed stamp
    this.pF = new Int32Array(size); this.pB = new Int32Array(size);
    this.hF = new MinHeap(); this.hB = new MinHeap();
  }
  begin() { this.gen++; this.hF.clear(); this.hB.clear(); return this.gen; }
}
const wsCache = new Map();
function getWorkspace(size) {
  let w = wsCache.get(size);
  if (!w) { w = new Workspace(size); wsCache.set(size, w); if (wsCache.size > 4) wsCache.delete(wsCache.keys().next().value); }
  return w;
}

// grid: { width, height, mask:Uint8Array(1=navigable), dxNm, dyNm }
function stepCost(grid, k) {
  const dx = grid.dxNm, dy = grid.dyNm;
  if (DR[k] === 0) return dx;
  if (DC[k] === 0) return dy;
  return Math.hypot(dx, dy);
}

function reconstruct(ws, grid, meet, s, t) {
  const a = [];
  for (let n = meet; n !== s; n = ws.pF[n]) a.push(n);
  a.push(s); a.reverse();
  for (let n = meet; n !== t;) { n = ws.pB[n]; a.push(n); }
  return a;
}

function pathCost(grid, path) {
  let c = 0;
  for (let i = 1; i < path.length; i++) {
    const r0 = (path[i - 1] / grid.width) | 0, c0 = path[i - 1] - r0 * grid.width;
    const r1 = (path[i] / grid.width) | 0, c1 = path[i] - r1 * grid.width;
    c += Math.hypot((c1 - c0) * grid.dxNm, (r1 - r0) * grid.dyNm);
  }
  return c;
}

function canMove(grid, r, c, k) {
  const nr = r + DR[k], nc = c + DC[k];
  if (nr < 0 || nc < 0 || nr >= grid.height || nc >= grid.width) return false;
  const w = grid.width, m = grid.mask;
  if (!m[nr * w + nc]) return false;
  if (DR[k] !== 0 && DC[k] !== 0 && (!m[r * w + nc] || !m[nr * w + c])) return false; // no corner cutting
  return true;
}

function bidirectionalAStar(grid, s, t) {
  const { width: W, height: H } = grid;
  if (s === t) return { cost: 0, path: [s], expanded: 0 };
  const ws = getWorkspace(W * H);
  const gen = ws.begin();
  const { gF, gB, sF, sB, cF, cB, pF, pB, hF, hB } = ws;
  const sr = (s / W) | 0, sc = s - sr * W, tr = (t / W) | 0, tc = t - tr * W;
  const hToT = (r, c) => Math.hypot((c - tc) * grid.dxNm, (r - tr) * grid.dyNm);
  const hToS = (r, c) => Math.hypot((c - sc) * grid.dxNm, (r - sr) * grid.dyNm);
  gF[s] = 0; sF[s] = gen; pF[s] = -1; hF.push(hToT(sr, sc), s);
  gB[t] = 0; sB[t] = gen; pB[t] = -1; hB.push(hToS(tr, tc), t);
  let mu = Infinity, meet = -1, expanded = 0;

  while (hF.n > 0 && hB.n > 0) {
    if (hF.top() >= mu - 1e-9 || hB.top() >= mu - 1e-9) break;
    const fwd = hF.n <= hB.n;
    const heap = fwd ? hF : hB;
    const key = heap.top();
    const u = heap.pop();
    const g = fwd ? gF : gB, stamp = fwd ? sF : sB, closed = fwd ? cF : cB, par = fwd ? pF : pB;
    const og = fwd ? gB : gF, ostamp = fwd ? sB : sF;
    const ur = (u / W) | 0, uc = u - ur * W;
    if (closed[u] === gen) continue;
    const hu = fwd ? hToT(ur, uc) : hToS(ur, uc);
    if (key > g[u] + hu + 1e-9) continue;
    closed[u] = gen; expanded++;
    for (let k = 0; k < 8; k++) {
      if (!canMove(grid, ur, uc, k)) continue;
      const nr = ur + DR[k], nc = uc + DC[k], v = nr * W + nc;
      const ng = g[u] + stepCost(grid, k);
      if (stamp[v] !== gen || ng < g[v]) {
        g[v] = ng; stamp[v] = gen; par[v] = u;
        heap.push(ng + (fwd ? hToT(nr, nc) : hToS(nr, nc)), v);
        if (ostamp[v] === gen && ng + og[v] < mu) { mu = ng + og[v]; meet = v; }
      }
    }
  }
  if (meet < 0) return { cost: Infinity, path: [], expanded };
  const path = reconstruct(ws, grid, meet, s, t);
  return { cost: pathCost(grid, path), path, expanded };
}

// Plain A* kept as the validity reference for the optimized router.
function referenceAStar(grid, s, t) {
  const { width: W, height: H } = grid;
  const g = new Float64Array(W * H).fill(Infinity), par = new Int32Array(W * H).fill(-1), closed = new Uint8Array(W * H);
  const tr = (t / W) | 0, tc = t - tr * W;
  const h = new MinHeap();
  g[s] = 0; h.push(Math.hypot(((s % W) - tc) * grid.dxNm, (((s / W) | 0) - tr) * grid.dyNm), s);
  let expanded = 0;
  while (h.n) {
    const u = h.pop();
    if (closed[u]) continue;
    closed[u] = 1; expanded++;
    if (u === t) break;
    const ur = (u / W) | 0, uc = u - ur * W;
    for (let k = 0; k < 8; k++) {
      if (!canMove(grid, ur, uc, k)) continue;
      const nr = ur + DR[k], nc = uc + DC[k], v = nr * W + nc;
      const ng = g[u] + stepCost(grid, k);
      if (ng < g[v]) { g[v] = ng; par[v] = u; h.push(ng + Math.hypot((nc - tc) * grid.dxNm, (nr - tr) * grid.dyNm), v); }
    }
  }
  if (!Number.isFinite(g[t])) return { cost: Infinity, path: [], expanded };
  const path = [];
  for (let n = t; n !== -1; n = par[n]) path.push(n);
  path.reverse();
  return { cost: g[t], path, expanded };
}

// Build a navigable grid from a bathymetry window (elevation<0 is water, metres). Downsample by stride (min-pooling depth
// would be conservative; a cell is navigable only if all samples in the block are deep enough).
function buildGrid(win, { draft, ukc = 2, stride = 1 }) {
  const need = -(draft + ukc);
  const width = Math.floor(win.width / stride), height = Math.floor(win.height / stride);
  const mask = new Uint8Array(width * height);
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      let ok = 1;
      for (let a = 0; a < stride && ok; a++) {
        const base = (r * stride + a) * win.width + c * stride;
        for (let b = 0; b < stride; b++) { const z = win.data[base + b]; if (!(z <= need && z > -9000)) { ok = 0; break; } }
      }
      mask[r * width + c] = ok;
    }
  }
  const latStep = win.latStep * stride, lonStep = win.lonStep * stride;
  const latMid = win.latStart + latStep * (height / 2);
  return {
    width, height, mask, stride, latStart: win.latStart, latStep, lonStart: win.lonStart, lonStep,
    dxNm: Math.abs(lonStep) * 60 * Math.cos((latMid * Math.PI) / 180), dyNm: Math.abs(latStep) * 60,
  };
}

const cellToLatLon = (grid, idx) => {
  const r = (idx / grid.width) | 0, c = idx - r * grid.width;
  return [grid.latStart + (r + 0.5) * grid.latStep, grid.lonStart + (c + 0.5) * grid.lonStep];
};

function latLonToCell(grid, lat, lon) {
  const r = Math.min(grid.height - 1, Math.max(0, Math.floor((lat - grid.latStart) / grid.latStep)));
  const c = Math.min(grid.width - 1, Math.max(0, Math.floor((lon - grid.lonStart) / grid.lonStep)));
  return r * grid.width + c;
}

// Label 4-connected water components; routes must start/end in the same (largest) sea, not in an isolated pocket.
function labelComponents(grid) {
  const n = grid.width * grid.height, W = grid.width, H = grid.height;
  const comp = new Int32Array(n).fill(-1);
  const stack = new Int32Array(n);
  let count = 0, main = -1, mainSize = 0;
  for (let i = 0; i < n; i++) {
    if (!grid.mask[i] || comp[i] !== -1) continue;
    let sp = 0, size = 0;
    stack[sp++] = i; comp[i] = count;
    while (sp) {
      const u = stack[--sp]; size++;
      const r = (u / W) | 0, c = u - r * W;
      if (r > 0 && grid.mask[u - W] && comp[u - W] === -1) { comp[u - W] = count; stack[sp++] = u - W; }
      if (r < H - 1 && grid.mask[u + W] && comp[u + W] === -1) { comp[u + W] = count; stack[sp++] = u + W; }
      if (c > 0 && grid.mask[u - 1] && comp[u - 1] === -1) { comp[u - 1] = count; stack[sp++] = u - 1; }
      if (c < W - 1 && grid.mask[u + 1] && comp[u + 1] === -1) { comp[u + 1] = count; stack[sp++] = u + 1; }
    }
    if (size > mainSize) { mainSize = size; main = count; }
    count++;
  }
  return { comp, main, count };
}

// Nearest navigable cell by expanding square rings (endpoints on land / shallow water). `lab` restricts to the main sea.
function snapToWater(grid, idx, maxRing = 60, lab = null) {
  const okCell = (i) => grid.mask[i] && (!lab || lab.comp[i] === lab.main);
  if (okCell(idx)) return { idx, ringCells: 0 };
  const W = grid.width, r0 = (idx / W) | 0, c0 = idx - r0 * W;
  for (let ring = 1; ring <= maxRing; ring++) {
    let best = -1, bd = Infinity;
    for (let dr = -ring; dr <= ring; dr++) {
      for (let dc = -ring; dc <= ring; dc++) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== ring) continue;
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || c < 0 || r >= grid.height || c >= W || !okCell(r * W + c)) continue;
        const d = dr * dr + dc * dc;
        if (d < bd) { bd = d; best = r * W + c; }
      }
    }
    if (best >= 0) return { idx: best, ringCells: ring };
  }
  return null;
}

// Retain every change in direction; straight runs may be split for sampling.
function simplifyPath(grid, path, everyNm = 5) {
  if (path.length < 3) return path.map((i) => cellToLatLon(grid, i));
  const out = [cellToLatLon(grid, path[0])];
  let acc = 0;
  let prevDr = null, prevDc = null;
  for (let i = 1; i < path.length; i++) {
    const r0 = (path[i - 1] / grid.width) | 0, c0 = path[i - 1] - r0 * grid.width;
    const r1 = (path[i] / grid.width) | 0, c1 = path[i] - r1 * grid.width;
    const dr = r1 - r0, dc = c1 - c0;
    if (prevDr !== null && (dr !== prevDr || dc !== prevDc)) {
      out.push(cellToLatLon(grid, path[i - 1]));
      acc = 0;
    }
    acc += Math.hypot((c1 - c0) * grid.dxNm, (r1 - r0) * grid.dyNm);
    if (acc >= everyNm || i === path.length - 1) { out.push(cellToLatLon(grid, path[i])); acc = 0; }
    prevDr = dr; prevDc = dc;
  }
  return out.filter((p, i) => i === 0 || p[0] !== out[i - 1][0] || p[1] !== out[i - 1][1]);
}

module.exports = { MinHeap, bidirectionalAStar, referenceAStar, buildGrid, cellToLatLon, latLonToCell, snapToWater, labelComponents, simplifyPath, pathCost };
