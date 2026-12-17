'use strict';
/**
 * TOM Rev.03.1 §2 — Resolusi operational profile.
 * Profil ditentukan oleh MARINE TRANSFER INTERFACE aktual (RC + varian), kelas LNGC (C1..C6-XL), arsitektur jetty dan
 * hasil compatibility — BUKAN hanya kapasitas. SBS-L-R hanya dipilih bila pair.restricted_departure_envelope === true;
 * bila belum diketahui → status UNKNOWN_RESTRICTION (SBS-L-R boleh dipakai sebagai sensitivitas konservatif, ditandai).
 *
 * File ini juga memuat TOM-2 (physical response screening) proxy: utilisasi tali tambat dan gerak manifold, sehingga
 * batas efektif berbeda antar ukuran kapal (T1..T6, C1..C6). Semua hasil TOM-2 di sini adalah RESEARCH_PROXY grade D
 * sampai diganti mooring analysis terkalibrasi (OCIMF MEG4, PIANC WG212, SIGTTO LGHP4, West Java SBS spec).
 */

const LNGC_CLASSES = [
  { id: 'C1', max: 2000, fixed: 'T1' },
  { id: 'C2', max: 6000, fixed: 'T2' },
  { id: 'C3', max: 15000, fixed: 'T3' },
  { id: 'C4', max: 30000, fixed: 'T4' },
  { id: 'C5', max: 70000, fixed: 'T5' },
  { id: 'C6', max: 217000, fixed: 'T6' },
  { id: 'C6-XL', max: Infinity, fixed: null },
];

function lngcClass(capacityM3) {
  const cap = Number(capacityM3) || 0;
  return LNGC_CLASSES.find((c) => cap <= c.max);
}

/** Kelas ukuran durasi port call (portOperationService): kecil < 30k, menengah 30–100k, besar > 100k. */
function sizeClass(capacityM3) {
  const cap = Number(capacityM3) || 0;
  if (cap < 30000) return 'kecil';
  if (cap <= 100000) return 'menengah';
  return 'besar';
}

const { clauseRef } = require('./tomSources');
const { WLL_PCT } = require('./ocimfSts');

// Toscana conventional domain: kapasitas dari Ordinanza 185/2025 Art.5; LOA/beam/displacement dari Rev.25 §2.3 hlm.11
const TOSCANA_CONV_DOMAIN = { minCapM3: 65000, maxCapM3: 180000, maxLoaM: 310, maxBeamM: 54, maxDisplT: 140000 };
// Toscana SSLNG berth N°2: Rev.01 §2.3 hlm.11–12 (studi desain 5.000 & 7.500 m³, hlm.13)
const TOSCANA_SSLNG_DOMAIN = { minCapM3: 5000, maxCapM3: 9000, minLoaM: 95, maxLoaM: 120, maxFreeboardM: 4.5 };

/**
 * Pemeriksaan domain applicability kapal terhadap terminal acuan profil. ok: true | false | null (data tidak ada).
 * Hanya data yang diberikan (bukan estimasi) yang dapat membuat kapal "di luar domain"; estimasi ditampilkan sebagai info.
 */
function domainCheck(vessel = {}, profileId) {
  const cap = Number(vessel.capacityM3) || 0;
  const loa = Number(vessel.loa) || null;
  const beam = Number(vessel.breadth) || null;
  const item = (label, value, range, ok, extra = {}) => ({ label, value, range, ok, ...extra });
  const between = (v, lo, hi) => (v == null ? null : v >= lo && v <= hi);
  const below = (v, hi) => (v == null ? null : v <= hi);
  let items = [], ref = null, refs = [];
  if (profileId === 'SBS_S') {
    const D = TOSCANA_SSLNG_DOMAIN;
    ref = clauseRef('SSLNG_2_3');
    const fb = Number(vessel.freeboard ?? vessel.freeboardM) || null;
    items = [
      item('Kapasitas', cap, '5.000–9.000 m³', between(cap, D.minCapM3, D.maxCapM3), { unit: 'm³' }),
      item('LOA', loa, '95–120 m', between(loa, D.minLoaM, D.maxLoaM), { unit: 'm' }),
      item('Freeboard', fb, '≤ 4,5 m', below(fb, D.maxFreeboardM), { unit: 'm' }),
    ];
  } else if (profileId === 'SBS_L' || profileId === 'SBS_L_R') {
    const D = TOSCANA_CONV_DOMAIN;
    ref = clauseRef('CONV_2_3');
    refs = [clauseRef('LIVORNO_ART5')];
    const displ = Number(vessel.displacement ?? vessel.displacementT) || null;
    items = [
      item('Kapasitas', cap, '65.000–180.000 m³ (Ordinanza 185/2025 Art.5)', between(cap, D.minCapM3, D.maxCapM3), { unit: 'm³' }),
      item('LOA', loa, '≤ 310 m', below(loa, D.maxLoaM), { unit: 'm' }),
      item('Beam', beam, '≤ 54 m', below(beam, D.maxBeamM), { unit: 'm' }),
      item('Displacement datang', displ, '≤ 140.000 t', below(displ, D.maxDisplT), { unit: 't' }),
    ];
  } else {
    return { profileId, ref: clauseRef('DHAMRA_6_10'), items: [], inside: null, note: 'FIX-D: dokumen Dhamra tidak memberi batas dimensi yang dipakai di sini (benchmark/extrapolation).' };
  }
  const known = items.filter((i) => i.ok !== null);
  const inside = known.length ? known.every((i) => i.ok) : null;
  return { profileId, ref, refs, items, inside, missing: items.filter((i) => i.ok === null).map((i) => i.label) };
}

