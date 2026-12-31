'use strict';
/**
 * MODE B — Adapter kontrak Layer 1 → konfigurasi simulateHorizon (Layer 2).
 *
 * Mengambil kontrak hasil handoffLoader.parseContract(run) + prisma (READ-ONLY) dan menghasilkan `common`
 * (cfg horizonSimulator) yang MENIRU perakitan live services/layered/tom/layer2Operability.js (baris 254-332),
 * tetapi dengan ARMADA / RUTE / DEMAND / initialFill DIAMBIL dari hasil Layer 1 — TIDAK menjalankan ulang engine L1.
 *
 *   • Armada heterogen diteruskan lewat cfg.fleetPartitions (didukung horizonSimulator sejak item 8 zero-deviation):
 *     tiap partisi { vessel: SPEC, count, stops[], label }. Nama kapal pada kontrak di-resolve ke spec via prisma.vessel.
 *   • Rute A* diambil dari SpatialRouteCache (cache Layer 1), BUKAN dihitung ulang.
 *   • Mode "calm" (acceptance zero-deviation §5): cuaca jinak (nominal), BOR tangki OFF (storage_bor=0),
 *     tanpa kebijakan VWRM Rev.06 dan TOM tanpa hold — agar hasil ≈ basis perhitungan Layer 1.
 *
 * ASUMSI TERDOKUMENTASI (bukan deviasi tersembunyi):
 *   A1. Tangki per-lokasi: handoff hanya memberi totalStorageM3 agregat → dipakai ESTIMATOR siklus yang SAMA
 *       dengan layer2Operability (max(3·D, D·cover·gross_storage_pct)+D). Bila service level menyimpang > gate,
 *       langkah refine = re-sim per-lokasi via utils/tankSimulationCore.js (audit item 11).
 *   A2. RC per-lokasi: handoff memberi rcPrimarySelected tunggal → dipakai untuk semua lokasi (transferMode via loader).
 *   A3. H&S (outputClass 'H&S'): fleetPartitions kosong (format rute berbeda) → armada homogen dari selectedVessels
 *       + cfg.hub (selectedHub). Parser rute H&S terpisah = item terbuka.
 */
const { LAYER1_ONLY } = require('../../services/layered/weatherRouteStore');
const { resolveHorizon, LNG_M3_PER_BBTUD_DAY } = require('../../services/layered/tom/horizonSimulator');
const { mmbtuPerM3For } = require('../../utils/lngEnergyHelper');
const { nmBetween } = require('../../services/layered/tom/vwrmEngine');

/**
 * Cuaca jinak untuk kalibrasi zero-deviation: gelombang/angin/arus = 0 (BUKAN null!).
 * PENTING: sample() WAJIB mengembalikan objek bernilai nol, bukan null — null membuat TOM/VWRM menganggap
 * kondisi UNKNOWN sehingga port call MENAHAN transfer (kargo 0 → service level anjlok). Nilai nol = kondisi
 * tenang terdefinisi → leg berjalan kecepatan dinas, port call nominal tanpa hold.
 */
function calmWeather() {
  const zero = { wave: 0, windKt: 0, windDirDeg: 0, waveDirDeg: 0, currentDirDeg: 0, source: 'CALM(zero-deviation)' };
  return {
    sample: () => zero, sampleLeg: () => zero, samplePort: () => zero,
    describe: () => ({ source: 'CALM(zero-deviation)' }), stats: {},
  };
}

/**
 * Horizon dengan endDate EKSKLUSIF (paritas L1): days = round((end−start)/hari), TANPA +1.
 * Fallback: analysis_year (366 bila kabisat) → resolveHorizon engine.
 */
function resolveHorizonExclusive(contract) {
  const th = contract.timeHorizon || {};
  if (th.startDate && th.endDate) {
    const s = new Date(th.startDate), e = new Date(th.endDate);
    if (!Number.isNaN(s.getTime()) && !Number.isNaN(e.getTime()) && e > s) {
      const days = Math.round((e - s) / 864e5);
      if (days > 0) return { startDate: th.startDate, endDate: th.endDate, days, source: 'timeHorizon(exclusive)' };
    }
  }
  const y = Number(contract.params?.analysis_year);
  if (y > 1990) { const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; return { startDate: `${y}-01-01`, endDate: `${y + 1}-01-01`, days: leap ? 366 : 365, source: 'analysis_year' }; }
  return resolveHorizon({ timeHorizon: contract.timeHorizon, params: { analysis_year: contract.params?.analysis_year } });
}

