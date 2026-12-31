'use strict';
const { getConfigSnapshot } = require('../services/layered/configStore');
const { runLayers } = require('../services/supplychainLayers');
const { createJob, runWithProgressJob, completeJob, failJob } = require('../services/runProgressService');
const S = require('../services/layered/siteData');
const layerResultStore = require('../services/layered/layerResultStore');
const WRS = require('../services/layered/weatherRouteStore');

const sendError = (res, e) => {
  console.error('[supplychain-layers]', e);
  res.status(e.statusCode || 500).json({ error: e.message });
};

// Layer 1-3 menjalankan banyak run engine (3 skenario x 3 topologi). Dengan `asyncJob: true` request langsung dijawab
// 202 dan hasilnya diambil lewat GET /api/supplychain/jobs/:jobId, sehingga proxy/browser tidak memutus koneksi
// ("Network Error") walaupun perhitungan berlangsung berjam-jam.
const handle = (fn) => async (req, res) => {
  if (!req.body?.asyncJob) {
    try { res.json(await fn(req)); } catch (e) { sendError(res, e); }
    return;
  }
  const job = createJob({
    runKey: null,
    meta: { kind: 'layers', topologyMode: req.body.topologyMode || 'hybrid', locationsCount: Array.isArray(req.body.locations) ? req.body.locations.length : 0 },
  });
  runWithProgressJob(job, () => fn(req))
    .then((data) => completeJob(job, data))
    .catch((e) => {
      console.error(`[supplychain-layers][Job ${job.jobId}]`, e);
      failJob(job, { error: e.message }, e.statusCode || 500);
    });
  res.status(202).json({ asyncJob: true, jobId: job.jobId, status: job.status });
};

// Hasil run hanya hidup di memori proses: simpan ke file agar UI dapat memuat ulang hasil Layer 2/3, bukan run engine
// Layer 1. Dilakukan di sini (bukan di runLayers) supaya skrip benchmark tidak menggusur hasil milik UI.
const runAndSave = async (n, body) => {
  const result = await runLayers(n, body, { persistRoutes: true });
  if (n < 2) return result;
  try {
    const evicted = await layerResultStore.save(result);
    await WRS.removeRuns(require('../config/db'), evicted).catch((e) => console.warn(`[Layer ${n}] rute run lama tidak terhapus: ${e.message}`));
    return { ...result, saved: true };
  }
  catch (e) { console.warn(`[Layer ${n}] hasil tidak tersimpan: ${e.message}`); return { ...result, saved: false }; }
};

exports.layer = (n) => handle((req) => runAndSave(n, req.body));

/** Muat hasil Layer 1–2/3 tersimpan. GET /layers/result/:key (key = runId layer atau runKey engine) */
exports.savedResult = async (req, res) => {
  try {
    const out = await layerResultStore.load(req.params.key);
    if (!out) return res.status(404).json({ error: 'Hasil Layer 2/3 tidak tersimpan untuk key ini' });
    res.json(out);
  } catch (e) { sendError(res, e); }
};

