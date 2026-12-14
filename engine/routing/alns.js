'use strict';
/**
 * Adaptive Large Neighborhood Search (ALNS) for Marine LNG Milk-Run Routing Problems
 * ----------------------------------------------------------------------------------
 * Reference:
 * - Ropke, S., & Pisinger, D. (2006). "An Adaptive Large Neighborhood Search Heuristic
 *   for the Pickup and Delivery Problem with Time Windows." Transportation Science, 40(4), 455–472.
 * - Adapted for Asymmetric Maritime LNG Inventory/Milk-Run Routing (laden-weight bias +
 *   2-opt local polish + Simulated Annealing acceptance + Roulette-wheel adaptive weights).
 */

function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createRng(seedValue) {
  let a = (typeof seedValue === 'number' ? seedValue : hashSeed(String(seedValue))) >>> 0;
  if (a === 0) a = 20261208;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function rouletteSelect(weights, rng) {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total <= 0) return Math.floor(rng() * weights.length);
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

function twoOptPolish(order, evalFn) {
  if (order.length < 3) return order;
  let best = order.slice();
  let bestObj = evalFn(best).objective;
  let improved = true;
  let guard = 0;
  while (improved && guard < 20) {
    improved = false;
    guard++;
    for (let i = 0; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const cand = best.slice();
        let l = i;
        let r = j;
        while (l < r) {
          const tmp = cand[l];
          cand[l] = cand[r];
          cand[r] = tmp;
          l++;
          r--;
        }
        const res = evalFn(cand);
        if (res.objective + 1e-9 < bestObj) {
          best = cand;
          bestObj = res.objective;
          improved = true;
        }
      }
    }
  }
  return best;
}

/**
 * Solve Milk-Run route ordering via ALNS Destroy & Repair.
 * @param {Object} params
 * @param {string[]} params.selectedLocations
 * @param {Float64Array[]} params.H  Matrix (m+1) x (m+1) voyage hours, index 0 = terminal, 1..m = stops
 * @param {Float64Array[]} params.D  Matrix (m+1) x (m+1) distance NM
 * @param {Object} [params.demandBBTUD]
 * @param {string} [params.vesselName]
 * @param {number} [params.maxCandidates]
 */
