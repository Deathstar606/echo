const crypto = require('node:crypto');
const { query, withTransaction } = require('../../../db');
const AppError = require('../../utils/AppError');
const { coerceValueForColumn } = require('../../utils/columnCoercion');
const {
  discoverTableSchemaCached,
  quoteIdentifier,
} = require('../sheets/sheetSchemaService');
const {
  listWorkspaceTableMetadataCached,
  refreshWorkspaceTableMetadata,
  invalidateWorkspaceMetadataCache,
} = require('../sheets/workspaceTableMetadataService');
const { syncMutationsToGoogleSheet } = require('../sheets/googleSheetsSyncService');
const {
  isValidDeliverableEmail,
  sendIndividualEmail,
} = require('../comms/emailService');
const {
  DISPATCHED_EMAILS_BY_WORKFLOW,
  saveWorkflowState,
  loadWorkflowState,
} = require('../operations/socraticWorkflowStore');
const { recordTurnState } = require('../memory/turnMemoryService');
const {
  buildWorkingSetSummary,
  updateWorkingSet,
  validateMutationsAgainstWorkingSet,
} = require('./workingSetStore');
const {
  extractCanonicalRowIdentifier,
  unwrapScalarMutationValue,
  resolveRelativeNumericMutationValue,
} = require('./engineHelpers');

const SYSTEM_COLUMNS = new Set([
  'id',
  'business_id',
  'workspace_id',
  'created_at',
  'updated_at',
  '_google_row_index',
]);

function normalizeRowIdentifierValue(raw, primaryKeyCol = 'id') {
  return extractCanonicalRowIdentifier(raw, primaryKeyCol);
}

function serializePreviewValue(val) {
  if (val === null || val === undefined) return val;
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'object') return JSON.stringify(val);
  return val;
}

function serializePreviewRow(row) {
  if (!row || typeof row !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === 'business_id' || k === 'workspace_id' || k === 'created_at' || k === 'updated_at') {
      continue;
    }
    out[k] = serializePreviewValue(v);
  }
  return out;
}

function buildTenantPredicateFromCols(colSet) {
  const hasBiz = colSet.has('business_id');
  const hasWs = colSet.has('workspace_id');
  if (hasBiz && hasWs) return '(business_id = $1 OR workspace_id = $1)';
  if (hasBiz) return 'business_id = $1';
  if (hasWs) return 'workspace_id = $1';
  throw new AppError('Table lacks tenant isolation columns (business_id/workspace_id).', 400);
}

async function fetchColumnInfo(tableName) {
  const res = await query(
    `SELECT column_name, data_type, udt_name, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position ASC;`,
    [tableName]
  );
  const infoMap = new Map();
  for (const r of res.rows || []) {
    infoMap.set(String(r.column_name), {
      column_name: String(r.column_name),
      data_type: String(r.data_type || '').toLowerCase(),
      udt_name: String(r.udt_name || '').toLowerCase(),
      is_nullable: String(r.is_nullable || 'YES').toUpperCase() === 'YES',
      has_default: r.column_default !== null && r.column_default !== undefined,
    });
  }
  return infoMap;
}

function isJsonbColumn(colInfo, colDef) {
  const udt = colInfo?.udt_name || '';
  const dt = colInfo?.data_type || '';
  const storage = String(colDef?.storageType || '').toLowerCase();
  return udt === 'jsonb' || udt === 'json' || dt.includes('json') || storage.includes('json');
}

function buildObservedRowKeysByTable(observedRowsByTable = {}) {
  const out = {};
  for (const [tbl, rows] of Object.entries(observedRowsByTable || {})) {
    const keySet = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object') continue;
      for (const val of Object.values(row)) {
        if (val !== null && val !== undefined && (typeof val === 'string' || typeof val === 'number')) {
          const s = String(val).trim();
          if (s && s.length <= 120) {
            keySet.add(s);
            keySet.add(s.toLowerCase());
          }
        }
      }
    }
    out[tbl] = keySet;
  }
  return out;
}

function buildDocumentSyncColumns(schema, colInfoMap) {
  const cols = [];
  const schemaCols = schema?.columns || {};
  for (const [colName, colDef] of Object.entries(schemaCols)) {
    if (SYSTEM_COLUMNS.has(colName.toLowerCase())) continue;
    const info = colInfoMap.get(colName);
    const nullable = info ? info.is_nullable : !colDef.required;
    const hasDefault = info ? info.has_default : false;
    cols.push({
      name: colName,
      type: colDef.type || 'string',
      required: !nullable && !hasDefault,
      nullable,
      storage_type: colDef.storageType || info?.data_type || colDef.type,
      description: colDef.description || undefined,
      representative_values: Array.isArray(colDef.allowedValues)
        ? colDef.allowedValues.slice(0, 8).map(String)
        : undefined,
    });
  }
  return cols;
}

/**
 * Compiles, validates, and persists a Stage 1 PREVIEW_READY action plan
 * across 1..N tables (create, update, delete) and optional email drafts.
 * NEVER executes SQL INSERT/UPDATE/DELETE or sends emails.
 */
