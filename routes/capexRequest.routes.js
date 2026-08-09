const express = require('express');
const router = express.Router();

const { authenticate } = require('../middlewares/auth.middleware');
const capexRequestUpload = require('../middlewares/capexRequest.middleware');
const ctrl = require('../controllers/capexRequest.controller');

// All Capex Request endpoints require authentication — visibility is
// scoped per-user inside the controller (requester / assigned engineer /
// kadep / kadiv / admin only).
router.use(authenticate);

// ============================
// META
// ============================
router.get('/meta/options', ctrl.getOptions);
router.get('/meta/engineers', ctrl.getEngineers);
router.get('/meta/projects', ctrl.getLinkableProjects);

// ============================
// CREATE / LIST / DETAIL
// ============================
router.post('/', capexRequestUpload.array('documents', 10), ctrl.create);
router.get('/', ctrl.getAll);
router.get('/:id', ctrl.getById);

// ============================
// WORKFLOW
// ============================
// Engineering review by kadep/admin: complete -> assign engineer | incomplete -> return to requester
router.patch('/:id/review', ctrl.review);
// Requester edits & resubmits a RETURNED request
router.patch('/:id/resubmit', capexRequestUpload.array('documents', 10), ctrl.resubmit);
// Assigned engineer progress: START | INTERNAL_REVIEW | SUBMIT_TO_KADEP
router.patch('/:id/progress', ctrl.updateProgress);
// Engineer/admin links the Project (id) being built up for this request
router.patch('/:id/link-project', ctrl.linkProject);
// Admin reassigns the working engineer at any active stage
router.patch('/:id/reassign-engineer', ctrl.reassignEngineer);
// Kadep decision: APPROVE (-> Kadiv) | REJECT (-> rework)
router.patch('/:id/kadep-decision', ctrl.kadepDecision);
// Kadiv decision: APPROVE (-> Final Approved) | REJECT (-> rework)
router.patch('/:id/kadiv-decision', ctrl.kadivDecision);
// Archive the final approved request into the CAPEX/OPEX report library
router.post('/:id/archive', ctrl.archive);

// ============================
// COMMENTS (communication log per request)
// ============================
router.post('/:id/comments', ctrl.addComment);
router.get('/:id/comments', ctrl.getComments);

// ============================
// APPROVAL / PROGRESS HISTORY
// ============================
router.get('/:id/history', ctrl.getHistory);

// ============================
// SUPPORTING DOCUMENTS
// ============================
router.post('/:id/documents', capexRequestUpload.array('documents', 10), ctrl.addDocuments);
router.delete('/:id/documents/:fileName', ctrl.removeDocument);

module.exports = router;
