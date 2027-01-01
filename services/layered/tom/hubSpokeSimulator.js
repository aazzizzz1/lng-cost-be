'use strict';
/**
 * L2-01: Simulator Hub-and-Spoke (mother → hub → feeder) — model jaringan FISIK, bukan milk-run.
 *
 * Node:  terminal (sumber tak terbatas) → HUB (storage finit, co-located di satu lokasi penerima) → SATELIT (spoke).
 *  - Mother vessel  : terminal ⇄ hub, mengisi storage hub.
 *  - Hub storage    : melayani demand lokal hub + memasok feeder (batas muat feeder = max(0, inv − heel), audit §3.3).
 *  - Feeder vessel  : hub → sat_a → sat_b → … → hub; tiap feeder punya kapal dan daftar satelit sendiri.
 *
 * Aturan operasi disamakan dengan horizonSimulator (milk-run) supaya hanya struktur jaringan yang berbeda:
 *  - kapal berangkat bila tujuan sudah punya ruang ≥ 80% muatan, atau lebih awal bila stok akan habis sebelum kargo berikutnya tiba;
 *  - volume bongkar dibatasi ruang tangki; dry-dock tahunan pada jadwal yang sama; aturan TOM/VWRM/reroute dari fleetOps.
 * Seluruh kejadian diproses berurutan menurut waktu: feeder hanya bisa memuat LNG yang sudah tiba di hub.
 *
 * Kontrak data hub (cfg.hub, semua opsional → auto-default):
 *   { location, storageM3, heelFrac, initialFrac, motherCount, feeders: [{ vessel, spokes: [nama] }], feederVessel, feederCount, source }
 *   Layer 2 mengisinya dari desain hub-spoke Layer 1 (hub, kapal feeder, pembagian satelit, storage).
 *
 * Output: bentuk SAMA dengan simulateHorizon (agar layerComparison/snapshot/playback jalan), hubSpokeModeled=true.
 */
const { createFleetOps, fleetWeatherRates, deliveryLeadH, needsDispatch } = require('./fleetOps');
const { borPctDayOf } = require('./boilOff');
const { buildCargoSeries } = require('./cargoLedger');
const { buildIdleReport } = require('./idleLedger');
const { resolveProfile, sizeClass } = require('./tomProfile');
const { getCappedVesselPumpRate } = require('../../portOperationService');

const isObj = (x) => x && typeof x === 'object';

/** Resolusi kontrak hub dari cfg (+ auto-default aman bila tidak lengkap). */
function resolveHubContract(cfg) {
  const stops = cfg.stops || [];
  const hubCfg = isObj(cfg.hub) ? cfg.hub : {};
  // Hub co-located: lokasi yang ditunjuk (desain Layer 1 / pengguna), selain itu lokasi dengan storage terbesar.
  const hubStop = (hubCfg.location && stops.find((s) => s.name === hubCfg.location))
    || [...stops].sort((a, b) => (Number(b.tankCapM3) || 0) - (Number(a.tankCapM3) || 0))[0];
  if (!hubStop) return null;
  const satellites = stops.filter((s) => s.name !== hubStop.name);
  const fillPct = Number(cfg.params?.filling_pct) > 0 ? Number(cfg.params.filling_pct) : 0.98;
  const heelFrac = Number(hubCfg.heelFrac) >= 0 ? Number(hubCfg.heelFrac) : (Number(cfg.params?.unpumpable_pct) || 0.05);
  const storageM3 = Number(hubCfg.storageM3) > 0 ? Number(hubCfg.storageM3) : (Number(hubStop.tankCapM3) || 0);
  // Isi awal hub mengikuti isi awal lokasinya (pilihan startup / steady-state Layer 1), kecuali kontrak hub menetapkannya.
  const stopFrac = Number(hubStop.tankCapM3) > 0 ? Number(hubStop.initialM3) / Number(hubStop.tankCapM3) : NaN;
  const initialFrac = hubCfg.initialFrac != null ? Number(hubCfg.initialFrac) : Number.isFinite(stopFrac) ? stopFrac : fillPct;
  const mother = cfg.vessel;
  const asFeeder = (v) => ({ speedKnot: mother.speedKnot, ...v });
  const motherCount = Number(hubCfg.motherCount) > 0 ? Math.floor(hubCfg.motherCount) : Math.max(1, Number(cfg.fleetSize) || 1);

  // Feeder dari desain (kapal & pembagian satelit per feeder); satelit yang belum terbagi masuk ke rute terpendek.
  let feeders = (Array.isArray(hubCfg.feeders) ? hubCfg.feeders : []).filter((f) => isObj(f?.vessel) && Array.isArray(f.spokes))
    .map((f) => ({ vessel: asFeeder(f.vessel), route: f.spokes.map((n) => satellites.find((s) => s.name === n)).filter(Boolean) }))
    .filter((f) => f.route.length);
  const designed = feeders.length > 0;
  if (designed) {
    for (const s of satellites) if (!feeders.some((f) => f.route.includes(s))) feeders.slice().sort((a, b) => a.route.length - b.route.length)[0].route.push(s);
  } else {
    // Tanpa desain: kapal feeder yang ditunjuk, atau ≈35% kapasitas mother; satelit dibagi rata.
    const feederVessel = isObj(hubCfg.feederVessel) ? asFeeder(hubCfg.feederVessel)
      : { ...mother, name: `${mother.name} (feeder)`, capacityM3: Math.max(2000, Math.round((Number(mother.capacityM3) || 6000) * 0.35)), transferRateM3H: mother.transferRateM3H ? Math.round(mother.transferRateM3H * 0.6) : undefined };
    const count = Number(hubCfg.feederCount) > 0 ? Math.floor(hubCfg.feederCount) : Math.max(1, satellites.length);
    feeders = assignFeederRoutes(satellites, count).map((route) => ({ vessel: feederVessel, route }));
  }
  return { hubStop, satellites, storageM3, heelFrac, fillPct, initialFrac, feeders, designed, feederVessel: feeders[0]?.vessel, feederCount: feeders.length, motherCount };
}

