'use strict';
// Shipping cost core shared by Layer 1 (screening distances) and Layer 2 (A* distances + weather speeds).
const S = require('./siteData');
const { crf } = require('./geo');
function params(over = {}) {
  const A = S.ASSUMPTIONS;
  return {
    fuelUsdPerTon: over.fuelUsdPerTon ?? A.fuelUsdPerTon,
    portCallUsd: over.portCallUsd ?? A.portCallUsd,
    portDaysPerCall: over.portDaysPerCall ?? A.portDaysPerCall,
    loadFactor: over.loadFactor ?? A.loadFactor,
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
  const fuelT = cycles * (seaFuel + berthFuel);
  const fuelUsd = fuelT * p.fuelUsdPerTon;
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
    fuelBreakdown: seaDaysByPhase ? {
      source: 'Vessel', pricing: 'single assumed fuel price', priceUsdPerTon: p.fuelUsdPerTon, cyclesPerYear: cycles, weatherFuelFactor: seaFuelFactor,
      laden: { daysPerCycle: seaDaysByPhase.laden, rateTonPerDay: vessel.voyageTonPerDay * seaFuelFactor, tonPerCycle: ladenFuel, tonPerYear: ladenFuel * cycles },
      ballast: { daysPerCycle: seaDaysByPhase.ballast, rateTonPerDay: vessel.ballastTonPerDay * seaFuelFactor, tonPerCycle: ballastFuel, tonPerYear: ballastFuel * cycles },
      berth: { daysPerCycle: portDays, rateTonPerDay: vessel.berthTonPerDay, tonPerCycle: berthFuel, tonPerYear: berthFuel * cycles },
    } : null,
    annualUsd: fixedUsd + fuelUsd + portUsd,
    utilisation: Math.min(1, vesselDays / (fleet * p.operatingDays)),
  };
}

module.exports = { shipCostCore, params };
