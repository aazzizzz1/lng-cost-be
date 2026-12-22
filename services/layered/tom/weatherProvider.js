'use strict';
/**
 * Penyedia cuaca untuk horizon simulation Layer 2/3 (sinkron, cepat, deterministik).
 *
 *  - 'copernicus-3h'           : deret 3-jam Copernicus dari PostgreSQL (WeatherGridFrame/WeatherGridCell/WeatherForecast3h,
 *                               lihat copernicusSeries.js): frame aktual → WeatherForecast3h → analog tahun history. Arah
 *                               gelombang/angin tidak ada di grid → proxy arah monsun (ditandai).
 *  - 'copernicus+climatology' : jendela prakiraan 3-jam Copernicus (weatherService.loadWeatherWindow) dipakai selama
 *                               tersedia; sisa horizon memakai klimatologi bulanan (Layer1WeatherGridCell.monthlyHs bila ada,
 *                               jika tidak profil monsun sintetis). Setiap sampel menandai sumbernya.
 *  - 'climatology'            : hanya klimatologi + variabilitas sinoptik deterministik (seed).
 *  - storms[]                 : overlay skenario stress test (uji cuaca buruk) — badai bergerak/tidak dengan puncak Hs & angin.
 *
 * Variabilitas sinoptik memakai jumlah sinus berperiode 30/70/170/400 jam dengan fase per sel (seeded) sehingga O(1) dan
 * reproducible; bukan pengganti data prakiraan aktual.
 */

function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
const rnd = (seed) => { const x = Math.sin(seed) * 43758.5453; return x - Math.floor(x); };

/** Klimatologi monsun bawaan (perairan Indonesia): puncak Des–Feb (barat) dan Jun–Agu (timur). */
function defaultMonthlyMeanHs(lat, lon, month /* 1..12 */) {
  // Laut dalam Indonesia (Makassar, Jawa, Flores, Banda): rerata Hs ~0,4–1,0 m; Samudra Hindia (lat < −9,5) lebih tinggi.
  const base = 0.65 + 0.3 * Math.cos((2 * Math.PI * (month - 1)) / 6);
  const southOpen = lat < -9.5 ? 0.5 : 0;
  return Math.max(0.25, base + southOpen);
}
const prevailingDir = (month) => (month === 12 || month <= 3 ? 285 : month >= 5 && month <= 9 ? 110 : 200);

