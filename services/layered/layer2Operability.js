'use strict';
/**
 * Layer 2 operability kernel (pure functions, no I/O).
 *
 *  - VWRM  : batas operasi pelayaran per kelas ukuran kapal (restrict speed -> shelter/hold -> reroute).
 *  - TOM-N : Approach / Navigation  (berthing window, sandar-pandu, tunda, UKC).
 *  - TOM-M : Mooring / Station keeping (jetty mooring, STS mooring, MRM/SRM).
 *  - TOM-T : LNG transfer (MLA / hose / STS) dengan tahap ESD-1 (suspend) dan ESD-2 (disconnect & depart).
 *
 * Seluruh ambang berasal dari tabel PostgreSQL `Layer2VesselOperabilityLimit` dan `Layer2TransferEnvelope`
 * (default: layer2Defaults.js). Deret cuaca berinterval 3 jam; siklus dipakai ulang secara periodik bila
 * simulasi melewati ujung deret (klimatologi forecast), sehingga tidak ada penundaan "tak hingga".
 *
 * Referensi: OCIMF/SIGTTO STS Transfer Guide (2013); SIGTTO ESD Guidelines; PIANC WG 115/121; OCIMF MEG4;
 * EN 1474-2 (cryogenic hoses); ISO 15016:2015 (speed-power trials, weather correction).
 */
const { VESSEL_OPERABILITY_LIMITS, TRANSFER_ENVELOPES, sizeClassForCapacity } = require('./layer2Defaults');

const FRAME_H = 3;
const MAX_ABORTS = 3;
const MAX_DISCONNECTS = 6;
const MAX_SAMPLES = 240;

function limitsFor(vessel, table) {
  const rows = Array.isArray(table) && table.length ? table : VESSEL_OPERABILITY_LIMITS;
  const cls = sizeClassForCapacity(vessel?.capacityM3);
  return rows.find((r) => r.sizeClass === cls) || rows[rows.length - 1];
}

function envelopeFor(mode, table) {
  const rows = Array.isArray(table) && table.length ? table : TRANSFER_ENVELOPES;
  return rows.find((r) => r.mode === mode) || rows.find((r) => r.mode === 'JETTY_MLA') || rows[0];
}

// RC-1 (receiver LNGC / tank darat) memakai MLA jetty; RC-2 (FSU), RC-3/RC-4 (FSRU) dan titik hub memakai STS.
function transferModeFor({ receiver, isHub = false } = {}) {
  if (isHub || (receiver && receiver !== 'LNGC')) return 'STS_FSU_FSRU';
  return 'JETTY_MLA';
}

// Faktor ombak tambahan pada transfer: STS memperbesar gerak relatif dua kapal (envelope x kelas kapal).
function transferWaveFactor(limits, envelope) {
  return (envelope.stsAddedWaveFactor || 1) * (envelope.isSts ? (limits.stsWaveAmplification || 1) : 1);
}

function frameAt(series, hour) {
  const k = Math.floor(hour / FRAME_H) % series.T;
  return k < 0 ? k + series.T : k;
}

/**
 * Kondisi per frame untuk tiga modul TOM.
 * series = { T, hs: ArrayLike (Hs di dermaga, sudah ditransformasi shelter), wind: ArrayLike (kt) }.
 */
function makePredicates({ limits, envelope, series, currentKt = 0, ukcOk = true }) {
  const waveF = transferWaveFactor(limits, envelope);
  const idx = limits.mooringRestraintIdx || 1;
  const hsAt = (h) => series.hs[frameAt(series, h)];
  const windAt = (h) => series.wind[frameAt(series, h)];
  const okN = (h) => ukcOk && hsAt(h) <= limits.tomNHsM && windAt(h) <= limits.tomNWindKt && currentKt <= limits.tomNCurrentKt;
  const okM = (h) => hsAt(h) * waveF <= limits.tomMHsM && windAt(h) * idx <= limits.tomMWindKt && currentKt * idx <= limits.tomMCurrentKt;
  const okT = (h) => hsAt(h) * waveF <= Math.min(limits.tomTHsM, envelope.normalMaxHsM)
    && windAt(h) <= Math.min(limits.tomTWindKt, envelope.normalMaxWindKt)
    && currentKt <= Math.min(limits.tomTCurrentKt, envelope.normalMaxCurrentKt);
  // Tahap selama transfer: NORMAL (lanjut) -> SUSPEND (ESD-1, stop loading) -> DISCONNECT (ESD-2, lepas & berangkat).
  const stageAt = (h) => {
    const hsT = hsAt(h) * waveF, w = windAt(h);
    if (hsT > envelope.disconnectHsM || w > envelope.disconnectWindKt || currentKt > envelope.disconnectCurrentKt) return 'DISCONNECT';
    if (hsT > envelope.suspendHsM || w > envelope.suspendWindKt || currentKt > envelope.suspendCurrentKt) return 'SUSPEND';
    return 'NORMAL';
  };
  return { okN, okM, okT, stageAt, hsAt, windAt, waveF };
}

