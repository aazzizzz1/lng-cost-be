'use strict';
// Layer 2: weather response (VWRM), terminal operability (TOM-N/M/T) and dynamic inventory on top of Layer-1 shortlist.
const S = require('./siteData');
const { calcSpeedLoss } = require('../weatherService');
const { haversineNm, mulberry32 } = require('./geo');
const { shipCostCore, params: shipParams } = require('./shipping');
const { caches } = require('./infra');
const F = require('./forecast');
const { loadCoarseRaster, bboxOf, Router } = require('./routing');
const { levelById } = require('./siteModel');

const STEP_NM = 5;
const SCENARIOS = 8;

function speedOf(vessel, draft, wave, wind) {
  const key = `${S.DATA_VERSION}|${vessel.name}|${draft.toFixed(1)}|${wave.toFixed(1)}|${Math.round(wind)}`;
  const hit = caches.speed.get(key);
  if (hit !== undefined) { caches.speed.stats.hit++; return hit; }
  caches.speed.stats.miss++;
  const v = calcSpeedLoss({ ...vessel, draft }, Number(wave.toFixed(1)), Math.round(wind));
  caches.speed.set(key, v);
  return v;
}

function expandPath(wps, fc) {
  const pts = [];
  for (let i = 1; i < wps.length; i++) {
    const [la0, lo0] = wps[i - 1], [la1, lo1] = wps[i];
    const d = haversineNm(la0, lo0, la1, lo1);
    if (d < 1e-6) continue;
    const n = Math.max(1, Math.ceil(d / STEP_NM));
    for (let k = 0; k < n; k++) {
      const f = (k + 0.5) / n, lat = la0 + (la1 - la0) * f, lon = lo0 + (lo1 - lo0) * f;
      pts.push({ lat, lon, d: d / n, zi: fc ? F.nearestZone(fc, lat, lon) : -1 });
    }
  }
  return pts;
}

// Safe-passage limits for a transiting LNGC; a sub-step whose nearest forecast point exceeds them counts as storm exposure.
const SAIL_LIMIT = { hs: 4.0, windKt: 40 };

// Sails the sub-steps with forecast time advancing as the ship moves (weather at the ship's current position and time).
function sail(pts, vessel, draft, fc, startIdx, capture) {
  let hours = 0, nm = 0, minKt = Infinity, maxHs = 0, maxWind = 0, exceedNm = 0, worst = null;
  const speeds = [];
  for (const p of pts) {
    let wave = 0, wind = 0;
    if (fc && p.zi >= 0) {
      const idx = (startIdx + Math.floor(hours / 3)) % fc.T;
      wave = fc.wave[p.zi * fc.T + idx]; wind = fc.wind[p.zi * fc.T + idx];
      if (!Number.isFinite(wave)) wave = 0; if (!Number.isFinite(wind)) wind = 0;
    }
    const v = speedOf(vessel, draft, wave, wind);
    if (wave > maxHs) { maxHs = wave; worst = { lat: +p.lat.toFixed(3), lon: +p.lon.toFixed(3), hs: +wave.toFixed(2), windKt: +wind.toFixed(1), atHour: +hours.toFixed(1) }; }
    if (wind > maxWind) maxWind = wind;
    if (wave > SAIL_LIMIT.hs || wind > SAIL_LIMIT.windKt) exceedNm += p.d;
    hours += p.d / v; nm += p.d; speeds.push(v); if (v < minKt) minKt = v;
    if (capture) capture.push({ lat: p.lat, lon: p.lon, nm: +nm.toFixed(2), hours: +hours.toFixed(3), speedKt: +v.toFixed(2), nominalKt: vessel.speedKnot, lossPct: +((1 - v / vessel.speedKnot) * 100).toFixed(1), hs: +wave.toFixed(2), windKt: +wind.toFixed(1), draftM: +draft.toFixed(2) });
  }
  speeds.sort((a, b) => a - b);
  return { hours, nm, minKt, maxHs, maxWind, exceedNm, worst, p10Kt: speeds.length ? speeds[Math.floor(0.1 * (speeds.length - 1))] : vessel.speedKnot };
}

