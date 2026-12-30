'use strict';
/**
 * Orkestrator Layer 2 (TOM Rev.03.1 + VWRM + inventori horizon) di atas hasil Layer 1 & re-run engine cuaca.
 * Dipanggil dari services/supplychainLayers.js setelah L.runLayer(2, ...). Tidak mengubah biaya engine Layer 1;
 * menambah kelayakan operasional sepanjang time horizon pengguna dan tabel komparasi L1 → L2.
 */
const { simulateHorizon, resolveHorizon, LNG_M3_PER_BBTUD_DAY } = require('./horizonSimulator');
const { computeRoute } = require('../../spatialRouteService'); // Opsi C: router A* penghindar-cuaca (overlay weatherAvoid)
const { mmbtuPerM3For } = require('../../../utils/lngEnergyHelper');
const { createWeatherProvider, buildStressStorms } = require('./weatherProvider');
const { loadVwrmLimits, nmBetween } = require('./vwrmEngine');
const { buildComparison } = require('./layerComparison');
const { table51, loadTomLimitsFromDb, tomLimitSource, getLimitSet } = require('./tomLimits');
const { sourceReport } = require('./tomSources');
const ocimf = require('./ocimfSts');
const vwrmPolicy = require('./vwrmPolicy');
const VWL = require('./vesselWeatherLimits');
const { loadCopernicusSeries, densify } = require('./copernicusSeries');

const clean = (n) => String(n ?? '').replace(/^\s*\d+x\s+/i, '').replace(/^\s*\[K\d+\]\s*/i, '').replace(/\s*\((?:Armada Kembar|M|F\d+)\)\s*$/i, '').trim();

/** Normalisasi input pengguna Layer 2 (dipakai juga oleh middleware). */
function normalizeLayer2Options(body = {}) {
  let sl = body.serviceLevelTarget ?? body.params?.serviceLevelTarget;
  sl = sl === '' || sl == null ? 0.97 : Number(sl); // L2-04 (audit item 4): default target 0.97, bukan 0.90
  if (Number.isFinite(sl) && sl > 1) sl /= 100; // terima 90 atau 0.9
  const t = body.tomOptions || {};
  // Audit item 5: peta initial_inventory_mode/initialTankMode Layer 1 → fraksi isi awal tangki
  // (steady_state = 0.50, startup = 0.00) agar MESIN (bukan hanya adapter Mode B) menghormati mode tangki L1.
  // Hanya berlaku bila mode diberikan & layer2InitialFillPct tidak di-set eksplisit.
  const invMode = String(body.initial_inventory_mode ?? body.initialTankMode ?? body.params?.initial_inventory_mode ?? '').toLowerCase();
  const initialFromMode = invMode.startsWith('startup') ? 0 : (invMode.startsWith('steady') ? 0.5 : null);
  // Audit item 7: mode kalibrasi Zero-Deviation (calm) — paksa storage_bor=0 & isi awal dari mode L1 (bawaan 0.50),
  // TANPA mengubah default live-app (0.98 / 0.04%). Diaktifkan eksplisit oleh pemanggil/adapter.
  const calmBaseline = body.layer2CalmBaseline === true || body.zeroDeviationCalm === true;
  return {
    serviceLevelTarget: sl,
    calmBaseline,
    tomOptions: {
      tomMode: ['TOM-0', 'TOM-1', 'TOM-2'].includes(t.tomMode) ? t.tomMode : 'TOM-1',
      missingPolicy: t.missingPolicy === 'STRICT' ? 'STRICT' : 'PROXY',
      unknownPolicy: t.unknownPolicy === 'HOLD' ? 'HOLD' : 'PROXY',
      restartStabilizationH: [0.5, 1, 2].includes(Number(t.restartStabilizationH)) ? Number(t.restartStabilizationH) : 1,
      fixSensitivity: ['FIX-S0', 'FIX-S1', 'FIX-S2', 'FIX-S3', 'FIX-S4'].includes(t.fixSensitivity) ? t.fixSensitivity : undefined,
      directional: !!t.directional,
      maxWaitH: Number(t.maxWaitDays) > 0 ? Number(t.maxWaitDays) * 24 : undefined,
      ocimfCheck: ['ADVISORY', 'STOP', 'OFF'].includes(t.ocimfCheck) ? t.ocimfCheck : 'ADVISORY',
      tpProxy: t.tpProxy === 'OCIMF_FETCH' ? 'OCIMF_FETCH' : 'SQRT',
      fetchKm: Number(t.fetchKm) > 0 ? Math.min(1000, Number(t.fetchKm)) : 100,
      // Batas per kapal (VesselWeatherLimit) untuk approach/mulai sandar; sumber pilihan sama dengan VWRM
      vesselLimits: VWL.normMode(body.vwrmOptions?.vesselLimits),
    },
    berthHeadingByLoc: body.berthHeadingByLoc || {}, // { [lokasi]: arah haluan kapal tertambat (°) } untuk pemeriksaan arah OCIMF
    fetchKmByLoc: body.fetchKmByLoc || {},
    weatherScenario: ['nominal', 'stress', 'both'].includes(body.layer2WeatherScenario) ? body.layer2WeatherScenario : 'nominal',
    // Sumber cuaca horizon: AUTO = Copernicus 3 jam dari PostgreSQL (aktual → WeatherForecast3h → analog history), lalu klimatologi
    weatherSource: body.layer2WeatherSource === 'CLIMATOLOGY' ? 'CLIMATOLOGY' : 'AUTO',
    analogYear: Number.isInteger(Number(body.layer2AnalogYear)) && Number(body.layer2AnalogYear) > 1990 ? Number(body.layer2AnalogYear) : null,
    vwrmPolicy: normalizeVwrmPolicy(body.vwrmOptions),
    rcVariantByLoc: body.rcVariantByLoc || {},
    pairCompatibility: body.pairCompatibility || {}, // { [vessel|location]: { restricted_departure_envelope, compatibility_study_id } }
    tankCapacityM3ByLoc: body.tankCapacityM3ByLoc || {},
    // L2-06: jumlah berth/jetty per lokasi (membatasi operasi simultan). Bawaan 1 di engine bila tidak diisi.
    berthsByLoc: body.berthsByLoc && typeof body.berthsByLoc === 'object' ? body.berthsByLoc : {},
    // L2-10: profil demand pembangkit per lokasi (baseload/follower/peaker) atau global; null = konstan.
    demandProfileByLoc: body.demandProfileByLoc && typeof body.demandProfileByLoc === 'object' ? body.demandProfileByLoc : {},
    demandProfile: ['baseload', 'follower', 'peaker'].includes(body.demandProfile) ? body.demandProfile : null,
    // L2-11: warm-up (hari) untuk menurunkan inventori awal dari periode sebelumnya (0 = pakai initialFillPct).
    warmupDays: Number(body.layer2WarmupDays) > 0 ? Math.min(90, Math.floor(Number(body.layer2WarmupDays))) : 0,
    // L2-01: kontrak data Hub-and-Spoke (opsional). Bila null, simulator H&S pakai auto-default (hub=storage terbesar, feeder≈35%).
    hub: body.hub && typeof body.hub === 'object' ? body.hub : null,
    // Isi tangki penerima di awal horizon (fraksi kapasitas). Prioritas: eksplisit → mode L1 (item 5) → calm 0.50 → filling_pct → 0.98.
    initialFillPct: (Number(body.layer2InitialFillPct) > 0 && Number(body.layer2InitialFillPct) <= 1) ? Number(body.layer2InitialFillPct)
      : initialFromMode != null ? initialFromMode
      : calmBaseline ? 0.5
      : (Number(body.params?.filling_pct) > 0 && Number(body.params?.filling_pct) <= 1 ? Number(body.params.filling_pct) : 0.98),
    // Semua kapal Layer 1 diuji (bawaan 'ALL', maks 60); angka = batasi N kapal termurah
    maxCandidates: body.layer2MaxCandidates == null || body.layer2MaxCandidates === 'ALL' || !(Number(body.layer2MaxCandidates) > 0) ? 60 : Math.min(60, Math.floor(Number(body.layer2MaxCandidates))),
  };
}

