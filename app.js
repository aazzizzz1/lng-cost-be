const express = require('express');
const helmet = require('helmet'); // Protection against various web vulnerabilities
const morgan = require('morgan');
const rateLimit = require('express-rate-limit'); // Protection against DDoS attacks
const cors = require('cors');
const cookieParser = require('cookie-parser');
require('dotenv').config();

const authRoutes = require('./routes/auth.routes');
const projectRoutes = require('./routes/project.routes');
const unitPriceRoutes = require('./routes/unitPrice.routes');
const constructionCostRoutes = require('./routes/constructionCost.routes');
const uploadRoutes = require('./routes/upload.routes');
const cciRoutes = require('./routes/cci.routes'); // Import CCI routes
const inflasiRoutes = require('./routes/inflasi.routes'); // NEW: annual inflation rate CRUD
const calculatorRoutes = require('./routes/calculator.routes'); // Import Calculator routes
const opexRoutes = require('./routes/opex.routes'); // NEW: OPEX routes
const mooringRoutes = require('./routes/mooring.routes'); // NEW: Mooring settings routes
const supplychainRoutes = require('./routes/supplychain.routes'); // NEW: Supply Chain routes
const layeredRoutes = require('./routes/layered.routes'); // 3-layer supply-chain model
const jettyDolphinRoutes = require('./routes/jettyDolphin.routes'); // NEW: Jetty & Dolphins routes
const libraryRoutes = require('./routes/library.routes'); // NEW: Infrastructure Library routes
const spatialRoutingRoutes = require('./routes/spatialRouting.routes'); // NEW: Spatial Routing & Bathymetry
const capexRequestRoutes = require('./routes/capexRequest.routes'); // NEW: Capex Request workflow
const notificationRoutes = require('./routes/notification.routes'); // NEW: In-app notifications
const gasCompositionLngRoutes = require('./routes/gasCompositionLng.routes');
const dataExportRoutes = require('./routes/dataExport.routes');

// Pre-warm IHO shapefile in the background so it's ready for the first request
// (loading the 149 MB shapefile takes ~2 min; this avoids blocking route calls)
const ihoService = require('./services/ihoService');
ihoService.warmUp();

const app = express();
// Trust 1 proxy hop (load balancer / Nginx). Using numeric value avoids the
// express-rate-limit ERR_ERL_PERMISSIVE_TRUST_PROXY error thrown when set to `true`.
// app.set('trust proxy', 1);  ← equivalent, kept for reference
app.set('trust proxy', 1);

// NEW: optional proxy/header debug
if (process.env.DEBUG_PROXY === 'true') {
  app.use((req, res, next) => {
    console.log('[PROXY]', {
      secure: req.secure,
      protocol: req.protocol,
      xfp: req.headers['x-forwarded-proto'],
      host: req.headers.host,
      url: req.originalUrl,
    });
    next();
  });
}

// NEW: capture raw body for debugging parse failures
app.use((req, res, next) => {
  if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
    req._startTs = Date.now();
  }
  next();
});

// Parse JSON even if proxy sets text/plain or application/*+json
app.use(express.json({
  limit: '50mb',
  type: ['application/json', 'application/*+json', 'text/plain'],
  verify: (req, res, buf) => {
    req.rawBody = buf.toString();
  },
}));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(helmet({
  // Allow cross-origin image/resource loads (e.g. <img src> from a different-origin frontend).
  // Without this Helmet defaults to 'same-origin' which blocks browser image rendering.
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));
app.use(morgan('dev'));

// NEW: CORS should run before any rate-limiters and must allow credentials
const allowedOrigins = ['http://103.196.154.31', 'http://localhost:3000', 'http://localhost:5000', 'https://lng-cost-fe.netlify.app', 'https://engimate.pgnlng.co.id']; // cleaned: no trailing slash
const corsOptions = {
  origin: (origin, callback) => {
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true, // allow cookies
  // Helpful for preflight under some proxies
  allowedHeaders: ['Content-Type', 'Authorization'],
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
};
app.use(cors(corsOptions));

app.use(cookieParser()); // Middleware for parsing cookies (can be used for secure session management)

// NEW: global rate limiter that skips preflight and auth routes (auth has its own limiter)
const globalLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 500, // relax global cap
  standardHeaders: true,
  legacyHeaders: false,
  validate: { trustProxy: false }, // we handle trust proxy ourselves above
  skip: (req) => req.method === 'OPTIONS' || req.path.startsWith('/api/auth') || req.path.startsWith('/api/weather-tiles'),
});
app.use(globalLimiter); // DDoS protection: rate limiting

