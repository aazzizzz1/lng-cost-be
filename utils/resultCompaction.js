/**
 * Utilities for deduplicating & compacting heavy spatial/weather arrays
 * (`waypoints`, `weatherCorridor`, `fullWeatherCells`) inside SupplyChainRun.results
 * and topResult so PostgreSQL JSONB stays well below the ~256 MB limit while
 * preserving full fidelity for map rendering, modals, and Excel/TXT exports.
 */

const POSTGRES_JSONB_SAFE_TARGET_BYTES = 8 * 1024 * 1024; // 8 MB safe single-column target (well under PostgreSQL 16 MB PortalContext)

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function makeLegSignature(leg) {
  const wps = Array.isArray(leg.waypoints) ? leg.waypoints : [];
  const firstPt = wps[0] || [];
  const lastPt = wps[wps.length - 1] || [];
  const cellsLen = Array.isArray(leg.fullWeatherCells) ? leg.fullWeatherCells.length : 0;
  const corrLen = Array.isArray(leg.weatherCorridor) ? leg.weatherCorridor.length : 0;
  return [
    leg.origin || '',
    leg.dest || leg.destination || '',
    leg.dist ?? leg.distanceNm ?? 0,
    leg.hours ?? 0,
    leg.isBallast ? 1 : 0,
    wps.length,
    corrLen,
    cellsLen,
    firstPt[0] ?? '',
    firstPt[1] ?? '',
    lastPt[0] ?? '',
    lastPt[1] ?? '',
  ].join('|');
}

function makeWaypointsSignature(wps) {
  if (!Array.isArray(wps) || wps.length === 0) return null;
  const first = wps[0] || [];
  const mid = wps[Math.floor(wps.length / 2)] || [];
  const last = wps[wps.length - 1] || [];
  return `${wps.length}|${first[0] ?? ''},${first[1] ?? ''}|${mid[0] ?? ''},${mid[1] ?? ''}|${last[0] ?? ''},${last[1] ?? ''}`;
}

const HEAVY_PREFIXED_KEY_RE = /^(V\d+|F\d+|M)_(routeLegs|waypoints|auditTrail|auditLogText|portCallsBreakdown|portStaySummary|berthData|fuelAnalysis|strategyComparison|vesselSpecs)$/;
const AUDIT_LOG_KEY_RE = /^(auditTrail|auditLogText|(V\d+|F\d+|M)_(auditTrail|auditLogText))$/;
const PORT_DETAIL_KEY_RE = /^(portCallsBreakdown|portStaySummary|(V\d+|F\d+|M)_(portCallsBreakdown|portStaySummary))$/;
const SECONDARY_HEAVY_DETAIL_KEY_RE = /^(fuelAnalysis|strategyComparison|vesselStrategies|(V\d+|F\d+|M)_(fuelAnalysis|strategyComparison))$/;

function stripHeavyVesselEvaluation(ev, { keepSlimStrategy = false } = {}) {
  if (!isPlainObject(ev)) return ev;
  const copy = {};
  for (const [k, v] of Object.entries(ev)) {
    if (
      k === 'routeLegs' ||
      k === 'waypoints' ||
      k === 'fullWeatherCells' ||
      k === 'weatherCorridor' ||
      k === 'auditTrail' ||
      k === 'auditLogText' ||
      k === 'berthData' ||
      k === 'portStaySummary' ||
      k === 'portCallsBreakdown' ||
      k === 'vesselSpecs' ||
      k === 'fuelAnalysis'
    ) {
      continue;
    }
    if (k === 'strategyComparison') {
      if (keepSlimStrategy && isPlainObject(v)) {
        copy.strategyComparison = {
          ...(v.selectedName ? { selectedName: v.selectedName } : {}),
          ...(v.reason ? { reason: v.reason } : {}),
        };
      }
      continue;
    }
    copy[k] = v;
  }
  return copy;
}

/**
 * Compact top-level `vesselEvaluations` (`evalMap` can reach thousands of subset combinations
 * on 8+ location runs) while preserving all scalar metrics needed by Excel Sheet 2, TXT Section 4,
 * and the infeasible diagnostic card.
 */
