'use strict';
// Static engineering data for the layered supply-chain model.
// Items tagged [A] are engineering assumptions (not in the Excel files) and can be overridden per request.
const { AsyncLocalStorage } = require('async_hooks');
const configContext = new AsyncLocalStorage();

const DATA_VERSION = 'layered-2026.10.1';

// Site levels MS0..MS6. W=wind kt, Hs=m, C=current kt, T=tide m, L=distance to required depth (m), D=required depth (m),
// E=exposure class, G=geotech class. capexX/opexX = jetty multipliers (LNGC matrix).
const SITE_LEVELS = [
  { id: 'MS0', name: 'BASE - NO SITE', lngc: 'BASE', fsru: 'S1/base', W: 20, Hs: 0.7, C: 0.5, T: 1.5, L: 300,  D: 8,  E: 2, G: 2, capexX: 1.00, opexX: 1.00, trestleScenario: 'S0' },
  { id: 'MS1', name: 'SAFE',      lngc: 'J0', fsru: 'S1', W: 15, Hs: 0.3, C: 0.3, T: 1.0, L: 150,  D: 5,  E: 1, G: 1, capexX: 1.00, opexX: 1.00, trestleScenario: 'S0' },
  { id: 'MS2', name: 'MILD',      lngc: 'J1', fsru: 'S1', W: 20, Hs: 0.7, C: 0.5, T: 1.5, L: 300,  D: 8,  E: 2, G: 2, capexX: 1.05, opexX: 1.04, trestleScenario: 'S1' },
  { id: 'MS3', name: 'MODERATE',  lngc: 'J2', fsru: 'S2', W: 25, Hs: 1.5, C: 0.8, T: 2.0, L: 600,  D: 12, E: 2, G: 2, capexX: 1.15, opexX: 1.10, trestleScenario: 'S2' },
  { id: 'MS4', name: 'BAD',       lngc: 'J3', fsru: 'S3', W: 32, Hs: 2.2, C: 1.2, T: 3.0, L: 2000, D: 18, E: 3, G: 3, capexX: 1.25, opexX: 1.15, trestleScenario: 'S3' },
  { id: 'MS5', name: 'VERY BAD',  lngc: 'J4', fsru: 'S3', W: 45, Hs: 4.0, C: 1.8, T: 4.0, L: 1500, D: 25, E: 4, G: 4, capexX: 1.30, opexX: 1.20, trestleScenario: 'S4' },
  { id: 'MS6', name: 'EXTREME',   lngc: 'J4', fsru: 'S4', W: 50, Hs: 6.0, C: 2.2, T: 5.0, L: 5500, D: 45, E: 4, G: 4, capexX: 1.30, opexX: 1.20, trestleScenario: 'S4' },
];
// FSRU matrix values (differ from LNGC only for MS4 W35/Hs2.5/L900).
const FSRU_SITE_OVERRIDE = { MS4: { W: 35, Hs: 2.5, L: 900 } };

// Trestle Engine S0..S4: CAPEX / OPEX factor and extra pile length (m)
const TRESTLE_SCENARIO = {
  S0: { capex: 1.0, opex: 1.0, pile: 0 },
  S1: { capex: 1.025, opex: 1.02, pile: 5 },
  S2: { capex: 1.2, opex: 1.08, pile: 10 },
  S3: { capex: 1.3, opex: 1.16, pile: 15 },
  S4: { capex: 1.3, opex: 1.2, pile: 20 },
};
// Trestle unit costs [USD/m]: TD-RP-01 steel road+pipe, TD-RP-02 concrete road+pipe
const TRESTLE_UNIT_USD_PER_M = { steel: 12920, concrete: 44760 };
const TRESTLE_OPEX_FRAC = 0.015; // of CAPEX / year [A]

// Offshore pipeline unit cost (2023 USD per m per inch) vs length km (Excel 'Offshore Pipeline')
const OFFSHORE_PIPE_CURVE = [[0.15, 1851.97], [2.7, 470.58], [2.9, 454.91], [9.82, 255.18], [13, 223.4], [14, 215.69], [21, 178.51], [27, 157.99], [28, 155.29], [105, 68.49], [207, 68.49]];
// Onshore pipeline price (USD per inch diameter, 2027 basis, unit price already applied) vs length m (Excel 'Onshore Pipeline')
const ONSHORE_PIPE_CURVE = [[1000, 53.0754], [3000, 41.7867], [5000, 39.5289], [7000, 38.5613], [10000, 37.8356]];

const ASSUMPTIONS = {
  jetty: { lngcBaseUSD: 18e6, fsruBaseUSD: 14e6, opexFrac: 0.02, lngcCostBands: [], fsruModuleCosts: [], marineOpexAnchor: null }, // workbook-calibrated bands loaded from DB
  offshoreMooring: { usd: 22e6, opexFrac: 0.025 },                                     // [A] buoy / SPM style
  dredging: { usdPerM3: 9, widthM: 120, opexFrac: 0.04 },                              // [A]
  tank: { usdPerM3Ref: 1600, refM3: 10000, exponent: 0.65, opexFrac: 0.02, borPerDay: 0.0005 }, // [A]
  regas: { usdPerMmscfd: 1.8e6, exponent: 0.7, opexFrac: 0.035 },                      // [A]
  orf: { usdPerMmscfd: 1.1e6, exponent: 0.7, opexFrac: 0.03 },                         // [A] (overridden by ORU DB when present)
  fsru: { refStorageM3: 170000, refCapexUSD: 280e6, exponent: 0.6, tcUsdPerDayRef: 120000, opexFrac: 0.03, costMode: 'compare_own_and_charter', costBasisYear: 2022 }, // [A] fallback when no compatible asset benchmark is available
  pipelineDiameterIn: 10,
  hubStorageUsdPerM3: 1500,                                                            // [A]
  finance: { rate: 0.10, years: 20, daysOperating: 330 },
  fuelUsdPerTon: 650,                                                                  // [A] overridable (harga_bbm)
  portCallUsd: 15000,                                                                  // [A]
  loadFactor: 0.95,
  portDaysPerCall: 1.2,
  lngEnergyMmbtuPerM3: 22.4,                                                           // LNG liquid ~ 22.4 MMBtu/m3
  circuity: 1.25,                                                                      // sea-route / great-circle (Layer 1 screening)
};

