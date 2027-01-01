'use strict';
// Layer 2: weather response (VWRM), terminal operability (TOM-N/M/T) and dynamic inventory on top of Layer-1 shortlist.
const S = require('./siteData');
const { calcSpeedLoss, calcVwrmTelemetry } = require('../weatherService');
const { haversineNm, mulberry32 } = require('./geo');
const { shipCostCore, params: shipParams } = require('./shipping');
const { caches } = require('./infra');
const F = require('./forecast');
const G = require('./gridRouter');
const OP = require('./layer2Operability');
const { loadCoarseRaster, bboxOf, Router } = require('./routing');
const { levelById } = require('./siteModel');
// TOM Rev.03.1 (profil interface × fase × state) menggantikan TOM-N/M/T satu-envelope; inventori mengikuti time horizon.
const { tomForRev031 } = require('./tom/tomForecastAdapter');

const STEP_NM = 5;
const SCENARIOS = 8;
const MAX_HOLDS_PER_SEGMENT = 3;
// Specific fuel-burn index of the calm reference (IMO 4th GHG Study parabola at 75% engine load).
const CALM_SFOC_MULT = 0.455 * 0.75 * 0.75 - 0.710 * 0.75 + 1.280;

function speedOf(vessel, draft, wave, wind) {
  const key = `${S.DATA_VERSION}|${vessel.name}|${draft.toFixed(1)}|${wave.toFixed(1)}|${Math.round(wind)}`;
  const hit = caches.speed.get(key);
  if (hit !== undefined) { caches.speed.stats.hit++; return hit; }
  caches.speed.stats.miss++;
  const v = calcSpeedLoss({ ...vessel, draft }, Number(wave.toFixed(1)), Math.round(wind));
  caches.speed.set(key, v);
  return v;
}

