const express = require('express');
const controller = require('../controllers/gasCompositionLng.controller');

const router = express.Router();

router.get('/methodology', controller.getMethodology);
router.post('/density', controller.calculateDensity);
router.post('/converter', controller.calculateConverter);

module.exports = router;
