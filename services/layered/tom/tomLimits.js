'use strict';
/**
 * TOM Rev.03.1 — Operational Limit Records (pengganti Tabel 5.1 sebagai "satu kelompok batas").
 *
 * Setiap batas disimpan sebagai RECORD bermetadata: profil, aktivitas, jenis batas, lokasi ukur, operator sumber vs operator
 * simulasi, aksi, metode (PROCEDURAL | RESPONSE_BASED | RESEARCH_PROXY | NOT_APPLICABLE | UNKNOWN), sumber dan grade.
 *   - threshold = null TIDAK berarti nol atau tak terbatas. Bila metode RESPONSE_BASED, engine memakai research_fallback
 *     (status ASSUMED_CONSERVATIVE) atau evaluasi fisik TOM-2; bila tidak ada keduanya → UNKNOWN.
 *   - Satuan internal: Hs m, Tp s, wind m/s (rata-rata sesuai averaging basis), current m/s (permukaan), visibility m.
 *
 * Sumber: Dhamra LNG TIB Rev.8 §6.10 p.35; Toscana SSLNG Rev.01 (29/10/2025) §3.6 hlm.23–24/§10.6 hlm.44/Att.11.7 hlm.92–93;
 * Toscana Conventional Rev.25 (29/10/2025) §3.6 hlm.22–23; OCIMF STS Mooring Load Guide 2022 (TOM-2, lihat ocimfSts.js);
 * Livorno Maritime Ordinance No.185/2025 Art.5/11/13/21. Nilai bertanda RESEARCH_PROXY adalah keputusan metodologi
 * penelitian, bukan izin operasi marine aktual.
 */

const { clauseRef } = require('./tomSources');

const KN = 0.514444; // 1 knot = 0.514444 m/s
const kn = (v) => +(v * KN).toFixed(2);

const PARAMS = ['hs', 'tp', 'wind', 'current', 'visibility'];
const PARAM_LABEL = { hs: 'Hs lokal (m)', tp: 'Tp (s)', wind: 'Mean wind (m/s)', current: 'Surface current (m/s)', visibility: 'Visibility (m)' };

// Lokasi pengukuran (Rev.03.1 §1.1)
const LOCATIONS = {
  LOC_01: 'Pilot boarding station (PBS)',
  LOC_02: 'Approach channel / turning basin',
  LOC_03: 'LNG berth (fixed jetty)',
  LOC_04: 'LNGC–FSRU/FSU interface (SBS)',
};

const PROFILES = {
  FIX_D: { id: 'FIX_D', name: 'Fixed jetty (Dhamra benchmark)', interface: 'FIXED_JETTY', windAveraging: '30 min sustained @10 m (berth)', source: 'Dhamra LNG TIB Rev.8 §6.10 hlm.35', clause: 'DHAMRA_6_10', localLocation: 'LOC_03' },
  SBS_S: { id: 'SBS_S', name: 'Small-scale SBS (cryogenic hose)', interface: 'SBS', windAveraging: '60 min', source: 'Toscana SSLNG Terminal Regulations Rev.01 (29/10/2025) §3.6 hlm.23–24, Att.11.7 hlm.92–93', clause: 'SSLNG_3_6', domainClause: 'SSLNG_2_3', localLocation: 'LOC_04', directional: true },
  SBS_L: { id: 'SBS_L', name: 'Conventional SBS (MLA)', interface: 'SBS', windAveraging: '60 min', source: 'Toscana Conventional LNGC Terminal Regulations Rev.25 (29/10/2025) §3.6 hlm.22–23', clause: 'CONV_3_6', domainClause: 'CONV_2_3', localLocation: 'LOC_04' },
  SBS_L_R: { id: 'SBS_L_R', name: 'Restricted conventional SBS (manifold ballast restriction)', interface: 'SBS', windAveraging: '60 min', source: 'Toscana Conventional LNGC Terminal Regulations Rev.25 (29/10/2025) §3.6 hlm.22–23 (catatan * manifold ballast)', clause: 'CONV_3_6', domainClause: 'CONV_2_3', localLocation: 'LOC_04' },
};