/** Normalisasi kode RC 'RC-1' | 'RC1' | 1 → 'RC1'. */
const normRc = (rc) => {
  const s = String(rc || 'RC1').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return ['RC1', 'RC2', 'RC3', 'RC4'].find((k) => s.includes(k)) || 'RC1';
};

/**
 * Konfigurasi aktual per RC (§2.2). variant opsional:
 *  RC2: 'SBS_FSU' (bawaan) | 'SEPARATE_BERTH'
 *  RC3: 'SBS_FSRU_AT_JETTY' (bawaan, nearshore T7) | 'DOUBLE_SIDED_JETTY'
 *  RC4: offshore FSRU direct SBS (T8)
 */
function transferInterface(rc, variant) {
  const k = normRc(rc);
  if (k === 'RC1') return { rc: k, interface: 'FIXED_JETTY', terminalType: 'FIXED', note: 'LNGC sandar langsung pada fixed jetty' };
  if (k === 'RC2') return variant === 'SEPARATE_BERTH'
    ? { rc: k, interface: 'FIXED_JETTY', terminalType: 'FIXED', note: 'LNGC sandar pada fixed berth terpisah dari FSU' }
    : { rc: k, interface: 'SBS', terminalType: 'T7', note: 'LNGC transfer langsung ke FSU secara SBS' };
  if (k === 'RC3') return variant === 'DOUBLE_SIDED_JETTY'
    ? { rc: k, interface: 'FIXED_JETTY', terminalType: 'FIXED', note: 'Double-sided fixed jetty' }
    : { rc: k, interface: 'SBS', terminalType: 'T7', note: 'LNGC transfer ke FSRU yang bertambat di jetty (nearshore SBS)' };
  return { rc: k, interface: 'SBS', terminalType: 'T8', note: 'Offshore FSRU dengan direct SBS' };
}

/**
 * Resolusi profil TOM.
 * @param {object} vessel { name, capacityM3, loa, breadth, ... }
 * @param {object} opts { rc, rcVariant, pair: { restricted_departure_envelope, compatibility_study_id }, unknownPolicy }
 * unknownPolicy: 'PROXY' (bawaan: profil konservatif dipakai, status ditandai) | 'HOLD' (tidak ada profil → port call HOLD)
 */
