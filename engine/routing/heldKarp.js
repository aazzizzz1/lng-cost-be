'use strict';
// Pencarian urutan kunjungan eksak (fungsi murni, tanpa akses DB/spasial).

// Batas pencarian eksak Held-Karp (2^14 state). Di atasnya solver otomatis beralih ke ALNS.
const HELD_KARP_MAX_LOCATIONS = 14;

function permutations(arr) {
  if (arr.length <= 1) return [arr.slice()];
  const res = [];
  for (let i = 0; i < arr.length; i++) {
    const head = arr[i];
    const tail = arr.slice(0, i).concat(arr.slice(i + 1));
    for (const p of permutations(tail)) res.push([head, ...p]);
  }
  return res;
}

/**
 * Held-Karp (DP bitmask) eksak: untuk setiap titik akhir menghasilkan urutan dengan total jam laden + ballast
 * terpendek, diurutkan menurut total jam. Setara memeriksa seluruh m! permutasi (mengakomodasi rate laden vs ballast).
 */
function heldKarpOrders(selectedLocations, H) {
  const m = selectedLocations.length;
  const N = 1 << m;
  const dp = new Float64Array(N * m).fill(Infinity);
  const parent = new Int8Array(N * m).fill(-1);
  for (let i = 0; i < m; i++) {
    const h0 = H[0][i + 1];
    if (Number.isFinite(h0)) dp[(1 << i) * m + i] = h0;
  }
  for (let mask = 1; mask < N; mask++) {
    const base = mask * m;
    for (let last = 0; last < m; last++) {
      if (!(mask & (1 << last))) continue;
      const cur = dp[base + last];
      if (!Number.isFinite(cur)) continue;
      for (let nxt = 0; nxt < m; nxt++) {
        if (mask & (1 << nxt)) continue;
        const edge = H[last + 1][nxt + 1];
        if (!Number.isFinite(edge)) continue;
        const idx = (mask | (1 << nxt)) * m + nxt;
        const cand = cur + edge;
        if (cand < dp[idx]) { dp[idx] = cand; parent[idx] = last; }
      }
    }
  }
  const fullMask = N - 1;
  const endpoints = [];
  for (let endIdx = 0; endIdx < m; endIdx++) {
    const ladenH = dp[fullMask * m + endIdx];
    const retH = H[endIdx + 1][0];
    if (!Number.isFinite(ladenH) || !Number.isFinite(retH)) continue;
    const indices = [];
    let curIdx = endIdx;
    let curMask = fullMask;
    while (curIdx !== -1) {
      indices.push(curIdx);
      const prevIdx = parent[curMask * m + curIdx];
      curMask ^= (1 << curIdx);
      curIdx = prevIdx;
    }
    indices.reverse();
    endpoints.push({ totalHours: ladenH + retH, route: indices.map((i) => selectedLocations[i]) });
  }
  if (!endpoints.length) return { routes: [selectedLocations], bestHours: null };
  endpoints.sort((a, b) => a.totalHours - b.totalHours);
  const seen = new Set();
  const routes = [];
  for (const ec of endpoints) {
    const key = ec.route.join('|');
    if (!seen.has(key)) { seen.add(key); routes.push(ec.route); }
  }
  return { routes, bestHours: endpoints[0].totalHours };
}

module.exports = { permutations, heldKarpOrders, HELD_KARP_MAX_LOCATIONS };
