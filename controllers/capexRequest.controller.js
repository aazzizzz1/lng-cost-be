const prisma = require('../config/db');
const { notifyUser, notifyUsers, getUserIdsByRole } = require('../services/notificationService');

// ============================
// CONSTANTS
// ============================

const JENIS_PEKERJAAN_OPTIONS = ['FS', 'Pre-FEED', 'FEED', 'FID', 'Lainnya'];

const STATUS = {
  SUBMITTED: 'SUBMITTED',
  RETURNED: 'RETURNED',
  ASSIGNED: 'ASSIGNED',
  IN_PROGRESS: 'IN_PROGRESS',
  INTERNAL_REVIEW: 'INTERNAL_REVIEW',
  SUBMITTED_TO_KADEP: 'SUBMITTED_TO_KADEP',
  KADEP_REJECTED: 'KADEP_REJECTED',
  SUBMITTED_TO_KADIV: 'SUBMITTED_TO_KADIV',
  KADIV_REJECTED: 'KADIV_REJECTED',
  FINAL_APPROVED: 'FINAL_APPROVED',
  ARCHIVED: 'ARCHIVED',
};
const STATUS_LIST = Object.values(STATUS);

// Statuses visible to a "kadiv" user (only once the request has reached their stage)
const KADIV_VISIBLE_STATUSES = [
  STATUS.SUBMITTED_TO_KADIV,
  STATUS.KADIV_REJECTED,
  STATUS.FINAL_APPROVED,
  STATUS.ARCHIVED,
];

// ============================
// HELPERS
// ============================

const REQUESTER_SELECT = { id: true, username: true, email: true, role: true, division: true };

const generateRequestNo = async (tx) => {
  const year = new Date().getFullYear();
  const prefix = `CR-${year}-`;
  const count = await tx.capexRequest.count({ where: { requestNo: { startsWith: prefix } } });
  return `${prefix}${String(count + 1).padStart(4, '0')}`;
};

/** Scope the list query so a request only shows up for interested parties. */
const buildVisibilityWhere = (user) => {
  if (user.role === 'admin' || user.role === 'kadep') return {};
  if (user.role === 'kadiv') {
    return { OR: [{ kadivId: user.userId }, { status: { in: KADIV_VISIBLE_STATUSES } }] };
  }
  if (user.role === 'engineer') return { assignedEngineerId: user.userId };
  return { requesterId: user.userId }; // commercial / business development / default user
};

/** Can this user view/comment on this specific request? */
const canAccessRequest = (user, request) => {
  if (user.role === 'admin' || user.role === 'kadep') return true;
  if (request.requesterId === user.userId) return true;
  if (request.assignedEngineerId === user.userId) return true;
  if (request.kadepId === user.userId) return true;
  if (request.kadivId === user.userId) return true;
  if (user.role === 'kadiv' && KADIV_VISIBLE_STATUSES.includes(request.status)) return true;
  return false;
};

const mapDocument = (file, uploadedById) => ({
  fileName: file.filename,
  originalName: file.originalname,
  url: `/api/uploads/capex-requests/${file.filename}`,
  mimeType: file.mimetype,
  size: file.size,
  uploadedBy: uploadedById,
  uploadedAt: new Date().toISOString(),
});

const addHistory = (tx, requestId, action, fromStatus, toStatus, actorId, note) =>
  tx.capexRequestHistory.create({
    data: { requestId, action, fromStatus: fromStatus ?? null, toStatus: toStatus ?? null, actorId: actorId ?? null, note: note ?? null },
  });

const interestedPartyIds = (request, excludeUserId) =>
  [request.requesterId, request.assignedEngineerId, request.kadepId, request.kadivId].filter(
    (id) => id && id !== excludeUserId
  );

// ============================
// META
// ============================

exports.getOptions = async (_req, res) => {
  res.json({
    data: {
      jenisPekerjaan: JENIS_PEKERJAAN_OPTIONS,
      status: STATUS_LIST,
    },
  });
};

