'use strict';
// Benchmark: unidirectional A* (reference) vs bidirectional A* on the real BATNAS coarse raster. node scripts/benchRouting.js
const G = require('../services/layered/gridRouter');
const { loadCoarseRaster, bboxOf } = require('../services/layered/routing');

const PAIRS = [
  ['Bontang→Alor', [0.1279, 117.4739], [-8.22, 124.54]],
  ['Bontang→Lombok', [0.1279, 117.4739], [-8.6, 116.1]],
  ['Bontang→Maumere', [0.1279, 117.4739], [-8.62, 122.2]],
];

(async () => {
  const pts = PAIRS.flatMap((p) => [p[1], p[2]]).map(([latitude, longitude]) => ({ latitude, longitude }));
  const raster = await loadCoarseRaster(bboxOf(pts, 0.6), 6);
  const grid = G.buildGrid(raster, { draft: 8, ukc: 2, stride: 1 });
  grid.lab = G.labelComponents(grid);
  console.log('grid', grid.width, 'x', grid.height);
  let tU = 0, tB = 0;
  for (const [name, a, b] of PAIRS) {
    const s = G.snapToWater(grid, G.latLonToCell(grid, a[0], a[1]), 120, grid.lab), t = G.snapToWater(grid, G.latLonToCell(grid, b[0], b[1]), 120, grid.lab);
    if (!s || !t) { console.log(name, 'unsnapped'); continue; }
    const REP = 5;
    let t0 = process.hrtime.bigint(), rU;
    for (let i = 0; i < REP; i++) rU = G.referenceAStar(grid, s.idx, t.idx);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6 / REP;
    t0 = process.hrtime.bigint(); let rB;
    for (let i = 0; i < REP; i++) rB = G.bidirectionalAStar(grid, s.idx, t.idx);
    const mb = Number(process.hrtime.bigint() - t0) / 1e6 / REP;
    tU += ms; tB += mb;
    console.log(`${name}: A* ${ms.toFixed(1)} ms (cost ${rU.cost.toFixed(2)}, expanded ${rU.expanded ?? '-'}) | bidir ${mb.toFixed(1)} ms (cost ${rB.cost.toFixed(2)}, expanded ${rB.expanded ?? '-'}) | speedup x${(ms / mb).toFixed(2)}`);
  }
  console.log(`TOTAL A* ${tU.toFixed(1)} ms vs bidir ${tB.toFixed(1)} ms => x${(tU / tB).toFixed(2)}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