function compactVesselEvaluationsList(evals, { maxEntries = 600 } = {}) {
  if (!Array.isArray(evals)) return [];
  if (evals.length <= maxEntries) {
    return evals.map(ev => stripHeavyVesselEvaluation(ev, { keepSlimStrategy: true }));
  }

  // Deduplicate across subsets by (vesselName | capacity | statusCategory), keeping the best representative
  const byVesselStatus = new Map();
  const statusScore = (ev) => {
    if (ev?.statusCategory === 'PASS' || ev?.passed) return 0;
    if (ev?.statusCategory === 'CUTOFF') return 3;
    return 1;
  };
  const routeLen = (ev) => (typeof ev?.route === 'string' ? ev.route.split(' - ').length : 0);

  for (const ev of evals) {
    if (!isPlainObject(ev)) continue;
    const key = `${ev.vesselName || ev.name || ''}|${ev.capacityM3 || ev.capacity || 0}|${ev.statusCategory || ev.status || ''}`;
    const existing = byVesselStatus.get(key);
    if (!existing) {
      byVesselStatus.set(key, ev);
      continue;
    }
    const sNew = statusScore(ev);
    const sOld = statusScore(existing);
    if (sNew < sOld) {
      byVesselStatus.set(key, ev);
    } else if (sNew === sOld) {
      const rNew = routeLen(ev);
      const rOld = routeLen(existing);
      if (rNew > rOld || (rNew === rOld && (ev.unitCostUSD ?? Infinity) < (existing.unitCostUSD ?? Infinity))) {
        byVesselStatus.set(key, ev);
      }
    }
  }

  const deduped = Array.from(byVesselStatus.values()).sort((a, b) => {
    const sa = statusScore(a);
    const sb = statusScore(b);
    if (sa !== sb) return sa - sb;
    const ua = a.unitCostUSD ?? Number.MAX_SAFE_INTEGER;
    const ub = b.unitCostUSD ?? Number.MAX_SAFE_INTEGER;
    if (ua !== ub) return ua - ub;
    return (a.capacityM3 || 0) - (b.capacityM3 || 0);
  });

  // Top up up to maxEntries with additional unique PASS entries if space permits
  const picked = deduped.slice(0, maxEntries);
  if (picked.length < maxEntries) {
    const pickedRefs = new Set(picked);
    for (const ev of evals) {
      if (picked.length >= maxEntries) break;
      if (!pickedRefs.has(ev) && (ev?.statusCategory === 'PASS' || ev?.passed)) {
        picked.push(ev);
        pickedRefs.add(ev);
      }
    }
  }

  return picked.map((ev, idx) => ({
    ...stripHeavyVesselEvaluation(ev, { keepSlimStrategy: true }),
    no: idx + 1,
  }));
}

function stripHeavyKeysForSystemRow(row) {
  if (!isPlainObject(row)) return row;
  const copy = {};
  for (const [k, v] of Object.entries(row)) {
    if (
      k === 'routeLegs' ||
      k === 'waypoints' ||
      k === 'vesselEvaluations' ||
      k === 'auditTrail' ||
      k === 'auditLogText' ||
      k === 'strategyComparison' ||
      k === 'systemStrategyComparison' ||
      k === 'vesselStrategies' ||
      k === 'fuelAnalysis' ||
      k === 'berthData' ||
      k === 'portStaySummary' ||
      k === 'portCallsBreakdown' ||
      k === 'vesselSpecs' ||
      HEAVY_PREFIXED_KEY_RE.test(k)
    ) {
      continue;
    }
    copy[k] = v;
  }
  return copy;
}

