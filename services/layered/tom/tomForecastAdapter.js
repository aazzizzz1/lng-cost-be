'use strict';
/**
 * Adapter TOM Rev.03.1 untuk sub-engine layered (layer2.js → tomFor).
 *
 * Menggantikan model lama TOM-N/M/T (satu envelope Hs/angin per kelas kapal + mode transfer) dengan:
 *  - profil interface (FIX-D / SBS-S / SBS-L / SBS-L-R) dari kelas LNGC × RC × compatibility,
 *  - batas per fase & per lokasi ukur (START = AND, STOP = OR, missing ≠ PASS),
 *  - state machine port call (tomPortCallSimulator) dijalankan dari banyak titik mulai pada deret forecast 3 jam.
 *
 * Bentuk keluaran dipertahankan (opN/opM/opT/opAll, waitDaysPerCall, portCall.*, _extraHoursSamples) agar layer2Outputs,
 * layer2Telemetry, layer3 dan SupplychainLayersPanel tetap bekerja; arti tiap operabilitas sekarang:
 *   opN  = fraksi frame yang lolos BERTHING_START (Hs lokal, Tp, angin, arus, visibility — AND)
 *   opM  = fraksi frame tanpa pelanggaran batas unmooring/departure (alongside M01; + respons fisik bila TOM-2)
 *   opT  = fraksi frame yang lolos CONNECTION_START dan tidak mencapai CARGO_CESSATION
 *   opAll= ketiganya sekaligus
 */
const { resolveProfile, physicalResponse } = require('./tomProfile');
const { simulatePortCall, localizeEnv } = require('./tomPortCallSimulator');
const { screen } = require('./tomDecision');
const { getLimitSet, effectiveThreshold, PROFILES } = require('./tomLimits');
const VWL = require('./vesselWeatherLimits');

/** Info batas per kapal untuk output TOM (null bila kapal tanpa baris VesselWeatherLimit). */
function vesselLimitInfo(profileId, vessel, tomOptions = {}) {
  const mode = VWL.normMode(tomOptions.vesselLimits);
  const has = !!vessel?.weatherLimit;
  if (!profileId) return { mode, source: has && mode === 'AUTO' ? 'VESSEL' : 'RULES', available: has };
  const deps = { getLimitSet, effectiveThreshold };
  const t = VWL.tomPhaseLimits(profileId, vessel, mode, deps, tomOptions.fixSensitivity);
  return {
    mode, available: has, source: t.caps ? 'VESSEL' : 'RULES', caps: t.caps, phases: t.phases,
    crossCheck: has ? VWL.crossCheck(profileId, vessel, 'AUTO', deps) : [], summary: VWL.describe(vessel),
  };
}
const { getCappedVesselPumpRate } = require('../../portOperationService');

const FRAME_H = 3;
const KT = 0.514444;
const quantile = (arr, q) => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(q * (a.length - 1)))] : 0; };

/** Ringkasan batas profil untuk tabel UI (nilai efektif; null → UNKNOWN). */
function limitSummary(profileId, fixSensitivity, vesselCaps = null) {
  const pick = (set, p, opts) => {
    const r = (getLimitSet(profileId, set, opts) || []).find((x) => x.parameter_id === p);
    if (!r) return null;
    const e = effectiveThreshold(r);
    return { value: e.value, basis: e.basis, capped: r.limit_method === 'VESSEL_CAP', tomValue: r.tom_threshold ?? null };
  };
  const o = { fixSensitivity };
  const c = { vesselCaps };
  return {
    start: { hsM: pick('BERTHING_START', 'hs', c), tpS: pick('BERTHING_START', 'tp', c), windMs: pick('BERTHING_START', 'wind', c), currentMs: pick('BERTHING_START', 'current', c) },
    cessation: { hsM: pick('CARGO_CESSATION', 'hs', o), tpS: pick('CARGO_CESSATION', 'tp', o), windMs: pick('CARGO_CESSATION', 'wind', o), currentMs: pick('CARGO_CESSATION', 'current', o) },
    departure: { hsM: pick('DEPARTURE', 'hs'), windMs: pick('DEPARTURE', 'wind') },
  };
}

/**
 * @param {object} a
 *  stop, vessel, site {level, currentKt, tideM}, fc (tensor forecast), zi (indeks zona/sel terdekat), ukcOk,
 *  rc ('RC-1'..'RC-4'), isHub, nominalStayHours, volumeM3, tomOptions, pair, maxSamples
 */
