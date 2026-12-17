'use strict';
/**
 * "Hs maks LNGC — rumus sederhana" (workbook Hs_Max_LNGC_Rumus_Sederhana.xlsx) + validasi v7.
 *
 *   Hs DEPAN   = a · Lpp^b                       (a = 0,74; b = 0,41) — kurva empiris, sumber tidak disebut
 *   Tn (oleng) = 2 · C · B / √GM                 IS Code 2008 (MSC.267(85)) Part A §2.3.4, kriteria cuaca
 *               C = 0,373 + 0,023·B/T − 0,043·L/100
 *   Hs SAMPING = c · Tn²                         (c = 0,03 ≈ 0,9/30) — klaim "gelombang sepanjang Tn muncul pada Hs ≈ Tn²/30"
 *   Hs MAKS    = min(Hs DEPAN, Hs SAMPING)
 *   GM kosong → 0,08·B; Lpp kosong → 0,96·LOA
 *
 * Validasi (v7):
 *   V1 Aritmetika workbook benar; selisih vs kolom "metode detail" rata-rata ≈ 0, RMSE ≈ 0,39 m — tetapi a, b dan c
 *      dikalibrasi ke kolom yang sama (sirkular), dan metode detailnya tidak disebut.
 *   V2 Hs/Tn² = 1/30 setara kecuraman Sp = 2π/(30g) ≈ 1/47 (laut cukup landai). Itu BUKAN kriteria DNV-RP-C205: DNV §3.5.4
 *      memberi kecuraman MAKSIMUM 1/15 (Tp ≤ 8 s) → Hs ≈ Tp²/9,6. Swell dengan Tp ≈ Tn dapat datang dengan Hs jauh lebih
 *      kecil dari Tn²/30 (mis. swell Samudra Hindia Tp 12–16 s, Hs 1–2 m), jadi "Hs SAMPING" bukan batas aman.
 *      Resonansi oleng ditentukan PERIODE (Te ≈ Tn sinkron, Te ≈ Tn/2 parametrik — MSC.1/Circ.1228 §4.2.3), bukan Hs.
 *   V3 Semua GM diasumsikan 0,08·B; Hs SAMPING (yang menentukan Hs MAKS untuk 17 dari 39 kapal) sangat sensitif:
 *      Oizmendi GM 0,05B → 6,4 m; 0,08B → 4,0 m; 0,12B → 2,7 m. GM LNGC juga berubah antara laden & ballast.
 *   V4 Hs MAKS kapal kecil di atas indikator IMO 0,04·L (Oizmendi 4,0 m > 3,15 m) dan 1,5–2× batas ROL Rev.06 —
 *      nilainya lebih dekat ke batas bertahan (survival) daripada batas operasi rute.
 * Pemakaian di v7: Hs MAKS disimpan/dihitung sebagai "Hs respons indikatif (Grade D)". Di VWRM dapat dipilih sebagai
 * sumber batas (sensitivitas) atau dipakai sebagai min(ROL, Hs MAKS). Tn disimpan untuk pemeriksaan resonansi bila
 * Copernicus VTPK/VMDR tersedia.
 */

const COEF = { a: 0.74, b: 0.41, c: 0.03, gmFactor: 0.08, lppFactor: 0.96 };
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const num = (v) => (v == null || v === '' ? null : Number(v));

function rollPeriod({ B, T, L, GM }) {
  const C = 0.373 + 0.023 * (B / T) - 0.043 * (L / 100);
  return { C, Tn: (2 * C * B) / Math.sqrt(GM) };
}

/**
 * @param vessel { lpp, loa, breadth, draft, gm?, hsMaxM?, rollPeriodS? }  (field Vessel Prisma)
 * @returns { hsMaxM, hsHeadM, hsBeamM, rollPeriodS, governing, inputs, flags, sensitivity, source, grade } | null
 */