app.use(
  helmet.hsts({
    maxAge: 60 * 60 * 24 * 365, // 1 tahun
    includeSubDomains: true,
    preload: true, // opsional: untuk preload list browser
  })
); // Security headers: HSTS for HTTPS enforcement

app.disable('x-powered-by'); // Disable X-Powered-By header to prevent information leakage

// Middleware to handle caching globally
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.set('Surrogate-Control', 'no-store');
  next();
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/unit-prices', unitPriceRoutes);
app.use('/api/construction-costs', constructionCostRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/cci', cciRoutes); // Add CCI routes
app.use('/api/inflasi', inflasiRoutes); // NEW: annual inflation rate CRUD (used for year-based cost escalation)
app.use('/api/calculator', calculatorRoutes); // Add Calculator routes
app.use('/api/opex', opexRoutes); // NEW: OPEX routes
app.use('/api/mooring', mooringRoutes); // NEW: Mooring settings routes
app.use('/api/supplychain', supplychainRoutes); // NEW: Supply Chain LNG engine
app.use('/api/layered', layeredRoutes);
app.use('/api/jetty-dolphin', jettyDolphinRoutes); // NEW: Jetty & Dolphins engine
app.use('/api/library', libraryRoutes); // NEW: Infrastructure Library
app.use('/api/spatial-routing', spatialRoutingRoutes); // NEW: Spatial Routing (BATNAS/GEBCO A* engine)
app.use('/api/weather-tiles', require('./routes/weatherTiles.routes')); // Raster tiles of the native Copernicus grid
app.use('/api/capex-requests', capexRequestRoutes); // NEW: Capex Request workflow (FS/Pre-FEED/FEED/FID)
app.use('/api/notifications', notificationRoutes); // NEW: In-app notifications
app.use('/api/lng', gasCompositionLngRoutes); // LNG density and conversion calculator
app.use('/api/data-export', dataExportRoutes);

// Serve uploaded library images as static files.
// Helmet is configured globally with crossOriginResourcePolicy: 'cross-origin'
// so <img> tags on different-origin frontends can load these files.
// cors({ origin: true }) ensures the Access-Control-Allow-Origin header is
// also present for fetch()-based requests (e.g. download, blob URL).
//
// In production behind Apache, the reverse proxy typically forwards only /api/*
// to this Node.js process. Images are therefore also exposed under /api/uploads/library
// so that Apache's existing ProxyPass rule covers them without any config change.
// The legacy /uploads/library path is kept for backward compatibility (dev / direct access).
const path = require('path');
const libraryStaticMiddleware = [
  cors({ origin: true, credentials: false }),
  express.static(path.join(__dirname, 'uploads', 'library')),
];
app.use('/api/uploads/library', ...libraryStaticMiddleware); // production (via Apache /api proxy)
app.use('/uploads/library', ...libraryStaticMiddleware);      // development / direct access

// Serve Capex Request supporting documents the same way as library images.
const capexRequestStaticMiddleware = [
  cors({ origin: true, credentials: false }),
  express.static(path.join(__dirname, 'uploads', 'capex-requests')),
];
app.use('/api/uploads/capex-requests', ...capexRequestStaticMiddleware);
app.use('/uploads/capex-requests', ...capexRequestStaticMiddleware);

// NEW: friendly JSON parse / generic error handler (forces JSON response)
app.use((err, req, res, next) => {
  if (err) {
    const isParse = err.type === 'entity.parse.failed';
    // NEW: hint when JSON likely contains comments
    const hasComment = req.rawBody && (/\/\*[\s\S]*?\*\//.test(req.rawBody) || /(^|[^:])\/\/.*/m.test(req.rawBody));
    const hint = isParse && hasComment ? 'Hint: remove comments (// or /* */) from JSON and retry.' : undefined;

    if (process.env.DEBUG_REQUEST === 'true') {
      console.error('[ERROR]', {
        path: req.path,
        method: req.method,
        message: err.message,
        type: err.type,
        rawBody: req.rawBody,
        headers: req.headers,
      });
    }
    return res
      .status(isParse ? 400 : (err.status || 500))
      .json({
        error: isParse ? 'Invalid JSON payload' : 'Request error',
        detail: err.message,
        ...(hint ? { hint } : {}),
      });
  }
  next(err);
});

module.exports = app;