exports.getEngineers = async (req, res) => {
  try {
    if (!['admin', 'kadep'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only kadep/admin can view the engineer list' });
    }
    const engineers = await prisma.user.findMany({
      where: { role: 'engineer' },
      select: REQUESTER_SELECT,
      orderBy: { username: 'asc' },
    });
    res.json({ data: engineers });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch engineers', error: error.message });
  }
};

// GET /api/capex-requests/meta/projects — projects the engineer can link to a request.
// Any Project (manual or auto-generated) can be picked; admin/kadep/kadiv see all,
// an engineer sees their own projects plus the ones already linked to their requests.
exports.getLinkableProjects = async (req, res) => {
  try {
    const { search } = req.query;
    const where = {};
    if (['user', 'engineer'].includes(req.user.role)) {
      where.userId = req.user.userId;
    }
    if (search) where.name = { contains: search, mode: 'insensitive' };

    const projects = await prisma.project.findMany({
      where,
      select: { id: true, name: true, infrastruktur: true, lokasi: true, tahun: true, kategori: true, harga: true, approval: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    res.json({ data: projects });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch projects', error: error.message });
  }
};

// ============================
// CREATE / SUBMIT
// ============================

exports.create = async (req, res) => {
  try {
    const {
      jenisPekerjaan, jenisPekerjaanLainnya, infrastruktur, projectName, scope,
      projectScope, purposeOfEstimate, targetYear, priority, priorityReason,
      infrastructureRequirement, projectInformation, location, targetCompletion,
      // Legacy fields — no longer sent by the current form, but still accepted
      // for backward compatibility with any older client still in the wild.
      volume, satuanVolume,
    } = req.body;

    // --- Section 1: Project Details ---
    if (!jenisPekerjaan || !infrastruktur || !projectName || !scope || !location) {
      return res.status(400).json({
        message: 'jenisPekerjaan, infrastruktur, projectName, scope and location are required',
      });
    }
    if (!JENIS_PEKERJAAN_OPTIONS.includes(jenisPekerjaan)) {
      return res.status(400).json({ message: `jenisPekerjaan must be one of: ${JENIS_PEKERJAAN_OPTIONS.join(', ')}` });
    }
    if (!purposeOfEstimate) {
      return res.status(400).json({ message: 'purposeOfEstimate is required' });
    }

    // --- Section 2: Infrastructure Requirement ---
    // The set of fields and which ones are mandatory is entirely owned by the
    // frontend (Pages/CapexRequest/capexInfrastructureFields.js) and depends on
    // the selected `infrastruktur`. The backend does not keep its own copy of
    // that map — it just stores whatever structured object the form sends,
    // matching the `infrastructureRequirement Json?` column in schema.prisma.
    let parsedRequirement = infrastructureRequirement;
    if (typeof parsedRequirement === 'string' && parsedRequirement.trim()) {
      try { parsedRequirement = JSON.parse(parsedRequirement); } catch { return res.status(400).json({ message: 'infrastructureRequirement must be valid JSON' }); }
    }
    parsedRequirement = parsedRequirement && typeof parsedRequirement === 'object' ? parsedRequirement : {};

    // --- Section 3: Supporting Information ---
    if (!targetCompletion) {
      return res.status(400).json({ message: 'targetCompletion is required' });
    }
    const priorityValue = priority || 'Normal';
    if (priorityValue === 'Urgent' && !String(priorityReason || '').trim()) {
      return res.status(400).json({ message: 'priorityReason is required when priority is Urgent' });
    }

    const documents = (req.files || []).map((f) => mapDocument(f, req.user.userId));

    const created = await prisma.$transaction(async (tx) => {
      let requestNo;
      let request;
      for (let attempt = 0; attempt < 3; attempt++) {
        requestNo = await generateRequestNo(tx);
        try {
          request = await tx.capexRequest.create({
            data: {
              requestNo,
              jenisPekerjaan,
              jenisPekerjaanLainnya: jenisPekerjaan === 'Lainnya' ? (jenisPekerjaanLainnya || null) : null,
              infrastruktur,
              projectName,
              scope,
              projectScope: projectScope || null,
              purposeOfEstimate,
              targetYear: targetYear != null && targetYear !== '' ? Number(targetYear) : null,
              priority: priorityValue,
              priorityReason: priorityValue === 'Urgent' ? priorityReason : null,
              infrastructureRequirement: parsedRequirement,
              projectInformation: projectInformation || null,
              volume: volume != null && volume !== '' ? Number(volume) : null,
              satuanVolume: satuanVolume || null,
              location,
              targetCompletion: new Date(targetCompletion),
              documents,
              status: STATUS.SUBMITTED,
              requesterId: req.user.userId,
            },
          });
          break;
        } catch (e) {
          if (e.code === 'P2002' && attempt < 2) continue; // requestNo race, retry
          throw e;
        }
      }
      await addHistory(tx, request.id, 'SUBMITTED', null, STATUS.SUBMITTED, req.user.userId, null);
      return request;
    });

    const kadepIds = await getUserIdsByRole('kadep');
    await notifyUsers({
      userIds: kadepIds,
      requestId: created.id,
      type: 'STATUS_CHANGE',
      message: `New Capex Request ${created.requestNo} (${created.projectName}) needs your review — please assign an engineer or return it if incomplete.`,
      emailSubject: `[Capex Request ENERGIS] Action needed: ${created.requestNo} awaiting your review`,
    });

    res.status(201).json({ message: 'Capex request submitted successfully.', data: created });
  } catch (error) {
    res.status(400).json({ message: 'Failed to create capex request', error: error.message });
  }
};

// ============================
// LIST / DETAIL
// ============================

exports.getAll = async (req, res) => {
  try {
    const { page = 1, limit = 10, status, jenisPekerjaan, infrastruktur, search } = req.query;
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 10));

    const where = { ...buildVisibilityWhere(req.user) };
    if (status) where.status = status;
    if (jenisPekerjaan) where.jenisPekerjaan = jenisPekerjaan;
    if (infrastruktur) where.infrastruktur = { equals: infrastruktur, mode: 'insensitive' };
    if (search) {
      where.OR = [
        { requestNo: { contains: search, mode: 'insensitive' } },
        { projectName: { contains: search, mode: 'insensitive' } },
      ];
    }

    const total = await prisma.capexRequest.count({ where });
    const totalPages = Math.ceil(total / limitNum);

    const data = await prisma.capexRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (pageNum - 1) * limitNum,
      take: limitNum,
      include: {
        requester: { select: REQUESTER_SELECT },
        assignedEngineer: { select: REQUESTER_SELECT },
        kadepReviewer: { select: REQUESTER_SELECT },
        kadivReviewer: { select: REQUESTER_SELECT },
        linkedProject: { select: { id: true, name: true, harga: true, approval: true } },
      },
    });

    res.json({
      message: 'Capex requests retrieved successfully.',
      data,
      pagination: { totalData: total, totalPages, currentPage: pageNum, limit: limitNum },
    });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch capex requests', error: error.message });
  }
};

