'use strict';
/**
 * Orkestrator Layer 2 (TOM Rev.03.1 + VWRM + inventori horizon) di atas hasil Layer 1 & re-run engine cuaca.
 * Dipanggil dari services/supplychainLayers.js setelah L.runLayer(2, ...). Tidak mengubah biaya engine Layer 1;
 * menambah kelayakan operasional sepanjang time horizon pengguna dan tabel komparasi L1 → L2.
 */
const { simulateHorizon, resolveHorizon, LNG_M3_PER_BBTUD_DAY } = require('./horizonSimulator');
const { computeRoute } = require('../../spatialRouteService'); // Opsi C: router A* penghindar-cuaca (overlay weatherAvoid)
const { mmbtuPerM3For } = require('../../../utils/lngEnergyHelper');
const { preindexTimeSeriesByLocation, buildStepTargetArrayForStop } = require('../../../utils/tankSimulationCore');
const { demandBbtudOf, ghvBtuScfFor } = require('../demandUnits');
const WRS = require('../weatherRouteStore');
const { createWeatherProvider, buildStressStorms } = require('./weatherProvider');
const { loadVwrmLimits, nmBetween } = require('./vwrmEngine');
const { buildComparison, rankLayer2 } = require('./layerComparison');
const { ratesFromParams, lossesOf, idlePricesOf, blackoutPriceOf } = require('./layer2Cost');
const { table51, loadTomLimitsFromDb, tomLimitSource, getLimitSet } = require('./tomLimits');
const { sourceReport } = require('./tomSources');
const ocimf = require('./ocimfSts');
const vwrmPolicy = require('./vwrmPolicy');
const VWL = require('./vesselWeatherLimits');
const { vesselsOf } = require('../l1Design');
const { hasBor, borPctDayOf } = require('./boilOff');
const { hubBufferPlan, bufferParcelsOf } = require('../hubBuffer');
const { normalizeInitialInventoryConfig } = require('../../../utils/tankSimulationCore');
const { loadCopernicusSeries, densify } = require('./copernicusSeries');

const clean = (n) => String(n ?? '').replace(/^\s*\d+x\s+/i, '').replace(/^\s*\[K\d+\]\s*/i, '').replace(/\s*\((?:Armada Kembar|M|F\d+)\)\s*$/i, '').trim();

const CALM_SEA = { wave: 0.3, windKt: 4, waveDirDeg: 90, windDirDeg: 90, currentDirDeg: 270, currentMs: 0.1, precipMm: 0, source: 'calm' };

// Stempel logika: hasil uji sensitivitas dengan stempel berbeda tidak boleh dicampur dalam satu laporan.
// Naikkan nomornya setiap kali logika, data acuan atau parameter simulasi berubah: sweep hanya menghitung ulang bila stempel berbeda.
const LAYER2_LOGIC_VERSION = 'Layer2 v20 (idle per kejadian + kerugian blackout + BOG sepanjang siklus, gagal bila tangki kapal 0%, kandidat hub-spoke per hub dan feeder)';

