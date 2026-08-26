const express = require('express');
const router = express.Router();
const controller = require('../controllers/inflasi.controller');
const { authenticate } = require('../middlewares/auth.middleware');

router.use(authenticate);

router.post('/', controller.createInflasi);
router.get('/', controller.getAllInflasi);
router.get('/:id', controller.getInflasiById);
router.put('/:id', controller.updateInflasi);
router.delete('/:id', controller.deleteInflasi);

module.exports = router;
