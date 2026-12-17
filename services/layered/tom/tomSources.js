'use strict';
/**
 * Registri dokumen sumber TOM + validasi angka kode terhadap dokumen.
 *
 * Setiap angka batas di tomLimits.js diberi rujukan (dokumen, pasal, halaman PDF). Halaman = nomor "Pagina X of N"
 * pada booklet Toscana dan nomor halaman cetak pada OCIMF (keduanya sama dengan indeks halaman PDF).
 * validateLimits() membandingkan batas yang SEDANG dipakai engine (termasuk override tabel TomOperationalLimit)
 * dengan angka dokumen, sehingga UI dapat menampilkan MATCH / BERBEDA / PROXY per sel.
 */

const DOCS = {
  DHAMRA_TIB_R8: {
    id: 'DHAMRA_TIB_R8', short: 'Dhamra TIB Rev.8', title: 'Dhamra LNG Terminal — Terminal Information Booklet', revision: 'Rev.8',
    publisher: 'Dhamra LNG Terminal Pvt Ltd', usedFor: 'Profil FIX-D (fixed jetty): batas berthing, angin bertahap 23/25 · 28/30 · 30/32 · 33/35 kn',
    status: 'DIPAKAI', verified: 'Diverifikasi pada sesi sebelumnya (dokumen tidak dilampirkan ulang)',
  },
  TOSCANA_SSLNG_R01: {
    id: 'TOSCANA_SSLNG_R01', short: 'Toscana SSLNG Rev.01', revision: 'Rev.01', date: '2025-10-29', pages: 129,
    code: 'GU-O&M Marine-07', title: 'FSRU Toscana — SSLNG Terminal Regulations and Information Booklet for LNG Carriers Calling at Terminal',
    publisher: 'OLT Offshore LNG Toscana S.p.A.', usedFor: 'Profil SBS-S (selang cryogenic), aturan arah SSLNG, domain kapal 5.000–9.000 m³',
    status: 'DIPAKAI', verified: 'Diverifikasi halaman per halaman',
  },
  TOSCANA_CONV_R25: {
    id: 'TOSCANA_CONV_R25', short: 'Toscana Conventional Rev.25', revision: 'Rev.25', date: '2025-10-29', pages: 118,
    code: 'GU-O&M Marine-02', title: 'FSRU Toscana — Terminal Regulations and Information Booklet for LNG Carriers Calling at Terminal',
    publisher: 'OLT Offshore LNG Toscana S.p.A.', usedFor: 'Profil SBS-L dan SBS-L-R (loading arm), batas dimensi kapal',
    status: 'DIPAKAI', verified: 'Diverifikasi halaman per halaman (sebelumnya salah dilabel Rev.26)',
  },
  LIVORNO_ORD_185_2025: {
    id: 'LIVORNO_ORD_185_2025', short: 'Ordinanza Livorno 185/2025', revision: '185/2025', publisher: 'Capitaneria di Porto di Livorno',
    usedFor: 'Domain kapasitas Toscana conventional 65.000–180.000 m³ (Art.5), basis angin 1 jam (Art.11)', status: 'DIPAKAI',
    verified: 'Diverifikasi pada sesi sebelumnya (dokumen tidak dilampirkan ulang)',
  },
  OCIMF_STS_MLG_2022: {
    id: 'OCIMF_STS_MLG_2022', short: 'OCIMF STS Mooring Load Guide 2022', revision: '2022', pages: 86,
    title: 'Mooring Load Analysis during Ship to Ship Transfer Operations', publisher: 'OCIMF / HR Wallingford',
    usedFor: 'TOM-2: pemeriksaan Hs × Tp × arah gelombang (LNGC–LNGC), WLL tali 55%/50% MBL, proxy Tp dari angin & fetch',
    status: 'DIPAKAI (TOM-2, indikatif)', verified: 'Diverifikasi halaman per halaman',
  },
};

