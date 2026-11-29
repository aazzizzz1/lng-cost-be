const express = require('express');
const router = express.Router();
const { authenticate } = require('../middlewares/auth.middleware');
const c = require('../controllers/layered.controller');

router.use(authenticate);
router.get('/catalog', c.catalog);
router.get('/metrics', c.metrics);
router.get('/docs', c.docs);
router.get('/config', c.getConfig);
router.post('/cache/clear', c.clearCache);
router.post('/site-critical', c.siteCritical);
router.post('/weather-history', c.weatherHistory);
router.get('/ukc-assessments', c.listUkcAssessments);
router.post('/ukc-assessments', c.createUkcAssessment);
router.get('/port-call-plans', c.listPortCallPlans);
router.post('/port-call-plans', c.createPortCallPlan);
router.post('/port-call-inventory', c.simulatePortCallInventory);
router.post('/schedule-layer2', c.evaluateScheduleLayer2);
router.post('/vessel-fuel-ledger', c.simulateVesselFuelLedger);
router.get('/vessel-fuel-provenance', c.vesselFuelProvenance);
router.post('/route-ukc', c.calculateRouteUkc);
router.post('/layer1', c.layer(1));
router.post('/layer2', c.layer(2));
router.post('/layer3', c.layer(3));
router.post('/run-all', c.runAll);

module.exports = router;