/**
 * Bagi satelit menjadi rute milk-loop per feeder (round-robin seimbang, mempertahankan urutan satelit).
 * feederCount=1 → 1 rute berisi SEMUA satelit (milk-loop penuh, = L1 HS_1F).
 * feederCount>=jumlah satelit → tiap rute 1 satelit (shuttle dedicated).
 */
function assignFeederRoutes(sats, feederCount) {
  const n = sats.length;
  if (!n) return [[]];
  const F = Math.max(1, Math.min(Math.floor(feederCount) || 1, n));
  const routes = Array.from({ length: F }, () => []);
  sats.forEach((s, i) => routes[i % F].push(s)); // round-robin → setiap rute tetap dalam urutan array satelit
  return routes;
}

/** Antrean kejadian menurut waktu; waktu sama → urutan masuk (pengiriman diproses sebelum kapal berangkat). */
class EventQ {
  constructor() { this.a = []; this.n = 0; }
  push(t, run) {
    const e = { t, k: this.n++, run };
    let i = this.a.length;
    while (i > 0 && (this.a[i - 1].t > t || (this.a[i - 1].t === t && this.a[i - 1].k > e.k))) i--;
    this.a.splice(i, 0, e);
  }
  pop() { return this.a.shift(); }
  get size() { return this.a.length; }
}

const WAIT_STEP_H = 6;
const ROOM_FRACTION = 0.8;   // sama dengan horizonSimulator: berangkat bila ruang ≥ 80% muatan
const LEAD_FRACTION = 0.4;   // ruang diproyeksikan ke saat tiba ≈ 40% siklus
const PORT_STAY_H = 12;      // perkiraan konsumsi selama bongkar