// Helper pembuat record. op = operator simulasi; sourceOp = redaksi sumber.
function rec(profile_id, activity_id, limit_type, parameter, threshold, extra = {}) {
  return {
    profile_id, activity_id, limit_type, parameter_id: parameter, threshold,
    unit: { hs: 'm', tp: 's', wind: 'm/s', current: 'm/s', visibility: 'm' }[parameter],
    limit_method: extra.method || (threshold == null ? 'UNKNOWN' : 'PROCEDURAL'),
    // START limit: lolos bila value <= threshold (visibility: value > threshold).
    // STOP limit : aksi bila value >= threshold (konvensi konservatif simulasi), sumber umumnya ">".
    source_exceedance_operator: extra.sourceOp || (limit_type.endsWith('START') || limit_type === 'BERTHING_START' ? '<=' : '>'),
    simulation_action_operator: extra.op || (parameter === 'visibility' ? '<' : (limit_type.includes('START') ? '<=' : '>=')),
    location: extra.location || PROFILES[profile_id].localLocation,
    research_fallback: extra.fallback || null,
    confidence_grade: extra.grade || (extra.method === 'RESEARCH_PROXY' ? 'D' : 'B'),
    source: extra.source || PROFILES[profile_id].source,
    ref: ['RESEARCH_PROXY', 'UNKNOWN', 'RESPONSE_BASED'].includes(extra.method) && !extra.ref ? null : clauseRef(extra.ref || PROFILES[profile_id].clause),
    requires_combined_response_check: extra.combined !== false,
    approved_for_target_terminal: false,
    allow_automatic_pass_if_missing: false,
    note: extra.note || null,
  };
}

const RB = (fallbackValue, unit) => ({
  method: 'RESPONSE_BASED',
  fallback: { threshold: fallbackValue, unit, status: 'ASSUMED_CONSERVATIVE', confidence_grade: 'D' },
});
const PROXY = (note) => ({ method: 'RESEARCH_PROXY', grade: 'D', note });

/**
 * Limit set per profil. Kunci = limit set (bukan aktivitas): PILOT, NAVIGATION, BERTHING_START, CONNECTION_START,
 * CARGO_CESSATION, DEPARTURE. Aktivitas dipetakan ke limit set di ACTIVITIES.
 */