// Operational limits per TOM stage (design limits for operation, not survival)
const TOM_LIMITS = {
  N: { Hs: 2.5, windKt: 30, ukcFactor: 1.10 }, // navigation / approach
  M: { Hs: 1.8, windKt: 25, currentKt: 1.5 },  // mooring
  T: { Hs: 2.0, windKt: 28 },                   // cargo transfer
  stormMeanDays: 0.5,
};

const EMISSION = {
  fuelTco2PerTon: 3.114,   // MGO/HFO-like TtW
  lngSlipFrac: 0.002,      // fraction of cargo lost as methane slip [A]
  gwpCh4: 29.8,
  ch4TonPerM3Lng: 0.45 * 0.9,
  embodiedKgPerUsdCapex: 0.35, // [A]
  regasKgPerMmbtu: 1.2,        // [A]
  mjPerMmbtu: 1055.06,
};

const CLASSIFICATION = { featureScale: [35, 5.7, 1.9, 4, 1.0], weights: [1.2, 1.5, 0.8, 0.5, 1.0] };
const OPERATIONS = { maxDeliveryIntervalDays: 45, ballastDraftFactor: 0.55, stockoutPenaltyUsdPerMmbtu: 20, depthTargetsM: [5, 8, 12, 18, 25, 45], shelterFactors: { 1: 0.25, 2: 0.35, 3: 0.5, 4: 0.7 } };
const ENGINEERING_REFERENCE_DATA = { sources: [], jettyBreakdown: [], fsruAssets: [], combinedCapexMatrix: [], trestleCostReferences: [], catalogImports: [] };

const RC_DEFS = [
  { id: 'RC-1', name: 'LNGC - Jetty - Trestle - LNG Tank - Regas - ORF - Pipeline - End User', receiver: 'LNGC', access: 'trestle', tank: true, regas: 'onshore' },
  { id: 'RC-2', name: 'FSRU - Jetty - Trestle - Regas(FSRU) - ORF - Pipeline - End User', receiver: 'FSRU', access: 'trestle', tank: false, regas: 'fsru' },
  { id: 'RC-3', name: 'FSRU - Jetty - Offshore Pipeline - ORF - End User', receiver: 'FSRU', access: 'offshore', tank: false, regas: 'fsru' },
  { id: 'RC-4', name: 'LNGC - Jetty - Offshore Pipeline - LNG Tank - Regas - ORF - End User', receiver: 'LNGC', access: 'offshore', tank: true, regas: 'onshore' },
];

const DEFAULT_CONFIG = {
  SITE_LEVELS, FSRU_SITE_OVERRIDE, TRESTLE_SCENARIO, TRESTLE_UNIT_USD_PER_M, TRESTLE_OPEX_FRAC,
  OFFSHORE_PIPE_CURVE, ONSHORE_PIPE_CURVE, ASSUMPTIONS, TOM_LIMITS, EMISSION, CLASSIFICATION, OPERATIONS, ENGINEERING_REFERENCE_DATA, RC_DEFS,
};
const currentConfig = () => configContext.getStore()?.config || DEFAULT_CONFIG;
const withConfig = (config, version, callback) => configContext.run({ config, version }, callback);

module.exports = {
  DEFAULT_CONFIG,
  withConfig,
  get DATA_VERSION() { return configContext.getStore()?.version ? `layered-db-v${configContext.getStore().version}` : DATA_VERSION; },
  get SITE_LEVELS() { return currentConfig().SITE_LEVELS; },
  get FSRU_SITE_OVERRIDE() { return currentConfig().FSRU_SITE_OVERRIDE; },
  get TRESTLE_SCENARIO() { return currentConfig().TRESTLE_SCENARIO; },
  get TRESTLE_UNIT_USD_PER_M() { return currentConfig().TRESTLE_UNIT_USD_PER_M; },
  get TRESTLE_OPEX_FRAC() { return currentConfig().TRESTLE_OPEX_FRAC; },
  get OFFSHORE_PIPE_CURVE() { return currentConfig().OFFSHORE_PIPE_CURVE; },
  get ONSHORE_PIPE_CURVE() { return currentConfig().ONSHORE_PIPE_CURVE; },
  get ASSUMPTIONS() { return currentConfig().ASSUMPTIONS; },
  get TOM_LIMITS() { return currentConfig().TOM_LIMITS; },
  get EMISSION() { return currentConfig().EMISSION; },
  get CLASSIFICATION() { return currentConfig().CLASSIFICATION; },
  get OPERATIONS() { return currentConfig().OPERATIONS; },
  get ENGINEERING_REFERENCE_DATA() { return currentConfig().ENGINEERING_REFERENCE_DATA || DEFAULT_CONFIG.ENGINEERING_REFERENCE_DATA; },
  get RC_DEFS() { return currentConfig().RC_DEFS; },
};
