'use strict';
/**
 * Pekerja benchmark: menjalankan Layer 1→2 untuk kombinasi (sumber × jaringan × topologi × demand × tahun cuaca) dan menulis
 * kpi.json, funnel.jsonl, l1schema.jsonl, result.json (ringkas) ke folder tiap kombinasi.
 *
 * Satu proses mengerjakan banyak kombinasi berturut-turut: data referensi, garis pantai, dermaga dan cuaca cukup dimuat sekali
 * (simulasi cuaca hanya ±3 detik; sebagian besar waktu dulu habis untuk memuat ulang data di setiap kombinasi).
 *
 * Pemakaian: node scripts/benchmarkOne.js <folder> [<folder> ...]   (tiap folder berisi combo.json)
 *            node scripts/benchmarkOne.js --worker                   (dipanggil benchmarkSweep.js, folder dikirim lewat IPC)
 */
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');

const WORKER = process.argv.includes('--worker');
const DIRS = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!WORKER && !DIRS.length) { console.error('ERR: folder kombinasi tidak diberikan'); process.exit(2); }

// Log Layer 2 (±4 MB per run) ditulis ke folder sementara proses ini dan dibuang setelah tiap kombinasi.
const LOG_TMP = process.env.LAYER2_LOG_DIR = path.join(os.tmpdir(), `energis-bench-${process.pid}`);
process.env.LAYER2_WEATHER_CACHE = '1';

// Bangun body persis seperti yang dikirim FE / dimuat controller dari scenario tersimpan.
// topologyMode (top-level) yang memilih topologi: point-to-point | milk-run | hub-spoke | hybrid.
function buildBody(c) {
  // bathyEngine 'batnas' sama dengan Layer 1 (rebuildRouteCache.js) agar rute identik; BATNAS mencakup seluruh lokasi RUPTL.
  const params = { ...c.baseParams, timeHorizon: c.timeHorizon, weatherEnabled: true, siteWeatherEnabled: true, bathyEngine: 'batnas' };
  // Demand RUPTL dalam BBTUD; engine membaca body.demand dalam MMSCFD → konversi dengan GHV yang dipakai engine sendiri.
  const { ghvBtuScfFor } = require('../services/layered/demandUnits');
  const ghv = ghvBtuScfFor({ params, terminal: c.terminalName });
  return {
    terminal: c.terminalName,
    locations: c.locations,
    demand: Object.fromEntries(Object.entries(c.demandBbtud).map(([n, bbtud]) => [n, +((bbtud * 1000) / ghv).toFixed(5)])),
    params,
    vesselConfig: params.vesselConfig,
    bathyEngine: 'batnas',
    topologyMode: c.topology,
    timeHorizon: c.timeHorizon,
    weatherEnabled: true,
    siteWeatherEnabled: true,
    serviceLevelTarget: c.serviceLevelTarget,
    layer2CalmReference: true, // simulasi kedua dengan laut tenang → penurunan SL karena cuaca terpisah dari keterbatasan rancangan
    layer2HubBufferParcels: c.hubBuffer ?? 1,
    ...(c.topN ? { layer1TopN: c.topN, layer2MaxCandidates: c.topN } : {}), // N rancangan termurah Layer 1 diuji di Layer 2
    base_year: c.baseParams.base_year ?? 2022,
    demandTimeSeries: c.baseParams.demandTimeSeries,
    lngProperties: c.baseParams.lngProperties,
  };
}
const totalBbtudOf = (c) => Object.values(c.demandBbtud).reduce((a, b) => a + (Number(b) || 0), 0);

// Ambil KPI penting secara defensif dari hasil (bila nama field berubah → '-'; result.json tetap menyimpan detail).
function num(v) { return (v == null || Number.isNaN(Number(v))) ? null : Number(v); }
function pct(v) { return (v == null || Number.isNaN(Number(v))) ? null : +(Number(v) * 100).toFixed(2); }
const round = (v, d = 1) => (num(v) == null ? null : +Number(v).toFixed(d));

/** Ukuran yang sebanding antar topologi: dinormalkan per kapal / per jam armada, plus SL laut tenang vs cuaca nyata. */
function weatherImpact(sim) {
  const w = sim.weatherRates || {}, sites = sim.sites || [];
  const calm = pct(sim.calmReference?.serviceLevel), sl = pct(sim.serviceLevel);
  const demandM3Day = sites.reduce((a, x) => a + (Number(x.demandM3Day) || 0), 0), tankM3 = sites.reduce((a, x) => a + (Number(x.tankCapM3) || 0), 0);
  const worst = sites.filter((x) => x.serviceLevel != null).reduce((m, x) => (m == null || x.serviceLevel < m.serviceLevel ? x : m), null);
  return {
    energyServiceLevelPct: pct(sim.kpi?.energyServiceLevel),
    calmServiceLevelPct: calm, calmEnergyServiceLevelPct: pct(sim.calmReference?.energyServiceLevel),
    weatherSlDropPct: calm != null && sl != null ? round(calm - sl, 2) : null,
    units: num(w.units ?? sim.fleetSize), utilizationPct: num(w.utilizationPct), idleWeatherPct: num(w.idleWeatherPct), idleOperationalPct: num(w.idleOperationalPct),
    idleUsd: sim.losses?.idle ? sim.losses.idle.weather.usd + sim.losses.idle.operational.usd : null, blackoutSiteH: num(sim.losses?.blackout.siteHours), blackoutUsdModerate: num(sim.losses?.blackout.usd.moderate),
    shelterHPerShip: num(w.shelterHPerShip), shelterPctSea: num(w.shelterPctSea), shelterPctFleet: num(w.shelterPctFleet), downtimePctFleet: num(w.downtimePctFleet),
    tankTotalM3: Math.round(tankM3) || null, tankCoverDays: demandM3Day > 0 ? round(tankM3 / demandM3Day, 2) : null,
    hubStorageM3: num(sim.hub?.storageM3), weakestSite: worst?.name || null, maxHs: num(sim.vwrmValidation?.maxHs),
  };
}