const LIMIT_SETS = {
  FIX_D: {
    PILOT: [
      rec('FIX_D', 'A01', 'PILOT_START', 'hs', 2.0, { location: 'LOC_01' }),
      rec('FIX_D', 'A01', 'PILOT_START', 'wind', kn(25), { location: 'LOC_01' }),
      rec('FIX_D', 'A01', 'PILOT_START', 'visibility', 1852, { location: 'LOC_01', sourceOp: '>' }),
    ],
    NAVIGATION: [
      rec('FIX_D', 'A02', 'NAVIGATION_START', 'wind', kn(25), { location: 'LOC_02' }),
      rec('FIX_D', 'A02', 'NAVIGATION_START', 'current', 0.65, { location: 'LOC_02' }),
      rec('FIX_D', 'A02', 'NAVIGATION_START', 'visibility', 1852, { location: 'LOC_02' }),
    ],
    BERTHING_START: [
      rec('FIX_D', 'B01', 'BERTHING_START', 'hs', 0.60),
      rec('FIX_D', 'B01', 'BERTHING_START', 'tp', 6.0),
      rec('FIX_D', 'B01', 'BERTHING_START', 'wind', kn(25), { note: 'Early trigger 23 kn (11.83 m/s) → ALERT, evaluasi forecast' }),
      rec('FIX_D', 'B01', 'BERTHING_START', 'current', 0.65),
      rec('FIX_D', 'B01', 'BERTHING_START', 'visibility', 1852),
    ],
    CONNECTION_START: [ // Start proxy + equipment check (Rev.03.1 §6.1, asumsi penelitian)
      rec('FIX_D', 'T01', 'CONNECTION_START', 'hs', 0.60, PROXY('Batas berthing dipakai sebagai cargo-start proxy')),
      rec('FIX_D', 'T01', 'CONNECTION_START', 'tp', 6.0, PROXY('Batas berthing dipakai sebagai cargo-start proxy')),
      rec('FIX_D', 'T01', 'CONNECTION_START', 'wind', kn(28), PROXY('Early trigger stop-cargo dipakai sebagai batas mulai')),
      rec('FIX_D', 'T01', 'CONNECTION_START', 'current', 0.65, PROXY('Batas berthing dipakai sebagai cargo-start proxy')),
    ],
    CARGO_CESSATION: [
      rec('FIX_D', 'T04', 'CARGO_CESSATION', 'hs', null, RB(0.60, 'm')),
      rec('FIX_D', 'T04', 'CARGO_CESSATION', 'tp', null, RB(6.0, 's')),
      rec('FIX_D', 'T04', 'CARGO_CESSATION', 'wind', kn(30), { note: 'Early trigger 28 kn (14.40 m/s) → PREPARE TO STOP' }),
      rec('FIX_D', 'T04', 'CARGO_CESSATION', 'current', null, RB(0.65, 'm/s')),
    ],
    DEPARTURE: [
      rec('FIX_D', 'D02', 'DEPARTURE_ACTION', 'wind', kn(35), { note: 'Action threshold (bukan izin manuver); early trigger 33 kn' }),
      rec('FIX_D', 'D02', 'DEPARTURE_ACTION', 'hs', null, { method: 'UNKNOWN', fallback: { threshold: 2.0, unit: 'm', status: 'ASSUMED_CONSERVATIVE', confidence_grade: 'D' }, note: 'Site-specific; fallback = batas Hs PBS' }),
    ],
  },
  SBS_S: {
    PILOT: [
      rec('SBS_S', 'A01', 'PILOT_START', 'hs', 2.0, { location: 'LOC_01', ...PROXY('Tidak ada di manual; asumsi penelitian') }),
      rec('SBS_S', 'A01', 'PILOT_START', 'wind', kn(25), { location: 'LOC_01', ...PROXY('Tidak ada di manual; asumsi penelitian') }),
      rec('SBS_S', 'A01', 'PILOT_START', 'visibility', 500, { location: 'LOC_01' }),
    ],
    NAVIGATION: [
      rec('SBS_S', 'A02', 'NAVIGATION_START', 'visibility', 500, { location: 'LOC_02' }),
    ],
    BERTHING_START: [
      rec('SBS_S', 'B01', 'BERTHING_START', 'hs', 1.0),
      rec('SBS_S', 'B01', 'BERTHING_START', 'tp', 7.0),
      rec('SBS_S', 'B01', 'BERTHING_START', 'wind', 7.5),
      rec('SBS_S', 'B01', 'BERTHING_START', 'current', 0.5),
      rec('SBS_S', 'B01', 'BERTHING_START', 'visibility', 500),
    ],
    CONNECTION_START: [
      rec('SBS_S', 'T01', 'CONNECTION_START', 'hs', 1.0),
      rec('SBS_S', 'T01', 'CONNECTION_START', 'tp', 7.0),
      rec('SBS_S', 'T01', 'CONNECTION_START', 'wind', 7.5),
      rec('SBS_S', 'T01', 'CONNECTION_START', 'current', 0.5),
    ],
    CARGO_CESSATION: [
      rec('SBS_S', 'T04', 'CARGO_CESSATION', 'hs', 1.25),
      rec('SBS_S', 'T04', 'CARGO_CESSATION', 'tp', 7.3),
      rec('SBS_S', 'T04', 'CARGO_CESSATION', 'wind', 10.0),
      rec('SBS_S', 'T04', 'CARGO_CESSATION', 'current', 0.5),
    ],
    DEPARTURE: [
      rec('SBS_S', 'D01', 'UNMOORING_MAX', 'hs', 1.25),
      rec('SBS_S', 'D01', 'UNMOORING_MAX', 'wind', 10.0),
      rec('SBS_S', 'D01', 'UNMOORING_MAX', 'current', 0.5),
    ],
  },
  SBS_L: {
    PILOT: [
      rec('SBS_L', 'A01', 'PILOT_START', 'hs', 2.5, { location: 'LOC_01', ...PROXY('Tidak ada di manual; asumsi penelitian') }),
      rec('SBS_L', 'A01', 'PILOT_START', 'wind', kn(25), { location: 'LOC_01', ...PROXY('Tidak ada di manual; asumsi penelitian') }),
      rec('SBS_L', 'A01', 'PILOT_START', 'visibility', 500, { location: 'LOC_01' }),
    ],
    NAVIGATION: [rec('SBS_L', 'A02', 'NAVIGATION_START', 'visibility', 500, { location: 'LOC_02' })],
    BERTHING_START: [
      rec('SBS_L', 'B01', 'BERTHING_START', 'hs', 1.5),
      rec('SBS_L', 'B01', 'BERTHING_START', 'tp', 7.5),
      rec('SBS_L', 'B01', 'BERTHING_START', 'wind', 7.5),
      rec('SBS_L', 'B01', 'BERTHING_START', 'current', 0.5),
      rec('SBS_L', 'B01', 'BERTHING_START', 'visibility', 500),
    ],
    CONNECTION_START: [
      rec('SBS_L', 'T01', 'CONNECTION_START', 'hs', 1.5),
      rec('SBS_L', 'T01', 'CONNECTION_START', 'tp', 7.5),
      rec('SBS_L', 'T01', 'CONNECTION_START', 'wind', 7.5),
      rec('SBS_L', 'T01', 'CONNECTION_START', 'current', 0.5),
    ],
    CARGO_CESSATION: [
      rec('SBS_L', 'T04', 'CARGO_CESSATION', 'hs', 2.5),
      rec('SBS_L', 'T04', 'CARGO_CESSATION', 'tp', 8.5),
      rec('SBS_L', 'T04', 'CARGO_CESSATION', 'wind', 15.0),
      rec('SBS_L', 'T04', 'CARGO_CESSATION', 'current', 0.5),
    ],
    DEPARTURE: [
      rec('SBS_L', 'D01', 'UNMOORING_MAX', 'hs', 2.5),
      rec('SBS_L', 'D01', 'UNMOORING_MAX', 'wind', 15.0),
      rec('SBS_L', 'D01', 'UNMOORING_MAX', 'current', 0.5),
    ],
  },
};
// SBS-L-R = SBS-L dengan cessation & departure Hs 2.0 / Tp 8.0 (Toscana Conventional Rev.25 §3.6 hlm.22, catatan *).
LIMIT_SETS.SBS_L_R = {
  PILOT: LIMIT_SETS.SBS_L.PILOT.map((r) => ({ ...r, profile_id: 'SBS_L_R' })),
  NAVIGATION: LIMIT_SETS.SBS_L.NAVIGATION.map((r) => ({ ...r, profile_id: 'SBS_L_R' })),
  BERTHING_START: LIMIT_SETS.SBS_L.BERTHING_START.map((r) => ({ ...r, profile_id: 'SBS_L_R' })),
  CONNECTION_START: LIMIT_SETS.SBS_L.CONNECTION_START.map((r) => ({ ...r, profile_id: 'SBS_L_R' })),
  CARGO_CESSATION: [
    rec('SBS_L_R', 'T04', 'CARGO_CESSATION', 'hs', 2.0),
    rec('SBS_L_R', 'T04', 'CARGO_CESSATION', 'tp', 8.0),
    rec('SBS_L_R', 'T04', 'CARGO_CESSATION', 'wind', 15.0),
    rec('SBS_L_R', 'T04', 'CARGO_CESSATION', 'current', 0.5),
  ],
  DEPARTURE: [
    rec('SBS_L_R', 'D01', 'UNMOORING_MAX', 'wind', 15.0, { note: 'Pair-specific ≤ 15 m/s' }),
    rec('SBS_L_R', 'D01', 'UNMOORING_MAX', 'hs', 2.0, { note: 'Rev.25 §3.6 catatan (*): Hs departure (ballast) diturunkan ke 2,0 m untuk kapal tertentu (tinggi manifold); konfirmasi via compatibility study' }),
    rec('SBS_L_R', 'D01', 'UNMOORING_MAX', 'current', 0.5),
  ],
};

