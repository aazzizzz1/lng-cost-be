const prisma = require('../config/db');
const { saveByRunKey } = require('../utils/prismaSaveHelper');

function buildScenarioRecordFromBody(body = {}) {
  const { locations, params, demand, timeHorizon, demandTimeSeries, lngProperties, vesselConfig, base_year, geo, risk } = body;
  const method = body.method || 'milk-run';
  const numVessels = body.numVessels ?? 1;

  const terminalsArr = Array.isArray(body.terminals) && body.terminals.length
    ? body.terminals
    : (body.terminal ? [body.terminal] : []);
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
    weatherEnabled: Boolean(body.weatherEnabled ?? params?.weatherEnabled ?? params?.weather_enabled),
    siteWeatherEnabled: body.siteWeatherEnabled !== undefined ? Boolean(body.siteWeatherEnabled) : (params?.siteWeatherEnabled !== undefined ? Boolean(params.siteWeatherEnabled) : true),
    weatherMode: body.weatherMode || params?.weatherMode || 'max',
    bulan: body.bulan ?? params?.bulan ?? null,
    bathyEngine: body.bathyEngine || params?.bathyEngine || 'gebco',
    maxJettyM: body.maxJettyM ?? params?.maxJettyM ?? 0,
    bottomTypeInner: body.bottomTypeInner || params?.bottomTypeInner || 'mud',
    bottomTypeOuter: body.bottomTypeOuter || params?.bottomTypeOuter || 'mud',
    bottomTypeByLoc: body.bottomTypeByLoc || params?.bottomTypeByLoc || undefined,
    pipeDiameterOffshore: body.pipeDiameterOffshore ?? params?.pipeDiameterOffshore,
    pipeDiameterOnshore: body.pipeDiameterOnshore ?? params?.pipeDiameterOnshore,
    pipeDiameterByLoc: body.pipeDiameterByLoc || params?.pipeDiameterByLoc || undefined,
    trestleFunction: body.trestleFunction || params?.trestleFunction || 'auto',
    pileType: body.pileType || params?.pileType || 'auto',
    trestleByLoc: body.trestleByLoc || params?.trestleByLoc || undefined,
  };

  return { terminal: terminalLabel, locations, params: paramsToSave, demand };
}

async function upsertScenario(req, res) {
  try {
    const runKey = req.runKey;
    const scenarioData = buildScenarioRecordFromBody(req.body);

    const scenario = await saveByRunKey(prisma.supplyChainScenario, runKey, scenarioData, {
      requiredJsonFallbacks: { locations: [], params: {}, demand: {} },
    });

    return res.json({ runKey: scenario.runKey, scenarioId: scenario.id });
  } catch (e) {
    return res.status(500).json({ error: 'Scenario error', detail: e.message });
  }
}

module.exports = { upsertScenario, buildScenarioRecordFromBody };