// TOM Rev.03.1 decision simulator (§11) — evaluasi satu titik waktu: profil × state kapal × kondisi lingkungan × gates.
// Hanya demonstrasi research decision logic, bukan izin marine operation aktual.
const { decideTom, directionGate } = require('../services/layered/tom/tomDecision');
const { resolveProfile, physicalResponse } = require('../services/layered/tom/tomProfile');
const { table51, PROFILES, ACTIVITIES } = require('../services/layered/tom/tomLimits');
const { DEFAULT_VWRM_LIMITS } = require('../services/layered/tom/vwrmEngine');
const VWL = require('../services/layered/tom/vesselWeatherLimits');
exports.tomDecide = async (req, res) => {
  try {
    await require('../services/layered/tom/tomLimits').loadTomLimitsFromDb();
    const b = { ...(req.body || {}) };
    // vesselName (nama persis di database) → spesifikasi kapal untuk resolusi profil & TOM-2
    if (!b.vessel && typeof b.vesselName === 'string' && b.vesselName.trim()) {
      const prisma = require('../config/db');
      const v = await prisma.vessel.findUnique({ where: { name: b.vesselName.trim() }, include: { operatingParam: true } });
      if (!v) return res.status(404).json({ error: `Kapal ${b.vesselName} tidak ditemukan di database` });
      b.vessel = { ...v, mblKn: v.operatingParam?.mblKn };
      await VWL.attachVesselWeatherLimits(prisma, [b.vessel]);
    }
    const STATES = ['APPROACHING', 'ALL_FAST', 'CONNECTED', 'TRANSFERRING', 'CARGO_STOPPED', 'DISCONNECTED'];
    let profileId = b.profileId;
    let profile = null;
    if (!profileId && b.vessel) { profile = resolveProfile(b.vessel, { rc: b.rc, rcVariant: b.rcVariant, pair: b.pair, unknownPolicy: 'HOLD' }); profileId = profile.profileId || profile.proxyProfileId; }
    if (!PROFILES[profileId]) return res.status(400).json({ error: 'profileId harus FIX_D, SBS_S, SBS_L atau SBS_L_R (atau kirim vessel + rc)' });
    if (b.state && !STATES.includes(b.state)) return res.status(400).json({ error: `state harus salah satu: ${STATES.join(', ')}` });
    const env = b.env || {};
    const gates = { ...(b.gates || {}) };
    if (profile && gates.compatibility === undefined) gates.compatibility = profile.compatibility;
    if (PROFILES[profileId].directional && b.directional && gates.direction === undefined) gates.direction = directionGate(env, b.state === 'DISCONNECTED' ? 'departure' : 'arrival').result;
    let phys = null;
    if (b.tomMode === 'TOM-2' && b.vessel) { phys = physicalResponse(b.vessel, env, profileId, b.loading || 'LADEN'); if (gates.physical === undefined) gates.physical = phys.status === 'FAIL' ? 'FAIL' : 'PASS'; }
    // Batas per kapal (VesselWeatherLimit): approach PBS & mulai sandar = MIN(transit kapal, TOM); RULES = aturan saja
    const vesselCaps = b.vessel ? VWL.tomCapsForVessel(b.vessel, b.vesselLimits) : null;
    res.json({ ...decideTom({ profileId, state: b.state || 'APPROACHING', env, gates, options: { tomMode: b.tomMode, fixSensitivity: b.fixSensitivity, vesselCaps } }), profile, physicalResponse: phys, vesselCaps });
  } catch (e) { sendError(res, e); }
};
/**
 * Cek rute vs batas kapal pada satu waktu 3 jam dari database Copernicus (WeatherGridFrame).
 * body: { timestamp, routes: [{ name, points: [[lat, lon], ...] }], vesselName? | vessel?, vwrmOptions? }
 * Bila timestamp tidak ada di database (di luar history/forecast) → frame analog tanggal & jam yang sama dari tahun
 * history lengkap terakhir (sama dengan simulasi horizon).
 */
