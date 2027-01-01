/**
 * Log perhitungan Layer 2 — tampil langsung di terminal (stdout) dan disimpan per run agar bisa diunduh.
 *
 *   const log = L2LOG.start(runId, meta)     → logger baru (run sebelumnya dengan id sama ditimpa)
 *   log.section(judul) / log.line(teks) / log.kv(label, nilai) / log.calc(label, rumus, nilai)
 *   L2LOG.logCandidate(log, out, i, n)        → ringkasan + detail VWRM per leg & TOM per kunjungan satu kapal
 *   L2LOG.logSubEngine(log, layer2, engine)   → ringkasan sub-engine (rute A*, BBM, risiko cuaca, TOM per lokasi)
 *   log.finish(ringkasan)                     → tutup, tulis ke logs/layer2/<runId>.log
 *   L2LOG.get(runId) / L2LOG.latest()         → teks log untuk endpoint unduh
 *
 * Terminal: setiap baris diawali "[L2 hh:mm:ss]". Variabel lingkungan LAYER2_LOG=quiet mematikan cetak ke terminal
 * (log tetap disimpan); LAYER2_LOG_DETAIL=full mencetak semua kunjungan/leg (bawaan: semua yang tidak normal + contoh).
 * Sumber: FC = frame Copernicus forecast, HIST = history, F3H = WeatherForecast3h, ANALOG = tanggal sama tahun history,
 * INTERP = interpolasi celah ≤ 24 j, KLIM = klimatologi.
 * File unduhan SELALU lengkap: semua leg & kunjungan + deret cuaca per slot 3 jam (log.detail → hanya file, kecuali FULL).
 */
const fs = require('fs');
const path = require('path');

const MAX_RUNS = 30;
const MAX_LINES = 200000;
const store = new Map(); // runId -> { lines, meta, startedAt, finishedAt, file }
// LAYER2_LOG_DIR: dipakai benchmark agar ribuan run-nya tidak menumpuk di log aplikasi
const LOG_DIR = process.env.LAYER2_LOG_DIR || path.join(__dirname, '..', '..', 'logs', 'layer2');
const QUIET = String(process.env.LAYER2_LOG || '').toLowerCase() === 'quiet';
const FULL = String(process.env.LAYER2_LOG_DETAIL || '').toLowerCase() === 'full';

const n = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '-' : Number(v).toFixed(d));
const hh = () => new Date().toISOString().slice(11, 19);
const pad = (s, w) => String(s ?? '').padEnd(w).slice(0, w);

function start(runId, meta = {}) {
  const id = String(runId || `l2-${Date.now()}`);
  const rec = { id, lines: [], meta, startedAt: new Date().toISOString(), finishedAt: null, file: null, excel: {}, playback: {} };
  store.set(id, rec);
  while (store.size > MAX_RUNS) store.delete(store.keys().next().value);
  const write = (text, fileOnly = false) => {
    for (const t of String(text).split('\n')) {
      if (rec.lines.length >= MAX_LINES) return;
      const line = `[L2 ${hh()}] ${t}`;
      rec.lines.push(line);
      if (!QUIET && (!fileOnly || FULL)) console.log(line);
    }
  };
  const log = {
    id,
    line: (t) => write(t),
    detail: (t) => write(t, true), // hanya ke file unduhan (terminal hanya bila LAYER2_LOG_DETAIL=full)
    section: (title) => write(`\n══════ ${title} ${'═'.repeat(Math.max(3, 70 - String(title).length))}`),
    sub: (title) => write(`── ${title}`),
    kv: (label, value) => write(`   ${pad(label, 34)}: ${value}`),
    calc: (label, formula, result) => write(`   ${pad(label, 34)}: ${formula} = ${result}`),
    warn: (text) => write(`   ⚠ ${text}`),
    /** Snapshot input + cuaca per kapal untuk unduhan Excel perhitungan (layer2Excel). */
    attachExcel: (vessel, snap) => { if (vessel && snap) rec.excel[vessel] = snap; },
    /** Playback horizon per kapal yang diuji (pilihan playback per kapal di peta). Ditulis ke <id>.playback.json saat finish. */
    attachPlayback: (vessel, entry) => { if (vessel && entry) rec.playback[vessel] = entry; },
    finish: (summary) => {
      if (summary) { log.section('RINGKASAN'); for (const [k, v] of Object.entries(summary)) log.kv(k, v); }
      rec.finishedAt = new Date().toISOString();
      write(`Selesai ${rec.finishedAt} · ${rec.lines.length} baris log`);
      try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        rec.file = path.join(LOG_DIR, `${id.replace(/[^\w.-]/g, '_')}.log`);
        fs.writeFileSync(rec.file, text(id), 'utf8');
        if (Object.keys(rec.excel).length) fs.writeFileSync(path.join(LOG_DIR, `${id.replace(/[^\w.-]/g, '_')}.excel.json`), JSON.stringify({ meta: rec.meta, excel: rec.excel }), 'utf8');
        // playback semua kapal cukup besar (track 3 jam setahun per kapal) → disimpan di file, dilepas dari memori
        if (Object.keys(rec.playback).length) { fs.writeFileSync(path.join(LOG_DIR, `${id.replace(/[^\w.-]/g, '_')}.playback.json`), JSON.stringify({ meta: rec.meta, playback: rec.playback }), 'utf8'); rec.playback = {}; }
      } catch (e) { if (!QUIET) console.warn(`[L2] log tidak dapat ditulis ke file: ${e.message}`); }
      return rec;
    },
  };
  log.section(`LAYER 2 — run ${id}`);
  for (const [k, v] of Object.entries(meta)) log.kv(k, typeof v === 'object' ? JSON.stringify(v) : v);
  return log;
}