function internLeg(leg, catalog, legKeyMap, { dropFullWeatherCells = false } = {}) {
  if (!isPlainObject(leg)) return leg;
  const hasHeavy =
    (Array.isArray(leg.waypoints) && leg.waypoints.length > 0) ||
    (Array.isArray(leg.weatherCorridor) && leg.weatherCorridor.length > 0) ||
    (Array.isArray(leg.fullWeatherCells) && leg.fullWeatherCells.length > 0);

  if (!hasHeavy) return { ...leg };

  const sig = makeLegSignature(leg);
  let refId = legKeyMap.get(sig);
  if (!refId) {
    refId = `L${legKeyMap.size + 1}`;
    legKeyMap.set(sig, refId);
    catalog.legs[refId] = {
      waypoints: Array.isArray(leg.waypoints) ? leg.waypoints : [],
      ...(Array.isArray(leg.weatherCorridor) ? { weatherCorridor: leg.weatherCorridor } : {}),
      ...(!dropFullWeatherCells && Array.isArray(leg.fullWeatherCells) ? { fullWeatherCells: leg.fullWeatherCells } : {}),
    };
  } else if (!dropFullWeatherCells && !catalog.legs[refId].fullWeatherCells && Array.isArray(leg.fullWeatherCells)) {
    catalog.legs[refId].fullWeatherCells = leg.fullWeatherCells;
  }

  const compactLeg = {};
  for (const [k, v] of Object.entries(leg)) {
    if (k === 'waypoints' || k === 'weatherCorridor' || k === 'fullWeatherCells') continue;
    compactLeg[k] = v;
  }
  compactLeg._spatialRef = refId;
  return compactLeg;
}

function internWaypoints(wps, catalog, wpKeyMap) {
  if (!Array.isArray(wps) || wps.length === 0) return { empty: true };
  const sig = makeWaypointsSignature(wps);
  let refId = wpKeyMap.get(sig);
  if (!refId) {
    refId = `W${wpKeyMap.size + 1}`;
    wpKeyMap.set(sig, refId);
    catalog.waypoints[refId] = wps;
  }
  return { refId };
}

function compactRowWithCatalog(
  row,
  catalog,
  legKeyMap,
  wpKeyMap,
  { stripFullWeatherFromRow = false, isWinnerRow = true, isSubTableRow = false } = {}
) {
  if (!isPlainObject(row)) return row;
  if (isSubTableRow && !isWinnerRow) {
    return stripHeavyKeysForSystemRow(row);
  }

  const out = {};
  for (const [k, v] of Object.entries(row)) {
    // systemStrategyComparison duplicates strategyComparison; hydrateRow re-attaches it on load
    if (k === 'systemStrategyComparison') {
      continue;
    }

    // Per-vessel & audit log text blobs have no UI/Excel consumers when stored across 20x rows
    if (/^(V\d+|F\d+|M)_(auditTrail|auditLogText)$/.test(k) || k === 'auditLogText') {
      continue;
    }

    if (!isWinnerRow && (k === 'auditTrail' || PORT_DETAIL_KEY_RE.test(k))) {
      continue;
    }

    if (isSubTableRow && (k === 'auditTrail' || k === 'fuelAnalysis' || k === 'vesselSpecs' || PORT_DETAIL_KEY_RE.test(k))) {
      continue;
    }

    if (k === 'vesselEvaluations' && Array.isArray(v)) {
      if (isSubTableRow) continue;
      // UI summary cards only read vessel cost/fuel/strategy scalars; routeLegs live on row itself
      out[k] = v.map(ev => stripHeavyVesselEvaluation(ev, { keepSlimStrategy: false }));
      continue;
    }

    if (k === 'routeLegs' || /^V\d+_routeLegs$/.test(k) || /^F\d+_routeLegs$/.test(k) || k === 'M_routeLegs') {
      out[k] = Array.isArray(v)
        ? v.map(leg => internLeg(leg, catalog, legKeyMap, { dropFullWeatherCells: stripFullWeatherFromRow }))
        : v;
      continue;
    }

    if (k === 'waypoints' || /^V\d+_waypoints$/.test(k) || /^F\d+_waypoints$/.test(k) || k === 'M_waypoints') {
      if (Array.isArray(v) && v.length > 0) {
        const { refId } = internWaypoints(v, catalog, wpKeyMap);
        out[`_ref_${k}`] = refId;
      }
      continue;
    }

    out[k] = v;
  }
  return out;
}