exports.weatherRouteCheck = async (req, res) => {
  try {
    const gridSvc = require('../services/weatherGridService');
    const P = require('../services/layered/tom/vwrmPolicy');
    const { vesselHsMax } = require('../services/layered/tom/vesselHsMax');
    const { latestFullYear, analogMs } = require('../services/layered/tom/copernicusSeries');
    const b = req.body || {};
    const ts = new Date(b.timestamp);
    if (Number.isNaN(ts.getTime()) || ts.getUTCHours() % 3 || ts.getUTCMinutes()) return res.status(400).json({ error: 'timestamp harus ISO UTC kelipatan 3 jam' });
    const routes = Array.isArray(b.routes) ? b.routes.slice(0, 20) : [];
    if (!routes.length) return res.status(400).json({ error: 'routes wajib diisi' });
    let vessel = b.vessel || null;
    if (!vessel && b.vesselName) vessel = await require('../config/db').vessel.findUnique({ where: { name: String(b.vesselName) } }).catch(() => null);
    vessel = vessel || {};
    if (vessel.name) await VWL.attachVesselWeatherLimits(require('../config/db'), [vessel]);
    const pol = require('../services/layered/tom/layer2Operability').normalizeVwrmPolicy(b.vwrmOptions);
    const prof = P.profileFor(vessel, { basis: pol.basis || 'LPP' });
    const hm = vesselHsMax(vessel);
    const lim = P.applyHsLimitSource(VWL.vwrmLimitsForVessel(P.limitsFor(prof, pol), vessel, pol), hm, pol.hsLimitSource);
    // Frame aktual atau analog
    let used = ts, kind = null, analog = false;
    if (!(await gridSvc.hasFrame(ts))) {
      const av = await gridSvc.listAvailability();
      const y = Number(b.analogYear) || latestFullYear(av.history);
      if (!y) return res.status(404).json({ error: 'Tidak ada frame Copernicus untuk waktu ini dan tidak ada history untuk analog' });
      used = new Date(analogMs(ts.getTime(), ts.getUTCFullYear(), y, av.history ? new Date(av.history.from).getUTCFullYear() : null));
      analog = true;
      if (!(await gridSvc.hasFrame(used))) return res.status(404).json({ error: `Frame analog ${used.toISOString()} tidak ada` });
    }
    const out = [];
    let worst = null;
    for (const r of routes) {
      const pts = (r.points || []).slice(0, 400);
      const samples = [];
      for (const [lat, lon] of pts) {
        const s = await gridSvc.sampleAt(Number(lat), Number(lon), used);
        if (!s) { samples.push({ lat, lon, hs: null, windKt: null, zone: 'UNKNOWN' }); continue; }
        kind = kind || s.kind;
        const windKt = s.wind == null ? null : s.wind * 1.94384;
        const zone = P.zoneOf({ hs: s.wave, windKt, lim });
        const pt = { lat, lon, hs: s.wave, windKt: windKt == null ? null : +windKt.toFixed(1), zone, overHsMax: hm && s.wave != null ? s.wave >= hm.hsMaxM : null };
        samples.push(pt);
        if (s.wave != null && (!worst || s.wave > worst.hs)) worst = { ...pt, route: r.name };
      }
      const count = (z) => samples.filter((p) => p.zone === z).length;
      out.push({ name: r.name, samples, summary: { points: samples.length, Z0: count('Z0'), Z2: count('Z2'), Z3: count('Z3'), UNKNOWN: count('UNKNOWN'), maxHs: Math.max(0, ...samples.map((p) => p.hs || 0)) } });
    }
    res.json({ requested: ts.toISOString(), used: used.toISOString(), analog, kind: analog ? 'analog-history' : kind, vessel: vessel.name || null, profile: prof, limits: lim, hsMax: hm, routes: out, worst });
  } catch (e) { res.status(500).json({ error: e.message }); }
};

/**
 * Daftar frame Copernicus yang benar-benar ada di WeatherGridFrame (untuk pemilih waktu di peta).
 * GET /layers/weather/frames?month=YYYY-MM  -> { availability, months: [{ month, history, forecast }], month, days: [{ date, slots: [{ hour, kind }] }] }
 * Tanpa month: bulan terakhir yang punya data histori.
 */
