'use strict';
/**
 * TOM Rev.03.1 — Decision logic (phase-specific, state-dependent, vessel–terminal-specific).
 *
 *  - START  : G_GO = G_start ∧ G_compat ∧ G_physical ∧ G_process ∧ G_window ∧ G_direction  (AND — satu gate gagal = tidak mulai)
 *  - STOP   : STOP = B_Hs ∨ B_Tp ∨ B_wind ∨ B_current ∨ B_physical ∨ B_emergency          (OR — satu breach cukup)
 *  - Konvensi konservatif simulasi: stop bila value >= limit (sumber umumnya ">"); start lolos bila value <= limit
 *    (visibility: start lolos bila value > limit).
 *  - Missing data TIDAK pernah dianggap PASS: sebelum berthing → UNKNOWN/HOLD; saat transfer → PREPARE TO STOP.
 *  - Keputusan bergantung pada current_state kapal, bukan hanya input cuaca.
 *  - Optimizer hanya mencatat event & memakai contingency pathway; bukan keputusan navigasi aktual.
 */
const { getLimitSet, effectiveThreshold, FIX_D_WIND_ACTIONS, PARAM_LABEL, TOM0_COMMON } = require('./tomLimits');

const STATES = ['APPROACHING', 'ALL_FAST', 'CONNECTED', 'TRANSFERRING', 'CARGO_STOPPED', 'DISCONNECTED'];

const ENV_KEY = { hs: 'hs', tp: 'tp', wind: 'windMs', current: 'currentMs', visibility: 'visibilityM' };
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** Bandingkan environment dengan satu limit set. kind: 'START' | 'STOP'. */
function screen(records, env, kind) {
  const breaches = [], unknowns = [], checks = [];
  for (const r of records || []) {
    const p = r.parameter_id;
    const val = env[ENV_KEY[p]];
    const eff = effectiveThreshold(r);
    const base = { parameter: p, label: PARAM_LABEL[p], value: isNum(val) ? val : null, limit: eff.value, basis: eff.basis, method: r.limit_method, limitType: r.limit_type, activity: r.activity_id, grade: r.research_fallback?.confidence_grade || r.confidence_grade, source: r.source };
    if (eff.value == null) { unknowns.push({ ...base, reason: 'Batas tidak tersedia (UNKNOWN), tidak boleh dianggap 0 atau tak terbatas' }); checks.push({ ...base, result: 'UNKNOWN' }); continue; }
    if (!isNum(val)) { unknowns.push({ ...base, reason: 'Data lingkungan tidak tersedia (missing ≠ clear)' }); checks.push({ ...base, result: 'UNKNOWN' }); continue; }
    let breached;
    if (p === 'visibility') breached = val <= eff.value; // butuh > limit
    else breached = kind === 'START' ? val > eff.value : val >= eff.value;
    const util = p === 'visibility' ? (val > 0 ? eff.value / val : Infinity) : val / eff.value;
    const c = { ...base, utilization: +util.toFixed(3), result: breached ? 'BREACH' : 'PASS' };
    checks.push(c);
    if (breached) breaches.push(c);
  }
  return { breaches, unknowns, checks, ok: !breaches.length && !unknowns.length };
}

/** Selisih sudut terkecil 0..180 (konvensi FROM). 350° vs 10° = 20°. */
function angularDiff(a, b) {
  const d = Math.abs((((a - b) % 360) + 360) % 360);
  return d > 180 ? 360 - d : d;
}

/**
 * Gate arah Toscana SSLNG (hanya untuk profil directional, mis. SBS_S):
 *  arrival  : wind & current collinear (toleransi asumsi 20°), wave offset ≤ 60° dari sumbu wind/current
 *  departure: offset wind–wave ≤ 30°; current bebas
 */
function directionGate(env, phase, collinearTolDeg = 20) {
  const { windDirDeg: w, waveDirDeg: v, currentDirDeg: c } = env;
  if (phase === 'arrival') {
    if (![w, v, c].every(isNum)) return { result: 'UNKNOWN', reason: 'Arah wind/wave/current tidak tersedia' };
    const wc = angularDiff(w, c);
    const axis = wc <= collinearTolDeg ? w : null;
    if (axis == null) return { result: 'FAIL', reason: `Wind & current tidak collinear (selisih ${wc.toFixed(0)}° > ${collinearTolDeg}°)` };
    const off = angularDiff(v, axis);
    return off <= 60 ? { result: 'PASS', reason: `Wave offset ${off.toFixed(0)}° ≤ 60°` } : { result: 'FAIL', reason: `Wave offset ${off.toFixed(0)}° > 60°` };
  }
  if (![w, v].every(isNum)) return { result: 'UNKNOWN', reason: 'Arah wind/wave tidak tersedia' };
  const off = angularDiff(w, v);
  return off <= 30 ? { result: 'PASS', reason: `Offset wind–wave ${off.toFixed(0)}° ≤ 30°` } : { result: 'FAIL', reason: `Offset wind–wave ${off.toFixed(0)}° > 30°` };
}