/**
 * Ambang angin bertahap FIX-D (Dhamra) — trigger (early action) dan action limit disimpan terpisah.
 */
const FIX_D_WIND_ACTIONS = [
  { action: 'SUSPEND_BERTHING', trigger: kn(23), limit: kn(25) },
  { action: 'STOP_CARGO', trigger: kn(28), limit: kn(30) },
  { action: 'DISCONNECT_MLA', trigger: kn(30), limit: kn(32) },
  { action: 'UNBERTH_DEPART', trigger: kn(33), limit: kn(35) },
];

/**
 * Matriks aktivitas TOM (Rev.03.1 §9) — dipakai portCallSimulator & UI.
 */
const ACTIVITIES = [
  { id: 'A01', name: 'Pilot boarding', limitSet: 'PILOT', onFail: 'WAIT', durKey: null },
  { id: 'A02', name: 'Approach channel', limitSet: 'NAVIGATION', onFail: 'WAIT', durKey: 'approach_turning_hours', durShare: 0.6 },
  { id: 'A03', name: 'Turning', limitSet: 'NAVIGATION', onFail: 'WAIT/contingency', durKey: 'approach_turning_hours', durShare: 0.4 },
  { id: 'B01', name: 'Final approach', limitSet: 'BERTHING_START', onFail: 'WAIT/contingency', durKey: null },
  { id: 'B02', name: 'Mooring to all fast', limitSet: 'BERTHING_START', onFail: 'WAIT/contingency', durKey: 'mooring_hours', physical: true },
  { id: 'M01', name: 'Alongside monitoring', limitSet: 'MOORING_RESPONSE', onFail: 'ALERT/STOP/contingency', durKey: null, continuous: true },
  { id: 'T01', name: 'Connect MLA/hose', limitSet: 'CONNECTION_START', onFail: 'WAIT CONNECTION', durKey: 'connect_hours' },
  { id: 'T02', name: 'Cooldown & ESD check', limitSet: 'CONNECTION_START', onFail: 'HOLD/STOP', durKey: 'cooldown_hours', process: true },
  { id: 'T03', name: 'Ramp-up', limitSet: 'CONNECTION_START', onFail: 'WAIT/STOP', durKey: 'ramp_up_hours' },
  { id: 'T04', name: 'Bulk transfer', limitSet: 'CARGO_CESSATION', onFail: 'STOP CARGO', durKey: 'bulk' },
  { id: 'T05', name: 'Ramp-down', limitSet: 'CARGO_CESSATION', onFail: 'Contingency jika tidak aman', durKey: 'ramp_down_hours' },
  { id: 'T06', name: 'Drain/purge', limitSet: 'CARGO_CESSATION', onFail: 'Contingency jika tidak aman', durKey: 'line_purge_hours' },
  { id: 'T07', name: 'Disconnect', limitSet: 'CARGO_CESSATION', onFail: 'Normal/emergency pathway', durKey: 'disconnect_hours' },
  { id: 'D01', name: 'Unmooring', limitSet: 'DEPARTURE', onFail: 'WAIT jika aman/contingency', durKey: 'unmooring_depart_hours', durShare: 0.5 },
  { id: 'D02', name: 'Departure', limitSet: 'DEPARTURE', onFail: 'Safe departure assessment', durKey: 'unmooring_depart_hours', durShare: 0.5 },
];

