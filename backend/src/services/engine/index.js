const { executeSafeReadSql, validateAndExtractAst } = require('./safeReadSqlExecutor');
const {
  createEmptyWorkingSet,
  loadWorkingSet,
  saveWorkingSet,
  updateWorkingSet,
  formatWorkingSetForPrompt,
  buildWorkingSetSummary,
  validateMutationsAgainstWorkingSet,
} = require('./workingSetStore');
const { IntentGateSchema, runIntentGate } = require('./intentGate');
const { compileActionPreview, commitActionPreview } = require('./actionCompiler');
const {
  runWorkspaceAgent,
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
  generateWorkspaceCustomerReply,
  sanitizeCustomerReply,
} = require('./workspaceAgent');

module.exports = {
  // Primary Orchestrator Entrypoints
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
  generateWorkspaceCustomerReply,
  runWorkspaceAgent,
  // Safe SQL Primitive
  executeSafeReadSql,
  validateAndExtractAst,
  // Working-Set Primitives
  createEmptyWorkingSet,
  loadWorkingSet,
  saveWorkingSet,
  updateWorkingSet,
  formatWorkingSetForPrompt,
  buildWorkingSetSummary,
  validateMutationsAgainstWorkingSet,
  // Intent Gate
  IntentGateSchema,
  runIntentGate,
  // Unified Action Compiler
  compileActionPreview,
  commitActionPreview,
  // Helpers
  sanitizeCustomerReply,
};
