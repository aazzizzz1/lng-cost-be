'use strict';
/**
 * Snapshot satu kandidat kapal dari run Layer 2 → bahan workbook Excel perhitungan:
 *   input   : kunci sheet Input (sama dengan yang dibaca validationRun.buildConfig)
 *   weather : deret slot 3 jam × 16 kolom (Hs, angin kn) untuk L0..L3 dan titik laut S01/S12/S23/SR
 *   app     : ringkasan hasil run aplikasi (konfigurasi penuh) sebagai referensi
 *
 * Titik laut per leg = nilai MAKSIMUM Hs dan angin di sepanjang rute A* (16 titik sampel) pada slot yang sama —
 * representatif konservatif karena workbook memakai satu titik cuaca per leg.
 */
const P = require('../tom/vwrmPolicy');
const { makePath, nmBetween, DEFAULT_VWRM_LIMITS } = require('../tom/vwrmEngine');
const { getLimitSet, effectiveThreshold, FIX_D_WIND_ACTIONS } = require('../tom/tomLimits');
const { LOCAL_HS_FACTOR } = require('../tom/tomPortCallSimulator');
const { getActivityDurations } = require('../../portOperationService');

const LNG_M3_PER_BBTUD_DAY = 1000 / 24.04;
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : 0);
const normRc = (rc) => { const k = String(rc || 'RC1').toUpperCase().replace(/[^A-Z0-9]/g, ''); return k.includes('RC4') ? 'RC4' : k.includes('RC3') ? 'RC3' : k.includes('RC2') ? 'RC2' : 'RC1'; };

/** Konstanta engine saat ini (termasuk batas TOM dari DB bila sudah dimuat) untuk sheet Ref. */
function codeConstants() {
  const prof = Object.values(P.PROFILES).map((p) => [p.id, p.hsWarn, p.hsAvoid, p.windWarnKt, p.windAvoidKt]);
  const bands = (list) => list.map((b, i) => [i === 0 ? 0 : list[i - 1].max + 1e-6, b.profile]);
  const classes = ['kecil', 'menengah', 'besar'].map((c) => { const L = DEFAULT_VWRM_LIMITS[c]; return [c, L.shelterTransitHours, L.shelterStayHoursBase, L.detourHsFactor, L.detourDistanceFactor]; });
  const KEYS = ['approach_turning_hours', 'mooring_hours', 'connect_hours', 'cooldown_hours', 'ramp_up_hours', 'ramp_down_hours', 'line_purge_hours', 'disconnect_hours', 'unmooring_depart_hours', 'non_cargo_hours', 'ramp_overhead_hours'];
  const durations = [];
  for (const s of ['kecil', 'menengah', 'besar']) for (const rc of ['RC1', 'RC2', 'RC3', 'RC4']) { const d = getActivityDurations(s, rc); durations.push([`${s}|${rc}`, ...KEYS.map((k) => d[k])]); }
  const tomLimits = [];
  for (const p of ['FIX_D', 'SBS_S', 'SBS_L', 'SBS_L_R']) for (const set of ['PILOT', 'BERTHING_START', 'CONNECTION_START', 'CARGO_CESSATION', 'DEPARTURE']) {
    const recs = getLimitSet(p, set, {}) || [];
    const val = (param) => { const r = recs.find((x) => x.parameter_id === param); const v = r ? effectiveThreshold(r).value : null; return v == null ? null : v; };
    tomLimits.push([`${p}|${set}`, val('hs'), val('tp'), val('wind'), val('current'), val('visibility')]);
  }
  const localFactors = Object.entries(LOCAL_HS_FACTOR);
  const A = Object.fromEntries(FIX_D_WIND_ACTIONS.map((a) => [a.action, a]));
  return { vwrmProfiles: prof, lppBands: bands(P.LPP_BANDS), capBands: bands(P.CAP_BANDS), classes, durations, tomLimits, localFactors, fixdWind: [A.STOP_CARGO.trigger, A.STOP_CARGO.limit, A.DISCONNECT_MLA.limit] };
}

/**
 * @param {object} a { vName, vessel, fleetSize, topology, common, out, wxFactory, opts, horizon }
 * @returns snapshot | { unsupported }
 */
