'use strict';
/**
 * OCIMF "Mooring Load Analysis during Ship to Ship Transfer Operations" (2022, HR Wallingford).
 *
 * Dipakai di TOM-2 sebagai pemeriksaan INDIKATIF untuk profil SBS (kapal tertambat berdampingan):
 *   - ambang Hs per arah gelombang relatif haluan × Tp (konfigurasi 23–24 LNGC 174k m³ – LNGC, hlm. 70–74)
 *   - kriteria perlu analisis dinamis: Hs > 0,5 m & Tp > 6 s, atau Hs > 0,2 m & Tp > 14 s (§2.1 hlm. 8)
 *   - WLL tali: 55% MBL baja, 50% MBL sintetis (§2.1 hlm. 9, MEG4)
 *   - Hs/Tp indikatif dari angin & fetch (Tabel 2.1/2.2 hlm. 10)
 * OCIMF sendiri menyebut ambangnya indikatif dan menganjurkan analisis tambat site-specific (§2.2 hlm. 10).
 */

const DIRS = [0, 45, 90, 135, 180, 225, 270, 315];
const TPS = [7, 9, 11, 13, 15];

// Baris = arah (° relatif haluan), kolom = Tp 7/9/11/13/15 s. Nilai = Hs maksimum (m).
const CONFIGS = {
  '23a': { label: 'Mother ballast – daughter laden, at anchor', page: 71, rows: [[2.5, 1.9, 1.3, 0.6, 0.6], [1.6, 1.1, 0.6, 0.3, 0.3], [0.7, 0.5, 0.2, 0.1, 0.1], [1.7, 1.0, 0.6, 0.3, 0.1], [3.0, 1.9, 0.9, 0.6, 0.5], [1.3, 0.8, 0.5, 0.3, 0.2], [0.7, 0.5, 0.2, 0.2, 0.1], [1.8, 1.1, 0.7, 0.4, 0.2]] },
  '23b': { label: 'Mother ballast – daughter laden, underway', page: 72, rows: [[2.1, 1.9, 1.1, 0.6, 0.5], [1.6, 0.8, 0.6, 0.5, 0.4], [0.9, 0.6, 0.4, 0.2, 0.2], [1.7, 0.7, 0.4, 0.2, 0.2], [2.8, 1.7, 1.0, 0.7, 0.5], [1.6, 0.7, 0.4, 0.3, 0.2], [0.9, 0.6, 0.3, 0.2, 0.2], [1.8, 1.0, 0.6, 0.4, 0.2]] },
  '24a': { label: 'Mother laden – daughter ballast, at anchor', page: 73, rows: [[1.8, 1.6, 1.0, 1.0, 0.7], [1.5, 1.1, 0.7, 0.5, 0.2], [0.9, 0.6, 0.4, 0.1, 0.2], [1.8, 1.0, 0.5, 0.3, 0.2], [2.6, 1.5, 0.9, 0.6, 0.7], [1.4, 0.9, 0.6, 0.3, 0.2], [0.6, 0.4, 0.2, 0.1, 0.1], [1.6, 0.8, 0.6, 0.3, 0.2]] },
  '24b': { label: 'Mother laden – daughter ballast, underway', page: 74, rows: [[2.1, 1.4, 0.6, 0.7, 0.8], [1.5, 0.9, 0.4, 0.3, 0.2], [0.8, 0.6, 0.4, 0.2, 0.2], [1.7, 0.8, 0.4, 0.2, 0.1], [3.0, 1.5, 0.9, 0.7, 0.5], [1.5, 0.7, 0.3, 0.2, 0.1], [0.8, 0.4, 0.2, 0.2, 0.2], [2.1, 0.7, 0.5, 0.3, 0.2]] },
};

