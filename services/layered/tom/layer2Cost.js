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
 *
 * Kerugian idle (lossesOf) masuk ke biaya Layer 2: BBM kapal selama menunggu dan LNG yang menguap selama menunggu. Sewa kapal tidak
 * ditambah karena Layer 1 sudah menyewa kapal sepanjang tahun. Kerugian blackout dilaporkan TERPISAH (rendah/moderat/tinggi) karena
 * nilainya proksi, bukan biaya yang dibayar pemilik rantai pasok.
 */
const { LAYER1_DEFAULT_PRICES, getLngEnergyFactors, normalizeLngPrice } = require('../../../utils/lngEnergyHelper');

/**
 * Harga proksi energi yang tidak terlayani (USD/MMBtu, basis HHV) = biaya membakar HSD di pembangkit sebagai pengganti gas.
 * Berbeda dari harga BBM kapal (harga_bbm, USD/ton). Validasi: docs/LAYER2_LOGIKA.md §10.
 */
const BLACKOUT_PRICE_USD_MMBTU = Object.freeze({ low: 31.52, moderate: 39.04, high: 52.64 });
const BLACKOUT_PRICE_BASIS = 'Proksi harga HSD pembangkit: historis 2025–2026 + inflasi 3%, kurs Rp17.500/USD. Bukan denda aktual.';
const LEVELS = ['low', 'moderate', 'high'];

/** Harga proksi dari input pengguna; kolom kosong memakai bawaan. */
function blackoutPriceOf(input) {
  const given = input && typeof input === 'object' ? input : {};
  return Object.fromEntries(LEVELS.map((k) => [k, Number(given[k]) > 0 ? Number(given[k]) : BLACKOUT_PRICE_USD_MMBTU[k]]));
}

/** Harga bahan bakar untuk kapal yang menunggu: sama dengan Layer 1 (harga_bbm untuk MDO, harga_lng untuk LNG). */
function idlePricesOf({ params = {}, shipFuelUsdPerTon, terminalName }) {
  let factors, lng;
  const price = (terminalOrProps) => normalizeLngPrice({ value: Number(params.harga_lng) > 0 ? Number(params.harga_lng) : undefined, unit: params.harga_lng_unit || params.hargaLngUnit, terminalOrProps });
  try { factors = getLngEnergyFactors(terminalName); lng = price(terminalName); } catch (_) { factors = getLngEnergyFactors('Badak NGL Bontang'); lng = price('Badak NGL Bontang'); }
  return {
    shipFuelUsdPerTon: [shipFuelUsdPerTon, params.harga_bbm].map(Number).find((x) => x > 0) || LAYER1_DEFAULT_PRICES.mdoUsdPerTon,
    lngUsdPerTon: lng.priceUsdPerTon, lngTonPerM3: factors.tonPerM3, allowForcedLng: params.allow_forced_lng !== false && params.allow_forced_lng !== 'false',
  };
}

/** Biaya satu kejadian menunggu. Kapal dual-fuel memakai BOG lebih dulu; kekurangannya LNG tambahan (atau MDO bila forced LNG mati). */
function idleEventCost(e, fuel, prices) {
  const bogTon = e.bogM3 * prices.lngTonPerM3, need = e.fuelTon ?? 0;
  const gap = fuel?.burnsLng ? Math.max(0, need - bogTon) : need;
  const withLng = fuel?.burnsLng && prices.allowForcedLng;
  const lngLostUsd = bogTon * prices.lngUsdPerTon;
  const fuelUsd = withLng ? gap * prices.lngUsdPerTon : gap * (fuel?.mdoFactor || 1) * prices.shipFuelUsdPerTon;
  return { lngLostUsd, fuelUsd };
}

/**
 * Kerugian satu simulasi. Mengisi `usd` pada sim.idle.events / byEvent / bySite dan mengembalikan ringkasannya.
 *   blackout: energi tidak terlayani SETELAH kargo pertama × harga proksi; masa pengisian awal (startup) dilaporkan terpisah.
 *   idle    : per kelompok (cuaca / operasional) — jam, LNG menguap, BBM menunggu, USD.
 */
