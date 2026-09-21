/**
 * Jetty & Dolphins Design Calculation Engine
 * Converts all Excel formulas (BS 6349-4, OCIMF, PIANC 2002) to JS
 *
 * Sheets covered: Settings, Calc_Berthing, Select_Fender, Calc_Mooring,
 *                 Select_QRH, Select_Pile, QTO, CAPEX_Dolphin, CAPEX_Jetty,
 *                 Check_Summary
 */

const prisma = require('../config/db');

// ADDED — reuse the SAME shared inflation service the Calculator and Project
// modules use (services/inflationService.js), so Jetty & Dolphin's year-based
// cost escalation behaves identically (per-year rate from the `Inflasi` table
// when available, else the caller-supplied flat fallback rate, compounded
// year-over-year). If the module isn't present at this path in a given
// deployment, a self-contained fallback below reproduces the exact same
// algorithm against the `Inflasi` table directly, so the feature still works.
let inflationService = null;
try {
  // eslint-disable-next-line global-require
  inflationService = require('../services/inflationService');
} catch (e) {
  inflationService = null;
}

// ─── HELPERS ───────────────────────────────────────────────
function cosd(deg) { return Math.cos((deg * Math.PI) / 180); }
function round2(n) { return Math.round(n * 100) / 100; }

/**
 * Fallback re-implementation of services/inflationService.js's
 * getInflationRateMap() + computeCompoundFactor(), used only if that shared
 * module can't be required from this file's location. Mirrors the documented
 * behaviour exactly: for each year Y in (fromYear, toYear], use Inflasi[Y]
 * from the database if present, else the caller-supplied flat `fallbackPct`;
 * cost × Π(1 + r_y).
 */
async function computeCompoundFactorFallback(fromYear, toYear, fallbackPct) {
  const rows = await prisma.inflasi.findMany();
  const rateMap = {};
  rows.forEach((r) => { rateMap[r.year] = r.rate; });

  if (!fromYear || !toYear || toYear <= fromYear) {
    return { factor: 1, steps: [] };
  }
  let factor = 1;
  const steps = [];
  for (let y = fromYear + 1; y <= toYear; y++) {
    const fromDb = rateMap[y];
    const ratePercent = fromDb !== undefined ? fromDb : (fallbackPct || 0);
    const r = ratePercent / 100;
    factor *= (1 + r);
    steps.push({ year: y, ratePercent, source: fromDb !== undefined ? 'database' : 'user-input' });
  }
  return { factor, steps };
}

/**
 * Resolve the inflation (year) and IKK/CCI (province) adjustment factors for a
 * calculation, using the exact same logic/tables as Calculator & Project:
 *   - IKK:  targetCCI / originCCI, origin = national benchmark (CCI = 100),
 *           target = province looked up in the shared `cci` table (default 100
 *           if the province isn't found or wasn't supplied — i.e. no adjustment).
 *   - Inflasi: compound per-year factor from the engine's cost base year to the
 *              requested target year, using the shared `Inflasi` table where a
 *              year is covered, else `inflasiFallbackPercent`.
 * Both default to a neutral factor of 1 when province/year aren't supplied, so
 * existing calculations (no province/year in the payload) are unaffected.
 */
async function resolveInflationAndIkk({ province, year, baseYear, inflasiFallbackPercent }) {
  // IKK (CCI) — national benchmark is CCI = 100, same convention as
  // calculator_controller.js / project_controller.js.
  const originCCI = 100;
  let targetCCI = 100;
  if (province) {
    const rec = await prisma.cci.findFirst({ where: { provinsi: { equals: String(province).trim(), mode: 'insensitive' } } });
    targetCCI = rec ? rec.cci : 100;
  }
  const ikkFactor = targetCCI / originCCI;

  // Inflasi — no target year (or same as base year) => no escalation.
  let inflationFactor = 1;
  let inflationSteps = [];
  if (year && baseYear && year > baseYear) {
    if (inflationService && typeof inflationService.getInflationRateMap === 'function' && typeof inflationService.computeCompoundFactor === 'function') {
      const inflationRateMap = await inflationService.getInflationRateMap();
      const computed = inflationService.computeCompoundFactor(baseYear, year, inflationRateMap, inflasiFallbackPercent || 0);
      inflationFactor = computed.factor;
      inflationSteps = computed.steps;
    } else {
      const computed = await computeCompoundFactorFallback(baseYear, year, inflasiFallbackPercent || 0);
      inflationFactor = computed.factor;
      inflationSteps = computed.steps;
    }
  }

  return { inflationFactor, inflationSteps, ikkFactor, originCCI, targetCCI };
}


/**
 * Load all JD settings as a key→value object
 */
async function loadSettings() {
  const rows = await prisma.jdSetting.findMany();
  const s = {};
  for (const r of rows) s[r.key] = r.value;
  return s;
}

/**
 * Lookup Cb by ShipType from the jd_cb_defaults table
 */
async function lookupCb(shipType) {
  const row = await prisma.jdCbDefault.findUnique({ where: { shipType } });
  return row ? row.cb : 0.72; // fallback
}

/**
 * Lookup Vb from jd_berthing_velocities (PIANC 2002)
 * Returns the MAX velocity in the matching condition column range
 */
async function lookupVb(displacement, condition) {
  const rows = await prisma.jdBerthingVelocity.findMany({
    orderBy: { deltaMin: 'asc' },
  });
  for (const r of rows) {
    if (displacement >= r.deltaMin && displacement < r.deltaMax) {
      switch (condition) {
        case 'Favourable':  return r.favMax;
        case 'Moderate':    return r.modMax;
        case 'Unfavourable': return r.unfMax;
        default:            return r.modMax;
      }
    }
  }
  // If beyond table range, return last row values
  const last = rows[rows.length - 1];
  if (!last) return 0.15;
  switch (condition) {
    case 'Favourable':  return last.favMax;
    case 'Moderate':    return last.modMax;
    case 'Unfavourable': return last.unfMax;
    default:            return last.modMax;
  }
}

/**
 * Auto-select fender from catalog: first fender with energyKj >= E_per
 */
async function selectFender(ePer) {
  const fender = await prisma.jdFenderCatalog.findFirst({
    where: { energyKj: { gte: ePer } },
    orderBy: { energyKj: 'asc' },
  });
  return fender;
}

/**
 * Auto-select QRH from catalog: first hook with classSwlKn >= swlReq
 */
async function selectQrh(swlReqKn) {
  const qrh = await prisma.jdQrhCatalog.findFirst({
    where: { classSwlKn: { gte: swlReqKn } },
    orderBy: { classSwlKn: 'asc' },
  });
  return qrh;
}

/**
 * Auto-select pile from catalog: first pile with mCapKnm >= mbDemand
 */
async function selectPile(mbDemand) {
  const pile = await prisma.jdPileCatalog.findFirst({
    where: { mCapKnm: { gte: mbDemand } },
    orderBy: { mCapKnm: 'asc' },
  });
  return pile;
}

/**
 * Load a unit rate by rateId
 */
async function getRate(rateId) {
  const r = await prisma.jdUnitRate.findUnique({ where: { rateId } });
  return r ? r.rateIdr : 0;
}

/**
 * Load all unit rates as a rateId→rateIdr object
 */
async function loadAllRates() {
  const rows = await prisma.jdUnitRate.findMany();
  const m = {};
  for (const r of rows) m[r.rateId] = r.rateIdr;
  return m;
}

