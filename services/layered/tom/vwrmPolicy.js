'use strict';
/**
 * VWRM Rev.06 (koreksi v6) — Research Operating Limit (ROL) untuk pelayaran laut terbuka.
 *
 * Asal angka: memo "VWRM Rev.06 — Rekomendasi Operating Limit dan Keputusan untuk 39 LNGC" (profil P1–P6, Grade D).
 * Koreksi v6 hasil validasi terhadap referensi yang dikutip memo:
 *   K1  Profil ditentukan oleh LPP (bawaan), bukan kapasitas tangki. Seakeeping & indikator IMO MSC.1/Circ.1228 §4.2.2
 *       (0,04·L) berskala panjang kapal. Angka avoid Rev.06 sendiri ≈ 0,6 × 0,04·LPP (P2 2,0/3,2; P4 3,0/4,7; P5 3,5/5,9;
 *       P6 4,0/6,9), jadi pita LPP menjaga angka Rev.06 tetapi menghapus kontradiksi (mis. AMAN SENDAI LPP 124 m = P5
 *       sedangkan Norgas Innovation LPP 127 m = P4; Oizmendi LPP 78,7 m = P1 sedangkan Shinju Maru LPP 80,3 m = P2).
 *       Basis 'CAPACITY' tetap tersedia untuk mereproduksi Rev.06 apa adanya.
 *   K2  Kondisi acuan ITTC 7.5-02-07-02.8 Rev.02 / MEPC.1/Circ.796 (BF6: 12,6 m/s, Hs 3,0 m) dipakai untuk kecepatan
 *       turun, sedangkan Rev.06 menempatkan angin ≥ 21 kn sebagai AVOID. Opsi windAvoid = 'REVIEW_ONLY' membuat angin hanya
 *       memicu RESTRICTED (Z2) — Hs tetap memicu Z3.
 *   K3  Tabel "FP minimum crossing" Rev.06 §4 diuji terhadap batas kecuraman DNV-RP-C205 §3.5.4 (Sp ≤ 1/15 untuk
 *       Tp ≤ 8 s, 1/25 untuk Tp ≥ 15 s); baris yang melewati batas = kondisi laut yang tidak fisik.
 *   K4  Zona Z0–Z4 + UNKNOWN dan tabel keputusan §9 (IMO A.893(21) Annex §3.2.9): kapal tidak pernah berhenti di laut
 *       terbuka; bila tidak ada alternatif → CONTINGENCY (lanjut dengan kecepatan aman, dicatat sebagai disrupsi).
 */

const KN = 0.514444;

// Rev.06 §2.1 — Hs (m) dan angin (kn). anchor = baris BMKG yang dipakai sebagai pembanding (bukan batas resmi).
const PROFILES = {
  P1: { id: 'P1', label: 'Very small bunker', hsWarn: 1.0, hsAvoid: 1.5, windWarnKt: 11, windAvoidKt: 16, anchor: 'BMKG tongkang (>1,5 m, >16 kn)' },
  P2: { id: 'P2', label: 'Small coastal/bunker', hsWarn: 1.5, hsAvoid: 2.0, windWarnKt: 15, windAvoidKt: 21, anchor: 'antara BMKG tongkang dan ferry' },
  P3: { id: 'P3', label: 'Small LNGC', hsWarn: 2.0, hsAvoid: 2.5, windWarnKt: 15, windAvoidKt: 21, anchor: 'BMKG ferry (>2,5 m, >21 kn)' },
  P4: { id: 'P4', label: 'SSLNGC', hsWarn: 2.5, hsAvoid: 3.0, windWarnKt: 16, windAvoidKt: 21, anchor: 'antara BMKG ferry dan kargo' },
  P5: { id: 'P5', label: 'Medium LNGC', hsWarn: 3.0, hsAvoid: 3.5, windWarnKt: 21, windAvoidKt: 27, anchor: 'antara BMKG ferry dan kargo' },
  P6: { id: 'P6', label: 'Medium/large LNGC', hsWarn: 3.5, hsAvoid: 4.0, windWarnKt: 21, windAvoidKt: 27, anchor: 'BMKG kapal kargo/pesiar (>4 m, >27 kn)' },
};

// K1 — pita LPP (m). Batas pita dipilih agar seluruh LNGC database yang LPP-nya diketahui berada pada profil yang
// konsisten dengan 0,6 × 0,04·LPP. Grade D (keputusan metodologi), bukan dari standar.
const LPP_BANDS = [
  { max: 75, profile: 'P1' }, { max: 88, profile: 'P2' }, { max: 100, profile: 'P3' },
  { max: 130, profile: 'P4' }, { max: 170, profile: 'P5' }, { max: Infinity, profile: 'P6' },
];
// Rev.06 §3 (basis kapasitas, apa adanya)
const CAP_BANDS = [
  { max: 1000, profile: 'P1' }, { max: 5000, profile: 'P2' }, { max: 6000, profile: 'P3' },
  { max: 15000, profile: 'P4' }, { max: 30000, profile: 'P5' }, { max: Infinity, profile: 'P6' },
];

