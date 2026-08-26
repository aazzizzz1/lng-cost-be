// Centralized year-by-year compound inflation calculation.
//
// WHY THIS EXISTS: cost escalation across years used to be a single flat rate
// (`Math.pow(1 + r, n)`) typed in by the user for the ENTIRE year span, in
// three separate places (calculator, project recommend, unit price recommend).
// That ignores the fact that we actually know the REAL historical inflation
// rate for 2016-2025 (see Inflasi model) — only years beyond that (or any gap
// the database doesn't cover yet) should fall back to a user-guessed rate.
//
// RULE (per year transition, not per whole span):
//   - If the database has a rate for year Y, use it to grow the value from
//     Y-1 into Y.
//   - If it doesn't (typically a future year nobody has entered yet), use the
//     caller-supplied flat rate instead for that single year.
// This means: as more years get added via the Inflasi CRUD (/api/inflasi),
// calculations automatically start using real data for those years — no code
// change needed. It also means a target year fully covered by the database
// ignores the user-supplied rate entirely, since it's never needed.
const prisma = require('../config/db');

/**
 * Fetch the full inflation-rate table once as a Map<year, rateAsDecimal>.
 * The table is tiny (one row per year), so fetching it whole and reusing it
 * across a loop (e.g. many construction-cost items) is cheap and avoids N
 * separate queries.
 */
const getInflationRateMap = async () => {
  const rows = await prisma.inflasi.findMany();
  const map = new Map();
  rows.forEach((r) => map.set(r.year, Number(r.rate) / 100));
  return map;
};

/**
 * Compound-escalate (toYear > fromYear) or de-escalate (toYear < fromYear) by
 * walking one year at a time between fromYear and toYear.
 *
 * @param fromYear
 * @param toYear
 * @param rateMap - Map<year, rateAsDecimal> from getInflationRateMap()
 * @param userRatePercent - flat annual % (e.g. 5 for 5%) used only for year
 *   transitions the database doesn't cover
 * @returns {{ factor: number, steps: Array<{year:number, ratePercent:number, source:'database'|'user'}> }}
 */
const computeCompoundFactor = (fromYear, toYear, rateMap, userRatePercent = 0) => {
  const from = Number(fromYear);
  const to = Number(toYear);
  const userRate = Number(userRatePercent) / 100 || 0;
  const steps = [];

  if (!Number.isFinite(from) || !Number.isFinite(to) || from === to) {
    return { factor: 1, steps };
  }

  let factor = 1;
  if (to > from) {
    for (let y = from + 1; y <= to; y++) {
      const fromDb = rateMap.has(y);
      const rate = fromDb ? rateMap.get(y) : userRate;
      factor *= 1 + rate;
      steps.push({ year: y, ratePercent: rate * 100, source: fromDb ? 'database' : 'user' });
    }
  } else {
    for (let y = from; y > to; y--) {
      const fromDb = rateMap.has(y);
      const rate = fromDb ? rateMap.get(y) : userRate;
      factor /= 1 + rate;
      steps.push({ year: y, ratePercent: rate * 100, source: fromDb ? 'database' : 'user' });
    }
  }
  return { factor, steps };
};

/**
 * Convenience one-shot version for call sites that only need a single
 * fromYear/toYear pair (not looping over many items) — fetches the rate map
 * itself. Prefer getInflationRateMap() + computeCompoundFactor() directly
 * when looping over many items, to avoid re-fetching the table each time.
 */
const computeCompoundFactorOnce = async (fromYear, toYear, userRatePercent = 0) => {
  const rateMap = await getInflationRateMap();
  return computeCompoundFactor(fromYear, toYear, rateMap, userRatePercent);
};

module.exports = { getInflationRateMap, computeCompoundFactor, computeCompoundFactorOnce };
