/**
 * Batas gelombang & angin PER KAPAL (tabel VesselWeatherLimit, sumber HS_MAX_LNGC_ENERGIS_VWRM_dan_TOM.xlsx).
 *
 * Aturan workbook (sheet TOM_per_kapal baris 2):
 *   TRANSIT (VWRM)                 = MIN(Hs model kapal, Hs VWRM avoid)   ·   angin = MIN(angin model, angin VWRM avoid)
 *   Approach PBS / mulai sandar    = MIN(transit, batas TOM profil)        (kapal masih bermanuver)
 *   Sudah tertambat (connect, stop cargo, lepas) = batas TOM saja          (batas seakeeping kapal tidak berlaku)
 *   MULAI: semua parameter ≤ batas (AND) · BERHENTI: salah satu > batas (OR)
 *
 * Mode `vesselLimits`:
 *   'AUTO'  (bawaan) — kapal yang punya baris VesselWeatherLimit memakai batas per kapal; kapal lain memakai aturan
 *                       (VWRM Rev.06 profil P1–P6 + TOM Rev.03.1).
 *   'RULES'          — selalu aturan (pembanding / sensitivitas).
 */
const P = require('./vwrmPolicy');

const KN = 0.514444; // m/s per knot
const MODES = ['AUTO', 'RULES'];
// Set batas TOM yang dibatasi batas transit kapal (kapal belum tertambat).
const CAPPED_SETS = ['PILOT', 'BERTHING_START'];
const SOURCE_LABEL = 'HS_MAX_LNGC_ENERGIS_VWRM_dan_TOM.xlsx';

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const r2 = (x) => Math.round(x * 100) / 100;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const normMode = (m) => (m === 'RULES' ? 'RULES' : 'AUTO');
// Baris Vessel lama (alias) -> nama di tabel batas
const ALIASES = { shinjumaru: 'shinjumaruno2', norgas: 'norgasinnovation' };

/** Profil Rev.06 yang Hs avoid-nya sama dengan nilai workbook (kolom R Hs_Max). */
function profileFromAvoid(hsAvoid) {
  if (!isNum(hsAvoid)) return null;
  return Object.values(P.PROFILES).reduce((best, p) => (!best || Math.abs(p.hsAvoid - hsAvoid) < Math.abs(best.hsAvoid - hsAvoid) ? p : best), null);
}

/** Muat baris VesselWeatherLimit dan tempelkan ke tiap kapal sebagai `weatherLimit`. Aman bila tabel belum ada. */
async function attachVesselWeatherLimits(prisma, vessels) {
  const list = (vessels || []).filter(Boolean);
  if (!list.length || !prisma?.vesselWeatherLimit) return 0;
  let rows = [];
  try { rows = await prisma.vesselWeatherLimit.findMany(); } catch { return 0; }
  const byId = new Map(rows.filter((r) => r.vesselId != null).map((r) => [r.vesselId, r]));
  const byName = new Map(rows.map((r) => [norm(r.vesselName), r]));
  let n = 0;
  for (const v of list) {
    const k = norm(v.name);
    const row = byId.get(v.id) || byName.get(k) || byName.get(ALIASES[k]);
    if (row) { v.weatherLimit = row; n++; }
  }
  return n;
}

/**
 * Batas VWRM untuk satu kapal. `rulesLim` = hasil P.limitsFor(profil aturan, policy) (null bila skenario tanpa batas).
 * Per kapal: profil = profil yang cocok dengan Hs avoid workbook; avoid = batas transit kapal (+ selisih skenario
 * terhadap S2); warn = MIN(warn profil, avoid).
 */
function vwrmLimitsForVessel(rulesLim, vessel, pol = {}) {
  if (!rulesLim) return rulesLim;
  const wl = vessel?.weatherLimit;
  const rules = { hsWarn: rulesLim.hsWarn, hsAvoid: rulesLim.hsAvoid, windWarnKt: rulesLim.windWarnKt, windAvoidKt: rulesLim.windAvoidKt };
  if (normMode(pol.vesselLimits) === 'RULES' || !wl || !isNum(wl.transitHsM)) {
    return { ...rulesLim, limitSource: 'RULES', rules, vesselLimitAvailable: !!wl };
  }
  const prof = P.PROFILES[wl.vwrmProfile] || profileFromAvoid(wl.vwrmHsAvoidM) || P.PROFILES.P6;
  const base = P.limitsFor(prof, pol);
  if (!base) return null;
  const dHs = base.hsAvoid - prof.hsAvoid; // pergeseran skenario (S1/S3/S4) terhadap S2
  const hsAvoid = r2(Math.max(0.5, wl.transitHsM + dHs));
  const windAvoidKt = pol.windAvoid === 'REVIEW_ONLY' ? null : (isNum(wl.transitWindKt) ? r2(wl.transitWindKt) : base.windAvoidKt);
  return {
    ...rulesLim,
    hsWarn: r2(Math.min(base.hsWarn, hsAvoid)),
    hsAvoid,
    windWarnKt: r2(Math.min(base.windWarnKt, windAvoidKt ?? base.windWarnKt)),
    windAvoidKt,
    limitSource: 'VESSEL',
    vesselProfile: prof.id,
    rules,
    vessel: {
      hsModelM: wl.hsModelM, windModelKt: wl.windModelKt, vwrmHsAvoidM: wl.vwrmHsAvoidM, vwrmWindAvoidKt: wl.vwrmWindAvoidKt,
      transitHsM: wl.transitHsM, transitWindKt: wl.transitWindKt, limitingFactor: wl.limitingFactor, note: wl.note, sourceRow: wl.sourceRow,
    },
  };
}