// Rule 3 (handoff): kunci join L1→L2→L3 + kelas output topologi.
const OUTPUT_CLASS = { 'point-to-point': 'P2P', 'milk-run': 'MR', 'hub-spoke': 'H&S', 'hybrid': 'HYB' };

// Rule 2 (handoff): klasifikasi funnel OTORITATIF dari passReasons engine horizonSimulator
// (pass/passReasons: SERVICE_LEVEL_BELOW_TARGET | COMPATIBILITY_HOLD | PORT_CALL_ABORTED | VESSEL_TANK_EMPTY) — bukan tebakan.
function funnelStatus(sim, l2status) {
  if (sim && sim.pass) return 'L2_PASS';
  const R = (sim && sim.passReasons) || [];
  if (R.includes('PORT_CALL_ABORTED')) return 'L2_FAIL_TOM';          // operabilitas maritim/port (TOM/VWRM) menggagalkan port call
  if (R.includes('COMPATIBILITY_HOLD')) return 'L2_FAIL_COMPAT';      // mismatch kapal↔jetty/FSRU
  if (R.includes('VESSEL_TANK_EMPTY')) return 'L2_FAIL_TANK';        // tangki kapal habis menguap sampai 0%
  if (R.includes('SERVICE_LEVEL_UNAVAILABLE')) return 'L2_NO_SL';     // tidak ada demand → service level tidak tersedia
  if (R.includes('SERVICE_LEVEL_BELOW_TARGET')) return 'L2_FAIL_SL';  // service level di bawah target
  if (l2status && /lolos/i.test(l2status)) return 'L2_PASS';
  return 'L2_FAIL_SL';
}

/** Kegiatan kapal saat tangkinya habis menguap, mis. "TANK_FULL:3, SAIL:1" (kode di idleLedger.js dan fase TOM). */
function tankEmptyAt(sim) {
  const n = {};
  for (const e of sim.tankEmpty || []) n[e.code] = (n[e.code] || 0) + 1;
  return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(', ') || null;
}