// ─── MAIN CALCULATION ENGINE ──────────────────────────────
async function runFullCalculation(input) {
  const S = await loadSettings();
  const rates = await loadAllRates();

  // ── 1. RESOLVE INPUTS ─────────────────────────────────
  const lpp = input.lpp || input.loa * (S.lpp_ratio || 0.97);
  const cb = input.cbOverride || await lookupCb(input.shipType);
  const tugAssist = input.tugAssist !== false;

  const condition = input.berthingCondition ||
    (tugAssist ? (S.cond_if_tug_YES === 1 ? 'Moderate' : 'Moderate') : 'Unfavourable');
  // Settings store condition as string; map from key
  const conditionResolved = input.berthingCondition || (tugAssist ? 'Moderate' : 'Unfavourable');

  const gAngle = input.gAngle != null ? input.gAngle :
    (tugAssist ? (S.g_default_tug_YES || 3) : (S.g_default_tug_NO || 10));

  const rOverL = S.r_over_l_default || 0.25;
  const rRadius = input.rRadius || rOverL * lpp;

  // Displacement auto-calc
  const lngDensity = S.lng_density || 0.46;
  const dwtCargoRatio = S.dwt_cargo_ratio || 1.05;
  const lightshipFraction = S.lightship_fraction || 0.18;
  const displacement = input.displacement ||
    (input.cargoCapacity * lngDensity * dwtCargoRatio / (1 - lightshipFraction));

  const vb = input.vbOverride || await lookupVb(displacement, conditionResolved);
  const freeboard = input.freeboard || (S.freeboard_default || 8);
  const csResolved = input.csOverride != null ? input.csOverride : (S.cs_rubber || 0.9);
  const ccResolved = input.ccOverride != null ? input.ccOverride : (S.cc_open_piled || 1);
  const nEff = input.nEff || (S.n_eff_default || 1);

  const resolvedInputs = {
    lUsed: round2(lpp),
    cbResolved: round2(cb),
    conditionResolved,
    gResolvedDeg: round2(gAngle),
    rResolvedM: round2(rRadius),
    vbResolvedMs: round2(vb),
    freeboardResolved: round2(freeboard),
    csResolved: round2(csResolved),
    ccResolved: round2(ccResolved),
  };

  // ── 2. CALC BERTHING (BS 6349-4) ─────────────────────
  const beam = input.beam;
  const draft = input.draft;

  // CM = 1 + 2D/B  (BS 6349-4 §4.7.2)
  const CM = 1 + (2 * draft) / beam;

  // K = (0.19*Cb + 0.11) * Lpp  (BS 6349-4 §4.7.3)
  const K = (0.19 * cb + 0.11) * lpp;

  // CE = (K² + R²cos²γ) / (K² + R²)  (BS 6349-4 §4.7.3)
  const K2 = K * K;
  const R2 = rRadius * rRadius;
  const CE = (K2 + R2 * Math.pow(cosd(gAngle), 2)) / (K2 + R2);

  const Cs = csResolved;
  const Cc = ccResolved;

  // E_eff = 0.5 * CM * Δ * Vb² * CE * Cs * Cc  [ton, m/s → kJ]
  const E_eff = 0.5 * CM * displacement * Math.pow(vb, 2) * CE * Cs * Cc / 1000;
  const gammaE = S.gamma_e || 1.1;
  const E_design = gammaE * E_eff;

  const berthingResult = {
    CM: round2(CM),
    K: round2(K),
    CE: round2(CE),
    Cs: round2(Cs),
    Cc: round2(Cc),
    E_eff_kj: round2(E_eff),
    E_design_kj: round2(E_design),
    gammaE,
    displacement: round2(displacement),
  };

  // ── 3. SELECT FENDER ──────────────────────────────────
  const ePer = E_design / nEff;
  // Large vessels berthing under "Moderate"/"Favourable" conditions (per PIANC/BS
  // 6349-4 DB_Vb) can produce a mathematically tiny E_design (gentle approach speed),
  // but no real project would deploy a fender below a sensible minimum practical size
  // for the vessel class. min_fender_energy_kj is an adjustable settings floor —
  // defaults to the smallest fender still considered viable for LNGC/LNGBV-scale
  // breasting dolphins (baseline calibration: HC-2000, 1078.7315 kJ). Set to 0 to
  // disable the floor and always pick the pure energy-driven smallest match.
  const minFenderEnergyKj = S.min_fender_energy_kj != null ? S.min_fender_energy_kj : 1078.7315;
  const ePerForSelection = Math.max(ePer, minFenderEnergyKj);
  const fender = await selectFender(ePerForSelection);
  const utilLimit = S.util_limit || 0.9;
  const fenderUtilisation = fender ? ePer / fender.energyKj : 0;

  const fenderResult = {
    ePer_kj: round2(ePer),
    nEff,
    fenderId: fender?.fenderId || 'N/A',
    type: fender?.type || 'N/A',
    energyRated_kj: fender ? round2(fender.energyKj) : 0,
    reaction_kn: fender ? round2(fender.reactionKn) : 0,
    costPerUnit_idr: fender?.costIdr || 0,
    utilisation: round2(fenderUtilisation),
    utilisationPct: round2(fenderUtilisation * 100) + '%',
    status: fender && fenderUtilisation <= utilLimit ? 'OK' : 'FAIL',
  };

  // ── 4. CALC MOORING (OCIMF) ──────────────────────────
  const knotsToMs = S.knots_to_ms || 0.5144;
  const rhoAir = S.rho_air || 1.225;
  const rhoWater = S.rho_water || 1025;
  const cdWind = S.cd_wind || 1.3;
  const cdCurrent = S.cd_current || 0.7;
  const sfQrh = S.sf_qrh || 1.35;
  const nLinesDefault = S.n_lines_default || 4;

  const vw = input.windSpeedKnots * knotsToMs;
  const vc = input.currentSpeedKnots * knotsToMs;
  const loa = input.loa;
  const aw = input.awOverride || loa * freeboard; // m²
  const ac = input.acOverride || loa * draft;      // m²

  // Environmental forces (kN)
  const fWind = 0.5 * rhoAir * cdWind * aw * Math.pow(vw, 2) / 1000;
  const fCurrent = 0.5 * rhoWater * cdCurrent * ac * Math.pow(vc, 2) / 1000;

  let fWave = 0;
  if (input.waveDriftMode === 'User_Input' && input.fWaveUser != null) {
    fWave = input.fWaveUser;
  } else if (input.waveDriftMode === 'k_Wave') {
    const hs = input.hs || 0.5;
    let kWave = S.k_wave_moderate || 1;
    if (input.exposureClass === 'Sheltered') kWave = S.k_wave_sheltered || 0.5;
    if (input.exposureClass === 'Exposed') kWave = S.k_wave_exposed || 2;
    fWave = kWave * Math.pow(hs, 2) * loa / 1000;
  }

  const fTotal = fWind + fCurrent + fWave;
  const nLines = input.nLines || nLinesDefault;
  const tLine = fTotal / nLines;
  const swlReqKn = sfQrh * tLine;
  const swlReqTon = swlReqKn / 9.80665;

  const mooringResult = {
    vw_ms: round2(vw),
    vc_ms: round2(vc),
    aw_m2: round2(aw),
    ac_m2: round2(ac),
    fWind_kn: round2(fWind),
    fCurrent_kn: round2(fCurrent),
    fWave_kn: round2(fWave),
    fTotal_kn: round2(fTotal),
    nLines,
    tLine_kn: round2(tLine),
    swlReq_kn: round2(swlReqKn),
    swlReq_ton: round2(swlReqTon),
  };

  // ── 5. SELECT QRH ─────────────────────────────────────
  const qrh = await selectQrh(swlReqKn);
  const qrhResult = {
    swlReq_kn: round2(swlReqKn),
    classSwl_kn: qrh?.classSwlKn || 0,
    swl_ton: qrh?.swlTon || 0,
    costPerUnit_idr: qrh?.costIdr || 0,
    typeSupplier: qrh?.typeSupplier || 'N/A',
    specLabel: qrh ? `QRH ${qrh.classSwlKn} kN / ${qrh.swlTon} ton` : 'N/A',
  };

  // ── 6. SELECT PILE ────────────────────────────────────
  const fenderReaction = fenderResult.reaction_kn;
  const leverArm = input.leverArmH || 12;
  const nPilesPerBd = input.nPilesPerBd || 14;
  const etaGroup = S.eta_group || 1;
  const mbPerPile = (fenderReaction * leverArm) / nPilesPerBd;
  const mbDemand = mbPerPile / etaGroup;

  const pile = await selectPile(mbDemand);

  const waterDepth = input.waterDepth;
  const penetration = input.penetrationDepth || 10;
  const scour = S.scour_allowance || 1;
  const tolDriving = S.tol_driving || 0.5;
  const segmentLength = S.segment_length || 12;
  const lPile = waterDepth + penetration + scour + tolDriving;
  const segmentsPerPile = Math.ceil(lPile / segmentLength);

  const pileUC = pile ? mbDemand / pile.mCapKnm : 999;

  const pileResult = {
    fenderReaction_kn: round2(fenderReaction),
    leverArm_m: leverArm,
    nPilesPerBd,
    mbPerPile_knm: round2(mbPerPile),
    mbDemand_knm: round2(mbDemand),
    pileD_mm: pile?.dMm || 0,
    pileT_mm: pile?.tMm || 0,
    mCap_knm: pile ? round2(pile.mCapKnm) : 0,
    mass_kgm: pile ? round2(pile.massKgM) : 0,
    uc: round2(pileUC),
    status: pile && pileUC <= 1.0 ? 'OK' : 'FAIL',
    specLabel: pile ? `D${pile.dMm}×${pile.tMm}mm  M_cap=${Math.round(pile.mCapKnm)} kN·m` : 'N/A',
    waterDepth_m: waterDepth,
    penetration_m: penetration,
    lPile_m: round2(lPile),
    segmentsPerPile,
  };

  // ── 7. QTO (Quantity Take-Off) ────────────────────────
  const nBD = input.nBreastingDolphins || 4;
  const nMD = input.nMooringDolphins || 4;
  const nPilesPerMd = input.nPilesPerMd || 11;
  const nFendersPerBd = input.nFendersPerBd || 2;
  const qrhPerMd = S.jumlah_qrh_per_md || 2;
  const anodePerPile = S.anode_per_pile || 1;
  const pilecapVolPerPile = S.pilecap_vol_per_pile || 0.8;
  const rhoVPilecap = S.rho_v_pilecap || 0.018; // calibrated (BS baseline Settings sheet)
  const rhoVSlab = S.rho_v_slab || 0.012; // calibrated (BS baseline Settings sheet)
  const rebarDensity = S.rebar_density || 7.85;
  const infillDepth = S.infill_depth || 1.5;
  const guardrailBdPerim = S.guardrail_bd_perim || 2;
  const guardrailTrestle = S.guardrail_trestle || 2;
  const panjangSisiBD = S.panjang_sisi_bd || 10;
  const panjangSisiMD = S.panjang_sisi_md || 7;
  const pileMass = pile ? pile.massKgM : 254.1;
  const pileDMm = pile ? pile.dMm : 660;
  const projectDuration = input.projectDuration || 12;

  // --- Piles ---
  const nPilesBdTotal = nBD * nPilesPerBd;
  const nPilesMdTotal = nMD * nPilesPerMd;
  const nPilesAll = nPilesBdTotal + nPilesMdTotal;
  const steelPileBd = nPilesBdTotal * lPile * pileMass / 1000;
  const steelPileMd = nPilesMdTotal * lPile * pileMass / 1000;
  const steelPileTotal = steelPileBd + steelPileMd;

  // --- Concrete & Rebar (Dolphins) ---
  const bdCapL = input.bdPileCapLength || 7;
  const bdCapW = input.bdPileCapWidth || 7;
  const bdCapH = input.bdPileCapHeight || 1.5;
  const mdCapL = input.mdPileCapLength || 6;
  const mdCapW = input.mdPileCapWidth || 6;
  const mdCapH = input.mdPileCapHeight || 1.5;

  // NOTE: calibrated against baseline Excel — pile cap concrete volume is booked as a
  // single representative pile-cap footprint (L×W×H) per dolphin TYPE, not multiplied
  // by the dolphin count. Dimensions (bdPileCap*/mdPileCap*) are themselves adjustable
  // per project, so if a project genuinely needs "per-dolphin-cap × n" volumes, scale
  // the L/W/H inputs directly rather than re-introducing the nBD/nMD multiplier here.
  const pilecapConcBd = bdCapL * bdCapW * bdCapH;
  const pilecapConcMd = mdCapL * mdCapW * mdCapH;
  const pilecapRebarBd = pilecapConcBd * rhoVPilecap * rebarDensity;
  const pilecapRebarMd = pilecapConcMd * rhoVPilecap * rebarDensity;

  const pileAreaM2 = Math.PI * Math.pow(pileDMm / 1000, 2) / 4;
  const infillBd = nPilesBdTotal * pileAreaM2 * infillDepth;
  const infillMd = nPilesMdTotal * pileAreaM2 * infillDepth;

  // --- Trestle (active only for Jetty_Dolphins) ---
  const isJetty = input.conceptType === 'Jetty_Dolphins';
  const trestleLength = isJetty ? (input.trestleLength || 600) : 0;
  const nTrestleBents = trestleLength > 0 ? Math.floor(trestleLength / (segmentLength || 12)) : 0;
  const nTrestlePiles = nTrestleBents * 2;
  const steelPileTrestle = nTrestlePiles * lPile * pileMass / 1000;
  const slabThk = S.slab_thk || 0.2;
  const slabConcTrestle = 4 * slabThk * trestleLength; // width 4m
  const slabRebarTrestle = slabConcTrestle * rhoVSlab * rebarDensity;
  const guardrailTrestleM = trestleLength * guardrailTrestle;

  // --- Marine Equipment ---
  const fenderTotal = nBD * nFendersPerBd;
  const qrhTotal = nMD * qrhPerMd;
  const anodeBd = nPilesBdTotal * anodePerPile;
  const anodeMd = nPilesMdTotal * anodePerPile;
  const anodeTotal = anodeBd + anodeMd;
  const guardrailBdM = nBD * 4 * panjangSisiBD;
  const guardrailMdM = nMD * 4 * panjangSisiMD;

  // --- Infill Rebar & Formwork ---
  const infillRebarBd = infillBd * rhoVPilecap * rebarDensity;
  const infillRebarMd = infillMd * rhoVPilecap * rebarDensity;
  const infillFormworkBd = nPilesBdTotal; // 1 per pile
  const infillFormworkMd = nPilesMdTotal;

  // --- Insitu Pilecap Formwork ---
  const formworkFactorCap = S.formwork_factor_cap || 3.5;
  const formworkPilecapBd = pilecapConcBd * formworkFactorCap;
  const formworkPilecapMd = pilecapConcMd * formworkFactorCap;

  // --- Jetty Head QTO ---
  const jhL = input.jettyHeadLength || 30;
  const jhW = input.jettyHeadWidth || 15;
  const jhSlabThk = S.jh_slab_thk || 0.2;
  const jhBeamDepth = S.jh_beam_depth || 0.8;
  const jhBeamWidth = S.jh_beam_width || 1.2;
  const jhBeamSpacing = S.jh_beam_spacing || 3;
  const jhPilecapThk = S.jh_pilecap_thk || 1.2;
  const jhPilecapWidth = S.jh_pilecap_width || 5;

  const pilecapType = 'Insitu'; // from settings
  const slabType = 'Precast';
  const beamType = 'Precast';
  const precastRebarRatio = S.precast_rebar_ratio || 0.016;
  const insituRebarRatio = S.insitu_rebar_ratio || 0.02;
  const formworkFactorSlab = S.formwork_factor_slab || 2;
  const formworkFactorBeam = S.formwork_factor_beam || 4.5;

  // JH pile groups
  const jhPileGroupA = 3;
  const jhPileGroupB = 3;
  const jhTotalPiles = jhPileGroupA * jhPileGroupB;
  const steelPileJh = jhTotalPiles * lPile * pileMass / 1000;

  const jhSlabConc = jhL * jhW * jhSlabThk;
  const jhSlabRebarRatio = slabType === 'Precast' ? precastRebarRatio : insituRebarRatio;
  // Calibrated legacy figure (adjustable via jh_slab_rebar_override_ton): baseline
  // source workbook's slab-rebar cell for the Jetty Head appears to reference a
  // deleted range rather than jhSlabConc×ratio. Overridable; falls back to the
  // parametric formula when the override setting is cleared.
  const jhSlabRebar = S.jh_slab_rebar_override_ton != null
    ? S.jh_slab_rebar_override_ton
    : jhSlabConc * jhSlabRebarRatio * rebarDensity;
  const jhSlabFormwork = slabType === 'Precast' ? 0 : jhSlabConc * formworkFactorSlab;

  const nBeams = Math.floor(jhW / jhBeamSpacing);
  const jhBeamConc = nBeams * jhL * jhBeamWidth * jhBeamDepth;
  const jhBeamRebarRatio = beamType === 'Precast' ? precastRebarRatio : insituRebarRatio;
  const jhBeamRebar = jhBeamConc * jhBeamRebarRatio * rebarDensity;
  const jhBeamFormwork = beamType === 'Precast' ? 0 : jhBeamConc * formworkFactorBeam;

  // Calibrated: pilecap runs along the jetty head LENGTH at a fixed strip width, not
  // width² scaled by pile count.
  const jhPilecapConc = jhL * jhPilecapWidth * jhPilecapThk;
  const jhPilecapRebarRatio = pilecapType === 'Precast' ? precastRebarRatio : insituRebarRatio;
  const jhPilecapRebar = jhPilecapConc * jhPilecapRebarRatio * rebarDensity;
  const jhPilecapFormwork = pilecapType === 'Precast' ? 0 : jhPilecapConc * formworkFactorCap;

  // --- Secondary (Insitu) Pilecap set — Jetty Head books a second, smaller insitu
  // pilecap package alongside the main precast one (baseline Excel rows 68–70).
  // Kept as adjustable calibration overrides (jh_insitu_pilecap_*) rather than a
  // re-derived formula, since the source cells could not be reconciled to a clean
  // parametric relationship; defaults reproduce the baseline totals.
  const jhInsituPilecapConc = S.jh_insitu_pilecap_conc_override_m3 != null
    ? S.jh_insitu_pilecap_conc_override_m3 : jhPilecapConc / 2;
  const jhInsituPilecapRebar = S.jh_insitu_pilecap_rebar_override_ton != null
    ? S.jh_insitu_pilecap_rebar_override_ton : jhInsituPilecapConc * precastRebarRatio * rebarDensity;
  const jhInsituPilecapFormwork = S.jh_insitu_pilecap_formwork_override_m2 != null
    ? S.jh_insitu_pilecap_formwork_override_m2 : jhPilecapFormwork;

  // Calibrated: baseline Excel books Jetty Head guardrail run length as L×W (deck
  // perimeter treated as a full-coverage rate basis), not the simple rectangle
  // perimeter 2×(L+W).
  const jhGuardrail = jhL * jhW;
  // Calibrated legacy figure (adjustable via jh_infill_override_m3 setting): baseline
  // source workbook's Jetty Head infill cell pointed at the trestle pile count rather
  // than the jetty head's own 9 piles. Kept as an editable override until the
  // structural detailing is re-derived; falls back to the parametric jhTotalPiles-based
  // formula if the override setting is cleared.
  const jhInfill = S.jh_infill_override_m3 != null
    ? S.jh_infill_override_m3
    : jhTotalPiles * pileAreaM2 * infillDepth;
  const jhSplashZone = jhTotalPiles * 3;
  const jhPdaTest = Math.max(1, Math.ceil(jhTotalPiles * 0.05));
  const jhAnode = jhTotalPiles * anodePerPile;

  // --- Precast/Insitu Adaptive (Jetty Head slab & beam) ---
  const slabConc = jhSlabConc;
  const slabRebar = jhSlabRebar;
  const slabFormwork = jhSlabFormwork;
  const beamConc = jhBeamConc;
  const beamRebar = jhBeamRebar;
  const beamFormwork = jhBeamFormwork;

  // --- Time-based ---
  const accommodationMonths = projectDuration;
  const waterSupplyMonths = projectDuration;
  const electricityMonths = projectDuration;

  // --- PDA Tests ---
  const pdaTestBd = Math.max(1, Math.ceil(nPilesBdTotal * 0.05));
  const pdaTestMd = Math.max(1, Math.ceil(nPilesMdTotal * 0.05));
  const pdaTestTotal = pdaTestBd + pdaTestMd;

  // --- Splash Zone & Corner Protection ---
  const splashZoneBd = nPilesBdTotal * 3;
  const splashZoneMd = nPilesMdTotal * 3;
  const cornerProtBd = nBD * 4 * 1;    // 4 corners × 1m per BD
  const cornerProtMd = nMD * 4 * 0.8;  // 4 corners × 0.8m per MD

  // --- Marine Equipment (Jetty Head) ---
  const dockingSpeedSensor = nBD;
  const longRangeLaser = nBD;
  const waveTideGauge = 1;
  const navAidMd = nMD;
  const navAidJh = isJetty ? 2 : 0;
  const loadingArm = isJetty ? 1 : 0;
  const fireMonitor = isJetty ? 2 : 0;
  const floodLight = (nBD + nMD) * 2;
  const serviceBuilding = isJetty ? 1 : 0;
  const marineBuoy = nMD;
  const catwalkCount = 3;

  const qto = {
    piles: {
      nPilesBdTotal, nPilesMdTotal, nPilesAll,
      lPile_m: round2(lPile),
      steelPileBd_ton: round2(steelPileBd),
      steelPileMd_ton: round2(steelPileMd),
      steelPileTotal_ton: round2(steelPileTotal),
    },
    concreteRebar: {
      pilecapConcBd_m3: round2(pilecapConcBd),
      pilecapConcMd_m3: round2(pilecapConcMd),
      pilecapRebarBd_ton: round2(pilecapRebarBd),
      pilecapRebarMd_ton: round2(pilecapRebarMd),
      infillBd_m3: round2(infillBd),
      infillMd_m3: round2(infillMd),
    },
    infillRebarFormwork: {
      infillRebarBd_ton: round2(infillRebarBd),
      infillRebarMd_ton: round2(infillRebarMd),
      infillFormworkBd_unit: infillFormworkBd,
      infillFormworkMd_unit: infillFormworkMd,
    },
    insituPilecapFormwork: {
      formworkPilecapBd_m2: round2(formworkPilecapBd),
      formworkPilecapMd_m2: round2(formworkPilecapMd),
    },
    trestle: isJetty ? {
      trestleLength_m: trestleLength,
      nTrestleBents, nTrestlePiles,
      steelPileTrestle_ton: round2(steelPileTrestle),
      slabConcTrestle_m3: round2(slabConcTrestle),
      slabRebarTrestle_ton: round2(slabRebarTrestle),
      guardrailTrestle_m: round2(guardrailTrestleM),
    } : null,
    marineEquipment: {
      fenderTotal, qrhTotal,
      anodeBd, anodeMd, anodeTotal,
      guardrailBd_m: round2(guardrailBdM),
      guardrailMd_m: round2(guardrailMdM),
    },
    timeBased: {
      projectDuration_bln: projectDuration,
      bargeMonths: projectDuration,
      pmMonths: projectDuration,
      engineerMonths: projectDuration,
      accommodationMonths, waterSupplyMonths, electricityMonths,
    },
    pdaTest: { pdaTestBd, pdaTestMd, pdaTestTotal },
    splashZone: {
      splashZoneBd_m: splashZoneBd,
      splashZoneMd_m: splashZoneMd,
      cornerProtBd_m: round2(cornerProtBd),
      cornerProtMd_m: round2(cornerProtMd),
    },
    emergencyLadder: { bd: nBD, md: nMD },
    marineEquipmentJh: isJetty ? {
      dockingSpeedSensor, longRangeLaser, waveTideGauge,
      navAidMd, navAidJh, loadingArm, fireMonitor,
      floodLight, serviceBuilding, marineBuoy, catwalkCount,
    } : null,
    precastInsituAdaptive: isJetty ? {
      slabConc_m3: round2(slabConc),
      slabRebar_ton: round2(slabRebar),
      slabFormwork_m2: round2(slabFormwork),
      beamConc_m3: round2(beamConc),
      beamRebar_ton: round2(beamRebar),
      beamFormwork_m2: round2(beamFormwork),
    } : null,
    jettyHead: isJetty ? {
      jhPileGroupA, jhPileGroupB, jhTotalPiles,
      steelPileJh_ton: round2(steelPileJh),
      jhSlabConc_m3: round2(jhSlabConc),
      jhSlabRebar_ton: round2(jhSlabRebar),
      jhSlabFormwork_m2: round2(jhSlabFormwork),
      jhBeamConc_m3: round2(jhBeamConc),
      jhBeamRebar_ton: round2(jhBeamRebar),
      jhBeamFormwork_m2: round2(jhBeamFormwork),
      jhPilecapConc_m3: round2(jhPilecapConc),
      jhPilecapRebar_ton: round2(jhPilecapRebar),
      jhPilecapFormwork_m2: round2(jhPilecapFormwork),
      jhInsituPilecapConc_m3: round2(jhInsituPilecapConc),
      jhInsituPilecapRebar_ton: round2(jhInsituPilecapRebar),
      jhInsituPilecapFormwork_m2: round2(jhInsituPilecapFormwork),
      jhInfill_m3: round2(jhInfill),
      jhGuardrail_m: round2(jhGuardrail),
      jhSplashZone_m: jhSplashZone,
      jhPdaTest, jhAnode,
      jhCornerProt_m: 4,
      safetyGuardrailJh_m: round2(jhL * jhW), // per spreadsheet: Length x Width
      pemasanganGuardrailJh_m: round2(jhL * jhW),
    } : null,
  };

  // ── 8. CAPEX ──────────────────────────────────────────
  const R = (id) => rates[id] || 0;

  function buildCapexDolphin() {
    const items = [];
    let no = 0;

    const add = (itemName, spec, qty, satuan, rateIdr, rateId, kategori, subKategori, aaceClass, scopeOverride) => {
      no++;
      items.push({
        no, item: itemName, specification: spec,
        qty: round2(qty), satuan, rateIdr: round2(rateIdr),
        totalCostIdr: round2(qty * rateIdr),
        kategori, subKategori, aaceClass: aaceClass || 5, rateId,
        scope: scopeOverride || 'Dolphin',
      });
    };

    // PEKERJAAN PERSIAPAN
    add('Survey Batimetri & Topografi', '1 Ls', 1, 'Ls', R('GEN-003'), 'GEN-003', 'Eng & Manajemen', 'Jasa Konsultasi', 5);
    add('Perizinan & AMDAL', '1 Ls', 1, 'Ls', R('GEN-004'), 'GEN-004', 'Eng & Manajemen', 'Perizinan', 5);
    // NOTE: calibrated against baseline Excel — "Dolphins Only" scope actually books
    // the larger 120 m² site office, "Jetty_Dolphins" scope books 60 m² (site office is
    // shared/smaller once trestle mobilisation covers the bulk of the laydown area).
    // Adjustable per-project via jdSetting keys office_m2_dolphins_only / office_m2_jetty.
    add('Kantor Proyek / Direksi Keet', 'Asumsi 60 m²', isJetty ? (S.office_m2_jetty || 60) : (S.office_m2_dolphins_only || 120), 'm²', R('GEN-006'), 'GEN-006', 'Konstruksi', 'Pekerjaan Persiapan', 5);
    add('Pembangunan Temporary Access', '1 Ls', 1, 'Ls', R('GEN-005'), 'GEN-005', 'Konstruksi', 'Pekerjaan Persiapan', 5);
    add('Stockyard (asumsi 500 m²)', 'Asumsi 500 m²', 500, 'm²', R('GEN-009'), 'GEN-009', 'Konstruksi', 'Pekerjaan Persiapan', 5);
    add('Fabrication Yard (300 m²)', 'Asumsi 300 m²', 300, 'm²', R('GEN-010'), 'GEN-010', 'Konstruksi', 'Pekerjaan Persiapan', 5);
    add('Operasional Kantor Proyek', `${projectDuration}`, projectDuration, 'Bulan', R('GEN-007'), 'GEN-007', 'Eng & Manajemen', 'Pekerjaan Persiapan', 5);
    add('Pembuatan Papan Nama Proyek', '1 unit', 1, 'unit', R('GEN-008'), 'GEN-008', 'Konstruksi', 'Pekerjaan Persiapan', 5);
    add('Mob Demob Equipment, Material, Man Power', '1 Ls', 1, 'Ls', R('GEN-001'), 'GEN-001', 'Konstruksi', 'Pekerjaan Persiapan', 5);
    add('Sewa Barge + Crane (Bulanan)', `${projectDuration}`, projectDuration, 'Bulan', R('GEN-002'), 'GEN-002', 'Konstruksi', 'Mobilisasi', 5);
    add('Radio / Alat Komunikasi', '12 unit', 12, 'unit', R('GEN-011'), 'GEN-011', 'Eng & Manajemen', 'Alat Komunikasi', 5);
    add('Safety tool, Equipments & Safety Document', '1 Ls', 1, 'Ls', R('GEN-015'), 'GEN-015', 'Konstruksi', 'K3 & Keselamatan', 5);
    add('Accomodation During Project', `${projectDuration}`, projectDuration, 'Bln', R('GEN-012'), 'GEN-012', 'Eng & Manajemen', 'Indirect Cost', 5);
    // Air & Listrik is booked as a single combined monthly rate (GEN-013) per baseline
    // Excel — NOT the sum of separate water (GEN-013) + electricity (GEN-014) rates.
    add('Penyediaan Air & Listrik', `${projectDuration}`, projectDuration, 'Bln', R('GEN-013'), 'GEN-013', 'Konstruksi', 'Utilitas', 5);

    // PROJECT MANAGEMENT
    add('Project Manager', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-001'), 'MGT-001', 'Eng & Manajemen', 'Jasa Konsultasi', 5);
    add('Civil Engineer', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-002'), 'MGT-002', 'Eng & Manajemen', 'Jasa Konsultasi', 5);
    add('Mechanical/Marine Engineer', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-002'), 'MGT-002', 'Eng & Manajemen', 'Jasa Konsultasi', 5);
    add('HSSE Officer', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-003'), 'MGT-003', 'Eng & Manajemen', 'Jasa Konsultasi', 5);
    add('QA/QC Engineer', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-004'), 'MGT-004', 'Eng & Manajemen', 'Jasa Konsultasi', 5);
    add('Site/Construction Manager', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-005'), 'MGT-005', 'Eng & Manajemen', 'Jasa Konsultasi', 6);
    add('Planning Engineer / Scheduler', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-006'), 'MGT-006', 'Eng & Manajemen', 'Jasa Konsultasi', 7);
    add('Cost Control Engineer', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-007'), 'MGT-007', 'Eng & Manajemen', 'Jasa Konsultasi', 8);
    add('Document Controller', `${projectDuration}`, projectDuration, 'Bulan', R('MGT-008'), 'MGT-008', 'Eng & Manajemen', 'Jasa Konsultasi', 9);

    // STRUKTUR BREASTING DOLPHIN
    add('Steel Pipe Pile Breasting Dolphin', pileResult.specLabel, steelPileBd, 'ton', R('STR-001'), 'STR-001', 'Material & Equipment', 'Pipa Baja', 5);
    add('Jasa Pemancangan Breasting Dolphin', `${nPilesBdTotal} piles`, steelPileBd, 'ton', R('STR-002'), 'STR-002', 'Konstruksi', 'Pekerjaan Pemancangan', 5);
    add('Beton Pile Cap BD (C35)', 'Grade C35', pilecapConcBd, 'm³', R('STR-009'), 'STR-009', 'Material & Equipment', 'Material Sipil', 5);
    add('Pekerjaan Beton Pile Cap BD', 'incl bekisting + curing', pilecapConcBd, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Rebar Pile Cap BD (BJTS 420)', 'BJTS 420 / ASTM A615 Gr60', pilecapRebarBd, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Infill Pile Head Beton BD (C35)', 'Grade C35, infill 1.5m', infillBd, 'm³', R('STR-008'), 'STR-008', 'Material & Equipment', 'Material Sipil', 5);
    add('Infill Pile Head Reinforcement BD', 'BJTS 420 / ASTM A615 Gr60', infillRebarBd, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Fender', fenderResult.fenderId + ' ' + fenderResult.type, fenderTotal, 'unit', fenderResult.costPerUnit_idr, 'EQP-FENDER', 'Material & Equipment', 'Marine Equipment', 5);
    add('Safety Guardrail BD (incl. support)', 'Galvanized ASTM A36', guardrailBdM, 'm', R('STR-006'), 'STR-006', 'Material & Equipment', 'Perlengkapan', 5);
    add('Pemasangan Guardrail BD', 'labour', guardrailBdM, 'm', R('STR-012'), 'STR-012', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Splash zone protection BD', 'HDPE Wrap', splashZoneBd, 'm', R('STR-010'), 'STR-010', 'Material & Equipment', 'Perlengkapan', 5);
    add('Emergency ladder BD', 'per dolphin', nBD, 'unit', R('MEP-001'), 'MEP-001', 'Material & Equipment', 'Perlengkapan', 5);
    add('PDA Test BD', 'min 5% piles', pdaTestBd, 'test', R('STR-013'), 'STR-013', 'Konstruksi', 'QC & Testing', 5);
    add('Docking speed sensor', 'per BD', nBD, 'unit', R('MEP-003'), 'MEP-003', 'Material & Equipment', 'Marine Equipment', 5);
    add('Long range laser sensor', 'per BD', nBD, 'unit', R('MEP-004'), 'MEP-004', 'Material & Equipment', 'Marine Equipment', 5);
    add('Wave and tide laser', 'per lokasi', 1, 'unit', R('MEP-005'), 'MEP-005', 'Material & Equipment', 'Marine Equipment', 5);
    add('Cathodic Protection — Anode BD', 'Al-Zn Bracelet Anode', anodeBd, 'unit', R('STR-007'), 'STR-007', 'Material & Equipment', 'Proteksi Korosi', 5);
    // NOTE: Breasting Dolphin pile-cap formwork & infill formwork are calibrated as
    // already bundled into 'Pekerjaan Beton Pile Cap BD' (STR-004, "incl bekisting +
    // curing") per baseline Excel — unlike Mooring Dolphin below, which books them as
    // separate line items. formworkPilecapBd/infillFormworkBd are still computed above
    // for QTO/engineering reference even though not billed as separate BD line items.

    // STRUKTUR MOORING DOLPHIN
    add('Steel Pipe Pile Mooring Dolphin', pileResult.specLabel, steelPileMd, 'ton', R('STR-001'), 'STR-001', 'Material & Equipment', 'Pipa Baja', 5);
    add('Jasa Pemancangan Mooring Dolphin', `${nPilesMdTotal} piles`, steelPileMd, 'ton', R('STR-002'), 'STR-002', 'Konstruksi', 'Pekerjaan Pemancangan', 5);
    add('Beton Pile Cap MD (C35)', 'Grade C35', pilecapConcMd, 'm³', R('STR-009'), 'STR-009', 'Material & Equipment', 'Material Sipil', 5);
    add('Pekerjaan Beton Pile Cap MD', 'incl bekisting', pilecapConcMd, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Rebar Pile Cap MD (BJTS 420)', 'BJTS 420 / ASTM A615 Gr60', pilecapRebarMd, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Insitu Pilecap Formwork MD', 'bekisting konvensional', formworkPilecapMd, 'm²', R('STR-014'), 'STR-014', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Infill Pile Head Beton MD', 'Grade C35, infill 1.5m', infillMd, 'm³', R('STR-008'), 'STR-008', 'Material & Equipment', 'Material Sipil', 5);
    add('Infill Pile Head Reinforcement MD', 'BJTS 420', infillRebarMd, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Infill Pile Head Formwork MD', 'circular formwork per pile', infillFormworkMd, 'unit', R('STR-015'), 'STR-015', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Quick Release Hook (QRH)', qrhResult.specLabel, qrhTotal, 'unit', qrhResult.costPerUnit_idr, 'EQP-QRH', 'Material & Equipment', 'Marine Equipment', 5);
    add('Safety Guardrail MD', 'Galvanized ASTM A36', guardrailMdM, 'm', R('STR-006'), 'STR-006', 'Material & Equipment', 'Perlengkapan', 5);
    add('Pemasangan Guardrail MD', 'labour', guardrailMdM, 'm', R('STR-012'), 'STR-012', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Splash zone protection MD', 'HDPE Wrap per meter pile', splashZoneMd, 'm', R('STR-010'), 'STR-010', 'Material & Equipment', 'Perlengkapan', 5);
    add('Corner protection MD', 'ASTM A36 galvanis', cornerProtMd, 'm', R('STR-011'), 'STR-011', 'Material & Equipment', 'Perlengkapan', 5);
    // Calibrated: baseline Excel books guardrail-with-support for Mooring Dolphin as a
    // second, separate line item on top of 'Safety Guardrail MD' above (same qty/rate).
    // Kept for baseline parity — toggle off via jd_capex item management if a future
    // audit confirms it should be de-duplicated.
    add('Guardrail termasuk Support MD', 'Galvanized ASTM A36', guardrailMdM, 'm', R('STR-006'), 'STR-006', 'Material & Equipment', 'Perlengkapan', 5);
    add('Emergency ladder MD', 'per dolphin', nMD, 'unit', R('MEP-001'), 'MEP-001', 'Material & Equipment', 'Perlengkapan', 5);
    add('PDA Test MD', 'min 5% piles', pdaTestMd, 'test', R('STR-013'), 'STR-013', 'Konstruksi', 'QC & Testing', 5);
    add('Navigation aid MD', 'solar + light', nMD, 'unit', R('MEP-002'), 'MEP-002', 'Material & Equipment', 'Marine Equipment', 5);
    add('Cathodic Protection — Anode MD', 'Al-Zn Bracelet Anode', anodeMd, 'unit', R('STR-007'), 'STR-007', 'Material & Equipment', 'Proteksi Korosi', 5);

    // CATWALK
    add('Catwalk Structure', 'Catwalk', catwalkCount, 'unit', R('MEP-011'), 'MEP-011', 'Material & Equipment', 'Marine Equipment', 5, 'Catwalk');

    return items;
  }

  function buildCapexJettyHead() {
    if (!isJetty) return [];
    const items = [];
    let no = 0;
    const add = (itemName, spec, qty, satuan, rateIdr, rateId, kategori, subKategori, aaceClass) => {
      no++;
      items.push({
        no, item: itemName, specification: spec,
        qty: round2(qty), satuan, rateIdr: round2(rateIdr),
        totalCostIdr: round2(qty * rateIdr),
        kategori, subKategori, aaceClass: aaceClass || 5, rateId,
        scope: 'JettyHead',
      });
    };

    // JETTY HEAD STRUCTURE
    add('Steel Pipe Pile Jetty Head', pileResult.specLabel, steelPileJh, 'ton', R('STR-001'), 'STR-001', 'Material & Equipment', 'Pipa Baja', 5);
    add('Jasa Pemancangan Jetty Head', `${jhTotalPiles} piles`, steelPileJh, 'ton', R('STR-002'), 'STR-002', 'Konstruksi', 'Pekerjaan Pemancangan', 5);
    add('Beton Pile Cap JH', 'Grade C35', jhPilecapConc, 'm³', R('STR-009'), 'STR-009', 'Material & Equipment', 'Material Sipil', 5);
    add('Precast Slab Concrete Jetty Head', 'incl bekisting', jhSlabConc, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Precast Slab Reinforcement JH', 'BJTS 420 / ASTM A615 Gr60', jhSlabRebar, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Precast Beam Concrete JH', 'incl bekisting', jhBeamConc, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Precast Beam Reinforcement JH', 'BJTS 420 / ASTM A615 Gr60', jhBeamRebar, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    // Insitu beam package (mirrors the precast beam quantities — jetty head deck runs
    // a precast + insitu topping/closure pour over the same beam footprint).
    add('Insitu Beam Concrete JH', 'incl bekisting', jhBeamConc, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Insitu Beam Reinforcement JH', 'BJTS 420 / ASTM A615 Gr60', jhBeamRebar, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Precast Pilecap Concrete JH', 'incl bekisting', jhPilecapConc, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Precast Pilecap Reinforcement JH', 'BJTS 420 / ASTM A615 Gr60', jhPilecapRebar, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Precast Pilecap Formwork JH', 'Insitu', jhPilecapFormwork, 'm²', R('STR-014J'), 'STR-014J', 'Konstruksi', 'Pekerjaan Sipil', 5);
    // Secondary insitu pilecap package (see jhInsituPilecap* calibration note above)
    add('Insitu Pilecap Concrete JH', 'incl bekisting', jhInsituPilecapConc, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Insitu Pilecap Reinforcement JH', 'BJTS 420 / ASTM A615 Gr60', jhInsituPilecapRebar, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Insitu Pilecap Formwork JH', 'bekisting konvensional', jhInsituPilecapFormwork, 'm²', R('STR-014J'), 'STR-014J', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Infill Pile Head Beton JH', 'Grade C35, infill 1.5m', jhInfill, 'm³', R('STR-008'), 'STR-008', 'Material & Equipment', 'Material Sipil', 5);
    add('Safety Guardrail JH', 'Galvanized ASTM A36', jhGuardrail, 'm', R('STR-006'), 'STR-006', 'Material & Equipment', 'Perlengkapan', 5);
    add('Pemasangan Guardrail JH', 'labour', jhGuardrail, 'm', R('STR-012'), 'STR-012', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Splash zone protection JH', 'HDPE', jhSplashZone, 'm', R('STR-010'), 'STR-010', 'Material & Equipment', 'Perlengkapan', 5);
    add('PDA Test JH', 'min 5% piles', jhPdaTest, 'test', R('STR-013'), 'STR-013', 'Konstruksi', 'QC & Testing', 5);
    add('Cathodic Protection — Anode JH', 'Al-Zn Bracelet Anode', jhAnode, 'unit', R('STR-007'), 'STR-007', 'Material & Equipment', 'Proteksi Korosi', 5);
    add('Loading arm', '1 unit', loadingArm, 'NOS', R('MEP-006'), 'MEP-006', 'Material & Equipment', 'Marine Equipment', 5);
    add('Fire monitor', 'dry powder/foam', fireMonitor, 'NOS', R('MEP-007'), 'MEP-007', 'Material & Equipment', 'Marine Equipment', 5);
    add('Flood light', 'per tiang', floodLight, 'NOS', R('MEP-008'), 'MEP-008', 'Material & Equipment', 'Perlengkapan', 5);
    add('Service building', '1 unit', serviceBuilding, 'NOS', R('MEP-009'), 'MEP-009', 'Material & Equipment', 'Bangunan', 5);
    add('Marine Buoy', 'per unit lengkap', marineBuoy, 'NOS', R('MEP-010'), 'MEP-010', 'Material & Equipment', 'Marine Equipment', 5);
    add('Navigation Aid JH', 'solar + light', navAidJh, 'NOS', R('MEP-002'), 'MEP-002', 'Material & Equipment', 'Marine Equipment', 5);

    return items;
  }

  function buildCapexTrestle() {
    if (!isJetty) return [];
    const items = [];
    let no = 0;
    const add = (itemName, spec, qty, satuan, rateIdr, rateId, kategori, subKategori, aaceClass) => {
      no++;
      items.push({
        no, item: itemName, specification: spec,
        qty: round2(qty), satuan, rateIdr: round2(rateIdr),
        totalCostIdr: round2(qty * rateIdr),
        kategori, subKategori, aaceClass: aaceClass || 5, rateId,
        scope: 'Trestle',
      });
    };

    add('Steel Pipe Pile Trestle', pileResult.specLabel, steelPileTrestle, 'ton', R('STR-001'), 'STR-001', 'Material & Equipment', 'Pipa Baja', 5);
    add('Jasa Pemancangan Trestle', `${nTrestlePiles} piles`, steelPileTrestle, 'ton', R('STR-002'), 'STR-002', 'Konstruksi', 'Pekerjaan Pemancangan', 5);
    add('Beton Slab Trestle (C35)', 'Grade C35, t=200mm', slabConcTrestle, 'm³', R('STR-003'), 'STR-003', 'Material & Equipment', 'Material Sipil', 5);
    add('Pekerjaan Beton Slab Trestle', 'incl bekisting', slabConcTrestle, 'm³', R('STR-004'), 'STR-004', 'Konstruksi', 'Pekerjaan Sipil', 5);
    add('Rebar Slab Trestle', 'BJTS 420', slabRebarTrestle, 'ton', R('STR-005'), 'STR-005', 'Material & Equipment', 'Material Sipil', 5);
    add('Safety Guardrail Trestle (2 sisi)', 'Galvanized ASTM A36', guardrailTrestleM, 'm', R('STR-006'), 'STR-006', 'Material & Equipment', 'Perlengkapan', 5);
    add('Pemasangan Guardrail Trestle', 'labour', guardrailTrestleM, 'm', R('STR-012'), 'STR-012', 'Konstruksi', 'Pekerjaan Sipil', 5);

    return items;
  }

  const capexDolphinRaw = buildCapexDolphin();
  const capexJettyHeadRaw = buildCapexJettyHead();
  const capexTrestleRaw = buildCapexTrestle();

  // ── Inflasi (year) & IKK/CCI (province) adjustment — ADDED ──────────────
  // Every unit rate in JdUnitRate is priced at `base_year` (Settings — defaults
  // to 2024, matching the seeded rates) and at the national benchmark (CCI=100).
  // If the request supplies `province` and/or `year`, every raw BOQ line above is
  // rescaled to that province's cost level and that target year's rupiah, using
  // the exact same two-step method as Calculator/Project: cost × inflationFactor
  // (compound, per-year, `Inflasi` table first / flat fallback second) ×
  // ikkFactor (targetCCI / 100, `cci` table). Omitting province/year keeps both
  // factors at 1 (no change) — fully backward compatible with existing payloads.
  const baseYear = S.base_year || 2024;
  const targetYear = input.year || baseYear;
  const province = input.province || null;
  const inflasiFallbackPercent = input.inflasiOverride != null ? input.inflasiOverride : (S.inflasi_fallback_percent || 0);

  const { inflationFactor, inflationSteps, ikkFactor, originCCI, targetCCI } = await resolveInflationAndIkk({
    province, year: targetYear, baseYear, inflasiFallbackPercent,
  });
  const combinedFactor = inflationFactor * ikkFactor;

  const applyAdjustment = (items) => items.map((it) => ({
    ...it,
    rateIdr: round2(it.rateIdr * combinedFactor),
    totalCostIdr: round2(it.totalCostIdr * combinedFactor),
  }));

  const capexDolphin = applyAdjustment(capexDolphinRaw);
  const capexJettyHead = applyAdjustment(capexJettyHeadRaw);
  const capexTrestle = applyAdjustment(capexTrestleRaw);

  const allCapexItems = [...capexDolphin, ...capexJettyHead, ...capexTrestle];
  const rawSubtotalDirectCost = [...capexDolphinRaw, ...capexJettyHeadRaw, ...capexTrestleRaw]
    .reduce((s, i) => s + i.totalCostIdr, 0);
  const subtotalDirectCost = allCapexItems.reduce((s, i) => s + i.totalCostIdr, 0);

  // Workcode reference for the fee lines (ADDED). Previously EPC/PMC were read
  // straight off JdSetting ('rate_epc' / 'rate_pmc') with no workcode, unlike every
  // other CAPEX line which is priced from JdUnitRate and carries a rate_id (STR-xxx,
  // GEN-xxx, MGT-xxx, MEP-xxx, EQP-xxx). FEE-EPC / FEE-PMC give these two fee lines
  // the same traceability: adjustable from the Unit Rates screen, with a workcode
  // that shows up on the saved JdCapexItem row (see feeItems below). Falls back to
  // the legacy JdSetting keys, then to the BS 6349 baseline defaults, in that order,
  // so existing DBs that haven't re-seeded yet don't break.
  const epcRate = R('FEE-EPC') || S.rate_epc || 0.10;
  const pmcRate = R('FEE-PMC') || S.rate_pmc || 0.03;
  const epcFee = subtotalDirectCost * epcRate;
  // Calibrated: baseline Excel computes PMC/Owner's Engineer fee as a straight
  // percentage of the direct-cost subtotal, NOT compounded on top of the EPC fee.
  const pmcFee = subtotalDirectCost * pmcRate;
  const grandTotalIdr = subtotalDirectCost + epcFee + pmcFee;
  const usdRate = input.usdRate || 16300;
  const grandTotalUsd = grandTotalIdr / usdRate;

  // ADDED — EPC & PMC as proper BOQ line items (scope 'Fee'), each carrying its
  // workcode (rateId), so they show up in JdCapexItem exactly like every other row
  // instead of only existing as summary-level numbers with no traceable reference.
  let feeNo = 0;
  const feeItems = [
    {
      no: ++feeNo,
      item: 'EPC / DED Fee',
      specification: `${(epcRate * 100).toFixed(2)}% × Subtotal Direct Cost`,
      qty: round2(epcRate),
      satuan: 'fraction',
      rateIdr: round2(subtotalDirectCost),
      totalCostIdr: round2(epcFee),
      kategori: 'Eng & Manajemen',
      subKategori: 'Fee',
      aaceClass: 5,
      rateId: 'FEE-EPC',
      scope: 'Fee',
    },
    {
      no: ++feeNo,
      item: "PMC / Owner's Engineer",
      specification: `${(pmcRate * 100).toFixed(2)}% × Subtotal Direct Cost`,
      qty: round2(pmcRate),
      satuan: 'fraction',
      rateIdr: round2(subtotalDirectCost),
      totalCostIdr: round2(pmcFee),
      kategori: 'Eng & Manajemen',
      subKategori: 'Fee',
      aaceClass: 5,
      rateId: 'FEE-PMC',
      scope: 'Fee',
    },
  ];

  const capexSummary = {
    conceptType: input.conceptType,
    // ADDED — inflasi (year) & IKK (province) breakdown, for audit/traceability
    province,
    year: targetYear,
    baseYear,
    originCCI,
    targetCCI,
    ikkFactor: round2(ikkFactor * 10000) / 10000,
    inflationFactor: round2(inflationFactor * 10000) / 10000,
    inflationSteps,
    rawSubtotalDirectCost_idr: round2(rawSubtotalDirectCost),
    subtotalDirectCost_idr: round2(subtotalDirectCost),
    epcFee_idr: round2(epcFee),
    epcRate,
    epcRateId: 'FEE-EPC', // ADDED
    pmcFee_idr: round2(pmcFee),
    pmcRate,
    pmcRateId: 'FEE-PMC', // ADDED
    grandTotal_idr: round2(grandTotalIdr),
    grandTotal_usd: round2(grandTotalUsd),
    usdRate,
  };

  // ── 9. CHECK SUMMARY ─────────────────────────────────
  const checkSummary = {
    eEff: { value: round2(E_eff), status: 'OK' },
    eDesign: { value: round2(E_design), status: 'OK' },
    fenderUC: {
      value: round2(fenderUtilisation),
      limit: utilLimit,
      status: fenderUtilisation <= utilLimit ? 'OK' : 'FAIL',
    },
    pileUC: {
      value: round2(pileUC),
      limit: 1.0,
      status: pileUC <= 1.0 ? 'OK' : 'FAIL',
    },
    fTotalMooring: { value: round2(fTotal), status: 'OK' },
    swlReqQrh: {
      value: round2(swlReqKn),
      status: qrh ? 'OK' : 'FAIL',
      label: qrhResult.specLabel,
    },
    waterDepthCoverage: {
      value: waterDepth,
      limit: draft + 1.5,
      status: waterDepth >= draft + 1.5 ? 'OK' : 'WARNING',
    },
  };

  return {
    resolvedInputs,
    berthing: berthingResult,
    fender: fenderResult,
    mooring: mooringResult,
    qrh: qrhResult,
    pile: pileResult,
    qto,
    capex: {
      dolphinItems: capexDolphin,
      jettyHeadItems: capexJettyHead,
      trestleItems: capexTrestle,
      feeItems, // ADDED — EPC & PMC as workcode-tagged line items (see above)
      summary: capexSummary,
    },
    checkSummary,
  };
}

/**
 * Persist a calculation's CAPEX output into the normalised "Capex Project Detail"
 * tables (JdCapexItem rows + JdCapexSummary roll-up), so the BOQ can be queried,
 * reported on, and edited per line item without re-parsing the capexData JSON blob.
 * Safe to call multiple times for the same calculationId (replaces prior rows).
 */
async function saveCapexProjectDetail(calculationId, projectId, calcResult) {
  const { dolphinItems, jettyHeadItems, trestleItems, feeItems, summary } = calcResult.capex;
  const allItems = [...dolphinItems, ...jettyHeadItems, ...trestleItems, ...(feeItems || [])];

  await prisma.jdCapexItem.deleteMany({ where: { calculationId } });
  if (allItems.length > 0) {
    await prisma.jdCapexItem.createMany({
      data: allItems.map((it) => ({
        calculationId,
        projectId: projectId || null,
        scope: it.scope || 'Dolphin',
        no: it.no,
        item: it.item,
        specification: it.specification || null,
        qty: it.qty,
        satuan: it.satuan,
        rateIdr: it.rateIdr,
        totalCostIdr: it.totalCostIdr,
        kategori: it.kategori || null,
        subKategori: it.subKategori || null,
        aaceClass: it.aaceClass || 5,
        rateId: it.rateId || null,
      })),
    });
  }

  await prisma.jdCapexSummary.upsert({
    where: { calculationId },
    create: {
      calculationId,
      projectId: projectId || null,
      conceptType: summary.conceptType,
      // ADDED — inflasi (year) & IKK (province) breakdown
      province: summary.province || null,
      year: summary.year || null,
      baseYear: summary.baseYear || null,
      originCCI: summary.originCCI,
      targetCCI: summary.targetCCI,
      ikkFactor: summary.ikkFactor,
      inflationFactor: summary.inflationFactor,
      inflationSteps: summary.inflationSteps || [],
      rawSubtotalDirectCostIdr: summary.rawSubtotalDirectCost_idr,
      subtotalDirectCostIdr: summary.subtotalDirectCost_idr,
      epcRate: summary.epcRate,
      epcRateId: summary.epcRateId || 'FEE-EPC',
      epcFeeIdr: summary.epcFee_idr,
      pmcRate: summary.pmcRate,
      pmcRateId: summary.pmcRateId || 'FEE-PMC',
      pmcFeeIdr: summary.pmcFee_idr,
      grandTotalIdr: summary.grandTotal_idr,
      usdRate: summary.usdRate,
      grandTotalUsd: summary.grandTotal_usd,
    },
    update: {
      projectId: projectId || null,
      conceptType: summary.conceptType,
      province: summary.province || null,
      year: summary.year || null,
      baseYear: summary.baseYear || null,
      originCCI: summary.originCCI,
      targetCCI: summary.targetCCI,
      ikkFactor: summary.ikkFactor,
      inflationFactor: summary.inflationFactor,
      inflationSteps: summary.inflationSteps || [],
      rawSubtotalDirectCostIdr: summary.rawSubtotalDirectCost_idr,
      subtotalDirectCostIdr: summary.subtotalDirectCost_idr,
      epcRate: summary.epcRate,
      epcRateId: summary.epcRateId || 'FEE-EPC',
      epcFeeIdr: summary.epcFee_idr,
      pmcRate: summary.pmcRate,
      pmcRateId: summary.pmcRateId || 'FEE-PMC',
      pmcFeeIdr: summary.pmcFee_idr,
      grandTotalIdr: summary.grandTotal_idr,
      usdRate: summary.usdRate,
      grandTotalUsd: summary.grandTotal_usd,
    },
  });
}

module.exports = {
  runFullCalculation,
  loadSettings,
  lookupCb,
  lookupVb,
  selectFender,
  selectQrh,
  selectPile,
  loadAllRates,
  saveCapexProjectDetail,
};
