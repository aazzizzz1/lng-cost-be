'use strict';
/**
 * Jalankan ENGINE KODE Layer 2 (horizonSimulator + VWRM Rev.06 + TOM Rev.03.1) dalam "konfigurasi validasi" yang
 * sama persis dengan rumus workbook Excel (layer2Excel/workbook.js):
 *   - 1 unit kapal, milk-run Terminal → L1..LK → Terminal (K ≤ 3)
 *   - cuaca slot 3 jam = floor(t/3); port = kolom lokasi; laut = satu titik per leg (tidak bergantung posisi)
 *   - TOM-1, OCIMF OFF, directional OFF, missingPolicy PROXY, Tp proxy SQRT; profil TOM per lokasi dipaksa dari input
 *   - model kecepatan V = V0·(1 − min(0,6; 0,02·Hs² + 0,0004·U²))
 * Input = objek kunci Input workbook; weather = baris slot × 16 (Hs, angin kn untuk L0..L3, S01, S12, S23, SR).
 */
const POINTS = ['L0', 'L1', 'L2', 'L3', 'S01', 'S12', 'S23', 'SR'];
const LNG_M3_PER_BBTUD_DAY = 1000 / 24.04;

// ── konfigurasi engine dari input workbook ─────────────────────────────────────────────────────────────────────────
function num(v, d) { const x = Number(v); return Number.isFinite(x) ? x : d; }
function dateStr(v) {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'number') return new Date(Date.UTC(1899, 11, 30) + v * 864e5).toISOString().slice(0, 10); // serial Excel
  return String(v).slice(0, 10);
}