exports.weatherFrames = async (req, res) => {
  try {
    const prisma = require('../config/db');
    const gridSvc = require('../services/weatherGridService');
    const availability = await gridSvc.listAvailability();
    const rows = await prisma.$queryRawUnsafe(
      `SELECT to_char("timestamp", 'YYYY-MM') AS month, "kind", COUNT(*)::int AS frames FROM "WeatherGridFrame" GROUP BY 1, 2 ORDER BY 1`,
    );
    const byMonth = new Map();
    for (const r of rows) {
      const m = byMonth.get(r.month) || { month: r.month, history: 0, forecast: 0 };
      m[r.kind === 'forecast' ? 'forecast' : 'history'] = Number(r.frames);
      byMonth.set(r.month, m);
    }
    const months = [...byMonth.values()];
    const q = String(req.query.month || '');
    const month = /^\d{4}-\d{2}$/.test(q) && byMonth.has(q) ? q
      : ([...months].reverse().find((m) => m.history) || months[months.length - 1] || {}).month || null;
    let days = [];
    if (month) {
      const [y, mo] = month.split('-').map(Number);
      const frames = await prisma.weatherGridFrame.findMany({
        where: { timestamp: { gte: new Date(Date.UTC(y, mo - 1, 1)), lt: new Date(Date.UTC(y, mo, 1)) } },
        select: { timestamp: true, kind: true }, orderBy: { timestamp: 'asc' },
      });
      const byDay = new Map();
      for (const f of frames) {
        const iso = f.timestamp.toISOString();
        const d = byDay.get(iso.slice(0, 10)) || { date: iso.slice(0, 10), slots: [] };
        d.slots.push({ hour: f.timestamp.getUTCHours(), kind: f.kind });
        byDay.set(d.date, d);
      }
      days = [...byDay.values()];
    }
    res.json({ availability, months, month, days });
  } catch (e) { res.status(500).json({ error: e.message }); }
};

/**
 * Nilai satu sel grid (WeatherGridCell terdekat yang berupa laut) pada waktu tertentu + deret 3 jam di sekitarnya.
 * GET /layers/weather/cell?lat=&lon=&timestamp=ISO&hours=24
 */