function solveAlnsRoutes({
  selectedLocations,
  H,
  D,
  demandBBTUD = {},
  vesselName = 'LNGC',
  maxCandidates = 5,
}) {
  const m = selectedLocations.length;
  if (m <= 1) {
    return {
      routes: [selectedLocations],
      telemetry: { algorithm: 'ALNS', iterations: 0, skippedReason: 'm <= 1' },
    };
  }

  const demands = selectedLocations.map((loc) => Math.max(0, Number(demandBBTUD[loc]) || 1));
  const totalDem = demands.reduce((a, b) => a + b, 0) || 1;
  const maxDem = Math.max(1e-6, ...demands);
  let maxDist = 1;
  for (let u = 0; u <= m; u++) {
    for (let v = 0; v <= m; v++) {
      if (Number.isFinite(D[u][v]) && D[u][v] > maxDist) maxDist = D[u][v];
    }
  }

  const evalTour = (order) => {
    let totalHours = 0;
    let totalNm = 0;
    let ladenMoment = 0;
    let remDem = totalDem;
    let prev = 0;
    for (let k = 0; k < order.length; k++) {
      const idx = order[k];
      const node = idx + 1;
      const h = H[prev][node];
      const d = D[prev][node];
      if (!Number.isFinite(h)) {
        return { feasible: false, totalHours: Infinity, totalNm: Infinity, objective: Infinity };
      }
      totalHours += h;
      totalNm += Number.isFinite(d) ? d : 0;
      ladenMoment += h * (remDem / totalDem);
      remDem = Math.max(0, remDem - demands[idx]);
      prev = node;
    }
    const hRet = H[prev][0];
    const dRet = D[prev][0];
    if (!Number.isFinite(hRet)) {
      return { feasible: false, totalHours: Infinity, totalNm: Infinity, objective: Infinity };
    }
    totalHours += hRet;
    totalNm += Number.isFinite(dRet) ? dRet : 0;
    // Primary objective: round-trip voyage hours; secondary tie-breaker: laden-cargo-hours
    const objective = totalHours + 0.001 * ladenMoment;
    return { feasible: true, totalHours, totalNm, objective };
  };

  const rng = createRng(`${vesselName}|${selectedLocations.join('|')}`);

  // 1. Construct Nearest-Neighbor Initial Tour from Terminal (0)
  const remaining = new Set(Array.from({ length: m }, (_, i) => i));
  const initOrder = [];
  let curNode = 0;
  while (remaining.size > 0) {
    let bestIdx = -1;
    let bestCost = Infinity;
    for (const idx of remaining) {
      const c = H[curNode][idx + 1];
      if (c < bestCost) {
        bestCost = c;
        bestIdx = idx;
      }
    }
    if (bestIdx === -1) bestIdx = remaining.values().next().value;
    initOrder.push(bestIdx);
    remaining.delete(bestIdx);
    curNode = bestIdx + 1;
  }

  let current = twoOptPolish(initOrder, evalTour);
  let currentEval = evalTour(current);
  if (!currentEval.feasible) {
    current = Array.from({ length: m }, (_, i) => i);
    currentEval = evalTour(current);
  }

  let best = current.slice();
  let bestEval = currentEval;
  const initHours = currentEval.totalHours;

  const topPool = new Map();
  const recordCandidate = (order, ev) => {
    if (!ev.feasible) return;
    const key = order.join(',');
    if (!topPool.has(key)) {
      topPool.set(key, { order: order.slice(), ...ev });
    }
  };
  recordCandidate(best, bestEval);

  // If m === 2, 2-opt already found global optimum among 2! = 2 orders; still record reverse
  if (m === 2) {
    const alt = [1, 0];
    recordCandidate(alt, evalTour(alt));
  }

  // 2. ALNS Destroy Operators
  const qMin = Math.max(1, Math.floor(0.2 * m));
  const qMax = Math.max(qMin, Math.min(m - 1, Math.ceil(0.45 * m)));

  const destroyRandom = (order, q) => {
    const arr = order.slice();
    const removed = [];
    for (let k = 0; k < q && arr.length > 0; k++) {
      const pos = Math.floor(rng() * arr.length);
      removed.push(arr.splice(pos, 1)[0]);
    }
    return { partial: arr, removed };
  };

  const destroyWorst = (order, q) => {
    const arr = order.slice();
    const removed = [];
    for (let k = 0; k < q && arr.length > 0; k++) {
      const savings = arr.map((idx, pos) => {
        const prevNode = pos === 0 ? 0 : arr[pos - 1] + 1;
        const nextNode = pos === arr.length - 1 ? 0 : arr[pos + 1] + 1;
        const curN = idx + 1;
        const costWith = H[prevNode][curN] + H[curN][nextNode];
        const costWithout = H[prevNode][nextNode];
        const s = Number.isFinite(costWith) && Number.isFinite(costWithout) ? costWith - costWithout : 0;
        return { pos, s };
      }).sort((a, b) => b.s - a.s);
      // Deterministic bias p=3 randomization (Ropke & Pisinger)
      const pick = Math.min(savings.length - 1, Math.floor(Math.pow(rng(), 3) * savings.length));
      const pos = savings[pick].pos;
      removed.push(arr.splice(pos, 1)[0]);
    }
    return { partial: arr, removed };
  };

  const destroyShaw = (order, q) => {
    const arr = order.slice();
    const removed = [];
    const seedPos = Math.floor(rng() * arr.length);
    const seedIdx = arr.splice(seedPos, 1)[0];
    removed.push(seedIdx);
    while (removed.length < q && arr.length > 0) {
      const refIdx = removed[Math.floor(rng() * removed.length)];
      const scored = arr.map((idx, pos) => {
        const dNorm = (Number.isFinite(D[refIdx + 1][idx + 1]) ? D[refIdx + 1][idx + 1] : maxDist) / maxDist;
        const demNorm = Math.abs(demands[refIdx] - demands[idx]) / maxDem;
        return { pos, rel: 0.75 * dNorm + 0.25 * demNorm };
      }).sort((a, b) => a.rel - b.rel);
      const pick = Math.min(scored.length - 1, Math.floor(Math.pow(rng(), 3) * scored.length));
      removed.push(arr.splice(scored[pick].pos, 1)[0]);
    }
    return { partial: arr, removed };
  };

  const destroySegment = (order, q) => {
    const arr = order.slice();
    const len = Math.min(q, arr.length);
    const start = Math.floor(rng() * Math.max(1, arr.length - len + 1));
    const removed = arr.splice(start, len);
    return { partial: arr, removed };
  };

  // 3. ALNS Repair Operators
  const insertionDelta = (partial, pos, stopIdx) => {
    const prevNode = pos === 0 ? 0 : partial[pos - 1] + 1;
    const nextNode = pos === partial.length ? 0 : partial[pos] + 1;
    const node = stopIdx + 1;
    const h1 = H[prevNode][node];
    const h2 = H[node][nextNode];
    const hOld = H[prevNode][nextNode];
    if (!Number.isFinite(h1) || !Number.isFinite(h2)) return Infinity;
    const baseDelta = h1 + h2 - (Number.isFinite(hOld) ? hOld : 0);
    // Slight preference to place higher-demand nodes earlier when deltas are close
    const posRatio = pos / Math.max(1, partial.length);
    const ladenBias = 0.001 * (demands[stopIdx] / maxDem) * posRatio;
    return baseDelta + ladenBias;
  };

  const repairGreedy = (partial, removed) => {
    const cur = partial.slice();
    const rem = removed.slice();
    while (rem.length > 0) {
      let bestStopPos = 0;
      let bestInsertPos = 0;
      let bestDelta = Infinity;
      for (let r = 0; r < rem.length; r++) {
        for (let p = 0; p <= cur.length; p++) {
          const d = insertionDelta(cur, p, rem[r]);
          if (d < bestDelta) {
            bestDelta = d;
            bestStopPos = r;
            bestInsertPos = p;
          }
        }
      }
      const chosen = rem.splice(bestStopPos, 1)[0];
      cur.splice(bestInsertPos, 0, chosen);
    }
    return cur;
  };

  const repairRegret2 = (partial, removed) => {
    const cur = partial.slice();
    const rem = removed.slice();
    while (rem.length > 0) {
      let chosenRemIdx = 0;
      let chosenInsertPos = 0;
      let maxRegret = -Infinity;
      let bestFirstCost = Infinity;

      for (let r = 0; r < rem.length; r++) {
        let first = Infinity;
        let second = Infinity;
        let firstPos = 0;
        for (let p = 0; p <= cur.length; p++) {
          const d = insertionDelta(cur, p, rem[r]);
          if (d < first) {
            second = first;
            first = d;
            firstPos = p;
          } else if (d < second) {
            second = d;
          }
        }
        const regret = Number.isFinite(second) ? (second - first) : 1e6;
        if (regret > maxRegret + 1e-9 || (Math.abs(regret - maxRegret) <= 1e-9 && first < bestFirstCost)) {
          maxRegret = regret;
          bestFirstCost = first;
          chosenRemIdx = r;
          chosenInsertPos = firstPos;
        }
      }
      const stop = rem.splice(chosenRemIdx, 1)[0];
      cur.splice(chosenInsertPos, 0, stop);
    }
    return cur;
  };

  const repairLadenFirst = (partial, removed) => {
    const cur = partial.slice();
    const rem = removed.slice().sort((a, b) => demands[b] - demands[a]);
    for (const stop of rem) {
      let bestPos = 0;
      let bestDelta = Infinity;
      for (let p = 0; p <= cur.length; p++) {
        const d = insertionDelta(cur, p, stop);
        if (d < bestDelta) {
          bestDelta = d;
          bestPos = p;
        }
      }
      cur.splice(bestPos, 0, stop);
    }
    return cur;
  };

  const destroyOps = [
    { name: 'random', fn: destroyRandom },
    { name: 'worst', fn: destroyWorst },
    { name: 'shaw', fn: destroyShaw },
    { name: 'segment', fn: destroySegment },
  ];
  const repairOps = [
    { name: 'greedy', fn: repairGreedy },
    { name: 'regret2', fn: repairRegret2 },
    { name: 'ladenFirst', fn: repairLadenFirst },
  ];

  const dWeights = new Array(destroyOps.length).fill(1.0);
  const rWeights = new Array(repairOps.length).fill(1.0);
  const dScores = new Array(destroyOps.length).fill(0);
  const rScores = new Array(repairOps.length).fill(0);
  const dCounts = new Array(destroyOps.length).fill(0);
  const rCounts = new Array(repairOps.length).fill(0);

  const iterations = m <= 2 ? 12 : Math.min(600, Math.max(140, m * 55));
  const segmentLen = 25;
  const rho = 0.2;
  const sigma1 = 33;
  const sigma2 = 9;
  const sigma3 = 3;
  let temperature = Math.max(0.05, (0.05 * (Number.isFinite(bestEval.objective) ? bestEval.objective : 10)) / Math.log(2));
  const cooling = 0.992;

  for (let it = 1; it <= iterations; it++) {
    const dIdx = rouletteSelect(dWeights, rng);
    const rIdx = rouletteSelect(rWeights, rng);
    const q = Math.min(m - 1, qMin + Math.floor(rng() * (qMax - qMin + 1)));

    const { partial, removed } = destroyOps[dIdx].fn(current, q);
    let candOrder = repairOps[rIdx].fn(partial, removed);
    if (rng() < 0.35) candOrder = twoOptPolish(candOrder, evalTour);

    const candEval = evalTour(candOrder);
    dCounts[dIdx]++;
    rCounts[rIdx]++;

    if (candEval.feasible) {
      recordCandidate(candOrder, candEval);
      const delta = candEval.objective - currentEval.objective;
      if (candEval.objective + 1e-9 < bestEval.objective) {
        best = candOrder.slice();
        bestEval = candEval;
        current = candOrder.slice();
        currentEval = candEval;
        dScores[dIdx] += sigma1;
        rScores[rIdx] += sigma1;
      } else if (delta < 0) {
        current = candOrder.slice();
        currentEval = candEval;
        dScores[dIdx] += sigma2;
        rScores[rIdx] += sigma2;
      } else if (rng() < Math.exp(-delta / Math.max(1e-6, temperature))) {
        current = candOrder.slice();
        currentEval = candEval;
        dScores[dIdx] += sigma3;
        rScores[rIdx] += sigma3;
      }
    }

    temperature *= cooling;
    if (it % segmentLen === 0) {
      for (let i = 0; i < dWeights.length; i++) {
        if (dCounts[i] > 0) dWeights[i] = (1 - rho) * dWeights[i] + rho * (dScores[i] / dCounts[i]);
        dScores[i] = 0;
        dCounts[i] = 0;
      }
      for (let i = 0; i < rWeights.length; i++) {
        if (rCounts[i] > 0) rWeights[i] = (1 - rho) * rWeights[i] + rho * (rScores[i] / rCounts[i]);
        rScores[i] = 0;
        rCounts[i] = 0;
      }
    }
  }

  const ranked = [...topPool.values()].sort((a, b) => a.totalHours - b.totalHours);
  const selected = ranked.slice(0, Math.max(1, maxCandidates));
  const routes = selected.map((c) => c.order.map((idx) => selectedLocations[idx]));
  if (!routes.length) routes.push(selectedLocations);

  const improvementPct = Number.isFinite(initHours) && initHours > 0
    ? +(((initHours - bestEval.totalHours) / initHours) * 100).toFixed(2)
    : 0;

  return {
    routes,
    telemetry: {
      algorithm: 'ALNS (Destroy & Repair)',
      iterations,
      candidatesEvaluated: ranked.length,
      returnedRoutes: routes.length,
      initialHours: Number.isFinite(initHours) ? +initHours.toFixed(2) : null,
      bestHours: Number.isFinite(bestEval.totalHours) ? +bestEval.totalHours.toFixed(2) : null,
      bestDistNm: Number.isFinite(bestEval.totalNm) ? +bestEval.totalNm.toFixed(2) : null,
      improvementPct,
      destroyWeights: Object.fromEntries(destroyOps.map((op, i) => [op.name, +dWeights[i].toFixed(3)])),
      repairWeights: Object.fromEntries(repairOps.map((op, i) => [op.name, +rWeights[i].toFixed(3)])),
    },
  };
}

module.exports = { solveAlnsRoutes };
