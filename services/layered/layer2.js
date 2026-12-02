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
function sail(pts, vessel, draft, fc, startIdx, capture, elapsedHours = 0) {
  let hours = 0, nm = 0, minKt = Infinity, maxHs = 0, maxWind = 0, exceedNm = 0, worst = null;
  let weatherMissing = !fc;
  const speeds = [];
  for (const p of pts) {
    let wave = null, wind = null;
    if (fc && p.zi >= 0) {
      const idx = startIdx + Math.floor((elapsedHours + hours) / 3);
      if (idx >= 0 && idx < fc.T) {
        wave = fc.wave[p.zi * fc.T + idx]; wind = fc.wind[p.zi * fc.T + idx];
      }
    }
    const available = Number.isFinite(wave) && Number.isFinite(wind);
    if (!available) weatherMissing = true;
    const v = speedOf(vessel, draft, available ? wave : 0, available ? wind : 0);
    if (available && wave > maxHs) { maxHs = wave; worst = { lat: +p.lat.toFixed(3), lon: +p.lon.toFixed(3), hs: +wave.toFixed(2), windKt: +wind.toFixed(1), atHour: +(elapsedHours + hours).toFixed(1) }; }
    if (available && wind > maxWind) maxWind = wind;
    if (available && (wave > SAIL_LIMIT.hs || wind > SAIL_LIMIT.windKt)) exceedNm += p.d;
    hours += p.d / v; nm += p.d; speeds.push(v); if (v < minKt) minKt = v;
    if (capture) capture.push({ lat: p.lat, lon: p.lon, nm: +nm.toFixed(2), hours: +hours.toFixed(3), speedKt: +v.toFixed(2), nominalKt: vessel.speedKnot, lossPct: available ? +((1 - v / vessel.speedKnot) * 100).toFixed(1) : null, hs: available ? +wave.toFixed(2) : null, windKt: available ? +wind.toFixed(1) : null, weatherMissing: !available, draftM: +draft.toFixed(2) });
  }
  speeds.sort((a, b) => a - b);
  return { hours, nm, minKt, maxHs, maxWind, exceedNm, worst, weatherMissing, p10Kt: speeds.length ? speeds[Math.floor(0.1 * (speeds.length - 1))] : vessel.speedKnot };
}

function simulateLegSegments({ segs, vessel, fc, nodes, circuity, ballastDraftFactor, portDaysByStop }) {
  const elapsed = new Array(SCENARIOS).fill(0);
  const completionHoursByStop = new Map();
  const results = segs.map((sg, index) => {
    let result;
    if (!sg.route.ok) {
      const a = nodes.get(sg.a), b = nodes.get(sg.b);
      const nm = haversineNm(a.latitude, a.longitude, b.latitude, b.longitude) * circuity;
      result = { sg, fallback: true, nm, hours: [nm / vessel.speedKnot], minKt: vessel.speedKnot, p10Kt: vessel.speedKnot };
    } else {
      const pts = expandPath(sg.route.waypoints, fc);
      const draft = sg.loaded ? vessel.draft : vessel.draft * ballastDraftFactor;
      const runs = Array.from({ length: SCENARIOS }, (_, s) => sail(pts, vessel, draft, fc, fc ? Math.floor((s * fc.T) / SCENARIOS) : 0, null, elapsed[s]));
      result = { sg, nm: runs[0].nm, hours: runs.map((r) => r.hours), minKt: Math.min(...runs.map((r) => r.minKt)), p10Kt: Math.min(...runs.map((r) => r.p10Kt)), runs };
    }
    for (let s = 0; s < SCENARIOS; s++) elapsed[s] += result.hours[s] ?? result.hours[0];
    if (index < segs.length - 1) {
      const days = portDaysByStop.get(sg.b);
      if (!Number.isFinite(days) || days < 0) throw new Error(`Durasi pelabuhan tidak valid untuk lokasi ${sg.b}`);
      for (let s = 0; s < SCENARIOS; s++) elapsed[s] += days * 24;
      completionHoursByStop.set(sg.b, elapsed.slice());
    }
    return result;
  });
  return { results, completionHoursByStop };
}