exports.getById = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const request = await prisma.capexRequest.findUnique({
      where: { id },
      include: {
        requester: { select: REQUESTER_SELECT },
        assignedEngineer: { select: REQUESTER_SELECT },
        kadepReviewer: { select: REQUESTER_SELECT },
        kadivReviewer: { select: REQUESTER_SELECT },
        // Include the full cost build-up (construction costs + unit prices) so
        // kadep/kadiv can review the engineer's work directly from this response,
        // regardless of whatever access rules the standalone /api/projects/:id
        // route applies (kadep/kadiv may not be the Project's owner).
        linkedProject: { include: { constructionCosts: true, unitPrices: true } },
        comments: { include: { author: { select: REQUESTER_SELECT } }, orderBy: { createdAt: 'asc' } },
        history: { include: { actor: { select: REQUESTER_SELECT } }, orderBy: { createdAt: 'asc' } },
      },
    });
    if (!request) return res.status(404).json({ message: 'Capex request not found' });
    if (!canAccessRequest(req.user, request)) return res.status(403).json({ message: 'Forbidden' });

    res.json({ message: 'Capex request retrieved successfully.', data: request });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch capex request', error: error.message });
  }
};

// ============================
// ENGINEERING REVIEW (kadep/admin): COMPLETE -> assign, INCOMPLETE -> return
// ============================