/** Normalisasi input pengguna Layer 2 (dipakai juga oleh middleware). */
function normalizeLayer2Options(body = {}) {
  let sl = body.serviceLevelTarget ?? body.params?.serviceLevelTarget;
  sl = sl === '' || sl == null ? 0.97 : Number(sl); // L2-04 (audit item 4): default target 0.97, bukan 0.90
  if (Number.isFinite(sl) && sl > 1) sl /= 100; // terima 90 atau 0.9
  const t = body.tomOptions || {};
  // Audit item 5: isi awal tangki mengikuti pilihan Layer 1 (A03): startup = 0, steady_state = initial_tank_pct (bawaan 50%).
  // Hanya berlaku bila mode diberikan & layer2InitialFillPct tidak di-set eksplisit.
  const invMode = body.initial_inventory_mode ?? body.initialTankMode ?? body.params?.initial_inventory_mode;
  const initialFromMode = /^(startup|steady)/i.test(String(invMode ?? '')) ? normalizeInitialInventoryConfig({
    params: body.params, initialInventoryMode: invMode, initialTankPct: body.initial_tank_pct, fillingPct: body.params?.filling_pct,
  }).initialFraction : null;
  // Audit item 7: mode kalibrasi Zero-Deviation (calm) — paksa storage_bor=0 & isi awal dari mode L1 (bawaan 0.50),
  // TANPA mengubah default live-app (0.98 / 0.04%). Diaktifkan eksplisit oleh pemanggil/adapter.
  const calmBaseline = body.layer2CalmBaseline === true || body.zeroDeviationCalm === true;
  return {
    serviceLevelTarget: sl,
    calmBaseline,
    // Simulasi pembanding tanpa cuaca (rancangan & simulator sama) → penurunan service level murni akibat cuaca. Dipakai uji sensitivitas.
    // Cadangan kargo feeder di tangki hub (bawaan 1, biayanya masuk biaya Layer 2); 0 = tangki hub Layer 1 apa adanya. Lihat hubBuffer.js.
    hubBufferParcels: bufferParcelsOf(body.layer2HubBufferParcels),
    calmReference: body.layer2CalmReference === true,
    // Harga proksi energi yang tidak terlayani (HSD pembangkit, bukan BBM kapal): { low, moderate, high } USD/MMBtu
    blackoutPrice: blackoutPriceOf(body.layer2BlackoutPriceUsdMmbtu),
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
    // Dasar kapasitas tangki penerima: 'L1' = storage per lokasi rancangan Layer 1 (yang biayanya dihitung); 'RC' = storage konfigurasi terminal (≥10.000 m³)
    tankBasis: body.layer2TankBasis === 'RC' ? 'RC' : 'L1',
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
    // Semua kapal Layer 1 diuji (bawaan 'ALL', maks 60); angka = batasi N kapal termurah (maks 200, untuk uji sensitivitas)
    maxCandidates: body.layer2MaxCandidates == null || body.layer2MaxCandidates === 'ALL' || !(Number(body.layer2MaxCandidates) > 0) ? 60 : Math.min(200, Math.floor(Number(body.layer2MaxCandidates))),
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
  const bp = o.blackoutPrice;
  if (bp && !(bp.low <= bp.moderate && bp.moderate <= bp.high)) return 'Harga proksi blackout harus berurutan: rendah ≤ moderat ≤ tinggi';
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

/** Pasangan lokasi yang benar-benar dilayari satu kandidat, beserta kapal yang melayarinya. */
function legPairsOf(design, topology, vesselName, terminal, stops) {
  const pairs = [];
  const chain = (vessel, names) => { for (let k = 1; k < names.length; k++) if (names[k - 1] !== names[k]) pairs.push({ vessel, from: names[k - 1], to: names[k] }); };
  if (topology === 'hub-spoke' && design?.hub?.location) {
    chain(vesselName, [terminal, design.hub.location]);
    for (const f of design.hub.feeders) chain(f.vessel, [design.hub.location, ...f.spokes, design.hub.location]);
  } else if (design?.partitions?.length > 1) for (const x of design.partitions) chain(x.vessel, [terminal, ...x.stops, terminal]);
  else if (topology === 'point-to-point') for (const n of stops) chain(vesselName, [terminal, n]);
  else chain(vesselName, [terminal, ...(design?.order?.length ? design.order : stops), terminal]);
  return pairs;
}

/**
 * Geometri leg per kandidat: rute engine cuaca kapal kandidat → rute rancangan Layer 1 → router Layer 1 (SpatialRouteCache, hasil yang sama
 * dengan Layer 1) → rute kapal lain. Engine membuang waypoint baris hub-spoke/multi-kapal di luar pemenang; tanpa langkah router, topologi itu
 * dulu berlayar di garis lurus × 1,15 yang memotong daratan dan salah membaca cuaca.
 */
function createLegResolver({ base, engine, anyRoute, specOf, terminalLoc, stopLocs, log }) {
  const p = base.params || {};
  const locByName = new Map([terminalLoc, ...stopLocs].map((l) => [l.name, l]));
  const memo = new Map();
  const route = async (from, to, spec) => {
    const [a, b] = [from, to].sort();
    const key = `${a}|${b}|${Number(spec.draft).toFixed(2)}`;
    if (!memo.has(key)) {
      const A = locByName.get(a), B = locByName.get(b);
      memo.set(key, computeRoute({ name: a, lat: A.latitude, lon: A.longitude }, { name: b, lat: B.latitude, lon: B.longitude }, {
        draft: Number(spec.draft), vesselId: spec.id, vesselName: spec.name, speedKts: Number(spec.speedKnot) || 14, bathyEngine: (base.bathyEngine || p.bathyEngine || engine?.bathyEngine) === 'gebco' ? 'gebco' : 'batnas',
        bottomTypeInner: p.bottomTypeInner, bottomTypeOuter: p.bottomTypeOuter, outerChannelHs: p.outerChannelHs, silentConsole: true,
      }).then((r) => (Number(r?.distanceNm) > 0 && r.waypoints?.length > 1 ? { nm: Number(r.distanceNm), waypoints: r.waypoints.map((w) => [w[0], w[1]]) } : null))
        .catch((e) => { log?.warn(`rute ${a} → ${b} tidak tersedia: ${e.message}`); return null; }));
    }
    const r = await memo.get(key);
    return r && from !== a ? { nm: r.nm, waypoints: [...r.waypoints].reverse() } : r;
  };
  return async (sl) => {
    const design = sl.design || null, vName = clean(sl.vessel);
    const topology = sl.topology || base.topologyMode || 'milk-run';
    const team = new Set([vName, ...vesselsOf(design)]);
    const legs = {}, src = { own: 0, l1: 0, router: 0, other: new Set() };
    for (const [k, r] of Object.entries(engine?.engineRoutes || {})) {
      const [vn, from, to] = k.split('|');
      if (team.has(clean(vn)) && !legs[`${from}|${to}`]) { legs[`${from}|${to}`] = { nm: r.nm, waypoints: r.waypoints }; src.own++; }
    }
    for (const [k, r] of Object.entries(design?.legs || {})) if (!legs[k]?.waypoints && r.waypoints) { legs[k] = r; src.l1++; }
    for (const { vessel, from, to } of legPairsOf(design, topology, design?.hub?.mother || vName, terminalLoc.name, stopLocs.map((l) => l.name))) {
      if (legs[`${from}|${to}`]?.waypoints || legs[`${to}|${from}`]?.waypoints || !locByName.has(from) || !locByName.has(to)) continue;
      const spec = specOf(vessel);
      const r = Number(spec?.draft) > 0 ? await route(from, to, spec) : null;
      if (r) { legs[`${from}|${to}`] = r; src.router++; }
    }
    for (const [k, r] of Object.entries(anyRoute)) if (!legs[k]) { legs[k] = { nm: r.nm, waypoints: r.waypoints }; src.other.add(r.fromVessel); }
    const parts = [src.own ? 'rute engine A* kapal ini' : null, src.l1 ? 'rute rancangan Layer 1' : null, src.router ? 'router Layer 1 (A* batimetri)' : null].filter(Boolean);
    const routeNote = parts.length ? parts.join(' + ')
      : src.other.size ? `rute engine A* kapal lain (${[...src.other].join(', ')}) — geometri sama, draft belum diperiksa` : 'garis lurus × 1,15 (tidak ada rute engine)';
    return { legs, routeNote };
  };
}

/**
 * @param {object} a { base, l1, engine (hasil weatherRerun atau null), prisma, W (weatherService), runKey }
 */
async function runLayer2Operability({ base, l1, engine, prisma, W, runKey = 'layer2', log = null, onProgress = null, onSeries = null, persistRoutes = false }) {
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
  // File demand 3 jam pengguna (bila ada) menggerakkan inventori horizon, sama dengan simulasi tangki Layer 1
  const rawTs = base.demandTimeSeries || p.demandTimeSeries;
  const tsOpts = { horizonDays: horizon.days, startDate: horizon.startDate, hvBtuScf: ghvBtuScfFor(base, terminalLoc.name), mmbtuPerM3: runMmbtuPerM3 };
  const tsIndex = Array.isArray(rawTs) && rawTs.length ? preindexTimeSeriesByLocation(rawTs, tsOpts) : null;
  const demandSteps = (loc, demandM3Day) => {
    if (!tsIndex) return null;
    const b = buildStepTargetArrayForStop({ stop: { loc, demandM3Day }, preindexedTsMap: tsIndex, ...tsOpts });
    return b.usedTimeSeries ? b.targets : null;
  };
  const cp2 = l1.criticalPoints?.cp2_site?.sites || [];
  const plan = new Map((l1.infraPlan || []).map((x) => [x.name, x]));
  const vwrmLimits = await loadVwrmLimits(prisma);
  const monthlyHs = await climatologyFromDb(prisma, [terminalLoc, ...stopLocs]);
  const window = await maybeForecastWindow(horizon, W);
  // Semua kapal yang layak di Layer 1 (seluruh skenario × topologi, biaya termurahnya), bukan hanya shortlist top-K
  const pool = Array.isArray(l1.l2Candidates) && l1.l2Candidates.length ? l1.l2Candidates : (l1.shortlist || []);
  const shortlist = pool.slice(0, opts.maxCandidates);
  // Rute engine per pasangan lokasi dari kapal mana pun (geometri sama) — dipakai bila kapal ini tidak punya rute engine sendiri
  const anyRoute = {};
  for (const [k, r] of Object.entries(engine?.engineRoutes || {})) { const [, from, to] = k.split('|'); if (!anyRoute[`${from}|${to}`]) anyRoute[`${from}|${to}`] = { nm: r.nm, waypoints: r.waypoints, fromVessel: k.split('|')[0] }; }
  const names = [...new Set(shortlist.flatMap((s) => [clean(s.vessel), ...vesselsOf(s.design)]))];
  const vesselRows = await prisma.vessel.findMany({ where: { name: { in: names } }, include: { operatingParam: true } }).catch(() => prisma.vessel.findMany({ where: { name: { in: names } } }));
  await VWL.attachVesselWeatherLimits(prisma, vesselRows);
  const byName = new Map(vesselRows.map((v) => [v.name, v]));
  const specOf = (name) => { const v = byName.get(name); return v ? { ...v, borPctDay: v.borPctDay ?? v.operatingParam?.borPctDay, mblKn: v.operatingParam?.mblKn } : null; };
  const defaultBor = names.filter((n) => byName.has(n) && !hasBor(specOf(n)));
  // Geometri leg tiap kandidat dilengkapi SEBELUM deret cuaca dimuat, supaya sel cuaca di rute hub → satelit ikut terbaca.
  const legResolver = createLegResolver({ base, engine, anyRoute, specOf, terminalLoc, stopLocs, log });
  const legsByCandidate = [];
  for (const sl of shortlist) legsByCandidate.push(await legResolver(sl));

  // Copernicus 3 jam untuk seluruh lokasi + titik rute engine semua kandidat (satu kali, dipakai bersama semua kapal)
  let series = null, seriesError = null;
  const tWx0 = Date.now();
  if (opts.weatherSource === 'AUTO') {
    try {
      let gridSvc = null;
      try { gridSvc = require('../../weatherGridService'); } catch (_) { gridSvc = null; }
      const pts = [terminalLoc, ...stopLocs].map((l) => [l.latitude, l.longitude]);
      for (const r of Object.values(engine?.engineRoutes || {})) if (Array.isArray(r.waypoints)) pts.push(...densify(r.waypoints));
      const seenLeg = new Set(); // geometri sama antar-kapal cukup sekali
      for (const { legs } of legsByCandidate) for (const [k, r] of Object.entries(legs)) {
        const id = `${k.split('|').sort().join('|')}@${Math.round(r.nm)}`;
        if (r.waypoints && !seenLeg.has(id)) { seenLeg.add(id); pts.push(...densify(r.waypoints)); }
      }
      const order = [terminalLoc, ...stopLocs, terminalLoc];
      for (let k = 1; k < order.length; k++) pts.push(...densify([[order[k - 1].latitude, order[k - 1].longitude], [order[k].latitude, order[k].longitude]]));
      for (const s of stopLocs) pts.push(...densify([[terminalLoc.latitude, terminalLoc.longitude], [s.latitude, s.longitude]]));
      series = await loadCopernicusSeries({ prisma, gridSvc, points: pts, startDate: horizon.startDate, hours: horizon.days * 24 + 21 * 24, analogYear: opts.analogYear });
      if (!series) seriesError = gridSvc ? 'Tidak ada frame Copernicus (WeatherGridFrame) untuk titik/rentang ini' : 'weatherGridService tidak dapat dimuat';
    } catch (e) { seriesError = e.message; series = null; }
  }
  // Deret yang sama dipakai pemanggil untuk tabel Sea Passage & popup rute Layer 2
  if (series && onSeries) { try { onSeries({ series, horizon }); } catch (e) { log?.warn(`profil sea passage horizon gagal: ${e.message}`); } }

  // Identitas sumber cuaca untuk kunci rute hindar: forecast baru atau tahun analog lain → rute dihitung ulang
  const wxInfo = series?.describe();
  const weatherSourceId = wxInfo ? `fc${wxInfo.availability?.forecast?.from || '-'}_an${(wxInfo.analogYears || []).join('+') || '-'}` : null;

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
  const passedSet = engine?.passedVessels?.length ? new Set(engine.passedVessels) : null;
  const droppedMap = new Map((engine?.vesselFilter?.dropped || []).map((d) => [d.vessel, d.reason]));

  const idlePrices = idlePricesOf({ params: p, shipFuelUsdPerTon: base.layer2FuelUsdPerTon, terminalName: terminalLoc.name });
  const candidates = [];
  for (let i = 0; i < shortlist.length; i++) {
    const sl = shortlist[i];
    const vName = clean(sl.vessel);
    const design = sl.design || null;
    const l1Info = { rank: i + 1, costUsdMmbtu: sl.bestCostUsdMmbtu, sc: sl.sc, topology: sl.topology, primary: sl.primary, design };
    const partitions = (design?.partitions || []).length > 1 ? design.partitions : null;
    const unitNames = partitions ? partitions.map((x) => x.vessel) : [design?.hub?.mother || vName]; // nama kandidat hub-spoke bisa memuat hub dan feeder
    const missing = [...new Set(unitNames.filter((n) => !byName.has(n)))];
    if (missing.length) { candidates.push({ vessel: vName, l1: l1Info, error: `Kapal ${missing.join(', ')} tidak ditemukan di database` }); continue; }
    const vessel = specOf(unitNames[0]);
    const v = vessel;
    const topology = sl.topology || base.topologyMode || 'milk-run';
    const { legs, routeNote } = legsByCandidate[i];
    // Urutan kunjungan mengikuti rute optimal Layer 1, bukan urutan input lokasi
    const orderIdx = new Map((design?.order || []).map((n, k) => [n, k]));
    const visitLocs = orderIdx.size ? [...stopLocs].sort((x, y) => (orderIdx.get(x.name) ?? 1e6) - (orderIdx.get(y.name) ?? 1e6)) : stopLocs;
    const speed = Number(v.speedKnot) || 14;
    let cycleNm = 0; const order = [terminalLoc, ...visitLocs, terminalLoc];
    for (let k = 1; k < order.length; k++) cycleNm += legs[`${order[k - 1].name}|${order[k].name}`]?.nm || nmBetween([order[k - 1].latitude, order[k - 1].longitude], [order[k].latitude, order[k].longitude]) * 1.15;
    const nominalCycleDays = (cycleNm / speed + (stopLocs.length + 1) * 14) / 24;
    const stops = visitLocs.map((l) => {
      const pl = plan.get(l.name) || {};
      const site = cp2.find((s) => s.name === l.name);
      const rcRow = site?.levels?.find((x) => x.level === pl.level)?.rcs?.find((x) => x.rc === pl.rc);
      const demandM3Day = demandBbtudOf(base, l.name, terminalLoc.name) * 1000 / runMmbtuPerM3;
      const cover = topology === 'point-to-point' ? nominalCycleDays * stopLocs.length / Math.max(1, Number(base.numVessels) || 1) : nominalCycleDays;
      const userTank = Number(opts.tankCapacityM3ByLoc[l.name]);
      // Prioritas tangki: input pengguna → terminal terapung yang dipilih pengguna → rancangan Layer 1 → storage RC → estimasi siklus.
      // Storage RC punya batas bawah 10.000 m³ (≈ berbulan-bulan stok di lokasi kecil) sehingga dulu menutupi semua gangguan cuaca.
      const l1Tank = Number(design?.storageM3ByLoc?.[l.name]) || 0;
      const rcTank = Number(rcRow?.storageM3) || 0;
      const floatingPicked = pl.userSelected && rcTank > 0 && rcRow.receiver && rcRow.receiver !== 'LNGC';
      const tankFrom = userTank > 0 ? 'USER' : floatingPicked || (opts.tankBasis === 'RC' && rcTank > 0) ? 'RC' : l1Tank > 0 ? 'L1' : rcTank > 0 ? 'RC' : 'EST';
      const tankCapM3 = { USER: userTank, RC: rcTank, L1: l1Tank, EST: Math.max(3 * demandM3Day, demandM3Day * cover * (Number(p.gross_storage_pct) || 1.1)) + demandM3Day }[tankFrom];
      const heelM3 = tankCapM3 * (Number(p.unpumpable_pct) || 0.05);
      return {
        // Isi awal tangki sama dengan sub-engine (opts.initialFillPct)
        name: l.name, lat: l.latitude, lon: l.longitude, demandM3Day, tankCapM3, heelM3, initialM3: tankCapM3 * opts.initialFillPct,
        tankSource: { USER: 'input pengguna', RC: `storage ${pl.rc}`, L1: 'rancangan storage Layer 1', EST: 'estimasi siklus × gross_storage_pct' }[tankFrom],
        siteLevel: pl.level || site?.detected?.level || 'MS3', rc: pl.rc || 'RC-1', rcVariant: opts.rcVariantByLoc[l.name],
        pair: opts.pairCompatibility[`${vName}|${l.name}`] || opts.pairCompatibility[vName],
        siteCurrentMs: Number.isFinite(site?.detected?.currentKt) ? site.detected.currentKt * 0.514444 : undefined,
        headingDeg: Number.isFinite(Number(opts.berthHeadingByLoc[l.name])) && opts.berthHeadingByLoc[l.name] !== '' ? Number(opts.berthHeadingByLoc[l.name]) : undefined,
        fetchKm: Number(opts.fetchKmByLoc[l.name]) > 0 ? Number(opts.fetchKmByLoc[l.name]) : undefined,
        demandProfile: opts.demandProfileByLoc[l.name] || opts.demandProfile || null, // L2-10
        demandStepsM3: demandSteps(l.name, demandM3Day),
        berths: Number(opts.berthsByLoc[l.name]) > 0 ? Number(opts.berthsByLoc[l.name]) : undefined, // L2-06
      };
    });
    // Jumlah kapal: dari nama armada engine ("3x Nama Kapal") bila ada, lalu numVessels input, P2P = satu kapal per lokasi.
    const rawNames = (l1.criticalPoints?.cp1_scenario?.scenarios || []).flatMap((sc) => (sc.top || []).map((t) => String(t.vessel || '')));
    const multi = rawNames.map((n) => n.match(/^\s*(\d+)x\s+(.+)$/)).find((m) => m && clean(m[2]) === vName);
    // Jumlah kapal mengikuti hasil Layer 1 kapal ini ("Nx Nama" dari seluruh run L1), bukan hanya daftar top-5
    const fleetSize = partitions ? partitions.length : topology === 'point-to-point' ? stopLocs.length : Math.max(1, Number(sl.fleetCount) > 0 ? Number(sl.fleetCount) : multi ? Number(multi[1]) : (Number(base.numVessels) || 1));
    const mixed = partitions && new Set(unitNames).size > 1;
    const fleetPartitions = partitions ? partitions.map((x, k) => ({ vessel: specOf(x.vessel), count: 1, stops: x.stops, label: mixed && unitNames.filter((n) => n === x.vessel).length === 1 ? x.vessel : `${x.vessel} #${k + 1}` })) : undefined;
    // Hub-spoke: hub, storage, kapal feeder dan pembagian satelit dari rancangan Layer 1; isian pengguna (opts.hub) menimpa.
    const feeders = (design?.hub?.feeders || []).map((f) => ({ vessel: specOf(f.vessel), spokes: f.spokes }));
    const hubTank = stops.find((x) => x.name === design?.hub?.location);
    // Tangki hub isian pengguna dipakai apa adanya, tanpa cadangan tambahan.
    const hubBuffer = topology === 'hub-spoke' && hubTank && !(Number(opts.tankCapacityM3ByLoc[hubTank.name]) > 0) && !(Number(opts.hub?.storageM3) > 0) ? hubBufferPlan({
      parcels: opts.hubBufferParcels, l1HubM3: design.storageM3ByLoc?.[hubTank.name], hubTankM3: hubTank.tankCapM3, feeders,
      tankByLoc: Object.fromEntries(stops.map((x) => [x.name, x.tankCapM3])), params: p,
      annualDemandMmbtu: stops.reduce((a, x) => a + x.demandM3Day, 0) * 365 * runMmbtuPerM3,
    }) : null;
    const hubContract = topology !== 'hub-spoke' ? undefined : (design?.hub?.location && feeders.length && feeders.every((f) => f.vessel)
      ? { location: design.hub.location, storageM3: hubBuffer?.storageM3 ?? hubTank?.tankCapM3 ?? 0, feeders, source: `rancangan hub-spoke Layer 1${hubBuffer?.addedM3 ? ` + cadangan ${opts.hubBufferParcels} kargo feeder (${hubBuffer.addedM3.toLocaleString('id-ID')} m³)` : ''}`, ...(opts.hub || {}) } : opts.hub || undefined);
    // Opsi C: router A* penghindar-cuaca untuk reroute (dipakai horizonSimulator hanya saat leg memicu reroute).
    // Memanggil computeRoute dgn overlay weatherAvoid (bypass cache Layer 1 → tak mengubah Layer 1). Gagal → null (fallback proxy).
    // Satu rute per slot keberangkatan 3 jam; tersimpan di SpatialRouteCache (weatherRouteStore) untuk kapal & run berikutnya.
    const wrMemo = new Map();
    let stressActive = false;
    const weatherRouteFn = (opts.weatherAvoidRouting === false || !(Number(vessel.draft) > 0)) ? null : (async ({ leg, vessel: unit, departTH, policy, weather }) => {
      const vesselDraft = Number(unit?.draft) || Number(vessel.draft), speedKts = Number(unit?.speedKnot) || speed, unitName = unit?.name || vessel.name;
      const fp = leg.fromPos || (leg.waypoints && leg.waypoints[0]);
      const tp = leg.toPos || (leg.waypoints && leg.waypoints[leg.waypoints.length - 1]);
      if (!fp || !tp) return null;
      const slotH = Math.floor((Number(departTH) || 0) / 3) * 3; // satu rute per slot keberangkatan 3 jam
      const memoKey = `${unitName}|${leg.from}|${leg.to}|${slotH}`;
      if (wrMemo.has(memoKey)) return wrMemo.get(memoKey);
      let result = null;
      try {
        const lim = policy && policy.limits;
        const hsAvoid = Number(lim?.hsAvoid) > 0 ? Number(lim.hsAvoid) : 3.5;
        const hsWarn = Number(lim?.hsWarn) > 0 ? Number(lim.hsWarn) : hsAvoid * 0.7;
        // Rute tersimpan hanya dipakai ulang bila cuacanya deret Copernicus (klimatologi/stress diacak per run)
        const dbKey = series ? WRS.detourKey({ from: leg.from, to: leg.to, draft: vesselDraft, speedKt: speedKts, bathyEngine: base.bathyEngine || engine?.bathyEngine,
          bottomTypeInner: p.bottomTypeInner, bottomTypeOuter: p.bottomTypeOuter, hsAvoid, hsWarn,
          slotIso: new Date(new Date(horizon.startDate).getTime() + slotH * 36e5).toISOString(), source: weatherSourceId }) : null;
        let rr = null;
        if (dbKey && !stressActive) { try { const hit = await WRS.loadDetour(prisma, dbKey); if (hit) rr = { waypoints: hit.waypoints, distanceNm: hit.nm }; } catch (_) { /* hitung ulang */ } }
        if (!rr) {
          rr = await computeRoute(
            { name: leg.from, lat: fp[0], lon: fp[1] },
            { name: leg.to, lat: tp[0], lon: tp[1] },
            { draft: vesselDraft, vesselName: unitName, speedKts, bathyEngine: base.bathyEngine || engine?.bathyEngine,
              bottomTypeInner: p.bottomTypeInner, bottomTypeOuter: p.bottomTypeOuter,
              weatherAvoid: {
                sampleHs: (la, lo, tH) => { const w = weather(tH, la, lo); return w && Number.isFinite(Number(w.wave)) ? Number(w.wave) : 0; },
                departTH: slotH, speedKts, hsAvoid, hsWarn,
              } });
          if (dbKey && !stressActive && Array.isArray(rr?.waypoints) && rr.waypoints.length >= 2 && Number(rr.distanceNm) > 0) {
            WRS.saveDetour(prisma, dbKey, { from: leg.from, to: leg.to, vessel: unitName, draft: vesselDraft, nm: Number(rr.distanceNm), waypoints: rr.waypoints.map((wp) => [wp[0], wp[1]]), minDepth: rr.minDepth, maxDepth: rr.maxDepth, safeDepth: rr.safeDepth })
              .catch((e) => log?.warn(`rute hindar cuaca tidak tersimpan: ${e.message}`));
          }
        }
        if (rr && Array.isArray(rr.waypoints) && rr.waypoints.length >= 2 && Number(rr.distanceNm) > 0) {
          // Baseline apel-ke-apel: rute langsung engine YANG SAMA tanpa overlay cuaca (weatherAvoid=null → pakai cache Layer 1,
          // murah). Detour nyata = rute-cuaca − baseline ini, bukan vs leg.nm precomputed (sumber/grid bisa beda).
          let baselineNm = Number(leg.nm || 0);
          try {
            const br = await computeRoute(
              { name: leg.from, lat: fp[0], lon: fp[1] },
              { name: leg.to, lat: tp[0], lon: tp[1] },
              { draft: vesselDraft, vesselName: unitName, speedKts, bathyEngine: base.bathyEngine || engine?.bathyEngine,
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
      startDate: horizon.startDate, horizonDays: horizon.days, vessel, fleetSize, fleetPartitions, topology, weatherRouteFn,
      terminal: { name: terminalLoc.name, lat: terminalLoc.latitude, lon: terminalLoc.longitude, siteLevel: 'MS2' },
      // Item 7: mode calm Zero-Deviation → storage BOR tangki darat = 0 (L1 tak menghitung susut tangki); selain itu pakai p apa adanya.
      stops, legs, params: opts.calmBaseline ? { ...p, storage_bor_pct_day: 0 } : p, serviceLevelTarget: opts.serviceLevelTarget, tomOptions: opts.tomOptions, vwrmLimits,
      vwrmPolicy: opts.vwrmPolicy.mode === 'REV06' ? opts.vwrmPolicy : null,
      berthsByLoc: opts.berthsByLoc, // L2-06: kapasitas berth per lokasi (antrean multikapal)
      warmupDays: opts.warmupDays, // L2-11: warm-up inventori awal
      hub: hubContract, // L2-01: kontrak hub untuk topologi hub-spoke
    };
    // Status engine cuaca 3 jam: REJECTED hanya bila engine memberi evaluasi gagal untuk kapal ini. Kapal yang sekadar tidak
    // muncul di tabel re-run (re-run hanya memakai skenario/topologi utama) BUKAN gagal — ditandai NOT_LISTED (catatan).
    // Alasan "Tidak diuji karena target minimal N kapal layak sudah terpenuhi" = engine berhenti lebih awal, BUKAN gagal → NOT_TESTED.
    const droppedUnit = unitNames.find((n) => droppedMap.has(n));
    const dropReason = droppedMap.get(droppedUnit);
    const notTested = dropReason && /tidak\s+diuji|not\s+tested|target minimal/i.test(dropReason);
    const engineStatus = !passedSet ? 'NOT_RUN' : unitNames.every((n) => passedSet.has(n)) ? 'PASSED' : droppedUnit ? (notTested ? 'NOT_TESTED' : 'REJECTED') : 'NOT_LISTED';
    const out = { vessel: vName, l1: l1Info, engineStatus, engineDropped: engineStatus === 'REJECTED', engineReason: dropReason, engineScenario: engine?.scenario, engineMethod: engine?.method };
    out.hubBuffer = hubBuffer;
    out.vesselLimit = vesselLimitBlock(vessel, opts);
    try {
      if (opts.weatherScenario !== 'stress') {
        const wx = createWeatherProvider({ startDate: horizon.startDate, seed: `${runKey}`, window, series, monthlyHs });
        out.sim = await simulateHorizon({ ...common, weather: wx });
        out.sim.weather = { ...wx.describe(), stats: { ...wx.stats } };
      }
      if (opts.calmReference && out.sim) {
        const calm = await simulateHorizon({ ...common, weatherRouteFn: null, recordTrack: false, weather: { sample: () => ({ ...CALM_SEA }) } });
        out.sim.calmReference = {
          serviceLevel: calm.serviceLevel, energyServiceLevel: calm.kpi.energyServiceLevel, trips: calm.trips, stockoutH: Math.max(0, ...calm.sites.map((x) => x.stockoutH)),
          sites: calm.sites.map((x) => ({ name: x.name, serviceLevel: x.serviceLevel })),
        };
      }
      if (opts.weatherScenario !== 'nominal') {
        const legList = Object.values(legs).length ? Object.entries(legs).map(([k, r]) => { const [f, t] = k.split('|'); const fp = [terminalLoc, ...stopLocs].find((x) => x.name === f); const tp = [terminalLoc, ...stopLocs].find((x) => x.name === t); return { ...r, fromPos: fp ? [fp.latitude, fp.longitude] : r.waypoints[0], toPos: tp ? [tp.latitude, tp.longitude] : r.waypoints[r.waypoints.length - 1] }; })
          : stopLocs.map((s) => ({ nm: nmBetween([terminalLoc.latitude, terminalLoc.longitude], [s.latitude, s.longitude]), fromPos: [terminalLoc.latitude, terminalLoc.longitude], toPos: [s.latitude, s.longitude] }));
        const storms = buildStressStorms({ legs: legList, sites: stops, horizonH: horizon.days * 24 });
        const wxS = createWeatherProvider({ startDate: horizon.startDate, seed: `${runKey}`, window, series, monthlyHs, storms });
        stressActive = true; wrMemo.clear(); // cuaca stress berbeda: rute nominal tidak berlaku
        const stress = await simulateHorizon({ ...common, weather: wxS });
        stress.weather = { ...wxS.describe(), stats: { ...wxS.stats } };
        if (opts.weatherScenario === 'stress') out.sim = stress; else out.stress = stress;
      }
      for (const s of [out.sim, out.stress]) if (s) s.losses = lossesOf(s, { mmbtuPerM3: runMmbtuPerM3, blackoutPrice: opts.blackoutPrice, idlePrices });
    } catch (e) { out.error = e.message; }
    out.routeNote = routeNote;
    // Deret posisi & cuaca 3 jam tiap pelayaran → SpatialRouteCache. Bila gagal, deret tetap di file log seperti semula.
    if (persistRoutes) {
      const voyage = { runId: runKey, vessel: vName, draft: v.draft, startDate: horizon.startDate };
      try {
        if (out.sim?.playback) out.voyagesSaved = await WRS.saveVoyages(prisma, { ...voyage, playback: out.sim.playback });
        if (out.stress?.playback) await WRS.saveVoyages(prisma, { ...voyage, scenario: 'stress', playback: out.stress.playback });
        out.routesInDb = true;
      } catch (e) { out.routesInDb = false; log?.warn(`rute 3 jam ${vName} tidak tersimpan ke database: ${e.message}`); }
    }
    // Snapshot input + cuaca 3 jam untuk unduhan "Excel perhitungan" (layer2Excel) — disimpan di record log run ini
    if (log?.attachExcel && out.sim) {
      // Point-to-point > 1 lokasi: tiap unit kapal dedicated ke satu lokasi (horizonSimulator) → satu workbook per lokasi tujuan
      // (1 unit, Terminal → lokasi → Terminal). Milk-run / hub-spoke: satu workbook untuk seluruh rute.
      const parts = topology === 'point-to-point' && stops.length > 1
        ? stops.map((s) => ({ key: `${vName} → ${s.name}`, common: { ...common, stops: [s], fleetPartitions: undefined, vessel: fleetPartitions?.find((x) => x.stops.includes(s.name))?.vessel || vessel }, fleet: 1, p2p: { site: s.name, sites: stops.length, fleet: fleetSize } }))
        : [{ key: vName, common, fleet: fleetSize, p2p: null }];
      out.excelKeys = [];
      const why = [];
      for (const pt of parts) {
        try {
          const snap = require('../layer2Excel/snapshot').buildSnapshot({ vName, vessel: pt.common.vessel, fleetSize: pt.fleet, topology, common: pt.common, out, opts, horizon, p2p: pt.p2p, mmbtuPerM3: runMmbtuPerM3,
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

  const comparison = buildComparison(candidates, opts.serviceLevelTarget, ratesFromParams(p), runMmbtuPerM3);
  // L2-16: peringkat memakai biaya AKTUAL; seri dipecah oleh skor disrupsi (kandidat paling sedikit gangguan diunggulkan).
  const passing = rankLayer2(comparison).filter((r) => r.l2.status === 'LOLOS L2');
  const selected = passing[0]?.vessel || null;
  // L2-17: audit trail & versioning — stempel versi engine, waktu run, dan hash input (reproducibility).
  const inputDigest = {
    startDate: horizon.startDate, days: horizon.days, target: opts.serviceLevelTarget, tomOptions: opts.tomOptions, vwrmPolicy: opts.vwrmPolicy,
    berthsByLoc: opts.berthsByLoc, demandProfileByLoc: opts.demandProfileByLoc, demandProfile: opts.demandProfile, warmupDays: opts.warmupDays,
    initialFillPct: opts.initialFillPct, tankCapacityM3ByLoc: opts.tankCapacityM3ByLoc, tankBasis: opts.tankBasis, hubBufferParcels: opts.hubBufferParcels, blackoutPrice: opts.blackoutPrice, idlePrices, logic: LAYER2_LOGIC_VERSION, locations: [terminalLoc.name, ...stopLocs.map((l) => l.name)], demand: base.demand,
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
        routesInDb: !!c.routesInDb,
        serviceLevel: c.sim.serviceLevel, keyEvents: c.sim.keyEvents, playback: c.routesInDb ? WRS.withoutTracks(c.sim.playback) : c.sim.playback,
        stress: c.stress?.playback ? { serviceLevel: c.stress.serviceLevel, keyEvents: c.stress.keyEvents, playback: c.routesInDb ? WRS.withoutTracks(c.stress.playback) : c.stress.playback } : null,
      });
    }
  }
  const results = candidates.map((c) => {
    // Payload ringan: playback hanya kandidat terpilih; untuk kapal lain milestone TOM hanya pada kunjungan tidak normal
    // (+3 pertama) dan event VWRM hanya pada leg tidak normal. Detail lengkap tetap ada di log Layer 2.
    const full = c.vessel === keepTrack;
    const strip = (s) => (s ? {
      ...s, playback: full ? s.playback : undefined,
      // kapal lain: 60 kejadian menunggu terlama; daftar lengkapnya ada di log Layer 2
      idle: s.idle && !full && s.idle.events.length > 60 ? { ...s.idle, eventsTotal: s.idle.events.length, events: [...s.idle.events].sort((a, b) => b.hours - a.hours).slice(0, 60).sort((a, b) => a.n - b.n) } : s.idle,
      // deret per 3 jam (track leg / envSeries kunjungan) hanya di log; track leg sudah ada di playback kandidat terpilih
      tomCalls: (s.tomCalls || []).map((x) => (full ? { ...x, envSeries: undefined } : x.status === 'BERHASIL' && x.n > 3 ? { ...x, milestones: undefined, envSeries: undefined } : { ...x, envSeries: undefined })),
      vwrmLegs: (s.vwrmLegs || []).map((x) => (full ? { ...x, track: undefined } : x.status === 'NORMAL' && x.n > 3 ? { ...x, events: undefined, track: undefined } : { ...x, track: undefined })),
    } : s);
    return { vessel: c.vessel, l1: c.l1, engineStatus: c.engineStatus, engineDropped: c.engineDropped, error: c.error, routeNote: c.routeNote, hubBuffer: c.hubBuffer || null, excelAvailable: !!c.excelAvailable, excelKeys: c.excelKeys || (c.excelAvailable ? [c.vessel] : []), excelNote: c.excelNote || null, playbackAvailable: !!c.sim?.playback, sim: strip(c.sim), stress: strip(c.stress), vesselLimit: c.vesselLimit || null };
  });
  return {
    version: `TOM Rev.03.1 + VWRM Rev.06 + batas per kapal · ${LAYER2_LOGIC_VERSION}`, logId: log?.id || null, candidatesTested: shortlist.length, candidatesAvailable: pool.length,
    // L2-17: audit trail & versioning untuk reproducibility penelitian.
    audit: { engineVersion: LAYER2_LOGIC_VERSION, runAt: new Date().toISOString(), inputHash, nodeVersion: process.version, weatherSource: series ? 'copernicus-3h' : 'climatology', warmupDays: opts.warmupDays, storageBorPctDay: Number(p.storage_bor_pct_day ?? 0.04) },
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
      'Biaya L2 = biaya L1 ÷ porsi demand terpenuhi + biaya menunggu (BBM kapal saat diam dan LNG yang menguap saat menunggu) ÷ energi terlayani. Sewa kapal tidak ditambah karena sudah dibayar setahun penuh di Layer 1. BBM tambahan karena speed loss atau memutar belum ditambahkan.',
      `Kerugian blackout = energi tidak terlayani setelah kargo pertama × harga proksi ${opts.blackoutPrice.low}/${opts.blackoutPrice.moderate}/${opts.blackoutPrice.high} USD/MMBtu (HSD pembangkit, bukan BBM kapal dan bukan denda aktual). Ditampilkan terpisah dan tidak mengubah peringkat.`,
      ...(defaultBor.length ? [`Laju penguapan (BOR) ${defaultBor.join(', ')} kosong di database; dipakai ${borPctDayOf({}, p.bog_pct)} %/hari, sama dengan Layer 1. Isi data kapalnya untuk hasil yang lebih tepat.`] : []),
      'BOG kapal dihitung sepanjang siklus dengan BOR yang sama, seperti Layer 1: berlayar bermuatan atau kosong, muat, bongkar, antre, dan menunggu. Bila tangki kapal habis menguap sampai 0%, kapal gagal. Saat dry-dock tidak dihitung.',
      'Awal horizon: isi tangki penerima mengikuti kondisi awal Layer 1 (startup 0% atau steady-state %); jam sebelum kargo pertama saat startup = commissioning, bukan stockout; batas isi = filling_pct, heel = unpumpable_pct; kapasitas tangki = storage per lokasi rancangan Layer 1 (input pengguna atau terminal terapung yang dipilih menimpa).',
      'Rancangan yang diuji = rancangan Layer 1: urutan rute, pembagian lokasi per kapal, hub, mother, feeder dan pembagian satelit. Kandidat hub-spoke dihitung per kapal mother.',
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

module.exports = { LAYER2_LOGIC_VERSION, runLayer2Operability, normalizeLayer2Options, validateLayer2Options, normalizeVwrmPolicy, horizonPlaybackOf };
