const prisma = require('../config/db');

async function upsertScenario(req, res) {
  try {
    const runKey = req.runKey;
    const { locations, params, demand, timeHorizon, demandTimeSeries, lngProperties, vesselConfig, base_year, geo, risk } = req.body;
    const method = req.body.method || 'milk-run';
    const numVessels = req.body.numVessels ?? 1;

    // NEW: dukung banyak terminal
    const terminalsArr = Array.isArray(req.body.terminals) && req.body.terminals.length
      ? req.body.terminals
      : (req.body.terminal ? [req.body.terminal] : []);
    const terminalLabel = terminalsArr.length > 1
      ? terminalsArr.join(', ')
      : (terminalsArr[0] || '');

    const paramsToSave = {
      ...params,
      method,
      numVessels,
      risk: risk || params?.risk || undefined,
      riskSelections: risk?.selections || params?.riskSelections || undefined,
      riskSelectedCodes: Array.isArray(risk?.selectedCodes) ? risk.selectedCodes : (Array.isArray(risk) ? risk : params?.riskSelectedCodes),
      vesselConfig: vesselConfig || params?.vesselConfig || undefined,
      base_year: base_year ?? params?.base_year ?? 2022,
      geo: geo || params?.geo || undefined,
      timeHorizon: timeHorizon || params?.timeHorizon || undefined,
      demandTimeSeries: demandTimeSeries || params?.demandTimeSeries || undefined,
      lngProperties: lngProperties || params?.lngProperties || undefined,
      weatherEnabled: Boolean(req.body.weatherEnabled ?? params?.weatherEnabled ?? params?.weather_enabled),
      siteWeatherEnabled: req.body.siteWeatherEnabled !== undefined ? Boolean(req.body.siteWeatherEnabled) : (params?.siteWeatherEnabled !== undefined ? Boolean(params.siteWeatherEnabled) : true),
      weatherMode: req.body.weatherMode || params?.weatherMode || 'max',
      bulan: req.body.bulan ?? params?.bulan ?? null,
      bathyEngine: req.body.bathyEngine || params?.bathyEngine || 'gebco',
      maxJettyM: req.body.maxJettyM ?? params?.maxJettyM ?? 0,
      bottomTypeInner: req.body.bottomTypeInner || params?.bottomTypeInner || 'mud',
      bottomTypeOuter: req.body.bottomTypeOuter || params?.bottomTypeOuter || 'mud',
      bottomTypeByLoc: req.body.bottomTypeByLoc || params?.bottomTypeByLoc || undefined,
      pipeDiameterOffshore: req.body.pipeDiameterOffshore ?? params?.pipeDiameterOffshore,
      pipeDiameterOnshore: req.body.pipeDiameterOnshore ?? params?.pipeDiameterOnshore,
      pipeDiameterByLoc: req.body.pipeDiameterByLoc || params?.pipeDiameterByLoc || undefined,
      trestleFunction: req.body.trestleFunction || params?.trestleFunction || 'auto',
      pileType: req.body.pileType || params?.pileType || 'auto',
      trestleByLoc: req.body.trestleByLoc || params?.trestleByLoc || undefined,
    };

    const scenario = await prisma.supplyChainScenario.upsert({
      where: { runKey },
      update: { terminal: terminalLabel, locations, params: paramsToSave, demand },
      create: { runKey, terminal: terminalLabel, locations, params: paramsToSave, demand },
    });

    return res.json({ runKey: scenario.runKey, scenarioId: scenario.id });
  } catch (e) {
    return res.status(500).json({ error: 'Scenario error', detail: e.message });
  }
}

module.exports = { upsertScenario };