exports.review = async (req, res) => {
  try {
    if (!['kadep', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only kadep/admin can review requests' });
    }
    const id = parseInt(req.params.id);
    const { action, engineerId, note } = req.body; // action: 'ASSIGN' | 'RETURN'

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.capexRequest.findUnique({ where: { id } });
      if (!existing) throw Object.assign(new Error('Capex request not found'), { status: 404 });
      if (existing.status !== STATUS.SUBMITTED) {
        throw Object.assign(new Error(`Request must be in ${STATUS.SUBMITTED} status to review`), { status: 400 });
      }

      if (action === 'ASSIGN') {
        if (!engineerId) throw Object.assign(new Error('engineerId is required to assign'), { status: 400 });
        const engineer = await tx.user.findUnique({ where: { id: Number(engineerId) } });
        if (!engineer || engineer.role !== 'engineer') {
          throw Object.assign(new Error('engineerId must reference a user with role "engineer"'), { status: 400 });
        }
        const updated = await tx.capexRequest.update({
          where: { id },
          data: { status: STATUS.ASSIGNED, assignedEngineerId: engineer.id, kadepId: req.user.userId },
        });
        await addHistory(tx, id, 'ASSIGNED', existing.status, STATUS.ASSIGNED, req.user.userId, note || `Assigned to ${engineer.username}`);
        return { updated, notify: { userIds: [engineer.id, existing.requesterId], message: `Capex request ${existing.requestNo} is complete and assigned to ${engineer.username}.` } };
      }

      if (action === 'RETURN') {
        if (!note) throw Object.assign(new Error('note is required explaining what is incomplete'), { status: 400 });
        const updated = await tx.capexRequest.update({
          where: { id },
          data: { status: STATUS.RETURNED, returnNote: note, kadepId: req.user.userId },
        });
        await addHistory(tx, id, 'RETURNED', existing.status, STATUS.RETURNED, req.user.userId, note);
        return { updated, notify: { userIds: [existing.requesterId], message: `Capex request ${existing.requestNo} was returned: ${note}` } };
      }

      throw Object.assign(new Error('action must be "ASSIGN" or "RETURN"'), { status: 400 });
    });

    await notifyUsers({
      userIds: result.notify.userIds,
      requestId: id,
      type: result.updated.status === STATUS.RETURNED ? 'RETURNED' : 'ASSIGNED',
      message: result.notify.message,
      emailSubject: `[Capex Request ENERGIS] ${result.updated.requestNo} ${result.updated.status}`,
    });

    res.json({ message: 'Capex request reviewed successfully.', data: result.updated });
  } catch (error) {
    res.status(error.status || 400).json({ message: 'Failed to review capex request', error: error.message });
  }
};

// ============================
// RESUBMIT (requester, after RETURNED)
// ============================

exports.resubmit = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const editable = [
      'jenisPekerjaan', 'jenisPekerjaanLainnya', 'infrastruktur', 'projectName', 'scope',
      'projectScope', 'purposeOfEstimate', 'targetYear', 'priority', 'priorityReason',
      'infrastructureRequirement', 'projectInformation', 'location', 'targetCompletion',
      // legacy, kept for backward compatibility
      'volume', 'satuanVolume',
    ];

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.capexRequest.findUnique({ where: { id } });
      if (!existing) throw Object.assign(new Error('Capex request not found'), { status: 404 });
      if (existing.requesterId !== req.user.userId && req.user.role !== 'admin') {
        throw Object.assign(new Error('Only the requester can resubmit'), { status: 403 });
      }
      if (existing.status !== STATUS.RETURNED) {
        throw Object.assign(new Error(`Request must be in ${STATUS.RETURNED} status to resubmit`), { status: 400 });
      }

      const data = {};
      for (const k of editable) if (req.body[k] !== undefined) data[k] = req.body[k];
      if (data.volume !== undefined) data.volume = data.volume != null && data.volume !== '' ? Number(data.volume) : null;
      if (data.targetYear !== undefined) data.targetYear = data.targetYear != null && data.targetYear !== '' ? Number(data.targetYear) : null;
      if (data.targetCompletion !== undefined) data.targetCompletion = data.targetCompletion ? new Date(data.targetCompletion) : null;

      // Infrastructure Requirement is just stored as sent — the frontend
      // (capexInfrastructureFields.js) owns which fields exist/are mandatory
      // per infrastructure, matching the `infrastructureRequirement Json?` column.
      if (data.infrastructureRequirement !== undefined) {
        let requirement = data.infrastructureRequirement;
        if (typeof requirement === 'string' && requirement.trim()) {
          try { requirement = JSON.parse(requirement); } catch { throw Object.assign(new Error('infrastructureRequirement must be valid JSON'), { status: 400 }); }
        }
        data.infrastructureRequirement = requirement && typeof requirement === 'object' ? requirement : {};
      }

      const effectivePriority = data.priority || existing.priority || 'Normal';
      if (effectivePriority === 'Urgent') {
        const effectiveReason = data.priorityReason !== undefined ? data.priorityReason : existing.priorityReason;
        if (!String(effectiveReason || '').trim()) {
          throw Object.assign(new Error('priorityReason is required when priority is Urgent'), { status: 400 });
        }
      }

      if (req.files && req.files.length) {
        const newDocs = req.files.map((f) => mapDocument(f, req.user.userId));
        data.documents = [...(Array.isArray(existing.documents) ? existing.documents : []), ...newDocs];
      }

      data.status = STATUS.SUBMITTED;
      data.returnNote = null;

      const updated = await tx.capexRequest.update({ where: { id }, data });
      await addHistory(tx, id, 'RESUBMITTED', STATUS.RETURNED, STATUS.SUBMITTED, req.user.userId, null);
      return updated;
    });

    const kadepIds = await getUserIdsByRole('kadep');
    await notifyUsers({
      userIds: kadepIds,
      requestId: id,
      type: 'STATUS_CHANGE',
      message: `Capex Request ${result.requestNo} was resubmitted after being returned.`,
      emailSubject: `[Capex Request ENERGIS] ${result.requestNo} resubmitted`,
    });

    res.json({ message: 'Capex request resubmitted successfully.', data: result });
  } catch (error) {
    res.status(error.status || 400).json({ message: 'Failed to resubmit capex request', error: error.message });
  }
};

