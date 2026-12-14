/**
 * Safe Prisma persistence helpers by `runKey` (and custom unique key).
 *
 * Avoids Prisma `upsert` payload doubling AND automatically splits large JSONB
 * columns across sequential single-column `update` statements whenever the
 * combined request approaches PostgreSQL's 16 MB `PortalContext` / IPC limit.
 */

const SPLIT_SAVE_COMBINED_LIMIT_BYTES = 3 * 1024 * 1024; // 3 MB combined threshold
const SPLIT_SAVE_FIELD_LIMIT_BYTES = 1 * 1024 * 1024; // Split any field >= 1 MB when total > 3 MB
const LARGE_JSON_FIELDS = ['results', 'report', 'topResult', 'params', 'checkpointPayload'];
const TRANSIENT_PRISMA_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024']);

function isTransientPrismaError(err) {
  if (!err) return false;
  if (TRANSIENT_PRISMA_CODES.has(err.code)) return true;
  const msg = String(err.message || '');
  return /Can't reach database server|Timed out fetching a new connection|Server has closed the connection|Connection reset|ECONNRESET|ETIMEDOUT/i.test(msg);
}

/**
 * Retry transient PostgreSQL/Prisma connection or pool timeout errors with exponential backoff.
 */
async function withPrismaRetry(opFn, { retries = 3, baseDelayMs = 250, label = 'Prisma query' } = {}) {
  let attempt = 0;
  while (true) {
    try {
      return await opFn();
    } catch (err) {
      attempt += 1;
      if (attempt > retries || !isTransientPrismaError(err)) {
        throw err;
      }
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      console.warn(`[PrismaRetry] ${label} transient error (${err.code || 'NET'}), retry ${attempt}/${retries} in ${delayMs}ms...`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

function estimateJsonBytes(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === 'string') return Buffer.byteLength(val);
  try {
    return Buffer.byteLength(JSON.stringify(val));
  } catch {
    return 0;
  }
}

/**
 * Save or update a record by `whereKey` (default `'runKey'`) without `upsert` doubling,
 * splitting oversized JSON columns into separate `update` queries when needed so
 * PostgreSQL's 16 MB `PortalContext` memory context is never exceeded.
 */
async function saveByRunKey(
  delegate,
  runKey,
  data,
  {
    keyField = 'runKey',
    requiredJsonFallbacks = {},
    splitCombinedLimitBytes = SPLIT_SAVE_COMBINED_LIMIT_BYTES,
    splitFieldLimitBytes = SPLIT_SAVE_FIELD_LIMIT_BYTES,
  } = {}
) {
  const where = { [keyField]: runKey };
  const existing = await withPrismaRetry(
    () => delegate.findUnique({ where, select: { id: true } }),
    { label: 'saveByRunKey.findUnique' }
  );

  let totalBytes = 0;
  const fieldSizes = {};
  for (const field of LARGE_JSON_FIELDS) {
    if (data[field] !== undefined && data[field] !== null) {
      const sz = estimateJsonBytes(data[field]);
      fieldSizes[field] = sz;
      totalBytes += sz;
    }
  }

  const shouldSplit = totalBytes > splitCombinedLimitBytes;
  if (!shouldSplit) {
    if (existing) {
      return withPrismaRetry(() => delegate.update({ where, data }), { label: 'saveByRunKey.update' });
    }
    try {
      return await withPrismaRetry(
        () => delegate.create({ data: { [keyField]: runKey, ...data } }),
        { label: 'saveByRunKey.create' }
      );
    } catch (err) {
      if (err?.code === 'P2002') {
        return withPrismaRetry(() => delegate.update({ where, data }), { label: 'saveByRunKey.updateAfterP2002' });
      }
      throw err;
    }
  }

  // Split mode: persist light scalar fields first, then write each large JSON field separately
  const deferredFields = [];
  const baseData = {};
  for (const [k, v] of Object.entries(data)) {
    if (
      LARGE_JSON_FIELDS.includes(k) &&
      v !== undefined &&
      v !== null &&
      (fieldSizes[k] || 0) >= splitFieldLimitBytes
    ) {
      deferredFields.push(k);
    } else if (v !== undefined) {
      baseData[k] = v;
    }
  }

  // Fallback if all present fields were small individually yet summed > threshold: defer largest fields after #1
  if (deferredFields.length === 0) {
    const ranked = Object.entries(fieldSizes).sort((a, b) => b[1] - a[1]);
    for (const [k] of ranked.slice(0, Math.max(1, ranked.length - 1))) {
      deferredFields.push(k);
      delete baseData[k];
    }
  }

  let savedRecord;
  if (existing) {
    savedRecord = Object.keys(baseData).length > 0
      ? await withPrismaRetry(() => delegate.update({ where, data: baseData }), { label: 'saveByRunKey.splitBaseUpdate' })
      : existing;
  } else {
    const createPayload = { [keyField]: runKey, ...baseData };
    for (const df of deferredFields) {
      if (Object.prototype.hasOwnProperty.call(requiredJsonFallbacks, df)) {
        createPayload[df] = requiredJsonFallbacks[df];
      }
    }
    try {
      savedRecord = await withPrismaRetry(() => delegate.create({ data: createPayload }), { label: 'saveByRunKey.splitCreate' });
    } catch (err) {
      if (err?.code === 'P2002') {
        savedRecord = Object.keys(baseData).length > 0
          ? await withPrismaRetry(() => delegate.update({ where, data: baseData }), { label: 'saveByRunKey.splitUpdateAfterP2002' })
          : await withPrismaRetry(() => delegate.findUnique({ where, select: { id: true } }), { label: 'saveByRunKey.splitFindAfterP2002' });
      } else {
        throw err;
      }
    }
  }

  for (const field of deferredFields) {
    savedRecord = await withPrismaRetry(
      () => delegate.update({ where, data: { [field]: data[field] } }),
      { label: `saveByRunKey.splitField.${field}` }
    );
  }

  return savedRecord;
}

module.exports = {
  saveByRunKey,
  withPrismaRetry,
  isTransientPrismaError,
  estimateJsonBytes,
  SPLIT_SAVE_COMBINED_LIMIT_BYTES,
  SPLIT_SAVE_FIELD_LIMIT_BYTES,
};
