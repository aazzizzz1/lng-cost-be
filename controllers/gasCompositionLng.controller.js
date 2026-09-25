const {
  calculateConverter,
  calculateDensity,
} = require('../services/gasCompositionLngService');

const methodology = {
  density: 'ISO 6578 Revised Klosek-McKinley style calculation using tabulated component molar volumes and interpolation.',
  heatingValue: 'Component HHV quick-conversion basis. Contractual custody-transfer calculations require the agreed ISO 6976 reference conditions.',
  limitations: [
    'Temperature must be between -170 C and -150 C.',
    'Average molecular weight must not exceed 20.0 kg/kmol.',
    'Nitrogen must not exceed 5 mol%.',
    'Combined i-butane and n-butane must not exceed 5 mol%.',
    'Pentanes, heavier hydrocarbons, and oxygen must not exceed 1 mol% combined.',
  ],
};

exports.getMethodology = (req, res) => {
  res.json({ data: methodology });
};

exports.calculateDensity = (req, res) => {
  try {
    res.json({ data: calculateDensity(req.body || {}) });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};

exports.calculateConverter = (req, res) => {
  try {
    res.json({ data: calculateConverter(req.body || {}) });
  } catch (error) {
    res.status(400).json({ message: error.message });
  }
};