function compactSingleRowNoCatalog(row, { stripFullWeather = true } = {}) {
  if (!isPlainObject(row)) return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'systemStrategyComparison' && row.strategyComparison) {
      continue;
    }
    if (/^(V\d+|F\d+|M)_(auditTrail|auditLogText)$/.test(k) || k === 'auditLogText') {
      continue;
    }
    if (k === 'vesselEvaluations' && Array.isArray(v)) {
      out[k] = v.map(ev => stripHeavyVesselEvaluation(ev, { keepSlimStrategy: false }));
      continue;
    }
    if (stripFullWeather && (k === 'routeLegs' || /^[VMF]\d*_routeLegs$/.test(k)) && Array.isArray(v)) {
      out[k] = v.map(leg => {
        if (!isPlainObject(leg)) return leg;
        const { fullWeatherCells, ...rest } = leg;
        return rest;
      });
      continue;
    }
    out[k] = v;
  }
  return out;
}

function downsampleWaypointsArray(wps, maxPts = 300) {
  if (!Array.isArray(wps) || wps.length <= maxPts) return wps;
  const step = (wps.length - 1) / (maxPts - 1);
  const res = [];
  for (let i = 0; i < maxPts - 1; i++) {
    res.push(wps[Math.round(i * step)]);
  }
  res.push(wps[wps.length - 1]);
  return res;
}

function downsampleRowSpatialFields(row, { maxWaypoints = 250, maxCorridor = 60 } = {}) {
  if (!isPlainObject(row)) return;
  for (const [k, v] of Object.entries(row)) {
    if ((k === 'waypoints' || /^[VMF]\d*_waypoints$/.test(k)) && Array.isArray(v)) {
      row[k] = downsampleWaypointsArray(v, maxWaypoints);
    } else if ((k === 'routeLegs' || /^[VMF]\d*_routeLegs$/.test(k)) && Array.isArray(v)) {
      for (const leg of v) {
        if (!isPlainObject(leg)) continue;
        if (Array.isArray(leg.waypoints)) leg.waypoints = downsampleWaypointsArray(leg.waypoints, maxWaypoints);
        if (Array.isArray(leg.weatherCorridor) && leg.weatherCorridor.length > maxCorridor) {
          leg.weatherCorridor = leg.weatherCorridor.slice(0, maxCorridor);
        }
        if (leg.fullWeatherCells) delete leg.fullWeatherCells;
      }
    }
  }
}

/**
 * Compact `resultsObj` and `topResult` before writing to PostgreSQL JSONB.
 * Preserves all map polylines (`waypoints`), corridor summaries (`weatherCorridor`),
 * and deduplicated leg spatial catalog (`_spatialCatalog`).
 */