function weatherRiskForSegments(segRes) {
  const allRuns = segRes.flatMap((r) => r.runs || []);
  const incomplete = segRes.some((r) => r.fallback || r.runs?.length !== SCENARIOS || r.runs.some((run) => run.weatherMissing));
  const base = { limitHsM: SAIL_LIMIT.hs, limitWindKt: SAIL_LIMIT.windKt };
  if (incomplete || !allRuns.length) return { ...base, maxHsM: null, maxWindKt: null, exceedProbability: null, exceedNm: null, worstPoint: null, level: 'UNKNOWN' };
  const worstRun = allRuns.reduce((a, r) => (!a || r.maxHs > a.maxHs ? r : a), null);
  const exceedProb = Array.from({ length: SCENARIOS }, (_, s) => segRes.some((r) => r.runs[s].exceedNm > 0)).filter(Boolean).length / SCENARIOS;
  const exceedNmMax = Math.max(0, ...Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + r.runs[s].exceedNm, 0)));
  return { ...base, maxHsM: +worstRun.maxHs.toFixed(2), maxWindKt: +Math.max(0, ...allRuns.map((r) => r.maxWind)).toFixed(1),
    exceedProbability: +exceedProb.toFixed(3), exceedNm: +exceedNmMax.toFixed(1), worstPoint: worstRun.worst,
    level: exceedProb > 0.5 ? 'HIGH' : exceedProb > 0 ? 'MEDIUM' : 'LOW' };
}

function phaseSeaDays(segRes) {
  const hours = { laden: 0, ballast: 0 };
  for (const r of segRes) {
    const meanHours = Array.from({ length: SCENARIOS }, (_, i) => r.hours[i] ?? r.hours[0]).reduce((a, b) => a + b, 0) / SCENARIOS;
    if (!Number.isFinite(meanHours) || meanHours < 0) throw new Error('Durasi segmen untuk perhitungan BBM tidak valid');
    hours[r.sg.loaded ? 'laden' : 'ballast'] += meanHours;
  }
  return { laden: hours.laden / 24, ballast: hours.ballast / 24 };
}

function validateForecastTimeline(fc, locationName) {
  const error = () => Object.assign(new Error(`Data cuaca untuk TOM ${locationName} tidak tersedia atau rentang waktu 3 jam tidak lengkap`), { statusCode: 422 });
  if (!fc || !Number.isInteger(fc.T) || fc.T <= 0 || !Array.isArray(fc.timestamps) || fc.timestamps.length !== fc.T) throw error();
  for (let i = 0; i < fc.T; i++) {
    if (!Number.isFinite(fc.timestamps[i]) || (i > 0 && fc.timestamps[i] - fc.timestamps[i - 1] !== 3 * 3600000)) throw error();
  }
  if (fc.start != null && (!Number.isFinite(Date.parse(fc.start)) || fc.timestamps[0] !== Date.parse(fc.start))) throw error();
  if (fc.end != null && (!Number.isFinite(Date.parse(fc.end)) || fc.timestamps[fc.T - 1] !== Date.parse(fc.end))) throw error();
}