// Rule 1 (handoff): BROAD POOL — satu baris funnel per kapal kandidat yang diuji L2 (bukan hanya pemenang #1).
// Rule 2: baris kandidat yang GUGUR tetap disimpan dengan funnelStatus tegas.
function extractFunnel(out, combo) {
  const op = out?.layer2?.operability || null;
  if (!op) return [];
  const cmpByV = new Map((op.comparison || []).map((r) => [r.vessel, r]));
  const targetPct = pct(op.serviceLevelTarget ?? 0.9);
  const classBase = OUTPUT_CLASS[combo.topology] || combo.topology;
  const scenarioId = combo.scenarioId;
  return (op.results || []).map((r) => {
    const sim = r.sim || {};
    const cmp = cmpByV.get(r.vessel) || {};
    const nV = num(sim.numVessels ?? sim.fleetSize);
    const outputClass = nV ? `${classBase}-${nV}V` : classBase;
    const design = r.l1?.design || null;
    return {
      runUid: `${scenarioId}::${combo.topology}::${r.vessel}`,
      scenarioId, logicVersion: combo.logicVersion, outputClass,
      terminalName: combo.terminalName, scopeLabel: combo.groupLabel, numNodes: combo.locations.length, topology: combo.topology, designTopology: design?.topology || r.l1?.topology || null,
      demandBbtud: round(totalBbtudOf(combo), 2), capacityM3: num(sim.capacityM3),
      hub: sim.hub?.name || null, feeders: sim.hub ? (sim.hub.feederLoops || []).map((f) => `${String(f.feeder).replace(/ #\d+$/, '')} ${f.capacityM3} m³`).join(' + ') : null,
      demandPct: combo.demandPct, year: combo.year, vessel: r.vessel,
      l1Rank: num(r.l1?.rank), l1CostUsdMmbtu: num(r.l1?.costUsdMmbtu), l1ServiceLevelPct: num(design?.l1?.minSitePct ?? design?.l1?.serviceLevelPct),
      hubBufferM3: num(r.hubBuffer?.addedM3), hubBufferUsdMmbtu: num(r.hubBuffer?.usdMmbtu),
      l2RawStatus: cmp?.l2?.status || r.status || null,
      funnelStatus: r.error ? 'L2_ERROR' : funnelStatus(sim, cmp?.l2?.status),
      // SL = lokasi terendah (basis kelulusan), availability = supplyAvailability (min-lokasi, pendamping)
      serviceLevelPct: pct(sim.serviceLevel), serviceLevelTargetPct: targetPct,
      supplyAvailabilityPct: pct(sim.kpi?.supplyAvailability ?? sim.serviceLevel),
      ...weatherImpact(sim),
      fillRatePct: pct(sim.fillRate), vesselAvailPct: pct(sim.vesselAvailability),
      reroutes: num(sim.vwrm?.reroutes), rerouteNm: num(sim.vwrm?.rerouteNm),
      shelters: num(sim.vwrm?.shelters), shelterH: num(sim.vwrm?.shelterH),
      waitBerthH: num(sim.tom?.waitBerthH), stops: num(sim.tom?.stops),
      weatherDowntimeH: num(sim.weatherDowntimeH),
      tankEmptyN: (sim.tankEmpty || []).length, tankEmptyAt: tankEmptyAt(sim),
      // comparison[].l2 TIDAK punya `costUsdMmbtu` → biaya L2 = costUsdMmbtuActual (rekonsiliasi L2-16)
      // ?? costUsdMmbtuIndicative, fallback lcos toLayer3/sim. (dulu baca `costUsdMmbtu` → null → dashboard kosong)
      l2CostUsdMmbtu: pickN(cmp?.l2?.costUsdMmbtuActual, cmp?.l2?.costUsdMmbtuIndicative, cmp?.l2?.costUsdMmbtu, sim.toLayer3?.lcosUsdPerMmbtu, sim.lcosUsdPerMmbtu),
      selected: r.vessel === op.selectedVessel,
      error: r.error || null,
    };
  });
}
function extractKpi(out) {
  const op = out?.layer2?.operability || null;
  const l1best = out?.layer1?.shortlist?.[0] || null;
  const selName = op?.selectedVessel || null;
  const cmp = (op?.comparison || []);
  const selRow = cmp.find((r) => r.vessel === selName) || cmp[0] || null;
  const l2 = selRow?.l2 || {};
  const res = (op?.results || []).find((r) => r.vessel === selName) || (op?.results || [])[0] || null;
  const sim = res?.sim || {};
  return {
    status: op?.error ? `OPERABILITY_ERROR` : (selName ? 'OK' : 'NO_SELECTION'),
    operabilityError: op?.error || null,
    l1BestVessel: l1best?.vessel || null,
    l1CostUsdMmbtu: num(l1best?.bestCostUsdMmbtu),
    ...weatherImpact(sim),
    selectedVessel: selName,
    l2Status: l2.status || null,
    l2CostUsdMmbtu: num(l2.costUsdMmbtuActual != null ? l2.costUsdMmbtuActual : (l2.costUsdMmbtuIndicative != null ? l2.costUsdMmbtuIndicative : l2.costUsdMmbtu)),
    serviceLevelPct: num(sim.serviceLevel != null ? pct(sim.serviceLevel) : (l2.serviceLevel != null ? l2.serviceLevel * 100 : null)),
    supplyAvailabilityPct: num(sim.kpi?.supplyAvailability != null ? sim.kpi.supplyAvailability * 100 : (sim.serviceLevel != null ? sim.serviceLevel * 100 : null)),
    serviceLevelTargetPct: num((op?.serviceLevelTarget ?? 0.9) * 100),
    fillRatePct: num(sim.fillRate != null ? sim.fillRate * 100 : null),
    vesselAvailPct: num(sim.vesselAvailability != null ? sim.vesselAvailability * 100 : null),
    trips: num(sim.trips),
    reroutes: num(sim.vwrm?.reroutes),
    rerouteNm: num(sim.vwrm?.rerouteNm),
    shelters: num(sim.vwrm?.shelters),
    shelterH: num(sim.vwrm?.shelterH),
    waitBerthH: num(sim.tom?.waitBerthH),
    stops: num(sim.tom?.stops),
    weatherDowntimeH: num(sim.weatherDowntimeH),
    passedLayer2: selRow ? l2.status === 'LOLOS L2' : null,
    candidatesTested: num(op?.candidatesTested),
    candidatesAvailable: num(op?.candidatesAvailable),
    passedVessels: op?.passedVessels || [],
  };
}