exports.weatherCell = async (req, res) => {
  try {
    const prisma = require('../config/db');
    const gridSvc = require('../services/weatherGridService');
    const lat = Number(req.query.lat), lon = Number(req.query.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return res.status(400).json({ error: 'lat & lon wajib' });
    const ts = new Date(req.query.timestamp);
    if (Number.isNaN(ts.getTime())) return res.status(400).json({ error: 'timestamp tidak valid' });
    const hours = Math.min(168, Math.max(3, Number(req.query.hours) || 24));
    const g = await gridSvc.ensureGrid();
    if (!g) return res.status(404).json({ error: 'Grid Copernicus (WeatherGridCell) belum diimpor' });
    const idx = gridSvc.nearestSeaCell(lat, lon);
    if (idx < 0) return res.status(404).json({ error: 'Tidak ada sel laut di dekat titik ini' });
    const cLat = g.lat[idx], cLon = g.lon[idx];
    const R = 6371, toR = Math.PI / 180;
    const distKm = 2 * R * Math.asin(Math.sqrt(Math.sin(((cLat - lat) * toR) / 2) ** 2 + Math.cos(lat * toR) * Math.cos(cLat * toR) * Math.sin(((cLon - lon) * toR) / 2) ** 2));
    const from = new Date(ts.getTime() - hours * 3600e3), to = new Date(ts.getTime() + hours * 3600e3);
    const rows = await prisma.$queryRawUnsafe(
      `SELECT "timestamp", "kind",
         get_byte(wv, $1::int) + get_byte(wv, $2::int) * 256 AS w,
         get_byte(wd, $1::int) + get_byte(wd, $2::int) * 256 AS s,
         CASE WHEN cu IS NULL THEN NULL ELSE get_byte(cu, $1::int) + get_byte(cu, $2::int) * 256 END AS c,
         CASE WHEN pr IS NULL THEN NULL ELSE get_byte(pr, $1::int) + get_byte(pr, $2::int) * 256 END AS p
       FROM (SELECT "timestamp", "kind", "wave" || ''::bytea AS wv, "wind" || ''::bytea AS wd, "current" AS cu, "precip" AS pr FROM "WeatherGridFrame"
             WHERE "timestamp" >= $3::timestamp AND "timestamp" <= $4::timestamp OFFSET 0) f ORDER BY "timestamp"`,
      idx * 2, idx * 2 + 1, from.toISOString(), to.toISOString(),
    );
    const signed = (v) => (v >= 32768 ? v - 65536 : v);
    const series = rows.map((r) => {
      const w = signed(Number(r.w)), v = signed(Number(r.s));
      const c = r.c == null ? null : signed(Number(r.c));
      const p = r.p == null ? null : signed(Number(r.p));
      const windMs = v === -32768 ? null : v / 10;
      return {
        timestamp: r.timestamp.toISOString(), kind: r.kind,
        hs: w === -32768 ? null : w / 100, windMs, windKt: windMs == null ? null : +(windMs * 1.94384).toFixed(1),
        currentMs: c == null || c === -32768 ? null : c / 100, // arus m/s
        precipMm: p == null || p === -32768 ? null : p / 10,   // curah hujan mm / 3 jam
      };
    });
    const at = series.find((p) => p.timestamp === ts.toISOString()) || null;
    res.json({ cell: { idx, latitude: cLat, longitude: cLon, distKm: +distKm.toFixed(1), step: g.step }, requested: ts.toISOString(), at, series });
  } catch (e) { res.status(500).json({ error: e.message }); }
};
/**
 * Batas gelombang & angin per kapal (VesselWeatherLimit) untuk tabel UI: VWRM transit vs TOM per fase, aturan vs per kapal,
 * dan cek silang nilai workbook terhadap engine. GET /layers/vessel-weather-limits
 */
exports.vesselWeatherLimits = async (req, res) => {
  try {
    const prisma = require('../config/db');
    const TL = require('../services/layered/tom/tomLimits');
    await TL.loadTomLimitsFromDb();
    const deps = { getLimitSet: TL.getLimitSet, effectiveThreshold: TL.effectiveThreshold };
    let rows = [];
    try { rows = await prisma.vesselWeatherLimit.findMany({ orderBy: [{ sourceRow: 'asc' }] }); } catch (e) {
      return res.status(503).json({ error: 'Tabel VesselWeatherLimit belum ada — jalankan migrasi 20261216150000_vessel_weather_limit lalu node prisma/seedLayer1.js' });
    }
    const P = require('../services/layered/tom/vwrmPolicy');
    const vessels = await prisma.vessel.findMany({ where: { name: { in: rows.map((r) => r.vesselName) } } });
    const byName = new Map(vessels.map((v) => [v.name, v]));
    const out = rows.map((r) => {
      const v = { ...(byName.get(r.vesselName) || { name: r.vesselName, capacityM3: r.capacityM3 }), weatherLimit: r };
      const prof = P.profileFor(v, { basis: 'LPP' });
      const rules = P.limitsFor(prof, {});
      const sbsId = String(r.sbsProfile || '').replace(/-/g, '_');
      return {
        ...VWL.describe(v), vesselId: r.vesselId, capacityM3: v.capacityM3 ?? null, inVesselTable: byName.has(r.vesselName),
        rulesVwrm: { profile: prof.profileId, hsAvoidM: rules?.hsAvoid ?? null, windAvoidKt: rules?.windAvoidKt ?? null },
        crossCheck: [...VWL.crossCheck('FIX_D', v, 'AUTO', deps), ...(TL.PROFILES[sbsId] ? VWL.crossCheck(sbsId, v, 'AUTO', deps) : [])],
      };
    });
    res.json({ source: VWL.SOURCE_LABEL, rules: VWL.RULE_TEXT, count: out.length, vessels: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
};

/**
 * Unduh log perhitungan Layer 2 (teks). GET /layers/layer2-log/:runId  (runId 'latest' = run terakhir)
 * GET /layers/layer2-log            → daftar log yang tersimpan di memori
 */
exports.layer2Log = async (req, res) => {
  const L2LOG = require('../services/layered/layer2Log');
  if (!req.params.runId) return res.json({ logs: L2LOG.list() });
  const id = req.params.runId === 'latest' ? L2LOG.latest() : req.params.runId;
  const txt = id ? L2LOG.get(id) : null;
  if (!txt) return res.status(404).json({ error: 'Log Layer 2 tidak ditemukan — jalankan Layer 2 terlebih dahulu' });
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="layer2-log-${String(id).replace(/[^\w.-]/g, '_')}.txt"`);
  res.send(txt);
};

/**
 * Unduh workbook Excel perhitungan Layer 2 untuk satu kapal dari run tertentu.
 * GET /layers/layer2-excel/:runId?vessel=Nama   (runId 'latest' = run terakhir; tanpa vessel → kapal pertama yang tersedia)
 * Workbook berisi seluruh simulasi horizon dalam RUMUS Excel + Hasil_Kode (engine kode, input & cuaca sama) + Pembanding.
 */
exports.layer2Excel = async (req, res) => {
  try {
    const X = require('../services/layered/layer2Excel');
    if (req.query.list) return res.json(X.listLayer2Excel(req.params.runId));
    const out = await X.generateLayer2Excel(req.params.runId, req.query.vessel);
    if (!out) return res.status(404).json({ error: 'Data Excel Layer 2 tidak ditemukan untuk run ini — jalankan ulang Layer 2' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    res.send(out.buffer);
  } catch (e) { sendError(res, e); }
};

/**
 * Playback horizon satu kapal yang diuji Layer 2. GET /layers/layer2-playback/:runId?vessel=Nama
 * Tanpa vessel → daftar kapal yang punya playback. runId 'latest' = run terakhir.
 */
exports.layer2Playback = async (req, res) => {
  try {
    const L2LOG = require('../services/layered/layer2Log');
    const id = req.params.runId === 'latest' ? L2LOG.latest() : req.params.runId;
    const all = id ? L2LOG.playbacks(id) : null;
    if (!all) return res.status(404).json({ error: 'Playback Layer 2 tidak ditemukan untuk run ini — jalankan ulang Layer 2' });
    if (!req.query.vessel) return res.json({ runId: id, vessels: Object.values(all).map((e) => ({ vessel: e.vessel, status: e.status, serviceLevel: e.serviceLevel, selected: !!e.selected })) });
    let entry = Object.hasOwn(all, req.query.vessel) ? all[req.query.vessel] : null;
    if (entry?.routesInDb) {
      const prisma = require('../config/db');
      const of = (scenario, playback) => WRS.attachVoyages(prisma, { runId: id, scenario, vessel: entry.vessel, playback });
      entry = { ...entry, playback: await of('nominal', entry.playback), stress: entry.stress ? { ...entry.stress, playback: await of('stress', entry.stress.playback) } : null };
    }
    const pb = require('../services/layered/tom/layer2Operability').horizonPlaybackOf(entry);
    if (!pb) return res.status(404).json({ error: `Playback kapal ${req.query.vessel} tidak ada di run ini` });
    res.json(pb);
  } catch (e) { sendError(res, e); }
};

exports.tomCatalog = async (req, res) => { await require('../services/layered/tom/tomLimits').loadTomLimitsFromDb(); const TL = require('../services/layered/tom/tomLimits'); res.json({ source: TL.tomLimitSource(), table51: table51(), profiles: PROFILES, activities: ACTIVITIES, vwrmLimits: DEFAULT_VWRM_LIMITS, sources: require('../services/layered/tom/tomSources').sourceReport(TL.getLimitSet), ocimf: require('../services/layered/tom/ocimfSts').catalog(), vwrm: require('../services/layered/tom/vwrmPolicy').catalog() }); };
exports.all = handle((req) => runAndSave(3, req.body));
exports.catalog = async (req, res) => {
  try {
    const snapshot = await getConfigSnapshot();
    res.json(S.withConfig(snapshot.config, snapshot.version, () => ({
      siteLevels: S.SITE_LEVELS, rcDefs: S.RC_DEFS, scenarios: [
        { id: 'SC0', name: 'Tanpa risiko (nominal)' }, { id: 'SC1', name: 'Risiko cuaca saja (R22)' }, { id: 'SC2', name: 'Seluruh risiko terintegrasi' },
      ], dataVersion: S.DATA_VERSION,
    })));
  } catch (e) { sendError(res, e); }
};
