const {
  BASIS, COMPONENTS, COMPOSITION_PRESETS, DEFAULT_COMPOSITION,
  DEFAULT_TEMPERATURE_C,
} = require("../utils/constantsGasCompositionLng");

const round = (v, d = 6) => Number(Number(v).toFixed(d));

function normalizeComposition(input = {}) {
  const out = {};
  for (const key of Object.keys(COMPONENTS)) {
    const v = Number(input[key] ?? 0);
    if (!Number.isFinite(v) || v < 0) throw new Error(`Invalid composition value: ${key}`);
    out[key] = v;
  }
  return out;
}

function bracket(xs, x) {
  if (x <= xs[0]) return [0, 0, 0];
  if (x >= xs[xs.length - 1]) {
    const i = xs.length - 1;
    return [i, i, 0];
  }
  for (let i = 0; i < xs.length - 1; i++) {
    if (x >= xs[i] && x <= xs[i + 1]) {
      return [i, i + 1, (x - xs[i]) / (xs[i + 1] - xs[i])];
    }
  }
  return [0, 0, 0];
}

// Bilinear interpolation is used here for a transparent JS implementation.
// The published NeqSim implementation uses bicubic interpolation on the
// same ISO 6578 tables. The underlying tabulated values are preserved.
function bilinear(xs, ys, matrix, x, y) {
  const [ix0, ix1, tx] = bracket(xs, x);
  const [iy0, iy1, ty] = bracket(ys, y);
  const a = matrix[ix0][iy0] * (1 - tx) + matrix[ix1][iy0] * tx;
  const b = matrix[ix0][iy1] * (1 - tx) + matrix[ix1][iy1] * tx;
  return a * (1 - ty) + b * ty;
}

function linear(xs, ys, x) {
  const [i0, i1, t] = bracket(xs, x);
  return ys[i0] * (1 - t) + ys[i1] * t;
}

function validateDensityInput(payload) {
  const temperatureC = Number(payload.temperatureC ?? DEFAULT_TEMPERATURE_C);
  const composition = normalizeComposition(payload.composition ?? DEFAULT_COMPOSITION);

  if (!Number.isFinite(temperatureC)) throw new Error("Temperature must be numeric.");
  if (temperatureC < -170 || temperatureC > -150) {
    throw new Error("Temperature must be between -170°C and -150°C.");
  }

  const total = Object.values(composition).reduce((a,b) => a+b, 0);
  if (Math.abs(total - 100) > 0.001) {
    throw new Error(`Composition total must equal 100%. Current total: ${total.toFixed(4)}%.`);
  }

  const molecularWeight = Object.entries(composition)
    .reduce((s, [k,p]) => s + p/100 * COMPONENTS[k].mw, 0);

  if (molecularWeight > 20) throw new Error(
    `Average molecular weight must not exceed 20.0 kg/kmol. Current: ${molecularWeight.toFixed(4)}.`
  );
  if (composition.nitrogen > 5) throw new Error("Nitrogen must not exceed 5 mol%.");
  if (composition.ibutane + composition.nbutane > 5) {
    throw new Error("Combined i-Butane and n-Butane must not exceed 5 mol%.");
  }
  if (composition.ipentane + composition.npentane + composition.nhexane + composition.oxygen > 1) {
    throw new Error("Pentanes, heavier hydrocarbons and oxygen must not exceed 1 mol% combined.");
  }

  return { temperatureC, temperatureK: temperatureC + 273.15, composition, total, molecularWeight };
}