// ============================
// LINK PROJECT — the engineer picks an existing Project (id) to build the
// CAPEX/OPEX/Unit Price/Construction Cost numbers in. This is the Project
// that Kadep/Kadiv will actually review and, once fully approved, is
// published to the approved Projects library (GET /api/projects/library).
// ============================

const PROJECT_LINK_EDITABLE_STATUSES = [
  STATUS.ASSIGNED, STATUS.IN_PROGRESS, STATUS.INTERNAL_REVIEW, STATUS.KADEP_REJECTED, STATUS.KADIV_REJECTED,
];

exports.linkProject = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { projectId } = req.body;
    if (!projectId) return res.status(400).json({ message: 'projectId is required' });

    const existing = await prisma.capexRequest.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ message: 'Capex request not found' });
    if (existing.assignedEngineerId !== req.user.userId && req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only the assigned engineer or admin can link a project' });
    }
    if (!PROJECT_LINK_EDITABLE_STATUSES.includes(existing.status)) {
      return res.status(400).json({ message: `Project can only be linked while working (current status: ${existing.status})` });
    }

    const project = await prisma.project.findUnique({ where: { id: Number(projectId) } });
    if (!project) return res.status(404).json({ message: 'Project not found' });

    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.capexRequest.update({ where: { id }, data: { linkedProjectId: project.id } });
      await addHistory(tx, id, 'PROJECT_LINKED', existing.status, existing.status, req.user.userId, `Linked to project #${project.id} (${project.name})`);
      return u;
    });

    if (existing.kadepId) {
      await notifyUser({
        userId: existing.kadepId,
        requestId: id,
        type: 'STATUS_CHANGE',
        message: `Capex Request ${existing.requestNo} was linked to project "${project.name}".`,
        emailSubject: `[Capex Request ENERGIS] ${existing.requestNo} project linked`,
      });
    }

    res.json({ message: 'Project linked successfully.', data: updated });
  } catch (error) {
    res.status(400).json({ message: 'Failed to link project', error: error.message });
  }
};

// ============================
// REASSIGN ENGINEER (admin only) — change the assigned engineer at any
// working stage, e.g. if the original engineer is unavailable.
// ============================

exports.reassignEngineer = async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ message: 'Only admin can reassign the engineer' });
    }
    const id = parseInt(req.params.id);
    const { engineerId, note } = req.body;
    if (!engineerId) return res.status(400).json({ message: 'engineerId is required' });

    const existing = await prisma.capexRequest.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ message: 'Capex request not found' });
    if ([STATUS.ARCHIVED].includes(existing.status)) {
      return res.status(400).json({ message: 'Cannot reassign an archived request' });
    }

    const engineer = await prisma.user.findUnique({ where: { id: Number(engineerId) } });
    if (!engineer || engineer.role !== 'engineer') {
      return res.status(400).json({ message: 'engineerId must reference a user with role "engineer"' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const u = await tx.capexRequest.update({
        where: { id },
        data: { assignedEngineerId: engineer.id, ...(existing.status === STATUS.SUBMITTED ? { status: STATUS.ASSIGNED } : {}) },
      });
      await addHistory(tx, id, 'REASSIGNED', existing.status, u.status, req.user.userId, note || `Reassigned to ${engineer.username}`);
      return u;
    });

    await notifyUsers({
      userIds: [engineer.id, existing.requesterId, existing.assignedEngineerId],
      requestId: id,
      type: 'ASSIGNED',
      message: `Capex Request ${existing.requestNo} was reassigned to ${engineer.username}.`,
      emailSubject: `[Capex Request ENERGIS] ${existing.requestNo} reassigned`,
    });

    res.json({ message: 'Engineer reassigned successfully.', data: updated });
  } catch (error) {
    res.status(400).json({ message: 'Failed to reassign engineer', error: error.message });
  }
};

// ============================
// ENGINEER PROGRESS (assigned engineer/admin)
// ============================

