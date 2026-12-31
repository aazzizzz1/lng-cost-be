'use strict';
/**
 * Parameter dasar uji sensitivitas Layer 1 → Layer 2, sama dengan kasus dasar studi sensitivitas Layer 1
 * (scripts/sensitivitas, paket V2): harga 2028, tangki awal 50%, perawatan 10 hari ditutup kapal pengganti, risiko OFF, armada bebas.
 * Ditetapkan di sini, bukan diambil dari skenario terakhir di database, agar hasil sama di semua komputer.
 */
const VESSEL_CONFIG = { shareTerminalORU: true, enforceSameVessel: false }; // point-to-point: tiap lokasi boleh memakai tipe kapal berbeda

const BASE_PARAMS = {
  harga_lng: 656, harga_bbm: 1198, harga_lng_unit: 'USD_PER_TON',
  Penyaluran: 20, discount_rate: 0.1, inflation_rate: 0.03, analysis_year: 2028, base_year: 2022,
  scf_lng: 0.13, scf_mgo: 0.18, bog_pct: 0.0015, allow_forced_lng: true, loading_hour: 12,
  maintenance_days: 10, maintenance_replacement_mode: 'relief_vessel', spot_charter_multiplier: 2,
  initial_inventory_mode: 'steady_state', initial_tank_pct: 50, filling_pct: 0.98, unpumpable_pct: 0.05, gross_storage_pct: 1.0753,
  bathyEngine: 'batnas', bottomTypeInner: 'mud', bottomTypeOuter: 'mud', siteWeatherEnabled: true,
  trestleFunction: 'auto', pileType: 'auto', pipeDiameterOffshore: 'auto', pipeDiameterOnshore: 'auto', maxJettyM: 0,
  vesselConfig: VESSEL_CONFIG,
};

/** Satu tahun kalender penuh seperti Layer 1 (1 Januari s/d 1 Januari tahun berikutnya). */
const horizonOf = (year) => ({ startDate: `${year}-01-01`, endDate: `${Number(year) + 1}-01-01` });

module.exports = { BASE_PARAMS, VESSEL_CONFIG, horizonOf };