// result.json ringkas (hindari menyimpan playback/track raksasa × ribuan run → ledakan disk).
function trimResult(out) {
  const op = out?.layer2?.operability || null;
  return {
    runId: out?.runId || null,
    layersExecuted: out?.layersExecuted || [],
    layer1: out?.layer1 ? {
      shortlist: out.layer1.shortlist, infraPlan: out.layer1.infraPlan,
      criticalPoints: out.layer1.criticalPoints, configVersion: out.layer1.configVersion,
    } : null,
    layer2: op ? {
      selectedVessel: op.selectedVessel, passedVessels: op.passedVessels,
      candidatesTested: op.candidatesTested, candidatesAvailable: op.candidatesAvailable,
      serviceLevelTarget: op.serviceLevelTarget, horizon: op.horizon, error: op.error || null,
      comparison: op.comparison, // ringkas per kapal (SL, fill, reroute, shelter, $/MMBtu) — tanpa track/playback
      // sim per kapal distrip: buang playback/track yang besar, simpan metrik numerik
      results: (op.results || []).map((r) => ({ vessel: r.vessel, status: r.status, error: r.error, sim: stripSim(r.sim), stress: stripSim(r.stress) })),
    } : null,
    layer3: out?.layer3 ? {
      ranking: out.layer3.ranking || out.layer3.lcos || null, metrics: out.layer3.metrics || null,
    } : null,
  };
}
function stripSim(s) {
  if (!s) return null;
  const { playback, tomCalls, vwrmLegs, cargo, ...rest } = s; // buang deret per kunjungan/leg/3 jam yang besar
  if (rest.idle) rest.idle = { ...rest.idle, events: undefined };
  if (Array.isArray(rest.sites)) rest.sites = rest.sites.map((x) => ({ ...x, daily: undefined }));
  return rest;
}

// #6 — Emitter JSONL SKEMA-LAYER1: satu baris per kapal kandidat, kunci IDENTIK dengan
// Sensitivitas_Layer1/data/results_v2.jsonl, supaya generator Python L1 (04_analyze + 05_build_charts)
// bisa langsung menghasilkan dashboard sensitivitas bergaya L1 di atas hasil Layer 2.
// Field khusus-L1 yang tak ada padanannya di L2 (mis. CRF memo, spot charter) diisi null (null-safe di Python).
function pickN(...vals) { for (const v of vals) { if (v != null && v !== '' && !Number.isNaN(Number(v))) return Number(v); } return null; }

// --- Metrik jaringan (R_D, MST, jarak sumber) dari koordinat out.layer1.locations ---------------------------
// Engine Layer 1 TIDAK mengembalikan networkMetrics, sehingga rdMstRatio/demandWeightedDistNm selalu null di
// emitter (Peta Fase 1 & 2 kosong). Dihitung di sini via great-circle (haversine, konsisten dgn supplychainEngine).
function _haversineNm(lat1, lon1, lat2, lon2) {
  const R_km = 6371, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return (R_km * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))) / 1.852; // 1 NM = 1.852 km
}
function _mstTotalNm(pts) { // Prim MST atas simpul tujuan (NM); 0/1 simpul → 0
  const n = pts.length;
  if (n < 2) return 0;
  const inTree = new Array(n).fill(false), minEdge = new Array(n).fill(Infinity);
  minEdge[0] = 0; let total = 0;
  for (let k = 0; k < n; k++) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!inTree[i] && (u === -1 || minEdge[i] < minEdge[u])) u = i;
    if (u === -1 || !Number.isFinite(minEdge[u])) break;
    inTree[u] = true; total += minEdge[u];
    for (let v = 0; v < n; v++) if (!inTree[v]) {
      const d = _haversineNm(pts[u].lat, pts[u].lon, pts[v].lat, pts[v].lon);
      if (d < minEdge[v]) minEdge[v] = d;
    }
  }
  return total;
}
function computeNetworkMetrics(out, c) {
  const locs = out?.layer1?.locations || [];
  const valid = locs
    .map((l) => ({ name: l.name, lat: Number(l.latitude), lon: Number(l.longitude), type: l.type }))
    .filter((l) => Number.isFinite(l.lat) && Number.isFinite(l.lon));
  if (valid.length < 2) return {};
  let src = valid.find((l) => l.name === c.terminalName);
  if (!src) { const t = locs.find((l) => /terminal|source|origin/i.test(String(l.type || ''))); src = (t && valid.find((l) => l.name === t.name)) || valid[0]; }
  const nodes = valid.filter((l) => l.name !== src.name);
  if (!nodes.length) return {};
  const demand = c.demandBbtud || {};
  const sourceDistByLoc = {};
  let wNum = 0, wDen = 0;
  for (const nd of nodes) {
    const d = _haversineNm(src.lat, src.lon, nd.lat, nd.lon);
    sourceDistByLoc[nd.name] = +d.toFixed(2);
    const w = Math.max(0, Number(demand[nd.name]) || 0);
    wNum += w * d; wDen += w;
  }
  const demandWeightedDistNm = wDen > 0 ? wNum / wDen : nodes.reduce((a, nd) => a + sourceDistByLoc[nd.name], 0) / nodes.length;
  const mstNm = _mstTotalNm(nodes);
  let maxInter = 0;
  for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
    const d = _haversineNm(nodes[i].lat, nodes[i].lon, nodes[j].lat, nodes[j].lon);
    if (d > maxInter) maxInter = d;
  }
  const rdMstRatio = demandWeightedDistNm > 0 ? mstNm / demandWeightedDistNm : null;
  return {
    sourceDistByLoc,
    mstNm: +mstNm.toFixed(2),
    demandWeightedDistNm: +demandWeightedDistNm.toFixed(2),
    maxInterDemandNm: +maxInter.toFixed(2),
    rdMstRatio: rdMstRatio != null ? +rdMstRatio.toFixed(4) : null,
    basis: 'great-circle-haversine(out.layer1.locations)',
  };
}