// VWRM-H/M response: sea speed (V_STW) and fuel-burn index relative to calm water (power ratio x SFOC curve).
function vwrmOf(vessel, draft, wave, wind) {
  const key = `vwrm|${S.DATA_VERSION}|${vessel.name}|${draft.toFixed(1)}|${wave.toFixed(1)}|${Math.round(wind)}`;
  const hit = caches.speed.get(key);
  if (hit !== undefined) { caches.speed.stats.hit++; return hit; }
  caches.speed.stats.miss++;
  const d = calcVwrmTelemetry({ ...vessel, draft }, { wave: Number(wave.toFixed(1)), windKt: Math.round(wind) });
  const out = { v: d.speedSogKt, fuelRel: d.fuelBurnFactor / CALM_SFOC_MULT, engineLoadPct: d.engineLoadPct, speedLossPct: d.speedLossPct };
  caches.speed.set(key, out);
  return out;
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

// Safe-passage limits for a transiting LNGC when no size-class table is configured; a sub-step whose nearest forecast
// point exceeds them counts as storm exposure. With `ops.limits` the vessel's own shelter-seek thresholds are used.
const SAIL_LIMIT = { hs: 4.0, windKt: 40 };
const { responsesFor } = require('./tom/exceedResponses');
const CONTINGENCY_SPEED_FACTOR = 0.6; // sama dengan contingencySpeedFactor VWRM Rev.06

/**
 * Batas VWRM sub-engine. Bawaan (vwrmOptions.mode REV06): profil P1–P6 VWRM Rev.06 dari Lpp (atau kapasitas) dipetakan
 * ke state machine kelas ukuran: waspada (Hs/angin warn) -> kecepatan dibatasi & batas resume; hindari (Hs/angin avoid)
 * -> berlindung/hold & batas detour. Faktor restrict speed, storm abort, lama tinggal & transit tetap dari tabel kelas
 * (Layer2VesselOperabilityLimit). hsLimitSource HSMAX/MIN memakai Hs maks per kapal (Vessel.hsMaxM / rumus Grade D).
 * mode LEGACY atau skenario S0 (tanpa batas) -> tabel kelas lama.
 */
function vwrmOpsFor(vessel, policy) {
  const table = Array.isArray(S.LAYER2_VESSEL_LIMITS) && S.LAYER2_VESSEL_LIMITS.length ? S.LAYER2_VESSEL_LIMITS : null;
  if (!table) return null;
  // Respons pilihan pengguna bila batas hindari terlampaui (AUTO/REROUTE/SHELTER/WAIT/MANEUVER) + faktor kecepatan manuver
  const act = { exceedAction: policy?.exceedAction || 'AUTO', responses: responsesFor(policy), maneuverSpeedFactor: policy?.maneuverSpeedFactor || 0.5 };
  const base = { ...OP.limitsFor(vessel, table), ...act };
  const VWL = require('./tom/vesselWeatherLimits');
  if (!policy || policy.mode === 'LEGACY') return { limits: { ...base, policy: { mode: 'LEGACY', vesselLimitAvailable: !!vessel.weatherLimit } } };
  const P = require('./tom/vwrmPolicy');
  const hm = require('./tom/vesselHsMax').vesselHsMax(vessel);
  const prof = P.profileFor(vessel, { basis: policy.basis || 'LPP' });
  const rol = prof ? P.limitsFor(prof, policy) : null;
  if (!rol) return { limits: { ...base, policy: { mode: 'LEGACY', reason: prof ? `skenario ${policy.scenario} tanpa batas` : 'profil Rev.06 tidak dapat ditentukan (Lpp/kapasitas kosong)' } } };
  // Aturan Rev.06 -> batas per kapal (VesselWeatherLimit) bila tersedia & vesselLimits AUTO -> sumber Hs ROL/HSMAX/MIN
  const lim = P.applyHsLimitSource(VWL.vwrmLimitsForVessel(rol, vessel, policy), hm, policy.hsLimitSource);
  const windAvoid = lim.windAvoidKt == null ? base.shelterSeekWindKt : lim.windAvoidKt;
  return { limits: {
    ...base,
    restrictSpeedHsM: lim.hsWarn, restrictSpeedWindKt: lim.windWarnKt,
    shelterSeekHsM: lim.hsAvoid, shelterSeekWindKt: windAvoid,
    weatherDetourHsM: lim.hsAvoid,
    shelterResumeHsM: lim.hsWarn, shelterResumeWindKt: lim.windWarnKt,
    stormAbortHsM: Math.max(base.stormAbortHsM, lim.hsAvoid + 0.5),
    policy: { mode: 'REV06', profileId: prof.profileId, basis: policy.basis || 'LPP', scenario: lim.scenario, hsSource: lim.hsSource,
      windAvoid: policy.windAvoid || 'AVOID', hsMaxM: hm?.hsMaxM ?? null, hsMaxSource: hm?.source ?? null, legacyClass: base.sizeClass,
      limitSource: lim.limitSource || 'RULES', vesselProfile: lim.vesselProfile || null, vesselLimits: VWL.normMode(policy.vesselLimits),
      rules: lim.rules || null, vessel: lim.vessel || null },
  } };
}

/**
 * Sails the sub-steps with forecast time advancing as the ship moves (weather at the ship's current position and time).
 * With `ops = { limits }` the VWRM operating states of the vessel size class apply:
 *   NORMAL -> RESTRICT (speed capped to restrictSpeedFactor x nominal) -> SHELTER / HEAVE_TO (divert, hold until the
 *   sea state is below the resume limits, minimum stay) and the VWRM-M fuel-burn index is accumulated per sub-step.
 * Exposure statistics (maxHs, exceedNm) use the forecast at arrival time, before any hold, so they describe the route risk.
 */
function sail(pts, vessel, draft, fc, startIdx, capture, elapsedHours = 0, ops = null) {
  const lim = ops?.limits || null;
  const rsp = lim ? lim.responses || responsesFor(lim) : null;
  const hsLimit = lim ? lim.shelterSeekHsM : SAIL_LIMIT.hs;
  const windLimit = lim ? lim.shelterSeekWindKt : SAIL_LIMIT.windKt;
  let hours = 0, sailHours = 0, holdHours = 0, nm = 0, minKt = Infinity, maxHs = 0, maxWind = 0, exceedNm = 0, worst = null;
  let restrictedNm = 0, fuelWeighted = 0, holds = 0, missingNm = 0, wrappedNm = 0;
  let weatherMissing = !fc;
  const speeds = [], events = [];
  // Indeks frame berjalan ikut posisi & waktu kapal. Bila melewati ujung jendela forecast, deret dipakai ulang secara
  // periodik (klimatologi jendela, sama dengan layer2Operability.frameAt) dan dicatat sebagai wrappedNm.
  const frameOf = (atHour) => {
    if (!fc) return -1;
    const raw = startIdx + Math.floor(atHour / 3);
    return ((raw % fc.T) + fc.T) % fc.T;
  };
  const sampleAt = (p, atHour) => {
    if (!fc || p.zi < 0) return null;
    const idx = frameOf(atHour);
    const wave = fc.wave[p.zi * fc.T + idx], wind = fc.wind[p.zi * fc.T + idx];
    return Number.isFinite(wave) && Number.isFinite(wind) ? { wave, wind } : null;
  };
  for (const p of pts) {
    const arrival = sampleAt(p, elapsedHours + hours);
    let wx = arrival;
    let holdThisStep = 0;
    let slowHere = null; // 'MANEUVER' | 'CONTINGENCY' bila shelter tidak diizinkan
    if (lim && arrival) {
      const action = OP.seaStateAction(lim, arrival.wave, arrival.wind);
      if ((action === 'SHELTER' || action === 'HEAVE_TO') && !rsp.shelter) {
        // Tanpa shelter: manuver (haluan ke ombak) atau contingency — kecepatan diturunkan, tidak pernah 0 kn di laut terbuka
        slowHere = rsp.maneuver ? 'MANEUVER' : 'CONTINGENCY';
        events.push({ type: slowHere, atNm: +nm.toFixed(1), lat: +p.lat.toFixed(3), lon: +p.lon.toFixed(3), hsM: +arrival.wave.toFixed(2), windKt: +arrival.wind.toFixed(1), speedFactor: rsp.maneuver ? lim.maneuverSpeedFactor : CONTINGENCY_SPEED_FACTOR, atHour: +(elapsedHours + hours).toFixed(1) });
      } else if ((action === 'SHELTER' || action === 'HEAVE_TO') && holds < MAX_HOLDS_PER_SEGMENT) {
        const k0 = frameOf(elapsedHours + hours);
        const hold = OP.shelterHold({
          limits: lim, startFrame: k0, frameCount: fc.T,
          waveAt: (k) => fc.wave[p.zi * fc.T + k], windAt: (k) => fc.wind[p.zi * fc.T + k],
        });
        events.push({ type: action === 'HEAVE_TO' ? 'HEAVE_TO' : 'SHELTER_HOLD', atNm: +nm.toFixed(1), lat: +p.lat.toFixed(3), lon: +p.lon.toFixed(3),
          hsM: +arrival.wave.toFixed(2), windKt: +arrival.wind.toFixed(1), holdHours: +hold.hours.toFixed(1), atHour: +(elapsedHours + hours).toFixed(1), forecastExhausted: hold.exhausted });
        hours += hold.hours; holdHours += hold.hours; holdThisStep = hold.hours; holds++;
        wx = sampleAt(p, elapsedHours + hours);
      }
    }
    const available = wx !== null;
    if (!available) { weatherMissing = true; missingNm += p.d; }
    if (fc && startIdx + Math.floor((elapsedHours + hours) / 3) >= fc.T) wrappedNm += p.d;
    let v, fuelRel = 1, restricted = false;
    if (lim && available) {
      const vw = vwrmOf(vessel, draft, wx.wave, wx.wind);
      v = vw.v; fuelRel = vw.fuelRel;
      if (OP.seaStateAction(lim, wx.wave, wx.wind) !== 'NORMAL') {
        const capped = Math.min(v, vessel.speedKnot * (slowHere === 'MANEUVER' ? lim.maneuverSpeedFactor : slowHere ? CONTINGENCY_SPEED_FACTOR : lim.restrictSpeedFactor));
        if (capped < v) {
          fuelRel *= Math.pow(Math.max(0.3, capped / v), 3);
          v = capped; restricted = true; restrictedNm += p.d;
        }
      }
    } else {
      v = speedOf(vessel, draft, available ? wx.wave : 0, available ? wx.wind : 0);
    }
    if (arrival && arrival.wave > maxHs) { maxHs = arrival.wave; worst = { lat: +p.lat.toFixed(3), lon: +p.lon.toFixed(3), hs: +arrival.wave.toFixed(2), windKt: +arrival.wind.toFixed(1), atHour: +(elapsedHours + hours - holdThisStep).toFixed(1) }; }
    if (arrival && arrival.wind > maxWind) maxWind = arrival.wind;
    if (arrival && (arrival.wave > hsLimit || arrival.wind > windLimit)) exceedNm += p.d;
    const dt = p.d / v;
    hours += dt; sailHours += dt; nm += p.d; speeds.push(v); if (v < minKt) minKt = v;
    fuelWeighted += fuelRel * dt;
    if (capture) capture.push({ lat: p.lat, lon: p.lon, nm: +nm.toFixed(2), hours: +hours.toFixed(3), speedKt: +v.toFixed(2), nominalKt: vessel.speedKnot, lossPct: available ? +((1 - v / vessel.speedKnot) * 100).toFixed(1) : null, hs: available ? +wx.wave.toFixed(2) : null, windKt: available ? +wx.wind.toFixed(1) : null, weatherMissing: !available, draftM: +draft.toFixed(2),
      ...(lim ? { weatherAction: holdThisStep ? 'SHELTER' : slowHere || (restricted ? 'RESTRICT' : 'NORMAL'), holdHours: +holdThisStep.toFixed(1) } : {}) });
  }
  speeds.sort((a, b) => a - b);
  return { hours, sailHours, holdHours, holds, restrictedNm, fuelRel: sailHours > 0 ? fuelWeighted / sailHours : 1, events,
    nm, minKt, maxHs, maxWind, exceedNm, worst, weatherMissing, limitHsM: hsLimit, limitWindKt: windLimit,
    coverage: nm > 0 ? 1 - missingNm / nm : (fc ? 1 : 0), wrappedShare: nm > 0 ? wrappedNm / nm : 0,
    p10Kt: speeds.length ? speeds[Math.floor(0.1 * (speeds.length - 1))] : vessel.speedKnot };
}

// Titik mulai skenario disebar di jendela forecast dengan menyisakan ruang satu siklus (laut nominal × 1,3 + pelabuhan),
// sehingga skenario terakhir tidak kehabisan data di tengah siklus. Bila siklus lebih panjang dari jendela, deret diulang.
function scenarioStarts(fc, segs, vessel, portDaysByStop) {
  if (!fc) return new Array(SCENARIOS).fill(0);
  const seaH = segs.reduce((h, sg) => h + (Number(sg.route?.nm) || 0) / Math.max(1, vessel.speedKnot || 1), 0) * 1.3;
  const portH = segs.slice(0, -1).reduce((h, sg) => h + (portDaysByStop.get(sg.b) || 0) * 24, 0);
  const need = Math.ceil((seaH + portH) / 3) + 1;
  const room = Math.max(0, fc.T - need);
  return Array.from({ length: SCENARIOS }, (_, s) => (room > 0 ? Math.floor((s * room) / Math.max(1, SCENARIOS - 1)) : Math.floor((s * fc.T) / SCENARIOS)));
}

function simulateLegSegments({ segs, vessel, fc, nodes, circuity, ballastDraftFactor, portDaysByStop, ops = null }) {
  const elapsed = new Array(SCENARIOS).fill(0);
  const starts = scenarioStarts(fc, segs, vessel, portDaysByStop);
  const completionHoursByStop = new Map();
  const results = segs.map((sg, index) => {
    let result;
    if (!sg.route.ok) {
      const a = nodes.get(sg.a), b = nodes.get(sg.b);
      const nm = haversineNm(a.latitude, a.longitude, b.latitude, b.longitude) * circuity;
      result = { sg, fallback: true, nm, hours: [nm / vessel.speedKnot], sailHours: [nm / vessel.speedKnot], minKt: vessel.speedKnot, p10Kt: vessel.speedKnot };
    } else {
      const pts = expandPath(sg.route.waypoints, fc);
      const draft = sg.loaded ? vessel.draft : vessel.draft * ballastDraftFactor;
      const runs = Array.from({ length: SCENARIOS }, (_, s) => sail(pts, vessel, draft, fc, starts[s], null, elapsed[s], ops));
      result = { sg, nm: runs[0].nm, hours: runs.map((r) => r.hours), sailHours: runs.map((r) => r.sailHours), minKt: Math.min(...runs.map((r) => r.minKt)), p10Kt: Math.min(...runs.map((r) => r.p10Kt)), runs };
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

// Cakupan data minimum per skenario (porsi NM dengan Hs & angin tersedia) agar risiko boleh dinilai.
const MIN_WEATHER_COVERAGE = 0.9;

function weatherRiskForSegments(segRes) {
  const allRuns = segRes.flatMap((r) => r.runs || []);
  const fallbackSegments = segRes.filter((r) => r.fallback).length;
  const totalNm = segRes.reduce((a, r) => a + (r.nm || 0), 0);
  const coverage = totalNm > 0 && allRuns.length
    ? Math.min(...Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + (r.runs?.[s] ? r.runs[s].coverage * r.nm : 0), 0) / totalNm))
    : 0;
  const wrappedShare = allRuns.length ? Math.max(...allRuns.map((r) => r.wrappedShare || 0)) : 0;
  const base = { limitHsM: allRuns[0]?.limitHsM ?? SAIL_LIMIT.hs, limitWindKt: allRuns[0]?.limitWindKt ?? SAIL_LIMIT.windKt,
    coverage: +coverage.toFixed(3), wrappedShare: +wrappedShare.toFixed(3), fallbackSegments, scenarios: SCENARIOS };
  const incomplete = fallbackSegments > 0 || segRes.some((r) => r.runs?.length !== SCENARIOS) || coverage < MIN_WEATHER_COVERAGE;
  if (incomplete || !allRuns.length) {
    const unknownReason = fallbackSegments ? `${fallbackSegments} segmen memakai rute fallback (bukan A*)` : !allRuns.length ? 'tidak ada data cuaca' : `cakupan data cuaca ${(coverage * 100).toFixed(0)}% < ${MIN_WEATHER_COVERAGE * 100}%`;
    return { ...base, maxHsM: null, maxWindKt: null, exceedProbability: null, exceedNm: null, worstPoint: null, level: 'UNKNOWN', unknownReason };
  }
  const worstRun = allRuns.reduce((a, r) => (!a || r.maxHs > a.maxHs ? r : a), null);
  const exceedProb = Array.from({ length: SCENARIOS }, (_, s) => segRes.some((r) => r.runs[s].exceedNm > 0)).filter(Boolean).length / SCENARIOS;
  const exceedNmMax = Math.max(0, ...Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + r.runs[s].exceedNm, 0)));
  return { ...base, maxHsM: +worstRun.maxHs.toFixed(2), maxWindKt: +Math.max(0, ...allRuns.map((r) => r.maxWind)).toFixed(1),
    exceedProbability: +exceedProb.toFixed(3), exceedNm: +exceedNmMax.toFixed(1), worstPoint: worstRun.worst,
    level: exceedProb > 0.5 ? 'HIGH' : exceedProb > 0 ? 'MEDIUM' : 'LOW' };
}

// Sea days per phase use the time actually under way (shelter/hold hours are idle time, costed as berth-rate fuel).
function phaseSeaDays(segRes) {
  const hours = { laden: 0, ballast: 0 };
  for (const r of segRes) {
    const source = r.sailHours ?? r.hours;
    const meanHours = Array.from({ length: SCENARIOS }, (_, i) => source[i] ?? source[0]).reduce((a, b) => a + b, 0) / SCENARIOS;
    if (!Number.isFinite(meanHours) || meanHours < 0) throw new Error('Durasi segmen untuk perhitungan BBM tidak valid');
    hours[r.sg.loaded ? 'laden' : 'ballast'] += meanHours;
  }
  return { laden: hours.laden / 24, ballast: hours.ballast / 24 };
}

// Weather summary of a simulated leg: hold/restriction/fuel index plus the distinct operating events.
function weatherOpsSummary(segRes) {
  const runs = segRes.flatMap((r) => r.runs || []);
  if (!runs.length) return { shelterHoldHours: 0, holdEventsPerCycle: 0, restrictedNm: 0, fuelWeatherFactor: 1, events: [] };
  const per = (f) => segRes.reduce((s, r) => s + (r.runs ? r.runs.reduce((a, x) => a + f(x), 0) / r.runs.length : 0), 0);
  const sailH = per((x) => x.sailHours);
  const events = [];
  const seen = new Set();
  segRes.forEach((r, i) => (r.runs || []).forEach((run) => run.events.forEach((e) => {
    const k = `${i}|${e.lat}|${e.lon}|${e.type}`;
    if (seen.has(k) || events.length >= 12) return;
    seen.add(k); events.push({ segment: i + 1, from: r.sg.a, to: r.sg.b, ...e });
  })));
  return {
    shelterHoldHours: per((x) => x.holdHours),
    holdEventsPerCycle: per((x) => x.holds),
    restrictedNm: per((x) => x.restrictedNm),
    fuelWeatherFactor: sailH > 0 ? per((x) => x.fuelRel * x.sailHours) / sailH : 1,
    events,
  };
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

// TOM Rev.03.1 (bawaan). tomOptions.tomMode === 'LEGACY-NMT' memakai model lama di bawah (tomForLegacyNMT) sebagai pembanding.
function tomFor(stop, vessel, site, fc, dReq, opts = {}) {
  const tomOptions = opts.tomOptions || {};
  if (tomOptions.tomMode === 'LEGACY-NMT') return tomForLegacyNMT(stop, vessel, site, fc, dReq, opts);
  const limitTable = S.LAYER2_VESSEL_LIMITS;
  const limits = Array.isArray(limitTable) && limitTable.length ? OP.limitsFor(vessel, limitTable) : null;
  const ukcFactor = limits ? limits.tomNUkcFactor : (S.TOM_LIMITS?.N?.ukcFactor ?? 1.1);
  const ukcOk = (dReq + (site.tideM || 0) / 2) >= vessel.draft * ukcFactor;
  validateForecastTimeline(fc, stop.name);
  const zi = F.nearestZone(fc, stop.latitude, stop.longitude);
  return tomForRev031({
    stop, vessel, site, fc, zi, ukcOk, rc: opts.rc, isHub: opts.isHub, nominalStayHours: opts.nominalStayHours,
    volumeM3: opts.volumeM3, tomOptions, pair: opts.pair,
  });
}

// LEGACY: TOM-N / TOM-M / TOM-T operability from the forecast series nearest to the terminal (joint, time-synchronous).
// With the size-class tables (Layer2VesselOperabilityLimit / Layer2TransferEnvelope) the limits depend on vessel size
// and transfer mode (jetty MLA / hose / STS) and the waiting time comes from a staged port-call simulation
// (berthing window -> mooring Wait/Abort/Depart -> connect -> transfer with ESD-1 suspend / ESD-2 disconnect -> unberth).
// Without tables it falls back to the generic TOM_LIMITS model.
function tomForLegacyNMT(stop, vessel, site, fc, dReq, opts = {}) {
  const TOM = S.TOM_LIMITS;
  const shelterFactors = S.OPERATIONS.shelterFactors;
  const limitTable = S.LAYER2_VESSEL_LIMITS;
  const sized = Array.isArray(limitTable) && limitTable.length > 0;
  const f = Math.min(1, Math.max(0.6, 0.6 + vessel.capacityM3 / 60000));
  const out = { stopId: stop.id, stop: stop.name, vessel: vessel.name, hsFactor: +f.toFixed(2) };
  const limits = sized ? OP.limitsFor(vessel, limitTable) : null;
  const envelope = sized ? OP.envelopeFor(opts.mode || OP.transferModeFor({ receiver: opts.receiver, isHub: opts.isHub }), S.LAYER2_TRANSFER_ENVELOPES) : null;
  const ukcFactor = limits ? limits.tomNUkcFactor : TOM.N.ukcFactor;
  const ukcOk = (dReq + (site.tideM || 0) / 2) >= vessel.draft * ukcFactor;
  validateForecastTimeline(fc, stop.name);
  const zi = F.nearestZone(fc, stop.latitude, stop.longitude);
  // Open-sea Hs is transformed to the berth with an exposure-class shelter factor [A].
  const shelter = shelterFactors[levelById(site.level).E] ?? 0.35;
  out.shelter = shelter;
  const hsSeries = new Float32Array(fc.T), windSeries = new Float32Array(fc.T);
  let n = 0, m = 0, t = 0, all = 0, cnt = 0;
  for (let k = 0; k < fc.T; k++) {
    const hs = fc.wave[zi * fc.T + k] * shelter, w = fc.wind[zi * fc.T + k];
    if (!Number.isFinite(hs) || !Number.isFinite(w)) {
      throw Object.assign(new Error(`Data cuaca untuk TOM ${stop.name} tidak lengkap pada indeks ${k}; operabilitas tidak dapat dihitung`), { statusCode: 422 });
    }
    hsSeries[k] = hs; windSeries[k] = w;
    cnt++;
    if (!sized) {
      const okN = ukcOk && hs <= TOM.N.Hs * f && w <= TOM.N.windKt;
      const okM = hs <= TOM.M.Hs * f && w <= TOM.M.windKt && (site.currentKt || 0) <= TOM.M.currentKt;
      const okT = hs <= TOM.T.Hs * f && w <= TOM.T.windKt;
      if (okN) n++; if (okM) m++; if (okT) t++; if (okN && okM && okT) all++;
    }
  }
  const noFrameError = () => Object.assign(new Error(`Tidak ada frame TOM yang memenuhi batas model untuk ${stop.name} dan ${vessel.name}; waktu tunggu tidak dapat diperkirakan`), { statusCode: 422 });
  if (!sized) {
    const op = (x) => x / cnt;
    const opAll = op(all);
    if (opAll === 0) throw noFrameError();
    return { ...out, opN: +op(n).toFixed(3), opM: +op(m).toFixed(3), opT: +op(t).toFixed(3), opAll: +opAll.toFixed(3), ukcOk, waitDaysPerCall: +(((1 - opAll) / opAll) * TOM.stormMeanDays).toFixed(3), zone: fc.zones[zi].region };
  }
  const nominalStayHours = Number.isFinite(opts.nominalStayHours) && opts.nominalStayHours > 0 ? opts.nominalStayHours : S.ASSUMPTIONS.portDaysPerCall * 24;
  const stats = OP.portCallStats({ limits, envelope, series: { T: fc.T, hs: hsSeries, wind: windSeries }, currentKt: site.currentKt || 0, ukcOk, nominalStayHours });
  if (stats.opAll === 0) throw noFrameError();
  const result = {
    ...out,
    opN: +stats.opN.toFixed(3), opM: +stats.opM.toFixed(3), opT: +stats.opT.toFixed(3), opAll: +stats.opAll.toFixed(3), ukcOk,
    waitDaysPerCall: +(stats.meanExtraHours / 24).toFixed(3), zone: fc.zones[zi].region,
    sizeClass: limits.sizeClass, transferMode: envelope.mode, isSts: !!envelope.isSts,
    limits: {
      N: { hsM: limits.tomNHsM, windKt: limits.tomNWindKt, currentKt: limits.tomNCurrentKt, ukcFactor: limits.tomNUkcFactor },
      M: { hsM: limits.tomMHsM, windKt: limits.tomMWindKt, currentKt: limits.tomMCurrentKt, loadIndex: limits.mooringRestraintIdx },
      T: { hsM: limits.tomTHsM, windKt: limits.tomTWindKt, currentKt: limits.tomTCurrentKt, waveFactor: +OP.transferWaveFactor(limits, envelope).toFixed(3) },
      suspend: { hsM: envelope.suspendHsM, windKt: envelope.suspendWindKt, currentKt: envelope.suspendCurrentKt },
      disconnect: { hsM: envelope.disconnectHsM, windKt: envelope.disconnectWindKt, currentKt: envelope.disconnectCurrentKt },
    },
    berthing: { approachPilotHours: limits.approachPilotHours, tugAssistCount: limits.tugAssistCount, pilotTugQueueHours: limits.pilotTugQueueHours, mooringLineHours: limits.mooringLineHours, unberthPilotHours: limits.unberthPilotHours, connectHours: envelope.connectHours, normalDisconnectHours: envelope.normalDisconnectHours },
    portCall: {
      calmHours: +stats.calmTotalHours.toFixed(2), meanHours: +stats.meanTotalHours.toFixed(2), meanExtraHours: +stats.meanExtraHours.toFixed(2), p90ExtraHours: +stats.p90ExtraHours.toFixed(2),
      meanBerthWaitHours: +stats.meanBerthWaitHours.toFixed(2), breakdownHours: stats.breakdown,
      suspendEventsPerCall: +stats.meanSuspendEvents.toFixed(3), disconnectEventsPerCall: +stats.meanDisconnectEvents.toFixed(3), abortEventsPerCall: +stats.meanAbortEvents.toFixed(3),
      suspendFrameShare: +stats.suspendFrameFraction.toFixed(3), disconnectFrameShare: +stats.disconnectFrameFraction.toFixed(3), blockedShare: +stats.blockedShare.toFixed(3),
    },
  };
  // Per-start extra hours feed the inventory delivery-delay distribution; kept off the serialised response.
  Object.defineProperty(result, '_extraHoursSamples', { value: stats.extraHoursSamples, enumerable: false });
  return result;
}

// Inventori harian sepanjang time horizon pengguna (horizonDays, bawaan 365) — bukan lagi tetap 365 hari.
function simulateInventory({ stop, tank, dailyM3, cargoM3, intervalDays, delaysDays, rng, bor = S.ASSUMPTIONS.tank.borPerDay, horizonDays = 365, fillPct = 0.98, heelPct = 0.05, initialPct = fillPct }) {
  const H = Math.max(1, Math.round(horizonDays));
  const arrivals = new Map();
  for (let k = 1; k * intervalDays < H; k++) {
    const d = delaysDays.length ? delaysDays[Math.floor(rng() * delaysDays.length)] : 0;
    const day = Math.min(H - 1, Math.max(0, Math.floor(k * intervalDays + d)));
    arrivals.set(day, (arrivals.get(day) || 0) + cargoM3);
  }
  const lim = { fillPct, heelPct, initialPct };
  const result = inventoryBalance({ stop, tank, dailyM3, intervalDays, bor, arrivals, horizonDays: H, ...lim });
  Object.defineProperty(result, '_restoreDailySeries', {
    value: () => inventoryBalance({ stop, tank, dailyM3, intervalDays, bor, arrivals, horizonDays: H, ...lim }).dailySeries,
    enumerable: false,
  });
  return result;
}

// Batas sama dengan Layer 1: isi maks = filling_pct, tidak bisa diambil di bawah heel = unpumpable_pct;
// awal horizon = initialPct (bawaan filling_pct, sama dengan simulasi horizon operability).
function inventoryBalance({ stop, tank, dailyM3, intervalDays, bor, arrivals, horizonDays = 365, fillPct = 0.98, heelPct = 0.05, initialPct = fillPct }) {
  const H = Math.max(1, Math.round(horizonDays));
  const usable = tank * fillPct, heel = tank * heelPct, safety = heel;
  let inv = tank * Math.min(initialPct, fillPct), minInv = inv, sum = 0, stockoutDays = 0, belowSafety = 0, delivered = 0, unmet = 0, spill = 0, commissioningUnmet = 0;
  let commissioned = inv > heel;
  const dailySeries = [];
  for (let day = 0; day < H; day++) {
    const openingM3 = inv;
    const offeredM3 = arrivals.get(day) || 0;
    const acceptedM3 = Math.min(offeredM3, Math.max(0, usable - inv));
    const refusedM3 = offeredM3 - acceptedM3;
    spill += refusedM3; inv += acceptedM3; delivered += acceptedM3;
    if (inv > heel) commissioned = true;
    const boilOffM3 = inv * bor;
    inv *= 1 - bor;
    const need = dailyM3, take = Math.min(Math.max(0, inv - heel), need);
    inv -= take;
    // Startup: sebelum kargo pertama = commissioning, mengurangi service level tetapi bukan stockout dan tidak kena penalti
    if (!commissioned) commissioningUnmet += need;
    else {
      unmet += need - take;
      if (take < need - 1e-9) stockoutDays++;
      if (inv <= safety + 1e-6) belowSafety++;
    }
    minInv = Math.min(minInv, inv); sum += inv;
    dailySeries.push({ day, openingM3, offeredM3, acceptedM3, refusedM3, boilOffM3, demandM3: need, suppliedM3: take, unmetM3: need - take, closingM3: inv });
  }
  return {
    stopId: stop.id, stop: stop.name, horizonDays: H, tankM3: Math.round(tank), minInventoryM3: Math.round(minInv), avgInventoryM3: Math.round(sum / H), utilisationAvg: +(sum / H / tank).toFixed(3),
    stockoutDays, daysBelowSafety: belowSafety, serviceLevel: +(1 - (unmet + commissioningUnmet) / Math.max(1e-9, dailyM3 * H)).toFixed(4), availability: +(1 - stockoutDays / H).toFixed(4), unmetM3: Math.round(unmet), commissioningUnmetM3: Math.round(commissioningUnmet), deliveredM3: Math.round(delivered), refusedM3: Math.round(spill), intervalDays: +intervalDays.toFixed(2),
    capacityExactM3: tank, dailyDemandM3: dailyM3, dailySeries, fillPct, heelPct, initialPct: Math.min(initialPct, fillPct),
  };
}

// Layer 2 deliverables (hand-off to Layer 3): actual sailing, fuel, weather delay, terminal availability, delivered LNG, inventory, stockout, service level, fleet use, emission inputs.
function layer2Outputs(cand, ctxA, { serviceLevelTarget = 0.9 } = {}) {
  const legs = cand.clusters.flatMap((c) => c.legs);
  const inv = cand.clusters.flatMap((c) => c.inventory);
  const tom = cand.clusters.flatMap((c) => c.tom);
  const sum = (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0);
  const perYear = (l) => l.cycles || 0;
  const sailH = sum(legs, (l) => l.meanHours * perYear(l));
  const nomH = sum(legs, (l) => l.nominalHours * perYear(l));
  const waitH = sum(legs, (l) => l.waitDaysPerCycle * 24 * perYear(l));
  const holdH = sum(legs, (l) => (l.shelterHoldHours || 0) * perYear(l));
  const restrictedNmYr = sum(legs, (l) => (l.restrictedNm || 0) * perYear(l));
  const portYr = (key) => sum(legs, (l) => (l.portOps?.[key] || 0) * perYear(l));
  const rerouteNmYr = sum(legs, (l) => (l.reroute?.detourNmPerCycle || 0) * perYear(l));
  const rerouteSavedHYr = sum(legs, (l) => (l.reroute?.hoursSavedPerCycle || 0) * perYear(l));
  const sailHoursW = sum(legs, (l) => (l.meanSailHours || 0) * perYear(l));
  const fuelFactor = sailHoursW > 0 ? sum(legs, (l) => (l.fuelWeatherFactor || 1) * (l.meanSailHours || 0) * perYear(l)) / sailHoursW : 1;
  const fuelT = sum(legs, (l) => l.fuelT);
  const deliveredM3 = sum(inv, (r) => r.deliveredM3);
  const unmetM3 = sum(inv, (r) => r.unmetM3);
  const stockoutDays = sum(inv, (r) => r.stockoutDays);
  const minService = inv.length ? Math.min(...inv.map((r) => r.serviceLevel)) : null;
  const avgService = inv.length ? sum(inv, (r) => r.serviceLevel) / inv.length : null;
  const risk = legs.some((l) => l.weatherRisk.level === 'HIGH') ? 'HIGH' : legs.some((l) => l.weatherRisk.level === 'UNKNOWN') ? 'UNKNOWN' : legs.some((l) => l.weatherRisk.level === 'MEDIUM') ? 'MEDIUM' : 'LOW';
  const lowOp = tom.filter((t) => t.opAll < 0.8).map((t) => t.stop);
  const notes = []; // dideklarasikan sebelum dipakai (sebelumnya ReferenceError bila ada port call TOM tertahan / profil belum PASS)
  const blocked = tom.filter((t) => t.blocked);
  if (blocked.length) notes.push(`port call TOM tertahan: ${blocked.map((t) => `${t.stop} (${t.blockedReason})`).join('; ')}`);
  const unverified = tom.filter((t) => t.tomProfile && t.tomProfile.compatibility !== 'PASS');
  if (unverified.length) notes.push(`profil TOM belum terverifikasi (sensitivitas konservatif) di ${[...new Set(unverified.map((t) => t.stop))].join(', ')}: compatibility study diperlukan`);
  if (legs.some((l) => l.segments.some((s) => s.fallback || !s.startConnector?.withinNavigableGridCell || !s.endConnector?.withinNavigableGridCell))) {
    notes.push('sebagian rute atau sambungan ke grid belum diperiksa terhadap kedalaman; verifikasi navigasi diperlukan');
  }
  if (!cand.feasible) notes.push(`service level < target ${(serviceLevelTarget * 100).toFixed(0)}% di sebagian terminal: tambah tangki, kapal, atau frekuensi pengiriman`);
  if (lowOp.length) notes.push(`operabilitas terminal rendah (<80%) di ${[...new Set(lowOp)].join(', ')}: pertimbangkan infrastruktur lebih terlindung`);
  if (legs.some((l) => l.weatherRisk.level === 'UNKNOWN')) notes.push('risiko cuaca sebagian rute tidak diketahui karena rute atau data cuaca tidak tersedia');
  if (legs.some((l) => l.weatherRisk.level === 'HIGH' || l.weatherRisk.level === 'MEDIUM')) notes.push('rute melewati titik forecast di atas batas Hs/angin model: pertimbangkan jadwal atau rute alternatif');
  return {
    actualSailingHoursYr: Math.round(sailH), nominalSailingHoursYr: Math.round(nomH), weatherDelayHoursYr: Math.round(sailH - nomH), portWaitingHoursYr: Math.round(waitH),
    shelterHoldHoursYr: Math.round(holdH), speedRestrictedNmYr: Math.round(restrictedNmYr), rerouteDetourNmYr: Math.round(rerouteNmYr), rerouteSavedHoursYr: Math.round(rerouteSavedHYr),
    berthWaitHoursYr: Math.round(portYr('berthWaitHoursPerCycle')), suspendHoursYr: Math.round(portYr('suspendHoursPerCycle')), disconnectAbortHoursYr: Math.round(portYr('disconnectAbortHoursPerCycle')),
    weatherFuelFactor: +fuelFactor.toFixed(4),
    actualFuelT: Math.round(fuelT),
    terminalAvailability: tom.length ? +(sum(tom, (t) => t.opAll) / tom.length).toFixed(3) : 1,
    terminalUtilisation: inv.length ? +(sum(inv, (r) => r.utilisationAvg) / inv.length).toFixed(3) : 0,
    deliveredLngM3: Math.round(deliveredM3), deliveredMmbtu: Math.round(deliveredM3 * ctxA.lngEnergyMmbtuPerM3), unmetLngM3: Math.round(unmetM3),
    stockoutDays, stockoutHours: Math.round(stockoutDays * 24), stockoutVolumeM3: Math.round(unmetM3),
    serviceLevelMin: minService == null ? null : +minService.toFixed(4), serviceLevelAvg: avgService == null ? null : +avgService.toFixed(4), serviceLevelTarget, horizonDays: inv[0]?.horizonDays ?? 365,
    fleetSize: sum(legs, (l) => l.fleet), fleetUtilisation: legs.length ? +(sum(legs, (l) => l.fleetUtilisation) / legs.length).toFixed(3) : 0,
    emissionParams: { fuelT: Math.round(fuelT), seaDays: +(sailH / 24).toFixed(0), portDays: +(waitH / 24).toFixed(0), distanceNmYr: Math.round(sum(legs, (l) => l.distNm * perYear(l))), deliveredMmbtu: Math.round(deliveredM3 * ctxA.lngEnergyMmbtuPerM3) },
    weatherRisk: risk,
    recommendation: notes.length ? notes.join('; ') : 'hasil screening model berada dalam batas asumsi; keselamatan operasi belum diverifikasi',
    toLayer3: { primaryVessel: cand.primaryVessel, annualUsd: cand.annualUsd, capexUsd: cand.capexUsd, opexUsdYr: cand.opexUsdYr, fuelT: Math.round(fuelT), deliveredMmbtu: Math.round(deliveredM3 * ctxA.lngEnergyMmbtuPerM3), feasible: cand.feasible },
  };
}

// Per-zone weather exposure (P90 of Hs and wind over the whole forecast) used to steer weather re-routes.
const exposureStore = new WeakMap();
function exposureOf(fc) {
  let e = exposureStore.get(fc);
  if (e) return e;
  const P = Math.floor(fc.wave.length / fc.T);
  const hs = new Float32Array(P).fill(NaN), wd = new Float32Array(P).fill(NaN);
  const q90 = (arr, zi) => {
    const a = new Float32Array(fc.T);
    for (let k = 0; k < fc.T; k++) a[k] = arr[zi * fc.T + k];
    a.sort();
    return a[Math.floor(0.9 * (fc.T - 1))];
  };
  e = {
    blocked(lat, lon, lim) {
      const zi = F.nearestZone(fc, lat, lon);
      if (!(zi >= 0)) return false;
      if (Number.isNaN(hs[zi])) { hs[zi] = q90(fc.wave, zi); wd[zi] = q90(fc.wind, zi); }
      return hs[zi] > lim.weatherDetourHsM || wd[zi] > lim.shelterSeekWindKt;
    },
  };
  exposureStore.set(fc, e);
  return e;
}

const meanOf = (arr) => arr.reduce((s, x) => s + x, 0) / Math.max(1, arr.length);

/**
 * Weather re-route (Layer 2 "cari rute baru berdasarkan cuaca"): for every leg whose simulated sailing meets a shelter
 * hold or an Hs above the vessel's detour limit, each exposed segment is re-routed with the cells whose forecast P90
 * exceeds the detour limit blocked. The alternative replaces the nominal route only when the full leg simulation
 * (including holds and restricted speed) is faster, so a re-route can never worsen the result.
 */
async function rerouteLegs({ plan, nodes, fc, router, p, ballastDraftFactor, circuity, opsOf }) {
  const stats = { legsEvaluated: 0, legsFlagged: 0, segmentsRerouted: 0, detourNm: 0, hoursSaved: 0 };
  if (!fc) return stats;
  const exposure = exposureOf(fc);
  for (const lg of plan.flat(2)) {
    const ops = opsOf(lg.vessel);
    lg.reroute = null;
    if (!ops) continue;
    const lim = ops.limits;
    // Reroute A* hanya bila reroute termasuk respons yang diizinkan pengguna; selain itu tetap di rute nominal
    if (!lim.responses.reroute) { lg.reroute = { considered: false, applied: false, reason: `respons pengguna ${lim.exceedAction}: tanpa reroute`, segments: [] }; continue; }
    stats.legsEvaluated++;
    const portDaysByStop = new Map(lg.leg.to.map((id) => [id, p.portDaysPerCall]));
    const args = (segs) => ({ segs, vessel: lg.vessel, fc, nodes, circuity, ballastDraftFactor, portDaysByStop, ops });
    let base = simulateLegSegments(args(lg.segs));
    const flagged = base.results.map((r, i) => (r.runs && r.runs.some((x) => x.holds > 0 || x.maxHs > lim.weatherDetourHsM) ? i : -1)).filter((i) => i >= 0);
    const info = { considered: flagged.length > 0, applied: false, detourHsM: lim.weatherDetourHsM, segments: [] };
    lg.reroute = info;
    if (!flagged.length) continue;
    stats.legsFlagged++;
    for (const i of flagged) {
      const sg = lg.segs[i];
      const a = nodes.get(sg.a), b = nodes.get(sg.b);
      const draft = sg.loaded ? lg.vessel.draft : lg.vessel.draft * ballastDraftFactor;
      const nominal = base.results[i];
      const nomH = meanOf(nominal.hours);
      const rec = {
        from: sg.a, to: sg.b, loaded: sg.loaded, nominalNm: +nominal.nm.toFixed(1), nominalHours: +nomH.toFixed(1),
        nominalMaxHsM: +Math.max(...nominal.runs.map((x) => x.maxHs)).toFixed(2), nominalHoldHours: +meanOf(nominal.runs.map((x) => x.holdHours)).toFixed(1),
      };
      let alt;
      try {
        alt = await router.routeAvoiding(a, b, draft, {
          blockedAt: (lat, lon) => exposure.blocked(lat, lon, lim),
          signature: `${fc.end || fc.T}|${fc.T}|hs${lim.weatherDetourHsM}|w${lim.shelterSeekWindKt}`,
        });
      } catch (e) { alt = { ok: false, reason: e.message }; }
      if (!alt || !alt.ok) { info.segments.push({ ...rec, decision: 'KEEP', reason: alt?.reason || 'rute alternatif tidak tersedia' }); continue; }
      const trial = lg.segs.slice();
      trial[i] = { ...sg, route: { ...alt, source: 'weather-reroute' } };
      const sim = simulateLegSegments(args(trial));
      const altH = meanOf(sim.results[i].hours);
      rec.alternativeNm = +alt.nm.toFixed(1); rec.alternativeHours = +altH.toFixed(1); rec.detourNm = +(alt.nm - nominal.nm).toFixed(1); rec.hoursSaved = +(nomH - altH).toFixed(1);
      rec.alternativeMaxHsM = +Math.max(...sim.results[i].runs.map((x) => x.maxHs)).toFixed(2);
      // preferReroute: rute terlindung diterima bila mengurangi hold atau Hs maks, walau tidak lebih cepat
      const safer = lim.responses.preferReroute && (meanOf(sim.results[i].runs.map((x) => x.holdHours)) < rec.nominalHoldHours - 0.1 || rec.alternativeMaxHsM < rec.nominalMaxHsM - 0.1);
      if (altH < nomH - 0.25 || safer) {
        sg.nominalRoute = sg.route; sg.route = trial[i].route;
        info.applied = true; base = sim;
        stats.segmentsRerouted++; stats.detourNm += rec.detourNm; stats.hoursSaved += rec.hoursSaved;
        info.segments.push({ ...rec, decision: 'REROUTE' });
      } else {
        info.segments.push({ ...rec, decision: 'KEEP', reason: 'rute alternatif tidak lebih cepat dari rute nominal + hold' });
      }
    }
  }
  return stats;
}

async function runLayer2(ctx) {
  const A = S.ASSUMPTIONS, TOM = S.TOM_LIMITS;
  // Basis energi per-terminal (GIIGNL, sama dengan engine Layer 1); fallback ke ASSUMPTIONS bila terminal tak dikenal.
  const mmbtuPerM3 = Number(ctx.lngEnergyMmbtuPerM3) > 0 ? Number(ctx.lngEnergyMmbtuPerM3) : A.lngEnergyMmbtuPerM3;
  const BALLAST_DRAFT_FACTOR = S.OPERATIONS.ballastDraftFactor;
  // Harga proksi blackout moderat dari input Layer 2 (sama dengan simulasi horizon); tanpa itu, parameter model lama.
  const STOCKOUT_PENALTY_USD_PER_MMBTU = Number(ctx.blackoutPriceUsdMmbtu) > 0 ? Number(ctx.blackoutPriceUsdMmbtu) : S.OPERATIONS.stockoutPenaltyUsdPerMmbtu;
  const { layer1, source, stops, vessels, fc, profiler, topK = 5, seed = 20260101 } = ctx;
  // Diteruskan dari supplychainLayers.layeredBody → services/layered/index.js (lihat README): target service level
  // (bawaan 90 %), panjang time horizon pengguna (hari) dan opsi TOM Rev.03.1.
  const serviceLevelTarget = Number.isFinite(Number(ctx.serviceLevelTarget ?? ctx.params?.serviceLevelTarget)) ? Number(ctx.serviceLevelTarget ?? ctx.params?.serviceLevelTarget) : 0.9;
  const horizonDays = Number(ctx.horizonDays ?? ctx.params?.horizonDays) > 0 ? Number(ctx.horizonDays ?? ctx.params?.horizonDays) : 365;
  const tomOptions = ctx.tomOptions || ctx.params?.tomOptions || {};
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
  const nominalStayHours = p.portDaysPerCall * 24;
  const opsOf = (vessel) => vwrmOpsFor(vessel, ctx.vwrmPolicy);
  const rerouteStats = await profiler.time('l2.weatherReroute', () => rerouteLegs({
    plan, nodes, fc, router, p, ballastDraftFactor: BALLAST_DRAFT_FACTOR, circuity: A.circuity, opsOf,
  }));
  profiler.set('weatherReroute', rerouteStats);
  const tomMemo = new Map();
  const tomAt = (stop, vessel, tomOpts = {}) => {
    const k = `${stop.id}|${vessel.name}|${tomOpts.rc || ''}|${tomOpts.isHub ? 'hub' : ''}`;
    if (!tomMemo.has(k)) {
      const site = layer1.sites.find((s) => s.stopId === stop.id);
      const receiver = (S.RC_DEFS || []).find((r) => r.id === tomOpts.rc)?.receiver;
      tomMemo.set(k, tomFor(stop, vessel, { tideM: site.tideM, currentKt: site.currentKt, level: site.level }, fc, (vessel.draft || 7) + 2, {
        receiver, rc: tomOpts.rc, isHub: tomOpts.isHub, nominalStayHours, tomOptions,
        volumeM3: (vessel.capacityM3 || 5000) * (p.loadFactor || 0.9), pair: ctx.pairCompatibility?.[`${vessel.name}|${stop.name}`] || ctx.pairCompatibility?.[vessel.name],
      }));
    }
    return tomMemo.get(k);
  };

  const results = await profiler.time('l2.weatherAndInventory', async () => cands.map((cand, ci) => {
    const clusters = cand.clusters.map((cl, cj) => {
      const lgs = plan[ci][cj];
      const clusterStops = cl.stopIds.map((id) => stopById.get(id));
      const annualOf = (ids) => ids.reduce((s, id) => s + stopById.get(id).demandBbtud * 1000 * 365 / mmbtuPerM3, 0);
      const legsOut = [];
      let shipUsd = 0, weatherIncrementUsd = 0;
      const tomRows = [], invRows = [];
      let deliveryDelaysByStop = new Map();
      lgs.forEach((lg, li) => {
        const v = lg.vessel;
        const stopsInLeg = lg.leg.to.map((id) => stopById.get(id));
        const hubId = cl.mode === 'hub-and-spoke' ? stops.find((s) => s.name === cl.hub)?.id : null;
        const tomsLeg = stopsInLeg.map((s) => tomAt(s, v, { rc: (cl.terminals || []).find((t) => t.stopId === s.id)?.rc, isHub: s.id === hubId }));
        tomRows.push(...tomsLeg);
        const waitDays = tomsLeg.reduce((s, t) => s + t.waitDaysPerCall, 0);
        const portDaysByStop = new Map(tomsLeg.map((t) => [t.stopId, p.portDaysPerCall + t.waitDaysPerCall]));
        const opsLeg = opsOf(v);
        const { results: segRes, completionHoursByStop } = simulateLegSegments({
          segs: lg.segs, vessel: v, fc, nodes, circuity: A.circuity, ballastDraftFactor: BALLAST_DRAFT_FACTOR, portDaysByStop, ops: opsLeg,
        });
        const wxOps = weatherOpsSummary(segRes);
        const nm = segRes.reduce((s, r) => s + r.nm, 0);
        const scenHours = Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + (r.hours[s] ?? r.hours[0]), 0));
        const meanH = scenHours.reduce((a, b) => a + b, 0) / SCENARIOS;
        const sorted = [...scenHours].sort((a, b) => a - b), p90H = sorted[Math.floor(0.9 * (SCENARIOS - 1))];
        const nominalH = nm / v.speedKnot;
        const volume = annualOf(lg.leg.to) + (li === 0 && cl.mode === 'hub-and-spoke' ? annualOf(cl.stopIds.filter((id) => !lg.leg.to.includes(id))) : 0);
        const scenSailHours = Array.from({ length: SCENARIOS }, (_, s) => segRes.reduce((a, r) => a + (r.sailHours[s] ?? r.sailHours[0]), 0));
        const meanSailH = scenSailHours.reduce((a, b) => a + b, 0) / SCENARIOS;
        const holdDays = Math.max(0, (meanH - meanSailH) / 24);
        const ship = shipCostCore({ vessel: v, totalM3: volume, cycleSeaDays: meanSailH / 24, seaDaysByPhase: phaseSeaDays(segRes), calls: lg.leg.to.length + 1, p, extraDays: waitDays + holdDays, seaFuelFactor: wxOps.fuelWeatherFactor });
        const portSum = (f) => tomsLeg.reduce((s, t) => s + (f(t.portCall || {}) || 0), 0);
        const reroute = lg.reroute ? {
          ...lg.reroute,
          detourNmPerCycle: +lg.reroute.segments.filter((x) => x.decision === 'REROUTE').reduce((s, x) => s + x.detourNm, 0).toFixed(1),
          hoursSavedPerCycle: +lg.reroute.segments.filter((x) => x.decision === 'REROUTE').reduce((s, x) => s + x.hoursSaved, 0).toFixed(1),
        } : null;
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
          meanSailHours: +meanSailH.toFixed(1), avgSailSpeedKt: +(nm / Math.max(meanSailH, 1e-9)).toFixed(2),
          vwrm: opsLeg ? {
            sizeClass: opsLeg.limits.sizeClass, restrictSpeedHsM: opsLeg.limits.restrictSpeedHsM, restrictSpeedWindKt: opsLeg.limits.restrictSpeedWindKt, restrictSpeedFactor: opsLeg.limits.restrictSpeedFactor,
            shelterSeekHsM: opsLeg.limits.shelterSeekHsM, shelterSeekWindKt: opsLeg.limits.shelterSeekWindKt, weatherDetourHsM: opsLeg.limits.weatherDetourHsM, stormAbortHsM: opsLeg.limits.stormAbortHsM,
            shelterResumeHsM: opsLeg.limits.shelterResumeHsM, shelterResumeWindKt: opsLeg.limits.shelterResumeWindKt,
            policy: opsLeg.limits.policy || null,
          } : null,
          weatherSource: fc ? { kind: fc.grid ? 'COPERNICUS_GRID' : 'WEATHER_FORECAST_3H', start: fc.start, end: fc.end, frames: fc.T, scenarios: SCENARIOS } : null,
          shelterHoldHours: +(holdDays * 24).toFixed(1), shelterHoldEventsPerCycle: +wxOps.holdEventsPerCycle.toFixed(2), restrictedNm: +wxOps.restrictedNm.toFixed(1),
          fuelWeatherFactor: +wxOps.fuelWeatherFactor.toFixed(4), weatherEvents: wxOps.events, reroute,
          portOps: {
            berthWaitHoursPerCycle: +portSum((c) => c.meanBerthWaitHours).toFixed(2),
            suspendHoursPerCycle: +portSum((c) => c.breakdownHours?.suspend).toFixed(2),
            disconnectAbortHoursPerCycle: +portSum((c) => c.breakdownHours?.disconnectAbort).toFixed(2),
            extraHoursPerCycle: +portSum((c) => c.meanExtraHours).toFixed(2),
          },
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
          // Empirical port-call delay (forecast-start sampling) when the size-class model is active; otherwise exponential storm delay.
          const extra = t._extraHoursSamples;
          let storm;
          if (extra && extra.length) {
            const stride = Math.max(1, Math.ceil(extra.length / 24));
            const picked = Array.from(extra).filter((_, i) => i % stride === 0);
            const m = picked.reduce((a, b) => a + b, 0) / picked.length;
            storm = picked.map((h) => (h - m) / 24);
          } else {
            storm = Array.from({ length: 6 }, () => (rng() < 1 - t.opAll ? -Math.log(1 - rng()) * TOM.stormMeanDays : 0));
          }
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
        const daily = stop.demandBbtud * 1000 / mmbtuPerM3;
        // Parameter tangki & muatan dari Layer 1: filling_pct, unpumpable_pct (kargo bersih = kapasitas × (fill − unpumpable))
        const lp = ctx.l1Params || {};
        const fillPct = Number(lp.filling_pct) > 0 && Number(lp.filling_pct) <= 1 ? Number(lp.filling_pct) : 0.98;
        const heelPct = Number(lp.unpumpable_pct) >= 0 && Number(lp.unpumpable_pct) < 1 ? Number(lp.unpumpable_pct) : 0.05;
        const initialPct = ctx.layer2InitialFillPct ?? fillPct;
        invRows.push(simulateInventory({ stop, tank: t.storageM3, dailyM3: daily, cargoM3: Math.min(v.capacityM3 * (fillPct - heelPct), daily * interval), intervalDays: interval, delaysDays: deliveryDelaysByStop.get(stop.id) || [], rng, horizonDays, fillPct, heelPct, initialPct }));
      }
      const penalty = invRows.reduce((s, r) => s + r.unmetM3 * mmbtuPerM3 * STOCKOUT_PENALTY_USD_PER_MMBTU, 0);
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
      serviceLevelTarget,
      feasible: clusters.every((c) => c.inventory.every((r) => r.serviceLevel >= serviceLevelTarget) && c.tom.every((t) => !t.blocked)),
    };
  }));
  results.sort((a, b) => (b.feasible - a.feasible) || (a.annualUsd - b.annualUsd));
  results.slice(1).forEach((candidate) => candidate.clusters.forEach((cluster) => cluster.inventory.forEach((inventory) => { delete inventory.dailySeries; })));
  results.forEach((r, i) => { r.rank = i + 1; r.outputs = layer2Outputs(r, { ...A, lngEnergyMmbtuPerM3: mmbtuPerM3 }, { serviceLevelTarget }); });
  // Routes stay server-side (non-enumerable) so Layer 3 reuses them and never routes again.
  const routeStore = new Map();
  cands.forEach((cand, ci) => plan[ci].forEach((cl, cj) => cl.forEach((lg, li) => lg.segs.forEach((sg, si) => routeStore.set(`${cand.primaryVessel}|${cj}|${li}|${si}`, sg.route)))));
  const out = {
    layer: 2, candidates: results, scenarios: SCENARIOS, subEngineDropped: layer1.shortlistDropped || [], vesselRestriction: layer1.vesselRestriction || null,
    operationalReadiness: {
      status: 'UNKNOWN',
      reasons: [
        'TOM Rev.03.1: batas per profil interface (FIX-D / SBS-S / SBS-L / SBS-L-R) dan per fase (berthing start, connection start, cargo cessation, disconnect, departure, restart); START memakai AND, STOP memakai OR, data hilang tidak dianggap PASS.',
        'Profil ditentukan dari kelas LNGC (C1–C6-XL) × RC × hasil compatibility; SBS-L-R hanya dari restricted_departure_envelope. Profil tanpa compatibility memakai sensitivitas konservatif dan ditandai, bukan batas aktual.',
        'Tp, arus permukaan dan visibility tidak tersedia di forecast Copernicus sehingga diisi proxy (ASSUMED); Hs lokal = Hs offshore × faktor perlindungan kelas site. Hasil adalah screening penelitian, bukan izin operasi marine.',
      ],
    },
    method: { topologyMode: layer1.topologyMode, vwrm: 'VWRM-H/M per kelas ukuran kapal: speed loss Holtrop-Mennen + added resistance, batas restrict speed, shelter/hold (berlindung sampai di bawah batas resume), storm heave-to, fuel-burn index SFOC; unavailable forecast uses nominal speed and UNKNOWN risk', weatherReroute: 'segmen terpapar cuaca dirutekan ulang (A* dengan sel P90 Hs/angin di atas batas detour diblokir) dan dipakai hanya bila total waktu + hold lebih cepat', tom: `TOM Rev.03.1 (${tomOptions.tomMode || 'TOM-1'}): profil interface × fase × state kapal; state machine port call (GO/WAIT → berthing → connect → transfer ⇄ cargo stopped/restart → disconnect → safe departure) pada deret forecast 3 jam`, inventory: `daily balance ${horizonDays} hari (time horizon pengguna), target service level ${(serviceLevelTarget * 100).toFixed(0)}%, delay empiris dari simulasi port call`, router: 'bidirectional A* on BATNAS coarse raster', weatherRisk: `exposure of sub-steps up to ${STEP_NM} NM to nearest forecast point vs shelter-seek Hs/wind limits of the vessel size class (fallback Hs>${SAIL_LIMIT.hs} m or wind>${SAIL_LIMIT.windKt} kt), over all forecast start times`,
      ...(cands.some((c) => c.matrixSelection) ? { costBasis: 'legacy matrix annual plus model ship cost change from nominal routing to weather/TOM plus inventory penalty; scenario weather risk may overlap' } : {}) },
    weatherReroute: rerouteStats,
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
        const ops = vwrmOpsFor(v, ctx.vwrmPolicy);
        const sailed = sail(pts, v, draft, fallback ? null : fc, startIdx, cap, hOff, ops);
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
        points: samples.filter((s, i) => i % step === 0 || i === samples.length - 1 || s.holdHours > 0),
      });
    }
  }
  return { tracks };
}

module.exports = { runLayer2, layer2Outputs, buildPlayback, tomFor, simulateInventory, weatherRiskForSegments, phaseSeaDays, validateForecastTimeline, simulateLegSegments, sail, vwrmOpsFor, scenarioStarts };
