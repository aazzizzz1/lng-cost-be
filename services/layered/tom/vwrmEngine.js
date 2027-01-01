'use strict';
/**
 * VWRM — Voyage Weather Routing Model (SEAGOING). ATURAN MAIN BERBEDA DARI TOM:
 *
 *  | Aspek            | VWRM (file ini)                                   | TOM (tomDecision.js)                                   |
 *  |------------------|---------------------------------------------------|--------------------------------------------------------|
 *  | Ruang            | Sepanjang rute laut terbuka (waypoint A*)         | PBS, approach channel, berth / SBS interface           |
 *  | Data cuaca       | Hs & angin OFFSHORE di posisi kapal (slot 3 jam)  | Hs LOKAL (transformasi), Tp, current, visibility       |
 *  | Batas            | Per kelas ukuran kapal (seakeeping/kecepatan)     | Per profil interface (FIX-D/SBS-S/SBS-L/SBS-L-R) & fase |
 *  | Keputusan        | NORMAL → RESTRICTED → REROUTE → SHELTER → ABORT   | GO/WAIT/CONTINUE/STOP/RESTART/DISCONNECT/DEPART        |
 *  | Konsekuensi      | Tambahan jam layar / jarak / tunda keberangkatan  | Tunggu sandar, stop cargo, disconnect, contingency     |
 *
 * Batas per kelas (kecil < 30k, menengah 30–100k, besar > 100k m³) berasal dari layer2Defaults.js / tabel
 * Layer2VesselOperabilityLimit — sama dengan sail() di layer2.js. Komparator ">" sama dengan seaStateAction().
 */

// Satu sumber batas: layer2Defaults.js (di-seed ke Layer2VesselOperabilityLimit). Field detour di bawah adalah
// tambahan VWRM v2 (faktor jarak & reduksi Hs rute terlindung, RESEARCH_PROXY) yang belum ada di tabel.
const { VESSEL_OPERABILITY_LIMITS } = require('../layer2Defaults');
const DETOUR_EXTRA = {
  kecil: { detourDistanceFactor: 1.18, detourHsFactor: 0.65 },
  menengah: { detourDistanceFactor: 1.15, detourHsFactor: 0.7 },
  besar: { detourDistanceFactor: 1.12, detourHsFactor: 0.75 },
};
const VWRM_KEYS = ['label', 'restrictSpeedHsM', 'restrictSpeedWindKt', 'restrictSpeedFactor', 'shelterSeekHsM', 'shelterSeekWindKt', 'weatherDetourHsM', 'stormAbortHsM', 'shelterResumeHsM', 'shelterResumeWindKt', 'shelterStayHoursBase', 'shelterTransitHours'];
const pickVwrm = (row) => Object.fromEntries(VWRM_KEYS.filter((k) => row[k] != null).map((k) => [k, row[k]]));
const DEFAULT_VWRM_LIMITS = Object.fromEntries(VESSEL_OPERABILITY_LIMITS.map((r) => [r.sizeClass, { ...pickVwrm(r), ...DETOUR_EXTRA[r.sizeClass], source: r.standardRef }]));

const sizeClassOf = (cap) => (Number(cap) < 30000 ? 'kecil' : Number(cap) <= 100000 ? 'menengah' : 'besar');

/** Batas sinkron dari tabel konfigurasi (S.LAYER2_VESSEL_LIMITS) — dipakai sub-engine layered. */
function vwrmLimitsFromRows(rows) {
  const out = JSON.parse(JSON.stringify(DEFAULT_VWRM_LIMITS));
  for (const r of rows || []) if (out[r.sizeClass]) Object.assign(out[r.sizeClass], pickVwrm(r), { source: r.standardRef || 'Layer2VesselOperabilityLimit' });
  return out;
}

