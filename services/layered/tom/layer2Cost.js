'use strict';
/**
 * L2-16: Rekonsiliasi biaya aktual Layer 2 dari komponen (audit §11.2), menggantikan pemeringkatan yang hanya
 * memakai biaya indikatif C_L1 / fillRate (yang membuat semua kandidat fill-rate 100% tampak sama biayanya).
 *
 *   C_L2  = C_L1 + ΔC_fuel + ΔC_port + ΔC_charter + C_recovery + C_shortage
 *   UC_L2 = C_L2 / EnergyServed
 *
 * Prinsip audit yang dipatuhi:
 *  - Biaya charter TETAP tahunan tidak otomatis bertambah hanya karena kapal terlambat → ΔC_charter = 0
 *    kecuali ada over-charter eksplisit (extraCharterDays × charterUsdPerDay).
 *  - Hanya SELISIH terhadap baseline Layer 1 yang dihitung (hindari double counting).
 *  - Bila tarif biaya ($/NM, $/jam, $/m³) tidak tersedia, komponen $ = 0 TETAPI kuantitas fisik gangguan
 *    tetap dilaporkan dan diringkas sebagai `disruptionScore` → ranking dapat memecah seri dengan memilih
 *    kandidat yang paling sedikit gangguan cuaca (shelter/reroute/downtime/kekurangan).
 */

// Bobot relatif skor disrupsi (tanpa satuan $): dipakai hanya untuk tie-break ketika biaya $ tak tersedia/seri.
const W = { rerouteNm: 1, slowH: 2, downtimeH: 3, unservedM3: 0.01 };

function disruptionOf(sim = {}) {
  const rerouteNm = Number(sim.vwrm?.rerouteNm) || 0;
  const slowH = Number(sim.weatherSlowH) || 0;
  const downtimeH = Number(sim.weatherDowntimeH) || 0;
  const unservedM3 = Number(sim.kpi?.unservedEnergyM3) || 0;
  const shelterH = Number(sim.vwrm?.shelterH) || 0;
  return { rerouteNm, slowH, downtimeH, unservedM3, shelterH };
}

/**
 * @param {object} a
 *   costL1UsdMmbtu  biaya nominal Layer 1 ($/MMBtu)
 *   fillRate        fraksi demand energi terpenuhi (0–1)
 *   energyServedMMBtu  energi tersalurkan (opsional; untuk mengubah komponen $ absolut → $/MMBtu)
 *   sim             hasil simulateHorizon (dipakai: vwrm, weatherSlowH, weatherDowntimeH, kpi)
 *   rates           tarif opsional: { fuelUsdPerNm, fuelUsdPerSailHour, portUsdPerDowntimeHour,
 *                    shortageUsdPerM3, recoveryUsd, extraCharterDays, charterUsdPerDay }
 */
function reconcileLayer2Cost({ costL1UsdMmbtu, fillRate, energyServedMMBtu = null, sim = {}, rates = {} }) {
  const d = disruptionOf(sim);
  const base = fillRate > 0 && Number.isFinite(costL1UsdMmbtu) ? costL1UsdMmbtu / fillRate : (Number.isFinite(costL1UsdMmbtu) ? costL1UsdMmbtu : null);
  const r = rates || {};
  // Komponen biaya tambahan absolut (USD) — hanya terisi bila tarifnya diberikan.
  const components = {
    fuelUsd: (d.rerouteNm * (Number(r.fuelUsdPerNm) || 0)) + (d.slowH * (Number(r.fuelUsdPerSailHour) || 0)),
    portUsd: d.downtimeH * (Number(r.portUsdPerDowntimeHour) || 0),
    charterUsd: (Number(r.extraCharterDays) || 0) * (Number(r.charterUsdPerDay) || 0),
    recoveryUsd: Number(r.recoveryUsd) || 0,
    shortageUsd: d.unservedM3 * (Number(r.shortageUsdPerM3) || 0),
  };
  const extraUsd = components.fuelUsd + components.portUsd + components.charterUsd + components.recoveryUsd + components.shortageUsd;
  const hasRates = extraUsd > 0;
  // Ubah komponen $ absolut menjadi $/MMBtu bila energi tersalurkan diketahui; selain itu actual = base.
  let actual = base;
  if (hasRates && Number(energyServedMMBtu) > 0) actual = (base != null ? base : 0) + extraUsd / Number(energyServedMMBtu);
  // Skor disrupsi untuk tie-break (lebih kecil = lebih baik).
  const disruptionScore = d.rerouteNm * W.rerouteNm + d.slowH * W.slowH + d.downtimeH * W.downtimeH + d.unservedM3 * W.unservedM3;
  return {
    costUsdMmbtuBase: base != null ? +base.toFixed(4) : null,
    costUsdMmbtuActual: actual != null ? +actual.toFixed(4) : null,
    basis: hasRates ? 'RECONCILED' : 'INDICATIVE',
    components: hasRates ? Object.fromEntries(Object.entries(components).map(([k, v]) => [k, Math.round(v)])) : null,
    extraUsd: hasRates ? Math.round(extraUsd) : null,
    disruption: d,
    disruptionScore: +disruptionScore.toFixed(2),
  };
}

/** Tarif biaya L2 dari params pengguna (opsional); semua boleh kosong. */
function ratesFromParams(p = {}) {
  return {
    fuelUsdPerNm: Number(p.fuel_usd_per_nm) || 0,
    fuelUsdPerSailHour: Number(p.fuel_usd_per_sail_hour) || 0,
    portUsdPerDowntimeHour: Number(p.port_usd_per_downtime_hour) || 0,
    shortageUsdPerM3: Number(p.shortage_usd_per_m3) || 0,
    recoveryUsd: Number(p.recovery_usd) || 0,
    extraCharterDays: Number(p.extra_charter_days) || 0,
    charterUsdPerDay: Number(p.charter_usd_per_day) || 0,
  };
}

module.exports = { reconcileLayer2Cost, ratesFromParams, disruptionOf };