// TOM-N / TOM-M / TOM-T operability from the forecast series nearest to the terminal (joint, time-synchronous).
function tomFor(stop, vessel, site, fc, dReq) {
  const TOM = S.TOM_LIMITS;
  const shelterFactors = S.OPERATIONS.shelterFactors;
  const f = Math.min(1, Math.max(0.6, 0.6 + vessel.capacityM3 / 60000));
  const out = { stopId: stop.id, stop: stop.name, vessel: vessel.name, hsFactor: +f.toFixed(2) };
  const ukcOk = (dReq + (site.tideM || 0) / 2) >= vessel.draft * TOM.N.ukcFactor;
  validateForecastTimeline(fc, stop.name);
  const zi = F.nearestZone(fc, stop.latitude, stop.longitude);
  // Open-sea Hs is transformed to the berth with an exposure-class shelter factor [A].
  const shelter = shelterFactors[levelById(site.level).E] ?? 0.35;
  out.shelter = shelter;
  let n = 0, m = 0, t = 0, all = 0, cnt = 0;
  for (let k = 0; k < fc.T; k++) {
    const hs = fc.wave[zi * fc.T + k] * shelter, w = fc.wind[zi * fc.T + k];
    if (!Number.isFinite(hs) || !Number.isFinite(w)) {
      throw Object.assign(new Error(`Data cuaca untuk TOM ${stop.name} tidak lengkap pada indeks ${k}; operabilitas tidak dapat dihitung`), { statusCode: 422 });
    }
    cnt++;
    const okN = ukcOk && hs <= TOM.N.Hs * f && w <= TOM.N.windKt;
    const okM = hs <= TOM.M.Hs * f && w <= TOM.M.windKt && (site.currentKt || 0) <= TOM.M.currentKt;
    const okT = hs <= TOM.T.Hs * f && w <= TOM.T.windKt;
    if (okN) n++; if (okM) m++; if (okT) t++; if (okN && okM && okT) all++;
  }
  const op = (x) => x / cnt;
  const opAll = op(all);
  if (opAll === 0) {
    throw Object.assign(new Error(`Tidak ada frame TOM yang memenuhi batas model untuk ${stop.name} dan ${vessel.name}; waktu tunggu tidak dapat diperkirakan`), { statusCode: 422 });
  }
  return { ...out, opN: +op(n).toFixed(3), opM: +op(m).toFixed(3), opT: +op(t).toFixed(3), opAll: +opAll.toFixed(3), ukcOk, waitDaysPerCall: +(((1 - opAll) / opAll) * TOM.stormMeanDays).toFixed(3), zone: fc.zones[zi].region };
}

function simulateInventory({ stop, tank, dailyM3, cargoM3, intervalDays, delaysDays, rng, bor = S.ASSUMPTIONS.tank.borPerDay }) {
  const arrivals = new Map();
  for (let k = 1; k * intervalDays < 365; k++) {
    const d = delaysDays.length ? delaysDays[Math.floor(rng() * delaysDays.length)] : 0;
    const day = Math.min(364, Math.max(0, Math.floor(k * intervalDays + d)));
    arrivals.set(day, (arrivals.get(day) || 0) + cargoM3);
  }
  const result = inventoryBalance({ stop, tank, dailyM3, intervalDays, bor, arrivals });
  Object.defineProperty(result, '_restoreDailySeries', {
    value: () => inventoryBalance({ stop, tank, dailyM3, intervalDays, bor, arrivals }).dailySeries,
    enumerable: false,
  });
  return result;
}