// TOM-N / TOM-M / TOM-T operability from the forecast series nearest to the terminal (joint, time-synchronous).
function tomFor(stop, vessel, site, fc, dReq) {
  const TOM = S.TOM_LIMITS;
  const shelterFactors = S.OPERATIONS.shelterFactors;
  const f = Math.min(1, Math.max(0.6, 0.6 + vessel.capacityM3 / 60000));
  const out = { stopId: stop.id, stop: stop.name, vessel: vessel.name, hsFactor: +f.toFixed(2) };
  const ukcOk = (dReq + (site.tideM || 0) / 2) >= vessel.draft * TOM.N.ukcFactor;
  if (!fc) return { ...out, opN: 1, opM: 1, opT: 1, opAll: 1, waitDaysPerCall: 0, ukcOk };
  const zi = F.nearestZone(fc, stop.latitude, stop.longitude);
  // Open-sea Hs is transformed to the berth with an exposure-class shelter factor [A].
  const shelter = shelterFactors[levelById(site.level).E] ?? 0.35;
  out.shelter = shelter;
  let n = 0, m = 0, t = 0, all = 0, cnt = 0;
  for (let k = 0; k < fc.T; k++) {
    const hs = fc.wave[zi * fc.T + k] * shelter, w = fc.wind[zi * fc.T + k];
    if (!Number.isFinite(hs) || !Number.isFinite(w)) continue;
    cnt++;
    const okN = ukcOk && hs <= TOM.N.Hs * f && w <= TOM.N.windKt;
    const okM = hs <= TOM.M.Hs * f && w <= TOM.M.windKt && (site.currentKt || 0) <= TOM.M.currentKt;
    const okT = hs <= TOM.T.Hs * f && w <= TOM.T.windKt;
    if (okN) n++; if (okM) m++; if (okT) t++; if (okN && okM && okT) all++;
  }
  const op = (x) => (cnt ? x / cnt : 1);
  const opAll = Math.max(0.05, op(all));
  return { ...out, opN: +op(n).toFixed(3), opM: +op(m).toFixed(3), opT: +op(t).toFixed(3), opAll: +opAll.toFixed(3), ukcOk, waitDaysPerCall: +(((1 - opAll) / opAll) * TOM.stormMeanDays).toFixed(3), zone: fc.zones[zi].region };
}

function simulateInventory({ stop, tank, dailyM3, cargoM3, intervalDays, delaysDays, rng, bor = S.ASSUMPTIONS.tank.borPerDay }) {
  const usable = tank * 0.95, safety = tank * 0.15;
  let inv = tank * 0.6, minInv = inv, sum = 0, stockoutDays = 0, belowSafety = 0, delivered = 0, unmet = 0, spill = 0;
  const arrivals = new Map();
  for (let k = 1; k * intervalDays < 365; k++) {
    const d = delaysDays.length ? delaysDays[Math.floor(rng() * delaysDays.length)] : 0;
    const day = Math.min(364, Math.max(0, Math.floor(k * intervalDays + d)));
    arrivals.set(day, (arrivals.get(day) || 0) + cargoM3);
  }
  for (let day = 0; day < 365; day++) {
    if (arrivals.has(day)) { const q = Math.min(arrivals.get(day), Math.max(0, usable - inv)); spill += arrivals.get(day) - q; inv += q; delivered += q; }
    inv *= 1 - bor;
    const need = dailyM3, take = Math.min(inv, need);
    inv -= take; unmet += need - take;
    if (take < need - 1e-9) stockoutDays++;
    if (inv < safety) belowSafety++;
    minInv = Math.min(minInv, inv); sum += inv;
  }
  return {
    stopId: stop.id, stop: stop.name, tankM3: Math.round(tank), minInventoryM3: Math.round(minInv), avgInventoryM3: Math.round(sum / 365), utilisationAvg: +(sum / 365 / tank).toFixed(3),
    stockoutDays, daysBelowSafety: belowSafety, serviceLevel: +(1 - unmet / (dailyM3 * 365)).toFixed(4), unmetM3: Math.round(unmet), deliveredM3: Math.round(delivered), refusedM3: Math.round(spill), intervalDays: +intervalDays.toFixed(2),
  };
}