function buildConfig(inp, weather) {
  const K = Math.max(1, Math.min(3, Math.round(num(inp.n_sites, 2))));
  const loc = (key, i, d) => { const a = inp[key] || []; return a[i] == null || a[i] === '' ? d : a[i]; };
  const days = Math.round(num(inp.horizon_days, 182));
  const startDate = dateStr(inp.start_date || '2028-01-01');
  const vessel = {
    name: String(inp.v_name || 'Kapal'), capacityM3: num(inp.v_cap, 7500), speedKnot: num(inp.v_speed, 15), transferRateM3H: num(inp.v_rate, 1000),
    borPctDay: num(inp.v_bor, 0.15), lpp: num(inp.v_lpp, null),
  };
  const limMode = String(inp.v_limits_mode || 'AUTO').toUpperCase() === 'RULES' ? 'RULES' : 'AUTO';
  if (Number.isFinite(Number(inp.v_transit_hs)) && inp.v_transit_hs !== '' && inp.v_transit_hs != null) {
    vessel.weatherLimit = { transitHsM: num(inp.v_transit_hs), transitWindKt: inp.v_transit_wind === '' || inp.v_transit_wind == null ? null : num(inp.v_transit_wind), vwrmProfile: inp.v_vwrm_profile || null, source: 'Layer2_Validasi_Excel' };
  }
  const topoRaw = String(inp.topology || 'milk-run').toLowerCase();
  const topology = topoRaw.includes('hub') ? 'hub-spoke' : topoRaw.includes('point') ? 'point-to-point' : 'milk-run';
  // Parity Excel: untuk milk-run/P2P sheet rumus "Sim" TIDAK memodelkan BOR tangki (hanya BOG kapal/CBOG) →
  // kunci storage_bor_pct_day = 0 agar KPI engine sama persis dengan rumus. Hub-spoke = engine-truth (belum ada
  // rumus tandingan di workbook) → pakai nilai input apa adanya.
  const storageBor = topology === 'hub-spoke' ? num(inp.storage_bor_pct_day, 0.04) : 0;
  const params = { filling_pct: num(inp.fill_pct, 0.98), unpumpable_pct: num(inp.unpump_pct, 0.05), maintenance_days: num(inp.maint_days, 10), storage_bor_pct_day: storageBor,
    // Rumus workbook milk-run/P2P hanya memodelkan BOG saat berlayar → BOG di pelabuhan dimatikan agar engine dan rumus sebanding.
    port_bor_factor: topology === 'hub-spoke' ? 1 : 0 };
  const fillMax = params.filling_pct;
  const locs = [0, 1, 2, 3].map((i) => ({
    name: String(loc('loc_name', i, `Lokasi ${i}`)), lat: num(loc('loc_lat', i, 0), 0), lon: num(loc('loc_lon', i, 0), 0),
    demandBbtud: num(loc('loc_demand_bbtud', i, 0), 0), tankCapM3: num(loc('loc_tank_m3', i, 0), 0), initPct: num(loc('loc_init_pct', i, fillMax), fillMax),
    profileId: String(loc('loc_profile', i, 'FIX_D')), rc: String(loc('loc_rc', i, 'RC1')), siteLevel: String(loc('loc_level', i, i === 0 ? 'MS2' : 'MS3')),
    currentMs: num(loc('loc_current', i, 0.3), 0.3), qShore: num(loc('loc_qshore', i, null), null),
  }));
  const legNm = (inp.leg_nm || []).map((x) => num(x, 0));
  const terminal = { name: locs[0].name, lat: locs[0].lat, lon: locs[0].lon, siteLevel: locs[0].siteLevel, siteCurrentMs: locs[0].currentMs, qShoreM3h: locs[0].qShore || undefined };
  // Basis energi per-terminal yang dipakai saat snapshot dibuat (GIIGNL, sama dengan engine); fallback 24,04.
  const m3PerBbtud = num(inp.lng_mmbtu_per_m3, 0) > 0 ? 1000 / num(inp.lng_mmbtu_per_m3, 24.04) : LNG_M3_PER_BBTUD_DAY;
  const stops = locs.slice(1, K + 1).map((l, k) => {
    const demandM3Day = l.demandBbtud * m3PerBbtud;
    return { name: l.name, lat: l.lat, lon: l.lon, demandM3Day, tankCapM3: l.tankCapM3, heelM3: l.tankCapM3 * params.unpumpable_pct, initialM3: l.tankCapM3 * l.initPct, siteLevel: l.siteLevel, siteCurrentMs: l.currentMs, rc: l.rc, qShoreM3h: l.qShore || undefined, _idx: k + 1 };
  });
  const order = [locs[0], ...locs.slice(1, K + 1), locs[0]];
  const legs = {};
  for (let p = 0; p <= K; p++) legs[`${order[p].name}|${order[p + 1].name}`] = { nm: p < K ? legNm[p] : legNm[3] };

  // cuaca: slot = floor(t/3) (dibatasi ke slot terakhir); port → kolom lokasi; laut → kolom titik laut leg
  const hsScale = num(inp.wx_hs_scale, 1), windScale = num(inp.wx_wind_scale, 1);
  const NS = weather.length;
  const slotOf = (tH) => Math.min(NS - 1, Math.max(0, Math.floor(tH / 3)));
  const colOfLoc = Object.fromEntries(locs.slice(0, K + 1).map((l, i) => [l.name, i]));
  const seaOf = {};
  for (let p = 0; p <= K; p++) seaOf[`${order[p].name}|${order[p + 1].name}`] = p < K ? 4 + p : 7;
  const sampleCol = (tH, c) => { const r = weather[slotOf(tH)]; return { wave: r[2 * c] * hsScale, windKt: r[2 * c + 1] * windScale, source: 'excel-3h' }; };
  const wx = {
    sample: (tH, lat, lon) => { // tidak dipakai bila hook di bawah tersedia; fallback lokasi terdekat
      let best = 0, bd = Infinity; locs.forEach((l, i) => { const d = (l.lat - lat) ** 2 + (l.lon - lon) ** 2; if (d < bd) { bd = d; best = i; } });
      return sampleCol(tH, best);
    },
    samplePort: (tH, name) => sampleCol(tH, colOfLoc[name]),
    sampleLeg: (tH, from, to) => sampleCol(tH, seaOf[`${from}|${to}`]),
    stats: { bySource: {} },
  };

  const respon = require('../tom/exceedResponses').fromInput(inp); // centang respons (vw_rr/vw_wt/vw_sh/vw_mn) atau vw_action lama
  const act = respon.exceedActions ? respon.exceedActions.join('+') || 'CONTINGENCY' : respon.exceedAction;
  const vwrmPolicy = { mode: 'REV06', scenario: String(inp.vw_scenario || 'S2'), basis: String(inp.vw_basis || 'LPP'), windAvoid: String(inp.vw_wind_avoid || 'AVOID'), ...respon, maneuverSpeedFactor: num(inp.vw_maneuver, 0.5), vesselLimits: limMode, hsLimitSource: 'ROL' };
  const tomOptions = { tomMode: 'TOM-1', missingPolicy: 'PROXY', unknownPolicy: 'PROXY', ocimfCheck: 'OFF', directional: false, tpProxy: 'SQRT', restartStabilizationH: num(inp.tom_restart_stab, 1), restartClearanceH: num(inp.tom_clearance, 0.5), maxWaitH: num(inp.tom_maxwait, 504), maxStopBeforeDisconnectH: num(inp.tom_maxstop, 6), forecastLeadH: num(inp.tom_lead, 36), vesselLimits: limMode };

  const { resolveProfile, sizeClass } = require('../tom/tomProfile');
  const terminalTypeOf = (rc) => { const k = String(rc).toUpperCase().replace(/[^A-Z0-9]/g, ''); return k.includes('RC4') ? 'T8' : k.includes('RC1') ? 'FIXED' : 'T7'; };
  const profileFor = (s) => {
    const l = s ? locs[s._idx] : locs[0];
    const base = resolveProfile(vessel, { rc: l.rc, unknownPolicy: 'PROXY' });
    return { ...base, profileId: l.profileId, compatibility: 'PASS', status: 'RESOLVED', rc: String(l.rc).toUpperCase().replace(/[^A-Z0-9]/g, ''), terminalType: terminalTypeOf(l.rc), sizeClass: sizeClass(vessel.capacityM3) };
  };
  const speedModel = (v, hs, windKt) => { const V = v.speedKnot || 14; return V * (1 - Math.min(0.6, 0.02 * hs * hs + 0.0004 * windKt * windKt)); };

  return {
    meta: { K, days, startDate, NS, act, limMode, topology },
    cfg: {
      horizonDays: days, startDate, params, serviceLevelTarget: num(inp.sl_target, 0.92), vessel, fleetSize: 1, topology,
      hub: topology === 'hub-spoke' ? (inp.hub_contract && inp.hub_contract.location === inp.hub_location ? inp.hub_contract : inp.hub_location ? { location: inp.hub_location } : true) : undefined,
      warmupDays: num(inp.warmup_days, 0),
      terminal, stops, legs, weather: wx, tomOptions, vwrmPolicy, vwrmOptions: { lookaheadH: 12, stepH: 0.5, maxDelayDepartureH: 168 }, profileFor, speedModel, recordTrack: false,
    },
  };
}