function header(rec) {
  return [
    `# Log perhitungan Layer 2 — run ${rec.id}`,
    `# Mulai ${rec.startedAt}${rec.finishedAt ? ` · selesai ${rec.finishedAt}` : ' · (masih berjalan)'}`,
    '# Format: [L2 jam UTC] isi. Satuan: Hs m, angin kn (VWRM) / m/s (TOM), arus m/s, curah hujan mm/3jam, visibilitas m, waktu jam sejak awal horizon (H+), volume m³.',
    '# Arus & curah hujan: data grid Copernicus (WeatherGridFrame kolom current/precip) bila ada; curah hujan menurunkan visibilitas (batas TOM pandu/sandar). Jika kolom kosong → arus/visibilitas proxy (ditandai di assumedDataPct).',
    '# Sumber cuaca per slot: FC = Copernicus forecast, HIST = history, F3H = WeatherForecast3h, ANALOG = tanggal sama tahun history, INTERP = interpolasi, KLIM = klimatologi.',
    '# Downtime cuaca = tunggu/stop TOM + shelter/tunda berangkat VWRM. Speed loss/dibatasi/reroute = tambahan waktu layar (bukan downtime).',
    '',
  ].join('\n');
}
function text(runId) {
  const rec = store.get(String(runId));
  if (!rec) return null;
  return header(rec) + rec.lines.join('\n') + '\n';
}
function latest() {
  const ids = [...store.keys()];
  return ids.length ? ids[ids.length - 1] : null;
}
/** Log dari memori, atau dari file bila server sudah restart. */
function get(runId) {
  const t = text(runId);
  if (t) return t;
  try { return fs.readFileSync(path.join(LOG_DIR, `${String(runId).replace(/[^\w.-]/g, '_')}.log`), 'utf8'); } catch { return null; }
}
/** Snapshot Excel per kapal: { vessels: [...], get(vessel) } dari memori atau file (setelah restart). */
function excelSnapshots(runId) {
  let ex = store.get(runId)?.excel;
  if (!ex || !Object.keys(ex).length) {
    try { ex = JSON.parse(fs.readFileSync(path.join(LOG_DIR, `${String(runId).replace(/[^\w.-]/g, '_')}.excel.json`), 'utf8')).excel; } catch { ex = null; }
  }
  return ex || null;
}
/** Playback per kapal { [vessel]: entry } dari memori (run belum selesai) atau file. Satu file terakhir di-cache. */
let pbCache = { id: null, data: null };
function playbacks(runId) {
  const mem = store.get(String(runId))?.playback;
  if (mem && Object.keys(mem).length) return mem;
  if (pbCache.id === String(runId)) return pbCache.data;
  let pb = null;
  try { pb = JSON.parse(fs.readFileSync(path.join(LOG_DIR, `${String(runId).replace(/[^\w.-]/g, '_')}.playback.json`), 'utf8')).playback; } catch { pb = null; }
  if (pb) pbCache = { id: String(runId), data: pb };
  return pb;
}
function list() {
  return [...store.values()].map((r) => ({ id: r.id, startedAt: r.startedAt, finishedAt: r.finishedAt, lines: r.lines.length }));
}

const Hfmt = (h, startDate) => {
  if (!Number.isFinite(h)) return '-';
  const base = startDate ? new Date(startDate) : null;
  return base ? `H+${n(h, 1)} (${new Date(base.getTime() + h * 3600e3).toISOString().slice(0, 16).replace('T', ' ')})` : `H+${n(h, 1)}`;
};