// --- Ringkasan kebijakan Receiving RC-S1..S4 vs RC-S0 (endogenous) dari out.layer1.infraPlan -----------------
// RC-Sk = semua lokasi dipaksa RC-k (biaya receiving tahunan dijumlah); RC-S0 = tiap lokasi pilih RC termurah.
// Unit USD/MMBTU = annual / (bbtud·1000·365). Biaya receiving = pembeda kebijakan (shipping ~sama antar RC).
function computeRcSummary(out, c, bbtud) {
  const infra = out?.layer1?.infraPlan || [];
  if (!infra.length) return { rcPolicy: 'RC-S0', rcPrimarySelected: null, rcSummaryJson: null };
  const RC_IDS = ['RC-1', 'RC-2', 'RC-3', 'RC-4'];
  const denom = Math.max(1, (Number(bbtud) || 0) * 1000 * 365);
  const policyAnnual = {}, policyFeasible = {};
  for (const id of RC_IDS) { policyAnnual[id] = 0; policyFeasible[id] = true; }
  let endoAnnual = 0, endoOk = true;
  const perLocation = [];
  for (const s of infra) {
    const opts = Array.isArray(s.options) ? s.options : [];
    const byRc = new Map(opts.map((o) => [o.rc, o]));
    for (const id of RC_IDS) {
      const o = byRc.get(id);
      if (!o || o.feasible === false || o.annualUsd == null) policyFeasible[id] = false;
      else policyAnnual[id] += Number(o.annualUsd) || 0;
    }
    const chosen = s.rc && byRc.get(s.rc);
    let chosenAnnual = (chosen && chosen.annualUsd != null) ? Number(chosen.annualUsd) : NaN;
    if (!Number.isFinite(chosenAnnual)) {
      const feas = opts.filter((o) => o.feasible !== false && o.annualUsd != null).map((o) => Number(o.annualUsd));
      chosenAnnual = feas.length ? Math.min(...feas) : NaN;
    }
    if (Number.isFinite(chosenAnnual)) endoAnnual += chosenAnnual; else endoOk = false;
    perLocation.push({ location: s.name, recommendedRc: s.rc || null, hasRcSwitchOverRc1: !!(s.rc && s.rc !== 'RC-1') });
  }
  const unit = (annual, ok) => (ok && Number.isFinite(annual)) ? +(annual / denom).toFixed(4) : null;
  const policyUnitCostSL = {
    'RC-S1': unit(policyAnnual['RC-1'], policyFeasible['RC-1']),
    'RC-S2': unit(policyAnnual['RC-2'], policyFeasible['RC-2']),
    'RC-S3': unit(policyAnnual['RC-3'], policyFeasible['RC-3']),
    'RC-S4': unit(policyAnnual['RC-4'], policyFeasible['RC-4']),
    'RC-S0': unit(endoAnnual, endoOk),
  };
  let best = null;
  for (const id of RC_IDS) { if (policyFeasible[id] && (best === null || policyAnnual[id] < policyAnnual[best])) best = id; }
  return {
    rcPolicy: 'RC-S0',
    rcPrimarySelected: best, // "RC-1".."RC-4" | null
    rcSummaryJson: { policyUnitCostSL, perLocation, hasRcSwitchOverRc1: perLocation.some((p) => p.hasRcSwitchOverRc1) },
  };
}

// --- Ketahanan tangki (hari) = volume kerja ÷ demand harian; rumus sama dengan supplychainEngine (fillPct − unpumpPct) ---
function computeAutonomyDays(sim, c) {
  const { tankTotalM3, tankCoverDays } = weatherImpact(sim);
  if (!(tankCoverDays > 0)) return { totalStorageM3: tankTotalM3, autonomyDays: null, autonomyToRtd: null };
  const p = c.baseParams || {};
  let fillPct = Number(p.filling_pct); if (fillPct > 1) fillPct /= 100; if (!(fillPct > 0)) fillPct = 0.98;
  let unpump = Number(p.unpumpable_pct); if (unpump > 1) unpump /= 100; if (!(unpump >= 0)) unpump = 0.05;
  const autonomyDays = tankCoverDays * Math.max(0.05, fillPct - unpump);
  const rtd = sim.bindingActualCycleH > 0 ? sim.bindingActualCycleH / 24 : null;
  return { totalStorageM3: tankTotalM3, autonomyDays: +autonomyDays.toFixed(2), autonomyToRtd: rtd ? +(autonomyDays / rtd).toFixed(3) : null };
}