// Rev.06 §10 — skenario sensitivitas. S5 (calibrated vessel-specific) belum tersedia.
const SCENARIOS = {
  S0: { id: 'S0', label: 'Speed loss saja (kontrol)', limits: false },
  S1: { id: 'S1', label: 'Batas Hs umum 3 m', common: { hsWarn: 2.5, hsAvoid: 3.0 } },
  S2: { id: 'S2', label: 'Baseline P1–P6', delta: 0 },
  S3: { id: 'S3', label: 'Baseline − 0,5 m (konservatif)', delta: -0.5 },
  S4: { id: 'S4', label: 'Baseline + 0,5 m (longgar)', delta: 0.5 },
};

const ZONES = {
  Z0: 'NORMAL', Z1: 'DEGRADED', Z2: 'RESTRICTED', Z3: 'AVOID ROUTE', Z4: 'CONTINGENCY', UNKNOWN: 'DATA TIDAK ADA',
};

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** LPP kapal (m): field lpp/lbp, atau LOA / 1,05 (ditandai estimasi). */
function lppOf(vessel = {}) {
  const lpp = Number(vessel.lpp ?? vessel.lbp ?? vessel.LPP);
  if (lpp > 0) return { lpp, estimated: false };
  const loa = Number(vessel.loa ?? vessel.LOA);
  if (loa > 0) return { lpp: +(loa / 1.05).toFixed(1), estimated: true, from: 'LOA/1,05' };
  return { lpp: null, estimated: true };
}

/** Profil P1–P6 kapal. basis 'LPP' (koreksi K1) dengan fallback kapasitas bila LPP & LOA kosong. */
function profileFor(vessel = {}, { basis = 'LPP' } = {}) {
  const cap = Number(vessel.capacityM3) || 0;
  const L = lppOf(vessel);
  const capProfile = CAP_BANDS.find((b) => cap <= b.max).profile;
  let profileId, used;
  if (basis === 'LPP' && L.lpp) { profileId = LPP_BANDS.find((b) => L.lpp <= b.max).profile; used = L.estimated ? 'LOA' : 'LPP'; }
  else { profileId = capProfile; used = basis === 'LPP' ? 'CAPACITY_FALLBACK' : 'CAPACITY'; }
  const imoIndicatorHs = L.lpp ? +(0.04 * L.lpp).toFixed(2) : null; // MSC.1/Circ.1228 §4.2.2 (bukan batas aman)
  return {
    profileId, ...PROFILES[profileId], basis: used, lpp: L.lpp, lppEstimated: L.estimated, capacityM3: cap,
    rev06ProfileId: capProfile, changedFromRev06: profileId !== capProfile,
    imoIndicatorHs, avoidToImoRatio: imoIndicatorHs ? +(PROFILES[profileId].hsAvoid / imoIndicatorHs).toFixed(2) : null,
    grade: 'D', status: 'RESEARCH_OPERATING_LIMIT',
  };
}

/** Batas efektif untuk skenario. Mengembalikan null untuk S0 (tanpa batas). */
function limitsFor(profile, { scenario = 'S2', windAvoid = 'AVOID' } = {}) {
  const sc = SCENARIOS[scenario] || SCENARIOS.S2;
  if (sc.limits === false) return null;
  let hsWarn = profile.hsWarn, hsAvoid = profile.hsAvoid;
  if (sc.common) { hsWarn = sc.common.hsWarn; hsAvoid = sc.common.hsAvoid; }
  if (sc.delta) { hsWarn = Math.max(0.5, hsWarn + sc.delta); hsAvoid = Math.max(hsWarn + 0.25, hsAvoid + sc.delta); }
  return { hsWarn: +hsWarn.toFixed(2), hsAvoid: +hsAvoid.toFixed(2), windWarnKt: profile.windWarnKt, windAvoidKt: windAvoid === 'REVIEW_ONLY' ? null : profile.windAvoidKt, scenario: sc.id };
}

/**
 * Sumber batas Hs (v7): 'ROL' = profil Rev.06 (bawaan); 'HSMAX' = Hs maks rumus workbook per kapal (hindari = Hs maks,
 * waspada = 0,8·Hs maks; sensitivitas Grade D); 'MIN' = yang lebih ketat dari keduanya.
 */
