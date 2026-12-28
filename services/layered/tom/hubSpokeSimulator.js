'use strict';
/**
 * L2-01: Simulator Hub-and-Spoke (mother → hub → feeder) — model jaringan FISIK, bukan milk-run.
 *
 * Node:  terminal (sumber tak terbatas) → HUB (storage finit, co-located di satu lokasi penerima) → SATELIT (spoke).
 *  - Mother vessel  : terminal ⇄ hub, mengisi storage hub.
 *  - Hub storage    : melayani demand lokal hub + memasok feeder (batas muat feeder = max(0, inv − heel), audit §3.3).
 *  - Feeder vessel  : hub ⇄ satelit sebagai MILK-LOOP (hub → sat_a → sat_b → … → hub), satu feeder melayani
 *                     subset satelit (zero-deviation audit H&S; cocok dgn L1 HS_1F = 1 feeder melingkari semua satelit).
 *                     feederCount = jumlah satelit → kembali ke perilaku dedicated (rute 1-satelit per feeder).
 *
 * Kopling yang membedakan H&S dari milk-run:
 *  - Gangguan mother tidak langsung menstarve satelit selama inventori hub masih ada (resilience H&S).
 *  - Gangguan feeder terlokalisasi pada satu satelit.
 *
 * Kontrak data hub (cfg.hub, semua opsional → auto-default):
 *   { location, storageM3, heelFrac, initialFrac, feederVessel, feederCount, motherCount }
 *
 * Output: bentuk SAMA dengan simulateHorizon (agar layerComparison/snapshot/playback jalan), hubSpokeModeled=true.
 */
const { simulatePortCall } = require('./tomPortCallSimulator');
const { simulateLeg, nmBetween } = require('./vwrmEngine');
const { resolveProfile, sizeClass } = require('./tomProfile');
const { getCappedVesselPumpRate } = require('../../portOperationService');

class MinQ { constructor() { this.a = []; } push(x) { this.a.push(x); this.a.sort((p, q) => p.t - q.t); } pop() { return this.a.shift(); } get size() { return this.a.length; } }

/** Resolusi kontrak hub dari cfg (+ auto-default aman bila tidak lengkap). */
function resolveHubContract(cfg) {
  const stops = cfg.stops || [];
  const hubCfg = cfg.hub && typeof cfg.hub === 'object' ? cfg.hub : {};
  // Hub co-located: lokasi penerima dengan storage terbesar (paling "hub"), atau yang ditunjuk pengguna.
  const hubStop = (hubCfg.location && stops.find((s) => s.name === hubCfg.location))
    || [...stops].sort((a, b) => (Number(b.tankCapM3) || 0) - (Number(a.tankCapM3) || 0))[0];
  if (!hubStop) return null;
  const satellites = stops.filter((s) => s.name !== hubStop.name);
  const fillPct = Number(cfg.params?.filling_pct) > 0 ? Number(cfg.params.filling_pct) : 0.98;
  const heelFrac = Number(hubCfg.heelFrac) >= 0 ? Number(hubCfg.heelFrac) : (Number(cfg.params?.unpumpable_pct) || 0.05);
  const storageM3 = Number(hubCfg.storageM3) > 0 ? Number(hubCfg.storageM3) : (Number(hubStop.tankCapM3) || 0);
  const initialFrac = Number(hubCfg.initialFrac) > 0 ? Number(hubCfg.initialFrac) : fillPct;
  // Feeder: default = kapal lebih kecil (≈35% kapasitas mother), kecepatan & BOR sama, laju pompa dari spec.
  const mother = cfg.vessel;
  const feederVessel = hubCfg.feederVessel && typeof hubCfg.feederVessel === 'object'
    ? { borPctDay: mother.borPctDay, speedKnot: mother.speedKnot, ...hubCfg.feederVessel }
    : { ...mother, name: `${mother.name} (feeder)`, capacityM3: Math.max(2000, Math.round((Number(mother.capacityM3) || 6000) * 0.35)), transferRateM3H: mother.transferRateM3H ? Math.round(mother.transferRateM3H * 0.6) : undefined };
  const feederCount = Number(hubCfg.feederCount) > 0 ? Math.floor(hubCfg.feederCount) : Math.max(1, satellites.length);
  const motherCount = Number(hubCfg.motherCount) > 0 ? Math.floor(hubCfg.motherCount) : Math.max(1, Number(cfg.fleetSize) || 1);
  return { hubStop, satellites, storageM3, heelFrac, fillPct, initialFrac, feederVessel, feederCount, motherCount };
}

/**
 * Bagi satelit menjadi rute milk-loop per feeder (round-robin seimbang, mempertahankan urutan satelit).
 * feederCount=1 → 1 rute berisi SEMUA satelit (milk-loop penuh, = L1 HS_1F).
 * feederCount>=jumlah satelit → tiap rute 1 satelit (= perilaku shuttle dedicated lama).
 */
