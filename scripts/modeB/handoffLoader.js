'use strict';
/**
 * MODE B — Loader & parser Paket Handoff Sensitivitas Layer 1 V2 (results_v2.jsonl).
 *
 * Membaca output BERSIH Code Layer 1 Rev.9.2.2 (TIDAK menjalankan ulang engine L1) dan mengubah tiap run
 * menjadi "kontrak L2" kanonik: terminal, demand per-lokasi (BBTUD), timeHorizon, params dasar, armada
 * heterogen per partisi rute (fleetPartitions), hub (H&S), mapping RC→transfer envelope, initialFillPct dari
 * initialTankMode, dan BASELINE L1 (biaya SL/CRF, SL energi, rtd, dll) untuk Zero-Deviation Acceptance Test (§5).
 *
 * Referensi kontrak: PANDUAN_ZERO_DEVIASI_LAYER1_REV922_KE_LAYER2 §4.1.
 * Dipakai oleh: scripts/modeBInspect.js (inspeksi) dan (menyusul) adapter sim + acceptance harness.
 *
 * CATATAN: tangki per-lokasi TIDAK tersedia eksplisit di handoff (hanya totalStorageM3 agregat + gross_storage_pct);
 * nilai per-lokasi di-resim terpisah (utils/tankSimulationCore.js) pada tahap injeksi, bukan di loader ini.
 */
const fs = require('fs');
const readline = require('readline');
const path = require('path');

const DEFAULT_PATH = path.resolve(__dirname, '..', '..', '..', 'Sensitivitas_Layer1_V2_ke_Layer2', 'data', 'results_v2.jsonl');

const J = (x) => (typeof x === 'string' ? (() => { try { return JSON.parse(x || 'null'); } catch (_) { return null; } })() : x);
const num = (v) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));

// RC → transfer envelope TOM (§3 item 16/20). RC-1 Onshore & RC-3 FSRU+Trestle = jetty; RC-2 FSU & RC-4 subsea = STS.
function rcToTransferMode(rc) {
  const s = String(rc || '').toUpperCase().replace(/\s/g, '');
  if (s === 'RC-2' || s === 'RC-4') return 'STS_FSU_FSRU';
  return 'JETTY_MLA'; // RC-1, RC-3, dan default
}

// initialTankMode (§3 item 5) → fraksi isi tangki awal. steady_state=50%, startup=0%.
function initialTankModeToFill(mode) {
  const s = String(mode || '').toLowerCase();
  // Urutan penting: cek steady/50pct DULU ("50pct" mengandung substring "0pct").
  if (s.includes('steady') || s.includes('50pct')) return 0.5;
  if (s.includes('startup') || /(?:^|[_-])0pct/.test(s) || s.includes('cold')) return 0.0;
  return null; // tak dikenal → biarkan pemanggil memutuskan (jangan diam-diam 0.98)
}

// maintRelief "10d_relief_vessel_2x" / "10d_deficit" → { days, mode, multiplier } (§3 item 10).
function parseMaintRelief(s) {
  const str = String(s || '').toLowerCase();
  const days = (str.match(/(\d+)\s*d/) || [])[1];
  const mult = (str.match(/relief_vessel_(\d+(?:\.\d+)?)x/) || [])[1];
  const mode = str.includes('relief_vessel') ? 'relief_vessel' : 'deficit';
  return { days: days != null ? Number(days) : null, mode, multiplier: mult != null ? Number(mult) : null };
}

// selectedVessels: "[K1] KAGUYA + [K2] Oizmendi + ..." → { 1:'KAGUYA', 2:'Oizmendi', ... }
function parseSelectedVessels(s) {
  const map = {};
  if (!s || typeof s !== 'string') return map;
  for (const part of s.split(' + ')) {
    const m = part.match(/^\s*\[K(\d+)\]\s*(.+?)\s*$/);
    if (m) map[Number(m[1])] = m[2].trim();
  }
  return map;
}

// H&S selectedVessels: "KAGUYA (M) + KAGUYA (F1) + KAGUYA (F2)" → { mother, feeders:[...], feederCount }.
// (M)/(Mother) = kapal mother (terminal⇄hub); (F#) = feeder (hub⇄satelit). Dipakai adapter H&S (cfg.hub).
function parseHubFleet(s) {
  const str = String(s || '');
  let mother = null; const feeders = [];
  for (const part of str.split(' + ')) {
    const m = part.match(/^\s*(.+?)\s*\((?:M|Mother)\)\s*$/i);
    const f = part.match(/^\s*(.+?)\s*\(F\d*\)\s*$/i);
    if (m) mother = m[1].trim();
    else if (f) feeders.push(f[1].trim());
  }
  return { mother, feeders, feederCount: feeders.length || null };
}

