'use strict';
// Stage 1 (profiler) and Stage 2 (canonical cache, single-flight, hit/miss stats).
const { DATA_VERSION } = require('./siteData');

function createProfiler() {
  const stages = {};
  const counters = {};
  const meta = {};
  const startedAt = Date.now();
  const add = (name, ms) => {
    const s = stages[name] || (stages[name] = { ms: 0, calls: 0 });
    s.ms += ms; s.calls += 1;
  };
  return {
    async time(name, fn) {
      const t0 = process.hrtime.bigint();
      try { return await fn(); } finally { add(name, Number(process.hrtime.bigint() - t0) / 1e6); }
    },
    timeSync(name, fn) {
      const t0 = process.hrtime.bigint();
      try { return fn(); } finally { add(name, Number(process.hrtime.bigint() - t0) / 1e6); }
    },
    count(name, n = 1) { counters[name] = (counters[name] || 0) + n; },
    set(name, value) { meta[name] = value; },
    snapshot() {
      const out = {};
      for (const [k, v] of Object.entries(stages)) out[k] = { ms: +v.ms.toFixed(2), calls: v.calls };
      return { totalMs: Date.now() - startedAt, stages: out, counters: { ...counters }, config: { ...meta } };
    },
  };
}

const roundNum = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);

function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return String(roundNum(value));
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object') {
    return `{${Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => `${k}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
const canonicalKey = (obj) => `${DATA_VERSION}|${canonical(obj)}`;

// Bounded LRU with hit/miss stats and single-flight for concurrent identical requests.
class LruCache {
  constructor(name, max = 500) {
    this.name = name; this.max = max; this.map = new Map(); this.pending = new Map();
    this.stats = { hit: 0, miss: 0, joined: 0, evicted: 0 };
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const v = this.map.get(key);
    this.map.delete(key); this.map.set(key, v);
    return v;
  }
  set(key, value) {
    this.map.set(key, value);
    while (this.map.size > this.max) { this.map.delete(this.map.keys().next().value); this.stats.evicted++; }
  }
  async getOrCompute(key, compute) {
    const hit = this.get(key);
    if (hit !== undefined) { this.stats.hit++; return hit; }
    if (this.pending.has(key)) { this.stats.joined++; return this.pending.get(key); }
    this.stats.miss++;
    const p = (async () => compute())().then((v) => { this.set(key, v); return v; }).finally(() => this.pending.delete(key));
    this.pending.set(key, p);
    return p;
  }
  clear() { this.map.clear(); this.stats = { hit: 0, miss: 0, joined: 0, evicted: 0 }; }
  report() { return { name: this.name, size: this.map.size, ...this.stats }; }
}

const caches = {
  route: new LruCache('route', 400),
  speed: new LruCache('speed', 5000),
  site: new LruCache('site', 200),
  forecast: new LruCache('forecast', 20),
};
const cacheReport = () => Object.values(caches).map((c) => c.report());
const clearCaches = () => Object.values(caches).forEach((c) => c.clear());

module.exports = { createProfiler, canonicalKey, LruCache, caches, cacheReport, clearCaches };