function assignFeederRoutes(sats, feederCount) {
  const n = sats.length;
  if (!n) return [[]];
  const F = Math.max(1, Math.min(Math.floor(feederCount) || 1, n));
  const routes = Array.from({ length: F }, () => []);
  sats.forEach((s, i) => routes[i % F].push(s)); // round-robin → setiap rute tetap dalam urutan array satelit
  return routes;
}

const DEMAND_SHAPES = { baseload: [1, 1, 1, 1], follower: [0.5, 1, 1, 1.5], peaker: [0, 0, 1, 3] };
function demandRateAt(baseM3h, profile, tH) {
  const shape = profile && DEMAND_SHAPES[profile];
  if (!shape) return baseM3h;
  const hod = ((tH % 24) + 24) % 24;
  return baseM3h * shape[Math.min(3, Math.floor(hod / 6))];
}

function simulateHubSpoke(cfg) {
  const { hubInventoryStep, transferredWithinHorizon, evaluatePass, recoveryHours } = require('./horizonSimulator');
  const H = cfg.horizonDays * 24;
  const p = { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 10, ...(cfg.params || {}) };
  const target = Number.isFinite(cfg.serviceLevelTarget) ? cfg.serviceLevelTarget : 0.97; // L2-04: default 0.97 (bukan 0.90)
  const tomOpt = cfg.tomOptions || {};
  const wx = cfg.weather;
  const storageBorFrac = Math.max(0, Number(p.storage_bor_pct_day ?? 0.04)) / 100;
  const fillMax = Number(p.filling_pct) > 0 && Number(p.filling_pct) <= 1 ? Number(p.filling_pct) : 0.98;

  const hc = resolveHubContract(cfg);
  if (!hc) throw new Error('Hub-spoke memerlukan minimal satu lokasi penerima sebagai hub');
  const terminal = { ...cfg.terminal };

  // ── Node inventori (hub + satelit) ──
  const makeNode = (s, isHub) => {
    const tankCap = isHub ? hc.storageM3 : Number(s.tankCapM3) || 0;
    const heelM3 = tankCap * (isHub ? hc.heelFrac : (Number(p.unpumpable_pct) || 0.05));
    const maxM3 = tankCap * fillMax;
    const inv0 = Math.min(isHub ? tankCap * hc.initialFrac : Number(s.initialM3), maxM3);
    return {
      name: s.name, lat: s.lat, lon: s.lon, isHub, tankCapM3: tankCap, heelM3, maxM3,
      profile: resolveProfile(isHub ? cfg.vessel : hc.feederVessel, { rc: s.rc || 'RC1', rcVariant: s.rcVariant, pair: s.pair, unknownPolicy: tomOpt.unknownPolicy }),
      siteLevel: s.siteLevel, demandM3h: (Number(s.demandM3Day) || 0) / 24, demandProfile: DEMAND_SHAPES[s.demandProfile] ? s.demandProfile : null,
      borDayFrac: storageBorFrac, inv: inv0, initialInventoryM3: inv0, borLossM3: 0, feederLoadedM3: 0, motherDeliveredM3: 0,
      lastT: 0, stockoutH: 0, unmetM3: 0, consumedM3: 0, deliveredM3: 0, daily: [], dayAcc: { min: Infinity, so: 0 }, calls: 0, maxStockoutRunH: 0, curRunH: 0,
      // events: ledger event inventori per node untuk rekonstruksi rumus Excel (feeder event-level). m3 > 0 = masuk, < 0 = keluar.
      events: [],
    };
  };
  const hub = makeNode(hc.hubStop, true);
  const sats = hc.satellites.map((s) => makeNode(s, false));
  const nodeByName = { [hub.name]: hub, ...Object.fromEntries(sats.map((s) => [s.name, s])) };

  function advanceNode(node, t) {
    t = Math.min(t, H);
    while (node.lastT < t - 1e-9) {
      const dayEnd = (Math.floor(node.lastT / 24) + 1) * 24;
      const periodEnd = node.demandProfile ? (Math.floor(node.lastT / 6 + 1e-9) + 1) * 6 : Infinity;
      const t1 = Math.min(t, dayEnd, periodEnd);
      const dt = t1 - node.lastT;
      const rate = demandRateAt(node.demandM3h, node.demandProfile, node.lastT + 1e-9);
      const need = rate * dt;
      const avail = Math.max(0, node.inv - node.heelM3);
      if (avail >= need) { node.inv -= need; node.consumedM3 += need; node.curRunH = 0; }
      else {
        const soH = rate > 0 ? (need - avail) / rate : 0;
        node.consumedM3 += avail; node.unmetM3 += need - avail; node.inv = node.heelM3;
        node.stockoutH += soH; node.dayAcc.so += soH; node.curRunH += soH; node.maxStockoutRunH = Math.max(node.maxStockoutRunH, node.curRunH);
      }
      if (node.borDayFrac > 0 && node.inv > node.heelM3) { const bo = Math.min(node.inv - node.heelM3, node.inv * node.borDayFrac * (dt / 24)); node.inv -= bo; node.borLossM3 += bo; }
      node.dayAcc.min = Math.min(node.dayAcc.min, node.inv);
      node.lastT = t1;
      if (Math.abs(t1 - dayEnd) < 1e-9) { node.daily.push({ day: Math.round(dayEnd / 24), endM3: Math.round(node.inv), minM3: Math.round(node.dayAcc.min), stockoutH: +node.dayAcc.so.toFixed(2) }); node.dayAcc = { min: node.inv, so: 0 }; }
    }
  }
  const deliverNode = (node, t, m3) => { advanceNode(node, t); const room = Math.max(0, node.maxM3 - node.inv); const got = Math.min(room, Math.max(0, m3)); node.inv += got; node.deliveredM3 += got; if (got > 0) node.events.push({ tH: +Math.min(t, H).toFixed(3), m3: +got.toFixed(1), kind: node.isHub ? 'mother-in' : 'feeder-in' }); return got; };

  // ── Rute & cuaca ──
  const posOf = (name) => (name === terminal.name ? [terminal.lat, terminal.lon] : (nodeByName[name] ? [nodeByName[name].lat, nodeByName[name].lon] : null));
  const legOf = (a, b) => {
    const fromPos = posOf(a), toPos = posOf(b);
    let L = cfg.legs?.[`${a}|${b}`], reversed = false;
    if (!(L && Array.isArray(L.waypoints) && L.waypoints.length > 1)) {
      const Lr = cfg.legs?.[`${b}|${a}`];
      if (Lr && Array.isArray(Lr.waypoints) && Lr.waypoints.length > 1) { L = { nm: Lr.nm, waypoints: [...Lr.waypoints].reverse() }; reversed = true; }
      else if (!L && Number.isFinite(Lr?.nm)) L = { nm: Lr.nm };
    }
    if (L && Array.isArray(L.waypoints) && L.waypoints.length > 1) return { from: a, to: b, nm: L.nm, waypoints: L.waypoints, fromPos, toPos, source: reversed ? 'engine-A*(balik)' : 'engine-A*' };
    return { from: a, to: b, nm: (L?.nm) || nmBetween(fromPos, toPos) * 1.15, waypoints: [fromPos, toPos], fromPos, toPos, source: L?.nm ? 'engine-nm' : 'haversine×1.15' };
  };

  const agg = { tom: { aborted: 0, stops: 0, calls: 0, waitBerthH: 0, waitConnectH: 0, stoppedH: 0, departureWaitH: 0, restarts: 0, plannedEarlyStops: 0, unknownHoldH: 0, contingencyH: 0, disconnectsUnderWeather: 0, assumedSteps: 0, steps: 0, ocimf: { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, stops: 0, worst: null } }, vwrm: { legs: 0, shelterH: 0, shelters: 0, restrictedH: 0, rerouteNm: 0, reroutes: 0, delayDepartureH: 0, weatherExtraH: 0, maxHs: 0, maxWindKt: 0, contingencyH: 0, unknownH: 0, sailedNm: 0, nominalNm: 0, zoneH: {}, policy: null } };
  const abortsByReason = {};
  const keyEvents = [];
  const pushEvt = (e) => { if (keyEvents.length < 800) keyEvents.push(e); };
  let loadedTotalM3 = 0; // mother termuat di terminal (= pasokan masuk jaringan)

  // Berth per lokasi (L2-06) — terminal, hub, tiap satelit (bawaan 1)
  const berthBusy = {};
  const berthsAt = (name) => Math.max(1, Number(cfg.berthsByLoc?.[name]) || (name === terminal.name ? Number(cfg.terminal?.berths) : Number((nodeByName[name] || {}).berths)) || 1);
  const berthFreeAt = (name, earliest) => {
    const K = berthsAt(name);
    const busy = (berthBusy[name] || []).filter((iv) => iv[1] > earliest + 1e-9);
    if (busy.length < K) return earliest;
    const cand = [earliest, ...busy.map((iv) => iv[1])].sort((x, y) => x - y);
    for (const tc of cand) { if (busy.filter((iv) => iv[0] <= tc + 1e-9 && iv[1] > tc + 1e-9).length < K) return tc; }
    return cand[cand.length - 1];
  };

  const portCall = (v, locName, lat, lon, siteLevel, profile, role, volume, qShore) => {
    const freeAt = berthFreeAt(locName, v.t);
    if (freeAt > v.t + 1e-9) { const qH = freeAt - v.t; v.segments.push({ type: 'QUEUE', role, site: locName, lat, lon, startH: +v.t.toFixed(2), endH: +freeAt.toFixed(2), note: 'Menunggu berth (antrean kapal)' }); v.budget.berthQueueH += qH; v.budget.idleH += qH; v.t = freeAt; }
    const qShip = getCappedVesselPumpRate(v.spec);
    const pc = simulatePortCall({
      vessel: v.spec, profile, arrivalH: v.t, volumeM3: volume, qEffM3h: Math.min(qShip, qShore || qShip), action: role === 'LOAD' ? 'LOAD' : 'UNLOAD',
      site: { level: siteLevel || 'MS3', currentMs: undefined, headingDeg: undefined, fetchKm: undefined },
      weather: (tH) => { const w = wx.sample(tH, lat, lon); return w ? { hs: w.wave, windKt: w.windKt, windDirDeg: w.windDirDeg, waveDirDeg: w.waveDirDeg, currentDirDeg: w.currentDirDeg, source: w.source } : null; },
      options: tomOpt,
    });
    const a = agg.tom; a.calls++;
    for (const k of ['waitBerthH', 'waitConnectH', 'stoppedH', 'stops', 'restarts', 'plannedEarlyStops', 'unknownHoldH', 'contingencyH', 'departureWaitH', 'disconnectsUnderWeather', 'assumedSteps', 'steps']) a[k] += pc.stats[k] || 0;
    if (pc.aborted) { a.aborted++; abortsByReason[pc.abortReason] = (abortsByReason[pc.abortReason] || 0) + 1; }
    v.budget.portH += pc.portStayH; v.budget.tomWaitH += pc.stats.waitBerthH + pc.stats.waitConnectH + pc.stats.stoppedH + pc.stats.departureWaitH;
    v.segments.push({ type: 'PORT', role, site: locName, lat, lon, startH: pc.arrivalH, endH: pc.departAtH, profileId: pc.profileId, volumeM3: Math.round(pc.transferredM3), plannedM3: Math.round(pc.volumePlannedM3), weatherDelayH: pc.weatherDelayH, aborted: pc.aborted });
    if (pc.aborted || (pc.stats.stops > 0) || pc.weatherDelayH > 0.5) v._tripBad = true;
    if (pc.weatherDelayH > 1 || pc.aborted || pc.stats.stops) pushEvt({ tH: pc.arrivalH, vessel: v.name, layer: 'TOM', site: locName, summary: `${role === 'LOAD' ? 'Muat' : 'Bongkar'}: tunda cuaca ${pc.weatherDelayH} j, stop ${pc.stats.stops}${pc.aborted ? `, ABORT: ${pc.abortReason}` : ''}` });
    (berthBusy[locName] ||= []).push([pc.arrivalH, pc.departAtRawH ?? pc.departAtH]);
    v.t = pc.departAtRawH ?? pc.departAtH;
    return pc;
  };

  const sail = (v, from, to) => {
    const leg = legOf(from, to);
    const res = simulateLeg({ vessel: v.spec, leg, startH: v.t, weather: (tH, lat, lon) => wx.sample(tH, lat, lon), limits: cfg.vwrmLimits, options: cfg.vwrmOptions, policy: cfg.vwrmPolicy, speedModel: cfg.speedModel });
    const a = agg.vwrm; a.legs++;
    a.shelterH += res.stats.shelterH; a.shelters += res.stats.shelters; a.restrictedH += res.stats.restrictedH; a.rerouteNm += res.stats.rerouteNm; a.reroutes += res.stats.reroutes; a.delayDepartureH += res.stats.delayDepartureH; a.weatherExtraH += res.weatherExtraH; a.maxHs = Math.max(a.maxHs, res.stats.maxHs);
    a.contingencyH += res.stats.contingencyH || 0; a.unknownH += res.stats.unknownH || 0; a.maxWindKt = Math.max(a.maxWindKt, res.stats.maxWindKt || 0);
    a.sailedNm += res.sailedNm || 0; a.nominalNm += res.nm || 0;
    if (res.zoneH) for (const [z, h] of Object.entries(res.zoneH)) a.zoneH[z] = (a.zoneH[z] || 0) + h;
    if (res.policy && !a.policy) a.policy = { profile: res.policy.profile, limits: res.policy.limits, scenario: res.policy.scenario, basis: res.policy.basis };
    const stopH = (res.stats.shelterH || 0) + (res.stats.delayDepartureH || 0);
    v.budget.sailingH += res.durationH - stopH; v.budget.vwrmWeatherH += res.weatherExtraH; v.budget.vwrmStopH += stopH; v.budget.vwrmSlowH += Math.max(0, res.weatherExtraH - stopH);
    v.segments.push({ type: 'SAIL', from, to, startH: res.startH, endH: res.endH, nm: res.sailedNm, nominalNm: res.nm, routeSource: leg.source, laden: v.cargo > v.heel + 1 });
    if (res.stats.shelters || res.stats.reroutes || res.stats.delayDepartureH || res.stats.contingencyH) { v._tripBad = true; pushEvt({ tH: res.startH, vessel: v.name, layer: 'VWRM', site: `${from} → ${to}`, summary: `Shelter ${res.stats.shelters}× (${res.stats.shelterH} j), reroute ${res.stats.reroutes}×, tunda ${res.stats.delayDepartureH} j` }); }
    const endT = res.endRawH ?? res.endH;
    const borDay = (Number(v.spec.borPctDay) || 0.15) / 100;
    if (v.cargo > v.heel) { const bog = (Number(v.spec.capacityM3) || 0) * borDay * ((endT - res.startH) / 24); const nc = Math.max(v.heel, v.cargo - bog); v.bogLossM3 += v.cargo - nc; v.cargo = nc; }
    v.t = endT;
  };

  // ── Armada mother & feeder ──
  const mkVessel = (spec, id, kind, homeName) => {
    const cap = Number(spec.capacityM3) || 5000;
    return {
      id, kind, name: `${spec.name}${kind === 'mother' && hc.motherCount > 1 ? ` #${id}` : kind === 'feeder' ? ` F${id}` : ''}`, spec, cap,
      loadM3: cap * p.filling_pct, heel: cap * p.unpumpable_pct, cargo: 0, home: homeName, t: 0,
      budget: { sailingH: 0, portH: 0, tomWaitH: 0, vwrmWeatherH: 0, vwrmStopH: 0, vwrmSlowH: 0, maintenanceH: 0, idleH: 0, berthQueueH: 0 },
      segments: [], trips: 0, plannedTrips: 0, disruptedTrips: 0, _tripBad: false, bogLossM3: 0, assignedSat: null,
    };
  };
  const motherProfTerminal = resolveProfile(cfg.vessel, { rc: 'RC1', unknownPolicy: tomOpt.unknownPolicy });
  const motherProfHub = hub.profile;
  const feederProfHub = resolveProfile(hc.feederVessel, { rc: hub.name ? (hc.hubStop.rc || 'RC1') : 'RC1', unknownPolicy: tomOpt.unknownPolicy });
  const mothers = Array.from({ length: hc.motherCount }, (_, i) => mkVessel(cfg.vessel, i + 1, 'mother', terminal.name));
  // Feeder milk-loop: tiap feeder dapat RUTE (subset satelit). feederCount=1 → 1 feeder melingkari semua satelit (L1 HS_1F).
  const feederRoutes = assignFeederRoutes(sats, hc.feederCount);
  const feeders = feederRoutes.map((route, i) => { const v = mkVessel(hc.feederVessel, i + 1, 'feeder', hub.name); v.route = route; v.assignedSat = route[0] || null; return v; });
  const actualFeederCount = feeders.length;
  const vessels = [...mothers, ...feeders];

  const q = new MinQ();
  const motherCycleNm = (legOf(terminal.name, hub.name).nm) * 2;
  const motherCycleH = motherCycleNm / (Number(cfg.vessel.speedKnot) || 14) + 24 + mothers[0].loadM3 / getCappedVesselPumpRate(cfg.vessel) * 2;
  mothers.forEach((v, i) => { v.t = (i * motherCycleH) / hc.motherCount; v.budget.idleH += v.t; q.push({ t: v.t, v }); });
  feeders.forEach((v, i) => { v.t = i * 6; v.budget.idleH += v.t; q.push({ t: v.t, v }); });

  const allNodes = [hub, ...sats];
  let guard = 0;
  while (q.size && guard++ < 40000) {
    const { v } = q.pop();
    if (v.t >= H) continue;
    v._tripBad = false;
    if (v.kind === 'mother') {
      // terminal → hub → terminal
      const loadVol = Math.max(0, v.loadM3 - v.cargo);
      const before = v.cargo;
      const pcL = portCall(v, terminal.name, terminal.lat, terminal.lon, terminal.siteLevel || 'MS2', motherProfTerminal, 'LOAD', loadVol, terminal.qShoreM3h);
      v.cargo = Math.min(v.cap, v.cargo + transferredWithinHorizon(pcL, H)); loadedTotalM3 += v.cargo - before; v.trips++;
      if (v.t >= H) continue;
      sail(v, terminal.name, hub.name);
      if (v.t >= H) continue;
      advanceNode(hub, v.t);
      const deliverable = Math.max(0, v.cargo - v.heel);
      const pcU = portCall(v, hub.name, hub.lat, hub.lon, hub.siteLevel, motherProfHub, 'UNLOAD', deliverable, cfg.hub?.qShoreM3h);
      hub.calls++;
      const inH = transferredWithinHorizon(pcU, H);
      const got = deliverNode(hub, Math.min(H, Math.max(pcU.arrivalH, (pcU.departAtRawH ?? pcU.departAtH) - 2)), inH);
      hub.motherDeliveredM3 += got; v.cargo -= got;
      if (v.t >= H) continue;
      sail(v, hub.name, terminal.name);
      v.plannedTrips++; if (v._tripBad) v.disruptedTrips++;
      q.push({ t: v.t, v });
    } else {
      // feeder MILK-LOOP: hub → sat_a → sat_b → … → hub (satu feeder melayani subset/semua satelit; L1 HS_1F)
      const route = (v.route && v.route.length) ? v.route : (v.assignedSat ? [v.assignedSat] : (sats.length ? [sats[0]] : []));
      if (!route.length) continue;
      advanceNode(hub, v.t);
      // Kebutuhan tiap satelit pada rute (ruang tangki + buffer 12 jam demand); total dibatasi kapasitas feeder.
      const perSatWant = route.map((sat) => { advanceNode(sat, v.t); return Math.max(0, Math.min(sat.maxM3 - sat.inv + sat.demandM3h * 12, sat.maxM3 - sat.heelM3)); });
      const totalWant = perSatWant.reduce((a, b) => a + b, 0);
      // Batas muat feeder = max(0, inv hub − heel) (audit §3.3)
      const want = Math.max(0, Math.min(v.loadM3 - v.cargo, totalWant));
      const step = hubInventoryStep({ hubInv: hub.inv, heel: hub.heelM3, feederDemands: [want] });
      const give = step.allocations[0].loaded;
      if (give < 1) {
        // hub kosong → tunggu pasokan mother (idle singkat), jangan berangkat kosong
        const wait = 12; v.segments.push({ type: 'IDLE', site: hub.name, lat: hub.lat, lon: hub.lon, startH: +v.t.toFixed(2), endH: +(v.t + wait).toFixed(2), note: 'Menunggu pasokan hub (mother)' });
        v.t += wait; v.budget.idleH += wait; if (v.t >= H) continue; q.push({ t: v.t, v }); continue;
      }
      const pcL = portCall(v, hub.name, hub.lat, hub.lon, hub.siteLevel, feederProfHub, 'LOAD', give, cfg.hub?.qShoreM3h);
      const loadedInH = transferredWithinHorizon(pcL, H);
      hub.inv = Math.max(hub.heelM3, hub.inv - loadedInH); hub.feederLoadedM3 += loadedInH; // kurangi inventori hub
      if (loadedInH > 0) hub.events.push({ tH: +Math.min(v.t, H).toFixed(3), m3: -(+loadedInH.toFixed(1)), kind: 'feeder-out', sats: route.map((s) => s.name) });
      v.cargo = Math.min(v.cap, v.cargo + loadedInH); v.trips++;
      if (v.t >= H) continue;
      // Kunjungi tiap satelit pada rute, bagikan kargo proporsional kebutuhan (hub→sat1→…→satK)
      let prev = hub.name, aborted = false;
      for (let k = 0; k < route.length; k++) {
        const sat = route[k];
        sail(v, prev, sat.name);
        if (v.t >= H) { aborted = true; break; }
        advanceNode(sat, v.t);
        const share = totalWant > 0 ? perSatWant[k] / totalWant : 1 / route.length;
        const deliverable = Math.max(0, v.cargo - v.heel);
        const room = Math.max(0, sat.maxM3 - sat.inv + sat.demandM3h * 12);
        const planned = Math.min(deliverable, room, loadedInH * share + sat.demandM3h * 12);
        const pcU = portCall(v, sat.name, sat.lat, sat.lon, sat.siteLevel, sat.profile, 'UNLOAD', Math.max(0, planned), sat.qShoreM3h);
        sat.calls++;
        const inH = transferredWithinHorizon(pcU, H);
        const got = deliverNode(sat, Math.min(H, Math.max(pcU.arrivalH, (pcU.departAtRawH ?? pcU.departAtH) - 2)), inH);
        v.cargo -= got;
        prev = sat.name;
        if (v.t >= H) { aborted = true; break; }
      }
      if (aborted) continue;
      sail(v, prev, hub.name); // satelit terakhir → hub
      v.plannedTrips++; if (v._tripBad) v.disruptedTrips++;
      q.push({ t: v.t, v });
    }
  }
  allNodes.forEach((n) => advanceNode(n, H));

  // ── KPI (node sebagai titik demand: hub + satelit) ──
  const demandNodes = allNodes.filter((n) => n.demandM3h > 0);
  const siteKpi = demandNodes.map((s) => {
    const dem = s.demandM3h * H;
    return {
      name: s.name, role: s.isHub ? 'hub' : 'spoke', profileId: s.profile.profileId, profileStatus: s.profile.status, compatibility: s.profile.compatibility,
      tankCapM3: Math.round(s.tankCapM3), demandM3Day: +(s.demandM3h * 24).toFixed(1), calls: s.calls,
      deliveredM3: Math.round(s.deliveredM3), demandM3: Math.round(dem), fillRate: dem > 0 ? +(s.consumedM3 / dem).toFixed(4) : 1,
      stockoutH: +s.stockoutH.toFixed(1), stockoutDays: +(s.stockoutH / 24).toFixed(2), maxStockoutRunH: +s.maxStockoutRunH.toFixed(1),
      initialInventoryM3: Math.round(s.initialInventoryM3), endInventoryM3: Math.round(s.inv), borLossM3: Math.round(s.borLossM3),
      demandProfile: s.demandProfile || 'flat', recoveryH: +recoveryHours(s).toFixed(1),
      availability: +(1 - s.stockoutH / H).toFixed(4), daily: s.daily,
      // Parameter & ledger event untuk rekonstruksi rumus Excel (feeder event-level + parity).
      heelM3: Math.round(s.heelM3), maxM3: Math.round(s.maxM3), demandM3h: +s.demandM3h.toFixed(3), borDayFrac: s.borDayFrac, events: s.events,
    };
  });
  const serviceLevel = siteKpi.length ? Math.min(...siteKpi.map((s) => s.availability)) : 1;
  const totDem = siteKpi.reduce((a, s) => a + s.demandM3, 0);
  const totCons = demandNodes.reduce((a, s) => a + s.consumedM3, 0);
  const totUnmet = demandNodes.reduce((a, s) => a + s.unmetM3, 0);
  const energyServiceLevel = totDem > 0 ? 1 - totUnmet / totDem : 1;
  const maxStockoutHours = siteKpi.length ? Math.max(...siteKpi.map((s) => s.maxStockoutRunH)) : 0;
  const plannedTrips = vessels.reduce((a, v) => a + v.plannedTrips, 0);
  const disruptedTrips = vessels.reduce((a, v) => a + v.disruptedTrips, 0);
  const tripReliability = plannedTrips > 0 ? 1 - disruptedTrips / plannedTrips : 1;
  const systemRecoveryH = siteKpi.length ? Math.max(...siteKpi.map((s) => s.recoveryH)) : 0;

  const nV = vessels.length;
  const fleetH = H * nV;
  const budget = vessels.reduce((acc, v) => { for (const k of Object.keys(v.budget)) acc[k] = (acc[k] || 0) + v.budget[k]; return acc; }, {});
  const weatherDowntimeH = (budget.tomWaitH || 0) + (budget.vwrmStopH || 0);
  const vesselAvailability = 1 - (weatherDowntimeH + (budget.maintenanceH || 0)) / fleetH;
  const r1 = (o) => Object.fromEntries(Object.entries(o).map(([k, val]) => [k, typeof val === 'number' ? +val.toFixed(2) : val]));

  // Neraca: pasokan masuk (mother→hub) + inventori awal = konsumsi + BOR + BOG + inventori akhir + sisa onboard
  const totDelivered = demandNodes.reduce((a, s) => a + s.deliveredM3, 0); // ke node demand (hub lokal + satelit)
  const totBorNode = allNodes.reduce((a, s) => a + s.borLossM3, 0);
  const totBogVessel = vessels.reduce((a, v) => a + v.bogLossM3, 0);
  const totInitInv = allNodes.reduce((a, s) => a + s.initialInventoryM3, 0);
  const totEndInv = allNodes.reduce((a, s) => a + s.inv, 0);
  const cargoRemaining = vessels.reduce((a, v) => a + v.cargo, 0);

  const aborted = agg.tom.aborted || 0;
  const compatHold = allNodes.some((s) => s.profile.compatibility === 'UNKNOWN' && tomOpt.unknownPolicy === 'HOLD');
  const passDecision = evaluatePass({ energyServiceLevel, supplyAvailability: serviceLevel, target, compatHold, aborted });

  const loopDesc = feeders.map((v) => (v.route || []).map((s) => s.name).join('→')).filter(Boolean);
  const notes = [`Hub-and-Spoke dimodelkan fisik: hub co-located di ${hub.name} (storage ${Math.round(hc.storageM3).toLocaleString('id-ID')} m³, heel ${(hc.heelFrac * 100).toFixed(0)}%), ${hc.motherCount} mother (${cfg.vessel.name}) terminal⇄hub, ${actualFeederCount} feeder (${hc.feederVessel.name}, ${Math.round(hc.feederVessel.capacityM3).toLocaleString('id-ID')} m³) milk-loop hub→[${loopDesc.join('] , [')}]→hub.`];
  if (!cfg.hub) notes.push('Kontrak hub memakai AUTO-DEFAULT (hub = lokasi storage terbesar; feeder ≈ 35% kapasitas mother). Untuk penelitian, tetapkan cfg.hub (lokasi, storageM3, feederVessel, feederCount) secara eksplisit.');

  return {
    vessel: cfg.vessel.name, capacityM3: Number(cfg.vessel.capacityM3) || 0, sizeClass: sizeClass(Number(cfg.vessel.capacityM3) || 0),
    fleetSize: hc.motherCount, topology: 'hub-spoke', topologyRequested: 'hub-spoke', hubSpokeModeled: true,
    horizon: { days: cfg.horizonDays, hours: H, startDate: cfg.startDate },
    serviceLevelTarget: target, serviceLevel: +serviceLevel.toFixed(4), fillRate: totDem ? +(totCons / totDem).toFixed(4) : 1, pass: passDecision.pass, passReasons: passDecision.reasons,
    kpi: {
      energyServiceLevel: +energyServiceLevel.toFixed(4), supplyAvailability: +serviceLevel.toFixed(4), tripReliability: +tripReliability.toFixed(4),
      plannedTrips, disruptedTrips, unservedEnergyM3: Math.round(totUnmet), demandEnergyM3: Math.round(totDem),
      maxStockoutHours: +maxStockoutHours.toFixed(1), recoveryHours: +systemRecoveryH.toFixed(1), aborted,
      borStorageM3: Math.round(totBorNode), bogVesselM3: Math.round(totBogVessel),
    },
    hub: {
      name: hub.name, storageM3: Math.round(hc.storageM3), heelM3: Math.round(hub.heelM3), initialInventoryM3: Math.round(hub.initialInventoryM3), endInventoryM3: Math.round(hub.inv),
      motherDeliveredM3: Math.round(hub.motherDeliveredM3), feederLoadedM3: Math.round(hub.feederLoadedM3), localConsumedM3: Math.round(hub.consumedM3),
      minInventoryM3: Math.round(Math.min(...hub.daily.map((d) => d.minM3), hub.inv)), stockoutH: +hub.stockoutH.toFixed(1),
      motherCount: hc.motherCount, feederCount: actualFeederCount, feederVessel: hc.feederVessel.name, feederCapacityM3: Math.round(hc.feederVessel.capacityM3), satellites: sats.map((s) => s.name),
      feederLoops: feeders.map((v) => ({ feeder: v.name, route: (v.route || []).map((s) => s.name) })),
      heelM3Floor: Math.round(hub.heelM3), maxM3: Math.round(hub.maxM3), daily: hub.daily,
      // Ledger event hub (mother-in + / feeder-out −) & parameter untuk rekonstruksi rumus Excel.
      demandM3h: +hub.demandM3h.toFixed(3), borDayFrac: hub.borDayFrac, events: hub.events,
    },
    energyBalanceM3: {
      loaded: Math.round(loadedTotalM3), delivered: Math.round(totDelivered), deliveredToDemand: Math.round(totDelivered), consumed: Math.round(totCons),
      borStorage: Math.round(totBorNode), bogVessel: Math.round(totBogVessel), initialInventory: Math.round(totInitInv), endInventory: Math.round(totEndInv), cargoOnboardEnd: Math.round(cargoRemaining),
      hubMotherIn: Math.round(hub.motherDeliveredM3), hubFeederOut: Math.round(hub.feederLoadedM3),
      // Konservasi massa sistem: pasokan eksternal (mother di terminal) + inventori awal = konsumsi + BOR + BOG + inventori akhir + sisa onboard. ≈0 = konservatif.
      systemResidual: Math.round((loadedTotalM3 + totInitInv) - (totCons + totBorNode + totBogVessel + totEndInv + cargoRemaining)),
    },
    vwrmValidation: {
      serviceSpeedKnot: +(Number(cfg.vessel.speedKnot) || 14).toFixed(2),
      realizedSpeedKnot: budget.sailingH > 0 ? +(agg.vwrm.sailedNm / budget.sailingH).toFixed(2) : null,
      speedLossPct: (budget.sailingH > 0 && (Number(cfg.vessel.speedKnot) || 0) > 0) ? +((1 - (agg.vwrm.sailedNm / budget.sailingH) / Number(cfg.vessel.speedKnot)) * 100).toFixed(2) : null,
      totalSailedNm: Math.round(agg.vwrm.sailedNm), totalNominalNm: Math.round(agg.vwrm.nominalNm), detourNm: Math.round(agg.vwrm.sailedNm - agg.vwrm.nominalNm),
      maxHs: +(agg.vwrm.maxHs || 0).toFixed(2), maxWindKt: +(agg.vwrm.maxWindKt || 0).toFixed(1), note: 'mother+feeder gabungan; kecepatan dinas = kapal mother',
    },
    resilience: { maxStockoutHours: +maxStockoutHours.toFixed(1), recoveryHours: +systemRecoveryH.toFixed(1) },
    vesselAvailability: +vesselAvailability.toFixed(4), trips: vessels.reduce((a, v) => a + v.trips, 0), plannedTrips, disruptedTrips, nominalCycleH: +motherCycleH.toFixed(1),
    timeBudgetH: r1(budget), weatherDowntimeH: +weatherDowntimeH.toFixed(1), weatherSlowH: +(budget.vwrmSlowH || 0).toFixed(1), fleetHours: fleetH,
    tom: r1({ ...agg.tom, ocimf: undefined }), vwrm: { ...r1(agg.vwrm), zoneH: r1(agg.vwrm.zoneH), policy: agg.vwrm.policy }, abortsByReason,
    sites: siteKpi, keyEvents, notes,
    playback: { routes: {}, vessels: vessels.map((v) => ({ id: `${v.kind}-${v.id}`, name: v.name, kind: v.kind, segments: v.segments })), locations: [{ name: terminal.name, lat: terminal.lat, lon: terminal.lon, type: 'terminal' }, { name: hub.name, lat: hub.lat, lon: hub.lon, type: 'hub' }, ...sats.map((s) => ({ name: s.name, lat: s.lat, lon: s.lon, type: 'plant' }))], daily: siteKpi.map((s) => ({ name: s.name, tankCapM3: s.tankCapM3, series: s.daily })) },
  };
}

module.exports = { simulateHubSpoke, resolveHubContract };
