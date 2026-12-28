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

/**
 * L2-09: Keputusan lulus operasional Layer 2 — SATU fungsi dipakai sim, snapshot/Excel, dan tabel komparasi,
 * agar aplikasi, Excel, dan playback tidak memberi status berbeda. LULUS bila:
 *   supply availability ≥ target  DAN  tidak ada compatibility hold  DAN  tidak ada port call aborted.
 */
function evaluatePass({ energyServiceLevel, supplyAvailability, target, compatHold = false, aborted = 0 }) {
  const reasons = [];
  // L2-04 (audit zero-deviation item 4): KPI UTAMA kelulusan = energyServiceLevel (servedMmbtu/targetMmbtu),
  // bukan supplyAvailability (berbasis jam stockout). supplyAvailability tetap dilaporkan sebagai pendamping.
  // Fallback ke supplyAvailability hanya bila energyServiceLevel tak diberikan (kompatibel mundur).
  const primary = Number.isFinite(energyServiceLevel) ? energyServiceLevel : supplyAvailability;
  if (!(primary >= target)) reasons.push('SERVICE_LEVEL_BELOW_TARGET');
  if (compatHold) reasons.push('COMPATIBILITY_HOLD');
  if (aborted > 0) reasons.push('PORT_CALL_ABORTED');
  return { pass: reasons.length === 0, reasons, basis: Number.isFinite(energyServiceLevel) ? 'energyServiceLevel' : 'supplyAvailability' };
}

// L2-10: profil demand pembangkit — laju ekuivalen per periode 6 jam (00-06,06-12,12-18,18-24),
// dinormalisasi sehingga rata-rata harian = 1 (volume harian = demandM3Day apa pun profilnya).
// Sumber bentuk: audit §10.1 (baseload rata, follower mengikuti beban, peaker memuncak sore).
const DEMAND_SHAPES = {
  baseload: [1, 1, 1, 1],
  follower: [0.5, 1, 1, 1.5],
  peaker: [0, 0, 1, 3],
};
/** Laju demand (m³/jam) pada jam tH mengikuti profil pembangkit; tanpa profil → konstan (kompatibel mundur). */
function demandRateAt(baseM3h, profile, tH) {
  const shape = profile && DEMAND_SHAPES[profile];
  if (!shape) return baseM3h;
  const hod = ((tH % 24) + 24) % 24;
  return baseM3h * shape[Math.min(3, Math.floor(hod / 6))];
}

/**
 * L2-15 recovery/resilience: durasi terlama (jam) inventori lokasi berada di bawah buffer sehat
 * (heel + 1 hari demand, atau 15% kapasitas) — proxy "time to recovery" dari gangguan dalam satu run.
 */
function recoveryHours(s) {
  const buffer = Math.max(s.heelM3 + s.demandM3h * 24, 0.15 * (s.maxM3 || 0));
  let run = 0, maxRun = 0;
  for (const d of s.daily) {
    const lvl = d.minM3 != null ? d.minM3 : d.endM3;
    if (lvl < buffer) { run += 24; maxRun = Math.max(maxRun, run); } else run = 0;
  }
  return maxRun;
}

/**
 * L2-01 (siap-pakai saat kontrak data hub final): langkah neraca inventori hub + batas pemuatan feeder (audit §3.3).
 *   I_{h,t+1} = I_{h,t} + Q_mother − Σ Q_feeder − D_h − L_h
 *   Q_feeder ≤ max(0, I_h − I_heel)  → feeder TIDAK pernah menerima melebihi persediaan fisik hub.
 * Kekurangan dicatat sebagai shortfall (muatan tertunda/tidak terpenuhi). Dipakai simulator Hub-and-Spoke
 * mother→hub→feeder begitu lokasi hub, storage hub, dan spec/jumlah feeder didefinisikan.
 */
function hubInventoryStep({ hubInv, heel = 0, motherIn = 0, feederDemands = [], hubDemand = 0, losses = 0 }) {
  let inv = hubInv + motherIn;
  const allocations = [];
  for (const need of feederDemands) {
    const avail = Math.max(0, inv - heel);
    const give = Math.min(Math.max(0, need), avail);
    allocations.push({ requested: Math.max(0, need), loaded: give, shortfall: Math.max(0, Math.max(0, need) - give) });
    inv -= give;
  }
  inv = Math.max(heel, inv - Math.max(0, hubDemand) - Math.max(0, losses));
  return { hubInvEnd: inv, allocations };
}

/** Heap kecil (min by t). */
class MinQ { constructor() { this.a = []; } push(x) { this.a.push(x); this.a.sort((p, q) => p.t - q.t); } pop() { return this.a.shift(); } get size() { return this.a.length; } }

/**
 * L2-02: Volume yang BENAR-BENAR berpindah sebelum akhir horizon H.
 * Transfer berlangsung sepanjang fase (ramp-up → utama → ramp-down); bila sebuah fase melewati H,
 * hanya porsi durasinya di dalam [.., H] yang diakui (prorata linier). Mencegah volume yang secara
 * fisik baru berpindah SETELAH horizon masuk ke neraca inventori/kargo (temuan Coral Methane, Brassavola).
 */
function transferredWithinHorizon(pc, H) {
  const full = pc.transferredRawM3 ?? pc.transferredM3 ?? 0;
  if (!(full > 0)) return 0;
  const legs = (pc.milestones || []).filter((m) => m.code === 'CARGO_TRANSFER' && Number(m.volumeM3) > 0);
  if (!legs.length) {
    // Tanpa rincian milestone: prorata atas seluruh port stay bila kunjungan selesai setelah H.
    const dep = pc.departAtRawH ?? pc.departAtH ?? pc.arrivalH;
    if (dep <= H) return full;
    if (pc.arrivalH >= H) return 0;
    return full * Math.max(0, H - pc.arrivalH) / Math.max(1e-9, dep - pc.arrivalH);
  }
  let v = 0;
  for (const m of legs) {
    const vol = Number(m.volumeM3) || 0;
    if (m.endH <= H) v += vol;
    else if (m.startH < H) v += vol * (H - m.startH) / Math.max(1e-9, m.endH - m.startH);
  }
  return Math.min(full, v);
}