async function compileActionPreview({
  businessId,
  workflowId = null,
  workflowType = null,
  prompt = '',
  mutations = [],
  emails = [],
  citations = [],
  workingSet = null,
  observedRowsByTable = {},
  explicitlyRequestsEmail = false,
  allowExcludedOverride = false,
  sessionId = null,
  sourceDocuments = [],
}) {
  const allMeta = await listWorkspaceTableMetadataCached(businessId);
  const metaMap = new Map(allMeta.map((m) => [String(m.table_name).toLowerCase(), m]));

  const cleanMutations = Array.isArray(mutations) ? mutations : [];
  const observedRowKeysByTable = buildObservedRowKeysByTable(observedRowsByTable);

  // Multi-table working-set safeguard
  const safeguard = validateMutationsAgainstWorkingSet(
    workingSet,
    cleanMutations,
    observedRowKeysByTable,
    Boolean(allowExcludedOverride)
  );
  if (!safeguard.valid) {
    const firstViolation = safeguard.violations[0];
    const err = new AppError(
      `Action blocked by Working-Set safeguard: ${firstViolation.table_name}:${firstViolation.row_identifier} (${firstViolation.reason})`,
      400
    );
    err.code = 'WORKING_SET_VIOLATION';
    err.details = safeguard.violations;
    throw err;
  }

  const schemaCache = new Map();
  const colInfoCache = new Map();

  async function getTableCtx(rawTableName) {
    const lower = String(rawTableName || '').trim().toLowerCase();
    const meta = metaMap.get(lower);
    if (!meta) {
      throw new AppError(`Unknown or inaccessible workspace table "${rawTableName}".`, 400);
    }
    const tableName = meta.table_name;
    if (!schemaCache.has(tableName)) {
      const [schema, colInfoMap] = await Promise.all([
        discoverTableSchemaCached(tableName, businessId),
        fetchColumnInfo(tableName),
      ]);
      schemaCache.set(tableName, schema);
      colInfoCache.set(tableName, colInfoMap);
    }
    const schema = schemaCache.get(tableName);
    const colInfoMap = colInfoCache.get(tableName);
    const allColNames = new Set(colInfoMap.keys());
    const primaryKeyCol = meta.primary_key_column || schema?.primaryKey || 'id';
    const tenantPred = buildTenantPredicateFromCols(allColNames);
    return { tableName, meta, schema, colInfoMap, allColNames, primaryKeyCol, tenantPred };
  }

  const mutationsPreview = [];
  const skippedNoOps = [];
  const mutatedTablesSet = new Set();
  const allMissingColumnsSet = new Set();
  const opSet = new Set();
  const matchedRowIds = [];

  for (let i = 0; i < cleanMutations.length; i += 1) {
    const mut = cleanMutations[i];
    if (!mut || typeof mut !== 'object') continue;
    const op = String(mut.operation || 'update').trim().toLowerCase();
    if (!['create', 'update', 'delete'].includes(op)) {
      throw new AppError(`Unsupported mutation operation "${op}".`, 400);
    }

    const ctx = await getTableCtx(mut.table_name);
    const { tableName, schema, colInfoMap, primaryKeyCol, tenantPred } = ctx;
    const safeTable = quoteIdentifier(tableName);
    const safePk = quoteIdentifier(primaryKeyCol);
    mutatedTablesSet.add(tableName);
    opSet.add(op);

    if (op === 'create') {
      const rawData = mut.row_data || mut.updates || {};
      const coerced = {};
      for (const [col, val] of Object.entries(rawData)) {
        if (SYSTEM_COLUMNS.has(col.toLowerCase())) continue;
        if (!colInfoMap.has(col)) continue;
        if (val === undefined) continue;
        if (val === null || val === '') {
          coerced[col] = null;
          continue;
        }
        const colDef = schema?.columns?.[col] || { type: 'string' };
        const unwrapped = unwrapScalarMutationValue(col, val, isJsonbColumn(colInfoMap.get(col), colDef));
        coerced[col] = coerceValueForColumn(colDef, col, unwrapped);
      }

      const missingFields = [];
      for (const [col, info] of colInfoMap.entries()) {
        if (SYSTEM_COLUMNS.has(col.toLowerCase())) continue;
        if (!info.is_nullable && !info.has_default) {
          const v = coerced[col];
          if (v === undefined || v === null || String(v).trim() === '') {
            missingFields.push(col);
            allMissingColumnsSet.add(col);
          }
        }
      }

      const rowIdent =
        mut.row_identifier !== undefined && mut.row_identifier !== null
          ? normalizeRowIdentifierValue(mut.row_identifier, primaryKeyCol)
          : coerced[primaryKeyCol] !== undefined && coerced[primaryKeyCol] !== null
            ? String(coerced[primaryKeyCol]).trim()
            : `new-row-${i + 1}`;

      let duplicateWarning = null;
      if (rowIdent && colInfoMap.has(primaryKeyCol)) {
        const dupRes = await query(
          `SELECT ${safePk} FROM ${safeTable}
           WHERE ${tenantPred} AND ${safePk}::text = $2
           LIMIT 1;`,
          [businessId, rowIdent]
        );
        if (dupRes.rows && dupRes.rows.length > 0) {
          duplicateWarning = `Row with ${primaryKeyCol}="${rowIdent}" already exists in ${tableName}.`;
        }
      }

      const changes = {};
      for (const [k, v] of Object.entries(coerced)) {
        changes[k] = { current: null, proposed: serializePreviewValue(v) };
      }

      mutationsPreview.push({
        table_name: tableName,
        operation: 'create',
        row_identifier: rowIdent,
        row_index: i,
        before: {},
        after: Object.fromEntries(
          Object.entries(coerced).map(([k, v]) => [k, serializePreviewValue(v)])
        ),
        changes,
        missing_fields: missingFields,
        duplicate_warning: duplicateWarning,
        include: !duplicateWarning,
        reason: mut.reason || null,
        source_locator: mut.source_locator || null,
        _identifier_col: primaryKeyCol,
      });
      matchedRowIds.push(rowIdent);
      continue;
    }

    // UPDATE or DELETE: fetch live row snapshot first
    const rowIdent = normalizeRowIdentifierValue(mut.row_identifier, primaryKeyCol);
    if (!rowIdent) {
      throw new AppError(`row_identifier is required for ${op} on table "${tableName}".`, 400);
    }

    let liveRes = await query(
      `SELECT * FROM ${safeTable}
       WHERE ${tenantPred} AND ${safePk}::text = $2
       LIMIT 1;`,
      [businessId, rowIdent]
    );
    if ((!liveRes.rows || liveRes.rows.length === 0) && primaryKeyCol !== 'id' && colInfoMap.has('id')) {
      liveRes = await query(
        `SELECT * FROM ${safeTable}
         WHERE ${tenantPred} AND id::text = $2
         LIMIT 1;`,
        [businessId, rowIdent]
      );
    }
    // Dynamic unique-label fallback (e.g., LLM passed product "name" or "sku_code" instead of UUID "id")
    if (!liveRes.rows || liveRes.rows.length === 0) {
      const candidateCols = [];
      for (const [col, def] of Object.entries(schema?.columns || {})) {
        if (!colInfoMap.has(col) || col === primaryKeyCol || col === 'id') continue;
        if (SYSTEM_COLUMNS.has(col.toLowerCase())) continue;
        const lower = col.toLowerCase();
        if (
          def?.role === 'identifier' ||
          /(?:^name$|^title$|^sku$|^sku_code$|^code$|_id$|_code$)/.test(lower)
        ) {
          candidateCols.push(col);
        }
      }
      for (const altCol of candidateCols) {
        const altRes = await query(
          `SELECT * FROM ${safeTable}
           WHERE ${tenantPred} AND LOWER(${quoteIdentifier(altCol)}::text) = LOWER($2)
           LIMIT 2;`,
          [businessId, rowIdent]
        );
        if (altRes.rows && altRes.rows.length === 1) {
          liveRes = altRes;
          break;
        }
      }
    }
    const liveRow = liveRes.rows?.[0];
    if (!liveRow) {
      throw new AppError(
        `Row "${rowIdent}" was not found in table "${tableName}" for this workspace.`,
        404
      );
    }

    const beforePreview = serializePreviewRow(liveRow);
    const afterPreview = { ...beforePreview };
    const changes = {};

    if (op === 'update') {
      const updates = mut.updates || {};
      if (Object.keys(updates).length === 0) {
        throw new AppError(`Update mutation on "${tableName}:${rowIdent}" has no column updates.`, 400);
      }
      let hasEffectiveChange = false;
      for (const [col, rawVal] of Object.entries(updates)) {
        if (SYSTEM_COLUMNS.has(col.toLowerCase())) continue;
        if (!colInfoMap.has(col)) {
          throw new AppError(`Column "${col}" does not exist on table "${tableName}".`, 400);
        }
        const colInfo = colInfoMap.get(col);
        const colDef = schema?.columns?.[col] || { type: 'string' };
        const typeStr = `${colInfo?.data_type || ''} ${colInfo?.udt_name || ''} ${colDef?.type || ''}`.toLowerCase();
        const isInteger = /\b(?:smallint|integer|bigint|int2|int4|int8|serial|bigserial)\b/.test(typeStr);
        const isNumeric = isInteger || /\b(?:numeric|decimal|real|double|float|number|int)\b/.test(typeStr);
        const relResolved = resolveRelativeNumericMutationValue(col, rawVal, liveRow[col], {
          isNumeric,
          isInteger,
        });
        const candidateVal = relResolved.matched ? relResolved.value : rawVal;
        const unwrappedVal =
          candidateVal === null
            ? null
            : unwrapScalarMutationValue(col, candidateVal, isJsonbColumn(colInfo, colDef));
        const coercedVal =
          unwrappedVal === null ? null : coerceValueForColumn(colDef, col, unwrappedVal);
        const currentSer = serializePreviewValue(liveRow[col]);
        const proposedSer = serializePreviewValue(coercedVal);
        if (String(currentSer ?? '') !== String(proposedSer ?? '')) {
          hasEffectiveChange = true;
        }
        afterPreview[col] = proposedSer;
        changes[col] = { current: currentSer, proposed: proposedSer };
      }
      if (!hasEffectiveChange) {
        // Record skipped no-op update with live DB values for self-correction diagnostics
        const resolvedIdent =
          liveRow[primaryKeyCol] !== undefined &&
          liveRow[primaryKeyCol] !== null &&
          String(liveRow[primaryKeyCol]).trim() !== ''
            ? String(liveRow[primaryKeyCol]).trim()
            : rowIdent;
        const liveCurrentValues = {};
        for (const col of Object.keys(changes)) {
          liveCurrentValues[col] = changes[col].current;
        }
        skippedNoOps.push({
          table_name: tableName,
          primary_key_column: primaryKeyCol,
          row_identifier: resolvedIdent,
          attempted_updates: Object.fromEntries(
            Object.entries(changes).map(([k, v]) => [k, v.proposed])
          ),
          live_current_values: liveCurrentValues,
        });
        continue;
      }
    }

    const canonicalRowIdent =
      liveRow[primaryKeyCol] !== undefined &&
      liveRow[primaryKeyCol] !== null &&
      String(liveRow[primaryKeyCol]).trim() !== ''
        ? String(liveRow[primaryKeyCol]).trim()
        : rowIdent;

    mutationsPreview.push({
      table_name: tableName,
      operation: op,
      row_identifier: canonicalRowIdent,
      row_index: i,
      before: beforePreview,
      after: op === 'delete' ? {} : afterPreview,
      changes,
      missing_fields: [],
      duplicate_warning: null,
      include: true,
      reason: mut.reason || null,
      source_locator: mut.source_locator || null,
      _internal_id: liveRow.id || null,
      _identifier_col: primaryKeyCol,
      _google_row_index: liveRow._google_row_index ?? null,
    });
    matchedRowIds.push(canonicalRowIdent);
  }

  // Email preview guard + dynamic anti-hallucinated-recipient verification
  const emailsPreview = [];
  if (explicitlyRequestsEmail || (Array.isArray(emails) && emails.length > 0)) {
    const knownEmailSet = new Set();
    const EMAIL_VALUE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const collectEmailsFromRows = (rows = []) => {
      for (const r of Array.isArray(rows) ? rows : []) {
        if (!r || typeof r !== 'object') continue;
        for (const v of Object.values(r)) {
          if (typeof v === 'string') {
            const clean = v.trim().toLowerCase();
            if (EMAIL_VALUE_RE.test(clean)) knownEmailSet.add(clean);
          }
        }
      }
    };
    for (const rows of Object.values(observedRowsByTable || {})) {
      collectEmailsFromRows(rows);
    }
    // Check live DB email columns for any recipient not yet observed in this turn
    const candidateEmails = (Array.isArray(emails) ? emails : [])
      .map((e) => String(e?.recipient_email || e?.to || '').trim())
      .filter((addr) => isValidDeliverableEmail(addr));
    const missingFromObs = candidateEmails.filter((addr) => !knownEmailSet.has(addr.toLowerCase()));
    if (missingFromObs.length > 0) {
      for (const meta of allMeta) {
        const emailCols = [];
        if (meta.email_column) emailCols.push(meta.email_column);
        for (const c of Array.isArray(meta.columns_profile) ? meta.columns_profile : []) {
          if (c?.column_name && (c.semantic_role === 'email' || /email|e_mail/i.test(c.column_name))) {
            if (!emailCols.includes(c.column_name)) emailCols.push(c.column_name);
          }
        }
        if (emailCols.length === 0) continue;
        const safeTbl = quoteIdentifier(meta.table_name);
        const colInfo = await fetchColumnInfo(meta.table_name).catch(() => new Map());
        if (colInfo.size === 0) continue;
        const pred = buildTenantPredicateFromCols(new Set(colInfo.keys()));
        const selectExprs = emailCols.filter((c) => colInfo.has(c)).map(quoteIdentifier);
        if (selectExprs.length === 0) continue;
        const liveEmailsRes = await query(
          `SELECT ${selectExprs.join(', ')} FROM ${safeTbl} WHERE ${pred} LIMIT 200;`,
          [businessId]
        ).catch(() => ({ rows: [] }));
        collectEmailsFromRows(liveEmailsRes.rows || []);
      }
    }

    const unverifiedRecipients = [];
    const seenEmailKeys = new Set();
    for (const e of Array.isArray(emails) ? emails : []) {
      const recipient = String(e?.recipient_email || e?.to || '').trim();
      if (!isValidDeliverableEmail(recipient)) continue;
      if (knownEmailSet.size > 0 && !knownEmailSet.has(recipient.toLowerCase())) {
        unverifiedRecipients.push(recipient);
        continue;
      }
      const dedupeKey = `${recipient.toLowerCase()}::${String(e?.row_identifier || '')}`;
      if (seenEmailKeys.has(dedupeKey)) continue;
      seenEmailKeys.add(dedupeKey);
      emailsPreview.push({
        recipient_email: recipient,
        customer_identifier: String(e?.customer_identifier || e?.name || recipient),
        subject: String(e?.subject || 'Workspace Update'),
        body: String(e?.body || ''),
        metadata: {
          applied_rule: e?.applied_rule || undefined,
          row_identifier: e?.row_identifier || undefined,
          outcome_type: e?.outcome_type || undefined,
        },
      });
    }
    if (unverifiedRecipients.length > 0 && emailsPreview.length === 0) {
      const err = new AppError(
        `Rejected unverified/fabricated email recipient(s): ${unverifiedRecipients.join(', ')}. Never guess email addresses — run_sql_query to read the exact email column from the live workspace table first.`,
        400
      );
      err.code = 'UNVERIFIED_EMAIL_RECIPIENT';
      throw err;
    }
  }

  // Post-filter empty-plan guard: NEVER emit an empty PREVIEW_READY after validation/dedupe/no-op/email filtering
  if (mutationsPreview.length === 0 && emailsPreview.length === 0) {
    const droppedEmails = (Array.isArray(emails) ? emails.length : 0) - emailsPreview.length;
    const onlyNoOpUpdates =
      cleanMutations.length > 0 &&
      cleanMutations.every((m) => String(m?.operation || 'update').toLowerCase() === 'update');
    const err = new AppError(
      onlyNoOpUpdates
        ? `All ${cleanMutations.length} staged update(s) were no-ops (proposed values already match live database rows). Query for the actual pending/unprocessed rows and stage real changes.`
        : `Compiled action plan is empty after validating mutations and deliverable emails (input mutations=${cleanMutations.length}, skipped/invalid emails=${droppedEmails}). Provide valid mutations or deliverable recipient emails, or respond in plain text explaining why 0 records qualified.`,
      400
    );
    err.code = onlyNoOpUpdates ? 'NOOP_UPDATE_REJECTED' : 'EMPTY_COMPILED_PLAN';
    if (onlyNoOpUpdates && skippedNoOps.length > 0) {
      const candidateRows = [];
      const seenTables = new Set();
      for (const noop of skippedNoOps) {
        if (seenTables.has(noop.table_name) || candidateRows.length >= 8) continue;
        seenTables.add(noop.table_name);
        try {
          const ctx = await getTableCtx(noop.table_name);
          const safeTbl = quoteIdentifier(ctx.tableName);
          const firstEntry = Object.entries(noop.attempted_updates || {})[0];
          if (firstEntry && ctx.colInfoMap.has(firstEntry[0])) {
            const [col, val] = firstEntry;
            const safeCol = quoteIdentifier(col);
            const candRes = await query(
              `SELECT * FROM ${safeTbl}
               WHERE ${ctx.tenantPred} AND COALESCE(${safeCol}::text, '') <> $2
               LIMIT 8;`,
              [businessId, String(val ?? '')]
            );
            for (const row of candRes.rows || []) {
              const ser = serializePreviewRow(row);
              candidateRows.push({
                table_name: ctx.tableName,
                row_identifier: String(row[ctx.primaryKeyCol] ?? row.id ?? ''),
                row_data: ser,
              });
              if (candidateRows.length >= 8) break;
            }
          }
        } catch {
          // Best-effort diagnostics only
        }
      }
      err.details = {
        skipped_noops: skippedNoOps,
        candidate_rows: candidateRows,
      };
    }
    throw err;
  }

  const singleTableName = mutatedTablesSet.size === 1 ? Array.from(mutatedTablesSet)[0] : null;
  const isSingleTableCreateOrDelete =
    Boolean(singleTableName) && (opSet.has('create') || opSet.has('delete'));
  const resolvedWorkflowType =
    workflowType || (isSingleTableCreateOrDelete ? 'document_table_sync' : 'socratic_b2b');
  const operationMode =
    opSet.size === 1 ? Array.from(opSet)[0] : opSet.size > 1 ? 'mixed' : 'update';

  const tableColumns =
    resolvedWorkflowType === 'document_table_sync' && singleTableName
      ? buildDocumentSyncColumns(schemaCache.get(singleTableName), colInfoCache.get(singleTableName))
      : undefined;
  const missingColumns = Array.from(allMissingColumnsSet);
  const requiresFieldCompletion = missingColumns.length > 0;

  const wfId = workflowId || crypto.randomUUID();
  const targetEntity = singleTableName || Array.from(mutatedTablesSet)[0] || undefined;

  const workflow = {
    workflow_id: wfId,
    business_id: businessId,
    session_id: sessionId || null,
    status: 'PREVIEW_READY',
    hitl_tier: 'action_preview',
    engine_version: 'v2',
    workflow_type: resolvedWorkflowType,
    operation_mode: operationMode,
    target_entity: targetEntity,
    prompt,
    matched_row_ids: matchedRowIds,
    mutations_preview: mutationsPreview,
    emails_preview: emailsPreview,
    citations: Array.isArray(citations) ? citations : [],
    table_columns: tableColumns,
    missing_columns: missingColumns,
    requires_field_completion: requiresFieldCompletion,
    source_documents: Array.isArray(sourceDocuments) ? sourceDocuments : [],
    working_set_snapshot: workingSet || null,
    updated_at: new Date().toISOString(),
  };

  await saveWorkflowState(workflow);

  const previewResponse = {
    status: 'PREVIEW_READY',
    hitl_tier: 'action_preview',
    working_set: buildWorkingSetSummary(workingSet),
    workflow_id: wfId,
    workflow_type: resolvedWorkflowType,
    operation_mode: operationMode,
    target_entity: targetEntity,
    matched_row_ids: matchedRowIds,
    requires_field_completion: requiresFieldCompletion,
    missing_columns: missingColumns,
    ...(tableColumns ? { table_columns: tableColumns } : {}),
    ...(sourceDocuments.length > 0 ? { source_documents: sourceDocuments } : {}),
    mutations_preview: mutationsPreview,
    emails_preview: emailsPreview,
    citations: workflow.citations,
    ...(emailsPreview.length > 0
      ? {
          email_draft_template: {
            subject: emailsPreview[0].subject,
            body: emailsPreview[0].body,
          },
        }
      : {}),
  };

  return previewResponse;
}