// fullMetricsJson.rute: "[K1] Terminal - Stop - Terminal | [K2] Terminal - A - B - Terminal | ..."
// → stops per partisi, divalidasi terhadap daftar lokasi kanonik (names bisa mengandung tanda '-' internal).
function parseRoutePartitions(ruteStr, locations, terminal) {
  const out = [];
  if (!ruteStr || typeof ruteStr !== 'string') return out;
  const locSet = new Set((locations || []).map((x) => String(x)));
  for (const seg of ruteStr.split(' | ')) {
    const m = seg.match(/^\s*\[K(\d+)\]\s*(.+?)\s*$/);
    if (!m) continue;
    const idx = Number(m[1]);
    // Pecah pada ' - ' lalu saring token yang BENAR lokasi penerima (robust thd nama ber-'-').
    const tokens = m[2].split(' - ').map((t) => t.trim());
    const stops = tokens.filter((t) => locSet.has(t) && t !== terminal);
    out.push({ k: idx, stops: [...new Set(stops)] });
  }
  return out.sort((a, b) => a.k - b.k);
}

/** Gabungkan vessel map + route partitions → fleetPartitions: [{ vessel, stops, count }]. */
function buildFleetPartitions(vesselMap, routeParts) {
  return routeParts.map((rp) => ({ vessel: vesselMap[rp.k] || null, stops: rp.stops, count: 1 }))
    .filter((p) => p.vessel);
}

/**
 * Ubah satu baris run V2 → kontrak L2 kanonik (§4.1). Hanya field yang dibutuhkan adapter/acceptance.
 */
function parseContract(run) {
  if (!run) return null;
  const inp = J(run.inputSummaryJson) || {};
  const fm = J(run.fullMetricsJson) || {};
  const nmj = J(run.networkMetricsJson) || {};
  const acj = J(run.activeConstraintsJson) || {};
  const params = inp.params || {};
  const locations = Array.isArray(inp.locations) ? inp.locations : [];
  const demandBbtud = inp.demandBbtud || {};
  const vesselMap = parseSelectedVessels(run.selectedVessels);
  const routeParts = parseRoutePartitions(fm.rute, locations, run.terminal);
  const fleetPartitions = buildFleetPartitions(vesselMap, routeParts);
  const maint = parseMaintRelief(run.maintRelief);
  return {
    // identitas & join keys (§4.1)
    runUid: run.runUid, scenarioId: run.scenarioId, versionTag: run.versionTag || 'v2',
    outputClass: run.outputClass, methodInput: run.methodInput, region: run.region,
    numNodes: num(run.numNodes), numVesselsInput: num(run.numVesselsInput),
    // konteks jaringan
    terminal: run.terminal, locations, demandBbtud,
    totalBbtud: num(run.totalBbtud), totalMmscfd: num(run.totalMmscfd),
    // waktu & params dasar (§3 item 1,2,5,6,7,10,11)
    timeHorizon: inp.timeHorizon || null,
    params: {
      filling_pct: num(params.filling_pct), unpumpable_pct: num(params.unpumpable_pct),
      maintenance_days: num(params.maintenance_days), maintenance_replacement_mode: params.maintenance_replacement_mode || maint.mode,
      initial_inventory_mode: params.initial_inventory_mode || null, gross_storage_pct: num(params.gross_storage_pct),
      spot_charter_multiplier: num(params.spot_charter_multiplier) ?? maint.multiplier,
      harga_lng_unit: params.harga_lng_unit || null, harga_lng: num(params.harga_lng), harga_bbm: num(params.harga_bbm),
      bog_pct: num(params.bog_pct), analysis_year: num(params.analysis_year),
      // §3 item 7: handoff V2 TIDAK set storage_bor → BOR tangki darat OFF di L1. Jaga OFF di L2 kalibrasi.
      storage_bor_pct_day: num(params.storage_bor_pct_day) ?? 0,
    },
    // armada heterogen & hub (§3 item 8,9)
    fleetPartitions, selectedVesselsRaw: run.selectedVessels || null, ruteRaw: fm.rute || null,
    selectedHub: run.selectedHub || null, hubFleet: parseHubFleet(run.selectedVessels),
    // mapping operasional (§3 item 5,16,20)
    initialTankMode: run.initialTankMode || null, initialFillPct: initialTankModeToFill(run.initialTankMode),
    maintRelief: maint, rcPrimarySelected: run.rcPrimarySelected || null, transferMode: rcToTransferMode(run.rcPrimarySelected),
    // sizing (per-lokasi di-resim terpisah; agregat tersedia)
    totalStorageM3: num(run.totalStorageM3), winningTankStrategy: run.winningTankStrategy || null,
    // JARAK A* L1 (zero-deviation §3 item 15): sourceDistByLoc = jarak A* satu-arah terminal→tiap spoke (NM),
    // DIPAKAI LANGSUNG oleh adapter sebagai leg terminal↔spoke (Direct Ingest — TIDAK dihitung ulang).
    // actualRouteTotalNm = total seluruh leg (lintas kapal) → anchor loop milk-run/feeder.
    networkMetrics: {
      sourceDistByLoc: nmj.sourceDistByLoc || {},
      actualRouteTotalNm: num(nmj.actualRouteTotalNm),
      mstNm: num(nmj.mstNm), demandWeightedDistNm: num(nmj.demandWeightedDistNm), maxInterDemandNm: num(nmj.maxInterDemandNm),
    },
    // Parameter routing A* L1 (untuk rebuild cache batnas yang BIT-IDENTIK bila diperlukan leg antar-spoke eksak).
    bathyEngine: run.bathyEngine || null, bottomType: run.bottomType || null,
    strukturLaut: inp.strukturLaut || null, vesselDraftM: num(acj.vesselDraftM),
    // BASELINE L1 untuk acceptance gate (§5)
    baseline: {
      logisticsCostSL: num(run.logisticsCostSL), logisticsCostCRF: num(run.logisticsCostCRF),
      deliveredUnitCostSL: num(run.deliveredUnitCostSL),
      serviceLevelEnergyPct: num(run.serviceLevelEnergyPct), serviceLevelPct: num(run.serviceLevelPct),
      servedMmbtu: num(run.servedMmbtu), targetMmbtu: num(run.targetMmbtu), unservedMmbtu: num(run.unservedMmbtu),
      annualMmbtu: num(run.annualMmbtu), rtdDays: num(run.rtdDays), voyagesPerYear: num(run.voyagesPerYear),
      vesselAvailabilityPct: num(run.vesselAvailabilityPct), fleetUtilizationPct: num(run.fleetUtilizationPct),
      blackoutHours: num(run.blackoutHours), deficitVolM3: num(run.deficitVolM3),
      designUnitCostUsdMmbtu: num(fm.designUnitCostUsdMmbtu), actualServedUnitCostUsdMmbtu: num(fm.actualServedUnitCostUsdMmbtu),
    },
  };
}