/** VWRM: 'REV06' (bawaan v6, Rev.06 terkoreksi) atau 'LEGACY' (batas kelas kecil/menengah/besar layer2Defaults). */
const RSP = require('./exceedResponses');
const EXCEED_ACTIONS = ['AUTO', 'REROUTE', 'SHELTER', 'WAIT', 'MANEUVER'];
const EXCEED_ACTION_LABEL = {
  AUTO: 'Otomatis Rev.06 §9 (reroute → shelter → contingency)',
  REROUTE: 'Utamakan rute terlindung (diterima walau lebih lama), bila tidak ada → shelter',
  SHELTER: 'Berangkat sesuai jadwal; di laut berlindung/hold di shelter terdekat',
  WAIT: 'Tunda berangkat sampai window aman; bila tetap kena di laut → shelter',
  MANEUVER: 'Berangkat; di laut kurangi kecepatan & atur haluan ke ombak (heave-to), tanpa shelter/reroute',
};

function normalizeVwrmPolicy(v = {}) {
  const x = v && typeof v === 'object' ? v : {};
  const vesselLimits = VWL.normMode(x.vesselLimits);
  // Respons bila Hs/angin ≥ batas hindari (pilihan pengguna) + kecepatan manuver (fraksi kecepatan dinas)
  // exceedActions = respons yang dicentang; exceedAction lalu hanya menjadi labelnya (mis. 'REROUTE+SHELTER')
  const exceedActions = RSP.isValidList(x.exceedActions) ? RSP.canonical(x.exceedActions) : undefined;
  const exceedAction = exceedActions ? exceedActions.join('+') : EXCEED_ACTIONS.includes(x.exceedAction) ? x.exceedAction : 'AUTO';
  const picked = exceedActions ? { exceedActions } : {};
  const maneuverSpeedFactor = Number(x.maneuverSpeedFactor) >= 0.2 && Number(x.maneuverSpeedFactor) <= 0.9 ? Number(x.maneuverSpeedFactor) : 0.5;
  if (x.mode === 'LEGACY') return { mode: 'LEGACY', vesselLimits, exceedAction, ...picked, maneuverSpeedFactor };
  return {
    mode: 'REV06',
    exceedAction, ...picked, maneuverSpeedFactor,
    vesselLimits, // AUTO = batas per kapal bila ada (VesselWeatherLimit), selain itu aturan; RULES = selalu aturan
    scenario: ['S0', 'S1', 'S2', 'S3', 'S4'].includes(x.scenario) ? x.scenario : 'S2',
    basis: x.basis === 'CAPACITY' ? 'CAPACITY' : 'LPP',
    windAvoid: x.windAvoid === 'REVIEW_ONLY' ? 'REVIEW_ONLY' : 'AVOID',
    hsLimitSource: ['ROL', 'HSMAX', 'MIN'].includes(x.hsLimitSource) ? x.hsLimitSource : 'ROL',
    allowReroute: x.allowReroute !== false,
    allowShelter: x.allowShelter !== false,
  };
}