async function simulateHubSpoke(cfg) {
  const { createInventory, dryDockStartH, isReliefMode, roundOc, transferredWithinHorizon, evaluatePass, siteServiceLevel, minOf, r4, unservedOf, recoveryHours, DEMAND_SHAPES } = require('./horizonSimulator');
  const H = cfg.horizonDays * 24;
  const p = { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 10, ...(cfg.params || {}) };
  const target = Number.isFinite(cfg.serviceLevelTarget) ? cfg.serviceLevelTarget : 0.97; // L2-04: default 0.97 (bukan 0.90)
  const tomOpt = cfg.tomOptions || {};
  const storageBorFrac = Math.max(0, Number(p.storage_bor_pct_day ?? 0.04)) / 100;
  const fillMax = Number(p.filling_pct) > 0 && Number(p.filling_pct) <= 1 ? Number(p.filling_pct) : 0.98;

  const hc = resolveHubContract(cfg);
  if (!hc) throw new Error('Hub-spoke memerlukan minimal satu lokasi penerima sebagai hub');
  const terminal = { ...cfg.terminal };
  const profileOf = (vessel, s) => resolveProfile(vessel, { rc: s?.rc || 'RC1', rcVariant: s?.rcVariant, pair: s?.pair, unknownPolicy: tomOpt.unknownPolicy });
  const feederOf = new Map(hc.feeders.flatMap((f) => f.route.map((s) => [s.name, f.vessel])));

  // ── Node inventori (hub + satelit) ──
  const makeNode = (s, isHub) => {
    const tankCapM3 = isHub ? hc.storageM3 : Number(s.tankCapM3) || 0;
    const heelM3 = tankCapM3 * (isHub ? hc.heelFrac : (Number(p.unpumpable_pct) || 0.05));
    const maxM3 = tankCapM3 * fillMax;
    const inv0 = Math.min(isHub ? tankCapM3 * hc.initialFrac : Number(s.initialM3), maxM3);
    return {
      ...s, isHub, tankCapM3, heelM3, maxM3, profile: profileOf(isHub ? cfg.vessel : feederOf.get(s.name), s),
      qShoreM3h: isHub ? (cfg.hub?.qShoreM3h ?? s.qShoreM3h) : s.qShoreM3h,
      demandM3h: (Number(s.demandM3Day) || 0) / 24, demandProfile: DEMAND_SHAPES[s.demandProfile] ? s.demandProfile : null, demandStepsM3: s.demandStepsM3 || null,
      borDayFrac: storageBorFrac, ocimf: null, inv: inv0, initialInventoryM3: inv0, commissioned: inv0 > heelM3, preCommissioningH: 0, borLossM3: 0, feederLoadedM3: 0,
      lastT: 0, stockoutH: 0, unmetM3: 0, consumedM3: 0, deliveredM3: 0, daily: [], dayAcc: { min: Infinity, so: 0 }, calls: 0, maxStockoutRunH: 0, curRunH: 0,
      // events: ledger inventori per node untuk rekonstruksi rumus Excel (feeder event-level). m3 > 0 = masuk, < 0 = keluar.
      events: [],
    };
  };
  const hub = makeNode(hc.hubStop, true);
  const sats = hc.satellites.map((s) => makeNode(s, false));
  const satByName = new Map(sats.map((s) => [s.name, s]));
  const allNodes = [hub, ...sats];
  const { advance, deliver } = createInventory(H);
  const ops = createFleetOps({ cfg, terminal, nodes: allNodes });
  const { tankEmpty, agg, keyEvents, pushEvt, abortsByReason, tomCalls, vwrmLegs, playbackRoutes, legOf, portCall, sail, idle, afterTransfer } = ops;
  let loadedTotalM3 = 0; // mother termuat di terminal (= pasokan masuk jaringan)

  // ── Armada mother & feeder ──
  const mkVessel = (spec, id, kind, home) => {
    const cap = Number(spec.capacityM3) || 5000;
    return {
      id, kind, name: `${spec.name}${kind === 'mother' && hc.motherCount > 1 ? ` #${id}` : kind === 'feeder' ? ` F${id}` : ''}`, spec, cap,
      borDay: borPctDayOf(spec, p.bog_pct) / 100, qShip: getCappedVesselPumpRate(spec), loadM3: cap * p.filling_pct, heelOnboard: cap * p.unpumpable_pct, cargo: 0, at: home, t: 0,
      budget: { sailingH: 0, portH: 0, tomWaitH: 0, vwrmWeatherH: 0, vwrmStopH: 0, vwrmSlowH: 0, maintenanceH: 0, idleH: 0, berthQueueH: 0 },
      maintenanceDone: p.maintenance_days <= 0, segments: [], trips: 0, plannedTrips: 0, disruptedTrips: 0, _tripBad: false, bogLossM3: 0,
    };
  };
  const cycleHFor = (v, names) => {
    let nm = 0; for (let i = 1; i < names.length; i++) nm += legOf(names[i - 1], names[i]).nm;
    return nm / (Number(v.spec.speedKnot) || 14) + (names.length - 1) * PORT_STAY_H + (v.loadM3 / v.qShip) * 2;
  };
  const motherProfTerminal = profileOf(cfg.vessel, null);
  const mothers = Array.from({ length: hc.motherCount }, (_, i) => mkVessel(cfg.vessel, i + 1, 'mother', terminal.name));
  const feeders = hc.feeders.map((f, i) => Object.assign(mkVessel(f.vessel, i + 1, 'feeder', hub.name), { route: f.route.map((s) => satByName.get(s.name)), hubProfile: profileOf(f.vessel, hc.hubStop) }));
  const vessels = [...mothers, ...feeders];
  for (const v of vessels) {
    const names = v.kind === 'mother' ? [terminal.name, hub.name] : [hub.name, ...v.route.map((s) => s.name)];
    v.cycleH = cycleHFor(v, [...names, names[0]]); v.lead = deliveryLeadH(v, names, legOf);
  }
  const motherCycleH = mothers[0].cycleH;

  // Demand yang dipikul hub = demand lokal + seluruh satelit (feeder mengambilnya dari storage hub).
  const networkDemandM3h = allNodes.reduce((a, n) => a + n.demandM3h, 0);
  const roomAt = (node, demandM3h, leadH) => Math.min(node.maxM3 - node.heelM3, Math.max(0, node.maxM3 - (node.inv - demandM3h * leadH)));

  const reliefMode = isReliefMode(p);
  const dryDockH = dryDockStartH(cfg, H);
  const q = new EventQ();
  const at = (v, step) => q.push(v.t, () => step(v));

  /** Dry-dock tahunan, aturan sama dengan horizonSimulator. true = kapal masuk dok, langkah diulang setelah selesai. */
  const dryDock = (v, node, step) => {
    if (v.maintenanceDone || !(p.maintenance_days > 0)) return false;
    if (reliefMode) { v.maintenanceDone = true; return false; }
    if (v.t < dryDockH + vessels.indexOf(v) * 24) return false;
    endWait(v, node, v.kind === 'mother' ? 'HUB_FULL' : v.waitingHub ? 'HUB_EMPTY' : 'TANK_FULL'); // tunggu berakhir saat masuk dok (dulu jam dok terhitung idle juga)
    const mH = p.maintenance_days * 24;
    v.segments.push({ type: 'MAINTENANCE', site: node.name, lat: node.lat, lon: node.lon, startH: v.t, endH: v.t + mH });
    pushEvt({ tH: v.t, vessel: v.name, layer: 'FLEET', site: node.name, summary: `Perawatan dry-dock ${p.maintenance_days} hari (deficit, window M11W2)` });
    v.t += mH; v.budget.maintenanceH += mH; v.maintenanceDone = true;
    at(v, step); return true;
  };
  const waitCode = (v) => (v.kind === 'mother' ? 'HUB_FULL' : v.waitingHub ? 'HUB_EMPTY' : 'TANK_FULL');
  const filled = (node) => `${node.name} terisi ${((100 * node.inv) / node.tankCapM3).toFixed(0)}%`;
  const waitText = (v, code) => (code === 'HUB_FULL' ? `ruang belum cukup untuk muatan mother: ${filled(hub)}` : code === 'HUB_EMPTY' ? `stok hub yang bisa diambil ${Math.max(0, hub.inv - hub.heelM3).toFixed(0)} m³` : `ruang belum cukup untuk muatan feeder: ${v.route.map(filled).join(', ')}`);
  const wait = (v, step) => { if (v.waitFrom == null) { v.waitFrom = v.t; v.waitText = {}; } const code = waitCode(v); v.waitText[code] ||= waitText(v, code); v.t += WAIT_STEP_H; at(v, step); };
  const endWait = (v, node, code) => {
    if (v.waitFrom == null) return;
    const note = { HUB_FULL: 'Menunggu ruang storage hub', HUB_EMPTY: 'Menunggu pasokan hub (mother)', TANK_FULL: 'Menunggu ruang tangki satelit' }[code];
    const until = Math.min(v.t, H);
    v.segments.push({ type: 'IDLE', site: node.name, lat: node.lat, lon: node.lon, startH: v.waitFrom, endH: until, note });
    idle(v, code, v.waitFrom, until, node.name, v.waitText[code]);
    v.budget.idleH += until - v.waitFrom; v.waitFrom = null;
  };
  /** Bongkar di node: volume masuk tangki sesaat sebelum kapal lepas (sebagai kejadian tersendiri), lalu lanjut ke `next`. */
  const unload = (v, node, volume, prof, kind, next) => {
    const pc = portCall(v, node, 'UNLOAD', Math.max(0, volume), node.qShoreM3h, prof);
    node.calls++;
    const inH = transferredWithinHorizon(pc, H);
    q.push(Math.min(H, Math.max(pc.arrivalH, (pc.departAtRawH ?? pc.departAtH) - 2)), (tH) => {
      const got = deliver(node, tH, inH);
      v.cargo -= got; // kelebihan (tangki penuh) tetap di kapal
      afterTransfer(v, pc, 'UNLOAD', got, node.name);
      if (got > 0) node.events.push({ tH: +tH.toFixed(3), m3: +got.toFixed(1), kind });
    });
    at(v, next);
  };
  const tripDone = (v) => { v.plannedTrips++; if (v._tripBad) v.disruptedTrips++; };

  // Mother: terminal → hub → terminal
  const motherStart = async (v) => {
    if (dryDock(v, terminal, motherStart)) return;
    advance(hub, v.t);
    const need = ROOM_FRACTION * Math.min(v.loadM3 - v.heelOnboard, hub.maxM3 - hub.heelM3);
    const hubLoad = { ...hub, demandM3h: networkDemandM3h };
    if (roomAt(hub, networkDemandM3h, v.cycleH * LEAD_FRACTION) < need && !needsDispatch([hubLoad], v.lead, v.cycleH)) { v.nextHubH = v.t + WAIT_STEP_H + v.cycleH / 2; wait(v, motherStart); return; }
    endWait(v, terminal, 'HUB_FULL');
    v._tripBad = false;
    const pc = portCall(v, terminal, 'LOAD', Math.max(0, v.loadM3 - v.cargo), terminal.qShoreM3h, motherProfTerminal);
    const before = v.cargo; // sesudah BOG selama menunggu sandar
    v.cargo = Math.min(v.cap, v.cargo + transferredWithinHorizon(pc, H)); loadedTotalM3 += v.cargo - before; v.trips++;
    afterTransfer(v, pc, 'LOAD', v.cargo - before, terminal.name);
    if (v.t >= H) return;
    await sail(v, hub.name);
    v.nextHubH = v.t;
    at(v, motherAtHub);
  };
  const motherAtHub = (v) => {
    advance(hub, v.t);
    v.nextHubH = v.t + v.cycleH;
    const room = Math.max(0, hub.maxM3 - hub.inv + hub.demandM3h * PORT_STAY_H);
    unload(v, hub, Math.min(Math.max(0, v.cargo - v.heelOnboard), room), hub.profile, 'mother-in', motherReturn);
  };
  const motherReturn = async (v) => { await sail(v, terminal.name); tripDone(v); at(v, motherStart); };

  // Feeder: hub → satelit berurutan → hub
  const feederStart = async (v) => {
    if (!v.route.length || dryDock(v, hub, feederStart)) return;
    allNodes.forEach((n) => { if (n === hub || v.route.includes(n)) advance(n, v.t); });
    const leadH = v.cycleH * LEAD_FRACTION;
    const cargoCap = v.loadM3 - v.heelOnboard;
    const room = v.route.reduce((a, s) => a + roomAt(s, s.demandM3h, leadH), 0);
    const fullLoad = Math.min(cargoCap, v.route.reduce((a, s) => a + s.maxM3 - s.heelM3, 0));
    const urgent = needsDispatch(v.route, v.lead, v.cycleH);
    if (room < ROOM_FRACTION * fullLoad && !urgent) { wait(v, feederStart); return; }
    // Muat sebanyak yang bisa dibongkar saat tiba (ruang diproyeksikan sampai kapal selesai bongkar), seperti milk-run yang berangkat penuh.
    const dropable = v.route.reduce((a, s) => a + roomAt(s, s.demandM3h, v.cycleH * 0.6) + s.demandM3h * PORT_STAY_H, 0);
    // Sisa di kapal setelah BOG selama menunggu (dibukukan di endWait); heel yang menguap ikut diisi kembali.
    const onboard = v.waitFrom == null ? v.cargo : Math.max(0, v.cargo - (v.cap * v.borDay * (v.t - v.waitFrom)) / 24);
    const want = Math.max(0, Math.min(v.loadM3 - onboard, dropable + v.heelOnboard - onboard));
    // Hub menyisakan demand lokalnya sampai mother berikutnya tiba, supaya feeder tidak mengosongkan hub.
    const nextIn = Math.max(0, Math.min(...mothers.map((m) => m.nextHubH ?? motherCycleH / 2)) - v.t);
    const avail = Math.max(0, hub.inv - hub.heelM3), reserve = Math.min(avail * 0.5, hub.demandM3h * nextIn);
    const give = Math.min(want, avail - reserve);
    if (give < 1 || give < (urgent ? 0.25 : ROOM_FRACTION) * want) { v.waitingHub = true; wait(v, feederStart); return; }
    endWait(v, hub, v.waitingHub ? 'HUB_EMPTY' : 'TANK_FULL'); v.waitingHub = false;
    v._tripBad = false;
    const pc = portCall(v, hub, 'LOAD', give, hub.qShoreM3h, v.hubProfile);
    const loaded = transferredWithinHorizon(pc, H);
    // Muatan dikunci dari inventori hub saat feeder dilayani, agar feeder lain tidak memuat volume yang sama.
    hub.inv = Math.max(hub.heelM3, hub.inv - loaded); hub.feederLoadedM3 += loaded;
    if (loaded > 0) hub.events.push({ tH: +hub.lastT.toFixed(3), m3: -(+loaded.toFixed(1)), kind: 'feeder-out', sats: v.route.map((s) => s.name) });
    const before = v.cargo;
    v.cargo = Math.min(v.cap, v.cargo + loaded); v.trips++; v.k = 0;
    afterTransfer(v, pc, 'LOAD', v.cargo - before, hub.name);
    at(v, feederSail);
  };
  const feederSail = async (v) => {
    if (v.k >= v.route.length) { await sail(v, hub.name); tripDone(v); at(v, feederStart); return; }
    await sail(v, v.route[v.k].name);
    at(v, feederAtSat);
  };
  const feederAtSat = (v) => {
    const rest = v.route.slice(v.k), s = rest[0];
    rest.forEach((x) => advance(x, v.t));
    const roomOf = (x) => Math.max(0, x.maxM3 - x.inv + x.demandM3h * PORT_STAY_H);
    const deliverable = Math.max(0, v.cargo - v.heelOnboard);
    const totalRoom = rest.reduce((a, x) => a + roomOf(x), 0);
    // Kargo dibagi menurut ruang tangki satelit yang belum dikunjungi.
    const share = rest.length === 1 || totalRoom <= 0 ? deliverable : deliverable * (roomOf(s) / totalRoom);
    v.k++;
    unload(v, s, Math.min(share, roomOf(s)), s.profile, 'feeder-in', feederSail);
  };

  mothers.forEach((v, i) => { v.t = (i * motherCycleH) / hc.motherCount; v.budget.idleH += v.t; idle(v, 'STAGGER', 0, v.t, terminal.name); at(v, motherStart); });
  feeders.forEach((v, i) => { v.t = i * 6; v.budget.idleH += v.t; idle(v, 'STAGGER', 0, v.t, hub.name); at(v, feederStart); });
  let guard = 0;
  while (q.size && guard++ < 200000) {
    const e = q.pop();
    if (e.t > H) continue;
    await e.run(e.t);
  }
  vessels.forEach((v) => (v.kind === 'mother' ? endWait(v, terminal, 'HUB_FULL') : endWait(v, hub, v.waitingHub ? 'HUB_EMPTY' : 'TANK_FULL')));
  allNodes.forEach((n) => advance(n, H));

  // ── KPI (node sebagai titik demand: hub + satelit) ──
  const demandNodes = allNodes.filter((n) => n.demandM3h > 0);
  const siteKpi = demandNodes.map((s) => {
    const dem = s.demandM3h * H;
    return {
      name: s.name, role: s.isHub ? 'hub' : 'spoke', profileId: s.profile.profileId, profileStatus: s.profile.status, compatibility: s.profile.compatibility, lngcClass: s.profile.lngcClass,
      rc: s.profile.rc, interface: s.profile.interface, profileFlags: s.profile.flags, domainCheck: s.profile.domainCheck, ocimf: s.ocimf ? roundOc(s.ocimf) : null, siteLevel: s.siteLevel,
      servedBy: s.isHub ? cfg.vessel.name : feederOf.get(s.name)?.name,
      tankCapM3: Math.round(s.tankCapM3), demandM3Day: +(s.demandM3h * 24).toFixed(1), calls: s.calls,
      deliveredM3: Math.round(s.deliveredM3), demandM3: Math.round(dem), fillRate: dem > 0 ? +(s.consumedM3 / dem).toFixed(4) : null, ...unservedOf(s),
      preCommissioningH: +s.preCommissioningH.toFixed(1), stockoutH: +s.stockoutH.toFixed(1), stockoutDays: +(s.stockoutH / 24).toFixed(2), maxStockoutRunH: +s.maxStockoutRunH.toFixed(1),
      initialInventoryM3: Math.round(s.initialInventoryM3), endInventoryM3: Math.round(s.inv), borLossM3: Math.round(s.borLossM3),
      demandProfile: s.demandProfile || 'flat', recoveryH: +recoveryHours(s).toFixed(1),
      serviceLevel: r4(siteServiceLevel(s)), availability: +(1 - s.stockoutH / H).toFixed(4), daily: s.daily,
      // Parameter & ledger event untuk rekonstruksi rumus Excel (feeder event-level + parity).
      heelM3: Math.round(s.heelM3), maxM3: Math.round(s.maxM3), demandM3h: +s.demandM3h.toFixed(3), borDayFrac: s.borDayFrac, events: s.events,
    };
  });
  const serviceLevel = minOf(demandNodes.map(siteServiceLevel));
  const supplyAvailability = Math.min(1, ...siteKpi.map((s) => s.availability));
  const totDem = siteKpi.reduce((a, s) => a + s.demandM3, 0);
  const totCons = demandNodes.reduce((a, s) => a + s.consumedM3, 0);
  const totUnmet = demandNodes.reduce((a, s) => a + s.unmetM3, 0);
  const energyServiceLevel = totDem > 0 ? 1 - totUnmet / totDem : null;
  const maxStockoutHours = siteKpi.length ? Math.max(...siteKpi.map((s) => s.maxStockoutRunH)) : 0;
  const plannedTrips = vessels.reduce((a, v) => a + v.plannedTrips, 0);
  const disruptedTrips = vessels.reduce((a, v) => a + v.disruptedTrips, 0);
  const tripReliability = plannedTrips > 0 ? 1 - disruptedTrips / plannedTrips : null;
  const systemRecoveryH = siteKpi.length ? Math.max(...siteKpi.map((s) => s.recoveryH)) : 0;

  const fleetH = H * vessels.length;
  const idleReport = buildIdleReport(vessels, H);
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
  const passDecision = evaluatePass({ serviceLevel, target, compatHold, aborted, tankEmpty: tankEmpty.length });

  const m3 = (x) => Math.round(Number(x) || 0).toLocaleString('id-ID');
  const actualCyclesH = vessels.map((v) => ({ unit: v.name, cycleH: +(v.plannedTrips > 0 ? (v.budget.sailingH + v.budget.portH) / v.plannedTrips : v.cycleH).toFixed(2), trips: v.plannedTrips }));
  const notes = [`Hub-and-Spoke dimodelkan fisik: hub di ${hub.name} (storage ${m3(hc.storageM3)} m³, heel ${(hc.heelFrac * 100).toFixed(0)}%), ${hc.motherCount} mother (${cfg.vessel.name}) terminal⇄hub, ${feeders.length} feeder: ${feeders.map((v) => `${v.spec.name} ${m3(v.cap)} m³ hub→${v.route.map((s) => s.name).join('→')}→hub`).join('; ')}.`];
  notes.push(cfg.hub?.source ? `Desain hub: ${cfg.hub.source}.` : hc.designed ? 'Desain hub ditetapkan pada kontrak hub.' : 'Kontrak hub memakai AUTO-DEFAULT (hub = lokasi storage terbesar; feeder ≈ 35% kapasitas mother) karena desain hub-spoke Layer 1 tidak tersedia untuk kapal ini.');

  return {
    vessel: cfg.vessel.name, capacityM3: Number(cfg.vessel.capacityM3) || 0, sizeClass: sizeClass(Number(cfg.vessel.capacityM3) || 0),
    fleetSize: vessels.length, topology: 'hub-spoke', topologyRequested: 'hub-spoke', hubSpokeModeled: true,
    fleetComposition: [{ vessel: cfg.vessel.name, role: 'mother', capacityM3: Number(cfg.vessel.capacityM3) || 0, sizeClass: sizeClass(Number(cfg.vessel.capacityM3) || 0), count: hc.motherCount }, ...feeders.map((v) => ({ vessel: v.spec.name, role: 'feeder', capacityM3: v.cap, sizeClass: sizeClass(v.cap), count: 1, spokes: v.route.map((s) => s.name) }))],
    horizon: { days: cfg.horizonDays, hours: H, startDate: cfg.startDate },
    serviceLevelTarget: target, serviceLevel: r4(serviceLevel), fillRate: totDem ? +(totCons / totDem).toFixed(4) : null, pass: passDecision.pass, passReasons: passDecision.reasons,
    kpi: {
      energyServiceLevel: r4(energyServiceLevel), supplyAvailability: +supplyAvailability.toFixed(4), tripReliability: r4(tripReliability),
      plannedTrips, disruptedTrips, unservedEnergyM3: Math.round(totUnmet), demandEnergyM3: Math.round(totDem),
      maxStockoutHours: +maxStockoutHours.toFixed(1), recoveryHours: +systemRecoveryH.toFixed(1), aborted,
      borStorageM3: Math.round(totBorNode), bogVesselM3: Math.round(totBogVessel),
    },
    hub: {
      name: hub.name, storageM3: Math.round(hc.storageM3), heelM3: Math.round(hub.heelM3), initialInventoryM3: Math.round(hub.initialInventoryM3), endInventoryM3: Math.round(hub.inv),
      motherDeliveredM3: Math.round(hub.deliveredM3), feederLoadedM3: Math.round(hub.feederLoadedM3), localConsumedM3: Math.round(hub.consumedM3),
      minInventoryM3: Math.round(Math.min(...hub.daily.map((d) => d.minM3), hub.inv)), stockoutH: +hub.stockoutH.toFixed(1),
      motherCount: hc.motherCount, feederCount: feeders.length, feederVessel: [...new Set(feeders.map((v) => v.spec.name))].join(' + '), feederCapacityM3: Math.round(Math.max(0, ...feeders.map((v) => v.cap))), satellites: sats.map((s) => s.name),
      feederLoops: feeders.map((v) => ({ feeder: v.name, capacityM3: Math.round(v.cap), route: v.route.map((s) => s.name) })), designSource: cfg.hub?.source || (hc.designed ? 'kontrak hub' : 'auto-default'),
      heelM3Floor: Math.round(hub.heelM3), maxM3: Math.round(hub.maxM3), daily: hub.daily,
      // Ledger event hub (mother-in + / feeder-out −) & parameter untuk rekonstruksi rumus Excel.
      demandM3h: +hub.demandM3h.toFixed(3), borDayFrac: hub.borDayFrac, events: hub.events,
    },
    energyBalanceM3: {
      loaded: Math.round(loadedTotalM3), delivered: Math.round(totDelivered), deliveredToDemand: Math.round(totDelivered), consumed: Math.round(totCons),
      borStorage: Math.round(totBorNode), bogVessel: Math.round(totBogVessel), initialInventory: Math.round(totInitInv), endInventory: Math.round(totEndInv), cargoOnboardEnd: Math.round(cargoRemaining),
      hubMotherIn: Math.round(hub.deliveredM3), hubFeederOut: Math.round(hub.feederLoadedM3),
      // Konservasi massa sistem: pasokan eksternal (mother di terminal) + inventori awal = konsumsi + BOR + BOG + inventori akhir + sisa onboard. ≈0 = konservatif.
      systemResidual: Math.round((loadedTotalM3 + totInitInv) - (totCons + totBorNode + totBogVessel + totEndInv + cargoRemaining)),
    },
    vwrmValidation: {
      serviceSpeedKnot: +(Number(cfg.vessel.speedKnot) || 14).toFixed(2),
      realizedSpeedKnot: budget.sailingH > 0 ? +(agg.vwrm.sailedNm / budget.sailingH).toFixed(2) : null,
      speedLossPct: (budget.sailingH > 0 && (Number(cfg.vessel.speedKnot) || 0) > 0) ? +((1 - (agg.vwrm.sailedNm / budget.sailingH) / Number(cfg.vessel.speedKnot)) * 100).toFixed(2) : null,
      totalSailedNm: Math.round(agg.vwrm.sailedNm), totalNominalNm: Math.round(agg.vwrm.nominalNm), detourNm: Math.round(agg.vwrm.rerouteNm),
      maxHs: +(agg.vwrm.maxHs || 0).toFixed(2), maxWindKt: +(agg.vwrm.maxWindKt || 0).toFixed(1), note: 'mother+feeder gabungan; kecepatan dinas = kapal mother',
    },
    resilience: { maxStockoutHours: +maxStockoutHours.toFixed(1), recoveryHours: +systemRecoveryH.toFixed(1) },
    vesselAvailability: +vesselAvailability.toFixed(4), trips: vessels.reduce((a, v) => a + v.trips, 0), plannedTrips, disruptedTrips, nominalCycleH: +motherCycleH.toFixed(1),
    bindingCycleH: +Math.max(...vessels.map((v) => v.cycleH)).toFixed(1), actualCyclesH, bindingActualCycleH: Math.max(...actualCyclesH.map((x) => x.cycleH)),
    timeBudgetH: r1(budget), weatherDowntimeH: +weatherDowntimeH.toFixed(1), weatherSlowH: +(budget.vwrmSlowH || 0).toFixed(1), fleetHours: fleetH,
    weatherRates: fleetWeatherRates({ agg, budget, fleetH, units: vessels.length, idle: idleReport }),
    idle: idleReport, // waktu tidak produktif per kejadian (cuaca vs operasional), LNG yang menguap, BBM saat menunggu
    downtimeBreakdownH: { maintenance: +(budget.maintenanceH || 0).toFixed(1), tomWait: +(budget.tomWaitH || 0).toFixed(1), vwrmStop: +(budget.vwrmStopH || 0).toFixed(1) },
    tom: { ...r1({ ...agg.tom, assumedDataPct: agg.tom.steps ? 100 * agg.tom.assumedSteps / agg.tom.steps : 0 }), ocimf: roundOc(agg.tom.ocimf) }, vwrm: { ...r1(agg.vwrm), zoneH: r1(agg.vwrm.zoneH), policy: agg.vwrm.policy, mode: cfg.vwrmPolicy?.mode || 'LEGACY' }, abortsByReason,
    terminalProfile: { profileId: motherProfTerminal.profileId, status: motherProfTerminal.status, domainCheck: motherProfTerminal.domainCheck, ocimf: agg.ocimfTerminal ? roundOc(agg.ocimfTerminal) : null },
    cargo: cfg.recordTrack === false ? null : buildCargoSeries(vessels, H), // muatan mother & tiap feeder per 3 jam
    tankEmpty, // kejadian tangki kapal habis menguap (0%)
    sites: siteKpi, keyEvents, notes, tomCalls, vwrmLegs, exceedAction: cfg.vwrmPolicy?.exceedAction || 'AUTO',
    playback: {
      exceedAction: cfg.vwrmPolicy?.exceedAction || 'AUTO', exceedActions: require('./exceedResponses').responsesFor(cfg.vwrmPolicy || {}).list, routes: playbackRoutes,
      vessels: vessels.map((v) => ({ id: `${v.kind}-${v.id}`, name: v.name, kind: v.kind, segments: v.segments })),
      locations: [{ name: terminal.name, lat: terminal.lat, lon: terminal.lon, type: 'terminal' }, { name: hub.name, lat: hub.lat, lon: hub.lon, type: 'hub' }, ...sats.map((s) => ({ name: s.name, lat: s.lat, lon: s.lon, type: 'plant' }))],
      daily: siteKpi.map((s) => ({ name: s.name, tankCapM3: s.tankCapM3, series: s.daily })),
    },
  };
}

module.exports = { simulateHubSpoke, resolveHubContract };
