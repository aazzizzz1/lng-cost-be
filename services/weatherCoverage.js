const SEA_REGION_BOUNDS = {
  Laut_Andaman: { min_lat: 5.5, max_lat: 6.5, min_lon: 95.0, max_lon: 98.2 },
  Selat_Malaka_Utara: { min_lat: 3.9, max_lat: 6.0, min_lon: 98.2, max_lon: 100.0 },
  Selat_Malaka_Selatan: { min_lat: 1.6, max_lat: 2.1, min_lon: 101.8, max_lon: 102.6 },
  Laut_Cina_Selatan_Barat: { min_lat: 2.5, max_lat: 6.5, min_lon: 103.8, max_lon: 108.0 },
  Laut_Natuna: { min_lat: 0.0, max_lat: 2.4, min_lon: 105.0, max_lon: 109.1 },
  Laut_Cina_Selatan_Timur: { min_lat: 4.0, max_lat: 6.5, min_lon: 108.0, max_lon: 114.5 },
  Laut_Karimata: { min_lat: -2.8, max_lat: 0.0, min_lon: 106.9, max_lon: 109.1 },
  Laut_Jawa_Barat: { min_lat: -5.8, max_lat: -3.5, min_lon: 106.5, max_lon: 111.0 },
  Laut_Jawa_Tengah: { min_lat: -6.4, max_lat: -3.7, min_lon: 111.0, max_lon: 115.5 },
  Laut_Jawa_Timur: { min_lat: -6.3, max_lat: -4.5, min_lon: 115.5, max_lon: 119.0 },
  Selat_Sunda: { min_lat: -6.5, max_lat: -5.9, min_lon: 105.3, max_lon: 105.8 },
  Laut_Bali: { min_lat: -8.0, max_lat: -7.0, min_lon: 114.3, max_lon: 116.5 },
  Laut_Flores: { min_lat: -8.3, max_lat: -6.3, min_lon: 117.0, max_lon: 122.5 },
  Laut_Sawu: { min_lat: -10.6, max_lat: -8.8, min_lon: 121.0, max_lon: 123.3 },
  Laut_Timor_Selatan: { min_lat: -11.5, max_lat: -10.7, min_lon: 121.0, max_lon: 127.5 },
  Laut_Timor: { min_lat: -11.5, max_lat: -9.0, min_lon: 127.5, max_lon: 131.5 },
  Laut_Banda_Utara: { min_lat: -6.0, max_lat: -3.6, min_lon: 126.0, max_lon: 130.0 },
  Laut_Banda_Selatan: { min_lat: -7.6, max_lat: -6.0, min_lon: 124.0, max_lon: 131.5 },
  Laut_Banda_Barat: { min_lat: -5.6, max_lat: -4.4, min_lon: 123.2, max_lon: 124.0 },
  Laut_Seram: { min_lat: -2.8, max_lat: -0.4, min_lon: 128.2, max_lon: 129.9 },
  Laut_Maluku: { min_lat: -1.0, max_lat: 1.8, min_lon: 125.0, max_lon: 127.3 },
  Laut_Halmahera: { min_lat: -0.3, max_lat: 1.5, min_lon: 128.8, max_lon: 130.0 },
  Selat_Makassar_Utara: { min_lat: 0.2, max_lat: 1.8, min_lon: 118.8, max_lon: 119.9 },
  Selat_Makassar_Selatan: { min_lat: -4.5, max_lat: -0.4, min_lon: 117.2, max_lon: 118.8 },
  Laut_Sulawesi_Barat: { min_lat: 1.8, max_lat: 5.2, min_lon: 118.8, max_lon: 121.5 },
  Laut_Sulawesi_Timur: { min_lat: 1.8, max_lat: 5.5, min_lon: 121.5, max_lon: 126.0 },
  Teluk_Tomini: { min_lat: -0.7, max_lat: 0.4, min_lon: 120.3, max_lon: 123.3 },
  Teluk_Tolo: { min_lat: -3.1, max_lat: -1.7, min_lon: 122.5, max_lon: 123.8 },
  Teluk_Bone: { min_lat: -4.6, max_lat: -2.8, min_lon: 120.5, max_lon: 121.0 },
  Pasifik_Talaud: { min_lat: 2.5, max_lat: 6.5, min_lon: 126.5, max_lon: 133.0 },
  Pasifik_Papua_Utara: { min_lat: 0.5, max_lat: 6.5, min_lon: 133.0, max_lon: 141.0 },
  Teluk_Cenderawasih: { min_lat: -2.5, max_lat: -0.9, min_lon: 134.2, max_lon: 135.8 },
  Laut_Arafura_Barat: { min_lat: -9.8, max_lat: -6.5, min_lon: 131.5, max_lon: 133.7 },
  Laut_Arafura: { min_lat: -10.8, max_lat: -8.7, min_lon: 135.5, max_lon: 141.0 },
  Selat_Malaka_Tengah: { min_lat: 2.3, max_lat: 3.8, min_lon: 100.3, max_lon: 101.1 },
  Laut_Natuna_Utara: { min_lat: 2.4, max_lat: 4.0, min_lon: 108.1, max_lon: 111.0 },
  Laut_Maluku_Barat: { min_lat: -1.6, max_lat: 0.2, min_lon: 123.4, max_lon: 125.0 },
  Laut_Andaman_Utara: { min_lat: 6.6, max_lat: 11.5, min_lon: 93.5, max_lon: 98.4 },
  Laut_Andaman_Tengah: { min_lat: 11.5, max_lat: 15.0, min_lon: 93.6, max_lon: 97.6 },
  Teluk_Martaban: { min_lat: 15.0, max_lat: 15.8, min_lon: 95.0, max_lon: 97.5 },
  Teluk_Benggala_Selatan: { min_lat: 7.0, max_lat: 11.5, min_lon: 83.0, max_lon: 92.0 },
  Teluk_Benggala_Tengah: { min_lat: 11.5, max_lat: 16.5, min_lon: 84.5, max_lon: 92.0 },
  Teluk_Benggala_Utara: { min_lat: 16.5, max_lat: 19.7, min_lon: 84.2, max_lon: 93.0 },
  Perairan_Bangladesh: { min_lat: 20.0, max_lat: 21.7, min_lon: 87.0, max_lon: 92.0 },
};

function getRegionBounds(region) {
  return SEA_REGION_BOUNDS[region] || null;
}

function getRegionNames() {
  return Object.keys(SEA_REGION_BOUNDS);
}

module.exports = { getRegionBounds, getRegionNames };