async function simulateHorizon(cfg) {
  // L2-01: topologi hub-spoke → jalankan model jaringan FISIK mother→hub→feeder (modul terpisah).
  // Bila gagal (mis. data hub tak memadai) → fallback ke jalur milk-run dengan guardrail hubSpokeModeled=false.
  if (cfg.topology === 'hub-spoke' && cfg.hubSpoke !== false && !cfg._warmupProbe) {
    try { return require('./hubSpokeSimulator').simulateHubSpoke(cfg); }
    catch (e) { cfg = { ...cfg, _hubSpokeError: e.message }; }
  }
  // L2-11: warm-up opsional — turunkan inventori awal dari simulasi periode sebelumnya, agar hasil tahunan
  // tidak terlalu bergantung pada asumsi tangki penuh. Probe ringan (tanpa track/detail); inventori akhirnya
  // menjadi inventori awal real-run. _warmupProbe mencegah rekursi.
  if (Number(cfg.warmupDays) > 0 && !cfg._warmupProbe) {
    try {
      const probe = await simulateHorizon({ ...cfg, horizonDays: Math.min(Number(cfg.warmupDays), cfg.horizonDays), warmupDays: 0, _warmupProbe: true, recordTrack: false });
      const endByName = Object.fromEntries((probe.sites || []).map((s) => [s.name, s.endInventoryM3]));
      cfg = { ...cfg, stops: cfg.stops.map((s) => (Number.isFinite(endByName[s.name]) ? { ...s, initialM3: endByName[s.name] } : s)) };
    } catch (_) { /* warm-up gagal → pakai inventori awal konfigurasi */ }
  }
  const H = cfg.horizonDays * 24;
  const p = { filling_pct: 0.98, unpumpable_pct: 0.05, maintenance_days: 10, ...(cfg.params || {}) };
  // Mode zero-deviation (acceptance Mode B, calm): ADITIF & opt-in (cfg.zeroDeviation). Menyamakan L2 ke asumsi
  // STEADY-STATE analitik L1: tanpa stagger start (tiap kapal mulai t=0), tanpa antrean berth, tanpa idle tunggu-ruang.
  // Perbedaan DES ini (transien startup, kontensi berth) TIDAK dimodelkan L1 → dimatikan agar served/SL/rtd paritas.
  // Tanpa flag, perilaku live TIDAK berubah.
  const zeroDev = !!cfg.zeroDeviation;
  const target = Number.isFinite(cfg.serviceLevelTarget) ? cfg.serviceLevelTarget : 0.97; // L2-04: default 0.97 (bukan 0.90)
  const tomOpt = cfg.tomOptions || {};
  const wx = cfg.weather;
  const vesselSpec = cfg.vessel;
  const nV = Math.max(1, Number(cfg.fleetSize) || 1);
  const topology = cfg.topology === 'point-to-point' ? 'point-to-point' : 'milk-run';
  const topologyRequested = cfg.topology === 'hub-spoke' ? 'hub-spoke' : topology;
  // L2-01: model jaringan Hub-and-Spoke (mother→hub→feeder) hanya dijalankan bila kontrak data hub tersedia
  // (cfg.hub: { location, storageM3, heelM3, feederVessel, feederCount }). Tanpa itu, H&S TIDAK dimodelkan secara
  // fisik dan tidak boleh dianggap sebagai pengujian H&S (H2) — ditandai hubSpokeModeled=false + catatan tegas.
  // Sampai di sini untuk hub-spoke hanya bila model H&S FISIK gagal (lihat dispatch di atas) → fallback milk-run.
  const hubSpokeModeled = cfg.topology === 'hub-spoke' ? false : null;
  const notes = [];
  if (cfg.topology === 'hub-spoke') notes.push(`PERINGATAN H2: model Hub-and-Spoke fisik gagal dijalankan${cfg._hubSpokeError ? ` (${cfg._hubSpokeError})` : ''} — fallback ke mekanisme milk-run; transshipment/inventori hub & feeder TIDAK dimodelkan, hasil TIDAK sah untuk menguji resilience H&S.`);

  const terminal = { ...cfg.terminal };
  // cfg.profileFor (opsional): paksa profil TOM per lokasi (validasi Excel); bawaan resolusi otomatis dari RC & kelas kapal
  const termProfile = cfg.profileFor ? cfg.profileFor(null) : resolveProfile(vesselSpec, { rc: 'RC1', unknownPolicy: tomOpt.unknownPolicy });
  // Batas isi tangki penerima = filling_pct Layer 1 (sama dengan sizing storage L1); heel = unpumpable_pct
  const fillMax = Number(p.filling_pct) > 0 && Number(p.filling_pct) <= 1 ? Number(p.filling_pct) : 0.98;
  // L2-12: BOR tangki storage penerima (boil-off, %/hari). Bawaan 0,04%/hari (khas tangki LNG); 0 untuk menonaktifkan.
  const storageBorFrac = Math.max(0, Number(p.storage_bor_pct_day ?? 0.04)) / 100;
  const sites = cfg.stops.map((s) => {
    const prof = cfg.profileFor ? cfg.profileFor(s) : resolveProfile(vesselSpec, { rc: s.rc || 'RC1', rcVariant: s.rcVariant, pair: s.pair, unknownPolicy: tomOpt.unknownPolicy });
    const demandM3h = (Number(s.demandM3Day) || 0) / 24;
    const inv0 = Math.min(Number(s.initialM3), s.tankCapM3 * fillMax);
    // L2-10: demandProfile per lokasi (baseload/follower/peaker) → demand bervariasi dalam sehari (total harian tetap).
    return { ...s, maxM3: s.tankCapM3 * fillMax, profile: prof, demandM3h, demandProfile: DEMAND_SHAPES[s.demandProfile] ? s.demandProfile : null, borDayFrac: storageBorFrac, ocimf: null, inv: inv0, initialInventoryM3: inv0, borLossM3: 0, lastT: 0, stockoutH: 0, unmetM3: 0, consumedM3: 0, deliveredM3: 0, daily: [], dayAcc: { min: Infinity, so: 0 }, calls: 0, maxStockoutRunH: 0, curRunH: 0 };
  });

  const legKey = (a, b) => `${a}|${b}`;
  const posOf = (name) => (name === terminal.name ? [terminal.lat, terminal.lon] : (() => { const s = sites.find((x) => x.name === name); return [s.lat, s.lon]; })());
  const legOf = (a, b) => {
    const fromPos = posOf(a), toPos = posOf(b);
    let L = cfg.legs?.[legKey(a, b)];
    // L2-04: rute A* simetris — bila arah ini belum dihitung engine, pakai geometri arah BALIK (dibalik urutannya),
    // agar P2P (Terminal→S→Terminal) dan milk-run memakai basis jarak yang SAMA (jangan haversine utk satu arah, A* utk arah lain).
    let reversed = false;
    if (!(L && Array.isArray(L.waypoints) && L.waypoints.length > 1)) {
      const Lr = cfg.legs?.[legKey(b, a)];
      if (Lr && Array.isArray(Lr.waypoints) && Lr.waypoints.length > 1) { L = { nm: Lr.nm, waypoints: [...Lr.waypoints].reverse() }; reversed = true; }
      else if (!L && Number.isFinite(Lr?.nm)) L = { nm: Lr.nm };
    }
    if (L && Array.isArray(L.waypoints) && L.waypoints.length > 1) return { from: a, to: b, nm: L.nm, waypoints: L.waypoints, fromPos, toPos, source: reversed ? 'engine-A*(balik)' : 'engine-A*' };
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
      // L2-10: bila ada profil demand, batasi langkah pada batas periode 6 jam agar laju konstan per sub-langkah.
      const periodEnd = site.demandProfile ? (Math.floor(site.lastT / 6 + 1e-9) + 1) * 6 : Infinity;
      const t1 = Math.min(t, dayEnd, periodEnd);
      const dt = t1 - site.lastT;
      const rate = demandRateAt(site.demandM3h, site.demandProfile, site.lastT + 1e-9);
      const need = rate * dt;
      const avail = Math.max(0, site.inv - site.heelM3);
      if (avail >= need) { site.inv -= need; site.consumedM3 += need; site.curRunH = 0; }
      else {
        const soH = rate > 0 ? (need - avail) / rate : 0;
        site.consumedM3 += avail; site.unmetM3 += need - avail; site.inv = site.heelM3;
        site.stockoutH += soH; site.dayAcc.so += soH; site.curRunH += soH; site.maxStockoutRunH = Math.max(site.maxStockoutRunH, site.curRunH);
      }
      // L2-12: boil-off storage (BOR) — susut inventori di atas heel, proporsional waktu.
      if (site.borDayFrac > 0 && site.inv > site.heelM3) {
        const bo = Math.min(site.inv - site.heelM3, site.inv * site.borDayFrac * (dt / 24));
        site.inv -= bo; site.borLossM3 += bo;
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
  // Atribut per SPEC kapal (kapasitas, BOR, muatan, heel, laju pompa). Dihitung per-spec agar armada HETEROGEN
  // (cfg.fleetPartitions, handoff Mode B dari Layer 1) didukung; untuk armada homogen nilainya identik dengan
  // sebelumnya (satu vesselSpec untuk semua kapal) sehingga angka tidak berubah tanpa fleetPartitions.
  const specAttrs = (spec) => {
    const c = Number(spec.capacityM3) || 5000;
    return { cap: c, borDay: (Number(spec.borPctDay) || 0.15) / 100, loadM3: c * p.filling_pct, heelOnboard: c * p.unpumpable_pct, qShip: getCappedVesselPumpRate(spec) };
  };
  const baseAttr = specAttrs(vesselSpec);
  const cap = baseAttr.cap, borDay = baseAttr.borDay, loadM3 = baseAttr.loadM3, heelOnboard = baseAttr.heelOnboard, qShip = baseAttr.qShip;
  const mkVessel = (i, spec, attr, order, label) => ({
    id: i + 1, name: label || (nV > 1 ? `${spec.name} #${i + 1}` : spec.name), spec,
    cap: attr.cap, borDay: attr.borDay, loadM3: attr.loadM3, heelOnboard: attr.heelOnboard, qShip: attr.qShip, order: order || null,
    cargo: 0, at: terminal.name, t: 0,
    budget: { sailingH: 0, portH: 0, tomWaitH: 0, vwrmWeatherH: 0, vwrmStopH: 0, vwrmSlowH: 0, maintenanceH: 0, idleH: 0, berthQueueH: 0 },
    maintenanceDone: p.maintenance_days <= 0, segments: [], trips: 0, p2pIndex: i,
    // L2-08 trip reliability: plannedTrips = siklus yang diselesaikan, disruptedTrips = siklus dengan abort/stop/shelter/tunda.
    plannedTrips: 0, disruptedTrips: 0, _tripBad: false,
    bogLossM3: 0, // L2-12: akumulasi BOG kapal (susut kargo selama berlayar laden)
  });
  // cfg.fleetPartitions (opsional): armada HETEROGEN — tiap partisi { vessel, count, stops[], label }:
  //   vessel = spec kapal partisi (bawaan vesselSpec), count = jumlah kapal, stops = subset NAMA lokasi (rute dedikasi),
  //   label = nama tampilan opsional. Tanpa fleetPartitions → armada homogen nV×vesselSpec (perilaku & angka identik).
  const partitions = Array.isArray(cfg.fleetPartitions) && cfg.fleetPartitions.length ? cfg.fleetPartitions : null;
  let vessels;
  if (partitions) {
    vessels = [];
    let idx = 0;
    for (const part of partitions) {
      const spec = part.vessel || vesselSpec;
      const attr = specAttrs(spec);
      const cnt = Math.max(1, Number(part.count) || 1);
      const order = Array.isArray(part.stops) && part.stops.length
        ? part.stops.map((nm) => sites.find((s) => s.name === nm)).filter(Boolean)
        : null;
      for (let j = 0; j < cnt; j++) {
        const label = part.label ? (cnt > 1 ? `${part.label} #${j + 1}` : part.label) : (cnt > 1 ? `${spec.name} #${j + 1}` : spec.name);
        vessels.push(mkVessel(idx++, spec, attr, order, label));
      }
    }
  } else {
    vessels = Array.from({ length: nV }, (_, i) => mkVessel(i, vesselSpec, baseAttr, null, null));
  }
  const fleetSizeEff = vessels.length;
  const agg = { tom: { ocimf: { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, stops: 0, worst: null }, calls: 0, waitBerthH: 0, waitConnectH: 0, stoppedH: 0, stops: 0, restarts: 0, plannedEarlyStops: 0, aborted: 0, unknownHoldH: 0, contingencyH: 0, departureWaitH: 0, disconnectsUnderWeather: 0, assumedSteps: 0, steps: 0 }, vwrm: { legs: 0, shelterH: 0, shelters: 0, restrictedH: 0, rerouteNm: 0, reroutes: 0, delayDepartureH: 0, weatherExtraH: 0, maxHs: 0, maxWindKt: 0, contingencyH: 0, unknownH: 0, sailedNm: 0, nominalNm: 0, zoneH: {}, policy: null } };
  const keyEvents = [];
  // Detail per kunjungan (TOM) & per leg (VWRM) untuk UI & log Layer 2 — tidak ikut dipangkas seperti playback
  const tomCalls = [], vwrmLegs = [];
  const MAX_DETAIL = 600;
  const pushEvt = (e) => { if (keyEvents.length < 800) keyEvents.push(e); };
  const abortsByReason = {};
  let loadedTotalM3 = 0; // L2-12 neraca: total volume termuat ke kapal di terminal (dalam horizon)

  // ── L2-06: kapasitas berth & antrean per lokasi ──
  // Jumlah berth = cfg.berthsByLoc[nama] / terminal.berths / site.berths (bawaan 1 = satu jetty SSLNG).
  // Operasi simultan dibatasi jumlah berth; kapal menunggu bila semua berth terisi (interval occupancy tercatat).
  const berthBusy = {};
  const berthsAt = (name) => {
    if (name === terminal.name) return Math.max(1, Number(cfg.terminal?.berths) || Number(cfg.berthsByLoc?.[name]) || 1);
    const s = sites.find((x) => x.name === name);
    return Math.max(1, Number(s?.berths) || Number(cfg.berthsByLoc?.[name]) || 1);
  };
  const berthFreeAt = (name, earliest) => {
    const K = berthsAt(name);
    const busy = (berthBusy[name] || []).filter((iv) => iv[1] > earliest + 1e-9);
    if (busy.length < K) return earliest;
    const cand = [earliest, ...busy.map((iv) => iv[1])].sort((x, y) => x - y);
    for (const tc of cand) { if (busy.filter((iv) => iv[0] <= tc + 1e-9 && iv[1] > tc + 1e-9).length < K) return tc; }
    return cand[cand.length - 1];
  };

  const portCall = (v, site, role, volume, qShore) => {
    const locName = role === 'LOAD' ? terminal.name : site.name;
    const locLat = role === 'LOAD' ? terminal.lat : site.lat, locLon = role === 'LOAD' ? terminal.lon : site.lon;
    // L2-06: tahan kapal di anchorage sampai ada berth bebas (antrean), lalu catat occupancy berth.
    // zeroDeviation: L1 tak memodelkan kontensi berth → lewati antrean (berth dianggap selalu tersedia).
    const freeAt = zeroDev ? v.t : berthFreeAt(locName, v.t);
    if (freeAt > v.t + 1e-9) {
      const qH = freeAt - v.t;
      v.segments.push({ type: 'QUEUE', role, site: locName, lat: locLat, lon: locLon, startH: +v.t.toFixed(2), endH: +freeAt.toFixed(2), note: 'Menunggu berth (antrean kapal)' });
      v.budget.berthQueueH = (v.budget.berthQueueH || 0) + qH; v.budget.idleH += qH;
      v.t = freeAt;
    }
    const prof = role === 'LOAD' ? termProfile : site.profile;
    const lat = role === 'LOAD' ? terminal.lat : site.lat, lon = role === 'LOAD' ? terminal.lon : site.lon;
    const pc = simulatePortCall({
      vessel: v.spec, profile: prof, arrivalH: v.t, volumeM3: volume, qEffM3h: Math.min(v.qShip, qShore || v.qShip), action: role === 'LOAD' ? 'LOAD' : 'UNLOAD',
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
    if (pc.aborted || (pc.stats.stops > 0) || pc.weatherDelayH > 0.5) v._tripBad = true; // L2-08
    // L2-06: catat interval occupancy berth [tiba, berangkat] agar kapal lain menunggu bila berth penuh.
    (berthBusy[locName] ||= []).push([pc.arrivalH, pc.departAtRawH ?? pc.departAtH]);
    v.t = pc.departAtRawH ?? pc.departAtH; // waktu tanpa pembulatan (pembulatan 0,01 j hanya untuk tampilan)
    return pc;
  };

  const sail = async (v, to) => {
    const leg = legOf(v.at, to);
    const legWeather = (tH, lat, lon) => (wx.sampleLeg ? wx.sampleLeg(tH, leg.from, leg.to, lat, lon) : wx.sample(tH, lat, lon));
    // sampleLeg (opsional): cuaca per leg (validasi Excel); speedModel (opsional): model kecepatan eksplisit
    let res = simulateLeg({ vessel: v.spec, leg, startH: v.t, weather: legWeather, limits: cfg.vwrmLimits, options: cfg.vwrmOptions, policy: cfg.vwrmPolicy, speedModel: cfg.speedModel });
    // Opsi C (reroute penghindar-cuaca nyata): bila leg ini memicu reroute DAN tersedia router A* cuaca (cfg.weatherRouteFn),
    // hitung rute batimetri yang benar-benar menghindari sel Hs tinggi, lalu ULANGI leg di atas geometri nyata itu
    // (preRouted: tanpa penalti-jarak proxy). Satu lintasan maju → efek ke waktu/biaya/service level eksak.
    let sailedWaypoints = null;
    if (cfg.weatherRouteFn && res.stats && (res.stats.reroutes || 0) > 0 && Array.isArray(leg.waypoints) && leg.waypoints.length > 1) {
      try {
        const wr = await cfg.weatherRouteFn({ leg, vessel: v.spec, departTH: v.t, policy: res.policy, weather: legWeather });
        if (wr && Array.isArray(wr.waypoints) && wr.waypoints.length > 1 && Number(wr.nm) > 0) {
          const res2 = simulateLeg({ vessel: v.spec, leg: { ...leg, waypoints: wr.waypoints, nm: wr.nm }, startH: v.t, weather: legWeather, limits: cfg.vwrmLimits, options: cfg.vwrmOptions, policy: cfg.vwrmPolicy, speedModel: cfg.speedModel, preRouted: true });
          // Detour nyata = jarak rute A* penghindar-cuaca − jarak rute langsung engine yang sama (baseline weatherAvoid=null,
          // bukan leg.nm precomputed) → apel-ke-apel; hanya dianggap REROUTE bila kapal benar-benar memutar (> MIN_DETOUR_NM).
          const baseNm = Number(wr.baselineNm) > 0 ? Number(wr.baselineNm) : Number(leg.nm || 0);
          const detourNm = +(Number(wr.nm) - baseNm).toFixed(2);
          const MIN_DETOUR_NM = 1; // di bawah ini: A* tak menemukan jalur hindar berarti (sel Hs tinggi tak terhindari / rute sama)
          // Selalu pakai simulasi geometri nyata (res2). Hanya LABEL+hitung reroute bila detour benar-benar terjadi;
          // bila tidak, respons cuaca jujur jatuh ke shelter/dibatasi (bukan "reroute +0 NM" yang menyesatkan).
          if (detourNm > MIN_DETOUR_NM) {
            res2.stats.reroutes = Math.max(1, res2.stats.reroutes || 0);
            res2.stats.rerouteNm = Math.max(0, detourNm);
            res2.weatherRerouted = true;
            sailedWaypoints = wr.waypoints;
          }
          res = res2;
        }
      } catch (e) { /* fallback: pakai hasil reroute proxy (res) bila router gagal/badai mengepung */ }
    }
    const a = agg.vwrm; a.legs++;
    a.shelterH += res.stats.shelterH; a.shelters += res.stats.shelters; a.restrictedH += res.stats.restrictedH; a.rerouteNm += res.stats.rerouteNm; a.reroutes += res.stats.reroutes; a.delayDepartureH += res.stats.delayDepartureH; a.weatherExtraH += res.weatherExtraH; a.maxHs = Math.max(a.maxHs, res.stats.maxHs);
    a.contingencyH += res.stats.contingencyH || 0; a.unknownH += res.stats.unknownH || 0; a.maxWindKt = Math.max(a.maxWindKt, res.stats.maxWindKt || 0);
    a.sailedNm += res.sailedNm || 0; a.nominalNm += res.nm || 0; // L2-13 validasi VWRM: jarak layar realized vs nominal
    if (res.zoneH) for (const [z, h] of Object.entries(res.zoneH)) a.zoneH[z] = (a.zoneH[z] || 0) + h;
    if (res.policy && !a.policy) a.policy = { profile: res.policy.profile, limits: res.policy.limits, scenario: res.policy.scenario, basis: res.policy.basis, windAvoid: res.policy.windAvoid, hsLimitSource: res.policy.hsLimitSource || 'ROL', hsMax: res.policy.hsMax };
    // Waktu tambahan cuaca dipisah: BERHENTI (shelter + tunda berangkat → downtime) vs LAMBAT (speed loss, dibatasi, reroute,
    // manuver, contingency → kapal tetap berlayar; memperpanjang siklus, bukan downtime). weatherExtraH sudah mencakup tunda berangkat.
    const stopH = (res.stats.shelterH || 0) + (res.stats.delayDepartureH || 0);
    v.budget.sailingH += res.durationH - stopH; v.budget.vwrmWeatherH += res.weatherExtraH;
    v.budget.vwrmStopH += stopH; v.budget.vwrmSlowH += Math.max(0, res.weatherExtraH - stopH);
    if (cfg.recordTrack !== false) keepRoute(leg);
    v.segments.push({ type: 'SAIL', from: leg.from, to: leg.to, startH: res.startH, endH: res.endH, nm: res.sailedNm, nominalNm: res.nm, routeSource: sailedWaypoints ? 'engine-A*(cuaca)' : leg.source, laden: v.cargo > v.heelOnboard + 1, track: cfg.recordTrack === false ? undefined : res.track, events: res.events.filter((e) => e.mode !== 'NORMAL'), weatherRerouted: !!sailedWaypoints, sailedWaypoints: (cfg.recordTrack === false || !sailedWaypoints) ? undefined : sailedWaypoints });
    a.maneuverH = (a.maneuverH || 0) + (res.stats.maneuverH || 0); a.maneuvers = (a.maneuvers || 0) + (res.stats.maneuvers || 0);
    if (vwrmLegs.length < MAX_DETAIL) {
      const st = res.stats;
      const status = st.contingencyH > 0 ? 'DISRUPSI' : (st.shelters || st.reroutes || st.delayDepartureH || st.maneuvers) ? 'RESPON CUACA' : st.restrictedH > 0 ? 'DIBATASI' : 'NORMAL';
      vwrmLegs.push({
        n: vwrmLegs.length + 1, unit: v.name, from: leg.from, to: leg.to, laden: v.cargo > v.heelOnboard + 1, routeSource: leg.source,
        startH: res.startH, endH: res.endH, durationH: res.durationH, nominalH: res.nominalH, extraH: res.weatherExtraH, nm: res.nm, sailedNm: res.sailedNm,
        stats: { shelters: st.shelters, shelterH: st.shelterH, reroutes: st.reroutes, rerouteNm: st.rerouteNm, delayDepartureH: st.delayDepartureH, restrictedH: st.restrictedH, maneuvers: st.maneuvers || 0, maneuverH: st.maneuverH || 0, contingencyH: st.contingencyH, unknownH: st.unknownH, maxHs: st.maxHs, maxWindKt: st.maxWindKt },
        status, events: res.events.filter((e) => !['CONTINUE', 'NORMAL'].includes(e.mode)).slice(0, 40), track: res.track,
      });
    }
    if (res.stats.shelters || res.stats.reroutes || res.stats.delayDepartureH || res.stats.contingencyH) pushEvt({ tH: res.startH, vessel: v.name, layer: 'VWRM', site: `${leg.from} → ${leg.to}`, summary: `Shelter ${res.stats.shelters}× (${res.stats.shelterH} j), reroute ${res.stats.reroutes}× (+${res.stats.rerouteNm} NM), tunda berangkat ${res.stats.delayDepartureH} j${res.stats.contingencyH ? `, contingency ${res.stats.contingencyH} j` : ''}`, decisions: res.events.filter((e) => !['NORMAL', 'CONTINUE', 'DEPART'].includes(e.mode)).slice(0, 6).map((e) => `${e.zone ? `${e.zone} ` : ''}${e.mode}: ${e.note || `Hs ${e.hs} m`}`) });
    // BOG susut selama pelayaran (laden) — L2-12: akumulasi kehilangan untuk neraca energi
    const endT = res.endRawH ?? res.endH; // waktu tanpa pembulatan
    if (v.cargo > v.heelOnboard) { const bog = v.cap * v.borDay * ((endT - res.startH) / 24); const nc = Math.max(v.heelOnboard, v.cargo - bog); v.bogLossM3 += v.cargo - nc; v.cargo = nc; }
    if ((res.stats.shelters > 0) || ((res.stats.contingencyH || 0) > 0) || ((res.stats.delayDepartureH || 0) > 0)) v._tripBad = true; // L2-08
    v.at = to; v.t = endT;
  };

  const projectedCover = (s, t) => { advance(s, Math.min(t, H)); return s.demandM3h > 0 ? (s.inv - s.heelM3) / s.demandM3h : Infinity; };

  // Jadwal: kapal ke-i berangkat terstagger agar armada tidak menumpuk
  const q = new MinQ();
  // Siklus nominal (jam) untuk stagger & lead time — per spec+rute agar armada heterogen di-stagger benar;
  // untuk armada homogen (satu spec, semua sites) identik dengan perhitungan sebelumnya.
  const cycleHFor = (spec, orderSites) => {
    const route = [terminal.name, ...orderSites.map((s) => s.name), terminal.name];
    let nm = 0; for (let i = 1; i < route.length; i++) nm += legOf(route[i - 1], route[i]).nm;
    const qS = getCappedVesselPumpRate(spec);
    return nm / (Number(spec.speedKnot) || 14) + (orderSites.length + 1) * 12 + (Number(spec.capacityM3) || 5000) * p.filling_pct / qS * 2;
  };
  const nominalCycleH = cycleHFor(vesselSpec, sites);
  // Stagger start agar armada tak menumpuk — KECUALI zeroDeviation (L1 steady-state: tiap kapal cycling dari t=0).
  vessels.forEach((v, i) => { v.cycleH = v.order ? cycleHFor(v.spec, v.order) : nominalCycleH; v.t = zeroDev ? 0 : (i * v.cycleH) / fleetSizeEff; if (!zeroDev) v.budget.idleH += v.t; q.push({ t: v.t, v }); });

  // L2-10 (audit item 10): mode penggantian perawatan + jadwal dry-dock M11W2 (Nov minggu ke-2).
  //  • relief_vessel → kapal TIDAK berhenti (relief menutup rute; biaya spot charter sudah tercakup di Layer 1).
  //  • deficit       → shutdown dry-dock pada window M11W2 (bukan ~0,45·H / Juni) agar musim cuaca cocok dengan L1.
  const reliefMode = String(p.maintenance_replacement_mode || '').toLowerCase().includes('relief');
  const m11w2H = (() => {
    const sd = cfg.startDate ? new Date(cfg.startDate) : null;
    if (!sd || Number.isNaN(sd.getTime())) return H * 0.86; // tanpa tanggal → proporsi aman (~Nov)
    const nov10 = Date.UTC(sd.getUTCFullYear(), 10, 10); // bulan index 10 = November, tgl 10 ≈ minggu ke-2
    const h = (nov10 - sd.getTime()) / 36e5;
    return h >= 0 && h <= H ? h : H * 0.86;
  })();

  let guard = 0;
  while (q.size && guard++ < 20000) {
    const { v } = q.pop();
    if (v.t >= H) continue;
    // Perawatan terjadwal (L2-10): relief_vessel = tanpa downtime; deficit = shutdown di window M11W2 (stagger ringan).
    if (!v.maintenanceDone && p.maintenance_days > 0) {
      if (reliefMode) {
        v.maintenanceDone = true; // relief vessel menutup rute → tidak ada penghentian kapal (no blackout palsu)
      } else if (v.t >= m11w2H + (v.id - 1) * 24) {
        const mH = p.maintenance_days * 24;
        v.segments.push({ type: 'MAINTENANCE', site: terminal.name, lat: terminal.lat, lon: terminal.lon, startH: v.t, endH: v.t + mH });
        pushEvt({ tH: v.t, vessel: v.name, layer: 'FLEET', site: terminal.name, summary: `Perawatan dry-dock ${p.maintenance_days} hari (deficit, window M11W2)` });
        v.t += mH; v.budget.maintenanceH += mH; v.maintenanceDone = true;
        q.push({ t: v.t, v }); continue;
      }
    }
    // 0) Dispatch: jangan berangkat bila tangki tujuan belum punya ruang (kapal idle di terminal, bukan berlayar sia-sia)
    // zeroDeviation: L1 steady-state tak memodelkan idle tunggu-ruang → lewati (kapal cycling kontinu).
    if (!zeroDev) {
      const deliverable = v.loadM3 - v.heelOnboard;
      const targets = v.order ? v.order : (topology === 'point-to-point' && fleetSizeEff >= sites.length ? [sites[(v.id - 1) % sites.length]] : sites);
      const leadH = (v.cycleH || nominalCycleH) * 0.4;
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
    v._tripBad = false; // L2-08: mulai siklus/trip baru
    const loadVol = Math.max(0, v.loadM3 - v.cargo);
    const pcLoad = portCall(v, null, 'LOAD', loadVol, terminal.qShoreM3h);
    // L2-03: kargo = sisa di kapal + volume yang BENAR-BENAR dimuat (bukan dipaksa loadM3),
    // agar loading parsial/gagal/abort tidak menghasilkan LNG fiktif.
    // L2-02: hanya volume yang berpindah sebelum akhir horizon yang diakui.
    const cargoBefore = v.cargo;
    v.cargo = Math.min(v.cap, v.cargo + transferredWithinHorizon(pcLoad, H));
    loadedTotalM3 += v.cargo - cargoBefore; // L2-12 neraca
    v.trips++;
    // L2-05: lanjut ke kapal berikutnya di antrean global; JANGAN break (akan menghentikan
    // pemrosesan event kapal lain yang masih < horizon).
    if (v.t >= H) continue;
    // 2) urutan kunjungan
    let order;
    if (v.order) order = v.order; // partisi armada heterogen: rute dedikasi partisi (subset lokasi)
    else if (topology === 'point-to-point') {
      const dedicated = fleetSizeEff >= sites.length;
      const pick = dedicated ? sites[(v.id - 1) % sites.length] : [...sites].sort((a, b) => projectedCover(a, v.t) - projectedCover(b, v.t))[0];
      order = [pick];
    } else order = sites;
    for (let k = 0; k < order.length; k++) {
      const s = order[k];
      await sail(v, s.name);
      if (v.t >= H) break;
      advance(s, v.t);
      const remainingDem = order.slice(k).reduce((acc, x) => acc + x.demandM3h, 0) || 1;
      const deliverable = Math.max(0, v.cargo - v.heelOnboard);
      const share = k === order.length - 1 ? deliverable : deliverable * (s.demandM3h / remainingDem);
      const nominalStay = 12;
      const room = Math.max(0, s.maxM3 - s.inv + s.demandM3h * nominalStay);
      const vol = Math.min(share, room);
      const pc = portCall(v, s, 'UNLOAD', vol, s.qShoreM3h);
      s.calls++;
      // L2-02: hanya volume yang berpindah sebelum akhir horizon yang masuk inventori; waktu kirim dibatasi ≤ H.
      const deliverableInH = transferredWithinHorizon(pc, H);
      const got = deliver(s, Math.min(H, Math.max(pc.arrivalH, (pc.departAtRawH ?? pc.departAtH) - 2)), deliverableInH);
      v.cargo -= got; // kelebihan (tangki penuh) dianggap tidak dibongkar → tetap di kapal
      if (v.t >= H) break;
    }
    if (v.t >= H) continue;
    await sail(v, terminal.name);
    // L2-08: siklus kembali ke terminal = satu trip selesai; tandai disrupsi bila ada abort/stop/shelter/tunda.
    v.plannedTrips++; if (v._tripBad) v.disruptedTrips++;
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
      // L2-11 inventori awal/akhir (neraca); L2-12 BOR; L2-10 profil; L2-15 recovery
      initialInventoryM3: Math.round(s.initialInventoryM3), endInventoryM3: Math.round(s.inv), borLossM3: Math.round(s.borLossM3),
      demandProfile: s.demandProfile || 'flat', recoveryH: +recoveryHours(s).toFixed(1),
      availability: +(1 - s.stockoutH / H).toFixed(4), daily: s.daily,
    };
  });
  // serviceLevel (engine) = supply availability sistem = min lokasi (1 − jam stockout / jam horizon) → proposal A_i (persamaan ketersediaan).
  const serviceLevel = siteKpi.length ? Math.min(...siteKpi.map((s) => s.availability)) : 1;
  const totDem = siteKpi.reduce((a, s) => a + s.demandM3, 0);
  const totCons = sites.reduce((a, s) => a + s.consumedM3, 0);
  const totUnmet = sites.reduce((a, s) => a + s.unmetM3, 0);
  // L2-07: Service level energi (proposal persamaan 4) = 1 − Σ energi tak terpenuhi / Σ demand energi.
  // Basis volume LNG ≡ energi (demand proporsional energi). Identik dengan fill rate (consumed/demand).
  const energyServiceLevel = totDem > 0 ? 1 - totUnmet / totDem : 1;
  const maxStockoutHours = siteKpi.length ? Math.max(...siteKpi.map((s) => s.maxStockoutRunH)) : 0;
  // L2-08: Trip reliability (proposal persamaan 5) = 1 − trip disrupsi / trip terencana (selesai).
  const plannedTrips = vessels.reduce((a, v) => a + v.plannedTrips, 0);
  const disruptedTrips = vessels.reduce((a, v) => a + v.disruptedTrips, 0);
  const tripReliability = plannedTrips > 0 ? 1 - disruptedTrips / plannedTrips : 1;
  // L2-12 neraca energi (volume LNG) + L2-11 inventori awal/akhir
  const totDelivered = sites.reduce((a, s) => a + s.deliveredM3, 0);
  const totBorSite = sites.reduce((a, s) => a + s.borLossM3, 0);
  const totBogVessel = vessels.reduce((a, v) => a + v.bogLossM3, 0);
  const totInitInv = sites.reduce((a, s) => a + s.initialInventoryM3, 0);
  const totEndInv = sites.reduce((a, s) => a + s.inv, 0);
  const cargoRemaining = vessels.reduce((a, v) => a + v.cargo, 0);
  // Neraca sisi lokasi: awal + diterima − konsumsi − BOR = akhir (residual harus ~0 → bukti L2-02 valid)
  const siteBalanceResidual = (totInitInv + totDelivered - totCons - totBorSite) - totEndInv;
  // Neraca sisi kapal: dimuat − dikirim − BOG = sisa kargo onboard akhir (residual harus ~0)
  const vesselBalanceResidual = (loadedTotalM3 - totDelivered - totBogVessel) - cargoRemaining;
  // L2-15 recovery sistem = durasi degradasi terlama di antara lokasi
  const systemRecoveryH = siteKpi.length ? Math.max(...siteKpi.map((s) => s.recoveryH)) : 0;
  const fleetH = H * fleetSizeEff;
  const budget = vessels.reduce((acc, v) => { for (const k of Object.keys(v.budget)) acc[k] = (acc[k] || 0) + v.budget[k]; return acc; }, {});
  // L2-13 validasi VWRM: kecepatan realized vs dinas (speed loss cuaca) + detour, untuk mengukur akurasi model kecepatan.
  const realizedSpeedKnot = budget.sailingH > 0 ? agg.vwrm.sailedNm / budget.sailingH : null;
  const svcSpeed = Number(vesselSpec.speedKnot) || 14;
  const vwrmValidation = {
    serviceSpeedKnot: svcSpeed, realizedSpeedKnot: realizedSpeedKnot != null ? +realizedSpeedKnot.toFixed(2) : null,
    speedLossPct: realizedSpeedKnot != null && svcSpeed > 0 ? +(100 * (1 - realizedSpeedKnot / svcSpeed)).toFixed(1) : null,
    totalSailedNm: Math.round(agg.vwrm.sailedNm), totalNominalNm: Math.round(agg.vwrm.nominalNm), detourNm: Math.round(agg.vwrm.rerouteNm),
    maxHs: +(agg.vwrm.maxHs || 0).toFixed(2), maxWindKt: +(agg.vwrm.maxWindKt || 0).toFixed(1),
  };
  // Downtime cuaca = kapal TIDAK produktif karena cuaca: tunggu/stop TOM di pelabuhan + shelter/tunda berangkat VWRM.
  // Speed loss / dibatasi / reroute tidak dihitung downtime (kapal tetap berlayar) — dilaporkan terpisah (weatherSlowH).
  const weatherDowntimeH = (budget.tomWaitH || 0) + (budget.vwrmStopH || 0);
  const weatherSlowH = budget.vwrmSlowH || 0;
  const vesselAvailability = 1 - (weatherDowntimeH + (budget.maintenanceH || 0)) / fleetH;
  const r1 = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? +v.toFixed(2) : v]));
  const compatHold = sites.some((s) => s.profile.compatibility === 'UNKNOWN' && (tomOpt.unknownPolicy === 'HOLD'));
  const aborted = agg.tom.aborted || 0;
  // L2-09: keputusan lulus TUNGGAL dipakai bersama (snapshot/Excel pakai sim.pass; layerComparison pakai passDecision).
  // Lulus operasional bila availability ≥ target DAN tidak ada compatibility hold DAN tidak ada port call aborted.
  const passDecision = evaluatePass({ energyServiceLevel, supplyAvailability: serviceLevel, target, compatHold, aborted });
  const pass = passDecision.pass;

  return {
    vessel: vesselSpec.name, capacityM3: cap, sizeClass: sizeClass(cap), fleetSize: fleetSizeEff,
    // Komposisi armada HETEROGEN (bila cfg.fleetPartitions): daftar spec + jumlah per spec; null untuk armada homogen.
    fleetComposition: partitions ? Object.values(vessels.reduce((m, vv) => { const k = vv.spec.name; (m[k] ||= { vessel: k, capacityM3: vv.cap, sizeClass: sizeClass(vv.cap), count: 0 }).count++; return m; }, {})) : null,
    topology, topologyRequested, hubSpokeModeled, horizon: { days: cfg.horizonDays, hours: H, startDate: cfg.startDate },
    serviceLevelTarget: target, serviceLevel: +serviceLevel.toFixed(4), fillRate: totDem ? +(totCons / totDem).toFixed(4) : 1, pass, passReasons: passDecision.reasons,
    // Blok KPI eksplisit sesuai persamaan proposal (L2-07/08): service level energi, ketersediaan pasokan, reliabilitas trip.
    kpi: {
      energyServiceLevel: +energyServiceLevel.toFixed(4),       // persamaan (4): 1 − Σ energi tak terpenuhi / Σ demand
      supplyAvailability: +serviceLevel.toFixed(4),             // persamaan A_i: 1 − jam stockout / jam horizon (min lokasi)
      tripReliability: +tripReliability.toFixed(4),             // persamaan (5): 1 − trip disrupsi / trip terencana
      plannedTrips, disruptedTrips, unservedEnergyM3: Math.round(totUnmet), demandEnergyM3: Math.round(totDem),
      maxStockoutHours: +maxStockoutHours.toFixed(1), recoveryHours: +systemRecoveryH.toFixed(1), aborted,
      borStorageM3: Math.round(totBorSite), bogVesselM3: Math.round(totBogVessel), // L2-12
    },
    // L2-12 neraca energi (volume LNG) — residual harus ~0 (bukti neraca & L2-02).
    energyBalanceM3: {
      loaded: Math.round(loadedTotalM3), delivered: Math.round(totDelivered), consumed: Math.round(totCons),
      borStorage: Math.round(totBorSite), bogVessel: Math.round(totBogVessel),
      initialInventory: Math.round(totInitInv), endInventory: Math.round(totEndInv), cargoOnboardEnd: Math.round(cargoRemaining),
      siteResidual: Math.round(siteBalanceResidual), vesselResidual: Math.round(vesselBalanceResidual),
    },
    // L2-15 resilience/recovery (dalam satu run; bandingkan nominal vs stress di orkestrator untuk ΔENS).
    resilience: { maxStockoutHours: +maxStockoutHours.toFixed(1), recoveryHours: +systemRecoveryH.toFixed(1), worstSiteRecoveryH: +systemRecoveryH.toFixed(1) },
    vwrmValidation, // L2-13: validasi kecepatan VWRM (realized vs dinas)
    vesselAvailability: +vesselAvailability.toFixed(4), inputVesselAvailability: p.vessel_availability ?? null,
    trips: vessels.reduce((a, v) => a + v.trips, 0), plannedTrips, disruptedTrips, nominalCycleH: +nominalCycleH.toFixed(1),
    // bindingCycleH = siklus nominal rute TERPANJANG di antara kapal (per-partisi bila heterogen); untuk armada homogen
    // = nominalCycleH. Ini proxy rtd yang benar untuk P2P/MR heterogen (nominalCycleH global = loop semua stop, menyesatkan).
    bindingCycleH: +Math.max(...vessels.map((v) => v.cycleH || nominalCycleH)).toFixed(1),
    fleetCyclesH: partitions ? vessels.map((v) => ({ unit: v.name, cycleH: +(v.cycleH || nominalCycleH).toFixed(1) })) : null,
    // rtd AKTUAL dari voyage tersimulasi = (sailing + port) / siklus selesai per kapal, EKSKLUSIF idle/antrean
    // (sesuai definisi RTD L1 = (T_sailing + T_port)/24). Port memakai getActivityDurations yang SAMA dgn L1
    // (tomPortCallSimulator), jadi ini paritas rtd L1 — bukan estimator cycleHFor (yg pakai 12h/call + cap/q×2).
    // bindingActualCycleH = kapal dgn siklus voyage terpanjang (proxy rtd untuk armada terpartisi).
    actualCyclesH: vessels.map((v) => ({ unit: v.name, cycleH: v.plannedTrips > 0 ? +((v.budget.sailingH + v.budget.portH) / v.plannedTrips).toFixed(2) : +((v.cycleH || nominalCycleH)).toFixed(2), trips: v.plannedTrips })),
    bindingActualCycleH: +Math.max(...vessels.map((v) => (v.plannedTrips > 0 ? (v.budget.sailingH + v.budget.portH) / v.plannedTrips : (v.cycleH || nominalCycleH)))).toFixed(2),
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

module.exports = { simulateHorizon, resolveHorizon, evaluatePass, hubInventoryStep, transferredWithinHorizon, demandRateAt, recoveryHours, DEMAND_SHAPES, LNG_M3_PER_BBTUD_DAY };