const windowOk = (h0, dur, pred) => {
  for (let x = h0; x < h0 + dur - 1e-9; x += 1) if (!pred(x)) return false;
  return pred(h0 + Math.max(0, dur - 1e-6));
};

/**
 * Satu port call (kapal tiba pada jam startHour sejak awal deret):
 * tunggu window berthing -> approach (pandu + tunda) -> mooring (Wait / Abort / Depart) -> connect -> transfer
 * (suspend / disconnect) -> disconnect normal -> unberth (pandu) dengan window cuaca.
 * Jam nominal tanpa cuaca = fixed + transfer; hasil memuat jam ekstra akibat cuaca.
 */
function simulatePortCall({ limits, envelope, series, currentKt = 0, ukcOk = true, startHour = 0, nominalStayHours }) {
  const p = makePredicates({ limits, envelope, series, currentKt, ukcOk });
  const maxWaitH = Math.max(72, series.T * FRAME_H);
  const approachDur = limits.approachPilotHours + limits.pilotTugQueueHours;
  const fixed = approachDur + limits.mooringLineHours + envelope.connectHours + envelope.normalDisconnectHours + limits.unberthPilotHours;
  const transferH = Math.max(0.25 * nominalStayHours, nominalStayHours - fixed);
  const calmTotalH = fixed + transferH;
  const b = { waitBerth: 0, approach: 0, mooringWait: 0, mooring: 0, connectWait: 0, connect: 0, transfer: 0, suspend: 0, disconnectAbort: 0, unberthWait: 0, unberth: 0, normalDisconnect: 0 };
  const ev = { suspend: 0, disconnect: 0, abort: 0, blocked: false };
  let t = startHour;

  const waitFor = (dur, pred, key) => {
    let waited = 0;
    while (!windowOk(t, dur, pred)) {
      t += 1; waited += 1; b[key] += 1;
      if (waited >= maxWaitH) { ev.blocked = true; break; }
    }
  };

  const berth = () => {
    for (;;) {
      waitFor(approachDur, p.okN, 'waitBerth');
      t += approachDur; b.approach += approachDur;
      let waited = 0, aborted = false;
      while (!windowOk(t, limits.mooringLineHours, p.okM)) {
        if (waited >= limits.mooringAbortWaitHours && ev.abort < MAX_ABORTS) { aborted = true; break; }
        t += 1; waited += 1; b.mooringWait += 1;
        if (waited >= maxWaitH) { ev.blocked = true; break; }
      }
      if (aborted) {
        ev.abort += 1; t += limits.unberthPilotHours; b.disconnectAbort += limits.unberthPilotHours;
        continue;
      }
      t += limits.mooringLineHours; b.mooring += limits.mooringLineHours;
      return;
    }
  };
  const connect = () => {
    waitFor(envelope.connectHours, p.okT, 'connectWait');
    t += envelope.connectHours; b.connect += envelope.connectHours;
  };

  berth();
  connect();
  let remaining = transferH, suspended = false, guard = 0;
  while (remaining > 1e-9 && guard++ < 20000 && !ev.blocked) {
    const st = p.stageAt(t);
    if (st === 'DISCONNECT') {
      ev.disconnect += 1; suspended = false;
      t += envelope.disconnectOverheadHours; b.disconnectAbort += envelope.disconnectOverheadHours;
      // Cuaca yang terus memutus transfer tidak boleh membuat simulasi berulang tanpa akhir.
      if (ev.disconnect > MAX_DISCONNECTS) { ev.blocked = true; break; }
      berth(); connect();
      continue;
    }
    if (st === 'SUSPEND' || (suspended && !p.okT(t))) {
      if (!suspended) { ev.suspend += 1; suspended = true; }
      t += 1; b.suspend += 1;
      continue;
    }
    if (suspended) {
      suspended = false;
      t += envelope.suspendOverheadHours; b.suspend += envelope.suspendOverheadHours;
      continue;
    }
    const step = Math.min(1, remaining);
    t += step; remaining -= step; b.transfer += step;
  }
  t += envelope.normalDisconnectHours; b.normalDisconnect += envelope.normalDisconnectHours;
  waitFor(limits.unberthPilotHours, p.okN, 'unberthWait');
  t += limits.unberthPilotHours; b.unberth += limits.unberthPilotHours;

  const totalHours = t - startHour;
  const berthWaitHours = b.waitBerth + b.mooringWait + b.connectWait + b.unberthWait;
  return {
    totalHours, calmTotalHours: calmTotalH, extraHours: Math.max(0, totalHours - Math.max(nominalStayHours, calmTotalH)),
    berthWaitHours, breakdown: b, events: ev,
  };
}