// thin() keeps both ends and evenly samples interior waypoints.
function thin(wps, max) {
  if (!wps || wps.length <= max) return (wps || []).map((p) => [+p[0].toFixed(4), +p[1].toFixed(4)]);
  const out = [];
  for (let i = 0; i < max; i++) { const q = wps[Math.round((i * (wps.length - 1)) / (max - 1))]; out.push([+q[0].toFixed(4), +q[1].toFixed(4)]); }
  return out;
}

// Layer 2 deliverables (hand-off to Layer 3): actual sailing, fuel, weather delay, terminal availability, delivered LNG, inventory, stockout, service level, fleet use, emission inputs.
function layer2Outputs(cand, ctxA) {
  const legs = cand.clusters.flatMap((c) => c.legs);
  const inv = cand.clusters.flatMap((c) => c.inventory);
  const tom = cand.clusters.flatMap((c) => c.tom);
  const sum = (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0);
  const perYear = (l) => l.cycles || 0;
  const sailH = sum(legs, (l) => l.meanHours * perYear(l));
  const nomH = sum(legs, (l) => l.nominalHours * perYear(l));
  const waitH = sum(legs, (l) => l.waitDaysPerCycle * 24 * perYear(l));
  const fuelT = sum(legs, (l) => l.fuelT);
  const deliveredM3 = sum(inv, (r) => r.deliveredM3);
  const unmetM3 = sum(inv, (r) => r.unmetM3);
  const stockoutDays = sum(inv, (r) => r.stockoutDays);
  const minService = inv.length ? Math.min(...inv.map((r) => r.serviceLevel)) : 1;
  const avgService = inv.length ? sum(inv, (r) => r.serviceLevel) / inv.length : 1;
  const risk = legs.some((l) => l.weatherRisk.level === 'HIGH') ? 'HIGH' : legs.some((l) => l.weatherRisk.level === 'MEDIUM') ? 'MEDIUM' : 'LOW';
  const lowOp = tom.filter((t) => t.opAll < 0.8).map((t) => t.stop);
  const notes = [];
  if (!cand.feasible) notes.push('service level < 98% di sebagian terminal: tambah tangki atau frekuensi pengiriman');
  if (lowOp.length) notes.push(`operabilitas terminal rendah (<80%) di ${[...new Set(lowOp)].join(', ')}: pertimbangkan infrastruktur lebih terlindung`);
  if (risk !== 'LOW') notes.push('rute melewati titik forecast di atas batas Hs/angin: atur jadwal berangkat atau rute alternatif');
  return {
    actualSailingHoursYr: Math.round(sailH), nominalSailingHoursYr: Math.round(nomH), weatherDelayHoursYr: Math.round(sailH - nomH), portWaitingHoursYr: Math.round(waitH),
    actualFuelT: Math.round(fuelT),
    terminalAvailability: tom.length ? +(sum(tom, (t) => t.opAll) / tom.length).toFixed(3) : 1,
    terminalUtilisation: inv.length ? +(sum(inv, (r) => r.utilisationAvg) / inv.length).toFixed(3) : 0,
    deliveredLngM3: Math.round(deliveredM3), deliveredMmbtu: Math.round(deliveredM3 * ctxA.lngEnergyMmbtuPerM3), unmetLngM3: Math.round(unmetM3),
    stockoutDays, stockoutHours: Math.round(stockoutDays * 24), stockoutVolumeM3: Math.round(unmetM3),
    serviceLevelMin: +minService.toFixed(4), serviceLevelAvg: +avgService.toFixed(4),
    fleetSize: sum(legs, (l) => l.fleet), fleetUtilisation: legs.length ? +(sum(legs, (l) => l.fleetUtilisation) / legs.length).toFixed(3) : 0,
    emissionParams: { fuelT: Math.round(fuelT), seaDays: +(sailH / 24).toFixed(0), portDays: +(waitH / 24).toFixed(0), distanceNmYr: Math.round(sum(legs, (l) => l.distNm * perYear(l))), deliveredMmbtu: Math.round(deliveredM3 * ctxA.lngEnergyMmbtuPerM3) },
    weatherRisk: risk,
    recommendation: notes.length ? notes.join('; ') : 'layak operasi: service level, operabilitas, dan cuaca dalam batas',
    toLayer3: { primaryVessel: cand.primaryVessel, annualUsd: cand.annualUsd, capexUsd: cand.capexUsd, opexUsdYr: cand.opexUsdYr, fuelT: Math.round(fuelT), deliveredMmbtu: Math.round(deliveredM3 * ctxA.lngEnergyMmbtuPerM3), feasible: cand.feasible },
  };
}