// Tabel 2.1 (Hs m) & 2.2 (Tp s): baris fetch km, kolom angin 5/10/15/20/25 kn; null = tidak tercantum.
const WIND_KN = [5, 10, 15, 20, 25];
const FETCH_KM = [10, 25, 50, 75, 100, 250, 500];
const T21_HS = [[0.2, 0.3, 0.5, 0.6, 0.7], [0.3, 0.5, 0.8, 1.0, 1.2], [null, 0.8, 1.2, 1.5, 1.8], [null, null, 1.4, 1.9, 2.3], [null, null, 1.7, 2.2, 2.7], [null, null, null, 3.7, 4.5], [null, null, null, null, 6.6]];
const T22_TP = [[2, 2, 3, 3, 3], [2, 3, 4, 4, 4], [null, 4, 5, 5, 5], [null, null, 5, 6, 6], [null, null, 6, 6, 7], [null, null, null, 9, 9], [null, null, null, null, 12]];

const DESIGN_SHIP = { type: 'LNGC', capacityM3: 174000, loaM: 295, beamM: 46.4, draftLadenM: 11.5, draftBallastM: 9.4, page: 14 };
const WLL_PCT = { STEEL: 0.55, SYNTHETIC: 0.50 };

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const norm360 = (d) => ((d % 360) + 360) % 360;

/** Interpolasi bilinear arah (sirkular) × Tp. Tp < 7 s → kolom 7 s (konservatif: Tp pendek = ambang lebih tinggi). */
function thresholdFor(cfgId, relDirDeg, tp) {
  const rows = CONFIGS[cfgId].rows;
  const t = Math.max(TPS[0], Math.min(TPS[TPS.length - 1], tp));
  let j = TPS.findIndex((x, i) => i < TPS.length - 1 && t <= TPS[i + 1]);
  if (j < 0) j = TPS.length - 2;
  const ft = (t - TPS[j]) / (TPS[j + 1] - TPS[j]);
  const d = norm360(relDirDeg);
  const i0 = Math.floor(d / 45) % 8, i1 = (i0 + 1) % 8;
  const fd = (d - i0 * 45) / 45;
  const at = (i) => rows[i][j] + ft * (rows[i][j + 1] - rows[i][j]);
  return +(at(i0) + fd * (at(i1) - at(i0))).toFixed(3);
}

/** Konfigurasi yang dipakai: tertambat (at anchor) dan kondisi muat kapal kita (daughter). */
function configsFor(loading) {
  return loading === 'BALLAST' ? ['24a'] : ['23a'];
}

const screeningRequired = (hs, tp) => isNum(hs) && isNum(tp) && ((hs > 0.5 && tp > 6) || (hs > 0.2 && tp > 14));

/**
 * Evaluasi satu titik waktu.
 * @param {object} a { hs, tp, waveDirDeg, headingDeg, loading }
 *   headingDeg = arah haluan kapal tertambat (°). Bila tidak ada → arah relatif tidak diketahui: dievaluasi pada
 *   arah terburuk (beam) dan statusnya paling tinggi 'BEAM_RISK' (tidak menghentikan transfer).
 */
function evaluate({ hs, tp, waveDirDeg, headingDeg, loading = 'LADEN' }) {
  if (!isNum(hs) || !isNum(tp)) return { status: 'NO_DATA' };
  const screen = screeningRequired(hs, tp);
  const cfgs = configsFor(loading);
  const dirKnown = isNum(waveDirDeg) && isNum(headingDeg);
  // Arah gelombang FROM relatif haluan: 0° = dari depan.
  const rel = dirKnown ? norm360(waveDirDeg - headingDeg) : null;
  const thr = dirKnown
    ? Math.min(...cfgs.map((c) => thresholdFor(c, rel, tp)))
    : Math.min(...cfgs.map((c) => Math.min(thresholdFor(c, 90, tp), thresholdFor(c, 270, tp))));
  const ratio = thr > 0 ? hs / thr : Infinity;
  let status;
  if (!screen) status = 'BELOW_SCREENING';
  else if (ratio < 0.9) status = 'PASS';
  else if (ratio < 1) status = 'ALERT';
  else status = dirKnown ? 'EXCEED' : 'BEAM_RISK';
  return { status, thresholdHs: +thr.toFixed(2), ratio: +ratio.toFixed(3), relDirDeg: rel == null ? null : Math.round(rel), dirKnown, config: cfgs.join('+'), screeningRequired: screen };
}

