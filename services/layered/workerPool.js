'use strict';
// Bounded worker pool: at most `size` threads and `maxQueue` waiting jobs (backpressure instead of unbounded memory).
const { Worker } = require('worker_threads');
const os = require('os');
const path = require('path');

class RoutePool {
  constructor({ size = Math.max(1, Math.min(4, os.cpus().length - 1)), maxQueue = 256 } = {}) {
    this.size = size; this.maxQueue = maxQueue;
    this.workers = []; this.idle = []; this.queue = []; this.jobs = new Map(); this.nextId = 1;
    this.stats = { completed: 0, rejected: 0, peakQueue: 0 };
  }
  _spawn() {
    const w = new Worker(path.join(__dirname, 'routeWorker.js'));
    w.on('message', (m) => {
      const job = this.jobs.get(m.id); this.jobs.delete(m.id);
      w.busyId = null; this.idle.push(w);
      this.stats.completed++;
      if (job) (m.ok ? job.resolve(m) : job.reject(new Error(m.error)));
      this._drain();
    });
    w.on('error', (e) => {
      const job = this.jobs.get(w.busyId); this.jobs.delete(w.busyId);
      this.workers = this.workers.filter((x) => x !== w); this.idle = this.idle.filter((x) => x !== w);
      if (job) job.reject(e);
      this._drain();
    });
    this.workers.push(w);
    return w;
  }
  _drain() {
    while (this.queue.length) {
      let w = this.idle.pop();
      if (!w && this.workers.length < this.size) w = this._spawn();
      if (!w) return;
      const job = this.queue.shift();
      w.busyId = job.id; this.jobs.set(job.id, job);
      w.postMessage({ id: job.id, grid: job.grid, s: job.s, t: job.t, reference: job.reference });
    }
  }
  run(grid, s, t, { reference = false } = {}) {
    if (this.queue.length >= this.maxQueue) { this.stats.rejected++; return Promise.reject(new Error('route pool queue full')); }
    return new Promise((resolve, reject) => {
      this.queue.push({ id: this.nextId++, grid, s, t, reference, resolve, reject });
      this.stats.peakQueue = Math.max(this.stats.peakQueue, this.queue.length);
      this._drain();
    });
  }
  report() { return { size: this.size, spawned: this.workers.length, queued: this.queue.length, ...this.stats }; }
  async close() { await Promise.all(this.workers.map((w) => w.terminate())); this.workers = []; this.idle = []; }
}

let shared = null;
const getPool = () => shared || (shared = new RoutePool());
module.exports = { RoutePool, getPool };
