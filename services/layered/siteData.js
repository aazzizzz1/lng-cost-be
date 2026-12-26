'use strict';
// Akses konfigurasi model layered. Semua nilai berasal dari PostgreSQL (dirakit configStore.getConfigSnapshot dari tabel Prisma)
// dan dipasang per-permintaan lewat withConfig (AsyncLocalStorage); tidak ada nilai bawaan/JSON di kode.
const { AsyncLocalStorage } = require('async_hooks');
const { mmbtuPerM3For } = require('../../utils/lngEnergyHelper');
const configContext = new AsyncLocalStorage();

const currentConfig = () => {
  const store = configContext.getStore();
  if (!store) throw new Error('Konfigurasi supply chain belum dimuat dari PostgreSQL: panggil di dalam withConfig(snapshot.config, snapshot.version, ...)');
  return store.config;
};
const withConfig = (config, version, callback) => configContext.run({ config, version }, callback);

module.exports = {
  withConfig,
  get DATA_VERSION() { const v = configContext.getStore()?.version; return v ? `supplychain-db-v${v}` : 'supplychain-db-unloaded'; },
  get SITE_LEVELS() { return currentConfig().SITE_LEVELS; },
  get FSRU_SITE_OVERRIDE() { return currentConfig().FSRU_SITE_OVERRIDE; },
  get TRESTLE_SCENARIO() { return currentConfig().TRESTLE_SCENARIO; },
  get TRESTLE_UNIT_USD_PER_M() { return currentConfig().TRESTLE_UNIT_USD_PER_M; },
  get TRESTLE_OPEX_FRAC() { return currentConfig().TRESTLE_OPEX_FRAC; },
  get OFFSHORE_PIPE_CURVE() { return currentConfig().OFFSHORE_PIPE_CURVE; },
  get ONSHORE_PIPE_CURVE() { return currentConfig().ONSHORE_PIPE_CURVE; },
  get REGAS_PUMP_CAPEX() { return currentConfig().REGAS_PUMP_CAPEX; },
  get ASSUMPTIONS() { return currentConfig().ASSUMPTIONS; },
  // Energy density per-terminal (GIIGNL, basis SAMA dengan engine Layer 1); fallback ke ASSUMPTIONS bila terminal tak dikenal.
  lngEnergyMmbtuPerM3For(terminalOrName) { return mmbtuPerM3For(terminalOrName, currentConfig().ASSUMPTIONS.lngEnergyMmbtuPerM3); },
  get TOM_LIMITS() { return currentConfig().TOM_LIMITS; },
  get EMISSION() { return currentConfig().EMISSION; },
  get CLASSIFICATION() { return currentConfig().CLASSIFICATION; },
  get OPERATIONS() { return currentConfig().OPERATIONS; },
  get FSRU_ASSETS() { return currentConfig().FSRU_ASSETS; },
  get FSU_CANDIDATES() { return currentConfig().FSU_CANDIDATES; },
  get RC_DEFS() { return currentConfig().RC_DEFS; },
  get LAYER2_VESSEL_LIMITS() { return currentConfig().LAYER2_VESSEL_LIMITS; },
  get LAYER2_TRANSFER_ENVELOPES() { return currentConfig().LAYER2_TRANSFER_ENVELOPES; },
};