/** outputClass → topologi horizonSimulator. */
function topologyOf(outputClass) {
  const s = String(outputClass || '').toUpperCase();
  if (s.startsWith('P2P')) return 'point-to-point';
  if (s === 'H&S' || s.startsWith('HS')) return 'hub-spoke';
  return 'milk-run'; // MR-S, MR-M, HYB_P2P_MR (pendekatan)
}

async function resolveLocations(prisma, names) {
  const rows = await prisma.location.findMany({ where: { name: { in: [...new Set(names.filter(Boolean))] } } });
  return new Map(rows.map((l) => [l.name, l]));
}

async function resolveVessels(prisma, names) {
  const uniq = [...new Set(names.filter(Boolean))];
  let rows;
  try { rows = await prisma.vessel.findMany({ where: { name: { in: uniq } }, include: { operatingParam: true } }); }
  catch (_) { rows = await prisma.vessel.findMany({ where: { name: { in: uniq } } }); }
  return new Map(rows.map((v) => [v.name, { ...v, borPctDay: v.borPctDay ?? v.operatingParam?.borPctDay, mblKn: v.operatingParam?.mblKn }]));
}

/**
 * Legs dari SpatialRouteCache (cache rute A* Layer 1) → key engine `${origin}|${destination}` → { nm, waypoints }.
 * Fallback: DistanceRoute (jarak nominal tanpa geometri). PENTING: paritas rtd EKSAK menuntut cache terisi di DB
 * yang SAMA dengan tempat L1 dijalankan; bila kosong, engine jatuh ke haversine×1,15 (rtd akan menyimpang).
 */
async function resolveLegs(prisma, locNames) {
  const names = [...new Set(locNames.filter(Boolean))];
  const legs = {};
  let cacheRows = 0, distRows = 0;
  const rows = await prisma.spatialRouteCache.findMany({ where: { origin: { in: names }, destination: { in: names }, ...LAYER1_ONLY } }).catch(() => []);
  cacheRows = rows.length;
  for (const r of rows) {
    const k = `${r.origin}|${r.destination}`;
    const wp = Array.isArray(r.waypoints) ? r.waypoints : (() => { try { return JSON.parse(r.waypoints); } catch (_) { return null; } })();
    if ((!legs[k] || !(legs[k].waypoints && legs[k].waypoints.length > 1)) && Number(r.distanceNm) > 0) {
      legs[k] = { nm: Number(r.distanceNm), waypoints: wp && wp.length > 1 ? wp : undefined, src: 'SpatialRouteCache' };
    }
  }
  // Fallback jarak nominal dari DistanceRoute untuk pasangan yang belum punya leg.
  const drows = await prisma.distanceRoute.findMany({ where: { origin: { in: names }, destination: { in: names } } }).catch(() => []);
  distRows = drows.length;
  for (const r of drows) {
    const k = `${r.origin}|${r.destination}`;
    if (!legs[k] && Number(r.nauticalMiles) > 0) legs[k] = { nm: Number(r.nauticalMiles), src: 'DistanceRoute' };
  }
  Object.defineProperty(legs, '_diag', { value: { cacheRows, distRows }, enumerable: false });
  return legs;
}

/**
 * DIRECT INGEST (§3 item 15): tumpangkan jarak A* L1 dari handoff ke objek legs.
 *  • sourceDistByLoc → leg terminal↔spoke EKSAK (dua arah), prioritas MENGALAHKAN cache/DistanceRoute.
 *    Untuk P2P seluruh leg = terminal↔spoke → rtd/served/SL paritas penuh dengan L1 tanpa menghitung ulang A*.
 *  • Leg antar-spoke (milk-run) & hub↔spoke (feeder H&S) TIDAK ada per-pair di handoff; di-anchor terpisah
 *    (anchorMilkRunLegs) memakai actualRouteTotalNm, atau — bila butuh per-leg eksak — rebuild cache batnas.
 * @returns {{injected:number}} jumlah leg terminal↔spoke yang ditimpa dari L1.
 */
