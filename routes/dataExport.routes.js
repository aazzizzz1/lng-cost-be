const express = require('express');
const controller = require('../controllers/dataExport.controller');
const { authenticate, authorizeRoles } = require('../middlewares/auth.middleware');

const router = express.Router();

router.use(authenticate, authorizeRoles('admin'));
router.get('/projects', controller.getProjects);
router.get('/all', controller.downloadAll);
router.get('/:datasetKey', controller.downloadDataset);

module.exports = router;