/** Ringkasan + detail satu kapal kandidat (hasil runLayer2Operability per kapal). */
function logCandidate(log, out, i, total, extra = {}) {
  if (!log) return;
  log.section(`Kapal ${i + 1}/${total}: ${out.vessel}`);
  log.kv('Layer 1', `rank ${out.l1?.rank} · ${n(out.l1?.costUsdMmbtu, 3)} USD/MMBtu · ${out.l1?.sc || '-'} · ${out.l1?.topology || '-'}`);
  log.kv('Status engine cuaca 3 jam', `${out.engineStatus}${out.engineReason ? ` (${out.engineReason})` : ''}`);
  if (extra.routeNote) log.kv('Rute', extra.routeNote);
  if (out.error) { log.warn(`GAGAL dihitung: ${out.error}`); return; }
  const vl = out.vesselLimit;
  if (vl) {
    const vw = vl.vwrm || {};
    log.sub('Batas cuaca');
    log.kv('Sumber batas', `${vl.source} (mode ${vl.mode})${vl.rulesProfile ? ` · profil aturan ${vl.rulesProfile}` : ''}`);
    if (vw.hsAvoid != null) log.kv('VWRM waspada / hindari', `Hs ${n(vw.hsWarn)} / ${n(vw.hsAvoid)} m · angin ${n(vw.windWarnKt, 1)} / ${vw.windAvoidKt != null ? n(vw.windAvoidKt, 1) : 'review'} kn`);
    if (vl.summary) log.calc('Transit kapal', `MIN(model ${n(vl.summary.model.hsModelM)} m, VWRM ${n(vl.summary.vwrm.hsAvoidM)} m) & MIN(${n(vl.summary.model.windModelKt, 1)}, ${n(vl.summary.vwrm.windAvoidKt, 0)}) kn`, `${n(vl.summary.vwrm.transitHsM)} m / ${n(vl.summary.vwrm.transitWindKt, 1)} kn`);
  }
  for (const [label, sim] of [['NOMINAL', out.sim], ['STRESS', out.stress]]) {
    if (!sim) continue;
    const sd = sim.horizon?.startDate;
    log.sub(`Simulasi horizon ${label} — ${sim.horizon?.days} hari, ${sim.fleetSize} kapal, ${sim.trips} trip, respons batas ${sim.exceedAction}`);
    log.kv('Cuaca', `${sim.weather?.mode || '-'} · sampel per sumber ${JSON.stringify(sim.weather?.stats?.bySource || {})}`);
    log.calc('Service level', `MIN lokasi, terlayani ÷ demand (${(sim.sites || []).map((s) => `${s.name} ${s.serviceLevel == null ? 'tidak tersedia' : `${n(s.serviceLevel * 100, 1)}%`}`).join(', ')})`, `${sim.serviceLevel == null ? 'tidak tersedia' : `${n(sim.serviceLevel * 100, 2)}%`} vs target ${n(sim.serviceLevelTarget * 100, 0)}% → ${sim.pass ? 'LOLOS' : 'GAGAL'}`);
    log.calc('Fill rate', 'konsumsi ÷ demand', sim.fillRate == null ? 'tidak tersedia' : `${n(sim.fillRate * 100, 2)}%`);
    const db = sim.downtimeBreakdownH;
    if (db) {
      log.calc('Availability kapal', `1 − (perawatan ${n(db.maintenance, 1)} + tunggu/stop TOM ${n(db.tomWait, 1)} + shelter/tunda berangkat VWRM ${n(db.vwrmStop, 1)}) j ÷ ${n(sim.fleetHours, 0)} jam-kapal`, `${n(sim.vesselAvailability * 100, 2)}%`);
      log.kv('Tambahan waktu layar (cuaca)', `${n(sim.weatherSlowH, 1)} j — speed loss gelombang/angin, dibatasi Z2, reroute, manuver; kapal tetap berlayar → memperpanjang siklus, BUKAN downtime`);
    } else log.calc('Availability kapal', `1 − (downtime cuaca ${n(sim.weatherDowntimeH, 1)} j + maintenance) ÷ jam armada`, `${n(sim.vesselAvailability * 100, 2)}%`);
    const tb = sim.timeBudgetH || {};
    log.kv('Anggaran waktu armada', `berlayar ${n(tb.sailingH, 1)} · di pelabuhan ${n(tb.portH, 1)} (termasuk tunggu TOM ${n(tb.tomWaitH, 1)}) · shelter/tunda ${n(tb.vwrmStopH, 1)} · perawatan ${n(tb.maintenanceH, 1)} · idle ${n(tb.idleH, 1)} j`);
    const id = sim.idle, ls = sim.losses;
    if (id) {
      log.calc('Utilisasi armada', `berlayar ${n(id.pct.sailing, 1)}% + operasi sandar ${n(id.pct.berth, 1)}% (idle cuaca ${n(id.pct.weatherIdle, 1)}% · idle operasional ${n(id.pct.operationalIdle, 1)}% · perawatan ${n(id.pct.maintenance, 1)}%)`, `${n(id.utilizationPct, 1)}%`);
      log.sub(`Waktu menunggu per kejadian (${id.events.length} kejadian; rincian lengkap di file unduhan)`);
      for (const k of id.byEvent) log.line(`   ${pad(k.group === 'WEATHER' ? 'CUACA' : 'OPERASIONAL', 12)} ${pad(k.label, 56)} ${k.count}× · ${n(k.hours, 1)} j (terlama ${n(k.maxH, 1)}) · LNG menguap ${n(k.bogM3, 1)} m³ · USD ${n(k.usd, 0)}`);
      for (const e of id.events) log.detail(`     #${pad(e.n, 4)} ${pad(e.unit, 18)} ${pad(e.label, 56)} ${pad(e.site, 30)} ${Hfmt(e.startH, sd)} → ${Hfmt(e.endH, sd)} · ${n(e.hours, 1)} j · LNG ${n(e.bogM3, 1)} m³ · USD ${n(e.usd, 0)}${e.cause ? ` · ${e.cause}` : ''}${e.hsMaxM != null ? ` · Hs maks ${n(e.hsMaxM, 2)} m` : ''}`);
    }
    if (ls) {
      const b = ls.blackout, usd = (x) => `${n(x.low, 0)} / ${n(x.moderate, 0)} / ${n(x.high, 0)}`;
      if (ls.idle) log.calc('Kerugian idle (USD)', `cuaca ${n(ls.idle.weather.usd, 0)} + operasional ${n(ls.idle.operational.usd, 0)}; BBM kapal ${n(ls.idle.prices.shipFuelUsdPerTon, 0)} USD/ton, LNG ${n(ls.idle.prices.lngUsdPerTon, 0)} USD/ton`, `${n(ls.idle.weather.usd + ls.idle.operational.usd, 0)}${ls.idle.fuelDataMissing.length ? ` (BBM tidak tersedia: ${ls.idle.fuelDataMissing.join(', ')})` : ''}`);
      log.calc('Kerugian blackout (USD)', `${n(b.unservedMmbtu, 0)} MMBtu × ${Object.values(b.priceUsdMmbtu).join(' / ')} USD/MMBtu (rendah/moderat/tinggi; proksi, bukan denda)`, usd(b.usd));
      for (const s of b.sites) if (s.hours > 0 || s.startupH > 0) log.kv(`Blackout ${s.name}`, `${s.events}× · ${n(s.hours, 1)} j · terlama ${n(s.longestH, 1)} j · ${n(s.unservedMmbtu, 0)} MMBtu · USD ${usd(s.usd)}${s.startupH > 0 ? ` · masa pengisian awal ${n(s.startupH, 1)} j (${n(s.startupUnservedMmbtu, 0)} MMBtu, tidak dihitung)` : ''}`);
    }
    for (const st of sim.sites || []) log.kv(`Inventori ${st.name}`, `tangki ${st.tankCapM3} m³ · demand ${n(st.demandM3Day, 1)} m³/hari · ${st.calls} bongkar · tersalur ${st.deliveredM3} m³ · stockout ${n(st.stockoutH, 1)} j · fill ${n(st.fillRate * 100, 2)}%`);
    const v = sim.vwrm || {};
    log.kv('VWRM total', `${v.legs} leg · shelter ${v.shelters}× ${n(v.shelterH, 1)} j · reroute ${v.reroutes}× +${n(v.rerouteNm, 0)} NM · tunda berangkat ${n(v.delayDepartureH, 1)} j · dibatasi ${n(v.restrictedH, 1)} j · manuver ${v.maneuvers || 0}× ${n(v.maneuverH, 1)} j · contingency ${n(v.contingencyH, 1)} j · Hs maks ${n(v.maxHs)} m · angin maks ${n(v.maxWindKt, 1)} kn`);
    if (v.zoneH) log.kv('VWRM jam per zona', Object.entries(v.zoneH).filter(([, h]) => h > 0).map(([z, h]) => `${z} ${n(h, 1)} j`).join(' · ') || '-');
    const t = sim.tom || {};
    log.kv('TOM total', `${t.calls} call · tunggu berthing ${n(t.waitBerthH, 1)} j · tunggu connect ${n(t.waitConnectH, 1)} j · cargo stop ${t.stops}× ${n(t.stoppedH, 1)} j · restart ${t.restarts} · tunggu berangkat ${n(t.departureWaitH, 1)} j · aborted ${t.aborted}`);

    // ── Output P0-P1 (topologi, KPI proposal, neraca energi, validasi VWRM, resilience, hub) ──
    if (label === 'NOMINAL') {
      log.kv('Topologi', `${sim.topologyRequested || sim.topology || '-'}${sim.hubSpokeModeled != null ? ` · hub-spoke fisik ${sim.hubSpokeModeled ? 'YA' : 'TIDAK'}` : ''}`);
      if (Array.isArray(sim.passReasons) && sim.passReasons.length) log.warn(`Alasan tidak lolos: ${sim.passReasons.join('; ')}`);
      for (const e of (sim.tankEmpty || []).slice(0, 10)) log.warn(`Tangki kapal habis (0%): ${e.unit}, jam ${n(e.tH, 1)}, saat ${e.label} (${e.site})`);
      const kp = sim.kpi || {};
      if (kp.energyServiceLevel != null) log.calc('KPI proposal', 'energy SL (eq.4) / availability Aᵢ / trip reliability (eq.5)', `${n(kp.energyServiceLevel * 100, 2)}% / ${n(kp.supplyAvailability * 100, 2)}% / ${kp.tripReliability == null ? 'tidak tersedia' : `${n(kp.tripReliability * 100, 2)}%`}`);
      if (kp.plannedTrips != null) log.kv('Trip', `direncanakan ${kp.plannedTrips} · terganggu ${kp.disruptedTrips} · stockout maks ${n(kp.maxStockoutHours, 1)} j · pemulihan ${n(kp.recoveryHours, 1)} j`);
      const eb = sim.energyBalanceM3;
      if (eb) {
        const resid = eb.systemResidual != null ? `residual sistem ${n(eb.systemResidual, 1)} m³` : `residual lokasi ${n(eb.siteResidual, 1)} · kapal ${n(eb.vesselResidual, 1)} m³`;
        log.calc('Neraca energi (m³)', `pasokan ${n(eb.loaded, 0)} + inv awal ${n(eb.initialInventory, 0)} = konsumsi ${n(eb.consumed, 0)} + BOR tangki ${n(eb.borStorage, 0)} + BOG kapal ${n(eb.bogVessel, 0)} + inv akhir ${n(eb.endInventory, 0)} + onboard ${n(eb.cargoOnboardEnd, 0)}`, `${resid} (≈0 = konservatif)`);
      }
      const vv = sim.vwrmValidation;
      if (vv) log.calc('Validasi VWRM', `kecepatan dinas ${n(vv.serviceSpeedKnot, 2)} → realisasi ${n(vv.realizedSpeedKnot, 2)} kn`, `speed loss ${n(vv.speedLossPct, 2)}% · dilayari ${n(vv.totalSailedNm, 0)} / nominal ${n(vv.totalNominalNm, 0)} NM · detour ${n(vv.detourNm, 0)} NM`);
    }
    const rs = sim.resilience;
    if (rs && label === 'STRESS') log.calc('Resilience (stress)', 'indeks / kehilangan / pemulihan', `${n(rs.index, 3)} / ${n(rs.loss, 3)} / ${n(rs.recoveryH, 1)} j · Δ energi tak terlayani ${n(rs.deltaEnsM3, 0)} m³`);
    const hub = sim.hub;
    if (hub) log.kv(`Hub ${hub.name || ''}`, `storage ${n(hub.storageM3, 0)} m³ · inv akhir ${n(hub.endInventoryM3, 0)} · min ${n(hub.minInventoryM3, 0)} · masuk mother ${n(hub.motherDeliveredM3, 0)} m³ · keluar feeder ${n(hub.feederLoadedM3, 0)} m³ · mother ${hub.motherCount ?? '-'}/feeder ${hub.feederCount ?? '-'} (${hub.feederVessel || '-'}) · stockout ${n(hub.stockoutH, 1)} j`);

    // ── VWRM per leg: terminal = tidak normal + 2 pertama; file = semua leg + deret per slot 3 jam ──
    const legs = sim.vwrmLegs || [];
    const shownLegs = new Set((FULL ? legs : legs.filter((l) => l.status !== 'NORMAL' || l.n <= 2)).map((l) => l.n));
    log.sub(`VWRM per leg (${legs.length} leg${FULL ? '' : `; terminal ${shownLegs.size}: tidak normal + 2 pertama · file unduhan: semua leg + cuaca per 3 jam`})`);
    if (out.routesInDb) log.kv('Posisi & cuaca per 3 jam', `tabel SpatialRouteCache, routeKey L2|${log.id}|${label === 'STRESS' ? 'stress' : 'nominal'}|${out.vessel}|<asal>|<tujuan>`);
    for (const l of legs) {
      const out1 = shownLegs.has(l.n) ? log.line : log.detail;
      out1(`   #${pad(l.n, 4)} ${pad(l.unit, 18)} ${pad(`${l.from} → ${l.to}`, 34)} ${Hfmt(l.startH, sd)} → ${Hfmt(l.endH, sd)} · ${n(l.sailedNm, 0)} NM · ${n(l.durationH, 1)} j (nominal ${n(l.nominalH, 1)}, +${n(l.extraH, 1)}) · ${l.status} · Hs maks ${n(l.stats.maxHs)} m / ${n(l.stats.maxWindKt, 1)} kn`);
      for (const e of l.events || []) out1(`         ${Hfmt(e.tH, sd)} ${pad(e.mode, 16)} ${pad(e.zone || '', 4)} Hs ${n(e.hs)} m · ${n(e.windKt, 1)} kn @ ${e.lat},${e.lon}${e.note ? ` — ${e.note}` : ''}`);
      if (!out.routesInDb) logTrack(log, l.track, sd);
    }

    // ── TOM per kunjungan: terminal = tidak BERHASIL + 2 pertama; file = semua + milestone + cuaca lokal per 3 jam ──
    const calls = sim.tomCalls || [];
    const shownCalls = new Set((FULL ? calls : calls.filter((c) => c.status !== 'BERHASIL' || c.n <= 2)).map((c) => c.n));
    log.sub(`TOM per kunjungan (${calls.length} call; BERHASIL ${calls.filter((c) => c.status === 'BERHASIL').length}, TERTUNDA ${calls.filter((c) => c.status === 'TERTUNDA').length}, GAGAL ${calls.filter((c) => c.status === 'GAGAL').length}${FULL ? '' : `; terminal ${shownCalls.size} · file unduhan: semua`})`);
    for (const c of calls) {
      const out1 = shownCalls.has(c.n) ? log.line : log.detail;
      out1(`   #${pad(c.n, 4)} ${pad(c.unit, 18)} ${pad(`${c.role === 'LOAD' ? 'MUAT' : 'BONGKAR'} ${c.site}`, 30)} ${pad(c.profileId, 8)} ${Hfmt(c.arrivalH, sd)} → ${Hfmt(c.departAtH, sd)} · ${n(c.portStayH, 1)} j (nominal ${n(c.nominalH, 1)}, tunda ${n(c.weatherDelayH, 1)}) · ${c.volumeM3}/${c.plannedM3} m³ · ${c.status}${c.abortReason ? ` — ${c.abortReason}` : ''}`);
      for (const m of c.milestones || []) out1(`         ${Hfmt(m.startH, sd)} → ${Hfmt(m.endH, sd)} ${pad(m.label, 44)} ${n(m.durH, 2)} j ${m.status !== 'OK' ? `[${m.status}]` : ''}${m.note ? ` ${m.note}` : ''}${m.env ? ` · ${m.env}` : ''}`);
      logEnvSeries(log, c.envSeries, sd);
    }
  }
}