function createWeatherProvider({ startDate, seed = 'energis', window = null, series = null, monthlyHs = null, storms = [], hsScale = 1 } = {}) {
  const t0 = startDate ? new Date(startDate).getTime() : Date.UTC(new Date().getUTCFullYear(), 0, 1);
  const seedN = hash32(String(seed));
  const stats = { samples: 0, forecastSamples: 0, climatologySamples: 0, stormSamples: 0, copernicusSamples: 0, bySource: {} };

  const climatology = (tH, lat, lon) => {
    const d = new Date(t0 + tH * 3600e3);
    const month = d.getUTCMonth() + 1;
    const mean = (monthlyHs ? monthlyHs(lat, lon, month) : null) ?? defaultMonthlyMeanHs(lat, lon, month);
    const cell = hash32(`${Math.round(lat * 2)},${Math.round(lon * 2)}`) ^ seedN;
    let n = 0;
    [[30, 0.35], [70, 0.45], [170, 0.35], [400, 0.25]].forEach(([P, a], k) => { n += a * Math.sin((2 * Math.PI * tH) / P + 6.283 * rnd(cell + k * 97)); });
    const hs = Math.max(0.1, mean * (1 + 0.55 * n)) * hsScale;
    const dir = prevailingDir(month) + 25 * Math.sin(tH / 37 + rnd(cell));
    return { wave: hs, windKt: Math.max(2, 6 + 7.5 * hs + 3 * Math.sin(tH / 11 + rnd(cell + 5) * 6)), waveDirDeg: (dir + 360) % 360, windDirDeg: (dir + 10 * Math.sin(tH / 23) + 360) % 360, currentDirDeg: (dir + 180) % 360, source: 'climatology' };
  };

  const stormAt = (tH, lat, lon) => {
    let best = null;
    for (const s of storms) {
      const dtH = tH - s.startH;
      if (dtH < -6 || dtH > s.durationH + 6) continue;
      const tf = dtH < 0 ? Math.max(0, 1 + dtH / 6) : dtH > s.durationH ? Math.max(0, 1 - (dtH - s.durationH) / 6) : 1;
      const cLat = s.center[0] + (s.driftDegPerH?.[0] || 0) * Math.max(0, dtH);
      const cLon = s.center[1] + (s.driftDegPerH?.[1] || 0) * Math.max(0, dtH);
      const dKm = 111.2 * Math.sqrt((lat - cLat) ** 2 + ((lon - cLon) * Math.cos((lat * Math.PI) / 180)) ** 2);
      const sf = dKm <= s.radiusKm ? 1 - 0.5 * (dKm / s.radiusKm) ** 2 : 0;
      const f = tf * sf;
      if (f <= 0) continue;
      const w = { wave: s.peakHs * f, windKt: s.peakWindKt * f, name: s.name };
      if (!best || w.wave > best.wave) best = w;
    }
    return best;
  };

  function sample(tH, lat, lon) {
    stats.samples++;
    let base = null;
    if (series && tH >= 0) {
      const w = series.sample(tH, lat, lon);
      if (w && Number.isFinite(w.wave)) {
        const month = new Date(t0 + tH * 3600e3).getUTCMonth() + 1;
        const dir = prevailingDir(month);
        base = { wave: w.wave * hsScale, windKt: w.windKt, waveDirDeg: dir, windDirDeg: dir, currentDirDeg: (dir + 180) % 360, source: w.source };
        // Arus & curah hujan nyata dari grid Copernicus (bila kolom tersedia) → bukan lagi asumsi statis di TOM.
        if (Number.isFinite(w.current)) base.currentMs = w.current;
        if (Number.isFinite(w.precip)) base.precipMm = w.precip;
        stats.copernicusSamples++;
      }
    }
    if (!base && window && tH >= 0 && tH <= window.hours) {
      const w = window.sample(lat, lon, tH);
      if (w && Number.isFinite(w.wave) && (w.wave > 0 || w.windKt > 0)) { base = { wave: w.wave * hsScale, windKt: w.windKt, source: 'copernicus-forecast' }; stats.forecastSamples++; }
    }
    if (!base) { base = climatology(tH, lat, lon); stats.climatologySamples++; }
    stats.bySource[base.source] = (stats.bySource[base.source] || 0) + 1;
    const st = storms.length ? stormAt(tH, lat, lon) : null;
    if (st && st.wave > base.wave) { stats.stormSamples++; return { ...base, wave: st.wave, windKt: Math.max(base.windKt, st.windKt), source: `stress:${st.name || 'storm'}` }; }
    return base;
  }
  return { sample, stats, t0, describe: () => ({ mode: series ? 'copernicus-3h' : window ? 'copernicus+climatology' : 'climatology', forecastHours: window?.hours || 0, copernicus: series ? series.describe() : null, directionProxy: !!series, storms: storms.map((s) => ({ ...s })), hsScale }) };
}

/**
 * Bangun skenario stress test cuaca buruk otomatis: (1) badai di tengah leg terpanjang (memicu REROUTE/SHELTER VWRM),
 * (2) badai lokal di lokasi penerima saat port call (memicu TOM STOP/DISCONNECT/CONTINGENCY).
 */
function buildStressStorms({ legs = [], sites = [], horizonH, startOffsetH = 24 * 20 }) {
  const storms = [];
  const longest = [...legs].sort((a, b) => (b.nm || 0) - (a.nm || 0))[0];
  if (longest) {
    const wp = longest.waypoints?.length ? longest.waypoints[Math.floor(longest.waypoints.length / 2)] : [(longest.fromPos[0] + longest.toPos[0]) / 2, (longest.fromPos[1] + longest.toPos[1]) / 2];
    storms.push({ name: 'Badai rute (VWRM)', center: wp, radiusKm: 250, peakHs: 5.5, peakWindKt: 45, startH: startOffsetH, durationH: 60 });
    storms.push({ name: 'Badai rute kedua', center: wp, radiusKm: 220, peakHs: 4.2, peakWindKt: 38, startH: Math.min(horizonH - 100, startOffsetH + 24 * 60), durationH: 48 });
  }
  sites.forEach((s, i) => {
    storms.push({ name: `Cuaca buruk lokal ${s.name} (TOM)`, center: [s.lat, s.lon], radiusKm: 60, peakHs: 3.2, peakWindKt: 34, startH: Math.min(horizonH - 80, startOffsetH + 24 * (30 + 12 * i)), durationH: 72 });
  });
  return storms;
}

module.exports = { createWeatherProvider, buildStressStorms, defaultMonthlyMeanHs };