function resolveProfile(vessel = {}, opts = {}) {
  const cls = lngcClass(vessel.capacityM3);
  const itf = transferInterface(opts.rc, opts.rcVariant);
  const pair = opts.pair || {};
  const unknownPolicy = opts.unknownPolicy || 'PROXY';
  const out = {
    vessel: vessel.name, capacityM3: Number(vessel.capacityM3) || 0, lngcClass: cls.id, sizeClass: sizeClass(vessel.capacityM3),
    ...itf, profileId: null, compatibility: 'PASS', status: 'RESOLVED', flags: [], basis: null,
  };

  if (cls.id === 'C6-XL') {
    out.status = 'SPECIALIST_STUDY';
    out.compatibility = 'UNKNOWN';
    out.flags.push('Kapal > 217.000 m³ memerlukan specialist study untuk semua konfigurasi');
    out.proxyProfileId = itf.interface === 'FIXED_JETTY' ? 'FIX_D' : 'SBS_L_R';
  } else if (itf.interface === 'FIXED_JETTY') {
    out.profileId = 'FIX_D';
    out.basis = `${cls.fixed} / FIX-D*`;
    out.flags.push('FIX-D adalah benchmark Dhamra (research proxy/extrapolation) untuk T1–T6; C2–T2 dan C6–T6 memakai batas TOM-1 yang sama — perbedaan kapal muncul di TOM-2');
  } else {
    const offshore = itf.terminalType === 'T8';
    if (['C1', 'C2', 'C3'].includes(cls.id)) {
      out.profileId = 'SBS_S';
      out.basis = offshore && cls.id !== 'C1' ? 'SBS-S** (hanya bila dalam domain applicability)' : 'SBS-S*';
      if (offshore && cls.id !== 'C1') { out.flags.push('Offshore SBS: kapal & konfigurasi harus di dalam domain applicability terminal referensi'); }
      const dc = domainCheck(vessel, 'SBS_S');
      if (dc.inside === false) {
        const bad = dc.items.filter((i) => i.ok === false).map((i) => `${i.label} ${Number(i.value).toLocaleString('id-ID')} (acuan ${i.range})`).join(', ');
        out.flags.push(`Di luar domain Toscana SSLNG Rev.01 §2.3 hlm.11–12: ${bad} — batas SBS-S hanya extrapolation; deviasi harus lewat Compatibility Study (§3.6 hlm.23)`);
        out.status = 'OUTSIDE_REFERENCE_DOMAIN'; out.compatibility = 'UNKNOWN'; out.proxyProfileId = 'SBS_S';
      }
    } else if (['C4', 'C5'].includes(cls.id)) {
      out.status = 'PAIR_SPECIFIC';
      out.compatibility = 'UNKNOWN';
      out.proxyProfileId = 'SBS_S';
      out.flags.push('C4/C5 pada SBS = pair-specific; SBS-S dipakai sebagai sensitivitas konservatif (bukan batas aktual)');
    } else { // C6
      const dom = TOSCANA_CONV_DOMAIN;
      const cap = out.capacityM3;
      const outside = cap < dom.minCapM3 || cap > dom.maxCapM3 || (vessel.loa && vessel.loa > dom.maxLoaM) || (vessel.breadth && vessel.breadth > dom.maxBeamM);
      if (outside) out.flags.push('Di luar domain Toscana conventional (65.000–180.000 m³ Ordinanza 185/2025 Art.5; LOA ≤ 310 m, beam ≤ 54 m Rev.25 §2.3 hlm.11): SBS-L hanya extrapolation');
      if (pair.restricted_departure_envelope === true) { out.profileId = 'SBS_L_R'; out.basis = 'Compatibility study: restricted departure envelope'; }
      else if (pair.restricted_departure_envelope === false) { out.profileId = 'SBS_L'; out.basis = 'Compatibility study: tidak restricted'; }
      else {
        out.status = 'UNKNOWN_RESTRICTION';
        out.compatibility = 'UNKNOWN';
        out.proxyProfileId = 'SBS_L_R';
        out.flags.push('Restriction manifold ballast belum diketahui: SBS-L-R dipakai sebagai sensitivitas konservatif, BUKAN restriction aktual kapal');
      }
      if (outside && out.compatibility === 'PASS') { out.compatibility = 'UNKNOWN'; out.status = 'OUTSIDE_REFERENCE_DOMAIN'; out.proxyProfileId = out.profileId; }
    }
  }

  if (!out.profileId || out.compatibility !== 'PASS') {
    if (unknownPolicy === 'PROXY' && out.proxyProfileId) {
      out.profileId = out.proxyProfileId;
      out.compatibility = 'ASSUMED';
    } else if (unknownPolicy === 'HOLD') {
      out.compatibility = 'UNKNOWN';
    }
  }
  if (pair.compatibility_study_id) out.compatibilityStudyId = pair.compatibility_study_id;
  out.domainCheck = domainCheck(vessel, out.profileId);
  return out;
}

// ─── Dimensi kapal (interpolasi log-linear dari armada LNGC tipikal; dipakai bila data kapal kosong) ───
const ANCHORS = {
  loa: [[2000, 75], [7500, 117], [30000, 180], [75000, 240], [140000, 285], [175000, 295], [266000, 345]],
  beam: [[2000, 13], [7500, 19], [30000, 29], [75000, 40], [140000, 46], [175000, 46], [266000, 53.8]],
  draft: [[2000, 4.5], [7500, 6.5], [30000, 8.5], [75000, 10.5], [175000, 11.5], [266000, 12]],
  mblKn: [[2000, 300], [7500, 450], [30000, 650], [75000, 900], [175000, 1100], [266000, 1250]],
};
function interp(table, x) {
  const v = Math.max(table[0][0], Math.min(table[table.length - 1][0], Number(x) || table[0][0]));
  for (let i = 1; i < table.length; i++) {
    const [x0, y0] = table[i - 1], [x1, y1] = table[i];
    if (v <= x1) { const t = (Math.log(v) - Math.log(x0)) / (Math.log(x1) - Math.log(x0)); return y0 + t * (y1 - y0); }
  }
  return table[table.length - 1][1];
}