const PROGRESS_TRANSITIONS = {
  START: { from: [STATUS.ASSIGNED, STATUS.KADEP_REJECTED, STATUS.KADIV_REJECTED], to: STATUS.IN_PROGRESS },
  INTERNAL_REVIEW: { from: [STATUS.IN_PROGRESS], to: STATUS.INTERNAL_REVIEW },
  SUBMIT_TO_KADEP: { from: [STATUS.INTERNAL_REVIEW], to: STATUS.SUBMITTED_TO_KADEP },
};

exports.updateProgress = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { action, note } = req.body;
    const transition = PROGRESS_TRANSITIONS[action];
    if (!transition) {
      return res.status(400).json({ message: `action must be one of: ${Object.keys(PROGRESS_TRANSITIONS).join(', ')}` });
    }

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.capexRequest.findUnique({ where: { id } });
      if (!existing) throw Object.assign(new Error('Capex request not found'), { status: 404 });
      if (existing.assignedEngineerId !== req.user.userId && req.user.role !== 'admin') {
        throw Object.assign(new Error('Only the assigned engineer can update progress'), { status: 403 });
      }
      if (!transition.from.includes(existing.status)) {
        throw Object.assign(new Error(`action "${action}" is not valid from status ${existing.status}`), { status: 400 });
      }
      if (action === 'SUBMIT_TO_KADEP' && !existing.linkedProjectId) {
        throw Object.assign(new Error('Link a project (linkedProjectId) before submitting for Kadep approval'), { status: 400 });
      }

      const updated = await tx.capexRequest.update({ where: { id }, data: { status: transition.to } });
      await addHistory(tx, id, `PROGRESS_${action}`, existing.status, transition.to, req.user.userId, note || null);
      return { existing, updated };
    });

    if (result.updated.status === STATUS.SUBMITTED_TO_KADEP) {
      const kadepIds = await getUserIdsByRole('kadep');
      await notifyUsers({
        userIds: kadepIds,
        requestId: id,
        type: 'STATUS_CHANGE',
        message: `Capex Request ${result.updated.requestNo} was submitted for Kadep approval.`,
        emailSubject: `[Capex Request ENERGIS] ${result.updated.requestNo} awaiting Kadep approval`,
      });
    } else {
      await notifyUser({
        userId: result.existing.requesterId,
        requestId: id,
        type: 'STATUS_CHANGE',
        message: `Capex Request ${result.updated.requestNo} progress updated to ${result.updated.status}.`,
        emailSubject: `[Capex Request ENERGIS] ${result.updated.requestNo} update`,
      });
    }

    res.json({ message: 'Progress updated successfully.', data: result.updated });
  } catch (error) {
    res.status(error.status || 400).json({ message: 'Failed to update progress', error: error.message });
  }
};

// ============================
// KADEP DECISION
// ============================

