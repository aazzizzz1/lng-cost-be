/**
 * Spatial Routing Controller
 * ─────────────────────────────────────────────────────────────────────────────
 * REST handlers for:
 *   POST /api/spatial-routing/route          – compute / cache sea-route
 *   POST /api/spatial-routing/multi-route    – batch compute (for full SC graph)
 *   POST /api/spatial-routing/jetty          – compute berth-point for a location
 *   GET  /api/spatial-routing/route/:key     – get cached route
 *   GET  /api/spatial-routing/weather        – get weather forecast for zones
 *   GET  /api/spatial-routing/iho-zones      – return IHO zone GeoJSON
 *   GET  /api/spatial-routing/berth-reports  – list all cached jetty reports
 *   DELETE /api/spatial-routing/cache        – clear all cached routes (admin)
 *
 * Leaflet frontend only needs:
 *   • waypoints  → L.polyline(waypoints)
 *   • iho-zones  → L.geoJSON(ihoZoneGeoJSON)
 *   • weather    → overlay per zone
 */

const prisma        = require('../config/db');
const spatialSvc    = require('../services/spatialRouteService');
const weatherSvc    = require('../services/weatherService');
const ihoSvc        = require('../services/ihoService');
const weatherCoverageSvc = require('../services/weatherCoverage');

async function addWeatherGeometry(forecast, geometryByRegion) {
  return Promise.all(forecast.map(async (item) => ({
    ...item,
    geometry: await ihoSvc.getWeatherRegionGeometry(item.region)
      || geometryByRegion.get(item.region)
      || null,
  })));
}

