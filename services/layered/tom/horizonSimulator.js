'use strict';
/**
 * Horizon simulation Layer 2/3 — discrete-event, sepanjang TIME HORIZON pengguna (bukan satu siklus trip).
 *
 *  Kapal (satu atau armada) berputar: port call muat di terminal (TOM) → leg laut (VWRM) → port call bongkar (TOM) → …
 *  Inventori tangki tiap lokasi penerima dikonsumsi kontinu sesuai demand; stockout dihitung bila inventori ≤ heel.
 *
 *  Service level (availability pasokan) = 1 − jam stockout / jam horizon (per lokasi; sistem = minimum lokasi).
 *  Fill rate = volume tersalurkan ke konsumen / demand. Kandidat LOLOS Layer 2 bila service level ≥ target
 *  (bawaan 90 %, input pengguna) dan tidak ada port call yang aborted karena compatibility.
 */
const { simulatePortCall } = require('./tomPortCallSimulator');
const { simulateLeg, nmBetween } = require('./vwrmEngine');
const { resolveProfile, sizeClass } = require('./tomProfile');
const { getCappedVesselPumpRate } = require('../../portOperationService');

const LNG_M3_PER_BBTUD_DAY = 1000 / 24.04; // konsisten dengan portOperationService (BBTUD → m³ LNG/hari)

function resolveHorizon(body = {}) {
  const th = body.timeHorizon || body.params?.timeHorizon;
  const ts = body.demandTimeSeries || body.params?.demandTimeSeries;
  if (Array.isArray(ts) && ts.length) {
    const ds = ts.map((r) => r.date || r.Tanggal || (r.Timestamp ? String(r.Timestamp).split(' ')[0] : null)).filter((d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)).sort();
    if (ds.length) {
      const s = new Date(ds[0]), e = new Date(ds[ds.length - 1]);
      if (e >= s) return { startDate: ds[0], endDate: ds[ds.length - 1], days: Math.round((e - s) / 864e5) + 1, source: 'demandTimeSeries' };
    }
  }
  if (th?.startDate && th?.endDate) {
    const s = new Date(th.startDate), e = new Date(th.endDate);
    if (!Number.isNaN(s.getTime()) && e >= s) return { startDate: th.startDate, endDate: th.endDate, days: Math.round((e - s) / 864e5) + 1, source: 'timeHorizon' };
  }
  const cd = Number(body.params?.charter_days);
  const y = Number(body.params?.analysis_year) || new Date().getUTCFullYear();
  const days = cd > 0 ? cd : 365;
  return { startDate: `${y}-01-01`, endDate: new Date(Date.UTC(y, 0, days)).toISOString().slice(0, 10), days, source: cd > 0 ? 'charter_days' : 'default-365' };
}

/** Heap kecil (min by t). */
class MinQ { constructor() { this.a = []; } push(x) { this.a.push(x); this.a.sort((p, q) => p.t - q.t); } pop() { return this.a.shift(); } get size() { return this.a.length; } }