/** Batas cuaca per kapal: VWRM transit (aturan vs per kapal) + TOM per fase untuk tiap profil, dan cek silang workbook. */
function vesselLimitBlock(vessel, opts) {
  const { getLimitSet, effectiveThreshold } = require('./tomLimits');
  const deps = { getLimitSet, effectiveThreshold };
  const mode = opts.tomOptions.vesselLimits;
  const pol = opts.vwrmPolicy || {};
  const prof = vwrmPolicy.profileFor(vessel, { basis: pol.basis || 'LPP' });
  const rules = prof ? vwrmPolicy.limitsFor(prof, pol.mode === 'REV06' ? pol : {}) : null;
  const vw = VWL.vwrmLimitsForVessel(rules, vessel, { ...pol, vesselLimits: mode });
  const tom = {};
  for (const pid of ['FIX_D', 'SBS_S', 'SBS_L', 'SBS_L_R']) {
    tom[pid] = { rules: VWL.tomPhaseLimits(pid, vessel, 'RULES', deps, opts.tomOptions.fixSensitivity).phases, active: VWL.tomPhaseLimits(pid, vessel, mode, deps, opts.tomOptions.fixSensitivity).phases, crossCheck: VWL.crossCheck(pid, vessel, 'AUTO', deps) };
  }
  return { mode, available: !!vessel.weatherLimit, source: vw?.limitSource || 'RULES', rulesProfile: prof?.profileId || null, vwrm: vw, tom, summary: VWL.describe(vessel), rules: VWL.RULE_TEXT };
}

function validateLayer2Options(o) {
  if (!Number.isFinite(o.serviceLevelTarget) || o.serviceLevelTarget < 0.5 || o.serviceLevelTarget > 1) {
    return 'serviceLevelTarget harus antara 50% dan 100% (0.5–1.0)';
  }
  return null;
}

async function climatologyFromDb(prisma, locs) {
  try {
    if (!prisma?.layer1WeatherGridCell || !locs.length) return null;
    const lats = locs.map((l) => l.latitude), lons = locs.map((l) => l.longitude);
    const cells = await prisma.layer1WeatherGridCell.findMany({
      where: { latitude: { gte: Math.min(...lats) - 2, lte: Math.max(...lats) + 2 }, longitude: { gte: Math.min(...lons) - 2, lte: Math.max(...lons) + 2 } },
      select: { latitude: true, longitude: true, monthlyHs: true },
    });
    if (!cells.length) return null;
    const cache = new Map();
    // monthlyHs = maksimum bulanan historis; rata-rata didekati 0.4 × maksimum (RESEARCH_PROXY)
    return (lat, lon, month) => {
      const k = `${Math.round(lat * 5)},${Math.round(lon * 5)}`;
      let c = cache.get(k);
      if (c === undefined) {
        c = null; let bd = Infinity;
        for (const x of cells) { const d = (x.latitude - lat) ** 2 + (x.longitude - lon) ** 2; if (d < bd) { bd = d; c = x; } }
        if (bd > 1) c = null;
        cache.set(k, c);
      }
      const v = c && Array.isArray(c.monthlyHs) ? Number(c.monthlyHs[month - 1]) : NaN;
      return Number.isFinite(v) && v > 0 ? Math.max(0.3, 0.4 * v) : null;
    };
  } catch (_) { return null; }
}

async function maybeForecastWindow(horizon, W) {
  try {
    const start = new Date(horizon.startDate).getTime();
    if (Math.abs(start - Date.now()) > 2 * 864e5 || !W?.loadWeatherWindow) return null;
    const win = await W.loadWeatherWindow(W.currentSlot(), 240);
    if (!win) return null;
    return { hours: 240, sample: (lat, lon, h) => win.sample(lat, lon, h) };
  } catch (_) { return null; }
}

/**
 * @param {object} a { base, l1, engine (hasil weatherRerun atau null), prisma, W (weatherService), runKey }
 */