/** Batas TOM tambahan per kapal (approach PBS + mulai sandar): Hs ≤ transit, angin ≤ transit. */
function tomCapsForVessel(vessel, mode) {
  const wl = vessel?.weatherLimit;
  if (normMode(mode) === 'RULES' || !wl || !isNum(wl.transitHsM)) return null;
  return {
    hsM: wl.transitHsM,
    windMs: isNum(wl.transitWindKt) ? +(wl.transitWindKt * KN).toFixed(3) : null,
    windKt: wl.transitWindKt ?? null,
    sets: CAPPED_SETS,
    source: wl.source || SOURCE_LABEL,
    sourceRow: wl.sourceRow ?? null,
  };
}

/** Terapkan cap per kapal ke satu record batas TOM (dipanggil dari tomLimits.getLimitSet). */
function capRecord(r, caps, effectiveThreshold) {
  const cap = r.parameter_id === 'hs' ? caps.hsM : r.parameter_id === 'wind' ? caps.windMs : null;
  if (!isNum(cap)) return r;
  const eff = effectiveThreshold(r);
  if (eff.value != null && eff.value <= cap) return r;
  return { ...r, threshold: cap, limit_method: 'VESSEL_CAP', research_fallback: null, tom_threshold: eff.value, tom_basis: eff.basis, vessel_cap_source: caps.source };
}

/**
 * Batas efektif per fase untuk satu kapal & profil TOM (untuk UI + audit), beserta sumber tiap nilai.
 * getLimitSet/effectiveThreshold disuntik untuk menghindari require melingkar.
 */
function tomPhaseLimits(profileId, vessel, mode, { getLimitSet, effectiveThreshold }, fixSensitivity) {
  const caps = tomCapsForVessel(vessel, mode);
  const sets = [['PILOT', 'Approach PBS'], ['BERTHING_START', 'Mulai sandar'], ['CONNECTION_START', 'Mulai connect / restart'], ['CARGO_CESSATION', 'Stop cargo'], ['DEPARTURE', 'Lepas tambat & berangkat']];
  const out = [];
  for (const [set, label] of sets) {
    const list = getLimitSet(profileId, set, { fixSensitivity, vesselCaps: caps }) || [];
    const pick = (p) => {
      const r = list.find((x) => x.parameter_id === p);
      if (!r) return null;
      const e = effectiveThreshold(r);
      return { value: e.value, basis: e.basis, capped: r.limit_method === 'VESSEL_CAP', tomValue: r.tom_threshold ?? e.value };
    };
    if (!list.length) continue;
    out.push({ set, label, moored: !CAPPED_SETS.includes(set), hsM: pick('hs'), tpS: pick('tp'), windMs: pick('wind'), currentMs: pick('current') });
  }
  return { profileId, caps, phases: out };
}

/**
 * Cek silang: batas efektif engine vs nilai yang dihitung workbook (kolom X–AL Hs_Max). Selisih > toleransi dilaporkan.
 */
