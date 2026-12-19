// Single-vessel logic:
// - Generate all permutations of selectedLocations -> evaluate each route with each vessel.
// - Compute RTD, working volume, capacity feasibility, CAPEX (tank + ORU), OPEX (fuel/port/rent/ORU).
// - Optional: shareTerminalORU splits terminal ORU by 50% when enabled.
//

// Holtrop & Mennen speed-loss model (imported from weatherService)
const { calcSpeedLoss } = require('../services/weatherService');
// Spatial route service: dynamic per-segment voyage hours (bathymetry-aware)
const {
  computeDynamicVoyageHours,
  computeRoute,
  computeJettyReport,
  makeRouteKey,
  getPiancSpeedBand,
  geodesicNm,
} = require('../services/spatialRouteService');
// Port Operations Service (Berth, Unberth, Pre-Cargo, Cargo Transfer, Post-Cargo for RC1-RC4)
const {
  evaluateMarineFuelAndVoyageEconomics,
  estimateCargoPhaseLossesM3,
  calculateCRF,
  resolveVesselEngineMode,
} = require('../services/marineFuelEngineService');
const {
  solveVoyageScheduleAndPortOperations,
  getVesselSizeClass,
  getCappedVesselPumpRate,
  calculatePortCallDuration,
} = require('../services/portOperationService');
const prisma = require('../config/db');
const { updateJobProgress } = require('../services/runProgressService');
const { compactVesselEvaluationsList, compactSingleRowNoCatalog } = require('../utils/resultCompaction');
const { recordAndPrintAuditTrail } = require('./supplychainAuditLogger');
const { solveAlnsRoutes, heldKarpOrders, permutations, HELD_KARP_MAX_LOCATIONS } = require('./routing');
// Katalog referensi Layer 1 disimpan di PostgreSQL dan dimuat in-place oleh referenceData.ensureLoaded().
const terminalMasterList = require('../services/layer1/referenceData').terminalMaster;

// Infrastructure Cost Engine (Layer 1 Datasets: Trestle, Jetty, ORF, Tank, Regas, Pipelines)
const {
  getInflationMultiplier,
  getKursUsdIdr,
  recommendPipelineDiameter,
  resolveSiteConditionAndKey,
  getTankStorageCapex,
  getOrfCapex,
  getRegasPumpCapex,
  getJettyLngcCapex,
  getJettyFsruCapex,
  getTrestleCapex,
  getTrestlePipelineCapex,
  getOffshorePipelineCapex,
  getOnshorePipelineCapex,
  getFsruCost,
  getFsuCost,
  fsruData,
  fsuData,
  calculateReferenceCaseCapex,
  evaluateAllReferenceCases,
} = require('./infrastructureCostEngine');

// Specific Fuel Consumption standards (IMO 4th GHG Study Table 19)
const SCF_LNG = 165; // g/kWh (Dual-fuel LNG)
const SCF_MGO = 190; // g/kWh (MGO/MDO)

// Twin-vessel probability logic:
// - For each ratio (e.g., 50:50, 60:40...), split selectedLocations into two sets by combination count.
// - Run the single-vessel engine independently on each set.
// - Enforce same vessel pairing or fixed vessel names if provided.
// - Sum CAPEX/OPEX/Unit Cost per pairing and rank ascending by Total Cost USD/MMBTU.

/**
 * ENERGIS N-DIMENSIONAL SUPPLY CHAIN ENGINE (JS PORT)
 * ===================================================
 * Kode Python pada notebook (run_simulation, calc_mother, calc_route, dll)
 * dipetakan ke fungsi-fungsi JS berikut:
 *
 * 1) Konversi Demand (Formula 1: Dem_m3)
 * - Python:  Demm3 = DemBBTUD * 1000 / LNGec
 * - JS:      di runSupplyChainModel / runSupplyChainModelRisk
 * demand_m3_day = sum( (demandBBTUD[l] / 24.04) * 1000 )
 *
 * 2) RTD & Penjadwalan (Formula 2: Tsailing, Tport, RTD)
 * - Python:  Tsailing = Σ(D_i / Vkapal) * (1 + Risk P2_II.3)
 * Tport   = Loading + Unloading * (Risiko II.2, II.5)
 * RTD     = (Tsailing + Tport) / 24
 * - JS:
 * • runSupplyChainModel: sailingTime, totalLoadingTime → RTD (no-risk)
 * • runSupplyChainModelRisk: sailing_time_voyage, fuel_berth_start/next
 * memakai getRiskImpact(P2_Durasi, II.2 / II.3 / II.5)
 *
 * 3) Kapasitas & Utilitas Kapal (Formula 3: Buffer, Wvol, Nomcap, Util)
 * - Python:  Buffer, Wvol, Nomcap, Voyages/year, Util
 * - JS:      di kedua engine single:
 * buffer_day, working_volume_lngc, nominal_capacity,
 * days_stock, voyages_year, Utilitasi_Factor_LNGC,
 * Batas_Maksimum_Utilisasi_LNGC
 *
 * 4) CAPEX (Formula 4: Storage, CAPEXloc, CAPEXterm)
 * - Python:  Storage dibulatkan ke 100/500 m3, GF, inflasi, Risk P3
 * - JS:
 * • runSupplyChainModel: CAPEX tanpa risiko (tank + ORU)
 * • runSupplyChainModelRisk:
 * - impact_capex_start (II.6, II.7, II.8, P3_Biaya_Investasi)
 * - impact_capex_end   (II.1, P3_Biaya_Investasi)
 * → capex_loc_map, capex_terminal_risked, total_capex
 *
 * 5) OPEX (Formula 5: Cfuel, Cport, Crent, OPEXfac)
 * - Python:  fuel voyage/ballast/berth, port LTP+Delay, 5% CAPEX * Risk P1
 * - JS:
 * • No-risk: fuel_voyage, fuel_ballast, fuel_berth, lng_fuel_cost,
 * port_cost (portCostPerLocation), rent_cost, opex_oru = 5% CAPEX
 * • Risk:    risk-based time & cost:
 * - P2_Durasi → impact_sailing, impact_berth_start/next
 * - P1_BOP    → impact_port_start/next, impact_opex_start/end
 *
 * 6) System Cost (Formula 6: SystemCost USD/MMBTU)
 * - Python:  kombinasi N-kapal (partition + cross-join) → System CAPEX/OPEX/System Cost
 * - JS:
 * • Untuk 1 kapal: runSupplyChainModel / runSupplyChainModelRisk
 * langsung menghasilkan 'Total CAPEX (USD)', 'Total OPEX (USD/year)',
 * dan 'Total Cost USD/MMBTU' per skenario.
 * • Untuk 2 kapal (N=2): runTwoVesselProbabilityModel / Risk:
 * - membagi lokasi → 2 cluster (ratios 50:50, 60:40, ...)
 * - memanggil engine single-kapal untuk setiap cluster
 * - menjumlahkan CAPEX/OPEX/Cost per pairing → 'total' (system table)
 * • Untuk Hub & Spoke: runHubSpoke*Model* akan menjadi tempat porting
 * langsung dari blok "CABANG 2: HUB & SPOKE" di Python.
 *
 * 7) Risk DB (risk_df / mapping_ii_to_p)
 * - Python: risk_df + get_risk_value_from_db + build_risk_dictionary
 * - JS:     Prisma model RiskMatrix + buildRiskDB + getRiskImpact
 * (COL_MAP dan II_MAP adalah padanan kolom Python “II.x P*_...”)
 *
 * Catatan:
 * - Struktur tabel output di Postman sudah mengikuti header di notebook:
 * Milk & Run 1 kapal → 1 tabel, lengkap (Top 20).
 * Twin → 3 tabel (kapal_1, kapal_2, system) / mother+feeder+system untuk Hub & Spoke.
 */

function roundUp(x, base) {
  return Math.ceil(x / base) * base;
}
function roundUpDecimal(x, decimal = 1) {
  const factor = Math.pow(10, decimal);
  return Math.ceil(x * factor) / factor;
}

const ALNS_DEFAULT_CANDIDATES = 5;

/**
 * Matriks jam pelayaran H dan jarak D (NM) untuk [terminal, ...selectedLocations].
 * Indeks 0 = terminal pemuat, 1..m = lokasi tujuan. Dipakai Held-Karp dan ALNS.
 */
async function buildLegMatrices({
  terminal, selectedLocations, vessel, vesselLegMemory, savedSwKeys, legHoursCache,
  weatherCacheByZone, geoMap, swMap, distanceMap, sdMap, maxJettyM, params,
  isSiteWeatherActive, isWeatherActive, analysisYear, isRisk,
}) {
  const nodes = [terminal, ...selectedLocations];
  const n = nodes.length;
  const H = Array.from({ length: n }, () => new Float64Array(n).fill(Infinity));
  const D = Array.from({ length: n }, () => new Float64Array(n).fill(Infinity));
  const dummyBerth = {};
  for (let u = 0; u < n; u++) {
    for (let v = 0; v < n; v++) {
      if (u === v) continue;
      const { dist } = await resolveRouteLegGeometry({
        origin: nodes[u], dest: nodes[v], vessel, vesselLegMemory, savedSwKeys,
        weatherCacheByZone, geoMap, swMap, distanceMap, sdMap,
        maxJettyM, params, isSiteWeatherActive, isWeatherActive, analysisYear,
        berthData: dummyBerth, isRisk,
      });
      if (dist != null && dist > 0) {
        D[u][v] = dist;
        H[u][v] = getLegHours(legHoursCache, vessel.name, nodes[u], nodes[v], dist, vessel, weatherCacheByZone);
      }
    }
  }
  return { H, D };
}

/**
 * Pencarian urutan kunjungan (rute kapal) untuk satu kapal:
 * - Point-to-Point (isP2P) / 1 lokasi: jarak & waktu simetris terhadap urutan -> cukup 1 urutan.
 * - Milk-Run <= 4 lokasi: enumerasi penuh permutations() (maks 24 urutan).
 * - Milk-Run 5-14 lokasi: Held-Karp eksak (sama dengan Code Layer 1).
 * - ALNS (Destroy & Repair): dipilih pengguna (params.useAlnsRouting / routingAlgorithm 'alns') agar ringan untuk
 *   lokasi banyak, dan otomatis dipakai bila lokasi > 14 (batas eksak).
 * Array hasil membawa properti non-enumerable `telemetry` untuk log audit.
 */
async function solveExactOptimalRoutesForVessel({
  terminal, selectedLocations, isP2P, vessel, vesselLegMemory, savedSwKeys, legHoursCache,
  weatherCacheByZone, geoMap, swMap, distanceMap, sdMap, maxJettyM, params,
  isSiteWeatherActive, isWeatherActive, analysisYear, isRisk = false, demandBBTUD = {},
}) {
  const withTelemetry = (routes, telemetry) => {
    Object.defineProperty(routes, 'telemetry', { value: telemetry, enumerable: false });
    return routes;
  };
  if (!Array.isArray(selectedLocations) || selectedLocations.length <= 1 || isP2P) {
    return withTelemetry([selectedLocations], { algorithm: isP2P ? 'single-order (P2P simetris)' : 'single-order', evaluatedRoutes: 1 });
  }
  const m = selectedLocations.length;
  const wantsAlns = Boolean(params?.useAlnsRouting) || params?.routingAlgorithm === 'alns';
  const matrixArgs = {
    terminal, selectedLocations, vessel, vesselLegMemory, savedSwKeys, legHoursCache,
    weatherCacheByZone, geoMap, swMap, distanceMap, sdMap, maxJettyM, params,
    isSiteWeatherActive, isWeatherActive, analysisYear, isRisk,
  };

  if (wantsAlns || m > HELD_KARP_MAX_LOCATIONS) {
    const { H, D } = await buildLegMatrices(matrixArgs);
    const alns = solveAlnsRoutes({
      selectedLocations, H, D, demandBBTUD, vesselName: vessel.name,
      maxCandidates: Number(params?.alnsMaxCandidates) > 0 ? Number(params.alnsMaxCandidates) : ALNS_DEFAULT_CANDIDATES,
    });
    return withTelemetry(alns.routes, {
      ...alns.telemetry,
      locations: m,
      evaluatedRoutes: alns.routes.length,
      ...(!wantsAlns ? { fallbackReason: `${m} lokasi > batas pencarian eksak ${HELD_KARP_MAX_LOCATIONS}; otomatis memakai ALNS` } : {}),
    });
  }

  if (m <= 4) {
    const all = permutations(selectedLocations);
    return withTelemetry(all, { algorithm: 'permutation (eksak)', enumeratedRoutes: all.length, evaluatedRoutes: all.length, locations: m });
  }

  const { H } = await buildLegMatrices(matrixArgs);
  const hk = heldKarpOrders(selectedLocations, H);
  return withTelemetry(hk.routes, {
    algorithm: 'Held-Karp (eksak)', evaluatedRoutes: hk.routes.length, locations: m,
    bestHours: Number.isFinite(hk.bestHours) ? +hk.bestHours.toFixed(2) : null,
  });
}

function formatRoutingTelemetry(t) {
  if (!t) return '';
  const base = `${t.algorithm}, ${t.enumeratedRoutes != null ? `${t.enumeratedRoutes} urutan dienumerasi, ` : ''}${t.evaluatedRoutes ?? 0} urutan dievaluasi`;
  if (t.iterations != null) {
    return `${base}, ${t.iterations} iterasi, perbaikan ${t.improvementPct ?? 0}% vs tur awal${t.fallbackReason ? ` (${t.fallbackReason})` : ''}`;
  }
  return base;
}
/**
 * Resolve dan cache geometri pelayaran per-leg dalam satu kapal agar permutasi rute
 * tidak mengulang query A* / DB berulang kali untuk leg yang sama.
 */
async function resolveRouteLegGeometry({
  origin, dest, vessel, vesselLegMemory, savedSwKeys,
  weatherCacheByZone, geoMap, swMap, distanceMap, sdMap,
  maxJettyM, params, isSiteWeatherActive, isWeatherActive, analysisYear,
  berthData, isRisk = false,
}) {
  const legKey = `${origin}|${dest}`;
  const revLegKey = `${dest}|${origin}`;
  const riskTag = isRisk ? ' (Risk)' : '';

  const applyCachedEntry = (entry, reversed = false) => {
    const dist = entry.dist;
    const legWaypoints = reversed && Array.isArray(entry.waypoints) ? [...entry.waypoints].reverse() : (entry.waypoints || []);
    const legFullCells = reversed && Array.isArray(entry.fullWeatherCells)
      ? [...entry.fullWeatherCells].reverse()
      : (entry.fullWeatherCells || null);
    const legCorridor = entry.weatherCorridor || null;
    const legGoverning = entry.governingSegment || null;
    const legTotalReal = entry.totalRealSegments || (legFullCells ? legFullCells.length : null);
    if (reversed) {
      if (!berthData[origin] && entry.berthDest) berthData[origin] = entry.berthDest;
      if (!berthData[dest] && entry.berthOrigin) berthData[dest] = entry.berthOrigin;
    } else {
      if (!berthData[origin] && entry.berthOrigin) berthData[origin] = entry.berthOrigin;
      if (!berthData[dest] && entry.berthDest) berthData[dest] = entry.berthDest;
    }
    return { dist, legWaypoints, legCorridor, legGoverning, legFullCells, legTotalReal };
  };

  if (vesselLegMemory.has(legKey)) {
    return applyCachedEntry(vesselLegMemory.get(legKey), false);
  }
  if (!weatherCacheByZone && vesselLegMemory.has(revLegKey)) {
    const res = applyCachedEntry(vesselLegMemory.get(revLegKey), true);
    console.log(`     ⚡ Rute Pulang Simetris${riskTag}: ${origin} ke ${dest} | Jarak: ${res.dist.toFixed(1)} NM (Otomatis membalik rute pergi)`);
    return res;
  }

  let dist = null;
  let legWaypoints = [];
  let legCorridor = null;
  let legGoverning = null;
  let legFullCells = null;
  let legTotalReal = null;
  let berthOrigin = null;
  let berthDest = null;

  let routeDeadEnd = false;
  const activeBathyEngine = params?.bathyEngine === 'gebco' ? 'gebco' : 'batnas';
  if (geoMap && geoMap[origin] && geoMap[dest]) {
    console.log(`  -> [Leg] ${origin} ke ${dest} | Draft: ${vessel.draft}m`);
    updateJobProgress({
      stage: 'routing',
      message: `Mengevaluasi rute laut & batimetri: ${origin} ➔ ${dest}`,
      detail: `Kapal: ${vessel.name} (Draft ${vessel.draft}m, ${vessel.speedKnot} kn)`,
    });
    try {
      const rRes = await computeRoute(
        { name: origin, lat: geoMap[origin].latitude, lon: geoMap[origin].longitude },
        { name: dest,   lat: geoMap[dest].latitude,   lon: geoMap[dest].longitude },
        {
          draft: vessel.draft,
          vesselId: vessel.id,
          vesselName: vessel.name,
          speedKts: vessel.speedKnot,
          bathyEngine: activeBathyEngine,
          weatherCacheByZone,
          maxJettyM,
          bottomTypeInner: params?.bottomTypeInner,
          bottomTypeOuter: params?.bottomTypeOuter,
          siteWeatherEnabled: isSiteWeatherActive,
          weatherEnabled: isWeatherActive,
          timeHorizon: params?.timeHorizon,
          analysisYear,
        }
      );
      if (rRes && rRes.distanceNm > 0) {
        dist = rRes.distanceNm;
        legWaypoints = rRes.waypoints || [];
        legCorridor = rRes.weatherCorridor || null;
        legGoverning = rRes.governingSegment || null;
        legFullCells = rRes.fullWeatherCells || null;
        legTotalReal = rRes.totalRealSegments || (legFullCells ? legFullCells.length : (legCorridor ? legCorridor.reduce((sum, c) => sum + (c.cellsCount || 1), 0) : null));
        berthOrigin = rRes.berthOrigin || null;
        berthDest = rRes.berthDest || null;
        if (!berthData[origin] && berthOrigin) berthData[origin] = berthOrigin;
        if (!berthData[dest] && berthDest) berthData[dest] = berthDest;
        console.log(`     ✅ A* Engine${riskTag}: ${rRes.fromCache ? 'CACHE DB' : 'HITUNG BARU'} | ${dist.toFixed(1)} NM | ${legWaypoints.length} waypoints | ${legTotalReal || 0} sel cuaca`);
      } else if (rRes && rRes.distanceNm < 0) {
        routeDeadEnd = true;
      }
    } catch (err) {
      console.warn(`     ⚠️ A* Engine${riskTag} gagal: ${err.message} -> Menggunakan fallback swMap.`);
    }
  }

  if (dist == null && !routeDeadEnd) {
    if (swMap) {
      let sw = swMap.get(legKey);
      let reversed = false;
      if (!sw || !sw.distanceNm) {
        sw = swMap.get(revLegKey);
        reversed = true;
      }
      if (sw && sw.distanceNm) {
        dist = sw.distanceNm;
        legWaypoints = reversed && sw.waypoints && sw.waypoints.length > 0 ? [...sw.waypoints].reverse() : (sw.waypoints || []);
        const bOrigRaw = reversed ? sw.berthDest : sw.berthOrigin;
        const bDestRaw = reversed ? sw.berthOrigin : sw.berthDest;
        if (bOrigRaw) berthOrigin = { ...bOrigRaw, locationName: origin, origLat: bOrigRaw.origLat ?? geoMap?.[origin]?.latitude, origLon: bOrigRaw.origLon ?? geoMap?.[origin]?.longitude };
        if (bDestRaw) berthDest = { ...bDestRaw, locationName: dest, origLat: bDestRaw.origLat ?? geoMap?.[dest]?.latitude, origLon: bDestRaw.origLon ?? geoMap?.[dest]?.longitude };
        if (!berthData[origin] && berthOrigin) berthData[origin] = berthOrigin;
        if (!berthData[dest] && berthDest) berthData[dest] = berthDest;
        console.log(`     📦 Fallback swMap${riskTag}: ${dist.toFixed(1)} NM | ${legWaypoints.length} waypoints${reversed ? ' (dibalik)' : ''}`);

        const vesselKey = makeRouteKey(origin, dest, vessel.draft, vessel.name, {
          speedKts: vessel.speedKnot,
          bathyEngine: sw.engineUsed || activeBathyEngine,
          maxJettyM,
          bottomTypeInner: params?.bottomTypeInner,
          bottomTypeOuter: params?.bottomTypeOuter,
        });
        if (geoMap && (legWaypoints.length > 0 || sw.berthOrigin || sw.berthDest) && !savedSwKeys.has(vesselKey)) {
          savedSwKeys.add(vesselKey);
          try {
            const dbRecord = {
              routeKey: vesselKey, origin, destination: dest,
              vesselId: vessel.id || null, vesselName: vessel.name || null,
              draft: parseFloat(vessel.draft),
              waypoints: legWaypoints,
              distanceNm: parseFloat(dist.toFixed(3)),
              minDepth: sw.minDepth || 0, maxDepth: sw.maxDepth || 0,
              engineUsed: sw.engineUsed || activeBathyEngine,
              safeDepth: sw.safeDepth || 0,
              weatherZones: sw.weatherZones || [],
              berthOrigin: sw.berthOrigin || null,
              berthDest: sw.berthDest || null,
            };
            await prisma.spatialRouteCache.upsert({ where: { routeKey: vesselKey }, update: dbRecord, create: dbRecord });
            console.log(`     💾 Tersimpan ke DB: ${vesselKey}`);
          } catch (dbErr) {
            console.warn(`     ⚠️ Gagal simpan ke DB: ${dbErr.message}`);
          }
        }
      }
    }
    if (dist == null) dist = getDistanceNM(distanceMap, origin, dest, geoMap, sdMap);
  }

  if (dist != null) {
    vesselLegMemory.set(legKey, {
      dist, waypoints: legWaypoints, berthOrigin, berthDest,
      weatherCorridor: legCorridor, governingSegment: legGoverning,
      fullWeatherCells: legFullCells, totalRealSegments: legTotalReal,
    });
  }

  return { dist, legWaypoints, legCorridor, legGoverning, legFullCells, legTotalReal };
}

/**
 * Exact mathematical lower-bound capacity check (straight-line Haversine/geodesic distance,
 * zero port stay, zero weather/risk penalties, zero BOG/forced LNG).
 * Guarantees zero false skips: only skips a vessel when even an impossible straight-line trip
 * already exceeds `vessel.capacityM3`.
 */
function evaluateCapacityLowerBound({
  vessel, terminal, selectedLocations, demandBBTUD, params, horizonDays,
  geoMap, swMap, distanceMap, sdMap, isP2P,
}) {
  const cap = Number(vessel?.capacityM3);
  const spd = Number(vessel?.speedKnot);
  if (!Number.isFinite(cap) || cap <= 0 || !Number.isFinite(spd) || spd <= 0) {
    return { canSkip: false };
  }
  if (!Array.isArray(selectedLocations) || selectedLocations.length === 0) {
    return { canSkip: false };
  }
  const nodes = [terminal, ...selectedLocations];
  for (const nm of nodes) {
    if (!geoMap?.[nm] || geoMap[nm].latitude == null || geoMap[nm].longitude == null) {
      return { canSkip: false };
    }
  }

  const pairMinDistNm = (a, b) => {
    let minD = geodesicNm(
      [geoMap[a].latitude, geoMap[a].longitude],
      [geoMap[b].latitude, geoMap[b].longitude]
    );
    if (!Number.isFinite(minD) || minD <= 0) return Infinity;
    const sd = sdMap?.get?.(`${a}|${b}`) ?? sdMap?.get?.(`${b}|${a}`);
    if (sd != null && Number.isFinite(sd) && sd > 0) minD = Math.min(minD, sd);
    const dm = distanceMap?.get?.(`${a} - ${b}`) ?? distanceMap?.get?.(`${b} - ${a}`);
    if (dm != null && Number.isFinite(dm) && dm > 0) minD = Math.min(minD, dm);
    const sw = swMap?.get?.(`${a}|${b}`) || swMap?.get?.(`${b}|${a}`);
    if (sw?.distanceNm > 0) minD = Math.min(minD, sw.distanceNm);
    return minD;
  };

  const m = selectedLocations.length;
  let minDistNm = 0;
  if (isP2P) {
    for (const loc of selectedLocations) {
      const d = pairMinDistNm(terminal, loc);
      if (!Number.isFinite(d)) return { canSkip: false };
      minDistNm += 2 * d;
    }
  } else if (m === 1) {
    minDistNm = 2 * pairMinDistNm(terminal, selectedLocations[0]);
  } else if (m <= 14) {
    const nc = m + 1;
    const D = Array.from({ length: nc }, () => new Float64Array(nc).fill(Infinity));
    for (let u = 0; u < nc; u++) {
      for (let v = u + 1; v < nc; v++) {
        const d = pairMinDistNm(nodes[u], nodes[v]);
        D[u][v] = d;
        D[v][u] = d;
      }
    }
    const N = 1 << m;
    const dp = new Float64Array(N * m).fill(Infinity);
    for (let i = 0; i < m; i++) dp[(1 << i) * m + i] = D[0][i + 1];
    for (let mask = 1; mask < N; mask++) {
      const base = mask * m;
      for (let last = 0; last < m; last++) {
        const cur = dp[base + last];
        if (!Number.isFinite(cur)) continue;
        for (let nxt = 0; nxt < m; nxt++) {
          if (mask & (1 << nxt)) continue;
          const idx = (mask | (1 << nxt)) * m + nxt;
          const cand = cur + D[last + 1][nxt + 1];
          if (cand < dp[idx]) dp[idx] = cand;
        }
      }
    }
    const full = N - 1;
    minDistNm = Infinity;
    for (let endIdx = 0; endIdx < m; endIdx++) {
      minDistNm = Math.min(minDistNm, dp[full * m + endIdx] + D[endIdx + 1][0]);
    }
  } else {
    minDistNm = 2 * Math.max(...selectedLocations.map(l => pairMinDistNm(terminal, l)));
  }

  if (!Number.isFinite(minDistNm) || minDistNm <= 0) return { canSkip: false };

  const minRtdDays = (minDistNm / spd) / 24;
  const demList = selectedLocations.map(l => ((demandBBTUD[l] || 0) / 24.04) * 1000);
  const demandForBound = isP2P ? Math.max(...demList) : demList.reduce((s, v) => s + v, 0);
  const minTripCargoM3 = demandForBound * minRtdDays;
  const maintDays = params?.maintenance_days !== undefined ? Number(params.maintenance_days) : 10;
  const minMaintBuffer = minTripCargoM3 * (horizonDays > 0 ? (maintDays / horizonDays) : (maintDays / 365));
  const minWorkingVol = minTripCargoM3 + minMaintBuffer;
  const unpumpPct = typeof params?.unpumpable_pct === 'number' ? params.unpumpable_pct : 0.05;
  const fillPct = typeof params?.filling_pct === 'number' ? params.filling_pct : 0.98;
  const minUnpumpVol = ((1 / (1 - unpumpPct)) - 1) * minWorkingVol;
  const minNominalCap = (minWorkingVol + minUnpumpVol) / fillPct;

  if (minNominalCap > cap * 1.001) {
    return {
      canSkip: true,
      minDistNm,
      minRtdDays,
      minWorkingVol,
      minUnpumpVol,
      minNominalCap,
      deficit: minNominalCap - cap,
    };
  }
  return { canSkip: false };
}

/**
 * Pre-check coastal berth accessibility (`JettyBerthReport` 0.5° radius) per (location, draft)
 * before triggering multi-leg cross-island A*. Skips a vessel only if a required location has
 * zero navigable berth water (`berthDepth >= 0` or `engineUsed === 'none'`).
 */
async function precheckSubsetJettyAccess({
  terminal, selectedLocations, vessel, geoMap, maxJettyM, params, weatherCacheByZone,
  jettyMemCache, deadJettyDrafts,
}) {
  if (!geoMap || !vessel?.draft) return { ok: true };
  const vDraft = parseFloat(vessel.draft);
  const bInner = params?.bottomTypeInner || 'mud';
  const bOuter = params?.bottomTypeOuter || 'mud';
  const activeBathyEngine = params?.bathyEngine === 'gebco' ? 'gebco' : 'batnas';
  const jm = Number(maxJettyM) || 0;
  const locs = [terminal, ...selectedLocations];

  for (const loc of locs) {
    const deadKey = `${loc}|${jm}|${activeBathyEngine}|${bInner}|${bOuter}`;
    const minDeadD = deadJettyDrafts?.get?.(deadKey);
    if (minDeadD != null && vDraft >= minDeadD - 1e-6) {
      return { ok: false, failedLocation: loc, reason: `Akses sandar tidak tersedia untuk draft ≥ ${minDeadD}m` };
    }
    const g = geoMap[loc];
    if (!g || g.latitude == null || g.longitude == null) continue;
    const jKey = `${loc}|${vDraft.toFixed(2)}|${jm}|${activeBathyEngine}|${bInner}|${bOuter}`;
    let rep = jettyMemCache?.get?.(jKey);
    if (!rep) {
      try {
        rep = await computeJettyReport(loc, g.latitude, g.longitude, {
          draft: vDraft,
          vesselName: vessel.name,
          speedKts: vessel.speedKnot,
          bathyEngine: activeBathyEngine,
          maxJettyM: jm,
          bottomTypeInner: bInner,
          bottomTypeOuter: bOuter,
          weatherCacheByZone,
        });
        jettyMemCache?.set?.(jKey, rep);
      } catch (_) {
        rep = null;
      }
    }
    if (rep && (rep.engineUsed === 'none' || Number(rep.berthDepth) >= 0)) {
      if (deadJettyDrafts) {
        const prev = deadJettyDrafts.get(deadKey);
        deadJettyDrafts.set(deadKey, prev == null ? vDraft : Math.min(prev, vDraft));
      }
      return { ok: false, failedLocation: loc, reason: `Tidak ditemukan titik sandar layak (${loc}, kedalaman ${rep.berthDepth ?? 0}m)` };
    }
  }
  return { ok: true };
}

function buildPreFilterFailEval({ no, vessel, selectedLocations, terminal, isP2P, maxUtilPct, lb, jettyFail }) {
  const fullRoute = isP2P
    ? [terminal, ...selectedLocations.flatMap(l => [l, terminal])]
    : [terminal, ...selectedLocations, terminal];
  const isPureBBM = (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO' || vessel.engineTypeIMO === 'Non-LNG');
  const baseEval = {
    no,
    vesselName: vessel.name,
    fuelType: vessel.fuelType || (vessel.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
    engineTypeIMO: vessel.engineTypeIMO || 'Non-LNG',
    propulsion: vessel.propulsion || 'Mekanis',
    isPureBBM,
    fuelMethodDesc: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO') ? 'Pure BBM (MDO/HFO)' : 'Dual-Fuel (LNG+Pilot MDO)',
    capacityM3: vessel.capacityM3,
    draftM: vessel.draft,
    speedKnot: vessel.speedKnot,
    route: fullRoute.join(' - '),
    fuelVoyageTon: null, fuelBallastTon: null, fuelBerthTon: null, bogCreditTon: null,
    fuelLngTon: null, fuelPilotMdoTon: null, fuelPureBbmTon: null, fuelCostPerTripUSD: null, fuelCostAnnualUSD: null,
    utilizationPct: null,
    maxUtilizationPct: maxUtilPct,
    totalCapexUSD: null, totalOpexUSD: null, unitCostUSD: null, rank: '-',
  };

  if (jettyFail) {
    return {
      ...baseEval,
      rtdDays: null, workingVolumeM3: null, unpumpableHeelM3: null, bogVolumeM3: null,
      maxLiquidFillM3: null, fillingLimitPct: null, nominalCapacityM3: null, marginM3: null,
      status: 'GAGAL (AKSES JETTY)',
      statusCategory: 'FAIL_DRAFT',
      notes: jettyFail.reason,
    };
  }

  return {
    ...baseEval,
    rtdDays: parseFloat(lb.minRtdDays.toFixed(2)),
    workingVolumeM3: parseFloat(lb.minWorkingVol.toFixed(2)),
    unpumpableHeelM3: parseFloat(lb.minUnpumpVol.toFixed(2)),
    bogVolumeM3: 0,
    maxLiquidFillM3: parseFloat((lb.minWorkingVol + lb.minUnpumpVol).toFixed(2)),
    fillingLimitPct: null,
    nominalCapacityM3: parseFloat(lb.minNominalCap.toFixed(2)),
    marginM3: parseFloat((-lb.deficit).toFixed(2)),
    status: 'GAGAL (KAPASITAS KURANG)',
    statusCategory: 'FAIL_CAPACITY',
    notes: `[Pre-Filter Matematis] Bahkan pada rute garis lurus terpendek (${lb.minDistNm.toFixed(1)} NM, RTD min ${lb.minRtdDays.toFixed(2)} hari, tanpa hambatan), kebutuhan minimal ${lb.minNominalCap.toFixed(1)} m³ > kapasitas ${vessel.capacityM3?.toLocaleString()} m³.`,
  };
}

function combinations(arr, k) {
  const res = [];
  const n = arr.length;
  function backtrack(start, comb) {
    if (comb.length === k) { res.push(comb.slice()); return; }
    for (let i = start; i < n; i++) backtrack(i + 1, comb.concat(arr[i]));
  }
  backtrack(0, []);
  return res;
}

function buildDistanceMap(routes) {
  const m = new Map();
  for (const r of routes) {
    m.set(`${r.origin} - ${r.destination}`, r.nauticalMiles);
  }
  return m;
}

// NEW: haversine distance (km → nautical miles)
function haversineNm(lat1, lon1, lat2, lon2) {
  const R_km = 6371;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distKm = R_km * c;
  return distKm / 1.852; // 1 NM = 1.852 km
}

// NEW: ambil jarak NM dari DistanceRoute, atau hitung dari geoMap bila tidak ada
// spatialDistances (optional Map): "Origin|Dest" → distanceNm (from SpatialRouteCache)
function getDistanceNM(distanceMap, origin, destination, geoMap, spatialDistances) {
  // 1. Prefer spatial (bathymetry) distances when available
  if (spatialDistances) {
    const sk  = `${origin}|${destination}`;
    const sk2 = `${destination}|${origin}`;
    const sv  = spatialDistances.get(sk) ?? spatialDistances.get(sk2);
    if (typeof sv === 'number') return sv;
  }
  // 2. Manual route table
  const key = `${origin} - ${destination}`;
  const v = distanceMap.get(key);
  if (typeof v === 'number') return v;
  // 3. Haversine fallback from geoMap
  if (!geoMap) return null;
  const o = geoMap[origin];
  const d = geoMap[destination];
  if (!o || !d) return null;
  return haversineNm(o.latitude, o.longitude, d.latitude, d.longitude);
}
// Tank defaults: Data Update User (Tahun 2021: Rp 18.873.918.955,16 per 500 m3)
const TANK_SIZE_M3        = 500;                  // m3 (fixed unit)
const TANK_PRICE_IDR_2021 = 18873918955.16;       // IDR per 500 m3 unit (Tahun 2021)
const TANK_BASE_YEAR      = 2021;
const DEFAULT_TANK_KURS   = 14500;                 // Acuan sementara IDR/USD sebelum konfirmasi kurs final dari user
const TANK_PRICE_USD      = TANK_PRICE_IDR_2021 / DEFAULT_TANK_KURS; // Base USD per 500 m3 unit (2021)

// Risk column map and II-stage map (needed by buildRiskDB)
const COL_MAP = {
  P1_Biaya_Operasi: 'P1_BOP',
  P2_Durasi: 'P2_Durasi',
  P3_Biaya_Investasi: 'P3_BIV',
  P4_Panjang_Jalur: 'P4_Panjang Jalur',
  P5_Kecepatan_Kapal: 'P5_Kecepatan Kapal',
};

const II_MAP = {
  P1_Biaya_Operasi: ['II.1','II.2','II.3','II.4','II.5','II.6','II.7','II.8'],
  P2_Durasi: ['II.1','II.2','II.3','II.4','II.5'],
  P3_Biaya_Investasi: ['II.1','II.2','II.3','II.4','II.5','II.6','II.7','II.8'],
  P4_Panjang_Jalur: ['II.2','II.3','II.5'],
  P5_Kecepatan_Kapal: ['II.2','II.5'],
};

const RISK_SECTION_DETAILS = {
  'II.1': {
    code: 'II.1',
    title: 'Pemuatan LNG',
    description: '1. LNG yang disimpan dalam tangki penyimpanan dipompa ke dermaga produk. 2. Di dermaga, LNG dimuat ke kapal LNG untuk diekspor. 3. BOG yang terbentuk dikapal dikirim kembali ke Kilang LNG.',
  },
  'II.2': {
    code: 'II.2',
    title: 'Pemuatan LNG',
    description: '4. Aktifitas kapal meliputi kegiatan (a) sandar ke dermaga dan (b) lepas sandar dengan tahapan mengubah cekungan (turning basins), berlabuh, persiapan untuk bongkar muat, dan keberangkatan.',
  },
  'II.3': {
    code: 'II.3',
    title: 'Pengiriman LNG',
    description: '1. Kapal bermuatan LNG berlayar dari LNG Plant ke terminal penerima LNG 2. Kapal/truk mengangkut LNG dari terminal LNG pertama ke terminal LNG berikutnya.',
  },
  'II.4': {
    code: 'II.4',
    title: 'Pembongkaran LNG',
    description: '1. Mengeluarkan LNG dari kapal menggunakan pompa kapal dan loading arm (lengan bongkar) di dermaga. 2. Mengembalikan Boil of Gas (BOG) kembali ke tanki kapal menjaga tekanan tanki 8 - 10 Kpa.',
  },
  'II.5': {
    code: 'II.5',
    title: 'Pembongkaran LNG',
    description: '3. Aktifitas kapal meliputi kegiatan (a) sandar ke dermaga dan (b) lepas sandar dengan tahapan mengubah cekungan (turning basins), berlabuh, persiapan untuk bongkar muat, dan keberangkatan.',
  },
  'II.6': {
    code: 'II.6',
    title: 'Penyimpanan LNG',
    description: 'Menyimpan LNG dalam tanki penyimpan darat LNG.',
  },
  'II.7': {
    code: 'II.7',
    title: 'Regasifikasi LNG',
    description: 'LNG dinaikan tekanan menggunakan pompa dalam tanki, kemudian dirubah menjadi gas dengan dipanaskan menggunakan media pemanas spt air laut, air panas, udara.',
  },
  'II.8': {
    code: 'II.8',
    title: 'Distribusi gas',
    description: '1. Penambahan pembau (odorant) pada gas. 2. Pengiriman gas menuju ke pelanggan/pembangkit listrik melalui pipa.',
  },
};

function normalizeRiskSelections(riskSelections) {
  if (!riskSelections) return {};

  let flatCodes = null;
  if (Array.isArray(riskSelections)) {
    flatCodes = riskSelections;
  } else if (Array.isArray(riskSelections.selectedCodes)) {
    flatCodes = riskSelections.selectedCodes;
  } else if (Array.isArray(riskSelections.codes)) {
    flatCodes = riskSelections.codes;
  }

  const allSections = ['II.1', 'II.2', 'II.3', 'II.4', 'II.5', 'II.6', 'II.7', 'II.8'];

  if (flatCodes !== null) {
    const cleanCodes = [...new Set(flatCodes.filter(c => typeof c === 'string').map(c => c.trim()).filter(Boolean))];
    const normalized = {};
    for (const sec of allSections) {
      normalized[sec] = cleanCodes;
    }
    return normalized;
  }

  const rawMap = (riskSelections.selections && typeof riskSelections.selections === 'object')
    ? riskSelections.selections
    : (typeof riskSelections === 'object' ? riskSelections : {});

  const hasSections = allSections.some(sec => Array.isArray(rawMap[sec]));
  if (hasSections) {
    return rawMap;
  }

  return {};
}

function buildRiskDB(riskSelections, riskRows) {
  const db = {
    P1_Biaya_Operasi: {}, P2_Durasi: {}, P3_Biaya_Investasi: {}, P4_Panjang_Jalur: {}, P5_Kecepatan_Kapal: {},
  };
  if (!riskSelections || !riskRows || !Array.isArray(riskRows)) return db;

  const normalizedSelections = normalizeRiskSelections(riskSelections);
  const rowMap = new Map(riskRows.map(r => [r.riskCode, r]));

  for (const [iiCode, codes] of Object.entries(normalizedSelections)) {
    const selected = Array.isArray(codes) ? codes : [];
    for (const [pGroup, iiList] of Object.entries(II_MAP)) {
      if (!iiList.includes(iiCode)) continue;
      const colKey = `${iiCode} ${COL_MAP[pGroup]}`;
      let sum = 0.0;
      for (const rc of selected) {
        const row = rowMap.get(rc);
        if (!row) continue;
        const v = row.values?.[colKey];
        if (typeof v === 'number') sum += v;
      }
      if (sum > 0) {
        if (!db[pGroup][iiCode]) {
          db[pGroup][iiCode] = { impact: sum, codes: selected };
        } else {
          db[pGroup][iiCode].impact += sum;
        }
      }
    }
  }
  return db;
}

function getRiskImpact(db, pGroup, iiCode) {
  if (!db) return 0.0;
  const bucket = db[pGroup] || {};
  const rec = bucket[iiCode];
  return rec ? rec.impact : 0.0;
}

function buildRiskSelectionSummary(riskSelections, riskRows) {
  if (!riskSelections || !riskRows || !Array.isArray(riskRows)) return [];

  const normalizedSelections = normalizeRiskSelections(riskSelections);
  const rowMap = new Map(riskRows.map((row) => [row.riskCode, row]));
  const summary = [];

  for (const [iiCode, codes] of Object.entries(normalizedSelections)) {
    const selectedCodes = Array.isArray(codes)
      ? [...new Set(codes.filter((code) => typeof code === 'string').map((code) => code.trim()).filter(Boolean))]
      : [];
    if (!selectedCodes.length) continue;

    const activeRisksForSection = [];
    const impacts = {};
    let totalSectionImpact = 0;

    for (const [pGroup, iiList] of Object.entries(II_MAP)) {
      if (!iiList.includes(iiCode)) continue;

      const colKey = `${iiCode} ${COL_MAP[pGroup]}`;
      let total = 0;
      for (const code of selectedCodes) {
        const rawValue = rowMap.get(code)?.values?.[colKey];
        if (typeof rawValue === 'number' && rawValue > 0) {
          total += rawValue;
          if (!activeRisksForSection.some(r => r.riskCode === code)) {
            activeRisksForSection.push({
              riskCode: code,
              variable: rowMap.get(code)?.variable || null,
              impact: rawValue,
            });
          }
        }
      }
      impacts[pGroup] = total;
      totalSectionImpact += total;
    }

    if (activeRisksForSection.length > 0 || totalSectionImpact > 0) {
      const details = RISK_SECTION_DETAILS[iiCode] || { code: iiCode, title: iiCode, description: '' };
      summary.push({
        section: iiCode,
        sectionName: details.title,
        code: iiCode,
        title: details.title,
        description: details.description,
        selected: activeRisksForSection.map(r => r.riskCode),
        selectedRisks: activeRisksForSection,
        descriptions: activeRisksForSection.map(r => ({
          code: r.riskCode,
          variable: r.variable,
          impact: r.impact,
        })),
        impacts,
      });
    }
  }

  return summary;
}

function limitRows(rows, resultLimit) {
  if (!Number.isFinite(resultLimit)) return rows;
  return rows.slice(0, Math.max(0, resultLimit));
}

// ─────────────────────────────────────────────────────────────────────────────
// Port cost: Python hitung_biaya_pelabuhan(gt, loading_hours, analysis_year, inflation_rate)
// Uses Indonesian port tariff base-year 2022 (Permenhub).
// Returns { ltp, delay } in USD per voyage.
// ─────────────────────────────────────────────────────────────────────────────
function hitungBiayaPelabuhan(gt, loadingHours, analysisYear, inflationRate) {
  const KURS = 14500; // IDR/USD
  const rateLabuh = (1.120 * 85.36) / KURS;
  const rateTambat = (1.120 * 92.84) / KURS;
  const jasaLabuh2022 = gt * rateLabuh;
  const jasaTambat2022 = gt * rateTambat;
  const jasaPandu2022 = ((1.120 * 67265) / KURS * 2) + ((1.120 * 20.64) / KURS * gt * 2);
  const biayaLtp2022 = jasaLabuh2022 + jasaTambat2022 + jasaPandu2022;

  let tundaTetap;
  if      (gt > 18000) tundaTetap = 2860000;
  else if (gt > 8000)  tundaTetap = 1299100;
  else if (gt > 3500)  tundaTetap = 771456;
  else                 tundaTetap = 546260;

  const biayaPenundaan2022 =
    ((1.120 * tundaTetap) / KURS * loadingHours) +
    (gt * ((1.120 * 10) / KURS) * loadingHours);

  const selisihTahun  = Math.max(0, (analysisYear || 2022) - 2022);
  const faktorInflasi = Math.pow(1 + (inflationRate || 0), selisihTahun);
  return {
    ltp:   biayaLtp2022    * faktorInflasi,
    delay: biayaPenundaan2022 * faktorInflasi,
    gt,
    kurs: KURS,
    loadingHours,
    faktorInflasi,
    jasaLabuh: jasaLabuh2022 * faktorInflasi,
    jasaTambat: jasaTambat2022 * faktorInflasi,
    jasaPandu: jasaPandu2022 * faktorInflasi,
    jasaTunda: biayaPenundaan2022 * faktorInflasi,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Holtrop & Mennen effective speed helper.
// Falls back to vessel.speedKnot when weather or physical dimensions are absent.
// weatherCacheByZone: { 'Laut_Banda': {wave, wind}, 'Laut_Flores': {wave, wind}, ... }
// Uses the FIRST zone as representative weather for the whole route.
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Helper: Resolve operational duration in calendar days from timeHorizon or params.
 * Falls back to 365 days if no dates specified.
 */
function resolveHorizonDays(input) {
  // 1. Cek dari rentang data time series jika ada (misal dari file Excel yang diupload)
  const ts = input?.demandTimeSeries || input?.params?.demandTimeSeries;
  if (Array.isArray(ts) && ts.length > 0) {
    const rawDates = ts
      .map(r => r.date || r['Tanggal'] || (r['Timestamp'] ? String(r['Timestamp']).split(' ')[0] : null))
      .filter(d => d && typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d))
      .sort();
    if (rawDates.length > 0) {
      const minD = new Date(rawDates[0]);
      const maxD = new Date(rawDates[rawDates.length - 1]);
      if (!isNaN(minD.getTime()) && !isNaN(maxD.getTime()) && maxD >= minD) {
        const diffDays = Math.round((maxD.getTime() - minD.getTime()) / (1000 * 60 * 60 * 24)) + 1;
        if (diffDays > 0) return diffDays;
      }
    }
  }

  // 2. Cek dari timeHorizon input (startDate & endDate)
  const th = input?.timeHorizon || input?.params?.timeHorizon;
  if (th?.startDate && th?.endDate) {
    const sDate = new Date(th.startDate);
    const eDate = new Date(th.endDate);
    if (!isNaN(sDate.getTime()) && !isNaN(eDate.getTime()) && eDate >= sDate) {
      const diffDays = Math.round((eDate.getTime() - sDate.getTime()) / (1000 * 60 * 60 * 24)) + 1;
      if (diffDays > 0) return diffDays;
    }
  }
  if (input?.params?.charter_days) {
    const cd = Number(input.params.charter_days);
    if (!isNaN(cd) && cd > 0) return cd;
  }
  return 365;
}

// Master Terminal Database Resolution & Compatibility Surcharge Helper
function resolveTerminalData(terminalName) {
  if (!terminalName) return terminalMasterList[0]; // Default fallback Badak LNG / Bontang
  const tStr = String(terminalName).trim().toLowerCase();
  for (const t of terminalMasterList) {
    if (t.name.toLowerCase() === tStr || t.terminalId.toLowerCase() === tStr) return t;
    if (Array.isArray(t.aliases) && t.aliases.some(a => tStr.includes(a.toLowerCase()))) {
      return t;
    }
  }
  return terminalMasterList[0];
}

// Helper untuk mengecek apakah terminal adalah terminal custom baru (Greenfield)
function isCustomTerminal(terminalName) {
  if (!terminalName) return false;
  const tStr = String(terminalName).trim().toLowerCase();
  const predefined = [
    'badak', 'bontang', 'tangguh', 'bintuni', 'donggi', 'senoro', 'dslng', 'banggai',
    'lampung', 'nusantara regas', 'nrs', 'jakarta bay', 'teluk jakarta', 'arun'
  ];
  return !predefined.some(p => tStr.includes(p));
}

function calculateTerminalCompatibilityAndSurcharge(termMaster, vesselCapM3, inflationFactor = 1.0, numVessels = 1, isFeeder = false, isCustom = false) {
  if (isCustom) {
    return {
      status: 'CUSTOM_GREENFIELD_TERMINAL',
      description: 'Greenfield Custom Terminal: Bebas Denda Modifikasi ($0), Dibangun Fasilitas Jetty & Trestle Baru Sesuai Desain Kapal',
      capexTerminalUSD: 0,
      opexSurchargePerTripUSD: 0,
      minEnvelopeM3: null,
      maxEnvelopeM3: null,
      loaMaxM: 350,
      draftMaxM: 15.0,
      berthDepthM: 16.0,
      isCustomTerminal: true,
    };
  }
  if (!termMaster) {
    return {
      status: 'IN_ENVELOPE',
      description: 'Bebas Denda Terminal / Sesuai Desain Standar Dermaga',
      capexTerminalUSD: 0,
      opexSurchargePerTripUSD: 0,
      minEnvelopeM3: 18000,
      maxEnvelopeM3: 145000,
      loaMaxM: 300,
      draftMaxM: 12.6,
      berthDepthM: 14,
    };
  }

  const minCap = termMaster.minLNGC_m3 != null ? termMaster.minLNGC_m3 : null;
  const maxCap = termMaster.maxLNGC_m3 != null ? termMaster.maxLNGC_m3 : null;
  let status = 'IN_ENVELOPE';
  let description = '';
  let capexTerminalUSD = 0;
  const opexSurchargePerTripUSD = 0; // Tidak ada surcharge per trip; deviasi amplop diseragamkan via lumpsum CAPEX

  const baseCapex = termMaster.smallVesselBaseCapexUSD || termMaster.largeVesselBaseCapexUSD || 3678949.0;

  if (minCap != null && vesselCapM3 < minCap && !isFeeder) {
    status = 'UNDER_MIN';
    capexTerminalUSD = (baseCapex * inflationFactor) / Math.max(1, numVessels);
    description = `Kena Biaya Penyesuaian Fasilitas Loading Kapal Kecil / Reducer Arm (${vesselCapM3.toLocaleString()} m³ < Min ${minCap.toLocaleString()} m³) = USD ${Math.round(capexTerminalUSD).toLocaleString()}`;
  } else if (maxCap != null && vesselCapM3 > maxCap && !isFeeder) {
    status = 'OVER_MAX';
    capexTerminalUSD = (baseCapex * inflationFactor) / Math.max(1, numVessels);
    description = `Kena Biaya Penyesuaian Fasilitas Sandar/Tambatan Kapal Besar (${vesselCapM3.toLocaleString()} m³ > Max ${maxCap.toLocaleString()} m³) = USD ${Math.round(capexTerminalUSD).toLocaleString()}`;
  } else {
    status = 'IN_ENVELOPE';
    description = `Bebas Denda Terminal / Sesuai Desain Standar Dermaga (${vesselCapM3.toLocaleString()} m³ berada di rentang amplop ${minCap ? minCap.toLocaleString() : '0'} - ${maxCap ? maxCap.toLocaleString() : '∞'} m³) = $0`;
  }

  return {
    status,
    description,
    capexTerminalUSD,
    opexSurchargePerTripUSD: 0,
    minEnvelopeM3: minCap,
    maxEnvelopeM3: maxCap,
    loaMaxM: termMaster.loaMaxM,
    draftMaxM: termMaster.draftMaxM,
    berthDepthM: termMaster.berthWaterDepthM,
  };
}

// Helper legacy pengecekan kebijakan charge terminal pemuat LNG (Backwards compatibility)
function isTerminalModChargeApplicable(terminalName) {
  const term = resolveTerminalData(terminalName);
  return (term.smallVesselBaseCapexUSD || 0) > 0;
}

function getEffectiveSpeed(vessel, weatherCacheByZone) {
  if (!weatherCacheByZone || !vessel.lpp) return vessel.speedKnot;
  const zones = Object.values(weatherCacheByZone);
  if (!zones.length) return vessel.speedKnot;
  const wx = zones[0] || { wave: 0, wind: 0 };
  return calcSpeedLoss(vessel, wx.wave || 0, wx.wind || 0);
}

// ─────────────────────────────────────────────────────────────────────────────
// Pre-compute per-leg voyage hours (WITHOUT risk multiplier) for every unique
// vessel × origin × destination triple when spatial waypoints are available.
// Returns Map: "vesselName|origin|dest" → hours
// Falls back gracefully when waypoints missing.
// ─────────────────────────────────────────────────────────────────────────────
async function buildLegHoursCache(vessels, locations, swMap, weatherCacheByZone) {
  const cache = new Map();
  if (!swMap) return cache;
  for (const vessel of vessels) {
    for (const o of locations) {
      for (const d of locations) {
        if (o === d) continue;
        const fwdKey = `${vessel.name}|${o}|${d}`;
        if (cache.has(fwdKey)) continue; // already computed (symmetric)
        const sw = swMap.get(`${o}|${d}`) || swMap.get(`${d}|${o}`);
        if (sw && Array.isArray(sw.waypoints) && sw.waypoints.length >= 2) {
          try {
            const hours = await computeDynamicVoyageHours(sw.waypoints, vessel, weatherCacheByZone);
            if (typeof hours === 'number' && hours > 0) {
              cache.set(fwdKey, hours);
              cache.set(`${vessel.name}|${d}|${o}`, hours); // symmetric: same weather zones
            }
          } catch (_) { /* fall through to dist/speed */ }
        }
      }
    }
  }
  return cache;
}

// Get sailing hours for one leg (without risk multiplier).
// Uses pre-computed spatial cache when available, otherwise dist / effective_speed.
function getLegHours(legHoursCache, vesselName, origin, dest, distNm, vessel, weatherCacheByZone) {
  const h = legHoursCache.get(`${vesselName}|${origin}|${dest}`) ??
            legHoursCache.get(`${vesselName}|${dest}|${origin}`);
  if (typeof h === 'number') return h;
  const spd = getEffectiveSpeed(vessel, weatherCacheByZone);
  return distNm / (spd > 0 ? spd : vessel.speedKnot);
}


const LOOKAHEAD_TARGET_FEASIBLE = 3;
const LOOKAHEAD_MAX_INDEX_GAP = 8;

function shouldStopLookAhead(
  firstFeasibleIndex,
  currentIndex,
  feasibleCount,
  targetFeasible = LOOKAHEAD_TARGET_FEASIBLE,
  maxIndexGap = LOOKAHEAD_MAX_INDEX_GAP
) {
  if (firstFeasibleIndex === -1) return false;
  return feasibleCount >= targetFeasible || currentIndex > firstFeasibleIndex + maxIndexGap;
}

/**
 * Menghitung durasi & konsumsi MDO-ekivalen per fase (Laden, Ballast, Berth) dari daftar leg rute.
 */
function computeLegFuelAndHours(legs, isP2P, totalLoadingTime, vessel) {
  const vBallastTon = Number(vessel.ballastTonPerDay || vessel.fuelConsSea) || 12;
  const vVoyageTon = Number(vessel.voyageTonPerDay || vessel.fuelConsSea) || 12;
  const vBerthTon = Number(vessel.berthTonPerDay || vessel.fuelConsPort) || 3;

  let fuel_voyage = 0;
  let fuel_ballast = 0;
  let hours_laden = 0;
  let hours_ballast = 0;

  for (let i = 0; i < legs.length; i++) {
    const time_leg = legs[i].hours;
    if (isP2P) {
      if (i % 2 === 1) {
        fuel_ballast += (time_leg / 24) * vBallastTon;
        hours_ballast += time_leg;
      } else {
        fuel_voyage += (time_leg / 24) * vVoyageTon;
        hours_laden += time_leg;
      }
    } else if (i === legs.length - 1) {
      fuel_ballast = (time_leg / 24) * vBallastTon;
      hours_ballast += time_leg;
    } else {
      fuel_voyage += (time_leg / 24) * vVoyageTon;
      hours_laden += time_leg;
    }
  }
  const fuel_berth = (totalLoadingTime / 24) * vBerthTon;
  return { fuel_voyage, fuel_ballast, fuel_berth, hours_laden, hours_ballast };
}

/**
 * Mengestimasi kebutuhan Forced LNG & NBOG fase bermuatan (Laden + Berth)
 * agar CHECK 1 kapasitas dan cargoLoadedM3 menanggung susut kargo secara utuh.
 */
function computeForcedAndCargoLoadCompensation({
  vessel,
  terminalLngProps,
  legs,
  route,
  isP2P,
  working_volume_lngc,
  hours_laden,
  hours_ballast = 0,
  totalLoadingTime,
  params,
}) {
  const losses = estimateCargoPhaseLossesM3({
    vessel,
    terminalLngProps,
    hoursLaden: hours_laden,
    hoursBallast: hours_ballast,
    hoursBerth: totalLoadingTime,
    config: params,
  });
  // Pada P2P multi-destinasi, tangki hanya membawa 1 trip shuttle per saat sehingga porsi Forced CHECK 1 dibagi jumlah destinasi.
  const singleTripForcedVolM3 = isP2P
    ? (losses.forcedLadenBerthVolM3 / Math.max(1, route.length))
    : losses.forcedLadenBerthVolM3;
  const cycleBaseCargoM3 = isP2P
    ? legs.filter(l => !l.isBallast).reduce((s, l) => s + (l.cargoM3 || 0), 0)
    : working_volume_lngc;
  const cycleCargoLoadedM3_A = cycleBaseCargoM3 + losses.totalCargoLossVolM3;

  return {
    ...losses,
    singleTripForcedVolM3,
    cycleBaseCargoM3,
    cycleCargoLoadedM3_A,
  };
}

/**
 * Evaluasi Strategi 2 (Optimal Existing-Tank / Strategy C) + pemilihan pemenang Strategi 1 vs 2.
 * Pada mode P2P, batas tangki eksisting dicek per masing-masing lokasi (bukan total agregat).
 */
function evaluateStrategyCAndWinner({
  isP2P,
  route,
  legs,
  demandBBTUD,
  demand_m3_day,
  working_volume_lngc,
  useful_cargo_B,
  selected_storage_total_A,
  storage_per_loc_A,
  destPumpRateMap,
  effectiveLoadingRate,
  effectiveUnloadingRate,
  RTD,
  days_stock_A,
  voyages_A,
  util_A,
  buffer_day,
  totalLoadingTime,
  hours_laden,
  hours_ballast,
  params,
  vessel,
  terminalLngProps,
  hargaBBM,
  hargaLNG,
  discountRate,
  projectLifeYears,
  horizonDays,
  dem_tot_BBTUD,
  cap_term,
  cap_locs_A,
  portCostPerTrip,
  op_locs_A,
  op_term,
  rent_cost,
  capex_usd_mmbtu_A,
  opex_usd_mmbtu_A,
  total_cost_A,
  fuel_cost_A,
  port_cost_A,
  total_opex_A,
  fuelRes_A,
  vesselLosses,
  vesselPumpRate,
  riskUnloadFactor = 0,
}) {
  const fillPct = Number(params.filling_pct) || 0.98;
  const tankSafetyFactor = 1 - (buffer_day > 0 ? 0.10 : 0.05);

  let useful_cargo_C = working_volume_lngc;
  let days_stock_C = days_stock_A;
  let days_delivered_C = days_stock_A;
  let voyages_C = voyages_A;
  let util_C = util_A;
  let fuel_cost_C = fuel_cost_A;
  let port_cost_C = port_cost_A;
  let total_opex_C = total_opex_A;
  let opex_usd_mmbtu_C = opex_usd_mmbtu_A;
  const capex_usd_mmbtu_C = capex_usd_mmbtu_A;
  let total_cost_C = total_cost_A;
  let fuelRes_C = fuelRes_A;
  let rtd_C = RTD;

  let canExpand = false;
  let deltaPortHours_C = 0;
  let cycleCargoLoadedM3_C = vesselLosses.cycleCargoLoadedM3_A;

  if (isP2P && route.length > 0 && storage_per_loc_A) {
    // Evaluasi batas aman tangki darat eksisting per masing-masing spoke P2P
    let sumUsefulLoc = 0;
    let maxLocCargo = 0;
    let minRetainDays = Infinity;

    for (const loc of route) {
      const locTankM3 = Number(storage_per_loc_A[loc]) || 0;
      const safeLocStorage = locTankM3 * fillPct * tankSafetyFactor;
      const demLocM3Day = ((demandBBTUD[loc] || 0) / 24.04) * 1000;
      const outLeg = legs.find(l => !l.isBallast && (l.dest === loc || l.dest?.includes(loc)));
      const baseLegCargo = (outLeg && Number(outLeg.cargoM3) > 0) ? Number(outLeg.cargoM3) : (demLocM3Day * RTD);
      const usefulLoc = Math.max(baseLegCargo, Math.min(useful_cargo_B, safeLocStorage));

      sumUsefulLoc += usefulLoc;
      if (usefulLoc > maxLocCargo) maxLocCargo = usefulLoc;
      if (demLocM3Day > 0) {
        const retDays = usefulLoc / demLocM3Day;
        if (retDays < minRetainDays) minRetainDays = retDays;
      }

      const qDest = (destPumpRateMap && destPumpRateMap[loc]) ? destPumpRateMap[loc] : vesselPumpRate;
      const effUnloadLoc = Math.min(vesselPumpRate, qDest) / (1 + Math.max(0, riskUnloadFactor));
      const legPumpRate = (1 / Math.max(10, effectiveLoadingRate)) + (1 / Math.max(10, effUnloadLoc));
      deltaPortHours_C += Math.max(0, usefulLoc - baseLegCargo) * legPumpRate;
    }

    useful_cargo_C = maxLocCargo > 0 ? maxLocCargo : working_volume_lngc;
    const baseSumCargo = vesselLosses.cycleBaseCargoM3 || (working_volume_lngc * route.length);
    canExpand = sumUsefulLoc > baseSumCargo * 1.02;
    if (canExpand) {
      rtd_C = RTD + (deltaPortHours_C / 24);
      days_delivered_C = Number.isFinite(minRetainDays) ? minRetainDays : days_stock_A;
      days_stock_C = Math.max(rtd_C, days_delivered_C);
      cycleCargoLoadedM3_C = sumUsefulLoc + vesselLosses.totalCargoLossVolM3;
    }
  } else {
    const safeExistingWorkingStorage = selected_storage_total_A * fillPct * tankSafetyFactor;
    useful_cargo_C = Math.min(useful_cargo_B, safeExistingWorkingStorage);
    canExpand = useful_cargo_C > working_volume_lngc * 1.02;
    if (canExpand) {
      const extraPumpRateC = (1 / Math.max(10, effectiveLoadingRate)) + (1 / Math.max(10, effectiveUnloadingRate));
      deltaPortHours_C = Math.max(0, (useful_cargo_C - working_volume_lngc) * extraPumpRateC);
      rtd_C = RTD + (deltaPortHours_C / 24);
      days_delivered_C = demand_m3_day > 0 ? (useful_cargo_C / demand_m3_day) : days_stock_A;
      days_stock_C = Math.max(rtd_C, days_delivered_C);
      cycleCargoLoadedM3_C = useful_cargo_C + vesselLosses.totalCargoLossVolM3;
    }
  }

  if (canExpand) {
    const totalLoadingTime_C = totalLoadingTime + deltaPortHours_C;
    voyages_C = Math.max(1, horizonDays / days_stock_C);
    util_C = (rtd_C * voyages_C / horizonDays) * 100;

    fuelRes_C = evaluateMarineFuelAndVoyageEconomics({
      vessel,
      terminalLngProps,
      phasesDuration: { hoursLaden: hours_laden, hoursBallast: hours_ballast, hoursBerth: totalLoadingTime_C },
      cargoLoadedM3: cycleCargoLoadedM3_C,
      pricing: { hargaBbm: hargaBBM, hargaLng: hargaLNG },
      config: { ...params, discountRate, projectLifeYears },
      horizonDays,
      demandTargetBbtud: dem_tot_BBTUD,
      terminalCapexUsd: cap_term,
      shoreStorageCapexUsd: cap_locs_A,
      portCostPerTripUsd: portCostPerTrip,
      shoreAnnualOpexUsd: op_locs_A + op_term,
      numVessels: 1,
      voyagesCount: voyages_C,
    });

    fuel_cost_C = voyages_C * fuelRes_C.fuelPerTrip.fuelCashUsd;
    port_cost_C = voyages_C * portCostPerTrip;
    total_opex_C = fuel_cost_C + port_cost_C + rent_cost + op_locs_A + op_term;
    opex_usd_mmbtu_C = total_opex_C / (dem_tot_BBTUD * 1000 * horizonDays);
    total_cost_C = capex_usd_mmbtu_C + opex_usd_mmbtu_C;
  }

  let winningKey = 'A';
  let winnerName = 'Strategi 1 (Lean RTD - Capex Saver)';
  let recommendationReason = '';

  if (canExpand && total_cost_C < total_cost_A - 0.00001) {
    winningKey = 'C';
    winnerName = 'Strategi 2 (Optimal Existing-Tank - Trip & Fuel Saver)';
    recommendationReason = `Muatan kargo dioptimalkan hingga batas aman tangki eksisting (${Math.round(useful_cargo_C).toLocaleString()} m³) tanpa ekspansi CAPEX tangki darat. Frekuensi trip terpangkas (${voyages_A.toFixed(1)} -> ${voyages_C.toFixed(1)} trip/${horizonDays >= 365 ? 'thn' : `${horizonDays}h`}), memangkas biaya pelabuhan & BBM dengan unit cost termurah $${total_cost_C.toFixed(4)}/MMBTU (hemat $${(total_cost_A - total_cost_C).toFixed(4)}/MMBTU vs Strategi 1).`;
  } else {
    recommendationReason = `Kapasitas tangki darat pas-pasan sesuai kebutuhan siklus RTD (${Math.round(selected_storage_total_A).toLocaleString()} m³) memberikan investasi awal terendah (Unit Cost: $${total_cost_A.toFixed(4)}/MMBTU).`;
  }

  return {
    useful_cargo_C, days_stock_C, days_delivered_C, voyages_C, util_C,
    fuel_cost_C, port_cost_C, total_opex_C, opex_usd_mmbtu_C, capex_usd_mmbtu_C, total_cost_C,
    fuelRes_C, rtd_C, winningKey, winnerName, recommendationReason,
  };
}

async function runSupplyChainModel(input) {
  const {
    vessels, routes, oru,
    terminal, selectedLocations, demandBBTUD,
    params, inflationFactor = 1.0,
    geoMap, berthData = {},
    spatialDistances, // optional Map: "Loc1|Loc2" → distanceNm from SpatialRouteCache
    weatherCacheByZone,   // optional: { 'Laut_Banda': {wave,wind}, ... } — Holtrop & Mennen
    spatialWaypointsMap,  // optional Map: "Loc1|Loc2" → { distanceNm } — spatial distance override
    numVessels = 1, // Python: cap_term divided by num_v
    isFeeder = false,
    resultLimit = 20,
    maxJettyM,
    method = 'milk-run',
    lookAheadTarget,
    lookAheadMaxGap,
  } = input;
  const effectiveLookAheadTarget = Number.isFinite(Number(lookAheadTarget)) && Number(lookAheadTarget) > 0
    ? Number(lookAheadTarget)
    : LOOKAHEAD_TARGET_FEASIBLE;
  const effectiveLookAheadGap = Number.isFinite(Number(lookAheadMaxGap)) && Number(lookAheadMaxGap) > 0
    ? Number(lookAheadMaxGap)
    : LOOKAHEAD_MAX_INDEX_GAP;
  const isP2P = method === 'point-to-point';
  // Hitung ulang cuaca 3 jam Layer 2 (params.exhaustiveVesselScan): semua kapal dievaluasi, tanpa early stopping.
  const exhaustiveScan = params?.exhaustiveVesselScan === true;
  const isWeatherActive = params?.weather_enabled === true || params?.weatherEnabled === true;
  const isSiteWeatherActive = params?.siteWeatherEnabled !== undefined ? Boolean(params.siteWeatherEnabled) : true;

  const tankSize  = TANK_SIZE_M3;
  const analysisYear = params?.analysis_year || (params?.timeHorizon?.startDate ? new Date(params.timeHorizon.startDate).getFullYear() : 2028);
  const futureInflationPct = params?.future_inflation_pct ?? ((params?.inflation_rate || 0.025) * 100);
  const futureKurs = params?.future_kurs ?? params?.kurs_usd ?? 16500;
  const kursTarget = getKursUsdIdr(analysisYear, futureKurs);
  const tankKurs  = kursTarget;
  const tankPrice = params?.tank_price_usd || (TANK_PRICE_IDR_2021 / tankKurs);
  const tankInflation = Math.pow(1 + (params?.inflation_rate || 0), (analysisYear || 2022) - TANK_BASE_YEAR);
  const distanceMap = buildDistanceMap(routes);
  const sdMap = spatialDistances instanceof Map ? spatialDistances : null;
  const swMap = spatialWaypointsMap instanceof Map ? spatialWaypointsMap : null;
  const CAPEX_TERM_BASE = 3678949.0; // Baseline ORF/Terminal (Badak NGL Bontang)
  const oruMap = new Map((oru || []).map(o => [(o?.plantName || '').trim(), (o?.fixCapexUSD || 0) * inflationFactor]));
  // Python: NO inflation on rent/port. Only tank CAPEX uses inflationFactor.
  const vesselAdj = vessels.slice().sort((a, b) => a.capacityM3 - b.capacityM3);

  const savedSwKeys = new Set();
  const results = [];
  const vesselEvaluations = [];
  const engineTerminalLogs = [];

  function addLog(category, level, message) {
    const timeStr = new Date().toLocaleTimeString('id-ID', { hour12: false });
    engineTerminalLogs.push({
      stepNo: engineTerminalLogs.length + 1,
      time: timeStr,
      category,
      level,
      message,
    });
  }

  const SCF_LNG = Number(params?.scf_lng) > 0 ? Number(params.scf_lng) : 165;
  const SCF_MGO = Number(params?.scf_mgo) > 0 ? Number(params.scf_mgo) : 190;
  const Pyears = params.Penyaluran || 20;
  const totalDemandBBTUD = Object.values(demandBBTUD).reduce((a, b) => a + b, 0);
  let globalScenarioId = 0;

  const horizonDays = resolveHorizonDays(input);
  const maintDays = params?.maintenance_days !== undefined ? Number(params.maintenance_days) : 10;
  const maintenanceRatio = horizonDays > 0 ? (maintDays / horizonDays) : (maintDays / 365);
  const Batas_Maksimum_Utilisasi_LNGC = (1 - maintenanceRatio) * 100;

  const initDemandMMSCFD = totalDemandBBTUD / ((params?.heating_value || 1050) / 1000);
  const initDemandM3Day = (totalDemandBBTUD * 1000) / 24.04;
  addLog('Inisialisasi Engine', 'INFO', `Memulai optimasi supply chain LNG. Terminal Pemuat: ${terminal}, Lokasi Penerima: ${selectedLocations.join(', ')}. Metode: ${method.toUpperCase()}.`);
  addLog('Konversi Demand Gas', 'INFO', `Total Demand Gas = ${initDemandMMSCFD.toFixed(2)} MMSCFD (${totalDemandBBTUD.toFixed(3)} BBTUD) = ${initDemandM3Day.toFixed(2)} m³ LNG/hari. Horizon Analisis: ${horizonDays} hari.`);
  addLog('Armada Kandidat', 'INFO', `Memuat ${vesselAdj.length} kapal kandidat dari database (kapasitas terurut: ${vesselAdj[0]?.capacityM3?.toLocaleString()} m³ s/d ${vesselAdj[vesselAdj.length - 1]?.capacityM3?.toLocaleString()} m³).`);

  // Pre-compute per-leg voyage hours using spatial waypoints when available
  const allLocations = [terminal, ...selectedLocations];
  const legHoursCache = await buildLegHoursCache(vesselAdj, allLocations, swMap, weatherCacheByZone);

  let firstFeasibleIndex = -1; // Penanda kapal pertama yang lolos uji kelayakan
  let feasibleVesselCount = 0;
  const jettyMemCache = input.jettyMemCache || new Map();
  const deadJettyDrafts = input.deadJettyDrafts || new Map();

  for (let i = 0; i < vesselAdj.length; i++) {
    const vessel = vesselAdj[i];
    console.log(`\n[Engine] Memproses Kapal ke-${i+1}: ${vessel.name}, Draft: ${vessel.draft} m, Kapasitas: ${vessel.capacityM3} m3`);
    addLog('Evaluasi Armada', 'INFO', `Memproses Kapal ke-${i+1}: ${vessel.name} (Kapasitas: ${vessel.capacityM3?.toLocaleString()} m³, Draft: ${vessel.draft} m, Speed: ${vessel.speedKnot} knot)`);

    // BLOKIR MUTLAK: Jika kapal tidak punya data draft, lewati! Jangan izinkan fallback garis lurus.
    if (!vessel.draft || isNaN(parseFloat(vessel.draft))) {
      console.warn(`[Engine Skip] Kapal ${vessel.name} dilewati karena tidak ada spesifikasi draft eksak.`);
      addLog('Uji Draft & Navigasi', 'WARN', `[Engine Skip] Kapal ${vessel.name} dilewati karena tidak ada spesifikasi draft eksak untuk navigasi laut aman.`);
      vesselEvaluations.push({
        no: vesselEvaluations.length + 1,
        vesselName: vessel.name,
        fuelType: vessel.fuelType || (vessel.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
        propulsion: vessel.propulsion || 'Mekanis',
        capacityM3: vessel.capacityM3,
        draftM: null,
        speedKnot: vessel.speedKnot,
        route: selectedLocations.join(' - '),
        rtdDays: null,
        nominalCapacityM3: null,
        marginM3: null,
        utilizationPct: null,
        maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
        status: 'DILEWATI (DRAFT KOSONG)',
        statusCategory: 'SKIP',
        totalCapexUSD: null,
        totalOpexUSD: null,
        unitCostUSD: null,
        rank: '-',
        notes: 'Kapal dilewati karena tidak memiliki spesifikasi draft eksak untuk verifikasi batimetri sandar.'
      });
      continue;
    }

    // MEKANISME EARLY STOPPING: Berhenti setelah minimal N kapal berbeda lolos syarat (atau batas pengaman)!
    if (!exhaustiveScan && shouldStopLookAhead(firstFeasibleIndex, i, feasibleVesselCount, effectiveLookAheadTarget, effectiveLookAheadGap)) {
      console.log(`[Engine] Stop di kapal ke-${i+1} (${vessel.name}): ${feasibleVesselCount} kapal layak sudah terkumpul.`);
      addLog('Batas Optimasi', 'INFO', `[Engine Stop] Berhenti di kapal ke-${i+1} (${vessel.name}) karena target minimal ${effectiveLookAheadTarget} kapal layak (atau batas pengaman +${effectiveLookAheadGap}) tercapai.`);
      break; 
    }

    const kapasitas_kapal = vessel.capacityM3;
    const lbCap = evaluateCapacityLowerBound({
      vessel, terminal, selectedLocations, demandBBTUD, params, horizonDays,
      geoMap, swMap, distanceMap, sdMap, isP2P,
    });
    if (lbCap.canSkip) {
      addLog('Pre-Filter Kapasitas', 'FAIL', `[Pre-Filter] ${vessel.name} (${kapasitas_kapal?.toLocaleString()} m³) < batas bawah matematis (${lbCap.minNominalCap.toFixed(1)} m³). A* dilewati (<1ms).`);
      vesselEvaluations.push(buildPreFilterFailEval({
        no: vesselEvaluations.length + 1, vessel, selectedLocations, terminal, isP2P,
        maxUtilPct: Batas_Maksimum_Utilisasi_LNGC, lb: lbCap,
      }));
      continue;
    }

    const jettyPre = await precheckSubsetJettyAccess({
      terminal, selectedLocations, vessel, geoMap, maxJettyM, params, weatherCacheByZone,
      jettyMemCache, deadJettyDrafts,
    });
    if (!jettyPre.ok) {
      addLog('Pre-Filter Jetty', 'FAIL', `[Pre-Filter Jetty] ${vessel.name} (Draft ${vessel.draft}m) gagal sandar di ${jettyPre.failedLocation}: ${jettyPre.reason}`);
      vesselEvaluations.push(buildPreFilterFailEval({
        no: vesselEvaluations.length + 1, vessel, selectedLocations, terminal, isP2P,
        maxUtilPct: Batas_Maksimum_Utilisasi_LNGC, jettyFail: jettyPre,
      }));
      continue;
    }

    let vesselFeasible = false; // Flag penanda apakah kapal ini lolos syarat
    const vesselLegMemory = new Map(); // Cache rute antar-leg lintas permutasi untuk kapal ini
    const allRoutes = await solveExactOptimalRoutesForVessel({
      terminal, selectedLocations, isP2P, vessel, vesselLegMemory, savedSwKeys,
      legHoursCache, weatherCacheByZone, geoMap, swMap, distanceMap, sdMap,
      maxJettyM, params, isSiteWeatherActive, isWeatherActive, analysisYear, isRisk: false, demandBBTUD,
    });
    if (allRoutes.telemetry?.iterations != null) addLog('Pencarian Rute', 'INFO', `Kapal ${vessel.name}: ${formatRoutingTelemetry(allRoutes.telemetry)}`);

    for (const route of allRoutes) {
      const fullRoute = isP2P
        ? [terminal, ...route.flatMap(loc => [loc, terminal])]
        : [terminal, ...route, terminal];
      let totalDistance = 0;
      let sailingTime = 0;
      const legs = []; // each entry: { dist, hours }

            // KODE BARU:
      let combinedWaypoints = [];
      let berthData = {}; // WADAH UNTUK MENYIMPAN KEDALAMAN BATNAS

      for (let i = 0; i < fullRoute.length - 1; i++) {
        const origin = fullRoute[i];
        const dest = fullRoute[i + 1];
        const {
          dist, legWaypoints, legCorridor, legGoverning, legFullCells, legTotalReal,
        } = await resolveRouteLegGeometry({
          origin, dest, vessel, vesselLegMemory, savedSwKeys,
          weatherCacheByZone, geoMap, swMap, distanceMap, sdMap,
          maxJettyM, params, isSiteWeatherActive, isWeatherActive, analysisYear,
          berthData, isRisk: false,
        });
        
        if (!dist) { totalDistance = null; break; }
        console.log(`     ✓ Leg selesai: ${origin} → ${dest} | Jarak: ${dist.toFixed(1)} NM | Waypoints: ${legWaypoints.length}\n`);
        totalDistance += dist;

        // Jahit Waypoints untuk Peta Frontend
        if (combinedWaypoints.length > 0 && legWaypoints.length > 0) {
          combinedWaypoints.push(...legWaypoints.slice(1));
        } else if (legWaypoints.length > 0) {
          combinedWaypoints.push(...legWaypoints);
        }

        const legH = getLegHours(legHoursCache, vessel.name, origin, dest, dist, vessel, weatherCacheByZone);
        sailingTime += legH;
        const isBallast = isP2P ? (i % 2 === 1) : (i === fullRoute.length - 2);
        const tripIndex = isP2P ? Math.floor(i / 2) + 1 : 1;
        const tripTarget = isP2P ? (i % 2 === 0 ? dest : origin) : 'Multi-Drop';
        const tripName = isP2P ? `Trip ${tripIndex} (Rotasi ${tripTarget} PP)` : `Milk-Run Multi-Drop`;
        legs.push({
          legIndex: i + 1,
          tripIndex,
          tripTarget,
          tripName,
          origin,
          dest,
          dist: parseFloat(dist.toFixed(2)),
          hours: parseFloat(legH.toFixed(2)),
          speedKts: parseFloat((dist / (legH > 0 ? legH : 1)).toFixed(1)),
          isBallast,
          status: isBallast ? 'Pulang (Ballast)' : 'Pergi (Laden)',
          waypoints: legWaypoints,
          weatherCorridor: legCorridor,
          governingSegment: legGoverning,
          fullWeatherCells: legFullCells,
          totalRealSegments: legTotalReal || (legFullCells ? legFullCells.length : (legCorridor ? legCorridor.reduce((sum, c) => sum + (c.cellsCount || 1), 0) : 0))
        });
      }
      if (totalDistance == null) continue;

      const demand_m3_day = route.reduce((acc, l) => acc + ((demandBBTUD[l] / 24.04) * 1000), 0);
      // Evaluasi Laju Pompa Kapal (Q_ship) dengan Capping Resmi (Kecil: actual, Menengah: <=5000, Besar: <=10000 m3/h)
      const termMaster = resolveTerminalData(terminal);
      const vesselPumpRate = getCappedVesselPumpRate(vessel);
      const terminalPumpRate = params.terminalPumpRateM3H || params.terminalLoadingRateM3H || termMaster.preferredTransferRateM3H || 5000;

      // Peta Laju Pompa dan Tipe RC per Lokasi Tujuan
      const destPumpRateMap = {};
      const rcTypeMap = {};
      for (const loc of route) {
        let dRate = vesselPumpRate;
        let rcKey = params.referenceCase || 'RC1';
        if (params.destFsruName) {
          const matchedFsru = (fsruData.vessels || []).find(f => f.name === params.destFsruName || f.fsruName === params.destFsruName || f.fsru_name === params.destFsruName);
          if (matchedFsru && matchedFsru.max_lng_transfer_rate_m3h) {
            dRate = matchedFsru.max_lng_transfer_rate_m3h;
          }
          rcKey = 'RC3';
        } else if (params.destFsuName) {
          const fsuList = fsuData.candidates || fsuData.vessels || [];
          const matchedFsu = fsuList.find(f => f.fsu_name === params.destFsuName || f.candidate_name === params.destFsuName);
          if (matchedFsu && (matchedFsu.effective_unload_m3_h || matchedFsu.sts_transfer_rate_m3h)) {
            dRate = matchedFsu.effective_unload_m3_h || matchedFsu.sts_transfer_rate_m3h;
          }
          rcKey = 'RC2';
        } else if (params.rcTypeByLoc && params.rcTypeByLoc[loc]) {
          rcKey = params.rcTypeByLoc[loc];
        }
        destPumpRateMap[loc] = dRate;
        rcTypeMap[loc] = rcKey;
      }

      const effectiveLoadingRate = Math.min(vesselPumpRate, terminalPumpRate);
      const avgDestRate = Object.values(destPumpRateMap).reduce((a, b) => a + b, 0) / Math.max(1, Object.keys(destPumpRateMap).length);
      const effectiveUnloadingRate = Math.min(vesselPumpRate, avgDestRate);
      
      // Kalkulasi Terpadu Operasi Pelabuhan (Berth, Unberth, Pre-Cargo, Cargo Transfer, Post-Cargo)
      const portOpsResult = solveVoyageScheduleAndPortOperations({
        route,
        terminal,
        vessel,
        demandBBTUD,
        isP2P,
        sailingTime,
        legs,
        params,
        terminalPumpRate,
        destPumpRateMap,
        rcTypeMap,
        defaultRcType: params.referenceCase || 'RC1',
      });

      const totalLoadingTime = portOpsResult.totalLoadingTime;
      const totalTimeHour = portOpsResult.totalTimeHour;
      const RTD = portOpsResult.RTD;
      const portStaySummary = portOpsResult.portStaySummary;
      const portCallsBreakdown = portOpsResult.portCallsBreakdown;

      const { fuel_voyage, fuel_ballast, fuel_berth, hours_laden, hours_ballast } =
        computeLegFuelAndHours(legs, isP2P, totalLoadingTime, vessel);
      const terminalLngProps = (input?.lngProperties && input.lngProperties[terminal]) || (params?.lngProperties && params?.lngProperties[terminal]) || null;

      const maintDays = params?.maintenance_days !== undefined ? Number(params.maintenance_days) : 10;
      const buffer_day = roundUpDecimal(horizonDays > 0 ? (maintDays / horizonDays) * RTD : (maintDays / 365) * RTD);
      const max_trip_cargo_m3 = isP2P
        ? Math.max(...legs.filter(l => !l.isBallast).map(l => l.cargoM3 || 0))
        : (demand_m3_day * RTD);
      const maint_buffer_m3 = max_trip_cargo_m3 * (horizonDays > 0 ? (maintDays / horizonDays) : (maintDays / 365));
      const working_volume_lngc = max_trip_cargo_m3 + maint_buffer_m3;
      const unpump_pct = (typeof params.unpumpable_pct === 'number') ? params.unpumpable_pct : 0.05;
      const fill_pct = (typeof params.filling_pct === 'number') ? params.filling_pct : 0.98; // Sesuai inputan pengguna (default 98% / 0.98)
      const unpumpable_vol = ((1 / (1 - unpump_pct)) - 1) * working_volume_lngc;
      const vesselBogPct = (typeof vessel.borPctDay === 'number' && vessel.borPctDay > 0)
        ? (vessel.borPctDay / 100)
        : (params.bog_pct || 0.0015);
      const bog_vol = ((1 / (1 - vesselBogPct * RTD)) - 1) * working_volume_lngc;
      const vesselLosses = computeForcedAndCargoLoadCompensation({
        vessel,
        terminalLngProps,
        legs,
        route,
        isP2P,
        working_volume_lngc,
        hours_laden,
        hours_ballast,
        totalLoadingTime,
        params,
      });
      const max_fill = working_volume_lngc + unpumpable_vol + bog_vol + vesselLosses.singleTripForcedVolM3;
      const nominal_capacity = max_fill / fill_pct;

      // Log rincian pembentukan muatan nominal secara terstruktur
      console.log(`\n  ┌─────────────────────────────────────────────────────────────────────────────`);
      console.log(`  │ 📦 [EVALUASI MUATAN NOMINAL] Kapal: ${vessel.name} (Kapasitas: ${kapasitas_kapal?.toLocaleString()} m³)`);
      console.log(`  ├─────────────────────────────────────────────────────────────────────────────`);
      console.log(`  │  1. Parameter Siklus : RTD = ${RTD.toFixed(2)} hari | Laju Demand = ${demand_m3_day.toFixed(2)} m³/hari`);
      console.log(`  │  2. Kargo Bersih Trip: ${demand_m3_day.toFixed(2)} m³/hari × ${RTD.toFixed(2)} hari = ${max_trip_cargo_m3.toFixed(2)} m³ (Konsumsi kontinu PLTMG)`);
      console.log(`  │  3. Cadangan Maint.  : ${max_trip_cargo_m3.toFixed(2)} m³ × (${maintDays}/${horizonDays}) = ${maint_buffer_m3.toFixed(2)} m³ (Penyaluran saat dry-dock)`);
      console.log(`  │  4. Working Volume   : ${max_trip_cargo_m3.toFixed(2)} + ${maint_buffer_m3.toFixed(2)} = ${working_volume_lngc.toFixed(2)} m³`);
      console.log(`  │  5. Unpumpable Heel  : [1/(1-${unpump_pct}) - 1] × ${working_volume_lngc.toFixed(2)} = ${unpumpable_vol.toFixed(2)} m³ (Sisa ${(unpump_pct*100).toFixed(0)}% pendingin -162°C & anti-kavitasi)`);
      console.log(`  │  6. Boil-Off Gas(BOG): [1/(1-${(vesselBogPct*100).toFixed(3)}%×${RTD.toFixed(2)}) - 1] × ${working_volume_lngc.toFixed(2)} = ${bog_vol.toFixed(2)} m³ (Kompensasi penguapan laut)`);
      console.log(`  │  7. Forced LNG V2    : ${vesselLosses.singleTripForcedVolM3.toFixed(2)} m³ (${vesselLosses.allowForcedLng ? 'ON - defisit ditutup kargo' : 'OFF / Non-LNG'})`);
      console.log(`  │  8. Total Cairan Muat: ${working_volume_lngc.toFixed(2)} + ${unpumpable_vol.toFixed(2)} + ${bog_vol.toFixed(2)} + ${vesselLosses.singleTripForcedVolM3.toFixed(2)} = ${max_fill.toFixed(2)} m³`);
      console.log(`  │  9. Batas Aman ${(fill_pct*100).toFixed(1)}%: ${max_fill.toFixed(2)} / ${fill_pct} = ${nominal_capacity.toFixed(2)} m³ (Batas pengisian operasional aman ${(fill_pct*100).toFixed(1)}%, IMO Max 98%)`);
      console.log(`  └─────────────────────────────────────────────────────────────────────────────`);

      addLog('Analisis Kapasitas', 'INFO', `Kapal ${vessel.name}: WorkingVol=${working_volume_lngc.toFixed(2)} m³ + Heel=${unpumpable_vol.toFixed(2)} m³ + BOG=${bog_vol.toFixed(2)} m³ + Forced=${vesselLosses.singleTripForcedVolM3.toFixed(2)} m³ -> Kebutuhan Muatan Nominal (IMO 98%)=${nominal_capacity.toFixed(2)} m³`);

      // CHECK 1: nominal_capacity <= kapasitas_kapal
      if (nominal_capacity > kapasitas_kapal) {
        const deficit = nominal_capacity - kapasitas_kapal;
        console.log(`  ❌ [GAGAL UJI KAPASITAS] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal} m³) < Kebutuhan Muatan Nominal (${nominal_capacity.toFixed(2)} m³) | Defisit: ${deficit.toFixed(2)} m³`);
        console.log(`     ⚠️ Konsekuensi Operasional: Kapal tekor ${deficit.toFixed(2)} m³. Jika dipaksakan, tangki darat akan kosong dan PLTMG mengalami pemadaman (blackout) sebelum siklus berlayar ${RTD.toFixed(2)} hari selesai!`);
        addLog('Uji Kapasitas', 'FAIL', `[GAGAL UJI KAPASITAS] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal?.toLocaleString()} m³) < Kebutuhan Nominal (${nominal_capacity.toFixed(2)} m³) | Defisit: ${deficit.toFixed(2)} m³. Risiko: Blackout PLTMG.`);
        vesselEvaluations.push({
          no: vesselEvaluations.length + 1,
          vesselName: vessel.name,
          fuelType: vessel.fuelType || (vessel.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
          engineTypeIMO: vessel.engineTypeIMO || 'Non-LNG',
          propulsion: vessel.propulsion || 'Mekanis',
          isPureBBM: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO' || vessel.engineTypeIMO === 'Non-LNG'),
          fuelMethodDesc: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO') ? 'Pure BBM (MDO/HFO)' : 'Dual-Fuel (LNG+Pilot MDO)',
          capacityM3: kapasitas_kapal,
          draftM: vessel.draft,
          speedKnot: sailingTime > 0 ? parseFloat((totalDistance / sailingTime).toFixed(1)) : vessel.speedKnot,
          route: fullRoute.join(' - '),
          rtdDays: parseFloat(RTD.toFixed(2)),

          // Komponen Rinci Kargo Nominal
          workingVolumeM3: parseFloat(working_volume_lngc.toFixed(2)),
          unpumpableHeelM3: parseFloat(unpumpable_vol.toFixed(2)),
          bogVolumeM3: parseFloat(bog_vol.toFixed(2)),
          maxLiquidFillM3: parseFloat(max_fill.toFixed(2)),
          fillingLimitPct: parseFloat((fill_pct * 100).toFixed(1)),
          nominalCapacityM3: parseFloat(nominal_capacity.toFixed(2)),
          marginM3: parseFloat((-deficit).toFixed(2)),

          // Nilai Bahan Bakar
          fuelVoyageTon: null,
          fuelBallastTon: null,
          fuelBerthTon: null,
          bogCreditTon: null,
          fuelLngTon: null,
          fuelPilotMdoTon: null,
          fuelPureBbmTon: null,
          fuelCostPerTripUSD: null,
          fuelCostAnnualUSD: null,

          utilizationPct: null,
          maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
          status: 'GAGAL (KAPASITAS KURANG)',
          statusCategory: 'FAIL_CAPACITY',
          totalCapexUSD: null,
          totalOpexUSD: null,
          unitCostUSD: null,
          rank: '-',
          notes: `Kapasitas tangki kapal (${kapasitas_kapal?.toLocaleString()} m³) < Kebutuhan muatan nominal (${nominal_capacity.toFixed(2)} m³). Defisit muatan: ${deficit.toFixed(2)} m³. Risiko fatal: PLTMG kehabisan gas (blackout) sebelum kapal kembali dari trip berikutnya.`
        });
        continue;
      }

      let days_stock = RTD + buffer_day;
      let voyages_year = horizonDays / days_stock;
      let Utilitasi_Factor_LNGC = (RTD * voyages_year / horizonDays) * 100;

      // CHECK 2: utilisasi check
      if (Utilitasi_Factor_LNGC > Batas_Maksimum_Utilisasi_LNGC) {
        console.log(`  ❌ [GAGAL UJI UTILITAS] Rute [${route.join('->')}] Kapal ${vessel.name}: Utilitas (${Utilitasi_Factor_LNGC.toFixed(2)}%) > Batas Maksimum (${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%)`);
        console.log(`     ⚠️ Konsekuensi Operasional: Jadwal kapal terlalu padat tanpa jeda aman untuk perbaikan atau cuaca buruk.`);
        addLog('Uji Utilitas', 'FAIL', `[GAGAL UJI UTILITAS] Rute [${route.join('->')}] Kapal ${vessel.name}: Utilitas (${Utilitasi_Factor_LNGC.toFixed(2)}%) > Batas Maksimum (${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%)`);
        vesselEvaluations.push({
          no: vesselEvaluations.length + 1,
          vesselName: vessel.name,
          fuelType: vessel.fuelType || (vessel.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
          engineTypeIMO: vessel.engineTypeIMO || 'Non-LNG',
          propulsion: vessel.propulsion || 'Mekanis',
          isPureBBM: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO' || vessel.engineTypeIMO === 'Non-LNG'),
          fuelMethodDesc: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO') ? 'Pure BBM (MDO/HFO)' : 'Dual-Fuel (LNG+Pilot MDO)',
          capacityM3: kapasitas_kapal,
          draftM: vessel.draft,
          speedKnot: sailingTime > 0 ? parseFloat((totalDistance / sailingTime).toFixed(1)) : vessel.speedKnot,
          route: fullRoute.join(' - '),
          rtdDays: parseFloat(RTD.toFixed(2)),

          // Komponen Rinci Kargo Nominal
          workingVolumeM3: parseFloat(working_volume_lngc.toFixed(2)),
          unpumpableHeelM3: parseFloat(unpumpable_vol.toFixed(2)),
          bogVolumeM3: parseFloat(bog_vol.toFixed(2)),
          maxLiquidFillM3: parseFloat(max_fill.toFixed(2)),
          fillingLimitPct: parseFloat((fill_pct * 100).toFixed(1)),
          nominalCapacityM3: parseFloat(nominal_capacity.toFixed(2)),
          marginM3: parseFloat((kapasitas_kapal - nominal_capacity).toFixed(2)),

          fuelVoyageTon: null,
          fuelBallastTon: null,
          fuelBerthTon: null,
          bogCreditTon: null,
          fuelLngTon: null,
          fuelPilotMdoTon: null,
          fuelPureBbmTon: null,
          fuelCostPerTripUSD: null,
          fuelCostAnnualUSD: null,

          utilizationPct: parseFloat(Utilitasi_Factor_LNGC.toFixed(2)),
          maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
          status: 'GAGAL (UTILITAS TINGGI)',
          statusCategory: 'FAIL_UTILIZATION',
          totalCapexUSD: null,
          totalOpexUSD: null,
          unitCostUSD: null,
          rank: '-',
          notes: `Faktor utilisasi kapal (${Utilitasi_Factor_LNGC.toFixed(2)}%) melebihi batas operasional maksimum (${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%). Siklus RTD (${RTD.toFixed(2)} hari) terlalu panjang untuk dilayani 1 kapal.`
        });
        continue;
      }
      
      console.log(`  ✅ [LOLOS UJI AWAL] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal} m³) ≥ Muatan (${nominal_capacity.toFixed(2)} m³) | Utilitas: ${Utilitasi_Factor_LNGC.toFixed(2)}%`);
      addLog('Kelayakan Kapal', 'SUCCESS', `[LOLOS UJI AWAL] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal?.toLocaleString()} m³) ≥ Muatan (${nominal_capacity.toFixed(2)} m³) | Utilitas: ${Utilitasi_Factor_LNGC.toFixed(2)}%`);


      // Sizing Tangki Darat & Fasilitas Lokasi (Strategi 1 Lean RTD + Plafon Kapasitas Muat Kapal untuk Strategi 2)
      let selected_storage_total_A = 0;
      const storage_per_loc_A = {};
      const tank_capex_per_loc_A = {};

      let cap_locs_A = 0;
      let total_darat_capex_A = 0;
      let total_marine_capex_locs = 0;
      let total_jetty_capex = 0;
      let total_trestle_capex = 0;
      // isWeatherActive & isSiteWeatherActive declared at function scope

      // Plafon muatan berguna maksimum kapal di batas aman fill_pct (dengan ruang Forced LNG bila aktif)
      const max_liquid_fill = kapasitas_kapal * fill_pct;
      const heel_ratio_max = (1 / (1 - unpump_pct)) - 1;
      const bog_ratio_max = (1 / (1 - (vesselBogPct * RTD))) - 1;
      const availableCargoLiquidM3 = Math.max(0, max_liquid_fill - (vesselLosses.singleTripForcedVolM3 || 0));
      const max_deliverable_cargo_cap = availableCargoLiquidM3 / (1 + heel_ratio_max + bog_ratio_max);
      const maxVesselCargoM3 = Math.max(working_volume_lngc, max_deliverable_cargo_cap);
      const dem_tot_BBTUD = route.reduce((s, l) => s + (demandBBTUD[l] || 0), 0);

      for (const loc of route) {
        const demMmscfd = demandBBTUD[loc] || 5;
        const peakMmscfd = (params.demandPeak && params.demandPeak[loc]) ? params.demandPeak[loc] : demMmscfd;
        // Rekomendasi 1: Storage sizing based on Peak Demand (menjamin tangki tidak pernah habis stok saat beban puncak)
        const sizingDemMmscfd = Math.max(demMmscfd, peakMmscfd);
        const demL_m3 = (sizingDemMmscfd / 24.04) * 1000;

        // Strategi 1 (Lean RTD): Tangki pas-pasan sesuai RTD + buffer
        const gross_storage_ratio = Number(params?.gross_storage_pct) > 0 ? Number(params.gross_storage_pct) : 1.1;
        const s_st_A = roundUp((demL_m3 * RTD + buffer_day * demL_m3) * gross_storage_ratio, tankSize);
        selected_storage_total_A += s_st_A;
        storage_per_loc_A[loc] = s_st_A;
        const tankRes_A = getTankStorageCapex(s_st_A, analysisYear, futureInflationPct);
        const tank_capex_A = tankRes_A.targetCapexIDR / kursTarget;
        tank_capex_per_loc_A[loc] = tank_capex_A;

        // Fasilitas Darat Regasifikasi (ORF + Regas & Pompa) - Matriks 2025
        const orfRes = getOrfCapex(peakMmscfd, analysisYear, futureInflationPct);
        const rpRes = getRegasPumpCapex(peakMmscfd, analysisYear, futureInflationPct);
        const oru_capex = (orfRes.targetCapexIDR + rpRes.targetCapexIDR) / kursTarget;
        
        // CAPEX Jetty LNGC & CAPEX Trestle
        const locWaveHs = (params.locWaveHeight && params.locWaveHeight[loc]) || 0.8;
        const locWindKts = (params.locWindSpeed && params.locWindSpeed[loc]) || 12.0;
        const { siteKey: locSiteKey, siteCondition: locSiteCond } = resolveSiteConditionAndKey(isSiteWeatherActive, locWaveHs, locWindKts);

        const jettyRes = getJettyLngcCapex(vessel.name, kapasitas_kapal, locSiteKey, analysisYear, futureInflationPct);
        const capex_jetty = jettyRes.targetCapexIDR / kursTarget;

        let panjang_trestle_m = (geoMap && geoMap[loc]) ? geoMap[loc].jettyM || 300 : 300;
        let kedalaman_m = (geoMap && geoMap[loc]) ? geoMap[loc].berthDepth || 8 : 8;
        if (berthData && berthData[loc]) {
          if (typeof berthData[loc].jettyM === 'number' && berthData[loc].jettyM > 0) {
            panjang_trestle_m = berthData[loc].jettyM;
          } else if (berthData[loc].shallowM !== undefined) {
            panjang_trestle_m = (berthData[loc].shallowM || 0) + (berthData[loc].mediumM || 0) + (berthData[loc].deepM || 0);
          }
          if (typeof berthData[loc].berthDepth === 'number') {
            kedalaman_m = Math.abs(berthData[loc].berthDepth);
          }
        }
        if (panjang_trestle_m < 50) panjang_trestle_m = 300;
        const trestleRes = getTrestleCapex({
          lengthM: panjang_trestle_m,
          depthM: kedalaman_m,
          siteCondition: locSiteCond,
          trestleFunction: params.trestleFunction || 'Vehicle / Road + Pipe',
          pileType: params.pileType || 'Concrete Spun Pile',
          targetYear: analysisYear,
          futureInflationPct,
          futureKurs: kursTarget,
        });
        const capex_trestle = trestleRes.totalTrestleCapexUSD || (trestleRes.totalTrestleCapexIDR / kursTarget);

        const trestlePipeRes = getTrestlePipelineCapex({
          lengthM: panjang_trestle_m,
          depthM: kedalaman_m,
          siteCondition: locSiteCond,
          diameterConfig: 6,
          pipelineType: 'LNG',
          targetYear: analysisYear,
          futureInflationPct,
          futureKurs: kursTarget,
        });
        const capex_trestle_pipe = trestlePipeRes.targetCapexUSD || (trestlePipeRes.targetCapexIDR / kursTarget) || 0;

        let onshoreDistM = 2000;
        if (berthData[loc] && typeof berthData[loc].landKm === 'number') {
          onshoreDistM = berthData[loc].landKm * 1000;
        } else if (geoMap && geoMap[loc] && typeof geoMap[loc].landKm === 'number') {
          onshoreDistM = geoMap[loc].landKm * 1000;
        }
        const onPipeRes = getOnshorePipelineCapex(onshoreDistM, 6, analysisYear, kursTarget, futureInflationPct);
        const capex_onshore_pipe = onPipeRes.totalCapexUSD || (onPipeRes.targetCapexIDR / kursTarget) || 0;

        total_jetty_capex += capex_jetty;
        total_trestle_capex += (capex_trestle + capex_trestle_pipe);
        const fixed_capex = oru_capex + capex_jetty + capex_trestle + capex_trestle_pipe + capex_onshore_pipe;

        // Pemisahan Aset Darat (3%) vs Laut (5%)
        total_darat_capex_A += (tank_capex_A + oru_capex + capex_onshore_pipe);
        total_marine_capex_locs += (capex_jetty + capex_trestle + capex_trestle_pipe);

        cap_locs_A += tank_capex_A + fixed_capex;
      }

      // Terminal Loading Facility / Custom Greenfield Terminal vs Predefined
      const isCustomTerm = isCustomTerminal(terminal);
      let capex_jetty_terminal = 0;
      let capex_trestle_terminal = 0;
      let cap_term = 0;
      let termEval = null;

      if (isCustomTerm && !isFeeder) {
        termEval = calculateTerminalCompatibilityAndSurcharge(termMaster, kapasitas_kapal, inflationFactor, numVessels, isFeeder, true);
        let panjang_trestle_terminal = 300;
        let kedalaman_terminal = 14.5;
        if (berthData && berthData[terminal]) {
          if (berthData[terminal].shallowM !== undefined) {
            panjang_trestle_terminal = (berthData[terminal].shallowM || 0) + (berthData[terminal].mediumM || 0) + (berthData[terminal].deepM || 0);
          } else if (berthData[terminal].jettyM !== undefined) {
            panjang_trestle_terminal = berthData[terminal].jettyM;
          }
          if (berthData[terminal].berthDepth !== undefined) {
            kedalaman_terminal = Math.abs(berthData[terminal].berthDepth);
          }
        } else if (geoMap && geoMap[terminal]) {
          if (geoMap[terminal].jettyM !== undefined) panjang_trestle_terminal = geoMap[terminal].jettyM;
          if (geoMap[terminal].berthDepth !== undefined) kedalaman_terminal = Math.abs(geoMap[terminal].berthDepth);
        }
        if (panjang_trestle_terminal < 50) panjang_trestle_terminal = 300;

        const termJettyRes = getJettyLngcCapex(vessel.name, kapasitas_kapal, 'Sheltered / Calm', analysisYear, futureInflationPct);
        capex_jetty_terminal = (termJettyRes.targetCapexIDR / kursTarget) / Math.max(1, numVessels);

        const termTrestleRes = getTrestleCapex({
          lengthM: panjang_trestle_terminal,
          depthM: kedalaman_terminal,
          siteCondition: 'Sheltered / Calm',
          trestleFunction: 'Vehicle / Road + Pipe',
          pileType: 'Steel Pipe',
          targetYear: analysisYear,
          futureInflationPct,
        });
        capex_trestle_terminal = (termTrestleRes.totalTrestleCapexIDR / kursTarget) / Math.max(1, numVessels);
        cap_term = capex_jetty_terminal + capex_trestle_terminal;
      } else {
        termEval = calculateTerminalCompatibilityAndSurcharge(termMaster, kapasitas_kapal, inflationFactor, numVessels, isFeeder, false);
        cap_term = termEval.capexTerminalUSD;
      }
      const terminalOpexSurchargePerTrip = termEval.opexSurchargePerTripUSD || 0;
      const appliesModCharge = termEval.status === 'UNDER_MIN';

      // Total CAPEX Strategi 1 (Lean RTD)
      const total_capex_A = cap_locs_A + cap_term;
      const capex_usd_mmbtu_A = total_capex_A / (dem_tot_BBTUD * 1000 * 365 * Pyears);

      // OPEX (Python: no risk, no inflation on port/rent)
      const vRentPerDay = Number(vessel.rentPerDayUSD || vessel.charterRate) || 14000;

      // ─── Evaluasi Bahan Bakar, BOG & Termodinamika Maritim Terkoreksi (IMO MEPC 391 / Standalone Revisi) ───
      const hargaBBM = (params.harga_bbm != null && Number(params.harga_bbm) > 0) ? Number(params.harga_bbm) : 543;
      const hargaLNG = (params.harga_lng != null && Number(params.harga_lng) > 0) ? Number(params.harga_lng) : 350;
      const discountRate = params.discount_rate != null ? Number(params.discount_rate) : 0.10;
      const projectLifeYears = Number(Pyears) || 20;

      // Port cost: dynamic when vessel has GT (Python hitung_biaya_pelabuhan),
      // otherwise fall back to static DB fields.
      let portLTP, portDelay;
      let portDetailMeta = null;
      const numPortCalls = isP2P ? (2 * route.length) : (1 + route.length);
      const effectivePortLoadingHours = totalLoadingTime / numPortCalls;
      if (vessel.gt) {
        const pc = hitungBiayaPelabuhan(vessel.gt, effectivePortLoadingHours, params.analysis_year, params.inflation_rate);
        portLTP  = pc.ltp;
        portDelay = pc.delay;
        portDetailMeta = pc;
      } else if (vessel.portCostLTP != null) {
        portLTP  = vessel.portCostLTP * inflationFactor;
        portDelay = (vessel.portCostDelay || 0) * inflationFactor;
        portDetailMeta = { gt: vessel.gt || null, kurs: 14500, loadingHours: effectivePortLoadingHours, faktorInflasi: inflationFactor, jasaLabuh: portLTP, jasaTambat: 0, jasaPandu: 0, jasaTunda: portDelay, ltp: portLTP, delay: portDelay };
      } else {
        const estGT = Math.max(1000, Math.round(vessel.capacityM3 * 0.7));
        const pc = hitungBiayaPelabuhan(estGT, effectivePortLoadingHours, params.analysis_year, params.inflation_rate);
        portLTP  = pc.ltp;
        portDelay = pc.delay;
        portDetailMeta = pc;
      }
      const portCostPerTrip = (numPortCalls * (portLTP + portDelay)) + terminalOpexSurchargePerTrip;

      const rent_cost = vRentPerDay * horizonDays * inflationFactor;
      // Segmented OPEX: Darat 3% & Laut 5% (Tanpa Double-Count Terminal OPEX)
      const op_darat_A = total_darat_capex_A * 0.03 * (horizonDays / 365);
      const op_marine_locs_A = total_marine_capex_locs * 0.05 * (horizonDays / 365);
      const op_term = cap_term * 0.05 * (horizonDays / 365);
      const op_locs_A = op_darat_A + op_marine_locs_A;

      // Evaluasi Finansial & Termodinamika Strategi A (Lean RTD):
      const days_stock_A = RTD + buffer_day;
      const voyages_A = horizonDays / days_stock_A;
      const util_A = (RTD * voyages_A / horizonDays) * 100;

      // Muatan berangkat dikompensasi dengan NBOG + Forced LNG fase Laden+Berth agar delivered bersih utuh
      const cycleCargoLoadedM3_A = vesselLosses.cycleCargoLoadedM3_A;

      const fuelRes_A = evaluateMarineFuelAndVoyageEconomics({
        vessel,
        terminalLngProps,
        phasesDuration: { hoursLaden: hours_laden, hoursBallast: hours_ballast, hoursBerth: totalLoadingTime },
        cargoLoadedM3: cycleCargoLoadedM3_A,
        pricing: { hargaBbm: hargaBBM, hargaLng: hargaLNG },
        config: { ...params, discountRate, projectLifeYears },
        horizonDays,
        demandTargetBbtud: dem_tot_BBTUD,
        terminalCapexUsd: cap_term,
        shoreStorageCapexUsd: cap_locs_A,
        portCostPerTripUsd: portCostPerTrip,
        shoreAnnualOpexUsd: op_locs_A + op_term,
        numVessels: 1,
        voyagesCount: voyages_A,
      });

      const fuel_cost_A = voyages_A * fuelRes_A.fuelPerTrip.fuelCashUsd;
      const port_cost_A = voyages_A * portCostPerTrip;
      const total_opex_A = fuel_cost_A + port_cost_A + rent_cost + op_locs_A + op_term;
      const opex_usd_mmbtu_A = total_opex_A / (dem_tot_BBTUD * 1000 * horizonDays);
      const total_cost_A = capex_usd_mmbtu_A + opex_usd_mmbtu_A;

      // Evaluasi Finansial & BBM V2 Strategi 2 (Optimal Existing-Tank) + Pemilihan Pemenang Strategi 1 vs 2
      const {
        useful_cargo_C, days_stock_C, days_delivered_C, voyages_C, util_C,
        fuel_cost_C, port_cost_C, total_opex_C, opex_usd_mmbtu_C, capex_usd_mmbtu_C, total_cost_C,
        fuelRes_C, rtd_C, winningKey, winnerName, recommendationReason,
      } = evaluateStrategyCAndWinner({
        isP2P, route, legs, demandBBTUD, demand_m3_day, working_volume_lngc, useful_cargo_B: maxVesselCargoM3,
        selected_storage_total_A, storage_per_loc_A, destPumpRateMap,
        effectiveLoadingRate, effectiveUnloadingRate,
        RTD, days_stock_A, voyages_A, util_A, buffer_day,
        totalLoadingTime, hours_laden, hours_ballast,
        params, vessel, terminalLngProps, hargaBBM, hargaLNG, discountRate, projectLifeYears, horizonDays,
        dem_tot_BBTUD, cap_term, cap_locs_A, portCostPerTrip, op_locs_A, op_term, rent_cost,
        capex_usd_mmbtu_A, opex_usd_mmbtu_A, total_cost_A, fuel_cost_A, port_cost_A, total_opex_A,
        fuelRes_A, vesselLosses, vesselPumpRate, riskUnloadFactor: 0,
      });

      const activeFuelRes = winningKey === 'C' ? fuelRes_C : fuelRes_A;
      const activeVoyagesYear = winningKey === 'C' ? voyages_C : voyages_A;
      const fuelCostPerTripUSD = activeFuelRes.fuelPerTrip.fuelCashUsd;
      let total_fuel_cost = winningKey === 'C' ? fuel_cost_C : fuel_cost_A;
      const fuel_pilot_mdo_ton = activeFuelRes.fuelPerTrip.pilotMdoTon;
      const cost_pilot_mdo = activeVoyagesYear * (fuel_pilot_mdo_ton * hargaBBM);
      const bogFuelCreditTon = activeFuelRes.fuelPerTrip.bogToEngineTon;
      const fuel_lng_ton = activeFuelRes.fuelPerTrip.bogToEngineTon + activeFuelRes.fuelPerTrip.forcedLngTon;
      const cost_lng = activeVoyagesYear * (fuel_lng_ton * hargaLNG);
      const fuel_mdo_pure_ton = activeFuelRes.fuelPerTrip.oilBackupTon;
      const cost_mdo_pure = activeVoyagesYear * (fuel_mdo_pure_ton * hargaBBM);
      const isPureBBM = activeFuelRes.engineMode === 'OIL';
      const bogGeneratedTon = activeFuelRes.fuelPerTrip?.naturalBogGenTon || activeFuelRes.bogGeneration?.totalBogGeneratedTon || 0;
      const netFuelVoyageTon = activeFuelRes.fuelPerTrip?.oilBackupTon || 0;
      const scfFactor = activeFuelRes.engineMode === 'OIL' ? SCF_MGO : SCF_LNG;
      const sailingDaysLaden = hours_laden / 24;
      const sailingDaysBallast = hours_ballast / 24;
      const fuelMethodDesc = activeFuelRes.description;

      const minCost = winningKey === 'C' ? total_cost_C : total_cost_A;

      const strategyComparison = {
        strategyA: {
          name: 'Strategi 1 (Lean RTD - Capex Saver)',
          cargoPerTripM3: working_volume_lngc,
          cargo_per_trip_m3: working_volume_lngc,
          storageTotalM3: selected_storage_total_A,
          storage_total_m3: selected_storage_total_A,
          storagePerLoc: storage_per_loc_A,
          storage_per_loc: storage_per_loc_A,
          daysStock: days_stock_A,
          days_delivered: days_stock_A,
          voyages: voyages_A,
          utilizationPct: util_A,
          rtdOperationalDays: RTD,
          isFeasible: true,
          status: 'LOLOS',
          fuelCostUSD: fuel_cost_A,
          fuel_cost_trip: fuelCostPerTripUSD,
          total_fuel_cost: fuel_cost_A,
          portCostUSD: port_cost_A,
          capexUSD: total_capex_A,
          capex_usd: total_capex_A,
          opexUSD: total_opex_A,
          opex_usd: total_opex_A,
          capexUsdMmbtu: capex_usd_mmbtu_A,
          capex_usd_mmbtu: capex_usd_mmbtu_A,
          opexUsdMmbtu: opex_usd_mmbtu_A,
          opex_usd_mmbtu: opex_usd_mmbtu_A,
          unitCostUsdMmbtu: total_cost_A,
          total_cost_usd_mmbtu: total_cost_A
        },
        strategyC: {
          name: 'Strategi 2 (Optimal Existing-Tank - Trip & Fuel Saver)',
          cargoPerTripM3: useful_cargo_C,
          cargo_per_trip_m3: useful_cargo_C,
          storageTotalM3: selected_storage_total_A,
          storage_total_m3: selected_storage_total_A,
          storagePerLoc: storage_per_loc_A,
          storage_per_loc: storage_per_loc_A,
          daysStock: days_stock_C,
          days_delivered: isP2P ? days_stock_C : (days_delivered_C || days_stock_C),
          voyages: voyages_C,
          utilizationPct: util_C,
          rtdOperationalDays: rtd_C,
          isFeasible: true,
          status: 'LOLOS',
          fuelCostUSD: fuel_cost_C,
          fuel_cost_trip: fuelRes_C.fuelPerTrip?.fuelCashUsd || fuelCostPerTripUSD,
          total_fuel_cost: fuel_cost_C,
          portCostUSD: port_cost_C,
          capexUSD: total_capex_A,
          capex_usd: total_capex_A,
          opexUSD: total_opex_C,
          opex_usd: total_opex_C,
          capexUsdMmbtu: capex_usd_mmbtu_A,
          capex_usd_mmbtu: capex_usd_mmbtu_A,
          opexUsdMmbtu: opex_usd_mmbtu_C,
          opex_usd_mmbtu: opex_usd_mmbtu_C,
          unitCostUsdMmbtu: total_cost_C,
          total_cost_usd_mmbtu: total_cost_C
        },
        selected: winningKey,
        winnerKey: winningKey,
        winningStrategy: winningKey,
        selectedName: winnerName,
        winnerName,
        costDiffMmbtu: Math.abs(total_cost_A - minCost),
        savingsAnnualUSD: Math.abs(total_opex_A - (winningKey === 'C' ? total_opex_C : total_opex_A)),
        reason: recommendationReason,
        recommendationReason
      };
      strategyComparison.strategy1 = strategyComparison.strategyA;
      strategyComparison.strategy2 = strategyComparison.strategyC;

      // Set Variabel Aktif Mengikuti Strategi Pemenang
      const selected_storage_total = selected_storage_total_A;
      const storage_per_location = storage_per_loc_A;
      days_stock = winningKey === 'C' ? days_stock_C : days_stock_A;
      voyages_year = winningKey === 'C' ? voyages_C : voyages_A;
      Utilitasi_Factor_LNGC = winningKey === 'C' ? util_C : util_A;
      total_fuel_cost = winningKey === 'C' ? fuel_cost_C : fuel_cost_A;
      const port_cost = winningKey === 'C' ? port_cost_C : port_cost_A;
      const cap_locs = cap_locs_A;
      const op_locs = op_locs_A;
      const total_capex = total_capex_A;
      const total_opex = winningKey === 'C' ? total_opex_C : total_opex_A;
      const capex_usd_mmbtu = capex_usd_mmbtu_A;
      const opex_usd_mmbtu = winningKey === 'C' ? opex_usd_mmbtu_C : opex_usd_mmbtu_A;
      const total_cost = winningKey === 'C' ? total_cost_C : total_cost_A;
      const lng_fuel_cost = total_fuel_cost;

      const auditResult = recordAndPrintAuditTrail({
        scenarioId: globalScenarioId + 1,
        vessel,
        route,
        fullRoute,
        isP2P,
        terminal,
        selectedLocations,
        demandBBTUD,
        params,
        totalDistance,
        sailingTime,
        legs,
        effectiveLoadingRate,
        effectiveUnloadingRate,
        totalLoadingTime,
        totalTimeHour,
        RTD,
        demand_m3_day,
        working_volume_lngc,
        unpumpable_vol,
        bog_vol,
        max_fill,
        nominal_capacity,
        kapasitas_kapal,
        isFeasible: true,
        buffer_day,
        days_stock,
        voyages_year,
        Utilitasi_Factor_LNGC,
        Batas_Maksimum_Utilisasi_LNGC,
        selected_storage_total,
        cap_locs,
        cap_term,
        total_capex,
        capex_usd_mmbtu,
        total_jetty_capex,
        total_trestle_capex,
        appliesModCharge,
        termMaster,
        termEval,
        terminalPumpRate,
        terminalOpexSurchargePerTrip,
        total_fuel_cost,
        isPureBBM,
        fuel_voyage,
        fuel_ballast,
        fuel_berth,
        bogGeneratedTon,
        bogFuelCreditTon,
        netFuelVoyageTon,
        fuel_lng_ton,
        cost_lng,
        fuel_pilot_mdo_ton,
        cost_pilot_mdo,
        fuel_mdo_pure_ton,
        cost_mdo_pure,
        hargaBBM,
        hargaLNG,
        scfFactor,
        sailingDaysLaden,
        sailingDaysBallast,
        port_cost,
        rent_cost,
        op_locs,
        op_term,
        total_opex,
        opex_usd_mmbtu,
        total_cost,
        kursTarget,
        analysisYear,
        isWeatherActive,
        horizonDays,
        strategyComparison,
        activeFuelRes,
        vesselLosses,
      });

      addLog('Kalkulasi Biaya', 'INFO', `Kapal ${vessel.name}: Total CAPEX = $${Math.round(total_capex).toLocaleString()} (Rp ${((total_capex * kursTarget) / 1e9).toFixed(2)} M), Total OPEX = $${Math.round(total_opex).toLocaleString()}/${horizonDays >= 365 ? 'thn' : `${horizonDays}h`}, Unit Cost = $${total_cost.toFixed(4)}/MMBTU`);

      if (auditResult && Array.isArray(auditResult.consoleLines)) {
        auditResult.consoleLines.forEach(line => {
          if (line !== '---') {
            addLog('Audit Matematis', 'INFO', line);
          }
        });
      }

      vesselEvaluations.push({
        no: vesselEvaluations.length + 1,
        vesselName: vessel.name,
        terminalName: termMaster.name,
        terminalEnvelope: `${termMaster.minLNGC_m3 ? termMaster.minLNGC_m3.toLocaleString() : '0'} - ${termMaster.maxLNGC_m3 ? termMaster.maxLNGC_m3.toLocaleString() : '∞'} m³`,
        terminalStatus: termEval.status,
        terminalSurchargeCapexUSD: cap_term,
        terminalSurchargeOpexUSD: terminalOpexSurchargePerTrip * voyages_year,
        terminalPolicyDesc: termEval.description,
        terminalLoadingRateM3H: terminalPumpRate,
        effectiveLoadingRateM3H: effectiveLoadingRate,
        fuelType: vessel.fuelType || (isPureBBM ? 'MDO (BBM)' : 'LNG (Dual Fuel)'),
        engineTypeIMO: vessel.engineTypeIMO || (isPureBBM ? 'Non-LNG' : 'Otto-MS'),
        propulsion: vessel.propulsion || 'Mekanis',
        isPureBBM,
        fuelMethodDesc,
        capacityM3: kapasitas_kapal,
        draftM: vessel.draft,
        speedKnot: sailingTime > 0 ? parseFloat((totalDistance / sailingTime).toFixed(1)) : vessel.speedKnot,
        route: fullRoute.join(' - '),
        rtdDays: parseFloat(RTD.toFixed(2)),

        // Rincian Komponen Kargo Nominal
        workingVolumeM3: parseFloat(working_volume_lngc.toFixed(2)),
        unpumpableHeelM3: parseFloat(unpumpable_vol.toFixed(2)),
        bogVolumeM3: parseFloat(bog_vol.toFixed(2)),
        maxLiquidFillM3: parseFloat(max_fill.toFixed(2)),
        fillingLimitPct: parseFloat((fill_pct * 100).toFixed(1)),
        nominalCapacityM3: parseFloat(nominal_capacity.toFixed(2)),
        marginM3: parseFloat((kapasitas_kapal - nominal_capacity).toFixed(2)),

        // Rincian Konsumsi Bahan Bakar
        fuelVoyageTon: parseFloat(fuel_voyage.toFixed(2)),
        fuelBallastTon: parseFloat(fuel_ballast.toFixed(2)),
        fuelBerthTon: parseFloat(fuel_berth.toFixed(2)),
        bogCreditTon: parseFloat(bogFuelCreditTon.toFixed(2)),
        fuelLngTon: parseFloat(fuel_lng_ton.toFixed(2)),
        fuelPilotMdoTon: parseFloat(fuel_pilot_mdo_ton.toFixed(2)),
        fuelPureBbmTon: parseFloat(fuel_mdo_pure_ton.toFixed(2)),
        fuelCostPerTripUSD: parseFloat(fuelCostPerTripUSD.toFixed(2)),
        fuelCostAnnualUSD: Math.round(total_fuel_cost),

        utilizationPct: parseFloat(Utilitasi_Factor_LNGC.toFixed(2)),
        maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
        status: 'LOLOS (PASS)',
        statusCategory: 'PASS',
        totalCapexUSD: Math.round(total_capex),
        totalOpexUSD: Math.round(total_opex),
        unitCostUSD: parseFloat(total_cost.toFixed(4)),
        logisticsCostUSD: activeFuelRes?.financialSummary?.logisticsCostUsdMmbtu,
        deliveredCostUSD: activeFuelRes?.financialSummary?.deliveredCostUsdMmbtu,
        fleetRequired: activeFuelRes?.fleetRequired || 1,
        crf: activeFuelRes?.financialSummary?.crf,
        bogToEngineTon: activeFuelRes?.fuelPerTrip?.bogToEngineTon,
        forcedLngTon: activeFuelRes?.fuelPerTrip?.forcedLngTon,
        fuelNeedTotalTon: activeFuelRes?.fuelPerTrip?.fuelNeedTotalTon,
        naturalBogGenTon: activeFuelRes?.fuelPerTrip?.naturalBogGenTon,
        surplusBogTon: activeFuelRes?.fuelPerTrip?.surplusBogTon,
        backupMdoTon: activeFuelRes?.fuelPerTrip?.oilBackupTon,
        allowForcedLng: activeFuelRes?.allowForcedLng,
        cargoLossTon: activeFuelRes?.fuelPerTrip?.cargoLossTon,
        deliveredLngTon: activeFuelRes?.cargoPerTrip?.deliveredLngTon,
        rank: null,
        selectedStorageTotalM3: selected_storage_total,
        strategyComparison,
        selectedStrategy: winningKey,
        selectedStrategyName: winnerName,
        strategyReason: recommendationReason,
        notes: `Skenario valid & layak (${winnerName}). ${recommendationReason}`
      });

      globalScenarioId += 1;
      results.push({
        'No. Skenario': globalScenarioId,
        scenarioId: globalScenarioId,                 // <--- DATABASE KEY
        'Nama Kapal': vessel.name,
        'Rute': fullRoute.join(' - '),
        route: fullRoute.join(' - '),                 // <--- DATABASE KEY
        reuseCount: Math.floor(voyages_year),         // <--- DATABASE KEY (diambil dari utilitasi kapal)
        auditTrail: auditResult.steps,               // <--- RINCIAN PERHITUNGAN AUDIT LENGKAP
        strategyComparison,
        selectedStrategy: winningKey,
        selectedStrategyName: winnerName,
        strategyReason: recommendationReason,
        
        'Total Jarak (NM)': totalDistance,
        'RTD': RTD,
        'RTD Operasional (hari)': winningKey === 'C' ? rtd_C : RTD,
        rtdOperationalDays: winningKey === 'C' ? rtd_C : RTD,
        'Demand LNG/day (m3)': demand_m3_day,
        'Nominal Capacity (m3)': nominal_capacity,
        'Kapasitas Kapal (m3)': kapasitas_kapal,
        'Speed (knot)': sailingTime > 0 ? totalDistance / sailingTime : vessel.speedKnot,
        'buffer day': buffer_day,
        'days_stock': days_stock,
        'voyages_year': voyages_year,
        'Utilitasi_Factor_LNGC': Utilitasi_Factor_LNGC,
        'Batas_Maksimum_Utilisasi_LNGC': Batas_Maksimum_Utilisasi_LNGC,
        'selected_storage Total': selected_storage_total,
        'fuel_voyage': fuel_voyage,
        'fuel_ballast': fuel_ballast,
        'fuel_berth': fuel_berth,
        'fuel_type': vessel.fuelType || (isPureBBM ? 'MDO' : 'LNG'),
        'engine_type_imo': vessel.engineTypeIMO || (vessel.propulsion === 'DFDE' ? 'Otto-MS' : 'Non-LNG'),
        'propulsion': vessel.propulsion || 'Mekanis',
        'is_pure_bbm': isPureBBM,
        'pilot_mdo_ton': fuel_pilot_mdo_ton,
        'cost_pilot_mdo': cost_pilot_mdo,
        'cost_lng': cost_lng,
        'cost_mdo_pure': cost_mdo_pure,
        'total_fuel_cost': total_fuel_cost,
        'lng_fuel_cost': total_fuel_cost,
        'port_cost': port_cost,
        'rent_cost': rent_cost,
        fuelAnalysis: activeFuelRes,
        'Engine Version': 'V2',
        'Allow Forced LNG': activeFuelRes.allowForcedLng,
        'Fuel Need Mesin (ton/trip)': activeFuelRes.fuelPerTrip.fuelNeedTotalTon,
        'BOG Generated (ton/trip)': activeFuelRes.fuelPerTrip.naturalBogGenTon,
        'Defisit LNG (ton/trip)': activeFuelRes.fuelPerTrip.defLngTon,
        'Surplus BOG (ton/trip)': activeFuelRes.fuelPerTrip.surplusBogTon,
        'Backup MDO (ton/trip)': activeFuelRes.fuelPerTrip.oilBackupTon,
        'MDO Cash (ton/trip)': activeFuelRes.fuelPerTrip.mdoCashTon,
        'Logistics Cost (USD/MMBTU)': activeFuelRes.financialSummary.logisticsCostUsdMmbtu,
        'Delivered Cost (USD/MMBTU)': activeFuelRes.financialSummary.deliveredCostUsdMmbtu,
        'Delivered LNG (ton/trip)': activeFuelRes.cargoPerTrip.deliveredLngTon,
        'Delivered MMBTU (trip)': activeFuelRes.cargoPerTrip.deliveredMmbruHhv,
        'Cargo Loss (ton/trip)': activeFuelRes.fuelPerTrip.cargoLossTon,
        'BOG to Engine (ton/trip)': activeFuelRes.fuelPerTrip.bogToEngineTon,
        'Forced LNG (ton/trip)': activeFuelRes.fuelPerTrip.forcedLngTon,
        'Pilot MDO (ton/trip)': activeFuelRes.fuelPerTrip.pilotMdoTon,
        'Fuel Cash (USD/trip)': activeFuelRes.fuelPerTrip.fuelCashUsd,
        'Fleet Required (Integer)': activeFuelRes.fleetRequired,
        'CRF': activeFuelRes.financialSummary.crf,
        'horizonDays': horizonDays,
        'charter_days': horizonDays,
        'Horizon (Hari)': horizonDays,
        'timeHorizon': input?.timeHorizon || params?.timeHorizon || undefined,
        terminalPolicy: {
          terminalId: termMaster.terminalId,
          terminalName: termMaster.name,
          status: termEval.status,
          description: termEval.description,
          minEnvelopeM3: termEval.minEnvelopeM3,
          maxEnvelopeM3: termEval.maxEnvelopeM3,
          loaMaxM: termEval.loaMaxM,
          draftMaxM: termEval.draftMaxM,
          berthDepthM: termEval.berthDepthM,
          capexTerminalUSD: cap_term,
          opexSurchargePerTripUSD: terminalOpexSurchargePerTrip,
          opexSurchargeAnnualUSD: terminalOpexSurchargePerTrip * voyages_year,
          terminalLoadingRateM3H: terminalPumpRate,
          effectiveLoadingRateM3H: effectiveLoadingRate,
        },
        'Total CAPEX (USD)': total_capex,
        'System CAPEX (USD)': total_capex,
        'System OPEX (USD/year)': total_opex,
        'System Cost (USD/MMBTU)': total_cost,
        'Terminal CAPEX (USD)': cap_term,
        'Terminal OPEX (USD/year)': op_term,
        'Terminal Jetty CAPEX (USD)': capex_jetty_terminal,
        'Terminal Trestle CAPEX (USD)': capex_trestle_terminal,
        capex_jetty_terminal: capex_jetty_terminal,
        capex_trestle_terminal: capex_trestle_terminal,
        isCustomTerminal: isCustomTerm,
        'Location CAPEX (USD)': cap_locs,
        'Location OPEX (USD/year)': op_locs,
        terminal_capex: cap_term,
        terminal_opex: op_term,
        location_capex: cap_locs,
        location_opex: op_locs,
        storage_per_location: storage_per_location,
        selected_storage: selected_storage_total,

        'Total CAPEX (IDR)': total_capex * kursTarget,
        'Total CAPEX USD/MMBTU': capex_usd_mmbtu,
        'Total OPEX (USD/year)': total_opex,
        'Total OPEX (IDR/year)': total_opex * kursTarget,
        'Total OPEX (USD/MMBTU)': opex_usd_mmbtu,
        'Total Cost (USD/MMBTU)': total_cost,
        'Jetty CAPEX (USD)': total_jetty_capex,
        'Jetty CAPEX (IDR)': total_jetty_capex * kursTarget,
        'Jetty OPEX (USD/year)': total_jetty_capex * 0.05,
        'Trestle CAPEX (USD)': total_trestle_capex,
        'Trestle CAPEX (IDR)': total_trestle_capex * kursTarget,
        'Trestle OPEX (USD/year)': total_trestle_capex * 0.05,
        'Kurs (IDR/USD)': kursTarget,
        'Spokes': route.join(', '),
        'Draft (m)': parseFloat(vessel.draft), // KUNCI PENTING: Kirim data Draft ke UI!
        'Transfer Rate (m3/h)': vesselPumpRate,
        transferRateM3H: vesselPumpRate,
        vesselSpecs: vessel,
        waypoints: combinedWaypoints, // <-- KUNCI PENTING 2: Kirim Koordinat Jalur Laut agar peta bisa diklik!
        routeLegs: legs,             // <-- KUNCI PENTING: Data rute per-leg untuk interaksi hover arah rute di peta!
        berthData: berthData,        // <-- KUNCI PENTING 3: Kirim Koordinat Sandar Kapal Aktual!
        weatherEnabled: isWeatherActive,
        portStaySummary,
        portCallsBreakdown,
        portCostBreakdown: {
          gt: portDetailMeta?.gt ?? vessel.gt ?? null,
          kursPelabuhan: portDetailMeta?.kurs ?? 14500,
          faktorInflasiPelabuhan: parseFloat((portDetailMeta?.faktorInflasi ?? inflationFactor).toFixed(4)),
          loadingHoursPerCall: parseFloat((portDetailMeta?.loadingHours ?? effectivePortLoadingHours).toFixed(2)),
          numPortCalls,
          jasaLabuhPerCall: parseFloat((portDetailMeta?.jasaLabuh || 0).toFixed(2)),
          jasaTambatPerCall: parseFloat((portDetailMeta?.jasaTambat || 0).toFixed(2)),
          jasaPanduPerCall: parseFloat((portDetailMeta?.jasaPandu || 0).toFixed(2)),
          ltpPerCall: parseFloat((portLTP || 0).toFixed(2)),
          jasaTundaPerCall: parseFloat((portDetailMeta?.jasaTunda ?? portDelay ?? 0).toFixed(2)),
          tarifPerCall: parseFloat(((portLTP || 0) + (portDelay || 0)).toFixed(2)),
          terminalSurchargePerTrip: parseFloat((terminalOpexSurchargePerTrip || 0).toFixed(2)),
          portCostPerTrip: parseFloat((portCostPerTrip || 0).toFixed(2)),
          portCostPeriod: parseFloat((port_cost || 0).toFixed(2)),
          riskImpactPct: 0,
        },
        facilityCostBreakdown: {
          capexDarat: Math.round(total_darat_capex_A),
          capexLautSpoke: Math.round(total_marine_capex_locs),
          capexTerminal: Math.round(cap_term),
          opexDarat3Pct: Math.round(op_darat_A),
          opexLaut5Pct: Math.round(op_marine_locs_A),
          opexTerminal5Pct: Math.round(op_term),
          inflationBase2022Factor: parseFloat(inflationFactor.toFixed(4)),
          opexAnnualized365: Math.round(total_opex * (365 / Math.max(1, horizonDays))),
        },
        totalPortStayHours: totalLoadingTime,
        sailingHours: sailingTime,
        totalRotationHours: totalTimeHour,
      });
      vesselFeasible = true; // Tandai bahwa kapal ini sukses melewati syarat kapasitas & utilitas
    }
    
    // Jika kapal ini sukses, catat posisi pertama & naikkan penghitung kapal layak!
    if (vesselFeasible) {
      feasibleVesselCount += 1;
      if (firstFeasibleIndex === -1) firstFeasibleIndex = i;
    }
  }

  // Tambahkan seluruh sisa kapal di armada yang tidak dievaluasi karena look-ahead cutoff
  for (const vCheck of vesselAdj) {
    if (!vesselEvaluations.some(e => e.vesselName === vCheck.name)) {
      vesselEvaluations.push({
        no: vesselEvaluations.length + 1,
        vesselName: vCheck.name,
        fuelType: vCheck.fuelType || (vCheck.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
        propulsion: vCheck.propulsion || 'Mekanis',
        capacityM3: vCheck.capacityM3,
        draftM: vCheck.draft || null,
        speedKnot: vCheck.speedKnot,
        route: selectedLocations.join(' - '),
        rtdDays: null,
        nominalCapacityM3: null,
        marginM3: null,
        utilizationPct: null,
        maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
        status: `CUTOFF LOOK-AHEAD (≥${effectiveLookAheadTarget} Layak)`,
        statusCategory: 'CUTOFF',
        totalCapexUSD: null,
        totalOpexUSD: null,
        unitCostUSD: null,
        rank: '-',
        notes: `Tidak diuji karena target minimal ${effectiveLookAheadTarget} kapal layak sudah terpenuhi (atau batas pengaman +${effectiveLookAheadGap} kapal).`
      });
    }
  }

  results.sort((a, b) => {
    const costDiff = a['Total Cost (USD/MMBTU)'] - b['Total Cost (USD/MMBTU)'];
    if (Math.abs(costDiff) > 1e-4) return costDiff;
    // Tie-breaker 1: Prioritas ketahanan stok (layani lokasi demand lebih kritis/besar lebih dahulu)
    const aFirstLoc = a.Spokes ? a.Spokes.split(',')[0].trim() : '';
    const bFirstLoc = b.Spokes ? b.Spokes.split(',')[0].trim() : '';
    const demA = demandBBTUD[aFirstLoc] || 0;
    const demB = demandBBTUD[bFirstLoc] || 0;
    if (demB !== demA) return demB - demA;
    // Tie-breaker 2: RTD lebih singkat
    return (a['RTD'] || 0) - (b['RTD'] || 0);
  });

  // Update peringkat skenario pemenang
  results.forEach((sc, idx) => {
    const matched = vesselEvaluations.find(e => e.vesselName === sc['Nama Kapal'] && e.statusCategory === 'PASS');
    if (matched && !matched.rank) {
      matched.rank = idx === 0 ? 'Juara 1 (Terpilih)' : `Peringkat #${idx + 1}`;
    }
  });

  addLog('Perangkingan Skenario', 'INFO', `Mengurutkan ${results.length} skenario layak berdasarkan Total Unit Cost ($/MMBTU) terendah.`);
  if (results.length > 0) {
    addLog('End Engine', 'SUCCESS', `Optimasi Selesai! Skenario Rekomendasi Terpilih: Kapal ${results[0]['Nama Kapal']} (${results[0]['Kapasitas Kapal (m3)']} m³) dengan Unit Cost $${Number(results[0]['Total Cost (USD/MMBTU)']).toFixed(4)}/MMBTU.`);
  } else {
    addLog('End Engine', 'WARN', 'Optimasi Selesai: Tidak ditemukan armada kapal yang lolos seluruh kriteria kelayakan.');
  }

  const finalResults = limitRows(results, resultLimit);
  finalResults.vesselEvaluations = vesselEvaluations;
  finalResults.engineTerminalLogs = engineTerminalLogs;
  return finalResults;
}

// --- RISK-AWARE SINGLE VESSEL ENGINE (SAME REFACTOR) ---
async function runSupplyChainModelRisk(input) {
  const {
    vessels, routes, oru, terminal, selectedLocations, demandBBTUD,
    params, inflationFactor = 1.0, riskDB, geoMap, berthData = {},
    spatialDistances,
    weatherCacheByZone,  // optional: Holtrop & Mennen speed
    spatialWaypointsMap, // optional Map: spatial distance override
    numVessels = 1, // Python: cap_term divided by num_v
    isFeeder = false,
    resultLimit = 20,
    maxJettyM,
    method = 'milk-run',
    lookAheadTarget,
    lookAheadMaxGap,
  } = input;
  const effectiveLookAheadTarget = Number.isFinite(Number(lookAheadTarget)) && Number(lookAheadTarget) > 0
    ? Number(lookAheadTarget)
    : LOOKAHEAD_TARGET_FEASIBLE;
  const effectiveLookAheadGap = Number.isFinite(Number(lookAheadMaxGap)) && Number(lookAheadMaxGap) > 0
    ? Number(lookAheadMaxGap)
    : LOOKAHEAD_MAX_INDEX_GAP;
  const isP2P = method === 'point-to-point';
  const exhaustiveScan = params?.exhaustiveVesselScan === true; // lihat runSupplyChainModel
  const isWeatherActive = params?.weatherEnabled !== undefined ? Boolean(params.weatherEnabled) : false;
  const isSiteWeatherActive = params?.siteWeatherEnabled !== undefined ? Boolean(params.siteWeatherEnabled) : true;

  const tankSize  = TANK_SIZE_M3;
  const analysisYear = params?.analysis_year || (params?.timeHorizon?.startDate ? new Date(params.timeHorizon.startDate).getFullYear() : 2025);
  const futureInflationPct = params?.future_inflation_pct ?? ((params?.inflation_rate || 0.025) * 100);
  const futureKurs = params?.future_kurs ?? 16500;
  const kursTarget = getKursUsdIdr(analysisYear, futureKurs);
  const distanceMap = buildDistanceMap(routes);
  const sdMap = spatialDistances instanceof Map ? spatialDistances : null;
  const swMap = spatialWaypointsMap instanceof Map ? spatialWaypointsMap : null;
  const CAPEX_TERM_BASE = 3678949.0; // Baseline ORF/Terminal (Badak NGL Bontang)
  const oruMap = new Map((oru || []).map(o => [(o?.plantName || '').trim(), (o?.fixCapexUSD || 0) * inflationFactor]));
  // Python: NO inflation on rent/port. Only tank CAPEX uses inflationFactor.
  const vesselAdj = vessels.slice().sort((a, b) => a.capacityM3 - b.capacityM3);

  const savedSwKeys = new Set();
  const results = [];
  const vesselEvaluations = [];
  const engineTerminalLogs = [];

  function addLog(category, level, message) {
    const timeStr = new Date().toLocaleTimeString('id-ID', { hour12: false });
    engineTerminalLogs.push({
      stepNo: engineTerminalLogs.length + 1,
      time: timeStr,
      category,
      level,
      message,
    });
  }

  const SCF_LNG = Number(params?.scf_lng) > 0 ? Number(params.scf_lng) : 165;
  const SCF_MGO = Number(params?.scf_mgo) > 0 ? Number(params.scf_mgo) : 190;
  const Pyears = params.Penyaluran || 20;
  const totalDemandBBTUD = Object.values(demandBBTUD).reduce((a, b) => a + b, 0);
  let globalScenarioId = 0;

  const horizonDays = resolveHorizonDays(input);
  const maintDays = params?.maintenance_days !== undefined ? Number(params.maintenance_days) : 10;
  const maintenanceRatio = horizonDays > 0 ? (maintDays / horizonDays) : (maintDays / 365);
  const Batas_Maksimum_Utilisasi_LNGC = (1 - maintenanceRatio) * 100;

  const initDemandMMSCFD_risk = totalDemandBBTUD / ((params?.heating_value || 1050) / 1000);
  const initDemandM3Day_risk = (totalDemandBBTUD * 1000) / 24.04;
  addLog('Inisialisasi Engine (Risk)', 'INFO', `Memulai optimasi supply chain LNG (Mode Risiko). Terminal: ${terminal}, Lokasi Penerima: ${selectedLocations.join(', ')}. Metode: ${method.toUpperCase()}.`);
  addLog('Konversi Demand Gas (Risk)', 'INFO', `Total Demand Gas = ${initDemandMMSCFD_risk.toFixed(2)} MMSCFD (${totalDemandBBTUD.toFixed(3)} BBTUD) = ${initDemandM3Day_risk.toFixed(2)} m³ LNG/hari. Horizon: ${horizonDays} hari.`);
  addLog('Armada Kandidat (Risk)', 'INFO', `Memuat ${vesselAdj.length} kapal kandidat dari database.`);

  // Risk impacts
  const im_s = getRiskImpact(riskDB, 'P2_Durasi', 'II.3');
  const impact_lt_II2 = getRiskImpact(riskDB, 'P2_Durasi', 'II.2');
  const impact_lt_II4 = getRiskImpact(riskDB, 'P2_Durasi', 'II.4');
  const impact_lt_II5 = getRiskImpact(riskDB, 'P2_Durasi', 'II.5');

  // Pre-compute per-leg voyage hours using spatial waypoints when available
  const allLocations_risk = [terminal, ...selectedLocations];
  const legHoursCache_risk = await buildLegHoursCache(vesselAdj, allLocations_risk, swMap, weatherCacheByZone);

  let firstFeasibleIndex = -1;
  let feasibleVesselCount = 0;
  const jettyMemCacheRisk = input.jettyMemCache || new Map();
  const deadJettyDraftsRisk = input.deadJettyDrafts || new Map();

  for (let i = 0; i < vesselAdj.length; i++) {
    const vessel = vesselAdj[i];
    console.log(`\n[Engine Risk] Memproses Kapal ke-${i+1}: ${vessel.name}, Draft: ${vessel.draft} m, Kapasitas: ${vessel.capacityM3} m3`);
    addLog('Evaluasi Armada (Risk)', 'INFO', `Memproses Kapal ke-${i+1}: ${vessel.name} (Kapasitas: ${vessel.capacityM3?.toLocaleString()} m³, Draft: ${vessel.draft} m, Speed: ${vessel.speedKnot} knot)`);

    // BLOKIR MUTLAK: Jika kapal tidak punya data draft, lewati! Jangan izinkan fallback garis lurus.
    if (!vessel.draft || isNaN(parseFloat(vessel.draft))) {
      console.warn(`[Engine Skip] Kapal ${vessel.name} dilewati karena tidak ada spesifikasi draft eksak.`);
      addLog('Uji Draft (Risk)', 'WARN', `[Engine Skip] Kapal ${vessel.name} dilewati karena tidak ada spesifikasi draft eksak.`);
      vesselEvaluations.push({
        no: vesselEvaluations.length + 1,
        vesselName: vessel.name,
        fuelType: vessel.fuelType || (vessel.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
        propulsion: vessel.propulsion || 'Mekanis',
        capacityM3: vessel.capacityM3,
        draftM: null,
        speedKnot: vessel.speedKnot,
        route: selectedLocations.join(' - '),
        rtdDays: null,
        nominalCapacityM3: null,
        marginM3: null,
        utilizationPct: null,
        maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
        status: 'DILEWATI (DRAFT KOSONG)',
        statusCategory: 'SKIP',
        totalCapexUSD: null,
        totalOpexUSD: null,
        unitCostUSD: null,
        rank: '-',
        notes: 'Kapal dilewati karena tidak memiliki spesifikasi draft eksak untuk verifikasi batimetri sandar.'
      });
      continue;
    }

    if (!exhaustiveScan && shouldStopLookAhead(firstFeasibleIndex, i, feasibleVesselCount, effectiveLookAheadTarget, effectiveLookAheadGap)) {
      console.log(`[Engine Risk] Stop di kapal ke-${i+1} (${vessel.name}): ${feasibleVesselCount} kapal layak sudah terkumpul.`);
      addLog('Batas Optimasi (Risk)', 'INFO', `[Engine Stop] Berhenti di kapal ke-${i+1} (${vessel.name}) karena target minimal ${effectiveLookAheadTarget} kapal layak (atau batas pengaman +${effectiveLookAheadGap}) tercapai.`);
      break; 
    }

    const kapasitas_kapal = vessel.capacityM3;
    const lbCapRisk = evaluateCapacityLowerBound({
      vessel, terminal, selectedLocations, demandBBTUD, params, horizonDays,
      geoMap, swMap, distanceMap, sdMap, isP2P,
    });
    if (lbCapRisk.canSkip) {
      addLog('Pre-Filter Kapasitas (Risk)', 'FAIL', `[Pre-Filter] ${vessel.name} (${kapasitas_kapal?.toLocaleString()} m³) < batas bawah matematis (${lbCapRisk.minNominalCap.toFixed(1)} m³). A* dilewati (<1ms).`);
      vesselEvaluations.push(buildPreFilterFailEval({
        no: vesselEvaluations.length + 1, vessel, selectedLocations, terminal, isP2P,
        maxUtilPct: Batas_Maksimum_Utilisasi_LNGC, lb: lbCapRisk,
      }));
      continue;
    }

    const jettyPreRisk = await precheckSubsetJettyAccess({
      terminal, selectedLocations, vessel, geoMap, maxJettyM, params, weatherCacheByZone,
      jettyMemCache: jettyMemCacheRisk, deadJettyDrafts: deadJettyDraftsRisk,
    });
    if (!jettyPreRisk.ok) {
      addLog('Pre-Filter Jetty (Risk)', 'FAIL', `[Pre-Filter Jetty] ${vessel.name} (Draft ${vessel.draft}m) gagal sandar di ${jettyPreRisk.failedLocation}: ${jettyPreRisk.reason}`);
      vesselEvaluations.push(buildPreFilterFailEval({
        no: vesselEvaluations.length + 1, vessel, selectedLocations, terminal, isP2P,
        maxUtilPct: Batas_Maksimum_Utilisasi_LNGC, jettyFail: jettyPreRisk,
      }));
      continue;
    }

    let vesselFeasible = false;
    const vesselLegMemoryRisk = new Map();
    const allRoutes = await solveExactOptimalRoutesForVessel({
      terminal, selectedLocations, isP2P, vessel, vesselLegMemory: vesselLegMemoryRisk, savedSwKeys,
      legHoursCache: legHoursCache_risk, weatherCacheByZone, geoMap, swMap, distanceMap, sdMap,
      maxJettyM, params, isSiteWeatherActive, isWeatherActive, analysisYear, isRisk: true, demandBBTUD,
    });
    if (allRoutes.telemetry?.iterations != null) addLog('Pencarian Rute', 'INFO', `Kapal ${vessel.name}: ${formatRoutingTelemetry(allRoutes.telemetry)}`);

    for (const route of allRoutes) {
      const fullRoute = isP2P
        ? [terminal, ...route.flatMap(loc => [loc, terminal])]
        : [terminal, ...route, terminal];
      let totalDistance = 0;
      const legs = []; // each entry: { dist, hours } (hours WITHOUT risk multiplier)

      // KODE BARU:
      let combinedWaypoints = [];
      let berthData = {}; // WADAH UNTUK MENYIMPAN KEDALAMAN BATNAS

      for (let i = 0; i < fullRoute.length - 1; i++) {
        const origin = fullRoute[i];
        const dest = fullRoute[i + 1];
        const {
          dist, legWaypoints, legCorridor, legGoverning, legFullCells, legTotalReal,
        } = await resolveRouteLegGeometry({
          origin, dest, vessel, vesselLegMemory: vesselLegMemoryRisk, savedSwKeys,
          weatherCacheByZone, geoMap, swMap, distanceMap, sdMap,
          maxJettyM, params, isSiteWeatherActive, isWeatherActive, analysisYear,
          berthData, isRisk: true,
        });
        
        if (!dist) { totalDistance = null; break; }
        console.log(`     ✓ Leg selesai (Risk): ${origin} → ${dest} | Jarak: ${dist.toFixed(1)} NM | Waypoints: ${legWaypoints.length}\n`);
        totalDistance += dist;

        // Jahit Waypoints untuk Peta Frontend
        if (combinedWaypoints.length > 0 && legWaypoints.length > 0) {
          combinedWaypoints.push(...legWaypoints.slice(1));
        } else if (legWaypoints.length > 0) {
          combinedWaypoints.push(...legWaypoints);
        }

        const baseLegH = getLegHours(legHoursCache_risk, vessel.name, origin, dest, dist, vessel, weatherCacheByZone);
        const legH = baseLegH * (1 + (im_s || 0));
        const isBallast = isP2P ? (i % 2 === 1) : (i === fullRoute.length - 2);
        const tripIndex = isP2P ? Math.floor(i / 2) + 1 : 1;
        const tripTarget = isP2P ? (i % 2 === 0 ? dest : origin) : 'Multi-Drop';
        const tripName = isP2P ? `Trip ${tripIndex} (Rotasi ${tripTarget} PP)` : `Milk-Run Multi-Drop`;
        legs.push({
          legIndex: i + 1,
          tripIndex,
          tripTarget,
          tripName,
          origin,
          dest,
          dist: parseFloat(dist.toFixed(2)),
          hours: parseFloat(legH.toFixed(2)),
          speedKts: parseFloat((dist / (baseLegH > 0 ? baseLegH : 1)).toFixed(1)),
          isBallast,
          status: isBallast ? 'Pulang (Ballast)' : 'Pergi (Laden)',
          waypoints: legWaypoints,
          weatherCorridor: legCorridor,
          governingSegment: legGoverning,
          fullWeatherCells: legFullCells,
          totalRealSegments: legTotalReal || (legFullCells ? legFullCells.length : (legCorridor ? legCorridor.reduce((sum, c) => sum + (c.cellsCount || 1), 0) : 0))
        });
      }
      if (totalDistance == null) continue;

      // Sailing time dengan pengali risiko durasi berlayar (II.3 P2_Durasi / im_s)
      let sailingTime = 0;
      for (const leg of legs) {
        sailingTime += leg.hours;
      }
      const baseSailingTime = sailingTime / (1 + (im_s || 0));

      const demand_m3_day = route.reduce((acc, l) => acc + ((demandBBTUD[l] / 24.04) * 1000), 0);
      // Evaluasi Laju Pompa Kapal (Q_ship) dengan Capping Resmi (Kecil: actual, Menengah: <=5000, Besar: <=10000 m3/h)
      const termMaster = resolveTerminalData(terminal);
      const vesselPumpRate = getCappedVesselPumpRate(vessel);
      const terminalPumpRate = params.terminalPumpRateM3H || params.terminalLoadingRateM3H || termMaster.preferredTransferRateM3H || 5000;

      // Peta Laju Pompa dan Tipe RC per Lokasi Tujuan
      const destPumpRateMap = {};
      const rcTypeMap = {};
      for (const loc of route) {
        let dRate = vesselPumpRate;
        let rcKey = params.referenceCase || 'RC1';
        if (params.destFsruName) {
          const matchedFsru = (fsruData.vessels || []).find(f => f.name === params.destFsruName || f.fsruName === params.destFsruName || f.fsru_name === params.destFsruName);
          if (matchedFsru && matchedFsru.max_lng_transfer_rate_m3h) {
            dRate = matchedFsru.max_lng_transfer_rate_m3h;
          }
          rcKey = 'RC3';
        } else if (params.destFsuName) {
          const fsuList = fsuData.candidates || fsuData.vessels || [];
          const matchedFsu = fsuList.find(f => f.fsu_name === params.destFsuName || f.candidate_name === params.destFsuName);
          if (matchedFsu && (matchedFsu.effective_unload_m3_h || matchedFsu.sts_transfer_rate_m3h)) {
            dRate = matchedFsu.effective_unload_m3_h || matchedFsu.sts_transfer_rate_m3h;
          }
          rcKey = 'RC2';
        } else if (params.rcTypeByLoc && params.rcTypeByLoc[loc]) {
          rcKey = params.rcTypeByLoc[loc];
        }
        destPumpRateMap[loc] = dRate;
        rcTypeMap[loc] = rcKey;
      }

      const effLoadWithRisk = (Math.min(vesselPumpRate, terminalPumpRate)) / (1 + (impact_lt_II2 || 0));
      const avgDestRate = Object.values(destPumpRateMap).reduce((a, b) => a + b, 0) / Math.max(1, Object.keys(destPumpRateMap).length);
      const effUnloadWithRisk = (Math.min(vesselPumpRate, avgDestRate)) / (1 + (impact_lt_II5 || 0) + (impact_lt_II4 || 0));
      const effectiveLoadingRate = effLoadWithRisk;
      const effectiveUnloadingRate = effUnloadWithRisk;
      
      // Kalkulasi Terpadu Operasi Pelabuhan (Berth, Unberth, Pre-Cargo, Cargo Transfer, Post-Cargo) dengan Faktor Risiko
      const portOpsResult = solveVoyageScheduleAndPortOperations({
        route,
        terminal,
        vessel,
        demandBBTUD,
        isP2P,
        sailingTime,
        legs,
        params,
        terminalPumpRate,
        destPumpRateMap,
        rcTypeMap,
        defaultRcType: params.referenceCase || 'RC1',
        riskDB,
        getRiskImpact,
      });

      const totalLoadingTime = portOpsResult.totalLoadingTime;
      const totalTimeHour = portOpsResult.totalTimeHour;
      const RTD = portOpsResult.RTD;
      const portStaySummary = portOpsResult.portStaySummary;
      const portCallsBreakdown = portOpsResult.portCallsBreakdown;

      const { fuel_voyage, fuel_ballast, fuel_berth, hours_laden, hours_ballast } =
        computeLegFuelAndHours(legs, isP2P, totalLoadingTime, vessel);
      const terminalLngProps = (input?.lngProperties && input.lngProperties[terminal]) || (params?.lngProperties && params.lngProperties[terminal]) || null;

      const maintDays = params?.maintenance_days !== undefined ? Number(params.maintenance_days) : 10;
      const buffer_day = roundUpDecimal(horizonDays > 0 ? (maintDays / horizonDays) * RTD : (maintDays / 365) * RTD);
      const max_trip_cargo_m3 = isP2P
        ? Math.max(...legs.filter(l => !l.isBallast).map(l => l.cargoM3 || 0))
        : (demand_m3_day * RTD);
      const maint_buffer_m3 = max_trip_cargo_m3 * (horizonDays > 0 ? (maintDays / horizonDays) : (maintDays / 365));
      const working_volume_lngc = max_trip_cargo_m3 + maint_buffer_m3;
      const unpump_pct = (typeof params.unpumpable_pct === 'number') ? params.unpumpable_pct : 0.05;
      const fill_pct = (typeof params.filling_pct === 'number') ? params.filling_pct : 0.98; // Sesuai inputan pengguna (default 98% / 0.98) (Risk Model)
      const unpumpable_vol = ((1 / (1 - unpump_pct)) - 1) * working_volume_lngc;
      const vesselBogPct = (typeof vessel.borPctDay === 'number' && vessel.borPctDay > 0)
        ? (vessel.borPctDay / 100)
        : (params.bog_pct || 0.0015);
      const bog_vol = ((1 / (1 - vesselBogPct * RTD)) - 1) * working_volume_lngc;
      const vesselLosses = computeForcedAndCargoLoadCompensation({
        vessel,
        terminalLngProps,
        legs,
        route,
        isP2P,
        working_volume_lngc,
        hours_laden,
        hours_ballast,
        totalLoadingTime,
        params,
      });
      const max_fill = working_volume_lngc + unpumpable_vol + bog_vol + vesselLosses.singleTripForcedVolM3;
      const nominal_capacity = max_fill / fill_pct;

      // Log rincian pembentukan muatan nominal secara terstruktur (Risk Model)
      console.log(`\n  ┌─────────────────────────────────────────────────────────────────────────────`);
      console.log(`  │ 📦 [EVALUASI MUATAN NOMINAL RISK] Kapal: ${vessel.name} (Kapasitas: ${kapasitas_kapal?.toLocaleString()} m³)`);
      console.log(`  ├─────────────────────────────────────────────────────────────────────────────`);
      console.log(`  │  1. Parameter Siklus : RTD = ${RTD.toFixed(2)} hari | Laju Demand = ${demand_m3_day.toFixed(2)} m³/hari`);
      console.log(`  │  2. Kargo Bersih Trip: ${demand_m3_day.toFixed(2)} m³/hari × ${RTD.toFixed(2)} hari = ${max_trip_cargo_m3.toFixed(2)} m³ (Konsumsi kontinu PLTMG)`);
      console.log(`  │  3. Cadangan Maint.  : ${max_trip_cargo_m3.toFixed(2)} m³ × (${maintDays}/${horizonDays}) = ${maint_buffer_m3.toFixed(2)} m³ (Penyaluran saat dry-dock)`);
      console.log(`  │  4. Working Volume   : ${max_trip_cargo_m3.toFixed(2)} + ${maint_buffer_m3.toFixed(2)} = ${working_volume_lngc.toFixed(2)} m³`);
      console.log(`  │  5. Unpumpable Heel  : [1/(1-${unpump_pct}) - 1] × ${working_volume_lngc.toFixed(2)} = ${unpumpable_vol.toFixed(2)} m³ (Sisa ${(unpump_pct*100).toFixed(0)}% pendingin -162°C & anti-kavitasi)`);
      console.log(`  │  6. Boil-Off Gas(BOG): [1/(1-${(vesselBogPct*100).toFixed(3)}%×${RTD.toFixed(2)}) - 1] × ${working_volume_lngc.toFixed(2)} = ${bog_vol.toFixed(2)} m³ (Kompensasi penguapan laut)`);
      console.log(`  │  7. Forced LNG V2    : ${vesselLosses.singleTripForcedVolM3.toFixed(2)} m³ (${vesselLosses.allowForcedLng ? 'ON - defisit ditutup kargo' : 'OFF / Non-LNG'})`);
      console.log(`  │  8. Total Cairan Muat: ${working_volume_lngc.toFixed(2)} + ${unpumpable_vol.toFixed(2)} + ${bog_vol.toFixed(2)} + ${vesselLosses.singleTripForcedVolM3.toFixed(2)} = ${max_fill.toFixed(2)} m³`);
      console.log(`  │  9. Batas Aman ${(fill_pct*100).toFixed(1)}%: ${max_fill.toFixed(2)} / ${fill_pct} = ${nominal_capacity.toFixed(2)} m³ (Batas pengisian operasional aman ${(fill_pct*100).toFixed(1)}%, IMO Max 98%)`);
      console.log(`  └─────────────────────────────────────────────────────────────────────────────`);

      addLog('Analisis Kapasitas (Risk)', 'INFO', `Kapal ${vessel.name}: WorkingVol=${working_volume_lngc.toFixed(2)} m³ + Heel=${unpumpable_vol.toFixed(2)} m³ + BOG=${bog_vol.toFixed(2)} m³ + Forced=${vesselLosses.singleTripForcedVolM3.toFixed(2)} m³ -> Kebutuhan Muatan Nominal (IMO 98%)=${nominal_capacity.toFixed(2)} m³`);

      // CHECK 1: nominal_capacity <= kapasitas_kapal
      if (nominal_capacity > kapasitas_kapal) {
        const deficit = nominal_capacity - kapasitas_kapal;
        console.log(`  ❌ [GAGAL UJI KAPASITAS RISK] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal} m³) < Kebutuhan Muatan Nominal (${nominal_capacity.toFixed(2)} m³) | Defisit: ${deficit.toFixed(2)} m³`);
        console.log(`     ⚠️ Konsekuensi Operasional: Kapal tekor ${deficit.toFixed(2)} m³. Jika dipaksakan, tangki darat akan kosong dan PLTMG mengalami pemadaman (blackout) sebelum siklus berlayar ${RTD.toFixed(2)} hari selesai!`);
        addLog('Uji Kapasitas (Risk)', 'FAIL', `[GAGAL UJI KAPASITAS RISK] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal?.toLocaleString()} m³) < Kebutuhan Nominal (${nominal_capacity.toFixed(2)} m³) | Defisit: ${deficit.toFixed(2)} m³. Risiko: Blackout PLTMG.`);
        vesselEvaluations.push({
          no: vesselEvaluations.length + 1,
          vesselName: vessel.name,
          fuelType: vessel.fuelType || (vessel.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
          engineTypeIMO: vessel.engineTypeIMO || 'Non-LNG',
          propulsion: vessel.propulsion || 'Mekanis',
          isPureBBM: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO' || vessel.engineTypeIMO === 'Non-LNG'),
          fuelMethodDesc: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO') ? 'Pure BBM (MDO/HFO)' : 'Dual-Fuel (LNG+Pilot MDO)',
          capacityM3: kapasitas_kapal,
          draftM: vessel.draft,
          speedKnot: baseSailingTime > 0 ? parseFloat((totalDistance / baseSailingTime).toFixed(1)) : vessel.speedKnot,
          route: fullRoute.join(' - '),
          rtdDays: parseFloat(RTD.toFixed(2)),

          // Komponen Rinci Kargo Nominal
          workingVolumeM3: parseFloat(working_volume_lngc.toFixed(2)),
          unpumpableHeelM3: parseFloat(unpumpable_vol.toFixed(2)),
          bogVolumeM3: parseFloat(bog_vol.toFixed(2)),
          maxLiquidFillM3: parseFloat(max_fill.toFixed(2)),
          fillingLimitPct: parseFloat((fill_pct * 100).toFixed(1)),
          nominalCapacityM3: parseFloat(nominal_capacity.toFixed(2)),
          marginM3: parseFloat((-deficit).toFixed(2)),

          fuelVoyageTon: null,
          fuelBallastTon: null,
          fuelBerthTon: null,
          bogCreditTon: null,
          fuelLngTon: null,
          fuelPilotMdoTon: null,
          fuelPureBbmTon: null,
          fuelCostPerTripUSD: null,
          fuelCostAnnualUSD: null,

          utilizationPct: null,
          maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
          status: 'GAGAL (KAPASITAS KURANG)',
          statusCategory: 'FAIL_CAPACITY',
          totalCapexUSD: null,
          totalOpexUSD: null,
          unitCostUSD: null,
          rank: '-',
          notes: `Kapasitas tangki kapal (${kapasitas_kapal?.toLocaleString()} m³) < Kebutuhan muatan nominal (${nominal_capacity.toFixed(2)} m³). Defisit muatan: ${deficit.toFixed(2)} m³. Risiko fatal: PLTMG kehabisan gas (blackout) sebelum kapal kembali dari trip berikutnya.`
        });
        continue;
      }

      let days_stock = RTD + buffer_day;
      let voyages_year = horizonDays / days_stock;
      let Utilitasi_Factor_LNGC = (RTD * voyages_year / horizonDays) * 100;

      // CHECK 2: utilisasi check
      if (Utilitasi_Factor_LNGC > Batas_Maksimum_Utilisasi_LNGC) {
        console.log(`  ❌ [GAGAL UJI UTILITAS RISK] Rute [${route.join('->')}] Kapal ${vessel.name}: Utilitas (${Utilitasi_Factor_LNGC.toFixed(2)}%) > Batas Maksimum (${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%)`);
        console.log(`     ⚠️ Konsekuensi Operasional: Jadwal kapal terlalu padat tanpa jeda aman untuk perbaikan atau cuaca buruk.`);
        addLog('Uji Utilitas (Risk)', 'FAIL', `[GAGAL UJI UTILITAS RISK] Rute [${route.join('->')}] Kapal ${vessel.name}: Utilitas (${Utilitasi_Factor_LNGC.toFixed(2)}%) > Batas Maksimum (${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%)`);
        vesselEvaluations.push({
          no: vesselEvaluations.length + 1,
          vesselName: vessel.name,
          fuelType: vessel.fuelType || (vessel.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
          engineTypeIMO: vessel.engineTypeIMO || 'Non-LNG',
          propulsion: vessel.propulsion || 'Mekanis',
          isPureBBM: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO' || vessel.engineTypeIMO === 'Non-LNG'),
          fuelMethodDesc: (vessel.fuelType === 'MDO' || vessel.fuelType === 'HFO') ? 'Pure BBM (MDO/HFO)' : 'Dual-Fuel (LNG+Pilot MDO)',
          capacityM3: kapasitas_kapal,
          draftM: vessel.draft,
          speedKnot: baseSailingTime > 0 ? parseFloat((totalDistance / baseSailingTime).toFixed(1)) : vessel.speedKnot,
          route: fullRoute.join(' - '),
          rtdDays: parseFloat(RTD.toFixed(2)),

          // Komponen Rinci Kargo Nominal
          workingVolumeM3: parseFloat(working_volume_lngc.toFixed(2)),
          unpumpableHeelM3: parseFloat(unpumpable_vol.toFixed(2)),
          bogVolumeM3: parseFloat(bog_vol.toFixed(2)),
          maxLiquidFillM3: parseFloat(max_fill.toFixed(2)),
          fillingLimitPct: parseFloat((fill_pct * 100).toFixed(1)),
          nominalCapacityM3: parseFloat(nominal_capacity.toFixed(2)),
          marginM3: parseFloat((kapasitas_kapal - nominal_capacity).toFixed(2)),

          fuelVoyageTon: null,
          fuelBallastTon: null,
          fuelBerthTon: null,
          bogCreditTon: null,
          fuelLngTon: null,
          fuelPilotMdoTon: null,
          fuelPureBbmTon: null,
          fuelCostPerTripUSD: null,
          fuelCostAnnualUSD: null,

          utilizationPct: parseFloat(Utilitasi_Factor_LNGC.toFixed(2)),
          maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
          status: 'GAGAL (UTILITAS TINGGI)',
          statusCategory: 'FAIL_UTILIZATION',
          totalCapexUSD: null,
          totalOpexUSD: null,
          unitCostUSD: null,
          rank: '-',
          notes: `Faktor utilisasi kapal (${Utilitasi_Factor_LNGC.toFixed(2)}%) melebihi batas operasional maksimum (${Batas_Maksimum_Utilisasi_LNGC.toFixed(2)}%). Siklus RTD (${RTD.toFixed(2)} hari) terlalu panjang untuk dilayani 1 kapal.`
        });
        continue;
      }
      
      console.log(`  ✅ [LOLOS UJI AWAL RISK] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal} m³) ≥ Muatan (${nominal_capacity.toFixed(2)} m³) | Utilitas: ${Utilitasi_Factor_LNGC.toFixed(2)}%`);
      addLog('Kelayakan Kapal (Risk)', 'SUCCESS', `[LOLOS UJI AWAL RISK] Rute [${route.join('->')}] Kapal ${vessel.name} (${kapasitas_kapal?.toLocaleString()} m³) ≥ Muatan (${nominal_capacity.toFixed(2)} m³) | Utilitas: ${Utilitasi_Factor_LNGC.toFixed(2)}%`);

      // CAPEX with risk (mengakomodir II.4 Penyimpanan Terapung / FSU)
      const risk_capex_4 = getRiskImpact(riskDB, 'P3_Biaya_Investasi', 'II.4');
      const risk_capex_6 = getRiskImpact(riskDB, 'P3_Biaya_Investasi', 'II.6');
      const risk_capex_7 = getRiskImpact(riskDB, 'P3_Biaya_Investasi', 'II.7');
      const risk_capex_8 = getRiskImpact(riskDB, 'P3_Biaya_Investasi', 'II.8');
      const impact_capex_start = (risk_capex_4 + risk_capex_6 + risk_capex_7 + risk_capex_8) / (risk_capex_4 > 0 ? 4 : 3) || 0;
      const impact_capex_end = getRiskImpact(riskDB, 'P3_Biaya_Investasi', 'II.1') || 0;

      const risk_opex_4 = getRiskImpact(riskDB, 'P1_Biaya_Operasi', 'II.4');
      const risk_opex_6 = getRiskImpact(riskDB, 'P1_Biaya_Operasi', 'II.6');
      const risk_opex_7 = getRiskImpact(riskDB, 'P1_Biaya_Operasi', 'II.7');
      const risk_opex_8 = getRiskImpact(riskDB, 'P1_Biaya_Operasi', 'II.8');
      const impact_opex_start = (risk_opex_4 + risk_opex_6 + risk_opex_7 + risk_opex_8) / (risk_opex_4 > 0 ? 4 : 3) || 0;
      const impact_opex_end = getRiskImpact(riskDB, 'P1_Biaya_Operasi', 'II.1') || 0;
      const impact_port_dues = getRiskImpact(riskDB, 'P1_Biaya_Operasi', 'II.3') || 0;

      // Sizing Tangki Darat & Fasilitas Lokasi with Risk (Strategi 1 Lean RTD + Plafon Kapasitas Muat Kapal untuk Strategi 2)
      let selected_storage_total_A = 0;
      const storage_per_loc_A = {};
      let total_jetty_capex = 0;
      let total_trestle_capex = 0;
      // isWeatherActive & isSiteWeatherActive declared at function scope

      // Plafon muatan berguna maksimum kapal di batas aman fill_pct (dengan ruang Forced LNG bila aktif - Risk)
      const max_liquid_fill = kapasitas_kapal * fill_pct;
      const heel_ratio_max_risk = (1 / (1 - unpump_pct)) - 1;
      const bog_ratio_max_risk = (1 / (1 - (vesselBogPct * RTD))) - 1;
      const availableCargoLiquidM3_risk = Math.max(0, max_liquid_fill - (vesselLosses.singleTripForcedVolM3 || 0));
      const max_deliverable_cargo_cap_risk = availableCargoLiquidM3_risk / (1 + heel_ratio_max_risk + bog_ratio_max_risk);
      const maxVesselCargoM3 = Math.max(working_volume_lngc, max_deliverable_cargo_cap_risk);
      const dem_tot_BBTUD = route.reduce((s, l) => s + (demandBBTUD[l] || 0), 0);

      let total_capex_locations_A = 0.0;
      let total_darat_capex_risk_A = 0.0;
      let total_marine_capex_risk = 0.0;

      for (const loc of route) {
        const demMmscfd = demandBBTUD[loc] || 5;
        const peakMmscfd = (params.demandPeak && params.demandPeak[loc]) ? params.demandPeak[loc] : demMmscfd;
        // Rekomendasi 1: Storage sizing based on Peak Demand (menjamin tangki tidak pernah habis stok saat beban puncak)
        const sizingDemMmscfd = Math.max(demMmscfd, peakMmscfd);
        const demL_m3 = (sizingDemMmscfd / 24.04) * 1000;
        
        // Strategi 1 (Lean RTD):
        const gross_storage_ratio_risk = Number(params?.gross_storage_pct) > 0 ? Number(params.gross_storage_pct) : 1.1;
        const s_st_A = roundUp((demL_m3 * RTD + buffer_day * demL_m3) * gross_storage_ratio_risk, tankSize);
        selected_storage_total_A += s_st_A;
        storage_per_loc_A[loc] = s_st_A;
        const tankRes_A = getTankStorageCapex(s_st_A, analysisYear, futureInflationPct);
        const tank_capex_A = tankRes_A.targetCapexIDR / kursTarget;

        // Fasilitas Darat Regasifikasi (ORF + Regas & Pompa) - Matriks 2025
        const orfRes = getOrfCapex(peakMmscfd, analysisYear, futureInflationPct);
        const rpRes = getRegasPumpCapex(peakMmscfd, analysisYear, futureInflationPct);
        const oru_capex = (orfRes.targetCapexIDR + rpRes.targetCapexIDR) / kursTarget;

        // CAPEX Jetty LNGC & CAPEX Trestle
        const locWaveHs = (params.locWaveHeight && params.locWaveHeight[loc]) || 0.8;
        const locWindKts = (params.locWindSpeed && params.locWindSpeed[loc]) || 12.0;
        const { siteKey: locSiteKey, siteCondition: locSiteCond } = resolveSiteConditionAndKey(isSiteWeatherActive, locWaveHs, locWindKts);

        const jettyRes = getJettyLngcCapex(vessel.name, kapasitas_kapal, locSiteKey, analysisYear, futureInflationPct);
        const capex_jetty = jettyRes.targetCapexIDR / kursTarget;

        let panjang_trestle_m = (geoMap && geoMap[loc]) ? geoMap[loc].jettyM || 300 : 300;
        let kedalaman_m = (geoMap && geoMap[loc]) ? geoMap[loc].berthDepth || 8 : 8;
        if (berthData && berthData[loc]) {
          if (typeof berthData[loc].jettyM === 'number' && berthData[loc].jettyM > 0) {
            panjang_trestle_m = berthData[loc].jettyM;
          } else if (berthData[loc].shallowM !== undefined) {
            panjang_trestle_m = (berthData[loc].shallowM || 0) + (berthData[loc].mediumM || 0) + (berthData[loc].deepM || 0);
          }
          if (typeof berthData[loc].berthDepth === 'number') {
            kedalaman_m = Math.abs(berthData[loc].berthDepth);
          }
        }
        if (panjang_trestle_m < 50) panjang_trestle_m = 300;
        const trestleRes = getTrestleCapex({
          lengthM: panjang_trestle_m,
          depthM: kedalaman_m,
          siteCondition: locSiteCond,
          trestleFunction: params.trestleFunction || 'Vehicle / Road + Pipe',
          pileType: params.pileType || 'Concrete Spun Pile',
          targetYear: analysisYear,
          futureInflationPct,
          futureKurs: kursTarget,
        });
        const capex_trestle = trestleRes.totalTrestleCapexUSD || (trestleRes.totalTrestleCapexIDR / kursTarget);

        const trestlePipeRes = getTrestlePipelineCapex({
          lengthM: panjang_trestle_m,
          depthM: kedalaman_m,
          siteCondition: locSiteCond,
          diameterConfig: 6,
          pipelineType: 'LNG',
          targetYear: analysisYear,
          futureInflationPct,
          futureKurs: kursTarget,
        });
        const capex_trestle_pipe = trestlePipeRes.targetCapexUSD || (trestlePipeRes.targetCapexIDR / kursTarget) || 0;

        let onshoreDistM = 2000;
        if (berthData[loc] && typeof berthData[loc].landKm === 'number') {
          onshoreDistM = berthData[loc].landKm * 1000;
        } else if (geoMap && geoMap[loc] && typeof geoMap[loc].landKm === 'number') {
          onshoreDistM = geoMap[loc].landKm * 1000;
        }
        const onPipeRes = getOnshorePipelineCapex(onshoreDistM, 6, analysisYear, kursTarget, futureInflationPct);
        const capex_onshore_pipe = onPipeRes.totalCapexUSD || (onPipeRes.targetCapexIDR / kursTarget) || 0;

        total_jetty_capex += capex_jetty;
        total_trestle_capex += (capex_trestle + capex_trestle_pipe);
        const fixed_with_risk = (oru_capex + capex_jetty + capex_trestle + capex_trestle_pipe + capex_onshore_pipe) * (1 + impact_capex_start);

        // Pemisahan Aset Darat (3%) vs Laut (5%) dengan Faktor Risiko P3_BIV
        const darat_loc_risk_A = (tank_capex_A + oru_capex + capex_onshore_pipe) * (1 + impact_capex_start);
        const marine_loc_risk = (capex_jetty + capex_trestle + capex_trestle_pipe) * (1 + impact_capex_start);
        total_darat_capex_risk_A += darat_loc_risk_A;
        total_marine_capex_risk += marine_loc_risk;

        total_capex_locations_A += tank_capex_A + fixed_with_risk;
      }

      // Terminal Loading Facility / Custom Greenfield Terminal vs Predefined (with Risk)
      const isCustomTerm = isCustomTerminal(terminal);
      let capex_jetty_terminal = 0;
      let capex_trestle_terminal = 0;
      let capex_terminal_risked = 0;
      let termEval = null;

      if (isCustomTerm && !isFeeder) {
        termEval = calculateTerminalCompatibilityAndSurcharge(termMaster, kapasitas_kapal, inflationFactor, numVessels, isFeeder, true);
        let panjang_trestle_terminal = 300;
        let kedalaman_terminal = 14.5;
        if (berthData && berthData[terminal]) {
          if (berthData[terminal].shallowM !== undefined) {
            panjang_trestle_terminal = (berthData[terminal].shallowM || 0) + (berthData[terminal].mediumM || 0) + (berthData[terminal].deepM || 0);
          } else if (berthData[terminal].jettyM !== undefined) {
            panjang_trestle_terminal = berthData[terminal].jettyM;
          }
          if (berthData[terminal].berthDepth !== undefined) {
            kedalaman_terminal = Math.abs(berthData[terminal].berthDepth);
          }
        } else if (geoMap && geoMap[terminal]) {
          if (geoMap[terminal].jettyM !== undefined) panjang_trestle_terminal = geoMap[terminal].jettyM;
          if (geoMap[terminal].berthDepth !== undefined) kedalaman_terminal = Math.abs(geoMap[terminal].berthDepth);
        }
        if (panjang_trestle_terminal < 50) panjang_trestle_terminal = 300;

        const termJettyRes = getJettyLngcCapex(vessel.name, kapasitas_kapal, 'Sheltered / Calm', analysisYear, futureInflationPct);
        capex_jetty_terminal = (termJettyRes.targetCapexIDR / kursTarget) / Math.max(1, numVessels);

        const termTrestleRes = getTrestleCapex({
          lengthM: panjang_trestle_terminal,
          depthM: kedalaman_terminal,
          siteCondition: 'Sheltered / Calm',
          trestleFunction: 'Vehicle / Road + Pipe',
          pileType: 'Steel Pipe',
          targetYear: analysisYear,
          futureInflationPct,
        });
        capex_trestle_terminal = (termTrestleRes.totalTrestleCapexIDR / kursTarget) / Math.max(1, numVessels);
        capex_terminal_risked = (capex_jetty_terminal + capex_trestle_terminal) * (1 + impact_capex_end);
      } else {
        termEval = calculateTerminalCompatibilityAndSurcharge(termMaster, kapasitas_kapal, inflationFactor, numVessels, isFeeder, false);
        capex_terminal_risked = termEval.capexTerminalUSD * (1 + impact_capex_end);
      }
      const terminalOpexSurchargePerTrip = termEval.opexSurchargePerTripUSD || 0;
      const appliesModCharge = termEval.status === 'UNDER_MIN';

      const total_capex_A = total_capex_locations_A + capex_terminal_risked;
      const capex_usd_mmbtu_A = total_capex_A / (dem_tot_BBTUD * 1000 * 365 * Pyears);


      // Fuel with risk
      const vRentPerDay = Number(vessel.rentPerDayUSD || vessel.charterRate) || 14000;

      // ─── Evaluasi Bahan Bakar, BOG & Termodinamika Maritim Terkoreksi (IMO MEPC 391 / Standalone Revisi) ───
      const hargaBBM = (params.harga_bbm != null && Number(params.harga_bbm) > 0) ? Number(params.harga_bbm) : 543;
      const hargaLNG = (params.harga_lng != null && Number(params.harga_lng) > 0) ? Number(params.harga_lng) : 350;
      const discountRate = params.discount_rate != null ? Number(params.discount_rate) : 0.10;
      const projectLifeYears = Number(Pyears) || 20;

      // Port cost: dynamic when vessel has GT (Python hitung_biaya_pelabuhan),
      // otherwise fall back to static DB fields.
      let portLTP, portDelay;
      let portDetailMeta = null;
      const numPortCalls = isP2P ? (2 * route.length) : (1 + route.length);
      const effectivePortLoadingHours = totalLoadingTime / numPortCalls;
      if (vessel.gt) {
        const pc = hitungBiayaPelabuhan(vessel.gt, effectivePortLoadingHours, params.analysis_year, params.inflation_rate);
        portLTP  = pc.ltp;
        portDelay = pc.delay;
        portDetailMeta = pc;
      } else if (vessel.portCostLTP != null) {
        portLTP  = vessel.portCostLTP * inflationFactor;
        portDelay = (vessel.portCostDelay || 0) * inflationFactor;
        portDetailMeta = { gt: vessel.gt || null, kurs: 14500, loadingHours: effectivePortLoadingHours, faktorInflasi: inflationFactor, jasaLabuh: portLTP, jasaTambat: 0, jasaPandu: 0, jasaTunda: portDelay, ltp: portLTP, delay: portDelay };
      } else {
        const estGT = Math.max(1000, Math.round(vessel.capacityM3 * 0.7));
        const pc = hitungBiayaPelabuhan(estGT, effectivePortLoadingHours, params.analysis_year, params.inflation_rate);
        portLTP  = pc.ltp;
        portDelay = pc.delay;
        portDetailMeta = pc;
      }
      const portCostPerTrip = (numPortCalls * (portLTP + portDelay) * (1 + impact_port_dues)) + terminalOpexSurchargePerTrip;

      const rent_cost = vRentPerDay * horizonDays * inflationFactor;
      // Segmented OPEX with Risk: Darat 3% & Laut 5% (Tanpa Double-Count Terminal OPEX)
      const op_darat_risk_A = total_darat_capex_risk_A * 0.03 * (horizonDays / 365) * (1 + impact_opex_start);
      const op_marine_locs_risk = total_marine_capex_risk * 0.05 * (horizonDays / 365) * (1 + impact_opex_start);
      const op_term_risk = capex_terminal_risked * 0.05 * (horizonDays / 365) * (1 + impact_opex_end);
      const op_locs_risk = op_darat_risk_A + op_marine_locs_risk;
      let opex_oru_A = op_locs_risk + op_term_risk;

      // Evaluasi Finansial & Termodinamika Strategi A (Lean RTD):
      const days_stock_A = RTD + buffer_day;
      const voyages_A = horizonDays / days_stock_A;
      const util_A = (RTD * voyages_A / horizonDays) * 100;

      const cycleCargoLoadedM3_A_risk = vesselLosses.cycleCargoLoadedM3_A;

      const fuelRes_A = evaluateMarineFuelAndVoyageEconomics({
        vessel,
        terminalLngProps,
        phasesDuration: { hoursLaden: hours_laden, hoursBallast: hours_ballast, hoursBerth: totalLoadingTime },
        cargoLoadedM3: cycleCargoLoadedM3_A_risk,
        pricing: { hargaBbm: hargaBBM, hargaLng: hargaLNG },
        config: { ...params, discountRate, projectLifeYears },
        horizonDays,
        demandTargetBbtud: dem_tot_BBTUD,
        terminalCapexUsd: capex_terminal_risked,
        shoreStorageCapexUsd: total_capex_locations_A,
        portCostPerTripUsd: portCostPerTrip,
        shoreAnnualOpexUsd: opex_oru_A,
        numVessels: 1,
        voyagesCount: voyages_A,
      });

      const fuel_cost_A = voyages_A * fuelRes_A.fuelPerTrip.fuelCashUsd;
      const port_cost_A = voyages_A * portCostPerTrip;
      const total_opex_A = fuel_cost_A + port_cost_A + rent_cost + opex_oru_A;
      const opex_usd_mmbtu_A = total_opex_A / (dem_tot_BBTUD * 1000 * horizonDays);
      const total_cost_A = capex_usd_mmbtu_A + opex_usd_mmbtu_A;

      // Evaluasi Finansial & BBM V2 Strategi 2 (Optimal Existing-Tank Load - Risk) + Pemenang Strategi 1 vs 2
      const {
        useful_cargo_C, days_stock_C, days_delivered_C, voyages_C, util_C,
        fuel_cost_C, port_cost_C, total_opex_C, opex_usd_mmbtu_C, capex_usd_mmbtu_C, total_cost_C,
        fuelRes_C, rtd_C, winningKey, winnerName, recommendationReason,
      } = evaluateStrategyCAndWinner({
        isP2P, route, legs, demandBBTUD, demand_m3_day, working_volume_lngc, useful_cargo_B: maxVesselCargoM3,
        selected_storage_total_A, storage_per_loc_A, destPumpRateMap,
        effectiveLoadingRate, effectiveUnloadingRate,
        RTD, days_stock_A, voyages_A, util_A, buffer_day,
        totalLoadingTime, hours_laden, hours_ballast,
        params, vessel, terminalLngProps, hargaBBM, hargaLNG, discountRate, projectLifeYears, horizonDays,
        dem_tot_BBTUD, cap_term: capex_terminal_risked, cap_locs_A: total_capex_locations_A, portCostPerTrip,
        op_locs_A: opex_oru_A, op_term: 0, rent_cost,
        capex_usd_mmbtu_A, opex_usd_mmbtu_A, total_cost_A, fuel_cost_A, port_cost_A, total_opex_A,
        fuelRes_A, vesselLosses, vesselPumpRate,
        riskUnloadFactor: (impact_lt_II5 || 0) + (impact_lt_II4 || 0),
      });

      const activeFuelRes = winningKey === 'C' ? fuelRes_C : fuelRes_A;
      const activeVoyagesYear = winningKey === 'C' ? voyages_C : voyages_A;
      const fuelCostPerTripUSD = activeFuelRes.fuelPerTrip.fuelCashUsd;
      let total_fuel_cost = winningKey === 'C' ? fuel_cost_C : fuel_cost_A;
      const fuel_pilot_mdo_ton = activeFuelRes.fuelPerTrip.pilotMdoTon;
      const cost_pilot_mdo = activeVoyagesYear * (fuel_pilot_mdo_ton * hargaBBM);
      const bogFuelCreditTon = activeFuelRes.fuelPerTrip.bogToEngineTon;
      const fuel_lng_ton = activeFuelRes.fuelPerTrip.bogToEngineTon + activeFuelRes.fuelPerTrip.forcedLngTon;
      const cost_lng = activeVoyagesYear * (fuel_lng_ton * hargaLNG);
      const fuel_mdo_pure_ton = activeFuelRes.fuelPerTrip.oilBackupTon;
      const cost_mdo_pure = activeVoyagesYear * (fuel_mdo_pure_ton * hargaBBM);
      const isPureBBM = activeFuelRes.engineMode === 'OIL';
      const bogGeneratedTon = activeFuelRes.fuelPerTrip?.naturalBogGenTon || activeFuelRes.bogGeneration?.totalBogGeneratedTon || 0;
      const netFuelVoyageTon = activeFuelRes.fuelPerTrip?.oilBackupTon || 0;
      const scfFactor = activeFuelRes.engineMode === 'OIL' ? SCF_MGO : SCF_LNG;
      const sailingDaysLaden = hours_laden / 24;
      const sailingDaysBallast = hours_ballast / 24;
      const fuelMethodDesc = activeFuelRes.description;

      const minCost = winningKey === 'C' ? total_cost_C : total_cost_A;

      const strategyComparison = {
        strategyA: {
          name: 'Strategi 1 (Lean RTD - Capex Saver)',
          cargoPerTripM3: working_volume_lngc,
          cargo_per_trip_m3: working_volume_lngc,
          storageTotalM3: selected_storage_total_A,
          storage_total_m3: selected_storage_total_A,
          storagePerLoc: storage_per_loc_A,
          storage_per_loc: storage_per_loc_A,
          daysStock: days_stock_A,
          days_delivered: days_stock_A,
          voyages: voyages_A,
          utilizationPct: util_A,
          rtdOperationalDays: RTD,
          isFeasible: true,
          status: 'LOLOS',
          fuelCostUSD: fuel_cost_A,
          fuel_cost_trip: fuelCostPerTripUSD,
          total_fuel_cost: fuel_cost_A,
          portCostUSD: port_cost_A,
          capexUSD: total_capex_A,
          capex_usd: total_capex_A,
          opexUSD: total_opex_A,
          opex_usd: total_opex_A,
          capexUsdMmbtu: capex_usd_mmbtu_A,
          capex_usd_mmbtu: capex_usd_mmbtu_A,
          opexUsdMmbtu: opex_usd_mmbtu_A,
          opex_usd_mmbtu: opex_usd_mmbtu_A,
          unitCostUsdMmbtu: total_cost_A,
          total_cost_usd_mmbtu: total_cost_A
        },
        strategyC: {
          name: 'Strategi 2 (Optimal Existing-Tank - Trip & Fuel Saver)',
          cargoPerTripM3: useful_cargo_C,
          cargo_per_trip_m3: useful_cargo_C,
          storageTotalM3: selected_storage_total_A,
          storage_total_m3: selected_storage_total_A,
          storagePerLoc: storage_per_loc_A,
          storage_per_loc: storage_per_loc_A,
          daysStock: days_stock_C,
          days_delivered: isP2P ? days_stock_C : (days_delivered_C || days_stock_C),
          voyages: voyages_C,
          utilizationPct: util_C,
          rtdOperationalDays: rtd_C,
          isFeasible: true,
          status: 'LOLOS',
          fuelCostUSD: fuel_cost_C,
          fuel_cost_trip: fuelRes_C.fuelPerTrip?.fuelCashUsd || fuelCostPerTripUSD,
          total_fuel_cost: fuel_cost_C,
          portCostUSD: port_cost_C,
          capexUSD: total_capex_A,
          capex_usd: total_capex_A,
          opexUSD: total_opex_C,
          opex_usd: total_opex_C,
          capexUsdMmbtu: capex_usd_mmbtu_A,
          capex_usd_mmbtu: capex_usd_mmbtu_A,
          opexUsdMmbtu: opex_usd_mmbtu_C,
          opex_usd_mmbtu: opex_usd_mmbtu_C,
          unitCostUsdMmbtu: total_cost_C,
          total_cost_usd_mmbtu: total_cost_C
        },
        selected: winningKey,
        winnerKey: winningKey,
        winningStrategy: winningKey,
        selectedName: winnerName,
        winnerName,
        costDiffMmbtu: Math.abs(total_cost_A - minCost),
        savingsAnnualUSD: Math.abs(total_opex_A - (winningKey === 'C' ? total_opex_C : total_opex_A)),
        reason: recommendationReason,
        recommendationReason
      };
      strategyComparison.strategy1 = strategyComparison.strategyA;
      strategyComparison.strategy2 = strategyComparison.strategyC;

      // Set Variabel Aktif Mengikuti Pemenang
      const selected_storage_total = selected_storage_total_A;
      const storage_per_location = storage_per_loc_A;
      days_stock = winningKey === 'C' ? days_stock_C : days_stock_A;
      voyages_year = winningKey === 'C' ? voyages_C : voyages_A;
      Utilitasi_Factor_LNGC = winningKey === 'C' ? util_C : util_A;
      total_fuel_cost = winningKey === 'C' ? fuel_cost_C : fuel_cost_A;
      const port_cost = winningKey === 'C' ? port_cost_C : port_cost_A;
      const total_capex = total_capex_A;
      const opex_oru = opex_oru_A; // sebelumnya tanpa deklarasi → variabel global tak sengaja (nilai hasil tidak berubah)
      const total_opex = winningKey === 'C' ? total_opex_C : total_opex_A;
      const capex_usd_mmbtu = capex_usd_mmbtu_A;
      const opex_usd_mmbtu = winningKey === 'C' ? opex_usd_mmbtu_C : opex_usd_mmbtu_A;
      const total_cost = winningKey === 'C' ? total_cost_C : total_cost_A;
      const lng_fuel_cost = total_fuel_cost; // idem

      // Hitung komponen OPEX riil fasilitas darat (3%) & laut (5%) dengan pengali risiko
      const total_capex_loc_winner = total_capex_locations_A;
      const opex_locs_winner = op_locs_risk;
      const opex_term_winner = op_term_risk;

      const auditResultRisk = recordAndPrintAuditTrail({
        scenarioId: globalScenarioId + 1,
        vessel,
        route,
        fullRoute,
        isP2P,
        terminal,
        selectedLocations,
        demandBBTUD,
        params,
        totalDistance,
        sailingTime,
        legs,
        effectiveLoadingRate: effLoadWithRisk,
        effectiveUnloadingRate: effUnloadWithRisk,
        totalLoadingTime,
        totalTimeHour,
        RTD,
        demand_m3_day,
        working_volume_lngc,
        unpumpable_vol,
        bog_vol,
        max_fill,
        nominal_capacity,
        kapasitas_kapal,
        isFeasible: true,
        buffer_day,
        days_stock,
        voyages_year,
        Utilitasi_Factor_LNGC,
        Batas_Maksimum_Utilisasi_LNGC,
        selected_storage_total,
        cap_locs: total_capex_loc_winner,
        cap_term: capex_terminal_risked,
        total_capex,
        capex_usd_mmbtu,
        total_jetty_capex,
        total_trestle_capex,
        appliesModCharge,
        termMaster,
        termEval,
        terminalPumpRate,
        terminalOpexSurchargePerTrip,
        total_fuel_cost,
        isPureBBM,
        fuel_voyage,
        fuel_ballast,
        fuel_berth,
        bogGeneratedTon,
        bogFuelCreditTon,
        netFuelVoyageTon,
        fuel_lng_ton,
        cost_lng,
        fuel_pilot_mdo_ton,
        cost_pilot_mdo,
        fuel_mdo_pure_ton,
        cost_mdo_pure,
        hargaBBM,
        hargaLNG,
        scfFactor,
        sailingDaysLaden,
        sailingDaysBallast,
        port_cost,
        rent_cost,
        op_locs: opex_locs_winner,
        op_term: opex_term_winner,
        total_opex,
        opex_usd_mmbtu,
        total_cost,
        kursTarget,
        analysisYear,
        isWeatherActive,
        horizonDays,
        strategyComparison,
        activeFuelRes,
        vesselLosses,
      });

      addLog('Kalkulasi Biaya (Risk)', 'INFO', `Kapal ${vessel.name}: Total CAPEX = $${Math.round(total_capex).toLocaleString()} (Rp ${((total_capex * kursTarget) / 1e9).toFixed(2)} M), Total OPEX = $${Math.round(total_opex).toLocaleString()}/${horizonDays >= 365 ? 'thn' : `${horizonDays}h`}, Unit Cost = $${total_cost.toFixed(4)}/MMBTU`);

      if (auditResultRisk && Array.isArray(auditResultRisk.consoleLines)) {
        auditResultRisk.consoleLines.forEach(line => {
          if (line !== '---') {
            addLog('Audit Matematis (Risk)', 'INFO', line);
          }
        });
      }

      vesselEvaluations.push({
        no: vesselEvaluations.length + 1,
        vesselName: vessel.name,
        fuelType: vessel.fuelType || (isPureBBM ? 'MDO (BBM)' : 'LNG (Dual Fuel)'),
        engineTypeIMO: vessel.engineTypeIMO || (isPureBBM ? 'Non-LNG' : 'Otto-MS'),
        propulsion: vessel.propulsion || 'Mekanis',
        isPureBBM,
        fuelMethodDesc,
        capacityM3: kapasitas_kapal,
        draftM: vessel.draft,
        speedKnot: baseSailingTime > 0 ? parseFloat((totalDistance / baseSailingTime).toFixed(1)) : vessel.speedKnot,
        route: fullRoute.join(' - '),
        rtdDays: parseFloat(RTD.toFixed(2)),

        // Rincian Komponen Kargo Nominal
        workingVolumeM3: parseFloat(working_volume_lngc.toFixed(2)),
        unpumpableHeelM3: parseFloat(unpumpable_vol.toFixed(2)),
        bogVolumeM3: parseFloat(bog_vol.toFixed(2)),
        maxLiquidFillM3: parseFloat(max_fill.toFixed(2)),
        fillingLimitPct: parseFloat((fill_pct * 100).toFixed(1)),
        nominalCapacityM3: parseFloat(nominal_capacity.toFixed(2)),
        marginM3: parseFloat((kapasitas_kapal - nominal_capacity).toFixed(2)),

        // Rincian Konsumsi Bahan Bakar
        fuelVoyageTon: parseFloat(fuel_voyage.toFixed(2)),
        fuelBallastTon: parseFloat(fuel_ballast.toFixed(2)),
        fuelBerthTon: parseFloat(fuel_berth.toFixed(2)),
        bogCreditTon: parseFloat(bogFuelCreditTon.toFixed(2)),
        fuelLngTon: parseFloat(fuel_lng_ton.toFixed(2)),
        fuelPilotMdoTon: parseFloat(fuel_pilot_mdo_ton.toFixed(2)),
        fuelPureBbmTon: parseFloat(fuel_mdo_pure_ton.toFixed(2)),
        fuelCostPerTripUSD: parseFloat(fuelCostPerTripUSD.toFixed(2)),
        fuelCostAnnualUSD: Math.round(total_fuel_cost),

        utilizationPct: parseFloat(Utilitasi_Factor_LNGC.toFixed(2)),
        maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
        status: 'LOLOS (PASS)',
        statusCategory: 'PASS',
        totalCapexUSD: Math.round(total_capex),
        totalOpexUSD: Math.round(total_opex),
        unitCostUSD: parseFloat(total_cost.toFixed(4)),
        logisticsCostUSD: activeFuelRes?.financialSummary?.logisticsCostUsdMmbtu,
        deliveredCostUSD: activeFuelRes?.financialSummary?.deliveredCostUsdMmbtu,
        fleetRequired: activeFuelRes?.fleetRequired || 1,
        crf: activeFuelRes?.financialSummary?.crf,
        bogToEngineTon: activeFuelRes?.fuelPerTrip?.bogToEngineTon,
        forcedLngTon: activeFuelRes?.fuelPerTrip?.forcedLngTon,
        fuelNeedTotalTon: activeFuelRes?.fuelPerTrip?.fuelNeedTotalTon,
        naturalBogGenTon: activeFuelRes?.fuelPerTrip?.naturalBogGenTon,
        surplusBogTon: activeFuelRes?.fuelPerTrip?.surplusBogTon,
        backupMdoTon: activeFuelRes?.fuelPerTrip?.oilBackupTon,
        allowForcedLng: activeFuelRes?.allowForcedLng,
        cargoLossTon: activeFuelRes?.fuelPerTrip?.cargoLossTon,
        deliveredLngTon: activeFuelRes?.cargoPerTrip?.deliveredLngTon,
        rank: null,
        selectedStorageTotalM3: selected_storage_total,
        strategyComparison,
        selectedStrategy: winningKey,
        selectedStrategyName: winnerName,
        strategyReason: recommendationReason,
        notes: `Skenario valid & layak (${winnerName}). ${recommendationReason}`
      });

      globalScenarioId += 1;
      results.push({
        'No. Skenario': globalScenarioId,
        scenarioId: globalScenarioId,                 // <--- DATABASE KEY
        'Nama Kapal': vessel.name,
        'Rute': fullRoute.join(' - '),
        route: fullRoute.join(' - '),                 // <--- DATABASE KEY
        reuseCount: Math.floor(voyages_year),         // <--- DATABASE KEY (diambil dari utilitasi kapal)
        auditTrail: auditResultRisk.steps,           // <--- RINCIAN PERHITUNGAN AUDIT LENGKAP
        strategyComparison,
        selectedStrategy: winningKey,
        selectedStrategyName: winnerName,
        strategyReason: recommendationReason,
        
        'Total Jarak (NM)': totalDistance,
        'RTD': RTD,
        'RTD Operasional (hari)': winningKey === 'C' ? rtd_C : RTD,
        rtdOperationalDays: winningKey === 'C' ? rtd_C : RTD,
        'Demand LNG/day (m3)': demand_m3_day,
        'Nominal Capacity (m3)': nominal_capacity,
        'Kapasitas Kapal (m3)': kapasitas_kapal,
        'Speed (knot)': baseSailingTime > 0 ? totalDistance / baseSailingTime : vessel.speedKnot,
        'buffer day': buffer_day,
        'days_stock': days_stock,
        'voyages_year': voyages_year,
        'Utilitasi_Factor_LNGC': Utilitasi_Factor_LNGC,
        'Batas_Maksimum_Utilisasi_LNGC': Batas_Maksimum_Utilisasi_LNGC,
        'selected_storage Total': selected_storage_total,
        'fuel_voyage': fuel_voyage,
        'fuel_ballast': fuel_ballast,
        'fuel_berth': fuel_berth,
        'fuel_type': vessel.fuelType || (isPureBBM ? 'MDO' : 'LNG'),
        'engine_type_imo': vessel.engineTypeIMO || (vessel.propulsion === 'DFDE' ? 'Otto-MS' : 'Non-LNG'),
        'propulsion': vessel.propulsion || 'Mekanis',
        'is_pure_bbm': isPureBBM,
        'pilot_mdo_ton': fuel_pilot_mdo_ton,
        'cost_pilot_mdo': cost_pilot_mdo,
        'cost_lng': cost_lng,
        'cost_mdo_pure': cost_mdo_pure,
        'total_fuel_cost': total_fuel_cost,
        'lng_fuel_cost': total_fuel_cost,
        'port_cost': port_cost,
        'rent_cost': rent_cost,
        fuelAnalysis: activeFuelRes,
        'Engine Version': 'V2',
        'Allow Forced LNG': activeFuelRes.allowForcedLng,
        'Fuel Need Mesin (ton/trip)': activeFuelRes.fuelPerTrip.fuelNeedTotalTon,
        'BOG Generated (ton/trip)': activeFuelRes.fuelPerTrip.naturalBogGenTon,
        'Defisit LNG (ton/trip)': activeFuelRes.fuelPerTrip.defLngTon,
        'Surplus BOG (ton/trip)': activeFuelRes.fuelPerTrip.surplusBogTon,
        'Backup MDO (ton/trip)': activeFuelRes.fuelPerTrip.oilBackupTon,
        'MDO Cash (ton/trip)': activeFuelRes.fuelPerTrip.mdoCashTon,
        'Logistics Cost (USD/MMBTU)': activeFuelRes.financialSummary.logisticsCostUsdMmbtu,
        'Delivered Cost (USD/MMBTU)': activeFuelRes.financialSummary.deliveredCostUsdMmbtu,
        'Delivered LNG (ton/trip)': activeFuelRes.cargoPerTrip.deliveredLngTon,
        'Delivered MMBTU (trip)': activeFuelRes.cargoPerTrip.deliveredMmbruHhv,
        'Cargo Loss (ton/trip)': activeFuelRes.fuelPerTrip.cargoLossTon,
        'BOG to Engine (ton/trip)': activeFuelRes.fuelPerTrip.bogToEngineTon,
        'Forced LNG (ton/trip)': activeFuelRes.fuelPerTrip.forcedLngTon,
        'Pilot MDO (ton/trip)': activeFuelRes.fuelPerTrip.pilotMdoTon,
        'Fuel Cash (USD/trip)': activeFuelRes.fuelPerTrip.fuelCashUsd,
        'Fleet Required (Integer)': activeFuelRes.fleetRequired,
        'CRF': activeFuelRes.financialSummary.crf,
        'horizonDays': horizonDays,
        'charter_days': horizonDays,
        'Horizon (Hari)': horizonDays,
        'timeHorizon': input?.timeHorizon || params?.timeHorizon || undefined,
        terminalPolicy: {
          terminalId: termMaster.terminalId,
          terminalName: termMaster.name,
          status: termEval.status,
          description: termEval.description,
          minEnvelopeM3: termEval.minEnvelopeM3,
          maxEnvelopeM3: termEval.maxEnvelopeM3,
          loaMaxM: termEval.loaMaxM,
          draftMaxM: termEval.draftMaxM,
          berthDepthM: termEval.berthDepthM,
          capexTerminalUSD: capex_terminal_risked,
          opexSurchargePerTripUSD: terminalOpexSurchargePerTrip,
          opexSurchargeAnnualUSD: terminalOpexSurchargePerTrip * voyages_year,
          terminalLoadingRateM3H: terminalPumpRate,
          effectiveLoadingRateM3H: effLoadWithRisk,
        },
        'Total CAPEX (USD)': total_capex,
        'System CAPEX (USD)': total_capex,
        'System OPEX (USD/year)': total_opex,
        'System Cost (USD/MMBTU)': total_cost,
        'Terminal CAPEX (USD)': capex_terminal_risked,
        'Terminal OPEX (USD/year)': opex_term_winner,
        'Terminal Jetty CAPEX (USD)': capex_jetty_terminal,
        'Terminal Trestle CAPEX (USD)': capex_trestle_terminal,
        capex_jetty_terminal: capex_jetty_terminal,
        capex_trestle_terminal: capex_trestle_terminal,
        isCustomTerminal: isCustomTerm,
        'Location CAPEX (USD)': total_capex - capex_terminal_risked,
        'Location OPEX (USD/year)': opex_locs_winner,
        terminal_capex: capex_terminal_risked,
        terminal_opex: opex_term_winner,
        location_capex: total_capex - capex_terminal_risked,
        location_opex: opex_locs_winner,
        storage_per_location: storage_per_location,
        selected_storage: selected_storage_total,
        riskImpacts: {
          impact_capex_start,
          impact_capex_end,
          impact_opex_start,
          impact_opex_end,
          impact_port_dues,
        },

        'Total CAPEX (IDR)': total_capex * kursTarget,
        'Total CAPEX USD/MMBTU': capex_usd_mmbtu,
        'Total OPEX (USD/year)': total_opex,
        'Total OPEX (IDR/year)': total_opex * kursTarget,
        'Total OPEX (USD/MMBTU)': opex_usd_mmbtu,
        'Total Cost (USD/MMBTU)': total_cost,
        'Jetty CAPEX (USD)': total_jetty_capex,
        'Jetty CAPEX (IDR)': total_jetty_capex * kursTarget,
        'Jetty OPEX (USD/year)': total_jetty_capex * 0.05,
        'Trestle CAPEX (USD)': total_trestle_capex,
        'Trestle CAPEX (IDR)': total_trestle_capex * kursTarget,
        'Trestle OPEX (USD/year)': total_trestle_capex * 0.05,
        'Kurs (IDR/USD)': kursTarget,
        'Spokes': route.join(', '),
        'Draft (m)': parseFloat(vessel.draft),
        'Transfer Rate (m3/h)': vesselPumpRate,
        transferRateM3H: vesselPumpRate,
        vesselSpecs: vessel,
        waypoints: combinedWaypoints, // <-- KUNCI PENTING 2: Kirim Koordinat Jalur Laut agar peta bisa diklik!
        routeLegs: legs,             // <-- KUNCI PENTING: Data rute per-leg
        berthData: berthData,        // <-- KUNCI PENTING 3: Kirim Koordinat Sandar Kapal Aktual!
        weatherEnabled: isWeatherActive,
        portStaySummary,
        portCallsBreakdown,
        portCostBreakdown: {
          gt: portDetailMeta?.gt ?? vessel.gt ?? null,
          kursPelabuhan: portDetailMeta?.kurs ?? 14500,
          faktorInflasiPelabuhan: parseFloat((portDetailMeta?.faktorInflasi ?? inflationFactor).toFixed(4)),
          loadingHoursPerCall: parseFloat((portDetailMeta?.loadingHours ?? effectivePortLoadingHours).toFixed(2)),
          numPortCalls,
          jasaLabuhPerCall: parseFloat(((portDetailMeta?.jasaLabuh || 0) * (1 + impact_port_dues)).toFixed(2)),
          jasaTambatPerCall: parseFloat(((portDetailMeta?.jasaTambat || 0) * (1 + impact_port_dues)).toFixed(2)),
          jasaPanduPerCall: parseFloat(((portDetailMeta?.jasaPandu || 0) * (1 + impact_port_dues)).toFixed(2)),
          ltpPerCall: parseFloat(((portLTP || 0) * (1 + impact_port_dues)).toFixed(2)),
          jasaTundaPerCall: parseFloat(((portDetailMeta?.jasaTunda ?? portDelay ?? 0) * (1 + impact_port_dues)).toFixed(2)),
          tarifPerCall: parseFloat((((portLTP || 0) + (portDelay || 0)) * (1 + impact_port_dues)).toFixed(2)),
          terminalSurchargePerTrip: parseFloat((terminalOpexSurchargePerTrip || 0).toFixed(2)),
          portCostPerTrip: parseFloat((portCostPerTrip || 0).toFixed(2)),
          portCostPeriod: parseFloat((port_cost || 0).toFixed(2)),
          riskImpactPct: parseFloat((impact_port_dues * 100).toFixed(1)),
        },
        facilityCostBreakdown: {
          capexDarat: Math.round(total_darat_capex_risk_A),
          capexLautSpoke: Math.round(total_marine_capex_risk),
          capexTerminal: Math.round(capex_terminal_risked),
          opexDarat3Pct: Math.round(op_darat_risk_A),
          opexLaut5Pct: Math.round(op_marine_locs_risk),
          opexTerminal5Pct: Math.round(op_term_risk),
          inflationBase2022Factor: parseFloat(inflationFactor.toFixed(4)),
          opexAnnualized365: Math.round(total_opex * (365 / Math.max(1, horizonDays))),
        },
        totalPortStayHours: totalLoadingTime,
        sailingHours: sailingTime,
        totalRotationHours: totalTimeHour,
      });
      vesselFeasible = true;
    }

    if (vesselFeasible) {
      feasibleVesselCount += 1;
      if (firstFeasibleIndex === -1) firstFeasibleIndex = i;
    }
  }

  // Tambahkan seluruh sisa kapal di armada yang tidak dievaluasi karena look-ahead cutoff
  for (const vCheck of vesselAdj) {
    if (!vesselEvaluations.some(e => e.vesselName === vCheck.name)) {
      vesselEvaluations.push({
        no: vesselEvaluations.length + 1,
        vesselName: vCheck.name,
        fuelType: vCheck.fuelType || (vCheck.propulsion === 'DFDE' ? 'LNG (Dual Fuel)' : 'MDO (BBM)'),
        propulsion: vCheck.propulsion || 'Mekanis',
        capacityM3: vCheck.capacityM3,
        draftM: vCheck.draft || null,
        speedKnot: vCheck.speedKnot,
        route: selectedLocations.join(' - '),
        rtdDays: null,
        nominalCapacityM3: null,
        marginM3: null,
        utilizationPct: null,
        maxUtilizationPct: Batas_Maksimum_Utilisasi_LNGC,
        status: `CUTOFF LOOK-AHEAD (≥${effectiveLookAheadTarget} Layak)`,
        statusCategory: 'CUTOFF',
        totalCapexUSD: null,
        totalOpexUSD: null,
        unitCostUSD: null,
        rank: '-',
        notes: `Tidak diuji karena target minimal ${effectiveLookAheadTarget} kapal layak sudah terpenuhi (atau batas pengaman +${effectiveLookAheadGap} kapal).`
      });
    }
  }

  results.sort((a, b) => {
    const costDiff = a['Total Cost (USD/MMBTU)'] - b['Total Cost (USD/MMBTU)'];
    if (Math.abs(costDiff) > 1e-4) return costDiff;
    // Tie-breaker 1: Prioritas ketahanan stok (layani lokasi demand lebih kritis/besar lebih dahulu)
    const aFirstLoc = a.Spokes ? a.Spokes.split(',')[0].trim() : '';
    const bFirstLoc = b.Spokes ? b.Spokes.split(',')[0].trim() : '';
    const demA = demandBBTUD[aFirstLoc] || 0;
    const demB = demandBBTUD[bFirstLoc] || 0;
    if (demB !== demA) return demB - demA;
    // Tie-breaker 2: RTD lebih singkat
    return (a['RTD'] || 0) - (b['RTD'] || 0);
  });

  // Update peringkat skenario pemenang
  results.forEach((sc, idx) => {
    const matched = vesselEvaluations.find(e => e.vesselName === sc['Nama Kapal'] && e.statusCategory === 'PASS');
    if (matched && !matched.rank) {
      matched.rank = idx === 0 ? 'Juara 1 (Terpilih)' : `Peringkat #${idx + 1}`;
    }
  });

  addLog('Perangkingan Skenario (Risk)', 'INFO', `Mengurutkan ${results.length} skenario layak berdasarkan Total Unit Cost ($/MMBTU) terendah.`);
  if (results.length > 0) {
    addLog('End Engine (Risk)', 'SUCCESS', `Optimasi Selesai! Skenario Rekomendasi Terpilih: Kapal ${results[0]['Nama Kapal']} (${results[0]['Kapasitas Kapal (m3)']} m³) dengan Unit Cost $${Number(results[0]['Total Cost (USD/MMBTU)']).toFixed(4)}/MMBTU.`);
  } else {
    addLog('End Engine (Risk)', 'WARN', 'Optimasi Selesai: Tidak ditemukan armada kapal yang lolos seluruh kriteria kelayakan.');
  }

  const finalResults = limitRows(results, resultLimit);
  finalResults.vesselEvaluations = vesselEvaluations;
  finalResults.engineTerminalLogs = engineTerminalLogs;
  return finalResults;
}

function mapLegacyTwoVesselAliasFields(k, idx) {
  const n = idx + 1;
  return {
    [`V${n}_waypoints`]: k['waypoints'],
    [`Rute Kapal ${n}`]: k['Rute'],
    [`route${n}`]: k['Rute'],
    [`reuseCount${n}`]: Math.floor(k['voyages_year'] || 0),
    [`Total Jarak Kapal ${n} (NM)`]: k['Total Jarak (NM)'],
    [`RTD Kapal ${n}`]: k['RTD'],
    [`Demand LNG/day Kapal ${n} (m3)`]: k['Demand LNG/day (m3)'],
    [`Nominal Capacity Kapal ${n} (m3)`]: k['Nominal Capacity (m3)'],
    [`Speed Kapal ${n} (knot)`]: k['Speed (knot)'],
    [`buffer day Kapal ${n}`]: k['buffer day'],
    [`days_stock Kapal ${n}`]: k['days_stock'],
    [`voyages_year Kapal ${n}`]: k['voyages_year'],
    [`Utilitasi_Factor_LNGC Kapal ${n}`]: k['Utilitasi_Factor_LNGC'],
    [`Batas_Maksimum_Utilisasi_LNGC Kapal ${n}`]: k['Batas_Maksimum_Utilisasi_LNGC'],
    [`selected_storage Total Kapal ${n}`]: k['selected_storage Total'],
    [`fuel_voyage Kapal ${n}`]: k['fuel_voyage'],
    [`fuel_ballast Kapal ${n}`]: k['fuel_ballast'],
    [`fuel_berth Kapal ${n}`]: k['fuel_berth'],
    [`fuel_type Kapal ${n}`]: k['fuel_type'],
    [`engine_type_imo Kapal ${n}`]: k['engine_type_imo'],
    [`pilot_mdo_ton Kapal ${n}`]: k['pilot_mdo_ton'],
    [`cost_pilot_mdo Kapal ${n}`]: k['cost_pilot_mdo'],
    [`cost_lng Kapal ${n}`]: k['cost_lng'],
    [`cost_mdo_pure Kapal ${n}`]: k['cost_mdo_pure'],
    [`total_fuel_cost Kapal ${n}`]: k['total_fuel_cost'],
    [`lng_fuel_cost Kapal ${n}`]: k['lng_fuel_cost'],
    [`port_cost Kapal ${n}`]: k['port_cost'],
    [`rent_cost Kapal ${n}`]: k['rent_cost'],
    [`CAPEX Kapal ${n}`]: k['Total CAPEX (USD)'],
    [`CAPEX USD/MMBTU Kapal ${n}`]: k['Total CAPEX USD/MMBTU'],
    [`OPEX Kapal ${n}`]: k['Total OPEX (USD/year)'],
    [`Total OPEX (USD/MMBTU) Kapal ${n}`]: k['Total OPEX (USD/MMBTU)'],
    [`Cost Kapal ${n}`]: k['Total Cost (USD/MMBTU)'],
    [`Spokes Kapal ${n}`]: k['Spokes'],
  };
}

/**
 * Core solver bersama untuk model 2-kapal legacy (No-Risk & Risk).
 * Mempass numVessels: 2 agar Terminal CAPEX tidak ter-double-count, serta menyusun fuelAnalysis & strategyComparison utuh.
 */
async function runTwoVesselProbabilityCore(input, { isRisk = false } = {}) {
  const {
    vessels, routes, oru, terminal, selectedLocations, demandBBTUD,
    params, inflationFactor, riskDB,
    enforceSameVessel = true,
    vesselNames,
    geoMap,
    spatialDistances,
    weatherCacheByZone,
    spatialWaypointsMap,
    maxJettyM,
    method = 'milk-run',
  } = input;

  const n = Array.isArray(selectedLocations) ? selectedLocations.length : 0;
  if (n < 2) {
    return { kapal_1: [], kapal_2: [], total: [] };
  }

  const Pyears = params.Penyaluran || 20;
  const horizonDays = resolveHorizonDays(input);
  const totalDemandBBTUD = Object.values(demandBBTUD).reduce((a, b) => a + b, 0);
  const singleRunner = isRisk ? runSupplyChainModelRisk : runSupplyChainModel;
  const total = [];
  const seen = new Set();
  let globalScenarioId = 0;

  for (let n1 = 1; n1 <= n - 1; n1++) {
    for (const comb of combinations(selectedLocations, n1)) {
      const loc_k1 = comb.slice().sort();
      const loc_k2 = selectedLocations.filter(l => !loc_k1.includes(l)).sort();
      const key = JSON.stringify([loc_k1, loc_k2]);
      if (seen.has(key)) continue;
      seen.add(key);

      const demand_k1 = Object.fromEntries(loc_k1.map(k => [k, demandBBTUD[k]]));
      const demand_k2 = Object.fromEntries(loc_k2.map(k => [k, demandBBTUD[k]]));

      const lookAheadOpts = enforceSameVessel
        ? { lookAheadTarget: 6, lookAheadMaxGap: 12 }
        : { lookAheadTarget: 4, lookAheadMaxGap: 10 };

      const df1 = await singleRunner({
        vessels, routes, oru, terminal,
        selectedLocations: loc_k1, demandBBTUD: demand_k1,
        params, inflationFactor, riskDB, geoMap,
        spatialDistances, weatherCacheByZone, spatialWaypointsMap,
        numVessels: 2, maxJettyM, method,
        ...lookAheadOpts,
      });
      const df2 = await singleRunner({
        vessels, routes, oru, terminal,
        selectedLocations: loc_k2, demandBBTUD: demand_k2,
        params, inflationFactor, riskDB, geoMap,
        spatialDistances, weatherCacheByZone, spatialWaypointsMap,
        numVessels: 2, maxJettyM, method,
        ...lookAheadOpts,
      });

      if (!df1.length || !df2.length) continue;
      const label = `${loc_k1.length}:${loc_k2.length}`;

      for (const k1 of df1) {
        for (const k2 of df2) {
          if (Array.isArray(vesselNames) && vesselNames.length === 2) {
            if (k1['Nama Kapal'] !== vesselNames[0] || k2['Nama Kapal'] !== vesselNames[1]) continue;
          } else if (enforceSameVessel) {
            if (k1['Nama Kapal'] !== k2['Nama Kapal'] || k1['Kapasitas Kapal (m3)'] !== k2['Kapasitas Kapal (m3)']) continue;
          }

          globalScenarioId += 1;
          const comboRow = buildMultiVesselComboRow({
            kapalCombo: [k1, k2],
            partition: [loc_k1, loc_k2],
            numVessels: 2,
            horizonDays,
            Pyears,
            totalDemandBBTUD,
            params,
            globalScenarioId,
            modeDesc: isRisk ? 'Twin Vessel Risk Model' : 'Twin Vessel Model',
          });

          total.push({
            ...comboRow,
            'Probability': label,
            probability: label,
            ...mapLegacyTwoVesselAliasFields(k1, 0),
            ...mapLegacyTwoVesselAliasFields(k2, 1),
          });
        }
      }
    }
  }

  total.sort((a, b) => a['System Cost (USD/MMBTU)'] - b['System Cost (USD/MMBTU)']);
  const topTotal = total.slice(0, 20);
  topTotal.forEach((t, idx) => { t['No. Skenario'] = idx + 1; });

  const buildVesselSlice = (kIdx) => topTotal.map(t => ({
    'No. Skenario': t['No. Skenario'],
    'Probability': t['Probability'],
    'Nama Kapal': t[`V${kIdx}_Nama Kapal`] || t['Nama Kapal'],
    'Rute': t[`Rute Kapal ${kIdx}`],
    'Total Jarak (NM)': t[`Total Jarak Kapal ${kIdx} (NM)`],
    'RTD': t[`RTD Kapal ${kIdx}`],
    'Demand LNG/day (m3)': t[`Demand LNG/day Kapal ${kIdx} (m3)`],
    'Nominal Capacity (m3)': t[`Nominal Capacity Kapal ${kIdx} (m3)`],
    'Kapasitas Kapal (m3)': t['Kapasitas Kapal (m3)'],
    'Speed (knot)': t[`Speed Kapal ${kIdx} (knot)`],
    'buffer day': t[`buffer day Kapal ${kIdx}`],
    'days_stock': t[`days_stock Kapal ${kIdx}`],
    'voyages_year': t[`voyages_year Kapal ${kIdx}`],
    'Utilitasi_Factor_LNGC': t[`Utilitasi_Factor_LNGC Kapal ${kIdx}`],
    'Batas_Maksimum_Utilisasi_LNGC': t[`Batas_Maksimum_Utilisasi_LNGC Kapal ${kIdx}`],
    'selected_storage Total': t[`selected_storage Total Kapal ${kIdx}`],
    'fuel_voyage': t[`fuel_voyage Kapal ${kIdx}`],
    'fuel_ballast': t[`fuel_ballast Kapal ${kIdx}`],
    'fuel_berth': t[`fuel_berth Kapal ${kIdx}`],
    'fuel_type': t[`fuel_type Kapal ${kIdx}`],
    'engine_type_imo': t[`engine_type_imo Kapal ${kIdx}`],
    'pilot_mdo_ton': t[`pilot_mdo_ton Kapal ${kIdx}`],
    'cost_pilot_mdo': t[`cost_pilot_mdo Kapal ${kIdx}`],
    'cost_lng': t[`cost_lng Kapal ${kIdx}`],
    'cost_mdo_pure': t[`cost_mdo_pure Kapal ${kIdx}`],
    'total_fuel_cost': t[`total_fuel_cost Kapal ${kIdx}`],
    'lng_fuel_cost': t[`lng_fuel_cost Kapal ${kIdx}`],
    'port_cost': t[`port_cost Kapal ${kIdx}`],
    'rent_cost': t[`rent_cost Kapal ${kIdx}`],
    'Total CAPEX (USD)': t[`CAPEX Kapal ${kIdx}`],
    'Total CAPEX USD/MMBTU': t[`CAPEX USD/MMBTU Kapal ${kIdx}`],
    'Total OPEX (USD/year)': t[`OPEX Kapal ${kIdx}`],
    'Total OPEX (USD/MMBTU)': t[`Total OPEX (USD/MMBTU) Kapal ${kIdx}`],
    'Total Cost (USD/MMBTU)': t[`Cost Kapal ${kIdx}`],
    'Spokes': t[`Spokes Kapal ${kIdx}`],
  }));

  return { kapal_1: buildVesselSlice(1), kapal_2: buildVesselSlice(2), total: topTotal };
}

// Twin vessel probability model (No-Risk)
async function runTwoVesselProbabilityModel(input) {
  return runTwoVesselProbabilityCore(input, { isRisk: false });
}

// Twin vessel probability model (RISK)
async function runTwoVesselProbabilityModelRisk(input) {
  return runTwoVesselProbabilityCore(input, { isRisk: true });
}

/**
 * Exact Stirling number of the second kind S(n, k) as BigInt in O(n*k).
 */
function countStirlingPartitions(n, k) {
  if (k < 1 || k > n) return 0n;
  const cache = new Map();
  function ways(r, g, m) {
    if (r < m || m < 0) return 0n;
    if (r === 0) return m === 0 ? 1n : 0n;
    const key = `${r}|${g}|${m}`;
    if (cache.has(key)) return cache.get(key);
    let total = 0n;
    if (m > 0) total += ways(r - 1, g + 1, m - 1);
    if (g > 0) total += BigInt(g) * ways(r - 1, g, m);
    cache.set(key, total);
    return total;
  }
  return ways(n, 0, k);
}

/**
 * Lazy, constant-memory partition generator yielding the exact same canonical sequence
 * as `generatePartitions(collection, numSubsets)`.
 * Supports O(n*k) instant jump to `skipCount` (BigInt/number) for seamless checkpoint resume.
 */
function* generatePartitionsGenerator(collection, numSubsets, skipCount = 0n) {
  const arr = Array.isArray(collection) ? collection.slice() : [];
  const n = arr.length;
  if (numSubsets < 1 || numSubsets > n) return;

  const memo = new Map();
  function ways(r, g, m) {
    if (r < m || m < 0) return 0n;
    if (r === 0) return m === 0 ? 1n : 0n;
    const key = `${r}|${g}|${m}`;
    if (memo.has(key)) return memo.get(key);
    let total = 0n;
    if (m > 0) total += ways(r - 1, g + 1, m - 1);
    if (g > 0) total += BigInt(g) * ways(r - 1, g, m);
    memo.set(key, total);
    return total;
  }

  let skip = typeof skipCount === 'bigint' ? skipCount : BigInt(Math.max(0, Math.floor(Number(skipCount) || 0)));
  const totalWays = ways(n, 0, numSubsets);
  if (skip >= totalWays) return;

  function* helper(index, current) {
    const r = n - index;
    const m = numSubsets - current.length;
    if (r < m || m < 0) return;
    if (index === n) {
      if (current.length === numSubsets && current.every(g => g.length > 0)) {
        if (skip > 0n) {
          skip -= 1n;
          return;
        }
        yield current.map(g => g.slice());
      }
      return;
    }

    const item = arr[index];
    if (current.length < numSubsets) {
      const openBranchWays = ways(r - 1, current.length + 1, m - 1);
      if (skip >= openBranchWays) {
        skip -= openBranchWays;
      } else {
        current.push([item]);
        yield* helper(index + 1, current);
        current.pop();
      }
    }

    const existingBranchWays = ways(r - 1, current.length, m);
    for (let i = 0; i < current.length; i++) {
      if (skip >= existingBranchWays) {
        skip -= existingBranchWays;
        continue;
      }
      current[i].push(item);
      yield* helper(index + 1, current);
      current[i].pop();
    }
  }

  yield* helper(0, []);
}

// Legacy array wrapper preserved for compatibility (delegates to lazy generator)
function generatePartitions(collection, numSubsets) {
  return Array.from(generatePartitionsGenerator(collection, numSubsets, 0n));
}

class BoundedLruCache {
  constructor(maxSize = 400) {
    this.maxSize = maxSize;
    this.map = new Map();
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }
  set(key, val) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, val);
    while (this.map.size > this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      this.map.delete(oldestKey);
    }
  }
  get size() {
    return this.map.size;
  }
}

function stripHeavyWeatherForSubsetCache(df) {
  if (!Array.isArray(df)) return df;
  return df.map(row => {
    if (!row || typeof row !== 'object') return row;
    const copy = { ...row };
    if (Array.isArray(copy.routeLegs)) {
      copy.routeLegs = copy.routeLegs.map(leg => {
        if (!leg || typeof leg !== 'object' || !leg.fullWeatherCells) return leg;
        const { fullWeatherCells, ...rest } = leg;
        return rest;
      });
    }
    return copy;
  });
}

function compactEvalMapInPlace(evalMap, maxAllowed = 1200, targetKeep = 600) {
  if (!evalMap || evalMap.size <= maxAllowed) return;
  const compacted = compactVesselEvaluationsList(Array.from(evalMap.values()), { maxEntries: targetKeep });
  evalMap.clear();
  for (const ev of compacted) {
    const key = `${ev.vesselName || ''}|${ev.capacityM3 || 0}|${ev.route || ''}`;
    evalMap.set(key, ev);
  }
}

function compactComboItemForCheckpoint(item) {
  if (!item || typeof item !== 'object') return item;
  const out = {
    row: compactSingleRowNoCatalog(item.row, { stripFullWeather: true }),
    partition: item.partition,
  };
  if (Array.isArray(item.kapalCombo)) {
    out.kapalCombo = item.kapalCombo.map(k => compactSingleRowNoCatalog(k, { stripFullWeather: true }));
  }
  if (Array.isArray(item.feederCombo)) {
    out.feederCombo = item.feederCombo.map(f => compactSingleRowNoCatalog(f, { stripFullWeather: true }));
  }
  if (item.rm) {
    out.rm = compactSingleRowNoCatalog(item.rm, { stripFullWeather: true });
  }
  return out;
}

function yieldToEventLoop() {
  return new Promise(resolve => setImmediate(resolve));
}

// NEW: Hub & Spoke 2-vessel RISK engine (port dari Python cabang HUB & SPOKE, num_v=2)
async function runHubSpokeTwoVesselModelRisk(input) {
  return runHubSpokeNVesselModelRisk({ ...input, numFeeders: 2 });
}

async function runHubSpokeSingleModel(input) {
  const emptyRiskDB = {
    P1_Biaya_Operasi: {}, P2_Durasi: {}, P3_Biaya_Investasi: {},
    P4_Panjang_Jalur: {}, P5_Kecepatan_Kapal: {},
  };
  return runHubSpokeSingleModelRisk({ ...input, riskDB: emptyRiskDB });
}

/**
 * Hub & Spoke, 1 feeder, WITH RISK
 * Python CABANG 2: HUB & SPOKE with num_v=1
 * For each hub (each demand location):
 * - Mother: terminal -> hub -> terminal
 * - Feeder: hub -> all remaining spokes -> hub
 */
async function runHubSpokeSingleModelRisk(input) {
  return runHubSpokeNVesselModelRisk({ ...input, numFeeders: 1 });
}

/**
 * Hub & Spoke, 2 kapal, NO-RISK
 */
async function runHubSpokeTwoVesselModel(input) {
  const emptyRiskDB = {
    P1_Biaya_Operasi: {}, P2_Durasi: {}, P3_Biaya_Investasi: {},
    P4_Panjang_Jalur: {}, P5_Kecepatan_Kapal: {},
  };
  return runHubSpokeNVesselModelRisk({ ...input, numFeeders: 2, riskDB: emptyRiskDB });
}

function buildMultiVesselComboRow({
  kapalCombo,
  partition,
  numVessels,
  horizonDays,
  Pyears,
  totalDemandBBTUD,
  params,
  globalScenarioId,
  modeDesc = 'Multi-Vessel',
}) {
  const c_usd = kapalCombo.reduce((sum, k) => sum + (Number(k['Total CAPEX (USD)']) || 0), 0);
  const sysOpexA = kapalCombo.reduce((sum, k) => sum + Number(k.strategyComparison?.strategyA?.opex_usd ?? k['Total OPEX (USD/year)'] ?? 0), 0);
  const sysOpexC = kapalCombo.reduce((sum, k) => sum + Number(k.strategyComparison?.strategyC?.opex_usd ?? k.strategyComparison?.strategyA?.opex_usd ?? k['Total OPEX (USD/year)'] ?? 0), 0);

  const annualDays = Number(horizonDays) || 365.0;
  const contractMmbtu = totalDemandBBTUD * 1000.0 * 365.0 * Pyears;
  const annualMmbtu = totalDemandBBTUD * 1000.0 * annualDays;
  const unitCapex = contractMmbtu > 0 ? (c_usd / contractMmbtu) : 0;
  const unitOpexA = annualMmbtu > 0 ? (sysOpexA / annualMmbtu) : 0;
  const unitOpexC = annualMmbtu > 0 ? (sysOpexC / annualMmbtu) : 0;
  const sysCostA = unitCapex + unitOpexA;
  const sysCostC = unitCapex + unitOpexC;

  let sysCargoA = 0, sysCargoC = 0, sysStorageA = 0, sysStorageC = 0;
  let sysVoyagesA = 0, sysVoyagesC = 0, sysFuelA = 0, sysFuelC = 0;
  const vesselStrategies = [];

  for (let i = 0; i < numVessels; i++) {
    const k = kapalCombo[i];
    const kComp = k.strategyComparison || {};
    const kA = kComp.strategyA || kComp.strategy1 || {};
    const kC = kComp.strategyC || kComp.strategy2 || {};

    const cA = Number(kA.cargo_per_trip_m3 || (k['Kapasitas Kapal (m3)'] || 0) * 0.65 || 0);
    const cC = Number(kC.cargo_per_trip_m3 || kA.cargo_per_trip_m3 || cA);
    sysCargoA += cA;
    sysCargoC += cC;

    const sA = Number(kA.storage_total_m3 || k['selected_storage Total'] || 0);
    const sC = Number(kC.storage_total_m3 || sA);
    sysStorageA += sA;
    sysStorageC += sC;

    const vA = Number(kA.voyages || k['voyages_year'] || 12);
    const vC = Number(kC.voyages || vA);
    sysVoyagesA += vA;
    sysVoyagesC += vC;

    const fA = Number(kA.total_fuel_cost || k['total_fuel_cost'] || k['lng_fuel_cost'] || 0);
    const fC = Number(kC.total_fuel_cost || fA);
    sysFuelA += fA;
    sysFuelC += fC;

    vesselStrategies.push({
      vesselIndex: i + 1,
      vesselName: k['Nama Kapal'],
      capacityM3: k['Kapasitas Kapal (m3)'],
      spokes: partition[i],
      route: k['Rute'] || partition[i].join(', '),
      strategyComparison: kComp,
      selectedStrategy: k.selectedStrategy || kComp.selected || 'A',
      selectedStrategyName: k.selectedStrategyName || kComp.winnerName || 'Strategi 1 (Lean RTD - Capex Saver)',
      reason: k.strategyReason || kComp.recommendationReason || kComp.reason || '-',
      cargo1: cA,
      cargo2: cC,
      voyages1: vA,
      voyages2: vC,
      fuelCost1: fA,
      fuelCost2: fC,
      cost1: Number(kA.total_cost_usd_mmbtu || k['Total Cost (USD/MMBTU)'] || 0),
      cost2: Number(kC.total_cost_usd_mmbtu || kA.total_cost_usd_mmbtu || k['Total Cost (USD/MMBTU)'] || 0),
    });
  }

  let winningKey = 'A';
  let winnerName = 'Strategi 1 (Lean RTD - Capex Saver)';
  let recommendationReason = '';

  if (sysCostC < sysCostA - 0.00001 && sysCargoC > sysCargoA * 1.02) {
    winningKey = 'C';
    winnerName = 'Strategi 2 (Optimal Existing-Tank - Trip & Fuel Saver)';
    recommendationReason = `Strategi 2 terpilih untuk armada gabungan (${numVessels} kapal): Muatan kargo armada dioptimalkan ke kapasitas tangki eksisting tanpa ekspansi CAPEX tangki baru. Total frekuensi pelayaran terpangkas (${sysVoyagesA.toFixed(1)} -> ${sysVoyagesC.toFixed(1)} trip/${annualDays >= 365 ? 'tahun' : `${annualDays} hari`}), memangkas biaya pelabuhan & BBM ke $${sysCostC.toFixed(4)}/MMBTU.`;
  } else {
    winningKey = 'A';
    winnerName = 'Strategi 1 (Lean RTD - Capex Saver)';
    recommendationReason = `Strategi 1 terpilih untuk armada gabungan (${numVessels} kapal): Sizing tangki darat modular pas-pasan siklus RTD memberikan kombinasi investasi modal awal terendah ($${sysCostA.toFixed(4)}/MMBTU).`;
  }

  const minCost = winningKey === 'C' ? sysCostC : sysCostA;
  const o_usd_year = winningKey === 'C' ? sysOpexC : sysOpexA;
  const activeFuelAnnual = winningKey === 'C' ? sysFuelC : sysFuelA;
  const activeVoyagesTotal = winningKey === 'C' ? sysVoyagesC : sysVoyagesA;

  const discRate = params.discount_rate != null ? Number(params.discount_rate) : 0.10;
  const crfVal = calculateCRF(discRate, Pyears);
  const annualCapexCRF = c_usd * crfVal;
  const crfLogisticsCost = annualMmbtu > 0 ? (((annualCapexCRF * (annualDays / 365)) + o_usd_year) / annualMmbtu) : minCost;
  const sysLogisticsCost = minCost;

  const totLoadedLngPurchase = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.financialSummary?.loadedLngPurchasePeriodUsd || 0), 0);
  const totDeliveredMmbtuPeriod = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.financialSummary?.totalDeliveredMmbruPeriod || 0), 0);
  const rawHargaLng = Number(params.harga_lng) || 350.0;
  const mmbtuPerTonLng = (54.0 * 1000) / 1055.056;
  const fallbackMolPrice = rawHargaLng > 50 ? (rawHargaLng / mmbtuPerTonLng) : rawHargaLng;
  const effectiveMolPrice = totDeliveredMmbtuPeriod > 0 ? (totLoadedLngPurchase / totDeliveredMmbtuPeriod) : fallbackMolPrice;
  const sysDeliveredCost = sysLogisticsCost + effectiveMolPrice;

  const totLoadedLngTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.loadedLngTon || 0), 0);
  const totDeliveredLngTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Delivered LNG (ton/trip)'] || k.fuelAnalysis?.cargoPerTrip?.deliveredLngTon || 0), 0);
  const totDeliveredMmbtuTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Delivered MMBTU (trip)'] || k.fuelAnalysis?.cargoPerTrip?.deliveredMmbruHhv || 0), 0);
  const totCargoLossTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Cargo Loss (ton/trip)'] || k.fuelAnalysis?.fuelPerTrip?.cargoLossTon || 0), 0);
  const totMdoEqTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.fuelPerTrip?.fuelNeedTotalTon ?? k.fuelAnalysis?.fuelPerTrip?.mdoEqDemandTon ?? 0), 0);
  const totUsefulGJTrip = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.fuelPerTrip?.usefulEnergyGJ || 0), 0);
  const totNbogGenTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.fuelPerTrip?.naturalBogGenTon || 0), 0);
  const totDefLngTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Defisit LNG (ton/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.defLngTon ?? 0), 0);
  const totSurplusBogTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Surplus BOG (ton/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.surplusBogTon ?? 0), 0);
  const totPilotMdoTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Pilot MDO (ton/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.pilotMdoTon ?? 0), 0);
  const totBogToEngineTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['BOG to Engine (ton/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.bogToEngineTon ?? 0), 0);
  const totForcedLngTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Forced LNG (ton/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.forcedLngTon ?? 0), 0);
  const totOilBackupTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['Backup MDO (ton/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.oilBackupTon ?? 0), 0);
  const totMdoCashTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k['MDO Cash (ton/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.mdoCashTon ?? 0), 0);
  const totReliqTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.fuelPerTrip?.reliqTon ?? 0), 0);
  const totGcuTonTrip = kapalCombo.reduce((acc, k) => acc + Number(k.fuelAnalysis?.fuelPerTrip?.gcuTon ?? 0), 0);
  const totFleetReq = kapalCombo.reduce((acc, k) => acc + Number(k['Fleet Required (Integer)'] || k.fuelAnalysis?.fleetRequired || 1), 0);
  const multiTripFuelCash = kapalCombo.reduce((acc, k) => acc + Number(k['Fuel Cash (USD/trip)'] ?? k.fuelAnalysis?.fuelPerTrip?.fuelCashUsd ?? 0), 0);
  const multiAnnualFuelCash = kapalCombo.reduce((acc, k) => acc + Number(k['total_fuel_cost'] || k['lng_fuel_cost'] || 0), 0);

  const aggPhaseResults = aggregatePhaseResults(kapalCombo);

  const isAllPureOil = kapalCombo.every(k => Boolean(k['is_pure_bbm'] || k.fuelAnalysis?.engineMode === 'OIL'));
  const allowForcedFlag = kapalCombo.some(k => k.fuelAnalysis?.allowForcedLng !== false);
  const sysFuelAnalysis = {
    engineVersion: 'V2',
    allowForcedLng: allowForcedFlag,
    engineMode: kapalCombo.map((k, idx) => `V${idx + 1}: ${k.fuelAnalysis?.engineTypeV2 || k.fuelAnalysis?.engineMode || 'Non-LNG'}`).join(' | '),
    description: `${modeDesc} (${numVessels} Kapal | BBM Engine V2)`,
    isDualFuel: !isAllPureOil && kapalCombo.some(k => k.fuelAnalysis?.isDualFuel),
    loadedLngTon: totLoadedLngTonTrip,
    tripsPeriod: Math.round(activeVoyagesTotal),
    financialSummary: {
      crf: crfVal,
      annualCapexUsd: annualCapexCRF,
      annualOpexUsd: o_usd_year,
      totalAnnualCostUsd: annualCapexCRF + o_usd_year,
      annualDeliveredMmbtu: annualMmbtu,
      totalDeliveredMmbruPeriod: totDeliveredMmbtuPeriod || annualMmbtu,
      logisticsCostUsdMmbtu: sysLogisticsCost,
      crfLogisticsCostUsdMmbtu: crfLogisticsCost,
      deliveredCostUsdMmbtu: sysDeliveredCost,
      annualFuelCashUsd: multiAnnualFuelCash,
      fuelCashPeriodUsd: multiAnnualFuelCash,
      charterCostPeriodUsd: kapalCombo.reduce((acc, k) => acc + Number(k['rent_cost'] || 0), 0),
      portCostPeriodUsd: kapalCombo.reduce((acc, k) => acc + Number(k['port_cost'] || 0), 0),
      shoreOpexPeriodUsd: kapalCombo.reduce((acc, k) => acc + Number(k['Location OPEX (USD/year)'] || k.location_opex || 0) + Number(k['Terminal OPEX (USD/year)'] || k.terminal_opex || 0), 0),
    },
    cargoPerTrip: {
      loadedLngTon: totLoadedLngTonTrip,
      deliveredLngTon: totDeliveredLngTonTrip,
      deliveredMmbruHhv: totDeliveredMmbtuTrip,
    },
    fuelPerTrip: {
      fuelNeedTotalTon: totMdoEqTonTrip,
      mdoEqDemandTon: totMdoEqTonTrip,
      usefulEnergyGJ: totUsefulGJTrip,
      naturalBogGenTon: totNbogGenTonTrip,
      pilotMdoTon: totPilotMdoTonTrip,
      bogToEngineTon: totBogToEngineTonTrip,
      defLngTon: totDefLngTonTrip,
      surplusBogTon: totSurplusBogTonTrip,
      forcedLngTon: totForcedLngTonTrip,
      oilBackupTon: totOilBackupTonTrip,
      mdoCashTon: totMdoCashTonTrip,
      reliqTon: totReliqTonTrip,
      gcuTon: totGcuTonTrip,
      unroutedBogTon: totSurplusBogTonTrip,
      cargoLossTon: totCargoLossTonTrip,
      fuelCashUsd: multiTripFuelCash,
    },
    phaseResults: aggPhaseResults,
    annualFuelCashUsd: multiAnnualFuelCash,
    fleetMetrics: {
      requiredFleetSize: totFleetReq,
      requiredTrips: Math.round(activeVoyagesTotal),
    },
    fleetRequired: totFleetReq,
    vessels: kapalCombo.map(k => k.fuelAnalysis),
  };

  const allVesselNames = kapalCombo.map(k => k['Nama Kapal']);
  const isFleetHomogeneous = allVesselNames.every(name => name === allVesselNames[0]);
  const combinedFleetName = isFleetHomogeneous
    ? `${numVessels}x ${allVesselNames[0]}`
    : allVesselNames.map((name, idx) => `[K${idx + 1}] ${name}`).join(' + ');

  const combinedRoute = kapalCombo.map((k, idx) => `[K${idx + 1}] ${k['Rute'] || partition[idx].join(' ➔ ')}`).join(' | ');

  const totTermCapex = kapalCombo.reduce((acc, k) => acc + (k['Terminal CAPEX (USD)'] || k.terminal_capex || 0), 0);
  const totTermOpex = kapalCombo.reduce((acc, k) => acc + (k['Terminal OPEX (USD/year)'] || k.terminal_opex || 0), 0);
  const totLocCapex = kapalCombo.reduce((acc, k) => acc + (k['Location CAPEX (USD)'] || k.location_capex || 0), 0);
  const totLocOpex = kapalCombo.reduce((acc, k) => acc + (k['Location OPEX (USD/year)'] || k.location_opex || 0), 0);
  const totJettyCapex = kapalCombo.reduce((acc, k) => acc + (k['Jetty CAPEX (USD)'] || 0), 0);
  const totTrestleCapex = kapalCombo.reduce((acc, k) => acc + (k['Trestle CAPEX (USD)'] || 0), 0);
  const totRentCost = kapalCombo.reduce((acc, k) => acc + (k['rent_cost'] || 0), 0);
  const totPortCost = kapalCombo.reduce((acc, k) => acc + (k['port_cost'] || 0), 0);
  const totPilotCost = kapalCombo.reduce((acc, k) => acc + (k['cost_pilot_mdo'] || 0), 0);
  const totLngCost = kapalCombo.reduce((acc, k) => acc + (k['cost_lng'] || 0), 0);
  const totMdoPureCost = kapalCombo.reduce((acc, k) => acc + (k['cost_mdo_pure'] || 0), 0);
  const maxRtd = Math.max(...kapalCombo.map(k => Number(k['RTD'] || 0)));
  const avgUtilPct = kapalCombo.reduce((acc, k) => acc + Number(k['Utilitasi_Factor_LNGC'] || 0), 0) / Math.max(1, kapalCombo.length);
  const maxUtilPct = Math.min(...kapalCombo.map(k => Number(k['Batas_Maksimum_Utilisasi_LNGC'] || 97.3)));
  const totDistance = kapalCombo.reduce((acc, k) => acc + Number(k['Total Jarak (NM)'] || 0), 0);
  const totDemandM3Day = kapalCombo.reduce((acc, k) => acc + Number(k['Demand LNG/day (m3)'] || 0), 0);
  const combinedStoragePerLoc = kapalCombo.reduce((acc, k) => ({ ...acc, ...(k.storage_per_location || {}) }), {});
  const totSelectedStorage = Object.values(combinedStoragePerLoc).reduce((s, v) => s + Number(v || 0), 0);
  const termPolFirst = kapalCombo.find(k => k.terminalPolicy)?.terminalPolicy || null;

  const systemStrategyComparison = {
    strategyA: {
      name: 'Strategi 1 (Lean RTD - Capex Saver)',
      cargo_per_trip_m3: sysCargoA,
      storage_total_m3: sysStorageA,
      days_delivered: (sysStorageA / (((totalDemandBBTUD * 1000) / 24.04) || 1)),
      voyages: sysVoyagesA,
      fuel_cost_trip: sysFuelA / Math.max(1, sysVoyagesA),
      total_fuel_cost: sysFuelA,
      capex_usd: c_usd,
      opex_usd: sysOpexA,
      capex_usd_mmbtu: unitCapex,
      opex_usd_mmbtu: unitOpexA,
      capexUsdMmbtu: unitCapex,
      opexUsdMmbtu: unitOpexA,
      total_cost_usd_mmbtu: sysCostA,
      unitCostUsdMmbtu: sysCostA,
    },
    strategyC: {
      name: 'Strategi 2 (Optimal Existing-Tank - Trip & Fuel Saver)',
      cargo_per_trip_m3: sysCargoC,
      storage_total_m3: sysStorageC,
      days_delivered: (sysStorageC / (((totalDemandBBTUD * 1000) / 24.04) || 1)),
      voyages: sysVoyagesC,
      fuel_cost_trip: sysFuelC / Math.max(1, sysVoyagesC),
      total_fuel_cost: sysFuelC,
      capex_usd: c_usd,
      opex_usd: sysOpexC,
      capex_usd_mmbtu: unitCapex,
      opex_usd_mmbtu: unitOpexC,
      capexUsdMmbtu: unitCapex,
      opexUsdMmbtu: unitOpexC,
      total_cost_usd_mmbtu: sysCostC,
      unitCostUsdMmbtu: sysCostC,
    },
    selected: winningKey,
    winnerKey: winningKey,
    winningStrategy: winningKey,
    selectedName: winnerName,
    winnerName: winnerName,
    costDiffMmbtu: Math.abs(sysCostA - sysCostC),
    savingsAnnualUSD: Math.abs(sysOpexA - sysOpexC),
    reason: recommendationReason,
    recommendationReason: recommendationReason,
    vesselStrategies,
  };
  systemStrategyComparison.strategy1 = systemStrategyComparison.strategyA;
  systemStrategyComparison.strategy2 = systemStrategyComparison.strategyC;

  const row = {
    'No. Skenario': globalScenarioId,
    numVessels,
    method: /point-to-point/i.test(modeDesc) ? 'point-to-point' : 'milk-run',
    'Probability': partition.map(p => p.length).join(':'),
    'Nama Kapal': combinedFleetName,
    'Kapasitas Kapal (m3)': isFleetHomogeneous ? kapalCombo[0]['Kapasitas Kapal (m3)'] : kapalCombo.reduce((acc, k) => acc + (k['Kapasitas Kapal (m3)'] || 0), 0),
    'Draft (m)': Math.max(...kapalCombo.map(k => Number(k['Draft (m)'] || 0))),
    'Rute': combinedRoute,
    'RTD': maxRtd,
    'Total Jarak (NM)': totDistance,
    'Demand LNG/day (m3)': totDemandM3Day,
    'voyages_year': activeVoyagesTotal,
    'Utilitasi_Factor_LNGC': parseFloat(avgUtilPct.toFixed(2)),
    'Batas_Maksimum_Utilisasi_LNGC': maxUtilPct,
    'is_pure_bbm': isAllPureOil,
    'engine_type_imo': sysFuelAnalysis.engineMode,
    'horizonDays': annualDays,
    'charter_days': annualDays,
    'Horizon (Hari)': annualDays,
    'System CAPEX (USD)': c_usd,
    'System OPEX (USD/year)': o_usd_year,
    'System Cost (USD/MMBTU)': minCost,
    'Total CAPEX (USD)': c_usd,
    'Total OPEX (USD/year)': o_usd_year,
    'Total Cost (USD/MMBTU)': minCost,
    'Total Cost USD/MMBTU': minCost,
    'Total CAPEX USD/MMBTU': unitCapex,
    'Total OPEX (USD/MMBTU)': winningKey === 'C' ? unitOpexC : unitOpexA,
    'Logistics Cost (USD/MMBTU)': sysLogisticsCost,
    'Delivered Cost (USD/MMBTU)': sysDeliveredCost,
    'Delivered LNG (ton/trip)': totDeliveredLngTonTrip,
    'Delivered MMBTU (trip)': totDeliveredMmbtuTrip,
    'Cargo Loss (ton/trip)': totCargoLossTonTrip,
    'BOG to Engine (ton/trip)': totBogToEngineTonTrip,
    'Forced LNG (ton/trip)': totForcedLngTonTrip,
    'Pilot MDO (ton/trip)': totPilotMdoTonTrip,
    'pilot_mdo_ton': totPilotMdoTonTrip,
    'Fuel Cash (USD/trip)': multiTripFuelCash,
    'Fleet Required (Integer)': totFleetReq,
    'Terminal CAPEX (USD)': totTermCapex,
    'Terminal OPEX (USD/year)': totTermOpex,
    'Location CAPEX (USD)': totLocCapex,
    'Location OPEX (USD/year)': totLocOpex,
    'Jetty CAPEX (USD)': totJettyCapex,
    'Trestle CAPEX (USD)': totTrestleCapex,
    terminal_capex: totTermCapex,
    terminal_opex: totTermOpex,
    location_capex: totLocCapex,
    location_opex: totLocOpex,
    storage_per_location: combinedStoragePerLoc,
    selected_storage: totSelectedStorage,
    'selected_storage Total': totSelectedStorage,
    terminalPolicy: termPolFirst,
    'rent_cost': totRentCost,
    'port_cost': totPortCost,
    'lng_fuel_cost': activeFuelAnnual,
    'total_fuel_cost': activeFuelAnnual,
    'cost_pilot_mdo': totPilotCost,
    'cost_lng': totLngCost,
    'cost_mdo_pure': totMdoPureCost,
    'CRF': crfVal,
    fuelAnalysis: sysFuelAnalysis,
    strategyComparison: systemStrategyComparison,
    systemStrategyComparison: systemStrategyComparison,
    vesselStrategies: vesselStrategies,
    selectedStrategy: winningKey,
    selectedStrategyName: winnerName,
    strategyReason: recommendationReason,
    vesselEvaluations: kapalCombo.map(k => {
      const { routeLegs: _rl, waypoints: _wp, auditTrail: _at, fullWeatherCells: _fwc, ...summary } = k;
      return summary;
    }),
    portCostBreakdown: kapalCombo.map((k, idx) => ({ role: `Kapal ${idx + 1} (${k['Nama Kapal']})`, ...(k.portCostBreakdown || {}) })),
    facilityCostBreakdown: {
      capexDarat: kapalCombo.reduce((acc, k) => acc + Number(k.facilityCostBreakdown?.capexDarat || 0), 0),
      capexLautSpoke: kapalCombo.reduce((acc, k) => acc + Number(k.facilityCostBreakdown?.capexLautSpoke || 0), 0),
      capexTerminal: kapalCombo.reduce((acc, k) => acc + Number(k.facilityCostBreakdown?.capexTerminal || 0), 0),
      opexDarat3Pct: kapalCombo.reduce((acc, k) => acc + Number(k.facilityCostBreakdown?.opexDarat3Pct || 0), 0),
      opexLaut5Pct: kapalCombo.reduce((acc, k) => acc + Number(k.facilityCostBreakdown?.opexLaut5Pct || 0), 0),
      opexTerminal5Pct: kapalCombo.reduce((acc, k) => acc + Number(k.facilityCostBreakdown?.opexTerminal5Pct || 0), 0),
      opexAnnualized365: Math.round(o_usd_year * (365 / Math.max(1, annualDays))),
    },
    routeLegs: kapalCombo.flatMap((k, idx) => (k.routeLegs || []).map(l => ({ ...l, vesselIndex: idx + 1, vesselName: k['Nama Kapal'] }))),
    portCallsBreakdown: kapalCombo.flatMap((k, idx) => (k.portCallsBreakdown || []).map(p => ({ ...p, roleDetail: `Kapal ${idx + 1} (${k['Nama Kapal']})` }))),
  };

  for (let i = 0; i < numVessels; i++) {
    const k = kapalCombo[i];
    for (const [col, value] of Object.entries(k)) {
      row[`V${i + 1}_${col}`] = value;
    }
    row[`V${i + 1}_Spokes`] = partition[i].join(', ');
  }
  return row;
}

/**
 * Prepend clear [SUCCESS] audit lines for the selected multi-vessel / hub-spoke winning scenario (#1)
 * ahead of the sample initial-partition logs so TXT/Excel terminal logs never look like a failed run.
 */
function buildWinningComboTerminalLogs({ isHubSpoke = false, winnerItem = null, sampleLogs = [], totalPartitions = 0n } = {}) {
  const winLogs = [];
  if (winnerItem && winnerItem.row) {
    const r = winnerItem.row;
    const cost = Number(r['System Cost (USD/MMBTU)'] ?? r['Total Cost USD/MMBTU'] ?? 0);
    const capex = Math.round(Number(r['System CAPEX (USD)'] || 0));
    const opex = Math.round(Number(r['System OPEX (USD/year)'] || 0));
    winLogs.push({
      stepNo: 1,
      time: 'FINAL',
      category: 'Skenario Terpilih #1',
      level: 'SUCCESS',
      message: `[RINGKASAN SKENARIO TERPILIH #1] Armada: ${r['Nama Kapal'] || '-'} | Total Unit Cost = $${cost.toFixed(4)}/MMBTU | CAPEX = $${capex.toLocaleString()} | OPEX = $${opex.toLocaleString()}/thn (dievaluasi dari ${totalPartitions.toString()} partisi).`,
    });

    if (isHubSpoke) {
      const rm = winnerItem.rm || {};
      const mNom = Number(rm['Nominal Capacity (m3)'] || r['M_Nominal Capacity (m3)'] || 0);
      const mCap = Number(rm['Kapasitas Kapal (m3)'] || r['M_Kapasitas Kapal (m3)'] || 0);
      winLogs.push({
        stepNo: winLogs.length + 1,
        time: 'FINAL',
        category: 'Mother (Trunk)',
        level: 'SUCCESS',
        message: `[LOLOS PEMENANG] Mother ${rm['Nama Kapal'] || r['M_Nama Kapal'] || '-'} (${mCap.toLocaleString()} m³) | Hub: ${r['Skenario Hub'] || '-'} | Kebutuhan Nominal ${mNom.toFixed(1)} m³ ≤ ${mCap.toLocaleString()} m³ | RTD: ${Number(rm['RTD'] || r['M_RTD'] || 0).toFixed(2)} hari | Utilisasi: ${Number(rm['Utilitasi_Factor_LNGC'] || r['M_Utilitasi_Factor_LNGC'] || 0).toFixed(1)}%.`,
      });
      (winnerItem.feederCombo || []).forEach((f, idx) => {
        const fCap = Number(f['Kapasitas Kapal (m3)'] || 0);
        const fNom = Number(f['Nominal Capacity (m3)'] || 0);
        winLogs.push({
          stepNo: winLogs.length + 1,
          time: 'FINAL',
          category: `Feeder ${idx + 1} (Spoke)`,
          level: 'SUCCESS',
          message: `[LOLOS PEMENANG] Feeder ${idx + 1}: ${f['Nama Kapal'] || '-'} (${fCap.toLocaleString()} m³) | Klaster: ${r[`F${idx + 1}_Spokes`] || f['Spokes'] || '-'} | Kebutuhan Nominal ${fNom.toFixed(1)} m³ ≤ ${fCap.toLocaleString()} m³ (Spare ${(fCap - fNom).toFixed(1)} m³) | RTD: ${Number(f['RTD'] || 0).toFixed(2)} hari | Utilisasi: ${Number(f['Utilitasi_Factor_LNGC'] || 0).toFixed(1)}%.`,
        });
      });
    } else {
      (winnerItem.kapalCombo || []).forEach((k, idx) => {
        const kCap = Number(k['Kapasitas Kapal (m3)'] || 0);
        const kNom = Number(k['Nominal Capacity (m3)'] || 0);
        const spokes = r[`V${idx + 1}_Spokes`] || (Array.isArray(winnerItem.partition?.[idx]) ? winnerItem.partition[idx].join(', ') : '-');
        winLogs.push({
          stepNo: winLogs.length + 1,
          time: 'FINAL',
          category: `Kapal ${idx + 1} (Pemenang)`,
          level: 'SUCCESS',
          message: `[LOLOS PEMENANG] Kapal ${idx + 1}: ${k['Nama Kapal'] || '-'} (${kCap.toLocaleString()} m³) | Klaster: ${spokes} | Kebutuhan Nominal ${kNom.toFixed(1)} m³ ≤ ${kCap.toLocaleString()} m³ (Spare ${(kCap - kNom).toFixed(1)} m³) | RTD: ${Number(k['RTD'] || 0).toFixed(2)} hari | Utilisasi: ${Number(k['Utilitasi_Factor_LNGC'] || 0).toFixed(1)}%.`,
        });
      });
    }
  }

  const trimmedSample = (Array.isArray(sampleLogs) ? sampleLogs : []).slice(0, Math.max(0, 250 - winLogs.length - 1));
  if (trimmedSample.length > 0) {
    winLogs.push({
      stepNo: winLogs.length + 1,
      time: '-',
      category: 'Sampel Log Partisi',
      level: 'INFO',
      message: '--- SAMPEL LOG EVALUASI KLASTER AWAL ENGINE (catatan: gagal pada klaster 5-6 lokasi tidak membatalkan kelayakan klaster kecil 2-3 lokasi di atas) ---',
    });
    for (const lg of trimmedSample) {
      winLogs.push({ ...lg, stepNo: winLogs.length + 1 });
    }
  }
  return winLogs;
}

/**
 * Record 1 lowest-cost full-system representative per distinct fleet configuration (`Nama Kapal`)
 * before `allCombos` / `total` is truncated to Top 25, keeping memory & JSONB footprint tiny (< 25 KB).
 */
function extractFleetChampionSummary(row, { isHubSpoke = false } = {}) {
  if (!row || typeof row !== 'object') return null;
  const unitCost = Number(row['System Cost (USD/MMBTU)'] ?? row['Total Cost (USD/MMBTU)'] ?? row['Total Cost USD/MMBTU'] ?? Infinity);
  if (!Number.isFinite(unitCost) || unitCost <= 0) return null;

  const fleetName = String(
    row['Nama Kapal'] ||
    (isHubSpoke ? `${row['M_Nama Kapal'] || 'Mother'} + ${row['F1_Nama Kapal'] || 'Feeder'}` : 'LNGC')
  );
  const hubPrefix = isHubSpoke && (row['Skenario Hub'] || row['Hub'])
    ? `${row['Skenario Hub'] || row['Hub']} | `
    : '';
  const championKey = isHubSpoke
    ? `${fleetName}@@${row['Skenario Hub'] || row['Hub'] || ''}`
    : fleetName;

  let clusterSplit = '';
  if (isHubSpoke) {
    const fSplits = [];
    for (let fi = 1; fi <= 10; fi++) {
      const fSp = row[`F${fi}_Spokes`] || row[`F${fi}_Rute`];
      if (fSp) fSplits.push(`F${fi}: ${fSp}`);
    }
    clusterSplit = `Hub ${row['Skenario Hub'] || '-'}${fSplits.length ? ' (' + fSplits.join(' | ') + ')' : ''}`;
  } else {
    const vSplits = [];
    for (let vi = 1; vi <= 10; vi++) {
      const vSp = row[`V${vi}_Spokes`];
      if (vSp) vSplits.push(`K${vi}: ${vSp}`);
    }
    clusterSplit = vSplits.join(' | ') || row['Rute'] || '-';
  }

  return {
    championKey,
    fleetName: `${hubPrefix}${fleetName}`,
    rawFleetName: fleetName,
    hubLocation: isHubSpoke ? (row['Skenario Hub'] || row['Hub'] || null) : null,
    method: row.method || (isHubSpoke ? 'hub-spoke' : 'milk-run'),
    numVessels: Number(row.numVessels || 1),
    unitCostUsdMmbtu: parseFloat(unitCost.toFixed(5)),
    deliveredCostUsdMmbtu: row['Delivered Cost (USD/MMBTU)'] != null ? parseFloat(Number(row['Delivered Cost (USD/MMBTU)']).toFixed(5)) : null,
    totalCapexUsd: Math.round(Number(row['System CAPEX (USD)'] || row['Total CAPEX (USD)'] || 0)),
    totalOpexUsd: Math.round(Number(row['System OPEX (USD/year)'] || row['Total OPEX (USD/year)'] || 0)),
    rtdDays: row['RTD'] != null ? parseFloat(Number(row['RTD']).toFixed(2)) : null,
    totalDistanceNm: row['Total Jarak (NM)'] != null ? parseFloat(Number(row['Total Jarak (NM)']).toFixed(1)) : null,
    totalStorageM3: Number(row['selected_storage Total'] || row['selected_storage'] || 0) || null,
    avgUtilPct: row['Utilitasi_Factor_LNGC'] != null ? parseFloat(Number(row['Utilitasi_Factor_LNGC']).toFixed(1)) : null,
    partitionRatio: row['Probability'] || null,
    clusterSplit,
  };
}

function recordFleetChampion(championMap, row, { isHubSpoke = false, maxEntries = 80 } = {}) {
  const summary = extractFleetChampionSummary(row, { isHubSpoke });
  if (!summary) return;
  const existing = championMap.get(summary.championKey);
  if (!existing || summary.unitCostUsdMmbtu < existing.unitCostUsdMmbtu) {
    championMap.set(summary.championKey, summary);
    if (championMap.size > maxEntries + 15) {
      const sorted = Array.from(championMap.values()).sort((a, b) => a.unitCostUsdMmbtu - b.unitCostUsdMmbtu).slice(0, maxEntries);
      championMap.clear();
      for (const item of sorted) championMap.set(item.championKey, item);
    }
  }
}

function finalizeFleetChampionsList(championMap, maxEntries = 80) {
  return Array.from(championMap.values())
    .sort((a, b) => a.unitCostUsdMmbtu - b.unitCostUsdMmbtu)
    .slice(0, maxEntries)
    .map((item, idx) => ({ rank: idx + 1, ...item }));
}

/**
 * Bounded beam-search cross-join to avoid O(V^k) combinatorial RAM explosions
 * when merging N vessel candidate lists while preserving lowest-cost combinations.
 */
function boundedCrossJoin(arrays, { maxCombos = 60, beamWidth = 45, perSlotCap = 6, horizonDays = 365, pYears = 20 } = {}) {
  if (!Array.isArray(arrays) || arrays.length === 0) return [];
  if (arrays.some(a => !Array.isArray(a) || a.length === 0)) return [];

  const contractDiv = Math.max(1, 365 * pYears);
  const annualDiv = Math.max(1, Number(horizonDays) || 365);
  const itemScore = (row) => (Number(row?.['Total CAPEX (USD)'] || 0) / contractDiv) + (Number(row?.['Total OPEX (USD/year)'] || 0) / annualDiv);

  const trimmed = arrays.map(arr => (
    arr.length <= perSlotCap
      ? arr
      : arr.slice().sort((a, b) => itemScore(a) - itemScore(b)).slice(0, perSlotCap)
  ));

  let totalProd = 1;
  for (const a of trimmed) {
    totalProd *= a.length;
    if (totalProd > maxCombos) break;
  }
  if (totalProd <= maxCombos) {
    let acc = [[]];
    for (const arr of trimmed) {
      const next = [];
      for (const prefix of acc) {
        for (const item of arr) next.push([...prefix, item]);
      }
      acc = next;
    }
    return acc;
  }

  let beam = trimmed[0]
    .map(item => ({ items: [item], score: itemScore(item) }))
    .sort((a, b) => a.score - b.score)
    .slice(0, beamWidth);

  for (let i = 1; i < trimmed.length; i++) {
    const nextBeam = [];
    for (const b of beam) {
      for (const item of trimmed[i]) {
        nextBeam.push({ items: [...b.items, item], score: b.score + itemScore(item) });
      }
    }
    nextBeam.sort((a, b) => a.score - b.score);
    beam = nextBeam.slice(0, beamWidth);
  }

  return beam.slice(0, maxCombos).map(b => b.items);
}

/**
 * N-Vessel Probability Model (Milk-Run / P2P, NO-RISK)
 * Membagi lokasi menjadi N subset dan menjalankan engine single untuk setiap subset
 */
async function runNVesselProbabilityCore(input, { isRisk = false } = {}) {
  const {
    vessels, routes, oru, terminal, selectedLocations, demandBBTUD,
    params, inflationFactor, riskDB,
    numVessels = 2,
    enforceSameVessel = true,
    vesselNames,
    shareTerminalORU = true,
    geoMap,
    spatialDistances,
    spatialWaypointsMap,
    weatherCacheByZone,
    method = 'milk-run',
    maxJettyM,
    resumeState = null,
    onCheckpoint = null,
  } = input;

  const n = Array.isArray(selectedLocations) ? selectedLocations.length : 0;
  if (n < numVessels) {
    const emptyResult = { system: [] };
    for (let i = 1; i <= numVessels; i++) emptyResult[`kapal_${i}`] = [];
    return emptyResult;
  }

  const horizonDays = resolveHorizonDays(input);
  const Pyears = params.Penyaluran || 20;
  const totalDemandBBTUD = Object.values(demandBBTUD).reduce((a, b) => a + b, 0);
  const singleRunner = isRisk ? runSupplyChainModelRisk : runSupplyChainModel;
  const allCombos = Array.isArray(resumeState?.topCombos) ? resumeState.topCombos.slice() : [];
  const evalMap = new Map();
  const fleetChampionMap = new Map();
  if (Array.isArray(resumeState?.fleetChampions)) {
    for (const fc of resumeState.fleetChampions) {
      if (fc?.championKey) fleetChampionMap.set(fc.championKey, fc);
    }
  }
  const collectedLogs = Array.isArray(resumeState?.engineTerminalLogs) ? resumeState.engineTerminalLogs.slice(0, 250) : [];
  let globalScenarioId = Number(resumeState?.globalScenarioId || 0);

  const mergeEvaluations = (evals) => {
    if (!Array.isArray(evals)) return;
    for (const rawEv of evals) {
      const ev = compactVesselEvaluationsList([rawEv], { maxEntries: 1 })[0] || rawEv;
      const key = `${ev.vesselName || ''}|${ev.capacityM3 || 0}|${ev.route || ''}`;
      const existing = evalMap.get(key);
      if (!existing || (existing.statusCategory === 'CUTOFF' && ev.statusCategory !== 'CUTOFF') || (!existing.passed && ev.passed)) {
        evalMap.set(key, ev);
      }
    }
    if (evalMap.size > 1200) {
      compactEvalMapInPlace(evalMap, 1200, 600);
    }
  };
  if (Array.isArray(resumeState?.vesselEvaluations)) {
    mergeEvaluations(resumeState.vesselEvaluations);
  }

  // Shared helper untuk mengindeks kombinasi armada tanpa ledakan crossJoin O(V^k)
  const buildFilteredCombos = (subResults, { enforceTwin, requiredNames, crossJoinFn }) => {
    const count = subResults.length;
    if (count === 0) return [];
    let filtered = subResults;
    if (Array.isArray(requiredNames) && requiredNames.length === count) {
      filtered = subResults.map((arr, idx) => arr.filter(k => k['Nama Kapal'] === requiredNames[idx]));
      if (filtered.some(arr => arr.length === 0)) return [];
    }
    if (enforceTwin) {
      const maps = filtered.map(arr => {
        const m = new Map();
        for (const item of arr) {
          const vKey = `${item['Nama Kapal']}|${item['Kapasitas Kapal (m3)']}`;
          if (!m.has(vKey)) m.set(vKey, []);
          m.get(vKey).push(item);
        }
        return m;
      });
      const combos = [];
      for (const [vKey] of maps[0].entries()) {
        if (!maps.every(m => m.has(vKey))) continue;
        const grouped = maps.map(m => m.get(vKey));
        combos.push(...crossJoinFn(grouped));
      }
      return combos;
    }
    return crossJoinFn(filtered.map(arr => arr.slice(0, Math.min(6, arr.length))));
  };

  // Look-ahead diperluas untuk multi-kapal agar irisan enforceSameVessel tidak terpotong di rute terdekat.
  const lookAheadOpts = enforceSameVessel
    ? { lookAheadTarget: Math.max(6, numVessels * 2), lookAheadMaxGap: 12 }
    : { lookAheadTarget: 4, lookAheadMaxGap: 10 };

  const totalPartitionsBig = countStirlingPartitions(n, numVessels);
  let processedBig = BigInt(resumeState?.processedPartitions || 0);
  if (processedBig > 0n) {
    console.log(`[Engine Resume] ⏩ Melanjutkan ${method} (${numVessels} kapal) dari partisi ${processedBig.toString()}/${totalPartitionsBig.toString()}...`);
  }

  const subsetCache = new BoundedLruCache(800);
  const sharedJettyMemCache = new Map();
  const sharedDeadJettyDrafts = new Map();
  const topN = numVessels <= 2 ? 50 : (numVessels <= 3 ? 20 : 10);
  const crossJoin = (arrays) => boundedCrossJoin(arrays, {
    maxCombos: 60,
    beamWidth: 45,
    perSlotCap: numVessels >= 5 ? 4 : 6,
    horizonDays,
    pYears: Pyears,
  });

  const calcPct = () => {
    if (totalPartitionsBig <= 0n) return 22;
    const ratio = Number((processedBig * 1000n) / totalPartitionsBig) / 1000;
    return 22 + Math.round(ratio * 62);
  };

  let sinceYield = 0;
  let sinceCheckpoint = 0;
  let lastYieldMs = Date.now();
  let lastProgressMs = 0;
  let lastCheckpointMs = Date.now();

  for (const partition of generatePartitionsGenerator(selectedLocations, numVessels, processedBig)) {
    processedBig += 1n;
    sinceYield += 1;
    sinceCheckpoint += 1;

    const nowMs = Date.now();
    if (nowMs - lastProgressMs >= 500 || processedBig === totalPartitionsBig) {
      lastProgressMs = nowMs;
      updateJobProgress({
        stage: 'optimizing_fleet',
        percent: calcPct(),
        message: `Evaluasi armada multi-kapal (${method}, ${numVessels} kapal)...`,
        detail: `Partisi ${processedBig.toString()}/${totalPartitionsBig.toString()} • Cache subset ${subsetCache.size}/800${enforceSameVessel ? ' • Wajib Kembar ON' : ' • Beam Optimizer ON'}`,
      });
    }

    if (!partition.some(subset => subset.length === 0)) {
      const subResults = [];
      let allValid = true;

      for (let i = 0; i < numVessels; i++) {
        const subset = partition[i];
        const subsetKey = subset.slice().sort().join('|');
        let df = subsetCache.get(subsetKey);
        if (!df) {
          const subsetDemand = Object.fromEntries(subset.map(k => [k, demandBBTUD[k]]));
          const rawDf = await singleRunner({
            vessels, routes, oru, terminal,
            selectedLocations: subset,
            demandBBTUD: subsetDemand,
            params, inflationFactor, riskDB, geoMap,
            spatialDistances, spatialWaypointsMap, weatherCacheByZone,
            numVessels,
            resultLimit: topN,
            maxJettyM,
            method,
            jettyMemCache: sharedJettyMemCache,
            deadJettyDrafts: sharedDeadJettyDrafts,
            ...lookAheadOpts,
          });
          mergeEvaluations(rawDf?.vesselEvaluations);
          if (Array.isArray(rawDf?.engineTerminalLogs) && collectedLogs.length < 250) {
            collectedLogs.push(...rawDf.engineTerminalLogs.slice(0, 250 - collectedLogs.length));
          }
          df = stripHeavyWeatherForSubsetCache(rawDf);
          subsetCache.set(subsetKey, df);
        }

        if (!df.length) {
          allValid = false;
          break;
        }
        subResults.push(df);
      }

      if (allValid) {
        const allKapalCombos = buildFilteredCombos(subResults, {
          enforceTwin: enforceSameVessel,
          requiredNames: vesselNames,
          crossJoinFn: crossJoin,
        });

        for (const kapalCombo of allKapalCombos) {
          globalScenarioId += 1;
          const modeLabel = method === 'point-to-point' ? 'Multi-Vessel Point-to-Point' : 'Multi-Vessel Milk-Run';
          const row = buildMultiVesselComboRow({
            kapalCombo,
            partition,
            numVessels,
            horizonDays,
            Pyears,
            totalDemandBBTUD,
            params,
            globalScenarioId,
            modeDesc: isRisk ? `${modeLabel} (Risk)` : modeLabel,
          });
          allCombos.push({ row, kapalCombo, partition });
          recordFleetChampion(fleetChampionMap, row, { isHubSpoke: false });
          if (allCombos.length >= 60) {
            allCombos.sort((a, b) => a.row['System Cost (USD/MMBTU)'] - b.row['System Cost (USD/MMBTU)']);
            allCombos.length = 25;
          }
        }
      }
    }

    if (sinceYield >= 100 || Date.now() - lastYieldMs >= 200) {
      await yieldToEventLoop();
      sinceYield = 0;
      lastYieldMs = Date.now();
    }

    if (typeof onCheckpoint === 'function' && (sinceCheckpoint >= 250 || Date.now() - lastCheckpointMs >= 30000 || processedBig === totalPartitionsBig)) {
      allCombos.sort((a, b) => a.row['System Cost (USD/MMBTU)'] - b.row['System Cost (USD/MMBTU)']);
      if (allCombos.length > 25) allCombos.length = 25;
      try {
        await onCheckpoint({
          totalPartitions: totalPartitionsBig.toString(),
          processedPartitions: processedBig.toString(),
          percent: calcPct(),
          detail: `Checkpoint tersimpan: partisi ${processedBig.toString()}/${totalPartitionsBig.toString()}`,
          checkpointPayload: {
            topCombos: allCombos.slice(0, 25).map(compactComboItemForCheckpoint),
            vesselEvaluations: compactVesselEvaluationsList(Array.from(evalMap.values()), { maxEntries: 600 }),
            fleetChampions: finalizeFleetChampionsList(fleetChampionMap),
            engineTerminalLogs: collectedLogs.slice(0, 250),
            globalScenarioId,
          },
        });
      } catch (cpErr) {
        console.warn('[Checkpoint] Gagal menulis checkpoint berkala:', cpErr?.message);
      }
      sinceCheckpoint = 0;
      lastCheckpointMs = Date.now();
    }
  }

  allCombos.sort((a, b) => a.row['System Cost (USD/MMBTU)'] - b.row['System Cost (USD/MMBTU)']);
  const top20 = allCombos.slice(0, 20);
  top20.forEach((item, idx) => { item.row['No. Skenario'] = idx + 1; });

  const result = { rankings: [], system: [] };
  for (let i = 1; i <= numVessels; i++) {
    result[`kapal_${i}`] = [];
  }

  for (const { row, kapalCombo } of top20) {
    result.rankings.push(row);
    result.system.push({ ...row });

    for (let i = 0; i < numVessels; i++) {
      const k = kapalCombo[i];
      result[`kapal_${i + 1}`].push({
        'No. Skenario': row['No. Skenario'],
        'Probability': row['Probability'],
        ...k,
      });
    }
  }

  result.vesselEvaluations = Array.from(evalMap.values()).map((ev, idx) => ({ ...ev, no: idx + 1 }));
  result.fleetChampions = finalizeFleetChampionsList(fleetChampionMap);
  result.engineTerminalLogs = buildWinningComboTerminalLogs({
    isHubSpoke: false,
    winnerItem: top20[0] || null,
    sampleLogs: collectedLogs,
    totalPartitions: totalPartitionsBig,
  });
  return result;
}

async function runNVesselProbabilityModel(input) {
  return runNVesselProbabilityCore(input, { isRisk: false });
}

/**
 * N-Vessel Probability Model (Milk-Run, WITH RISK)
 */
async function runNVesselProbabilityModelRisk(input) {
  return runNVesselProbabilityCore(input, { isRisk: true });
}

/**
 * Helper bersama untuk mengagregasi phaseResults (LADEN, BALLAST, BERTH)
 * across multi-vessel (V1..VN) and Hub & Spoke (Mother + Feeders).
 */
function aggregatePhaseResults(vesselRows) {
  const rows = Array.isArray(vesselRows) ? vesselRows.filter(Boolean) : [];
  const count = Math.max(1, rows.length);
  return ['LADEN', 'BALLAST', 'BERTH'].map((phName, idx) => {
    const sumPh = (field) => rows.reduce((acc, k) => acc + Number(k.fuelAnalysis?.phaseResults?.[idx]?.[field] || 0), 0);
    const totalBog = sumPh('nbogGenTon') || sumPh('bogGenTon');
    return {
      phase: phName,
      days: parseFloat((sumPh('days') / count).toFixed(3)),
      mdoEqTon: parseFloat(sumPh('mdoEqTon').toFixed(3)),
      usefulGJ: parseFloat(sumPh('usefulGJ').toFixed(2)),
      bogGenTon: parseFloat(totalBog.toFixed(3)),
      nbogGenTon: parseFloat(totalBog.toFixed(3)),
      pilotMdoTon: parseFloat(sumPh('pilotMdoTon').toFixed(3)),
      bogToEngineTon: parseFloat(sumPh('bogToEngineTon').toFixed(3)),
      forcedLngTon: parseFloat(sumPh('forcedLngTon').toFixed(3)),
      oilBackupTon: parseFloat(sumPh('oilBackupTon').toFixed(3)),
      unroutedBogTon: parseFloat(sumPh('unroutedBogTon').toFixed(3)),
      cargoLossTon: parseFloat(sumPh('cargoLossTon').toFixed(3)),
      fuelCashUsd: parseFloat(sumPh('fuelCashUsd').toFixed(2)),
    };
  });
}

/**
 * Hub & Spoke N-Vessel Model (NO-RISK)
 */
async function runHubSpokeNVesselModel(input) {
  const emptyRiskDB = {
    P1_Biaya_Operasi: {}, P2_Durasi: {}, P3_Biaya_Investasi: {},
    P4_Panjang_Jalur: {}, P5_Kecepatan_Kapal: {},
  };
  return runHubSpokeNVesselModelRisk({ ...input, riskDB: emptyRiskDB });
}

/**
 * Hub & Spoke N-Vessel Model (WITH RISK)
 * PERBAIKAN 5: MENGIMPLEMENTASIKAN N-FEEDER SECARA UTUH
 */
async function runHubSpokeNVesselModelRisk(input) {
  const {
    vessels, routes, oru, terminal,
    selectedLocations: locs, demandBBTUD,
    params, inflationFactor, riskDB, geoMap,
    spatialDistances, spatialWaypointsMap, weatherCacheByZone,
    numFeeders = 2,
    enforceSameVessel = true,
    vesselNames,
    maxJettyM,
    resumeState = null,
    onCheckpoint = null,
  } = input;

  if (!Array.isArray(locs) || locs.length === 0) {
    const emptyResult = { mother: [], system: [] };
    for (let i = 1; i <= numFeeders; i++) emptyResult[`feeder${i}`] = [];
    return emptyResult;
  }

  // PENGALIHAN LAMA DIHAPUS AGAR SEMUA JUMLAH KAPAL BERJALAN SECARA DINAMIS BERSAMA PETA
  // if (numFeeders === 1) return runHubSpokeSingleModelRisk(input);
  // if (numFeeders === 2) return runHubSpokeTwoVesselModelRisk(input);

  const total = Array.isArray(resumeState?.topCombos) ? resumeState.topCombos.slice() : [];
  const hsEvalMap = new Map();
  const hsFleetChampionMap = new Map();
  if (Array.isArray(resumeState?.fleetChampions)) {
    for (const fc of resumeState.fleetChampions) {
      if (fc?.championKey) hsFleetChampionMap.set(fc.championKey, fc);
    }
  }
  const hsLogs = Array.isArray(resumeState?.engineTerminalLogs) ? resumeState.engineTerminalLogs.slice(0, 250) : [];
  const totCluster = locs.reduce((s, l) => s + (demandBBTUD[l] || 0), 0);
  let globalScenarioId = Number(resumeState?.globalScenarioId || 0);
  const horizonDays = resolveHorizonDays(input);
  const Pyears = params.Penyaluran || 20;

  const mergeHsEvals = (evals, roleTag) => {
    if (!Array.isArray(evals)) return;
    for (const rawEv of evals) {
      const ev = compactVesselEvaluationsList([rawEv], { maxEntries: 1 })[0] || rawEv;
      const taggedRoute = roleTag
        ? (ev.route && String(ev.route).startsWith(`[${roleTag}]`) ? ev.route : `[${roleTag}] ${ev.route || ''}`.trim())
        : (ev.route || '');
      const key = `${roleTag || ''}|${ev.vesselName || ''}|${ev.capacityM3 || 0}|${ev.route || ''}`;
      const existing = hsEvalMap.get(key);
      if (!existing || (existing.statusCategory === 'CUTOFF' && ev.statusCategory !== 'CUTOFF') || (!existing.passed && ev.passed)) {
        hsEvalMap.set(key, { ...ev, route: taggedRoute });
      }
    }
    if (hsEvalMap.size > 1200) {
      compactEvalMapInPlace(hsEvalMap, 1200, 600);
    }
  };
  if (Array.isArray(resumeState?.vesselEvaluations)) {
    mergeHsEvals(resumeState.vesselEvaluations, '');
  }
  const mergeHsLogs = (logs, prefix) => {
    if (!Array.isArray(logs) || hsLogs.length >= 250) return;
    for (const lg of logs) {
      if (hsLogs.length >= 250) break;
      hsLogs.push({
        ...lg,
        stepNo: hsLogs.length + 1,
        category: `[${prefix}] ${lg.category || 'Engine'}`,
      });
    }
  };

  const perHubPartitionsBig = locs.length > numFeeders ? countStirlingPartitions(locs.length - 1, numFeeders) : 0n;
  const totalPartitionsAllHubsBig = BigInt(locs.length) * perHubPartitionsBig;
  const resumeHubIdx = Number(resumeState?.hubIndex || 0);
  const resumeHubOffsetBig = BigInt(resumeState?.hubPartitionOffset || 0);
  let processedGlobalBig = BigInt(resumeState?.processedPartitions || 0);
  if (processedGlobalBig > 0n) {
    console.log(`[Engine Resume] ⏩ Melanjutkan Hub & Spoke (${numFeeders} feeder) dari Hub #${resumeHubIdx + 1}/${locs.length}, partisi global ${processedGlobalBig.toString()}/${totalPartitionsAllHubsBig.toString()}...`);
  }

  let sinceYield = 0;
  let sinceCheckpoint = 0;
  let lastYieldMs = Date.now();
  let lastProgressMs = 0;
  let lastCheckpointMs = Date.now();

  const calcHsPct = () => {
    if (totalPartitionsAllHubsBig <= 0n) return 30;
    const ratio = Number((processedGlobalBig * 1000n) / totalPartitionsAllHubsBig) / 1000;
    return 22 + Math.round(ratio * 62);
  };

  for (let hubIdx = 0; hubIdx < locs.length; hubIdx++) {
    if (hubIdx < resumeHubIdx) continue;
    const hub = locs[hubIdx];
    const spk_all = locs.filter(x => x !== hub);
    if (numFeeders > spk_all.length) continue;

    // Kalkulasi Kapal Induk (Mother Vessel)
    const motherRows = await runSupplyChainModelRisk({
      vessels, routes, oru, terminal,
      selectedLocations: [hub], demandBBTUD: { [hub]: totCluster }, // demand total
      params, inflationFactor, riskDB, geoMap,
      spatialDistances, weatherCacheByZone, spatialWaypointsMap,
      numVessels: 1, isFeeder: false, maxJettyM,
      lookAheadTarget: 4, lookAheadMaxGap: 10,
    });
    mergeHsEvals(motherRows?.vesselEvaluations, `Mother -> ${hub}`);
    mergeHsLogs(motherRows?.engineTerminalLogs, `Mother ${hub}`);
    
    if (!motherRows.length) {
      if (hubIdx > resumeHubIdx) {
        processedGlobalBig += perHubPartitionsBig;
      } else {
        const rem = perHubPartitionsBig - resumeHubOffsetBig;
        if (rem > 0n) processedGlobalBig += rem;
      }
      continue;
    }

    // Partisi Spoke ke beberapa Feeder secara lazy generator (hemat RAM)
    const feederSubsetCache = new BoundedLruCache(800);
    const sharedHsJettyMemCache = new Map();
    const sharedHsDeadJettyDrafts = new Map();
    const feederLookAheadOpts = enforceSameVessel
      ? { lookAheadTarget: Math.max(6, numFeeders * 2), lookAheadMaxGap: 12 }
      : { lookAheadTarget: 4, lookAheadMaxGap: 10 };
    const topFeederN = numFeeders <= 3 ? 20 : 10;

    let hubProcessedBig = hubIdx === resumeHubIdx ? resumeHubOffsetBig : 0n;

    for (const partition of generatePartitionsGenerator(spk_all, numFeeders, hubProcessedBig)) {
      hubProcessedBig += 1n;
      processedGlobalBig += 1n;
      sinceYield += 1;
      sinceCheckpoint += 1;

      if (Date.now() - lastProgressMs >= 500 || processedGlobalBig === totalPartitionsAllHubsBig) {
        lastProgressMs = Date.now();
        updateJobProgress({
          stage: 'optimizing_hub_spoke',
          percent: calcHsPct(),
          message: `Evaluasi Hub & Spoke (${hub} [${hubIdx + 1}/${locs.length}], ${numFeeders} feeder)...`,
          detail: `Partisi ${processedGlobalBig.toString()}/${totalPartitionsAllHubsBig.toString()} • Cache feeder ${feederSubsetCache.size}/800 • ${enforceSameVessel ? 'Wajib Kembar ON' : 'Beam Optimizer ON'}`,
        });
      }

      if (!partition.some(subset => subset.length === 0)) {
        const subResults = [];
        let allValid = true;

        for (let i = 0; i < numFeeders; i++) {
          const subset = partition[i];
          const subsetKey = `${hub}|${subset.slice().sort().join('|')}`;
          let df = feederSubsetCache.get(subsetKey);
          if (!df) {
            const subsetDemand = Object.fromEntries(subset.map(k => [k, demandBBTUD[k]]));
            // Kalkulasi Kapal Feeder (berangkat dari HUB)
            const rawDf = await runSupplyChainModelRisk({
              vessels, routes, oru, terminal: hub, 
              selectedLocations: subset, demandBBTUD: subsetDemand,
              params, inflationFactor, riskDB, geoMap,
              spatialDistances, spatialWaypointsMap, weatherCacheByZone,
              numVessels: numFeeders, isFeeder: true,
              maxJettyM,
              resultLimit: topFeederN,
              jettyMemCache: sharedHsJettyMemCache,
              deadJettyDrafts: sharedHsDeadJettyDrafts,
              ...feederLookAheadOpts,
            });
            mergeHsEvals(rawDf?.vesselEvaluations, `Feeder ${i + 1} (${hub})`);
            mergeHsLogs(rawDf?.engineTerminalLogs, `Feeder ${i + 1}`);
            df = stripHeavyWeatherForSubsetCache(rawDf);
            feederSubsetCache.set(subsetKey, df);
          }

          if (!df.length) { allValid = false; break; }
          subResults.push(df);
        }

        if (allValid) {
          // Bounded beam cross-join feeder (aman untuk >=4 feeder non-kembar tanpa ledakan RAM)
          const crossJoin = (arrays) => boundedCrossJoin(arrays, {
            maxCombos: 60,
            beamWidth: 45,
            perSlotCap: numFeeders >= 5 ? 4 : 6,
            horizonDays,
            pYears: Pyears,
          });

          let filteredFeederSub = subResults;
          if (Array.isArray(vesselNames) && vesselNames.length === numFeeders) {
            filteredFeederSub = subResults.map((arr, idx) => arr.filter(k => k['Nama Kapal'] === vesselNames[idx]));
            if (filteredFeederSub.some(arr => arr.length === 0)) filteredFeederSub = null;
          }
          let allFeederCombos = [];
          if (filteredFeederSub) {
            if (enforceSameVessel) {
              const fMaps = filteredFeederSub.map(arr => {
                const m = new Map();
                for (const item of arr) {
                  const vKey = `${item['Nama Kapal']}|${item['Kapasitas Kapal (m3)']}`;
                  if (!m.has(vKey)) m.set(vKey, []);
                  m.get(vKey).push(item);
                }
                return m;
              });
              for (const vKey of fMaps[0].keys()) {
                if (fMaps.every(m => m.has(vKey))) {
                  allFeederCombos.push(...crossJoin(fMaps.map(m => m.get(vKey))));
                }
              }
            } else {
              allFeederCombos = crossJoin(filteredFeederSub.map(arr => arr.slice(0, Math.min(6, arr.length))));
            }
          }

          for (const feederCombo of allFeederCombos) {

        for (const rm of motherRows) {
          globalScenarioId += 1;

          let c_usd = rm['Total CAPEX (USD)'];
          let o_usd_year = rm['Total OPEX (USD/year)'];
          for (const f of feederCombo) {
            c_usd += f['Total CAPEX (USD)'];
            o_usd_year += f['Total OPEX (USD/year)'];
          }

          const annualDaysHS = Number(horizonDays) || 365.0;
          const contractMmbtuHS = totCluster * 1000.0 * 365.0 * Pyears;
          const annualMmbtu = totCluster * 1000.0 * annualDaysHS;
          const sys_cost = (contractMmbtuHS > 0 ? (c_usd / contractMmbtuHS) : 0) + (annualMmbtu > 0 ? (o_usd_year / annualMmbtu) : 0);

          const fSummaryNames = feederCombo.map((f, idx) => f['Nama Kapal'] ? `${f['Nama Kapal']} (F${idx+1})` : `Feeder ${idx+1}`).join(' + ');
          const combinedVessel = `${rm['Nama Kapal'] || 'Mother'} (M) + ${fSummaryNames}`;
          const combinedRute = `[M] ${rm['Rute'] || (input.terminal + ' ➔ ' + hub)} | [F] ${feederCombo.map((f, idx) => f['Rute'] || `${hub} ➔ ${partition[idx].join(', ')}`).join(' ; ')}`;

          // Agregasi kapasitas tangki per lokasi (Hub + Spokes)
          const hubStorageM3 = Number(rm['selected_storage Total'] || rm.selected_storage || rm['selected_storage'] || 5500);
          const combinedStoragePerLoc = {
            [hub]: hubStorageM3,
          };
          for (const f of feederCombo) {
            const fStoreLoc = f.storage_per_location || f.storage_per_loc || f.storagePerLoc;
            if (fStoreLoc && typeof fStoreLoc === 'object') {
              Object.assign(combinedStoragePerLoc, fStoreLoc);
            }
          }

          // Agregasi Biaya Logistik Maritim Armada (Mother LNGC + Seluruh Feeder LNGC)
          let totalRent = (Number(rm['rent_cost']) || 0);
          let totalPort = (Number(rm['port_cost']) || 0);
          let totalFuel = (Number(rm['total_fuel_cost'] || rm['lng_fuel_cost'] || rm['cost_lng']) || 0);
          for (const f of feederCombo) {
            totalRent += (Number(f['rent_cost']) || 0);
            totalPort += (Number(f['port_cost']) || 0);
            totalFuel += (Number(f['total_fuel_cost'] || f['lng_fuel_cost'] || f['cost_lng']) || 0);
          }

          // Agregasi Strategi 1 dan Strategi 2 untuk Sistem Gabungan
          let sysCapexA = rm.strategyComparison?.strategyA?.capex_usd || rm['Total CAPEX (USD)'];
          let sysOpexA = rm.strategyComparison?.strategyA?.opex_usd || rm['Total OPEX (USD/year)'];
          let sysFuelA = rm.strategyComparison?.strategyA?.total_fuel_cost || (Number(rm['total_fuel_cost'] || rm['lng_fuel_cost']) || 0);
          let sysStorageA = (rm.strategyComparison?.strategyA?.storage_total_m3 || hubStorageM3);

          let sysCapexC = rm.strategyComparison?.strategyC?.capex_usd || sysCapexA;
          let sysOpexC = rm.strategyComparison?.strategyC?.opex_usd || sysOpexA;
          let sysFuelC = rm.strategyComparison?.strategyC?.total_fuel_cost || sysFuelA;
          let sysStorageC = (rm.strategyComparison?.strategyC?.storage_total_m3 || sysStorageA);

          for (const f of feederCombo) {
            sysCapexA += (f.strategyComparison?.strategyA?.capex_usd || f['Total CAPEX (USD)']);
            sysOpexA += (f.strategyComparison?.strategyA?.opex_usd || f['Total OPEX (USD/year)']);
            sysFuelA += (f.strategyComparison?.strategyA?.total_fuel_cost || (Number(f['total_fuel_cost'] || f['lng_fuel_cost']) || 0));
            sysStorageA += (f.strategyComparison?.strategyA?.storage_total_m3 || 2000);

            sysCapexC += (f.strategyComparison?.strategyC?.capex_usd || f.strategyComparison?.strategyA?.capex_usd || f['Total CAPEX (USD)']);
            sysOpexC += (f.strategyComparison?.strategyC?.opex_usd || f.strategyComparison?.strategyA?.opex_usd || f['Total OPEX (USD/year)']);
            sysFuelC += (f.strategyComparison?.strategyC?.total_fuel_cost || f.strategyComparison?.strategyA?.total_fuel_cost || (Number(f['total_fuel_cost'] || f['lng_fuel_cost']) || 0));
            sysStorageC += (f.strategyComparison?.strategyC?.storage_total_m3 || f.strategyComparison?.strategyA?.storage_total_m3 || 2000);
          }

          const sysCostA = (contractMmbtuHS > 0 ? (sysCapexA / contractMmbtuHS) : 0) + (annualMmbtu > 0 ? (sysOpexA / annualMmbtu) : 0);
          const sysCostC = (contractMmbtuHS > 0 ? (sysCapexC / contractMmbtuHS) : 0) + (annualMmbtu > 0 ? (sysOpexC / annualMmbtu) : 0);

          let winningKey = 'A';
          let winnerName = 'Strategi 1 (Lean RTD - Capex Saver)';
          let recommendationReason = '';

          if (sysCostC < sysCostA - 0.00001) {
            winningKey = 'C';
            winnerName = 'Strategi 2 (Optimal Existing-Tank - Trip & Fuel Saver)';
            recommendationReason = `Strategi 2 terpilih untuk sistem Hub & Spoke: Muatan Mother & Feeder dioptimalkan hingga batas aman tangki eksisting tanpa belanja CAPEX baru. Frekuensi pelayaran berkurang, memangkas biaya pelabuhan & BBM dengan unit cost terhemat ($${sysCostC.toFixed(4)}/MMBTU).`;
          } else {
            winningKey = 'A';
            winnerName = 'Strategi 1 (Lean RTD - Capex Saver)';
            recommendationReason = `Strategi 1 terpilih untuk sistem Hub & Spoke: Sizing tangki pas-pasan siklus RTD memberikan kombinasi CAPEX tangki modular dan biaya operasional paling hemat ($${sysCostA.toFixed(4)}/MMBTU).`;
          }

          const minSysCost = winningKey === 'C' ? sysCostC : sysCostA;
          const activeSysCapex = winningKey === 'C' ? sysCapexC : sysCapexA;
          const activeSysOpex = winningKey === 'C' ? sysOpexC : sysOpexA;
          const activeHsFuelAnnual = winningKey === 'C' ? sysFuelC : sysFuelA;

          const motherVoyagesA = Number(rm.strategyComparison?.strategyA?.voyages || rm['voyages_year'] || 12);
          const motherVoyagesC = Number(rm.strategyComparison?.strategyC?.voyages || motherVoyagesA);
          const motherFuelA = rm.strategyComparison?.strategyA?.total_fuel_cost || (Number(rm['total_fuel_cost'] || rm['lng_fuel_cost']) || 0);
          const motherFuelC = rm.strategyComparison?.strategyC?.total_fuel_cost || motherFuelA;

          let feederVoyagesA = 0;
          let feederVoyagesC = 0;
          let feederFuelA = 0;
          let feederFuelC = 0;
          for (const f of feederCombo) {
            feederVoyagesA += Number(f.strategyComparison?.strategyA?.voyages || f['voyages_year'] || 0);
            feederVoyagesC += Number(f.strategyComparison?.strategyC?.voyages || f.strategyComparison?.strategyA?.voyages || f['voyages_year'] || 0);
            feederFuelA += Number(f.strategyComparison?.strategyA?.total_fuel_cost || f['total_fuel_cost'] || f['lng_fuel_cost'] || 0);
            feederFuelC += Number(f.strategyComparison?.strategyC?.total_fuel_cost || f.strategyComparison?.strategyA?.total_fuel_cost || f['total_fuel_cost'] || f['lng_fuel_cost'] || 0);
          }

          const systemStrategyComparison = {
            strategyA: {
              name: 'Strategi 1 (Lean RTD - Capex Saver)',
              cargo_per_trip_m3: (rm['Kapasitas Kapal (m3)'] || 0) * 0.65,
              storage_total_m3: sysStorageA,
              days_delivered: feederCombo[0]?.days_stock || feederCombo[0]?.['RTD (day)'] || 4,
              voyages: motherVoyagesA + feederVoyagesA,
              mother_voyages: motherVoyagesA,
              feeder_voyages: feederVoyagesA,
              mother_fuel_cost: motherFuelA,
              feeder_fuel_cost: feederFuelA,
              total_fuel_cost: sysFuelA,
              capex_usd: sysCapexA,
              opex_usd: sysOpexA,
              total_cost_usd_mmbtu: sysCostA,
            },
            strategyC: {
              name: 'Strategi 2 (Optimal Existing-Tank - Trip & Fuel Saver)',
              cargo_per_trip_m3: Math.min((rm['Kapasitas Kapal (m3)'] || 0) * (params.filling_pct || 0.98), sysStorageA * 0.9),
              storage_total_m3: sysStorageC,
              days_delivered: feederCombo[0]?.days_stock || 5,
              voyages: motherVoyagesC + feederVoyagesC,
              mother_voyages: motherVoyagesC,
              feeder_voyages: feederVoyagesC,
              mother_fuel_cost: motherFuelC,
              feeder_fuel_cost: feederFuelC,
              total_fuel_cost: sysFuelC,
              capex_usd: sysCapexC,
              opex_usd: sysOpexC,
              total_cost_usd_mmbtu: sysCostC,
            },
            selected: winningKey,
            winnerKey: winningKey,
            winningStrategy: winningKey,
            selectedName: winnerName,
            winnerName: winnerName,
            costDiffMmbtu: Math.abs(sysCostA - minSysCost),
            savingsAnnualUSD: Math.abs(sysOpexA - (winningKey === 'C' ? sysOpexC : sysOpexA)),
            reason: recommendationReason,
            recommendationReason: recommendationReason,
            motherStrategy: rm.strategyComparison,
            feederStrategy: feederCombo[0]?.strategyComparison,
          };
          systemStrategyComparison.strategy1 = systemStrategyComparison.strategyA;
          systemStrategyComparison.strategy2 = systemStrategyComparison.strategyC;

          const discRate = params.discount_rate != null ? Number(params.discount_rate) : 0.10;
          const crfVal = calculateCRF(discRate, Pyears);
          const annualCapexCRF = activeSysCapex * crfVal;
          const sysLogisticsCost = minSysCost;
          const mmbtuPerTonLng = (54.0 * 1000) / 1055.056;
          const rawHargaLng = Number(params.harga_lng) || 350.0;
          const hargaLngUsdTon = rawHargaLng > 50 ? rawHargaLng : (rawHargaLng * mmbtuPerTonLng);
          const hargaLngUsdMmbtu = rawHargaLng > 50 ? (rawHargaLng / mmbtuPerTonLng) : rawHargaLng;

          // Hulu pembelian LNG oleh Mother sudah menanggung kebutuhan cluster + loss Mother;
          // tambahkan kompensasi susut kargo Feeder tanpa double-count kargo dasar.
          const motherPurchasePeriodUsd = Number(rm.fuelAnalysis?.financialSummary?.loadedLngPurchasePeriodUsd || 0);
          const feederLossPeriodUsd = feederCombo.reduce((acc, f) => {
            const fLoss = Number(f['Cargo Loss (ton/trip)'] ?? f.fuelAnalysis?.fuelPerTrip?.cargoLossTon ?? 0);
            const fTrips = Number(f.fuelAnalysis?.tripsPeriod ?? f['voyages_year'] ?? 0);
            return acc + (fLoss * fTrips * hargaLngUsdTon);
          }, 0);
          const effectiveHsMolPrice = (motherPurchasePeriodUsd > 0 && annualMmbtu > 0)
            ? ((motherPurchasePeriodUsd + feederLossPeriodUsd) / annualMmbtu)
            : hargaLngUsdMmbtu;
          const sysDeliveredCost = sysLogisticsCost + effectiveHsMolPrice;

          const allHsVessels = [rm, ...feederCombo];
          const totLoadedLngTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v.fuelAnalysis?.loadedLngTon || 0), 0);
          const totDeliveredLngTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Delivered LNG (ton/trip)'] || 0), 0);
          const totDeliveredMmbtuTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Delivered MMBTU (trip)'] || 0), 0);
          const totCargoLossTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Cargo Loss (ton/trip)'] || 0), 0);
          const totMdoEqTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v.fuelAnalysis?.fuelPerTrip?.fuelNeedTotalTon ?? v.fuelAnalysis?.fuelPerTrip?.mdoEqDemandTon ?? 0), 0);
          const totUsefulGJTrip = allHsVessels.reduce((acc, v) => acc + Number(v.fuelAnalysis?.fuelPerTrip?.usefulEnergyGJ || 0), 0);
          const totNbogGenTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v.fuelAnalysis?.fuelPerTrip?.naturalBogGenTon || 0), 0);
          const totDefLngTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Defisit LNG (ton/trip)'] ?? v.fuelAnalysis?.fuelPerTrip?.defLngTon ?? 0), 0);
          const totSurplusBogTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Surplus BOG (ton/trip)'] ?? v.fuelAnalysis?.fuelPerTrip?.surplusBogTon ?? 0), 0);
          const totPilotMdoTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Pilot MDO (ton/trip)'] ?? v.fuelAnalysis?.fuelPerTrip?.pilotMdoTon ?? 0), 0);
          const totBogToEngineTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['BOG to Engine (ton/trip)'] ?? v.fuelAnalysis?.fuelPerTrip?.bogToEngineTon ?? 0), 0);
          const totForcedLngTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Forced LNG (ton/trip)'] ?? v.fuelAnalysis?.fuelPerTrip?.forcedLngTon ?? 0), 0);
          const totOilBackupTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['Backup MDO (ton/trip)'] ?? v.fuelAnalysis?.fuelPerTrip?.oilBackupTon ?? 0), 0);
          const totMdoCashTonTrip = allHsVessels.reduce((acc, v) => acc + Number(v['MDO Cash (ton/trip)'] ?? v.fuelAnalysis?.fuelPerTrip?.mdoCashTon ?? 0), 0);
          const totFleetReq = allHsVessels.reduce((acc, v) => acc + Number(v['Fleet Required (Integer)'] || v.fuelAnalysis?.fleetRequired || 1), 0);

          const motherTripFuelCash = Number(rm.fuelAnalysis?.fuelPerTrip?.fuelCashUsd) || (Number(rm['total_fuel_cost'] || rm['lng_fuel_cost']) / Math.max(1, Number(rm['voyages_year'] || 12)));
          const feederTripFuelCash = feederCombo.reduce((acc, f) => acc + (Number(f.fuelAnalysis?.fuelPerTrip?.fuelCashUsd) || (Number(f['total_fuel_cost'] || f['lng_fuel_cost']) / Math.max(1, Number(f['voyages_year'] || 30)))), 0);
          const sysFuelCashPerTrip = motherTripFuelCash + feederTripFuelCash;
          const isHsAllOil = allHsVessels.every(v => Boolean(v['is_pure_bbm'] || v.fuelAnalysis?.engineMode === 'OIL'));
          const hsAllowForcedFlag = allHsVessels.some(v => v.fuelAnalysis?.allowForcedLng !== false);

          const sysFuelAnalysis = {
            engineVersion: 'V2',
            allowForcedLng: hsAllowForcedFlag,
            engineMode: `${rm.fuelAnalysis?.engineTypeV2 || rm.fuelAnalysis?.engineMode || 'Non-LNG'} (Mother) + ${feederCombo.map(f => f.fuelAnalysis?.engineTypeV2 || f.fuelAnalysis?.engineMode || 'Non-LNG').join(', ')} (Feeders)`,
            description: `Hub & Spoke: 1 Mother LNGC + ${numFeeders} Feeder LNGC (BBM Engine V2)`,
            isDualFuel: !isHsAllOil && allHsVessels.some(v => v.fuelAnalysis?.isDualFuel),
            loadedLngTon: totLoadedLngTonTrip,
            financialSummary: {
              crf: crfVal,
              annualCapexUsd: annualCapexCRF,
              annualOpexUsd: activeSysOpex,
              totalAnnualCostUsd: annualCapexCRF + activeSysOpex,
              annualDeliveredMmbtu: annualMmbtu,
              logisticsCostUsdMmbtu: sysLogisticsCost,
              deliveredCostUsdMmbtu: sysDeliveredCost,
              annualFuelCashUsd: activeHsFuelAnnual,
              fuelCashPeriodUsd: activeHsFuelAnnual,
            },
            cargoPerTrip: {
              loadedLngTon: totLoadedLngTonTrip,
              deliveredLngTon: totDeliveredLngTonTrip,
              deliveredMmbruHhv: totDeliveredMmbtuTrip,
            },
            fuelPerTrip: {
              fuelNeedTotalTon: totMdoEqTonTrip,
              mdoEqDemandTon: totMdoEqTonTrip,
              usefulEnergyGJ: totUsefulGJTrip,
              naturalBogGenTon: totNbogGenTonTrip,
              pilotMdoTon: totPilotMdoTonTrip,
              bogToEngineTon: totBogToEngineTonTrip,
              defLngTon: totDefLngTonTrip,
              surplusBogTon: totSurplusBogTonTrip,
              forcedLngTon: totForcedLngTonTrip,
              oilBackupTon: totOilBackupTonTrip,
              mdoCashTon: totMdoCashTonTrip,
              unroutedBogTon: totSurplusBogTonTrip,
              cargoLossTon: totCargoLossTonTrip,
              fuelCashUsd: sysFuelCashPerTrip,
            },
            phaseResults: aggregatePhaseResults(allHsVessels),
            annualFuelCashUsd: activeHsFuelAnnual,
            fleetMetrics: {
              requiredFleetSize: totFleetReq,
            },
            fleetRequired: totFleetReq,
            mother: rm.fuelAnalysis,
            feeders: feederCombo.map(f => f.fuelAnalysis),
          };

          const avgHsUtil = allHsVessels.reduce((acc, v) => acc + Number(v['Utilitasi_Factor_LNGC'] || 0), 0) / Math.max(1, allHsVessels.length);
          const minHsMaxUtil = Math.min(...allHsVessels.map(v => Number(v['Batas_Maksimum_Utilisasi_LNGC'] || 97.3)));

          const row = {
            'No. Skenario': globalScenarioId,
            'Skenario Hub': hub,
            'Probability': partition.map(p => p.length).join(':'),
            'System CAPEX (USD)': activeSysCapex,
            'System OPEX (USD/year)': activeSysOpex,
            'System Cost (USD/MMBTU)': minSysCost,
            // Universal fallback aliases for seamless UI/Export compatibility
            'Total Cost (USD/MMBTU)': minSysCost,
            'Total Cost USD/MMBTU': minSysCost,
            'Total CAPEX (USD)': activeSysCapex,
            'Total OPEX (USD/year)': activeSysOpex,
            'Logistics Cost (USD/MMBTU)': sysLogisticsCost,
            'Delivered Cost (USD/MMBTU)': sysDeliveredCost,
            'Delivered LNG (ton/trip)': totDeliveredLngTonTrip,
            'Cargo Loss (ton/trip)': totCargoLossTonTrip,
            'Fleet Required (Integer)': totFleetReq,
            'Utilitasi_Factor_LNGC': parseFloat(avgHsUtil.toFixed(2)),
            'Batas_Maksimum_Utilisasi_LNGC': minHsMaxUtil,
            'horizonDays': annualDaysHS,
            'Horizon (Hari)': annualDaysHS,
            'is_pure_bbm': isHsAllOil,
            fuelAnalysis: sysFuelAnalysis,
            'Nama Kapal': combinedVessel,
            'Rute': combinedRute,
            'Draft (m)': Math.max(rm['Draft (m)'] || 0, ...feederCombo.map(f => f['Draft (m)'] || 0)),
            'Kapasitas Kapal (m3)': rm['Kapasitas Kapal (m3)'] || 0,
            'Total Jarak (NM)': (rm['Total Jarak (NM)'] || 0) + feederCombo.reduce((acc, f) => acc + (f['Total Jarak (NM)'] || 0), 0),
            'storage_per_location': combinedStoragePerLoc,
            'storage_per_loc': combinedStoragePerLoc,
            'selected_storage': hubStorageM3,
            'selected_storage Total': hubStorageM3,
            'storageTotalM3': Object.values(combinedStoragePerLoc).reduce((a, b) => a + b, 0),
            'rent_cost': totalRent,
            'port_cost': totalPort,
            'lng_fuel_cost': totalFuel,
            'total_fuel_cost': totalFuel,
            'winningStrategy': winningKey,
            'strategyName': winnerName,
            'strategyComparison': systemStrategyComparison,
            'method': 'hub-spoke',
            'Terminal CAPEX (USD)': rm['Terminal CAPEX (USD)'] || 0,
            'Terminal Jetty CAPEX (USD)': rm['Terminal Jetty CAPEX (USD)'] || 0,
            'Terminal Trestle CAPEX (USD)': rm['Terminal Trestle CAPEX (USD)'] || 0,
            'Jetty CAPEX (USD)': allHsVessels.reduce((acc, v) => acc + Number(v['Jetty CAPEX (USD)'] || 0), 0),
            'Trestle CAPEX (USD)': allHsVessels.reduce((acc, v) => acc + Number(v['Trestle CAPEX (USD)'] || 0), 0),
            capex_jetty_terminal: rm.capex_jetty_terminal || 0,
            capex_trestle_terminal: rm.capex_trestle_terminal || 0,
            isCustomTerminal: rm.isCustomTerminal,
            terminalPolicy: rm.terminalPolicy,
          };

          for (const [k, v] of Object.entries(rm)) row[`M_${k}`] = v;
          for (let fi = 0; fi < numFeeders; fi++) {
            for (const [k, v] of Object.entries(feederCombo[fi])) row[`F${fi + 1}_${k}`] = v;
            row[`F${fi + 1}_Spokes`] = partition[fi].join(', ');
          }

          if (Array.isArray(rm.routeLegs)) {
            rm.routeLegs = rm.routeLegs.map(leg => {
              if (!Array.isArray(leg.waypoints) || leg.waypoints.length === 0) return leg;
              const newWps = [...leg.waypoints];
              const oBerth = rm.berthData?.[leg.origin];
              const dBerth = rm.berthData?.[leg.dest];
              if (oBerth && (oBerth.berthLat != null || oBerth.lat != null)) {
                newWps[0] = [oBerth.berthLat ?? oBerth.lat, oBerth.berthLon ?? oBerth.lon];
              }
              if (dBerth && (dBerth.berthLat != null || dBerth.lat != null)) {
                newWps[newWps.length - 1] = [dBerth.berthLat ?? dBerth.lat, dBerth.berthLon ?? dBerth.lon];
              }
              return { ...leg, waypoints: newWps };
            });
          }
          row['M_routeLegs'] = rm.routeLegs || [];
          for (let fi = 0; fi < numFeeders; fi++) {
            row[`F${fi + 1}_routeLegs`] = feederCombo[fi].routeLegs || [];
          }

          // ── KONSOLIDASI TITIK SANDAR (BERTH & JETTY) TUNGGAL DI HUB ──
          // Hub jetty mengikuti kapal dengan draft terbesar (Mother Vessel)
          const hubLoc = hub;
          const motherHubBerth = rm.berthData?.[hubLoc];

          // Buat wadah berthData gabungan
          const unifiedBerthData = {};
          if (rm.berthData) {
            for (const [k, v] of Object.entries(rm.berthData)) {
              unifiedBerthData[k] = { ...v };
            }
          }

          // Sinkronisasi Feeder agar menggunakan titik jetty Hub milik Mother (draft terbesar)
          for (let fi = 0; fi < numFeeders; fi++) {
            const fRow = feederCombo[fi];
            if (motherHubBerth) {
              if (!fRow.berthData) fRow.berthData = {};
              fRow.berthData[hubLoc] = { ...motherHubBerth };

              // Sesuaikan waypoints rute Feeder agar titik awal/akhir di Hub persis di titik Mother
              const hubPt = [motherHubBerth.berthLat, motherHubBerth.berthLon];
              if (Array.isArray(fRow.waypoints) && fRow.waypoints.length > 0) {
                fRow.waypoints = [...fRow.waypoints];
                fRow.waypoints[0] = hubPt;
                if (fRow.waypoints.length > 1) {
                  const lastPt = fRow.waypoints[fRow.waypoints.length - 1];
                  const distLastToHub = Math.hypot(lastPt[0] - hubPt[0], lastPt[1] - hubPt[1]);
                  if (distLastToHub < 0.2) {
                    fRow.waypoints[fRow.waypoints.length - 1] = hubPt;
                  }
                }
              }

              if (Array.isArray(fRow.routeLegs)) {
                fRow.routeLegs = fRow.routeLegs.map(leg => {
                  if (!Array.isArray(leg.waypoints) || leg.waypoints.length === 0) return leg;
                  const newWps = [...leg.waypoints];
                  const oBerth = (leg.origin === hubLoc) ? motherHubBerth : fRow.berthData?.[leg.origin];
                  const dBerth = (leg.dest === hubLoc) ? motherHubBerth : fRow.berthData?.[leg.dest];
                  if (oBerth && (oBerth.berthLat != null || oBerth.lat != null)) {
                    newWps[0] = [oBerth.berthLat ?? oBerth.lat, oBerth.berthLon ?? oBerth.lon];
                  }
                  if (dBerth && (dBerth.berthLat != null || dBerth.lat != null)) {
                    newWps[newWps.length - 1] = [dBerth.berthLat ?? dBerth.lat, dBerth.berthLon ?? dBerth.lon];
                  }
                  return { ...leg, waypoints: newWps };
                });
              }
            }

            // Masukkan berth Spoke dari Feeder ke unifiedBerthData
            if (fRow.berthData) {
              for (const [locName, bData] of Object.entries(fRow.berthData)) {
                if (locName !== hubLoc && !unifiedBerthData[locName]) {
                  unifiedBerthData[locName] = { ...bData };
                }
              }
            }

            row[`F${fi + 1}_berthData`] = fRow.berthData;
            row[`F${fi + 1}_waypoints`] = fRow.waypoints;
            row[`F${fi + 1}_routeLegs`] = fRow.routeLegs;
          }

          if (motherHubBerth) {
            unifiedBerthData[hubLoc] = { ...motherHubBerth };
          }
          row['berthData'] = unifiedBerthData;
          row['M_berthData'] = rm.berthData;

          // Agregasi Port Stay Summary untuk Sistem Hub & Spoke
          const totPortH = parseFloat(((rm.portStaySummary?.totalPortStayHours || 0) + feederCombo.reduce((acc, f) => acc + (f.portStaySummary?.totalPortStayHours || 0), 0)).toFixed(3));
          const totSailH = parseFloat(((rm.portStaySummary?.sailingHours || 0) + feederCombo.reduce((acc, f) => acc + (f.portStaySummary?.sailingHours || 0), 0)).toFixed(3));
          const totRotH = parseFloat((totPortH + totSailH).toFixed(3));
          const totRtdD = parseFloat((totRotH / 24).toFixed(3));

          row.portStaySummary = {
            totalPortStayHours: totPortH,
            sailingHours: totSailH,
            totalRotationHours: totRotH,
            rtdDays: totRtdD,
            vesselSizeClass: rm.portStaySummary?.vesselSizeClass || 'kecil',
            mother: rm.portStaySummary,
            feeders: feederCombo.map((f, idx) => ({ feederIndex: idx + 1, ...f.portStaySummary })),
          };
          row.portCallsBreakdown = [
            ...(rm.portCallsBreakdown || []).map(p => ({ ...p, roleDetail: 'Mother Vessel' })),
            ...feederCombo.flatMap((f, idx) => (f.portCallsBreakdown || []).map(p => ({ ...p, roleDetail: `Feeder Vessel ${idx + 1}` }))),
          ];
          row.portCostBreakdown = [
            ...(rm.portCostBreakdown ? [{ role: `Mother (${rm['Nama Kapal']})`, ...rm.portCostBreakdown }] : []),
            ...feederCombo.map((f, idx) => (f.portCostBreakdown ? { role: `Feeder ${idx + 1} (${f['Nama Kapal']})`, ...f.portCostBreakdown } : null)).filter(Boolean),
          ];
          row.facilityCostBreakdown = {
            capexDarat: allHsVessels.reduce((acc, v) => acc + Number(v.facilityCostBreakdown?.capexDarat || 0), 0),
            capexLautSpoke: allHsVessels.reduce((acc, v) => acc + Number(v.facilityCostBreakdown?.capexLautSpoke || 0), 0),
            capexTerminal: Number(rm.facilityCostBreakdown?.capexTerminal || 0),
            opexDarat3Pct: allHsVessels.reduce((acc, v) => acc + Number(v.facilityCostBreakdown?.opexDarat3Pct || 0), 0),
            opexLaut5Pct: allHsVessels.reduce((acc, v) => acc + Number(v.facilityCostBreakdown?.opexLaut5Pct || 0), 0),
            opexTerminal5Pct: Number(rm.facilityCostBreakdown?.opexTerminal5Pct || 0),
            opexAnnualized365: Math.round(activeSysOpex * (365 / Math.max(1, horizonDays))),
          };
          row.totalPortStayHours = totPortH;
          row.sailingHours = totSailH;
          row.totalRotationHours = totRotH;
          row.rtdDays = totRtdD;
          row.RTD = totRtdD;
          row['RTD (Hari)'] = totRtdD;

          // Agregasi Fuel Analysis & Dual Unit Cost untuk Sistem Hub & Spoke
          sysFuelAnalysis.mother = rm.fuelAnalysis;
          sysFuelAnalysis.feeders = feederCombo.map((f, idx) => ({ feederIndex: idx + 1, ...f.fuelAnalysis }));
          row.fuelAnalysis = sysFuelAnalysis;
          row['Logistics Cost (USD/MMBTU)'] = sysLogisticsCost;
          row['Delivered Cost (USD/MMBTU)'] = sysDeliveredCost;
          row['Fleet Required (Integer)'] = totFleetReq;

          total.push({ row, feederCombo, rm, partition });
          recordFleetChampion(hsFleetChampionMap, row, { isHubSpoke: true });
          if (total.length >= 60) {
            total.sort((a, b) => a.row['System Cost (USD/MMBTU)'] - b.row['System Cost (USD/MMBTU)']);
            total.length = 25;
          }
        }
      }
        }
      }

      if (sinceYield >= 100 || Date.now() - lastYieldMs >= 200) {
        await yieldToEventLoop();
        sinceYield = 0;
        lastYieldMs = Date.now();
      }

      if (typeof onCheckpoint === 'function' && (sinceCheckpoint >= 250 || Date.now() - lastCheckpointMs >= 30000 || processedGlobalBig === totalPartitionsAllHubsBig)) {
        total.sort((a, b) => a.row['System Cost (USD/MMBTU)'] - b.row['System Cost (USD/MMBTU)']);
        if (total.length > 25) total.length = 25;
        try {
          await onCheckpoint({
            totalPartitions: totalPartitionsAllHubsBig.toString(),
            processedPartitions: processedGlobalBig.toString(),
            percent: calcHsPct(),
            detail: `Checkpoint Hub #${hubIdx + 1}/${locs.length}: partisi ${processedGlobalBig.toString()}/${totalPartitionsAllHubsBig.toString()}`,
            checkpointPayload: {
              hubIndex: hubIdx,
              hubPartitionOffset: hubProcessedBig.toString(),
              topCombos: total.slice(0, 25).map(compactComboItemForCheckpoint),
              vesselEvaluations: compactVesselEvaluationsList(Array.from(hsEvalMap.values()), { maxEntries: 600 }),
              fleetChampions: finalizeFleetChampionsList(hsFleetChampionMap),
              engineTerminalLogs: hsLogs.slice(0, 250),
              globalScenarioId,
            },
          });
        } catch (cpErr) {
          console.warn('[Checkpoint Hub-Spoke] Gagal menulis checkpoint berkala:', cpErr?.message);
        }
        sinceCheckpoint = 0;
        lastCheckpointMs = Date.now();
      }
    }
  }

  total.sort((a, b) => a.row['System Cost (USD/MMBTU)'] - b.row['System Cost (USD/MMBTU)']);
  const top20 = total.slice(0, 20);

  // Re-number scenarios sequentially
  top20.forEach((t, idx) => { t.row['No. Skenario'] = idx + 1; });

  const result = { rankings: [], mother: [], system: [] }; // TAMBAH rankings
  for (let i = 1; i <= numFeeders; i++) result[`feeder${i}`] = [];

  for (const { row, feederCombo, rm } of top20) {
    result.rankings.push(row); // PENTING: Untuk dibaca oleh sidebar UI Frontend!
    result.system.push(row);
    
    const mRow = { 'No. Skenario': row['No. Skenario'], 'Skenario Hub': row['Skenario Hub'] };
    for (const [k, v] of Object.entries(rm)) mRow[k] = v;
    result.mother.push(mRow);

    for (let i = 0; i < numFeeders; i++) {
      const fRow = { 'No. Skenario': row['No. Skenario'], 'Skenario Hub': row['Skenario Hub'] };
      for (const [k, v] of Object.entries(feederCombo[i])) fRow[k] = v;
      fRow['Spokes'] = row[`F${i + 1}_Spokes`];
      result[`feeder${i + 1}`].push(fRow);
    }
  }
  result.vesselEvaluations = Array.from(hsEvalMap.values()).map((ev, idx) => ({ ...ev, no: idx + 1 }));
  result.fleetChampions = finalizeFleetChampionsList(hsFleetChampionMap);
  result.engineTerminalLogs = buildWinningComboTerminalLogs({
    isHubSpoke: true,
    winnerItem: top20[0] || null,
    sampleLogs: hsLogs,
    totalPartitions: totalPartitionsAllHubsBig,
  });
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// SENSITIVITY ANALYSIS (Tornado Chart)
// Runs the base single-vessel engine with ±variations on each param.
// Python: run_sensitivity_analysis()
//
// @param {object} baseInput  – same as runSupplyChainModel input
// @param {string[]} testVars – param keys to vary, e.g. ['harga_lng','inflation_rate']
// @param {number[]} variations – fractional changes e.g. [-0.2,-0.1,0,0.1,0.2]
// @returns {{ baseResult, sensitivity: { varName: { pct: topCost } } }}
// ─────────────────────────────────────────────────────────────────────────────
async function runSensitivityAnalysis(baseInput, testVars, variations) {
  const _vars = Array.isArray(testVars) && testVars.length
    ? testVars
    : ['harga_lng', 'inflation_rate', 'loading_hour', 'maintenance_days'];
  const _vars2 = Array.isArray(variations) && variations.length
    ? variations
    : [-0.20, -0.10, 0, 0.10, 0.20];

  // Run base case
  const baseRows = await runSupplyChainModel(baseInput);
  const baseCost = baseRows[0] ? baseRows[0]['Total Cost (USD/MMBTU)'] : null;

  const sensitivity = {};

  for (const v of _vars) {
    sensitivity[v] = {};
    for (const pct of _vars2) {
      const variedParams = { ...baseInput.params };
      const baseVal = variedParams[v];
      if (typeof baseVal !== 'number') {
        sensitivity[v][pct] = null;
        continue;
      }
      variedParams[v] = baseVal * (1 + pct);

      let variedInflationFactor = baseInput.inflationFactor;
      if (v === 'inflation_rate') {
        const baseYear = 2022;
        variedInflationFactor = Math.pow(1 + variedParams.inflation_rate, (variedParams.analysis_year || 2030) - baseYear);
      }

      const rows = await runSupplyChainModel({ ...baseInput, params: variedParams, inflationFactor: variedInflationFactor, resultLimit: 1 });
      sensitivity[v][pct] = rows[0] ? rows[0]['Total Cost (USD/MMBTU)'] : null;
    }
  }

  return { baseCost, baseResult: baseRows[0] || null, sensitivity };
}

module.exports = {
  solveExactOptimalRoutesForVessel,
  runSupplyChainModel,
  runTwoVesselProbabilityModel,
  normalizeRiskSelections,
  buildRiskDB,
  buildRiskSelectionSummary,
  RISK_SECTION_DETAILS,
  runSupplyChainModelRisk,
  runTwoVesselProbabilityModelRisk,
  runHubSpokeSingleModel,
  runHubSpokeSingleModelRisk,
  runHubSpokeTwoVesselModel,
  runHubSpokeTwoVesselModelRisk,
  runNVesselProbabilityModel,
  runNVesselProbabilityModelRisk,
  runHubSpokeNVesselModel,
  runHubSpokeNVesselModelRisk,
  countStirlingPartitions,
  generatePartitionsGenerator,
  generatePartitions,
  evaluateCapacityLowerBound,
  hitungBiayaPelabuhan,
  runSensitivityAnalysis,
  // Layer 1 Infrastructure Cost Engine & Lookups
  calculateReferenceCaseCapex,
  getInflationMultiplier,
  getKursUsdIdr,
  getTankStorageCapex,
  getOrfCapex,
  getRegasPumpCapex,
  getJettyLngcCapex,
  getJettyFsruCapex,
  getTrestleCapex,
  getTrestlePipelineCapex,
  getOffshorePipelineCapex,
  getOnshorePipelineCapex,
  getFsruCost,
  getFsuCost,
  fsruData,
  fsuData,
  calculateReferenceCaseCapex,
  evaluateAllReferenceCases,
  resolveTerminalData,
  calculateTerminalCompatibilityAndSurcharge,
  isCustomTerminal,
  terminalMasterList,
};