/** Bilinear pada tabel fetch × angin (abaikan sel kosong). */
function fetchTable(table, windKn, fetchKm) {
  if (!isNum(windKn) || !isNum(fetchKm)) return null;
  const w = Math.max(WIND_KN[0], Math.min(WIND_KN[WIND_KN.length - 1], windKn));
  const f = Math.max(FETCH_KM[0], Math.min(FETCH_KM[FETCH_KM.length - 1], fetchKm));
  let i = FETCH_KM.findIndex((x, k) => k < FETCH_KM.length - 1 && f <= FETCH_KM[k + 1]); if (i < 0) i = FETCH_KM.length - 2;
  let j = WIND_KN.findIndex((x, k) => k < WIND_KN.length - 1 && w <= WIND_KN[k + 1]); if (j < 0) j = WIND_KN.length - 2;
  const fi = (f - FETCH_KM[i]) / (FETCH_KM[i + 1] - FETCH_KM[i]);
  const fj = (w - WIND_KN[j]) / (WIND_KN[j + 1] - WIND_KN[j]);
  const cell = (a, b) => table[a]?.[b];
  const pts = [[cell(i, j), (1 - fi) * (1 - fj)], [cell(i, j + 1), (1 - fi) * fj], [cell(i + 1, j), fi * (1 - fj)], [cell(i + 1, j + 1), fi * fj]].filter(([v]) => v != null);
  if (!pts.length) {
    // Fetch panjang dengan angin lemah tidak tercantum: pakai baris fetch terpanjang yang terisi untuk angin ini.
    for (let r = FETCH_KM.length - 1; r >= 0; r--) { const v = cell(r, j) ?? cell(r, j + 1); if (v != null) return v; }
    return null;
  }
  const wsum = pts.reduce((a, [, k]) => a + k, 0);
  return +(pts.reduce((a, [v, k]) => a + v * k, 0) / (wsum || 1)).toFixed(2);
}
const tpFromWind = (windMs, fetchKm) => (isNum(windMs) ? fetchTable(T22_TP, windMs / 0.514444, fetchKm) : null);
const hsFromWind = (windMs, fetchKm) => (isNum(windMs) ? fetchTable(T21_HS, windMs / 0.514444, fetchKm) : null);

/** Kesesuaian kapal dengan kapal desain OCIMF (LNGC 174k m³). */
function applicability(capacityM3) {
  const cap = Number(capacityM3) || 0;
  if (cap >= 120000) return { grade: 'C', note: 'Ukuran mendekati kapal desain OCIMF (LNGC 174.000 m³) — indikatif' };
  if (cap >= 30000) return { grade: 'D', note: 'Lebih kecil dari kapal desain OCIMF — hanya pola arah/periode' };
  return { grade: 'D', note: 'Kapal kecil jauh di bawah kapal desain OCIMF — pola indikatif; menurut §3.1 kapal kecil cenderung lebih dulu melewati WLL' };
}

function catalog() {
  return {
    dirs: DIRS, tps: TPS,
    configs: Object.fromEntries(Object.entries(CONFIGS).map(([k, v]) => [k, { ...v }])),
    fetch: { windKn: WIND_KN, fetchKm: FETCH_KM, hs: T21_HS, tp: T22_TP, page: 10 },
    designShip: DESIGN_SHIP, wllPct: WLL_PCT,
    screening: 'Hs > 0,5 m & Tp > 6 s, atau Hs > 0,2 m & Tp > 14 s (§2.1 hlm. 8)',
  };
}

module.exports = { CONFIGS, DIRS, TPS, WLL_PCT, DESIGN_SHIP, thresholdFor, evaluate, screeningRequired, tpFromWind, hsFromWind, applicability, catalog };