async function runLayer2Operability({ base, l1, engine, prisma, W, runKey = 'layer2', log = null, onProgress = null, onSeries = null }) {
  const L2LOG = require('../layer2Log');
  await loadTomLimitsFromDb(prisma);
  const opts = normalizeLayer2Options(base);
  const err = validateLayer2Options(opts);
  if (err) throw Object.assign(new Error(err), { statusCode: 400 });
  const horizon = resolveHorizon(base);
  const p = base.params || {};
  const locs = l1.locations || [];
  const terminalLoc = locs.find((l) => l.type === 'terminal') || locs[0];
  const stopLocs = locs.filter((l) => l !== terminalLoc && (base.locations || []).includes(l.name));
  if (!terminalLoc || !stopLocs.length || [terminalLoc, ...stopLocs].some((l) => !Number.isFinite(l.latitude) || !Number.isFinite(l.longitude))) {
    throw Object.assign(new Error('Layer 2 operability memerlukan koordinat terminal dan seluruh lokasi penerima'), { statusCode: 422 });
  }
  // Basis energi per-terminal (GIIGNL, SAMA dengan engine Layer 1). Fallback ke 1000/LNG_M3_PER_BBTUD_DAY (24,04)
  // hanya bila terminal tak terdaftar di peta properti LNG (perilaku lama dipertahankan untuk terminal tak dikenal).
  const runMmbtuPerM3 = mmbtuPerM3For(terminalLoc.name, 1000 / LNG_M3_PER_BBTUD_DAY);
  const cp2 = l1.criticalPoints?.cp2_site?.sites || [];
  const plan = new Map((l1.infraPlan || []).map((x) => [x.name, x]));
  const vwrmLimits = await loadVwrmLimits(prisma);
  const monthlyHs = await climatologyFromDb(prisma, [terminalLoc, ...stopLocs]);
  const window = await maybeForecastWindow(horizon, W);
  // Copernicus 3 jam untuk seluruh lokasi + titik rute engine semua kandidat (satu kali, dipakai bersama semua kapal)
  let series = null, seriesError = null;
  const tWx0 = Date.now();
  if (opts.weatherSource === 'AUTO') {
    try {
      let gridSvc = null;
      try { gridSvc = require('../../weatherGridService'); } catch (_) { gridSvc = null; }
      const pts = [terminalLoc, ...stopLocs].map((l) => [l.latitude, l.longitude]);
      for (const r of Object.values(engine?.engineRoutes || {})) if (Array.isArray(r.waypoints)) pts.push(...densify(r.waypoints));
      const order = [terminalLoc, ...stopLocs, terminalLoc];
      for (let k = 1; k < order.length; k++) pts.push(...densify([[order[k - 1].latitude, order[k - 1].longitude], [order[k].latitude, order[k].longitude]]));
      for (const s of stopLocs) pts.push(...densify([[terminalLoc.latitude, terminalLoc.longitude], [s.latitude, s.longitude]]));
      series = await loadCopernicusSeries({ prisma, gridSvc, points: pts, startDate: horizon.startDate, hours: horizon.days * 24 + 21 * 24, analogYear: opts.analogYear });
      if (!series) seriesError = gridSvc ? 'Tidak ada frame Copernicus (WeatherGridFrame) untuk titik/rentang ini' : 'weatherGridService tidak dapat dimuat';
    } catch (e) { seriesError = e.message; series = null; }
  }
  // Deret yang sama dipakai pemanggil untuk tabel Sea Passage & popup rute Layer 2
  if (series && onSeries) { try { onSeries({ series, horizon }); } catch (e) { log?.warn(`profil sea passage horizon gagal: ${e.message}`); } }

  // Semua kapal yang layak di Layer 1 (seluruh skenario × topologi, biaya termurahnya), bukan hanya shortlist top-K
  const pool = Array.isArray(l1.l2Candidates) && l1.l2Candidates.length ? l1.l2Candidates : (l1.shortlist || []);
  const shortlist = pool.slice(0, opts.maxCandidates);
  if (log) {
    log.section('SIMULASI OPERABILITY HORIZON (VWRM + TOM + inventori)');
    log.kv('Kapal diuji', `${shortlist.length} dari ${pool.length} kapal Layer 1${pool.length > shortlist.length ? ` (dibatasi layer2MaxCandidates=${opts.maxCandidates})` : ''}`);
    log.kv('Horizon', `${horizon.days} hari mulai ${horizon.startDate}`);
    log.kv('Target service level', `${(opts.serviceLevelTarget * 100).toFixed(0)}%`);
    log.kv('Kebijakan VWRM', JSON.stringify(opts.vwrmPolicy));
    log.kv('Opsi TOM', JSON.stringify(opts.tomOptions));
    log.kv('Data cuaca', series ? `Copernicus 3 jam ${JSON.stringify(series.describe())}` : `klimatologi${seriesError ? ` (${seriesError})` : ''}`);
    log.kv('Durasi muat cuaca', `${((Date.now() - tWx0) / 1000).toFixed(1)} s (${series ? `${series.describe().cells} sel × ${series.describe().slots} slot` : 'tanpa deret'})`);
    if (series) { try { L2LOG.logLocationSeries(log, series, [terminalLoc, ...stopLocs], horizon.startDate, horizon.days); } catch (e) { log.warn(`log cuaca lokasi gagal: ${e.message}`); } }
  }
  // Rute engine per pasangan lokasi dari kapal mana pun (geometri sama) — dipakai bila kapal ini tidak punya rute engine sendiri
  const anyRoute = {};
  for (const [k, r] of Object.entries(engine?.engineRoutes || {})) { const [, from, to] = k.split('|'); if (!anyRoute[`${from}|${to}`]) anyRoute[`${from}|${to}`] = { nm: r.nm, waypoints: r.waypoints, fromVessel: k.split('|')[0] }; }
  const names = shortlist.map((s) => clean(s.vessel));
  const vesselRows = await prisma.vessel.findMany({ where: { name: { in: names } }, include: { operatingParam: true } }).catch(() => prisma.vessel.findMany({ where: { name: { in: names } } }));
  await VWL.attachVesselWeatherLimits(prisma, vesselRows);
  const byName = new Map(vesselRows.map((v) => [v.name, v]));
  const passedSet = engine?.passedVessels?.length ? new Set(engine.passedVessels) : null;
  const droppedMap = new Map((engine?.vesselFilter?.dropped || []).map((d) => [d.vessel, d.reason]));

  const candidates = [];
  for (let i = 0; i < shortlist.length; i++) {
    const sl = shortlist[i];
    const vName = clean(sl.vessel);
    const v = byName.get(vName);
    const l1Info = { rank: i + 1, costUsdMmbtu: sl.bestCostUsdMmbtu, sc: sl.sc, topology: sl.topology, primary: sl.primary };
    if (!v) { candidates.push({ vessel: vName, l1: l1Info, error: `Kapal ${vName} tidak ditemukan di database` }); continue; }
    const vessel = { ...v, borPctDay: v.borPctDay ?? v.operatingParam?.borPctDay, mblKn: v.operatingParam?.mblKn };
    const topology = sl.topology || base.topologyMode || 'milk-run';
    const legs = {};
    for (const [k, r] of Object.entries(engine?.engineRoutes || {})) {
      const [vn, from, to] = k.split('|');
      if (clean(vn) === vName) legs[`${from}|${to}`] = { nm: r.nm, waypoints: r.waypoints };
    }
    let routeNote = Object.keys(legs).length ? 'rute engine A* kapal ini' : null;
    if (!Object.keys(legs).length && Object.keys(anyRoute).length) {
      for (const [k, r] of Object.entries(anyRoute)) legs[k] = { nm: r.nm, waypoints: r.waypoints };
      routeNote = `rute engine A* kapal lain (${[...new Set(Object.values(anyRoute).map((r) => r.fromVessel))].join(', ')}) — geometri sama, draft belum diperiksa`;
    }
    if (!routeNote) routeNote = 'garis lurus × 1,15 (tidak ada rute engine)';
    const speed = Number(v.speedKnot) || 14;
    let cycleNm = 0; const order = [terminalLoc, ...stopLocs, terminalLoc];
    for (let k = 1; k < order.length; k++) cycleNm += legs[`${order[k - 1].name}|${order[k].name}`]?.nm || nmBetween([order[k - 1].latitude, order[k - 1].longitude], [order[k].latitude, order[k].longitude]) * 1.15;
    const nominalCycleDays = (cycleNm / speed + (stopLocs.length + 1) * 14) / 24;
    const stops = stopLocs.map((l) => {
      const pl = plan.get(l.name) || {};
      const site = cp2.find((s) => s.name === l.name);
      const rcRow = site?.levels?.find((x) => x.level === pl.level)?.rcs?.find((x) => x.rc === pl.rc);
      const demandM3Day = (Number(base.demand?.[l.name]) || 0) * 1000 / runMmbtuPerM3;
      const cover = topology === 'point-to-point' ? nominalCycleDays * stopLocs.length / Math.max(1, Number(base.numVessels) || 1) : nominalCycleDays;
      const userTank = Number(opts.tankCapacityM3ByLoc[l.name]);
      const tankCapM3 = userTank > 0 ? userTank : (rcRow?.storageM3 > 0 ? rcRow.storageM3 : Math.max(3 * demandM3Day, demandM3Day * cover * (Number(p.gross_storage_pct) || 1.1)) + demandM3Day);
      const heelM3 = tankCapM3 * (Number(p.unpumpable_pct) || 0.05);
      return {
        // Awal horizon: isi tangki = layer2InitialFillPct (bawaan = filling_pct Layer 1), sama dengan sub-engine
        name: l.name, lat: l.latitude, lon: l.longitude, demandM3Day, tankCapM3, heelM3, initialM3: tankCapM3 * opts.initialFillPct,
        tankSource: userTank > 0 ? 'input pengguna' : rcRow?.storageM3 > 0 ? `${pl.rc} storage Layer 1` : 'estimasi siklus × gross_storage_pct',
        siteLevel: pl.level || site?.detected?.level || 'MS3', rc: pl.rc || 'RC-1', rcVariant: opts.rcVariantByLoc[l.name],
        pair: opts.pairCompatibility[`${vName}|${l.name}`] || opts.pairCompatibility[vName],
        siteCurrentMs: Number.isFinite(site?.detected?.currentKt) ? site.detected.currentKt * 0.514444 : undefined,
        headingDeg: Number.isFinite(Number(opts.berthHeadingByLoc[l.name])) && opts.berthHeadingByLoc[l.name] !== '' ? Number(opts.berthHeadingByLoc[l.name]) : undefined,
        fetchKm: Number(opts.fetchKmByLoc[l.name]) > 0 ? Number(opts.fetchKmByLoc[l.name]) : undefined,
        demandProfile: opts.demandProfileByLoc[l.name] || opts.demandProfile || null, // L2-10
        berths: Number(opts.berthsByLoc[l.name]) > 0 ? Number(opts.berthsByLoc[l.name]) : undefined, // L2-06
      };
    });
    // Jumlah kapal: dari nama armada engine ("3x Nama Kapal") bila ada, lalu numVessels input, P2P = satu kapal per lokasi.
    const rawNames = (l1.criticalPoints?.cp1_scenario?.scenarios || []).flatMap((sc) => (sc.top || []).map((t) => String(t.vessel || '')));
    const multi = rawNames.map((n) => n.match(/^\s*(\d+)x\s+(.+)$/)).find((m) => m && clean(m[2]) === vName);
    // Jumlah kapal mengikuti hasil Layer 1 kapal ini ("Nx Nama" dari seluruh run L1), bukan hanya daftar top-5
    const fleetSize = topology === 'point-to-point' ? stopLocs.length : Math.max(1, Number(sl.fleetCount) > 0 ? Number(sl.fleetCount) : multi ? Number(multi[1]) : (Number(base.numVessels) || 1));
    // Opsi C: router A* penghindar-cuaca untuk reroute (dipakai horizonSimulator hanya saat leg memicu reroute).
    // Memanggil computeRoute dgn overlay weatherAvoid (bypass cache Layer 1 → tak mengubah Layer 1). Gagal → null (fallback proxy).
    // Memo per-kandidat (bucket waktu 3 hari) agar leg yang reroute berulang tidak memanggil A* ratusan kali.
    const vesselDraft = Number(vessel.draft);
    const wrMemo = new Map();
    const weatherRouteFn = (opts.weatherAvoidRouting === false || !(vesselDraft > 0)) ? null : (async ({ leg, departTH, policy, weather }) => {
      const fp = leg.fromPos || (leg.waypoints && leg.waypoints[0]);
      const tp = leg.toPos || (leg.waypoints && leg.waypoints[leg.waypoints.length - 1]);
      if (!fp || !tp) return null;
      const memoKey = `${leg.from}|${leg.to}|${Math.round((Number(departTH) || 0) / 72)}`;
      if (wrMemo.has(memoKey)) return wrMemo.get(memoKey);
      let result = null;
      try {
        const lim = policy && policy.limits;
        const hsAvoid = Number(lim?.hsAvoid) > 0 ? Number(lim.hsAvoid) : 3.5;
        const hsWarn = Number(lim?.hsWarn) > 0 ? Number(lim.hsWarn) : hsAvoid * 0.7;
        const rr = await computeRoute(
          { name: leg.from, lat: fp[0], lon: fp[1] },
          { name: leg.to, lat: tp[0], lon: tp[1] },
          { draft: vesselDraft, vesselName: vessel.name, speedKts: speed, bathyEngine: base.bathyEngine || engine?.bathyEngine,
            bottomTypeInner: p.bottomTypeInner, bottomTypeOuter: p.bottomTypeOuter,
            weatherAvoid: {
              sampleHs: (la, lo, tH) => { const w = weather(tH, la, lo); return w && Number.isFinite(Number(w.wave)) ? Number(w.wave) : 0; },
              departTH: Number(departTH) || 0, speedKts: speed, hsAvoid, hsWarn,
            } });
        if (rr && Array.isArray(rr.waypoints) && rr.waypoints.length >= 2 && Number(rr.distanceNm) > 0) {
          // Baseline apel-ke-apel: rute langsung engine YANG SAMA tanpa overlay cuaca (weatherAvoid=null → pakai cache Layer 1,
          // murah). Detour nyata = rute-cuaca − baseline ini, bukan vs leg.nm precomputed (sumber/grid bisa beda).
          let baselineNm = Number(leg.nm || 0);
          try {
            const br = await computeRoute(
              { name: leg.from, lat: fp[0], lon: fp[1] },
              { name: leg.to, lat: tp[0], lon: tp[1] },
              { draft: vesselDraft, vesselName: vessel.name, speedKts: speed, bathyEngine: base.bathyEngine || engine?.bathyEngine,
                bottomTypeInner: p.bottomTypeInner, bottomTypeOuter: p.bottomTypeOuter });
            if (br && Number(br.distanceNm) > 0) baselineNm = Number(br.distanceNm);
          } catch (e) { /* pakai leg.nm bila baseline gagal */ }
          result = { waypoints: rr.waypoints.map((wp) => [wp[0], wp[1]]), nm: Number(rr.distanceNm), baselineNm };
        }
      } catch (e) { result = null; }
      wrMemo.set(memoKey, result);
      return result;
    });
    const common = {
      startDate: horizon.startDate, horizonDays: horizon.days, vessel, fleetSize, topology, weatherRouteFn,
      terminal: { name: terminalLoc.name, lat: terminalLoc.latitude, lon: terminalLoc.longitude, siteLevel: 'MS2' },
      // Item 7: mode calm Zero-Deviation → storage BOR tangki darat = 0 (L1 tak menghitung susut tangki); selain itu pakai p apa adanya.
      stops, legs, params: opts.calmBaseline ? { ...p, storage_bor_pct_day: 0 } : p, serviceLevelTarget: opts.serviceLevelTarget, tomOptions: opts.tomOptions, vwrmLimits,
      vwrmPolicy: opts.vwrmPolicy.mode === 'REV06' ? opts.vwrmPolicy : null,
      berthsByLoc: opts.berthsByLoc, // L2-06: kapasitas berth per lokasi (antrean multikapal)
      warmupDays: opts.warmupDays, // L2-11: warm-up inventori awal
      hub: opts.hub || undefined, // L2-01: kontrak hub (opsional) untuk topologi hub-spoke
    };
    // Status engine cuaca 3 jam: REJECTED hanya bila engine memberi evaluasi gagal untuk kapal ini. Kapal yang sekadar tidak
    // muncul di tabel re-run (re-run hanya memakai skenario/topologi utama) BUKAN gagal — ditandai NOT_LISTED (catatan).
    // Alasan "Tidak diuji karena target minimal N kapal layak sudah terpenuhi" = engine berhenti lebih awal, BUKAN gagal → NOT_TESTED.
    const dropReason = droppedMap.get(vName);
    const notTested = dropReason && /tidak\s+diuji|not\s+tested|target minimal/i.test(dropReason);
    const engineStatus = !passedSet ? 'NOT_RUN' : passedSet.has(vName) ? 'PASSED' : droppedMap.has(vName) ? (notTested ? 'NOT_TESTED' : 'REJECTED') : 'NOT_LISTED';
    const out = { vessel: vName, l1: l1Info, engineStatus, engineDropped: engineStatus === 'REJECTED', engineReason: dropReason, engineScenario: engine?.scenario, engineMethod: engine?.method };
    out.vesselLimit = vesselLimitBlock(vessel, opts);
    try {
      if (opts.weatherScenario !== 'stress') {
        const wx = createWeatherProvider({ startDate: horizon.startDate, seed: `${runKey}`, window, series, monthlyHs });
        out.sim = await simulateHorizon({ ...common, weather: wx });
        out.sim.weather = { ...wx.describe(), stats: { ...wx.stats } };
      }
      if (opts.weatherScenario !== 'nominal') {
        const legList = Object.values(legs).length ? Object.entries(legs).map(([k, r]) => { const [f, t] = k.split('|'); const fp = [terminalLoc, ...stopLocs].find((x) => x.name === f); const tp = [terminalLoc, ...stopLocs].find((x) => x.name === t); return { ...r, fromPos: fp ? [fp.latitude, fp.longitude] : r.waypoints[0], toPos: tp ? [tp.latitude, tp.longitude] : r.waypoints[r.waypoints.length - 1] }; })
          : stopLocs.map((s) => ({ nm: nmBetween([terminalLoc.latitude, terminalLoc.longitude], [s.latitude, s.longitude]), fromPos: [terminalLoc.latitude, terminalLoc.longitude], toPos: [s.latitude, s.longitude] }));
        const storms = buildStressStorms({ legs: legList, sites: stops, horizonH: horizon.days * 24 });
        const wxS = createWeatherProvider({ startDate: horizon.startDate, seed: `${runKey}`, window, series, monthlyHs, storms });
        const stress = await simulateHorizon({ ...common, weather: wxS });
        stress.weather = { ...wxS.describe(), stats: { ...wxS.stats } };
        if (opts.weatherScenario === 'stress') out.sim = stress; else out.stress = stress;
      }
    } catch (e) { out.error = e.message; }
    out.routeNote = routeNote;
    // Snapshot input + cuaca 3 jam untuk unduhan "Excel perhitungan" (layer2Excel) — disimpan di record log run ini
    if (log?.attachExcel && out.sim) {
      // Point-to-point > 1 lokasi: tiap unit kapal dedicated ke satu lokasi (horizonSimulator) → satu workbook per lokasi tujuan
      // (1 unit, Terminal → lokasi → Terminal). Milk-run / hub-spoke: satu workbook untuk seluruh rute.
      const parts = topology === 'point-to-point' && stops.length > 1
        ? stops.map((s) => ({ key: `${vName} → ${s.name}`, common: { ...common, stops: [s] }, fleet: 1, p2p: { site: s.name, sites: stops.length, fleet: fleetSize } }))
        : [{ key: vName, common, fleet: fleetSize, p2p: null }];
      out.excelKeys = [];
      const why = [];
      for (const pt of parts) {
        try {
          const snap = require('../layer2Excel/snapshot').buildSnapshot({ vName, vessel, fleetSize: pt.fleet, topology, common: pt.common, out, opts, horizon, p2p: pt.p2p, mmbtuPerM3: runMmbtuPerM3,
            wxFactory: () => createWeatherProvider({ startDate: horizon.startDate, seed: `${runKey}`, window, series, monthlyHs }) });
          if (snap.unsupported) why.push(snap.unsupported); else { log.attachExcel(pt.key, snap); out.excelKeys.push(pt.key); }
        } catch (e) { why.push(`snapshot gagal: ${e.message}`); log.warn(`snapshot Excel ${pt.key} gagal: ${e.message}`); }
      }
      out.excelAvailable = out.excelKeys.length > 0;
      if (why.length) out.excelNote = [...new Set(why)].join('; ');
    }
    candidates.push(out);
    try { L2LOG.logCandidate(log, out, i, shortlist.length, { routeNote }); } catch (e) { log?.warn(`log kapal ${vName} gagal: ${e.message}`); }
    if (onProgress) onProgress({ index: i + 1, total: shortlist.length, vessel: vName, pass: out.sim?.pass });
  }

  const comparison = buildComparison(candidates, opts.serviceLevelTarget, require('./layer2Cost').ratesFromParams(p), runMmbtuPerM3);
  // L2-16: peringkat memakai biaya AKTUAL; seri dipecah oleh skor disrupsi (kandidat paling sedikit gangguan diunggulkan).
  const passing = comparison.filter((r) => r.l2.status === 'LOLOS L2').sort((a, b) =>
    ((a.l2.costUsdMmbtuActual ?? a.l2.costUsdMmbtuIndicative ?? Infinity) - (b.l2.costUsdMmbtuActual ?? b.l2.costUsdMmbtuIndicative ?? Infinity))
    || ((a.l2.disruptionScore ?? 0) - (b.l2.disruptionScore ?? 0)));
  const selected = passing[0]?.vessel || null;
  // L2-17: audit trail & versioning — stempel versi engine, waktu run, dan hash input (reproducibility).
  const inputDigest = {
    startDate: horizon.startDate, days: horizon.days, target: opts.serviceLevelTarget, tomOptions: opts.tomOptions, vwrmPolicy: opts.vwrmPolicy,
    berthsByLoc: opts.berthsByLoc, demandProfileByLoc: opts.demandProfileByLoc, demandProfile: opts.demandProfile, warmupDays: opts.warmupDays,
    initialFillPct: opts.initialFillPct, tankCapacityM3ByLoc: opts.tankCapacityM3ByLoc, locations: [terminalLoc.name, ...stopLocs.map((l) => l.name)], demand: base.demand,
  };
  const inputHash = require('crypto').createHash('sha256').update(JSON.stringify(inputDigest)).digest('hex').slice(0, 16);
  // payload ringan: playback penuh hanya untuk kandidat terpilih (atau kandidat pertama bila tidak ada yang lolos)
  const keepTrack = selected || candidates.find((c) => c.sim)?.vessel;
  // Playback lengkap SEMUA kapal yang diuji → file log run (GET /layers/layer2-playback/:runId?vessel=...), bukan di respons
  if (log?.attachPlayback) {
    for (const c of candidates) {
      if (!c.sim?.playback) continue;
      const status = comparison.find((r) => r.vessel === c.vessel)?.l2?.status || null;
      log.attachPlayback(c.vessel, {
        vessel: c.vessel, status, passedLayer2: status === 'LOLOS L2', selected: c.vessel === selected, horizon, serviceLevelTarget: opts.serviceLevelTarget,
        serviceLevel: c.sim.serviceLevel, keyEvents: c.sim.keyEvents, playback: c.sim.playback,
        stress: c.stress?.playback ? { serviceLevel: c.stress.serviceLevel, keyEvents: c.stress.keyEvents, playback: c.stress.playback } : null,
      });
    }
  }
  const results = candidates.map((c) => {
    // Payload ringan: playback hanya kandidat terpilih; untuk kapal lain milestone TOM hanya pada kunjungan tidak normal
    // (+3 pertama) dan event VWRM hanya pada leg tidak normal. Detail lengkap tetap ada di log Layer 2.
    const full = c.vessel === keepTrack;
    const strip = (s) => (s ? {
      ...s, playback: full ? s.playback : undefined,
      // deret per 3 jam (track leg / envSeries kunjungan) hanya di log; track leg sudah ada di playback kandidat terpilih
      tomCalls: (s.tomCalls || []).map((x) => (full ? { ...x, envSeries: undefined } : x.status === 'BERHASIL' && x.n > 3 ? { ...x, milestones: undefined, envSeries: undefined } : { ...x, envSeries: undefined })),
      vwrmLegs: (s.vwrmLegs || []).map((x) => (full ? { ...x, track: undefined } : x.status === 'NORMAL' && x.n > 3 ? { ...x, events: undefined, track: undefined } : { ...x, track: undefined })),
    } : s);
    return { vessel: c.vessel, l1: c.l1, engineStatus: c.engineStatus, engineDropped: c.engineDropped, error: c.error, routeNote: c.routeNote, excelAvailable: !!c.excelAvailable, excelKeys: c.excelKeys || (c.excelAvailable ? [c.vessel] : []), excelNote: c.excelNote || null, playbackAvailable: !!c.sim?.playback, sim: strip(c.sim), stress: strip(c.stress), vesselLimit: c.vesselLimit || null };
  });
  return {
    version: 'TOM Rev.03.1 + VWRM Rev.06 + batas per kapal (v14: audit P0-P1)', logId: log?.id || null, candidatesTested: shortlist.length, candidatesAvailable: pool.length,
    // L2-17: audit trail & versioning untuk reproducibility penelitian.
    audit: { engineVersion: 'Layer2 v14 (audit L2 P0-P1)', runAt: new Date().toISOString(), inputHash, nodeVersion: process.version, weatherSource: series ? 'copernicus-3h' : 'climatology', warmupDays: opts.warmupDays, storageBorPctDay: Number(p.storage_bor_pct_day ?? 0.04) },
    // L2-14: kalibrasi TOM — sumber batas & proxy yang dipakai (assumedDataPct per kandidat di sim.tom.assumedDataPct).
    tomCalibration: { limitSource: tomLimitSource(), tpProxy: opts.tomOptions.tpProxy, missingPolicy: opts.tomOptions.missingPolicy, unknownPolicy: opts.tomOptions.unknownPolicy, note: 'Batas TOM per profil/aktivitas/fase (Rev.03.1); START=AND, STOP=OR, missing≠PASS. Arus & curah hujan→visibilitas kini dari grid Copernicus (WeatherGridFrame current/precip) bila tersedia; proxy Tp/current/visibility hanya dipakai bila kolom itu kosong.' },
    exceedAction: opts.vwrmPolicy?.exceedAction || 'AUTO', exceedActionLabel: opts.vwrmPolicy?.exceedActions ? { ...EXCEED_ACTION_LABEL, [opts.vwrmPolicy.exceedAction]: RSP.describe(opts.vwrmPolicy.exceedActions) } : EXCEED_ACTION_LABEL, vesselLimitMode: opts.tomOptions.vesselLimits, vesselLimitRules: VWL.RULE_TEXT, tomLimitSource: tomLimitSource(), horizon, serviceLevelTarget: opts.serviceLevelTarget, tomOptions: opts.tomOptions, weatherScenario: opts.weatherScenario,
    vwrmLimits, tomTable51: table51(), sources: sourceReport(getLimitSet), ocimfCatalog: ocimf.catalog(), comparison,
    vwrmPolicy: opts.vwrmPolicy, vwrmCatalog: { ...vwrmPolicy.catalog(), hsMaxValidation: require('./vesselHsMax').VALIDATION },
    weatherData: { requested: opts.weatherSource, copernicus: series ? series.describe() : null, error: seriesError, analogYear: opts.analogYear, climatologyFromDb: !!monthlyHs, forecastWindowHours: window?.hours || 0 }, passedVessels: passing.map((r) => r.vessel), selectedVessel: selected,
    results,
    assumptions: [
      'Batas TOM disimpan per profil/aktivitas/fase (Rev.03.1); START memakai logika AND, STOP memakai logika OR, missing data ≠ PASS.',
      'VWRM memakai batas seagoing per kelas ukuran kapal; TOM memakai batas lokal per profil interface — keduanya dievaluasi terpisah.',
      'Cuaca horizon: deret 3 jam Copernicus dari PostgreSQL (WeatherGridFrame/WeatherGridCell, cadangan WeatherForecast3h) di setiap titik rute & lokasi; slot di luar data aktual memakai analog tanggal & jam yang sama dari tahun history lengkap terakhir; klimatologi hanya bila data tidak ada. Forecast dianggap sempurna (perfect forecast).',
      'VWRM v6: profil Rev.06 P1–P6 (Grade D, research operating limit) dengan profil berbasis LPP; zona Z0–Z4 + UNKNOWN; kapal tidak pernah berhenti di laut terbuka (shelter/contingency).',
      'Hs lokal = Hs offshore × faktor perlindungan kelas site (RESEARCH_PROXY); arus & curah hujan→visibilitas dari grid Copernicus bila ada, selainnya Tp/current/visibility diisi proxy bila missingPolicy = PROXY.',
      'TOM-2 (bila dipilih) memakai proxy utilisasi tali tambat & gerak manifold (grade D), bukan mooring analysis terkalibrasi; WLL 55% MBL baja / 50% MBL sintetis (OCIMF 2022 §2.1 hlm.9).',
      'Pemeriksaan OCIMF STS 2022 (konfigurasi 23–24 LNGC–LNGC, hlm.70–74) untuk profil SBS bersifat indikatif: kapal desain 174.000 m³; tanpa arah haluan tertambat dievaluasi pada gelombang dari samping (BEAM_RISK, tidak menghentikan transfer).',
      'Batas SBS-S berlaku untuk domain Toscana SSLNG 5.000–9.000 m³ / LOA 95–120 m (Rev.01 §2.3 hlm.11–12); kapal di luar domain ditandai compatibility belum ada.',
      'Biaya L2 indikatif = biaya L1 ÷ fill rate; tidak menambah biaya BBM detour/shelter.',
      'Awal horizon: isi tangki penerima = filling_pct Layer 1 (atau layer2InitialFillPct); batas isi = filling_pct, heel = unpumpable_pct; kapasitas tangki dari input, storage RC Layer 1, atau estimasi siklus × gross_storage_pct.',
    ],
  };
}

/** Bentuk horizonPlayback (dipakai Layer 3 & endpoint playback per kapal) dari entri playback satu kapal. */
function horizonPlaybackOf(e) {
  if (!e?.playback) return null;
  return {
    vessel: e.vessel, horizon: e.horizon, serviceLevel: e.serviceLevel, serviceLevelTarget: e.serviceLevelTarget, passedLayer2: !!e.passedLayer2, status: e.status || null,
    keyEvents: e.keyEvents, ...e.playback,
    stress: e.stress?.playback ? { serviceLevel: e.stress.serviceLevel, keyEvents: e.stress.keyEvents, ...e.stress.playback } : null,
  };
}

module.exports = { runLayer2Operability, normalizeLayer2Options, validateLayer2Options, normalizeVwrmPolicy, horizonPlaybackOf };
