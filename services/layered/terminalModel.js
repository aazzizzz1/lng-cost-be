'use strict';
// RC-1..RC-4 receiving-terminal configuration model (CAPEX / OPEX / annualised cost with explicit feasibility constraints).
const S = require('./siteData');
const { accessOptions } = require('./siteModel');
const { interpLogLog } = require('./geo');
const refCurves = require('./refCurves');

const scale = (ref, refSize, exp, size) => ref * (Math.max(size, 1) / refSize) ** exp;

// Interpolasi log-log pada tabel [[x,y]]; di luar rentang memakai kemiringan segmen ujung (bukan clamp).
function interpExtrap(curve, x) {
  const n = curve.length;
  let i = 0;
  while (i < n - 2 && x > curve[i + 1][0]) i++;
  const [x0, y0] = curve[i], [x1, y1] = curve[i + 1];
  const slope = (Math.log(y1) - Math.log(y0)) / (Math.log(x1) - Math.log(x0));
  return Math.exp(Math.log(y0) + slope * (Math.log(Math.max(x, 1e-6)) - Math.log(x0)));
}
const regasPumpCapex = (demandMmscfd, A) => {
  const table = S.REGAS_PUMP_CAPEX;
  return table && table.length >= 2
    ? { capex: interpExtrap(table, demandMmscfd), source: 'RegasPumpCapex' }
    : { capex: scale(A.regas.usdPerMmscfd * 10, 10, A.regas.exponent, demandMmscfd), source: 'screening fallback' };
};

