'use strict';
/**
 * TOM port-call simulator (state machine Rev.03.1 §10) — dijalankan per port call di dalam horizon simulation.
 *
 *  ARRIVAL/WAIT → (start gates AND) → APPROACH (A01–A03) → BERTHING (B01–B02) → ALL_FAST (M01 terus berjalan)
 *  → CONNECT/COOLDOWN/RAMP-UP (T01–T03) → TRANSFER (T04) ⇄ CARGO_STOPPED (restart hanya bila diotorisasi)
 *  → RAMP-DOWN/DRAIN/DISCONNECT (T05–T07) → UNMOORING/DEPARTURE (D01–D02) → call selesai / aborted.
 *
 * Asumsi yang dicatat eksplisit (bukan dari manual terminal):
 *  - Forecast = cuaca aktual simulasi (perfect forecast); window check dilakukan terhadap batas tiap tahapan.
 *  - Restart stabilization period (bawaan 1 jam; sensitivitas 0.5/1/2 jam) + restart clearance 0.5 jam.
 *  - Transformasi Hs offshore → lokal berth memakai faktor perlindungan site (RESEARCH_PROXY).
 *  - Tp/current/visibility yang tidak tersedia diisi proxy hanya bila missingPolicy = 'PROXY' (ditandai ASSUMED);
 *    'STRICT' membuat port call UNKNOWN/HOLD.
 */
const { decideTom, directionGate, screen } = require('./tomDecision');
const { getLimitSet } = require('./tomLimits');
const { physicalResponse } = require('./tomProfile');
const ocimf = require('./ocimfSts');
const { getActivityDurations, normalizeRcKey } = require('../../portOperationService');

const STEP_H = 0.5;

/** Faktor transformasi Hs offshore → lokal per kelas site (MS0 terlindung … MS6 terbuka). RESEARCH_PROXY. */
const LOCAL_HS_FACTOR = { MS0: 0.35, MS1: 0.45, MS2: 0.55, MS3: 0.65, MS4: 0.75, MS5: 0.9, MS6: 1.0 };

function localizeEnv(raw, { siteLevel, interfaceType, siteCurrentMs, missingPolicy = 'PROXY', location = 'BERTH', tpProxy = 'SQRT', fetchKm = 100 }) {
  if (!raw) return { env: null, assumed: ['all'] };
  const assumed = [];
  const offHs = Number.isFinite(raw.hs) ? raw.hs : (Number.isFinite(raw.wave) ? raw.wave : null);
  const factor = location === 'PBS' || interfaceType === 'T8' ? 1.0 : (LOCAL_HS_FACTOR[siteLevel] ?? 0.75);
  const env = {
    hs: offHs == null ? null : +(offHs * factor).toFixed(3),
    offshoreHs: offHs,
    tp: Number.isFinite(raw.tp) ? raw.tp : null,
    windMs: Number.isFinite(raw.windMs) ? raw.windMs : (Number.isFinite(raw.windKt) ? raw.windKt * 0.514444 : null),
    currentMs: Number.isFinite(raw.currentMs) ? raw.currentMs : null,
    precipMm: Number.isFinite(raw.precipMm) ? raw.precipMm : null,
    visibilityM: Number.isFinite(raw.visibilityM) ? raw.visibilityM : null,
    windDirDeg: raw.windDirDeg, waveDirDeg: raw.waveDirDeg, currentDirDeg: raw.currentDirDeg,
  };
  if (factor !== 1.0) assumed.push('hs_local_transform');
  // Curah hujan nyata (mm/3jam) → jarak pandang. Hujan lebat menurunkan visibilitas pandu/sandar (batas TOM visibility).
  // Model indikatif: mm/jam = precip/3; vis = 10000 / (1 + 0,8·mm/jam), lantai 500 m. Data nyata → tidak ditandai asumsi.
  if (env.visibilityM == null && env.precipMm != null) {
    const mmPerH = Math.max(0, env.precipMm) / 3;
    env.visibilityM = Math.round(Math.max(500, 10000 / (1 + 0.8 * mmPerH)));
  }
  if (missingPolicy === 'PROXY') {
    if (env.tp == null && tpProxy === 'OCIMF_FETCH') {
      // OCIMF STS Mooring Load Guide 2022 Tabel 2.2 hlm.10: Tp indikatif dari angin & fetch
      const t = ocimf.tpFromWind(env.windMs, fetchKm);
      if (t != null) { env.tp = t; assumed.push('tp'); }
    }
    if (env.tp == null && offHs != null) { env.tp = +Math.max(3, 5.0 * Math.sqrt(offHs)).toFixed(2); assumed.push('tp'); }
    if (env.currentMs == null) { env.currentMs = Number.isFinite(siteCurrentMs) ? siteCurrentMs : 0.3; assumed.push('current'); }
    if (env.visibilityM == null) { env.visibilityM = 10000; assumed.push('visibility'); }
  }
  return { env, assumed };
}