/** Muat batas dari DB bila tersedia (prisma.layer2VesselOperabilityLimit); fallback ke default. */
async function loadVwrmLimits(prisma, rowsFromConfig = null) {
  const out = JSON.parse(JSON.stringify(DEFAULT_VWRM_LIMITS));
  try {
    const rows = Array.isArray(rowsFromConfig) && rowsFromConfig.length ? rowsFromConfig : await prisma?.layer2VesselOperabilityLimit?.findMany?.();
    for (const r of rows || []) {
      if (!out[r.sizeClass]) continue;
      for (const k of Object.keys(out[r.sizeClass])) if (Number.isFinite(r[k])) out[r.sizeClass][k] = r[k];
      out[r.sizeClass].source = r.standardRef || 'Layer2VesselOperabilityLimit';
    }
  } catch (_) { /* tabel belum ada → default */ }
  return out;
}

let _speedModel = null;
function defaultSpeedModel() {
  if (_speedModel) return _speedModel;
  try { _speedModel = require('../../weatherService').calcSpeedLoss; }
  catch (_) {
    // fallback sederhana (Kwon-like) bila weatherService tidak dapat dimuat (mis. unit test tanpa DB)
    _speedModel = (v, hs, windKt) => { const V = v.speedKnot || 14; const loss = Math.min(0.6, 0.02 * hs * hs + 0.0004 * windKt * windKt); return V * (1 - loss); };
  }
  return _speedModel;
}