function injectL1SourceDist(legs, contract) {
  const sd = (contract.networkMetrics || {}).sourceDistByLoc || {};
  const term = contract.terminal;
  let injected = 0;
  for (const [loc, d] of Object.entries(sd)) {
    const nm = Number(d);
    if (!(nm > 0) || loc === term) continue;
    legs[`${term}|${loc}`] = { nm, src: 'L1(sourceDist)' };
    legs[`${loc}|${term}`] = { nm, src: 'L1(sourceDist)' };
    injected += 2;
  }
  return { injected };
}

/**
 * Anchor leg antar-spoke milk-run ke total rute A* L1 (actualRouteTotalNm) tanpa engine batimetri.
 * Leg terminal↔spoke sudah EKSAK (sourceDist); sisa (antar-spoke) = actualRouteTotalNm − Σ(leg terminal semua loop).
 * Leg antar-spoke diisi haversine lalu DISKALA seragam agar Σ seluruh loop == actualRouteTotalNm (→ rtd agregat ter-anchor
 * ke L1). Distribusi dalam loop tetap aproksimasi (urutan draw sedikit berbeda), tetapi total siklus = nilai L1.
 * Hanya untuk fleetPartitions (P2P tak punya leg antar-spoke → no-op). H&S feeder = item terbuka (butuh parse rute feeder).
 * @returns {{anchored:boolean, scale:number, interLegs:number}}
 */
function anchorMilkRunLegs(legs, contract, fleetPartitions, locMap) {
  const nmMeta = contract.networkMetrics || {};
  const target = Number(nmMeta.actualRouteTotalNm);
  if (!(target > 0) || !fleetPartitions || !fleetPartitions.length) return { anchored: false, scale: 1, interLegs: 0 };
  const term = contract.terminal;
  // Kumpulkan leg per loop: term → stops... → term. Pisahkan leg terminal (eksak) vs antar-spoke.
  let termSum = 0; const interKeys = [];
  for (const p of fleetPartitions) {
    const stops = (p.stops || []).filter(Boolean);
    if (!stops.length) continue;
    const seq = [term, ...stops, term];
    for (let i = 1; i < seq.length; i++) {
      const a = seq[i - 1], b = seq[i];
      if (a === term || b === term) termSum += legNm(legs, a, b, locMap); // leg terminal: sudah eksak L1
      else interKeys.push([a, b]);
    }
  }
  if (!interKeys.length) return { anchored: false, scale: 1, interLegs: 0 }; // P2P murni
  const interTarget = target - termSum;
  let interHav = 0;
  for (const [a, b] of interKeys) interHav += legNm(legs, a, b, locMap); // haversine×1.15 (fallback)
  const scale = interHav > 0 && interTarget > 0 ? interTarget / interHav : 1;
  for (const [a, b] of interKeys) {
    const base = legNm(legs, a, b, locMap);
    const nm = +(base * scale).toFixed(3);
    legs[`${a}|${b}`] = { nm, src: 'L1(anchored:actualRouteTotalNm)' };
    legs[`${b}|${a}`] = { nm, src: 'L1(anchored:actualRouteTotalNm)' };
  }
  return { anchored: true, scale: +scale.toFixed(4), interLegs: interKeys.length };
}

/** Jarak leg (NM) dari cache atau haversine×1.15 (fallback sama dengan engine). */
function legNm(legs, from, to, locMap) {
  const l = legs[`${from}|${to}`] || legs[`${to}|${from}`];
  if (l && Number(l.nm) > 0) return Number(l.nm);
  const a = locMap.get(from), b = locMap.get(to);
  if (a && b) return nmBetween([a.latitude, a.longitude], [b.latitude, b.longitude]) * 1.15;
  return 0;
}

/**
 * Bangun cfg `common` untuk simulateHorizon dari satu kontrak L1.
 * @param {object} contract  hasil handoffLoader.parseContract(run)
 * @param {object} deps      { prisma, calm=true, serviceLevelTarget=0.97 }
 * @returns {Promise<{ common, meta }>}  common = cfg siap ke simulateHorizon; meta = diagnosa resolusi.
 */