function crossCheck(profileId, vessel, mode, deps) {
  const wl = vessel?.weatherLimit;
  if (!wl) return [];
  const t = tomPhaseLimits(profileId, vessel, mode, deps);
  const ph = Object.fromEntries(t.phases.map((p) => [p.set, p]));
  const kt = (ms) => (isNum(ms) ? ms / KN : null);
  const rows = [];
  const add = (item, engine, book, unit, tol = 0.05) => {
    if (!isNum(engine) || !isNum(book)) return;
    rows.push({ item, engine: +engine.toFixed(2), workbook: +book.toFixed(2), unit, ok: Math.abs(engine - book) <= tol * Math.max(1, Math.abs(book)) });
  };
  if (profileId === 'FIX_D') {
    add('Approach PBS – Hs', ph.PILOT?.hsM?.value, wl.fixdApproachHsM, 'm');
    add('Approach PBS – angin', kt(ph.PILOT?.windMs?.value), wl.fixdApproachWindKt, 'kn');
    add('Mulai sandar – Hs lokal', ph.BERTHING_START?.hsM?.value, wl.fixdBerthHsM, 'm');
    add('Mulai sandar – angin', kt(ph.BERTHING_START?.windMs?.value), wl.fixdBerthWindKt, 'kn');
    add('Mulai sandar – Tp', ph.BERTHING_START?.tpS?.value, wl.fixdTpS, 's');
    add('Stop cargo – angin', kt(ph.CARGO_CESSATION?.windMs?.value), wl.fixdStopWindKt, 'kn');
    add('Lepas & berangkat – angin', kt(ph.DEPARTURE?.windMs?.value), wl.fixdDepartWindKt, 'kn');
  } else if (String(profileId).startsWith('SBS') && String(wl.sbsProfile || '').replace(/-/g, '_') === profileId) {
    add('SBS mulai – Hs', ph.BERTHING_START?.hsM?.value, wl.sbsStartHsM, 'm');
    add('SBS mulai – angin', kt(ph.BERTHING_START?.windMs?.value), wl.sbsStartWindKt, 'kn');
    add('SBS mulai – Tp', ph.BERTHING_START?.tpS?.value, wl.sbsStartTpS, 's');
    add('SBS stop – Hs', ph.CARGO_CESSATION?.hsM?.value, wl.sbsStopHsM, 'm');
    add('SBS stop – angin', kt(ph.CARGO_CESSATION?.windMs?.value), wl.sbsStopWindKt, 'kn');
    add('SBS stop – Tp', ph.CARGO_CESSATION?.tpS?.value, wl.sbsStopTpS, 's');
  }
  return rows;
}

/** Ringkasan satu kapal untuk UI (VWRM transit vs TOM per fase). */
function describe(vessel) {
  const wl = vessel?.weatherLimit;
  if (!wl) return null;
  return {
    vesselName: wl.vesselName, lngcClass: wl.lngcClass, jettyProfile: wl.jettyProfile, sbsProfile: wl.sbsProfile, sbsProfileStatus: wl.sbsProfileStatus,
    model: { hsHeadM: wl.hsHeadM, hsBeamM: wl.hsBeamM, hsModelM: wl.hsModelM, windModelKt: wl.windModelKt, rollPeriodS: wl.rollPeriodS, gmAssumedM: wl.gmAssumedM, beaufort: wl.beaufort, imoIndicatorM: wl.imoIndicatorM },
    vwrm: { profile: wl.vwrmProfile, hsAvoidM: wl.vwrmHsAvoidM, windAvoidKt: wl.vwrmWindAvoidKt, transitHsM: wl.transitHsM, transitWindKt: wl.transitWindKt },
    fixD: { approachHsM: wl.fixdApproachHsM, approachWindKt: wl.fixdApproachWindKt, berthHsM: wl.fixdBerthHsM, berthWindKt: wl.fixdBerthWindKt, tpS: wl.fixdTpS, currentMs: wl.fixdCurrentMs, stopWindKt: wl.fixdStopWindKt, departWindKt: wl.fixdDepartWindKt },
    sbs: { startHsM: wl.sbsStartHsM, startWindKt: wl.sbsStartWindKt, startTpS: wl.sbsStartTpS, stopHsM: wl.sbsStopHsM, stopWindKt: wl.sbsStopWindKt, stopTpS: wl.sbsStopTpS, currentMs: wl.sbsCurrentMs },
    limitingFactor: wl.limitingFactor, note: wl.note, source: wl.source, sourceRow: wl.sourceRow,
  };
}

const RULE_TEXT = [
  'TRANSIT (VWRM) = MIN(Hs model kapal, Hs VWRM avoid); angin = MIN(angin model, angin VWRM avoid).',
  'Approach PBS & mulai sandar = MIN(transit, batas TOM profil) — kapal masih bermanuver.',
  'Sudah tertambat (connect, stop cargo, lepas tambat) = batas TOM saja.',
  'MULAI: semua parameter ≤ batas (AND); BERHENTI: salah satu > batas (OR).',
  'Kapal tanpa baris per kapal → aturan VWRM Rev.06 (profil Lpp) + TOM Rev.03.1.',
];

module.exports = {
  KN, MODES, CAPPED_SETS, SOURCE_LABEL, RULE_TEXT, normMode, profileFromAvoid, attachVesselWeatherLimits,
  vwrmLimitsForVessel, tomCapsForVessel, capRecord, tomPhaseLimits, crossCheck, describe,
};