const toRad = (d) => (d * Math.PI) / 180;
function nmBetween(a, b) {
  const R = 3440.065;
  const dLat = toRad(b[0] - a[0]), dLon = toRad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Polyline helper: posisi pada jarak s (NM) dari awal. */
function makePath(waypoints, totalNm) {
  const pts = waypoints.length >= 2 ? waypoints : waypoints.concat(waypoints);
  const seg = [0];
  for (let i = 1; i < pts.length; i++) seg.push(seg[i - 1] + nmBetween(pts[i - 1], pts[i]));
  const geoNm = seg[seg.length - 1] || 1;
  const scale = totalNm && geoNm > 0 ? totalNm / geoNm : 1; // jarak engine (A*) bisa sedikit berbeda dari jumlah segmen
  return {
    lengthNm: totalNm || geoNm,
    at(sNm) {
      const s = Math.max(0, Math.min(geoNm, sNm / scale));
      let i = 1; while (i < seg.length - 1 && seg[i] < s) i++;
      const f = seg[i] - seg[i - 1] > 0 ? (s - seg[i - 1]) / (seg[i] - seg[i - 1]) : 0;
      return [pts[i - 1][0] + f * (pts[i][0] - pts[i - 1][0]), pts[i - 1][1] + f * (pts[i][1] - pts[i - 1][1])];
    },
  };
}

/**
 * Simulasikan satu leg pelayaran dengan aturan VWRM.
 * @param {object} p { vessel, leg: { from, to, nm, waypoints }, startH, weather(tH, lat, lon) → { wave, windKt }, limits, laden, options: { allowReroute, allowShelter, lookaheadH, stepH } }
 */
function simulateLeg(p) {
  if (p.policy && p.policy.mode === 'REV06') return simulateLegRev06(p);
  const { vessel, leg, startH, weather } = p;
  const lim = (p.limits || DEFAULT_VWRM_LIMITS)[sizeClassOf(vessel.capacityM3)];
  const o = { allowReroute: true, allowShelter: true, lookaheadH: 12, stepH: 0.5, maxDelayDepartureH: 7 * 24, ...(p.options || {}) };
  const speedOf = p.speedModel || defaultSpeedModel();
  const V0 = Number(vessel.speedKnot) || 14;
  const path = makePath(leg.waypoints && leg.waypoints.length ? leg.waypoints : [leg.fromPos, leg.toPos], leg.nm);
  let distNm = path.lengthNm;
  let t = startH, s = 0;
  const track = [];
  const events = [];
  const stats = { normalH: 0, restrictedH: 0, shelterH: 0, delayDepartureH: 0, rerouteNm: 0, maxHs: 0, maxWindKt: 0, reroutes: 0, shelters: 0 };
  let rerouted = false, lastMode = null;
  const wxAt = (tH, sNm) => { const [lat, lon] = path.at(sNm); const w = weather(tH, lat, lon) || {}; return { lat, lon, hs: Number(w.wave) || 0, windKt: Number(w.windKt) || 0 }; };
  const mark = (mode, w, note) => { if (mode !== lastMode) { events.push({ tH: +t.toFixed(2), mode, sNm: +s.toFixed(1), hs: +w.hs.toFixed(2), windKt: +w.windKt.toFixed(1), lat: +w.lat.toFixed(4), lon: +w.lon.toFixed(4), note }); lastMode = mode; } };
  const lookaheadMax = (tH, sNm, speed) => {
    let m = 0;
    for (let h = 0; h <= o.lookaheadH; h += 3) { const w = wxAt(tH + h, Math.min(distNm, sNm + speed * h)); m = Math.max(m, w.hs); }
    return m;
  };

  // Keberangkatan: tunda bila badai (stormAbort) di awal leg (ABORT/DELAY_DEPARTURE)
  while (true) {
    const w = wxAt(t, 0);
    const ahead = lookaheadMax(t, 0, V0);
    if (Math.max(w.hs, ahead) <= lim.stormAbortHsM || stats.delayDepartureH >= o.maxDelayDepartureH) break;
    mark('DELAY_DEPARTURE', w, `Hs ${Math.max(w.hs, ahead).toFixed(1)} m ≥ storm abort ${lim.stormAbortHsM} m di awal leg`);
    stats.delayDepartureH += o.stepH; t += o.stepH;
  }

  let guard = 0;
  while (s < distNm - 1e-6 && guard++ < 200000) {
    let w = wxAt(t, s);
    stats.maxHs = Math.max(stats.maxHs, w.hs); stats.maxWindKt = Math.max(stats.maxWindKt, w.windKt);
    const ahead = lookaheadMax(t, s, V0 * 0.8);
    // 1) REROUTE: forecast di depan ≥ batas detour → ambil rute alternatif terlindung (+jarak, Hs berkurang)
    if (o.allowReroute && !rerouted && ahead > lim.weatherDetourHsM && (distNm - s) > 20) {
      const extra = (distNm - s) * (lim.detourDistanceFactor - 1);
      distNm += extra; stats.rerouteNm += extra; stats.reroutes++; rerouted = true;
      mark('REROUTE', w, `Forecast Hs ${ahead.toFixed(1)} m ≥ detour ${lim.weatherDetourHsM} m → rute terlindung +${extra.toFixed(0)} NM`);
    }
    const effHs = rerouted ? w.hs * lim.detourHsFactor : w.hs;
    // 2) SHELTER: Hs/angin efektif ≥ batas shelter (atau storm) → menyimpang ke area terlindung & tunggu resume
    if (o.allowShelter && (effHs > lim.shelterSeekHsM || w.windKt > lim.shelterSeekWindKt)) {
      stats.shelters++;
      mark('SHELTER', w, `Hs ${effHs.toFixed(1)} m / ${w.windKt.toFixed(0)} kt ≥ shelter ${lim.shelterSeekHsM} m / ${lim.shelterSeekWindKt} kt`);
      let held = lim.shelterTransitHours; t += lim.shelterTransitHours;
      let stable = 0;
      while (held < 21 * 24) {
        const ww = wxAt(t, s);
        const e = rerouted ? ww.hs * lim.detourHsFactor : ww.hs;
        stable = (e <= lim.shelterResumeHsM && ww.windKt <= lim.shelterResumeWindKt) ? stable + o.stepH : 0;
        if (held >= lim.shelterStayHoursBase && stable >= 3) break;
        t += o.stepH; held += o.stepH;
      }
      t += lim.shelterTransitHours; held += lim.shelterTransitHours;
      stats.shelterH += held;
      track.push({ tH: +t.toFixed(2), lat: +w.lat.toFixed(4), lon: +w.lon.toFixed(4), mode: 'SHELTER', speedKt: 0, hs: +w.hs.toFixed(2) });
      w = wxAt(t, s);
      mark('RESUME', w, `Kembali ke rute setelah ${held.toFixed(1)} jam`);
    }
    // 3) RESTRICTED / NORMAL — kecepatan = min(Holtrop-Mennen speed loss, faktor restricted)
    const restricted = effHs > lim.restrictSpeedHsM || w.windKt > lim.restrictSpeedWindKt;
    let v = speedOf(vessel, effHs, w.windKt);
    if (!Number.isFinite(v) || v <= 0) v = V0 * 0.5;
    if (restricted) v = Math.min(v, V0 * lim.restrictSpeedFactor);
    mark(restricted ? 'RESTRICTED' : 'NORMAL', w);
    const ds = Math.min(distNm - s, v * o.stepH);
    const dt = ds / v;
    s += ds; t += dt;
    if (restricted) stats.restrictedH += dt; else stats.normalH += dt;
    if (track.length === 0 || t - track[track.length - 1].tH >= 3 || s >= distNm) track.push({ tH: +t.toFixed(2), lat: +w.lat.toFixed(4), lon: +w.lon.toFixed(4), mode: restricted ? 'RESTRICTED' : rerouted ? 'REROUTE' : 'NORMAL', speedKt: +v.toFixed(2), hs: +w.hs.toFixed(2), windKt: +w.windKt.toFixed(1) });
  }
  const nominalH = path.lengthNm / V0;
  return {
    from: leg.from, to: leg.to, nm: +path.lengthNm.toFixed(1), sailedNm: +distNm.toFixed(1), startH, endH: +t.toFixed(2), endRawH: t,
    durationH: +(t - startH).toFixed(2), nominalH: +nominalH.toFixed(2), weatherExtraH: +Math.max(0, t - startH - nominalH).toFixed(2),
    stats: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, +Number(v).toFixed(2)])), events, track, sizeClass: sizeClassOf(vessel.capacityM3),
  };
}

