const {
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
} = require('../engine');
const { clearWorkflowStoreGlobal } = require('./socraticWorkflowStore');
const { getDispatchedWorkspaceEmails } = require('../comms/emailService');

/**
 * Compatibility facade preserving public exports while delegating unconditionally
 * to the unified 5-file engine (`backend/src/services/engine/`).
 */
module.exports = {
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
  clearWorkflowStoreGlobal,
  getDispatchedWorkspaceEmails,
};