exports.kadepDecision = async (req, res) => {
  try {
    if (!['kadep', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only kadep/admin can decide at this stage' });
    }
    const id = parseInt(req.params.id);
    const { decision, note } = req.body; // 'APPROVE' | 'REJECT'
    if (!['APPROVE', 'REJECT'].includes(decision)) {
      return res.status(400).json({ message: 'decision must be "APPROVE" or "REJECT"' });
    }
    if (decision === 'REJECT' && !note) {
      return res.status(400).json({ message: 'note is required when rejecting' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.capexRequest.findUnique({ where: { id } });
      if (!existing) throw Object.assign(new Error('Capex request not found'), { status: 404 });
      if (existing.status !== STATUS.SUBMITTED_TO_KADEP) {
        throw Object.assign(new Error(`Request must be in ${STATUS.SUBMITTED_TO_KADEP} status`), { status: 400 });
      }

      const nextStatus = decision === 'APPROVE' ? STATUS.SUBMITTED_TO_KADIV : STATUS.KADEP_REJECTED;
      const updated = await tx.capexRequest.update({
        where: { id },
        data: { status: nextStatus, kadepId: req.user.userId, kadepNote: note || null, kadepDecisionAt: new Date() },
      });
      await addHistory(tx, id, `KADEP_${decision}`, existing.status, nextStatus, req.user.userId, note || null);
      return { existing, updated };
    });

    if (result.updated.status === STATUS.SUBMITTED_TO_KADIV) {
      const kadivIds = await getUserIdsByRole('kadiv');
      await notifyUsers({
        userIds: [...kadivIds, result.existing.requesterId, result.existing.assignedEngineerId],
        requestId: id,
        type: 'KADEP_DECISION',
        message: `Capex Request ${result.updated.requestNo} was approved by Kadep and is now awaiting Kadiv approval.`,
        emailSubject: `[Capex Request ENERGIS] ${result.updated.requestNo} approved by Kadep`,
      });
    } else {
      await notifyUsers({
        userIds: interestedPartyIds(result.existing, null),
        requestId: id,
        type: 'KADEP_DECISION',
        message: `Capex Request ${result.updated.requestNo} was rejected by Kadep: ${note}`,
        emailSubject: `[Capex Request ENERGIS] ${result.updated.requestNo} rejected by Kadep`,
      });
    }

    res.json({ message: 'Kadep decision recorded successfully.', data: result.updated });
  } catch (error) {
    res.status(error.status || 400).json({ message: 'Failed to record Kadep decision', error: error.message });
  }
};

// ============================
// KADIV DECISION
// ============================

exports.kadivDecision = async (req, res) => {
  try {
    if (!['kadiv', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only kadiv/admin can decide at this stage' });
    }
    const id = parseInt(req.params.id);
    const { decision, note } = req.body; // 'APPROVE' | 'REJECT'
    if (!['APPROVE', 'REJECT'].includes(decision)) {
      return res.status(400).json({ message: 'decision must be "APPROVE" or "REJECT"' });
    }
    if (decision === 'REJECT' && !note) {
      return res.status(400).json({ message: 'note is required when rejecting' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.capexRequest.findUnique({ where: { id } });
      if (!existing) throw Object.assign(new Error('Capex request not found'), { status: 404 });
      if (existing.status !== STATUS.SUBMITTED_TO_KADIV) {
        throw Object.assign(new Error(`Request must be in ${STATUS.SUBMITTED_TO_KADIV} status`), { status: 400 });
      }

      const nextStatus = decision === 'APPROVE' ? STATUS.FINAL_APPROVED : STATUS.KADIV_REJECTED;
      const updated = await tx.capexRequest.update({
        where: { id },
        data: { status: nextStatus, kadivId: req.user.userId, kadivNote: note || null, kadivDecisionAt: new Date() },
      });
      await addHistory(tx, id, `KADIV_${decision}`, existing.status, nextStatus, req.user.userId, note || null);

      // Final approval publishes the linked Project straight to the approved library
      // (GET /api/projects/library) — no separate publish step needed.
      if (nextStatus === STATUS.FINAL_APPROVED && existing.linkedProjectId) {
        await tx.project.update({ where: { id: existing.linkedProjectId }, data: { approval: true } });
      }

      return { existing, updated };
    });

    const label = result.updated.status === STATUS.FINAL_APPROVED ? 'FINAL APPROVED' : `rejected by Kadiv: ${note}`;
    await notifyUsers({
      userIds: interestedPartyIds(result.existing, null),
      requestId: id,
      type: 'KADIV_DECISION',
      message: `Capex Request ${result.updated.requestNo} is ${label}.`,
      emailSubject: `[Capex Request ENERGIS] ${result.updated.requestNo} ${result.updated.status}`,
    });

    res.json({ message: 'Kadiv decision recorded successfully.', data: result.updated });
  } catch (error) {
    res.status(error.status || 400).json({ message: 'Failed to record Kadiv decision', error: error.message });
  }
};

// ============================
// ARCHIVE (CAPEX/OPEX report -> Library/Archive)
// ============================

exports.archive = async (req, res) => {
  try {
    if (!['kadiv', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Only kadiv/admin can archive a request' });
    }
    const id = parseInt(req.params.id);
    // Optional: admin may override/attach a different project at archive time.
    // Normally the project was already linked by the engineer and published
    // to the library when Kadiv approved (see kadivDecision above).
    const { linkedProjectId } = req.body;

    const existing = await prisma.capexRequest.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ message: 'Capex request not found' });
    if (existing.status !== STATUS.FINAL_APPROVED) {
      return res.status(400).json({ message: `Request must be in ${STATUS.FINAL_APPROVED} status to archive` });
    }

    const updated = await prisma.$transaction(async (tx) => {
      if (linkedProjectId) {
        await tx.project.update({ where: { id: Number(linkedProjectId) }, data: { approval: true } });
      }
      const u = await tx.capexRequest.update({
        where: { id },
        data: {
          status: STATUS.ARCHIVED,
          // keep the already-linked project unless admin explicitly overrides it
          ...(linkedProjectId ? { linkedProjectId: Number(linkedProjectId) } : {}),
        },
      });
      await addHistory(tx, id, 'ARCHIVED', existing.status, STATUS.ARCHIVED, req.user.userId, null);
      return u;
    });

    await notifyUser({
      userId: existing.requesterId,
      requestId: id,
      type: 'STATUS_CHANGE',
      message: `Capex Request ${updated.requestNo} report has been archived to the library.`,
      emailSubject: `[Capex Request ENERGIS] ${updated.requestNo} archived`,
    });

    res.json({ message: 'Capex request archived successfully.', data: updated });
  } catch (error) {
    res.status(400).json({ message: 'Failed to archive capex request', error: error.message });
  }
};

// ============================
// COMMENTS (communication log, kept per request)
// ============================

exports.addComment = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { message } = req.body;
    if (!message || !message.trim()) return res.status(400).json({ message: 'message is required' });

    const request = await prisma.capexRequest.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Capex request not found' });
    if (!canAccessRequest(req.user, request)) return res.status(403).json({ message: 'Forbidden' });

    const comment = await prisma.capexRequestComment.create({
      data: { requestId: id, authorId: req.user.userId, message: message.trim() },
      include: { author: { select: REQUESTER_SELECT } },
    });

    await notifyUsers({
      userIds: interestedPartyIds(request, req.user.userId),
      requestId: id,
      type: 'COMMENT',
      message: `New comment on Capex Request ${request.requestNo}: ${message.trim().slice(0, 140)}`,
      emailSubject: `[Capex Request ENERGIS] New comment on ${request.requestNo}`,
      // Comments can be frequent (back-and-forth discussion) — keep this to an
      // in-app notification only so people's inboxes don't get flooded. All the
      // other workflow events (status changes, assignments, decisions) still email.
      sendEmail: false,
    });

    res.status(201).json({ message: 'Comment added successfully.', data: comment });
  } catch (error) {
    res.status(400).json({ message: 'Failed to add comment', error: error.message });
  }
};

exports.getComments = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const request = await prisma.capexRequest.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Capex request not found' });
    if (!canAccessRequest(req.user, request)) return res.status(403).json({ message: 'Forbidden' });

    const comments = await prisma.capexRequestComment.findMany({
      where: { requestId: id },
      include: { author: { select: REQUESTER_SELECT } },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ message: 'Comments retrieved successfully.', data: comments });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch comments', error: error.message });
  }
};