const quantileOf = (arr, q) => {
  const a = [...arr].sort((x, y) => x - y);
  return a.length ? a[Math.min(a.length - 1, Math.floor(q * (a.length - 1)))] : 0;
};

/**
 * Statistik port call atas seluruh titik mulai pada deret cuaca (sampel maks MAX_SAMPLES), plus operabilitas
 * per modul (fraksi frame yang memenuhi batas TOM-N / TOM-M / TOM-T).
 */
function portCallStats({ limits, envelope, series, currentKt = 0, ukcOk = true, nominalStayHours }) {
  const p = makePredicates({ limits, envelope, series, currentKt, ukcOk });
  let n = 0, m = 0, t = 0, all = 0, suspendFrames = 0, disconnectFrames = 0;
  for (let k = 0; k < series.T; k++) {
    const h = k * FRAME_H;
    const a = p.okN(h), bOk = p.okM(h), c = p.okT(h);
    if (a) n++; if (bOk) m++; if (c) t++; if (a && bOk && c) all++;
    const st = p.stageAt(h);
    if (st === 'SUSPEND') suspendFrames++; else if (st === 'DISCONNECT') disconnectFrames++;
  }
  const frac = (x) => x / series.T;
  const stride = Math.max(1, Math.ceil(series.T / MAX_SAMPLES));
  const runs = [];
  for (let k = 0; k < series.T; k += stride) {
    runs.push(simulatePortCall({ limits, envelope, series, currentKt, ukcOk, startHour: k * FRAME_H, nominalStayHours }));
  }
  const mean = (f) => runs.reduce((s, r) => s + f(r), 0) / runs.length;
  const keys = Object.keys(runs[0].breakdown);
  return {
    opN: frac(n), opM: frac(m), opT: frac(t), opAll: frac(all),
    suspendFrameFraction: frac(suspendFrames), disconnectFrameFraction: frac(disconnectFrames),
    samples: runs.length,
    meanExtraHours: mean((r) => r.extraHours),
    p90ExtraHours: quantileOf(runs.map((r) => r.extraHours), 0.9),
    meanBerthWaitHours: mean((r) => r.berthWaitHours),
    meanTotalHours: mean((r) => r.totalHours),
    calmTotalHours: runs[0].calmTotalHours,
    breakdown: Object.fromEntries(keys.map((k) => [k, +mean((r) => r.breakdown[k]).toFixed(3)])),
    meanSuspendEvents: mean((r) => r.events.suspend),
    meanDisconnectEvents: mean((r) => r.events.disconnect),
    meanAbortEvents: mean((r) => r.events.abort),
    blockedShare: runs.filter((r) => r.events.blocked).length / runs.length,
    extraHoursSamples: runs.map((r) => r.extraHours),
  };
}

/**
 * Keputusan di laut berdasarkan kelas kapal (VWRM): NORMAL -> RESTRICT (kurangi kecepatan) -> SHELTER (berlindung/hold)
 * dan HEAVE_TO bila Hs melebihi batas storm abort. Mengembalikan durasi hold = transit pergi + max(stay minimal,
 * tunggu sampai Hs/angin <= batas resume) + transit kembali ke rute.
 */
function seaStateAction(limits, wave, windKt) {
  if (wave > limits.shelterSeekHsM || windKt > limits.shelterSeekWindKt) return wave > limits.stormAbortHsM ? 'HEAVE_TO' : 'SHELTER';
  if (wave > limits.restrictSpeedHsM || windKt > limits.restrictSpeedWindKt) return 'RESTRICT';
  return 'NORMAL';
}

// waveAt(k)/windAt(k): deret forecast di titik kapal, k = indeks frame absolut (null bila di luar deret).
function shelterHold({ limits, waveAt, windAt, startFrame, frameCount }) {
  let waitFrames = 0;
  let k = startFrame;
  for (; k < frameCount; k++, waitFrames++) {
    const w = waveAt(k), v = windAt(k);
    if (Number.isFinite(w) && Number.isFinite(v) && w <= limits.shelterResumeHsM && v <= limits.shelterResumeWindKt) break;
  }
  const exhausted = k >= frameCount;
  const waitH = waitFrames * FRAME_H;
  const stayH = Math.max(limits.shelterStayHoursBase, waitH);
  return { hours: 2 * (limits.shelterTransitHours || 0) + stayH, waitHours: waitH, stayHours: stayH, transitHours: 2 * (limits.shelterTransitHours || 0), exhausted };
}

module.exports = {
  FRAME_H, limitsFor, envelopeFor, transferModeFor, transferWaveFactor, makePredicates, simulatePortCall, portCallStats,
  seaStateAction, shelterHold,
};