const gateVal = (g) => (g === undefined || g === null ? 'NOT_EVALUATED' : g);
const failed = (g) => g === 'FAIL';
const unknownG = (g) => g === 'UNKNOWN';

/** Zone 1/2/3 relatif start & cessation (SBS). */
function zoneOf(startScr, stopScr) {
  if (stopScr.breaches.length) return 3;
  if (startScr.breaches.length) return 2;
  return 1;
}

function fixDWindStage(windMs) {
  if (!isNum(windMs)) return null;
  let stage = null;
  for (const a of FIX_D_WIND_ACTIONS) {
    if (windMs >= a.limit) stage = { action: a.action, level: 'ACTION', limit: a.limit };
    else if (windMs >= a.trigger) stage = { action: a.action, level: 'TRIGGER', limit: a.trigger };
  }
  return stage;
}

/**
 * Keputusan TOM untuk satu titik waktu.
 * @param {object} a
 *   profileId   : FIX_D | SBS_S | SBS_L | SBS_L_R
 *   state       : salah satu STATES
 *   env         : { hs, tp, windMs, currentMs, visibilityM, windDirDeg, waveDirDeg, currentDirDeg }
 *   gates       : { compatibility, physical, process, equipment, window, direction, restartClearance, stabilized, departureSafe, emergency }
 *   options     : { tomMode: 'TOM-0'|'TOM-1'|'TOM-2', fixSensitivity, phase }
 */