function lossesOf(sim, { mmbtuPerM3, blackoutPrice = BLACKOUT_PRICE_USD_MMBTU, idlePrices }) {
  const usdOf = (mmbtu) => Object.fromEntries(LEVELS.map((k) => [k, Math.round(mmbtu * blackoutPrice[k])]));
  const sites = (sim.sites || []).map((s) => {
    const unservedMmbtu = (s.blackoutUnservedM3 || 0) * mmbtuPerM3;
    return { name: s.name, hours: s.stockoutH, events: s.blackoutEvents || 0, longestH: s.maxStockoutRunH, unservedM3: s.blackoutUnservedM3 || 0, unservedMmbtu: Math.round(unservedMmbtu), startupH: s.preCommissioningH, startupUnservedMmbtu: Math.round((s.startupUnservedM3 || 0) * mmbtuPerM3), usd: usdOf(unservedMmbtu) };
  });
  const sum = (f) => sites.reduce((a, s) => a + f(s), 0);
  const blackout = {
    priceUsdMmbtu: { ...blackoutPrice }, basis: BLACKOUT_PRICE_BASIS, sites,
    siteHours: +sum((s) => s.hours).toFixed(1), longestH: Math.max(0, ...sites.map((s) => s.longestH)), events: sum((s) => s.events),
    unservedMmbtu: sum((s) => s.unservedMmbtu), startupUnservedMmbtu: sum((s) => s.startupUnservedMmbtu), usd: Object.fromEntries(LEVELS.map((k) => [k, sum((s) => s.usd[k])])),
  };
  if (!sim.idle || !idlePrices) return { blackout, idle: null };
  const zero = () => ({ hours: 0, bogM3: 0, lngLostUsd: 0, fuelUsd: 0, usd: 0 });
  const groups = { WEATHER: zero(), OPERATIONAL: zero() };
  const byCode = Object.fromEntries(sim.idle.byEvent.map((k) => [k.code, zero()])), bySite = Object.fromEntries(sim.idle.bySite.map((k) => [k.site, zero()]));
  for (const e of sim.idle.events) {
    const c = idleEventCost(e, sim.idle.fuel[e.unit], idlePrices);
    e.usd = Math.round(c.lngLostUsd + c.fuelUsd);
    for (const t of [groups[e.group], byCode[e.code], bySite[e.site]]) { t.hours += e.hours; t.bogM3 += e.bogM3; t.lngLostUsd += c.lngLostUsd; t.fuelUsd += c.fuelUsd; t.usd += c.lngLostUsd + c.fuelUsd; }
  }
  const tidy = (t) => ({ hours: +t.hours.toFixed(1), bogM3: +t.bogM3.toFixed(1), lngLostUsd: Math.round(t.lngLostUsd), fuelUsd: Math.round(t.fuelUsd), usd: Math.round(t.usd) });
  const money = (t) => { const { lngLostUsd, fuelUsd, usd } = tidy(t); return { lngLostUsd, fuelUsd, usd }; };
  for (const k of sim.idle.byEvent) Object.assign(k, money(byCode[k.code]));
  for (const k of sim.idle.bySite) Object.assign(k, money(bySite[k.site]));
  return {
    blackout,
    idle: {
      prices: idlePrices, weather: tidy(groups.WEATHER), operational: tidy(groups.OPERATIONAL),
      // Kapal tanpa data konsumsi pelabuhan: biaya BBM menunggu tidak dapat dihitung (bukan nol).
      fuelDataMissing: Object.entries(sim.idle.fuel).filter(([, f]) => f.berthTonPerDay == null).map(([unit]) => unit),
    },
  };
}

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
    idleWeatherUsd: Number(sim.losses?.idle?.weather.usd) || 0,
    idleOperationalUsd: Number(sim.losses?.idle?.operational.usd) || 0,
  };
  const extraUsd = Object.values(components).reduce((a, x) => a + x, 0);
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

module.exports = { reconcileLayer2Cost, ratesFromParams, disruptionOf, lossesOf, idlePricesOf, blackoutPriceOf, BLACKOUT_PRICE_USD_MMBTU, BLACKOUT_PRICE_BASIS };