/**
 * Sensitivitas FIX-D continue proxy (FIX-S0..S4). Bukan rekomendasi izin operasi.
 */
const FIX_D_SENSITIVITY = { 'FIX-S0': 0.60, 'FIX-S1': 0.75, 'FIX-S2': 1.0, 'FIX-S3': 1.25, 'FIX-S4': 1.5 };

/**
 * TOM-0 (control scenario): satu set batas umum untuk semua aktivitas — HANYA sebagai pembanding, bukan baseline.
 */
const TOM0_COMMON = { hs: 1.5, tp: 8.0, wind: 12.86, current: 0.75, visibility: 1000 };

function getLimitSet(profileId, setName, { fixSensitivity, vesselCaps } = {}) {
  const sets = LIMIT_SETS[profileId];
  if (!sets) return null;
  let list = sets[setName] || [];
  if (profileId === 'FIX_D' && setName === 'CARGO_CESSATION' && fixSensitivity && FIX_D_SENSITIVITY[fixSensitivity] != null) {
    list = list.map((r) => (r.parameter_id === 'hs'
      ? { ...r, research_fallback: { ...r.research_fallback, threshold: FIX_D_SENSITIVITY[fixSensitivity], status: `SENSITIVITY_${fixSensitivity}` } }
      : r));
  }
  // Batas per kapal (VesselWeatherLimit): approach PBS & mulai sandar = MIN(batas transit kapal, batas TOM).
  if (vesselCaps && (vesselCaps.sets || []).includes(setName)) {
    const { capRecord } = require('./vesselWeatherLimits');
    list = list.map((r) => capRecord(r, vesselCaps, effectiveThreshold));
  }
  return list;
}

/** Nilai ambang efektif sebuah record: threshold prosedural, atau research_fallback; null = tidak dapat dievaluasi. */
function effectiveThreshold(r) {
  if (r.threshold != null) return { value: r.threshold, basis: r.limit_method };
  if (r.research_fallback?.threshold != null) return { value: r.research_fallback.threshold, basis: r.research_fallback.status || 'ASSUMED_CONSERVATIVE' };
  return { value: null, basis: 'UNKNOWN' };
}