const SRC_SHORT = { 'copernicus-forecast': 'FC', 'copernicus-history': 'HIST', 'copernicus-forecast3h': 'F3H', 'copernicus-analog': 'ANALOG', 'copernicus-interp': 'INTERP', climatology: 'KLIM', forecast: 'FC-win' };
const srcShort = (x) => (x ? SRC_SHORT[x] || x : '-');
const slotFmt = (h, sd) => (sd ? new Date(new Date(sd).getTime() + h * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : `H+${n(h, 1)}`);

/** Deret per slot 3 jam satu leg (posisi, jarak tempuh, Hs, angin, zona, kecepatan, mode, sumber data) — hanya ke file. */
function logTrack(log, track, sd) {
  if (!Array.isArray(track) || !track.length) return;
  log.detail(`           ┌ waktu UTC (1/slot)  posisi              NM     Hs m   angin kn  zona  kn     mode        sumber`);
  for (const p of track) {
    log.detail(`           │ ${pad(slotFmt(p.tH, sd), 18)} ${pad(`${n(p.lat, 3)},${n(p.lon, 3)}`, 19)} ${pad(n(p.sNm, 0), 6)} ${pad(n(p.hs), 6)} ${pad(n(p.windKt, 1), 9)} ${pad(p.zone || '-', 5)} ${pad(n(p.speedKt, 1), 6)} ${pad(p.mode, 11)} ${srcShort(p.src)}${p.heldH ? ` · shelter ${p.heldH} j` : ''}`);
  }
  log.detail(`           └`);
}

/** Cuaca lokal di berth per slot 3 jam selama kunjungan + apakah batas STOP (cargo cessation) terlampaui — hanya ke file. */
function logEnvSeries(log, es, sd) {
  if (!Array.isArray(es) || !es.length) return;
  log.detail(`           ┌ slot 3 jam UTC      Hs lokal  Hs offshore  Tp s   angin m/s  arus m/s  hujan mm  pandang m  sumber   batas STOP cargo`);
  for (const e of es) log.detail(`           │ ${pad(slotFmt(e.tH, sd), 18)} ${pad(n(e.hs), 9)} ${pad(n(e.offHs), 12)} ${pad(n(e.tp, 1), 6)} ${pad(n(e.windMs), 10)} ${pad(n(e.currentMs), 9)} ${pad(n(e.precipMm, 1), 9)} ${pad(e.visibilityM == null ? '-' : Math.round(e.visibilityM), 10)} ${pad(srcShort(e.source), 8)} ${e.stopBreach ? `LEWAT: ${e.stopBreach}` : 'aman'}`);
  log.detail(`           └`);
}

/**
 * Deret cuaca Copernicus per tanggal untuk tiap lokasi (8 slot 3 jam per baris: Hs m / angin kn + sumber).
 * Terminal: ringkasan per lokasi; file: semua tanggal horizon.
 */
function logLocationSeries(log, series, locs, startDate, days) {
  if (!log || !series?.sample || !locs?.length) return;
  log.sub(`Cuaca Copernicus per lokasi — sel grid terdekat (offshore), ${days} hari × 8 slot 3 jam`);
  const base = new Date(startDate).getTime();
  for (const L of locs) {
    let maxHs = 0, maxW = 0, maxCur = 0, maxPre = 0, hasCur = false, hasPre = false, at = null; const src = {};
    const rows = [];
    for (let d = 0; d < days; d++) {
      const cells = [];
      for (let k = 0; k < 8; k++) {
        const tH = d * 24 + k * 3;
        const w = series.sample(tH, L.latitude, L.longitude);
        if (!w) { cells.push('  -  /  - '); continue; }
        src[w.source] = (src[w.source] || 0) + 1;
        if (w.wave > maxHs) { maxHs = w.wave; at = tH; }
        maxW = Math.max(maxW, w.windKt);
        if (Number.isFinite(w.current)) { hasCur = true; maxCur = Math.max(maxCur, w.current); }
        if (Number.isFinite(w.precip)) { hasPre = true; maxPre = Math.max(maxPre, w.precip); }
        cells.push(`${n(w.wave)}/${pad(n(w.windKt, 0), 2)}`);
      }
      rows.push(`      ${new Date(base + d * 864e5).toISOString().slice(0, 10)} │ ${cells.join(' ')}`);
    }
    const cp = `${hasCur ? ` · arus maks ${n(maxCur)} m/s` : ''}${hasPre ? ` · hujan maks ${n(maxPre, 1)} mm/3j` : ''}`;
    log.kv(`Cuaca ${L.name}`, `Hs maks ${n(maxHs)} m (${at != null ? slotFmt(at, startDate) : '-'}) · angin maks ${n(maxW, 1)} kn${cp} · slot per sumber ${JSON.stringify(Object.fromEntries(Object.entries(src).map(([k, c]) => [srcShort(k), c])))}`);
    log.detail(`      tanggal    │ Hs m/angin kn per slot UTC: 00     03     06     09     12     15     18     21`);
    for (const r of rows) log.detail(r);
  }
}

/** Ringkasan hasil sub-engine Layer 2 (rute A*, BBM per fase, risiko cuaca, TOM per lokasi). */
function logSubEngine(log, layer2, engine) {
  if (!log || !layer2) return;
  log.section('SUB-ENGINE LAYER 2 (A* dua arah + deret Copernicus + TOM per lokasi)');
  log.kv('Engine pembanding', `${engine?.scenario || '-'} · ${engine?.method || '-'} · lolos ${(engine?.passedVessels || []).length} kapal`);
  log.kv('Catatan urutan', 'Kandidat sub-engine diurut biaya tahunan sub-engine (CAPEX/thn + OPEX + BBM per fase); daftar "Kapal i/N" di simulasi horizon diurut USD/MMBtu Layer 1 — basis berbeda, urutan bisa berbeda.');
  const dropped = engine?.vesselFilter?.dropped || [];
  if (dropped.length) log.kv('Engine: tidak lolos / tidak diuji', dropped.map((d) => `${d.vessel} (${/tidak\s+diuji|target minimal/i.test(d.reason || '') ? 'tidak diuji — bukan gagal' : d.reason || 'ditolak'})`).join(' · '));
  for (const c of layer2.candidates || []) {
    log.sub(`Kandidat #${c.rank} ${c.primaryVessel} — annual ${n(c.annualUsd / 1e6, 2)} jt USD (L1 ${n((c.layer1AnnualUsd || 0) / 1e6, 2)} jt) · LCOS ${n(c.lcosUsdPerMmbtu, 2)} USD/MMBtu · ${c.feasible ? 'layak' : 'tidak layak'}`);
    for (const cl of c.clusters || []) {
      for (const l of cl.legs || []) {
        const b = l.fuelBreakdown;
        if (b) {
          const days = ['laden', 'ballast', 'berth'].reduce((a, k) => a + (b[k]?.daysPerCycle || 0), 0);
          log.calc(`BBM ${l.vessel} ${l.from}→${(l.to || []).join(',')}`, `${n(b.cyclesPerYear, 2)} siklus × (${['laden', 'ballast', 'berth'].map((k) => `${n(b[k]?.daysPerCycle, 2)} h × ${n(b[k]?.rateTonPerDay, 3)} t/h`).join(' + ')}) × ${b.priceUsdPerTon} USD/t`, `${n(['laden', 'ballast', 'berth'].reduce((a, k) => a + (b[k]?.tonPerYear || 0), 0), 1)} t/thn · siklus ${n(days, 2)} hari`);
        }
        const v = l.vwrm || {}; const pol = v.policy || {};
        log.kv(`VWRM ${l.vessel}`, `${pol.mode || '-'} ${pol.limitSource || ''} ${pol.vesselProfile || pol.profileId || v.sizeClass || ''} · waspada ${v.restrictSpeedHsM} m/${v.restrictSpeedWindKt} kn · hindari ${v.shelterSeekHsM} m/${v.shelterSeekWindKt} kn · respons ${v.exceedAction || pol.exceedAction || 'AUTO'} · hold ${n(l.shelterHoldHours, 1)} j/siklus · faktor BBM ${n(l.fuelWeatherFactor, 3)}`);
        const w = l.weatherRisk || {};
        log.kv(`Risiko cuaca ${l.vessel}`, `${w.level} · Hs maks ${n(w.maxHsM)} m · angin maks ${n(w.maxWindKt, 1)} kn · peluang lewat batas ${n((w.exceedProbability ?? NaN) * 100, 1)}% · cakupan ${n((w.coverage ?? NaN) * 100, 0)}%${w.unknownReason ? ` · ${w.unknownReason}` : ''}`);
        for (const e of (l.weatherEvents || []).slice(0, FULL ? 200 : 10)) log.line(`         ${pad(e.type, 14)} @ ${n(e.atNm, 0)} NM (${e.lat},${e.lon}) Hs ${n(e.hsM)} m · ${n(e.windKt, 0)} kn${e.holdHours ? ` · hold ${e.holdHours} j` : ''}`);
      }
      for (const t of cl.tom || []) {
        const pc = t.portCall || {};
        log.kv(`TOM ${t.stop} (${t.tomProfile?.profileId || 'legacy'})`, `operabilitas N/M/T ${n(t.opN * 100, 1)}/${n(t.opM * 100, 1)}/${n(t.opT * 100, 1)}% · nominal ${n(pc.calmHours, 1)} j · rata-rata ${n(pc.meanHours, 1)} j · P90 ekstra ${n(pc.p90ExtraHours, 1)} j · batas ${t.vesselLimit?.source || 'RULES'}`);
      }
      for (const inv of cl.inventory || []) log.kv(`Inventori ${inv.stop}`, `tangki ${inv.tankM3} m³ · min ${inv.minInventoryM3} · service level ${n(inv.serviceLevel * 100, 2)}% · stockout ${inv.stockoutDays} hari`);
    }
  }
}

module.exports = { start, get, latest, list, excelSnapshots, playbacks, logCandidate, logSubEngine, logLocationSeries, LOG_DIR };