async function runLayer2(ctx) {
  const A = S.ASSUMPTIONS, TOM = S.TOM_LIMITS;
  const BALLAST_DRAFT_FACTOR = S.OPERATIONS.ballastDraftFactor;
  const STOCKOUT_PENALTY_USD_PER_MMBTU = S.OPERATIONS.stockoutPenaltyUsdPerMmbtu;
  const { layer1, source, stops, vessels, fc, profiler, topK = 5, seed = 20260101 } = ctx;
  const p = shipParams(ctx.params || {});
  const nodes = new Map([[source.id, source], ...stops.map((s) => [s.id, s])]);
  const stopById = new Map(stops.map((s) => [s.id, s]));
  const vByName = new Map(vessels.map((v) => [v.name, v]));
  const cands = layer1.shortlist.slice(0, topK);

  const stride = ctx.rasterStride || 6;
  const raster = await profiler.time('l2.raster', () => loadCoarseRaster(bboxOf([source, ...stops], 0.6), stride, profiler));
  profiler.set('raster', { width: raster.width, height: raster.height, stride, resolutionDeg: Math.abs(raster.lonStep), cells: raster.width * raster.height });
  const router = new Router({ raster, pool: ctx.pool, ukc: ctx.ukc ?? 2 });

  // Collect every segment of every candidate, then route them in one bounded batch (cache de-duplicates the OD pairs).
  const segJobs = [];
  const segOf = (cand) => cand.clusters.map((cl) => cl.legs.map((leg) => {
    const v = vByName.get(leg.vessel);
    const seq = [leg.from, ...leg.to, leg.from];
    return { leg, vessel: v, segs: seq.slice(1).map((to, i) => ({ a: seq[i], b: to, loaded: i < seq.length - 2 })) };
  }));
  const plan = cands.map((c) => segOf(c));
  for (const cp of plan) for (const cl of cp) for (const lg of cl) for (const sg of lg.segs) {
    sg.promise = null;
    segJobs.push(sg);
  }
  profiler.set('segments', segJobs.length);
  await profiler.time('l2.routing', async () => {
    await Promise.all(plan.flat(2).flatMap((lg) => lg.segs.map((sg) => {
      const a = nodes.get(sg.a), b = nodes.get(sg.b);
      return router.route(a, b, lg.vessel.draft).then((r) => { sg.route = r; });
    })));
  });
  profiler.set('forecastScenarios', SCENARIOS);

  const rng = mulberry32(seed);
  const tomMemo = new Map();
  const tomAt = (stop, vessel) => {
    const k = `${stop.id}|${vessel.name}`;
    if (!tomMemo.has(k)) {
      const site = layer1.sites.find((s) => s.stopId === stop.id);
      tomMemo.set(k, tomFor(stop, vessel, { tideM: site.tideM, currentKt: site.currentKt, level: site.level }, fc, (vessel.draft || 7) + 2));
    }
    return tomMemo.get(k);
  };

  const results = await profiler.time('l2.weatherAndInventory', async () => cands.map((cand, ci) => {
    const clusters = cand.clusters.map((cl, cj) => {
      const lgs = plan[ci][cj];
      const clusterStops = cl.stopIds.map((id) => stopById.get(id));
      const annualOf = (ids) => ids.reduce((s, id) => s + stopById.get(id).demandBbtud * 1000 * 365 / A.lngEnergyMmbtuPerM3, 0);
      const legsOut = [];
      let shipUsd = 0;
      const tomRows = [], invRows = [];
      let deliveryDelaysByStop = new Map();
      lgs.forEach((lg, li) => {
        const v = lg.vessel;
        const segRes = lg.segs.map((sg) => {
          if (!sg.route.ok) {
            const a = nodes.get(sg.a), b = nodes.get(sg.b);
            const nm = haversineNm(a.latitude, a.longitude, b.latitude, b.longitude) * A.circuity;
            return { sg, fallback: true, nm, hours: [nm / v.speedKnot], minKt: v.speedKnot, p10Kt: v.speedKnot, avgKt: v.speedKnot };
          }
          const pts = expandPath(sg.route.waypoints, fc);
          const draft = sg.loaded ? v.draft : v.draft * BALLAST_DRAFT_FACTOR;
          const runs = Array.from({ length: SCENARIOS }, (_, s) => sail(pts, v, draft, fc, fc ? Math.floor((s * fc.T) / SCENARIOS) : 0));
          const hours = runs.map((r) => r.hours);
          return { sg, nm: runs[0].nm, hours, minKt: Math.min(...runs.map((r) => r.minKt)), p10Kt: Math.min(...runs.map((r) => r.p10Kt)), runs };
        });
        const nm = segRes.reduce((s, r) => s + r.nm, 0);
        const scenHours = Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + (r.hours[s] ?? r.hours[0]), 0));
        const meanH = scenHours.reduce((a, b) => a + b, 0) / SCENARIOS;
        const sorted = [...scenHours].sort((a, b) => a - b), p90H = sorted[Math.floor(0.9 * (SCENARIOS - 1))];
        const nominalH = nm / v.speedKnot;
        const stopsInLeg = lg.leg.to.map((id) => stopById.get(id));
        const tomsLeg = stopsInLeg.map((s) => tomAt(s, v));
        tomRows.push(...tomsLeg);
        const waitDays = tomsLeg.reduce((s, t) => s + t.waitDaysPerCall, 0);
        const volume = annualOf(lg.leg.to) + (li === 0 && cl.mode === 'hub-and-spoke' ? annualOf(cl.stopIds.filter((id) => !lg.leg.to.includes(id))) : 0);
        const ship = shipCostCore({ vessel: v, totalM3: volume, cycleSeaDays: meanH / 24, calls: lg.leg.to.length + 1, p, extraDays: waitDays });
        shipUsd += ship.annualUsd;
        const allRuns = segRes.flatMap((r) => r.runs || []);
        const worstRun = allRuns.reduce((a, r) => (!a || r.maxHs > a.maxHs ? r : a), null);
        const exceedProb = SCENARIOS && allRuns.length ? Array.from({ length: SCENARIOS }, (_, s) => segRes.some((r) => r.runs && r.runs[s].exceedNm > 0)).filter(Boolean).length / SCENARIOS : 0;
        const exceedNmMax = Math.max(0, ...Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + (r.runs ? r.runs[s].exceedNm : 0), 0)));
        const weatherRisk = {
          maxHsM: worstRun ? +worstRun.maxHs.toFixed(2) : 0, maxWindKt: +Math.max(0, ...allRuns.map((r) => r.maxWind)).toFixed(1), limitHsM: SAIL_LIMIT.hs, limitWindKt: SAIL_LIMIT.windKt,
          exceedProbability: +exceedProb.toFixed(3), exceedNm: +exceedNmMax.toFixed(1), worstPoint: worstRun ? worstRun.worst : null,
          level: exceedProb > 0.5 ? 'HIGH' : exceedProb > 0 ? 'MEDIUM' : 'LOW',
        };
        legsOut.push({
          weatherRisk,
          from: lg.leg.from, to: lg.leg.to, vessel: v.name, distNm: +nm.toFixed(1), nominalHours: +nominalH.toFixed(1), meanHours: +meanH.toFixed(1), p90Hours: +p90H.toFixed(1),
          delayHours: +(meanH - nominalH).toFixed(1), avgSpeedKt: +(nm / meanH).toFixed(2), nominalSpeedKt: v.speedKnot, p10SpeedKt: +Math.min(...segRes.map((r) => r.p10Kt)).toFixed(2), minSpeedKt: +Math.min(...segRes.map((r) => r.minKt)).toFixed(2),
          fallbackSegments: segRes.filter((r) => r.fallback).length, waitDaysPerCycle: +waitDays.toFixed(2), fleet: ship.fleet, cycleDays: +ship.cycleDays.toFixed(2), shippingUsd: ship.annualUsd, fuelT: +ship.fuelT.toFixed(0),
          cycles: +ship.cycles.toFixed(1), vesselDays: +ship.vesselDays.toFixed(0), fleetUtilisation: +ship.utilisation.toFixed(3), volumeM3: Math.round(volume),
          // map polylines (thinned) so the shared map can draw the Layer 2 route without any new routing
          segments: segRes.map((r) => ({ from: r.sg.a, to: r.sg.b, loaded: r.sg.loaded, nm: +r.nm.toFixed(1), fallback: !!r.fallback, points: thin(r.sg.route.ok ? r.sg.route.waypoints : [[nodes.get(r.sg.a).latitude, nodes.get(r.sg.a).longitude], [nodes.get(r.sg.b).latitude, nodes.get(r.sg.b).longitude]], 160) })),
        });
        // delivery-time deviations for the inventory model (days)
        const devDays = scenHours.map((h) => (h - meanH) / 24);
        for (const t of tomsLeg) {
          const storm = Array.from({ length: 6 }, () => (rng() < 1 - t.opAll ? -Math.log(1 - rng()) * TOM.stormMeanDays : 0));
          deliveryDelaysByStop.set(t.stopId, devDays.flatMap((d) => storm.map((s) => d + s)));
        }
        lg._ship = ship; lg._cycleDays = ship.cycleDays;
      });
      const transship = cl.mode === 'hub-and-spoke' ? 0.5 * annualOf(cl.stopIds.filter((id) => id !== stops.find((s) => s.name === cl.hub)?.id)) : 0;
      for (const t of cl.terminals) {
        const stop = stopById.get(t.stopId);
        const lg = lgs.find((l) => l.leg.to.includes(t.stopId));
        const v = lg.vessel;
        const interval = lg._cycleDays / lg._ship.fleet;
        const daily = stop.demandBbtud * 1000 / A.lngEnergyMmbtuPerM3;
        invRows.push(simulateInventory({ stop, tank: t.storageM3, dailyM3: daily, cargoM3: Math.min(v.capacityM3 * p.loadFactor, daily * interval), intervalDays: interval, delaysDays: deliveryDelaysByStop.get(stop.id) || [], rng }));
      }
      const penalty = invRows.reduce((s, r) => s + r.unmetM3 * A.lngEnergyMmbtuPerM3 * STOCKOUT_PENALTY_USD_PER_MMBTU, 0);
      const annual = shipUsd + cl.terminalUsd + transship + penalty;
      return { mode: cl.mode, stops: cl.stops, hub: cl.hub, vessel: cl.vessel, legs: legsOut, tom: tomRows, inventory: invRows, shippingUsd: shipUsd, terminalUsd: cl.terminalUsd, transshipUsd: transship, stockoutPenaltyUsd: penalty, annualUsd: annual, terminals: cl.terminals };
    });
    const annual = clusters.reduce((s, c) => s + c.annualUsd, 0);
    const energy = stops.reduce((s, x) => s + x.demandBbtud * 1000 * 365, 0);
    return {
      primaryVessel: cand.primaryVessel, layer1Rank: cand.rank, layer1AnnualUsd: cand.annualUsd, annualUsd: annual, capexUsd: cand.capexUsd, opexUsdYr: annual - cand.capexUsd * require('./geo').crf(A.finance.rate, A.finance.years),
      lcosUsdPerMmbtu: annual / energy, weatherUplift: +(annual / cand.annualUsd - 1).toFixed(4), clusters,
      feasible: clusters.every((c) => c.inventory.every((r) => r.serviceLevel >= 0.98)),
    };
  }));
  results.sort((a, b) => (b.feasible - a.feasible) || (a.annualUsd - b.annualUsd));
  results.forEach((r, i) => { r.rank = i + 1; r.outputs = layer2Outputs(r, A); });
  // Routes stay server-side (non-enumerable) so Layer 3 reuses them and never routes again.
  const routeStore = new Map();
  cands.forEach((cand, ci) => plan[ci].forEach((cl, cj) => cl.forEach((lg, li) => lg.segs.forEach((sg, si) => routeStore.set(`${cand.primaryVessel}|${cj}|${li}|${si}`, sg.route)))));
  const out = {
    layer: 2, candidates: results, scenarios: SCENARIOS,
    method: { vwrm: 'Holtrop-Mennen speed loss, forecast advanced with ship time', tom: 'joint N/M/T operability on forecast series', inventory: 'daily balance 365 d, seeded stochastic delays', router: 'bidirectional A* on BATNAS coarse raster', weatherRisk: `exposure of every 3 NM sub-step to nearest forecast point vs Hs>${SAIL_LIMIT.hs} m or wind>${SAIL_LIMIT.windKt} kt, over all forecast start times` },
    routerStats: ctx.pool ? ctx.pool.report() : null,
  };
  Object.defineProperty(out, '_routes', { value: routeStore, enumerable: false });
  return out;
}

