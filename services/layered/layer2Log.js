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
 */
const fs = require('fs');
const path = require('path');

const MAX_RUNS = 30;
const MAX_LINES = 200000;
const store = new Map(); // runId -> { lines, meta, startedAt, finishedAt, file }
const LOG_DIR = path.join(__dirname, '..', '..', 'logs', 'layer2');
const QUIET = String(process.env.LAYER2_LOG || '').toLowerCase() === 'quiet';
const FULL = String(process.env.LAYER2_LOG_DETAIL || '').toLowerCase() === 'full';

const n = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? '-' : Number(v).toFixed(d));
const hh = () => new Date().toISOString().slice(11, 19);
const pad = (s, w) => String(s ?? '').padEnd(w).slice(0, w);

function start(runId, meta = {}) {
  const id = String(runId || `l2-${Date.now()}`);
  const rec = { id, lines: [], meta, startedAt: new Date().toISOString(), finishedAt: null, file: null };
  store.set(id, rec);
  while (store.size > MAX_RUNS) store.delete(store.keys().next().value);
  const write = (text) => {
    for (const t of String(text).split('\n')) {
      if (rec.lines.length >= MAX_LINES) return;
      const line = `[L2 ${hh()}] ${t}`;
      rec.lines.push(line);
      if (!QUIET) console.log(line);
    }
  };
  const log = {
    id,
    line: write,
    section: (title) => write(`\n══════ ${title} ${'═'.repeat(Math.max(3, 70 - String(title).length))}`),
    sub: (title) => write(`── ${title}`),
    kv: (label, value) => write(`   ${pad(label, 34)}: ${value}`),
    calc: (label, formula, result) => write(`   ${pad(label, 34)}: ${formula} = ${result}`),
    warn: (text) => write(`   ⚠ ${text}`),
    finish: (summary) => {
      if (summary) { log.section('RINGKASAN'); for (const [k, v] of Object.entries(summary)) log.kv(k, v); }
      rec.finishedAt = new Date().toISOString();
      write(`Selesai ${rec.finishedAt} · ${rec.lines.length} baris log`);
      try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        rec.file = path.join(LOG_DIR, `${id.replace(/[^\w.-]/g, '_')}.log`);
        fs.writeFileSync(rec.file, text(id), 'utf8');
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
    '# Format: [L2 jam UTC] isi. Satuan: Hs m, angin kn (VWRM) / m/s (TOM), waktu jam sejak awal horizon (H+), volume m³.',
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
    log.kv('Cuaca', `${sim.weather?.mode || '-'} · sumber ${JSON.stringify(sim.weather?.stats?.bySource || {})}`);
    log.calc('Service level', `MIN availability lokasi (${(sim.sites || []).map((s) => `${s.name} ${n(s.availability * 100, 1)}%`).join(', ')})`, `${n(sim.serviceLevel * 100, 2)}% vs target ${n(sim.serviceLevelTarget * 100, 0)}% → ${sim.pass ? 'LOLOS' : 'GAGAL'}`);
    log.calc('Fill rate', 'konsumsi ÷ demand', `${n(sim.fillRate * 100, 2)}%`);
    log.calc('Availability kapal', `1 − (downtime cuaca ${n(sim.weatherDowntimeH, 1)} j + maintenance) ÷ jam armada`, `${n(sim.vesselAvailability * 100, 2)}%`);
    const v = sim.vwrm || {};
    log.kv('VWRM total', `${v.legs} leg · shelter ${v.shelters}× ${n(v.shelterH, 1)} j · reroute ${v.reroutes}× +${n(v.rerouteNm, 0)} NM · tunda berangkat ${n(v.delayDepartureH, 1)} j · dibatasi ${n(v.restrictedH, 1)} j · manuver ${v.maneuvers || 0}× ${n(v.maneuverH, 1)} j · contingency ${n(v.contingencyH, 1)} j · Hs maks ${n(v.maxHs)} m`);
    const t = sim.tom || {};
    log.kv('TOM total', `${t.calls} call · tunggu berthing ${n(t.waitBerthH, 1)} j · tunggu connect ${n(t.waitConnectH, 1)} j · cargo stop ${t.stops}× ${n(t.stoppedH, 1)} j · restart ${t.restarts} · tunggu berangkat ${n(t.departureWaitH, 1)} j · aborted ${t.aborted}`);
    const legs = sim.vwrmLegs || [];
    const shownLegs = FULL ? legs : legs.filter((l) => l.status !== 'NORMAL' || l.n <= 2);
    log.sub(`VWRM per leg (${legs.length} leg${FULL ? '' : `; ditampilkan ${shownLegs.length}: tidak normal + 2 pertama`})`);
    for (const l of shownLegs) {
      log.line(`   #${pad(l.n, 4)} ${pad(l.unit, 18)} ${pad(`${l.from} → ${l.to}`, 34)} ${Hfmt(l.startH, sd)} → ${Hfmt(l.endH, sd)} · ${n(l.sailedNm, 0)} NM · ${n(l.durationH, 1)} j (nominal ${n(l.nominalH, 1)}, +${n(l.extraH, 1)}) · ${l.status} · Hs maks ${n(l.stats.maxHs)} m / ${n(l.stats.maxWindKt, 0)} kn`);
      for (const e of l.events || []) log.line(`         ${Hfmt(e.tH, sd)} ${pad(e.mode, 16)} ${pad(e.zone || '', 4)} Hs ${n(e.hs)} m · ${n(e.windKt, 0)} kn @ ${e.lat},${e.lon}${e.note ? ` — ${e.note}` : ''}`);
    }
    const calls = sim.tomCalls || [];
    const shownCalls = FULL ? calls : calls.filter((c) => c.status !== 'BERHASIL' || c.n <= 2);
    log.sub(`TOM per kunjungan (${calls.length} call; BERHASIL ${calls.filter((c) => c.status === 'BERHASIL').length}, TERTUNDA ${calls.filter((c) => c.status === 'TERTUNDA').length}, GAGAL ${calls.filter((c) => c.status === 'GAGAL').length}${FULL ? '' : `; ditampilkan ${shownCalls.length}`})`);
    for (const c of shownCalls) {
      log.line(`   #${pad(c.n, 4)} ${pad(c.unit, 18)} ${pad(`${c.role === 'LOAD' ? 'MUAT' : 'BONGKAR'} ${c.site}`, 30)} ${pad(c.profileId, 8)} ${Hfmt(c.arrivalH, sd)} → ${Hfmt(c.departAtH, sd)} · ${n(c.portStayH, 1)} j (nominal ${n(c.nominalH, 1)}, tunda ${n(c.weatherDelayH, 1)}) · ${c.volumeM3}/${c.plannedM3} m³ · ${c.status}${c.abortReason ? ` — ${c.abortReason}` : ''}`);
      for (const m of c.milestones || []) log.line(`         ${Hfmt(m.startH, sd)} → ${Hfmt(m.endH, sd)} ${pad(m.label, 42)} ${n(m.durH, 2)} j ${m.status !== 'OK' ? `[${m.status}]` : ''}${m.note ? ` ${m.note}` : ''}${m.env ? ` · ${m.env}` : ''}`);
    }
  }
}

/** Ringkasan hasil sub-engine Layer 2 (rute A*, BBM per fase, risiko cuaca, TOM per lokasi). */
function logSubEngine(log, layer2, engine) {
  if (!log || !layer2) return;
  log.section('SUB-ENGINE LAYER 2 (A* dua arah + deret Copernicus + TOM per lokasi)');
  log.kv('Engine pembanding', `${engine?.scenario || '-'} · ${engine?.method || '-'} · lolos ${(engine?.passedVessels || []).length} kapal`);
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

module.exports = { start, get, latest, list, logCandidate, logSubEngine, LOG_DIR };