/** Kutipan per pasal. page = halaman PDF. */
const CLAUSES = {
  SSLNG_2_3: { doc: 'TOSCANA_SSLNG_R01', section: '§2.3 Berth N°2 port side approval parameters', pages: [11, 12, 13], text: 'Kapal 5.000–9.000 m³; LOA 95–120 m; freeboard maks 4,5 m; twin engine/propeller/rudder + bow thruster; studi desain berbasis 5.000 dan 7.500 m³; di luar rentang perlu studi hidrodinamika tambahan.' },
  SSLNG_2_4: { doc: 'TOSCANA_SSLNG_R01', section: '§2.4 Environmental conditions', pages: [14], text: 'Prakiraan cuaca dua kali sehari bersifat indikatif; swell signifikan setelah angin SW kuat (±2 hari).' },
  SSLNG_3_6: { doc: 'TOSCANA_SSLNG_R01', section: '§3.6 SSLNG berthing/un-berthing criteria', pages: [23, 24], text: 'Mooring & sambung selang: angin 7,5 m/s, Hs 1,0 m, Tp 7 s, arus 0,5 m/s. Henti transfer & lepas selang: 10 m/s, 1,25 m, 7,3 s, 0,5 m/s. Arrival: angin & arus collinear, offset gelombang ≤ 60°. Departure: offset angin–gelombang ≤ 30°. Visibility > 500 m. Efek gabungan semua parameter; penyimpangan via Compatibility Study.' },
  SSLNG_10_6: { doc: 'TOSCANA_SSLNG_R01', section: '§10.6 Resumption of operations', pages: [44], text: 'Operasi dilanjutkan hanya bila aman dan diizinkan otoritas maritim + persetujuan Terminal Manager & Master.' },
  SSLNG_ATT_11_7: { tag: 'Att.11.7', doc: 'TOSCANA_SSLNG_R01', section: 'Att.11.7 SSLNG adverse weather – terminal operating policy', pages: [92, 93], text: 'Di atas batas: berthing ditunda (bila sudah sandar → extra vigilance); discharge dihentikan → siap unberthing (drain, purge, disconnect hose).' },
  CONV_2_3: { doc: 'TOSCANA_CONV_R25', section: '§2.3 Berth approval parameters', pages: [11, 12], text: 'Displacement datang maks 140.000 t; LOA maks 310 m; beam maks 54 m; draft & depth ditentukan envelope loading arm.' },
  CONV_3_6: { doc: 'TOSCANA_CONV_R25', section: '§3.6 Berthing/un-berthing criteria', pages: [22, 23], text: 'Mooring & sambung arm: 7,5 m/s, Hs 1,5 m, Tp 7,5 s, 0,5 m/s. Henti transfer & lepas arm: 15 m/s, 2,5 m, 8,5 s, 0,5 m/s; untuk kapal tertentu (tinggi manifold saat departure/ballast) diturunkan ke Hs 2,0 m, Tp 8,0 s.' },
  CONV_10_6: { doc: 'TOSCANA_CONV_R25', section: '§10.6 Resumption of operations', pages: [43], text: 'Operasi dilanjutkan hanya bila aman dan diizinkan.' },
  CONV_ATT_11_7: { tag: 'Att.11.7', doc: 'TOSCANA_CONV_R25', section: 'Att.11.7 Adverse weather – terminal operating policy', pages: [92, 93], text: 'Urutan: berthing ditunda → discharge dihentikan → siap unberthing (pilot, drain, purge, disconnect arm).' },
  DHAMRA_6_10: { doc: 'DHAMRA_TIB_R8', section: '§6.10 Weather limits', pages: [35], text: 'Batas berthing & angin bertahap FIX-D.' },
  LIVORNO_ART5: { doc: 'LIVORNO_ORD_185_2025', section: 'Art.5', pages: [], text: 'Kapal conventional 65.000–180.000 m³.' },
  OCIMF_2_1: { doc: 'OCIMF_STS_MLG_2022', section: '§2.1 Underlying principles', pages: [8, 9], text: 'Analisis dinamis diperlukan bila Hs > ~0,5 m & Tp > ~6 s (atau Hs > ~0,2 m & Tp > ~14 s). WLL = 55% MBL tali baja, 50% MBL tali sintetis (MEG4). Ambang bersifat indikatif.' },
  OCIMF_T21_22: { tag: 'Tabel 2.1–2.2', doc: 'OCIMF_STS_MLG_2022', section: 'Tabel 2.1 & 2.2', pages: [10], text: 'Hs dan Tp indikatif dari kecepatan angin & fetch (angin steady ≥ 2–3 jam).' },
  OCIMF_3_1: { doc: 'OCIMF_STS_MLG_2022', section: '§3.1 Generic findings', pages: [11], text: 'Tp makin panjang → ambang Hs turun; hindari gelombang dari samping; tali kapal kecil (daughter) melewati WLL lebih dulu.' },
  OCIMF_3_3: { tag: 'Tabel 3.1b', doc: 'OCIMF_STS_MLG_2022', section: '§3.3 Design ship characteristics (Tabel 3.1b)', pages: [14], text: 'LNGC desain 174.000 m³: LOA 295 m, beam 46,4 m, draft 11,5/9,4 m.' },
  OCIMF_CFG_23_24: { tag: 'Konf. 23–24', doc: 'OCIMF_STS_MLG_2022', section: 'Konfigurasi 23–24 LNGC–LNGC', pages: [70, 71, 72, 73, 74], text: 'Tabel ambang Hs per arah (0–315°) × Tp (7–15 s) untuk 23a/23b/24a/24b.' },
};