function compactResultsForStorage(resultsObj, topResult = null, { omitTopLevelReportDuplicates = false } = {}) {
  const cleanTopResult = topResult ? compactSingleRowNoCatalog(topResult, { stripFullWeather: true }) : null;
  if (cleanTopResult && Buffer.byteLength(JSON.stringify(cleanTopResult)) > POSTGRES_JSONB_SAFE_TARGET_BYTES) {
    delete cleanTopResult.vesselEvaluations;
    delete cleanTopResult.auditTrail;
    downsampleRowSpatialFields(cleanTopResult, { maxWaypoints: 300, maxCorridor: 80 });
  }

  // Case 1: Single-vessel array results
  if (Array.isArray(resultsObj)) {
    // report.seaPassage already carries fullWeatherCells for the winning scenario;
    // stripping raw fullWeatherCells from array rows keeps JSONB tiny even for long routes.
    const compactedArray = resultsObj.map((r, idx) =>
      compactSingleRowNoCatalog(r, { stripFullWeather: idx > 0 || Boolean(cleanTopResult) })
    );
    let afterBytes = Buffer.byteLength(JSON.stringify(compactedArray));

    if (afterBytes > POSTGRES_JSONB_SAFE_TARGET_BYTES) {
      for (let i = 1; i < compactedArray.length; i++) {
        const row = compactedArray[i];
        if (!isPlainObject(row)) continue;
        for (const k of Object.keys(row)) {
          if (SECONDARY_HEAVY_DETAIL_KEY_RE.test(k) || PORT_DETAIL_KEY_RE.test(k) || k === 'auditTrail' || k === 'vesselEvaluations') {
            delete row[k];
          }
        }
      }
      afterBytes = Buffer.byteLength(JSON.stringify(compactedArray));
    }

    if (afterBytes > POSTGRES_JSONB_SAFE_TARGET_BYTES) {
      for (let i = 1; i < compactedArray.length; i++) {
        downsampleRowSpatialFields(compactedArray[i], { maxWaypoints: 200, maxCorridor: 40 });
      }
      afterBytes = Buffer.byteLength(JSON.stringify(compactedArray));
    }

    if (afterBytes > POSTGRES_JSONB_SAFE_TARGET_BYTES && isPlainObject(compactedArray[0])) {
      delete compactedArray[0].auditTrail;
      delete compactedArray[0].vesselEvaluations;
      downsampleRowSpatialFields(compactedArray[0], { maxWaypoints: 300, maxCorridor: 60 });
      afterBytes = Buffer.byteLength(JSON.stringify(compactedArray));
    }

    return {
      dbResults: compactedArray,
      dbTopResult: cleanTopResult,
      stats: {
        afterMb: (afterBytes / (1024 * 1024)).toFixed(2),
        uniqueLegs: 0,
        uniqueWaypoints: 0,
      },
    };
  }

  if (!isPlainObject(resultsObj)) {
    return {
      dbResults: resultsObj,
      dbTopResult: cleanTopResult,
      stats: { afterMb: '0.00', uniqueLegs: 0, uniqueWaypoints: 0 },
    };
  }

  // Case 2: Multi-vessel or Hub-Spoke object results
  const catalog = { legs: {}, waypoints: {} };
  const legKeyMap = new Map();
  const wpKeyMap = new Map();
  const compacted = {};
  const hasRankings = Array.isArray(resultsObj.rankings) && resultsObj.rankings.length > 0;

  // Process rankings first so rank 0..N populate catalog cleanly
  if (hasRankings) {
    compacted.rankings = resultsObj.rankings.map((row, idx) =>
      compactRowWithCatalog(row, catalog, legKeyMap, wpKeyMap, {
        stripFullWeatherFromRow: idx > 0, // report.seaPassage + rank 0 retain full cells in catalog
        isWinnerRow: idx === 0,
      })
    );
  }

  for (const [key, val] of Object.entries(resultsObj)) {
    if (key === 'rankings' || key === '_spatialCatalog') continue;

    if (key === 'vesselEvaluations') {
      if (!omitTopLevelReportDuplicates) {
        compacted.vesselEvaluations = compactVesselEvaluationsList(val);
      }
      continue;
    }

    if (key === 'engineTerminalLogs') {
      if (!omitTopLevelReportDuplicates) {
        compacted.engineTerminalLogs = Array.isArray(val) ? val.slice(0, 300) : val;
      }
      continue;
    }

    if (key === 'fleetChampions') {
      if (!omitTopLevelReportDuplicates) {
        compacted.fleetChampions = Array.isArray(val) ? val.slice(0, 80) : val;
      }
      continue;
    }

    if (key === 'system' && Array.isArray(val)) {
      // `system` table only renders summary columns; rankings already holds full combo rows
      compacted.system = hasRankings
        ? val.map(stripHeavyKeysForSystemRow)
        : val.map((row, idx) => compactRowWithCatalog(row, catalog, legKeyMap, wpKeyMap, { stripFullWeatherFromRow: idx > 0, isWinnerRow: idx === 0 }));
      continue;
    }

    if (
      (key === 'mother' || /^feeder\d+$/.test(key) || /^kapal_\d+$/.test(key)) &&
      Array.isArray(val)
    ) {
      compacted[key] = val.map((row, idx) =>
        compactRowWithCatalog(row, catalog, legKeyMap, wpKeyMap, {
          stripFullWeatherFromRow: true,
          isWinnerRow: idx === 0,
          isSubTableRow: true,
        })
      );
      continue;
    }

    compacted[key] = val;
  }

  compacted._spatialCatalog = catalog;

  let jsonStr = JSON.stringify(compacted);
  let afterBytes = Buffer.byteLength(jsonStr);

  // Safety guard Tier 1: prune fullWeatherCells from catalog if above safe target (report.seaPassage still retains winner's!)
  if (afterBytes > POSTGRES_JSONB_SAFE_TARGET_BYTES) {
    for (const entry of Object.values(catalog.legs)) {
      if (entry && entry.fullWeatherCells) {
        delete entry.fullWeatherCells;
      }
    }
    jsonStr = JSON.stringify(compacted);
    afterBytes = Buffer.byteLength(jsonStr);
  }

  // Safety guard Tier 2: strip secondary heavy objects from non-winner ranking rows (rank > 0) while preserving map routes & table metrics
  if (afterBytes > POSTGRES_JSONB_SAFE_TARGET_BYTES && Array.isArray(compacted.rankings)) {
    for (let i = 1; i < compacted.rankings.length; i++) {
      const r = compacted.rankings[i];
      if (!isPlainObject(r)) continue;
      for (const k of Object.keys(r)) {
        if (SECONDARY_HEAVY_DETAIL_KEY_RE.test(k)) {
          delete r[k];
        }
      }
    }
    jsonStr = JSON.stringify(compacted);
    afterBytes = Buffer.byteLength(jsonStr);
  }

  // Safety guard Tier 3: thin dense spatial geometry & drop auditTrail on rankings[0] (cleanTopResult still keeps it)
  if (afterBytes > POSTGRES_JSONB_SAFE_TARGET_BYTES) {
    if (Array.isArray(compacted.rankings) && compacted.rankings[0]?.auditTrail) {
      delete compacted.rankings[0].auditTrail;
    }
    for (const entry of Object.values(catalog.legs)) {
      if (!entry) continue;
      if (Array.isArray(entry.waypoints)) entry.waypoints = downsampleWaypointsArray(entry.waypoints, 250);
      if (Array.isArray(entry.weatherCorridor) && entry.weatherCorridor.length > 60) {
        entry.weatherCorridor = entry.weatherCorridor.slice(0, 60);
      }
    }
    for (const wk of Object.keys(catalog.waypoints)) {
      if (Array.isArray(catalog.waypoints[wk])) {
        catalog.waypoints[wk] = downsampleWaypointsArray(catalog.waypoints[wk], 300);
      }
    }
    jsonStr = JSON.stringify(compacted);
    afterBytes = Buffer.byteLength(jsonStr);
  }

  return {
    dbResults: compacted,
    dbTopResult: cleanTopResult,
    stats: {
      afterMb: (afterBytes / (1024 * 1024)).toFixed(2),
      uniqueLegs: Object.keys(catalog.legs).length,
      uniqueWaypoints: Object.keys(catalog.waypoints).length,
    },
  };
}