/** Tabel 5.1 final (Rev.03.1 §14) siap ditampilkan UI. */
function table51() {
  const get = (p, set, param) => {
    const r = (LIMIT_SETS[p][set] || []).find((x) => x.parameter_id === param);
    if (!r) return null;
    const eff = effectiveThreshold(r);
    return { value: eff.value, method: r.limit_method, basis: eff.basis, grade: r.confidence_grade, ref: r.ref ? r.ref.label : null, pages: r.ref ? r.ref.pages : null };
  };
  const ids = Object.keys(PROFILES);
  const rows = [];
  for (const [group, set, params] of [
    ['START — Mooring/berthing', 'BERTHING_START', PARAMS],
    ['CONTINUE — Cargo cessation', 'CARGO_CESSATION', ['hs', 'tp', 'wind', 'current']],
    ['DEPARTURE — Unmooring/action', 'DEPARTURE', ['hs', 'wind', 'current']],
  ]) {
    for (const p of params) rows.push({ group, parameter: PARAM_LABEL[p], values: Object.fromEntries(ids.map((id) => [id, get(id, set, p)])) });
  }
  return { profiles: Object.values(PROFILES), rows, fixDWindActions: FIX_D_WIND_ACTIONS };
}

/**
 * Baris untuk tabel PostgreSQL "TomOperationalLimit" (seed: prisma/seedLayer2.js). Satu baris = satu record batas
 * (profil × limit set × parameter) beserta metadata Rev.03.1 §13.
 */
function exportTomLimitRows() {
  const rows = [];
  for (const [profileId, sets] of Object.entries(LIMIT_SETS)) {
    for (const [limitSet, recs] of Object.entries(sets)) {
      for (const r of recs) {
        rows.push({
          profileId, limitSet, parameterId: r.parameter_id, activityId: r.activity_id, limitType: r.limit_type,
          threshold: r.threshold, unit: r.unit, method: r.limit_method,
          sourceOperator: r.source_exceedance_operator, simulationOperator: r.simulation_action_operator, location: r.location,
          fallbackThreshold: r.research_fallback?.threshold ?? null, fallbackStatus: r.research_fallback?.status ?? null,
          confidenceGrade: r.research_fallback?.confidence_grade || r.confidence_grade, source: r.source, note: r.note,
          requiresCombinedResponseCheck: !!r.requires_combined_response_check, approvedForTargetTerminal: !!r.approved_for_target_terminal,
        });
      }
    }
  }
  return rows;
}

/**
 * Timpa batas kode dengan isi tabel TomOperationalLimit (bila ada). Dicache 60 detik; aman dipanggil per run.
 * Tabel belum dimigrasi / DB tidak tersedia → batas bawaan kode tetap dipakai (tanpa error).
 */
let _dbLoadedAt = 0;
let _dbSource = 'code-default';
async function loadTomLimitsFromDb(db) {
  if (Date.now() - _dbLoadedAt < 60000) return _dbSource;
  _dbLoadedAt = Date.now();
  try {
    const prisma = db || require('../../../config/db');
    if (!prisma?.tomOperationalLimit?.findMany) return _dbSource;
    const rows = await prisma.tomOperationalLimit.findMany();
    if (!rows.length) return _dbSource;
    let applied = 0;
    for (const row of rows) {
      const list = LIMIT_SETS[row.profileId]?.[row.limitSet];
      const r = list?.find((x) => x.parameter_id === row.parameterId);
      if (!r) continue;
      r.threshold = row.threshold;
      if (row.method) r.limit_method = row.method;
      r.research_fallback = row.fallbackThreshold == null ? (row.threshold == null ? null : r.research_fallback)
        : { threshold: row.fallbackThreshold, unit: r.unit, status: row.fallbackStatus || 'ASSUMED_CONSERVATIVE', confidence_grade: row.confidenceGrade || 'D' };
      if (row.confidenceGrade) r.confidence_grade = row.confidenceGrade;
      if (row.source) r.source = row.source;
      r.note = row.note ?? r.note;
      r.approved_for_target_terminal = !!row.approvedForTargetTerminal;
      applied++;
    }
    _dbSource = `TomOperationalLimit (${applied} record)`;
  } catch (_) { /* tabel belum ada → bawaan kode */ }
  return _dbSource;
}
const tomLimitSource = () => _dbSource;

module.exports = {
  exportTomLimitRows, loadTomLimitsFromDb, tomLimitSource,
  KN, kn, PARAMS, PARAM_LABEL, LOCATIONS, PROFILES, LIMIT_SETS, FIX_D_WIND_ACTIONS, ACTIVITIES,
  FIX_D_SENSITIVITY, TOM0_COMMON, getLimitSet, effectiveThreshold, table51,
};