function iso6578Density({ temperatureK, composition, molecularWeight }) {
  const data = BASIS.ISO6578;
  const T = data.temperatureK;
  const MM = data.molarMass;

  // NeqSim ISO 6578 uses component molar volumes from the same tables.
  let vMix = 0;
  const componentVolumes = {};
  for (const key of [
    "methane","ethane","propane","ibutane","nbutane",
    "ipentane","npentane","nhexane","nitrogen"
  ]) {
    const volume = linear(T, data.componentMolarVolumes[key], temperatureK);
    componentVolumes[key] = volume;
    vMix += (composition[key] / 100) * volume;
  }

  // O2 and CO2 are not part of the ISO 6578 LNG component volume table.
  // For a strict ISO calculation, non-zero amounts are therefore rejected.
  if (composition.oxygen > 1e-12 || composition.co2 > 1e-12) {
    throw new Error(
      "ISO 6578 density mode requires O2 and CO2 to be zero/trace because they are not included in the LNG component table used by this implementation."
    );
  }

  const xN2 = composition.nitrogen / 100;
  const xCH4 = composition.methane / 100;

  const f1 = bilinear(MM, T, data.correctionFactor1, molecularWeight, temperatureK);
  const f2 = bilinear(MM, T, data.correctionFactor2, molecularWeight, temperatureK);

  // NeqSim source:
  // Vmix -= (k1 + (k2-k1)*(xN2/0.0425))*xCH4 / 1000
  const correction = (f1 + (f2 - f1) * (xN2 / 0.0425)) * xCH4 / 1000;
  vMix -= correction;

  const density = molecularWeight / vMix;

  return {
    method: "ISO 6578 Revised Klosek-McKinley",
    molecularWeightGmol: molecularWeight,
    molarVolumeM3PerKmol: vMix,
    densityKgM3: density,
    k1: f1,
    k2: f2,
    correctionM3PerKmol: correction,
    componentVolumes
  };
}

function calculateHeatingValues(composition) {
  // Screening/quick-conversion HHV basis. For custody-transfer gas quality,
  // use the contractual ISO 6976 reference conditions and certified composition.
  const molarHHV_kJ_per_mol = {
    methane: 890.63,
    ethane: 1560.69,
    propane: 2220.01,
    ibutane: 2877.00,
    nbutane: 2877.00,
    ipentane: 3536.00,
    npentane: 3536.00,
    nhexane: 4190.00,
    nitrogen: 0,
    oxygen: 0,
    co2: 0
  };

  const hhvKJmol = Object.entries(composition)
    .reduce((s,[k,p]) => s + p/100 * molarHHV_kJ_per_mol[k], 0);

  const mw = Object.entries(composition)
    .reduce((s,[k,p]) => s + p/100 * COMPONENTS[k].mw, 0);

  const hhvMJkg = hhvKJmol / mw;
  const standardMolarVolumeM3PerKmol = 22.414;
  const hhvMJm3 = hhvKJmol / standardMolarVolumeM3PerKmol;
  const hhvBtuScf = hhvMJm3 * BASIS.btuPerMJ / BASIS.scfPerM3;

  return {
    hhvKJmol,
    hhvMJkg,
    hhvMJm3,
    hhvBtuScf
  };
}

function calculateDensity(payload) {
  const validated = validateDensityInput(payload);
  const { temperatureC, temperatureK, composition, total, molecularWeight } = validated;

  const density = iso6578Density(validated);
  const hv = calculateHeatingValues(composition);

  return {
    temperatureC: round(temperatureC, 4),
    totalPct: round(total, 4),
    molecularWeightGmol: round(molecularWeight, 4),
    molarVolumeM3PerKmol: round(density.molarVolumeM3PerKmol, 8),
    densityKgM3: round(density.densityKgM3, 3),
    heatingValueMJkg: round(hv.hhvMJkg, 4),
    heatingValueBtuScf: round(hv.hhvBtuScf, 2),
    energyPerLiquidVolumeMJm3: round(hv.hhvMJkg * density.densityKgM3, 2),
    methodology: {
      density: density.method,
      gasHeatingValue: "Component HHV quick-conversion basis; contractual ISO 6976 should be used for custody transfer.",
      temperatureK
    },
    diagnostics: {
      k1: round(density.k1, 6),
      k2: round(density.k2, 6),
      volumeCorrectionM3PerKmol: round(density.correctionM3PerKmol, 8)
    }
  };
}