// ============================
// HISTORY (approval / progress tracking)
// ============================

exports.getHistory = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const request = await prisma.capexRequest.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Capex request not found' });
    if (!canAccessRequest(req.user, request)) return res.status(403).json({ message: 'Forbidden' });

    const history = await prisma.capexRequestHistory.findMany({
      where: { requestId: id },
      include: { actor: { select: REQUESTER_SELECT } },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ message: 'History retrieved successfully.', data: history });
  } catch (error) {
    res.status(500).json({ message: 'Failed to fetch history', error: error.message });
  }
};

// ============================
// SUPPORTING DOCUMENTS
// ============================

exports.addDocuments = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const request = await prisma.capexRequest.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Capex request not found' });
    if (!canAccessRequest(req.user, request)) return res.status(403).json({ message: 'Forbidden' });
    if (!req.files || !req.files.length) return res.status(400).json({ message: 'No files uploaded' });

    const newDocs = req.files.map((f) => mapDocument(f, req.user.userId));
    const documents = [...(Array.isArray(request.documents) ? request.documents : []), ...newDocs];
    const updated = await prisma.capexRequest.update({ where: { id }, data: { documents } });

    res.json({ message: 'Documents added successfully.', data: updated });
  } catch (error) {
    res.status(400).json({ message: 'Failed to add documents', error: error.message });
  }
};

exports.removeDocument = async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { fileName } = req.params;
    const request = await prisma.capexRequest.findUnique({ where: { id } });
    if (!request) return res.status(404).json({ message: 'Capex request not found' });

    const isOwnerOrAdmin = req.user.role === 'admin' || request.requesterId === req.user.userId;
    if (!isOwnerOrAdmin) return res.status(403).json({ message: 'Forbidden' });

    const documents = (Array.isArray(request.documents) ? request.documents : []).filter((d) => d.fileName !== fileName);
    const updated = await prisma.capexRequest.update({ where: { id }, data: { documents } });

    const fs = require('fs');
    const path = require('path');
    fs.unlink(path.join(__dirname, '..', 'uploads', 'capex-requests', fileName), (err) => {
      if (err && err.code !== 'ENOENT') console.error('[CapexRequest] removeDocument unlink error:', err.message);
    });

    res.json({ message: 'Document removed successfully.', data: updated });
  } catch (error) {
    res.status(400).json({ message: 'Failed to remove document', error: error.message });
  }
};
