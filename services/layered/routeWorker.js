'use strict';
const { parentPort } = require('worker_threads');
const { bidirectionalAStar, referenceAStar } = require('./gridRouter');

parentPort.on('message', ({ id, grid, s, t, reference }) => {
  try {
    const res = reference ? referenceAStar(grid, s, t) : bidirectionalAStar(grid, s, t);
    parentPort.postMessage({ id, ok: true, cost: res.cost, path: Int32Array.from(res.path), expanded: res.expanded });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: e.message });
  }
});