function decideTom({ profileId, state = 'APPROACHING', env = {}, gates = {}, options = {} }) {
  const tomMode = options.tomMode || 'TOM-1';
  const g = Object.fromEntries(['compatibility', 'physical', 'process', 'equipment', 'window', 'direction', 'restartClearance', 'stabilized', 'departureSafe'].map((k) => [k, gateVal(gates[k])]));
  const emergency = !!gates.emergency;
  const res = (decision, extra = {}) => ({ profileId, state, tomMode, decision, ...extra, gates: g });

  // TOM-0: control scenario — satu set batas umum untuk semua aktivitas (hanya pembanding)
  if (tomMode === 'TOM-0') {
    const common = Object.entries(TOM0_COMMON).map(([p, t]) => ({ profile_id: 'TOM0', activity_id: '*', limit_type: 'COMMON', parameter_id: p, threshold: t, limit_method: 'RESEARCH_PROXY', confidence_grade: 'D' }));
    const scr = screen(common, env, 'START');
    if (scr.unknowns.length) return res('UNKNOWN_HOLD', { reasons: scr.unknowns, checks: scr.checks });
    const moving = state === 'TRANSFERRING';
    return res(scr.breaches.length ? (moving ? 'STOP_CARGO' : 'WAIT') : (moving ? 'CONTINUE' : 'GO'), { breaches: scr.breaches, checks: scr.checks, note: 'TOM-0 control scenario (common thresholds)' });
  }

  const startSet = state === 'APPROACHING' ? 'BERTHING_START' : 'CONNECTION_START';
  const startScr = screen(getLimitSet(profileId, startSet, options), env, 'START');
  const stopScr = screen(getLimitSet(profileId, 'CARGO_CESSATION', options), env, 'STOP');
  const depScr = screen(getLimitSet(profileId, 'DEPARTURE', options), env, 'STOP');
  const zone = zoneOf(startScr, stopScr);
  const windStage = profileId === 'FIX_D' ? fixDWindStage(env.windMs) : null;
  const common = { zone, windStage, checks: { start: startScr.checks, stop: stopScr.checks, departure: depScr.checks } };

  if (emergency) {
    return res(state === 'APPROACHING' ? 'WAIT' : 'EMERGENCY_STOP', { ...common, nextAction: 'ESD / approved contingency pathway', reasons: [{ reason: 'Emergency condition' }] });
  }

  switch (state) {
    case 'APPROACHING': {
      if (failed(g.compatibility)) return res('HOLD_NOT_COMPATIBLE', { ...common, reasons: [{ reason: 'Kapal–terminal tidak compatible' }] });
      if (unknownG(g.compatibility)) return res('UNKNOWN_HOLD', { ...common, reasons: [{ reason: 'Status compatibility kapal–terminal belum ada' }] });
      if (startScr.unknowns.length) return res('UNKNOWN_HOLD', { ...common, reasons: startScr.unknowns });
      if (startScr.breaches.length || stopScr.breaches.length) {
        return res('WAIT', { ...common, breaches: [...startScr.breaches, ...stopScr.breaches], nextAction: 'Tunggu window berthing (start limit) — cessation limit bukan izin memulai' });
      }
      if (failed(g.direction)) return res('WAIT', { ...common, reasons: [{ reason: 'Directional constraint arrival gagal' }] });
      if (unknownG(g.direction)) return res('UNKNOWN_HOLD', { ...common, reasons: [{ reason: 'Arah lingkungan tidak tersedia untuk profil directional' }] });
      if (failed(g.physical)) return res('WAIT', { ...common, reasons: [{ reason: 'Physical check (mooring/fender) gagal' }] });
      if (failed(g.window)) return res('WAIT', { ...common, reasons: [{ reason: 'Forecast tidak menunjukkan window berthing + transfer + shutdown yang cukup' }] });
      if (unknownG(g.physical) || unknownG(g.window)) return res('UNKNOWN_HOLD', { ...common, reasons: [{ reason: 'Gate physical/window belum terverifikasi' }] });
      if (windStage && windStage.action === 'SUSPEND_BERTHING') return res('ALERT_GO', { ...common, nextAction: 'Early trigger 23 kn: evaluasi forecast sebelum berthing' });
      return res('GO', { ...common, nextAction: 'Mulai approach & berthing' });
    }
    case 'ALL_FAST': {
      if (failed(g.physical)) return res('CONTINGENCY', { ...common, reasons: [{ reason: 'Alongside monitoring (M01): physical limit terlampaui' }], nextAction: 'Contingency / unmoor bila safe departure memungkinkan' });
      if (depScr.breaches.length) return res('CONTINGENCY', { ...common, breaches: depScr.breaches, nextAction: 'Batas unmooring terlampaui saat alongside — contingency' });
      if (startScr.unknowns.length) return res('UNKNOWN_HOLD', { ...common, reasons: startScr.unknowns });
      if (startScr.breaches.length || stopScr.breaches.length) return res('WAIT_CONNECTION', { ...common, breaches: [...startScr.breaches, ...stopScr.breaches] });
      if (failed(g.equipment) || failed(g.window)) return res('WAIT_CONNECTION', { ...common, reasons: [{ reason: failed(g.equipment) ? 'Equipment di luar envelope' : 'Window transfer + shutdown tidak cukup' }] });
      return res('GO_CONNECT', { ...common, nextAction: 'Connect MLA/hose → cooldown → ramp-up' });
    }
    case 'CONNECTED':
    case 'TRANSFERRING': {
      // FIX-D: aksi angin bertahap
      if (windStage) {
        if (windStage.action === 'UNBERTH_DEPART' && windStage.level === 'ACTION') {
          return res(failed(g.departureSafe) ? 'CONTINGENCY' : 'DEPARTURE_REQUIRED', { ...common, nextAction: 'Wind > 35 kn: departure/contingency procedure (harus direncanakan lebih awal)' });
        }
        if (windStage.action === 'DISCONNECT_MLA' && windStage.level === 'ACTION' || windStage.action === 'UNBERTH_DEPART') {
          return res('CONTROLLED_DISCONNECT', { ...common, nextAction: 'Stop cargo → controlled MLA disconnection → evaluasi alongside safety' });
        }
        if ((windStage.action === 'STOP_CARGO' && windStage.level === 'ACTION') || windStage.action === 'DISCONNECT_MLA') {
          return res(failed(g.departureSafe) && depScr.breaches.length ? 'CONTINGENCY' : 'STOP_CARGO', { ...common, nextAction: 'PREPARE_SAFE_DISCONNECTION' });
        }
        if (windStage.action === 'STOP_CARGO' && windStage.level === 'TRIGGER') {
          return res('PREPARE_TO_STOP', { ...common, nextAction: 'Wind 28–30 kn: siapkan ramp-down' });
        }
      }
      if (failed(g.physical)) return res('STOP_CARGO', { ...common, contingency: true, reasons: [{ reason: 'Physical limit (mooring/fender/manifold) terlampaui — STOP walau batas lingkungan terpenuhi' }], nextAction: 'Contingency pathway' });
      if (stopScr.breaches.length) {
        if (failed(g.departureSafe)) return res('CONTINGENCY', { ...common, breaches: stopScr.breaches, nextAction: 'Stop cargo; departure tidak aman → tetap alongside dengan contingency (bukan instant departure)' });
        return res('STOP_CARGO', { ...common, breaches: stopScr.breaches, nextAction: 'REQUEST_CARGO_STOP → PREPARE_SAFE_DISCONNECTION (controlled shutdown, bukan langsung departure)' });
      }
      if (stopScr.unknowns.length) return res('PREPARE_TO_STOP', { ...common, reasons: stopScr.unknowns, nextAction: 'Data/batas cessation tidak tersedia — konservatif' });
      if (failed(g.window)) return res('PLANNED_EARLY_STOP', { ...common, reasons: [{ reason: 'Forecast: sisa window tidak cukup untuk shutdown + disconnect + departure' }] });
      if (failed(g.process) || failed(g.equipment)) return res('STOP_CARGO', { ...common, reasons: [{ reason: 'Process/equipment gate gagal' }] });
      if (zone === 2 || g.physical === 'ALERT') return res('CONTINUE_WITH_VIGILANCE', { ...common, breaches: startScr.breaches, nextAction: 'Zone 2: lanjut dengan monitoring ketat' });
      return res('CONTINUE', { ...common });
    }
    case 'CARGO_STOPPED': {
      if (windStage && (windStage.action === 'DISCONNECT_MLA' && windStage.level === 'ACTION' || windStage.action === 'UNBERTH_DEPART')) return res('CONTROLLED_DISCONNECT', { ...common });
      if (stopScr.breaches.length) return res('PREPARE_DISCONNECT', { ...common, breaches: stopScr.breaches, nextAction: 'Cessation masih terlampaui — drain/purge & disconnect bila aman' });
      const restartScr = screen(getLimitSet(profileId, 'CONNECTION_START', options), env, 'START');
      const blockers = [];
      if (!restartScr.ok) blockers.push('Lingkungan belum kembali memenuhi cargo-start criteria');
      if (g.restartClearance !== 'PASS') blockers.push('Restart clearance (ESD reset, safety checklist, otorisasi) belum ada');
      if (g.stabilized !== 'PASS' && g.stabilized !== 'NOT_EVALUATED') blockers.push('Stabilization period belum terpenuhi');
      if (failed(g.physical) || unknownG(g.physical)) blockers.push('Physical limits belum memenuhi');
      if (failed(g.window)) blockers.push('Window continuation + shutdown tidak cukup');
      if (blockers.length) return res('WAIT_RESTART', { ...common, reasons: blockers.map((reason) => ({ reason })) });
      return res('RESTART', { ...common, nextAction: 'Restart cargo transfer (ramp-up)' });
    }
    case 'DISCONNECTED': {
      if (depScr.unknowns.length && !depScr.breaches.length) return res('UNKNOWN_HOLD', { ...common, reasons: depScr.unknowns });
      if (depScr.breaches.length || failed(g.departureSafe)) return res('CONTINGENCY', { ...common, breaches: depScr.breaches, nextAction: 'Unmooring/departure tidak aman — tetap alongside bila aman, contingency' });
      return res('DEPART', { ...common, nextAction: 'Unmooring & departure' });
    }
    default:
      return res('UNKNOWN_HOLD', { reasons: [{ reason: `State tidak dikenal: ${state}` }] });
  }
}

/**
 * Rev.03.1 §10.2 — waktu terakhir menghentikan cargo agar shutdown + disconnect + departure selesai sebelum
 * forecast limit tercapai. Semua dalam jam relatif.
 */
function latestStopTime({ forecastLimitAtH, rampDownH = 0.5, drainPurgeH = 2, disconnectH = 0.5, departureH = 1, marginH = 1 }) {
  const required = rampDownH + drainPurgeH + disconnectH + departureH + marginH;
  return { latestStopAtH: forecastLimitAtH - required, requiredH: required };
}

module.exports = { STATES, screen, decideTom, directionGate, angularDiff, latestStopTime, fixDWindStage, zoneOf };
