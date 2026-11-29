'use strict';
// MS0-MS6 site classification (fast nearest-centroid model) and trestle vs offshore vs dredging critical point.
const S = require('./siteData');
const { interpLogLog, crf } = require('./geo');
const { caches, canonicalKey } = require('./infra');

const levels = () => S.SITE_LEVELS;
const crfValue = () => crf(S.ASSUMPTIONS.finance.rate, S.ASSUMPTIONS.finance.years);

// Feature vector: wind, Hs, current, tide, log10(L per metre depth). Scales = spread of the MS table.
const feat = (w, hs, c, t, lPerD) => [w, hs, c, t, Math.log10(Math.max(1, lPerD))];

// Weighted nearest-centroid: O(7) per site, replaces slow per-site engineering lookups.
function classifySite({ windKt, hs, currentKt, tideM, lPerD }) {
  const x = feat(windKt, hs, currentKt, tideM, lPerD);
  const { weights, featureScale } = S.CLASSIFICATION;
  const scored = levels().filter((l) => l.id !== 'MS0').map((l) => ({ id: l.id, v: feat(l.W, l.Hs, l.C, l.T, l.L / l.D) })).map((c) => {
    let d2 = 0;
    for (let i = 0; i < x.length; i++) d2 += weights[i] * ((x[i] - c.v[i]) / featureScale[i]) ** 2;
    return { id: c.id, dist: Math.sqrt(d2) };
  }).sort((a, b) => a.dist - b.dist);
  const conf = scored[1] ? 1 - scored[0].dist / (scored[0].dist + scored[1].dist + 1e-12) : 1;
  return { level: scored[0].id, confidence: +conf.toFixed(3), ranking: scored.slice(0, 3) };
}

const levelById = (id) => levels().find((l) => l.id === id) || levels()[2];
const isFloating = (receiver) => receiver === 'FSRU' || receiver === 'FSU';
const effectiveLevel = (id, receiver) => {
  const l = levelById(id);
  return isFloating(receiver) && S.FSRU_SITE_OVERRIDE[id] ? { ...l, ...S.FSRU_SITE_OVERRIDE[id] } : l;
};

// Required trestle length (m) to reach depth `dReq` using a depth profile [[depthM, distM],...] or the level slope.
function trestleLengthFor(dReq, site) {
  if (site.profile && site.profile.length) {
    const p = site.profile;
    if (dReq <= p[0][0]) return p[0][1];
    for (let i = 0; i < p.length - 1; i++) {
      if (dReq <= p[i + 1][0]) { const t = (dReq - p[i][0]) / (p[i + 1][0] - p[i][0]); return p[i][1] + t * (p[i + 1][1] - p[i][1]); }
    }
    const a = p[p.length - 2], b = p[p.length - 1];
    return b[1] + ((dReq - b[0]) * (b[1] - a[1])) / Math.max(1e-9, b[0] - a[0]);
  }
  const l = levelById(site.level);
  return Math.max(50, dReq * (l.L / l.D));
}

const offshorePipeCapex = (lengthM, e, dia = S.ASSUMPTIONS.pipelineDiameterIn) =>
  interpLogLog(S.OFFSHORE_PIPE_CURVE, Math.max(0.15, lengthM / 1000)) * lengthM * dia * (1 + 0.04 * (e - 1));

function jettyCapexBase({ receiver, vesselCapacityM3, fsruStorageM3 }) {
  const jetty = S.ASSUMPTIONS.jetty;
  if (isFloating(receiver) && jetty.fsruModuleCosts?.length) {
    const storage = fsruStorageM3 || 170000;
    const row = jetty.fsruModuleCosts.find((x) => storage >= x.minStorageM3 && storage < x.maxStorageM3)
      || jetty.fsruModuleCosts[jetty.fsruModuleCosts.length - 1];
    return row.capexUsd;
  }
  if (!isFloating(receiver) && jetty.lngcCostBands?.length) {
    const capacity = vesselCapacityM3 || 15000;
    const row = jetty.lngcCostBands.find((x) => capacity >= x.minCapacityM3 && capacity < x.maxCapacityM3)
      || jetty.lngcCostBands[jetty.lngcCostBands.length - 1];
    return row.capexUsd;
  }
  return isFloating(receiver) ? jetty.fsruBaseUSD : jetty.lngcBaseUSD;
}

function marineOpex(capexUsd, lvl) {
  const anchor = S.ASSUMPTIONS.jetty.marineOpexAnchor;
  const annual = anchor?.opexUsdYr && anchor?.capexUsd
    ? anchor.opexUsdYr * (capexUsd / anchor.capexUsd) ** anchor.exponent
    : capexUsd * S.ASSUMPTIONS.jetty.opexFrac;
  return annual * lvl.opexX;
}

