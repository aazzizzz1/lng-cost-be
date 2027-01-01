/**
 * tankSimulationCore.js (Backend CommonJS)
 * Shared single-source deterministic shore-tank & ship-synchronized supply simulation core (Rev.9.3.0).
 * Unifies:
 *  - A01 / CORE-08: Design vs Actual Served Energy, Energy & Volume Service Level (%), Vessel Availability (%), Actual Unit Cost
 *  - A02 / CORE-03: Ship-synchronized cluster / Milk-Run / Hub-Spoke / P2P voyage cadence, need-first Q_required + Days-of-Cover water-filling & cargo conservation
 *  - A03 / CORE-05: Initial inventory mode ('startup' 0% vs 'steady_state' user-defined % default 50%, ship departs terminal at t=0)
 *  - A04: Physical unpumpable heel stop at 5% (Opsi 1 - blackout starts at heelLimitM3)
 *  - CORE-06 / Pre-Maint Top-Up: Cycle-aligned M11W2 dry-dock scheduling, pre-maintenance top-up to usable capacity, & Spot Charter relief (100% SL)
 *  - CORE-09: Exact normalBlackoutHours + maintBlackoutHours === totalBlackoutHours reconciliation & optional 13-column diagnosticLog
 *  - FAIL-02: Inclusive daily & 3-hourly sub-annual time-series repetition
 */

const TANK_SIM_VERSION = 'tank-sim-rev9.3.1';
const STEP_HOURS = 3;
const STEPS_PER_DAY = 24 / STEP_HOURS;

