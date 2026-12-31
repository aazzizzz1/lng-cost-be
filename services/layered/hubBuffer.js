'use strict';
/**
 * Cadangan transshipment di tangki hub.
 *
 * Layer 1 merancang tangki hub untuk satu siklus mother dan menganggap feeder mengambil LNG terus-menerus. Kenyataannya feeder memuat
 * satu kargo sekaligus, sehingga hub harus menyimpan stok siklus mother DITAMBAH satu kargo feeder agar feeder tidak menunggu stok.
 * Layer 2 menambah cadangan itu dan menghitung biayanya dengan fungsi tangki Layer 1. Layer 1 sendiri tidak berubah.
 */
const { getTankStorageCapex } = require('../../engine/infrastructureCostEngine');
const MODULE_M3 = 500;

/** Kargo terbesar satu feeder: kapasitas kapal, dibatasi ruang kerja tangki seluruh satelitnya. */
function feederParcelM3(feeders, tankByLoc, fillPct, heelPct) {
  return Math.max(0, ...feeders.map((f) => {
    const room = (f.spokes || []).reduce((a, n) => a + (Number(tankByLoc[n]) || 0), 0) * (fillPct - heelPct);
    const cargo = (Number(f.vessel?.capacityM3) || 0) * (fillPct - heelPct);
    return room > 0 ? Math.min(room, cargo) : cargo;
  }));
}

/**
 * @param {object} a { parcels, l1HubM3: tangki hub rancangan Layer 1, hubTankM3: tangki yang dipakai (Layer 1 / terminal terapung),
 *   feeders: [{vessel, spokes}], tankByLoc, params, annualDemandMmbtu }
 * @returns {object|null} { parcels, parcelM3, addedM3, storageM3, capexUsd, opexUsdYr, usdMmbtu }
 */
function hubBufferPlan({ parcels, l1HubM3, hubTankM3, feeders, tankByLoc, params = {}, annualDemandMmbtu, tankCost = getTankStorageCapex }) {
  if (!(parcels > 0) || !(hubTankM3 > 0) || !feeders?.length) return null;
  const fillPct = Number(params.filling_pct) || 0.98, heelPct = Number(params.unpumpable_pct) || 0.05;
  const parcelM3 = feederParcelM3(feeders, tankByLoc, fillPct, heelPct);
  // Terminal terapung yang sudah lebih besar dari kebutuhan tidak perlu ditambah.
  const needed = (Number(l1HubM3) || hubTankM3) + (parcels * parcelM3) / (fillPct - heelPct);
  const storageM3 = Math.max(hubTankM3, hubTankM3 + Math.ceil((needed - hubTankM3) / MODULE_M3 - 1e-9) * MODULE_M3);
  const addedM3 = storageM3 - hubTankM3;
  if (!(addedM3 > 0)) return { parcels, parcelM3: Math.round(parcelM3), addedM3: 0, storageM3, capexUsd: 0, opexUsdYr: 0, usdMmbtu: 0 };
  const year = Number(params.analysis_year) || 2028;
  const inflationPct = Number(params.future_inflation_pct ?? (params.inflation_rate ?? 0.025) * 100);
  const c = tankCost(addedM3, year, inflationPct);
  const annualUsd = c.targetCapexUSD / (Number(params.Penyaluran) || 20) + c.targetAnnualOpexUSD; // garis lurus, sama dengan biaya logistik Layer 1
  return {
    parcels, parcelM3: Math.round(parcelM3), addedM3, storageM3,
    capexUsd: Math.round(c.targetCapexUSD), opexUsdYr: Math.round(c.targetAnnualOpexUSD), usdMmbtu: annualDemandMmbtu > 0 ? +(annualUsd / annualDemandMmbtu).toFixed(4) : 0,
  };
}

/** Jumlah kargo cadangan dari input: kosong = 1, 0 = tangki hub Layer 1 apa adanya, maksimum 3. */
const bufferParcelsOf = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? 1 : Math.min(3, Math.max(0, Number(v))));

module.exports = { hubBufferPlan, bufferParcelsOf, feederParcelM3 };
