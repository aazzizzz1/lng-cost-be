'use strict';
const prisma = require('../../config/db');
const S = require('./siteData');

const CONFIG_ID = 'layered-supplychain';
const REQUIRED_KEYS = Object.keys(S.DEFAULT_CONFIG);
const configError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

function mergeDefaults(defaults, saved) {
  if (Array.isArray(defaults)) return Array.isArray(saved) ? saved : defaults;
  if (defaults && typeof defaults === 'object') {
    const result = { ...defaults };
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [key, value] of Object.entries(saved)) result[key] = key in defaults ? mergeDefaults(defaults[key], value) : value;
    }
    return result;
  }
  return saved === undefined ? defaults : saved;
}

function validateShape(template, value, path) {
  if (Array.isArray(template)) {
    if (!Array.isArray(value)) throw configError(`${path} must be an array`);
    if (template.length && value.some((item) => item == null || typeof item !== typeof template[0])) throw configError(`${path} contains an invalid item`);
    if (template.length && typeof template[0] === 'object') value.forEach((item, i) => validateShape(template[0], item, `${path}[${i}]`));
    return;
  }
  if (template && typeof template === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw configError(`${path} must be an object`);
    for (const key of Object.keys(template)) {
      if (!(key in value)) throw configError(`${path}.${key} is required`);
      validateShape(template[key], value[key], `${path}.${key}`);
    }
    return;
  }
  if (typeof value !== typeof template || (typeof value === 'number' && !Number.isFinite(value))) {
    throw configError(`${path} must be ${typeof template}`);
  }
}

function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw configError('config must be a JSON object');
  const missing = REQUIRED_KEYS.filter((key) => !(key in config));
  if (missing.length) throw configError(`Missing config sections: ${missing.join(', ')}`);
  validateShape(S.DEFAULT_CONFIG, config, 'config');
  if (!Array.isArray(config.SITE_LEVELS) || config.SITE_LEVELS.length !== 7) throw configError('SITE_LEVELS must contain MS0 through MS6');
  const levelIds = config.SITE_LEVELS.map((x) => x?.id);
  if (new Set(levelIds).size !== 7 || !['MS0', 'MS1', 'MS2', 'MS3', 'MS4', 'MS5', 'MS6'].every((id) => levelIds.includes(id))) {
    throw configError('SITE_LEVELS must have unique IDs MS0 through MS6');
  }
  for (const level of config.SITE_LEVELS) {
    for (const key of ['W', 'Hs', 'C', 'T', 'L', 'D', 'E', 'G', 'capexX', 'opexX']) {
      if (!Number.isFinite(level[key])) throw configError(`SITE_LEVELS.${level.id}.${key} must be a finite number`);
    }
    if (level.D <= 0 || level.L < 0 || level.capexX <= 0 || level.opexX <= 0) throw configError(`Invalid engineering values for ${level.id}`);
  }
  for (const key of ['OFFSHORE_PIPE_CURVE', 'ONSHORE_PIPE_CURVE']) {
    if (!Array.isArray(config[key]) || config[key].length < 2 || config[key].some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite) || p.some((v) => v <= 0))) {
      throw configError(`${key} must contain at least two positive [length, unitCost] pairs`);
    }
  }
  if (!Array.isArray(config.RC_DEFS) || config.RC_DEFS.length !== 4 || !config.RC_DEFS.every((rc) => rc?.id && rc.name && ['LNGC', 'FSRU'].includes(rc.receiver) && ['trestle', 'offshore'].includes(rc.access))) {
    throw configError('RC_DEFS must contain four valid receiving terminal configurations');
  }
  if (!Array.isArray(config.CLASSIFICATION?.weights) || config.CLASSIFICATION.weights.length !== 5 ||
      !Array.isArray(config.CLASSIFICATION?.featureScale) || config.CLASSIFICATION.featureScale.length !== 5 ||
      [...config.CLASSIFICATION.weights, ...config.CLASSIFICATION.featureScale].some((v) => !Number.isFinite(v) || v <= 0)) {
    throw configError('CLASSIFICATION weights and featureScale must contain five positive numbers');
  }
  const finance = config.ASSUMPTIONS?.finance;
  if (!finance || !Number.isFinite(finance.rate) || finance.rate <= 0 || !Number.isFinite(finance.years) || finance.years <= 0) {
    throw configError('ASSUMPTIONS.finance requires a positive rate and years');
  }
  const bands = config.ASSUMPTIONS?.jetty?.lngcCostBands;
  if (!Array.isArray(bands) || (bands.length && !bands.every((x) => x.type && Number.isFinite(x.minCapacityM3) && Number.isFinite(x.maxCapacityM3) && Number.isFinite(x.capexUsd) && x.capexUsd > 0))) {
    throw configError('ASSUMPTIONS.jetty.lngcCostBands contains invalid capacity or CAPEX values');
  }
  const fsruCosts = config.ASSUMPTIONS?.jetty?.fsruModuleCosts;
  if (!Array.isArray(fsruCosts) || (fsruCosts.length && !fsruCosts.every((x) => x.sizeClass && Number.isFinite(x.minStorageM3) && Number.isFinite(x.maxStorageM3) && Number.isFinite(x.capexUsd) && x.capexUsd > 0))) {
    throw configError('ASSUMPTIONS.jetty.fsruModuleCosts contains invalid storage or CAPEX values');
  }
  const anchor = config.ASSUMPTIONS?.jetty?.marineOpexAnchor;
  if (anchor && (![anchor.opexUsdYr, anchor.capexUsd, anchor.exponent].every(Number.isFinite) || anchor.opexUsdYr < 0 || anchor.capexUsd <= 0 || anchor.exponent <= 0)) {
    throw configError('ASSUMPTIONS.jetty.marineOpexAnchor is invalid');
  }
  const fsru = config.ASSUMPTIONS?.fsru;
  if (!fsru || !['compare_own_and_charter', 'charter_only', 'own_only'].includes(fsru.costMode) ||
      !Number.isFinite(fsru.costBasisYear) || !Number.isInteger(fsru.costBasisYear) ||
      !Number.isFinite(fsru.refStorageM3) || fsru.refStorageM3 <= 0 ||
      !Number.isFinite(fsru.refCapexUSD) || fsru.refCapexUSD <= 0 ||
      !Number.isFinite(fsru.tcUsdPerDayRef) || fsru.tcUsdPerDayRef <= 0 ||
      !Number.isFinite(fsru.opexFrac) || fsru.opexFrac < 0) {
    throw configError('ASSUMPTIONS.fsru cost mode, basis year, and screening costs are invalid');
  }
  const dredging = config.ASSUMPTIONS?.dredging;
  if (!dredging || !Number.isFinite(dredging.opexFrac) || dredging.opexFrac < 0 ||
      !Number.isFinite(dredging.widthM) || dredging.widthM <= 0 || !Number.isFinite(dredging.usdPerM3) || dredging.usdPerM3 < 0) {
    throw configError('ASSUMPTIONS.dredging contains invalid cost or OPEX values');
  }
  return JSON.parse(JSON.stringify(config));
}