async function buildSimConfig(contract, { prisma, calm = true, serviceLevelTarget = 0.97 } = {}) {
  if (!contract) throw new Error('contract kosong');
  if (!prisma) throw new Error('prisma diperlukan (read-only) untuk resolve lokasi/kapal/rute');

  const topology = topologyOf(contract.outputClass);
  const stopNames = (contract.locations || []).filter((n) => n && n !== contract.terminal);
  const allLocNames = [contract.terminal, ...stopNames];

  // Reference data (read-only)
  const locMap = await resolveLocations(prisma, allLocNames);
  const hf = contract.hubFleet || {};
  const vesselNames = [...new Set((contract.fleetPartitions || []).map((p) => p.vessel)
    .concat(Object.values(parseVesselMap(contract)))
    .concat([hf.mother, ...(hf.feeders || [])]))];
  const vMap = await resolveVessels(prisma, vesselNames);
  const legs = await resolveLegs(prisma, allLocNames);
  // DIRECT INGEST: timpa leg terminal↔spoke dengan jarak A* L1 (sourceDistByLoc). P2P → paritas penuh tanpa engine.
  const l1Inject = injectL1SourceDist(legs, contract);

  const terminalLoc = locMap.get(contract.terminal);
  if (!terminalLoc) throw new Error(`Terminal "${contract.terminal}" tidak ada di Location`);

  // Horizon: handoff V2 memberi timeHorizon {startDate, endDate} dengan endDate EKSKLUSIF (awal tahun berikut,
  // mis. 2028-01-01→2029-01-01 = 366 hari kabisat, SAMA dengan L1 resolveCalendarYearDays). resolveHorizon engine
  // memakai +1 (endDate inklusif) → 367; di sini hitung tanpa +1 agar targetMmbtu paritas dengan L1 (audit item 2).
  const horizon = resolveHorizonExclusive(contract);

  // Basis energi per-terminal (GIIGNL) — konversi demand BBTUD → m³ LNG/hari (identik layer2Operability).
  const runMmbtuPerM3 = mmbtuPerM3For(terminalLoc.name, 1000 / LNG_M3_PER_BBTUD_DAY);

  // params: hanya nilai non-null diteruskan; sisanya default engine. storage_bor dipaksa 0 pada calm (handoff V2 OFF).
  const cp = contract.params || {};
  const p = {};
  for (const k of ['filling_pct', 'unpumpable_pct', 'maintenance_days', 'gross_storage_pct', 'analysis_year', 'bog_pct']) {
    if (cp[k] != null) p[k] = cp[k];
  }
  p.maintenance_replacement_mode = cp.maintenance_replacement_mode || 'relief_vessel';
  p.initial_inventory_mode = cp.initial_inventory_mode || undefined;
  p.storage_bor_pct_day = calm ? 0 : (cp.storage_bor_pct_day ?? 0);

  const fillMax = Number(p.filling_pct) > 0 && Number(p.filling_pct) <= 1 ? Number(p.filling_pct) : 0.98;
  const initialFillPct = Number(contract.initialFillPct) > 0 && Number(contract.initialFillPct) <= 1 ? Number(contract.initialFillPct) : fillMax;

  // Armada: resolve nama → spec. Partisi (P2P/MR/HYB) dari fleetPartitions; H&S mother+feeder dari hubFleet.
  const { fleetPartitions, baseVessel, fleetSize, fleetNote, hub } = resolveFleet(contract, vMap, stopNames, topology);
  if (!baseVessel) throw new Error(`Tidak ada spec kapal yang ter-resolve (vessels=${vesselNames.join(', ')})`);

  // Anchor leg antar-spoke milk-run ke total rute A* L1 (rtd agregat paritas; P2P = no-op).
  const l1Anchor = topology !== 'point-to-point' ? anchorMilkRunLegs(legs, contract, fleetPartitions, locMap) : { anchored: false, scale: 1, interLegs: 0 };

  // Siklus nominal (hari) untuk perkiraan cover tangki (estimator A1), pakai spec base + seluruh stop.
  const speed = Number(baseVessel.speedKnot) || 14;
  const order = [contract.terminal, ...stopNames, contract.terminal];
  let cycleNm = 0; for (let k = 1; k < order.length; k++) cycleNm += legNm(legs, order[k - 1], order[k], locMap);
  const nominalCycleDays = (cycleNm / speed + (stopNames.length + 1) * 14) / 24;

  // stops: demand per-lokasi + tangki + initialM3 = tankCap × initialFillPct.
  // Tangki (audit item 11): UTAMAKAN totalStorageM3 L1 (agregat) dibagi proporsional demand per-lokasi
  // (jauh lebih dekat ke L1 daripada estimator). Hanya bila totalStorageM3 tak tersedia → estimator siklus (A1).
  const grossStorage = Number(p.gross_storage_pct) || 1.1;
  const unpumpable = Number(p.unpumpable_pct) || 0.05;
  const demandByName = Object.fromEntries(stopNames.map((n) => [n, (Number(contract.demandBbtud?.[n]) || 0) * 1000 / runMmbtuPerM3]));
  const totDemandM3Day = Object.values(demandByName).reduce((a, x) => a + x, 0) || 1;
  const totalStorageM3 = Number(contract.totalStorageM3) > 0 ? Number(contract.totalStorageM3) : 0;
  const stops = stopNames.map((name) => {
    const l = locMap.get(name);
    if (!l) return null;
    const demandM3Day = demandByName[name];
    const cover = topology === 'point-to-point' ? nominalCycleDays * stopNames.length / Math.max(1, fleetSize) : nominalCycleDays;
    const estCap = Math.max(3 * demandM3Day, demandM3Day * cover * grossStorage) + demandM3Day;
    const tankCapM3 = totalStorageM3 > 0 ? totalStorageM3 * (demandM3Day / totDemandM3Day) : estCap;
    return {
      name, lat: l.latitude, lon: l.longitude, demandM3Day, tankCapM3,
      heelM3: tankCapM3 * unpumpable, initialM3: tankCapM3 * initialFillPct,
      tankSource: totalStorageM3 > 0 ? 'totalStorageM3 L1 ÷ pangsa demand (item 11)' : 'estimasi siklus × gross_storage_pct (A1)',
      siteLevel: 'MS3', rc: contract.rcPrimarySelected || 'RC-1',
    };
  }).filter(Boolean);
  if (!stops.length) throw new Error('Tidak ada stop/lokasi penerima ter-resolve');

  const common = {
    startDate: horizon.startDate, horizonDays: horizon.days,
    zeroDeviation: calm, // calm/acceptance: samakan ke steady-state L1 (tanpa stagger/antrean berth/idle tunggu-ruang)
    vessel: baseVessel, fleetSize, topology,
    fleetPartitions: fleetPartitions && fleetPartitions.length ? fleetPartitions : undefined,
    terminal: { name: terminalLoc.name, lat: terminalLoc.latitude, lon: terminalLoc.longitude, siteLevel: 'MS2' },
    stops, legs,
    params: p,
    serviceLevelTarget,
    tomOptions: { tomMode: 'TOM-1', missingPolicy: 'PROXY', unknownPolicy: 'PROXY', ocimfCheck: 'OFF' },
    vwrmPolicy: calm ? null : undefined,
    weather: calmWeather(),
    recordTrack: false,
    weatherAvoidRouting: false,
    // H&S (cfg.hub): lokasi hub + spec feeder eksplisit + jumlah feeder/mother dari handoff (bukan auto-default 35%).
    hub: topology === 'hub-spoke' ? { location: contract.selectedHub || undefined, ...(hub || {}) } : undefined,
    hubSpoke: topology === 'hub-spoke' ? undefined : false,
  };

  const meta = {
    runUid: contract.runUid, scenarioId: contract.scenarioId, outputClass: contract.outputClass, topology,
    terminal: contract.terminal, stops: stops.map((s) => s.name), fleetSize,
    fleetComposition: summarizeFleet(fleetPartitions, baseVessel, fleetSize),
    vesselsUnresolved: vesselNames.filter((n) => n && !vMap.has(n)),
    legsResolved: Object.keys(legs).length, legsWithGeom: Object.values(legs).filter((x) => x.waypoints && x.waypoints.length > 1).length,
    legsDiag: legs._diag || null, legsFromCache: Object.values(legs).filter((x) => x.src === 'SpatialRouteCache').length,
    legsFromL1: Object.values(legs).filter((x) => String(x.src || '').startsWith('L1(')).length, l1Inject, l1Anchor,
    horizon, runMmbtuPerM3, initialFillPct, storageBorOff: p.storage_bor_pct_day === 0, fleetNote, tankSource: stops[0] ? stops[0].tankSource : null,
    missingLocations: allLocNames.filter((n) => !locMap.has(n)),
  };
  return { common, meta };
}

