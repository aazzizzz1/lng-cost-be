'use strict';
// Parameter skalar model yang TIDAK berasal dari lima workbook. Seed menuliskannya ke tabel "ModelParameter"
// (runtime hanya membaca PostgreSQL). Ubah nilai di sini lalu jalankan ulang `node prisma/seedLngSupplychain.js`.
// basis: [A] = asumsi rekayasa/screening; [X] = konstanta fisik/standar.

const A = '[A] asumsi rekayasa (screening)';
const row = (group, key, value, unit = null, basis = A) => (
  typeof value === 'string'
    ? { group, key, valueText: value, unit, basis }
    : { group, key, valueNum: value, unit, basis }
);

const modelParameters = [
  row('ASSUMPTIONS', 'jetty.lngcBaseUSD', 18e6, 'USD'),
  row('ASSUMPTIONS', 'jetty.fsruBaseUSD', 14e6, 'USD'),
  row('ASSUMPTIONS', 'jetty.opexFrac', 0.02, 'fraksi CAPEX/tahun'),
  row('ASSUMPTIONS', 'offshoreMooring.usd', 22e6, 'USD'),
  row('ASSUMPTIONS', 'offshoreMooring.opexFrac', 0.025, 'fraksi CAPEX/tahun'),
  row('ASSUMPTIONS', 'dredging.usdPerM3', 9, 'USD/m3'),
  row('ASSUMPTIONS', 'dredging.widthM', 120, 'm'),
  row('ASSUMPTIONS', 'dredging.opexFrac', 0.04, 'fraksi CAPEX/tahun'),
  row('ASSUMPTIONS', 'tank.usdPerM3Ref', 1600, 'USD/m3'),
  row('ASSUMPTIONS', 'tank.refM3', 10000, 'm3'),
  row('ASSUMPTIONS', 'tank.exponent', 0.65, '-'),
  row('ASSUMPTIONS', 'tank.opexFrac', 0.02, 'fraksi CAPEX/tahun'),
  row('ASSUMPTIONS', 'tank.borPerDay', 0.0005, 'fraksi/hari'),
  row('ASSUMPTIONS', 'regas.usdPerMmscfd', 1.8e6, 'USD per MMSCFD'),
  row('ASSUMPTIONS', 'regas.exponent', 0.7, '-'),
  row('ASSUMPTIONS', 'regas.opexFrac', 0.035, 'fraksi CAPEX/tahun'),
  row('ASSUMPTIONS', 'orf.usdPerMmscfd', 1.1e6, 'USD per MMSCFD (fallback bila kurva ORF kosong)'),
  row('ASSUMPTIONS', 'orf.exponent', 0.7, '-'),
  row('ASSUMPTIONS', 'orf.opexFrac', 0.03, 'fraksi CAPEX/tahun'),
  row('ASSUMPTIONS', 'fsru.refStorageM3', 170000, 'm3'),
  row('ASSUMPTIONS', 'fsru.refCapexUSD', 280e6, 'USD'),
  row('ASSUMPTIONS', 'fsru.exponent', 0.6, '-'),
  row('ASSUMPTIONS', 'fsru.tcUsdPerDayRef', 120000, 'USD/hari'),
  row('ASSUMPTIONS', 'fsru.opexFrac', 0.03, 'fraksi CAPEX/tahun'),
  row('ASSUMPTIONS', 'fsru.costMode', 'compare_own_and_charter', null),
  row('ASSUMPTIONS', 'fsru.costBasisYear', 2022, 'tahun'),
  row('ASSUMPTIONS', 'fsu.draftM', 9, 'm'),
  row('ASSUMPTIONS', 'pipelineDiameterIn', 10, 'inch'),
  row('ASSUMPTIONS', 'hubStorageUsdPerM3', 1500, 'USD/m3'),
  row('ASSUMPTIONS', 'finance.rate', 0.10, 'per tahun'),
  row('ASSUMPTIONS', 'finance.years', 20, 'tahun'),
  row('ASSUMPTIONS', 'finance.daysOperating', 330, 'hari/tahun'),
  row('ASSUMPTIONS', 'fuelUsdPerTon', 650, 'USD/ton'),
  row('ASSUMPTIONS', 'portCallUsd', 15000, 'USD/call'),
  row('ASSUMPTIONS', 'loadFactor', 0.95, '-'),
  row('ASSUMPTIONS', 'portDaysPerCall', 1.2, 'hari'),
  row('ASSUMPTIONS', 'lngEnergyMmbtuPerM3', 22.4, 'MMBtu/m3', '[X] LNG cair ~22.4 MMBtu/m3'),
  row('ASSUMPTIONS', 'circuity', 1.25, '-'),
  row('ASSUMPTIONS', 'fx.idrPerUsd', Number(process.env.IDR_PER_USD) || 16000, 'IDR/USD', 'Kurs konversi tabel CAPEX Regas/Pump (IDR) ke USD'),

  row('TOM_LIMITS', 'N.Hs', 2.5, 'm'), row('TOM_LIMITS', 'N.windKt', 30, 'kt'), row('TOM_LIMITS', 'N.ukcFactor', 1.10, '-'),
  row('TOM_LIMITS', 'M.Hs', 1.8, 'm'), row('TOM_LIMITS', 'M.windKt', 25, 'kt'), row('TOM_LIMITS', 'M.currentKt', 1.5, 'kt'),
  row('TOM_LIMITS', 'T.Hs', 2.0, 'm'), row('TOM_LIMITS', 'T.windKt', 28, 'kt'),
  row('TOM_LIMITS', 'stormMeanDays', 0.5, 'hari'),

  row('EMISSION', 'fuelTco2PerTon', 3.114, 'tCO2/ton', '[X] MGO/HFO TtW'),
  row('EMISSION', 'lngSlipFrac', 0.002, 'fraksi kargo'),
  row('EMISSION', 'gwpCh4', 29.8, '-', '[X] GWP100 CH4'),
  row('EMISSION', 'ch4TonPerM3Lng', 0.45 * 0.9, 'ton/m3', '[X]'),
  row('EMISSION', 'embodiedKgPerUsdCapex', 0.35, 'kgCO2e/USD'),
  row('EMISSION', 'regasKgPerMmbtu', 1.2, 'kgCO2e/MMBtu'),
  row('EMISSION', 'mjPerMmbtu', 1055.06, 'MJ/MMBtu', '[X]'),

  // Fitur klasifikasi: [angin, Hs, arus, pasut, log10(L per m kedalaman)]
  ...[35, 5.7, 1.9, 4, 1.0].map((v, i) => row('CLASSIFICATION', `featureScale.${i}`, v)),
  ...[1.2, 1.5, 0.8, 0.5, 1.0].map((v, i) => row('CLASSIFICATION', `weights.${i}`, v)),

  row('OPERATIONS', 'maxDeliveryIntervalDays', 45, 'hari'),
  row('OPERATIONS', 'ballastDraftFactor', 0.55, '-'),
  row('OPERATIONS', 'stockoutPenaltyUsdPerMmbtu', 20, 'USD/MMBtu'),
  ...[5, 8, 12, 18, 25, 45].map((v, i) => row('OPERATIONS', `depthTargetsM.${i}`, v, 'm')),
  row('OPERATIONS', 'shelterFactors.1', 0.25), row('OPERATIONS', 'shelterFactors.2', 0.35),
  row('OPERATIONS', 'shelterFactors.3', 0.5), row('OPERATIONS', 'shelterFactors.4', 0.7),

  row('TRESTLE', 'opexFrac', 0.015, 'fraksi CAPEX/tahun'),
];