// --- Service Level vs Availability ------------------------------------------------------------------------
// LULUS Layer 2 diputuskan atas sim.serviceLevel = service level lokasi terendah (energi terlayani ÷ demand per lokasi).
// supplyAvailability (1 − jam stockout/jam horizon) dikeluarkan terpisah.
function siteSlPct(sim, l2) {
  return pickN(
    sim?.serviceLevel != null ? sim.serviceLevel * 100 : null,
    l2?.serviceLevel != null ? l2.serviceLevel * 100 : null,
  );
}
function availabilityPct(sim, l2) {
  return pickN(
    sim?.kpi?.supplyAvailability != null ? sim.kpi.supplyAvailability * 100 : null,
    sim?.serviceLevel != null ? sim.serviceLevel * 100 : null,
    sim?.serviceLevelMin != null ? sim.serviceLevelMin * 100 : null,
    l2?.serviceLevel != null ? l2.serviceLevel * 100 : null,
  );
}

function buildL1SchemaRecords(out, c) {
  const op = out?.layer2?.operability || null;
  if (!op) return [];
  const cmpByV = new Map((op.comparison || []).map((r) => [r.vessel, r]));
  let nm = out?.layer1?.networkMetrics || out?.layer1?.infraPlan?.networkMetrics || {};
  if (!nm || !Object.keys(nm).length || nm.rdMstRatio == null) nm = computeNetworkMetrics(out, c);
  const classBase = OUTPUT_CLASS[c.topology] || c.topology;
  const bbtud = +totalBbtudOf(c).toFixed(3);
  const mmscfd = Object.values(c.demandMmscfd || {}).reduce((a, b) => a + b, 0);
  const rcInfo = computeRcSummary(out, c, bbtud); // ringkasan RC per-run (sama utk semua kandidat scenario)
  const rcSummaryStr = rcInfo.rcSummaryJson ? JSON.stringify(rcInfo.rcSummaryJson) : null;
  const nowIso = new Date().toISOString();
  // #1 — sebab kegagalan agar tervisualisasi (status != 'OK' → tak di-ranking L1 analyze, tapi tetap tersimpan).
  const REASON = {
    L2_PASS: 'None',
    L2_FAIL_SL: 'Service level di bawah target',
    L2_FAIL_TOM: 'Port call gagal (operabilitas maritim TOM/VWRM)',
    L2_FAIL_COMPAT: 'Inkompatibel kapal↔jetty/FSRU',
    L2_FAIL_TANK: 'Tangki kapal habis menguap',
    L2_NO_SL: 'Service level tidak tersedia',
    L2_ERROR: 'Error eksekusi kandidat',
  };
  return (op.results || []).map((r) => {
    const sim = r.sim || {};
    const cmp = cmpByV.get(r.vessel) || {};
    const l2 = cmp.l2 || {};
    const t3 = sim.toLayer3 || {};
    const nV = pickN(sim.numVessels, sim.fleetSize);
    const slPct = siteSlPct(sim, l2);             // KPI kelulusan (lokasi terendah)
    const availPct = availabilityPct(sim, l2);    // ketersediaan min-lokasi (jam non-stockout) — pendamping
    const slTargetPct = pickN(
      sim.serviceLevelTarget != null ? sim.serviceLevelTarget * 100 : null,
      op.serviceLevelTarget != null ? op.serviceLevelTarget * 100 : null,
    );
    // fstat OTORITATIF dari engine (sim.pass/passReasons), sama seperti funnel broad-pool.
    const fstat = r.error ? 'L2_ERROR' : funnelStatus(sim, l2.status);
    // status 'OK' HANYA bila benar lolos L2; selain itu simpan kode sebab → baris gagal tetap ada di Master_All_Runs.
    const status = fstat === 'L2_PASS' ? 'OK' : fstat;
    const auto = computeAutonomyDays(sim, c);
    return {
      id: null,
      runUid: `${c.scenarioId}::${c.topology}::${r.vessel}`,
      versionTag: 'l2', logicVersion: c.logicVersion,
      scenarioId: c.scenarioId,
      blok: 'L2 Sweep Sensitivitas',
      subEksperimen: `${classBase} · demand ${c.demandPct}%`,
      kasta: classBase,
      region: c.scopeId || c.groupLabel || null,
      terminal: c.terminalName,
      numNodes: (c.locations || []).length,
      profilDemandId: `${c.demandPct}% demand · cuaca ${c.year}`,
      totalBbtud: bbtud,
      totalMmscfd: +mmscfd.toFixed(3),
      methodInput: c.topology,
      numVesselsInput: nV,
      outputClass: nV ? `${classBase}-${nV}V` : classBase,
      tipeInputLayer1: 'NATIVE_UI_L2',
      status,
      funnelStatus: fstat,
      errorMessage: r.error ? String(r.error) : (REASON[fstat] || 'None'),
      runtimeMs: null,
      // Objek comparison[].l2 TIDAK punya `costUsdMmbtu`; biaya sistem = costUsdMmbtuActual (rekonsiliasi L2-16)
      // atau costUsdMmbtuIndicative (sebelum rekonsiliasi). Fallback ke lcos toLayer3/sim lalu biaya L1 (screening)
      // agar logisticsCostSL TIDAK pernah null untuk run OK (dulu salah baca `costUsdMmbtu` → null → semua INFEASIBLE).
      logisticsCostSL: pickN(l2.costUsdMmbtuActual, l2.costUsdMmbtuIndicative, l2.costUsdMmbtu, t3.lcosUsdPerMmbtu, sim.lcosUsdPerMmbtu, (cmp.l1 || {}).costUsdMmbtu),
      logisticsCostCRF: pickN(l2.costCrfUsdMmbtu, sim.lcosCrfUsdPerMmbtu),
      totalCapexUsd: pickN(t3.capexUsd, l2.capexUsd, sim.capexUsd),
      totalOpexUsd: pickN(t3.opexUsdYr, l2.opexUsdYr, sim.opexUsdYr),
      annualizedCostUsd: pickN(t3.annualUsd, l2.annualUsd, sim.annualUsd),
      annualMmbtu: pickN(t3.deliveredMmbtu, sim.emissionParams?.deliveredMmbtu),
      spotCharterUsd: pickN(sim.spotCharterUsd),
      rtdDays: pickN(sim.rtdDays, sim.rtd, sim.bindingActualCycleH != null ? sim.bindingActualCycleH / 24 : null),
      voyagesPerYear: pickN(sim.voyagesPerYear, sim.trips),
      fleetUtilizationPct: pickN(
        sim.fleetUtilisation != null ? sim.fleetUtilisation * 100 : null,
        sim.fleetUtilizationPct,
        sim.weatherRates?.utilizationPct,
      ),
      serviceLevelPct: slPct,
      supplyAvailabilityPct: availPct,
      serviceLevelTargetPct: slTargetPct,
      weatherDowntimeHrs: pickN(sim.weatherDowntimeH),
      // jumlah jam blackout semua lokasi (dulu salah terisi jam downtime cuaca kapal)
      blackoutHours: pickN(sim.losses?.blackout.siteHours, sim.sites?.length ? sim.sites.reduce((a, x) => a + (Number(x.stockoutH) || 0), 0) : null),
      deficitVolM3: pickN(sim.kpi?.unservedEnergyM3, sim.unmetM3, sim.deficitVolM3),
      selectedVessels: r.vessel || null,
      selectedHub: sim.hub?.name || null,
      winningTankStrategy: sim.tankStrategy || null,
      totalStorageM3: auto.totalStorageM3,
      bathyEngine: c.baseParams?.bathyEngine || 'batnas',
      bottomType: c.baseParams?.bottomType || null,
      siteCondition: c.baseParams?.siteWeatherEnabled === false ? 'OFF' : 'ON',
      riskMode: 'OFF',
      maintRelief: null,
      initialTankMode: null,
      rcPolicy: rcInfo.rcPolicy,
      rcPrimarySelected: rcInfo.rcPrimarySelected,
      rcSummaryJson: rcSummaryStr,
      mstNm: pickN(nm.mstNm, sim.mstNm),
      demandWeightedDistNm: pickN(nm.demandWeightedDistNm, sim.demandWeightedDistNm),
      rdMstRatio: pickN(nm.rdMstRatio),
      storageAutonomyDays: auto.autonomyDays,
      autonomyToRtdRatio: auto.autonomyToRtd,
      networkMetricsJson: Object.keys(nm).length ? JSON.stringify(nm) : null,
      // DULU: JSON.stringify(stripSim(sim)) → embed seluruh sim (deret waktu per-3-jam setahun) ~215KB/baris
      // → results_l2 agregat >512MB (ERR_STRING_TOO_LONG) & TIDAK dipakai Python 04/05. Provenans penuh tetap di result.json.
      fullMetricsJson: null,
      updatedAt: nowIso,
    };
  });
}