/**
 * VWRM Rev.06 (koreksi v6) — keputusan per zona Z0–Z4 + UNKNOWN (vwrmPolicy.js) dan tabel keputusan Rev.06 §9:
 *   belum berangkat : DEPART | REROUTE | WAIT_DEPARTURE
 *   berlayar        : CONTINUE | RESTRICTED | REROUTE | SEEK_SHELTER → SHELTER_WAIT → RESUME | CONTINGENCY
 * Kapal tidak pernah diberi kecepatan 0 di laut terbuka (IMO A.893(21) §3.2.9: port of refuge / safe anchorage).
 * Shelter: transit & lama tinggal minimum memakai parameter kelas ukuran (layer2Defaults); resume saat Hs & angin di bawah
 * batas WARNING selama ≥ 3 jam (weather window). Reroute: rute terlindung (faktor jarak & Hs kelas ukuran, RESEARCH_PROXY).
 */
function simulateLegRev06(p) {
  const P = require('./vwrmPolicy');
  const { vessel, leg, startH, weather } = p;
  const pol = { scenario: 'S2', basis: 'LPP', windAvoid: 'AVOID', allowReroute: true, allowShelter: true, restrictSpeedFactor: 0.85, contingencySpeedFactor: 0.6, exceedAction: 'AUTO', maneuverSpeedFactor: 0.5, ...p.policy };
  // Respons pilihan pengguna bila Hs/angin ≥ batas hindari (Z3):
  //   AUTO     — Rev.06 §9: reroute → shelter → contingency
  //   REROUTE  — utamakan rute terlindung (diterima walau lebih lama); bila tidak ada → shelter
  //   SHELTER  — tanpa reroute; di laut berlindung/hold, di pelabuhan tunda berangkat
  //   WAIT     — tunda berangkat sampai window aman; bila tetap kena di laut → shelter
  //   MANEUVER — tanpa reroute/shelter: kurangi kecepatan & atur haluan ke ombak (heave-to), tetap bergerak (≠ 0 kn)
  // atau exceedActions = kumpulan respons yang dicentang pengguna; urutan pemilihan: lihat exceedResponses.js
  const rsp = require('./exceedResponses').responsesFor(pol);
  // preRouted (Opsi C): geometri leg sudah hasil A* penghindar-cuaca → jangan reroute/inflasi jarak lagi;
  // kapal cukup berlayar di atasnya & menangani cuaca sisa (restricted/shelter/maneuver/contingency).
  const preRouted = !!p.preRouted;
  pol.allowReroute = pol.allowReroute && rsp.reroute && !preRouted;
  pol.allowShelter = pol.allowShelter && rsp.shelter;
  const prof = P.profileFor(vessel, { basis: pol.basis });
  const hm = require('./vesselHsMax').vesselHsMax(vessel);
  // Aturan Rev.06 -> batas per kapal (VesselWeatherLimit, bila ada & vesselLimits AUTO) -> sumber Hs (ROL/HSMAX/MIN)
  const lim = P.applyHsLimitSource(require('./vesselWeatherLimits').vwrmLimitsForVessel(P.limitsFor(prof, pol), vessel, pol), hm, pol.hsLimitSource);
  const cls = (p.limits || DEFAULT_VWRM_LIMITS)[sizeClassOf(vessel.capacityM3)];
  const o = { lookaheadH: 12, stepH: 0.5, maxDelayDepartureH: 7 * 24, ...(p.options || {}) };
  const speedOf = p.speedModel || defaultSpeedModel();
  const V0 = Number(vessel.speedKnot) || 14;
  const path = makePath(leg.waypoints && leg.waypoints.length ? leg.waypoints : [leg.fromPos, leg.toPos], leg.nm);
  let distNm = path.lengthNm;
  let t = startH, s = 0;
  const track = [], events = [];
  const zoneH = { Z0: 0, Z1: 0, Z2: 0, Z3: 0, Z4: 0, UNKNOWN: 0 };
  const stats = { normalH: 0, restrictedH: 0, shelterH: 0, delayDepartureH: 0, rerouteNm: 0, maxHs: 0, maxWindKt: 0, reroutes: 0, shelters: 0, contingencyH: 0, unknownH: 0, maneuverH: 0, maneuvers: 0 };
  let rerouted = false, lastKey = null;
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const wxAt = (tH, sNm) => {
    const [lat, lon] = path.at(sNm); const w = weather(tH, lat, lon);
    const ok = w && isNum(Number(w.wave)) && isNum(Number(w.windKt)) && w.source !== 'none';
    return { lat, lon, hs: ok ? Number(w.wave) : NaN, windKt: ok ? Number(w.windKt) : NaN, src: w?.source };
  };
  const eff = (w) => ({ ...w, hs: rerouted && isNum(w.hs) ? w.hs * cls.detourHsFactor : w.hs });
  const mark = (decision, zone, w, note) => {
    const key = `${decision}|${zone}`;
    if (key !== lastKey) { events.push({ tH: +t.toFixed(2), mode: decision, zone, sNm: +s.toFixed(1), hs: isNum(w.hs) ? +w.hs.toFixed(2) : null, windKt: isNum(w.windKt) ? +w.windKt.toFixed(1) : null, lat: +w.lat.toFixed(4), lon: +w.lon.toFixed(4), note }); lastKey = key; }
  };
  // Teks pemicu: parameter mana yang melewati batas (Hs dan/atau angin)
  const trig = (w, level) => {
    const hsL = level === 'avoid' ? lim.hsAvoid : lim.hsWarn, wL = level === 'avoid' ? lim.windAvoidKt : lim.windWarnKt;
    const parts = [];
    if (isNum(w.hs) && w.hs >= hsL) parts.push(`Hs ${w.hs.toFixed(2)} m ≥ ${hsL} m`);
    if (wL != null && isNum(w.windKt) && w.windKt >= wL) parts.push(`angin ${w.windKt.toFixed(1)} kn ≥ ${wL} kn`);
    return parts.length ? parts.join(' & ') : `Hs ${isNum(w.hs) ? w.hs.toFixed(2) : '-'} m / angin ${isNum(w.windKt) ? w.windKt.toFixed(1) : '-'} kn`;
  };
  const zoneAt = (w, frac = 0) => P.zoneOf({ hs: w.hs, windKt: w.windKt, lim, speedLossFrac: frac });
  // Zona terburuk di depan (forecast lookahead) pada rute langsung / terlindung
  const aheadWorst = (tH, sNm, speed, horizonH, shelteredRoute) => {
    let worst = 'Z0', maxHs = 0, maxWindKt = 0;
    const rank = { Z0: 0, Z1: 1, UNKNOWN: 1, Z2: 2, Z3: 3 };
    for (let h = 0; h <= horizonH; h += 3) {
      const w = wxAt(tH + h, Math.min(distNm, sNm + speed * h));
      const e = shelteredRoute && isNum(w.hs) ? { ...w, hs: w.hs * cls.detourHsFactor } : w;
      const z = zoneAt(e);
      if (isNum(e.hs)) maxHs = Math.max(maxHs, e.hs);
      if (isNum(e.windKt)) maxWindKt = Math.max(maxWindKt, e.windKt);
      if (rank[z] > rank[worst]) worst = z;
    }
    return { zone: worst, maxHs, maxWindKt };
  };
  /** Batas yang terlampaui di rute, mis. "angin 28 kn (batas 27 kn)"; bisa ombak, angin, atau keduanya. */
  const overLimit = (x) => [x.maxHs >= lim.hsAvoid && `ombak ${x.maxHs.toFixed(2)} m (batas ${lim.hsAvoid} m)`, lim.windAvoidKt != null && x.maxWindKt >= lim.windAvoidKt && `angin ${x.maxWindKt.toFixed(0)} kn (batas ${lim.windAvoidKt} kn)`].filter(Boolean).join(' dan ') || `ombak ${x.maxHs.toFixed(2)} m, angin ${x.maxWindKt.toFixed(0)} kn`;

  // ── Belum berangkat: DEPART | REROUTE | WAIT_DEPARTURE ──
  // Tanpa REROUTE & WAIT: kapal berangkat sesuai jadwal dan menerapkan respons pilihan saat bertemu batas di laut.
  if (!preRouted && lim && (rsp.reroute || rsp.wait)) {
    const transitH = Math.min(48, distNm / V0);
    while (true) {
      const direct = aheadWorst(t, 0, V0, transitH, false);
      const w0 = wxAt(t, 0);
      if (direct.zone !== 'Z3') { mark('DEPART', zoneAt(w0), w0, `Rute langsung layak (terburuk ${direct.zone})`); break; }
      const alt = pol.allowReroute ? aheadWorst(t, 0, V0, transitH, true) : { zone: 'Z3' };
      if (alt.zone !== 'Z3') {
        const extra = distNm * (cls.detourDistanceFactor - 1);
        distNm += extra; stats.rerouteNm += extra; stats.reroutes++; rerouted = true;
        mark('REROUTE', alt.zone, w0, `Rute langsung Z3 (${overLimit(direct)}) → rute terlindung +${extra.toFixed(0)} NM`);
        break;
      }
      if (!rsp.wait) { mark('DEPART', zoneAt(w0), w0, 'Rute langsung & terlindung Z3; tunda berangkat tidak dipilih — berangkat sesuai jadwal'); break; }
      if (stats.delayDepartureH >= o.maxDelayDepartureH) { mark('DEPART', 'Z4', w0, 'Batas tunggu berangkat tercapai — berangkat dengan contingency'); break; }
      mark('WAIT_DEPARTURE', 'Z3', w0, `Semua rute melewati batas: ${overLimit(direct)}`);
      stats.delayDepartureH += 3; t += 3;
    }
  }

  // ── Berlayar ──
  let guard = 0;
  while (s < distNm - 1e-6 && guard++ < 200000) {
    let w = eff(wxAt(t, s));
    if (isNum(w.hs)) { stats.maxHs = Math.max(stats.maxHs, w.hs); stats.maxWindKt = Math.max(stats.maxWindKt, w.windKt); }
    if (lim && (distNm - s) > 20) {
      const ahead = aheadWorst(t, s, V0 * 0.8, o.lookaheadH, rerouted);
      if (ahead.zone === 'Z3' && !rerouted && pol.allowReroute) {
        const alt = aheadWorst(t, s, V0 * 0.8, o.lookaheadH, true);
        if (alt.zone !== 'Z3') {
          const extra = (distNm - s) * (cls.detourDistanceFactor - 1);
          distNm += extra; stats.rerouteNm += extra; stats.reroutes++; rerouted = true; w = eff(wxAt(t, s));
          mark('REROUTE', alt.zone, w, `Forecast Z3 di depan (Hs ${ahead.maxHs.toFixed(1)} m) → rute terlindung +${extra.toFixed(0)} NM`);
        }
      }
    }
    let zone = zoneAt(w);
    let maneuvering = false;
    const startManeuver = () => {
      // Manuver: haluan ke ombak, kecepatan diturunkan (tidak pernah 0 di laut terbuka — IMO A.893(21) §3.2.9)
      maneuvering = true;
      if (lastKey !== 'MANEUVER|Z3') stats.maneuvers++;
      mark('MANEUVER', 'Z3', w, `Hindari: ${trig(w, 'avoid')} — kurangi kecepatan ke ${Math.round(pol.maneuverSpeedFactor * 100)}% & atur haluan ke ombak`);
    };
    if (zone === 'Z3') {
      if (pol.allowShelter) {
        stats.shelters++;
        mark('SEEK_SHELTER', 'Z3', w, `Hindari: ${trig(w, 'avoid')} — menuju shelter (${cls.shelterTransitHours} j)`);
        let held = cls.shelterTransitHours; t += cls.shelterTransitHours;
        let stable = 0;
        while (held < 21 * 24) {
          const ww = eff(wxAt(t, s));
          stable = isNum(ww.hs) && ww.hs < lim.hsWarn && ww.windKt < lim.windWarnKt ? stable + o.stepH : 0;
          if (held >= cls.shelterStayHoursBase && stable >= 3) break;
          t += o.stepH; held += o.stepH;
        }
        t += cls.shelterTransitHours; held += cls.shelterTransitHours;
        stats.shelterH += held; zoneH.Z3 += held;
        track.push({ tH: +t.toFixed(2), lat: +w.lat.toFixed(4), lon: +w.lon.toFixed(4), sNm: +s.toFixed(1), mode: 'SHELTER', zone: 'Z3', speedKt: 0, hs: isNum(w.hs) ? +w.hs.toFixed(2) : null, windKt: isNum(w.windKt) ? +w.windKt.toFixed(1) : null, src: w.src, heldH: +held.toFixed(1) });
        w = eff(wxAt(t, s));
        mark('RESUME', zoneAt(w), w, `Weather window < warning ${lim.hsWarn} m selama ≥ 3 j (tinggal ${held.toFixed(1)} j)`);
        zone = zoneAt(w);
        if (zone === 'Z3') { if (rsp.maneuver) startManeuver(); else zone = 'Z4'; }
      } else if (rsp.maneuver) startManeuver();
      else zone = 'Z4';
    }
    let v = speedOf(vessel, isNum(w.hs) ? w.hs : 0, isNum(w.windKt) ? w.windKt : 0);
    if (!Number.isFinite(v) || v <= 0) v = V0 * 0.5;
    const frac = 1 - v / V0;
    if (!maneuvering && zone !== 'Z4' && zone !== 'UNKNOWN') zone = zone === 'Z2' ? 'Z2' : P.zoneOf({ hs: w.hs, windKt: w.windKt, lim, speedLossFrac: frac });
    if (maneuvering) v = Math.min(v, V0 * pol.maneuverSpeedFactor);
    if (zone === 'Z2') v = Math.min(v, V0 * pol.restrictSpeedFactor);
    if (zone === 'Z4') v = Math.min(v, V0 * pol.contingencySpeedFactor); // tidak pernah 0 di laut terbuka
    const decision = maneuvering ? 'MANEUVER' : ({ Z0: 'CONTINUE', Z1: 'CONTINUE', Z2: 'RESTRICTED', Z4: 'CONTINGENCY', UNKNOWN: 'CONTINUE_UNKNOWN' }[zone] || 'CONTINUE');
    if (!maneuvering) mark(decision, zone, w, zone === 'Z4' ? 'Tidak ada alternatif yang terbukti layak — disrupsi dicatat' : zone === 'UNKNOWN' ? 'Data cuaca tidak tersedia' : zone === 'Z2' ? `Waspada: ${trig(w, 'warn')} — kecepatan dibatasi ${Math.round(pol.restrictSpeedFactor * 100)}%` : undefined);
    const ds = Math.min(distNm - s, v * o.stepH);
    const dt = ds / v;
    // Rekam satu titik per slot 3 jam UTC (kondisi saat sampel diambil) → rincian per tanggal di log & playback
    const lastTr = track[track.length - 1];
    if (!lastTr || Math.floor(t / 3) > Math.floor(lastTr.tH / 3)) track.push({ tH: +t.toFixed(2), lat: +w.lat.toFixed(4), lon: +w.lon.toFixed(4), sNm: +s.toFixed(1), mode: maneuvering ? 'MANEUVER' : zone === 'Z2' ? 'RESTRICTED' : rerouted ? 'REROUTE' : 'NORMAL', zone, speedKt: +v.toFixed(2), hs: isNum(w.hs) ? +w.hs.toFixed(2) : null, windKt: isNum(w.windKt) ? +w.windKt.toFixed(1) : null, src: w.src });
    s += ds; t += dt;
    zoneH[zone] += dt;
    if (maneuvering) stats.maneuverH += dt; else if (zone === 'Z2') stats.restrictedH += dt; else stats.normalH += dt;
    if (zone === 'Z4') stats.contingencyH += dt;
    if (zone === 'UNKNOWN') stats.unknownH += dt;
  }
  zoneH.Z3 += stats.delayDepartureH;
  const nominalH = path.lengthNm / V0;
  return {
    from: leg.from, to: leg.to, nm: +path.lengthNm.toFixed(1), sailedNm: +distNm.toFixed(1), startH, endH: +t.toFixed(2), endRawH: t,
    durationH: +(t - startH).toFixed(2), nominalH: +nominalH.toFixed(2), weatherExtraH: +Math.max(0, t - startH - nominalH).toFixed(2),
    stats: Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, +Number(v).toFixed(2)])), zoneH: Object.fromEntries(Object.entries(zoneH).map(([k, v]) => [k, +v.toFixed(2)])),
    events, track, sizeClass: sizeClassOf(vessel.capacityM3), policy: { mode: 'REV06', ...pol, profile: prof, limits: lim, hsMax: hm },
  };
}

module.exports = { DEFAULT_VWRM_LIMITS, loadVwrmLimits, vwrmLimitsFromRows, simulateLeg, simulateLegRev06, sizeClassOf, nmBetween, makePath };
