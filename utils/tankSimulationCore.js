/**
 * tankSimulationCore.js (Backend CommonJS)
 * Shared single-source deterministic shore-tank & ship-synchronized supply simulation core (Rev.9.1).
 * Unifies:
 *  - A01: Design vs Actual Served Energy, Volume Service Level (%), & Actual Unit Cost
 *  - A02: Ship-synchronized cluster / Milk-Run / Hub-Spoke / P2P voyage cadence & cargo conservation
 *  - A03: Initial inventory mode ('startup' 0% vs 'steady_state' user-defined % default 50%)
 *  - A04: Physical unpumpable heel stop at 5% (Opsi 1 - blackout starts at heelLimitM3)
 *  - FAIL-02: Inclusive daily & 3-hourly sub-annual time-series repetition
 *  - FAIL-04: Single-source M11W2 dry-dock & Spot Charter replacement evaluation
 */

const STEP_HOURS = 3;
const STEPS_PER_DAY = 24 / STEP_HOURS;

function parseTsUtcMs(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(`${s}T00:00:00Z`);
  const isoLike = s.replace(' ', 'T');
  const withTz = /[Zz]|[+-]\d{2}:?\d{2}$/.test(isoLike) ? isoLike : `${isoLike}Z`;
  const t = Date.parse(withTz);
  return Number.isFinite(t) ? t : Date.parse(isoLike);
}

function computeTimeSeriesSpanDays(tsStrings, minMs, maxMs, lastStr) {
  const msSpan = maxMs - minMs;
  if (msSpan <= 0) return 1;
  const hasSubDayTicks = tsStrings.some(
    (s) => /\d{2}:\d{2}/.test(s) && !/(?:^|[T\s])00:00(?::00(?:\.\d+)?)?(?:Z)?$/i.test(s)
  );
  const endsAtMidnight = !/\d{2}:\d{2}/.test(lastStr) || /(?:^|[T\s])00:00(?::00(?:\.\d+)?)?(?:Z)?$/i.test(lastStr);
  const stepOffsetMs = !hasSubDayTicks ? 86400000 : (endsAtMidnight ? 0 : (STEP_HOURS * 3600 * 1000));
  return Math.max(1, Math.round((msSpan + stepOffsetMs) / 86400000));
}

