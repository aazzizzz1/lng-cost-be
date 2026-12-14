const app = require('./app');
const PORT = process.env.PORT || 5000;

// Perhitungan supply chain berjalan lama; kegagalan tak terduga dicatat tanpa mematikan proses sehingga job lain tetap hidup.
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err);
});
process.on('unhandledRejection', (err) => {
  console.error('[UNHANDLED REJECTION]', err);
});

const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  // Pre-load Layer 1 reference data (catalogs + Copernicus grid) from PostgreSQL; requests also await it.
  require('./services/layer1/referenceData').ensureLoaded().catch((e) => {
    console.error('[Startup] Layer 1 reference data failed to load (run: node prisma/seedLayer1.js):', e.message);
  });
  require('./services/weatherGridService').ensureGrid().catch(() => {});
  const { getGebco, getBatnas } = require('./services/bathymetryService');
  // Pre-warm GEBCO reader (first load extracts ZIP + builds Float32Array cache)
  getGebco(-12, 7, 95, 142).then(w => {
    if (w) console.log(`[Startup] GEBCO loaded: ${w.width}×${w.height} px`);
  }).catch(() => {});
  // Pre-warm BATNAS TIF (opens file handle + caches raster metadata; pixels loaded on-demand per window)
  getBatnas(-11, 6, 94, 142).then(w => {
    if (w) console.log(`[Startup] BATNAS ready: ${w.width}×${w.height} px`);
  }).catch(() => {});
});

// Tanpa batas waktu request/socket; hasil perhitungan berat diambil lewat polling job (/api/supplychain/jobs/:jobId).
server.setTimeout(0);
server.requestTimeout = 0;
server.timeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