function inventoryBalance({ stop, tank, dailyM3, intervalDays, bor, arrivals }) {
  const usable = tank * 0.95, safety = tank * 0.15;
  let inv = tank * 0.6, minInv = inv, sum = 0, stockoutDays = 0, belowSafety = 0, delivered = 0, unmet = 0, spill = 0;
  const dailySeries = [];
  for (let day = 0; day < 365; day++) {
    const openingM3 = inv;
    const offeredM3 = arrivals.get(day) || 0;
    const acceptedM3 = Math.min(offeredM3, Math.max(0, usable - inv));
    const refusedM3 = offeredM3 - acceptedM3;
    spill += refusedM3; inv += acceptedM3; delivered += acceptedM3;
    const boilOffM3 = inv * bor;
    inv *= 1 - bor;
    const need = dailyM3, take = Math.min(inv, need);
    inv -= take; unmet += need - take;
    if (take < need - 1e-9) stockoutDays++;
    if (inv < safety) belowSafety++;
    minInv = Math.min(minInv, inv); sum += inv;
    dailySeries.push({ day, openingM3, offeredM3, acceptedM3, refusedM3, boilOffM3, demandM3: need, suppliedM3: take, unmetM3: need - take, closingM3: inv });
  }
  return {
    stopId: stop.id, stop: stop.name, tankM3: Math.round(tank), minInventoryM3: Math.round(minInv), avgInventoryM3: Math.round(sum / 365), utilisationAvg: +(sum / 365 / tank).toFixed(3),
    stockoutDays, daysBelowSafety: belowSafety, serviceLevel: +(1 - unmet / (dailyM3 * 365)).toFixed(4), unmetM3: Math.round(unmet), deliveredM3: Math.round(delivered), refusedM3: Math.round(spill), intervalDays: +intervalDays.toFixed(2),
    capacityExactM3: tank, dailyDemandM3: dailyM3, dailySeries,
  };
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
  const risk = legs.some((l) => l.weatherRisk.level === 'HIGH') ? 'HIGH' : legs.some((l) => l.weatherRisk.level === 'UNKNOWN') ? 'UNKNOWN' : legs.some((l) => l.weatherRisk.level === 'MEDIUM') ? 'MEDIUM' : 'LOW';
  const lowOp = tom.filter((t) => t.opAll < 0.8).map((t) => t.stop);
  const notes = [];
  if (legs.some((l) => l.segments.some((s) => s.fallback || !s.startConnector?.withinNavigableGridCell || !s.endConnector?.withinNavigableGridCell))) {
    notes.push('sebagian rute atau sambungan ke grid belum diperiksa terhadap kedalaman; verifikasi navigasi diperlukan');
  }
  if (!cand.feasible) notes.push('service level < 98% di sebagian terminal: tambah tangki atau frekuensi pengiriman');
  if (lowOp.length) notes.push(`operabilitas terminal rendah (<80%) di ${[...new Set(lowOp)].join(', ')}: pertimbangkan infrastruktur lebih terlindung`);
  if (legs.some((l) => l.weatherRisk.level === 'UNKNOWN')) notes.push('risiko cuaca sebagian rute tidak diketahui karena rute atau data cuaca tidak tersedia');
  if (legs.some((l) => l.weatherRisk.level === 'HIGH' || l.weatherRisk.level === 'MEDIUM')) notes.push('rute melewati titik forecast di atas batas Hs/angin model: pertimbangkan jadwal atau rute alternatif');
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
    recommendation: notes.length ? notes.join('; ') : 'hasil screening model berada dalam batas asumsi; keselamatan operasi belum diverifikasi',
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
      return router.route(a, b, lg.vessel.draft).then((r) => {
        // Same leg already routed by the Layer 1 engine (A* BATNAS, vessel draft): use its waypoints/distance so Layer 2/3
        // sail the same route as the engine view; the grid result only keeps the depth screening and connectors.
        const eng = ctx.engineRoutes?.get(`${lg.vessel.name}|${a.name}|${b.name}`);
        sg.route = eng ? { ...(r && r.ok ? r : { depthScreening: null, startConnector: null, endConnector: null }), ok: true, nm: eng.nm, waypoints: eng.waypoints, source: 'engine' } : r;
      });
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
      let shipUsd = 0, weatherIncrementUsd = 0;
      const tomRows = [], invRows = [];
      let deliveryDelaysByStop = new Map();
      lgs.forEach((lg, li) => {
        const v = lg.vessel;
        const stopsInLeg = lg.leg.to.map((id) => stopById.get(id));
        const tomsLeg = stopsInLeg.map((s) => tomAt(s, v));
        tomRows.push(...tomsLeg);
        const waitDays = tomsLeg.reduce((s, t) => s + t.waitDaysPerCall, 0);
        const portDaysByStop = new Map(tomsLeg.map((t) => [t.stopId, p.portDaysPerCall + t.waitDaysPerCall]));
        const { results: segRes, completionHoursByStop } = simulateLegSegments({
          segs: lg.segs, vessel: v, fc, nodes, circuity: A.circuity, ballastDraftFactor: BALLAST_DRAFT_FACTOR, portDaysByStop,
        });
        const nm = segRes.reduce((s, r) => s + r.nm, 0);
        const scenHours = Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + (r.hours[s] ?? r.hours[0]), 0));
        const meanH = scenHours.reduce((a, b) => a + b, 0) / SCENARIOS;
        const sorted = [...scenHours].sort((a, b) => a - b), p90H = sorted[Math.floor(0.9 * (SCENARIOS - 1))];
        const nominalH = nm / v.speedKnot;
        const volume = annualOf(lg.leg.to) + (li === 0 && cl.mode === 'hub-and-spoke' ? annualOf(cl.stopIds.filter((id) => !lg.leg.to.includes(id))) : 0);
        const ship = shipCostCore({ vessel: v, totalM3: volume, cycleSeaDays: meanH / 24, seaDaysByPhase: phaseSeaDays(segRes), calls: lg.leg.to.length + 1, p, extraDays: waitDays });
        shipUsd += ship.annualUsd;
        if (cand.matrixSelection) {
          const nominalDays = segRes.reduce((days, r) => {
            days[r.sg.loaded ? 'laden' : 'ballast'] += r.nm / v.speedKnot / 24;
            return days;
          }, { laden: 0, ballast: 0 });
          const nominalShip = shipCostCore({ vessel: v, totalM3: volume, cycleSeaDays: nominalDays.laden + nominalDays.ballast,
            seaDaysByPhase: nominalDays, calls: lg.leg.to.length + 1, p });
          weatherIncrementUsd += ship.annualUsd - nominalShip.annualUsd;
        }
        const weatherRisk = weatherRiskForSegments(segRes);
        legsOut.push({
          weatherRisk,
          from: lg.leg.from, to: lg.leg.to, vessel: v.name, distNm: +nm.toFixed(1), nominalHours: +nominalH.toFixed(1), meanHours: +meanH.toFixed(1), p90Hours: +p90H.toFixed(1),
          delayHours: +(meanH - nominalH).toFixed(1), avgSpeedKt: +(nm / meanH).toFixed(2), nominalSpeedKt: v.speedKnot, p10SpeedKt: +Math.min(...segRes.map((r) => r.p10Kt)).toFixed(2), minSpeedKt: +Math.min(...segRes.map((r) => r.minKt)).toFixed(2),
          fallbackSegments: segRes.filter((r) => r.fallback).length, waitDaysPerCycle: +waitDays.toFixed(2), fleet: ship.fleet, cycleDays: +ship.cycleDays.toFixed(2), shippingUsd: ship.annualUsd, fuelT: ship.fuelT, fuelUsd: ship.fuelUsd, fuelBreakdown: ship.fuelBreakdown,
          operatingData: v.operatingData,
          cycles: +ship.cycles.toFixed(1), vesselDays: +ship.vesselDays.toFixed(0), fleetUtilisation: +ship.utilisation.toFixed(3), volumeM3: Math.round(volume),
          segments: segRes.map((r) => ({
            from: r.sg.a, to: r.sg.b, loaded: r.sg.loaded, nm: +r.nm.toFixed(1), fallback: !!r.fallback, routeSource: r.sg.route.source || 'grid',
            fallbackReason: r.fallback ? r.sg.route.reason : null,
            startConnector: r.sg.route.startConnector || null, endConnector: r.sg.route.endConnector || null,
            depthScreening: r.sg.route.depthScreening || null,
            points: r.sg.route.ok ? r.sg.route.waypoints : [[nodes.get(r.sg.a).latitude, nodes.get(r.sg.a).longitude], [nodes.get(r.sg.b).latitude, nodes.get(r.sg.b).longitude]],
          })),
        });
        // delivery-time deviations for the inventory model (days)
        for (const t of tomsLeg) {
          const hours = completionHoursByStop.get(t.stopId);
          if (!hours) throw new Error(`Waktu penyelesaian pelabuhan tidak tersedia untuk ${t.stop}`);
          const mean = hours.reduce((a, b) => a + b, 0) / SCENARIOS;
          const devDays = hours.map((h) => (h - mean) / 24);
          const storm = Array.from({ length: 6 }, () => (rng() < 1 - t.opAll ? -Math.log(1 - rng()) * TOM.stormMeanDays : 0));
          deliveryDelaysByStop.set(t.stopId, devDays.flatMap((d) => storm.map((s) => d + s)));
        }
        lg._ship = ship; lg._cycleDays = ship.cycleDays;
      });
      const transship = cand.matrixSelection ? cl.hubTransferAnnualUsd : cl.mode === 'hub-and-spoke' ? 0.5 * annualOf(cl.stopIds.filter((id) => id !== stops.find((s) => s.name === cl.hub)?.id)) : 0;
      for (const t of cl.terminals) {
        const stop = stopById.get(t.stopId);
        const lg = lgs.find((l) => l.leg.to.includes(t.stopId));
        const v = lg.vessel;
        const interval = lg._cycleDays / lg._ship.fleet;
        const daily = stop.demandBbtud * 1000 / A.lngEnergyMmbtuPerM3;
        invRows.push(simulateInventory({ stop, tank: t.storageM3, dailyM3: daily, cargoM3: Math.min(v.capacityM3 * p.loadFactor, daily * interval), intervalDays: interval, delaysDays: deliveryDelaysByStop.get(stop.id) || [], rng }));
      }
      const penalty = invRows.reduce((s, r) => s + r.unmetM3 * A.lngEnergyMmbtuPerM3 * STOCKOUT_PENALTY_USD_PER_MMBTU, 0);
      const annual = cand.matrixSelection
        ? cl.engineNetAnnualUsd + cl.terminalUsd + transship + weatherIncrementUsd + penalty
        : shipUsd + cl.terminalUsd + transship + penalty;
      return { mode: cl.mode, stops: cl.stops, hub: cl.hub, vessel: cl.vessel, legs: legsOut, tom: tomRows, inventory: invRows, shippingUsd: shipUsd, terminalUsd: cl.terminalUsd, transshipUsd: transship, stockoutPenaltyUsd: penalty, annualUsd: annual, terminals: cl.terminals,
        ...(cand.matrixSelection ? { engineNetAnnualUsd: cl.engineNetAnnualUsd, weatherIncrementUsd } : {}) };
    });
    const annual = clusters.reduce((s, c) => s + c.annualUsd, 0) + (cand.matrixSelection?.originAnnualUsd ?? 0);
    const energy = stops.reduce((s, x) => s + x.demandBbtud * 1000 * 365, 0);
    return {
      primaryVessel: cand.primaryVessel, layer1Rank: cand.rank, layer1AnnualUsd: cand.annualUsd, annualUsd: annual, capexUsd: cand.capexUsd,
      opexUsdYr: cand.matrixSelection
        ? cand.opexUsdYr + clusters.reduce((s, c) => s + c.weatherIncrementUsd + c.stockoutPenaltyUsd, 0)
        : annual - cand.capexUsd * require('./geo').crf(A.finance.rate, A.finance.years),
      ...(cand.matrixSelection ? { matrixSelection: cand.matrixSelection } : {}),
      lcosUsdPerMmbtu: annual / energy, weatherUplift: +(annual / cand.annualUsd - 1).toFixed(4), clusters,
      feasible: clusters.every((c) => c.inventory.every((r) => r.serviceLevel >= 0.98)),
    };
  }));
  results.sort((a, b) => (b.feasible - a.feasible) || (a.annualUsd - b.annualUsd));
  results.slice(1).forEach((candidate) => candidate.clusters.forEach((cluster) => cluster.inventory.forEach((inventory) => { delete inventory.dailySeries; })));
  results.forEach((r, i) => { r.rank = i + 1; r.outputs = layer2Outputs(r, A); });
  // Routes stay server-side (non-enumerable) so Layer 3 reuses them and never routes again.
  const routeStore = new Map();
  cands.forEach((cand, ci) => plan[ci].forEach((cl, cj) => cl.forEach((lg, li) => lg.segs.forEach((sg, si) => routeStore.set(`${cand.primaryVessel}|${cj}|${li}|${si}`, sg.route)))));
  const out = {
    layer: 2, candidates: results, scenarios: SCENARIOS, subEngineDropped: layer1.shortlistDropped || [], vesselRestriction: layer1.vesselRestriction || null,
    operationalReadiness: {
      status: 'UNKNOWN',
      reasons: [
        'Jadwal loading, unloading, berthing dan unberthing per aktivitas belum dimodelkan.',
        'Metode, kompatibilitas dan jadwal STS belum diverifikasi.',
        'Batas operasi dan UKC per lokasi, kapal dan waktu belum diverifikasi.',
      ],
    },
    method: { topologyMode: layer1.topologyMode, vwrm: 'weather advanced across segments and model port time; unavailable forecast uses nominal speed and UNKNOWN risk', tom: 'joint N/M/T operability on forecast series', inventory: 'daily balance 365 d, seeded stochastic delays', router: 'bidirectional A* on BATNAS coarse raster', weatherRisk: `exposure of sub-steps up to ${STEP_NM} NM to nearest forecast point vs Hs>${SAIL_LIMIT.hs} m or wind>${SAIL_LIMIT.windKt} kt, over all forecast start times`,
      ...(cands.some((c) => c.matrixSelection) ? { costBasis: 'legacy matrix annual plus model ship cost change from nominal routing to weather/TOM plus inventory penalty; scenario weather risk may overlap' } : {}) },
    routerStats: ctx.pool ? ctx.pool.report() : null,
  };
  Object.defineProperty(out, '_routes', { value: routeStore, enumerable: false });
  return out;
}

