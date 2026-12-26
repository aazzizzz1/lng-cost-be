'use strict';
// Layer 3: DLCA-EP style evaluation: emissions, KPIs, Monte Carlo, SC0/SC1/SC2 comparison, final ranking + playback data.
const S = require('./siteData');
const { crf, mulberry32 } = require('./geo');
const { buildPlayback } = require('./layer2');
const { shipEmissionFactorDetails } = require('./refCurves');

const tri = (u, a, m, b) => { const f = (m - a) / (b - a); return u < f ? a + Math.sqrt(u * (b - a) * (m - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - m)); };
const normal = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(q * (arr.length - 1)))];

function shipEmissionsByLeg(clusters, vessels) {
  const vesselByName = new Map(vessels.map((v) => [v.name, v]));
  const genericFactor = S.EMISSION.fuelTco2PerTon;
  if (!Number.isFinite(genericFactor) || genericFactor < 0) throw new Error('Faktor emisi kapal default tidak valid');
  for (const cluster of clusters) {
    if (!Array.isArray(cluster.legs) || !cluster.legs.length) throw new Error('Leg kapal tidak tersedia untuk emisi');
    const legFuel = cluster.legs.reduce((sum, leg) => sum + leg.fuelT, 0);
    if (cluster.fuelT != null && (!Number.isFinite(legFuel) || Math.abs(cluster.fuelT - legFuel) > 1e-8 * Math.max(1, cluster.fuelT))) {
      throw new Error('Total BBM cluster tidak sesuai jumlah leg untuk emisi');
    }
  }
  const legs = clusters.flatMap((cluster) => cluster.legs.map((leg) => {
    if (!Number.isFinite(leg.fuelT) || leg.fuelT < 0) throw new Error(`BBM leg ${leg.vessel} tidak valid untuk emisi`);
    const vessel = vesselByName.get(leg.vessel);
    if (!vessel) throw new Error(`Kapal ${leg.vessel} tidak ditemukan untuk emisi`);
    const data = vessel.operatingData;
    const catalog = shipEmissionFactorDetails(data);
    const factor = catalog ? catalog.factorTco2ePerTon : genericFactor;
    return {
      vessel: leg.vessel, from: leg.from, to: leg.to, fuelT: leg.fuelT,
      factorTco2ePerTon: factor, shipCo2eT: leg.fuelT * factor,
      factorSource: catalog ? 'CATALOG_TTW_ASSUMED_LCV' : 'GENERIC_ASSUMPTION',
      fallbackReason: catalog ? null : !data ? 'Data operasi kapal tidak terhubung' : !(Number.isFinite(data.ttwGhgGco2ePerMj) && data.ttwGhgGco2ePerMj > 0) ? 'TTW kapal tidak tersedia atau tidak valid' : 'Jenis BBM tidak dikenali untuk LCV asumsi',
      fuelType: data?.fuelType ?? null, ttwGhgGco2ePerMj: catalog ? data.ttwGhgGco2ePerMj : null,
      lcvMjPerKg: catalog?.lcvMjPerKg ?? null,
      sourceFile: catalog ? data.sourceFile : null, sourceSheet: catalog ? data.sourceSheet : null, sourceRow: catalog ? data.sourceRow : null,
    };
  }));
  return { legs, totalTco2e: legs.reduce((sum, leg) => sum + leg.shipCo2eT, 0) };
}