/**
 * Angka dokumen per profil × limit set × parameter (dipakai validasi). Hanya nilai yang tertulis eksplisit di dokumen.
 */
const DOC_VALUES = {
  SBS_S: {
    BERTHING_START: { clause: 'SSLNG_3_6', values: { wind: 7.5, hs: 1.0, tp: 7, current: 0.5, visibility: 500 } },
    CONNECTION_START: { clause: 'SSLNG_3_6', values: { wind: 7.5, hs: 1.0, tp: 7, current: 0.5 } },
    CARGO_CESSATION: { clause: 'SSLNG_3_6', values: { wind: 10.0, hs: 1.25, tp: 7.3, current: 0.5 } },
    DEPARTURE: { clause: 'SSLNG_3_6', values: { wind: 10.0, hs: 1.25, current: 0.5 }, note: 'Dokumen memberi batas "cessation & disconnection"; dipakai juga sebagai batas unmooring.' },
  },
  SBS_L: {
    BERTHING_START: { clause: 'CONV_3_6', values: { wind: 7.5, hs: 1.5, tp: 7.5, current: 0.5, visibility: 500 } },
    CONNECTION_START: { clause: 'CONV_3_6', values: { wind: 7.5, hs: 1.5, tp: 7.5, current: 0.5 } },
    CARGO_CESSATION: { clause: 'CONV_3_6', values: { wind: 15.0, hs: 2.5, tp: 8.5, current: 0.5 } },
    DEPARTURE: { clause: 'CONV_3_6', values: { wind: 15.0, hs: 2.5, current: 0.5 }, note: 'Batas cessation & disconnection dipakai sebagai batas unmooring.' },
  },
  SBS_L_R: {
    BERTHING_START: { clause: 'CONV_3_6', values: { wind: 7.5, hs: 1.5, tp: 7.5, current: 0.5, visibility: 500 } },
    CONNECTION_START: { clause: 'CONV_3_6', values: { wind: 7.5, hs: 1.5, tp: 7.5, current: 0.5 } },
    CARGO_CESSATION: { clause: 'CONV_3_6', values: { wind: 15.0, hs: 2.0, tp: 8.0, current: 0.5 } },
    DEPARTURE: { clause: 'CONV_3_6', values: { wind: 15.0, hs: 2.0, current: 0.5 }, note: 'Catatan (*) §3.6: Hs departure (ballast) diturunkan ke 2,0 m untuk kapal tertentu.' },
  },
  FIX_D: {
    // Hanya angka angin bertahap yang divalidasi; Hs/Tp/arus FIX-D tidak dilampirkan ulang di sesi ini.
    BERTHING_START: { clause: 'DHAMRA_6_10', values: { wind: 12.86 } },
    CARGO_CESSATION: { clause: 'DHAMRA_6_10', values: { wind: 15.43 } },
    DEPARTURE: { clause: 'DHAMRA_6_10', values: { wind: 18.01 } },
  },
};

/** Rujukan record → kutipan (dipakai tomLimits.rec dan UI). */
function clauseRef(key) {
  const c = CLAUSES[key];
  if (!c) return null;
  const d = DOCS[c.doc];
  return { key, doc: c.doc, docShort: d.short, section: c.section, pages: c.pages, label: `${d.short} ${c.tag || c.section.split(' ')[0]}${c.pages.length ? ` hlm. ${c.pages.length > 1 ? `${c.pages[0]}–${c.pages[c.pages.length - 1]}` : c.pages[0]}` : ''}` };
}