// Access options for one site / receiver / required depth. Returns annualised cost per option.
function accessOptions({ site, receiver = 'LNGC', dReq, material = 'steel', vesselCapacityM3, fsruStorageM3 }) {
  const lvl = effectiveLevel(site.level, receiver);
  const sc = S.TRESTLE_SCENARIO[lvl.trestleScenario];
  const L = trestleLengthFor(dReq, site);
  const jettyBase = jettyCapexBase({ receiver, vesselCapacityM3, fsruStorageM3 });
  const jettyCapex = jettyBase * lvl.capexX;
  const trestleCapex = (L + sc.pile * 5) * S.TRESTLE_UNIT_USD_PER_M[material] * sc.capex;
  const jettyOpex = marineOpex(jettyCapex / lvl.capexX, lvl);
  const trestleOpex = trestleCapex * S.TRESTLE_OPEX_FRAC * sc.opex + jettyOpex;
  const pipeCapex = offshorePipeCapex(L, lvl.E);
  const mooringCapex = S.ASSUMPTIONS.offshoreMooring.usd * lvl.capexX;
  const offshoreCapex = pipeCapex + mooringCapex;
  const offshoreOpex = offshoreCapex * S.ASSUMPTIONS.offshoreMooring.opexFrac * lvl.opexX;
  const cutDepth = Math.max(0, dReq - 4) / 2;
  const dredgingWorksCapex = L * S.ASSUMPTIONS.dredging.widthM * cutDepth * S.ASSUMPTIONS.dredging.usdPerM3;
  const dredgeCapex = dredgingWorksCapex + jettyCapex;
  const dredgeOpex = dredgingWorksCapex * S.ASSUMPTIONS.dredging.opexFrac * lvl.opexX + jettyOpex;
  const mk = (name, capex, opex, extra = {}) => ({ option: name, capex, opex, annual: capex * crfValue() + opex, ...extra });
  return {
    lengthM: L, dReq,
    options: {
      jetty: mk('jetty', jettyCapex, jettyOpex, { jettyCapex }),
      trestle: mk('trestle+jetty', trestleCapex + jettyCapex, trestleOpex, { jettyCapex, trestleCapex }),
      offshore: mk('offshore pipeline+mooring', offshoreCapex, offshoreOpex, { pipeCapex, mooringCapex }),
      dredging: mk('dredging+jetty', dredgeCapex, dredgeOpex, { dredgingWorksCapex, jettyCapex }),
    },
  };
}

// Critical length L*: the trestle length at which trestle+jetty annual cost equals offshore pipeline+mooring.
function breakevenLength({ site, receiver = 'LNGC', dReq }) {
  const diff = (L) => {
    const s2 = { ...site, profile: [[0, L], [100, L]] };
    const r = accessOptions({ site: s2, receiver, dReq });
    return r.options.trestle.annual - r.options.offshore.annual;
  };
  let lo = 50, hi = 30000;
  if (diff(lo) > 0) return { lengthM: lo, note: 'offshore cheaper at all lengths' };
  if (diff(hi) < 0) return { lengthM: hi, note: 'trestle cheaper at all lengths' };
  for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; (diff(mid) < 0 ? (lo = mid) : (hi = mid)); }
  return { lengthM: Math.round((lo + hi) / 2) };
}

// Critical point of one location: classification + cheapest access + breakeven + per-level sensitivity.
function criticalPoint({ name, site, dReq = 10, receiver = 'LNGC', vesselCapacityM3, fsruStorageM3 }) {
  const key = canonicalKey({ k: 'cp', version: S.DATA_VERSION, site: { level: site.level, profile: site.profile }, dReq, receiver, vesselCapacityM3, fsruStorageM3 });
  const hit = caches.site.get(key);
  if (hit) { caches.site.stats.hit++; return { name, ...hit }; }
  caches.site.stats.miss++;
  const acc = accessOptions({ site, receiver, dReq, vesselCapacityM3, fsruStorageM3 });
  const best = Object.entries(acc.options).sort((a, b) => a[1].annual - b[1].annual)[0];
  const be = breakevenLength({ site, receiver, dReq });
  const ladder = levels().map((l) => {
    const a = accessOptions({ site: { level: l.id, profile: null }, receiver, dReq, vesselCapacityM3, fsruStorageM3 });
    const cheapest = Object.entries(a.options).sort((x, y) => x[1].annual - y[1].annual)[0];
    return { level: l.id, lengthM: Math.round(a.lengthM), trestleAnnual: a.options.trestle.annual, offshoreAnnual: a.options.offshore.annual, best: cheapest[0] };
  });
  const flip = ladder.find((r, i) => i > 0 && r.best !== ladder[i - 1].best && r.best === 'offshore');
  const out = {
    level: site.level, receiver, requiredDepthM: dReq, requiredLengthM: Math.round(acc.lengthM),
    options: acc.options, bestOption: best[0], breakevenLengthM: be.lengthM, breakevenNote: be.note || null,
    criticalLevel: flip ? flip.level : null, ladder,
    margin: +(1 - acc.lengthM / be.lengthM).toFixed(3),
  };
  caches.site.set(key, out);
  return { name, ...out };
}

module.exports = { classifySite, levelById, effectiveLevel, trestleLengthFor, accessOptions, breakevenLength, criticalPoint, offshorePipeCapex, get CRF() { return crfValue(); } };
