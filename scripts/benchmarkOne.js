'use strict';
/**
 * Worker SATU kombinasi benchmark (dipanggil child-process oleh benchmarkSweep.js).
 * Menjalankan Layer 1→2→3 penuh untuk satu (sumber × tujuan × topologi × demand × tahun cuaca),
 * lalu menyimpan: result.json (ringkas), layer2-log.txt, dan Excel per kapal terpilih.
 * Mencetak satu baris "KPI {json}" ke stdout agar orchestrator bisa menyusun ringkasan.
 *
 * Pemakaian: node scripts/benchmarkOne.js <folderKombinasi>
 *   folder harus berisi combo.json (ditulis oleh orchestrator).
 *
 * Isolasi proses: tiap kombinasi dapat memori bersih; crash/OOM satu kombinasi tidak menjatuhkan seluruh sweep.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const dir = process.argv[2];
if (!dir) { console.error('ERR: folder kombinasi tidak diberikan'); process.exit(2); }
const combo = JSON.parse(fs.readFileSync(path.join(dir, 'combo.json'), 'utf8'));

// Bangun body persis seperti yang dikirim FE / dimuat controller dari scenario tersimpan.
// topologyMode (top-level) yang memilih topologi: point-to-point | milk-run | hub-spoke | hybrid.
function buildBody(c) {
  // GHV terminal sumber (BTU/SCF) → BBTUD↔MMSCFD sama persis L1; fallback ke template lalu default engine 1050.
  const heatingValue = c.heatingValue ?? c.baseParams?.heatingValue ?? null;
  // bathyEngine DIPAKSA 'batnas' (bukan default controller 'gebco'): Layer 1 memakai batnas
  // (rebuildRouteCache.js "L1=batnas"), jadi L2 wajib batnas agar routing bit-identik dgn L1
  // DAN agar tidak jatuh ke GEBCO .nc (yang bisa absen di mesin runner). BATNAS mencakup
  // seluruh lokasi RUPTL [lon 90–150, lat −20–20].
  const params = { ...c.baseParams, timeHorizon: c.timeHorizon, weatherEnabled: true, siteWeatherEnabled: true, bathyEngine: 'batnas' };
  if (heatingValue != null) params.heatingValue = heatingValue;
  return {
    terminal: c.terminalName,
    locations: c.locations,
    demand: c.demand,
    params,
    bathyEngine: 'batnas',
    topologyMode: c.topology,
    timeHorizon: c.timeHorizon,
    weatherEnabled: true,
    siteWeatherEnabled: true,
    serviceLevelTarget: c.serviceLevelTarget,
    base_year: c.baseParams.base_year ?? 2022,
    ...(heatingValue != null ? { heatingValue } : {}),
    demandTimeSeries: c.baseParams.demandTimeSeries,
    lngProperties: c.baseParams.lngProperties,
  };
}

// Ambil KPI penting secara defensif dari hasil (bila nama field berubah → '-'; result.json tetap menyimpan detail).
function num(v) { return (v == null || Number.isNaN(Number(v))) ? null : Number(v); }
function pct(v) { return (v == null || Number.isNaN(Number(v))) ? null : +(Number(v) * 100).toFixed(2); }

// Rule 3 (handoff): kunci join L1→L2→L3 + kelas output topologi.
const OUTPUT_CLASS = { 'point-to-point': 'P2P', 'milk-run': 'MR', 'hub-spoke': 'H&S', 'hybrid': 'HYB' };

// Rule 2 (handoff): klasifikasi funnel OTORITATIF dari passReasons engine horizonSimulator
// (pass/passReasons: SERVICE_LEVEL_BELOW_TARGET | COMPATIBILITY_HOLD | PORT_CALL_ABORTED) — bukan tebakan.
function funnelStatus(sim, l2status) {
  if (sim && sim.pass) return 'L2_PASS';
  const R = (sim && sim.passReasons) || [];
  if (R.includes('PORT_CALL_ABORTED')) return 'L2_FAIL_TOM';          // operabilitas maritim/port (TOM/VWRM) menggagalkan port call
  if (R.includes('COMPATIBILITY_HOLD')) return 'L2_FAIL_COMPAT';      // mismatch kapal↔jetty/FSRU
  if (R.includes('SERVICE_LEVEL_BELOW_TARGET')) return 'L2_FAIL_SL';  // service level di bawah target
  if (l2status && /lolos/i.test(l2status)) return 'L2_PASS';
  return 'L2_FAIL_SL';
}

// Rule 1 (handoff): BROAD POOL — satu baris funnel per kapal kandidat yang diuji L2 (bukan hanya pemenang #1).
// Rule 2: baris kandidat yang GUGUR tetap disimpan dengan funnelStatus tegas.
function extractFunnel(out, combo) {
  const op = out?.layer2?.operability || null;
  if (!op) return [];
  const shortlist = out?.layer1?.shortlist || [];
  const rankOf = new Map(shortlist.map((s, i) => [s.vessel, { rank: i + 1, cost: num(s.bestCostUsdMmbtu) }]));
  const cmpByV = new Map((op.comparison || []).map((r) => [r.vessel, r]));
  const targetPct = pct(op.serviceLevelTarget ?? 0.9);
  const classBase = OUTPUT_CLASS[combo.topology] || combo.topology;
  const scenarioId = combo.scenarioId;
  const versionTag = `e${out?.layer1?.configVersion ?? '?'}`;
  return (op.results || []).map((r) => {
    const sim = r.sim || {};
    const cmp = cmpByV.get(r.vessel) || {};
    const nV = num(sim.numVessels ?? sim.fleetSize);
    const outputClass = nV ? `${classBase}-${nV}V` : classBase;
    const rk = rankOf.get(r.vessel) || {};
    return {
      runUid: `${scenarioId}::${combo.topology}::${r.vessel}`,
      scenarioId, versionTag, outputClass,
      terminalName: combo.terminalName, scopeLabel: combo.groupLabel, topology: combo.topology,
      demandPct: combo.demandPct, year: combo.year, vessel: r.vessel,
      l1Rank: rk.rank ?? null, l1CostUsdMmbtu: rk.cost ?? null,
      l2RawStatus: cmp?.l2?.status || r.status || null,
      funnelStatus: r.error ? 'L2_ERROR' : funnelStatus(sim, cmp?.l2?.status),
      serviceLevelPct: pct(sim.serviceLevel), serviceLevelTargetPct: targetPct,
      fillRatePct: pct(sim.fillRate), vesselAvailPct: pct(sim.vesselAvailability),
      reroutes: num(sim.vwrm?.reroutes), rerouteNm: num(sim.vwrm?.rerouteNm),
      shelters: num(sim.vwrm?.shelters), shelterH: num(sim.vwrm?.shelterH),
      waitBerthH: num(sim.tom?.waitBerthH), stops: num(sim.tom?.stops),
      weatherDowntimeH: num(sim.weatherDowntimeH),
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
    selectedVessel: selName,
    l2Status: l2.status || null,
    l2CostUsdMmbtu: num(l2.costUsdMmbtuActual != null ? l2.costUsdMmbtuActual : (l2.costUsdMmbtuIndicative != null ? l2.costUsdMmbtuIndicative : l2.costUsdMmbtu)),
    serviceLevelPct: num(sim.serviceLevel != null ? sim.serviceLevel * 100 : (l2.serviceLevel != null ? l2.serviceLevel * 100 : null)),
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
  const { playback, ...rest } = s; // buang playback (berisi track/segments besar)
  return rest;
}

// #6 — Emitter JSONL SKEMA-LAYER1: satu baris per kapal kandidat, kunci IDENTIK dengan
// Sensitivitas_Layer1/data/results_v2.jsonl, supaya generator Python L1 (04_analyze + 05_build_charts)
// bisa langsung menghasilkan dashboard sensitivitas bergaya L1 di atas hasil Layer 2.
// Field khusus-L1 yang tak ada padanannya di L2 (mis. CRF memo, spot charter) diisi null (null-safe di Python).
function pickN(...vals) { for (const v of vals) { if (v != null && v !== '' && !Number.isNaN(Number(v))) return Number(v); } return null; }
function buildL1SchemaRecords(out, c) {
  const op = out?.layer2?.operability || null;
  if (!op) return [];
  const cmpByV = new Map((op.comparison || []).map((r) => [r.vessel, r]));
  const nm = out?.layer1?.networkMetrics || out?.layer1?.infraPlan?.networkMetrics || {};
  const classBase = OUTPUT_CLASS[c.topology] || c.topology;
  const mmscfd = Object.values(c.demand || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  const hv = Number(c.baseParams?.heatingValue) || 1050; // BTU/scf (indikatif) → bbtud = mmscfd·hv/1000
  const bbtud = +(mmscfd * hv / 1000).toFixed(2);
  const nowIso = new Date().toISOString();
  // #1 — sebab kegagalan agar tervisualisasi (status != 'OK' → tak di-ranking L1 analyze, tapi tetap tersimpan).
  const REASON = {
    L2_PASS: 'None',
    L2_FAIL_SL: 'Service level di bawah target',
    L2_FAIL_TOM: 'Port call gagal (operabilitas maritim TOM/VWRM)',
    L2_FAIL_COMPAT: 'Inkompatibel kapal↔jetty/FSRU',
    L2_ERROR: 'Error eksekusi kandidat',
  };
  return (op.results || []).map((r) => {
    const sim = r.sim || {};
    const cmp = cmpByV.get(r.vessel) || {};
    const l2 = cmp.l2 || {};
    const t3 = sim.toLayer3 || {};
    const nV = pickN(sim.numVessels, sim.fleetSize);
    const slPct = pickN(
      sim.serviceLevel != null ? sim.serviceLevel * 100 : null,
      sim.serviceLevelMin != null ? sim.serviceLevelMin * 100 : null,
      l2.serviceLevel != null ? l2.serviceLevel * 100 : null,
    );
    // fstat OTORITATIF dari engine (sim.pass/passReasons), sama seperti funnel broad-pool.
    const fstat = r.error ? 'L2_ERROR' : funnelStatus(sim, l2.status);
    // status 'OK' HANYA bila benar lolos L2; selain itu simpan kode sebab → baris gagal tetap ada di Master_All_Runs.
    const status = fstat === 'L2_PASS' ? 'OK' : fstat;
    return {
      id: null,
      runUid: `${c.scenarioId}::${c.topology}::${r.vessel}`,
      versionTag: 'l2',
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
        sim.vesselAvailability != null ? sim.vesselAvailability * 100 : null,
      ),
      serviceLevelPct: slPct,
      blackoutHours: pickN(sim.weatherDowntimeH, sim.blackoutHours),
      deficitVolM3: pickN(sim.unmetM3, sim.deficitVolM3),
      selectedVessels: r.vessel || null,
      selectedHub: op.selectedHub || sim.hub || null,
      winningTankStrategy: sim.tankStrategy || null,
      totalStorageM3: pickN(sim.totalStorageM3, sim.storageM3),
      bathyEngine: c.baseParams?.bathyEngine || 'batnas',
      bottomType: c.baseParams?.bottomType || null,
      siteCondition: c.baseParams?.siteWeatherEnabled === false ? 'OFF' : 'ON',
      riskMode: 'OFF',
      maintRelief: null,
      initialTankMode: null,
      rcPolicy: null,
      mstNm: pickN(nm.mstNm, sim.mstNm),
      demandWeightedDistNm: pickN(nm.demandWeightedDistNm, sim.demandWeightedDistNm),
      rdMstRatio: pickN(nm.rdMstRatio),
      storageAutonomyDays: pickN(sim.storageAutonomyDays),
      autonomyToRtdRatio: pickN(sim.autonomyToRtdRatio),
      networkMetricsJson: Object.keys(nm).length ? JSON.stringify(nm) : null,
      // DULU: JSON.stringify(stripSim(sim)) → embed seluruh sim (deret waktu per-3-jam setahun) ~215KB/baris
      // → results_l2 agregat >512MB (ERR_STRING_TOO_LONG) & TIDAK dipakai Python 04/05. Provenans penuh tetap di result.json.
      fullMetricsJson: null,
      updatedAt: nowIso,
    };
  });
}

(async () => {
  const t0 = Date.now();
  const { runLayers } = require('../services/supplychainLayers');
  const body = buildBody(combo);
  let out = null, kpi = null, err = null;
  try {
    out = await runLayers(3, body);
    kpi = extractKpi(out);
    fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify(trimResult(out), null, 2));
    // Rule 1+2+3: broad pool funnel per kapal kandidat (join keys + status tegas) → funnel.jsonl
    try {
      const funnel = extractFunnel(out, combo);
      if (funnel.length) fs.writeFileSync(path.join(dir, 'funnel.jsonl'), funnel.map((x) => JSON.stringify(x)).join('\n') + '\n');
      const fc = funnel.reduce((a, f) => { a.funnelPool++; a[f.funnelStatus] = (a[f.funnelStatus] || 0) + 1; return a; }, { funnelPool: 0 });
      kpi = {
        ...kpi, scenarioId: combo.scenarioId, outputClass: OUTPUT_CLASS[combo.topology] || combo.topology,
        versionTag: `e${out?.layer1?.configVersion ?? '?'}`,
        funnelPool: fc.funnelPool, l2Pass: fc.L2_PASS || 0, l2FailSL: fc.L2_FAIL_SL || 0,
        l2FailTOM: fc.L2_FAIL_TOM || 0, l2FailCompat: fc.L2_FAIL_COMPAT || 0, l2Err: fc.L2_ERROR || 0,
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
  const durationS = +((Date.now() - t0) / 1000).toFixed(1);
  const line = { comboKey: combo.comboKey, durationS, ...kpi };
  fs.writeFileSync(path.join(dir, 'kpi.json'), JSON.stringify(line, null, 2));
  process.stdout.write('KPI ' + JSON.stringify(line) + '\n');
  // exit 1 HANYA untuk crash asli (RUN_ERROR) agar di-retry; NO_CANDIDATE/OK/NO_SELECTION = exit 0 (hasil sah).
  process.exit(kpi && kpi.status === 'RUN_ERROR' ? 1 : 0);
})().catch((e) => { console.error('FATAL', e && e.stack ? e.stack : e); process.exit(3); });
