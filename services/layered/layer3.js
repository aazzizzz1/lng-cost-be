'use strict';
// Layer 3: DLCA-EP style evaluation: emissions, KPIs, Monte Carlo, SC0/SC1/SC2 comparison, final ranking + playback data.
const S = require('./siteData');
const { crf, mulberry32 } = require('./geo');
const { buildPlayback } = require('./layer2');
const refCurves = require('./refCurves');

const tri = (u, a, m, b) => { const f = (m - a) / (b - a); return u < f ? a + Math.sqrt(u * (b - a) * (m - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - m)); };
const normal = (r) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.floor(q * (arr.length - 1)))];

function emissions({ fuelT, annualM3, capexUsd, energyMmbtu, vesselName = null }) {
  const A = S.ASSUMPTIONS, E = S.EMISSION;
  const factor = refCurves.shipEmissionFactor(vesselName) ?? E.fuelTco2PerTon;
  const co2Ship = fuelT * factor;
  const ch4 = annualM3 * E.lngSlipFrac * E.ch4TonPerM3Lng * E.gwpCh4;
  const regas = (energyMmbtu * E.regasKgPerMmbtu) / 1000;
  const embodied = (capexUsd * E.embodiedKgPerUsdCapex) / 1000 / A.finance.years;
  const total = co2Ship + ch4 + regas + embodied;
  return {
    shipCo2T: co2Ship, methaneSlipCo2eT: ch4, regasCo2eT: regas, embodiedCo2eTYr: embodied, totalCo2eTYr: total,
    intensityGco2ePerMj: (total * 1e6) / (energyMmbtu * E.mjPerMmbtu),
  };
}

const sumFuel = (clusters) => clusters.reduce((s, c) => s + (c.fuelT ?? c.legs.reduce((a, l) => a + l.fuelT, 0)), 0);

function describeOption(label, c, { annualM3, energy, fuelPrice }) {
  const CRF = crf(S.ASSUMPTIONS.finance.rate, S.ASSUMPTIONS.finance.years);
  const fuelT = sumFuel(c.clusters);
  const fuelUsd = fuelT * fuelPrice;
  return {
    label, annualUsd: c.annualUsd, capexUsd: c.capexUsd, opexUsdYr: c.annualUsd - c.capexUsd * CRF, lcosUsdPerMmbtu: c.annualUsd / energy,
    fuelT: Math.round(fuelT), fuelUsd, emissions: emissions({ fuelT, annualM3, capexUsd: c.capexUsd, energyMmbtu: energy, vesselName: c.primaryVessel }),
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
  const { layer1, layer2, stops, profiler, params = {}, withPlayback = true } = ctx;
  const fuelPrice = params.fuelUsdPerTon ?? A.fuelUsdPerTon;
  const annualM3 = stops.reduce((s, x) => s + (x.demandBbtud * 1000 * 365) / A.lngEnergyMmbtuPerM3, 0);
  const energy = stops.reduce((s, x) => s + x.demandBbtud * 1000 * 365, 0);
  const env = { annualM3, energy, fuelPrice };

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
  const sc1 = describeOption('SC1 hybrid (Layer 1)', layer1.hybrid, env);
  const sc2 = describeOption('SC2 hybrid + cuaca/TOM/inventory (Layer 2)', winner, env);
  const comparison = [sc0, sc1, sc2].filter(Boolean).map((o) => ({ ...o, savingVsSC0: sc0 ? +(1 - o.annualUsd / sc0.annualUsd).toFixed(4) : null }));

  let simulation = null;
  if (withPlayback) simulation = await profiler.time('l3.playback', () => buildPlayback({ cand: winner, ctx, routes: layer2._routes }));

  return {
    layer: 3, ranking, comparison, monteCarlo: { samples: params.mcSamples || 2000, variables: ['fuel price tri(0.7,1,1.4)', 'capex tri(0.85,1,1.35)', 'weather delay logU(0.6,1.8)', 'other opex N(1,0.05)'] },
    selected: {
      primaryVessel: winner.primaryVessel, annualUsd: winner.annualUsd, capexUsd: winner.capexUsd, opexUsdYr: winner.opexUsdYr, lcosUsdPerMmbtu: winner.lcosUsdPerMmbtu,
      clusters: winner.clusters.map((cl) => ({ mode: cl.mode, stops: cl.stops, hub: cl.hub, vessel: cl.vessel, legs: cl.legs, terminals: cl.terminals.map((t) => ({ stop: t.stop, rc: t.rc, rcName: t.rcName, level: t.level, capexUsd: t.capexUsd, opexUsdYr: t.opexUsdYr, storageM3: t.storageM3 })), tom: cl.tom, inventory: cl.inventory })),
    },
    simulation,
  };
}

module.exports = { runLayer3, emissions, monteCarlo };
