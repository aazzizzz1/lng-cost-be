'use strict';
const L = require('../services/layered');
const data = require('../services/layered/data');
const S = require('../services/layered/siteData');
const F = require('../services/layered/forecast');
const { getSiteConditions } = require('../services/layered/siteGeo');
const { criticalPoint, levelById } = require('../services/layered/siteModel');
const { getConfigSnapshot, saveConfig } = require('../services/layered/configStore');
const fs = require('fs');
const path = require('path');

const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req)); } catch (e) { console.error('[layered]', e); res.status(e.statusCode || 500).json({ error: e.message }); }
};

const checkBody = (b = {}) => {
  if (b.stopIds && (!Array.isArray(b.stopIds) || b.stopIds.length > 10)) throw new Error('stopIds must be an array of at most 10 ids');
};

exports.catalog = wrap(async () => {
  const snapshot = await getConfigSnapshot();
  return S.withConfig(snapshot.config, snapshot.version, async () => {
    const [locations, vessels] = await Promise.all([data.loadLocations(), data.loadVessels()]);
    return {
      locations, vessels: vessels.map((v) => ({ name: v.name, capacityM3: v.capacityM3, speedKnot: v.speedKnot, draft: v.draft, rentPerDayUSD: v.rentPerDayUSD })),
      siteLevels: S.SITE_LEVELS, rcDefs: S.RC_DEFS, tomLimits: S.TOM_LIMITS, defaultDemandBbtud: data.DEFAULT_DEMAND_BBTUD, dataVersion: S.DATA_VERSION,
    };
  });
});

exports.siteCritical = wrap(async (req) => {
  const b = req.body || {};
  const snapshot = await getConfigSnapshot();
  return S.withConfig(snapshot.config, snapshot.version, async () => {
    const locations = await data.loadLocations();
    const loc = locations.find((l) => l.id === Number(b.locationId));
    if (!loc) throw new Error('locationId not found');
    const fc = await F.loadScenarios({ days: Number(b.forecastDays) || 30 });
    const site = await getSiteConditions(loc, { fc, overrides: b.overrides || {} });
    const dReq = Number(b.requiredDepthM) || 10;
    const receivers = ['LNGC', 'FSRU'];
    const critical = receivers.map((r) => criticalPoint({ name: loc.name, site, dReq: r === 'FSRU' ? Math.max(dReq, 11) : dReq, receiver: r }));
    return { location: loc, site: { ...site, levelName: levelById(site.level).name }, critical };
  });
});

exports.layer = (n) => wrap(async (req) => { checkBody(req.body); return L.runLayer(n, req.body); });
exports.runAll = wrap(async (req) => { checkBody(req.body); return L.runAll(req.body); });
exports.metrics = wrap(async () => {
  const snapshot = await getConfigSnapshot();
  return { caches: L.cacheReport(), baselines: L.listBaselines(), dataVersion: `layered-db-v${snapshot.version}`, configUpdatedAt: snapshot.updatedAt };
});
exports.getConfig = wrap(async () => getConfigSnapshot());
exports.updateConfig = wrap(async (req) => {
  const snapshot = await saveConfig(req.body?.config, req.user?.userId, req.body?.expectedVersion);
  L.clearCaches();
  return snapshot;
});
exports.clearCache = wrap(async () => { L.clearCaches(); return { ok: true }; });
exports.docs = wrap(async () => {
  const f = path.join(__dirname, '../docs/LAYERED_MODEL.md');
  return { markdown: fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '' };
});
