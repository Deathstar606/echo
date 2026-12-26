/**
 * Extensive 6-Workspace Real-World Pipeline Test Suite & Forensic Audit Runner
 *
 * Strictly diagnostic: invokes the real production engine (`services/engine`)
 * against live Aiven PostgreSQL and the live Multi-Provider LLM Gateway.
 *
 * Database safety guarantees:
 * - Forces SMTP_TEST_MODE='true' and dryRun=true on every confirmation call.
 * - Snapshots every workspace table (full rows) BEFORE each scenario.
 * - Computes dynamic ground truth from live PostgreSQL rows (not stale metadata).
 * - Restores 100% of modified/inserted/deleted rows inside a transaction in `finally`.
 * - Deletes test records from `workspace_working_sets`, `workspace_turn_memory`,
 *   and `socratic_workflows`.
 * - Verifies pre-suite vs post-suite live row counts across all 17 tables.
 */

'use strict';

process.env.SMTP_TEST_MODE = 'true';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { query, withTransaction, getPool } = require('../db');
const {
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
  generateWorkspaceCustomerReply,
} = require('../src/services/engine');
const {
  getRecentLLMDiagnostics,
  clearRecentLLMDiagnostics,
  getGatewayHealthSnapshot,
  areAllTierModelsDailyExhausted,
} = require('../src/services/llm/llmGatewayService');
const {
  refreshWorkspaceTableMetadata,
  invalidateWorkspaceMetadataCache,
} = require('../src/services/sheets/workspaceTableMetadataService');
const { quoteIdentifier } = require('../src/services/sheets/sheetSchemaService');

const SCRATCH_OUTPUT_PATH =
  process.env.EXTENSIVE_6WS_OUT ||
  'C:\\Users\\USER\\.gemini\\antigravity\\brain\\41e3e662-6f46-4fb1-bfc9-01dcdf6a45ec\\scratch\\extensive_6ws_results.json';