function repeatSubAnnualTimeSeries(rawSeries, targetDays = 365) {
  if (!Array.isArray(rawSeries) || rawSeries.length === 0) return rawSeries;
  const parsedRows = rawSeries.map((r, idx) => {
    const tsStr = String(r?.['Timestamp'] || r?.timestamp || r?.date || r?.['Tanggal'] || '').trim();
    const parsedMs = parseTsUtcMs(tsStr);
    const ms = Number.isFinite(parsedMs) ? parsedMs : null;
    return { r, idx, ms, tsStr };
  });
  const validRows = parsedRows.filter((x) => x.ms != null).sort((a, b) => a.ms - b.ms);
  if (validRows.length === 0) return rawSeries;

  const minMs = validRows[0].ms;
  const maxMs = validRows[validRows.length - 1].ms;
  const lastStr = validRows[validRows.length - 1].tsStr;
  const rawSpanDays = computeTimeSeriesSpanDays(
    validRows.map((x) => x.tsStr),
    minMs,
    maxMs,
    lastStr
  );
  if (rawSpanDays >= targetDays) return rawSeries;

  const cycleMs = rawSpanDays * 86400000;
  const targetEndMs = minMs + targetDays * 86400000;
  const expanded = [];
  const seen = new Set();
  const maxCycles = Math.ceil(targetDays / rawSpanDays) + 1;
  const pad = (n) => String(n).padStart(2, '0');

  for (let c = 0; c < maxCycles; c++) {
    const offsetMs = c * cycleMs;
    for (const item of parsedRows) {
      if (item.ms == null) continue;
      if (c > 0 && item.ms >= minMs + cycleMs) continue;
      const newMs = item.ms + offsetMs;
      if (newMs >= targetEndMs) continue;
      const dObj = new Date(newMs);
      const dPart = `${dObj.getUTCFullYear()}-${pad(dObj.getUTCMonth() + 1)}-${pad(dObj.getUTCDate())}`;
      const hPart = `${pad(dObj.getUTCHours())}:${pad(dObj.getUTCMinutes())}`;
      const hasTime = Boolean(
        item.r?.is3Hourly ||
        item.r?.Jam != null ||
        /\d{2}:\d{2}/.test(String(item.r?.timestamp || item.r?.Timestamp || ''))
      );
      const fullTs = hasTime ? `${dPart} ${hPart}` : dPart;
      const locKey = item.r?.['Nama Lokasi Penerima'] || item.r?.location || item.r?.['Nama Lokasi'] || '';
      const dedupeKey = `${locKey}|${fullTs}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      expanded.push({
        ...item.r,
        rowNum: expanded.length + 1,
        date: dPart,
        Tanggal: dPart,
        Jam: hasTime ? hPart : item.r?.Jam,
        timestamp: fullTs,
        Timestamp: fullTs,
      });
    }
  }
  return expanded;
}

/**
 * Normalize A03 initial tank inventory setting.
 * Defaults to 'startup' (0%) unless explicitly set to 'steady_state' (default 50%).
 */
function normalizeInitialInventoryConfig({
  params = {},
  initialInventoryMode,
  initial_inventory_mode,
  initialTankPct,
  initial_tank_pct,
  fillingPct = 0.98,
  unpumpablePct = 0.05,
} = {}) {
  const fillPct = Number.isFinite(Number(fillingPct)) && Number(fillingPct) > 0 ? Number(fillingPct) : 0.98;
  const rawMode = String(
    initialInventoryMode ??
    initial_inventory_mode ??
    params?.initial_inventory_mode ??
    params?.initialInventoryMode ??
    'startup'
  ).trim().toLowerCase();

  const isSteady =
    rawMode === 'steady_state' ||
    rawMode === 'steady-state' ||
    rawMode === 'steady' ||
    rawMode === 'steady_state_pct';

  if (!isSteady) {
    return {
      mode: 'startup',
      initialPct: 0,
      initialFraction: 0,
      unpumpablePct: Number.isFinite(Number(unpumpablePct)) ? Number(unpumpablePct) : 0.05,
      label: 'Startup / Commissioning (0%)',
    };
  }

  const maxPct = Math.round(fillPct * 1000) / 10;
  const rawPct =
    initialTankPct ??
    initial_tank_pct ??
    params?.initial_tank_pct ??
    params?.initialTankPct;
  const parsed = rawPct !== undefined && rawPct !== null && rawPct !== '' ? Number(rawPct) : NaN;
  const clampedPct = Number.isFinite(parsed)
    ? Math.max(0, Math.min(maxPct, Math.round(parsed * 10) / 10))
    : 50;

  return {
    mode: 'steady_state',
    initialPct: clampedPct,
    initialFraction: clampedPct / 100,
    unpumpablePct: Number.isFinite(Number(unpumpablePct)) ? Number(unpumpablePct) : 0.05,
    label: `Steady-State (${clampedPct}%)`,
  };
}

function buildM11W2Window({
  horizonDays = 365,
  calendarYearDays = null,
  maintDays = 10,
  startDate = null,
  m11w2Meta = null,
} = {}) {
  const hDays = Math.max(1, Math.round(Number(horizonDays) || 365));
  const mDays = Math.max(0, maintDays != null ? Number(maintDays) : 10);
  if (mDays <= 0) {
    return { maintDays: 0, mStartDayIdx: null, mEndDayIdx: null, mStartHour: null, mEndHour: null };
  }

  const calDays = Number(calendarYearDays) > 0 ? Number(calendarYearDays) : (hDays <= 366 ? hDays : 365);
  let startDayIdx = Number.isFinite(Number(m11w2Meta?.outageStartDayIdx))
    ? Number(m11w2Meta.outageStartDayIdx)
    : null;

  if (startDayIdx == null) {
    const baseMs = startDate ? parseTsUtcMs(String(startDate).slice(0, 10)) : NaN;
    if (Number.isFinite(baseMs)) {
      const startDt = new Date(baseMs);
      const novStartYear = (startDt.getUTCMonth() > 10 || (startDt.getUTCMonth() === 10 && startDt.getUTCDate() > 8))
        ? startDt.getUTCFullYear() + 1
        : startDt.getUTCFullYear();
      const nov8Ms = Date.UTC(novStartYear, 10, 8);
      startDayIdx = Math.max(0, Math.round((nov8Ms - baseMs) / 86400000));
    } else {
      startDayIdx = Math.round((312 / 365) * Math.min(hDays, calDays));
    }
  }

  const clampedStart = Math.max(0, Math.min(hDays - 1, startDayIdx));
  const clampedEnd = Math.min(hDays, clampedStart + mDays);
  return {
    maintDays: mDays,
    mStartDayIdx: clampedStart,
    mEndDayIdx: clampedEnd,
    mStartHour: clampedStart * 24,
    mEndHour: clampedEnd * 24,
  };
}

function convertMmscfdToLngM3PerDay(mmscfd, hvBtuScf = 1050, mmbtuPerM3 = 23.04) {
  const flow = Number(mmscfd);
  if (!Number.isFinite(flow) || flow <= 0) return 0;
  const ghv = Number(hvBtuScf) > 0 ? Number(hvBtuScf) : 1050;
  const ed = Number(mmbtuPerM3) > 0 ? Number(mmbtuPerM3) : 23.04;
  // 1 MMSCFD * GHV (BTU/SCF) = GHV MMBTU/day (NO / 1000)
  return (flow * ghv) / ed;
}

function buildStepTargetArrayForStop({
  stop,
  horizonDays,
  expandedTimeSeries,
  startDate,
  hvBtuScf,
  mmbtuPerM3,
}) {
  const numSteps = Math.max(1, Math.round(horizonDays * STEPS_PER_DAY));
  const dailyM3Fallback = Number(stop.demandM3Day) || convertMmscfdToLngM3PerDay(stop.demandMmscfd || 0, hvBtuScf, mmbtuPerM3);
  const constantStepM3 = Math.max(0, dailyM3Fallback / STEPS_PER_DAY);
  const targets = new Float64Array(numSteps);
  targets.fill(constantStepM3);

  if (!Array.isArray(expandedTimeSeries) || expandedTimeSeries.length === 0 || !stop.loc) {
    return { targets, constantStepM3, usedTimeSeries: false };
  }

  const normLoc = String(stop.loc).trim().toLowerCase();
  const locRows = expandedTimeSeries.filter((r) => {
    const rLoc = String(r?.['Nama Lokasi Penerima'] || r?.location || r?.targetLoc || r?.['Nama Lokasi'] || '').trim().toLowerCase();
    return rLoc === normLoc;
  });
  if (locRows.length === 0) {
    return { targets, constantStepM3, usedTimeSeries: false };
  }

  const baseMs = startDate ? parseTsUtcMs(String(startDate).slice(0, 10)) : NaN;
  const parsedPts = locRows.map((r) => {
    const tsStr = String(r?.['Timestamp'] || r?.timestamp || r?.date || r?.['Tanggal'] || '').trim();
    const ms = parseTsUtcMs(tsStr);
    const raw3h = r?.['Demand (MMSC / 3-Jam)'] ?? r?.['Demand (MMSC/3-Jam)'] ?? r?.['MMSC / 3-Jam'];
    const valMmscfd = Number(
      r?.['Demand (MMSCFD)'] ??
      r?.demand ??
      r?.['Demand'] ??
      (raw3h != null && raw3h !== '' ? Number(raw3h) * STEPS_PER_DAY : NaN)
    );
    const isSubDay = /\d{2}:\d{2}/.test(tsStr) && !/(?:^|[T\s])00:00(?::00(?:\.\d+)?)?(?:Z)?$/i.test(tsStr);
    return { ms, valMmscfd, isSubDay };
  }).filter((p) => Number.isFinite(p.ms) && Number.isFinite(p.valMmscfd) && p.valMmscfd >= 0)
    .sort((a, b) => a.ms - b.ms);

  if (parsedPts.length === 0) {
    return { targets, constantStepM3, usedTimeSeries: false };
  }

  const t0 = Number.isFinite(baseMs) ? baseMs : parsedPts[0].ms;
  const hasAnySubDay = parsedPts.some((p) => p.isSubDay);
  const convFactor = convertMmscfdToLngM3PerDay(1, hvBtuScf, mmbtuPerM3) / STEPS_PER_DAY;

  const bucketSum = new Float64Array(numSteps);
  const bucketCnt = new Uint16Array(numSteps);

  for (const pt of parsedPts) {
    const offsetHours = (pt.ms - t0) / 3600000;
    if (offsetHours < 0 || offsetHours >= numSteps * STEP_HOURS) continue;
    const stepM3Val = pt.valMmscfd * convFactor;
    if (hasAnySubDay) {
      const idx = Math.floor(offsetHours / STEP_HOURS);
      if (idx >= 0 && idx < numSteps) {
        bucketSum[idx] += stepM3Val;
        bucketCnt[idx] += 1;
      }
    } else {
      const startIdx = Math.floor(offsetHours / STEP_HOURS);
      for (let sub = 0; sub < STEPS_PER_DAY; sub++) {
        const idx = startIdx + sub;
        if (idx >= 0 && idx < numSteps) {
          bucketSum[idx] += stepM3Val;
          bucketCnt[idx] += 1;
        }
      }
    }
  }

  let matchedCount = 0;
  for (let s = 0; s < numSteps; s++) {
    if (bucketCnt[s] > 0) {
      targets[s] = bucketSum[s] / bucketCnt[s];
      matchedCount += 1;
    }
  }

  return { targets, constantStepM3, usedTimeSeries: matchedCount > 0 };
}

function deriveStopOffsetsHours(stops, routeLegs, rtdHours) {
  const m = stops.length;
  if (m <= 1) {
    if (Array.isArray(routeLegs) && routeLegs.length > 0 && Number.isFinite(Number(routeLegs[0]?.hours))) {
      return [Math.max(STEP_HOURS, Math.min(rtdHours * 0.75, Number(routeLegs[0].hours) + STEP_HOURS))];
    }
    const estSailing = Number(stops[0]?.ladenHours || (rtdHours * 0.42));
    return [Math.max(STEP_HOURS, Math.min(rtdHours * 0.75, estSailing))];
  }

  if (Array.isArray(routeLegs) && routeLegs.length > 0) {
    const cumByLoc = new Map();
    let runningHours = 0;
    for (const l of routeLegs) {
      runningHours += Math.max(0, Number(l?.hours ?? l?.sailingHours ?? 0));
      const toName = String(l?.to || l?.target || l?.destination || l?.loc || '').trim().toLowerCase();
      if (Number.isFinite(Number(l?.cumulativeHours))) {
        cumByLoc.set(toName, Number(l.cumulativeHours));
      } else if (toName && !l?.isBallast && !cumByLoc.has(toName)) {
        cumByLoc.set(toName, runningHours);
      }
    }
    const stopOffsets = stops.map((s) => cumByLoc.get(String(s.loc || '').trim().toLowerCase())).filter((h) => Number.isFinite(h));
    if (stopOffsets.length === m) {
      return stopOffsets.map((h) => Math.max(STEP_HOURS, Math.min(rtdHours - STEP_HOURS, h)));
    }
  }

  // Fallback evenly distributed along laden leg (excluding final return ballast leg)
  const ladenPortion = rtdHours * 0.65;
  return stops.map((_, idx) => {
    const frac = (idx + 1) / (m + 0.5);
    return Math.max(STEP_HOURS, Math.min(rtdHours - STEP_HOURS, ladenPortion * frac));
  });
}

function allocateCycleDrops(stopStates, tripCargoCapM3) {
  const headrooms = stopStates.map((st) => Math.max(0, st.usableCapM3 - st.inv));
  const totalHeadroom = headrooms.reduce((a, b) => a + b, 0);
  if (totalHeadroom <= 1e-6 || tripCargoCapM3 <= 1e-6) {
    return stopStates.map(() => 0);
  }
  if (totalHeadroom <= tripCargoCapM3 + 1e-6) {
    return headrooms;
  }

  // Prioritize deficits / critical stops proportionally by headroom deficit need
  const drops = headrooms.map((hr) => (hr / totalHeadroom) * tripCargoCapM3);
  return drops;
}

function runClusterPass({
  stops,
  stopTargetsList,
  stopOffsetsHours,
  rtdHours,
  voyagesYear = null,
  tripCargoCapM3,
  horizonDays,
  initCfg,
  m11w2Window,
  reliefActive,
  fillingPct,
  unpumpablePct,
  mmbtuPerM3,
  recordSeries = false,
}) {
  const numSteps = Math.max(1, Math.round(horizonDays * STEPS_PER_DAY));
  const horizonHours = numSteps * STEP_HOURS;
  const stopStates = stops.map((s, idx) => {
    const capM3 = Math.max(1, Number(s.capM3) || 500);
    const usableCapM3 = capM3 * fillingPct;
    const heelLimitM3 = capM3 * unpumpablePct;
    const initInv = initCfg.mode === 'steady_state'
      ? Math.min(usableCapM3, Math.round(capM3 * initCfg.initialFraction))
      : 0;
    return {
      loc: s.loc,
      idx,
      capM3,
      usableCapM3,
      heelLimitM3,
      initialInvM3: initInv,
      inv: initInv,
      isCommissioned: initCfg.mode === 'steady_state' ? (initInv > heelLimitM3) : false,
      targetDemandM3: 0,
      actualServedM3: 0,
      unservedM3: 0,
      normalOperationUnservedM3: 0,
      maintenanceUnservedM3: 0,
      maintTargetDemandM3: 0,
      totalDeliveredM3: 0,
      deliveriesCount: 0,
      reliefDeliveriesCount: 0,
      blackoutHours: 0,
      normalBlackoutHours: 0,
      maintBlackoutHours: 0,
      preCommissioningHours: 0,
      minOperationalLevelM3: initCfg.mode === 'steady_state' ? initInv : Infinity,
      minMaintLevelM3: Infinity,
      wasCommissionedInMaint: false,
      zeroStepHours: [],
      deliveries: [],
      steps: recordSeries ? [] : null,
      seriesSteps: recordSeries ? [] : null,
    };
  });

  // R02 & N03: Bind cycle dispatch interval & cycle budget strictly to backend OPEX voyagesYear
  // Explicit voyagesYear === 0 produces 0 deliveries; negative voyagesYear is rejected (OK=false)
  const hasRawVoyages = voyagesYear != null && voyagesYear !== '' && Number.isFinite(Number(voyagesYear));
  const rawTargetVoyages = hasRawVoyages ? Number(voyagesYear) : null;
  const isInvalidNegativeVoyages = hasRawVoyages && rawTargetVoyages < 0;
  const isExplicitZeroVoyages = hasRawVoyages && rawTargetVoyages === 0;
  const hasExplicitVoyages = hasRawVoyages && rawTargetVoyages >= 0;
  const targetVoyages = hasExplicitVoyages ? rawTargetVoyages : null;
  const cycleIntervalHours = (hasExplicitVoyages && targetVoyages > 0)
    ? Math.max(rtdHours, horizonHours / targetVoyages)
    : rtdHours;
  const maxCycles = (isInvalidNegativeVoyages || isExplicitZeroVoyages)
    ? 0
    : (hasExplicitVoyages
      ? Math.max(1, Math.ceil(targetVoyages))
      : Math.ceil(horizonHours / Math.max(STEP_HOURS, cycleIntervalHours)) + 1);

  const stepArrivals = new Map(); // stepIdx -> array of { stopIdx, cycleIdx, offsetHours, isRelief }
  let activeCycleRemCargo = new Map();
  let cycleAllocatedDrops = new Map();
  const scheduledCycleSet = new Set();
  const cancelledMaintCycleSet = new Set();

  const isInOutage = (hour) => (
    m11w2Window.maintDays > 0 &&
    m11w2Window.mStartHour != null &&
    m11w2Window.mEndHour != null &&
    hour >= m11w2Window.mStartHour &&
    hour < m11w2Window.mEndHour
  );

  const pushArrival = (stopIdx, cycleIdx, arrivalHour, isRelief) => {
    const stepIdx = Math.max(0, Math.min(numSteps - 1, Math.floor(arrivalHour / STEP_HOURS)));
    if (!stepArrivals.has(stepIdx)) stepArrivals.set(stepIdx, []);
    stepArrivals.get(stepIdx).push({
      stopIdx,
      cycleIdx,
      arrivalHour,
      isRelief,
    });
  };

  const hasNoReliefMaintWindow = (
    !reliefActive &&
    m11w2Window.maintDays > 0 &&
    m11w2Window.mStartHour != null &&
    m11w2Window.mEndHour != null
  );

  if (!hasNoReliefMaintWindow) {
    for (let k = 0; k < maxCycles; k++) {
      const baseHour = k * cycleIntervalHours;
      if (baseHour >= horizonHours - 1e-6) break;
      for (let j = 0; j < stops.length; j++) {
        const arrivalHour = baseHour + stopOffsetsHours[j];
        if (arrivalHour >= horizonHours) continue;
        const inMaint = isInOutage(arrivalHour);
        scheduledCycleSet.add(k);
        pushArrival(j, k, arrivalHour, inMaint && reliefActive);
      }
    }
  } else {
    // Phase 1: Pre-M11W2 regular voyages before dry-dock window
    let lastPreMaintBaseHour = -1;
    let nextCycleId = 0;
    for (let k = 0; k < maxCycles; k++) {
      const baseHour = k * cycleIntervalHours;
      if (baseHour >= horizonHours - 1e-6) break;
      if (baseHour >= m11w2Window.mEndHour) {
        nextCycleId = k;
        break;
      }
      if (baseHour >= m11w2Window.mStartHour) {
        // Vessel in dry-dock during M11W2
        cancelledMaintCycleSet.add(k);
        nextCycleId = k + 1;
        continue;
      }
      let anyScheduledInCycle = false;
      for (let j = 0; j < stops.length; j++) {
        const arrivalHour = baseHour + stopOffsetsHours[j];
        if (arrivalHour >= horizonHours) continue;
        if (isInOutage(arrivalHour)) {
          cancelledMaintCycleSet.add(k);
          continue;
        }
        scheduledCycleSet.add(k);
        anyScheduledInCycle = true;
        pushArrival(j, k, arrivalHour, false);
      }
      if (anyScheduledInCycle) {
        lastPreMaintBaseHour = baseHour;
      }
      nextCycleId = k + 1;
    }

    // Phase 2: Post-M11W2 immediate departure once dry-dock finishes, strictly enforcing
    // physical cycleIntervalHours >= RTD (even if maintDays < RTD) and maxCycles <= ceil(voyagesYear)
    const resumeBaseHour = lastPreMaintBaseHour >= 0
      ? Math.max(m11w2Window.mEndHour, lastPreMaintBaseHour + cycleIntervalHours)
      : m11w2Window.mEndHour;

    for (let m = 0; ; m++) {
      if (scheduledCycleSet.size >= maxCycles) break;
      if (hasExplicitVoyages && (scheduledCycleSet.size + cancelledMaintCycleSet.size) >= (maxCycles + 1)) break;
      const baseHour = resumeBaseHour + (m * cycleIntervalHours);
      if (baseHour >= horizonHours - 1e-6) break;
      const cid = nextCycleId + m;
      let anyArr = false;
      for (let j = 0; j < stops.length; j++) {
        const arrivalHour = baseHour + stopOffsetsHours[j];
        if (arrivalHour >= horizonHours) continue;
        scheduledCycleSet.add(cid);
        anyArr = true;
        pushArrival(j, cid, arrivalHour, false);
      }
      if (!anyArr) break;
    }
  }

  const tripDeliveredTotals = new Map();
  const executedCycleSet = new Set();
  const executedReliefCycleSet = new Set();
  const executedRegularCycleSet = new Set();

  for (let s = 0; s < numSteps; s++) {
    const hStart = s * STEP_HOURS;
    const hEnd = hStart + STEP_HOURS;
    const stepInOutage = isInOutage(hStart);
    const arrivalsHere = stepArrivals.get(s);

    for (let j = 0; j < stops.length; j++) {
      stopStates[j]._stepStartInv = stopStates[j].inv;
      stopStates[j]._stepPreDelInv = null;
      stopStates[j]._stepCargo = 0;
      stopStates[j]._stepRelief = false;
    }

    const arrivalsByStop = new Map();
    if (arrivalsHere && arrivalsHere.length > 0) {
      for (const arr of arrivalsHere) {
        if (!arrivalsByStop.has(arr.stopIdx)) arrivalsByStop.set(arr.stopIdx, []);
        arrivalsByStop.get(arr.stopIdx).push(arr);
      }
      for (const list of arrivalsByStop.values()) {
        list.sort((a, b) => a.arrivalHour - b.arrivalHour);
      }
    }

    // Consume step demand with exact sub-step arrival split (pre-arrival -> discharge -> post-arrival)
    // Eliminates 3-hour discrete grid quantization artifacts while preserving exact mass balance & RTD
    for (let j = 0; j < stops.length; j++) {
      const st = stopStates[j];
      const stepTarget = stopTargetsList[j][s] || 0;
      st.targetDemandM3 += stepTarget;
      if (stepInOutage) {
        st.maintTargetDemandM3 += stepTarget;
      }

      const stopArrs = arrivalsByStop.get(j) || [];
      let served = 0;
      let unservedStep = 0;
      let isBlackout = false;

      const consumeSubStep = (subTarget, subHours) => {
        if (subHours <= 1e-9) return;
        if (!st.isCommissioned) {
          st.preCommissioningHours += subHours;
          return;
        }
        if (subTarget <= 0) {
          if (stepInOutage) {
            st.wasCommissionedInMaint = true;
            if (st.inv < st.minMaintLevelM3) st.minMaintLevelM3 = st.inv;
          }
          if (st.inv < st.minOperationalLevelM3) st.minOperationalLevelM3 = st.inv;
          return;
        }
        const pumpable = Math.max(0, st.inv - st.heelLimitM3);
        const subServed = Math.min(subTarget, pumpable);
        st.inv = Math.max(st.heelLimitM3, st.inv - subServed);
        if (st.inv <= st.heelLimitM3 + 1e-9) st.inv = st.heelLimitM3;

        if (stepInOutage) {
          st.wasCommissionedInMaint = true;
          if (st.inv < st.minMaintLevelM3) {
            st.minMaintLevelM3 = st.inv;
          }
        }
        if (subServed < subTarget - 1e-4) {
          isBlackout = true;
          unservedStep += (subTarget - subServed);
        }
        if (st.inv < st.minOperationalLevelM3) {
          st.minOperationalLevelM3 = st.inv;
        }
        served += subServed;
      };

      if (stopArrs.length === 0) {
        consumeSubStep(stepTarget, STEP_HOURS);
      } else {
        let cursorHour = hStart;
        for (const arr of stopArrs) {
          const tArr = Math.max(cursorHour, Math.min(hEnd, arr.arrivalHour));
          const preHours = tArr - cursorHour;
          if (preHours > 1e-9) {
            consumeSubStep(stepTarget * (preHours / STEP_HOURS), preHours);
          }

          if (!cycleAllocatedDrops.has(arr.cycleIdx)) {
            const alloc = allocateCycleDrops(stopStates, tripCargoCapM3);
            cycleAllocatedDrops.set(arr.cycleIdx, alloc);
            activeCycleRemCargo.set(arr.cycleIdx, tripCargoCapM3);
            tripDeliveredTotals.set(arr.cycleIdx, 0);
          }
          const preDelInv = st.inv;
          if (st._stepPreDelInv === null) st._stepPreDelInv = preDelInv;
          const remCargo = activeCycleRemCargo.get(arr.cycleIdx) ?? tripCargoCapM3;
          const allocTarget = cycleAllocatedDrops.get(arr.cycleIdx)?.[arr.stopIdx] ?? st.usableCapM3;
          const headroom = Math.max(0, st.usableCapM3 - st.inv);
          // If single-stop or extra remaining space from prior stops, never exceed tripCargoCapM3 total
          const maxPossibleHere = stops.length === 1
            ? Math.min(headroom, remCargo)
            : Math.min(headroom, remCargo, allocTarget + Math.max(0, remCargo - allocTarget) * (arr.stopIdx === stops.length - 1 ? 1 : 0));

          const delivered = Math.max(0, maxPossibleHere);
          if (delivered > 1e-6) {
            st.inv += delivered;
            st._stepCargo += delivered;
            if (arr.isRelief) st._stepRelief = true;
            if (st.inv > st.heelLimitM3) st.isCommissioned = true;
            st.totalDeliveredM3 += delivered;
            st.deliveriesCount += 1;
            executedCycleSet.add(arr.cycleIdx);
            if (arr.isRelief) {
              st.reliefDeliveriesCount += 1;
              executedReliefCycleSet.add(arr.cycleIdx);
            } else {
              executedRegularCycleSet.add(arr.cycleIdx);
            }
            activeCycleRemCargo.set(arr.cycleIdx, Math.max(0, remCargo - delivered));
            tripDeliveredTotals.set(arr.cycleIdx, (tripDeliveredTotals.get(arr.cycleIdx) || 0) + delivered);
            st.deliveries.push({
              cycleIdx: arr.cycleIdx,
              hour: Number(arr.arrivalHour.toFixed(2)),
              day: Number((arr.arrivalHour / 24).toFixed(2)),
              remainingBefore: Math.round(preDelInv * 100) / 100,
              deliveredM3: Math.round(delivered * 100) / 100,
              postFillLevelM3: Math.round(st.inv * 100) / 100,
              isRelief: arr.isRelief,
            });
          }
          cursorHour = tArr;
        }
        const postHours = hEnd - cursorHour;
        if (postHours > 1e-9) {
          consumeSubStep(stepTarget * (postHours / STEP_HOURS), postHours);
        }
      }

      if (isBlackout) {
        const stepBlackoutH = stepTarget > 1e-9
          ? Math.min(STEP_HOURS, Math.max(0, (unservedStep / stepTarget) * STEP_HOURS))
          : STEP_HOURS;
        st.blackoutHours += stepBlackoutH;
        st.zeroStepHours.push(hStart);
        st.unservedM3 += unservedStep;
        if (stepInOutage) {
          st.maintBlackoutHours += stepBlackoutH;
          st.maintenanceUnservedM3 += unservedStep;
        } else {
          st.normalBlackoutHours += stepBlackoutH;
          st.normalOperationUnservedM3 += unservedStep;
        }
      }

      st.actualServedM3 += served;

      if (recordSeries) {
        const preDelVal = st._stepPreDelInv != null ? st._stepPreDelInv : st._stepStartInv;
        const pt = {
          step: s,
          hour: hStart,
          day: Number((hStart / 24).toFixed(3)),
          stepStartInv: st._stepStartInv,
          preDeliveryInv: preDelVal,
          prevLevel: Math.round(st._stepStartInv * 100) / 100,
          preDeliveryLevelM3: Math.round(preDelVal * 100) / 100,
          rawCargoAdded: st._stepCargo,
          rawServedM3: served,
          rawTargetM3: stepTarget,
          rawLevelM3: st.inv,
          cargoAdded: Math.round(st._stepCargo * 100) / 100,
          servedM3: Math.round(served * 100) / 100,
          targetM3: Math.round(stepTarget * 100) / 100,
          levelM3: Math.round(st.inv * 100) / 100,
          targetRateM3Day: Math.round(stepTarget * STEPS_PER_DAY * 100) / 100,
          servedRateM3Day: Math.round(served * STEPS_PER_DAY * 100) / 100,
          isDelivery: st._stepCargo > 1e-6,
          isReliefDelivery: st._stepRelief,
          isCommissioned: st.isCommissioned,
          isBlackout,
          inOutage: stepInOutage,
        };
        st.steps.push(pt);
        st.seriesSteps.push(pt);
      }
    }
  }

  let maxTripDropM3 = 0;
  for (const val of tripDeliveredTotals.values()) {
    if (val > maxTripDropM3) maxTripDropM3 = val;
  }

  const mmbtuFactor = Number(mmbtuPerM3) || 23.04;
  let totalTargetM3 = 0;
  let totalServedM3 = 0;
  let totalDeliveredM3 = 0;
  let totalBlackoutHours = 0;
  let totalNormalBlackoutHours = 0;
  let totalMaintBlackoutHours = 0;
  let totalNormalUnservedM3 = 0;
  let totalMaintUnservedM3 = 0;
  const triggerLocations = [];

  for (const st of stopStates) {
    if (!Number.isFinite(st.minOperationalLevelM3)) {
      st.minOperationalLevelM3 = st.inv;
    }
    totalTargetM3 += st.targetDemandM3;
    totalServedM3 += st.actualServedM3;
    totalDeliveredM3 += st.totalDeliveredM3;
    totalBlackoutHours += st.blackoutHours;
    totalNormalBlackoutHours += st.normalBlackoutHours;
    totalMaintBlackoutHours += st.maintBlackoutHours;
    totalNormalUnservedM3 += st.normalOperationUnservedM3;
    totalMaintUnservedM3 += st.maintenanceUnservedM3;

    st.targetEnergyMmbtu = st.targetDemandM3 * mmbtuFactor;
    st.actualServedMmbtu = st.actualServedM3 * mmbtuFactor;
    st.unservedEnergyMmbtu = Math.max(0, st.targetEnergyMmbtu - st.actualServedMmbtu);
    st.serviceLevelVolumePct = st.targetDemandM3 > 0
      ? Number(Math.min(100, Math.max(0, (st.actualServedM3 / st.targetDemandM3) * 100)).toFixed(4))
      : 100;
    st.heelBreached = st.blackoutHours > 0 || (st.isCommissioned && st.minOperationalLevelM3 <= st.heelLimitM3 + 1e-6);
    // R03: Relief vessel trigger STRICTLY scoped to M11W2 maintenance window deficit/heel breach
    st.maintHeelBreached = m11w2Window.maintDays > 0 && (
      st.maintBlackoutHours > 0 ||
      st.maintenanceUnservedM3 > 1e-6 ||
      (st.maintTargetDemandM3 > 1e-6 && st.wasCommissionedInMaint && st.minMaintLevelM3 <= st.heelLimitM3 + 1e-6)
    );
    if (st.maintHeelBreached) {
      triggerLocations.push(st.loc);
    }
  }

  const clusterServiceLevelPct = totalTargetM3 > 0
    ? Number(Math.min(100, Math.max(0, (totalServedM3 / totalTargetM3) * 100)).toFixed(4))
    : 100;

  const scheduledVoyages = scheduledCycleSet.size;
  const executedVoyages = executedCycleSet.size;
  const regularExecutedVoyages = executedRegularCycleSet.size;
  const reliefVoyages = executedReliefCycleSet.size;
  const cancelledMaintVoyages = cancelledMaintCycleSet.size;
  const effectiveCycleBudget = isInvalidNegativeVoyages
    ? 0
    : (hasExplicitVoyages ? Math.ceil(targetVoyages) : Math.max(scheduledVoyages, executedVoyages));
  const voyageReconciliationOk = isInvalidNegativeVoyages
    ? false
    : (hasExplicitVoyages
      ? (executedVoyages <= effectiveCycleBudget && (scheduledVoyages + cancelledMaintVoyages) <= effectiveCycleBudget + (targetVoyages > 0 ? 1 : 0))
      : true);
  const massConservationOk = maxTripDropM3 <= tripCargoCapM3 + 1e-3 &&
    totalDeliveredM3 <= (Math.max(1, executedVoyages) * tripCargoCapM3) + 1e-2;

  return {
    stopStates,
    triggerLocations,
    totalBlackoutHours,
    normalBlackoutHours: totalNormalBlackoutHours,
    maintBlackoutHours: totalMaintBlackoutHours,
    normalOperationUnservedM3: Math.round(totalNormalUnservedM3 * 100) / 100,
    maintenanceUnservedM3: Math.round(totalMaintUnservedM3 * 100) / 100,
    totalTargetM3,
    totalServedM3,
    totalDeliveredM3: Math.round(totalDeliveredM3 * 100) / 100,
    totalTargetMmbtu: totalTargetM3 * mmbtuFactor,
    totalServedMmbtu: totalServedM3 * mmbtuFactor,
    totalUnservedMmbtu: Math.max(0, (totalTargetM3 - totalServedM3) * mmbtuFactor),
    clusterServiceLevelPct,
    maxTripDropM3: Math.round(maxTripDropM3 * 100) / 100,
    scheduledVoyages,
    executedVoyages,
    regularExecutedVoyages,
    reliefVoyages,
    cancelledMaintVoyages,
    cycleIntervalDays: Number((cycleIntervalHours / 24).toFixed(4)),
    voyageReconciliationOk,
    massConservationOk,
  };
}

/**
 * Ship-synchronized simulation for a cluster (1 or more demand locations served by 1 ship).
 * Runs baseline M11W2 pass first to determine deterministic FAIL-04 triggers (`triggerLocations`),
 * then if reliefMode === 'relief_vessel' && triggerLocations.length > 0, re-runs with relief charter active.
 */
function simulateShipSyncedClusterTanks({
  clusterStops = [],
  rtdDays = 7,
  voyagesYear = null,
  routeLegs = [],
  maxDeliverableCargoCapM3 = 1000,
  horizonDays = 365,
  calendarYearDays = null,
  startDate = null,
  maintDays = 10,
  m11w2Meta = null,
  reliefMode = 'deficit',
  timeSeries = null,
  preExpandedTimeSeries = null,
  hvBtuScf = 1050,
  mmbtuPerM3 = 23.04,
  fillingPct = 0.98,
  unpumpablePct = 0.05,
  initialInventoryMode = 'startup',
  initialTankPct = 0,
  params = {},
  preferredTriggerLocations = null,
  recordSeries = false,
} = {}) {
  if (!Array.isArray(clusterStops) || clusterStops.length === 0) {
    return {
      stopStates: [],
      triggerLocations: [],
      triggersReliefCharter: false,
      totalBlackoutHours: 0,
      totalTargetM3: 0,
      totalServedM3: 0,
      totalTargetMmbtu: 0,
      totalServedMmbtu: 0,
      totalUnservedMmbtu: 0,
      clusterServiceLevelPct: 100,
      maxTripDropM3: 0,
      massConservationOk: true,
      initialInventoryConfig: normalizeInitialInventoryConfig({ params, initialInventoryMode, initialTankPct }),
      reconciliation: { isShipSynced: true, backendVoyages: voyagesYear || 0, simulatedDeliveries: 0, maxTripDropM3: 0, maxDeliverableCargoCapM3 },
    };
  }

  const hDays = Math.max(1, Math.round(Number(horizonDays) || 365));
  const safeRtdDays = Math.max(0.25, Number(rtdDays) || 7);
  const rtdHours = safeRtdDays * 24;
  const tripCargoCapM3 = Math.max(1, Number(maxDeliverableCargoCapM3) || 1000);
  const fillPct = Number.isFinite(Number(fillingPct)) && Number(fillingPct) > 0 ? Number(fillingPct) : 0.98;
  const unpumpPct = Number.isFinite(Number(unpumpablePct)) && Number(unpumpablePct) >= 0 ? Number(unpumpablePct) : 0.05;

  const initCfg = normalizeInitialInventoryConfig({
    params,
    initialInventoryMode,
    initialTankPct,
    fillingPct: fillPct,
    unpumpablePct: unpumpPct,
  });

  const m11w2Window = buildM11W2Window({
    horizonDays: hDays,
    calendarYearDays,
    maintDays,
    startDate,
    m11w2Meta,
  });

  const expandedTs = Array.isArray(preExpandedTimeSeries)
    ? preExpandedTimeSeries
    : (Array.isArray(timeSeries) && timeSeries.length > 0 ? repeatSubAnnualTimeSeries(timeSeries, hDays) : null);

  const stopTargetsList = clusterStops.map((stop) =>
    buildStepTargetArrayForStop({
      stop,
      horizonDays: hDays,
      expandedTimeSeries: expandedTs,
      startDate,
      hvBtuScf,
      mmbtuPerM3,
    }).targets
  );

  const stopOffsetsHours = deriveStopOffsetsHours(clusterStops, routeLegs, rtdHours);

  // Pass 1: Baseline without Spot Charter replacement to find M11W2 outage triggers deterministically (R03)
  const basePass = runClusterPass({
    stops: clusterStops,
    stopTargetsList,
    stopOffsetsHours,
    rtdHours,
    voyagesYear,
    tripCargoCapM3,
    horizonDays: hDays,
    initCfg,
    m11w2Window,
    reliefActive: false,
    fillingPct: fillPct,
    unpumpablePct: unpumpPct,
    mmbtuPerM3,
    recordSeries: recordSeries && reliefMode !== 'relief_vessel',
  });

  const resolvedTriggers = Array.isArray(preferredTriggerLocations)
    ? preferredTriggerLocations
    : basePass.triggerLocations;
  const needsRelief = resolvedTriggers.length > 0 && m11w2Window.maintDays > 0;
  const reliefTriggered = String(reliefMode).trim().toLowerCase() === 'relief_vessel' && needsRelief;

  const finalPass = reliefTriggered
    ? runClusterPass({
        stops: clusterStops,
        stopTargetsList,
        stopOffsetsHours,
        rtdHours,
        voyagesYear,
        tripCargoCapM3,
        horizonDays: hDays,
        initCfg,
        m11w2Window,
        reliefActive: true,
        fillingPct: fillPct,
        unpumpablePct: unpumpPct,
        mmbtuPerM3,
        recordSeries,
      })
    : (recordSeries && reliefMode === 'relief_vessel'
        ? runClusterPass({
            stops: clusterStops,
            stopTargetsList,
            stopOffsetsHours,
            rtdHours,
            voyagesYear,
            tripCargoCapM3,
            horizonDays: hDays,
            initCfg,
            m11w2Window,
            reliefActive: false,
            fillingPct: fillPct,
            unpumpablePct: unpumpPct,
            mmbtuPerM3,
            recordSeries: true,
          })
        : basePass);

  const simDeliveriesTotal = finalPass.stopStates.reduce((acc, s) => acc + s.deliveriesCount, 0);

  return {
    ...finalPass,
    triggerLocations: resolvedTriggers, // Single source of truth for which locations triggered M11W2 shortfall
    triggersReliefCharter: reliefTriggered,
    m11w2Window,
    initialInventoryConfig: initCfg,
    reconciliation: {
      isShipSynced: true,
      clusterStopCount: clusterStops.length,
      backendVoyages: voyagesYear != null ? Number(voyagesYear) : null,
      scheduledVoyages: finalPass.scheduledVoyages,
      executedVoyages: finalPass.executedVoyages,
      regularExecutedVoyages: finalPass.regularExecutedVoyages,
      reliefVoyages: finalPass.reliefVoyages,
      cancelledMaintVoyages: finalPass.cancelledMaintVoyages,
      simulatedDeliveries: finalPass.executedVoyages,
      simulatedStopDeliveries: simDeliveriesTotal,
      cycleIntervalDays: finalPass.cycleIntervalDays,
      totalDeliveredM3: finalPass.totalDeliveredM3,
      maxTripDropM3: finalPass.maxTripDropM3,
      maxDeliverableCargoCapM3: tripCargoCapM3,
      voyageReconciliationOk: finalPass.voyageReconciliationOk,
      massConservationOk: finalPass.massConservationOk,
    },
  };
}

module.exports = {
  STEP_HOURS,
  STEPS_PER_DAY,
  parseTsUtcMs,
  computeTimeSeriesSpanDays,
  repeatSubAnnualTimeSeries,
  normalizeInitialInventoryConfig,
  buildM11W2Window,
  convertMmscfdToLngM3PerDay,
  simulateShipSyncedClusterTanks,
};