function buildSnapshot({ vName, vessel, fleetSize, topology, common, out, wxFactory, opts, horizon, p2p = null, mmbtuPerM3 = null }) {
  // Basis energi per-terminal (GIIGNL, SAMA dengan engine Layer 1); fallback 24,04 untuk terminal tak dikenal.
  // m³ LNG per BBTUD = 1000 / mmbtuPerM3. Dipakai untuk konversi demandM3Day ⇄ BBTUD agar parity Excel↔engine utuh.
  const M3_PER_BBTUD = Number(mmbtuPerM3) > 0 ? 1000 / Number(mmbtuPerM3) : LNG_M3_PER_BBTUD_DAY;
  const stops = common.stops || [];
  if (!stops.length || stops.length > 3) return { unsupported: `Workbook Excel mendukung 1–3 lokasi penerima (run ini ${stops.length})` };
  if (topology === 'point-to-point' && stops.length > 1) return { unsupported: 'Topologi point-to-point dengan > 1 lokasi belum didukung workbook Excel (milk-run saja)' };
  const K = stops.length;
  const p = common.params || {};
  const term = common.terminal;
  const locs = [{ name: term.name, lat: term.lat, lon: term.lon }, ...stops.map((s) => ({ name: s.name, lat: s.lat, lon: s.lon }))];
  while (locs.length < 4) locs.push({ ...locs[locs.length - 1], name: `(tidak aktif ${locs.length})` });
  const sim = out.sim || {};
  // hasil aplikasi per lokasi dicari menurut NAMA (snapshot point-to-point hanya memuat satu lokasi dari beberapa)
  const appSite = (k) => sim.sites?.find((s) => s.name === stops[k]?.name) || null;
  const siteProf = (k) => appSite(k)?.profileId || appSite(k)?.proxyProfileId || 'FIX_D';
  const legNm = (a, b) => { const L = common.legs?.[`${a.name}|${b.name}`]; return L?.nm || nmBetween([a.lat, a.lon], [b.lat, b.lon]) * 1.15; };
  const order = [locs[0], ...locs.slice(1, K + 1), locs[0]];
  const nm = [0, 1, 2].map((i) => (i < K ? legNm(order[i], order[i + 1]) : 0));
  nm.push(legNm(order[K], locs[0]));

  const wl = vessel.weatherLimit;
  const pol = opts.vwrmPolicy || {};
  const tom = opts.tomOptions || {};
  const pad4 = (arr, fill) => [0, 1, 2, 3].map((i) => (arr[i] === undefined ? fill : arr[i]));
  const hub = common.hub || opts.hub || null;
  const input = {
    start_date: horizon.startDate, horizon_days: horizon.days, sl_target: opts.serviceLevelTarget,
    topology: topology || 'milk-run',
    hub_location: hub?.location || hub?.name || null,
    hub_contract: hub ? { location: hub.location || hub.name, storageM3: hub.storageM3, feeders: hub.feeders, motherCount: hub.motherCount } : null,
    storage_bor_pct_day: Number(p.storage_bor_pct_day ?? 0.04),
    warmup_days: Number(opts.warmupDays ?? common.warmupDays ?? 0),
    demand_profile: pad4([null, ...stops.map((s) => s.demandProfile || null)], null),
    v_name: vName, v_cap: Number(vessel.capacityM3) || 0, v_speed: Number(vessel.speedKnot) || 14, v_rate: Number(vessel.transferRateM3H) || null, v_bor: require('../tom/boilOff').borPctDayOf(vessel, p.bog_pct),
    v_lpp: P.lppOf(vessel).lpp || null, v_limits_mode: pol.vesselLimits === 'RULES' ? 'RULES' : 'AUTO',
    v_transit_hs: Number.isFinite(wl?.transitHsM) ? wl.transitHsM : null, v_transit_wind: Number.isFinite(wl?.transitWindKt) ? wl.transitWindKt : null, v_vwrm_profile: wl?.vwrmProfile || null,
    fill_pct: Number(p.filling_pct) || 0.98, unpump_pct: Number(p.unpumpable_pct) || 0.05, maint_days: Number(p.maintenance_days ?? 10),
    vw_scenario: pol.scenario || 'S2', vw_basis: pol.basis || 'LPP', vw_wind_avoid: pol.windAvoid || 'AVOID', ...require('../tom/exceedResponses').toInput(pol), vw_maneuver: pol.maneuverSpeedFactor ?? 0.5,
    tom_restart_stab: tom.restartStabilizationH ?? 1, tom_clearance: tom.restartClearanceH ?? 0.5, tom_maxwait: tom.maxWaitH ?? 504, tom_maxstop: tom.maxStopBeforeDisconnectH ?? 6, tom_lead: tom.forecastLeadH ?? 36,
    wx_hs_scale: 1, wx_wind_scale: 1, n_sites: K,
    lng_mmbtu_per_m3: +Number(Number(mmbtuPerM3) > 0 ? Number(mmbtuPerM3) : 1000 / LNG_M3_PER_BBTUD_DAY).toFixed(4),
    loc_name: locs.map((l) => l.name), loc_lat: locs.map((l) => +Number(l.lat).toFixed(4)), loc_lon: locs.map((l) => +Number(l.lon).toFixed(4)),
    loc_demand_bbtud: pad4([0, ...stops.map((s) => +(s.demandM3Day / M3_PER_BBTUD).toFixed(4))], 0),
    loc_tank_m3: pad4([0, ...stops.map((s) => Math.round(s.tankCapM3))], 0),
    loc_init_pct: pad4([Number(p.filling_pct) || 0.98, ...stops.map((s) => (s.tankCapM3 > 0 ? +(s.initialM3 / s.tankCapM3).toFixed(6) : Number(p.filling_pct) || 0.98))], Number(p.filling_pct) || 0.98),
    loc_profile: pad4([sim.terminalProfile?.profileId || 'FIX_D', ...stops.map((s, k) => siteProf(k))], 'FIX_D'),
    loc_rc: pad4(['RC1', ...stops.map((s) => normRc(s.rc))], 'RC1'),
    loc_level: pad4([term.siteLevel || 'MS2', ...stops.map((s) => s.siteLevel || 'MS3')], 'MS3'),
    loc_current: pad4([Number.isFinite(term.siteCurrentMs) ? +term.siteCurrentMs.toFixed(3) : 0.3, ...stops.map((s) => (Number.isFinite(s.siteCurrentMs) ? +s.siteCurrentMs.toFixed(3) : 0.3))], 0.3),
    loc_qshore: pad4([term.qShoreM3h || null, ...stops.map((s) => s.qShoreM3h || null)], null),
    leg_nm: nm.map((x) => +Number(x).toFixed(2)),
  };

  // Cuaca: port = sel grid lokasi; laut = maksimum sepanjang rute leg (16 sampel)
  const wx = wxFactory();
  const NS = (Number(horizon.days) + 30) * 8;
  const legPts = (a, b) => {
    const L = common.legs?.[`${a.name}|${b.name}`];
    const wps = L?.waypoints?.length > 1 ? L.waypoints : [[a.lat, a.lon], [b.lat, b.lon]];
    const path = makePath(wps, null);
    return Array.from({ length: 16 }, (_, i) => path.at((path.lengthNm * (i + 0.5)) / 16));
  };
  const sea = [0, 1, 2].map((i) => (i < K ? legPts(order[i], order[i + 1]) : null));
  sea.push(legPts(order[K], locs[0]));
  // Titik lokasi (L0..L3) membawa 4 kolom: Hs, angin kn, arus m/s, curah hujan mm/3jam (arus/hujan = grid Copernicus;
  // 0 bila kolom grid kosong → workbook pakai arus input statis & visibilitas 10.000 m). Titik laut (S01..SR) 2 kolom: Hs, angin.
  const weather = [];
  for (let i = 0; i < NS; i++) {
    const tH = i * 3, row = [];
    for (let c = 0; c < 4; c++) { const w = wx.sample(tH, locs[c].lat, locs[c].lon) || {}; row.push(r3(w.wave), r3(w.windKt), r3(w.currentMs), r3(w.precipMm)); }
    for (let c = 0; c < 4; c++) {
      const pts = sea[c] || sea[3];
      let hs = 0, wk = 0;
      for (const [la, lo] of pts) { const w = wx.sample(tH, la, lo) || {}; if (w.wave > hs) hs = w.wave; if (w.windKt > wk) wk = w.windKt; }
      row.push(r3(hs), r3(wk));
    }
    weather.push(row);
  }

  const v = sim.vwrm || {}, t = sim.tom || {};
  const app = [
    ['Kapal', vName], ['Armada di aplikasi', p2p ? p2p.fleet : fleetSize, (p2p ? p2p.fleet : fleetSize) > 1 ? 'workbook memodelkan 1 unit' : ''], ['Topologi', topology, p2p ? `workbook ini: unit dedicated Terminal → ${p2p.site} → Terminal` : ''],
    ...(p2p ? [['Service level lokasi ini', appSite(0)?.serviceLevel ?? null, `hasil aplikasi untuk ${p2p.site}`]] : []),
    ['Service level', sim.serviceLevel], ['Fill rate', sim.fillRate], ['Availability kapal', sim.vesselAvailability], ['Lolos target', sim.pass ? 'LOLOS' : 'GAGAL'], ['Trip', sim.trips],
    ['Port call', t.calls], ['Tunggu sandar (j)', t.waitBerthH], ['Tunggu connect (j)', t.waitConnectH], ['Stop cargo (kali)', t.stops], ['Cargo berhenti (j)', t.stoppedH], ['Tunggu berangkat (j)', t.departureWaitH],
    ['Leg', v.legs], ['Shelter (j)', v.shelterH], ['Reroute (kali)', v.reroutes], ['Tunda berangkat (j)', v.delayDepartureH], ['Dibatasi Z2 (j)', v.restrictedH], ['Manuver (j)', v.maneuverH], ['Hs maks (m)', v.maxHs],
    ['Sumber cuaca', sim.weather?.mode || '-', JSON.stringify(sim.weather?.stats?.bySource || {})],
    ['TOM mode', tom.tomMode || 'TOM-1', 'workbook: TOM-1'], ['OCIMF', tom.ocimfCheck || 'ADVISORY', 'workbook: OFF'], ['Tp proxy', tom.tpProxy || 'SQRT', 'workbook: SQRT'],
  ];
  const notes = [];
  if (topology !== 'hub-spoke') notes.push('Rumus workbook ini hanya menghitung BOG kapal saat berlayar (bermuatan dan kosong). Aplikasi juga menghitungnya saat muat, bongkar, antre, dan menunggu, jadi volume diterima di aplikasi bisa sedikit lebih kecil dan kapal bisa gagal karena tangkinya habis.');
  if (p2p) notes.push(`Point-to-point ${p2p.sites} lokasi: tiap unit kapal dedicated ke satu lokasi, jadi workbook dibuat per lokasi tujuan. Workbook ini = ${p2p.site}. Service level aplikasi (sheet Aplikasi) adalah lokasi terburuk dari semua lokasi.`);
  if (topology === 'hub-spoke') notes.push('Topologi HUB-SPOKE: sheet Hasil_Kode & KPI menjalankan engine fisik hub-spoke (mother→hub→feeder, inventori hub). Sheet rumus "Sim" = kaki mother (Terminal⇄Hub); sheet Feeder_Event = ledger event-level feeder/hub (rumus hidup + parity vs engine per hari); Hub_Spoke_Rumus = model agregat harian. Cocokkan parity setelah Enable Editing.');
  if (fleetSize > 1) notes.push(`Aplikasi memakai armada ${fleetSize} kapal; workbook & Hasil_Kode memodelkan 1 unit (service level bisa lebih rendah).`);
  if ((tom.tomMode || 'TOM-1') !== 'TOM-1' || (tom.ocimfCheck && tom.ocimfCheck !== 'OFF') || (tom.tpProxy && tom.tpProxy !== 'SQRT')) notes.push(`Aplikasi memakai ${tom.tomMode || 'TOM-1'}, OCIMF ${tom.ocimfCheck || 'ADVISORY'}, Tp ${tom.tpProxy || 'SQRT'}; workbook memakai TOM-1, OCIMF OFF, Tp SQRT.`);
  if (pol.mode && pol.mode !== 'REV06') notes.push('Aplikasi memakai kebijakan VWRM lama (kelas ukuran); workbook memakai VWRM Rev.06.');
  if (sim.sites?.some((s) => s.compatibility && s.compatibility !== 'PASS')) notes.push('Ada lokasi dengan compatibility UNKNOWN di aplikasi; workbook memakai profil hasil resolusi dengan compatibility PASS.');
  return {
    vessel: vName, input, weather, app, notes,
    pointNames: [...locs.map((l) => l.name), ...[0, 1, 2].map((i) => (i < K ? `${order[i].name}→${order[i + 1].name}` : '(tidak aktif)')), `${order[K].name}→${locs[0].name}`],
  };
}

module.exports = { buildSnapshot, codeConstants };
