'use strict';
// Stage 4: optimizer separated from the cost matrix. The cost matrix (subsetFn) is evaluated lazily with memoization
// and infeasible subsets (capacity / draft / compatibility) return null so they are pruned from the DP.

function solvePartition(n, subsetFn) {
  const full = (1 << n) - 1;
  const memo = new Map();
  const sub = (m) => { if (!memo.has(m)) memo.set(m, subsetFn(m)); return memo.get(m); };
  const best = new Float64Array(full + 1).fill(Infinity);
  const choice = new Int32Array(full + 1);
  best[0] = 0;
  let evaluated = 0, pruned = 0;
  for (let mask = 1; mask <= full; mask++) {
    const low = mask & -mask;
    for (let s = mask; s; s = (s - 1) & mask) {
      if (!(s & low)) continue;
      const rest = best[mask ^ s];
      if (!Number.isFinite(rest)) { pruned++; continue; }
      const info = sub(s);
      evaluated++;
      if (!info) continue;
      const c = info.cost + rest;
      if (c < best[mask]) { best[mask] = c; choice[mask] = s; }
    }
  }
  if (!Number.isFinite(best[full])) return { cost: Infinity, parts: [], evaluated, pruned };
  const parts = [];
  for (let m = full; m;) { const s = choice[m]; parts.push({ mask: s, info: sub(s) }); m ^= s; }
  return { cost: best[full], parts, evaluated, pruned, subsetsCosted: memo.size };
}

const bits = (mask, n) => { const o = []; for (let i = 0; i < n; i++) if (mask & (1 << i)) o.push(i); return o; };

function solveTopology(n, topology, subset) {
  const full = (1 << n) - 1;
  if (topology === 'hybrid') return solvePartition(n, (mask) => subset(mask, 'hybrid'));
  if (topology === 'point-to-point') {
    const parts = [];
    for (let i = 0; i < n; i++) {
      const mask = 1 << i, info = subset(mask, 'milk-run');
      if (!info) return { cost: Infinity, parts: [] };
      parts.push({ mask, info });
    }
    return { cost: parts.reduce((sum, part) => sum + part.info.cost, 0), parts };
  }
  if (topology !== 'milk-run' && topology !== 'hub-spoke') throw new Error(`Topologi tidak valid: ${topology}`);
  const info = subset(full, topology);
  return info ? { cost: info.cost, parts: [{ mask: full, info }] } : { cost: Infinity, parts: [] };
}

module.exports = { solvePartition, solveTopology, bits };