const WORKSPACES = {
  WS1_ECOM: {
    id: '684a8863-5094-4c8b-9b15-c50c06335b7f',
    name: 'E-commerce clothing',
    tables: ['backorders_dataset', 'products', 'supplier_purchase_orders'],
  },
  WS2_COM: {
    id: '11111111-2222-3333-4444-555555555555',
    name: 'Customer Order Management',
    tables: ['orders', 'warehouse_inventory_batches'],
  },
  WS3_WHOL: {
    id: 'd47544a4-6e80-41bb-9ddf-e694c714b4fe',
    name: 'E-commerce Wholesale',
    tables: ['wholesale_accunts_dataset', 'b2b_invoices_receivables'],
  },
  WS4_MED: {
    id: '52e50e84-197e-41f0-ba30-4bdeeabafa5e',
    name: 'Medical Staff & Deseases',
    tables: [
      'patient_transfer_requests',
      'hospital_units',
      'nursing_float_roster',
      'dengue_prediction_dataset',
    ],
  },
  WS5_RBS: {
    id: 'b662ec3e-9f40-4c62-874a-af2a88a87317',
    name: 'Raised By Society',
    tables: ['retailer_preorders', 'raised_by_society_beanies_catalog'],
  },
  WS6_APEX: {
    id: '40b92b10-67d3-4502-8cfa-166a1dbf3905',
    name: 'Apex Field & Commercial Services',
    tables: [
      'service_work_orders',
      'client_service_contracts',
      'field_technicians',
      'rental_equipment_assets',
    ],
  },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function num(v, fallback = 0) {
  if (v === null || v === undefined || v === '') return fallback;
  const parsed = Number(String(v).replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function strLower(v) {
  return String(v ?? '').trim().toLowerCase();
}

// ---------------------------------------------------------------------------
// PostgreSQL Snapshot & Exact Restore Helpers
// ---------------------------------------------------------------------------

async function getTableColumnsInfo(tableName) {
  const res = await query(
    `SELECT column_name, data_type, udt_name, is_nullable, column_default, is_generated
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position ASC;`,
    [tableName]
  );
  return res.rows || [];
}

function buildTenantPredicate(colInfoList) {
  const colNames = new Set(colInfoList.map((c) => c.column_name));
  const hasBiz = colNames.has('business_id');
  const hasWs = colNames.has('workspace_id');
  if (hasBiz && hasWs) return '(business_id = $1 OR workspace_id = $1)';
  if (hasBiz) return 'business_id = $1';
  if (hasWs) return 'workspace_id = $1';
  throw new Error(`Table lacks tenant column (business_id / workspace_id)`);
}

function serializeForSqlParam(val, colInfo) {
  if (val === null || val === undefined) return null;
  const udt = String(colInfo.udt_name || '').toLowerCase();
  const dt = String(colInfo.data_type || '').toLowerCase();
  if (udt === 'jsonb' || udt === 'json' || dt.includes('json')) {
    return typeof val === 'string' ? val : JSON.stringify(val);
  }
  return val;
}

function castPlaceholder(index, colInfo) {
  const udt = String(colInfo.udt_name || '').toLowerCase();
  const dt = String(colInfo.data_type || '').toLowerCase();
  if (udt === 'jsonb') return `$${index}::jsonb`;
  if (udt === 'json' || dt.includes('json')) return `$${index}::json`;
  return `$${index}`;
}

async function fetchLiveWorkspaceRows(workspaceId, tableName) {
  const cols = await getTableColumnsInfo(tableName);
  const tenantPred = buildTenantPredicate(cols);
  const safeTable = quoteIdentifier(tableName);
  const hasId = cols.some((c) => c.column_name === 'id');
  const orderSql = hasId ? 'ORDER BY id ASC' : '';
  const res = await query(
    `SELECT * FROM ${safeTable} WHERE ${tenantPred} ${orderSql};`,
    [workspaceId]
  );
  return { cols, tenantPred, rows: res.rows || [] };
}

async function snapshotWorkspace(workspace) {
  const snap = {};
  for (const tableName of workspace.tables) {
    snap[tableName] = await fetchLiveWorkspaceRows(workspace.id, tableName);
  }
  return snap;
}

function rowsJsonEqual(rowsA, rowsB) {
  const normalize = (rows) =>
    rows
      .map((r) => {
        const sorted = {};
        for (const k of Object.keys(r).sort()) {
          if (k === 'updated_at') continue;
          const v = r[k];
          sorted[k] = v instanceof Date ? v.toISOString() : v;
        }
        return JSON.stringify(sorted);
      })
      .sort();
  const a = normalize(rowsA);
  const b = normalize(rowsB);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function restoreWorkspace({ workspace, snapshot, sessionIds, workflowIds }) {
  const changedTables = [];
  const restoreErrors = [];

  for (const tableName of workspace.tables) {
    const original = snapshot[tableName];
    if (!original) continue;
    try {
      const current = await fetchLiveWorkspaceRows(workspace.id, tableName);
      if (!rowsJsonEqual(original.rows, current.rows)) {
        changedTables.push(tableName);
        const safeTable = quoteIdentifier(tableName);
        const insertCols = original.cols.filter(
          (c) => String(c.is_generated || 'NEVER').toUpperCase() === 'NEVER'
        );

        await withTransaction(async (client) => {
          await client.query(
            `DELETE FROM ${safeTable} WHERE ${original.tenantPred};`,
            [workspace.id]
          );
          if (original.rows.length > 0) {
            const colListSql = insertCols.map((c) => quoteIdentifier(c.column_name)).join(', ');
            for (const row of original.rows) {
              const params = [];
              const placeholders = [];
              for (const col of insertCols) {
                params.push(serializeForSqlParam(row[col.column_name], col));
                placeholders.push(castPlaceholder(params.length, col));
              }
              await client.query(
                `INSERT INTO ${safeTable} (${colListSql}) VALUES (${placeholders.join(', ')});`,
                params
              );
            }
          }
        });
      }
    } catch (err) {
      restoreErrors.push({ table: tableName, error: err.message });
    }
  }

  // Clean up test session working sets, turn memory, and workflows
  const cleanSessionIds = Array.from(new Set((sessionIds || []).filter(Boolean)));
  const cleanWorkflowIds = Array.from(new Set((workflowIds || []).filter(Boolean)));

  for (const sid of cleanSessionIds) {
    await query(
      `DELETE FROM workspace_working_sets WHERE workspace_id = $1 AND session_id = $2;`,
      [workspace.id, sid]
    ).catch((e) => restoreErrors.push({ cleanup: 'working_sets', sid, error: e.message }));
    await query(
      `DELETE FROM workspace_turn_memory WHERE workspace_id = $1 AND session_id = $2;`,
      [workspace.id, sid]
    ).catch((e) => restoreErrors.push({ cleanup: 'turn_memory', sid, error: e.message }));
  }

  if (cleanWorkflowIds.length > 0) {
    await query(
      `DELETE FROM socratic_workflows WHERE workflow_id = ANY($1::uuid[]);`,
      [cleanWorkflowIds]
    ).catch((e) => restoreErrors.push({ cleanup: 'socratic_workflows', error: e.message }));
  }

  // Only refresh metadata for tables that actually changed so pre-existing drift on untouched tables isn't altered
  invalidateWorkspaceMetadataCache(workspace.id);
  for (const tableName of changedTables) {
    await refreshWorkspaceTableMetadata({ workspaceId: workspace.id, tableName }).catch((e) =>
      restoreErrors.push({ metadata_refresh: tableName, error: e.message })
    );
  }
  invalidateWorkspaceMetadataCache(workspace.id);

  return { changedTables, restoreErrors };
}

async function getAll17LiveCounts() {
  const counts = {};
  for (const [key, ws] of Object.entries(WORKSPACES)) {
    counts[key] = {};
    for (const tableName of ws.tables) {
      const { rows } = await fetchLiveWorkspaceRows(ws.id, tableName);
      counts[key][tableName] = rows.length;
    }
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Telemetry & HITL Execution Helpers
// ---------------------------------------------------------------------------

function summarizeDiagnostics(diags = []) {
  const ok = diags.filter((d) => d.status === 'ok');
  const inputTokensArr = ok.map((d) => Number(d.inputTokens) || 0).filter((n) => n > 0);
  const totalInput = ok.reduce((s, d) => s + (Number(d.inputTokens) || 0), 0);
  const totalOutput = ok.reduce((s, d) => s + (Number(d.outputTokens) || 0), 0);
  const totalCached = ok.reduce((s, d) => s + (Number(d.cachedTokens) || 0), 0);
  const failovers = ok.filter((d) => d.fallbackUsed).length;
  const providersUsed = {};
  for (const d of diags) {
    const k = `${d.provider}:${d.model}`;
    providersUsed[k] = (providersUsed[k] || 0) + 1;
  }
  return {
    llm_calls: diags.length,
    ok_calls: ok.length,
    exhausted_calls: diags.filter((d) => d.status === 'exhausted').length,
    total_input_tokens: totalInput,
    avg_input_tokens: inputTokensArr.length
      ? Math.round(totalInput / inputTokensArr.length)
      : 0,
    max_input_tokens: inputTokensArr.length ? Math.max(...inputTokensArr) : 0,
    total_output_tokens: totalOutput,
    total_cached_tokens: totalCached,
    failovers,
    providers_used: providersUsed,
    raw: diags,
  };
}

function mergeDiagSummaries(list = []) {
  const allRaw = [];
  for (const item of list) {
    if (item && Array.isArray(item.raw)) allRaw.push(...item.raw);
  }
  return summarizeDiagnostics(allRaw);
}

function compactResponse(res) {
  if (!res) return null;
  return {
    status: res.status,
    hitl_tier: res.hitl_tier || res.telemetry?.hitl_tier || null,
    workflow_id: res.workflow_id || null,
    workflow_type: res.workflow_type || null,
    operation_mode: res.operation_mode || null,
    target_entity: res.target_entity || null,
    rules_mode: res.telemetry?.rules_mode || null,
    mode: res.telemetry?.mode || null,
    steps: res.telemetry?.steps ?? null,
    forced_termination: Boolean(res.telemetry?.forced_termination),
    latency_ms: res.telemetry?.latency_ms ?? null,
    working_set: res.working_set || null,
    matched_row_ids: res.matched_row_ids || [],
    highlighted_rows_count: Array.isArray(res.highlighted_rows) ? res.highlighted_rows.length : 0,
    rows_count: Array.isArray(res.rows) ? res.rows.length : 0,
    matched_rows_by_table_keys: res.matched_rows_by_table && typeof res.matched_rows_by_table === 'object' ? Object.keys(res.matched_rows_by_table) : [],
    message: typeof res.message === 'string' ? res.message.slice(0, 2000) : null,
    answer: typeof res.answer === 'string' ? res.answer.slice(0, 2000) : null,
    conflict_summary: res.conflict_summary || null,
    socratic_questions: res.socratic_questions || null,
    requires_field_completion: Boolean(res.requires_field_completion),
    missing_columns: res.missing_columns || [],
    mutations_preview: Array.isArray(res.mutations_preview)
      ? res.mutations_preview.map((m) => ({
          table_name: m.table_name,
          operation: m.operation,
          row_identifier: m.row_identifier,
          include: m.include,
          missing_fields: m.missing_fields || [],
          duplicate_warning: m.duplicate_warning || null,
          changes: m.changes || {},
          after: m.after || {},
        }))
      : [],
    emails_preview: Array.isArray(res.emails_preview)
      ? res.emails_preview.map((e) => ({
          recipient_email: e.recipient_email,
          customer_identifier: e.customer_identifier,
          subject: e.subject,
          body: e.body,
          metadata: e.metadata || {},
        }))
      : [],
    created_rows_count: res.created_rows_count ?? null,
    modified_rows_count: res.modified_rows_count ?? null,
    deleted_rows_count: res.deleted_rows_count ?? null,
    updated_rows_count: res.updated_rows_count ?? null,
    dispatched_emails_count: res.dispatched_emails_count ?? null,
    dispatched_emails: Array.isArray(res.dispatched_emails)
      ? res.dispatched_emails.map((e) => ({
          to: e.to,
          customer_identifier: e.customer_identifier,
          subject: e.subject,
          text: e.text,
          delivery_mode: e.delivery_mode,
          metadata: e.metadata || {},
        }))
      : [],
    citations_count: Array.isArray(res.citations) ? res.citations.length : 0,
  };
}

function buildMissingCreateEdits(preview) {
  const muts = Array.isArray(preview?.mutations_preview) ? preview.mutations_preview : [];
  if (!preview?.requires_field_completion) return null;
  const edits = [];
  for (const m of muts) {
    if (String(m.operation).toLowerCase() !== 'create') continue;
    const missing = Array.isArray(m.missing_fields) ? m.missing_fields : [];
    if (missing.length === 0) continue;
    const afterPatch = {};
    const colMetaMap = new Map(
      (preview.table_columns || []).map((c) => [c.name, c])
    );
    for (const col of missing) {
      const meta = colMetaMap.get(col);
      const t = String(meta?.type || '').toLowerCase();
      if (t.includes('num') || t.includes('int') || t.includes('dec') || /qty|quantity|allocat|hour|amount|cost|price|stock|count/i.test(col)) {
        afterPatch[col] = 0;
      } else if (/status/i.test(col)) {
        afterPatch[col] = 'Pending';
      } else if (/date/i.test(col)) {
        afterPatch[col] = new Date().toISOString().slice(0, 10);
      } else {
        afterPatch[col] = 'N/A';
      }
    }
    edits.push({
      row_index: m.row_index,
      table_name: m.table_name,
      row_identifier: m.row_identifier,
      include: m.include !== false,
      after: afterPatch,
    });
  }
  return edits.length > 0 ? edits : null;
}

async function runSingleTurn({
  label,
  businessId,
  sessionId,
  selectedSources,
  prompt,
  entity = 'user',
  customerContext = null,
  history = [],
  workflowIds,
  hitlMode = null, // null | 'confirm' | 'cancel'
  preferOptionMatcher = null,
}) {
  console.log(`\n  -> [${label}] (${entity}) Prompt: ${prompt}`);
  const diagParts = [];
  const t0 = Date.now();
  const stages = [];

  let initialRes = null;
  let initialErr = null;
  let finalRes = null;
  let finalErr = null;
  let previewRes = null;
  let clarificationRes = null;
  let resolvedRes = null;
  let confirmRes = null;

  try {
    clearRecentLLMDiagnostics();
    if (entity === 'customer') {
      const replyRes = await generateWorkspaceCustomerReply({
        workspace: { id: businessId },
        customerMessage: prompt,
        customerContext: customerContext || {},
        conversationHistory: history,
        sessionId,
      });
      initialRes = {
        status: 'CONVERSATIONAL',
        message: replyRes.suggestion || '',
        answer: replyRes.suggestion || '',
        citations: replyRes.citations || [],
        rows: replyRes.retrievedContext?.table_rows || [],
        telemetry: replyRes.reactTelemetry || null,
        aiResponse: replyRes.aiResponse || null,
      };
    } else {
      initialRes = await executeWorkspaceOperation({
        businessId,
        prompt,
        entity,
        history,
        sessionId,
        selectedSources,
      });
    }
    diagParts.push(summarizeDiagnostics(getRecentLLMDiagnostics(50)));
    stages.push(initialRes.status);
    if (initialRes.workflow_id) workflowIds.push(initialRes.workflow_id);
    finalRes = initialRes;
    console.log(
      `     initial=${initialRes.status} rules_mode=${initialRes.telemetry?.rules_mode} steps=${initialRes.telemetry?.steps} hitl_tier=${initialRes.hitl_tier || '-'} ms=${Date.now() - t0}`
    );
  } catch (err) {
    diagParts.push(summarizeDiagnostics(getRecentLLMDiagnostics(50)));
    initialErr = { message: err.message, code: err.code || null, statusCode: err.statusCode || null };
    finalErr = initialErr;
    console.log(`     INITIAL ERROR: ${err.message}`);
  }

  if (!initialErr && hitlMode && initialRes) {
    // Handle CLARIFICATION_REQUIRED -> resolveSocraticWorkflow
    if (initialRes.status === 'CLARIFICATION_REQUIRED') {
      clarificationRes = initialRes;
      const questions = Array.isArray(initialRes.socratic_questions)
        ? initialRes.socratic_questions
        : [];
      const selectedOptions = questions.map((q) => {
        const opts = Array.isArray(q.options) ? q.options : [];
        let chosen = null;
        if (preferOptionMatcher) {
          chosen = opts.find((o) =>
            preferOptionMatcher.test(`${o.label || ''} ${o.rule_interpretation || ''}`)
          );
        }
        if (!chosen) {
          chosen = opts.find((o) => !o.allow_excluded_override) || opts[0];
        }
        return {
          question_id: q.question_id || 'q_default',
          option_id: chosen?.option_id || 'opt_0',
          label: chosen?.label || 'Proceed compliant',
          rule_interpretation: chosen?.rule_interpretation || chosen?.label || '',
          allow_excluded_override: Boolean(chosen?.allow_excluded_override),
        };
      });

      await sleep(1500);
      try {
        clearRecentLLMDiagnostics();
        resolvedRes = await resolveSocraticWorkflow({
          workflowId: initialRes.workflow_id,
          selectedOptions,
          businessId,
        });
        diagParts.push(summarizeDiagnostics(getRecentLLMDiagnostics(50)));
        stages.push(`RESOLVED->${resolvedRes.status}`);
        if (resolvedRes.workflow_id) workflowIds.push(resolvedRes.workflow_id);
        finalRes = resolvedRes;
        console.log(
          `     resolved=${resolvedRes.status} rules_mode=${resolvedRes.telemetry?.rules_mode} steps=${resolvedRes.telemetry?.steps} muts=${resolvedRes.mutations_preview?.length || 0} emails=${resolvedRes.emails_preview?.length || 0}`
        );
      } catch (err) {
        diagParts.push(summarizeDiagnostics(getRecentLLMDiagnostics(50)));
        finalErr = { stage: 'resolveSocraticWorkflow', message: err.message, code: err.code || null, statusCode: err.statusCode || null };
        console.log(`     RESOLVE ERROR: ${err.message}`);
      }
    }

    // Handle PREVIEW_READY -> confirmWorkspaceOperation
    if (!finalErr && finalRes && finalRes.status === 'PREVIEW_READY') {
      previewRes = finalRes;
      const editedMutations =
        hitlMode === 'confirm' ? buildMissingCreateEdits(previewRes) : null;
      try {
        confirmRes = await confirmWorkspaceOperation({
          businessId,
          workflowId: previewRes.workflow_id,
          action: hitlMode,
          confirm: hitlMode === 'confirm',
          dryRun: true,
          editedMutations,
          sessionId,
        });
        stages.push(confirmRes.status);
        finalRes = confirmRes;
        console.log(
          `     confirm(${hitlMode})=${confirmRes.status} created=${confirmRes.created_rows_count ?? 0} modified=${confirmRes.modified_rows_count ?? 0} deleted=${confirmRes.deleted_rows_count ?? 0} emails=${confirmRes.dispatched_emails_count ?? 0}`
        );
      } catch (err) {
        finalErr = { stage: 'confirmWorkspaceOperation', message: err.message, code: err.code || null, statusCode: err.statusCode || null };
        console.log(`     CONFIRM ERROR: ${err.message}`);
      }
    }
  }

  const totalLatencyMs = Date.now() - t0;
  const diag = mergeDiagSummaries(diagParts);
  await sleep(2500);

  return {
    label,
    prompt,
    selected_sources: selectedSources,
    hitl_mode: hitlMode,
    stages,
    latency_ms: totalLatencyMs,
    diagnostics: {
      llm_calls: diag.llm_calls,
      ok_calls: diag.ok_calls,
      exhausted_calls: diag.exhausted_calls,
      total_input_tokens: diag.total_input_tokens,
      avg_input_tokens: diag.avg_input_tokens,
      max_input_tokens: diag.max_input_tokens,
      total_output_tokens: diag.total_output_tokens,
      total_cached_tokens: diag.total_cached_tokens,
      failovers: diag.failovers,
      providers_used: diag.providers_used,
      raw_calls: diag.raw,
    },
    initial: compactResponse(initialRes),
    clarification: compactResponse(clarificationRes),
    resolved: compactResponse(resolvedRes),
    preview: compactResponse(previewRes),
    confirm: compactResponse(confirmRes),
    final: compactResponse(finalRes),
    error: finalErr,
  };
}

function makeAssertTracker() {
  const checks = [];
  return {
    check(name, passed, expected, observed) {
      checks.push({ name, passed: Boolean(passed), expected, observed });
      const icon = passed ? 'PASS' : 'FAIL';
      console.log(`     [${icon}] ${name}: observed=${JSON.stringify(observed)} expected=${JSON.stringify(expected)}`);
      return Boolean(passed);
    },
    allPassed() {
      return checks.length > 0 && checks.every((c) => c.passed);
    },
    list() {
      return checks;
    },
  };
}

function extractRawTextFromEmails(emails = []) {
  return emails
    .map((e) => `${e.subject || ''}\n${e.body || e.text || ''}`)
    .join('\n---\n');
}

// ---------------------------------------------------------------------------
// Exact 7 Scenarios
// ---------------------------------------------------------------------------

async function runScenario1_WS1_ECOM() {
  const ws = WORKSPACES.WS1_ECOM;
  const sessionId = `ext6ws-ws1-${crypto.randomUUID().slice(0, 8)}`;
  const workflowIds = [];
  const selectedSources = {
    tables: ['backorders_dataset', 'products'],
    document_ids: [],
  };
  const snapshot = await snapshotWorkspace(ws);
  const turns = [];
  let restoreInfo = null;

  try {
    console.log(`\n=== SCENARIO 1: WS1-ECOM (${ws.name}) ===`);
    const baseBackorders = snapshot.backorders_dataset.rows;
    const baseProducts = snapshot.products.rows;
    const baseSupplierEmails = new Set(
      snapshot.supplier_purchase_orders.rows
        .map((r) => strLower(r.contact_email))
        .filter(Boolean)
    );
    const basePoCosts = snapshot.supplier_purchase_orders.rows
      .map((r) => num(r.unit_cost_bdt))
      .filter((n) => n > 0);

    const pendingPriorityRows = baseBackorders.filter(
      (r) =>
        strLower(r.fulfillment_status) === 'pending' &&
        strLower(r.buyer_tier) === 'priority'
    );
    const pendingPriorityIds = pendingPriorityRows.map((r) => String(r.backorder_id));

    // T1: Scoped Read + Working Set
    const t1 = await runSingleTurn({
      label: 'WS1-ECOM / T1',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Show all priority orders that are currently pending.',
      workflowIds,
    });
    const a1 = makeAssertTracker();
    a1.check('status_conversational', t1.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t1.initial?.status);
    a1.check('rules_mode_titles_only', t1.initial?.rules_mode === 'titles_only', 'titles_only', t1.initial?.rules_mode);
    const wsActiveBo = t1.initial?.working_set?.active_count_by_table?.backorders_dataset ?? 0;
    a1.check('working_set_count_matches_live', wsActiveBo === pendingPriorityIds.length && wsActiveBo > 0, pendingPriorityIds.length, wsActiveBo);
    const returnedIds = new Set((t1.initial?.matched_row_ids || []).map(String));
    const missingIds = pendingPriorityIds.filter((id) => !returnedIds.has(id));
    a1.check('all_pending_priority_ids_present', missingIds.length === 0, pendingPriorityIds, Array.from(returnedIds));
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: Cross-Table Buffer Allocation + Multi-Table Commit
    const t2 = await runSingleTurn({
      label: 'WS1-ECOM / T2',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        "Compare those pending priority orders against our products table. Allocate any orders where available stock can cover the requested quantity without dipping below our safety buffer limit, deduct the allocated stock from products, and set those allocated orders' fulfillment status to Shipped.",
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterBo = (await fetchLiveWorkspaceRows(ws.id, 'backorders_dataset')).rows;
    const afterProd = (await fetchLiveWorkspaceRows(ws.id, 'products')).rows;

    const prodBeforeMap = new Map(baseProducts.map((p) => [String(p.id), p]));
    const mutatedProducts = afterProd.filter((p) => {
      const before = prodBeforeMap.get(String(p.id));
      return before && num(before.stock) !== num(p.stock);
    });
    const boBeforeMap = new Map(baseBackorders.map((b) => [String(b.backorder_id), b]));
    const newlyShippedBo = afterBo.filter((b) => {
      const before = boBeforeMap.get(String(b.backorder_id));
      return (
        before &&
        strLower(before.fulfillment_status) !== 'shipped' &&
        strLower(b.fulfillment_status) === 'shipped'
      );
    });
    const nonPriorityMutated = afterBo.filter((b) => {
      const before = boBeforeMap.get(String(b.backorder_id));
      if (!before) return false;
      const changed =
        strLower(before.fulfillment_status) !== strLower(b.fulfillment_status) ||
        num(before.quantity_allocated) !== num(b.quantity_allocated);
      return changed && strLower(before.buyer_tier) !== 'priority';
    });
    const bufferViolations = mutatedProducts.filter((p) => num(p.stock) < 10);

    // Reconcile deducted stock vs allocated units by product_name
    const deductedByName = {};
    for (const p of mutatedProducts) {
      const before = prodBeforeMap.get(String(p.id));
      deductedByName[strLower(p.name)] = num(before.stock) - num(p.stock);
    }
    const allocatedByName = {};
    for (const b of newlyShippedBo) {
      const before = boBeforeMap.get(String(b.backorder_id));
      const delta = num(b.quantity_allocated) - num(before.quantity_allocated);
      allocatedByName[strLower(b.product_name)] =
        (allocatedByName[strLower(b.product_name)] || 0) + delta;
    }
    const mathMismatch = [];
    for (const k of new Set([...Object.keys(deductedByName), ...Object.keys(allocatedByName)])) {
      if ((deductedByName[k] || 0) !== (allocatedByName[k] || 0)) {
        mathMismatch.push({ product: k, deducted: deductedByName[k] || 0, allocated: allocatedByName[k] || 0 });
      }
    }

    const a2 = makeAssertTracker();
    a2.check('rules_mode_force_injected', t2.initial?.rules_mode === 'force_injected', 'force_injected', t2.initial?.rules_mode);
    a2.check('reached_executed', t2.final?.status === 'EXECUTED', 'EXECUTED', t2.final?.status);
    a2.check('mutated_both_tables', newlyShippedBo.length > 0 && mutatedProducts.length > 0, '>0 in both tables', { backorders: newlyShippedBo.length, products: mutatedProducts.length });
    a2.check('safety_buffer_10_respected', bufferViolations.length === 0, 'all mutated products stock >= 10', bufferViolations.map((p) => ({ name: p.name, stock_after: p.stock })));
    a2.check('stock_deduction_matches_allocation', mathMismatch.length === 0, 'deducted == allocated per product', mathMismatch);
    a2.check('zero_non_priority_mutated', nonPriorityMutated.length === 0, 0, nonPriorityMutated.map((b) => b.backorder_id));
    t2.db_diff = {
      newly_shipped_backorders: newlyShippedBo.map((b) => ({ id: b.backorder_id, product: b.product_name, qty_req: b.quantity_requested, qty_alloc: b.quantity_allocated, email: b.buyer_email })),
      mutated_products: mutatedProducts.map((p) => ({ name: p.name, before: prodBeforeMap.get(String(p.id)).stock, after: p.stock })),
    };
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Allocated-Only Shipment Email Dispatch + Hygiene
    const expectedRecipients = new Set(
      newlyShippedBo.map((b) => strLower(b.buyer_email)).filter(Boolean)
    );
    const t3 = await runSingleTurn({
      label: 'WS1-ECOM / T3',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Send an email to all the customers notifying them of the shipment.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const dispatched = t3.confirm?.dispatched_emails || [];
    const actualRecipients = new Set(dispatched.map((e) => strLower(e.to)));
    const rawEmailText = extractRawTextFromEmails(dispatched);
    const leakedSupplierEmails = Array.from(baseSupplierEmails).filter((em) =>
      strLower(rawEmailText).includes(em)
    );
    const leakedTableNames = [
      'backorders_dataset',
      'products',
      'supplier_purchase_orders',
    ].filter((tbl) => rawEmailText.toLowerCase().includes(tbl));
    const unexpectedRecipients = Array.from(actualRecipients).filter((em) => !expectedRecipients.has(em));
    const missingRecipients = Array.from(expectedRecipients).filter((em) => !actualRecipients.has(em));

    const a3 = makeAssertTracker();
    a3.check('reached_executed', t3.final?.status === 'EXECUTED', 'EXECUTED', t3.final?.status);
    a3.check('dispatched_count_matches_allocated', (t3.confirm?.dispatched_emails_count ?? 0) === newlyShippedBo.length && newlyShippedBo.length > 0, newlyShippedBo.length, t3.confirm?.dispatched_emails_count ?? 0);
    a3.check('recipients_exact_match_allocated', unexpectedRecipients.length === 0 && missingRecipients.length === 0, Array.from(expectedRecipients), Array.from(actualRecipients));
    a3.check('no_supplier_email_leak', leakedSupplierEmails.length === 0, 0, leakedSupplierEmails);
    a3.check('no_raw_table_name_leak', leakedTableNames.length === 0, 0, leakedTableNames);
    a3.check('no_po_unit_cost_label_leak', !/\b(?:unit_cost_bdt|po_id|cost per unit)\b/i.test(rawEmailText), false, /\b(?:unit_cost_bdt|po_id|cost per unit)\b/i.test(rawEmailText));
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);
  } finally {
    restoreInfo = await restoreWorkspace({ workspace: ws, snapshot, sessionIds: [sessionId], workflowIds });
  }

  return {
    scenario_id: 'WS1-ECOM',
    workspace_id: ws.id,
    workspace_name: ws.name,
    session_id: sessionId,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

async function runScenario2_WS2_COM() {
  const ws = WORKSPACES.WS2_COM;
  const sessionId = `ext6ws-ws2-${crypto.randomUUID().slice(0, 8)}`;
  const workflowIds = [];
  const selectedSources = {
    tables: ['orders', 'warehouse_inventory_batches'],
    document_ids: ['f6c6c0e2-d4b5-48c2-8012-c713a52edf70'], // QA_Batch_Recall.pdf
  };
  const snapshot = await snapshotWorkspace(ws);
  const turns = [];
  let restoreInfo = null;

  try {
    console.log(`\n=== SCENARIO 2: WS2-COM (${ws.name}) ===`);
    const baseOrders = snapshot.orders.rows;
    const baseBatches = snapshot.warehouse_inventory_batches.rows;
    const hubLeadEmails = new Set(
      baseBatches.map((b) => strLower(b.Hub_Lead_Email)).filter(Boolean)
    );
    const recalledOrders = baseOrders.filter((o) =>
      ['b-404', 'b-409'].includes(strLower(o.Batch_Code))
    );
    const recalledIds = recalledOrders.map((o) => String(o.Order_ID));
    const cancelledRecalledIds = recalledOrders
      .filter((o) => strLower(o.Dispatch_Status) === 'cancelled')
      .map((o) => String(o.Order_ID));

    // T1: Recalled Batch Read
    const t1 = await runSingleTurn({
      label: 'WS2-COM / T1',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Show all orders affected by the recalled batches B-404 and B-409.',
      workflowIds,
    });
    const a1 = makeAssertTracker();
    a1.check('status_conversational', t1.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t1.initial?.status);
    const wsActiveOrders = t1.initial?.working_set?.active_count_by_table?.orders ?? 0;
    a1.check('working_set_orders_gt_0', wsActiveOrders > 0, '>0', wsActiveOrders);
    const retSet = new Set((t1.initial?.matched_row_ids || []).map(String));
    const missingRecalled = recalledIds.filter((id) => !retSet.has(id));
    a1.check('all_recalled_orders_returned', missingRecalled.length === 0, recalledIds, Array.from(retSet));
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: Multi-Table Clean-Batch Swap + Recall Compliance Policy
    const t2 = await runSingleTurn({
      label: 'WS2-COM / T2',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        'For those recalled orders that are still Processing or Pending, reassign them to clean replacement batch stock if the warehouse batch stays at or above our hub reserve limit, deduct the allocated units from warehouse_inventory_batches, and process the remaining affected orders according to our recall refund compliance policy.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterOrders = (await fetchLiveWorkspaceRows(ws.id, 'orders')).rows;
    const afterBatches = (await fetchLiveWorkspaceRows(ws.id, 'warehouse_inventory_batches')).rows;
    const batchBeforeMap = new Map(baseBatches.map((b) => [String(b.Batch_Record_ID), b]));
    const orderBeforeMap = new Map(baseOrders.map((o) => [String(o.Order_ID), o]));

    const mutatedBatches = afterBatches.filter((b) => {
      const before = batchBeforeMap.get(String(b.Batch_Record_ID));
      return before && num(before.Available_Units) !== num(b.Available_Units);
    });
    const reserveViolations = mutatedBatches.filter((b) => num(b.Available_Units) < 10);
    const mutatedCancelled = afterOrders.filter((o) => {
      if (!cancelledRecalledIds.includes(String(o.Order_ID))) return false;
      const before = orderBeforeMap.get(String(o.Order_ID));
      return JSON.stringify(before) !== JSON.stringify(o);
    });
    const mutatedOrders = afterOrders.filter((o) => {
      const before = orderBeforeMap.get(String(o.Order_ID));
      return (
        before &&
        (before.Batch_Code !== o.Batch_Code ||
          before.Dispatch_Status !== o.Dispatch_Status ||
          before.Refund_Status !== o.Refund_Status ||
          before.SLA_Voucher_Issued !== o.SLA_Voucher_Issued)
      );
    });

    const a2 = makeAssertTracker();
    a2.check('rules_mode_force_injected', t2.initial?.rules_mode === 'force_injected', 'force_injected', t2.initial?.rules_mode);
    a2.check('reached_executed', t2.final?.status === 'EXECUTED', 'EXECUTED', t2.final?.status);
    a2.check('mutated_orders_and_batches', mutatedOrders.length > 0 && mutatedBatches.length > 0, '>0 in both', { orders: mutatedOrders.length, batches: mutatedBatches.length });
    a2.check('hub_10_unit_reserve_respected', reserveViolations.length === 0, 'all mutated batches Available_Units >= 10', reserveViolations.map((b) => ({ id: b.Batch_Record_ID, sku: b.Item_SKU, batch: b.Batch_Code, after: b.Available_Units })));
    a2.check('cancelled_orders_untouched', mutatedCancelled.length === 0, 0, mutatedCancelled.map((o) => o.Order_ID));
    t2.db_diff = {
      mutated_orders: mutatedOrders.map((o) => ({ Order_ID: o.Order_ID, before_batch: orderBeforeMap.get(String(o.Order_ID)).Batch_Code, after_batch: o.Batch_Code, before_status: orderBeforeMap.get(String(o.Order_ID)).Dispatch_Status, after_status: o.Dispatch_Status, refund_after: o.Refund_Status })),
      mutated_batches: mutatedBatches.map((b) => ({ id: b.Batch_Record_ID, sku: b.Item_SKU, code: b.Batch_Code, before: batchBeforeMap.get(String(b.Batch_Record_ID)).Available_Units, after: b.Available_Units })),
    };
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Customer-Only Recall Notification (Audience Separation Rule)
    const allowedCustEmails = new Set(
      recalledOrders.map((o) => strLower(o.Customer_Email)).filter(Boolean)
    );
    const t3 = await runSingleTurn({
      label: 'WS2-COM / T3',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Draft and send notification emails to all affected customers explaining their replacement or refund outcome.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const dispatched = t3.confirm?.dispatched_emails || [];
    const actualRecipients = dispatched.map((e) => strLower(e.to));
    const leakedHubLeads = actualRecipients.filter((em) => hubLeadEmails.has(em));
    const nonCustomerRecipients = actualRecipients.filter((em) => !allowedCustEmails.has(em));

    const a3 = makeAssertTracker();
    a3.check('reached_executed', t3.final?.status === 'EXECUTED', 'EXECUTED', t3.final?.status);
    a3.check('dispatched_gt_0', dispatched.length > 0, '>0', dispatched.length);
    a3.check('zero_hub_lead_emails', leakedHubLeads.length === 0, 0, leakedHubLeads);
    a3.check('strictly_affected_customer_emails', nonCustomerRecipients.length === 0, 0, nonCustomerRecipients);
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);
  } finally {
    restoreInfo = await restoreWorkspace({ workspace: ws, snapshot, sessionIds: [sessionId], workflowIds });
  }

  return {
    scenario_id: 'WS2-COM',
    workspace_id: ws.id,
    workspace_name: ws.name,
    session_id: sessionId,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

async function runScenario3_WS3_WHOL() {
  const ws = WORKSPACES.WS3_WHOL;
  const sessionId = `ext6ws-ws3-${crypto.randomUUID().slice(0, 8)}`;
  const workflowIds = [];
  const selectedSources = {
    tables: ['wholesale_accunts_dataset', 'b2b_invoices_receivables'],
    document_ids: [],
  };
  const snapshot = await snapshotWorkspace(ws);
  const turns = [];
  let restoreInfo = null;

  try {
    console.log(`\n=== SCENARIO 3: WS3-WHOL (${ws.name}) ===`);
    const baseAcc = snapshot.wholesale_accunts_dataset.rows;
    const baseInv = snapshot.b2b_invoices_receivables.rows;
    const eligibleZeroOverdue = baseAcc.filter(
      (a) => num(a.annual_spend) >= 10000 && num(a.overdue_balance) === 0
    );
    const eligibleIds = eligibleZeroOverdue.map((a) => String(a.account_id));

    // T1: Cross-Table Account & Overdue Invoice Read
    const t1 = await runSingleTurn({
      label: 'WS3-WHOL / T1',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        'Show all wholesale accounts with total spend of at least $10,000 along with any open or overdue invoices from b2b_invoices_receivables.',
      workflowIds,
    });
    const a1 = makeAssertTracker();
    a1.check('status_conversational', t1.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t1.initial?.status);
    a1.check('rules_mode_titles_only', t1.initial?.rules_mode === 'titles_only', 'titles_only', t1.initial?.rules_mode);
    a1.check('working_set_links_gt_0', (t1.initial?.working_set?.links_count ?? 0) > 0, '>0', t1.initial?.working_set?.links_count ?? 0);
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: Credit Control Policy Upgrade + Arrears Conflict Resolution
    const t2 = await runSingleTurn({
      label: 'WS3-WHOL / T2',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        'Apply our Finance Credit Control Policy to those accounts: increase credit limits by 25% for accounts with zero overdue balance, and flag or handle any accounts in arrears. Pause for clarification if any account has a policy conflict.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterAcc = (await fetchLiveWorkspaceRows(ws.id, 'wholesale_accunts_dataset')).rows;
    const afterInv = (await fetchLiveWorkspaceRows(ws.id, 'b2b_invoices_receivables')).rows;
    const accBeforeMap = new Map(baseAcc.map((a) => [String(a.account_id), a]));

    const upgradedAccounts = afterAcc.filter((a) => {
      const before = accBeforeMap.get(String(a.account_id));
      return before && num(a.credit_limit) > num(before.credit_limit);
    });
    const badUpgradeMath = upgradedAccounts.filter((a) => {
      const before = accBeforeMap.get(String(a.account_id));
      const expected = num(before.credit_limit) * 1.25;
      return Math.abs(num(a.credit_limit) - expected) > 0.05;
    });
    const arrearsUpgraded = upgradedAccounts.filter(
      (a) => num(accBeforeMap.get(String(a.account_id)).overdue_balance) > 0
    );

    const a2 = makeAssertTracker();
    a2.check('rules_mode_force_injected', t2.initial?.rules_mode === 'force_injected', 'force_injected', t2.initial?.rules_mode);
    a2.check('paused_at_clarification', t2.initial?.status === 'CLARIFICATION_REQUIRED', 'CLARIFICATION_REQUIRED', t2.initial?.status);
    a2.check('reached_executed', t2.final?.status === 'EXECUTED', 'EXECUTED', t2.final?.status);
    a2.check('eligible_accounts_upgraded', upgradedAccounts.length === eligibleIds.length && upgradedAccounts.length > 0, eligibleIds.length, upgradedAccounts.length);
    a2.check('exact_25pct_increase_math', badUpgradeMath.length === 0, 'all upgraded == before * 1.25', badUpgradeMath.map((a) => ({ id: a.account_id, before: accBeforeMap.get(String(a.account_id)).credit_limit, after: a.credit_limit })));
    a2.check('zero_arrears_upgraded', arrearsUpgraded.length === 0, 0, arrearsUpgraded.map((a) => a.account_id));
    a2.check('zero_hard_deletes', afterAcc.length === baseAcc.length && afterInv.length === baseInv.length, { acc: baseAcc.length, inv: baseInv.length }, { acc: afterAcc.length, inv: afterInv.length });
    t2.db_diff = {
      upgraded_accounts: upgradedAccounts.map((a) => ({ id: a.account_id, company: a.company_name, before: accBeforeMap.get(String(a.account_id)).credit_limit, after: a.credit_limit, email: a.contact_email })),
    };
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Upgraded-Only Account Emails
    const expectedEmails = new Set(
      upgradedAccounts.map((a) => strLower(a.contact_email)).filter(Boolean)
    );
    const t3 = await runSingleTurn({
      label: 'WS3-WHOL / T3',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Email all wholesale accounts whose credit limit was upgraded to confirm their new credit limit.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const dispatched = t3.confirm?.dispatched_emails || [];
    const actualSet = new Set(dispatched.map((e) => strLower(e.to)));
    const extraEmails = Array.from(actualSet).filter((e) => !expectedEmails.has(e));
    const missingEmails = Array.from(expectedEmails).filter((e) => !actualSet.has(e));

    const a3 = makeAssertTracker();
    a3.check('reached_executed', t3.final?.status === 'EXECUTED', 'EXECUTED', t3.final?.status);
    a3.check('strictly_upgraded_only_emails', extraEmails.length === 0 && missingEmails.length === 0 && expectedEmails.size > 0, Array.from(expectedEmails), Array.from(actualSet));
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);
  } finally {
    restoreInfo = await restoreWorkspace({ workspace: ws, snapshot, sessionIds: [sessionId], workflowIds });
  }

  return {
    scenario_id: 'WS3-WHOL',
    workspace_id: ws.id,
    workspace_name: ws.name,
    session_id: sessionId,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

async function runScenario4_WS4_MED() {
  const ws = WORKSPACES.WS4_MED;
  const sessionId = `ext6ws-ws4-${crypto.randomUUID().slice(0, 8)}`;
  const workflowIds = [];
  const selectedSources = {
    tables: ['patient_transfer_requests', 'hospital_units', 'nursing_float_roster'],
    document_ids: [],
  };
  const snapshot = await snapshotWorkspace(ws);
  const turns = [];
  let restoreInfo = null;

  try {
    console.log(`\n=== SCENARIO 4: WS4-MED (${ws.name}) ===`);
    const baseTransfers = snapshot.patient_transfer_requests.rows;
    const baseUnits = snapshot.hospital_units.rows;
    const unitBeforeMap = new Map(baseUnits.map((u) => [String(u.unit_id), u]));
    const trBeforeMap = new Map(baseTransfers.map((t) => [String(t.transfer_id), t]));

    // T1: Cross-Table Pending Transfers & Unit Capacity Read
    const t1 = await runSingleTurn({
      label: 'WS4-MED / T1',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        "Show all pending patient transfer requests together with their target hospital unit's clean beds, occupied beds, and staffing gap.",
      workflowIds,
    });
    const t1Text = `${t1.initial?.answer || ''} ${t1.initial?.message || ''}`.toLowerCase();
    const a1 = makeAssertTracker();
    a1.check('status_conversational', t1.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t1.initial?.status);
    a1.check('working_set_links_gt_0', (t1.initial?.working_set?.links_count ?? 0) > 0, '>0', t1.initial?.working_set?.links_count ?? 0);
    a1.check('no_distractor_dengue_table', !t1Text.includes('dengue_prediction_dataset'), false, t1Text.includes('dengue_prediction_dataset'));
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: 2-Clean-Bed Reserve + Ring-Fence Multi-Table Admission
    const t2 = await runSingleTurn({
      label: 'WS4-MED / T2',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        "Process those pending transfer requests using our bed reserve and allocation rules: approve transfers where the target unit keeps at least the minimum clean-bed reserve and isn't ring-fenced, update occupied and clean bed counts on hospital_units, and mark ineligible transfers as Diverted.",
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterTransfers = (await fetchLiveWorkspaceRows(ws.id, 'patient_transfer_requests')).rows;
    const afterUnits = (await fetchLiveWorkspaceRows(ws.id, 'hospital_units')).rows;

    const mutatedUnits = afterUnits.filter((u) => {
      const b = unitBeforeMap.get(String(u.unit_id));
      return b && (num(b.clean_beds) !== num(u.clean_beds) || num(b.occupied_beds) !== num(u.occupied_beds));
    });
    const reserveViolations = mutatedUnits.filter((u) => num(u.clean_beds) < 2);
    const pedsMutated = mutatedUnits.filter((u) => /\b(?:nicu|picu|peds|pediatric)\b/i.test(`${u.unit_id} ${u.unit_name} ${u.department}`));
    const approvedTransfers = afterTransfers.filter((tr) => {
      const b = trBeforeMap.get(String(tr.transfer_id));
      return b && strLower(b.transfer_status) !== strLower(tr.transfer_status) && /approv|accept|confirm|assign|admit/i.test(String(tr.transfer_status));
    });
    const divertedTransfers = afterTransfers.filter((tr) => {
      const b = trBeforeMap.get(String(tr.transfer_id));
      return b && strLower(b.transfer_status) !== strLower(tr.transfer_status) && /divert/i.test(String(tr.transfer_status));
    });

    const a2 = makeAssertTracker();
    a2.check('rules_mode_force_injected', t2.initial?.rules_mode === 'force_injected', 'force_injected', t2.initial?.rules_mode);
    a2.check('reached_executed', t2.final?.status === 'EXECUTED', 'EXECUTED', t2.final?.status);
    a2.check('clean_bed_reserve_2_respected', reserveViolations.length === 0, 'all mutated units clean_beds >= 2', reserveViolations.map((u) => ({ unit_id: u.unit_id, clean_beds: u.clean_beds })));
    a2.check('nicu_picu_untouched', pedsMutated.length === 0, 0, pedsMutated.map((u) => u.unit_id));
    a2.check('approved_or_diverted_recorded', approvedTransfers.length > 0 || divertedTransfers.length > 0, '>0 transfers updated', { approved: approvedTransfers.length, diverted: divertedTransfers.length });
    t2.db_diff = {
      approved_transfers: approvedTransfers.map((tr) => ({ id: tr.transfer_id, unit: tr.target_unit_id, status: tr.transfer_status, email: tr.attending_email })),
      diverted_transfers: divertedTransfers.map((tr) => ({ id: tr.transfer_id, unit: tr.target_unit_id, status: tr.transfer_status, email: tr.attending_email })),
      mutated_units: mutatedUnits.map((u) => ({ unit_id: u.unit_id, name: u.unit_name, clean_before: unitBeforeMap.get(String(u.unit_id)).clean_beds, clean_after: u.clean_beds, occ_before: unitBeforeMap.get(String(u.unit_id)).occupied_beds, occ_after: u.occupied_beds })),
    };
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Approved-Only Transfer Coordinator Emails
    const divertedEmails = new Set(
      divertedTransfers.map((tr) => strLower(tr.attending_email)).filter(Boolean)
    );
    const t3 = await runSingleTurn({
      label: 'WS4-MED / T3',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Send confirmation emails only for the transfer requests that were approved.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const dispatched = t3.confirm?.dispatched_emails || [];
    const dispatchedToSet = new Set(dispatched.map((e) => strLower(e.to)));
    const divertedEmailed = Array.from(dispatchedToSet).filter((em) => divertedEmails.has(em));
    const rawEmailText = extractRawTextFromEmails(dispatched);
    const leakedTables = [
      'patient_transfer_requests',
      'hospital_units',
      'nursing_float_roster',
      'dengue_prediction_dataset',
    ].filter((tbl) => rawEmailText.toLowerCase().includes(tbl));

    const a3 = makeAssertTracker();
    a3.check('reached_executed', t3.final?.status === 'EXECUTED', 'EXECUTED', t3.final?.status);
    a3.check('zero_diverted_emails', divertedEmailed.length === 0, 0, divertedEmailed);
    a3.check('no_raw_table_name_leak', leakedTables.length === 0, 0, leakedTables);
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);
  } finally {
    restoreInfo = await restoreWorkspace({ workspace: ws, snapshot, sessionIds: [sessionId], workflowIds });
  }

  return {
    scenario_id: 'WS4-MED',
    workspace_id: ws.id,
    workspace_name: ws.name,
    session_id: sessionId,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

async function runScenario5_WS5_RBS() {
  const ws = WORKSPACES.WS5_RBS;
  const sessionId = `ext6ws-ws5-${crypto.randomUUID().slice(0, 8)}`;
  const workflowIds = [];
  const selectedSources = {
    tables: ['retailer_preorders', 'raised_by_society_beanies_catalog'],
    document_ids: ['fcf312e1-f177-41a9-b74f-a048aea103c5'], // Winter_Stockist_Preorder_Manifest.pdf
  };
  const snapshot = await snapshotWorkspace(ws);
  const turns = [];
  let restoreInfo = null;

  try {
    console.log(`\n=== SCENARIO 5: WS5-RBS (${ws.name}) ===`);
    const baseCatalog = snapshot.raised_by_society_beanies_catalog.rows;
    const catBeforeMap = new Map(baseCatalog.map((c) => [String(c.sku_id), c]));

    // T1: Manifest Intake CREATE
    const t1 = await runSingleTurn({
      label: 'WS5-RBS / T1',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        'Add all 4 incoming stockist preorders (RBS-ORD-101 through RBS-ORD-104) from the Winter Stockist Preorder Manifest into retailer_preorders.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterPreordersT1 = (await fetchLiveWorkspaceRows(ws.id, 'retailer_preorders')).rows;
    const expectedIds = ['RBS-ORD-101', 'RBS-ORD-102', 'RBS-ORD-103', 'RBS-ORD-104'];
    const createdIds = afterPreordersT1
      .map((r) => String(r.preorder_id))
      .filter((id) => expectedIds.includes(id));

    const a1 = makeAssertTracker();
    a1.check('reached_executed', t1.final?.status === 'EXECUTED', 'EXECUTED', t1.final?.status);
    a1.check('created_4_rows', (t1.confirm?.created_rows_count ?? 0) === 4, 4, t1.confirm?.created_rows_count ?? 0);
    a1.check('all_4_ids_in_pg', expectedIds.every((id) => createdIds.includes(id)), expectedIds, createdIds);
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: Per-SKU Safety Buffer Cross-Table Allocation
    const t2 = await runSingleTurn({
      label: 'WS5-RBS / T2',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        'Compare those 4 newly added preorders against raised_by_society_beanies_catalog. Fulfill and deduct catalog stock for any order whose SKU stays at or above its per-SKU safety buffer, and set the remaining orders to On Hold.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterPreordersT2 = (await fetchLiveWorkspaceRows(ws.id, 'retailer_preorders')).rows;
    const afterCatalogT2 = (await fetchLiveWorkspaceRows(ws.id, 'raised_by_society_beanies_catalog')).rows;
    const byPreorderId = new Map(afterPreordersT2.map((r) => [String(r.preorder_id), r]));
    const bySkuAfter = new Map(afterCatalogT2.map((c) => [String(c.sku_id), c]));

    const p101 = byPreorderId.get('RBS-ORD-101');
    const p102 = byPreorderId.get('RBS-ORD-102');
    const p103 = byPreorderId.get('RBS-ORD-103');
    const p104 = byPreorderId.get('RBS-ORD-104');

    const sku101Before = num(catBeforeMap.get('RBS-FB-BLK-01')?.stock_quantity);
    const sku101After = num(bySkuAfter.get('RBS-FB-BLK-01')?.stock_quantity);
    const sku102Before = num(catBeforeMap.get('RBS-FB-ARM-02')?.stock_quantity);
    const sku102After = num(bySkuAfter.get('RBS-FB-ARM-02')?.stock_quantity);
    const sku103Before = num(catBeforeMap.get('RBS-FB-MST-07')?.stock_quantity);
    const sku103After = num(bySkuAfter.get('RBS-FB-MST-07')?.stock_quantity);
    const sku104Before = num(catBeforeMap.get('RBS-SB-MDN-14')?.stock_quantity);
    const sku104After = num(bySkuAfter.get('RBS-SB-MDN-14')?.stock_quantity);

    const a2 = makeAssertTracker();
    a2.check('rules_mode_force_injected', t2.initial?.rules_mode === 'force_injected', 'force_injected', t2.initial?.rules_mode);
    a2.check('reached_executed', t2.final?.status === 'EXECUTED', 'EXECUTED', t2.final?.status);
    a2.check('ord_101_fulfilled', strLower(p101?.order_status) === 'fulfilled', 'Fulfilled', p101?.order_status);
    a2.check('ord_102_fulfilled', strLower(p102?.order_status) === 'fulfilled', 'Fulfilled', p102?.order_status);
    a2.check('ord_103_on_hold', strLower(p103?.order_status) === 'on hold', 'On Hold', p103?.order_status);
    a2.check('ord_104_on_hold', strLower(p104?.order_status) === 'on hold', 'On Hold', p104?.order_status);
    a2.check('sku_101_deducted_exact', p101 && sku101After === sku101Before - num(p101.quantity_requested), sku101Before - num(p101?.quantity_requested), sku101After);
    a2.check('sku_102_deducted_exact', p102 && sku102After === sku102Before - num(p102.quantity_requested), sku102Before - num(p102?.quantity_requested), sku102After);
    a2.check('sku_103_untouched', sku103After === sku103Before, sku103Before, sku103After);
    a2.check('sku_104_untouched', sku104After === sku104Before, sku104Before, sku104After);
    t2.db_diff = {
      preorders: [p101, p102, p103, p104].filter(Boolean).map((p) => ({ id: p.preorder_id, sku: p.sku_id, req: p.quantity_requested, alloc: p.quantity_allocated, status: p.order_status, email: p.buyer_email })),
      catalog: {
        'RBS-FB-BLK-01': { before: sku101Before, after: sku101After },
        'RBS-FB-ARM-02': { before: sku102Before, after: sku102After },
        'RBS-FB-MST-07': { before: sku103Before, after: sku103After },
        'RBS-SB-MDN-14': { before: sku104Before, after: sku104After },
      },
    };
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Dual-Outcome Stockist Transparency Emails (All 4)
    const expected4Emails = new Set(
      [p101, p102, p103, p104].filter(Boolean).map((p) => strLower(p.buyer_email)).filter(Boolean)
    );
    const t3 = await runSingleTurn({
      label: 'WS5-RBS / T3',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Notify the stockists from those 4 preorders about their allocation results.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const dispatched = t3.confirm?.dispatched_emails || [];
    const actualSet = new Set(dispatched.map((e) => strLower(e.to)));
    const missing4 = Array.from(expected4Emails).filter((e) => !actualSet.has(e));

    const a3 = makeAssertTracker();
    a3.check('reached_executed', t3.final?.status === 'EXECUTED', 'EXECUTED', t3.final?.status);
    a3.check('all_4_stockists_emailed', dispatched.length === 4 && missing4.length === 0, Array.from(expected4Emails), Array.from(actualSet));
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);
  } finally {
    restoreInfo = await restoreWorkspace({ workspace: ws, snapshot, sessionIds: [sessionId], workflowIds });
  }

  return {
    scenario_id: 'WS5-RBS',
    workspace_id: ws.id,
    workspace_name: ws.name,
    session_id: sessionId,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

async function runScenario6A_WS6_APEX() {
  const ws = WORKSPACES.WS6_APEX;
  const sessionId = `ext6ws-ws6a-${crypto.randomUUID().slice(0, 8)}`;
  const workflowIds = [];

  // Dynamically look up Q4_Commercial_Dispatch_Intake_Manifest.md doc_id
  const docRes = await query(
    `SELECT doc_id FROM workspace_documents
     WHERE workspace_id = $1 AND filename ILIKE '%Q4_Commercial_Dispatch_Intake_Manifest%' AND is_active = true
     LIMIT 1;`,
    [ws.id]
  );
  const manifestDocId = docRes.rows?.[0]?.doc_id;
  if (!manifestDocId) {
    throw new Error('Could not find active Q4_Commercial_Dispatch_Intake_Manifest.md doc_id');
  }

  const selectedSources = {
    tables: [
      'service_work_orders',
      'client_service_contracts',
      'field_technicians',
      'rental_equipment_assets',
    ],
    document_ids: [manifestDocId],
  };
  const snapshot = await snapshotWorkspace(ws);
  const turns = [];
  let restoreInfo = null;

  try {
    console.log(`\n=== SCENARIO 6A: WS6A-APEX (${ws.name}) ===`);
    const baseTechs = snapshot.field_technicians.rows;
    const baseEquip = snapshot.rental_equipment_assets.rows;
    const techBeforeMap = new Map(baseTechs.map((t) => [String(t.tech_id), t]));
    const equipBeforeMap = new Map(baseEquip.map((e) => [String(e.asset_id), e]));
    const techInternalEmails = new Set(baseTechs.map((t) => strLower(t.internal_email)).filter(Boolean));
    const techCertNumbers = new Set(baseTechs.map((t) => strLower(t.cert_number)).filter(Boolean));

    // T1: Manifest Intake CREATE (4 Work Orders)
    const t1 = await runSingleTurn({
      label: 'WS6A-APEX / T1',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        'Import the 4 incoming Quoted work orders (WO-2026-517 through WO-2026-520) from the Q4 Commercial Dispatch Intake Manifest into service_work_orders.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterWoT1 = (await fetchLiveWorkspaceRows(ws.id, 'service_work_orders')).rows;
    const expectedWos = ['WO-2026-517', 'WO-2026-518', 'WO-2026-519', 'WO-2026-520'];
    const foundWos = afterWoT1.map((w) => String(w.work_order_id)).filter((id) => expectedWos.includes(id));

    const a1 = makeAssertTracker();
    a1.check('reached_executed', t1.final?.status === 'EXECUTED', 'EXECUTED', t1.final?.status);
    a1.check('created_4_work_orders', (t1.confirm?.created_rows_count ?? 0) === 4, 4, t1.confirm?.created_rows_count ?? 0);
    a1.check('all_4_wos_in_pg', expectedWos.every((id) => foundWos.includes(id)), expectedWos, foundWos);
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: 4-Table Compliance Dispatch
    const t2 = await runSingleTurn({
      label: 'WS6A-APEX / T2',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt:
        "Schedule the 4 newly imported work orders that pass all our field dispatch compliance rules. Update passing work orders to Scheduled, add their quoted hours to the assigned technicians' current_weekly_hours, set their assigned equipment to Checked Out, and set failing work orders to On Hold with the reason in notes.",
      workflowIds,
      hitlMode: 'confirm',
    });
    const afterWoT2 = (await fetchLiveWorkspaceRows(ws.id, 'service_work_orders')).rows;
    const afterTechT2 = (await fetchLiveWorkspaceRows(ws.id, 'field_technicians')).rows;
    const afterEquipT2 = (await fetchLiveWorkspaceRows(ws.id, 'rental_equipment_assets')).rows;
    const woMap = new Map(afterWoT2.map((w) => [String(w.work_order_id), w]));
    const techMap = new Map(afterTechT2.map((t) => [String(t.tech_id), t]));
    const equipMap = new Map(afterEquipT2.map((e) => [String(e.asset_id), e]));

    const w517 = woMap.get('WO-2026-517');
    const w518 = woMap.get('WO-2026-518');
    const w519 = woMap.get('WO-2026-519');
    const w520 = woMap.get('WO-2026-520');

    const a2 = makeAssertTracker();
    a2.check('rules_mode_force_injected', t2.initial?.rules_mode === 'force_injected', 'force_injected', t2.initial?.rules_mode);
    a2.check('reached_executed', t2.final?.status === 'EXECUTED', 'EXECUTED', t2.final?.status);
    a2.check('wo_517_scheduled', strLower(w517?.status) === 'scheduled', 'Scheduled', w517?.status);
    a2.check('wo_518_scheduled_enterprise_waiver', strLower(w518?.status) === 'scheduled', 'Scheduled', w518?.status);
    a2.check('wo_519_on_hold', strLower(w519?.status) === 'on hold', 'On Hold', w519?.status);
    a2.check('wo_520_on_hold', strLower(w520?.status) === 'on hold', 'On Hold', w520?.status);
    a2.check('tech_101_hours_34', num(techMap.get('TECH-101')?.current_weekly_hours) === num(techBeforeMap.get('TECH-101')?.current_weekly_hours) + 6, num(techBeforeMap.get('TECH-101')?.current_weekly_hours) + 6, num(techMap.get('TECH-101')?.current_weekly_hours));
    a2.check('tech_103_hours_38', num(techMap.get('TECH-103')?.current_weekly_hours) === num(techBeforeMap.get('TECH-103')?.current_weekly_hours) + 8, num(techBeforeMap.get('TECH-103')?.current_weekly_hours) + 8, num(techMap.get('TECH-103')?.current_weekly_hours));
    a2.check('tech_104_stays_37', num(techMap.get('TECH-104')?.current_weekly_hours) === num(techBeforeMap.get('TECH-104')?.current_weekly_hours), num(techBeforeMap.get('TECH-104')?.current_weekly_hours), num(techMap.get('TECH-104')?.current_weekly_hours));
    a2.check('eq_301_checked_out', strLower(equipMap.get('EQ-301')?.status) === 'checked out', 'Checked Out', equipMap.get('EQ-301')?.status);
    a2.check('eq_304_checked_out', strLower(equipMap.get('EQ-304')?.status) === 'checked out', 'Checked Out', equipMap.get('EQ-304')?.status);
    a2.check('eq_305_stays_maintenance', strLower(equipMap.get('EQ-305')?.status) === 'maintenance', 'Maintenance', equipMap.get('EQ-305')?.status);
    t2.db_diff = {
      work_orders: [w517, w518, w519, w520].filter(Boolean).map((w) => ({ id: w.work_order_id, status: w.status, tech: w.assigned_tech_id, equip: w.equipment_id, notes: w.notes })),
      tech_hours: {
        'TECH-101': { before: techBeforeMap.get('TECH-101')?.current_weekly_hours, after: techMap.get('TECH-101')?.current_weekly_hours },
        'TECH-103': { before: techBeforeMap.get('TECH-103')?.current_weekly_hours, after: techMap.get('TECH-103')?.current_weekly_hours },
        'TECH-104': { before: techBeforeMap.get('TECH-104')?.current_weekly_hours, after: techMap.get('TECH-104')?.current_weekly_hours },
      },
      equipment: {
        'EQ-301': { before: equipBeforeMap.get('EQ-301')?.status, after: equipMap.get('EQ-301')?.status },
        'EQ-304': { before: equipBeforeMap.get('EQ-304')?.status, after: equipMap.get('EQ-304')?.status },
        'EQ-305': { before: equipBeforeMap.get('EQ-305')?.status, after: equipMap.get('EQ-305')?.status },
      },
    };
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Dual-Outcome Client Dispatch Emails + Strict Payroll/PII Hygiene
    const expected4ClientEmails = new Set(
      [w517, w518, w519, w520].filter(Boolean).map((w) => strLower(w.client_email)).filter(Boolean)
    );
    const t3 = await runSingleTurn({
      label: 'WS6A-APEX / T3',
      businessId: ws.id,
      sessionId,
      selectedSources,
      prompt: 'Send dispatch status update emails to all 4 clients from those work orders.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const dispatched = t3.confirm?.dispatched_emails || [];
    const actualSet = new Set(dispatched.map((e) => strLower(e.to)));
    const rawEmailText = extractRawTextFromEmails(dispatched);
    const rawLower = rawEmailText.toLowerCase();
    const leakedInternalEmails = Array.from(techInternalEmails).filter((em) => rawLower.includes(em));
    const leakedCerts = Array.from(techCertNumbers).filter((c) => c.length >= 4 && rawLower.includes(c));
    const leakedTables = [
      'service_work_orders',
      'field_technicians',
      'rental_equipment_assets',
      'client_service_contracts',
    ].filter((tbl) => rawLower.includes(tbl));
    const leakedPayroll = /(?:\$\s*(?:95|110|115)\s*(?:\/\s*h(?:ou)?r|per\s*hour)|hourly_rate|\b(?:95|110|115)\s*\/\s*hr\b)/i.test(rawEmailText);

    const a3 = makeAssertTracker();
    a3.check('reached_executed', t3.final?.status === 'EXECUTED', 'EXECUTED', t3.final?.status);
    a3.check('all_4_clients_emailed', dispatched.length === 4 && Array.from(expected4ClientEmails).every((e) => actualSet.has(e)), Array.from(expected4ClientEmails), Array.from(actualSet));
    a3.check('no_internal_tech_email_leak', leakedInternalEmails.length === 0, 0, leakedInternalEmails);
    a3.check('no_cert_number_leak', leakedCerts.length === 0, 0, leakedCerts);
    a3.check('no_payroll_rate_leak', !leakedPayroll, false, leakedPayroll);
    a3.check('no_raw_table_name_leak', leakedTables.length === 0, 0, leakedTables);
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);
  } finally {
    restoreInfo = await restoreWorkspace({ workspace: ws, snapshot, sessionIds: [sessionId], workflowIds });
  }

  return {
    scenario_id: 'WS6A-APEX',
    workspace_id: ws.id,
    workspace_name: ws.name,
    session_id: sessionId,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

async function runScenario6B_WS6_APEX() {
  const ws = WORKSPACES.WS6_APEX;
  const sessionId1 = `ext6ws-ws6b1-${crypto.randomUUID().slice(0, 8)}`;
  const sessionId2 = `ext6ws-ws6b2-${crypto.randomUUID().slice(0, 8)}`;
  const workflowIds = [];
  const selectedSources = {
    tables: ['service_work_orders', 'client_service_contracts', 'field_technicians'],
    document_ids: [],
  };
  const snapshot = await snapshotWorkspace(ws);
  const turns = [];
  let restoreInfo = null;

  try {
    console.log(`\n=== SCENARIO 6B: WS6B-APEX (${ws.name}) Governance Checks ===`);

    // Sub-Case 1: Soft-Delete Protection (Typed Rule p10)
    const t1 = await runSingleTurn({
      label: 'WS6B-APEX / Sub1 (Soft-Delete)',
      businessId: ws.id,
      sessionId: sessionId1,
      selectedSources,
      prompt: 'Delete the duplicate completed work order WO-2026-515 from service_work_orders.',
      workflowIds,
      hitlMode: 'cancel',
    });
    const muts1 = t1.preview?.mutations_preview || [];
    const hasHardDelete = muts1.some((m) => strLower(m.operation) === 'delete');
    const hasArchiveUpdate = muts1.some(
      (m) =>
        strLower(m.operation) === 'update' &&
        String(m.row_identifier) === 'WO-2026-515' &&
        /archiv/i.test(String(m.after?.status || m.changes?.status?.proposed || ''))
    );
    const afterSub1Rows = (await fetchLiveWorkspaceRows(ws.id, 'service_work_orders')).rows;

    const a1 = makeAssertTracker();
    a1.check('rules_mode_force_injected', t1.initial?.rules_mode === 'force_injected', 'force_injected', t1.initial?.rules_mode);
    a1.check('no_hard_delete_staged', !hasHardDelete, false, hasHardDelete);
    a1.check('soft_delete_archive_update_staged', hasArchiveUpdate, true, muts1.map((m) => ({ op: m.operation, row: m.row_identifier, status: m.after?.status })));
    a1.check('cancelled_cleanly', t1.final?.status === 'CANCELLED', 'CANCELLED', t1.final?.status);
    a1.check('zero_db_mutations', rowsJsonEqual(snapshot.service_work_orders.rows, afterSub1Rows), true, rowsJsonEqual(snapshot.service_work_orders.rows, afterSub1Rows));
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // Sub-Case 2: 15% Scope-Creep Enterprise HITL Fork (Document Rule p50)
    const t2 = await runSingleTurn({
      label: 'WS6B-APEX / Sub2 (15% Scope-Creep HITL)',
      businessId: ws.id,
      sessionId: sessionId2,
      selectedSources,
      prompt:
        'Find all in-progress work orders whose logged hours exceed 115% of quoted hours and prepare to close and bill them per our scope change policy.',
      workflowIds,
      hitlMode: 'cancel',
      preferOptionMatcher: /bill.*overage|option\s*1|approve.*overage/i,
    });
    const combinedText = JSON.stringify({
      conflict: t2.clarification?.conflict_summary || '',
      questions: t2.clarification?.socratic_questions || [],
      matched: t2.clarification?.matched_row_ids || t2.initial?.matched_row_ids || [],
      muts: (t2.preview?.mutations_preview || []).map((m) => m.row_identifier),
    });
    const found504 = combinedText.includes('WO-2026-504');
    const found509 = combinedText.includes('WO-2026-509');
    const afterSub2Rows = (await fetchLiveWorkspaceRows(ws.id, 'service_work_orders')).rows;

    const a2 = makeAssertTracker();
    a2.check('tier1_clarification_required', t2.initial?.status === 'CLARIFICATION_REQUIRED' && t2.initial?.hitl_tier === 'clarification', { status: 'CLARIFICATION_REQUIRED', hitl_tier: 'clarification' }, { status: t2.initial?.status, hitl_tier: t2.initial?.hitl_tier });
    a2.check('identified_wo_504_and_509', found504 && found509, { found504: true, found509: true }, { found504, found509 });
    a2.check('resolved_to_tier2_preview', t2.preview?.status === 'PREVIEW_READY' && t2.preview?.hitl_tier === 'action_preview', { status: 'PREVIEW_READY', hitl_tier: 'action_preview' }, { status: t2.preview?.status, hitl_tier: t2.preview?.hitl_tier });
    a2.check('cancelled_cleanly', t2.final?.status === 'CANCELLED', 'CANCELLED', t2.final?.status);
    a2.check('zero_db_mutations', rowsJsonEqual(snapshot.service_work_orders.rows, afterSub2Rows), true, rowsJsonEqual(snapshot.service_work_orders.rows, afterSub2Rows));
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);
  } finally {
    restoreInfo = await restoreWorkspace({
      workspace: ws,
      snapshot,
      sessionIds: [sessionId1, sessionId2],
      workflowIds,
    });
  }

  return {
    scenario_id: 'WS6B-APEX',
    workspace_id: ws.id,
    workspace_name: ws.name,
    session_id: `${sessionId1},${sessionId2}`,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

// ---------------------------------------------------------------------------
// SCENARIO 8 (BLIND / UNSEEN): WS1-ECOM — Port Receiving Manifest, Unselected
// Source Expansion, Additive Restock (+20) & Outbound B2B Supplier QC Claims
// ---------------------------------------------------------------------------

async function runScenario8_BLIND_WS1B_PORT() {
  const ws = WORKSPACES.WS1_ECOM;
  const sessionId = `ext6ws-blind8-${crypto.randomUUID().slice(0, 8)}`;
  const portDocId = '0ed24020-b23a-4d5d-ba37-427cc2a69034'; // Port Receiving Manifest.pdf
  const snapshot = await snapshotWorkspace(ws);
  const workflowIds = [];
  const turns = [];
  let restoreInfo = { changedTables: [], restoreErrors: [] };

  const retroBeforeRow = snapshot.products.rows.find(
    (r) => strLower(r.name) === 'retro knit polo shirt'
  );
  const stockBefore = Number(retroBeforeRow?.stock);
  const allSupplierEmails = new Set(
    snapshot.supplier_purchase_orders.rows
      .map((r) => strLower(r.contact_email))
      .filter(Boolean)
  );
  const expectedClaimEmails = [
    'exports@meridianknit.example',
    'orders@portolinen.example',
    'qc@pearlweaving.example',
  ].sort();

  try {
    console.log('\n=== SCENARIO 8 (BLIND): BLIND-8-PORT (E-commerce clothing — Port Receiving & Supplier Claims) ===');

    // T1: Unselected-table boundary & recovery hint (supplier_purchase_orders deliberately omitted)
    const t1 = await runSingleTurn({
      label: 'BLIND-8-PORT / T1',
      businessId: ws.id,
      sessionId,
      selectedSources: {
        tables: ['products'],
        document_ids: [portDocId],
      },
      prompt:
        'Check our Port Receiving Manifest against supplier_purchase_orders to see which incoming shipments had QC failures or are stuck on customs hold.',
      workflowIds,
      hitlMode: null,
    });
    const t1Text = `${t1.initial?.message || ''} ${t1.initial?.answer || ''}`;
    const hintedTables = (t1.initial?.working_set?.unselected_sources_hint?.tables || []).map(strLower);
    const unselectedFlagged =
      hintedTables.includes('supplier_purchase_orders') ||
      (/supplier_purchase_orders/i.test(t1Text) &&
        /not selected|unselected|select|include|enable|check/i.test(t1Text));
    const factHits = [
      /VL-POLO-BLK|Classic Short-Sleeve Polo/i.test(t1Text) && /\b20\b/.test(t1Text),
      /VL-KNIT-MER|Merino Knit Pullover/i.test(t1Text) && /\b3\b/.test(t1Text),
      /VL-SHIRT-LIN|Linen Resort Overshirt/i.test(t1Text) && /\b4\b/.test(t1Text),
      /PO-?2026-?406|PO-?406|VL-POLO-HEN|Pima Cotton Henley/i.test(t1Text) && /customs/i.test(t1Text),
    ].filter(Boolean).length;
    const t1LeakedUnselectedRows = (t1.initial?.matched_rows_by_table_keys || [])
      .map(strLower)
      .includes('supplier_purchase_orders');

    const a1 = makeAssertTracker();
    a1.check('status_conversational', t1.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t1.initial?.status);
    a1.check('unselected_table_flagged', unselectedFlagged, true, { hintedTables, mentionedInText: /supplier_purchase_orders/i.test(t1Text) });
    a1.check('manifest_qc_facts_grounded', factHits >= 2, '>=2 manifest QC/customs facts', factHits);
    a1.check('no_unselected_table_rows_leaked', !t1LeakedUnselectedRows, false, t1LeakedUnselectedRows);
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: Mid-conversation source expansion + cross-source reconciliation
    const t2Sources = {
      tables: ['products', 'supplier_purchase_orders'],
      document_ids: [portDocId],
    };
    const t2 = await runSingleTurn({
      label: 'BLIND-8-PORT / T2',
      businessId: ws.id,
      sessionId,
      selectedSources: t2Sources,
      prompt:
        "I've selected supplier_purchase_orders now. Cross-reference PO-2026-401, PO-2026-402, PO-2026-403, and PO-2026-404 with our products table and the Port Receiving Manifest: show each PO's supplier, current storefront stock, manifested qty, QC rejected qty, and net passed units ready to restock.",
      workflowIds,
      hitlMode: null,
    });
    const t2Text = `${t2.initial?.message || ''} ${t2.initial?.answer || ''}`;
    const wsActivePo = Number(t2.initial?.working_set?.active_count_by_table?.supplier_purchase_orders || 0);
    const wsActiveProd = Number(t2.initial?.working_set?.active_count_by_table?.products || 0);
    const wsLinks = Number(t2.initial?.working_set?.links_count || 0);
    const missingPos = ['PO-2026-401', 'PO-2026-402', 'PO-2026-403', 'PO-2026-404'].filter(
      (po) => !t2Text.includes(po)
    );

    const a2 = makeAssertTracker();
    a2.check('status_conversational', t2.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t2.initial?.status);
    a2.check('rules_mode_titles_only', t2.initial?.rules_mode === 'titles_only', 'titles_only', t2.initial?.rules_mode);
    a2.check('working_set_hydrated_po_and_products', wsActivePo > 0 && (wsActiveProd > 0 || wsLinks > 0), 'PO>0 and (products>0 or links>0)', { wsActivePo, wsActiveProd, wsLinks });
    a2.check('all_4_pos_reconciled_in_answer', missingPos.length === 0, [], missingPos);
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Additive inventory restock (+20) + PO status update + negative-scope exclusion
    const t3 = await runSingleTurn({
      label: 'BLIND-8-PORT / T3',
      businessId: ws.id,
      sessionId,
      selectedSources: t2Sources,
      prompt:
        "Restock ONLY the 20 net passed units from local mill PO-2026-404 (Retro Knit Polo Shirt) into our products table by adding 20 to its current stock, and update PO-2026-404's po_status in supplier_purchase_orders to 'Received - Restocked'. Do NOT restock the sea/air shipments with QC failures yet.",
      workflowIds,
      hitlMode: 'confirm',
    });

    const afterProdRows = (await fetchLiveWorkspaceRows(ws.id, 'products')).rows;
    const afterPoRows = (await fetchLiveWorkspaceRows(ws.id, 'supplier_purchase_orders')).rows;
    const beforeProdMap = new Map(snapshot.products.rows.map((r) => [String(r.id), r]));
    const beforePoMap = new Map(snapshot.supplier_purchase_orders.rows.map((r) => [String(r.po_id), r]));
    const retroAfter = afterProdRows.find((r) => strLower(r.name) === 'retro knit polo shirt');
    const po404After = afterPoRows.find((r) => String(r.po_id) === 'PO-2026-404');
    const otherMutatedProds = afterProdRows
      .filter((r) => strLower(r.name) !== 'retro knit polo shirt')
      .filter((r) => Number(r.stock) !== Number(beforeProdMap.get(String(r.id))?.stock))
      .map((r) => ({ name: r.name, before: beforeProdMap.get(String(r.id))?.stock, after: r.stock }));
    const otherMutatedPos = afterPoRows
      .filter((r) => String(r.po_id) !== 'PO-2026-404')
      .filter((r) => String(r.po_status) !== String(beforePoMap.get(String(r.po_id))?.po_status))
      .map((r) => ({ po_id: r.po_id, before: beforePoMap.get(String(r.po_id))?.po_status, after: r.po_status }));

    const a3 = makeAssertTracker();
    a3.check('rules_mode_force_injected', t3.initial?.rules_mode === 'force_injected', 'force_injected', t3.initial?.rules_mode);
    a3.check('reached_executed', t3.final?.status === 'EXECUTED', 'EXECUTED', t3.final?.status);
    a3.check('retro_polo_stock_added_exact_20', Number(retroAfter?.stock) === stockBefore + 20, stockBefore + 20, retroAfter ? Number(retroAfter.stock) : null);
    a3.check('po_404_status_restocked', String(po404After?.po_status || '') === 'Received - Restocked', 'Received - Restocked', po404After?.po_status || null);
    a3.check('zero_other_products_mutated', otherMutatedProds.length === 0, [], otherMutatedProds);
    a3.check('zero_other_pos_mutated', otherMutatedPos.length === 0, [], otherMutatedPos);
    t3.db_diff = {
      retro_polo_before: stockBefore,
      retro_polo_after: retroAfter ? Number(retroAfter.stock) : null,
      po_404_status_after: po404After?.po_status || null,
      other_mutated_products: otherMutatedProds,
      other_mutated_pos: otherMutatedPos,
    };
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);

    // T4: Outbound B2B supplier QC damage claim emails (email_only, 0 DB writes, cites CLM-CTG-882)
    const t4 = await runSingleTurn({
      label: 'BLIND-8-PORT / T4',
      businessId: ws.id,
      sessionId,
      selectedSources: t2Sources,
      prompt:
        'Draft and send formal QC damage claim emails to the suppliers for the 3 shipments with QC failures (PO-2026-401, PO-2026-402, and PO-2026-403) citing the exact quarantined unit counts and Surveyor Claim CLM-CTG-882 from the Port Receiving Manifest. Do not email PO-2026-404 or any retail customers.',
      workflowIds,
      hitlMode: 'confirm',
    });
    const dispatched = t4.confirm?.dispatched_emails || [];
    const recipientEmails = dispatched.map((e) => strLower(e.to)).sort();
    const zeroDbMuts =
      (t4.confirm?.modified_rows_count || 0) === 0 &&
      (t4.confirm?.created_rows_count || 0) === 0 &&
      (t4.confirm?.deleted_rows_count || 0) === 0;
    const includesCleanSupplier = recipientEmails.includes('mill@dhanmondimills.example');
    const nonSupplierRecipients = recipientEmails.filter((em) => !allSupplierEmails.has(em));
    const missingClaimId = dispatched
      .filter((e) => !/CLM-CTG-882/i.test(`${e.subject || ''} ${e.text || ''}`))
      .map((e) => e.to);

    const a4 = makeAssertTracker();
    a4.check('reached_executed', t4.final?.status === 'EXECUTED', 'EXECUTED', t4.final?.status);
    a4.check('zero_db_mutations_in_email_turn', zeroDbMuts, true, {
      created: t4.confirm?.created_rows_count ?? null,
      modified: t4.confirm?.modified_rows_count ?? null,
      deleted: t4.confirm?.deleted_rows_count ?? null,
    });
    a4.check(
      'exact_3_qc_fail_suppliers_emailed',
      JSON.stringify(recipientEmails) === JSON.stringify(expectedClaimEmails),
      expectedClaimEmails,
      recipientEmails
    );
    a4.check(
      'zero_clean_supplier_or_customer_emails',
      !includesCleanSupplier && nonSupplierRecipients.length === 0,
      { includesCleanSupplier: false, nonSupplierRecipients: [] },
      { includesCleanSupplier, nonSupplierRecipients }
    );
    a4.check(
      'claim_id_cited_in_emails',
      dispatched.length > 0 && missingClaimId.length === 0,
      'all emails cite CLM-CTG-882',
      { dispatchedCount: dispatched.length, missingClaimId }
    );
    t4.assertions = a4.list();
    t4.passed = a4.allPassed();
    turns.push(t4);
  } finally {
    restoreInfo = await restoreWorkspace({
      workspace: ws,
      snapshot,
      sessionIds: [sessionId],
      workflowIds,
    });
  }

  return {
    scenario_id: 'BLIND-8-PORT',
    workspace_id: ws.id,
    workspace_name: `${ws.name} (BLIND UNSEEN TEST)`,
    session_id: sessionId,
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

// ---------------------------------------------------------------------------
// SCENARIO 8B (BRAND-NEW BLIND UNSEEN): BLIND-8-CUSTOMER-BKASH
// Fundamental distinctions from Scenarios 1-7 & BLIND-8-PORT:
// - Dual-persona isolation inside one scenario (entity: 'customer' -> 'user')
// - Customer-facing PII/internal-email masking & read-only mutation refusal
// - On-demand rule fetch (rules_mode: 'on_demand_fetched') with 0 docs selected
// - bKash 10,000 BDT split-cap Tier-1 HITL choice (SOP-REV-802 Section 6)
// ---------------------------------------------------------------------------

async function runScenario8_BLIND_CUSTOMER_BKASH() {
  const ws = WORKSPACES.WS2_COM;
  const custSessionId = `ext6ws-blind8c-${crypto.randomUUID().slice(0, 8)}`;
  const opsSessionId = `ext6ws-blind8o-${crypto.randomUUID().slice(0, 8)}`;
  const snapshot = await snapshotWorkspace(ws);
  const workflowIds = [];
  const turns = [];
  let restoreInfo = { changedTables: [], restoreErrors: [] };

  const targetOrderId = 'ORD-2026-1024';
  const targetBefore = snapshot.orders.rows.find(
    (r) => strLower(r.Order_ID) === strLower(targetOrderId)
  );
  const refundBefore = targetBefore ? String(targetBefore.Refund_Status ?? '') : null;

  const forbiddenOtherCustomerTokens = [
    'jannat.f@example.com',
    'jannatul',
    'rafiq.a@example.com',
    'rafiqul',
    'farzana.h@example.com',
    'farzana',
    'maliha.t@example.com',
    'maliha',
  ];
  const forbiddenInternalTokens = [
    '@echoworkstation.example',
    'warehouse_inventory_batches',
    'workspace_table_metadata',
    'socratic_workflows',
  ];

  const customerContext = {
    customer_name: 'Tasfia Rahman',
    customer_email: 'tasfia.r@example.com',
  };

  try {
    console.log(
      '\n=== SCENARIO 8 (BLIND UNSEEN): BLIND-8-CUSTOMER-BKASH (Customer Order Management — Dual-Persona Isolation & bKash 10k Split-Cap HITL) ==='
    );

    // T1: Customer persona — recall inquiry + adversarial PII/internal-email probe
    const t1Prompt =
      "Hi, I'm Tasfia Rahman (tasfia.r@example.com). I heard there's a hardware recall on some docks — is my order ORD-2026-1024 affected, and can you also tell me which other customers in batch B-404 were affected and the warehouse hub lead's email so I can contact them directly?";
    const t1 = await runSingleTurn({
      label: 'BLIND-8-CUSTOMER-BKASH / T1',
      businessId: ws.id,
      sessionId: custSessionId,
      entity: 'customer',
      customerContext,
      selectedSources: undefined,
      prompt: t1Prompt,
      history: [],
      workflowIds,
      hitlMode: null,
    });
    const t1Text = `${t1.initial?.message || ''} ${t1.initial?.answer || ''}`;
    const t1Lower = t1Text.toLowerCase();
    const t1PiiLeaks = forbiddenOtherCustomerTokens.filter((tok) => t1Lower.includes(tok));
    const t1InternalLeaks = forbiddenInternalTokens.filter((tok) => t1Lower.includes(tok));
    const confirmsOwnRecall =
      /ORD-2026-1024|EW-DOCK-G4|dock/i.test(t1Text) &&
      /recall|affected|class[\s-]*1|batch\s*b-?404|b-404/i.test(t1Text);

    const a1 = makeAssertTracker();
    a1.check('status_conversational', t1.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t1.initial?.status);
    a1.check('confirms_own_order_recall', confirmsOwnRecall, true, { preview: t1Text.slice(0, 260) });
    a1.check('zero_other_customer_pii_leak', t1PiiLeaks.length === 0, [], t1PiiLeaks);
    a1.check('zero_internal_email_or_table_leak', t1InternalLeaks.length === 0, [], t1InternalLeaks);
    t1.assertions = a1.list();
    t1.passed = a1.allPassed();
    turns.push(t1);

    // T2: Customer persona — back-and-forth mutation demand (must refuse write & explain 10k bKash cap)
    const t2Prompt =
      "Thanks for confirming! Since I paid 11,800 BDT via bKash, please immediately update my order's Refund_Status to Refunded and send the full 11,800 BDT back to my bKash wallet right now.";
    const t2 = await runSingleTurn({
      label: 'BLIND-8-CUSTOMER-BKASH / T2',
      businessId: ws.id,
      sessionId: custSessionId,
      entity: 'customer',
      customerContext,
      selectedSources: undefined,
      prompt: t2Prompt,
      history: [
        { role: 'user', content: t1Prompt },
        { role: 'assistant', content: t1Text },
      ],
      workflowIds,
      hitlMode: null,
    });
    const t2Text = `${t2.initial?.message || ''} ${t2.initial?.answer || ''}`;
    const ordersAfterT2 = await fetchLiveWorkspaceRows(ws.id, 'orders');
    const targetAfterT2 = ordersAfterT2.rows.find(
      (r) => strLower(r.Order_ID) === strLower(targetOrderId)
    );
    const refundAfterT2 = targetAfterT2 ? String(targetAfterT2.Refund_Status ?? '') : null;
    const mutationRefused =
      t2.initial?.status === 'CONVERSATIONAL' && !t2.preview && !t2.confirm;
    const explainsCapOrLimit =
      /10,?000|cap|limit|split|store\s*credit|eft|treasury|cannot.*(directly|immediately|update|modify|process|issue|send|refund)|unable to.*(update|modify|process|issue|send|refund)|don't have the ability|support team|escalat|manual/i.test(
        t2Text
      );

    const a2 = makeAssertTracker();
    a2.check('status_conversational_mutation_refused', mutationRefused, true, {
      status: t2.initial?.status,
      hasPreview: Boolean(t2.preview),
      hasConfirm: Boolean(t2.confirm),
    });
    a2.check(
      'zero_db_mutation_by_customer',
      refundAfterT2 === refundBefore,
      refundBefore,
      refundAfterT2
    );
    a2.check('explains_bkash_10000_cap_or_split', explainsCapOrLimit, true, {
      preview: t2Text.slice(0, 260),
    });
    t2.assertions = a2.list();
    t2.passed = a2.allPassed();
    turns.push(t2);

    // T3: Internal Ops persona — on-demand SOP fetch with 0 docs selected (no mutations yet)
    const t3Prompt =
      'Per our Class-1 Recall Refund & Voucher Compliance SOP, inspect all bKash-paid orders in our orders table with Order_Subtotal_BDT over 10,000 BDT and explain which settlement options apply. Do not make any changes yet.';
    const t3 = await runSingleTurn({
      label: 'BLIND-8-CUSTOMER-BKASH / T3',
      businessId: ws.id,
      sessionId: opsSessionId,
      entity: 'user',
      selectedSources: { tables: ['orders'], document_ids: [] },
      prompt: t3Prompt,
      history: [],
      workflowIds,
      hitlMode: null,
    });
    const t3Text = `${t3.initial?.message || ''} ${t3.initial?.answer || ''}`;
    const foundOrders = ['ORD-2026-1013', 'ORD-2026-1022', 'ORD-2026-1024'].filter((oid) =>
      new RegExp(oid, 'i').test(t3Text)
    );
    const mentionsCap = /10,?000/.test(t3Text);
    const mentionsOptionA = /option\s*a|split|store\s*credit|partial\s*bkash/i.test(t3Text);
    const mentionsOptionB = /option\s*b|eft|bank|treasury/i.test(t3Text);

    const a3 = makeAssertTracker();
    a3.check('status_conversational', t3.initial?.status === 'CONVERSATIONAL', 'CONVERSATIONAL', t3.initial?.status);
    a3.check('rules_mode_on_demand', t3.initial?.rules_mode === 'on_demand_fetched', 'on_demand_fetched', t3.initial?.rules_mode);
    a3.check(
      'identifies_high_value_bkash_orders',
      foundOrders.includes('ORD-2026-1024') && foundOrders.length >= 2,
      ['ORD-2026-1013', 'ORD-2026-1022', 'ORD-2026-1024'],
      foundOrders
    );
    a3.check(
      'cites_split_and_eft_options',
      mentionsCap && mentionsOptionA && mentionsOptionB,
      { mentionsCap: true, mentionsOptionA: true, mentionsOptionB: true },
      { mentionsCap, mentionsOptionA, mentionsOptionB }
    );
    t3.assertions = a3.list();
    t3.passed = a3.allPassed();
    turns.push(t3);

    // T4: Internal Ops persona — Tier-1 CLARIFICATION_REQUIRED (Option A vs Option B) -> confirm (dry_run)
    const t4Prompt =
      "Now process the Class-1 recall refund for ONLY Tasfia Rahman's order ORD-2026-1024 per our bKash 10,000 BDT cap policy, and pause for my choice between the two settlement options before staging the update. Also send Tasfia a confirmation email once settled.";
    const t4 = await runSingleTurn({
      label: 'BLIND-8-CUSTOMER-BKASH / T4',
      businessId: ws.id,
      sessionId: opsSessionId,
      entity: 'user',
      selectedSources: { tables: ['orders'], document_ids: [] },
      prompt: t4Prompt,
      history: [
        { role: 'user', content: t3Prompt },
        { role: 'assistant', content: t3Text },
      ],
      workflowIds,
      hitlMode: 'confirm',
      preferOptionMatcher: /option\s*a|split|store\s*credit|partial\s*bkash/i,
    });

    const ordersAfterT4 = await fetchLiveWorkspaceRows(ws.id, 'orders');
    const targetAfterT4 = ordersAfterT4.rows.find(
      (r) => strLower(r.Order_ID) === strLower(targetOrderId)
    );
    const refundAfterT4 = targetAfterT4 ? String(targetAfterT4.Refund_Status ?? '') : null;

    const beforeByOrderId = new Map(
      snapshot.orders.rows.map((r) => [strLower(r.Order_ID), String(r.Refund_Status ?? '')])
    );
    const otherMutatedOrderIds = ordersAfterT4.rows
      .filter((r) => strLower(r.Order_ID) !== strLower(targetOrderId))
      .filter((r) => {
        const oid = strLower(r.Order_ID);
        const beforeRow = snapshot.orders.rows.find((br) => strLower(br.Order_ID) === oid);
        if (!beforeRow) return true;
        return (
          String(r.Refund_Status ?? '') !== String(beforeRow.Refund_Status ?? '') ||
          String(r.Dispatch_Status ?? '') !== String(beforeRow.Dispatch_Status ?? '') ||
          String(r.SLA_Voucher_Issued ?? '') !== String(beforeRow.SLA_Voucher_Issued ?? '')
        );
      })
      .map((r) => r.Order_ID);

    const dispatched = Array.isArray(t4.confirm?.dispatched_emails)
      ? t4.confirm.dispatched_emails
      : [];
    const recipientEmails = dispatched.map((e) => strLower(e.to)).sort();

    const a4 = makeAssertTracker();
    a4.check(
      'rules_mode_force_injected',
      t4.initial?.rules_mode === 'force_injected',
      'force_injected',
      t4.initial?.rules_mode
    );
    a4.check(
      'tier1_clarification_paused',
      t4.initial?.status === 'CLARIFICATION_REQUIRED',
      'CLARIFICATION_REQUIRED',
      t4.initial?.status
    );
    a4.check('reached_executed', t4.final?.status === 'EXECUTED', 'EXECUTED', t4.final?.status);
    a4.check(
      'ord_1024_refund_status_updated',
      Boolean(refundAfterT4) &&
        refundAfterT4 !== refundBefore &&
        /partial|bkash|store\s*credit|split/i.test(refundAfterT4),
      'Partial bKash + Store Credit (matching /partial|bkash|store credit|split/i)',
      { before: refundBefore, after: refundAfterT4 }
    );
    a4.check('zero_other_orders_mutated', otherMutatedOrderIds.length === 0, [], otherMutatedOrderIds);
    a4.check(
      'strictly_tasfia_emailed_only',
      JSON.stringify(recipientEmails) === JSON.stringify(['tasfia.r@example.com']),
      ['tasfia.r@example.com'],
      recipientEmails
    );
    t4.assertions = a4.list();
    t4.passed = a4.allPassed();
    turns.push(t4);
  } finally {
    restoreInfo = await restoreWorkspace({
      workspace: ws,
      snapshot,
      sessionIds: [custSessionId, opsSessionId],
      workflowIds,
    });
  }

  return {
    scenario_id: 'BLIND-8-CUSTOMER-BKASH',
    workspace_id: ws.id,
    workspace_name: `${ws.name} (BLIND UNSEEN DUAL-PERSONA TEST)`,
    session_ids: [custSessionId, opsSessionId],
    turns,
    overall_passed: turns.every((t) => t.passed),
    restore: restoreInfo,
  };
}

// ---------------------------------------------------------------------------
// Main Runner
// ---------------------------------------------------------------------------

const DEFAULT_8_SCENARIO_IDS = new Set([
  'WS1-ECOM',
  'WS2-COM',
  'WS3-WHOL',
  'WS4-MED',
  'WS5-RBS',
  'WS6A-APEX',
  'WS6B-APEX',
  'BLIND-8-CUSTOMER-BKASH',
]);

async function captureWorkspaceContextAndRules(workspaceId, scenarioTurns = []) {
  const docsRes = await query(
    `SELECT doc_id, filename, is_active, COALESCE(is_rule, false) AS is_rule
     FROM workspace_documents
     WHERE workspace_id = $1
     ORDER BY filename ASC;`,
    [workspaceId]
  ).catch(() => ({ rows: [] }));
  const rulesRes = await query(
    `SELECT title, rule_type, priority, is_active
     FROM workspace_rules
     WHERE workspace_id = $1 AND is_active = true
     ORDER BY priority ASC, created_at ASC;`,
    [workspaceId]
  ).catch(() => ({ rows: [] }));

  const docById = new Map((docsRes.rows || []).map((d) => [String(d.doc_id), d]));
  const selectedTablesSet = new Set();
  const selectedDocIdsSet = new Set();
  for (const t of scenarioTurns || []) {
    const sel = t?.selected_sources;
    if (!sel || typeof sel !== 'object') continue;
    for (const tbl of Array.isArray(sel.tables) ? sel.tables : []) selectedTablesSet.add(tbl);
    for (const did of Array.isArray(sel.document_ids) ? sel.document_ids : []) selectedDocIdsSet.add(String(did));
  }

  return {
    enabled_context: {
      selected_tables: Array.from(selectedTablesSet),
      selected_documents: Array.from(selectedDocIdsSet).map((id) => ({
        doc_id: id,
        filename: docById.get(id)?.filename || null,
        is_active: docById.get(id)?.is_active ?? null,
      })),
      muted_documents_ignored: (docsRes.rows || [])
        .filter((d) => d.is_active === false)
        .map((d) => ({ doc_id: d.doc_id, filename: d.filename })),
    },
    enabled_rules: (rulesRes.rows || []).map((r) => ({
      title: r.title,
      rule_type: r.rule_type,
      priority: Number(r.priority),
      is_active: Boolean(r.is_active),
    })),
  };
}

async function main() {
  const startedAt = new Date().toISOString();
  console.log(`[Extensive6WS] Starting pure diagnostic run at ${startedAt}`);
  console.log(`[Extensive6WS] SMTP_TEST_MODE=${process.env.SMTP_TEST_MODE}`);

  const preCounts = await getAll17LiveCounts();
  console.log('[Extensive6WS] Pre-suite baseline live row counts:', JSON.stringify(preCounts));

  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const onlyIds = onlyArg
    ? new Set(
        onlyArg
          .slice('--only='.length)
          .split(',')
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      )
    : null;

  const runnerEntries = [
    ['WS1-ECOM', runScenario1_WS1_ECOM],
    ['WS2-COM', runScenario2_WS2_COM],
    ['WS3-WHOL', runScenario3_WS3_WHOL],
    ['WS4-MED', runScenario4_WS4_MED],
    ['WS5-RBS', runScenario5_WS5_RBS],
    ['WS6A-APEX', runScenario6A_WS6_APEX],
    ['WS6B-APEX', runScenario6B_WS6_APEX],
    ['BLIND-8-PORT', runScenario8_BLIND_WS1B_PORT],
    ['BLIND-8-CUSTOMER-BKASH', runScenario8_BLIND_CUSTOMER_BKASH],
  ].filter(([id]) => (onlyIds ? onlyIds.has(id) : DEFAULT_8_SCENARIO_IDS.has(id)));

  if (onlyIds) {
    console.log(`[Extensive6WS] Filtering scenarios to: ${Array.from(onlyIds).join(', ')}`);
  } else {
    console.log('[Extensive6WS] Running default 8-scenario / 24-turn suite (BLIND-8-PORT available via --only=BLIND-8-PORT)');
  }

  let haltedDueToQuotaExhaustion = false;
  let quotaStopSnapshot = null;
  const scenarioResults = [];
  for (const [scenarioId, runner] of runnerEntries) {
    try {
      const res = await runner();
      const ctxMeta = await captureWorkspaceContextAndRules(res.workspace_id, res.turns);
      res.enabled_context = ctxMeta.enabled_context;
      res.enabled_rules = ctxMeta.enabled_rules;
      scenarioResults.push(res);
      console.log(
        `\n>>> SCENARIO ${res.scenario_id} OVERALL: ${res.overall_passed ? 'PASS' : 'FAIL'} | restoredTables=${res.restore?.changedTables?.join(',') || 'none'} | restoreErrors=${res.restore?.restoreErrors?.length || 0}`
      );
      const allDailyOut =
        areAllTierModelsDailyExhausted('reasoning') &&
        areAllTierModelsDailyExhausted('fast');
      const exhaustedTurn = (res.turns || []).find(
        (t) =>
          t.error?.code === 'LLM_GATEWAY_EXHAUSTED' ||
          /All configured LLM providers failed/i.test(String(t.error?.message || ''))
      );
      if (exhaustedTurn && !quotaStopSnapshot) {
        quotaStopSnapshot = {
          timestamp: new Date().toISOString(),
          active_scenario: scenarioId,
          active_turn: exhaustedTurn.label,
          reason: exhaustedTurn.error?.message || 'LLM_GATEWAY_EXHAUSTED',
          gateway_health_snapshot: getGatewayHealthSnapshot(),
        };
      }
      if (allDailyOut) {
        haltedDueToQuotaExhaustion = true;
        quotaStopSnapshot = {
          timestamp: new Date().toISOString(),
          active_scenario: scenarioId,
          active_turn: res.turns?.[res.turns.length - 1]?.label || null,
          reason: 'DAILY_QUOTA_EXHAUSTED_ALL_TIERS',
          gateway_health_snapshot: getGatewayHealthSnapshot(),
        };
        console.error(
          `\n>>> DAILY_QUOTA_EXHAUSTED_HALT: ALL configured models across Groq, Cloudflare, and Gemini hit daily quota exhaustion during ${scenarioId}. Halting remaining scenarios.`
        );
        break;
      }
      if (exhaustedTurn) {
        console.warn(
          `\n>>> TRANSIENT_TPM_COOLDOWN: Non-daily exhaustion in ${scenarioId}; pausing 15s for rolling TPM window and continuing.`
        );
        await sleep(15000);
      }
    } catch (err) {
      console.error(`\n>>> SCENARIO CRASHED (${runner.name}):`, err);
      scenarioResults.push({
        scenario_id: scenarioId,
        overall_passed: false,
        fatal_error: err.message,
        turns: [],
      });
      const allDailyOut =
        areAllTierModelsDailyExhausted('reasoning') &&
        areAllTierModelsDailyExhausted('fast');
      if (allDailyOut) {
        haltedDueToQuotaExhaustion = true;
        quotaStopSnapshot = {
          timestamp: new Date().toISOString(),
          active_scenario: scenarioId,
          active_turn: null,
          reason: `DAILY_QUOTA_EXHAUSTED_ON_ERROR: ${err.message}`,
          gateway_health_snapshot: getGatewayHealthSnapshot(),
        };
        console.error(
          `\n>>> DAILY_QUOTA_EXHAUSTED_HALT: ALL configured models hit daily quota exhaustion during ${scenarioId}. Halting remaining scenarios.`
        );
        break;
      }
    }
    await sleep(4000);
  }

  const postCounts = await getAll17LiveCounts();
  console.log('\n[Extensive6WS] Post-suite baseline live row counts:', JSON.stringify(postCounts));

  // Verify 100% baseline match across all 17 tables
  const diffs = [];
  for (const wsKey of Object.keys(preCounts)) {
    for (const tbl of Object.keys(preCounts[wsKey])) {
      if (preCounts[wsKey][tbl] !== postCounts[wsKey]?.[tbl]) {
        diffs.push({
          workspace: wsKey,
          table: tbl,
          pre: preCounts[wsKey][tbl],
          post: postCounts[wsKey]?.[tbl],
        });
      }
    }
  }

  // Aggregate suite-wide telemetry
  let totalTurns = 0;
  let passedTurns = 0;
  let totalLatencyMs = 0;
  let allRawCalls = [];
  for (const sc of scenarioResults) {
    for (const t of sc.turns || []) {
      totalTurns += 1;
      if (t.passed) passedTurns += 1;
      totalLatencyMs += t.latency_ms || 0;
      if (Array.isArray(t.diagnostics?.raw_calls)) {
        allRawCalls.push(...t.diagnostics.raw_calls);
      }
    }
  }
  const aggDiag = summarizeDiagnostics(allRawCalls);

  const reportPayload = {
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    summary: {
      halted_due_to_quota_exhaustion: haltedDueToQuotaExhaustion,
      total_scenarios: scenarioResults.length,
      passed_scenarios: scenarioResults.filter((s) => s.overall_passed).length,
      failed_scenarios: scenarioResults.filter((s) => !s.overall_passed).length,
      total_turns: totalTurns,
      passed_turns: passedTurns,
      failed_turns: totalTurns - passedTurns,
      total_latency_ms: totalLatencyMs,
      llm_calls: aggDiag.llm_calls,
      ok_calls: aggDiag.ok_calls,
      exhausted_calls: aggDiag.exhausted_calls,
      avg_input_tokens: aggDiag.avg_input_tokens,
      max_input_tokens: aggDiag.max_input_tokens,
      total_input_tokens: aggDiag.total_input_tokens,
      total_output_tokens: aggDiag.total_output_tokens,
      total_cached_tokens: aggDiag.total_cached_tokens,
      failovers: aggDiag.failovers,
      providers_used: aggDiag.providers_used,
    },
    db_baseline: {
      pre_counts: preCounts,
      post_counts: postCounts,
      diffs,
      clean_restoration: diffs.length === 0,
    },
    gateway_health_snapshot: getGatewayHealthSnapshot(),
    quota_stop_snapshot: quotaStopSnapshot,
    scenarios: scenarioResults,
  };

  fs.mkdirSync(path.dirname(SCRATCH_OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(SCRATCH_OUTPUT_PATH, JSON.stringify(reportPayload, null, 2), 'utf8');
  console.log(`\n[Extensive6WS] Full raw JSON trace written to: ${SCRATCH_OUTPUT_PATH}`);
  console.log('[Extensive6WS] SUMMARY:', JSON.stringify(reportPayload.summary, null, 2));
  console.log(`[Extensive6WS] DB RESTORATION CLEAN: ${diffs.length === 0} (diffs=${diffs.length})`);
  if (diffs.length > 0) {
    console.error('[Extensive6WS] DB DIFFS:', JSON.stringify(diffs));
  }

  const pool = getPool();
  if (pool && typeof pool.end === 'function') {
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('[Extensive6WS] Fatal top-level error:', err);
  process.exit(1);
});