function applyHsLimitSource(lim, hm, source = 'ROL') {
  if (!lim || source === 'ROL' || !hm || !isNum(hm.hsMaxM)) return lim ? { ...lim, hsSource: 'ROL' } : lim;
  const avoid = hm.hsMaxM, warn = +(0.8 * hm.hsMaxM).toFixed(2);
  if (source === 'HSMAX') return { ...lim, hsWarn: warn, hsAvoid: avoid, hsSource: 'HSMAX' };
  return { ...lim, hsWarn: Math.min(lim.hsWarn, warn), hsAvoid: Math.min(lim.hsAvoid, avoid), hsSource: lim.hsAvoid <= avoid ? 'ROL' : 'HSMAX' };
}

/**
 * Zona untuk satu titik (Rev.06 §6.1, komparator ≥, logika OR). speedLossFrac dipakai untuk Z0 vs Z1.
 * hard = hard constraint terverifikasi gagal (Z3 walau Hs rendah).
 */
function zoneOf({ hs, windKt, lim, speedLossFrac = 0, hard = false }) {
  if (!isNum(hs) || !isNum(windKt)) return 'UNKNOWN';
  if (hard) return 'Z3';
  if (lim) {
    if (hs >= lim.hsAvoid || (lim.windAvoidKt != null && windKt >= lim.windAvoidKt)) return 'Z3';
    if (hs >= lim.hsWarn || windKt >= lim.windWarnKt) return 'Z2';
  }
  return speedLossFrac > 0.02 ? 'Z1' : 'Z0';
}

// ── K3: batas kecuraman gelombang DNV-RP-C205 §3.5.4 ──
const G = 9.81;
function steepnessLimit(tp) { // Sp = 2πHs/(g Tp²)
  if (tp <= 8) return 1 / 15;
  if (tp >= 15) return 1 / 25;
  return 1 / 15 + ((tp - 8) / 7) * (1 / 25 - 1 / 15);
}
const maxPhysicalHs = (tp) => +(steepnessLimit(tp) * G * tp * tp / (2 * Math.PI)).toFixed(2);
const wavelengthM = (tp) => +(G * tp * tp / (2 * Math.PI)).toFixed(1);

// Rev.06 §4 — FP minimum crossing (screening Jensen, Cb asumsi) — diuji kelayakan fisiknya.
const REV06_FP_TABLE = [
  ['Oizmendi', 6.15, 7, 45, 78.68], ['Shinju Maru No. 2', 4.99, 9, 0, 80.3], ['KAGUYA', 6.58, 9, 0, 76.2], ['Coralius', 6.37, 9, 45, 90.44],
  ['Coral Methane', 6.88, 11, 0, 111.2], ['Avenir Accolade', 6.19, 9, 45, 118.35], ['Coral Energice', 6.38, 5, 90, 155], ['Saga Dawn', 5.4, 5, 90, 184.8],
  ['Dapeng Princess', 4.07, 5, 90, 234.5], ['Prima Concord', 3.04, 5, 90, 266], ['SC Serenity', 2.97, 5, 90, 268.8], ['Danaputri 1', 2.95, 5, 90, 270],
  ['LNG Noble', 2.81, 5, 90, 275], ['Marvel Pelican', 2.51, 5, 90, 286], ['Greenergy Ocean', 2.39, 5, 90, 291], ['Clean Resolution', 2.27, 5, 90, 294.6],
  ['Mozah reference', 1.35, 5, 90, 332],
];
function validateFpTable() {
  return REV06_FP_TABLE.map(([vessel, hs, tp, heading, lpp]) => {
    const hsMax = maxPhysicalHs(tp);
    const lambda = wavelengthM(tp);
    const physical = hs <= hsMax;
    return {
      vessel, hs, tp, heading, lpp, hsMaxPhysical: hsMax, wavelengthM: lambda, lambdaOverL: +(lambda / lpp).toFixed(2),
      physical, verdict: physical ? (lambda / lpp < 0.2 ? 'FISIK, tetapi λ/L < 0,2 — respons heave/pitch kecil, hasil bergantung kriteria' : 'FISIK — layak sebagai MOTION_REVIEW') : 'TIDAK FISIK — melewati batas kecuraman',
    };
  });
}