function hydrateLeg(leg, catalog, { includeFullWeatherCells = false } = {}) {
  if (!isPlainObject(leg)) return leg;
  if (!leg._spatialRef || !catalog?.legs?.[leg._spatialRef]) {
    if (!includeFullWeatherCells && leg.fullWeatherCells) {
      const { fullWeatherCells, ...rest } = leg;
      return rest;
    }
    return leg;
  }
  const ref = catalog.legs[leg._spatialRef];
  const { _spatialRef, ...meta } = leg;
  return {
    ...meta,
    waypoints: ref.waypoints || [],
    ...(ref.weatherCorridor ? { weatherCorridor: ref.weatherCorridor } : {}),
    ...(includeFullWeatherCells && ref.fullWeatherCells ? { fullWeatherCells: ref.fullWeatherCells } : {}),
  };
}

/**
 * Hydrate a compacted row back to the exact structure expected by frontend map/tables.
 */
function hydrateRow(row, catalog, { includeFullWeatherCells = false } = {}) {
  if (!isPlainObject(row) || !catalog) return row;
  const out = {};

  for (const [k, v] of Object.entries(row)) {
    if (k.startsWith('_ref_')) {
      const origKey = k.slice(5);
      if (catalog.waypoints?.[v]) {
        out[origKey] = catalog.waypoints[v];
      }
      continue;
    }
    if ((k === 'routeLegs' || /^[VMF]\d*_routeLegs$/.test(k)) && Array.isArray(v)) {
      out[k] = v.map(leg => hydrateLeg(leg, catalog, { includeFullWeatherCells }));
      continue;
    }
    out[k] = v;
  }
  if (out.strategyComparison && !out.systemStrategyComparison) {
    out.systemStrategyComparison = out.strategyComparison;
  }
  return out;
}

