'use strict';

const KNOTS_PER_METRE_PER_SECOND = 3600 / 1852;

function historicalSiteWeather(history, levels, locationName) {
  const hs = history?.wave?.maximum;
  const wind = history?.wind?.maximum;
  if (!hs || hs.unit !== 'm' || !Number.isFinite(hs.value) || hs.value < 0 ||
      !wind || wind.unit !== 'm/s' || !Number.isFinite(wind.value) || wind.value < 0) {
    throw new Error('Maksimum historis gelombang dan angin tidak valid');
  }
  const extreme = levels.find((level) => level.id === 'MS6');
  if (!extreme || !Number.isFinite(extreme.Hs) || !Number.isFinite(extreme.W)) {
    throw new Error('Referensi angin dan gelombang MS6 tidak tersedia');
  }
  const weather = { hs: hs.value, windKt: wind.value * KNOTS_PER_METRE_PER_SECOND };
  if (weather.hs > extreme.Hs || weather.windKt > extreme.W) {
    throw Object.assign(new Error(`Cuaca historis ${locationName} melampaui referensi MS6; evaluasi engineering diperlukan sebelum memilih kelas site`), { statusCode: 422 });
  }
  return weather;
}

module.exports = { historicalSiteWeather };
