'use strict';
/**
 * Unduhan "Excel perhitungan Layer 2": snapshot run (layer2Log) → engine kode konfigurasi validasi → workbook rumus.
 */
const L2LOG = require('../layer2Log');
const { run, toRows } = require('./validationRun');
const { buildWorkbook } = require('./workbook');
const { codeConstants } = require('./snapshot');

function resolveRun(runId) {
  const id = !runId || runId === 'latest' ? L2LOG.latest() : runId;
  return { id, snaps: id ? L2LOG.excelSnapshots(id) : null };
}

/** @returns {{ buffer, filename, vessel, nSim, codeServiceLevel, ms }} atau null bila run/kapal tidak ada */
async function generateLayer2Excel(runId, vesselName) {
  const { id, snaps } = resolveRun(runId);
  if (!snaps || !Object.keys(snaps).length) return null;
  const vessel = vesselName && snaps[vesselName] ? vesselName : Object.keys(snaps)[0];
  const snap = snaps[vessel];
  const t0 = Date.now();
  const { meta, sim } = await run(snap.input, snap.weather);
  const { buffer, nSim } = buildWorkbook({
    input: snap.input, weather: snap.weather, codeRows: toRows(meta, sim), sim, app: snap.app, refs: codeConstants(),
    meta: {
      runId: id, vessel, createdAt: new Date().toISOString(), notes: snap.notes, pointNames: snap.pointNames,
      seaRule: 'maksimum Hs & angin di 16 titik sepanjang rute A* leg pada slot yang sama',
      weatherNote: 'Deret dari penyedia cuaca run (Copernicus 3 jam / analog / klimatologi). L0..L3 = sel grid lokasi; S01/S12/S23/SR = maksimum sepanjang rute leg.',
    },
  });
  const filename = `Layer2_Excel_${String(vessel).replace(/[^\w.-]+/g, '_')}_${String(id).replace(/[^\w.-]/g, '_').slice(-12)}.xlsx`;
  return { buffer, filename, vessel, runId: id, nSim, codeServiceLevel: sim.serviceLevel, ms: Date.now() - t0 };
}

function listLayer2Excel(runId) {
  const { id, snaps } = resolveRun(runId);
  return { runId: id, vessels: snaps ? Object.keys(snaps) : [] };
}

module.exports = { generateLayer2Excel, listLayer2Excel };