function emissions({ annualM3, capexUsd, energyMmbtu, shipBreakdown }) {
  const A = S.ASSUMPTIONS, E = S.EMISSION;
  const co2Ship = shipBreakdown.totalTco2e;
  const ch4 = annualM3 * E.lngSlipFrac * E.ch4TonPerM3Lng * E.gwpCh4;
  const regas = (energyMmbtu * E.regasKgPerMmbtu) / 1000;
  const embodied = (capexUsd * E.embodiedKgPerUsdCapex) / 1000 / A.finance.years;
  const subtotal = co2Ship + regas + embodied;
  return {
    shipCo2T: co2Ship, methaneSlipCo2eT: ch4, regasCo2eT: regas, embodiedCo2eTYr: embodied,
    screeningSubtotalTco2eYr: subtotal,
    screeningSubtotalIntensityGco2ePerMj: (subtotal * 1e6) / (energyMmbtu * E.mjPerMmbtu),
    totalCo2eTYr: null, intensityGco2ePerMj: null,
    totalUnavailableReason: 'Cakupan metana tambahan dan TTW kapal belum diverifikasi; total dan intensitas LCA tidak dapat ditentukan tanpa risiko hitung ganda.',
    status: 'UNKNOWN', shipLegs: shipBreakdown.legs,
  };
}

const sumFuel = (clusters) => clusters.reduce((s, c) => s + (c.fuelT ?? c.legs.reduce((a, l) => a + l.fuelT, 0)), 0);

function selectedInventory(inventories) {
  return inventories.map((inventory) => {
    if (inventory.dailySeries) return inventory;
    if (typeof inventory._restoreDailySeries !== 'function') throw new Error(`Seri inventori kandidat terpilih tidak tersedia untuk lokasi ${inventory.stop}`);
    return { ...inventory, dailySeries: inventory._restoreDailySeries() };
  });
}

function describeOption(label, c, { annualM3, energy, fuelPrice, vessels }) {
  const CRF = crf(S.ASSUMPTIONS.finance.rate, S.ASSUMPTIONS.finance.years);
  const fuelT = sumFuel(c.clusters);
  const fuelUsd = fuelT * fuelPrice;
  return {
    label, annualUsd: c.annualUsd, capexUsd: c.capexUsd, opexUsdYr: c.annualUsd - c.capexUsd * CRF, lcosUsdPerMmbtu: c.annualUsd / energy,
    fuelT: Math.round(fuelT), fuelUsd, emissions: emissions({ annualM3, capexUsd: c.capexUsd, energyMmbtu: energy, shipBreakdown: shipEmissionsByLeg(c.clusters, vessels) }),
  };
}

function monteCarlo(options, { n = 2000, seed = 777, energy }) {
  const rng = mulberry32(seed);
  const draws = Array.from({ length: n }, () => ({ f: tri(rng(), 0.7, 1, 1.4), c: tri(rng(), 0.85, 1, 1.35), m: Math.exp(Math.log(0.6) + rng() * (Math.log(1.8) - Math.log(0.6))), o: 1 + 0.05 * normal(rng) }));
  const lc = options.map(() => new Float64Array(n));
  const wins = new Array(options.length).fill(0);
  for (let i = 0; i < n; i++) {
    let bi = 0, bv = Infinity;
    options.forEach((o, k) => {
      const d = draws[i];
      const annual = o.capexAnn * d.c + o.fuel * d.f + (o.other - o.weather) * d.o + o.weather * d.m;
      lc[k][i] = annual / energy;
      if (lc[k][i] < bv) { bv = lc[k][i]; bi = k; }
    });
    wins[bi]++;
  }
  return options.map((o, k) => {
    const s = Array.from(lc[k]).sort((a, b) => a - b);
    const mean = s.reduce((a, b) => a + b, 0) / n;
    return { p10: pct(s, 0.1), p50: pct(s, 0.5), p90: pct(s, 0.9), mean, sd: Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / n), probBest: wins[k] / n };
  });
}

