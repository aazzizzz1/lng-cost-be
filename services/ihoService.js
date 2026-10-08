/**
 * IHO World Seas Shapefile Service
 * ---------------------------------
 * Reads World_Seas_IHO_v3.shp and maps sea-names to our WeatherForecast3h region keys.
 * Used to detect which weather zone a route mid-point or bounding box crosses.
 *
 * Zone mapping matches python/processing/zones.py.
 */

const shapefile = require('shapefile');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { bbox, feature, featureCollection, intersect, simplify, union } = require('@turf/turf');
const weatherCoverage = require('./weatherCoverage');

// ──────────────────────────────────────────────────────────
// Fallback bounding boxes when shapefile can't be loaded
// (same as Python WEATHER_ZONES with a pad of 1.5 deg)
// ──────────────────────────────────────────────────────────
const FALLBACK_ZONES = {
  Laut_Andaman: { minLat: 4.0, maxLat: 6.5, minLon: 95.0, maxLon: 100.0 },
  Selat_Malaka: { minLat: 1.0, maxLat: 6.0, minLon: 98.0, maxLon: 104.5 },
  Laut_Cina_Selatan: { minLat: 1.0, maxLat: 6.5, minLon: 104.5, maxLon: 116.0 },
  Laut_Natuna: { minLat: -1.0, maxLat: 4.0, minLon: 105.0, maxLon: 112.0 },
  Laut_Karimata: { minLat: -4.5, maxLat: 1.5, minLon: 107.0, maxLon: 112.5 },
  Laut_Jawa: { minLat: -7.5, maxLat: -4.0, minLon: 105.0, maxLon: 115.5 },
  Selat_Sunda: { minLat: -7.5, maxLat: -5.0, minLon: 104.5, maxLon: 106.5 },
  Laut_Bali: { minLat: -9.2, maxLat: -7.2, minLon: 114.0, maxLon: 116.5 },
  Laut_Flores: { minLat: -9.5, maxLat: -6.0, minLon: 116.0, maxLon: 122.5 },
  Laut_Savu: { minLat: -11.5, maxLat: -8.0, minLon: 119.0, maxLon: 125.5 },
  Laut_Timor: { minLat: -11.5, maxLat: -8.0, minLon: 124.5, maxLon: 131.5 },
  Selat_Makassar: { minLat: -5.5, maxLat: 2.5, minLon: 116.0, maxLon: 121.5 },
  Laut_Sulawesi: { minLat: 0.0, maxLat: 6.5, minLon: 119.0, maxLon: 125.5 },
  Laut_Maluku: { minLat: -2.5, maxLat: 2.5, minLon: 123.0, maxLon: 128.5 },
  Laut_Halmahera: { minLat: -2.0, maxLat: 4.0, minLon: 127.0, maxLon: 132.5 },
  Laut_Banda: { minLat: -7.5, maxLat: -3.0, minLon: 124.0, maxLon: 130.5 },
  Laut_Seram: { minLat: -4.0, maxLat: 0.5, minLon: 128.0, maxLon: 133.5 },
  Laut_Arafura: { minLat: -11.5, maxLat: -5.5, minLon: 131.0, maxLon: 141.0 },
  Laut_Bismarck: { minLat: -5.5, maxLat: 0.0, minLon: 134.0, maxLon: 141.0 },
};

