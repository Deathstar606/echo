const AppError = require('../utils/AppError');
const { findBusinessOrThrow } = require('./businessController');
const {
  listWorkspaceRules,
  createWorkspaceRule,
  updateWorkspaceRule,
  deleteWorkspaceRule,
} = require('../services/rules/workspaceRulesService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveVerifiedWorkspaceId(req) {
  const workspaceId = String(
    req.params?.workspaceId || req.params?.businessId || ''
  ).trim();
  if (!workspaceId || !UUID_RE.test(workspaceId)) {
    throw new AppError('Valid workspaceId UUID parameter is required.', 400);
  }
  const requestUserId =
    req.headers['x-user-id'] ||
    req.query?.userId ||
    req.query?.user_id ||
    req.body?.userId ||
    req.body?.user_id ||
    null;
  await findBusinessOrThrow(workspaceId, requestUserId);
  return workspaceId;
}

/**
 * GET /api/workspaces/:workspaceId/rules
 * GET /api/businesses/:businessId/rules
 */
async function listRules(req, res, next) {
  try {
    const workspaceId = await resolveVerifiedWorkspaceId(req);
    const activeOnly =
      req.query?.activeOnly === 'true' || req.query?.active_only === 'true';
    const rules = await listWorkspaceRules(workspaceId, { activeOnly });
    return res.status(200).json({
      status: 'ok',
      workspace_id: workspaceId,
      rules,
      count: rules.length,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/workspaces/:workspaceId/rules
 * POST /api/businesses/:businessId/rules
 */
async function createRule(req, res, next) {
  try {
    const workspaceId = await resolveVerifiedWorkspaceId(req);
    const rule = await createWorkspaceRule(workspaceId, req.body || {});
    return res.status(201).json({
      status: 'ok',
      workspace_id: workspaceId,
      rule,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * PATCH /api/workspaces/:workspaceId/rules/:ruleId
 * PATCH /api/businesses/:businessId/rules/:ruleId
 */
async function updateRule(req, res, next) {
  try {
    const workspaceId = await resolveVerifiedWorkspaceId(req);
    const rule = await updateWorkspaceRule(
      workspaceId,
      req.params?.ruleId,
      req.body || {}
    );
    return res.status(200).json({
      status: 'ok',
      workspace_id: workspaceId,
      rule,
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * DELETE /api/workspaces/:workspaceId/rules/:ruleId
 * DELETE /api/businesses/:businessId/rules/:ruleId
 */
async function deleteRule(req, res, next) {
  try {
    const workspaceId = await resolveVerifiedWorkspaceId(req);
    const result = await deleteWorkspaceRule(workspaceId, req.params?.ruleId);
    return res.status(200).json({
      status: 'ok',
      workspace_id: workspaceId,
      ...result,
    });
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  listRules,
  createRule,
  updateRule,
  deleteRule,
};
