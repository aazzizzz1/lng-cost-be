'use strict';
/**
 * Laju penguapan (BOR, % kapasitas per hari) satu kapal untuk Layer 2.
 * 1. Data kapal (Vessel.borPctDay) bila ada, sama dengan Layer 1.
 * 2. Bila kosong: 0,15 × (40.000 / kapasitas)^(1/3) untuk kapal < 40.000 m³ (maks. 0,6), dan 0,15 untuk kapal lebih besar.
 *    Ini pola katalog LNGC Layer 1 (data_lngc_2022.json): 24 dari 25 kapal < 40.000 m³ tepat mengikuti rumus tersebut.
 *    Alasan fisiknya: panas masuk sebanding luas tangki, isi sebanding volume, jadi tangki kecil menguap lebih cepat.
 * Sumber rentang angka: docs/LAYER2_LOGIKA.md §6.
 */
const BASE_PCT = 0.15, BASE_M3 = 40000, MAX_PCT = 0.6;

const hasBor = (spec) => spec?.borPctDay != null && spec.borPctDay !== '' && Number(spec.borPctDay) >= 0;

function estimateBorPctDay(capacityM3) {
  const cap = Number(capacityM3);
  return cap > 0 && cap < BASE_M3 ? Math.min(MAX_PCT, BASE_PCT * (BASE_M3 / cap) ** (1 / 3)) : BASE_PCT;
}

const borPctDayOf = (spec) => (hasBor(spec) ? Number(spec.borPctDay) : estimateBorPctDay(spec?.capacityM3));

module.exports = { borPctDayOf, estimateBorPctDay, hasBor };
