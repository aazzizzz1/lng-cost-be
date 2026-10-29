const express = require('express');
const router = express.Router();
const { authenticate, authorizeRoles } = require('../middlewares/auth.middleware');
const c = require('../controllers/layered.controller');

router.use(authenticate);
router.get('/catalog', c.catalog);
router.get('/metrics', c.metrics);
router.get('/docs', c.docs);
router.get('/config', c.getConfig);
router.put('/config', authorizeRoles('admin'), c.updateConfig);
router.post('/cache/clear', c.clearCache);
router.post('/site-critical', c.siteCritical);
router.post('/layer1', c.layer(1));
router.post('/layer2', c.layer(2));
router.post('/layer3', c.layer(3));
router.post('/run-all', c.runAll);

module.exports = router;