/**
 * Stage 2 atomic commit or cancellation for a PREVIEW_READY workflow.
 * Preserves ALL mandatory side effects:
 * - atomic multi-table transaction with tenant predicates
 * - refreshWorkspaceTableMetadata + invalidateWorkspaceMetadataCache
 * - best-effort syncMutationsToGoogleSheet
 * - forged-email rejection (400)
 * - dryRun / SMTP_TEST_MODE email handling
 * - workingSetStore + turnMemoryService recordTurnState
 */
async function commitActionPreview({
  businessId,
  workflowId,
  action = 'confirm',
  confirm = false,
  dryRun = false,
  editedMutations = null,
  editedEmails = null,
  allowPartialNullable = false,
  sessionId = null,
}) {
  const workflow = await loadWorkflowState(workflowId);
  if (!workflow) {
    throw new AppError(`Workflow "${workflowId}" was not found.`, 404);
  }
  if (workflow.business_id && String(workflow.business_id) !== String(businessId)) {
    throw new AppError('Access denied: workflow belongs to another workspace.', 403);
  }

  if (action === 'cancel') {
    workflow.status = 'CANCELLED';
    workflow.updated_at = new Date().toISOString();
    await saveWorkflowState(workflow);
    return {
      status: 'CANCELLED',
      workflow_id: workflowId,
      target_entity: workflow.target_entity,
      message: 'Workflow cancelled by user.',
    };
  }

  if (!confirm) {
    throw new AppError('Explicit confirmation (confirm: true) is required to execute mutations.', 400);
  }
  if (workflow.status === 'EXECUTED') {
    throw new AppError('Workflow has already been executed.', 409);
  }
  if (workflow.status === 'CANCELLED') {
    throw new AppError('Workflow was cancelled and cannot be executed.', 409);
  }
  if (workflow.status !== 'PREVIEW_READY') {
    throw new AppError(`Workflow status "${workflow.status}" is not ready for execution.`, 400);
  }

  // Merge editedMutations (honoring include flags)
  const baseMutations = Array.isArray(workflow.mutations_preview)
    ? workflow.mutations_preview.map((m) => ({ ...m }))
    : [];

  if (Array.isArray(editedMutations)) {
    for (let i = 0; i < editedMutations.length; i += 1) {
      const edit = editedMutations[i];
      if (!edit || typeof edit !== 'object') continue;
      let targetIdx = baseMutations.findIndex(
        (m, idx) =>
          (edit.row_index !== undefined && idx === Number(edit.row_index)) ||
          (edit.table_name &&
            m.table_name === edit.table_name &&
            String(m.row_identifier) === String(edit.row_identifier))
      );
      if (targetIdx === -1 && i < baseMutations.length) {
        targetIdx = i;
      }
      if (targetIdx === -1) continue;

      if (edit.include !== undefined) {
        baseMutations[targetIdx].include = Boolean(edit.include);
      }
      if (edit.after && typeof edit.after === 'object') {
        baseMutations[targetIdx].after = {
          ...(baseMutations[targetIdx].after || {}),
          ...edit.after,
        };
      }
    }
  }

  // Validate editedEmails against original preview recipients (anti-forged-email guard)
  const originalEmails = Array.isArray(workflow.emails_preview) ? workflow.emails_preview : [];
  const allowedEmailSet = new Set(
    originalEmails.map((e) => String(e.recipient_email || '').trim().toLowerCase())
  );

  let emailsToDispatch = originalEmails;
  if (Array.isArray(editedEmails)) {
    const validatedEdits = [];
    for (const item of editedEmails) {
      const recipient = String(item?.recipient_email || item?.to || '').trim();
      if (!recipient || !isValidDeliverableEmail(recipient)) {
        throw new AppError(`Invalid recipient email address "${recipient}".`, 400);
      }
      if (!allowedEmailSet.has(recipient.toLowerCase())) {
        throw new AppError(
          `Forged or unauthorized recipient email address "${recipient}" is not in the approved preview.`,
          400
        );
      }
      validatedEdits.push({
        recipient_email: recipient,
        customer_identifier: String(item.customer_identifier || recipient),
        subject: String(item.subject || ''),
        body: String(item.body || ''),
        metadata: item.metadata || {},
      });
    }
    emailsToDispatch = validatedEdits;
  }

  const includedMutations = baseMutations.filter((m) => m.include !== false);

  // Pre-fetch schema & column info for all mutated tables
  const tableCtxMap = new Map();
  for (const m of includedMutations) {
    if (!m.table_name || tableCtxMap.has(m.table_name)) continue;
    const [schema, colInfoMap] = await Promise.all([
      discoverTableSchemaCached(m.table_name, businessId),
      fetchColumnInfo(m.table_name),
    ]);
    tableCtxMap.set(m.table_name, {
      schema,
      colInfoMap,
      tenantPred: buildTenantPredicateFromCols(new Set(colInfoMap.keys())),
    });
  }

  // Enforce NOT NULL constraints on create mutations prior to transaction
  for (const m of includedMutations) {
    if (String(m.operation || '').toLowerCase() !== 'create') continue;
    const ctx = tableCtxMap.get(m.table_name);
    if (!ctx) continue;
    const rowData = m.after || {};
    for (const [col, info] of ctx.colInfoMap.entries()) {
      if (SYSTEM_COLUMNS.has(col.toLowerCase())) continue;
      if (!info.is_nullable && !info.has_default) {
        const val = rowData[col];
        if (val === undefined || val === null || String(val).trim() === '') {
          throw new AppError(
            `Required NOT NULL column "${col}" is missing for create on "${m.table_name}" (row "${m.row_identifier}").`,
            400
          );
        }
      } else if (
        info.is_nullable &&
        !allowPartialNullable &&
        Array.isArray(m.missing_fields) &&
        m.missing_fields.includes(col) &&
        (rowData[col] === undefined || rowData[col] === null || String(rowData[col]).trim() === '')
      ) {
        // Nullable field explicitly flagged as missing without allowPartialNullable
      }
    }
  }

  let createdCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;
  const mutatedTablesSet = new Set();
  const committedMutationsByTable = new Map();

  await withTransaction(async (client) => {
    for (const m of includedMutations) {
      const op = String(m.operation || 'update').toLowerCase();
      const tableName = m.table_name;
      const ctx = tableCtxMap.get(tableName);
      if (!ctx) continue;

      const safeTable = quoteIdentifier(tableName);
      const { schema, colInfoMap, tenantPred } = ctx;
      const pkCol = m._identifier_col || schema?.primaryKey || 'id';
      const safePk = quoteIdentifier(pkCol);

      if (op === 'create') {
        const insertCols = [];
        const insertPlaceholders = [];
        const params = [];

        if (colInfoMap.has('business_id')) {
          params.push(businessId);
          insertCols.push(quoteIdentifier('business_id'));
          insertPlaceholders.push(`$${params.length}`);
        }
        if (colInfoMap.has('workspace_id')) {
          params.push(businessId);
          insertCols.push(quoteIdentifier('workspace_id'));
          insertPlaceholders.push(`$${params.length}`);
        }

        const afterObj = m.after || {};
        for (const [col, rawVal] of Object.entries(afterObj)) {
          if (SYSTEM_COLUMNS.has(col.toLowerCase())) continue;
          if (!colInfoMap.has(col)) continue;
          const colDef = schema?.columns?.[col] || { type: 'string' };
          const info = colInfoMap.get(col);
          let finalVal = rawVal;
          if (finalVal !== null && finalVal !== undefined && finalVal !== '') {
            if (isJsonbColumn(info, colDef)) {
              finalVal = typeof finalVal === 'string' ? finalVal : JSON.stringify(finalVal);
            } else {
              finalVal = coerceValueForColumn(colDef, col, finalVal);
            }
          } else {
            finalVal = null;
          }
          params.push(finalVal);
          insertCols.push(quoteIdentifier(col));
          insertPlaceholders.push(
            isJsonbColumn(info, colDef) && finalVal !== null
              ? `$${params.length}::jsonb`
              : `$${params.length}`
          );
        }

        await client.query(
          `INSERT INTO ${safeTable} (${insertCols.join(', ')})
           VALUES (${insertPlaceholders.join(', ')});`,
          params
        );
        createdCount += 1;
      } else if (op === 'update') {
        const setClauses = [];
        const params = [businessId];
        const afterObj = m.after || {};
        const changedKeys =
          m.changes && Object.keys(m.changes).length > 0
            ? new Set(Object.keys(m.changes))
            : new Set(Object.keys(afterObj));

        for (const col of changedKeys) {
          if (SYSTEM_COLUMNS.has(col.toLowerCase())) continue;
          if (!colInfoMap.has(col)) continue;
          const colDef = schema?.columns?.[col] || { type: 'string' };
          const info = colInfoMap.get(col);
          let finalVal = afterObj[col];
          if (finalVal !== null && finalVal !== undefined) {
            if (isJsonbColumn(info, colDef)) {
              finalVal = typeof finalVal === 'string' ? finalVal : JSON.stringify(finalVal);
            } else {
              finalVal = coerceValueForColumn(colDef, col, finalVal);
            }
          } else {
            finalVal = null;
          }
          params.push(finalVal);
          setClauses.push(
            isJsonbColumn(info, colDef) && finalVal !== null
              ? `${quoteIdentifier(col)} = $${params.length}::jsonb`
              : `${quoteIdentifier(col)} = $${params.length}`
          );
        }

        if (setClauses.length === 0) continue;
        if (colInfoMap.has('updated_at')) {
          setClauses.push('updated_at = NOW()');
        }

        let whereIdClause;
        if (m._internal_id && colInfoMap.has('id')) {
          params.push(m._internal_id);
          whereIdClause = `id = $${params.length}`;
        } else {
          params.push(String(m.row_identifier));
          whereIdClause = `${safePk}::text = $${params.length}`;
        }

        await client.query(
          `UPDATE ${safeTable}
           SET ${setClauses.join(', ')}
           WHERE ${tenantPred} AND ${whereIdClause};`,
          params
        );
        modifiedCount += 1;
      } else if (op === 'delete') {
        const params = [businessId];
        let whereIdClause;
        if (m._internal_id && colInfoMap.has('id')) {
          params.push(m._internal_id);
          whereIdClause = `id = $${params.length}`;
        } else {
          params.push(String(m.row_identifier));
          whereIdClause = `${safePk}::text = $${params.length}`;
        }
        await client.query(
          `DELETE FROM ${safeTable} WHERE ${tenantPred} AND ${whereIdClause};`,
          params
        );
        deletedCount += 1;
      }

      mutatedTablesSet.add(tableName);
      if (!committedMutationsByTable.has(tableName)) {
        committedMutationsByTable.set(tableName, []);
      }
      committedMutationsByTable.get(tableName).push(m);
    }
  });

  // Post-Commit Side Effect 1: refreshWorkspaceTableMetadata + invalidateWorkspaceMetadataCache
  for (const tableName of mutatedTablesSet) {
    await refreshWorkspaceTableMetadata({ workspaceId: businessId, tableName }).catch((err) => {
      console.warn(`[ActionCompiler] Metadata refresh warning for ${tableName}:`, err.message);
    });
    invalidateWorkspaceMetadataCache(businessId);
  }

  // Post-Commit Side Effect 2: best-effort Google Sheets sync
  for (const tableName of mutatedTablesSet) {
    await syncMutationsToGoogleSheet(
      businessId,
      tableName,
      committedMutationsByTable.get(tableName)
    ).catch((err) => {
      console.warn(`[ActionCompiler] Google Sheets sync warning for ${tableName}:`, err.message);
    });
  }

  // Post-Commit Side Effect 3: Email Dispatch (honors dryRun and SMTP_TEST_MODE)
  const dispatchedEmails = [];
  for (const mail of emailsToDispatch) {
    const dispatchedAt = new Date().toISOString();
    if (dryRun) {
      dispatchedEmails.push({
        to: mail.recipient_email,
        customer_identifier: mail.customer_identifier,
        subject: mail.subject,
        text: mail.body,
        metadata: mail.metadata || {},
        dispatched_at: dispatchedAt,
        delivery_mode: 'dry_run',
      });
      continue;
    }

    const sendRes = await sendIndividualEmail({
      to: mail.recipient_email,
      subject: mail.subject,
      text: mail.body,
    });
    dispatchedEmails.push({
      to: mail.recipient_email,
      customer_identifier: mail.customer_identifier,
      subject: mail.subject,
      text: mail.body,
      metadata: mail.metadata || {},
      dispatched_at: dispatchedAt,
      delivery_mode:
        sendRes?.delivery_mode ||
        (process.env.SMTP_TEST_MODE === 'true' ? 'test_mode' : 'smtp'),
    });
  }
  DISPATCHED_EMAILS_BY_WORKFLOW.set(workflowId, dispatchedEmails);

  // Post-Commit Side Effect 4: Working Set + Session Mutation Ledger + Compact 5-Turn Memory
  const effectiveSessionId = sessionId || workflow.session_id || `ws:${businessId}:user`;
  if (mutatedTablesSet.size > 0) {
    const wsTablesPatch = {};
    const recentCommits = [];
    const committedAt = new Date().toISOString();
    for (const [tbl, muts] of committedMutationsByTable.entries()) {
      wsTablesPatch[tbl] = {
        primary_key_column: muts[0]?._identifier_col || 'id',
        active_rows: muts
          .filter((m) => m.operation !== 'delete')
          .map((m) => ({ id: String(m.row_identifier), summary: {} })),
        excluded_rows: muts
          .filter((m) => m.operation === 'delete')
          .map((m) => ({ id: String(m.row_identifier), reason: 'Deleted in confirmed workflow' })),
      };
      const opSummary = Array.from(new Set(muts.map((m) => m.operation))).join('/');
      const keyFields = Array.from(
        new Set(
          muts.flatMap((m) => Object.keys(m.changes || {})).slice(0, 4)
        )
      ).join(', ');
      recentCommits.push({
        table_name: tbl,
        operation: opSummary,
        row_ids: muts.map((m) => String(m.row_identifier)).slice(0, 25),
        summary: keyFields ? `changed: ${keyFields}` : '',
        committed_at: committedAt,
      });
    }
    await updateWorkingSet(businessId, effectiveSessionId, {
      mode: 'merge',
      tables: wsTablesPatch,
      recentCommittedMutations: recentCommits,
    }).catch(() => {});
  }

  await recordTurnState({
    workspaceId: businessId,
    sessionId: effectiveSessionId,
    entity: 'user',
    userIntentSummary: workflow.prompt || 'Confirmed workspace action preview',
    actionTaken: `EXECUTED create=${createdCount} update=${modifiedCount} delete=${deletedCount} emails=${dispatchedEmails.length}`,
    touchedTables: Array.from(mutatedTablesSet),
    touchedRowKeys: includedMutations.map((m) => String(m.row_identifier)).slice(0, 25),
    touchedDocCitations: (workflow.citations || [])
      .filter((c) => c.source_type === 'document')
      .map((c) => `${c.source_name}#${c.locator || ''}`)
      .slice(0, 10),
    outcomeSummary: `Committed ${createdCount + modifiedCount + deletedCount} row change(s) across ${mutatedTablesSet.size} table(s) and dispatched ${dispatchedEmails.length} email(s).`,
  }).catch(() => {});

  // Post-Commit Side Effect 5: Persist EXECUTED status
  workflow.status = 'EXECUTED';
  workflow.updated_at = new Date().toISOString();
  await saveWorkflowState(workflow);

  return {
    status: 'EXECUTED',
    hitl_tier: 'action_preview',
    workflow_id: workflowId,
    target_entity: workflow.target_entity,
    created_rows_count: createdCount,
    updated_rows_count: createdCount + modifiedCount + deletedCount,
    modified_rows_count: modifiedCount,
    deleted_rows_count: deletedCount,
    dispatched_emails_count: dispatchedEmails.length,
    dispatched_emails: dispatchedEmails,
    citations: workflow.citations || [],
  };
}

module.exports = {
  compileActionPreview,
  commitActionPreview,
};