function evaluateRCCore({
  rc, site, vessel, dailyM3, demandMmscfd, orfCapexUsd = null, orfDetail = null, fsruDraft = 9, maxTrestleM = 8000,
  fsruAsset = null, fsuCandidate = null, fsruCostMode = 'charter_only', analysisYear = null, inflationRate = 0.03,
}) {
  const A = S.ASSUMPTIONS;
  const receiver = rc.receiver;
  const cap = vessel.capacityM3;
  const fsruBasisYear = fsruAsset?.capexBasisYear || fsruAsset?.tcBasisYear || A.fsru.costBasisYear;
  const requiredStorageM3 = receiver === 'FSRU' || receiver === 'FSU'
    ? Math.max(7 * dailyM3, cap * A.loadFactor, 10000)
    : Math.max(2 * cap, 7 * dailyM3, 10000);
  const storageM3 = receiver === 'FSRU' || receiver === 'FSU'
    ? Math.max(requiredStorageM3, fsruAsset?.storageM3 || fsuCandidate?.storageM3 || 0)
    : requiredStorageM3;
  const draft = receiver === 'FSRU' ? (fsruAsset?.draftM || fsruDraft) : receiver === 'FSU' ? A.fsu.draftM : (vessel.draft || 7);
  const dReq = draft + 2;
  const acc = accessOptions({ site, receiver, dReq, vesselCapacityM3: cap, fsruStorageM3: storageM3 });
  const opt = acc.options[rc.access] || acc.options.offshore;
  const items = [];
  const add = (name, capex, opex, details = {}) => items.push({ name, capex, opex, ...details });
  if (rc.access === 'trestle' && acc.lengthM > maxTrestleM) {
    return { rc: rc.id, feasible: false, reason: `trestle ${Math.round(acc.lengthM)} m exceeds ${maxTrestleM} m`, requiredLengthM: acc.lengthM };
  }
  add(opt.option, opt.capex, opt.opex);

  if (rc.tank) {
    const tankCapex = scale(A.tank.usdPerM3Ref * A.tank.refM3, A.tank.refM3, A.tank.exponent, storageM3);
    add('LNG tank', tankCapex, tankCapex * A.tank.opexFrac);
    const rg = regasPumpCapex(demandMmscfd, A);
    add('Regasification + pump', rg.capex, rg.capex * A.regas.opexFrac, { source: rg.source });
  }
  if (receiver === 'FSU') {
    add('FSU vessel (owned)', fsuCandidate.capexUsd, fsuCandidate.opexUsdYr, {
      fsuName: fsuCandidate.name, fsuCostMode: 'own', costBasisYear: null,
      costBasisNote: 'FSU price basis year unknown; no escalation applied',
    });
    const rg = regasPumpCapex(demandMmscfd, A);
    add('Regasification + pump', rg.capex, rg.capex * A.regas.opexFrac, { source: rg.source });
  } else if (!rc.tank) {
    const f = A.fsru;
    const costYearFactor = analysisYear == null ? 1 : (1 + inflationRate) ** (analysisYear - fsruBasisYear);
    if (fsruAsset) {
      if (fsruCostMode === 'own') {
        const capex = fsruAsset.capexUsd * costYearFactor;
        const opex = fsruAsset.totalOpexUsdDay * 365 * costYearFactor;
        add('FSRU vessel (owned)', capex, opex, { fsruAssetName: fsruAsset.name, fsruCostMode });
      } else {
        const charter = fsruAsset.tcBaseUsdDay * 365 * costYearFactor;
        add('FSRU vessel (chartered)', 0, charter, { fsruAssetName: fsruAsset.name, fsruCostMode });
      }
    } else if (fsruCostMode === 'own') {
      const conv = refCurves.peek() && refCurves.fsruConversionCapexUsd(refCurves.peek(), storageM3, { analysisYear, inflation: inflationRate });
      const capex = conv ? conv.capexUsd : scale(f.refCapexUSD, f.refStorageM3, f.exponent, storageM3) * costYearFactor;
      add(conv ? 'FSRU vessel (owned, LNGC conversion curve)' : 'FSRU vessel (owned, screening fallback)', capex, capex * f.opexFrac, { fsruCostMode, costBasisYear: conv ? refCurves.REF_YEAR : f.costBasisYear });
    } else {
      const charter = scale(f.tcUsdPerDayRef, f.refStorageM3, f.exponent, storageM3) * 365 * costYearFactor;
      add('FSRU vessel (chartered, screening fallback)', 0, charter, { fsruCostMode, costBasisYear: f.costBasisYear });
    }
  }
  const orf = orfCapexUsd != null ? orfCapexUsd : scale(A.orf.usdPerMmscfd * 10, 10, A.orf.exponent, demandMmscfd);
  add('ORF', orf, orf * A.orf.opexFrac, orfDetail ? {
    source: 'CapexCurvePoint ORF primary', capacityMmscfd: orfDetail.orfCapacityMmscfd,
    method: orfDetail.orfExtrapolated ? 'extrapolation (power 0.6)' : 'lowest cost feasible capacity',
    idrPerUsd: orfDetail.idrPerUsd, analysisYear: orfDetail.analysisYear, basisYear: refCurves.REF_YEAR,
  } : { source: 'screening fallback' });
  const pipeLen = Math.max(500, site.shoreDistM || 0);
  const pipe = interpLogLog(S.ONSHORE_PIPE_CURVE, pipeLen) * pipeLen * A.pipelineDiameterIn;
  add('Onshore pipeline', pipe, pipe * 0.01);

  const capex = items.reduce((sum, item) => sum + item.capex, 0);
  const opex = items.reduce((sum, item) => sum + item.opex, 0);
  return {
    rc: rc.id, name: rc.name, feasible: true, receiver, requiredDepthM: dReq, requiredLengthM: Math.round(acc.lengthM),
    storageM3: Math.round(storageM3), items, capexUsd: capex, opexUsdYr: opex, annualUsd: capex * require('./siteModel').CRF + opex,
    ...(fsuCandidate ? { fsuName: fsuCandidate.name } : {}),
    ...(fsruAsset ? {
      fsruAssetName: fsruAsset.name, fsruCostMode, fsruCostBasisYear: fsruBasisYear,
      fsruAnalysisYear: analysisYear ?? fsruBasisYear,
    } : {}),
  };
}