async function getConfigSnapshot(db = prisma) {
  const rows = await db.$queryRaw`
    SELECT "config", "version", "updatedAt"
    FROM "LayeredSupplyChainConfig"
    WHERE "id" = ${CONFIG_ID}
    LIMIT 1
  `;
  const row = rows[0];
  if (!row) throw configError('Layered supply-chain config is not initialized. Run `npm run seed:layered-config` first.', 503);
  return { config: validateConfig(mergeDefaults(S.DEFAULT_CONFIG, row.config)), version: row.version, updatedAt: row.updatedAt };
}

async function saveConfig(config, updatedBy, expectedVersion, db = prisma) {
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw configError('expectedVersion is required and must be a positive integer');
  const valid = validateConfig(config);
  const count = await db.$executeRaw`
    UPDATE "LayeredSupplyChainConfig"
    SET "config" = ${JSON.stringify(valid)}::jsonb,
        "version" = "version" + 1,
        "updatedBy" = ${Number.isInteger(updatedBy) ? updatedBy : null},
        "updatedAt" = NOW()
    WHERE "id" = ${CONFIG_ID} AND "version" = ${expectedVersion}
  `;
  if (count !== 1) throw configError('Config version changed or is not initialized; reload it and retry.', 409);
  return getConfigSnapshot(db);
}

async function initializeConfig() {
  await prisma.$executeRaw`
    INSERT INTO "LayeredSupplyChainConfig" ("id", "version", "config", "updatedAt")
    VALUES (${CONFIG_ID}, 1, ${JSON.stringify(S.DEFAULT_CONFIG)}::jsonb, NOW())
    ON CONFLICT ("id") DO NOTHING
  `;
  return getConfigSnapshot();
}

module.exports = { CONFIG_ID, validateConfig, getConfigSnapshot, saveConfig, initializeConfig };