/**
 * @param {object} p
 *  vessel, profile (hasil resolveProfile), arrivalH, volumeM3, qEffM3h, weather(tH, role) → raw env | null
 *  site: { level, currentMs, name }
 *  options: { tomMode, missingPolicy, restartStabilizationH, maxWaitH, maxStopBeforeDisconnectH, fixSensitivity, riskFactor }
 */
function simulatePortCall(p) {
  const { vessel, profile, arrivalH, volumeM3, weather, site = {}, action = 'UNLOAD' } = p;
  const o = { tomMode: 'TOM-1', missingPolicy: 'PROXY', restartStabilizationH: 1, restartClearanceH: 0.5, maxWaitH: 21 * 24, maxStopBeforeDisconnectH: 6, forecastLeadH: 36, ocimfCheck: 'ADVISORY', tpProxy: 'SQRT', ...(p.options || {}) };
  // Batas per kapal (VesselWeatherLimit): approach PBS & mulai sandar dibatasi batas transit kapal (vesselLimits AUTO).
  if (o.vesselCaps === undefined) o.vesselCaps = require('./vesselWeatherLimits').tomCapsForVessel(vessel, o.vesselLimits);
  const qEff = Math.max(50, Number(p.qEffM3h) || 1000);
  const dur = getActivityDurations(profile.sizeClass, normalizeRcKey(profile.rc));
  const shutdownH = dur.ramp_down_hours + dur.line_purge_hours + dur.disconnect_hours + dur.unmooring_depart_hours + 1; // + margin 1 h (asumsi)
  const berthSeqH = dur.approach_turning_hours + dur.mooring_hours;
  const connSeqH = dur.connect_hours + dur.cooldown_hours + dur.ramp_up_hours;
  const profileId = profile.profileId;

  const events = [];
  // Linimasa fase port call (jam absolut horizon): arrival, pilot boarding, berthing, mooring, connect, transfer,
  // stop/restart, disconnect, unmooring, departure — dipakai UI detail TOM per kapal & log Layer 2.
  const milestones = [];
  const ms = (code, label, a, b, extra = {}) => milestones.push({ code, label, startH: +a.toFixed(2), endH: +b.toFixed(2), durH: +(b - a).toFixed(2), status: 'OK', ...extra });
  const envNote = (e) => (e ? `Hs ${r2(e.hs)} m · Tp ${r2(e.tp)} s · angin ${r2(e.windMs)} m/s · arus ${r2(e.currentMs)} m/s${Number.isFinite(e.precipMm) ? ` · hujan ${r2(e.precipMm)} mm/3j` : ''}${Number.isFinite(e.visibilityM) ? ` · pandang ${Math.round(e.visibilityM)} m` : ''}` : undefined);
  const stats = { waitBerthH: 0, waitConnectH: 0, stoppedH: 0, contingencyH: 0, restarts: 0, stops: 0, disconnectsUnderWeather: 0, unknownHoldH: 0, assumedSteps: 0, steps: 0, plannedEarlyStops: 0, departureWaitH: 0, ocimfStops: 0 };
  // OCIMF STS 2022 (TOM-2 indikatif): hanya untuk profil SBS (kapal tertambat berdampingan dengan FSRU/FSU)
  const ocimfOn = String(profileId || '').startsWith('SBS') && o.ocimfCheck !== 'OFF';
  const oc = { evaluatedH: 0, screenH: 0, alertH: 0, exceedH: 0, beamRiskH: 0, worst: null };
  const ocimfAt = (env, loading, tH) => {
    if (!ocimfOn) return null;
    const ev = ocimf.evaluate({ hs: env.hs, tp: env.tp, waveDirDeg: env.waveDirDeg, headingDeg: site.headingDeg, loading });
    if (ev.status === 'NO_DATA') return ev;
    oc.evaluatedH += STEP_H;
    if (ev.screeningRequired) oc.screenH += STEP_H;
    if (ev.status === 'ALERT') oc.alertH += STEP_H;
    if (ev.status === 'EXCEED') oc.exceedH += STEP_H;
    if (ev.status === 'BEAM_RISK') oc.beamRiskH += STEP_H;
    if (ev.screeningRequired && (!oc.worst || ev.ratio > oc.worst.ratio)) oc.worst = { ...ev, hs: r2(env.hs), tp: r2(env.tp), tH: +tH.toFixed(1), loading };
    return ev;
  };
  // Mode STOP: EXCEED (arah diketahui) diperlakukan sebagai breach fisik → stop cargo / tidak connect / tidak restart.
  const withOcimf = (pg, ev) => (o.ocimfCheck === 'STOP' && ev?.status === 'EXCEED' ? { gate: 'FAIL', detail: pg.detail, ocimf: ev } : pg);
  let lastKey = '';
  const log = (tH, state, decision, extra = {}) => {
    const key = `${state}|${decision}`;
    if (key !== lastKey || extra.force) {
      events.push({ tH: +tH.toFixed(2), state, decision, ...extra, force: undefined });
      lastKey = key;
    }
  };
  const envAt = (tH, location = 'BERTH') => {
    const raw = weather(tH, location === 'PBS' ? 'PBS' : 'BERTH');
    const r = localizeEnv(raw, { siteLevel: site.level, interfaceType: profile.terminalType, siteCurrentMs: site.currentMs, missingPolicy: o.missingPolicy, location, tpProxy: o.tpProxy, fetchKm: site.fetchKm || o.fetchKm || 100 });
    stats.steps++; if (r.assumed.length > 1 || (r.assumed.length && r.assumed[0] !== 'hs_local_transform')) stats.assumedSteps++;
    return r.env || {};
  };
  const physGate = (env, loading) => {
    if (o.tomMode !== 'TOM-2') return { gate: 'NOT_EVALUATED' };
    const pr = physicalResponse(vessel, env, profileId, loading);
    return { gate: pr.status === 'FAIL' ? 'FAIL' : pr.status === 'ALERT' ? 'ALERT' : 'PASS', detail: pr };
  };
  const dirGate = (env, phase) => (profileId === 'SBS_S' && o.directional ? directionGate(env, phase).result : undefined);
  // Forecast window: tidak boleh ada breach cessation/departure dalam [t, t+h]; start limit wajib terpenuhi sepanjang [t, t+startH].
  // Forecast hanya dipercaya hingga forecastLeadH (bawaan 36 jam) — cuaca di luar itu tidak "terlihat" saat keputusan dibuat.
  const windowOk = (t, h, startH = 0, startSet = 'BERTHING_START') => {
    for (let s = 0; s <= Math.min(h, o.forecastLeadH); s += 1) {
      const env = envAt(t + s);
      if (screen(getLimitSet(profileId, 'CARGO_CESSATION', o), env, 'STOP').breaches.length) return { ok: false, atH: t + s };
      if (s <= startH && screen(getLimitSet(profileId, startSet, o), env, 'START').breaches.length) return { ok: false, atH: t + s };
    }
    return { ok: true };
  };

  let t = arrivalH;
  const compat = profile.compatibility === 'ASSUMED' ? 'PASS' : profile.compatibility;
  const loadingAtArrival = action === 'UNLOAD' ? 'LADEN' : 'BALLAST';
  let remaining = Math.max(0, Number(volumeM3) || 0);
  let transferred = 0;
  let aborted = false;
  let abortReason = null;

  // ── 1. Arrival → wait for berthing window ──
  ms('ARRIVAL', 'Kapal tiba (PBS / anchorage)', arrivalH, arrivalH, { env: envNote(envAt(arrivalH, 'PBS')) });
  let waitReason = null;
  while (true) {
    if (t - arrivalH > o.maxWaitH) { aborted = true; abortReason = `Tidak ada window berthing dalam ${Math.round(o.maxWaitH / 24)} hari`; break; }
    const pbsEnv = envAt(t, 'PBS');
    const pilot = screen(getLimitSet(profileId, 'PILOT', o), pbsEnv, 'START');
    const env = envAt(t);
    const win = windowOk(t, berthSeqH + connSeqH + Math.min(remaining / qEff, 12) + shutdownH, berthSeqH + connSeqH);
    const d = decideTom({ profileId, state: 'APPROACHING', env, gates: { compatibility: compat, window: win.ok ? 'PASS' : 'FAIL', physical: physGate(env, loadingAtArrival).gate, direction: dirGate(env, 'arrival') }, options: o });
    const pilotOk = pilot.ok;
    const decision = !pilotOk && d.decision === 'GO' ? 'WAIT_PILOT' : d.decision;
    log(t, 'APPROACHING', decision, { env: slim(env), breaches: brief(d.breaches || pilot.breaches), reasons: brief(d.reasons) });
    if ((decision === 'GO' || decision === 'ALERT_GO') && pilotOk) break;
    waitReason = `${decision}: ${(brief(pilotOk ? (d.breaches || d.reasons) : pilot.breaches) || []).join('; ') || (win.ok ? '' : 'window forecast tidak cukup')}`;
    if (decision === 'UNKNOWN_HOLD') stats.unknownHoldH += STEP_H;
    if (decision === 'HOLD_NOT_COMPATIBLE') { aborted = true; abortReason = 'Kapal–terminal tidak compatible'; break; }
    stats.waitBerthH += STEP_H;
    t += STEP_H;
  }
  if (t > arrivalH) ms('WAIT_BERTH', 'Menunggu window berthing / pilot', arrivalH, t, { status: aborted ? 'FAIL' : 'DELAYED', note: aborted ? abortReason : waitReason });
  if (aborted) return finish();

  // ── 2. Approach + berthing ──
  log(t, 'BERTHING', 'A01-B02', { force: true, note: `Pilot boarding → approach ${dur.approach_turning_hours} j → mooring ${dur.mooring_hours} j` });
  // Berurutan (tidak tumpang tindih): pilot naik di PBS lalu approach & sandar; total tetap = approach_turning_hours
  const pilotH = Math.min(0.5, dur.approach_turning_hours / 2);
  ms('PILOT_BOARDING', 'Personnel transfer — pilot boarding (PBS)', t, t + pilotH, { env: envNote(envAt(t, 'PBS')) });
  ms('BERTHING', 'Approach & berthing (tunda)', t + pilotH, t + dur.approach_turning_hours, { env: envNote(envAt(t + pilotH)) });
  ms('MOORING', 'Mooring — all fast', t + dur.approach_turning_hours, t + berthSeqH);
  t += berthSeqH;

  // ── 3–5. Alongside loop ──
  let state = 'ALL_FAST';
  let connectedOnce = false;
  let stopSince = null;
  let stableSince = null;
  let alongsideSince = t;
  let connWaitStart = null, connWaitReason = null, transferStart = null, transferV0 = 0;
  const closeTransfer = (end) => { if (transferStart != null && end > transferStart) ms('CARGO_TRANSFER', 'Cargo transfer', transferStart, end, { volumeM3: Math.round(transferred - transferV0) }); transferStart = null; };
  while (remaining > 1e-6) {
    if (t - alongsideSince > o.maxWaitH) { aborted = true; abortReason = 'Transfer tidak dapat diselesaikan dalam batas tunggu alongside'; break; }
    const loading = action === 'UNLOAD' ? (transferred / Math.max(1, volumeM3) > 0.5 ? 'BALLAST' : 'LADEN') : (transferred / Math.max(1, volumeM3) > 0.5 ? 'LADEN' : 'BALLAST');
    const env = envAt(t);
    const ev = ocimfAt(env, loading, t);
    const pg = withOcimf(physGate(env, loading), ev);
    if (state === 'ALL_FAST') {
      const win = windowOk(t, connSeqH + Math.min(remaining / qEff, 12) + shutdownH, connSeqH, 'CONNECTION_START');
      const d = decideTom({ profileId, state, env, gates: { physical: pg.gate === 'ALERT' ? 'PASS' : pg.gate, window: win.ok ? 'PASS' : 'FAIL' }, options: o });
      log(t, state, d.decision, { env: slim(env), breaches: brief(d.breaches), reasons: brief(d.reasons) });
      if (d.decision === 'GO_CONNECT') {
        if (connWaitStart != null) { ms('WAIT_CONNECT', 'Menunggu window connection', connWaitStart, t, { status: 'DELAYED', note: connWaitReason }); connWaitStart = null; }
        const rc = connectedOnce ? 'Reconnect' : 'Connect';
        ms('CONNECT_HOSE', `${rc} hose / loading arm`, t, t + dur.connect_hours, { env: envNote(env) });
        ms('COOLDOWN', 'Cooldown', t + dur.connect_hours, t + dur.connect_hours + dur.cooldown_hours);
        ms('RAMP_UP', 'Ramp-up (½ laju)', t + dur.connect_hours + dur.cooldown_hours, t + connSeqH);
        // Ramp-up dihitung setengah laju (sama dengan ramp_overhead_hours = 0,5 × (ramp-up + ramp-down) pada durasi nominal).
        const vUp = Math.min(remaining, 0.5 * qEff * dur.ramp_up_hours);
        remaining -= vUp; transferred += vUp;
        t += connSeqH; state = 'TRANSFERRING'; connectedOnce = true;
        log(t, state, 'START_TRANSFER', { force: true, note: `Connect ${dur.connect_hours} j + cooldown ${dur.cooldown_hours} j + ramp-up ${dur.ramp_up_hours} j` });
        transferStart = t; transferV0 = transferred;
        continue;
      }
      if (connWaitStart == null) connWaitStart = t;
      connWaitReason = `${d.decision}: ${(brief(d.breaches || d.reasons) || []).join('; ') || (win.ok ? '' : 'window forecast tidak cukup')}`;
      if (d.decision === 'CONTINGENCY') stats.contingencyH += STEP_H;
      stats.waitConnectH += STEP_H; t += STEP_H; continue;
    }
    if (state === 'TRANSFERRING') {
      // planned early stop: cari breach cessation pertama dalam sisa transfer + shutdown
      const need = remaining / qEff + shutdownH;
      let win = 'PASS';
      for (let s = 1; s <= Math.min(Math.ceil(need), o.forecastLeadH); s++) {
        const fe = envAt(t + s);
        if (screen(getLimitSet(profileId, 'CARGO_CESSATION', o), fe, 'STOP').breaches.length) { if (s <= shutdownH) win = 'FAIL'; break; }
      }
      const d = decideTom({ profileId, state, env, gates: { physical: pg.gate, window: win }, options: o });
      log(t, state, d.decision, { env: slim(env), breaches: brief(d.breaches), reasons: brief(d.reasons), phys: pg.detail ? { U_M: pg.detail.U_M, U_E: pg.detail.U_E } : undefined });
      if (pg.ocimf) log(t, state, 'OCIMF_EXCEED', { force: true, note: `OCIMF: Hs ${r2(env.hs)} m ≥ ambang ${pg.ocimf.thresholdHs} m (Tp ${r2(env.tp)} s, arah ${pg.ocimf.relDirDeg}°)` });
      if (['CONTINUE', 'CONTINUE_WITH_VIGILANCE', 'PREPARE_TO_STOP'].includes(d.decision)) {
        // Sisa volume untuk ramp-down normal (setengah laju) tidak dipompa pada laju penuh; langkah terakhir dihitung parsial.
        const rampDownV = 0.5 * qEff * dur.ramp_down_hours;
        const full = Math.max(0, remaining - rampDownV);
        const v = Math.min(full, qEff * STEP_H);
        remaining -= v; transferred += v; t += v / qEff;
        if (full - v <= 1e-6) { transferred += remaining; remaining = 0; }
        continue;
      }
      // STOP_CARGO | PLANNED_EARLY_STOP | CONTROLLED_DISCONNECT | DEPARTURE_REQUIRED | CONTINGENCY | EMERGENCY_STOP
      stats.stops++;
      if (pg.ocimf) stats.ocimfStops++;
      if (d.decision === 'PLANNED_EARLY_STOP') stats.plannedEarlyStops++;
      closeTransfer(t);
      ms('CARGO_STOP', `Penghentian cargo transfer (${d.decision})`, t, t + dur.ramp_down_hours, { status: 'STOP', note: (brief(d.breaches || d.reasons) || []).join('; ') || (pg.ocimf ? 'OCIMF EXCEED' : undefined), env: envNote(env) });
      const rd = dur.ramp_down_hours; // volume selama ramp-down mengikuti profil linear (setengah laju)
      const v = Math.min(remaining, 0.5 * qEff * rd);
      remaining -= v; transferred += v; t += rd;
      state = 'CARGO_STOPPED'; stopSince = t; stableSince = null;
      if (['CONTROLLED_DISCONNECT', 'DEPARTURE_REQUIRED'].includes(d.decision)) {
        ms('DISCONNECT_HOSE', 'Disconnect terkontrol (cuaca)', t, t + dur.line_purge_hours + dur.disconnect_hours, { status: 'STOP' });
        t += dur.line_purge_hours + dur.disconnect_hours; stats.disconnectsUnderWeather++;
        state = 'ALL_FAST';
        log(t, 'DISCONNECTED', 'CONTROLLED_DISCONNECT_DONE', { force: true });
      }
      continue;
    }
    if (state === 'CARGO_STOPPED') {
      const startOk = screen(getLimitSet(profileId, 'CONNECTION_START', o), env, 'START').ok && !screen(getLimitSet(profileId, 'CARGO_CESSATION', o), env, 'STOP').breaches.length;
      stableSince = startOk ? (stableSince ?? t) : null;
      const stabilized = stableSince != null && t - stableSince >= o.restartStabilizationH;
      const clearance = stabilized && t - stableSince >= o.restartStabilizationH + o.restartClearanceH ? 'PASS' : 'PENDING';
      const win = windowOk(t, Math.min(remaining / qEff, 12) + shutdownH, dur.ramp_up_hours, 'CONNECTION_START');
      const d = decideTom({ profileId, state, env, gates: { physical: pg.gate === 'ALERT' ? 'PASS' : (pg.gate === 'NOT_EVALUATED' ? 'PASS' : pg.gate), window: win.ok ? 'PASS' : 'FAIL', restartClearance: clearance, stabilized: stabilized ? 'PASS' : 'FAIL' }, options: o });
      log(t, state, d.decision, { env: slim(env), breaches: brief(d.breaches), reasons: brief(d.reasons) });
      if (d.decision === 'RESTART') {
        ms('CARGO_STOPPED', 'Cargo berhenti — menunggu cuaca', stopSince, t, { status: 'DELAYED' });
        ms('RESTART', 'Restart cargo (ramp-up)', t, t + dur.ramp_up_hours, { env: envNote(env) });
        t += dur.ramp_up_hours; state = 'TRANSFERRING'; stats.restarts++; transferStart = t; transferV0 = transferred; continue;
      }
      if (d.decision === 'CONTROLLED_DISCONNECT' || (t - stopSince >= o.maxStopBeforeDisconnectH && d.decision === 'PREPARE_DISCONNECT')) {
        ms('CARGO_STOPPED', 'Cargo berhenti — menunggu cuaca', stopSince, t, { status: 'DELAYED' });
        ms('DISCONNECT_HOSE', 'Disconnect terkontrol (tetap alongside)', t, t + dur.line_purge_hours + dur.disconnect_hours, { status: 'STOP' });
        t += dur.line_purge_hours + dur.disconnect_hours; stats.disconnectsUnderWeather++; state = 'ALL_FAST';
        log(t, 'DISCONNECTED', 'DISCONNECT_WAIT_ALONGSIDE', { force: true, note: 'Disconnect terkontrol; tetap alongside menunggu window connection' });
        continue;
      }
      stats.stoppedH += STEP_H; t += STEP_H; continue;
    }
  }

  // ── 6. Normal shutdown & departure ──
  closeTransfer(t);
  if (aborted && connWaitStart != null) ms('WAIT_CONNECT', 'Menunggu window connection', connWaitStart, t, { status: 'FAIL', note: abortReason });
  if (connectedOnce && !aborted) {
    ms('RAMP_DOWN', 'Ramp-down / topping-off', t, t + dur.ramp_down_hours);
    ms('LINE_PURGE', 'Drain & purge line', t + dur.ramp_down_hours, t + dur.ramp_down_hours + dur.line_purge_hours);
    ms('DISCONNECT_HOSE', 'Disconnect hose / loading arm', t + dur.ramp_down_hours + dur.line_purge_hours, t + dur.ramp_down_hours + dur.line_purge_hours + dur.disconnect_hours);
    t += dur.ramp_down_hours + dur.line_purge_hours + dur.disconnect_hours;
    log(t, 'DISCONNECTED', 'NORMAL_DISCONNECT', { force: true });
  } else if (aborted && connectedOnce) {
    ms('DISCONNECT_HOSE', 'Disconnect (call dibatalkan)', t, t + dur.line_purge_hours + dur.disconnect_hours, { status: 'FAIL' });
    t += dur.line_purge_hours + dur.disconnect_hours;
  }
  if (!aborted || connectedOnce) {
    const depStart = t;
    while (true) {
      const env = envAt(t);
      const d = decideTom({ profileId, state: 'DISCONNECTED', env, gates: {}, options: o });
      log(t, 'DISCONNECTED', d.decision, { env: slim(env), breaches: brief(d.breaches) });
      if (d.decision === 'DEPART' || t - depStart > o.maxWaitH) break;
      stats.departureWaitH += STEP_H; if (d.decision === 'CONTINGENCY') stats.contingencyH += STEP_H;
      t += STEP_H;
    }
    if (t > depStart) ms('WAIT_DEPARTURE', 'Menunggu window lepas tambat', depStart, t, { status: 'DELAYED' });
    ms('UNMOORING', 'Unmooring & unberthing (tunda + pilot)', t, t + dur.unmooring_depart_hours, { env: envNote(envAt(t)) });
    t += dur.unmooring_depart_hours;
  }
  return finish();

  function finish() {
    log(t, 'DEPARTED', aborted ? 'CALL_ABORTED' : 'CALL_COMPLETED', { force: true, note: abortReason || undefined });
    ms('DEPARTURE', aborted ? 'Call dibatalkan — kapal pergi' : 'Kapal departed (pilot disembark)', t, t, { status: aborted ? 'FAIL' : 'OK', note: abortReason || undefined });
    // Nominal = non-cargo + ramp overhead (setengah laju selama ramp-up/down) + volume/laju; sama dengan hasil cuaca tenang.
    // Deret cuaca per slot 3 jam selama kapal di lokasi (kondisi lokal di berth) — untuk log/rincian per tanggal
    const envSeries = [];
    for (let sH = Math.floor(arrivalH / 3) * 3; sH <= t + 1e-9 && envSeries.length < 120; sH += 3) {
      const raw = weather(sH, 'BERTH');
      const r = localizeEnv(raw, { siteLevel: site.level, interfaceType: profile.terminalType, siteCurrentMs: site.currentMs, missingPolicy: o.missingPolicy, location: 'BERTH', tpProxy: o.tpProxy, fetchKm: site.fetchKm || o.fetchKm || 100 });
      const e = r.env || {};
      let stopBreach = null;
      try { const b = screen(getLimitSet(profileId, 'CARGO_CESSATION', o), e, 'STOP').breaches; stopBreach = b.length ? brief(b).join('; ') : null; } catch (_) { stopBreach = null; }
      envSeries.push({ tH: sH, hs: r2(e.hs), offHs: r2(e.offshoreHs), tp: r2(e.tp), windMs: r2(e.windMs), currentMs: r2(e.currentMs), precipMm: r2(e.precipMm), visibilityM: Number.isFinite(e.visibilityM) ? Math.round(e.visibilityM) : null, source: raw?.source || null, stopBreach });
    }
    const fixed = dur.non_cargo_hours + (dur.ramp_overhead_hours ?? 0.5 * (dur.ramp_up_hours + dur.ramp_down_hours)) + (volumeM3 / qEff);
    return {
      profileId, profileStatus: profile.status, compatibility: profile.compatibility, sizeClass: profile.sizeClass, lngcClass: profile.lngcClass,
      // *RawH/*RawM3 = nilai tanpa pembulatan untuk kelanjutan simulasi horizon (pembulatan hanya untuk tampilan)
      arrivalH, departAtH: +t.toFixed(2), departAtRawH: t, transferredRawM3: transferred, portStayH: +(t - arrivalH).toFixed(2), nominalPortStayH: +fixed.toFixed(2),
      weatherDelayH: +Math.max(0, t - arrivalH - fixed).toFixed(2),
      volumePlannedM3: +Number(volumeM3).toFixed(1), transferredM3: +transferred.toFixed(1), shortfallM3: +remaining.toFixed(1),
      aborted, abortReason, stats: { ...stats, assumedDataPct: stats.steps ? +(100 * stats.assumedSteps / stats.steps).toFixed(1) : 0 },
      ocimf: ocimfOn ? { ...oc, mode: o.ocimfCheck, headingKnown: Number.isFinite(site.headingDeg) } : null,
      vesselCaps: o.vesselCaps || null,
      events, milestones, envSeries,
    };
  }
}

const slim = (e) => (e ? { hs: r2(e.hs), offHs: r2(e.offshoreHs), tp: r2(e.tp), wind: r2(e.windMs), cur: r2(e.currentMs), precip: r2(e.precipMm), vis: Number.isFinite(e.visibilityM) ? Math.round(e.visibilityM) : null } : null);
const r2 = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const brief = (arr) => (Array.isArray(arr) && arr.length ? arr.slice(0, 4).map((b) => (b.parameter ? `${b.parameter} ${typeof b.value === 'number' ? +b.value.toFixed(2) : b.value}${b.limit != null ? ` vs ${b.limit}` : ''}` : b.reason)) : undefined);

module.exports = { simulatePortCall, localizeEnv, LOCAL_HS_FACTOR };