const EPS = 0.011;
/**
 * Bandingkan batas aktif engine dengan angka dokumen.
 * @param {(profileId, setName) => record[]} getLimitSet
 * @returns {{ rows, summary }}
 */
function validateLimits(getLimitSet) {
  const rows = [];
  for (const [profileId, sets] of Object.entries(DOC_VALUES)) {
    for (const [setName, spec] of Object.entries(sets)) {
      const recs = getLimitSet(profileId, setName) || [];
      for (const [param, docVal] of Object.entries(spec.values)) {
        const r = recs.find((x) => x.parameter_id === param);
        const codeVal = r ? (r.threshold ?? r.research_fallback?.threshold ?? null) : null;
        const method = r?.limit_method || 'MISSING';
        let status;
        if (codeVal == null) status = 'TIDAK_ADA';
        else if (Math.abs(codeVal - docVal) <= EPS) status = method === 'PROCEDURAL' ? 'SESUAI' : 'SESUAI_PROXY';
        else status = 'BERBEDA';
        rows.push({ profileId, limitSet: setName, parameter: param, codeValue: codeVal, docValue: docVal, method, status, ref: clauseRef(spec.clause), note: spec.note || null });
      }
    }
  }
  const count = (s) => rows.filter((r) => r.status === s).length;
  return { rows, summary: { total: rows.length, sesuai: count('SESUAI'), sesuaiProxy: count('SESUAI_PROXY'), berbeda: count('BERBEDA'), tidakAda: count('TIDAK_ADA') } };
}

/** Catatan revisi yang diterapkan dari dokumen (ditampilkan di UI). */
const REVISIONS = [
  { id: 'R1', title: 'Label sumber SBS-L/SBS-L-R: Rev.26 → Rev.25 (29/10/2025)', clause: 'CONV_3_6', effect: 'Hanya label; angka tetap (sudah sama dengan Rev.25).' },
  { id: 'R2', title: 'Hs departure SBS-L-R menjadi PROSEDURAL 2,0 m', clause: 'CONV_3_6', effect: 'Sebelumnya UNKNOWN + fallback 2,0 m (grade D); sekarang mengacu catatan (*) §3.6.' },
  { id: 'R3', title: 'Domain kapal SSLNG 5.000–9.000 m³, LOA 95–120 m', clause: 'SSLNG_2_3', effect: 'Kapal di luar rentang yang memakai SBS-S ditandai OUTSIDE_REFERENCE_DOMAIN (compatibility belum ada).' },
  { id: 'R4', title: 'Domain conventional: LOA ≤ 310 m, beam ≤ 54 m, displacement ≤ 140.000 t', clause: 'CONV_2_3', effect: 'Dimensi diperiksa per kapal dan ditampilkan; kapasitas 65–180k m³ dari Ordinanza 185/2025 Art.5.' },
  { id: 'R5', title: 'Pemeriksaan OCIMF Hs × Tp × arah (TOM-2)', clause: 'OCIMF_CFG_23_24', effect: 'Jam dengan Hs di atas ambang OCIMF dicatat (ADVISORY) atau menghentikan transfer (STOP).' },
  { id: 'R6', title: 'WLL tali tambat 55% MBL (baja) / 50% MBL (sintetis)', clause: 'OCIMF_2_1', effect: 'Proxy beban tali TOM-2 memakai jenis tali kapal (bawaan sintetis 50%).' },
  { id: 'R7', title: 'Proxy Tp dari angin & fetch (opsional)', clause: 'OCIMF_T21_22', effect: 'Alternatif Tp = 5√Hs bila data Tp kosong.' },
];

function sourceReport(getLimitSet) {
  return {
    documents: Object.values(DOCS),
    clauses: Object.fromEntries(Object.keys(CLAUSES).map((k) => [k, { ...CLAUSES[k], ...clauseRef(k) }])),
    revisions: REVISIONS.map((r) => ({ ...r, ref: clauseRef(r.clause) })),
    validation: validateLimits(getLimitSet),
  };
}

module.exports = { DOCS, CLAUSES, DOC_VALUES, REVISIONS, clauseRef, validateLimits, sourceReport };