/** Ringkasan temuan validasi Rev.06 untuk UI (rujukan + halaman bila ada). */
const FINDINGS = [
  { id: 'K1', severity: 'FAIL', title: 'Profil berbasis kapasitas tidak konsisten dengan panjang kapal', fix: 'Profil memakai pita LPP (bawaan v6); basis kapasitas tetap tersedia sebagai pembanding.', refs: ['IMO MSC.1/Circ.1228 Annex §4.2.2 (0,04·L)'] },
  { id: 'K2', severity: 'WARN', title: 'Batas angin AVOID (16–21 kn) di bawah kondisi acuan ITTC/IMO BF6 (24,5 kn, Hs 3,0 m)', fix: 'Opsi "angin hanya RESTRICTED" untuk uji sensitivitas; Hs tetap memicu AVOID.', refs: ['ITTC 7.5-02-07-02.8 Rev.02 (2024) pers. 2–3', 'IMO MEPC.1/Circ.796 Tabel 2.1'] },
  { id: 'K3', severity: 'FAIL', title: '8 dari 17 baris "FP minimum crossing" melewati batas kecuraman gelombang', fix: 'Baris tidak fisik ditandai dan tidak dipakai; FP motion hanya MOTION_REVIEW.', refs: ['DNV-RP-C205 (2010) §3.5.4'] },
  { id: 'K4', severity: 'INFO', title: 'Kriteria FP NORDFORSK 0,275 g → 0,05 g membuat kapal besar tampak lebih lemah', fix: 'Ditampilkan sebagai catatan; perlu evaluasi pada rentang λ/L yang relevan.', refs: ['Zu, Garme & Rosén (2024) Ocean Eng., Tabel 4'] },
  { id: 'K5', severity: 'INFO', title: 'Matriks BMKG = peringatan risiko publik, komparator ">"; Rev.06 memakai "≥"', fix: 'Dipertahankan sebagai Grade D (konvensi konservatif), diberi label.', refs: ['BMKG via Antara (8 Sep 2026)'] },
  { id: 'K6', severity: 'INFO', title: 'Data kecil: Mozah 266.000 m³ (bukan 260.000); rentang Cb Rev.05 0,60–0,80 terlalu sempit (Oizmendi Cb 0,876)', fix: 'Catatan untuk database & Rev.05.', refs: [] },
  { id: 'OK', severity: 'OK', title: 'ROL vs VOL, zona Z0–Z4 + UNKNOWN, tabel keputusan §9, larangan speed = 0, skenario S0–S4', fix: 'Diimplementasikan.', refs: ['IMO A.893(21) Annex §3.2.9', 'IMO MSC.1/Circ.1627 Bab 4'] },
];

function catalog() {
  return {
    profiles: Object.values(PROFILES), lppBands: LPP_BANDS.map((b) => ({ ...b, max: Number.isFinite(b.max) ? b.max : null })),
    capBands: CAP_BANDS.map((b) => ({ ...b, max: Number.isFinite(b.max) ? b.max : null })), scenarios: Object.values(SCENARIOS), zones: ZONES,
    fpValidation: validateFpTable(), findings: FINDINGS,
    references: [
      { id: 'R1', title: 'ITTC 7.5-02-07-02.8 Rev.02 (2024) — Weather factor fw', url: 'https://www.ittc.info/media/11900/75-02-07-028.pdf', use: 'Speed loss pada daya konstan (zona Z1)' },
      { id: 'R1b', title: 'IMO MEPC.1/Circ.796 — kondisi acuan BF6', url: 'https://wwwcdn.imo.org/localresources/en/OurWork/Environment/Documents/Circ-796.pdf', use: 'Angin 12,6 m/s, Hs 3,0 m, T 6,7 s' },
      { id: 'R2', title: 'BMKG — ambang risiko pelayaran per jenis kapal', url: 'https://jogja.antaranews.com/berita/852708/bmkg-nelayan-dan-kapal-penyeberangan-waspadai-risiko-pelayaran', use: 'Anchor Grade D P1–P6' },
      { id: 'R3', title: 'IMO MSC.1/Circ.1228 (2007)', url: null, use: 'Indikator 0,04·L (§4.2.2), bukan batas aman' },
      { id: 'R4', title: 'Zu, Garme & Rosén (2024) Seakeeping criteria revisited', url: 'https://doi.org/10.1016/j.oceaneng.2024.116785', use: 'Kriteria NORDFORSK 1987' },
      { id: 'R5', title: 'IMO MSC.1/Circ.1627 (2020)', url: 'https://ww2.eagle.org/content/dam/eagle/regulatory-news/2021/MSC102/MSC1-Circ1627.pdf', use: 'Operational measures (Bab 4) — vessel-specific' },
      { id: 'R7', title: 'IMO Res. A.893(21) Guidelines for voyage planning', url: 'https://fms.maritime.edu:8452/assets/images/IMO_Resolution_A.893(21).pdf', use: 'Contingency (Annex §3.2.9)' },
      { id: 'R8', title: 'DNV-RP-C205 (2010) Environmental conditions and loads', url: 'https://home.hvl.no/ansatte/gste/ftp/MarinLab_files/Litteratur/DNV/rp-c205.pdf', use: 'Batas kecuraman §3.5.4' },
    ],
  };
}

module.exports = { applyHsLimitSource, PROFILES, LPP_BANDS, CAP_BANDS, SCENARIOS, ZONES, KN, lppOf, profileFor, limitsFor, zoneOf, steepnessLimit, maxPhysicalHs, wavelengthM, validateFpTable, FINDINGS, catalog };