// Playback track for the selected candidate (all legs, all segments, forecast advancing with time).
async function buildPlayback({ cand, ctx, routes }) {
  const BALLAST_DRAFT_FACTOR = S.OPERATIONS.ballastDraftFactor;
  const { source, stops, vessels, fc } = ctx;
  const nodes = new Map([[source.id, source], ...stops.map((s) => [s.id, s])]);
  const vByName = new Map(vessels.map((v) => [v.name, v]));
  const tracks = [];
  for (const [cj, cl] of cand.clusters.entries()) {
    for (const [li, lg] of cl.legs.entries()) {
      const v = vByName.get(lg.vessel);
      const seq = [lg.from, ...lg.to, lg.from];
      const samples = []; let nmOff = 0, hOff = 0;
      const startIdx = fc ? Math.floor(fc.T / 2) : 0;
      for (let i = 1; i < seq.length; i++) {
        const loaded = i < seq.length - 1;
        const r = routes?.get(`${cand.primaryVessel}|${cj}|${li}|${i - 1}`);
        const wps = r && r.ok ? r.waypoints : [[nodes.get(seq[i - 1]).latitude, nodes.get(seq[i - 1]).longitude], [nodes.get(seq[i]).latitude, nodes.get(seq[i]).longitude]];
        const pts = expandPath(wps, fc);
        const cap = [];
        const draft = loaded ? v.draft : v.draft * BALLAST_DRAFT_FACTOR;
        const startHere = (startIdx + Math.floor(hOff / 3)) % (fc ? fc.T : 1);
        sail(pts, v, draft, fc, startHere, cap);
        for (const s of cap) samples.push({ ...s, nm: +(s.nm + nmOff).toFixed(2), hours: +(s.hours + hOff).toFixed(3), loaded, toId: seq[i] });
        const last = cap[cap.length - 1];
        if (last) { nmOff += last.nm; hOff += last.hours; }
      }
      const step = Math.max(1, Math.ceil(samples.length / 600));
      tracks.push({
        vessel: v.name, capacityM3: v.capacityM3, nominalKt: v.speedKnot, draftLoadedM: v.draft, draftBallastM: +(v.draft * BALLAST_DRAFT_FACTOR).toFixed(2),
        from: lg.from, stops: lg.to, totalNm: +nmOff.toFixed(1), totalHours: +hOff.toFixed(1),
        points: samples.filter((_, i) => i % step === 0 || i === samples.length - 1),
      });
    }
  }
  return { tracks };
}

module.exports = { runLayer2, buildPlayback, tomFor, simulateInventory };