/** Peta nama kapal dari selectedVesselsRaw (untuk H&S / fallback homogen). */
function parseVesselMap(contract) {
  const map = {};
  const s = contract.selectedVesselsRaw;
  if (!s || typeof s !== 'string') return map;
  for (const part of s.split(' + ')) { const m = part.match(/^\s*\[K(\d+)\]\s*(.+?)\s*$/); if (m) map[m[1]] = m[2].trim(); }
  return map;
}

/** Bangun fleetPartitions (spec ter-resolve) + spec base + fleetSize (+ kontrak hub untuk H&S). */
function resolveFleet(contract, vMap, stopNames, topology) {
  // H&S: mother (base) + feeder eksplisit dari hubFleet → cfg.hub { feederVessel, feederCount, motherCount }.
  if (topology === 'hub-spoke') {
    const hf = contract.hubFleet || {};
    const mother = vMap.get(hf.mother);
    const feederName = (hf.feeders || [])[0];
    const feeder = feederName ? vMap.get(feederName) : null;
    const motherCount = Math.max(1, Number(contract.numVesselsInput) || 1);
    const feederCount = Math.max(1, Number(hf.feederCount) || 1);
    const hub = feeder ? { feederVessel: feeder, feederCount, motherCount } : { feederCount, motherCount };
    return { fleetPartitions: null, baseVessel: mother || null, fleetSize: motherCount, hub, fleetNote: `H&S mother=${hf.mother || '?'} feeder=${feederName || '(auto)'}×${feederCount}` };
  }
  const parts = (contract.fleetPartitions || [])
    .map((pp) => { const spec = vMap.get(pp.vessel); return spec ? { vessel: spec, count: Math.max(1, Number(pp.count) || 1), stops: (pp.stops || []).filter((s) => stopNames.includes(s)), label: pp.vessel } : null; })
    .filter(Boolean);
  if (parts.length) {
    const fleetSize = parts.reduce((a, x) => a + x.count, 0);
    return { fleetPartitions: parts, baseVessel: parts[0].vessel, fleetSize, fleetNote: `heterogen: ${parts.length} partisi` };
  }
  // Fallback homogen (rute tak terparse): pakai selectedVessels, satu spec dominan.
  const vmap = parseVesselMap(contract);
  const names = Object.values(vmap);
  const first = names.map((n) => vMap.get(n)).find(Boolean);
  const fleetSize = topology === 'point-to-point' ? Math.max(1, stopNames.length) : Math.max(1, names.length || Number(contract.numVesselsInput) || 1);
  return { fleetPartitions: null, baseVessel: first || null, fleetSize, fleetNote: `homogen fallback (fleetPartitions kosong, outputClass=${contract.outputClass})` };
}

function summarizeFleet(fleetPartitions, baseVessel, fleetSize) {
  if (fleetPartitions && fleetPartitions.length) {
    const m = {};
    for (const p of fleetPartitions) { const k = p.vessel.name; (m[k] ||= { vessel: k, capacityM3: p.vessel.capacityM3, count: 0 }).count += p.count; }
    return Object.values(m);
  }
  return [{ vessel: baseVessel?.name, capacityM3: baseVessel?.capacityM3, count: fleetSize }];
}

module.exports = { buildSimConfig, resolveFleet, topologyOf, calmWeather, resolveLocations, resolveVessels, resolveLegs, injectL1SourceDist, anchorMilkRunLegs, legNm };
