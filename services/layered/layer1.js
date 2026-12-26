'use strict';
// Layer 1: network topology (P2P / milk-run / hub-and-spoke / hybrid), site classification MS0-MS6, RC-1..RC-4,
// 3 critical points and the Top-K vessel/configuration shortlist handed to Layer 2.
const S = require('./siteData');
const { haversineNm, crf } = require('./geo');
const { solvePartition, solveTopology, bits } = require('./optimizer');
const { shipCostCore, params: shipParams } = require('./shipping');
const { bestRC } = require('./terminalModel');
const { criticalPoint, accessOptions, levelById } = require('./siteModel');
const { getSiteConditions } = require('./siteGeo');


const bbtudToDailyM3 = (b) => (b * 1000) / S.ASSUMPTIONS.lngEnergyMmbtuPerM3;
const bbtudToMmscfd = (b, hv = 1050) => (b * 1000) / hv;

async function runLayer1(ctx) {
  const A = S.ASSUMPTIONS;
  const CRF = crf(A.finance.rate, A.finance.years);
  const MAX_INTERVAL_DAYS = S.OPERATIONS.maxDeliveryIntervalDays;
  const { source, stops, vessels, allVessels = vessels, profiler, fc, topK = 5, orfCapexByStop = {}, orfDetailByStop = {}, overrides = {}, topologyMode = 'hybrid' } = ctx;
  // Basis energi per-terminal (GIIGNL, sama dengan engine Layer 1); fallback ke ASSUMPTIONS bila terminal tak dikenal.
  const mmbtuPerM3 = Number(ctx.lngEnergyMmbtuPerM3) > 0 ? Number(ctx.lngEnergyMmbtuPerM3) : A.lngEnergyMmbtuPerM3;
  const p = shipParams(ctx.params || {});
  const n = stops.length;
  if (!n || n > 10) throw new Error('Layer 1 supports 1..10 demand points');
  if (!vessels.length) throw Object.assign(new Error('Tidak ada kapal eligible pada shortlist sub-engine'), { statusCode: 422 });

  // ---- site classification (model) + critical point
  const sites = await profiler.time('l1.siteConditions', () => Promise.all(stops.map((s) =>
    getSiteConditions(s, { fc, overrides: overrides[s.id] || {} }))));
  const refVessel = [...vessels].sort((a, b) => a.capacityM3 - b.capacityM3)[Math.floor(vessels.length / 2)];
  const crit = profiler.timeSync('l1.criticalPoint', () => stops.map((s, i) =>
    criticalPoint({ name: s.name, site: sites[i], dReq: (refVessel.draft || 7) + 2, receiver: 'LNGC', vesselCapacityM3: refVessel.capacityM3 })));

  // ---- distance matrix (screening; Layer 2 replaces with A* + weather)
  const pts = [source, ...stops];
  const dm = pts.map((a) => pts.map((b) => (a === b ? 0 : haversineNm(a.latitude, a.longitude, b.latitude, b.longitude) * A.circuity)));
  profiler.set('odPairs', pts.length * (pts.length - 1) / 2);

  const dailyM3 = stops.map((s) => (s.demandBbtud * 1000) / mmbtuPerM3);
  const annualM3 = dailyM3.map((d) => d * 365);
  const mmscfd = stops.map((s) => bbtudToMmscfd(s.demandBbtud, ctx.heatingValue));

  // ---- cost matrix: terminal cost per (stop, vessel, served daily volume) — separated from the optimizer
  const tcMemo = new Map();
  const TCR = (i, v, daily = dailyM3[i]) => { // hasil lengkap bestRC: { best, all } (all memuat alasan tiap RC yang tidak layak)
    const k = `${i}|${v.name}|${Math.round(daily)}`;
    if (!tcMemo.has(k)) {
      profiler.count('l1.rcEval');
      tcMemo.set(k, bestRC({
        site: sites[i], vessel: v, dailyM3: daily, demandMmscfd: mmscfd[i],
        orfCapexUsd: orfCapexByStop[stops[i].id] ?? null, orfDetail: orfDetailByStop[stops[i].id] ?? null, onlyRc: (overrides[stops[i].id] || {}).rc,
        analysisYear: ctx.params?.analysisYear, inflationRate: ctx.params?.inflationRate,
      }));
    }
    return tcMemo.get(k);
  };
  const TC = (i, v, daily = dailyM3[i]) => TCR(i, v, daily).best;

  const tourMemo = new Map();
  const tour = (from, idxs) => { // shortest closed tour from `from` through stop indexes (0-based stops)
    const k = `${from}|${idxs.join(',')}`;
    if (tourMemo.has(k)) return tourMemo.get(k);
    const node = (i) => i + 1;
    const len = (o) => { let d = 0, cur = from; for (const i of o) { d += dm[cur][node(i)]; cur = node(i); } return d + dm[cur][from]; };
    let best = null, bd = Infinity;
    if (idxs.length <= 8) {
      const perm = (arr, cur) => {
        if (!arr.length) { const d = len(cur); if (d < bd) { bd = d; best = cur.slice(); } return; }
        for (let i = 0; i < arr.length; i++) { cur.push(arr[i]); perm(arr.slice(0, i).concat(arr.slice(i + 1)), cur); cur.pop(); }
      };
      perm(idxs, []);
    } else { best = idxs.slice(); bd = len(best); }
    const r = { order: best, dist: bd };
    tourMemo.set(k, r);
    return r;
  };

  const feasibleVessel = (v, group) => {
    const dailyGroup = group.reduce((s, i) => s + dailyM3[i], 0);
    return (v.capacityM3 * p.loadFactor) / dailyGroup <= MAX_INTERVAL_DAYS;
  };

  function milkRun(mask, v) {
    const idxs = bits(mask, n);
    if (!feasibleVessel(v, idxs)) return null;
    const tcs = idxs.map((i) => TC(i, v));
    if (tcs.some((t) => !t)) return null;
    const t = tour(0, idxs);
    const ship = shipCostCore({ vessel: v, totalM3: idxs.reduce((s, i) => s + annualM3[i], 0), cycleSeaDays: t.dist / (v.speedKnot * 24), calls: idxs.length + 1, p });
    const term = tcs.reduce((s, x) => s + x.annualUsd, 0);
    return {
      cost: ship.annualUsd + term, mode: idxs.length === 1 ? 'point-to-point' : 'milk-run', stops: idxs, order: t.order, vessel: v.name, distNm: t.dist,
      legs: [{ from: 0, to: t.order.map((i) => i + 1), vessel: v.name }], ship, terminals: idxs.map((i, k) => ({ stop: i, ...tcs[k] })),
      shipUsd: ship.annualUsd, terminalUsd: term,
    };
  }

  function hubSpoke(mask, main, feederPool = vessels) {
    const idxs = bits(mask, n);
    if (idxs.length < 2 || !feasibleVessel(main, idxs)) return null;
    const totalDaily = idxs.reduce((s, i) => s + dailyM3[i], 0);
    let best = null;
    for (const h of idxs) {
      const spokes = idxs.filter((i) => i !== h);
      const hubTc = TC(h, main, totalDaily);
      if (!hubTc) continue;
      const mainShip = shipCostCore({ vessel: main, totalM3: totalDaily * 365, cycleSeaDays: (2 * dm[0][h + 1]) / (main.speedKnot * 24), calls: 2, p });
      const st = tour(h + 1, spokes);
      for (const f of feederPool) {
        if (f.capacityM3 > main.capacityM3 || !feasibleVessel(f, spokes)) continue;
        const tcs = spokes.map((i) => TC(i, f));
        if (tcs.some((x) => !x)) continue;
        const fShip = shipCostCore({ vessel: f, totalM3: spokes.reduce((s, i) => s + annualM3[i], 0), cycleSeaDays: st.dist / (f.speedKnot * 24), calls: spokes.length + 1, p });
        const transship = 0.5 * spokes.reduce((s, i) => s + annualM3[i], 0);
        const total = mainShip.annualUsd + fShip.annualUsd + hubTc.annualUsd + tcs.reduce((s, x) => s + x.annualUsd, 0) + transship;
        if (!best || total < best.cost) {
          best = {
            cost: total, mode: 'hub-and-spoke', stops: idxs, hub: h, order: st.order, vessel: `${main.name} -> ${f.name}`, mainVessel: main.name, feederVessel: f.name,
            distNm: 2 * dm[0][h + 1] + st.dist, ship: mainShip, feederShip: fShip, shipUsd: mainShip.annualUsd + fShip.annualUsd + transship,
            terminalUsd: hubTc.annualUsd + tcs.reduce((s, x) => s + x.annualUsd, 0),
            legs: [{ from: 0, to: [h + 1], vessel: main.name }, { from: h + 1, to: st.order.map((i) => i + 1), vessel: f.name }],
            terminals: [{ stop: h, ...hubTc }, ...spokes.map((i, k) => ({ stop: i, ...tcs[k] }))],
          };
        }
      }
    }
    return best;
  }

  const pickBest = (cands) => cands.filter(Boolean).sort((a, b) => a.cost - b.cost)[0] || null;
  const subsetFn = (modes, vessel, pool = vessels) => (mask) => {
    const list = vessel ? [vessel] : pool;
    const c = [];
    if (modes.includes('milk')) for (const v of list) c.push(milkRun(mask, v));
    if (modes.includes('hub')) for (const v of list) c.push(hubSpoke(mask, v, pool));
    return pickBest(c);
  };
  const solve = (modes, vessel, pool = vessels) => profiler.timeSync('l1.optimizer', () => solvePartition(n, subsetFn(modes, vessel, pool)));

  // ---- strategies (per pool kapal)
  const full = (1 << n) - 1;
  const evalStrategies = (pool) => {
    const p2p = (() => { // each stop alone with its own best vessel
      const parts = []; let cost = 0;
      for (let i = 0; i < n; i++) { const b = subsetFn(['milk'], null, pool)(1 << i); if (!b) return null; parts.push({ mask: 1 << i, info: b }); cost += b.cost; }
      return { cost, parts };
    })();
    const milkAll = (() => { const b = subsetFn(['milk'], null, pool)(full); return b ? { cost: b.cost, parts: [{ mask: full, info: b }] } : null; })();
    const hubAll = (() => { const b = subsetFn(['hub'], null, pool)(full); return b ? { cost: b.cost, parts: [{ mask: full, info: b }] } : null; })();
    const hybrid = solve(['milk', 'hub'], null, pool);
    return { p2p, milkAll, hubAll, hybrid };
  };

  // Rincian per kapal mengapa tidak ada kombinasi layak (interval pengiriman > batas, atau lokasi tanpa RC layak).
  const explainInfeasible = (pool) => {
    const totalDaily = dailyM3.reduce((a, b) => a + b, 0);
    const lines = pool.slice(0, 8).map((v) => {
      const issues = [];
      const perCycleM3 = v.capacityM3 * p.loadFactor;
      const interval = perCycleM3 / totalDaily;
      if (interval > MAX_INTERVAL_DAYS) {
        issues.push(`interval pengiriman ${interval.toFixed(1)} hari > ${MAX_INTERVAL_DAYS} hari (demand gabungan ${Math.round(totalDaily)} < ${Math.ceil(perCycleM3 / MAX_INTERVAL_DAYS)} m³/hari)`);
      }
      stops.forEach((st, i) => {
        const r = TCR(i, v);
        if (!r.best) issues.push(`${st.name} [${sites[i].level}] tanpa RC layak (${r.all.map((x) => `${x.rc}: ${x.reason || 'tidak layak'}`).join('; ')})`);
      });
      return `${v.name}: ${issues.length ? issues.join(' | ') : 'tiap lokasi layak sendiri-sendiri, tetapi tidak ada partisi yang memenuhi interval pengiriman dan RC bersama'}`;
    });
    return `Rincian per kapal${pool.length > 8 ? ` (8 dari ${pool.length})` : ''}:\n- ${lines.join('\n- ')}`;
  };

  let strat = evalStrategies(vessels);
  let candidatePool = vessels;
  let poolExpansion = null;
  if (!Number.isFinite(strat.hybrid.cost) && topologyMode === 'hybrid' && allVessels.length > vessels.length) {
    // Pool shortlist engine terlalu sempit untuk partisi hybrid: coba seluruh armada eligible sebelum menyerah.
    const wider = evalStrategies(allVessels);
    if (Number.isFinite(wider.hybrid.cost)) {
      const known = new Set(vessels.map((v) => v.name));
      poolExpansion = { reason: 'pool shortlist engine tidak menghasilkan partisi hybrid yang layak', added: allVessels.filter((v) => !known.has(v.name)).map((v) => v.name) };
      strat = wider;
      candidatePool = allVessels;
      ctx.vessels = allVessels; // Layer 2/3 mencari spesifikasi kapal lewat ctx.vessels; harus memuat kapal tambahan
    }
  }
  const { p2p, milkAll, hubAll, hybrid } = strat;
  const hybridFeasible = Number.isFinite(hybrid.cost);
  // Hybrid hanya wajib layak bila pengguna memilih topologi hybrid; pada topologi tunggal kegagalannya cukup dilaporkan.
  if (!hybridFeasible && topologyMode === 'hybrid') {
    throw Object.assign(new Error(`Tidak ada kombinasi hybrid yang memenuhi kendala screening sub-engine. ${explainInfeasible(candidatePool)}`), { statusCode: 422 });
  }
  profiler.set('combinations', hybrid.evaluated);
  profiler.count('l1.pruned', hybrid.pruned);

  // ---- Top-K shortlist: honor the requested topology for each primary vessel
  const perVessel = [];
  for (const v of candidatePool) {
    const r = solveTopology(n, topologyMode, (mask, mode) => {
      if (mode === 'milk-run') return milkRun(mask, v);
      if (mode === 'hub-spoke') return hubSpoke(mask, v, candidatePool);
      return subsetFn(['milk', 'hub'], v, candidatePool)(mask);
    });
    if (Number.isFinite(r.cost)) perVessel.push({ vessel: v, result: r });
  }
  perVessel.sort((a, b) => a.result.cost - b.result.cost);
  if (!perVessel.length) throw Object.assign(new Error(`Tidak ada kandidat ${topologyMode} yang memenuhi kendala screening sub-engine. ${explainInfeasible(candidatePool)}`), { statusCode: 422 });
  // Vessels the sub-engine cannot use (delivery interval, terminal/RC), reported so the UI can explain why a vessel that passed the engine is missing.
  const totalDailyAll = dailyM3.reduce((a, b) => a + b, 0);
  const shortlistDropped = candidatePool.filter((v) => !perVessel.some((pv) => pv.vessel === v)).map((v) => {
    const interval = (v.capacityM3 * p.loadFactor) / totalDailyAll;
    return {
      vessel: v.name,
      reason: interval > MAX_INTERVAL_DAYS
        ? `interval pengiriman ${interval.toFixed(1)} hari melebihi batas ${MAX_INTERVAL_DAYS} hari (kapal terlalu besar untuk demand)`
        : 'tidak ada kombinasi terminal/RC yang layak untuk kapal ini',
    };
  });

  const describe = (res, label) => {
    const terminals = res.parts.flatMap((pt) => pt.info.terminals);
    const capex = terminals.reduce((s, t) => s + t.capexUsd, 0) + res.parts.reduce((s, pt) => s + (pt.info.ship.capexUsd || 0) + (pt.info.feederShip ? pt.info.feederShip.capexUsd : 0), 0);
    const annual = res.cost;
    const energy = annualM3.reduce((a, b) => a + b, 0) * mmbtuPerM3;
    return {
      label, annualUsd: annual, capexUsd: capex, opexUsdYr: annual - capex * CRF, lcosUsdPerMmbtu: annual / energy,
      clusters: res.parts.map((pt) => ({
        mode: pt.info.mode, stops: pt.info.stops.map((i) => stops[i].name), stopIds: pt.info.stops.map((i) => stops[i].id), hub: pt.info.hub != null ? stops[pt.info.hub].name : null,
        vessel: pt.info.vessel, mainVessel: pt.info.mainVessel || pt.info.vessel, feederVessel: pt.info.feederVessel || null, order: pt.info.order.map((i) => stops[i].id),
        legs: pt.info.legs.map((l, index) => ({ from: l.from === 0 ? source.id : stops[l.from - 1].id, to: l.to.map((t) => stops[t - 1].id), vessel: l.vessel, fuelT: (index === 0 ? pt.info.ship : pt.info.feederShip).fuelT })),
        distNm: +pt.info.distNm.toFixed(1), shippingUsd: pt.info.shipUsd, terminalUsd: pt.info.terminalUsd, fleet: pt.info.ship.fleet + (pt.info.feederShip ? pt.info.feederShip.fleet : 0),
        fuelT: pt.info.ship.fuelT + (pt.info.feederShip ? pt.info.feederShip.fuelT : 0),
        terminals: pt.info.terminals.map((t) => ({
          stopId: stops[t.stop].id, stop: stops[t.stop].name, rc: t.rc, rcName: t.name, level: sites[t.stop].level, requiredLengthM: t.requiredLengthM, storageM3: t.storageM3,
          capexUsd: t.capexUsd, opexUsdYr: t.opexUsdYr, annualUsd: t.annualUsd, items: t.items,
          fsruAssetName: t.fsruAssetName || null, fsuName: t.fsuName || null, fsruCostMode: t.fsruCostMode || null,
          fsruCostAlternatives: t.fsruCostAlternatives || [],
        })),
      })),
    };
  };

  const strategies = [
    ['Point-to-point', p2p], ['Milk-run (1 kapal semua titik)', milkAll], ['Hub-and-spoke (1 hub)', hubAll], ['Hybrid (optimal)', hybridFeasible ? hybrid : null],
  ].map(([name, r]) => (r && Number.isFinite(r.cost) ? { strategy: name, annualUsd: r.cost, feasible: true, savingVsP2P: p2p ? +(1 - r.cost / p2p.cost).toFixed(4) : null } : { strategy: name, feasible: false }));

  const shortlist = perVessel.slice(0, topK).map((pv, i) => ({ rank: i + 1, primaryVessel: pv.vessel.name, ...describe(pv.result, pv.vessel.name) }));
  const hybridDesc = hybridFeasible ? describe(hybrid, 'Hybrid-optimal (semua kapal)') : null;

  // ---- 3 critical points
  const p2pCost = p2p ? p2p.cost : null;
  const cp1 = {
    id: 'CP1', name: hybridDesc ? 'Titik kritis topologi (hybrid)' : `Titik kritis topologi (${topologyMode})`,
    clusters: (hybridDesc || shortlist[0]).clusters.map((c) => ({ mode: c.mode, stops: c.stops, hub: c.hub })),
    savingVsP2P: hybridFeasible && p2pCost ? +(1 - hybrid.cost / p2pCost).toFixed(4) : null,
    note: hybridDesc ? 'Cluster di mana milk-run / hub-spoke mengalahkan point-to-point.' : `Hybrid tidak layak pada pool kapal ini; cluster di bawah mengikuti topologi ${topologyMode}.`,
  };
  const cp2 = {
    id: 'CP2', name: 'Titik kritis akses (trestle vs offshore pipeline)',
    perStop: crit.map((c, i) => ({ stopId: stops[i].id, stop: c.name, level: c.level, requiredLengthM: c.requiredLengthM, breakevenLengthM: c.breakevenLengthM, bestOption: c.bestOption, criticalLevel: c.criticalLevel, margin: c.margin })),
  };
  cp2.critical = [...cp2.perStop].sort((a, b) => a.margin - b.margin)[0];
  const cp3Rows = stops.map((s, i) => {
    let flip = null;
    for (let d = 4; d <= 30; d += 0.5) {
      const a = accessOptions({ site: sites[i], receiver: 'LNGC', dReq: d });
      if (a.options.offshore.annual < a.options.trestle.annual) { flip = d; break; }
    }
    return { stopId: s.id, stop: s.name, criticalDraftM: flip ? +(flip - 2).toFixed(1) : null, maxVesselFeasible: flip ? vessels.filter((v) => v.draft <= flip - 2).sort((a, b) => b.capacityM3 - a.capacityM3)[0]?.name || null : 'all' };
  });
  const cp3 = { id: 'CP3', name: 'Titik kritis ukuran/draft kapal (batas trestle)', perStop: cp3Rows };

  return {
    layer: 1, source: { id: source.id, name: source.name },
    sites: sites.map((s, i) => ({ stopId: stops[i].id, name: stops[i].name, demandBbtud: stops[i].demandBbtud, level: s.level, levelName: levelById(s.level).name, confidence: s.classification.confidence, hsP90: s.hs, windP90Kt: s.windKt, currentKt: s.currentKt, tideM: s.tideM, shoreDistM: s.shoreDistM, profile: s.profile, source: s.source })),
    strategies, hybrid: hybridDesc, p2p: p2p ? describe(p2p, 'Point-to-point') : null, shortlist, shortlistDropped, topologyMode, criticalPoints: [cp1, cp2, cp3], criticalByStop: crit,
    optimizer: { evaluated: hybrid.evaluated, pruned: hybrid.pruned, subsetsCosted: hybrid.subsetsCosted ?? 0 },
    hybridStatus: {
      feasible: hybridFeasible, poolExpanded: Boolean(poolExpansion), addedVessels: poolExpansion?.added || [],
      note: poolExpansion
        ? `Pool kapal shortlist engine tidak cukup untuk partisi hybrid; ${poolExpansion.added.length} kapal eligible tambahan dipakai: ${poolExpansion.added.join(', ')}.`
        : (hybridFeasible ? null : `Hybrid tidak layak pada pool kapal ini; hasil topologi ${topologyMode} tetap dilaporkan. ${explainInfeasible(candidatePool)}`),
    },
    assumptions: { maxDeliveryIntervalDays: MAX_INTERVAL_DAYS, circuity: A.circuity, ownership: p.ownership, fuelUsdPerTon: p.fuelUsdPerTon },
  };
}

module.exports = { runLayer1, bbtudToDailyM3, bbtudToMmscfd };