function vesselDims(vessel = {}) {
  const cap = Number(vessel.capacityM3) || 5000;
  const loa = Number(vessel.loa) || (Number(vessel.lpp) ? Number(vessel.lpp) * 1.05 : interp(ANCHORS.loa, cap));
  const beam = Number(vessel.breadth) || interp(ANCHORS.beam, cap);
  const draft = Number(vessel.draft) || interp(ANCHORS.draft, cap);
  const depth = Number(vessel.depth) || draft * 1.9;
  const mblKn = Number(vessel.operatingParam?.mblKn ?? vessel.mblKn) || interp(ANCHORS.mblKn, cap);
  return { loa, beam, draft, depth, mblKn, estimated: !(vessel.loa || vessel.lpp) };
}

/**
 * TOM-2 physical response proxy. loading: 'LADEN' | 'BALLAST'.
 * U_M = T_line / WLL (WLL = 55% MBL baja / 50% MBL sintetis — OCIMF 2022 §2.1, faktor dinamik 1.3), U_E = gerak relatif manifold / envelope MLA-hose.
 */
function physicalResponse(vessel, env = {}, profileId, loading = 'LADEN') {
  const d = vesselDims(vessel);
  const T = loading === 'BALLAST' ? d.draft * 0.7 : d.draft;
  const freeboard = Math.max(2, d.depth - T);
  const aLat = d.loa * freeboard * 1.25; // + tank dome / akomodasi
  const wind = Number(env.windMs) || 0, cur = Number(env.currentMs) || 0, hs = Number(env.hs) || 0;
  const Fw = 0.5 * 1.225 * 1.0 * aLat * wind * wind;
  const Fc = 0.5 * 1025 * 1.0 * d.loa * T * cur * cur;
  const Fd = 0.125 * 1025 * 9.81 * hs * hs * d.loa * 0.25;
  const sc = sizeClass(vessel.capacityM3);
  const nEff = sc === 'kecil' ? 4 : sc === 'menengah' ? 6 : 8;
  const lineKn = (1.3 * (Fw + Fc + Fd)) / nEff / 1000;
  // WLL sesuai OCIMF STS Mooring Load Guide §2.1 hlm.9 (MEG4): 55% MBL tali baja, 50% MBL tali sintetis (bawaan).
  const lineType = String(vessel.mooringLineType || vessel.operatingParam?.mooringLineType || 'SYNTHETIC').toUpperCase().includes('STEEL') ? 'STEEL' : 'SYNTHETIC';
  const wllKn = WLL_PCT[lineType] * d.mblKn;
  const U_M = lineKn / wllKn;
  const rao = Math.max(0.15, Math.min(0.8, 60 / d.loa)) * (profileId === 'FIX_D' ? 0.6 : 1.0);
  const envelopeM = profileId === 'SBS_S' ? 1.0 : profileId === 'FIX_D' ? 2.0 : 1.5;
  const manifoldM = hs * rao * (loading === 'BALLAST' && profileId === 'SBS_L_R' ? 1.25 : 1.0);
  const U_E = manifoldM / envelopeM;
  const U = Math.max(U_M, U_E);
  return {
    method: 'RESEARCH_PROXY', grade: 'D',
    status: U >= 1 ? 'FAIL' : U >= 0.9 ? 'ALERT' : 'PASS',
    U_M: +U_M.toFixed(3), U_E: +U_E.toFixed(3), lineLoadKn: +lineKn.toFixed(1), wllKn: +wllKn.toFixed(0),
    manifoldMotionM: +manifoldM.toFixed(2), envelopeM, nEffLines: nEff, dims: d, loading, lineType, wllPct: WLL_PCT[lineType],
    governing: U_M >= U_E ? 'Mooring-line tension' : 'Manifold movement (MLA/hose envelope)',
  };
}

/**
 * Batas Hs efektif TOM-2 untuk ukuran kapal tertentu (dicari dengan bisection hingga U = 1, angin & arus tetap).
 * Hasilnya dibatasi approved procedure limit (min dengan batas prosedural).
 */
function effectiveHsLimitTom2(vessel, profileId, { windMs = 0, currentMs = 0, loading = 'LADEN', procedureLimit = Infinity } = {}) {
  let lo = 0, hi = 6;
  if (physicalResponse(vessel, { hs: hi, windMs, currentMs }, profileId, loading).status !== 'FAIL') return Math.min(hi, procedureLimit);
  for (let i = 0; i < 30; i++) {
    const mid = (lo + hi) / 2;
    const r = physicalResponse(vessel, { hs: mid, windMs, currentMs }, profileId, loading);
    if (r.status === 'FAIL') hi = mid; else lo = mid;
  }
  return +Math.min(lo, procedureLimit).toFixed(2);
}

module.exports = {
  LNGC_CLASSES, lngcClass, sizeClass, normRc, transferInterface, resolveProfile, vesselDims, physicalResponse,
  effectiveHsLimitTom2, TOSCANA_CONV_DOMAIN, TOSCANA_SSLNG_DOMAIN, domainCheck,
};
