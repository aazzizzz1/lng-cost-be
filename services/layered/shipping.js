'use strict';
// Shipping cost core shared by Layer 1 (screening distances) and Layer 2 (A* distances + weather speeds).
const S = require('./siteData');
const { crf } = require('./geo');
// Audit zero-deviation item 12: pisahkan tarif LNG vs MDO (bukan 1 harga tunggal) via BBM Engine V2 Rev.9.2.2.
const { resolveVesselEngineInfo, computeEngineV2CycleCore } = require('../marineFuelEngineService');
const { LAYER1_DEFAULT_PRICES } = require('../../utils/lngEnergyHelper');
function params(over = {}) {
  const A = S.ASSUMPTIONS;
  // Audit zero-deviation item 6: kapasitas kargo efektif = envelope computeVesselCargoEnvelope Rev.9.2.2
  // (filling_pct − unpumpable_pct; default 0.98 − 0.05 = 0.93), BUKAN loadFactor 0.90 lama dari DB.
  // Dapat diganti per-skenario lewat params.filling_pct / params.unpumpable_pct, atau over.loadFactor eksplisit.
  const fill = Number(over.filling_pct) > 0 && Number(over.filling_pct) <= 1 ? Number(over.filling_pct) : 0.98;
  const heel = Number(over.unpumpable_pct) >= 0 && Number(over.unpumpable_pct) < 1 ? Number(over.unpumpable_pct) : 0.05;
  const envelopeLoadFactor = +(fill - heel).toFixed(6);
  return {
    fuelUsdPerTon: over.fuelUsdPerTon ?? A.fuelUsdPerTon, // tarif MDO/MGO (cash fuel)
    lngUsdPerTon: Number(over.lngUsdPerTon) > 0 ? Number(over.lngUsdPerTon) : (Number(A.lngUsdPerTon) > 0 ? Number(A.lngUsdPerTon) : LAYER1_DEFAULT_PRICES.lngUsdPerTon), // tarif kargo LNG (opportunity)
    allowForcedLng: over.allowForcedLng ?? over.allow_forced_lng ?? true,
    portCallUsd: over.portCallUsd ?? A.portCallUsd,
    portDaysPerCall: over.portDaysPerCall ?? A.portDaysPerCall,
    loadFactor: over.loadFactor ?? (Number.isFinite(envelopeLoadFactor) && envelopeLoadFactor > 0 ? envelopeLoadFactor : A.loadFactor),
    operatingDays: over.operatingDays ?? A.finance.daysOperating,
    ownership: over.ownership || 'charter',
    rate: over.rate ?? A.finance.rate,
    years: over.years ?? A.finance.years,
  };
}

