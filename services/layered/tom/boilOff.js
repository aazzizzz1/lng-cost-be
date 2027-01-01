'use strict';
/**
 * Laju penguapan (BOR, % kapasitas per hari) satu kapal untuk Layer 2. Urutannya sama dengan Layer 1 (marineFuelEngineService):
 * 1. Data kapal (Vessel.borPctDay) bila ada.
 * 2. Bila kosong: input bog_pct (fraksi per hari), bawaannya 0,15 %/hari untuk semua ukuran kapal.
 */
const DEFAULT_BOR_PCT = 0.15;

const filled = (x) => x != null && x !== '' && Number(x) >= 0;
const hasBor = (spec) => filled(spec?.borPctDay);

/** @param {number} [bogPct] params.bog_pct Layer 1, mis. 0,0015 */
const borPctDayOf = (spec, bogPct) => (hasBor(spec) ? Number(spec.borPctDay) : filled(bogPct) ? Number(bogPct) * 100 : DEFAULT_BOR_PCT);

module.exports = { borPctDayOf, hasBor, DEFAULT_BOR_PCT };
