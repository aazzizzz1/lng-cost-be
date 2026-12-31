'use strict';
/**
 * Satuan demand. Input pengguna (`body.demand[lokasi]`) selalu MMSCFD, sama dengan engine Layer 1:
 *   BBTUD = MMSCFD × GHV (BTU/SCF) / 1000
 * GHV = params.heating_value bila diisi pengguna, selain itu GHV GIIGNL terminal pemuat (dasar yang sama dengan Layer 1).
 */
const { getLngEnergyFactors } = require('../../utils/lngEnergyHelper');

const terminalNameOf = (body) => (Array.isArray(body?.terminal) ? body.terminal[0] : body?.terminal);

function ghvBtuScfFor(body = {}, terminalName = terminalNameOf(body)) {
  const manual = Number(body.params?.heating_value);
  if (manual > 0) return manual;
  // Terminal tak terdaftar → Badak NGL Bontang, sama dengan resolveEngineLngContext di engine Layer 1
  try { return getLngEnergyFactors(terminalName).ghvBtuScf; } catch (_) { return getLngEnergyFactors('Badak NGL Bontang').ghvBtuScf; }
}

const demandMmscfdOf = (body, name) => Number(body?.demand?.[name]) || 0;
const demandBbtudOf = (body, name, terminalName) => (demandMmscfdOf(body, name) * ghvBtuScfFor(body, terminalName)) / 1000;

module.exports = { ghvBtuScfFor, demandMmscfdOf, demandBbtudOf };
