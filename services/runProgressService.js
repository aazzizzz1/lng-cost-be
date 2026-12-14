const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');

const jobContext = new AsyncLocalStorage();
const jobs = new Map();

const MAX_JOBS = 40;
const FINISHED_JOB_TTL_MS = 60 * 60 * 1000; // 60 minutes

function findRunningJobByRunKey(runKey) {
  if (!runKey) return null;
  for (const job of jobs.values()) {
    if (job.runKey === runKey && job.status === 'running') {
      return job;
    }
  }
  return null;
}

function cleanupExpiredJobs() {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (job.finishedAt && now - job.finishedAt > FINISHED_JOB_TTL_MS) {
      jobs.delete(id);
    }
  }
  if (jobs.size > MAX_JOBS) {
    const entries = [...jobs.entries()].sort((a, b) => a[1].startedAt - b[1].startedAt);
    while (jobs.size > MAX_JOBS && entries.length > 0) {
      const [oldestId, oldestJob] = entries.shift();
      if (oldestJob.status !== 'running') {
        jobs.delete(oldestId);
      }
    }
  }
}

/**
 * Create a new tracked optimization job entry.
 */
function createJob({ runKey = null, meta = {} } = {}) {
  cleanupExpiredJobs();
  const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
  const now = Date.now();
  const job = {
    jobId,
    runKey,
    meta,
    status: 'running',
    stage: 'init',
    percent: 2,
    message: 'Mempersiapkan data skenario & parameter...',
    detail: '',
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    data: null,
    error: null,
    statusCode: null,
  };
  jobs.set(jobId, job);
  return job;
}

/**
 * Execute fn inside the AsyncLocalStorage context of the given job so nested
 * engine/controller/spatial calls can report progress without signature churn.
 */
function runWithProgressJob(job, fn) {
  return jobContext.run(job, fn);
}

/**
 * Update progress of the currently active async job (no-op if synchronous run).
 */
function updateJobProgress({ stage, percent, message, detail, forcePercent = false } = {}) {
  const job = jobContext.getStore();
  if (!job || job.status !== 'running') return;

  if (stage !== undefined) job.stage = stage;
  if (typeof percent === 'number' && !Number.isNaN(percent)) {
    const clamped = Math.max(0, Math.min(99, Math.round(percent)));
    job.percent = forcePercent ? clamped : Math.max(job.percent, clamped);
  }
  if (message !== undefined) job.message = message;
  if (detail !== undefined) job.detail = detail;
  job.updatedAt = Date.now();
}

/**
 * Mark job completed and attach response payload.
 */
function completeJob(jobOrId, data) {
  const job = typeof jobOrId === 'string' ? jobs.get(jobOrId) : jobOrId;
  if (!job) return;
  job.status = 'completed';
  job.stage = 'done';
  job.percent = 100;
  job.message = 'Selesai! Memuat hasil ke layar...';
  job.data = data;
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
}

/**
 * Mark job failed and store serializable error payload.
 */
function failJob(jobOrId, errorPayload, statusCode = 500) {
  const job = typeof jobOrId === 'string' ? jobs.get(jobOrId) : jobOrId;
  if (!job) return;
  job.status = 'failed';
  job.stage = 'error';
  job.statusCode = statusCode;
  job.error = errorPayload;
  job.message = errorPayload?.error || errorPayload?.message || 'Terjadi kesalahan saat memproses skenario';
  job.finishedAt = Date.now();
  job.updatedAt = job.finishedAt;
}

/**
 * Retrieve public job snapshot for polling endpoint.
 */
function getJobSnapshot(jobId) {
  const job = jobs.get(jobId);
  if (!job) return null;
  const now = Date.now();
  return {
    jobId: job.jobId,
    runKey: job.runKey,
    status: job.status,
    stage: job.stage,
    percent: job.percent,
    message: job.message,
    detail: job.detail,
    elapsedMs: (job.finishedAt || now) - job.startedAt,
    startedAt: job.startedAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    statusCode: job.statusCode,
    ...(job.status === 'completed' ? { data: job.data } : {}),
    ...(job.status === 'failed' ? { error: job.error } : {}),
  };
}

module.exports = {
  createJob,
  findRunningJobByRunKey,
  runWithProgressJob,
  updateJobProgress,
  completeJob,
  failJob,
  getJobSnapshot,
};