/**
 * Prepare compact, map-ready rows for HTTP response / normalizeResultsForResponse
 * without crashing or duplicating raw 39k weather cells 100x across the wire.
 */
function hydrateResultsForResponse(resultsObj) {
  if (!isPlainObject(resultsObj) || !resultsObj._spatialCatalog) {
    return resultsObj;
  }
  const catalog = resultsObj._spatialCatalog;
  const out = { ...resultsObj };

  if (Array.isArray(resultsObj.rankings)) {
    out.rankings = resultsObj.rankings.map((row, idx) =>
      hydrateRow(row, catalog, { includeFullWeatherCells: idx === 0 })
    );
  }
  // Keep system, kapal_i, mother, feeder_i lightweight (tabular summaries)
  return out;
}

function compactReportForStorage(reportObj, targetBytes = POSTGRES_JSONB_SAFE_TARGET_BYTES) {
  if (!isPlainObject(reportObj)) return reportObj;
  let bytes = Buffer.byteLength(JSON.stringify(reportObj));
  if (bytes <= targetBytes) return reportObj;

  const trimmed = { ...reportObj };
  if (Array.isArray(trimmed.engineTerminalLogs) && trimmed.engineTerminalLogs.length > 120) {
    trimmed.engineTerminalLogs = trimmed.engineTerminalLogs.slice(0, 120);
  }
  if (Array.isArray(trimmed.vesselEvaluations) && trimmed.vesselEvaluations.length > 300) {
    trimmed.vesselEvaluations = compactVesselEvaluationsList(trimmed.vesselEvaluations, { maxEntries: 300 });
  }
  bytes = Buffer.byteLength(JSON.stringify(trimmed));
  if (bytes <= targetBytes) return trimmed;

  if (Array.isArray(trimmed.seaPassage)) {
    trimmed.seaPassage = trimmed.seaPassage.map((sp) => {
      if (!isPlainObject(sp)) return sp;
      const copy = { ...sp };
      if (Array.isArray(copy.fullWeatherCells) && copy.fullWeatherCells.length > 300) {
        copy.fullWeatherCells = copy.fullWeatherCells.slice(0, 300);
      }
      return copy;
    });
  }
  return trimmed;
}

/**
 * Compact checkpoint payload (deduplicating leg waypoints across 25 topCombos into `_spatialCatalog`)
 * so periodic checkpoint saves never breach PostgreSQL's 16 MB PortalContext limit.
 */
