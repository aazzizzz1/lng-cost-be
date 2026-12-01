// The supply chain engine now lives in ../engine/supplychainEngine.js (Layer 1 reference implementation).
// Kept as a re-export so existing `require('../services/supplychainEngine')` callers keep working.
module.exports = require('../engine/supplychainEngine');
