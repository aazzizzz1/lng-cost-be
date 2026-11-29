'use strict';
const { getConfigSnapshot } = require('../services/layered/configStore');
const { runLayers } = require('../services/supplychainLayers');
const S = require('../services/layered/siteData');

const handle = (fn) => async (req, res) => {
  try { res.json(await fn(req)); } catch (e) {
    console.error('[supplychain-layers]', e);
    res.status(e.statusCode || 500).json({ error: e.message });
  }
};

exports.layer = (n) => handle((req) => runLayers(n, req.body));
exports.all = handle((req) => runLayers(3, req.body));
exports.catalog = handle(async () => {
  const snapshot = await getConfigSnapshot();
  return S.withConfig(snapshot.config, snapshot.version, () => ({
  siteLevels: S.SITE_LEVELS, rcDefs: S.RC_DEFS, scenarios: [
    { id: 'SC0', name: 'Tanpa risiko (nominal)' }, { id: 'SC1', name: 'Risiko cuaca saja (R22)' }, { id: 'SC2', name: 'Seluruh risiko terintegrasi' },
  ], dataVersion: S.DATA_VERSION,
  }));
});