async function runCombo(dir) {
  const t0 = Date.now();
  const combo = JSON.parse(fs.readFileSync(path.join(dir, 'combo.json'), 'utf8'));
  const { runLayers } = require('../services/supplychainLayers');
  const body = buildBody(combo);
  let out = null, kpi = null, err = null;
  try {
    combo.demandMmscfd = body.demand;
    out = await runLayers(2, body, { headless: true });
    kpi = extractKpi(out);
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(trimResult(out), null, 2));
    // Rule 1+2+3: broad pool funnel per kapal kandidat (join keys + status tegas) → funnel.jsonl
    try {
      const funnel = extractFunnel(out, combo);
      if (funnel.length) fs.writeFileSync(path.join(dir, 'funnel.jsonl'), funnel.map((x) => JSON.stringify(x)).join('\n') + '\n');
      const fc = funnel.reduce((a, f) => { a.funnelPool++; a[f.funnelStatus] = (a[f.funnelStatus] || 0) + 1; return a; }, { funnelPool: 0 });
      kpi = {
        ...kpi, scenarioId: combo.scenarioId, outputClass: OUTPUT_CLASS[combo.topology] || combo.topology,
        funnelPool: fc.funnelPool, l2Pass: fc.L2_PASS || 0, l2FailSL: fc.L2_FAIL_SL || 0,
        l2FailTOM: fc.L2_FAIL_TOM || 0, l2FailCompat: fc.L2_FAIL_COMPAT || 0, l2FailTank: fc.L2_FAIL_TANK || 0, l2Err: fc.L2_ERROR || 0,
      };
    } catch (e) { fs.writeFileSync(path.join(dir, 'funnel-error.txt'), String(e.stack || e)); }
    // #6: JSONL skema-Layer1 (satu baris per kapal) → l1schema.jsonl (diagregasi sweep jadi results_l2.jsonl)
    try {
      const l1recs = buildL1SchemaRecords(out, combo);
      if (l1recs.length) fs.writeFileSync(path.join(dir, 'l1schema.jsonl'), l1recs.map((x) => JSON.stringify(x)).join('\n') + '\n');
    } catch (e) { fs.writeFileSync(path.join(dir, 'l1schema-error.txt'), String(e.stack || e)); }
    // Log Layer 2 (teks terminal) — best-effort
    try {
      const L2LOG = require('../services/layered/layer2Log');
      const txt = L2LOG.text(out.runId);
      if (txt) fs.writeFileSync(path.join(dir, 'layer2-log.txt'), txt);
    } catch (e) { /* abaikan */ }
    // Excel kapal terpilih — best-effort (bisa dimatikan via combo.noExcel)
    if (!combo.noExcel) {
      try {
        const X = require('../services/layered/layer2Excel');
        const vessel = out?.layer2?.operability?.selectedVessel || null;
        const xl = await X.generateLayer2Excel(out.runId, vessel || undefined);
        if (xl && xl.buffer) fs.writeFileSync(path.join(dir, xl.filename || `layer2-${(vessel || 'kapal').replace(/[^\w.-]+/g, '_')}.xlsx`), xl.buffer);
      } catch (e) { fs.writeFileSync(path.join(dir, 'excel-error.txt'), String(e.message || e)); }
    }
  } catch (e) {
    err = e;
    const sc = e && e.statusCode;
    const msg = String(e.message || e);
    // Bedakan HASIL BISNIS DETERMINISTIK (infeasible) dari CRASH transient:
    //  - 4xx dari engine (mis. supplychainLayers 422 "tidak ada kandidat layak") ATAU pesan screening infeasible
    //    = hasil sah & pasti berulang → status NO_CANDIDATE, exit 0, TIDAK di-retry / TIDAK diulang saat resume.
    //  - selain itu (koneksi DB, OOM, timeout, bug) = RUN_ERROR, exit 1 → benchmarkSweep retry.
    const infeasible = (typeof sc === 'number' && sc >= 400 && sc < 500) ||
      /tidak ada kandidat|tidak ada skenario layak|memenuhi kendala screening/i.test(msg);
    kpi = { status: infeasible ? 'NO_CANDIDATE' : 'RUN_ERROR', statusCode: (typeof sc === 'number' ? sc : null), error: msg };
    fs.writeFileSync(path.join(dir, infeasible ? 'infeasible.txt' : 'error.txt'), (e && e.stack) ? e.stack : String(e));
  }
  try { fs.rmSync(LOG_TMP, { recursive: true, force: true }); } catch (_) { /* dibersihkan pada kombinasi berikutnya */ }
  const durationS = +((Date.now() - t0) / 1000).toFixed(1);
  const line = { comboKey: combo.comboKey, logicVersion: combo.logicVersion, durationS, ...kpi };
  fs.writeFileSync(path.join(dir, 'kpi.json'), JSON.stringify(line, null, 2));
  return line;
}