function tomForRev031(a) {
  const { stop, vessel, site = {}, fc, zi, ukcOk = true, rc, isHub = false, tomOptions = {}, pair } = a;
  const T = fc.T;
  const series = (k) => {
    const kk = ((k % T) + T) % T;
    return { hs: fc.wave[zi * T + kk], windKt: fc.wind[zi * T + kk] };
  };
  // Deret forecast dipakai periodik (klimatologi forecast) bila simulasi melewati ujung deret — sama seperti model lama.
  const weather = (tH) => series(Math.floor(tH / FRAME_H));
  const profile = resolveProfile(vessel, { rc: isHub ? 'RC-2' : (rc || 'RC-1'), pair, unknownPolicy: tomOptions.unknownPolicy });
  const profileId = profile.profileId;
  const siteCurrentMs = Number.isFinite(site.currentKt) ? site.currentKt * KT : undefined;
  const base = {
    stopId: stop.id, stop: stop.name, vessel: vessel.name, ukcOk,
    tomVersion: 'Rev.03.1', tomMode: tomOptions.tomMode || 'TOM-1',
    sizeClass: profile.sizeClass, lngcClass: profile.lngcClass,
    transferMode: profileId ? (PROFILES[profileId]?.interface === 'SBS' ? `SBS (${profileId.replace(/_/g, '-')})` : 'FIXED_JETTY (FIX-D)') : 'UNKNOWN',
    isSts: profile.interface === 'SBS',
    tomProfile: { profileId, name: PROFILES[profileId]?.name || null, status: profile.status, compatibility: profile.compatibility, interface: profile.interface, terminalType: profile.terminalType, rc: profile.rc, flags: profile.flags, basis: profile.basis },
    limits: profileId ? limitSummary(profileId, tomOptions.fixSensitivity, VWL.tomCapsForVessel(vessel, tomOptions.vesselLimits)) : null,
    // Batas per kapal (VesselWeatherLimit) vs aturan: sumber, cap approach/mulai sandar, dan cek silang ke workbook
    vesselLimit: vesselLimitInfo(profileId, vessel, tomOptions),
  };

  if (!profileId || profile.compatibility === 'UNKNOWN' || profile.compatibility === 'FAIL' || !ukcOk) {
    const reason = !ukcOk ? 'UKC model tidak terpenuhi untuk draft kapal' : `Profil TOM tidak dapat ditetapkan (${profile.status}); compatibility study diperlukan`;
    const maxWaitH = Math.max(72, T * FRAME_H);
    const out = { ...base, opN: 0, opM: 0, opT: 0, opAll: 0, blocked: true, blockedReason: reason, waitDaysPerCall: +(maxWaitH / 24).toFixed(3), zone: fc.zones?.[zi]?.region,
      portCall: { calmHours: a.nominalStayHours, meanHours: a.nominalStayHours + maxWaitH, meanExtraHours: maxWaitH, p90ExtraHours: maxWaitH, meanBerthWaitHours: maxWaitH, breakdownHours: { waitBerth: maxWaitH, waitConnect: 0, suspend: 0, disconnectAbort: 0, departureWait: 0, transfer: 0, contingency: 0 }, suspendEventsPerCall: 0, disconnectEventsPerCall: 0, abortEventsPerCall: 1, restartEventsPerCall: 0, blockedShare: 1, samples: 0 } };
    Object.defineProperty(out, '_extraHoursSamples', { value: [maxWaitH], enumerable: false });
    return out;
  }

  // ── operabilitas per frame (AND untuk START, OR untuk STOP) ──
  let n = 0, m = 0, t = 0, all = 0, cessationFrames = 0, assumed = 0;
  const vesselCaps = require('./vesselWeatherLimits').tomCapsForVessel(vessel, tomOptions.vesselLimits);
  const startSet = getLimitSet(profileId, 'BERTHING_START', { vesselCaps });
  const connSet = getLimitSet(profileId, 'CONNECTION_START');
  const stopSet = getLimitSet(profileId, 'CARGO_CESSATION', tomOptions);
  const depSet = getLimitSet(profileId, 'DEPARTURE');
  for (let k = 0; k < T; k++) {
    const raw = series(k);
    if (!Number.isFinite(raw.hs) || !Number.isFinite(raw.windKt)) {
      throw Object.assign(new Error(`Data cuaca untuk TOM ${stop.name} tidak lengkap pada indeks ${k}; operabilitas tidak dapat dihitung`), { statusCode: 422 });
    }
    const { env, assumed: as } = localizeEnv(raw, { siteLevel: site.level, interfaceType: profile.terminalType, siteCurrentMs, missingPolicy: tomOptions.missingPolicy || 'PROXY' });
    if (as.some((x) => x !== 'hs_local_transform')) assumed++;
    const okN = screen(startSet, env, 'START').ok;
    let okM = !screen(depSet, env, 'STOP').breaches.length;
    if (okM && tomOptions.tomMode === 'TOM-2') okM = physicalResponse(vessel, env, profileId, 'LADEN').status !== 'FAIL';
    const stopBreach = screen(stopSet, env, 'STOP').breaches.length > 0;
    if (stopBreach) cessationFrames++;
    const okT = screen(connSet, env, 'START').ok && !stopBreach;
    if (okN) n++; if (okM) m++; if (okT) t++; if (okN && okM && okT) all++;
  }

  // ── simulasi port call dari banyak titik mulai ──
  const maxSamples = a.maxSamples || 48;
  const stride = Math.max(1, Math.ceil(T / maxSamples));
  const qEff = getCappedVesselPumpRate(vessel);
  const volumeM3 = Number(a.volumeM3) > 0 ? Number(a.volumeM3) : (Number(vessel.capacityM3) || 5000) * 0.9;
  const runs = [];
  for (let k = 0; k < T; k += stride) {
    runs.push(simulatePortCall({
      vessel, profile, arrivalH: k * FRAME_H, volumeM3, qEffM3h: qEff, weather,
      site: { level: site.level, currentMs: siteCurrentMs },
      options: { ...tomOptions, maxWaitH: Math.max(72, T * FRAME_H) },
    }));
  }
  const mean = (f) => runs.reduce((s, r) => s + f(r), 0) / runs.length;
  const extra = runs.map((r) => r.weatherDelayH);
  const calm = runs[0].nominalPortStayH;
  const breakdown = {
    waitBerth: mean((r) => r.stats.waitBerthH),
    waitConnect: mean((r) => r.stats.waitConnectH),
    suspend: mean((r) => r.stats.stoppedH), // cargo stopped (dulu ESD-1 suspend)
    contingency: mean((r) => r.stats.contingencyH),
    disconnectAbort: mean((r) => r.stats.contingencyH + (r.aborted ? r.portStayH - r.nominalPortStayH : 0)),
    departureWait: mean((r) => r.stats.departureWaitH),
    transfer: volumeM3 / qEff,
  };
  const out = {
    ...base,
    opN: +(n / T).toFixed(3), opM: +(m / T).toFixed(3), opT: +(t / T).toFixed(3), opAll: +(all / T).toFixed(3),
    cessationFrameShare: +(cessationFrames / T).toFixed(3),
    assumedDataShare: +(assumed / T).toFixed(3),
    waitDaysPerCall: +(mean((r) => r.weatherDelayH) / 24).toFixed(3),
    zone: fc.zones?.[zi]?.region,
    portCall: {
      calmHours: +calm.toFixed(2), meanHours: +mean((r) => r.portStayH).toFixed(2), meanExtraHours: +mean((r) => r.weatherDelayH).toFixed(2),
      p90ExtraHours: +quantile(extra, 0.9).toFixed(2), meanBerthWaitHours: +(breakdown.waitBerth + breakdown.waitConnect + breakdown.departureWait).toFixed(2),
      breakdownHours: Object.fromEntries(Object.entries(breakdown).map(([k, v]) => [k, +v.toFixed(3)])),
      suspendEventsPerCall: +mean((r) => r.stats.stops).toFixed(3),
      plannedEarlyStopsPerCall: +mean((r) => r.stats.plannedEarlyStops).toFixed(3),
      restartEventsPerCall: +mean((r) => r.stats.restarts).toFixed(3),
      disconnectEventsPerCall: +mean((r) => r.stats.disconnectsUnderWeather).toFixed(3),
      abortEventsPerCall: +mean((r) => (r.aborted ? 1 : 0)).toFixed(3),
      blockedShare: +(runs.filter((r) => r.aborted).length / runs.length).toFixed(3),
      samples: runs.length,
      // Contoh urutan keputusan dari kunjungan dengan tunda terbesar (untuk UI)
      worstCallDecisions: (() => {
        const w = [...runs].sort((x, y) => y.weatherDelayH - x.weatherDelayH)[0];
        return w.events.filter((e) => !['CONTINUE', 'START_TRANSFER', 'A01-B02', 'NORMAL_DISCONNECT'].includes(e.decision)).slice(0, 12)
          .map((e) => ({ tH: +(e.tH - w.arrivalH).toFixed(1), state: e.state, decision: e.decision, why: e.breaches || e.reasons || null }));
      })(),
    },
  };
  Object.defineProperty(out, '_extraHoursSamples', { value: extra, enumerable: false });
  return out;
}

module.exports = { tomForRev031, limitSummary };