/** Stream seluruh baris JSONL; panggil onRun(run, lineNo). Hemat memori untuk file ~30MB. */
function streamRuns(filePath, onRun) {
  const fp = filePath || DEFAULT_PATH;
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(fp)) return reject(new Error(`results_v2.jsonl tidak ditemukan: ${fp}`));
    const rl = readline.createInterface({ input: fs.createReadStream(fp) });
    let lineNo = 0, ok = 0, total = 0;
    rl.on('line', (line) => {
      const s = line.trim(); lineNo++; if (!s) return;
      let r; try { r = JSON.parse(s); } catch (_) { return; }
      total++; if (r.status === 'OK') ok++;
      try { onRun(r, lineNo); } catch (e) { /* biarkan pemanggil tangani per-run */ }
    });
    rl.on('close', () => resolve({ lineNo, total, ok }));
    rl.on('error', reject);
  });
}

/** Index ringan untuk pelistingan (tanpa menyimpan blob JSON besar). */
async function buildIndex(filePath, { okOnly = true } = {}) {
  const idx = [];
  const stats = await streamRuns(filePath, (r) => {
    if (okOnly && r.status !== 'OK') return;
    idx.push({
      runUid: r.runUid, scenarioId: r.scenarioId, outputClass: r.outputClass, status: r.status,
      terminal: r.terminal, region: r.region, numNodes: num(r.numNodes),
      serviceLevelEnergyPct: num(r.serviceLevelEnergyPct), logisticsCostSL: num(r.logisticsCostSL),
    });
  });
  return { idx, stats };
}

/** Ambil satu run (parsed contract) berdasarkan runUid atau scenarioId (run pertama yang cocok). */
async function getContract(filePath, { runUid = null, scenarioId = null } = {}) {
  let hit = null;
  await streamRuns(filePath, (r) => {
    if (hit) return;
    if (runUid && r.runUid === runUid) hit = r;
    else if (!runUid && scenarioId && r.scenarioId === scenarioId && r.status === 'OK') hit = r;
  });
  return hit ? parseContract(hit) : null;
}

module.exports = {
  DEFAULT_PATH, streamRuns, buildIndex, getContract, parseContract,
  rcToTransferMode, initialTankModeToFill, parseMaintRelief, parseSelectedVessels, parseRoutePartitions, buildFleetPartitions, parseHubFleet,
};