// Playback track for the selected candidate (all legs, all segments, forecast advancing with time).
async function buildPlayback({ cand, ctx, routes }) {
  const BALLAST_DRAFT_FACTOR = S.OPERATIONS.ballastDraftFactor;
  const { source, stops, vessels, fc } = ctx;
  const p = shipParams(ctx.params || {});
  const nodes = new Map([[source.id, source], ...stops.map((s) => [s.id, s])]);
  const vByName = new Map(vessels.map((v) => [v.name, v]));
  const tracks = [];
  for (const [cj, cl] of cand.clusters.entries()) {
    for (const [li, lg] of cl.legs.entries()) {
      const v = vByName.get(lg.vessel);
      const seq = [lg.from, ...lg.to, lg.from];
      const samples = []; let nmOff = 0, hOff = 0, routeFallback = false;
      const startIdx = fc ? Math.floor(fc.T / 2) : 0;
      for (let i = 1; i < seq.length; i++) {
        const loaded = i < seq.length - 1;
        const r = routes?.get(`${cand.primaryVessel}|${cj}|${li}|${i - 1}`);
        const fallback = !r || !r.ok;
        if (fallback) routeFallback = true;
        const wps = r && r.ok ? r.waypoints : [[nodes.get(seq[i - 1]).latitude, nodes.get(seq[i - 1]).longitude], [nodes.get(seq[i]).latitude, nodes.get(seq[i]).longitude]];
        const pts = expandPath(wps, fallback ? null : fc);
        if (fallback) for (const point of pts) point.d *= S.ASSUMPTIONS.circuity;
        const cap = [];
        const draft = loaded ? v.draft : v.draft * BALLAST_DRAFT_FACTOR;
        const sailed = sail(pts, v, draft, fallback ? null : fc, startIdx, cap, hOff);
        for (const s of cap) samples.push({ ...s, nm: +(s.nm + nmOff).toFixed(2), hours: +(s.hours + hOff).toFixed(3), loaded, toId: seq[i] });
        nmOff += sailed.nm; hOff += sailed.hours;
        if (i < seq.length - 1) {
          const tom = cl.tom.find((t) => t.stopId === seq[i] && t.vessel === v.name);
          if (!tom || !Number.isFinite(tom.waitDaysPerCall)) throw new Error(`TOM tidak tersedia untuk playback lokasi ${seq[i]} dan kapal ${v.name}`);
          hOff += (p.portDaysPerCall + tom.waitDaysPerCall) * 24;
        }
      }
      const step = Math.max(1, Math.ceil(samples.length / 600));
      tracks.push({
        vessel: v.name, capacityM3: v.capacityM3, nominalKt: v.speedKnot, draftLoadedM: v.draft, draftBallastM: +(v.draft * BALLAST_DRAFT_FACTOR).toFixed(2),
        from: lg.from, stops: lg.to, totalNm: +nmOff.toFixed(1), totalHours: +hOff.toFixed(1),
        weatherIncomplete: samples.some((sample) => sample.weatherMissing),
        routeFallback,
        points: samples.filter((_, i) => i % step === 0 || i === samples.length - 1),
      });
    }
  }
  return { tracks };
}

module.exports = { runLayer2, buildPlayback, tomFor, simulateInventory, weatherRiskForSegments, phaseSeaDays, validateForecastTimeline, simulateLegSegments, sail };