function simulateHorizon(cfg) {
  const H = cfg.horizonDays * 24;
  const p = { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 10, ...(cfg.params || {}) };
  const target = Number.isFinite(cfg.serviceLevelTarget) ? cfg.serviceLevelTarget : 0.9;
  const tomOpt = cfg.tomOptions || {};
  const wx = cfg.weather;
  const vesselSpec = cfg.vessel;
  const nV = Math.max(1, Number(cfg.fleetSize) || 1);
  const topology = cfg.topology === 'point-to-point' ? 'point-to-point' : 'milk-run';
  const notes = [];
  if (cfg.topology === 'hub-spoke') notes.push('Hub-spoke disimulasikan sebagai milk-run (mother vessel) pada horizon simulation; transfer STS hub belum dimodelkan.');

  const terminal = { ...cfg.terminal };
  // cfg.profileFor (opsional): paksa profil TOM per lokasi (validasi Excel); bawaan resolusi otomatis dari RC & kelas kapal
  const termProfile = cfg.profileFor ? cfg.profileFor(null) : resolveProfile(vesselSpec, { rc: 'RC1', unknownPolicy: tomOpt.unknownPolicy });
  // Batas isi tangki penerima = filling_pct Layer 1 (sama dengan sizing storage L1); heel = unpumpable_pct
  const fillMax = Number(p.filling_pct) > 0 && Number(p.filling_pct) <= 1 ? Number(p.filling_pct) : 0.98;
  const sites = cfg.stops.map((s) => {
    const prof = cfg.profileFor ? cfg.profileFor(s) : resolveProfile(vesselSpec, { rc: s.rc || 'RC1', rcVariant: s.rcVariant, pair: s.pair, unknownPolicy: tomOpt.unknownPolicy });
    const demandM3h = (Number(s.demandM3Day) || 0) / 24;
    return { ...s, maxM3: s.tankCapM3 * fillMax, profile: prof, demandM3h, ocimf: null, inv: Math.min(Number(s.initialM3), s.tankCapM3 * fillMax), lastT: 0, stockoutH: 0, unmetM3: 0, consumedM3: 0, deliveredM3: 0, daily: [], dayAcc: { min: Infinity, so: 0 }, calls: 0, maxStockoutRunH: 0, curRunH: 0 };
  });

  const legKey = (a, b) => `${a}|${b}`;
  const posOf = (name) => (name === terminal.name ? [terminal.lat, terminal.lon] : (() => { const s = sites.find((x) => x.name === name); return [s.lat, s.lon]; })());
  const legOf = (a, b) => {
    const L = cfg.legs?.[legKey(a, b)];
    const fromPos = posOf(a), toPos = posOf(b);
    if (L && Array.isArray(L.waypoints) && L.waypoints.length > 1) return { from: a, to: b, nm: L.nm, waypoints: L.waypoints, fromPos, toPos, source: 'engine-A*' };
    return { from: a, to: b, nm: (L?.nm) || nmBetween(fromPos, toPos) * 1.15, waypoints: [fromPos, toPos], fromPos, toPos, source: L?.nm ? 'engine-nm' : 'haversine×1.15' };
  };
  // Geometri rute per leg untuk playback (rute Layer 1/2 yang sama dengan yang dilayari VWRM), maks 600 titik per leg
  const playbackRoutes = {};
  const keepRoute = (leg) => {
    const k = legKey(leg.from, leg.to);
    if (playbackRoutes[k]) return;
    const w = leg.waypoints, step = Math.max(1, Math.ceil(w.length / 600));
    playbackRoutes[k] = { nm: +Number(leg.nm).toFixed(1), source: leg.source, waypoints: w.filter((_, i) => i % step === 0 || i === w.length - 1).map(([la, lo]) => [+Number(la).toFixed(4), +Number(lo).toFixed(4)]) };
  };

  // ── inventori ──
  function advance(site, t) {
    t = Math.min(t, H);
    while (site.lastT < t - 1e-9) {
      const dayEnd = (Math.floor(site.lastT / 24) + 1) * 24;
      const t1 = Math.min(t, dayEnd);
      const dt = t1 - site.lastT;
      const need = site.demandM3h * dt;
      const avail = Math.max(0, site.inv - site.heelM3);
      if (avail >= need) { site.inv -= need; site.consumedM3 += need; site.curRunH = 0; }
      else {
        const soH = site.demandM3h > 0 ? (need - avail) / site.demandM3h : 0;
        site.consumedM3 += avail; site.unmetM3 += need - avail; site.inv = site.heelM3;
        site.stockoutH += soH; site.dayAcc.so += soH; site.curRunH += soH; site.maxStockoutRunH = Math.max(site.maxStockoutRunH, site.curRunH);
      }
      site.dayAcc.min = Math.min(site.dayAcc.min, site.inv);
      site.lastT = t1;
      if (Math.abs(t1 - dayEnd) < 1e-9) {
        site.daily.push({ day: Math.round(dayEnd / 24), endM3: Math.round(site.inv), minM3: Math.round(site.dayAcc.min), stockoutH: +site.dayAcc.so.toFixed(2) });
        site.dayAcc = { min: site.inv, so: 0 };
      }
    }
  }
  const deliver = (site, t, m3) => { advance(site, t); const room = Math.max(0, site.maxM3 - site.inv); const v = Math.min(room, m3); site.inv += v; site.deliveredM3 += v; return v; };

  // ── kapal ──
  const cap = Number(vesselSpec.capacityM3) || 5000;
  const borDay = (Number(vesselSpec.borPctDay) || 0.15) / 100;
  const loadM3 = cap * p.filling_pct;
  const heelOnboard = cap * p.unpumpable_pct;
  const qShip = getCappedVesselPumpRate(vesselSpec);
  const vessels = Array.from({ length: nV }, (_, i) => ({
    id: i + 1, name: nV > 1 ? `${vesselSpec.name} #${i + 1}` : vesselSpec.name, cargo: 0, at: terminal.name, t: 0,
    budget: { sailingH: 0, portH: 0, tomWaitH: 0, vwrmWeatherH: 0, vwrmStopH: 0, vwrmSlowH: 0, maintenanceH: 0, idleH: 0 },
    maintenanceDone: p.maintenance_days <= 0, segments: [], trips: 0, p2pIndex: i,
  }));
  const agg = { tom: { ocimf: { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, stops: 0, worst: null }, calls: 0, waitBerthH: 0, waitConnectH: 0, stoppedH: 0, stops: 0, restarts: 0, plannedEarlyStops: 0, aborted: 0, unknownHoldH: 0, contingencyH: 0, departureWaitH: 0, disconnectsUnderWeather: 0, assumedSteps: 0, steps: 0 }, vwrm: { legs: 0, shelterH: 0, shelters: 0, restrictedH: 0, rerouteNm: 0, reroutes: 0, delayDepartureH: 0, weatherExtraH: 0, maxHs: 0, maxWindKt: 0, contingencyH: 0, unknownH: 0, zoneH: {}, policy: null } };
  const keyEvents = [];
  // Detail per kunjungan (TOM) & per leg (VWRM) untuk UI & log Layer 2 — tidak ikut dipangkas seperti playback
  const tomCalls = [], vwrmLegs = [];
  const MAX_DETAIL = 600;
  const pushEvt = (e) => { if (keyEvents.length < 800) keyEvents.push(e); };
  const abortsByReason = {};

  const portCall = (v, site, role, volume, qShore) => {
    const prof = role === 'LOAD' ? termProfile : site.profile;
    const lat = role === 'LOAD' ? terminal.lat : site.lat, lon = role === 'LOAD' ? terminal.lon : site.lon;
    const pc = simulatePortCall({
      vessel: vesselSpec, profile: prof, arrivalH: v.t, volumeM3: volume, qEffM3h: Math.min(qShip, qShore || qShip), action: role === 'LOAD' ? 'LOAD' : 'UNLOAD',
      site: role === 'LOAD'
        ? { level: terminal.siteLevel || 'MS2', currentMs: terminal.siteCurrentMs, headingDeg: terminal.headingDeg, fetchKm: terminal.fetchKm }
        : { level: site.siteLevel, currentMs: site.siteCurrentMs, headingDeg: site.headingDeg, fetchKm: site.fetchKm },
      // samplePort (opsional): penyedia cuaca per lokasi (mis. validasi Excel) — bawaan sampel grid di koordinat lokasi
      weather: (tH, loc) => { const w = wx.samplePort ? wx.samplePort(tH, role === 'LOAD' ? terminal.name : site.name) : wx.sample(tH, lat, lon); return w ? { hs: w.wave, windKt: w.windKt, windDirDeg: w.windDirDeg, waveDirDeg: w.waveDirDeg, currentDirDeg: w.currentDirDeg, source: w.source } : null; },
      options: tomOpt,
    });
    const a = agg.tom; a.calls++;
    for (const k of ['waitBerthH', 'waitConnectH', 'stoppedH', 'stops', 'restarts', 'plannedEarlyStops', 'unknownHoldH', 'contingencyH', 'departureWaitH', 'disconnectsUnderWeather', 'assumedSteps', 'steps']) a[k] += pc.stats[k] || 0;
    if (pc.ocimf) {
      const tgt = role === 'LOAD' ? (agg.ocimfTerminal ||= { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, worst: null }) : (site.ocimf ||= { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, worst: null });
      for (const k of ['evaluatedH', 'screenH', 'alertH', 'exceedH', 'beamRiskH']) { tgt[k] += pc.ocimf[k]; a.ocimf[k] += pc.ocimf[k]; }
      a.ocimf.stops += pc.stats.ocimfStops || 0;
      for (const w of [tgt, a.ocimf]) if (pc.ocimf.worst && (!w.worst || pc.ocimf.worst.ratio > w.worst.ratio)) w.worst = { ...pc.ocimf.worst, tH: pc.ocimf.worst.tH, site: role === 'LOAD' ? terminal.name : site.name };
      tgt.mode = pc.ocimf.mode; tgt.headingKnown = pc.ocimf.headingKnown;
    }
    if (pc.aborted) { a.aborted++; abortsByReason[pc.abortReason] = (abortsByReason[pc.abortReason] || 0) + 1; }
    v.budget.portH += pc.portStayH; v.budget.tomWaitH += pc.stats.waitBerthH + pc.stats.waitConnectH + pc.stats.stoppedH + pc.stats.departureWaitH;
    const tomEvents = pc.events.filter((e) => !['CONTINUE', 'GO', 'GO_CONNECT', 'DEPART', 'START_TRANSFER', 'A01-B02', 'NORMAL_DISCONNECT', 'CALL_COMPLETED'].includes(e.decision));
    v.segments.push({ type: 'PORT', role, site: role === 'LOAD' ? terminal.name : site.name, lat, lon, startH: pc.arrivalH, endH: pc.departAtH, profileId: pc.profileId, profileStatus: pc.profileStatus, volumeM3: Math.round(pc.transferredM3), plannedM3: Math.round(pc.volumePlannedM3), weatherDelayH: pc.weatherDelayH, aborted: pc.aborted, events: tomEvents.slice(0, 30), milestones: pc.milestones });
    if (tomCalls.length < MAX_DETAIL) tomCalls.push({
      n: tomCalls.length + 1, unit: v.name, role, site: role === 'LOAD' ? terminal.name : site.name, profileId: pc.profileId,
      arrivalH: pc.arrivalH, departAtH: pc.departAtH, portStayH: pc.portStayH, nominalH: pc.nominalPortStayH, weatherDelayH: pc.weatherDelayH,
      volumeM3: Math.round(pc.transferredM3), plannedM3: Math.round(pc.volumePlannedM3), stops: pc.stats.stops, restarts: pc.stats.restarts,
      status: pc.aborted ? 'GAGAL' : (pc.weatherDelayH > 0.5 || pc.stats.stops) ? 'TERTUNDA' : 'BERHASIL', abortReason: pc.abortReason, milestones: pc.milestones, envSeries: pc.envSeries,
    });
    if (pc.weatherDelayH > 1 || pc.aborted || pc.stats.stops) pushEvt({ tH: pc.arrivalH, vessel: v.name, layer: 'TOM', site: role === 'LOAD' ? terminal.name : site.name, profile: pc.profileId, summary: `${role === 'LOAD' ? 'Muat' : 'Bongkar'}: tunda cuaca ${pc.weatherDelayH} j, stop ${pc.stats.stops}, restart ${pc.stats.restarts}${pc.aborted ? `, ABORT: ${pc.abortReason}` : ''}`, decisions: tomEvents.slice(0, 6).map((e) => `${e.decision}${e.breaches ? ` (${e.breaches.join(', ')})` : ''}`) });
    v.t = pc.departAtRawH ?? pc.departAtH; // waktu tanpa pembulatan (pembulatan 0,01 j hanya untuk tampilan)
    return pc;
  };

  const sail = (v, to) => {
    const leg = legOf(v.at, to);
    // sampleLeg (opsional): cuaca per leg (validasi Excel); speedModel (opsional): model kecepatan eksplisit
    const res = simulateLeg({ vessel: vesselSpec, leg, startH: v.t, weather: (tH, lat, lon) => (wx.sampleLeg ? wx.sampleLeg(tH, leg.from, leg.to, lat, lon) : wx.sample(tH, lat, lon)), limits: cfg.vwrmLimits, options: cfg.vwrmOptions, policy: cfg.vwrmPolicy, speedModel: cfg.speedModel });
    const a = agg.vwrm; a.legs++;
    a.shelterH += res.stats.shelterH; a.shelters += res.stats.shelters; a.restrictedH += res.stats.restrictedH; a.rerouteNm += res.stats.rerouteNm; a.reroutes += res.stats.reroutes; a.delayDepartureH += res.stats.delayDepartureH; a.weatherExtraH += res.weatherExtraH; a.maxHs = Math.max(a.maxHs, res.stats.maxHs);
    a.contingencyH += res.stats.contingencyH || 0; a.unknownH += res.stats.unknownH || 0; a.maxWindKt = Math.max(a.maxWindKt, res.stats.maxWindKt || 0);
    if (res.zoneH) for (const [z, h] of Object.entries(res.zoneH)) a.zoneH[z] = (a.zoneH[z] || 0) + h;
    if (res.policy && !a.policy) a.policy = { profile: res.policy.profile, limits: res.policy.limits, scenario: res.policy.scenario, basis: res.policy.basis, windAvoid: res.policy.windAvoid, hsLimitSource: res.policy.hsLimitSource || 'ROL', hsMax: res.policy.hsMax };
    // Waktu tambahan cuaca dipisah: BERHENTI (shelter + tunda berangkat → downtime) vs LAMBAT (speed loss, dibatasi, reroute,
    // manuver, contingency → kapal tetap berlayar; memperpanjang siklus, bukan downtime). weatherExtraH sudah mencakup tunda berangkat.
    const stopH = (res.stats.shelterH || 0) + (res.stats.delayDepartureH || 0);
    v.budget.sailingH += res.durationH - stopH; v.budget.vwrmWeatherH += res.weatherExtraH;
    v.budget.vwrmStopH += stopH; v.budget.vwrmSlowH += Math.max(0, res.weatherExtraH - stopH);
    if (cfg.recordTrack !== false) keepRoute(leg);
    v.segments.push({ type: 'SAIL', from: leg.from, to: leg.to, startH: res.startH, endH: res.endH, nm: res.sailedNm, nominalNm: res.nm, routeSource: leg.source, laden: v.cargo > heelOnboard + 1, track: cfg.recordTrack === false ? undefined : res.track, events: res.events.filter((e) => e.mode !== 'NORMAL') });
    a.maneuverH = (a.maneuverH || 0) + (res.stats.maneuverH || 0); a.maneuvers = (a.maneuvers || 0) + (res.stats.maneuvers || 0);
    if (vwrmLegs.length < MAX_DETAIL) {
      const st = res.stats;
      const status = st.contingencyH > 0 ? 'DISRUPSI' : (st.shelters || st.reroutes || st.delayDepartureH || st.maneuvers) ? 'RESPON CUACA' : st.restrictedH > 0 ? 'DIBATASI' : 'NORMAL';
      vwrmLegs.push({
        n: vwrmLegs.length + 1, unit: v.name, from: leg.from, to: leg.to, laden: v.cargo > heelOnboard + 1, routeSource: leg.source,
        startH: res.startH, endH: res.endH, durationH: res.durationH, nominalH: res.nominalH, extraH: res.weatherExtraH, nm: res.nm, sailedNm: res.sailedNm,
        stats: { shelters: st.shelters, shelterH: st.shelterH, reroutes: st.reroutes, rerouteNm: st.rerouteNm, delayDepartureH: st.delayDepartureH, restrictedH: st.restrictedH, maneuvers: st.maneuvers || 0, maneuverH: st.maneuverH || 0, contingencyH: st.contingencyH, unknownH: st.unknownH, maxHs: st.maxHs, maxWindKt: st.maxWindKt },
        status, events: res.events.filter((e) => !['CONTINUE', 'NORMAL'].includes(e.mode)).slice(0, 40), track: res.track,
      });
    }
    if (res.stats.shelters || res.stats.reroutes || res.stats.delayDepartureH || res.stats.contingencyH) pushEvt({ tH: res.startH, vessel: v.name, layer: 'VWRM', site: `${leg.from} → ${leg.to}`, summary: `Shelter ${res.stats.shelters}× (${res.stats.shelterH} j), reroute ${res.stats.reroutes}× (+${res.stats.rerouteNm} NM), tunda berangkat ${res.stats.delayDepartureH} j${res.stats.contingencyH ? `, contingency ${res.stats.contingencyH} j` : ''}`, decisions: res.events.filter((e) => !['NORMAL', 'CONTINUE', 'DEPART'].includes(e.mode)).slice(0, 6).map((e) => `${e.zone ? `${e.zone} ` : ''}${e.mode}: ${e.note || `Hs ${e.hs} m`}`) });
    // BOG susut selama pelayaran (laden)
    const endT = res.endRawH ?? res.endH; // waktu tanpa pembulatan
    if (v.cargo > heelOnboard) v.cargo = Math.max(heelOnboard, v.cargo - cap * borDay * ((endT - res.startH) / 24));
    v.at = to; v.t = endT;
  };

  const projectedCover = (s, t) => { advance(s, Math.min(t, H)); return s.demandM3h > 0 ? (s.inv - s.heelM3) / s.demandM3h : Infinity; };

  // Jadwal: kapal ke-i berangkat terstagger agar armada tidak menumpuk
  const q = new MinQ();
  const nominalCycleH = (() => {
    const order = [terminal.name, ...sites.map((s) => s.name), terminal.name];
    let nm = 0; for (let i = 1; i < order.length; i++) nm += legOf(order[i - 1], order[i]).nm;
    return nm / (Number(vesselSpec.speedKnot) || 14) + (sites.length + 1) * 12 + loadM3 / qShip * 2;
  })();
  vessels.forEach((v, i) => { v.t = (i * nominalCycleH) / nV; v.budget.idleH += v.t; q.push({ t: v.t, v }); });

  let guard = 0;
  while (q.size && guard++ < 20000) {
    const { v } = q.pop();
    if (v.t >= H) continue;
    // Perawatan terjadwal sekali di pertengahan horizon (stagger per kapal)
    if (!v.maintenanceDone && v.t >= H * (0.45 + 0.1 * (v.id - 1) / nV)) {
      const mH = p.maintenance_days * 24;
      v.segments.push({ type: 'MAINTENANCE', site: terminal.name, lat: terminal.lat, lon: terminal.lon, startH: v.t, endH: v.t + mH });
      pushEvt({ tH: v.t, vessel: v.name, layer: 'FLEET', site: terminal.name, summary: `Perawatan terjadwal ${p.maintenance_days} hari (vessel availability)` });
      v.t += mH; v.budget.maintenanceH += mH; v.maintenanceDone = true;
      q.push({ t: v.t, v }); continue;
    }
    // 0) Dispatch: jangan berangkat bila tangki tujuan belum punya ruang (kapal idle di terminal, bukan berlayar sia-sia)
    {
      const deliverable = loadM3 - heelOnboard;
      const targets = topology === 'point-to-point' && nV >= sites.length ? [sites[(v.id - 1) % sites.length]] : sites;
      const leadH = nominalCycleH * 0.4;
      let waited = 0;
      while (v.t + waited < H && waited < 24 * 60) {
        const room = targets.reduce((a, s) => { advance(s, Math.min(H, v.t + waited)); return a + Math.max(0, s.maxM3 - (s.inv - s.demandM3h * leadH)); }, 0);
        if (room >= 0.8 * Math.min(deliverable, targets.reduce((a, s) => a + s.maxM3 - s.heelM3, 0))) break;
        waited += 6;
      }
      if (waited > 0) { v.segments.push({ type: 'IDLE', site: terminal.name, lat: terminal.lat, lon: terminal.lon, startH: v.t, endH: v.t + waited, note: 'Menunggu ruang tangki di lokasi penerima' }); v.t += waited; v.budget.idleH += waited; }
      if (v.t >= H) continue;
    }
    // 1) muat di terminal
    const loadVol = Math.max(0, loadM3 - v.cargo);
    portCall(v, null, 'LOAD', loadVol, terminal.qShoreM3h);
    v.cargo = loadM3; v.trips++;
    if (v.t >= H) break;
    // 2) urutan kunjungan
    let order;
    if (topology === 'point-to-point') {
      const dedicated = nV >= sites.length;
      const pick = dedicated ? sites[(v.id - 1) % sites.length] : [...sites].sort((a, b) => projectedCover(a, v.t) - projectedCover(b, v.t))[0];
      order = [pick];
    } else order = sites;
    for (let k = 0; k < order.length; k++) {
      const s = order[k];
      sail(v, s.name);
      if (v.t >= H) break;
      advance(s, v.t);
      const remainingDem = order.slice(k).reduce((acc, x) => acc + x.demandM3h, 0) || 1;
      const deliverable = Math.max(0, v.cargo - heelOnboard);
      const share = k === order.length - 1 ? deliverable : deliverable * (s.demandM3h / remainingDem);
      const nominalStay = 12;
      const room = Math.max(0, s.maxM3 - s.inv + s.demandM3h * nominalStay);
      const vol = Math.min(share, room);
      const pc = portCall(v, s, 'UNLOAD', vol, s.qShoreM3h);
      s.calls++;
      const got = deliver(s, Math.max(pc.arrivalH, (pc.departAtRawH ?? pc.departAtH) - 2), pc.transferredRawM3 ?? pc.transferredM3);
      v.cargo -= got; // kelebihan (tangki penuh) dianggap tidak dibongkar → tetap di kapal
      if (v.t >= H) break;
    }
    if (v.t >= H) continue;
    sail(v, terminal.name);
    q.push({ t: v.t, v });
  }
  sites.forEach((s) => advance(s, H));

  // ── KPI ──
  const siteKpi = sites.map((s) => {
    const dem = s.demandM3h * H;
    return {
      name: s.name, profileId: s.profile.profileId, profileStatus: s.profile.status, compatibility: s.profile.compatibility, lngcClass: s.profile.lngcClass, rc: s.profile.rc, interface: s.profile.interface, profileFlags: s.profile.flags,
      domainCheck: s.profile.domainCheck, ocimf: s.ocimf ? roundOc(s.ocimf) : null,
      siteLevel: s.siteLevel, tankCapM3: Math.round(s.tankCapM3), demandM3Day: +(s.demandM3h * 24).toFixed(1), calls: s.calls,
      deliveredM3: Math.round(s.deliveredM3), demandM3: Math.round(dem), fillRate: dem > 0 ? +(s.consumedM3 / dem).toFixed(4) : 1,
      stockoutH: +s.stockoutH.toFixed(1), stockoutDays: +(s.stockoutH / 24).toFixed(2), maxStockoutRunH: +s.maxStockoutRunH.toFixed(1),
      availability: +(1 - s.stockoutH / H).toFixed(4), daily: s.daily,
    };
  });
  const serviceLevel = siteKpi.length ? Math.min(...siteKpi.map((s) => s.availability)) : 1;
  const totDem = siteKpi.reduce((a, s) => a + s.demandM3, 0);
  const totCons = sites.reduce((a, s) => a + s.consumedM3, 0);
  const fleetH = H * nV;
  const budget = vessels.reduce((acc, v) => { for (const k of Object.keys(v.budget)) acc[k] = (acc[k] || 0) + v.budget[k]; return acc; }, {});
  // Downtime cuaca = kapal TIDAK produktif karena cuaca: tunggu/stop TOM di pelabuhan + shelter/tunda berangkat VWRM.
  // Speed loss / dibatasi / reroute tidak dihitung downtime (kapal tetap berlayar) — dilaporkan terpisah (weatherSlowH).
  const weatherDowntimeH = (budget.tomWaitH || 0) + (budget.vwrmStopH || 0);
  const weatherSlowH = budget.vwrmSlowH || 0;
  const vesselAvailability = 1 - (weatherDowntimeH + (budget.maintenanceH || 0)) / fleetH;
  const r1 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(2) : v]));
  const compatHold = sites.some((s) => s.profile.compatibility === 'UNKNOWN' && (tomOpt.unknownPolicy === 'HOLD'));
  const pass = serviceLevel >= target && !compatHold;

  return {
    vessel: vesselSpec.name, capacityM3: cap, sizeClass: sizeClass(cap), fleetSize: nV, topology, horizon: { days: cfg.horizonDays, hours: H, startDate: cfg.startDate },
    serviceLevelTarget: target, serviceLevel: +serviceLevel.toFixed(4), fillRate: totDem ? +(totCons / totDem).toFixed(4) : 1, pass,
    vesselAvailability: +vesselAvailability.toFixed(4), inputVesselAvailability: p.vessel_availability ?? null,
    trips: vessels.reduce((a, v) => a + v.trips, 0), nominalCycleH: +nominalCycleH.toFixed(1),
    timeBudgetH: r1(budget), weatherDowntimeH: +weatherDowntimeH.toFixed(1), weatherSlowH: +weatherSlowH.toFixed(1), fleetHours: fleetH,
    downtimeBreakdownH: { maintenance: +(budget.maintenanceH || 0).toFixed(1), tomWait: +(budget.tomWaitH || 0).toFixed(1), vwrmStop: +(budget.vwrmStopH || 0).toFixed(1) },
    tom: { ...r1({ ...agg.tom, assumedDataPct: agg.tom.steps ? 100 * agg.tom.assumedSteps / agg.tom.steps : 0 }), ocimf: roundOc(agg.tom.ocimf) }, vwrm: { ...r1(agg.vwrm), zoneH: r1(agg.vwrm.zoneH), policy: agg.vwrm.policy, mode: cfg.vwrmPolicy?.mode || 'LEGACY' }, abortsByReason,
    terminalProfile: { profileId: termProfile.profileId, status: termProfile.status, domainCheck: termProfile.domainCheck, ocimf: agg.ocimfTerminal ? roundOc(agg.ocimfTerminal) : null },
    sites: siteKpi, keyEvents, notes, tomCalls, vwrmLegs, exceedAction: cfg.vwrmPolicy?.exceedAction || 'AUTO',
    playback: { exceedAction: cfg.vwrmPolicy?.exceedAction || 'AUTO', exceedActions: require('./exceedResponses').responsesFor(cfg.vwrmPolicy || {}).list, routes: playbackRoutes, vessels: vessels.map((v) => ({ id: v.id, name: v.name, segments: v.segments })), locations: [{ name: terminal.name, lat: terminal.lat, lon: terminal.lon, type: 'terminal' }, ...sites.map((s) => ({ name: s.name, lat: s.lat, lon: s.lon, type: 'plant' }))], daily: siteKpi.map((s) => ({ name: s.name, tankCapM3: s.tankCapM3, series: s.daily })) },
  };
}

function roundOc(o) {
  if (!o) return o;
  const r = (v) => (typeof v === 'number' ? +v.toFixed(1) : v);
  return { ...o, evaluatedH: r(o.evaluatedH), screenH: r(o.screenH), alertH: r(o.alertH), exceedH: r(o.exceedH), beamRiskH: r(o.beamRiskH) };
}

module.exports = { simulateHorizon, resolveHorizon, LNG_M3_PER_BBTUD_DAY };