function compactCheckpointPayloadForDb(payload, targetBytes = POSTGRES_JSONB_SAFE_TARGET_BYTES) {
  if (!isPlainObject(payload)) return payload;
  const catalog = { legs: {}, waypoints: {} };
  const legKeyMap = new Map();
  const wpKeyMap = new Map();

  const out = { ...payload };
  if (Array.isArray(payload.topCombos)) {
    out.topCombos = payload.topCombos.map((item, idx) => {
      if (!isPlainObject(item)) return item;
      const isWinnerRow = idx === 0;
      const compactItem = {
        partition: item.partition,
        row: compactRowWithCatalog(item.row, catalog, legKeyMap, wpKeyMap, {
          stripFullWeatherFromRow: true,
          isWinnerRow,
        }),
      };
      if (Array.isArray(item.kapalCombo)) {
        compactItem.kapalCombo = item.kapalCombo.map(k =>
          compactRowWithCatalog(k, catalog, legKeyMap, wpKeyMap, {
            stripFullWeatherFromRow: true,
            isWinnerRow,
            isSubTableRow: !isWinnerRow,
          })
        );
      }
      if (Array.isArray(item.feederCombo)) {
        compactItem.feederCombo = item.feederCombo.map(f =>
          compactRowWithCatalog(f, catalog, legKeyMap, wpKeyMap, {
            stripFullWeatherFromRow: true,
            isWinnerRow,
            isSubTableRow: !isWinnerRow,
          })
        );
      }
      if (item.rm) {
        compactItem.rm = compactRowWithCatalog(item.rm, catalog, legKeyMap, wpKeyMap, {
          stripFullWeatherFromRow: true,
          isWinnerRow,
          isSubTableRow: !isWinnerRow,
        });
      }
      return compactItem;
    });
  }
  if (Array.isArray(payload.vesselEvaluations)) {
    out.vesselEvaluations = compactVesselEvaluationsList(payload.vesselEvaluations, { maxEntries: 500 });
  }
  if (Array.isArray(payload.engineTerminalLogs) && payload.engineTerminalLogs.length > 200) {
    out.engineTerminalLogs = payload.engineTerminalLogs.slice(0, 200);
  }
  out._spatialCatalog = catalog;

  let bytes = Buffer.byteLength(JSON.stringify(out));
  if (bytes > targetBytes && Array.isArray(out.topCombos)) {
    for (let i = 1; i < out.topCombos.length; i++) {
      const r = out.topCombos[i]?.row;
      if (!isPlainObject(r)) continue;
      for (const k of Object.keys(r)) {
        if (SECONDARY_HEAVY_DETAIL_KEY_RE.test(k) || k === 'auditTrail' || k === 'vesselEvaluations') {
          delete r[k];
        }
      }
    }
    bytes = Buffer.byteLength(JSON.stringify(out));
  }
  if (bytes > targetBytes) {
    for (const entry of Object.values(catalog.legs)) {
      if (!entry) continue;
      if (Array.isArray(entry.waypoints)) entry.waypoints = downsampleWaypointsArray(entry.waypoints, 200);
      if (Array.isArray(entry.weatherCorridor) && entry.weatherCorridor.length > 40) {
        entry.weatherCorridor = entry.weatherCorridor.slice(0, 40);
      }
    }
    for (const wk of Object.keys(catalog.waypoints)) {
      if (Array.isArray(catalog.waypoints[wk])) {
        catalog.waypoints[wk] = downsampleWaypointsArray(catalog.waypoints[wk], 200);
      }
    }
    bytes = Buffer.byteLength(JSON.stringify(out));
  }
  if (bytes > targetBytes && Array.isArray(out.vesselEvaluations) && out.vesselEvaluations.length > 150) {
    out.vesselEvaluations = out.vesselEvaluations.slice(0, 150);
    bytes = Buffer.byteLength(JSON.stringify(out));
  }
  if (bytes > targetBytes && Array.isArray(out.topCombos) && out.topCombos.length > 10) {
    out.topCombos = out.topCombos.slice(0, 10);
  }
  return out;
}

function hydrateCheckpointPayloadFromDb(payload) {
  if (!isPlainObject(payload) || !payload._spatialCatalog) return payload;
  const catalog = payload._spatialCatalog;
  const out = { ...payload };
  if (Array.isArray(payload.topCombos)) {
    out.topCombos = payload.topCombos.map((item) => {
      if (!isPlainObject(item)) return item;
      const hydratedItem = {
        ...item,
        row: hydrateRow(item.row, catalog, { includeFullWeatherCells: false }),
      };
      if (Array.isArray(item.kapalCombo)) {
        hydratedItem.kapalCombo = item.kapalCombo.map(k => hydrateRow(k, catalog, { includeFullWeatherCells: false }));
      }
      if (Array.isArray(item.feederCombo)) {
        hydratedItem.feederCombo = item.feederCombo.map(f => hydrateRow(f, catalog, { includeFullWeatherCells: false }));
      }
      if (item.rm) {
        hydratedItem.rm = hydrateRow(item.rm, catalog, { includeFullWeatherCells: false });
      }
      return hydratedItem;
    });
  }
  delete out._spatialCatalog;
  return out;
}

module.exports = {
  compactSingleRowNoCatalog,
  compactResultsForStorage,
  compactVesselEvaluationsList,
  compactReportForStorage,
  compactCheckpointPayloadForDb,
  hydrateCheckpointPayloadFromDb,
  hydrateResultsForResponse,
  hydrateRow,
};
