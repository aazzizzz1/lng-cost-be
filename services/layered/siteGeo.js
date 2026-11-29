'use strict';
// Derives per-location site conditions (depth profile from BATNAS, wind/Hs from Copernicus forecast) and classifies MS0-MS6.
const bathy = require('../bathymetryService');
const { classifySite } = require('./siteModel');
const { caches, canonicalKey } = require('./infra');
const F = require('./forecast');
const S = require('./siteData');

const DIRS = Array.from({ length: 16 }, (_, i) => [Math.sin((i * Math.PI) / 8), Math.cos((i * Math.PI) / 8)]); // [dLat, dLon]

async function depthProfile(lat, lon, half = 0.12) {
  const DEPTHS = S.OPERATIONS.depthTargetsM;
  const win = await bathy.getBatnas(lat - half, lat + half, lon - half, lon + half);
  if (!win) return null;
  const stepM = Math.abs(win.lonStep) * 111320 * Math.cos((lat * Math.PI) / 180);
  const sample = (la, lo) => {
    const r = Math.floor((la - win.latStart) / win.latStep), c = Math.floor((lo - win.lonStart) / win.lonStep);
    if (r < 0 || c < 0 || r >= win.height || c >= win.width) return undefined;
    return win.data[r * win.width + c];
  };
  const best = new Map(); let shore = Infinity;
  for (const [dLa, dLo] of DIRS) {
    let shoreAt = null;
    const n = Math.floor(half / Math.abs(win.lonStep));
    for (let k = 0; k <= n; k++) {
      const z = sample(lat + dLa * k * Math.abs(win.latStep), lon + dLo * k * Math.abs(win.lonStep));
      if (z === undefined) break;
      if (shoreAt === null && z < 0 && z > -9000) shoreAt = k;
      if (shoreAt !== null && z <= -DEPTHS[0] && z > -9000) {
        for (const d of DEPTHS) {
          if (z <= -d) { const L = (k - shoreAt) * stepM; if (!best.has(d) || L < best.get(d)) best.set(d, L); }
        }
      }
    }
    if (shoreAt !== null) shore = Math.min(shore, shoreAt * stepM);
  }
  const profile = DEPTHS.filter((d) => best.has(d)).map((d) => [d, Math.max(30, Math.round(best.get(d)))]);
  return { profile, shoreDistM: Number.isFinite(shore) ? Math.round(shore) : null, resolutionM: Math.round(stepM) };
}

async function getSiteConditions(loc, { fc = null, tideM = 1.5, currentKt = 0.5, overrides = {} } = {}) {
  const key = canonicalKey({ k: 'site', version: S.DATA_VERSION, id: loc.id, lat: loc.latitude, lon: loc.longitude, fc: fc && fc.end, tideM, currentKt, overrides });
  return caches.site.getOrCompute(key, async () => {
    let dp = null;
    try { dp = await depthProfile(loc.latitude, loc.longitude); } catch (_) { dp = null; }
    let hs = 0.7, windKt = 20, zone = null;
    if (fc) {
      const zi = F.nearestZone(fc, loc.latitude, loc.longitude);
      const s = F.series(fc, zi);
      hs = +F.quantile(s.wave, 0.9).toFixed(2); windKt = +F.quantile(s.wind, 0.9).toFixed(1); zone = fc.zones[zi].region;
    }
    const profile = dp && dp.profile.length >= 2 ? dp.profile : null;
    const L8 = profile ? require('./siteModel').trestleLengthFor(8, { profile }) : null;
    const base = { windKt, hs, currentKt, tideM, ...overrides };
    const lPerD = overrides.lPerD || (L8 ? L8 / 8 : 37.5);
    const cls = classifySite({ ...base, lPerD });
    return {
      locationId: loc.id, name: loc.name, level: overrides.level || cls.level, classification: cls, profile,
      shoreDistM: dp ? dp.shoreDistM : null, hs: base.hs, windKt: base.windKt, currentKt: base.currentKt, tideM: base.tideM, lPerD, zone,
      source: profile ? 'BATNAS' : 'default-level', resolutionM: dp ? dp.resolutionM : null,
    };
  });
}

module.exports = { depthProfile, getSiteConditions };