// Log engine tidak ditampilkan; 300 baris terakhir disimpan ke stdout.log hanya bila kombinasi galat.
const lastLines = [];
const print = console.log.bind(console);
function silence() {
  const keep = (...a) => { lastLines.push(a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.stack : (() => { try { return JSON.stringify(x); } catch (_) { return String(x); } })())).join(' ')); if (lastLines.length > 300) lastLines.shift(); };
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) console[k] = keep;
}
async function runLogged(dir) {
  lastLines.length = 0;
  const line = await runCombo(dir);
  const f = path.join(dir, 'stdout.log');
  if (line.status === 'RUN_ERROR') fs.writeFileSync(f, lastLines.join('\n')); else fs.rmSync(f, { force: true });
  if (global.gc) global.gc();
  return line;
}

silence();
if (WORKER) {
  process.on('message', async ({ dir }) => {
    let kpi;
    try { kpi = await runLogged(dir); } catch (e) { kpi = { status: 'RUN_ERROR', error: String(e.stack || e) }; }
    process.send({ kpi, rssMb: Math.round(process.memoryUsage().rss / 1048576) });
  });
  process.on('disconnect', () => process.exit(0));
} else {
  (async () => {
    let bad = false;
    for (const d of DIRS) { const k = await runLogged(d); bad = bad || k.status === 'RUN_ERROR'; print(`KPI ${JSON.stringify(k)}`); }
    process.exit(bad ? 1 : 0);
  })().catch((e) => { print('FATAL', e && e.stack ? e.stack : e); process.exit(3); });
}