// ──────────────────────────────────────────────────────────
// Ray-casting point-in-polygon (coordinates in [lon, lat])
// ──────────────────────────────────────────────────────────
function pointInRing(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInGeometry(lon, lat, geometry) {
  if (!geometry) return false;
  if (geometry.type === 'Polygon') {
    return pointInRing(lon, lat, geometry.coordinates[0]);
  }
  if (geometry.type === 'MultiPolygon') {
    return geometry.coordinates.some((poly) => pointInRing(lon, lat, poly[0]));
  }
  return false;
}

// ──────────────────────────────────────────────────────────
// Map a raw IHO name to our internal zone key
// ──────────────────────────────────────────────────────────
function ihoNameToZone(rawName) {
  const n = (rawName || '').toLowerCase();
  if (n.includes('andaman')) return 'Laut_Andaman';
  if (n.includes('malacca') || n.includes('melaka')) return 'Selat_Malaka';
  if (n.includes('south china')) return 'Laut_Cina_Selatan';
  if (n.includes('natuna')) return 'Laut_Natuna';
  if (n.includes('karimata')) return 'Laut_Karimata';
  if (n.includes('java')) return 'Laut_Jawa';
  if (n.includes('sunda')) return 'Selat_Sunda';
  if (n.includes('bali')) return 'Laut_Bali';
  if (n.includes('banda')) return 'Laut_Banda';
  if (n.includes('flores')) return 'Laut_Flores';
  if (n.includes('savu') || n.includes('sawu')) return 'Laut_Savu';
  if (n.includes('timor')) return 'Laut_Timor';
  if (n.includes('makassar')) return 'Selat_Makassar';
  if (n.includes('celebes') || n.includes('sulawesi')) return 'Laut_Sulawesi';
  if (n.includes('molucca') || n.includes('molukka') || n.includes('maluku')) return 'Laut_Maluku';
  if (n.includes('halmahera')) return 'Laut_Halmahera';
  if (n.includes('seram') || n.includes('ceram')) return 'Laut_Seram';
  if (n.includes('arafura')) return 'Laut_Arafura';
  if (n.includes('bismarck')) return 'Laut_Bismarck';
  return null;
}

// ──────────────────────────────────────────────────────────
// Coordinate simplification: round to 2 dp (~1.1 km precision)
// reduces GeoJSON response from ~11 MB to ~0.5 MB
// ──────────────────────────────────────────────────────────
function simplifyRing(ring, precision = 2) {
  const f = Math.pow(10, precision);
  const out = [];
  for (const [x, y] of ring) {
    const rx = Math.round(x * f) / f;
    const ry = Math.round(y * f) / f;
    if (!out.length || out[out.length - 1][0] !== rx || out[out.length - 1][1] !== ry) {
      out.push([rx, ry]);
    }
  }
  // close the ring
  if (out.length && (out[0][0] !== out[out.length - 1][0] || out[0][1] !== out[out.length - 1][1])) {
    out.push(out[0]);
  }
  return out;
}

function simplifyGeometry(geometry) {
  if (!geometry) return geometry;
  if (geometry.type === 'Polygon') {
    return { ...geometry, coordinates: geometry.coordinates.map(ring => simplifyRing(ring)) };
  }
  if (geometry.type === 'MultiPolygon') {
    return {
      ...geometry,
      coordinates: geometry.coordinates.map(poly => poly.map(ring => simplifyRing(ring))),
    };
  }
  return geometry;
}

// ──────────────────────────────────────────────────────────
// Singleton: loads & caches shapefile on first use
// ──────────────────────────────────────────────────────────
class IHOService {
  constructor() {
    this._zones = null;      // Array<{zone, geometry}>
    this._geoJSON = null;    // Cached simplified GeoJSON
    this._weatherRegionGeometries = new Map();
    this._weatherCoverage = null;
    this._loadPromise = null;
    this._shpPath = path.join(__dirname, '../data/World_Seas_IHO_v3.shp');
    this._loadError = null;
  }

  async _load() {
    if (this._zones !== null || this._loadError) return;
    if (!this._loadPromise) this._loadPromise = this._loadData();
    return this._loadPromise;
  }

  async _loadData() {
    const zones = [];
    const regionClips = new Map(
      weatherCoverage.getRegionNames().map((region) => [region, []])
    );
    const regionBounds = weatherCoverage.getRegionNames().map((region) => {
      const bounds = weatherCoverage.getRegionBounds(region);
      return {
        region,
        bounds,
        rectangle: feature({
          type: 'Polygon',
          coordinates: [[
            [bounds.min_lon, bounds.min_lat],
            [bounds.max_lon, bounds.min_lat],
            [bounds.max_lon, bounds.max_lat],
            [bounds.min_lon, bounds.max_lat],
            [bounds.min_lon, bounds.min_lat],
          ]],
        }),
      };
    });
    const cacheKey = crypto.createHash('sha1')
      .update(JSON.stringify(regionBounds.map((r) => [r.region, r.bounds])))
      .update(String(fs.statSync(this._shpPath).mtimeMs))
      .digest('hex');
    const cached = this._readGeometryCache(cacheKey);
    if (cached) {
      this._zones = cached.zones;
      for (const [region, geometry] of Object.entries(cached.regions)) this._weatherRegionGeometries.set(region, geometry);
      return;
    }
    try {
      const source = await shapefile.open(this._shpPath);
      while (true) {
        const result = await source.read();
        if (result.done) break;
        const feat = result.value;
        const zoneName = ihoNameToZone(
          feat.properties.NAME || feat.properties.name || ''
        );
        let marineFeature = null;
        if (feat.geometry && ['Polygon', 'MultiPolygon'].includes(feat.geometry.type)) {
          marineFeature = simplify(feature(feat.geometry), { tolerance: 0.005, highQuality: false });
          const marineBounds = bbox(marineFeature);
          for (const region of regionBounds) {
            const bounds = region.bounds;
            if (
              marineBounds[0] > bounds.max_lon || marineBounds[2] < bounds.min_lon
              || marineBounds[1] > bounds.max_lat || marineBounds[3] < bounds.min_lat
            ) continue;
            const intersection = intersect(featureCollection([region.rectangle, marineFeature]));
            if (!intersection) continue;
            const pieces = intersection.geometry.type === 'Polygon'
              ? [intersection.geometry.coordinates]
              : intersection.geometry.type === 'MultiPolygon'
                ? intersection.geometry.coordinates
                : [];
            regionClips.get(region.region).push(...pieces);
          }
        }
        // Only keep regions used by WeatherForecast3h.
        if (zoneName) {
          zones.push({ zone: zoneName, geometry: marineFeature?.geometry || feat.geometry });
        }
      }
      this._zones = zones;
      for (const [region, polygons] of regionClips) {
        if (!polygons.length) {
          throw new Error(`No IHO ocean polygon intersects forecast region ${region}.`);
        }
        this._weatherRegionGeometries.set(region, {
          type: 'MultiPolygon',
          coordinates: polygons,
        });
      }
      this._writeGeometryCache(cacheKey);
    } catch (err) {
      console.warn('[IHO] Cannot build coastal forecast polygons; bounding-box fallback remains for route-zone lookup:', err.message);
      this._loadError = err.message;
      this._zones = []; // empty → fall back to bbox
      this._weatherRegionGeometries.clear();
    }
  }

  _cachePath() {
    return path.join(__dirname, '../data/weather_region_geometries.cache.json');
  }

  _readGeometryCache(key) {
    try {
      const data = JSON.parse(fs.readFileSync(this._cachePath(), 'utf8'));
      if (data.key !== key) return null;
      return weatherCoverage.getRegionNames().every((n) => data.regions[n]) && Array.isArray(data.zones)
        ? data
        : null;
    } catch {
      return null;
    }
  }

  _writeGeometryCache(key) {
    try {
      fs.writeFileSync(this._cachePath(), JSON.stringify({
        key,
        regions: Object.fromEntries(this._weatherRegionGeometries),
        zones: this._zones,
      }));
    } catch (err) {
      console.warn('[IHO] Cannot write geometry cache:', err.message);
    }
  }

  // ── Warm up in background (non-blocking). Call once at startup. ──
  warmUp() {
    if (this._zones !== null || this._loadError || this._loadPromise) return;
    this._load().catch((err) => {
      console.error('[IHO] Background load failed:', err.message);
    });
  }

  // ── Get zone for a single point ──
  async getActiveZone(lat, lon) {
    // Use shapefile polygons only if already loaded (non-blocking)
    if (this._zones && this._zones.length > 0) {
      for (const { zone, geometry } of this._zones) {
        if (pointInGeometry(lon, lat, geometry)) return zone;
      }
    }

    // Fast fallback bbox – always available, no IO cost
    for (const [zone, bb] of Object.entries(FALLBACK_ZONES)) {
      if (lat >= bb.minLat && lat <= bb.maxLat && lon >= bb.minLon && lon <= bb.maxLon) {
        return zone;
      }
    }
    return null;
  }

  // ── Get all zones intersecting a bounding box (sampled corners + centre) ──
  // Non-blocking: uses fast bbox fallback, doesn't await shapefile load.
  async getZonesForBbox(minLat, maxLat, minLon, maxLon) {
    const midLat = (minLat + maxLat) / 2;
    const midLon = (minLon + maxLon) / 2;
    const samplePoints = [
      [minLat, minLon], [minLat, maxLon],
      [maxLat, minLon], [maxLat, maxLon],
      [midLat, midLon],
    ];
    const found = new Set();
    for (const [lt, ln] of samplePoints) {
      const z = await this.getActiveZone(lt, ln);
      if (z) found.add(z);
    }
    return Array.from(found);
  }

  // ── Return GeoJSON features for all mapped zones (for Leaflet rendering) ──
  async getZoneGeoJSON() {
    if (this._geoJSON) return this._geoJSON; // serve from memory cache

    await this._load();
    const features = this._zones.map(({ zone, geometry }) => ({
      type: 'Feature',
      properties: { zone },
      geometry: simplifyGeometry(geometry),
    }));

    // Supplement missing regions with the same bounds used for Python aggregation.
    const inShapefile = new Set(this._zones.map((z) => z.zone));
    for (const [zone, bb] of Object.entries(FALLBACK_ZONES)) {
      if (!inShapefile.has(zone)) {
        features.push({
          type: 'Feature',
          properties: { zone, isFallback: true },
          geometry: {
            type: 'Polygon',
            coordinates: [[
              [bb.minLon, bb.minLat], [bb.maxLon, bb.minLat],
              [bb.maxLon, bb.maxLat], [bb.minLon, bb.maxLat],
              [bb.minLon, bb.minLat],
            ]],
          },
        });
      }
    }

    this._geoJSON = { type: 'FeatureCollection', features };
    return this._geoJSON;
  }

  async getWeatherRegionGeometry(region) {
    await this._load();
    const geometry = this._weatherRegionGeometries.get(region);
    if (!geometry && this._loadError) {
      throw new Error(`Cannot render coastal weather coverage: IHO sea polygons are unavailable (${this._loadError}).`);
    }
    return geometry || null;
  }

  async getWeatherCoverage() {
    if (this._weatherCoverage) return this._weatherCoverage;
    await this._load();
    if (this._loadError) {
      throw new Error(`Cannot render coastal weather coverage: ${this._loadError}.`);
    }
    const regionGeometries = await Promise.all(
      weatherCoverage.getRegionNames().map((region) => this.getWeatherRegionGeometry(region))
    );
    const dissolved = union(featureCollection(regionGeometries.map((geometry) => feature(geometry))));
    this._weatherCoverage = {
      type: 'Feature',
      properties: { name: 'Cakupan forecast laut mengikuti garis pantai' },
      geometry: dissolved.geometry,
    };
    return this._weatherCoverage;
  }
}

module.exports = new IHOService();