async function runLayer3(ctx) {
  const A = S.ASSUMPTIONS;
  const CRF = crf(A.finance.rate, A.finance.years);
  const { layer1, layer2, stops, vessels, profiler, params = {}, withPlayback = true } = ctx;
  const fuelPrice = params.fuelUsdPerTon ?? A.fuelUsdPerTon;
  // Basis energi per-terminal (GIIGNL, sama dengan engine Layer 1); fallback ke ASSUMPTIONS bila terminal tak dikenal.
  const mmbtuPerM3 = Number(ctx.lngEnergyMmbtuPerM3) > 0 ? Number(ctx.lngEnergyMmbtuPerM3) : A.lngEnergyMmbtuPerM3;
  const annualM3 = stops.reduce((s, x) => s + (x.demandBbtud * 1000 * 365) / mmbtuPerM3, 0);
  const energy = stops.reduce((s, x) => s + x.demandBbtud * 1000 * 365, 0);
  const env = { annualM3, energy, fuelPrice, vessels };

  const cands = layer2.candidates.map((c) => ({ ...c, label: c.primaryVessel }));
  const described = cands.map((c) => describeOption(c.primaryVessel, c, env));
  const mcInputs = cands.map((c, i) => ({
    capexAnn: c.capexUsd * CRF, fuel: described[i].fuelUsd, other: c.annualUsd - c.capexUsd * CRF - described[i].fuelUsd, weather: Math.max(0, c.annualUsd - c.layer1AnnualUsd),
  }));
  const mc = profiler.timeSync('l3.monteCarlo', () => monteCarlo(mcInputs, { n: params.mcSamples || 2000, energy }));

  const ranking = cands.map((c, i) => ({
    primaryVessel: c.primaryVessel, feasible: c.feasible, annualUsd: c.annualUsd, capexUsd: c.capexUsd, opexUsdYr: described[i].opexUsdYr, lcosUsdPerMmbtu: c.annualUsd / energy,
    lcosP10: mc[i].p10, lcosP50: mc[i].p50, lcosP90: mc[i].p90, probBest: mc[i].probBest, emissions: described[i].emissions, weatherUplift: c.weatherUplift,
    minServiceLevel: Math.min(...c.clusters.flatMap((cl) => cl.inventory.map((r) => r.serviceLevel))), layer2Rank: c.rank,
  })).sort((a, b) => (b.feasible - a.feasible) || (a.lcosP50 - b.lcosP50));
  ranking.forEach((r, i) => { r.rank = i + 1; });
  const winner = cands.find((c) => c.primaryVessel === ranking[0].primaryVessel);

  const sc0 = layer1.p2p ? describeOption('SC0 baseline: point-to-point', layer1.p2p, env) : null;
  const sc1 = layer1.hybrid ? describeOption('SC1 hybrid (Layer 1)', layer1.hybrid, env) : null;
  const sc2 = describeOption(`SC2 ${layer1.topologyMode || 'hybrid'} + cuaca/TOM/inventory (Layer 2)`, winner, env);
  const comparison = [sc0, sc1, sc2].filter(Boolean).map((o) => ({ ...o, savingVsSC0: sc0 ? +(1 - o.annualUsd / sc0.annualUsd).toFixed(4) : null }));

  let simulation = null;
  if (withPlayback) simulation = await profiler.time('l3.playback', () => buildPlayback({ cand: winner, ctx, routes: layer2._routes }));

  return {
    layer: 3, ranking, comparison, monteCarlo: { samples: params.mcSamples || 2000, variables: ['fuel price tri(0.7,1,1.4)', 'capex tri(0.85,1,1.35)', 'weather delay logU(0.6,1.8)', 'other opex N(1,0.05)'] },
    operationalReadiness: layer2.operationalReadiness,
    selected: {
      primaryVessel: winner.primaryVessel, annualUsd: winner.annualUsd, capexUsd: winner.capexUsd, opexUsdYr: winner.opexUsdYr, lcosUsdPerMmbtu: winner.lcosUsdPerMmbtu,
      clusters: winner.clusters.map((cl) => ({ mode: cl.mode, stops: cl.stops, hub: cl.hub, vessel: cl.vessel, legs: cl.legs, terminals: cl.terminals.map((t) => ({ stop: t.stop, rc: t.rc, rcName: t.rcName, level: t.level, capexUsd: t.capexUsd, opexUsdYr: t.opexUsdYr, storageM3: t.storageM3 })), tom: cl.tom, inventory: selectedInventory(cl.inventory) })),
    },
    simulation,
  };
}

module.exports = { runLayer3, emissions, shipEmissionsByLeg, monteCarlo, selectedInventory };
