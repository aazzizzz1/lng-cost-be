'use strict';
const { getConfigSnapshot } = require('../services/layered/configStore');
const { runLayers } = require('../services/supplychainLayers');
const { createJob, runWithProgressJob, completeJob, failJob } = require('../services/runProgressService');
const S = require('../services/layered/siteData');

const sendError = (res, e) => {
  console.error('[supplychain-layers]', e);
  res.status(e.statusCode || 500).json({ error: e.message });
};

// Layer 1-3 menjalankan banyak run engine (3 skenario x 3 topologi). Dengan `asyncJob: true` request langsung dijawab
// 202 dan hasilnya diambil lewat GET /api/supplychain/jobs/:jobId, sehingga proxy/browser tidak memutus koneksi
// ("Network Error") walaupun perhitungan berlangsung berjam-jam.
const handle = (fn) => async (req, res) => {
  if (!req.body?.asyncJob) {
    try { res.json(await fn(req)); } catch (e) { sendError(res, e); }
    return;
  }
  const job = createJob({
    runKey: null,
    meta: { kind: 'layers', topologyMode: req.body.topologyMode || 'hybrid', locationsCount: Array.isArray(req.body.locations) ? req.body.locations.length : 0 },
  });
  runWithProgressJob(job, () => fn(req))
    .then((data) => completeJob(job, data))
    .catch((e) => {
      console.error(`[supplychain-layers][Job ${job.jobId}]`, e);
      failJob(job, { error: e.message }, e.statusCode || 500);
    });
  res.status(202).json({ asyncJob: true, jobId: job.jobId, status: job.status });
};

exports.layer = (n) => handle((req) => runLayers(n, req.body));
exports.all = handle((req) => runLayers(3, req.body));
exports.catalog = async (req, res) => {
  try {
    const snapshot = await getConfigSnapshot();
    res.json(S.withConfig(snapshot.config, snapshot.version, () => ({
      siteLevels: S.SITE_LEVELS, rcDefs: S.RC_DEFS, scenarios: [
        { id: 'SC0', name: 'Tanpa risiko (nominal)' }, { id: 'SC1', name: 'Risiko cuaca saja (R22)' }, { id: 'SC2', name: 'Seluruh risiko terintegrasi' },
      ], dataVersion: S.DATA_VERSION,
    })));
  } catch (e) { sendError(res, e); }
};