function vesselHsMax(vessel = {}, coef = COEF) {
  const loa = num(vessel.loa), lppIn = num(vessel.lpp ?? vessel.lbp);
  const B = num(vessel.breadth ?? vessel.beam), T = num(vessel.draft);
  const gmIn = num(vessel.gm ?? vessel.gmM);
  const L = lppIn || (loa ? loa * coef.lppFactor : null);
  // Nilai di database (kolom Vessel.hsMaxM) didahulukan bila ada
  const dbHs = num(vessel.hsMaxM);
  if (!L || !B || !T) {
    if (isNum(dbHs)) return { hsMaxM: dbHs, source: 'DATABASE', grade: 'D', flags: ['Dimensi tidak lengkap; memakai Vessel.hsMaxM'], rollPeriodS: num(vessel.rollPeriodS) };
    return null;
  }
  const GM = gmIn || coef.gmFactor * B;
  const { C, Tn } = rollPeriod({ B, T, L, GM });
  const hsHead = coef.a * Math.pow(L, coef.b);
  const hsBeam = coef.c * Tn * Tn;
  const hsMax = Math.min(hsHead, hsBeam);
  const imo = 0.04 * L;
  const sens = [0.05, 0.08, 0.12].map((f) => { const t = rollPeriod({ B, T, L, GM: f * B }).Tn; return { gmFactor: f, rollPeriodS: +t.toFixed(1), hsBeamM: +(coef.c * t * t).toFixed(2), hsMaxM: +Math.min(hsHead, coef.c * t * t).toFixed(2) }; });
  const flags = [];
  if (!gmIn) flags.push('GM diasumsikan 0,08·B (isi GM dari T&S booklet)');
  if (!lppIn) flags.push('Lpp = 0,96·LOA');
  if (hsMax > imo) flags.push(`Hs maks ${hsMax.toFixed(2)} m > indikator IMO 0,04·L ${imo.toFixed(2)} m`);
  if (hsBeam <= hsHead) flags.push('Ditentukan Hs SAMPING (periode oleng) — sensitif terhadap GM; resonansi sebenarnya bergantung Tp, bukan Hs');
  return {
    hsMaxM: +(isNum(dbHs) ? dbHs : hsMax).toFixed(2), formulaHsMaxM: +hsMax.toFixed(2), hsHeadM: +hsHead.toFixed(2), hsBeamM: +hsBeam.toFixed(2),
    rollPeriodS: +Tn.toFixed(1), rollC: +C.toFixed(3), governing: hsBeam <= hsHead ? 'SAMPING' : 'DEPAN', imoIndicatorM: +imo.toFixed(2),
    inputs: { L: +L.toFixed(2), B, T, GM: +GM.toFixed(2), gmAssumed: !gmIn, lppAssumed: !lppIn },
    sensitivity: sens, source: isNum(dbHs) ? (vessel.hsMaxSource || 'DATABASE') : 'FORMULA', grade: 'D', flags,
  };
}

/**
 * Pemeriksaan resonansi oleng (MSC.1/Circ.1228 §4.2.3) — butuh Tp (Copernicus VTPK) dan, untuk Te, arah (VMDR).
 * Tanpa arah: dianggap gelombang dari samping (Te = Tp).
 */
function rollResonance({ tp, tn, speedKt = 0, relHeadingDeg = 90 }) {
  if (!isNum(tp) || !isNum(tn)) return { status: 'NO_TP_DATA' };
  const alpha = (relHeadingDeg * Math.PI) / 180;
  const te = Math.abs((3 * tp * tp) / (3 * tp + speedKt * Math.cos(alpha))); // TE = 3Tw²/(3Tw + V cos α), V kn (Circ.1228 Annex)
  const r = te / tn;
  if (Math.abs(r - 1) <= 0.2) return { status: 'SYNCHRONOUS_ROLL_REVIEW', te: +te.toFixed(1), ratio: +r.toFixed(2) };
  if (Math.abs(r - 0.5) <= 0.1) return { status: 'PARAMETRIC_ROLL_REVIEW', te: +te.toFixed(1), ratio: +r.toFixed(2) };
  return { status: 'OK', te: +te.toFixed(1), ratio: +r.toFixed(2) };
}

const VALIDATION = [
  { id: 'V1', severity: 'WARN', title: 'Aritmetika benar, tetapi kalibrasi sirkular', text: 'Rata-rata selisih ≈ 0 dan RMSE 0,39 m dihitung terhadap kolom "metode detail" yang juga dipakai untuk menyetel a, b, c; metode detailnya tidak disebut.' },
  { id: 'V2', severity: 'FAIL', title: '"Hs SAMPING = 0,03·Tn²" bukan kriteria DNV dan bukan batas aman', text: 'Tn²/30 setara kecuraman ≈ 1/47. DNV-RP-C205 §3.5.4 memberi kecuraman maksimum 1/15 (Hs ≈ Tp²/9,6). Swell dengan Tp ≈ Tn bisa datang dengan Hs kecil; resonansi ditentukan periode (MSC.1/Circ.1228 §4.2.3).' },
  { id: 'V3', severity: 'WARN', title: 'GM diasumsikan 0,08·B untuk semua kapal', text: 'Hs SAMPING menentukan Hs maks 17 dari 39 kapal dan berubah 2,7–6,4 m untuk GM 0,05–0,12·B (Oizmendi).' },
  { id: 'V4', severity: 'WARN', title: 'Nilai lebih dekat batas bertahan daripada batas operasi', text: 'Hs maks kapal kecil di atas indikator IMO 0,04·L dan 1,5–2× batas ROL Rev.06; Oizmendi (freeboard musim panas 1,08 m) mendapat 4,0 m.' },
  { id: 'OK', severity: 'OK', title: 'Rumus periode oleng IS Code dipakai dengan benar', text: 'Tn = 2CB/√GM dengan C = 0,373 + 0,023·B/T − 0,043·L/100 (MSC.267(85) Part A §2.3.4). Tn berguna untuk cek resonansi bila Tp Copernicus (VTPK) disimpan.' },
];

module.exports = { COEF, vesselHsMax, rollPeriod, rollResonance, VALIDATION };