function evaluateRC(args) {
  const { rc } = args;
  if (rc.receiver === 'FSU') return evaluateFsu(args);
  if (rc.receiver !== 'FSRU') return evaluateRCCore(args);

  const assumptions = S.ASSUMPTIONS.fsru;
  const configuredMode = args.fsruCostMode || assumptions.costMode;
  const modes = configuredMode === 'compare_own_and_charter'
    ? ['own', 'charter']
    : [configuredMode === 'own_only' ? 'own' : 'charter'];
  const assets = S.FSRU_ASSETS || [];
  const demand = Number(args.demandMmscfd);
  const requiredStorageM3 = Math.max(7 * args.dailyM3, args.vessel.capacityM3 * S.ASSUMPTIONS.loadFactor, 10000);
  const compatibleAssets = assets.length
    ? assets.filter((asset) =>
      Number.isFinite(asset.storageM3) && asset.storageM3 >= requiredStorageM3 &&
      Number.isFinite(asset.sendoutMmscfd) && asset.sendoutMmscfd >= demand &&
      Number.isFinite(asset.capexUsd) && asset.capexUsd > 0 &&
      Number.isFinite(asset.totalOpexUsdDay) && asset.totalOpexUsdDay >= 0 &&
      Number.isFinite(asset.tcBaseUsdDay) && asset.tcBaseUsdDay > 0)
    : [null];
  if (!compatibleAssets.length) {
    return {
      rc: rc.id, name: rc.name, receiver: rc.receiver, feasible: false,
      reason: `no benchmark FSRU meets storage ${Math.ceil(requiredStorageM3)} m³ and sendout ${demand} MMSCf/d`,
    };
  }

  const candidates = [];
  for (const mode of modes) {
    for (const asset of compatibleAssets) {
      const result = evaluateRCCore({ ...args, fsruAsset: asset, fsruCostMode: mode });
      if (result.feasible) candidates.push(result);
    }
  }
  if (!candidates.length) return evaluateRCCore({ ...args, fsruAsset: compatibleAssets[0], fsruCostMode: modes[0] });

  const alternatives = modes.map((mode) => {
    const candidate = candidates.filter((result) => result.fsruCostMode === mode)
      .sort((a, b) => a.annualUsd - b.annualUsd)[0];
    return candidate ? {
      mode, assetName: candidate.fsruAssetName, capexUsd: candidate.capexUsd,
      opexUsdYr: candidate.opexUsdYr, annualUsd: candidate.annualUsd,
      costBasisYear: candidate.fsruCostBasisYear,
      analysisYear: candidate.fsruAnalysisYear,
      vesselCapexUsd: candidate.items.find((item) => item.fsruCostMode === mode)?.capex || 0,
      vesselOpexUsdYr: candidate.items.find((item) => item.fsruCostMode === mode)?.opex || 0,
    } : null;
  }).filter(Boolean);
  const selected = candidates.sort((a, b) => a.annualUsd - b.annualUsd)[0];
  return { ...selected, fsruCostAlternatives: alternatives };
}

function evaluateFsu(args) {
  const { rc } = args;
  const requiredStorageM3 = Math.max(7 * args.dailyM3, args.vessel.capacityM3 * S.ASSUMPTIONS.loadFactor, 10000);
  const pool = (S.FSU_CANDIDATES || []).filter((f) =>
    Number.isFinite(f.storageM3) && f.storageM3 >= requiredStorageM3 && Number.isFinite(f.capexUsd) && f.capexUsd > 0 &&
    Number.isFinite(f.opexUsdYr) && f.opexUsdYr >= 0 && f.scheduleGate === 'PASS');
  if (!pool.length) {
    return { rc: rc.id, name: rc.name, receiver: rc.receiver, feasible: false, reason: `no FSU candidate meets storage ${Math.ceil(requiredStorageM3)} m³ with valid CAPEX/OPEX and schedule gate PASS` };
  }
  const results = pool.map((fsuCandidate) => evaluateRCCore({ ...args, fsuCandidate })).filter((r) => r.feasible).sort((a, b) => a.annualUsd - b.annualUsd);
  return results[0] || evaluateRCCore({ ...args, fsuCandidate: pool[0] });
}

function bestRC(args) {
  const { onlyRc, ...rest } = args;
  const defs = onlyRc && S.RC_DEFS.some((rc) => rc.id === onlyRc) ? S.RC_DEFS.filter((rc) => rc.id === onlyRc) : S.RC_DEFS;
  const all = defs.map((rc) => evaluateRC({ ...rest, rc }));
  const feasible = all.filter((result) => result.feasible).sort((a, b) => a.annualUsd - b.annualUsd);
  return { best: feasible[0] || null, all };
}

module.exports = { evaluateRC, bestRC };
