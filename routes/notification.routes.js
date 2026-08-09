const express = require('express');
const router = express.Router();

const { authenticate } = require('../middlewares/auth.middleware');
const ctrl = require('../controllers/notification.controller');

router.use(authenticate);

router.get('/', ctrl.getAll);
router.patch('/read-all', ctrl.markAllRead);
router.patch('/:id/read', ctrl.markRead);

module.exports = router;