// totalM3: annual LNG volume carried; cycleSeaDays: sea days of one full round trip; calls: port calls per cycle.
function shipCostCore({ vessel, totalM3, cycleSeaDays, seaDaysByPhase = null, calls, p, extraDays = 0, seaFuelFactor = 1 }) {
  for (const key of ['voyageTonPerDay', 'ballastTonPerDay', 'berthTonPerDay']) {
    if (!Number.isFinite(vessel[key]) || vessel[key] < 0) throw new Error(`Data konsumsi kapal ${vessel.name}: ${key} tidak valid`);
  }
  if (!Number.isFinite(cycleSeaDays) || cycleSeaDays < 0 || !Number.isFinite(calls) || calls < 0 ||
      !Number.isFinite(extraDays) || extraDays < 0 || !Number.isFinite(p.portDaysPerCall) || p.portDaysPerCall < 0) {
    throw new Error('Durasi pelayaran, jumlah kunjungan atau durasi sandar/tunggu tidak valid');
  }
  if (seaDaysByPhase && (!Number.isFinite(seaDaysByPhase.laden) || seaDaysByPhase.laden < 0 ||
      !Number.isFinite(seaDaysByPhase.ballast) || seaDaysByPhase.ballast < 0 ||
      Math.abs(seaDaysByPhase.laden + seaDaysByPhase.ballast - cycleSeaDays) > 1e-8 * Math.max(1, cycleSeaDays))) {
    throw new Error('Durasi laden dan ballast tidak sesuai total durasi pelayaran');
  }
  const perCycle = vessel.capacityM3 * p.loadFactor;
  const cycles = totalM3 / perCycle;
  const portDays = calls * p.portDaysPerCall + extraDays; // extraDays = weather waiting (berth-fuel burn, no port call fee)
  const cycleDays = cycleSeaDays + portDays;
  const vesselDays = cycles * cycleDays;
  const fleet = Math.max(1, Math.ceil(vesselDays / p.operatingDays));
  // seaFuelFactor = VWRM-M fuel-burn index vs calm water (added resistance, SFOC curve); 1 when weather is not modelled.
  const ladenFuel = seaDaysByPhase ? seaDaysByPhase.laden * vessel.voyageTonPerDay * seaFuelFactor : null;
  const ballastFuel = seaDaysByPhase ? seaDaysByPhase.ballast * vessel.ballastTonPerDay * seaFuelFactor : null;
  const berthFuel = portDays * vessel.berthTonPerDay;
  const seaFuel = seaDaysByPhase ? ladenFuel + ballastFuel : cycleSeaDays * (vessel.voyageTonPerDay + vessel.ballastTonPerDay) / 2 * seaFuelFactor;
  const fuelT = cycles * (seaFuel + berthFuel); // kebutuhan mesin MDO-equivalent (tak berubah dari sebelumnya)
  // Audit item 12: harga BBM dipisah LNG vs MDO sesuai tipe mesin kapal (BBM Engine V2 Rev.9.2.2), bukan 1 harga tunggal.
  // fuelT di atas tetap sama; yang berubah hanya PENETAPAN HARGA: pilot/backup MDO dibayar tunai ($/t MDO),
  // kargo LNG (BOG + Forced LNG + GCU) dihargai sebagai opportunity cost ($/t LNG). Fallback ke harga tunggal bila engine gagal.
  const ladenDays = seaDaysByPhase ? seaDaysByPhase.laden : cycleSeaDays / 2;
  const ballastDays = seaDaysByPhase ? seaDaysByPhase.ballast : cycleSeaDays / 2;
  let fuelUsd, fuelSplit = null;
  try {
    const vFuel = seaFuelFactor !== 1
      ? { ...vessel, voyageTonPerDay: vessel.voyageTonPerDay * seaFuelFactor, ballastTonPerDay: vessel.ballastTonPerDay * seaFuelFactor }
      : vessel;
    const fc = computeEngineV2CycleCore({
      vessel: vFuel, hoursLaden: ladenDays * 24, hoursBallast: ballastDays * 24, hoursBerth: portDays * 24,
      config: { allow_forced_lng: p.allowForcedLng },
    });
    const mdoCashTonCycle = Math.max(0, Number(fc.mdoCashTon) || 0);                                   // pilot + backup (dual-fuel) atau 100% kebutuhan (Non-LNG)
    const lngCargoTonCycle = Math.max(0, (Number(fc.bogUsedMachineTon) || 0) + (Number(fc.forcedLngTon) || 0) + (Number(fc.gcuTon) || 0)); // kargo LNG terpakai/tersusut
    const mdoUsdCycle = mdoCashTonCycle * p.fuelUsdPerTon;
    const lngUsdCycle = lngCargoTonCycle * p.lngUsdPerTon;
    fuelUsd = cycles * (mdoUsdCycle + lngUsdCycle);
    fuelSplit = {
      engineTypeV2: fc.engineTypeV2, isNonLng: fc.isNonLng, mdoCashTonPerCycle: mdoCashTonCycle, lngCargoTonPerCycle: lngCargoTonCycle,
      mdoUsdPerTon: p.fuelUsdPerTon, lngUsdPerTon: p.lngUsdPerTon,
      mdoUsdPerYear: cycles * mdoUsdCycle, lngUsdPerYear: cycles * lngUsdCycle,
    };
  } catch {
    fuelUsd = fuelT * p.fuelUsdPerTon; // fallback: harga tunggal seperti sebelum item 12 bila data mesin kapal tidak lengkap
  }
  const portUsd = cycles * calls * p.portCallUsd;
  let capexUsd = 0, fixedUsd;
  if (p.ownership === 'own') {
    capexUsd = (vessel.capexUSD || 0) * fleet;
    fixedUsd = capexUsd * crf(p.rate, p.years) + capexUsd * 0.05; // 5% crew/maintenance
  } else {
    fixedUsd = (vessel.rentPerDayUSD || 0) * 365 * fleet;
  }
  return {
    fleet, cycles, cycleDays, cycleSeaDays, vesselDays, fuelT, fuelUsd, portUsd, capexUsd, fixedUsd,
    fuelSplit, // item 12: rincian harga LNG vs MDO (null bila jatuh ke fallback harga tunggal)
    fuelBreakdown: seaDaysByPhase ? {
      source: 'Vessel', pricing: fuelSplit ? 'LNG/MDO split (BBM Engine V2)' : 'single assumed fuel price',
      mdoUsdPerTon: p.fuelUsdPerTon, lngUsdPerTon: fuelSplit ? p.lngUsdPerTon : null, priceUsdPerTon: p.fuelUsdPerTon, cyclesPerYear: cycles, weatherFuelFactor: seaFuelFactor,
      laden: { daysPerCycle: seaDaysByPhase.laden, rateTonPerDay: vessel.voyageTonPerDay * seaFuelFactor, tonPerCycle: ladenFuel, tonPerYear: ladenFuel * cycles },
      ballast: { daysPerCycle: seaDaysByPhase.ballast, rateTonPerDay: vessel.ballastTonPerDay * seaFuelFactor, tonPerCycle: ballastFuel, tonPerYear: ballastFuel * cycles },
      berth: { daysPerCycle: portDays, rateTonPerDay: vessel.berthTonPerDay, tonPerCycle: berthFuel, tonPerYear: berthFuel * cycles },
    } : null,
    annualUsd: fixedUsd + fuelUsd + portUsd,
    utilisation: Math.min(1, vesselDays / (fleet * p.operatingDays)),
  };
}

module.exports = { shipCostCore, params };