function compositionForType(type) {
  return COMPOSITION_PRESETS[String(type || "lean").toLowerCase()] || COMPOSITION_PRESETS.lean;
}

function calculateConverter({ compositionType="lean", efficiencyPercent=35, quantity, unit }) {
  const q = Number(quantity);
  const efficiency = Number(efficiencyPercent);
  if (!Number.isFinite(q) || q < 0) throw new Error("Quantity must be a non-negative number.");
  if (!Number.isFinite(efficiency) || efficiency < 0 || efficiency > 100) {
    throw new Error("Efficiency must be between 0 and 100%.");
  }

  const composition = compositionForType(compositionType);
  const density = calculateDensity({
    temperatureC: DEFAULT_TEMPERATURE_C,
    composition
  });

  const rho = density.densityKgM3;
  const mmbtuPerM3Gas =
    density.heatingValueBtuScf * BASIS.scfPerM3 / 1_000_000;

  let gasM3Day;
  switch (unit) {
    case "mmscfd":
      gasM3Day = q * 1_000_000 * BASIS.standardGasM3PerScf;
      break;
    case "mpdgas":
      gasM3Day = q;
      break;
    case "mpdlng":
      gasM3Day = q * BASIS.gasToLNGVolumeRatio;
      break;
    case "mtpa": {
      const lngM3Day = q * 1_000_000 / rho / 365;
      gasM3Day = lngM3Day * BASIS.gasToLNGVolumeRatio;
      break;
    }
    case "kgpd": {
      const lngM3Day = q / rho;
      gasM3Day = lngM3Day * BASIS.gasToLNGVolumeRatio;
      break;
    }
    case "lngcpy": {
      const lngM3Day = q * BASIS.cargoVolumeM3 / 365;
      gasM3Day = lngM3Day * BASIS.gasToLNGVolumeRatio;
      break;
    }
    case "mmbtud":
      gasM3Day = q / mmbtuPerM3Gas;
      break;
    case "mw": {
      const mmbtud = q * 24 * BASIS.mmbtuPerMwh;
      gasM3Day = mmbtud / mmbtuPerM3Gas;
      break;
    }
    case "poweroutput": {
      if (efficiency === 0) gasM3Day = 0;
      else {
        const mmbtud = q / (efficiency / 100);
        gasM3Day = mmbtud / mmbtuPerM3Gas;
      }
      break;
    }
    default:
      throw new Error(`Unsupported unit: ${unit}`);
  }

  const mmscfd = gasM3Day / (1_000_000 * BASIS.standardGasM3PerScf);
  const lngM3Day = gasM3Day / BASIS.gasToLNGVolumeRatio;
  const kgDay = lngM3Day * rho;
  const mtpa = kgDay * 365 / 1_000_000;
  const cargoPerYear = lngM3Day * 365 / BASIS.cargoVolumeM3;
  const mmbtud = gasM3Day * mmbtuPerM3Gas;
  const mw = mmbtud / 24 / BASIS.mmbtuPerMwh;
  const powerOutputMW = mw * efficiency / 100;

  return {
    input: { quantity:q, unit, compositionType, efficiencyPercent:efficiency },
    basis: {
      densityKgM3: rho,
      heatingValueBtuScf: density.heatingValueBtuScf,
      mmbtuPerM3Gas,
      gasToLNGVolumeRatio: BASIS.gasToLNGVolumeRatio,
      cargoVolumeM3: BASIS.cargoVolumeM3
    },
    results: {
      mmscfd: round(mmscfd,6),
      mpdgas: round(gasM3Day,3),
      mpdlng: round(lngM3Day,3),
      mtpa: round(mtpa,6),
      kgpd: round(kgDay,2),
      lngcpy: round(cargoPerYear,3),
      mmbtud: round(mmbtud,3),
      mw: round(mw,4),
      poweroutput: round(powerOutputMW,4)
    }
  };
}

module.exports = {
  calculateConverter,
  calculateDensity,
  compositionForType,
  validateDensityInput,
};