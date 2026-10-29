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
function shipCostCore({ vessel, totalM3, cycleSeaDays, calls, p, extraDays = 0 }) {
  const perCycle = vessel.capacityM3 * p.loadFactor;
  const cycles = totalM3 / perCycle;
  const portDays = calls * p.portDaysPerCall + extraDays; // extraDays = weather waiting (berth-fuel burn, no port call fee)
  const cycleDays = cycleSeaDays + portDays;
  const vesselDays = cycles * cycleDays;
  const fleet = Math.max(1, Math.ceil(vesselDays / p.operatingDays));
  const seaFuel = ((vessel.voyageTonPerDay || 0) + (vessel.ballastTonPerDay || 0)) / 2;
  const fuelT = cycles * (cycleSeaDays * seaFuel + portDays * (vessel.berthTonPerDay || 0));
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
    annualUsd: fixedUsd + fuelUsd + portUsd,
    utilisation: Math.min(1, vesselDays / (fleet * p.operatingDays)),
  };
}

module.exports = { shipCostCore, params };