// ─────────────────────────────────────────────────────────────────────────────
// POST /route
// Body: { origin: {name, lat, lon}, destination: {name, lat, lon},
//         draft?, waveHeight?, forceRecompute? }
// ─────────────────────────────────────────────────────────────────────────────
exports.computeRoute = async (req, res) => {
  const { origin, destination, draft, waveHeight, forceRecompute, bathyEngine, maxJettyM } = req.body;
  if (!origin?.lat || !origin?.lon || !destination?.lat || !destination?.lon) {
    return res.status(400).json({ error: 'origin and destination with lat/lon required' });
  }
  try {
    const result = await spatialSvc.computeRoute(origin, destination, {
      draft:         draft        || undefined,
      waveHeight:    waveHeight   || 0,
      forceRecompute: !!forceRecompute,
      bathyEngine:   bathyEngine === 'batnas' ? 'batnas' : 'gebco',
      maxJettyM:     maxJettyM    || 0,
    });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: 'Route computation failed', detail: e.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /multi-route
// Body: { places: [{name, lat, lon}], draft?, waveHeight?, bathyEngine?,
//         includeJetty? (default true), includeDepthProfile? (default true) }
// Returns:
//   results[]  – per-pair: distanceNm, routeKey, engineUsed, fromCache,
//                          depthProfile: {minDepth, maxDepth}
//   jettyReports{} – keyed by location name:
//                    { landKm, jettyM, berthDepth, berthLat, berthLon, engineUsed }
//   errors[]   – any failures
// ─────────────────────────────────────────────────────────────────────────────
exports.computeMultiRoute = async (req, res) => {
  let {
    places, draft, waveHeight, bathyEngine, maxJettyM,
    includeJetty = true,
    includeDepthProfile = true,
  } = req.body;
  if (!Array.isArray(places) || places.length < 2) {
    return res.status(400).json({ error: 'places[] with at least 2 entries required' });
  }

  if (!draft) {
    try {
      const smallestVessel = await prisma.vessel.findFirst({
        where: { draft: { not: null } },
        orderBy: { capacityM3: 'asc' }
      });
      if (smallestVessel && smallestVessel.draft) {
        draft = parseFloat(smallestVessel.draft);
        console.log(`[MultiRoute] Draft tidak diberikan. Menggunakan draft kapal terkecil (${smallestVessel.name}): ${draft}m`);
      } else {
        draft = 6.5;
      }
    } catch (e) {
      console.error("[MultiRoute] Gagal mengambil kapal terkecil dari database:", e);
      draft = 6.5;
    }
  }

  const routeOpts = {
    draft: draft,
    waveHeight: waveHeight || 0,
    bathyEngine: bathyEngine === 'batnas' ? 'batnas' : 'gebco',
    maxJettyM: maxJettyM || 0,
  };
  const results = [];
  const errors  = [];

  // ── Pairwise route computation ──
  for (let i = 0; i < places.length; i++) {
    for (let j = i + 1; j < places.length; j++) {
      try {
        const r = await spatialSvc.computeRoute(places[i], places[j], routeOpts);
        const entry = {
          origin:      places[i].name,
          destination: places[j].name,
          distanceNm:  r.distanceNm,
          routeKey:    r.routeKey,
          engineUsed:  r.engineUsed,
          fromCache:   r.fromCache,
        };
        if (includeDepthProfile && r.depthProfile) {
          entry.depthProfile = r.depthProfile;
        }
        results.push(entry);
      } catch (e) {
        errors.push({ pair: `${places[i].name} – ${places[j].name}`, error: e.message });
      }
    }
  }

  // ── Jetty / berth reports (one per unique place) ──
  const jettyReports = {};
  if (includeJetty) {
    await Promise.allSettled(
      places.map(async (pl) => {
        try {
          const rpt = await spatialSvc.computeJettyReport(pl.name, pl.lat, pl.lon, routeOpts);
          jettyReports[pl.name] = {
            origLat:    pl.lat,
            origLon:    pl.lon,
            landKm:     rpt.landKm,
            jettyM:     rpt.jettyM,
            berthDepth: rpt.berthDepth,
            berthLat:   rpt.berthLat,
            berthLon:   rpt.berthLon,
            engineUsed: rpt.engineUsed,
          };
        } catch (e) {
          jettyReports[pl.name] = { error: e.message };
        }
      }),
    );
  }

  res.json({ results, jettyReports: includeJetty ? jettyReports : undefined, errors });
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /jetty
// Body: { locationName, lat, lon, draft?, waveHeight?, maxJettyM? }
// ─────────────────────────────────────────────────────────────────────────────
exports.computeJetty = async (req, res) => {
  const { locationName, lat, lon, draft, waveHeight, maxJettyM, bathyEngine } = req.body;
  if (!locationName || lat == null || lon == null) {
    return res.status(400).json({ error: 'locationName, lat, lon required' });
  }
  try {
    const report = await spatialSvc.computeJettyReport(locationName, lat, lon, {
      draft:      draft     || undefined,
      waveHeight: waveHeight || 0,
      maxJettyM:  maxJettyM  || 0,
      bathyEngine: bathyEngine === 'batnas' ? 'batnas' : 'gebco',
    });
    res.json(report);
  } catch (e) {
    res.status(500).json({ error: 'Jetty computation failed', detail: e.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /route/:key
// ─────────────────────────────────────────────────────────────────────────────
exports.getRouteByKey = async (req, res) => {
  try {
    const route = await prisma.spatialRouteCache.findUnique({
      where: { routeKey: req.params.key },
    });
    if (!route) return res.status(404).json({ error: 'Route not cached' });
    res.json(route);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /weather?timestamp=<ISO-UTC>&region=<name>|latitude=<n>&longitude=<n>
// GET /weather?month=1&year=2030&mode=max (legacy monthly endpoint)
// ─────────────────────────────────────────────────────────────────────────────
exports.getWeather = async (req, res) => {
  if (req.query.latest === 'true') {
    try {
      const { timestamp, forecasts } = await weatherSvc.getLatestForecasts();
      if (!timestamp || !forecasts.length) {
        return res.status(404).json({ error: 'No 3-hour forecast is available.' });
      }
      const regionFeatures = await ihoSvc.getZoneGeoJSON();
      const geometryByRegion = new Map(
        regionFeatures.features.map((feature) => [feature.properties.zone, feature.geometry])
      );
      return res.json({
        timestamp,
        forecast: await addWeatherGeometry(forecasts, geometryByRegion),
        coverage: await ihoSvc.getWeatherCoverage(),
      });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }
  if (req.query.timestamp) {
    try {
      let forecast;
      if (req.query.region) {
        forecast = await weatherSvc.getForecastAt(req.query.region, req.query.timestamp);
      } else if (req.query.latitude != null && req.query.longitude != null) {
        forecast = await weatherSvc.getNearestForecast(
          Number(req.query.latitude), Number(req.query.longitude), req.query.timestamp
        );
      } else {
        forecast = await weatherSvc.getForecastsAt(req.query.timestamp);
      }
      if (forecast == null || (Array.isArray(forecast) && !forecast.length)) {
        return res.status(404).json({ error: 'No 3-hour forecast found for the requested timestamp.' });
      }
      return res.json({
        timestamp: req.query.timestamp,
        forecast,
      });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
  }
  const month = parseInt(req.query.month) || new Date().getMonth() + 1;
  const year  = parseInt(req.query.year)  || new Date().getFullYear();
  const mode  = req.query.mode === 'mean' ? 'mean' : 'max';
  try {
    const zones = await weatherSvc.getAllZones(month, year, mode);
    res.json({ month, year, mode, zones });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// GET /weather-geometry – static sea polygons per forecast region + dissolved coverage.
// Sent once (cacheable) instead of with every 3-hour timestamp.
exports.getWeatherGeometry = async (req, res) => {
  try {
    const names = weatherCoverageSvc.getRegionNames();
    const regions = {};
    for (const name of names) regions[name] = await ihoSvc.getWeatherRegionGeometry(name);
    res.set('Cache-Control', 'private, max-age=3600');
    res.json({ regions, coverage: await ihoSvc.getWeatherCoverage() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /iho-zones  – returns GeoJSON for Leaflet overlay
// ─────────────────────────────────────────────────────────────────────────────
exports.getIhoZones = async (req, res) => {
  try {
    const geoJSON = await ihoSvc.getZoneGeoJSON();
    res.json(geoJSON);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /berth-reports
// ─────────────────────────────────────────────────────────────────────────────
exports.getBerthReports = async (req, res) => {
  try {
    const reports = await prisma.jettyBerthReport.findMany({ orderBy: { locationName: 'asc' } });
    res.json(reports);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /cache  (admin only)
// ─────────────────────────────────────────────────────────────────────────────
exports.clearCache = async (req, res) => {
  try {
    const [routes, berths, weather, weather3h] = await Promise.all([
      prisma.spatialRouteCache.deleteMany({}),
      prisma.jettyBerthReport.deleteMany({}),
      prisma.weatherZoneCache.deleteMany({}),
      prisma.weatherForecast3h.deleteMany({}),
    ]);
    res.json({
      message: 'Cache cleared',
      routes:  routes.count,
      berths:  berths.count,
      weather: weather.count,
      weather3h: weather3h.count,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /oru-capex
// Body: { demandBbtud, province, analysisYear, inflationRate, heatingValue? }
//       (demandMmscfd also accepted for backward compat – converted to BBTUD)
// ─────────────────────────────────────────────────────────────────────────────
exports.getOruCapex = async (req, res) => {
  const { demandBbtud, demandMmscfd, province, analysisYear, inflationRate, heatingValue } = req.body;
  const hv = parseFloat(heatingValue) || 1050;
  // Accept demandBbtud directly, or convert from demandMmscfd
  const bbtud = demandBbtud != null
    ? parseFloat(demandBbtud)
    : (demandMmscfd != null ? (parseFloat(demandMmscfd) * hv) / 1000.0 : null);
  if (bbtud == null || !province) {
    return res.status(400).json({ error: 'demandBbtud (or demandMmscfd) and province required' });
  }
  try {
    const detail = await spatialSvc.getDynamicOruCapex(
      bbtud,
      province,
      parseInt(analysisYear) || new Date().getFullYear(),
      parseFloat(inflationRate) || 0.03,
      hv,
    );
    res.json({ capex: detail.finalCapexUsd, demandBbtud: bbtud, province, ...detail });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