function extractRowTimestampStr(r) {
  if (!r || typeof r !== 'object') return '';
  const base = String(r['Timestamp'] || r.timestamp || r.date || r['Tanggal'] || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return base;
  // Kolom Jam dari Excel/JSON dapat berupa 3, "3", "03:00", atau "03:00:00"
  const jam = String(r['Jam'] ?? r.jam ?? r.time ?? '').trim();
  const m = /^(\d{1,2})(?::(\d{2}))?(?::\d{2})?$/.exec(jam);
  if (!m || Number(m[1]) > 23) return base;
  return `${base} ${m[1].padStart(2, '0')}:${m[2] || '00'}`;
}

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
    const tsStr = extractRowTimestampStr(r);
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
        (item.r?.Jam != null && String(item.r.Jam).trim() !== '') ||
        /\d{2}:\d{2}/.test(item.tsStr)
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
 * Normalize A03 / CORE-05 initial tank inventory setting.
 * Defaults to 'startup' (0%) unless explicitly set to 'steady_state' (default 50%).
 * Ship always departs origin terminal at t = 0 in both modes.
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

function preindexTimeSeriesByLocation(expandedTimeSeries, {
  horizonDays = 365,
  startDate = null,
  hvBtuScf = 1050,
  mmbtuPerM3 = 23.04,
} = {}) {
  const indexMap = new Map();
  if (!Array.isArray(expandedTimeSeries) || expandedTimeSeries.length === 0) {
    return indexMap;
  }
  const numSteps = Math.max(1, Math.round(horizonDays * STEPS_PER_DAY));
  const rowsByLoc = new Map();
  for (const r of expandedTimeSeries) {
    const rLoc = String(r?.['Nama Lokasi Penerima'] || r?.location || r?.targetLoc || r?.['Nama Lokasi'] || '').trim().toLowerCase();
    if (!rLoc) continue;
    let arr = rowsByLoc.get(rLoc);
    if (!arr) {
      arr = [];
      rowsByLoc.set(rLoc, arr);
    }
    arr.push(r);
  }
  const baseMs = startDate ? parseTsUtcMs(String(startDate).slice(0, 10)) : NaN;
  const convFactor = convertMmscfdToLngM3PerDay(1, hvBtuScf, mmbtuPerM3) / STEPS_PER_DAY;

  for (const [normLoc, locRows] of rowsByLoc.entries()) {
    const parsedPts = locRows.map((r) => {
      const tsStr = extractRowTimestampStr(r);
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

    if (parsedPts.length === 0) continue;

    const t0 = Number.isFinite(baseMs) ? baseMs : parsedPts[0].ms;
    const hasAnySubDay = parsedPts.some((p) => p.isSubDay);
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

    const stepVals = new Float64Array(numSteps);
    const hasVal = new Uint8Array(numSteps);
    let matchedCount = 0;
    for (let s = 0; s < numSteps; s++) {
      if (bucketCnt[s] > 0) {
        stepVals[s] = bucketSum[s] / bucketCnt[s];
        hasVal[s] = 1;
        matchedCount += 1;
      }
    }
    if (matchedCount > 0) {
      indexMap.set(normLoc, { stepVals, hasVal, matchedCount, numSteps });
    }
  }
  return indexMap;
}

function buildStepTargetArrayForStop({
  stop,
  horizonDays,
  expandedTimeSeries,
  preindexedTsMap = null,
  startDate,
  hvBtuScf,
  mmbtuPerM3,
}) {
  const numSteps = Math.max(1, Math.round(horizonDays * STEPS_PER_DAY));
  const dailyM3Fallback = Number(stop.demandM3Day) || convertMmscfdToLngM3PerDay(stop.demandMmscfd || 0, hvBtuScf, mmbtuPerM3);
  const constantStepM3 = Math.max(0, dailyM3Fallback / STEPS_PER_DAY);

  if (preindexedTsMap instanceof Map && stop.loc) {
    const normLocPre = String(stop.loc).trim().toLowerCase();
    const cached = preindexedTsMap.get(normLocPre);
    if (cached && cached.numSteps === numSteps && cached.matchedCount > 0) {
      if (cached.matchedCount === numSteps) {
        return { targets: cached.stepVals, constantStepM3, usedTimeSeries: true };
      }
      const targetsPre = new Float64Array(numSteps);
      targetsPre.fill(constantStepM3);
      for (let s = 0; s < numSteps; s++) {
        if (cached.hasVal[s]) targetsPre[s] = cached.stepVals[s];
      }
      return { targets: targetsPre, constantStepM3, usedTimeSeries: true };
    }
    const emptyTargets = new Float64Array(numSteps);
    emptyTargets.fill(constantStepM3);
    return { targets: emptyTargets, constantStepM3, usedTimeSeries: false };
  }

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
    const tsStr = extractRowTimestampStr(r);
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

/**
 * Exact continuous integral of a 3-hour step demand array over [fromHour, toHour).
 */
function integrateTargetWindow(targets, fromHour, toHour) {
  if (!targets || targets.length === 0) return 0;
  const maxHour = targets.length * STEP_HOURS;
  const a = Math.max(0, Math.min(maxHour, Number(fromHour) || 0));
  const b = Math.max(a, Math.min(maxHour, Number(toHour) || 0));
  if (b <= a + 1e-9) return 0;

  const startStep = Math.floor(a / STEP_HOURS);
  const endStep = Math.min(targets.length - 1, Math.floor((b - 1e-9) / STEP_HOURS));
  let sum = 0;
  for (let s = startStep; s <= endStep; s++) {
    const stepStart = s * STEP_HOURS;
    const stepEnd = stepStart + STEP_HOURS;
    const overlap = Math.min(b, stepEnd) - Math.max(a, stepStart);
    if (overlap > 1e-9) {
      sum += (targets[s] || 0) * (overlap / STEP_HOURS);
    }
  }
  return sum;
}

/**
 * Derive exact cumulative arrival offsets (hours from departure at origin terminal)
 * using actual routeLegs (`dest`, `hours`, `portHours`, `isBallast`).
 */
function deriveStopOffsetsHours(stops, routeLegs, rtdHours) {
  const m = stops.length;
  const safeRtd = Math.max(STEP_HOURS, Number(rtdHours) || 24);
  const minOffset = Math.min(STEP_HOURS, safeRtd * 0.15);
  const maxOffset = Math.max(minOffset, safeRtd - 1e-3);

  if (Array.isArray(routeLegs) && routeLegs.length > 0) {
    const cumByLoc = new Map();
    let runningHours = 0;
    for (const l of routeLegs) {
      const sailH = Math.max(0, Number(l?.hours ?? l?.sailingHours ?? 0));
      const portH = Math.max(0, Number(l?.portHours ?? 0));
      runningHours += sailH;
      const toName = String(l?.dest || l?.to || l?.target || l?.destination || l?.loc || '').trim().toLowerCase();
      if (Number.isFinite(Number(l?.cumulativeHours))) {
        if (toName && !cumByLoc.has(toName)) cumByLoc.set(toName, Number(l.cumulativeHours));
      } else if (toName && !l?.isBallast && !cumByLoc.has(toName)) {
        cumByLoc.set(toName, runningHours);
      }
      runningHours += portH;
    }
    const stopOffsets = stops.map((s) => cumByLoc.get(String(s.loc || '').trim().toLowerCase()));
    if (stopOffsets.every((h) => Number.isFinite(h))) {
      return stopOffsets.map((h) => Math.max(minOffset, Math.min(maxOffset, h)));
    }
  }

  if (m <= 1) {
    if (Array.isArray(routeLegs) && routeLegs.length > 0 && Number.isFinite(Number(routeLegs[0]?.hours))) {
      return [Math.max(minOffset, Math.min(safeRtd * 0.75, Number(routeLegs[0].hours)))];
    }
    const estSailing = Number(stops[0]?.ladenHours || (safeRtd * 0.42));
    return [Math.max(minOffset, Math.min(safeRtd * 0.75, estSailing))];
  }

  // Fallback evenly distributed along laden leg (excluding final return ballast leg)
  const ladenPortion = safeRtd * 0.65;
  return stops.map((_, idx) => {
    const frac = (idx + 1) / (m + 0.5);
    return Math.max(minOffset, Math.min(maxOffset, ladenPortion * frac));
  });
}

/**
 * Water-filling allocator equalizing post-delivery Days-of-Cover across stops.
 * Given items with { projInv, heel, effDailyRate } and bounds [baseDrops[i], maxDrops[i]],
 * distributes `budgetM3` to maximize the minimum days-of-cover above heel across all stops.
 */
function waterFillByCoverDays(items, baseDrops, maxDrops, budgetM3) {
  const n = items.length;
  const out = baseDrops.slice();
  const remCaps = items.map((_, i) => Math.max(0, maxDrops[i] - baseDrops[i]));
  const totalRemCap = remCaps.reduce((a, b) => a + b, 0);
  const budget = Math.min(Math.max(0, budgetM3), totalRemCap);
  if (budget <= 1e-9 || totalRemCap <= 1e-9) return out;
  if (budget >= totalRemCap - 1e-6) {
    for (let i = 0; i < n; i++) out[i] = maxDrops[i];
    return out;
  }

  // Determine binary search range for target cover days T
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const rate = items[i].effDailyRate;
    const baseLevel = items[i].projInv + baseDrops[i] - items[i].heel;
    const maxLevel = items[i].projInv + maxDrops[i] - items[i].heel;
    const tMin = baseLevel / rate;
    const tMax = maxLevel / rate;
    if (tMin < lo) lo = tMin;
    if (tMax > hi) hi = tMax;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo + 1e-9) {
    for (let i = 0; i < n; i++) {
      out[i] += (remCaps[i] / totalRemCap) * budget;
    }
    return out;
  }

  for (let iter = 0; iter < 40; iter++) {
    const mid = 0.5 * (lo + hi);
    let used = 0;
    for (let i = 0; i < n; i++) {
      const targetLevel = mid * items[i].effDailyRate + items[i].heel;
      const curLevel = items[i].projInv + baseDrops[i];
      const delta = Math.max(0, Math.min(remCaps[i], targetLevel - curLevel));
      used += delta;
    }
    if (used < budget) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const targetT = 0.5 * (lo + hi);
  let assigned = 0;
  for (let i = 0; i < n; i++) {
    const targetLevel = targetT * items[i].effDailyRate + items[i].heel;
    const curLevel = items[i].projInv + baseDrops[i];
    const delta = Math.max(0, Math.min(remCaps[i], targetLevel - curLevel));
    out[i] = baseDrops[i] + delta;
    assigned += delta;
  }

  // Distribute any sub-tolerance residual proportionally to remaining room
  const residual = budget - assigned;
  if (residual > 1e-6) {
    const leftCaps = items.map((_, i) => Math.max(0, maxDrops[i] - out[i]));
    const leftSum = leftCaps.reduce((a, b) => a + b, 0);
    if (leftSum > 1e-9) {
      for (let i = 0; i < n; i++) {
        out[i] += (leftCaps[i] / leftSum) * Math.min(residual, leftSum);
      }
    }
  }
  return out;
}

/**
 * CORE-03 + Pre-Maintenance Top-Up: 2-stage Need-First (`Q_required`) cycle drop allocator.
 * Stage 1: Meet exact lookahead demand over [arrivalHour, nextArrivalHour) + heel - projPreDelInv.
 *          If cargo is tight (sum(Q_req) > remCargoM3), water-fill by Days-of-Cover so no stop starves.
 * Stage 2: Distribute remaining vessel cargo above Stage-1 survival need by Days-of-Cover up to usableCapM3 (98%),
 *          naturally filling tanks before M11W2 dry-dock while respecting vessel cargo conservation.
 */
function allocateCycleDropsNeedFirst({
  remainingStops,
  stopStates,
  stopTargetsList,
  currentHour,
  remCargoM3,
}) {
  if (!Array.isArray(remainingStops) || remainingStops.length === 0 || remCargoM3 <= 1e-6) {
    return 0;
  }
  if (remainingStops.length === 1) {
    const st0 = stopStates[remainingStops[0].stopIdx];
    const hr0 = Math.max(0, st0.usableCapM3 - st0.inv);
    return Math.min(hr0, remCargoM3);
  }

  const items = remainingStops.map((rs, idx) => {
    const st = stopStates[rs.stopIdx];
    const targets = stopTargetsList[rs.stopIdx];
    const interDemand = idx === 0
      ? 0
      : integrateTargetWindow(targets, currentHour, rs.arrivalHour);
    const projInv = st.isCommissioned
      ? Math.max(st.heelLimitM3, st.inv - interDemand)
      : st.inv;
    const projHeadroom = Math.max(0, st.usableCapM3 - projInv);
    const nextDemand = integrateTargetWindow(targets, rs.arrivalHour, rs.nextArrivalHour);
    const windowDays = Math.max(STEP_HOURS / 24, (rs.nextArrivalHour - rs.arrivalHour) / 24);
    const windowDailyRate = nextDemand / windowDays;
    const effDailyRate = windowDailyRate > 1e-6
      ? windowDailyRate
      : (st.avgDailyDemandM3 > 1e-6 ? st.avgDailyDemandM3 : 1e-6);
    const qReq = Math.min(projHeadroom, Math.max(0, nextDemand + st.heelLimitM3 - projInv));
    return {
      stopIdx: rs.stopIdx,
      projInv,
      heel: st.heelLimitM3,
      projHeadroom,
      nextDemand,
      effDailyRate,
      qReq,
    };
  });

  const totalHeadroom = items.reduce((a, x) => a + x.projHeadroom, 0);
  if (totalHeadroom <= 1e-6) return 0;
  if (totalHeadroom <= remCargoM3 + 1e-6) {
    return items[0].projHeadroom;
  }

  const qReqArr = items.map((x) => x.qReq);
  const maxArr = items.map((x) => x.projHeadroom);
  const totalQReq = qReqArr.reduce((a, b) => a + b, 0);

  let finalDrops;
  if (totalQReq <= remCargoM3 + 1e-6) {
    const leftover = Math.max(0, remCargoM3 - totalQReq);
    finalDrops = leftover > 1e-6
      ? waterFillByCoverDays(items, qReqArr, maxArr, leftover)
      : qReqArr;
  } else {
    const zeros = items.map(() => 0);
    finalDrops = waterFillByCoverDays(items, zeros, qReqArr, remCargoM3);
  }

  return Math.max(0, Math.min(items[0].projHeadroom, remCargoM3, finalDrops[0] || 0));
}

function runClusterPass({
  stops,
  stopTargetsList,
  stopOffsetsHours,
  rtdHours,
  voyagesYear = null,
  tripCargoCapM3,
  horizonDays,
  calendarYearDays = null,
  startDate = null,
  initCfg,
  m11w2Window,
  reliefActive,
  isP2PCluster = false,
  fillingPct,
  unpumpablePct,
  mmbtuPerM3,
  recordSeries = false,
  exportDiagnosticLog = false,
}) {
  const numSteps = Math.max(1, Math.round(horizonDays * STEPS_PER_DAY));
  const horizonHours = numSteps * STEP_HOURS;
  const calDays = Number(calendarYearDays) > 0 ? Number(calendarYearDays) : (horizonDays <= 366 ? horizonDays : 365);

  const stopStates = stops.map((s, idx) => {
    const capM3 = Math.max(1, Number(s.capM3) || 500);
    const usableCapM3 = capM3 * fillingPct;
    const heelLimitM3 = capM3 * unpumpablePct;
    const initInv = initCfg.mode === 'steady_state'
      ? Math.min(usableCapM3, Math.round(capM3 * initCfg.initialFraction))
      : 0;
    const targets = stopTargetsList[idx];
    let totalStepSum = 0;
    for (let k = 0; k < targets.length; k++) totalStepSum += targets[k];
    const avgDailyDemandM3 = horizonDays > 0 ? (totalStepSum / horizonDays) : 0;

    return {
      loc: s.loc,
      idx,
      capM3,
      usableCapM3,
      heelLimitM3,
      avgDailyDemandM3,
      initialInvM3: initInv,
      inv: initInv,
      isCommissioned: initCfg.mode === 'steady_state' ? (initInv > heelLimitM3) : false,
      targetDemandM3: 0,
      actualServedM3: 0,
      unservedM3: 0,
      preCommissioningDemandM3: 0,
      normalOperationUnservedM3: 0,
      maintenanceUnservedM3: 0,
      maintTargetDemandM3: 0,
      totalDeliveredM3: 0,
      deliveriesCount: 0,
      reliefDeliveriesCount: 0,
      preMaintTopUpDeliveriesCount: 0,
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

  // Cycle-aligned M11W2 dry-dock window: vessel finishes its regular cycle at terminal before entering dry-dock
  // for exact maintDays*24 hours, eliminating mid-voyage cargo cancellation artifacts.
  let effectiveMStartHour = m11w2Window.mStartHour;
  let effectiveMEndHour = m11w2Window.mEndHour;
  let kDockCycle = null;
  if (m11w2Window.maintDays > 0 && m11w2Window.mStartHour != null && m11w2Window.mEndHour != null) {
    const maintHours = m11w2Window.maintDays * 24;
    if (maxCycles >= 2 && cycleIntervalHours > 0 && cycleIntervalHours < horizonHours) {
      const rawKDock = Math.round(m11w2Window.mStartHour / cycleIntervalHours);
      const maxKDockByHorizon = Math.max(1, Math.floor((horizonHours - Math.min(maintHours, horizonHours * 0.5)) / cycleIntervalHours));
      kDockCycle = Math.max(1, Math.min(maxCycles - 1, maxKDockByHorizon, rawKDock));
      effectiveMStartHour = kDockCycle * cycleIntervalHours;
      effectiveMEndHour = Math.min(horizonHours, effectiveMStartHour + maintHours);
    }
  }

  const effectiveM11W2Window = {
    ...m11w2Window,
    effectiveMStartHour,
    effectiveMEndHour,
    effectiveMStartDayIdx: effectiveMStartHour != null ? Number((effectiveMStartHour / 24).toFixed(2)) : null,
    effectiveMEndDayIdx: effectiveMEndHour != null ? Number((effectiveMEndHour / 24).toFixed(2)) : null,
  };

  const preFillStartHour = (!reliefActive && effectiveMStartHour != null && m11w2Window.maintDays > 0)
    ? Math.max(0, effectiveMStartHour - (2 * cycleIntervalHours))
    : null;

  const isInDockWindow = (hour) => (
    m11w2Window.maintDays > 0 &&
    effectiveMStartHour != null &&
    effectiveMEndHour != null &&
    hour >= effectiveMStartHour - 1e-9 &&
    hour < effectiveMEndHour - 1e-9
  );

  const isInPreFillWindow = (hour) => (
    preFillStartHour != null &&
    effectiveMStartHour != null &&
    hour >= preFillStartHour - 1e-9 &&
    hour < effectiveMStartHour - 1e-9
  );

  const stepArrivals = new Map(); // stepIdx -> array of arrival descriptors
  const scheduledCycleSet = new Set();
  const cancelledMaintCycleSet = new Set();
  const allScheduledArrivals = [];
  const firstPostMaintArrivalByStop = new Array(stops.length).fill(horizonHours);

  const pushArrival = (stopIdx, cycleIdx, arrivalHour, isRelief, isPreMaintTopUp) => {
    const stepIdx = Math.max(0, Math.min(numSteps - 1, Math.floor(arrivalHour / STEP_HOURS)));
    const rec = {
      stopIdx,
      cycleIdx,
      arrivalHour,
      isRelief: Boolean(isRelief),
      isPreMaintTopUp: Boolean(isPreMaintTopUp),
      nextArrivalHour: horizonHours,
    };
    if (!stepArrivals.has(stepIdx)) stepArrivals.set(stepIdx, []);
    stepArrivals.get(stepIdx).push(rec);
    allScheduledArrivals.push(rec);
  };

  const hasNoReliefMaintWindow = (
    !reliefActive &&
    m11w2Window.maintDays > 0 &&
    effectiveMStartHour != null &&
    effectiveMEndHour != null
  );

  if (!hasNoReliefMaintWindow) {
    // Either maintDays === 0 OR reliefActive === true (unbroken full cadence with relief voyages covering dry-dock)
    for (let k = 0; k < maxCycles; k++) {
      const baseHour = k * cycleIntervalHours;
      if (baseHour >= horizonHours - 1e-6) break;
      const cycleStartsInDock = reliefActive && isInDockWindow(baseHour);
      for (let j = 0; j < stops.length; j++) {
        const arrivalHour = baseHour + stopOffsetsHours[j];
        if (arrivalHour >= horizonHours) continue;
        const arrIsRelief = Boolean(reliefActive && (cycleStartsInDock || isInDockWindow(arrivalHour)));
        scheduledCycleSet.add(k);
        pushArrival(j, k, arrivalHour, arrIsRelief, false);
      }
    }
  } else {
    // Phase 1: Regular cycles completing strictly before dry-dock starts at effectiveMStartHour
    let lastPreMaintBaseHour = -1;
    let nextCycleId = 0;
    for (let k = 0; k < maxCycles; k++) {
      const baseHour = k * cycleIntervalHours;
      if (baseHour >= horizonHours - 1e-6) break;
      if (kDockCycle != null ? (k >= kDockCycle) : (baseHour >= effectiveMStartHour - 1e-6)) {
        nextCycleId = k;
        break;
      }
      const isPreMaint = preFillStartHour != null && baseHour >= preFillStartHour - 1e-6;
      let anyScheduledInCycle = false;
      for (let j = 0; j < stops.length; j++) {
        const arrivalHour = baseHour + stopOffsetsHours[j];
        if (arrivalHour >= horizonHours) continue;
        if (arrivalHour >= effectiveMStartHour - 1e-6 && arrivalHour < effectiveMEndHour - 1e-6) {
          cancelledMaintCycleSet.add(k);
          continue;
        }
        scheduledCycleSet.add(k);
        anyScheduledInCycle = true;
        pushArrival(j, k, arrivalHour, false, isPreMaint);
      }
      if (anyScheduledInCycle) {
        lastPreMaintBaseHour = baseHour;
      }
      nextCycleId = k + 1;
    }

    // Track cancelled dry-dock cycles cleanly
    const estCancelled = Math.max(1, Math.round((effectiveMEndHour - effectiveMStartHour) / Math.max(STEP_HOURS, cycleIntervalHours)));
    for (let c = 0; c < estCancelled; c++) {
      cancelledMaintCycleSet.add(nextCycleId + c);
    }
    const postCycleIdStart = nextCycleId + estCancelled;

    // Phase 2: Post-M11W2 immediate departure once dry-dock finishes at effectiveMEndHour
    const resumeBaseHour = lastPreMaintBaseHour >= 0
      ? Math.max(effectiveMEndHour, lastPreMaintBaseHour + cycleIntervalHours)
      : effectiveMEndHour;

    for (let m = 0; ; m++) {
      if (scheduledCycleSet.size >= maxCycles) break;
      const baseHour = resumeBaseHour + (m * cycleIntervalHours);
      if (baseHour >= horizonHours - 1e-6) break;
      const cid = postCycleIdStart + m;
      let anyArr = false;
      for (let j = 0; j < stops.length; j++) {
        const arrivalHour = baseHour + stopOffsetsHours[j];
        if (arrivalHour >= horizonHours) continue;
        if (m === 0) {
          firstPostMaintArrivalByStop[j] = arrivalHour;
        }
        scheduledCycleSet.add(cid);
        anyArr = true;
        pushArrival(j, cid, arrivalHour, false, false);
      }
      if (!anyArr) break;
    }
  }

  // Link each scheduled arrival to its exact next arrival at the same stop (3-hour lookahead & M11W2 span)
  const arrivalsByStopTimeline = Array.from({ length: stops.length }, () => []);
  const cycleStopSchedule = new Map(); // cycleIdx -> sorted array of arrival records
  for (const rec of allScheduledArrivals) {
    arrivalsByStopTimeline[rec.stopIdx].push(rec);
    if (!cycleStopSchedule.has(rec.cycleIdx)) cycleStopSchedule.set(rec.cycleIdx, []);
    cycleStopSchedule.get(rec.cycleIdx).push(rec);
  }
  for (let j = 0; j < stops.length; j++) {
    const tl = arrivalsByStopTimeline[j];
    tl.sort((a, b) => a.arrivalHour - b.arrivalHour);
    for (let idx = 0; idx < tl.length; idx++) {
      tl[idx].nextArrivalHour = idx + 1 < tl.length ? tl[idx + 1].arrivalHour : horizonHours;
    }
  }
  for (const list of cycleStopSchedule.values()) {
    list.sort((a, b) => a.arrivalHour - b.arrivalHour || a.stopIdx - b.stopIdx);
  }

  // Maintenance-attributable outage window for stop j:
  // During deficit dry-dock, any drawdown deficit from effectiveMStartHour until firstPostMaintArrivalByStop[j]
  // is physically caused by the vessel dry-dock + post-dock return transit.
  const isStopInMaintOutageAt = (stopIdx, hour) => {
    if (m11w2Window.maintDays <= 0 || effectiveMStartHour == null || effectiveMEndHour == null) return false;
    if (reliefActive) return isInDockWindow(hour);
    const stopOutageEnd = Math.max(effectiveMEndHour, firstPostMaintArrivalByStop[stopIdx]);
    return hour >= effectiveMStartHour - 1e-9 && hour < stopOutageEnd - 1e-9;
  };

  const activeCycleRemCargo = new Map();
  const cycleVisitedStopIdx = new Map(); // cycleIdx -> Set of served stopIdx
  const tripDeliveredTotals = new Map();
  const executedCycleSet = new Set();
  const executedReliefCycleSet = new Set();
  const executedRegularCycleSet = new Set();
  const executedP2PTripSet = new Set();

  const diagnosticLog = exportDiagnosticLog ? [] : null;
  const baseMsDiag = exportDiagnosticLog
    ? (startDate ? parseTsUtcMs(String(startDate).slice(0, 10)) : Date.UTC(2028, 0, 1))
    : 0;
  const originMsDiag = Number.isFinite(baseMsDiag) ? baseMsDiag : Date.UTC(2028, 0, 1);
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtDiagTs = (hour) => {
    const dt = new Date(originMsDiag + (hour * 3600000));
    return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())} ${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}`;
  };

  for (let s = 0; s < numSteps; s++) {
    const hStart = s * STEP_HOURS;
    const hEnd = hStart + STEP_HOURS;
    const stepInDock = isInDockWindow(hStart);
    const stepInPreFill = isInPreFillWindow(hStart);
    const arrivalsHere = stepArrivals.get(s);

    for (let j = 0; j < stops.length; j++) {
      stopStates[j]._stepStartInv = stopStates[j].inv;
      stopStates[j]._stepPreDelInv = null;
      stopStates[j]._stepCargo = 0;
      stopStates[j]._stepRelief = false;
      stopStates[j]._stepPreMaint = false;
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
    for (let j = 0; j < stops.length; j++) {
      const st = stopStates[j];
      const stepTarget = stopTargetsList[j][s] || 0;
      const stepStopInMaint = isStopInMaintOutageAt(j, hStart);
      st.targetDemandM3 += stepTarget;
      if (stepStopInMaint) {
        st.maintTargetDemandM3 += stepTarget;
      }

      const stopArrs = arrivalsByStop.get(j) || [];
      let served = 0;
      let stepNormalUnserved = 0;
      let stepMaintUnserved = 0;
      let stepNormalBlkH = 0;
      let stepMaintBlkH = 0;
      let isBlackout = false;

      const consumeSubStep = (subTarget, subHours, subMidHour) => {
        if (subHours <= 1e-9) return;
        const subInMaint = isStopInMaintOutageAt(j, subMidHour);
        if (!st.isCommissioned) {
          st.preCommissioningHours += subHours;
          st.preCommissioningDemandM3 += subTarget;
          return;
        }
        if (subTarget <= 0) {
          if (subInMaint) {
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

        if (subInMaint) {
          st.wasCommissionedInMaint = true;
          if (st.inv < st.minMaintLevelM3) {
            st.minMaintLevelM3 = st.inv;
          }
        }
        const subUnserved = subTarget - subServed;
        if (subUnserved > 1e-9) {
          isBlackout = true;
          const subBlkH = Math.min(subHours, Math.max(0, (subUnserved / subTarget) * subHours));
          if (subInMaint) {
            stepMaintUnserved += subUnserved;
            stepMaintBlkH += subBlkH;
          } else {
            stepNormalUnserved += subUnserved;
            stepNormalBlkH += subBlkH;
          }
        }
        if (st.inv < st.minOperationalLevelM3) {
          st.minOperationalLevelM3 = st.inv;
        }
        served += subServed;
      };

      if (stopArrs.length === 0) {
        consumeSubStep(stepTarget, STEP_HOURS, hStart + (STEP_HOURS * 0.5));
      } else {
        let cursorHour = hStart;
        for (const arr of stopArrs) {
          const tArr = Math.max(cursorHour, Math.min(hEnd, arr.arrivalHour));
          const preHours = tArr - cursorHour;
          if (preHours > 1e-9) {
            consumeSubStep(stepTarget * (preHours / STEP_HOURS), preHours, cursorHour + (preHours * 0.5));
          }

          const preDelInv = st.inv;
          if (st._stepPreDelInv === null) st._stepPreDelInv = preDelInv;
          const headroom = Math.max(0, st.usableCapM3 - st.inv);

          let delivered = 0;
          if (isP2PCluster || stops.length === 1) {
            // Single-stop OR P2P sequential (reloads full vessel at terminal before each stop)
            delivered = Math.max(0, Math.min(headroom, tripCargoCapM3));
            const tripKey = isP2PCluster ? `${arr.cycleIdx}:${arr.stopIdx}` : String(arr.cycleIdx);
            if (delivered > 1e-6) {
              tripDeliveredTotals.set(tripKey, (tripDeliveredTotals.get(tripKey) || 0) + delivered);
              executedP2PTripSet.add(tripKey);
            }
          } else {
            // Multi-stop Milk-Run / Hub-Spoke Feeder: shared vessel cargo with receding-horizon Q_required + Water-Filling
            if (!activeCycleRemCargo.has(arr.cycleIdx)) {
              activeCycleRemCargo.set(arr.cycleIdx, tripCargoCapM3);
              cycleVisitedStopIdx.set(arr.cycleIdx, new Set());
              tripDeliveredTotals.set(String(arr.cycleIdx), 0);
            }
            const remCargo = activeCycleRemCargo.get(arr.cycleIdx);
            const visitedSet = cycleVisitedStopIdx.get(arr.cycleIdx);
            const schedList = cycleStopSchedule.get(arr.cycleIdx) || [];
            const remainingStops = schedList.filter((item) => !visitedSet.has(item.stopIdx));
            // Ensure current stop is first in remainingStops
            const curPos = remainingStops.findIndex((item) => item.stopIdx === arr.stopIdx);
            if (curPos > 0) {
              const [curItem] = remainingStops.splice(curPos, 1);
              remainingStops.unshift(curItem);
            } else if (curPos === -1) {
              remainingStops.unshift(arr);
            }

            const plannedDrop = allocateCycleDropsNeedFirst({
              remainingStops,
              stopStates,
              stopTargetsList,
              currentHour: arr.arrivalHour,
              remCargoM3: remCargo,
            });
            delivered = Math.max(0, Math.min(headroom, remCargo, plannedDrop));
            visitedSet.add(arr.stopIdx);
            if (delivered > 1e-6) {
              activeCycleRemCargo.set(arr.cycleIdx, Math.max(0, remCargo - delivered));
              tripDeliveredTotals.set(String(arr.cycleIdx), (tripDeliveredTotals.get(String(arr.cycleIdx)) || 0) + delivered);
            }
          }

          if (delivered > 1e-6) {
            st.inv += delivered;
            st._stepCargo += delivered;
            if (arr.isRelief) st._stepRelief = true;
            if (arr.isPreMaintTopUp) {
              st._stepPreMaint = true;
              st.preMaintTopUpDeliveriesCount += 1;
            }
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
            st.deliveries.push({
              cycleIdx: arr.cycleIdx,
              hour: Number(arr.arrivalHour.toFixed(2)),
              day: Number((arr.arrivalHour / 24).toFixed(2)),
              remainingBefore: Math.round(preDelInv * 100) / 100,
              deliveredM3: Math.round(delivered * 100) / 100,
              postFillLevelM3: Math.round(st.inv * 100) / 100,
              isRelief: arr.isRelief,
              isPreMaintTopUp: arr.isPreMaintTopUp,
            });
          }
          cursorHour = tArr;
        }
        const postHours = hEnd - cursorHour;
        if (postHours > 1e-9) {
          consumeSubStep(stepTarget * (postHours / STEP_HOURS), postHours, cursorHour + (postHours * 0.5));
        }
      }

      const stepTotalUnserved = stepNormalUnserved + stepMaintUnserved;
      const stepTotalBlkH = stepNormalBlkH + stepMaintBlkH;
      if (isBlackout || stepTotalUnserved > 1e-9) {
        st.normalBlackoutHours += stepNormalBlkH;
        st.maintBlackoutHours += stepMaintBlkH;
        st.blackoutHours += stepTotalBlkH;
        st.normalOperationUnservedM3 += stepNormalUnserved;
        st.maintenanceUnservedM3 += stepMaintUnserved;
        st.unservedM3 += stepTotalUnserved;
        st.zeroStepHours.push(hStart);
      }

      st.actualServedM3 += served;

      if (exportDiagnosticLog) {
        const phase = !st.isCommissioned
          ? 'PRE_COMMISSIONING'
          : (reliefActive && stepInDock
            ? 'RELIEF_ACTIVE'
            : (stepStopInMaint
              ? 'MAINT_OUTAGE'
              : (stepInPreFill ? 'PRE_MAINT_TOPUP' : 'NORMAL')));
        diagnosticLog.push({
          timestamp: fmtDiagTs(hStart),
          step: s,
          hour: hStart,
          loc: st.loc,
          phase,
          startInvM3: Number(st._stepStartInv.toFixed(3)),
          targetDemandM3: Number(stepTarget.toFixed(3)),
          deliveredM3: Number(st._stepCargo.toFixed(3)),
          servedM3: Number(served.toFixed(3)),
          unservedM3: Number(stepTotalUnserved.toFixed(3)),
          endInvM3: Number(st.inv.toFixed(3)),
          heelLimitM3: Number(st.heelLimitM3.toFixed(3)),
          isBlackout: isBlackout ? 1 : 0,
          blackoutHours: Number(stepTotalBlkH.toFixed(4)),
        });
      }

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
          isPreMaintTopUp: st._stepPreMaint,
          isCommissioned: st.isCommissioned,
          isBlackout,
          inOutage: stepStopInMaint,
          inPreFillWindow: stepInPreFill,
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
  let totalPreCommissioningDemandM3 = 0;
  const triggerLocations = [];

  for (const st of stopStates) {
    if (!Number.isFinite(st.minOperationalLevelM3)) {
      st.minOperationalLevelM3 = st.inv;
    }
    // Exact reconciliation at stop level
    st.blackoutHours = st.normalBlackoutHours + st.maintBlackoutHours;
    totalTargetM3 += st.targetDemandM3;
    totalServedM3 += st.actualServedM3;
    totalDeliveredM3 += st.totalDeliveredM3;
    totalBlackoutHours += st.blackoutHours;
    totalNormalBlackoutHours += st.normalBlackoutHours;
    totalMaintBlackoutHours += st.maintBlackoutHours;
    totalNormalUnservedM3 += st.normalOperationUnservedM3;
    totalMaintUnservedM3 += st.maintenanceUnservedM3;
    totalPreCommissioningDemandM3 += st.preCommissioningDemandM3;

    st.targetEnergyMmbtu = st.targetDemandM3 * mmbtuFactor;
    st.actualServedMmbtu = st.actualServedM3 * mmbtuFactor;
    st.unservedEnergyMmbtu = Math.max(0, st.targetEnergyMmbtu - st.actualServedMmbtu);
    st.serviceLevelVolumePct = st.targetDemandM3 > 0
      ? Number(Math.min(100, Math.max(0, (st.actualServedM3 / st.targetDemandM3) * 100)).toFixed(4))
      : null; // tanpa demand: service level tidak terdefinisi
    st.serviceLevelEnergyPct = st.targetEnergyMmbtu > 0
      ? Number(Math.min(100, Math.max(0, (st.actualServedMmbtu / st.targetEnergyMmbtu) * 100)).toFixed(4))
      : null;
    st.heelBreached = st.blackoutHours > 0 || (st.isCommissioned && st.minOperationalLevelM3 <= st.heelLimitM3 + 1e-6);
    // R03 / CORE-06: Relief vessel trigger STRICTLY scoped to M11W2 maintenance window deficit/heel breach
    st.maintHeelBreached = m11w2Window.maintDays > 0 && (
      st.maintBlackoutHours > 0 ||
      st.maintenanceUnservedM3 > 1e-6 ||
      (st.maintTargetDemandM3 > 1e-6 && st.wasCommissionedInMaint && st.minMaintLevelM3 <= st.heelLimitM3 + 1e-6)
    );
    if (st.maintHeelBreached) {
      triggerLocations.push(st.loc);
    }
  }

  const totalTargetMmbtu = totalTargetM3 * mmbtuFactor;
  const totalServedMmbtu = totalServedM3 * mmbtuFactor;
  const totalUnservedMmbtu = Math.max(0, totalTargetMmbtu - totalServedMmbtu);
  const serviceLevelEnergyPct = totalTargetMmbtu > 0
    ? Number(Math.min(100, Math.max(0, (totalServedMmbtu / totalTargetMmbtu) * 100)).toFixed(4))
    : null;
  const clusterServiceLevelPct = serviceLevelEnergyPct;
  const vesselAvailabilityPct = calDays > 0
    ? Number(Math.min(100, Math.max(0, (1 - (m11w2Window.maintDays / calDays)) * 100)).toFixed(4))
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
      ? (executedVoyages <= effectiveCycleBudget && (scheduledVoyages + cancelledMaintVoyages) <= effectiveCycleBudget + Math.max(2, cancelledMaintVoyages))
      : true);
  const totalTripCapBudget = isP2PCluster
    ? (Math.max(1, executedP2PTripSet.size) * tripCargoCapM3)
    : (Math.max(1, executedVoyages) * tripCargoCapM3);
  const massConservationOk = maxTripDropM3 <= tripCargoCapM3 + 1e-3 &&
    totalDeliveredM3 <= totalTripCapBudget + 1e-2;
  const blackoutReconciliationOk = Math.abs((totalNormalBlackoutHours + totalMaintBlackoutHours) - totalBlackoutHours) <= 1e-4;

  return {
    tankSimVersion: TANK_SIM_VERSION,
    stopStates,
    triggerLocations,
    totalBlackoutHours: Number(totalBlackoutHours.toFixed(4)),
    normalBlackoutHours: Number(totalNormalBlackoutHours.toFixed(4)),
    maintBlackoutHours: Number(totalMaintBlackoutHours.toFixed(4)),
    blackoutReconciliationOk,
    normalOperationUnservedM3: Math.round(totalNormalUnservedM3 * 100) / 100,
    maintenanceUnservedM3: Math.round(totalMaintUnservedM3 * 100) / 100,
    preCommissioningDemandM3: Math.round(totalPreCommissioningDemandM3 * 100) / 100,
    totalTargetM3,
    totalServedM3,
    totalDeliveredM3: Math.round(totalDeliveredM3 * 100) / 100,
    totalTargetMmbtu,
    totalServedMmbtu,
    totalUnservedMmbtu,
    serviceLevelEnergyPct,
    clusterServiceLevelPct,
    vesselAvailabilityPct,
    preMaintTopUpActive: Boolean(!reliefActive && m11w2Window.maintDays > 0),
    effectiveM11W2Window,
    maxTripDropM3: Math.round(maxTripDropM3 * 100) / 100,
    scheduledVoyages,
    executedVoyages,
    regularExecutedVoyages,
    reliefVoyages,
    cancelledMaintVoyages,
    cycleIntervalDays: Number((cycleIntervalHours / 24).toFixed(4)),
    voyageReconciliationOk,
    massConservationOk,
    diagnosticLog,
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
  isP2P = false,
  maxDeliverableCargoCapM3 = 1000,
  horizonDays = 365,
  calendarYearDays = null,
  startDate = null,
  maintDays = 10,
  m11w2Meta = null,
  reliefMode = 'deficit',
  timeSeries = null,
  preExpandedTimeSeries = null,
  preindexedTsMap = null,
  hvBtuScf = 1050,
  mmbtuPerM3 = 23.04,
  fillingPct = 0.98,
  unpumpablePct = 0.05,
  initialInventoryMode = undefined,
  initialTankPct = undefined,
  params = {},
  preferredTriggerLocations = null,
  recordSeries = false,
  exportDiagnosticLog = false,
} = {}) {
  const hDays = Math.max(1, Math.round(Number(horizonDays) || 365));
  const calDays = Number(calendarYearDays) > 0 ? Number(calendarYearDays) : (hDays <= 366 ? hDays : 365);
  const mDaysSafe = Math.max(0, maintDays != null ? Number(maintDays) : 10);
  const availPctEmpty = calDays > 0 ? Number(((1 - (mDaysSafe / calDays)) * 100).toFixed(4)) : 100;

  if (!Array.isArray(clusterStops) || clusterStops.length === 0) {
    return {
      tankSimVersion: TANK_SIM_VERSION,
      stopStates: [],
      triggerLocations: [],
      triggersReliefCharter: false,
      totalBlackoutHours: 0,
      normalBlackoutHours: 0,
      maintBlackoutHours: 0,
      blackoutReconciliationOk: true,
      totalTargetM3: 0,
      totalServedM3: 0,
      totalTargetMmbtu: 0,
      totalServedMmbtu: 0,
      totalUnservedMmbtu: 0,
      serviceLevelEnergyPct: null,
      clusterServiceLevelPct: null,
      vesselAvailabilityPct: availPctEmpty,
      maxTripDropM3: 0,
      massConservationOk: true,
      voyageReconciliationOk: true,
      diagnosticLog: exportDiagnosticLog ? [] : null,
      initialInventoryConfig: normalizeInitialInventoryConfig({ params, initialInventoryMode, initialTankPct }),
      reconciliation: { isShipSynced: true, backendVoyages: voyagesYear || 0, simulatedDeliveries: 0, maxTripDropM3: 0, maxDeliverableCargoCapM3 },
    };
  }

  const safeRtdDays = Math.max(0.25, Number(rtdDays) || 7);
  const rtdHours = safeRtdDays * 24;
  const tripCargoCapM3 = Math.max(1, Number(maxDeliverableCargoCapM3) || 1000);
  const fillPct = Number.isFinite(Number(fillingPct)) && Number(fillingPct) > 0 ? Number(fillingPct) : 0.98;
  const unpumpPct = Number.isFinite(Number(unpumpablePct)) && Number(unpumpablePct) >= 0 ? Number(unpumpablePct) : 0.05;
  const diagFlag = Boolean(exportDiagnosticLog || params?.exportDiagnosticLog);

  const isP2PCluster = Boolean(
    isP2P ||
    (clusterStops.length > 1 && Array.isArray(routeLegs) && routeLegs.filter((l) => l && l.isBallast).length > 1)
  );

  const initCfg = normalizeInitialInventoryConfig({
    params,
    initialInventoryMode,
    initialTankPct,
    fillingPct: fillPct,
    unpumpablePct: unpumpPct,
  });

  const m11w2Window = buildM11W2Window({
    horizonDays: hDays,
    calendarYearDays: calDays,
    maintDays,
    startDate,
    m11w2Meta,
  });

  const expandedTs = preindexedTsMap instanceof Map
    ? null
    : (Array.isArray(preExpandedTimeSeries)
      ? preExpandedTimeSeries
      : (Array.isArray(timeSeries) && timeSeries.length > 0 ? repeatSubAnnualTimeSeries(timeSeries, hDays) : null));

  const stopTargetsList = clusterStops.map((stop) =>
    buildStepTargetArrayForStop({
      stop,
      horizonDays: hDays,
      expandedTimeSeries: expandedTs,
      preindexedTsMap,
      startDate,
      hvBtuScf,
      mmbtuPerM3,
    }).targets
  );

  const stopOffsetsHours = deriveStopOffsetsHours(clusterStops, routeLegs, rtdHours);

  // Pass 1: Baseline without Spot Charter replacement to find M11W2 outage triggers deterministically (R03)
  const normReliefMode = String(reliefMode || 'deficit').trim().toLowerCase();
  const basePass = runClusterPass({
    stops: clusterStops,
    stopTargetsList,
    stopOffsetsHours,
    rtdHours,
    voyagesYear,
    tripCargoCapM3,
    horizonDays: hDays,
    calendarYearDays: calDays,
    startDate,
    initCfg,
    m11w2Window,
    reliefActive: false,
    isP2PCluster,
    fillingPct: fillPct,
    unpumpablePct: unpumpPct,
    mmbtuPerM3,
    recordSeries: recordSeries && normReliefMode !== 'relief_vessel',
    exportDiagnosticLog: diagFlag && normReliefMode !== 'relief_vessel',
  });

  const resolvedTriggers = Array.isArray(preferredTriggerLocations)
    ? preferredTriggerLocations
    : basePass.triggerLocations;
  const needsRelief = resolvedTriggers.length > 0 && m11w2Window.maintDays > 0;
  const reliefTriggered = normReliefMode === 'relief_vessel' && needsRelief;

  const finalPass = reliefTriggered
    ? runClusterPass({
        stops: clusterStops,
        stopTargetsList,
        stopOffsetsHours,
        rtdHours,
        voyagesYear,
        tripCargoCapM3,
        horizonDays: hDays,
        calendarYearDays: calDays,
        startDate,
        initCfg,
        m11w2Window,
        reliefActive: true,
        isP2PCluster,
        fillingPct: fillPct,
        unpumpablePct: unpumpPct,
        mmbtuPerM3,
        recordSeries,
        exportDiagnosticLog: diagFlag,
      })
    : ((recordSeries || diagFlag) && normReliefMode === 'relief_vessel'
        ? runClusterPass({
            stops: clusterStops,
            stopTargetsList,
            stopOffsetsHours,
            rtdHours,
            voyagesYear,
            tripCargoCapM3,
            horizonDays: hDays,
            calendarYearDays: calDays,
            startDate,
            initCfg,
            m11w2Window,
            reliefActive: false,
            isP2PCluster,
            fillingPct: fillPct,
            unpumpablePct: unpumpPct,
            mmbtuPerM3,
            recordSeries,
            exportDiagnosticLog: diagFlag,
          })
        : basePass);

  const simDeliveriesTotal = finalPass.stopStates.reduce((acc, s) => acc + s.deliveriesCount, 0);

  return {
    ...finalPass,
    triggerLocations: resolvedTriggers,
    triggersReliefCharter: reliefTriggered,
    m11w2Window: finalPass.effectiveM11W2Window || m11w2Window,
    initialInventoryConfig: initCfg,
    reconciliation: {
      isShipSynced: true,
      tankSimVersion: TANK_SIM_VERSION,
      isP2PCluster,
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
      blackoutReconciliationOk: finalPass.blackoutReconciliationOk,
    },
  };
}

module.exports = {
  TANK_SIM_VERSION,
  STEP_HOURS,
  STEPS_PER_DAY,
  extractRowTimestampStr,
  parseTsUtcMs,
  computeTimeSeriesSpanDays,
  repeatSubAnnualTimeSeries,
  preindexTimeSeriesByLocation,
  normalizeInitialInventoryConfig,
  buildM11W2Window,
  convertMmscfdToLngM3PerDay,
  buildStepTargetArrayForStop,
  integrateTargetWindow,
  simulateShipSyncedClusterTanks,
};