// Kunci bertitik berindeks angka yang harus dirakit menjadi array.
const arrayKeys = { CLASSIFICATION: ['weights', 'featureScale'], OPERATIONS: ['depthTargetsM'] };

// Pemetaan level site -> skenario trestle (S0..S4) dan panjang tiang tambahan per skenario.
const siteTrestleScenario = { MS0: 'S0', MS1: 'S0', MS2: 'S1', MS3: 'S2', MS4: 'S3', MS5: 'S4', MS6: 'S4' };
const trestleExtraPileM = { S0: 0, S1: 5, S2: 10, S3: 15, S4: 20 };
const siteNames = ['BASE - NO SITE', 'SAFE', 'MILD', 'MODERATE', 'BAD', 'VERY BAD', 'EXTREME'];

const receivingConfigs = [
  { code: 'RC-1', receiver: 'LNGC', access: 'trestle', hasTank: true, regas: 'onshore', name: 'Jetty - Trestle - LNG Tank Darat - Regas - ORF - Pipeline Darat', components: ['jetty', 'trestle', 'onshore_lng_tank', 'onshore_regas_pump', 'orf', 'onshore_pipeline'] },
  { code: 'RC-2', receiver: 'FSU', access: 'jetty', hasTank: false, regas: 'onshore', name: 'FSU - Jetty - Regas - ORF - Pipeline Darat', components: ['fsu', 'jetty', 'onshore_regas_pump', 'orf', 'onshore_pipeline'] },
  { code: 'RC-3', receiver: 'FSRU', access: 'trestle', hasTank: false, regas: 'fsru', name: 'FSRU - Jetty - Trestle - ORF - Pipeline Darat', components: ['fsru', 'jetty', 'trestle', 'orf', 'onshore_pipeline'] },
  { code: 'RC-4', receiver: 'FSRU', access: 'offshore', hasTank: false, regas: 'fsru', name: 'FSRU - Jetty - Offshore Pipeline - ORF - Pipeline Darat', components: ['fsru', 'jetty', 'offshore_pipeline', 'orf', 'onshore_pipeline'] },
];

module.exports = { modelParameters, arrayKeys, siteTrestleScenario, trestleExtraPileM, siteNames, receivingConfigs };