async function run(inp, weather) {
  const { simulateHorizon } = require('../tom/horizonSimulator');
  const { meta, cfg } = buildConfig(inp, weather);
  // Rekonstruksi validasi Excel: tanpa weatherRouteFn (reroute proxy seperti semula) → tetap sinkron efektif,
  // tetapi simulateHorizon kini async (Opsi C) sehingga wajib di-await.
  const sim = await simulateHorizon(cfg);
  return { meta, sim };
}

// ── keluaran TSV untuk sheet Hasil_Kode (tata letak tetap; Pembanding merujuk sel-sel ini) ───────────────────────────
function toRows(meta, sim) {
  const kpi = [
    ['kunci', 'nilai'],
    ['service_level', sim.serviceLevel], ['fill_rate', sim.fillRate], ['vessel_availability', sim.vesselAvailability], ['trips', sim.trips],
    ['nominal_cycle_h', sim.nominalCycleH], ['weather_downtime_h', sim.weatherDowntimeH], ['weather_slow_h', sim.weatherSlowH],
    ['budget_sailing_h', sim.timeBudgetH.sailingH], ['budget_port_h', sim.timeBudgetH.portH], ['budget_tomwait_h', sim.timeBudgetH.tomWaitH],
    ['budget_vwrmstop_h', sim.timeBudgetH.vwrmStopH], ['budget_maint_h', sim.timeBudgetH.maintenanceH], ['budget_idle_h', sim.timeBudgetH.idleH],
    ['vwrm_legs', sim.vwrm.legs], ['vwrm_shelters', sim.vwrm.shelters], ['vwrm_shelter_h', sim.vwrm.shelterH], ['vwrm_reroutes', sim.vwrm.reroutes],
    ['vwrm_reroute_nm', sim.vwrm.rerouteNm], ['vwrm_delaydep_h', sim.vwrm.delayDepartureH], ['vwrm_restricted_h', sim.vwrm.restrictedH],
    ['vwrm_maneuver_h', sim.vwrm.maneuverH || 0], ['vwrm_contingency_h', sim.vwrm.contingencyH], ['vwrm_max_hs', sim.vwrm.maxHs],
    ['tom_calls', sim.tom.calls], ['tom_waitberth_h', sim.tom.waitBerthH], ['tom_waitconnect_h', sim.tom.waitConnectH], ['tom_stops', sim.tom.stops],
    ['tom_stopped_h', sim.tom.stoppedH], ['tom_restarts', sim.tom.restarts], ['tom_depwait_h', sim.tom.departureWaitH], ['tom_aborted', sim.tom.aborted],
    ['vwrm_hs_warn', sim.vwrm.policy?.limits?.hsWarn], ['vwrm_hs_avoid', sim.vwrm.policy?.limits?.hsAvoid], ['vwrm_wind_warn', sim.vwrm.policy?.limits?.windWarnKt], ['vwrm_wind_avoid', sim.vwrm.policy?.limits?.windAvoidKt ?? ''],
  ];
  (sim.sites || []).forEach((s, k) => kpi.push([`site${k + 1}_service_level`, s.serviceLevel], [`site${k + 1}_unserved_h`, +(s.stockoutH + s.preCommissioningH).toFixed(1)], [`site${k + 1}_delivered_m3`, s.deliveredM3], [`site${k + 1}_calls`, s.calls]));

  // ── Output P0-P1 (engine-truth; muncul di Hasil_Kode & KPI) ─────────────────────────────────────────────────────────
  const push = (k, v) => { if (v != null && (typeof v === 'string' || Number.isFinite(Number(v)))) kpi.push([k, typeof v === 'string' ? v : +Number(v).toFixed(4)]); };
  push('topology', meta.topology);
  push('pass', sim.pass ? 'LOLOS' : 'GAGAL');
  if (Array.isArray(sim.passReasons) && sim.passReasons.length) push('pass_reasons', sim.passReasons.join('; '));
  push('hub_spoke_modeled', sim.hubSpokeModeled === true ? 'YA' : sim.hubSpokeModeled === false ? 'TIDAK' : '');
  const kp = sim.kpi || {};
  for (const [k, kk] of [['energy_service_level', 'energyServiceLevel'], ['supply_availability', 'supplyAvailability'], ['trip_reliability', 'tripReliability'],
    ['planned_trips', 'plannedTrips'], ['disrupted_trips', 'disruptedTrips'], ['unserved_energy_m3', 'unservedEnergyM3'], ['demand_energy_m3', 'demandEnergyM3'],
    ['max_stockout_h', 'maxStockoutHours'], ['recovery_h', 'recoveryHours'], ['bor_storage_m3', 'borStorageM3'], ['bog_vessel_m3', 'bogVesselM3']]) push(k, kp[kk]);
  const eb = sim.energyBalanceM3 || {};
  for (const [k, kk] of [['eb_loaded_m3', 'loaded'], ['eb_delivered_m3', 'delivered'], ['eb_consumed_m3', 'consumed'], ['eb_bor_storage_m3', 'borStorage'],
    ['eb_bog_vessel_m3', 'bogVessel'], ['eb_init_inv_m3', 'initialInventory'], ['eb_end_inv_m3', 'endInventory'], ['eb_cargo_onboard_end_m3', 'cargoOnboardEnd'],
    ['eb_site_residual_m3', 'siteResidual'], ['eb_vessel_residual_m3', 'vesselResidual'], ['eb_system_residual_m3', 'systemResidual'],
    ['eb_hub_mother_in_m3', 'hubMotherIn'], ['eb_hub_feeder_out_m3', 'hubFeederOut']]) push(k, eb[kk]);
  const vv = sim.vwrmValidation || {};
  for (const [k, kk] of [['vwrm_service_speed_kt', 'serviceSpeedKnot'], ['vwrm_realized_speed_kt', 'realizedSpeedKnot'], ['vwrm_speed_loss_pct', 'speedLossPct'],
    ['vwrm_sailed_nm', 'totalSailedNm'], ['vwrm_nominal_nm', 'totalNominalNm'], ['vwrm_detour_nm', 'detourNm']]) push(k, vv[kk]);
  const rs = sim.resilience || {};
  for (const [k, kk] of [['resilience_index', 'index'], ['resilience_loss', 'loss'], ['resilience_recovery_h', 'recoveryH'], ['resilience_delta_ens_m3', 'deltaEnsM3']]) push(k, rs[kk]);
  if (sim.hub) {
    const h = sim.hub;
    for (const [k, kk] of [['hub_name', 'name'], ['hub_storage_m3', 'storageM3'], ['hub_init_inv_m3', 'initialInventoryM3'], ['hub_end_inv_m3', 'endInventoryM3'], ['hub_min_inv_m3', 'minInventoryM3'],
      ['hub_mother_in_m3', 'motherDeliveredM3'], ['hub_feeder_out_m3', 'feederLoadedM3'], ['hub_local_consumed_m3', 'localConsumedM3'], ['hub_stockout_h', 'stockoutH'],
      ['hub_mother_count', 'motherCount'], ['hub_feeder_count', 'feederCount'], ['hub_feeder_vessel', 'feederVessel'], ['hub_feeder_cap_m3', 'feederCapacityM3']]) push(k, h[kk]);
  }
  const calls = [['n', 'lokasi', 'peran', 'tiba_h', 'berangkat_h', 'durasi_h', 'nominal_h', 'tunda_cuaca_h', 'volume_m3', 'rencana_m3', 'stop', 'restart', 'status']];
  for (const c of sim.tomCalls || []) calls.push([c.n, c.site, c.role === 'LOAD' ? 'MUAT' : 'BONGKAR', c.arrivalH, c.departAtH, c.portStayH, c.nominalH, c.weatherDelayH, c.volumeM3, c.plannedM3, c.stops, c.restarts, c.status]);
  const legs = [['n', 'dari', 'ke', 'mulai_h', 'tiba_h', 'durasi_h', 'nominal_h', 'tambahan_h', 'jarak_nm', 'shelter_h', 'reroute_nm', 'tunda_brkt_h', 'dibatasi_h', 'manuver_h', 'status']];
  for (const l of sim.vwrmLegs || []) legs.push([l.n, l.from, l.to, l.startH, l.endH, l.durationH, l.nominalH, l.extraH, l.sailedNm, l.stats?.shelterH, l.stats?.rerouteNm, l.stats?.delayDepartureH, l.stats?.restrictedH, l.stats?.maneuverH, l.status]);
  const nRows = Math.max(kpi.length, calls.length, legs.length);
  const out = [];
  for (let i = 0; i < nRows; i++) {
    const a = kpi[i] || ['', ''], b = calls[i] || Array(calls[0].length).fill(''), c = legs[i] || Array(legs[0].length).fill('');
    out.push([...a, '', ...b, '', ...c].map((x) => (x == null ? '' : x)));
  }
  return out;
}
const toTsv = (meta, sim) => toRows(meta, sim).map((r) => r.join('\t')).join('\n');

module.exports = { buildConfig, run, toTsv, toRows, POINTS };
