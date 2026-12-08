const crypto = require('node:crypto');
const { buildCacheOrderedPrompt } = require('../llm/promptTemplates');
const { invokeStructuredLLM } = require('../llm/structuredOutputService');
const { ReActStepSchema } = require('../llm/schemas');
const {
  verifyCitations,
  buildDocumentCitation,
  buildTableRowCitation,
  resolveRowIdentifier,
  fetchReferencedDocumentCoalescedChunks,
} = require('../rag/crossRagService');
const { recordTurnState } = require('../memory/turnMemoryService');
const { saveWorkflowState } = require('./socraticWorkflowStore');
const {
  getToolDefinitionsForEntity,
  executeToolCall,
  ensureTableLoadedWithRows,
} = require('./toolRegistry');
const { classifyTableColumns } = require('../rag/queryRouterService');

const MAX_REACT_STEPS = 3;
const HARD_REACT_STEP_CEILING = 4;

function sanitizeCustomerResponseText(text = '', tables = []) {
  let clean = String(text || '');
  if (!clean) return clean;

  // Strip internal table names (e.g., backorders_dataset, workspace_table_metadata)
  const forbiddenTableNames = [
    'workspace_table_metadata',
    'workspace_documents',
    'workspace_document_chunks',
    'workspace_turn_memory',
    'socratic_workflows',
    ...(Array.isArray(tables) ? tables.map((t) => String(t.tableName || '')) : []),
  ].filter((name) => name && name.length >= 4);

  for (const tbl of forbiddenTableNames) {
    const rx = new RegExp(`\\b${tbl.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\b`, 'gi');
    clean = clean.replace(rx, 'our records');
  }

  // Mask accidental internal hub/lead/staff/coordinator emails
  clean = clean.replace(
    /\b[a-z0-9._%+-]*(?:hub[._-]?lead|warehouse[._-]?lead|coordinator|unit[._-]?contact|staff|ops[._-]?lead)[a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,}\b/gi,
    'our fulfillment team'
  );

  return clean.replace(/\s{2,}/g, ' ').trim();
}

function buildVerifiedCitationsList(claimedCitations = [], observedChunks = [], observedRows = [], requestEntity = 'user') {
  const rawClaimed = Array.isArray(claimedCitations) ? [...claimedCitations] : [];

  // Always include deterministic grounded citations if model omitted them or cited filenames cleanly
  if (rawClaimed.length === 0) {
    for (const c of (observedChunks || []).slice(0, 6)) {
      rawClaimed.push({
        source_type: 'document',
        chunk_id: c.chunk_id || c.id,
        source_name: c.filename,
        locator: c.locator || `Page ${c.page_number || 1}`,
        excerpt: String(c.raw_text || '').slice(0, 280),
      });
    }
    if (requestEntity !== 'customer') {
      const seenRowKeys = new Set();
      for (const r of (observedRows || []).slice(0, 8)) {
        const key = `${r.table_name}::${r.row_identifier}`.toLowerCase();
        if (seenRowKeys.has(key)) continue;
        seenRowKeys.add(key);
        rawClaimed.push(buildTableRowCitation(r.table_name, r.row, 1));
      }
    }
  }

  const verified = verifyCitations(rawClaimed, observedChunks, observedRows);
  if (verified.length > 0) {
    return verified;
  }

  // Fallback strictly to actually observed grounded sources (still checked by verifyCitations)
  const groundedFallback = [
    ...(observedChunks || []).slice(0, 6).map((c) => ({
      ...buildDocumentCitation(c),
      chunk_id: c.chunk_id || c.id,
    })),
    ...(requestEntity === 'customer'
      ? []
      : (observedRows || []).slice(0, 6).map((r) => buildTableRowCitation(r.table_name, r.row, 1))),
  ];
  return verifyCitations(groundedFallback, observedChunks, observedRows);
}

async function buildMultiHopCompatibleState(businessId, routerResult, context) {
  const targetNames =
    Array.isArray(routerResult?.target_tables) && routerResult.target_tables.length > 0
      ? routerResult.target_tables
      : routerResult?.primary_table
        ? [routerResult.primary_table]
        : [];

  for (const name of targetNames) {
    await ensureTableLoadedWithRows(businessId, name, context).catch(() => {});
  }
  const targetTables = [];
  const seen = new Set();
  for (const entry of context.loadedTablesByName.values()) {
    if (!entry?.tableName) continue;
    const k = entry.tableName.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      targetTables.push(entry);
    }
  }

  return {
    hop1: {
      retrievedChunks: context.observedChunks,
    },
    hop2: {
      targetTable: targetTables[0] || null,
      targetTables,
    },
    workspaceCustomers: [],
  };
}

function buildStepInstruction({
  step,
  maxSteps,
  routerResult,
  requestEntity,
  customerContext,
  hasObservedRows = false,
  hasReferencedDoc = false,
  mutationsStagedCount = 0,
  stagedMutations = [],
  mutatedContacts = [],
  requestsEmail = true,
  forceSynthesis = false,
}) {
  const isOperation = routerResult?.intent === 'AGENTIC_OPERATION' && requestEntity !== 'customer';
  const currentDateIso = new Date().toISOString().slice(0, 10);
  const schemaHint =
    'OUTPUT JSON SHAPE: { "thought": string, "action": "call_tool"|"final_answer"|"socratic_pause"|"preview_ready", "tool_calls"?: [{ "tool_name": string, "tool_args": object }], "final_payload"?: { "answer": string, "category"?: string, "highlighted_row_ids"?: string[], "citations"?: [{ "source_type": "document"|"table", "chunk_id"?: string, "source_name": string, "locator"?: string, "row_identifier"?: string }] } }';

  if (forceSynthesis) {
    const docRule = hasReferencedDoc
      ? ' List EVERY matching item/product/record across ALL pages and sections of the referenced document that appears in the live table rows above.'
      : '';
    return `FINAL SYNTHESIS STEP (Tool calling disabled; CURRENT_DATE UTC: ${currentDateIso}):
Synthesize your final grounded JSON response now strictly using the observed RRF chunks and PostgreSQL tool results above.${docRule}
${schemaHint}
Return action="final_answer" with final_payload.answer, highlighted_row_ids, and verified citations.`;
  }

  if (requestEntity === 'customer') {
    return `REACT STEP ${step}/${maxSteps} (CUSTOMER CARE MODE — READ-ONLY; CURRENT_DATE UTC: ${currentDateIso}):
Customer Context: ${JSON.stringify(customerContext || {})}
- Expanded Search Hints: ${JSON.stringify(routerResult?.expanded_queries || [])}
- Step 1: Call query_tables_with_lookup (and search_docs in parallel only if needed beyond the RRF chunks already provided) to verify this customer's records and policy terms.
- Step 2+: Return action="final_answer" with a polite, helpful customer-care message in final_payload.answer and verified document citations.
- STRICT ISOLATION: NEVER mention internal table names, raw column names, internal staff emails, or mutate any data.
${schemaHint}`;
  }

  if (isOperation) {
    let stepGuidance;
    if (mutationsStagedCount > 0) {
      const mutSummary = (Array.isArray(stagedMutations) ? stagedMutations : [])
        .map((m) => `${m.table_name}:${m.row_identifier}->${JSON.stringify(m.after || {})}`)
        .join('; ');
      const contactList = (Array.isArray(mutatedContacts) ? mutatedContacts : [])
        .map((c) => `${c.row_identifier}=${c.contact_email}${c.contact_name ? `(${c.contact_name})` : ''}`)
        .join(', ');
      const emailGuidance = requestsEmail
        ? `Call draft_emails now with exact verified emails${contactList ? ` [${contactList}]` : ''} or matching record_id, AND if any requested field/row was omitted from STAGED_MUTATIONS_SO_FAR, include propose_table_mutations for those missing fields.`
        : 'Do NOT call draft_emails since no email was requested. If any requested field/row was omitted from STAGED_MUTATIONS_SO_FAR, call propose_table_mutations now; otherwise emit action="preview_ready".';
      stepGuidance = `1. STAGED_MUTATIONS_SO_FAR (${mutationsStagedCount}): ${mutSummary || 'staged'}.\n${emailGuidance}`;
    } else if (!hasObservedRows) {
      stepGuidance =
        '1. Step 1: Policy snippets are ALREADY in HYBRID RRF DOCUMENT CHUNKS above — do NOT waste a step on search_docs unless critical policy text is missing. Call query_tables_with_lookup ONCE with ALL affected tables inside `table_queries` (or `dependent_lookups`) so you immediately obtain live stock/unit numbers, recipient emails, and exact _row_id values for EVERY affected table in one shot. Use ONLY exact column names from WORKSPACE TABLE METADATA; when COMPACT 5-TURN MEMORY lists specific prior Keys referenced by the user, ALWAYS pass an explicit `in` / `equals` filter on the anchor table for those exact IDs so only target rows return.';
    } else {
      stepGuidance = requestsEmail
        ? '1. Live table rows are ALREADY in TOOL & POSTGRESQL OBSERVATIONS above — DO NOT call query_tables_with_lookup on previously observed tables; immediately call propose_table_mutations + draft_emails together in ONE step now!'
        : '1. Live table rows are ALREADY in TOOL & POSTGRESQL OBSERVATIONS above — immediately call propose_table_mutations for ALL requested columns and affected tables now!';
    }
    const emailRuleLine = requestsEmail
      ? `\n   - When emailing buyers/customers/affected parties, call draft_emails using verified emails (or record_id), strictly keeping audience_scope="${routerResult?.target_audience_scope || 'primary_customers_only'}" so internal hub/staff emails are excluded unless explicitly requested.`
      : '';
    return `REACT STEP ${step}/${maxSteps} (AGENTIC OPERATION MODE; CURRENT_DATE UTC: ${currentDateIso}):
Audience Scope Required by Router: "${routerResult?.target_audience_scope || 'none'}"
Expanded Search Hints: ${JSON.stringify(routerResult?.expanded_queries || [])}
INSTRUCTIONS:
${stepGuidance}
2. Emit ${requestsEmail ? 'BOTH "propose_table_mutations" AND "draft_emails" together inside "tool_calls"' : '"propose_table_mutations" inside "tool_calls"'} once you have the live rows:
   - Pass policy_rule_applied { target_table, numeric_column, min_reserve_threshold, citation_chunk_id } ONLY when a numeric reserve/buffer policy applies (omit or set null otherwise).
   - Pre-filter secondary-table deductions so ONLY eligible rows keeping (before - deducted >= min_reserve_threshold) are deducted; DO NOT propose deductions that breach the reserve buffer unless explicitly waived by the user.
   - Update EVERY requested column on EVERY affected row (e.g., if asked to assign/reassign an entity to a target with a new status, update BOTH the assignment/unit column AND the status column, plus any requested credit_limit/stock/gap change on the target table).${emailRuleLine}
3. NEVER emit action="preview_ready" before propose_table_mutations returns ok=true. Emit action="preview_ready" ONLY after Stage 1 mutations${requestsEmail ? '/emails' : ''} are staged (or ask_socratic_clarification / action="socratic_pause" on genuine conflict).
${schemaHint}`;
  }

  const docCompletenessRule =
    hasReferencedDoc && hasObservedRows
      ? ' List EVERY matching item/product/record across ALL pages and sections of the referenced document that appears in the live table rows above — do not stop after the first few matches.'
      : '';
  const step1Guidance = hasObservedRows
    ? 'Live rows are already in TOOL & POSTGRESQL OBSERVATIONS above; synthesize your answer now.'
    : hasReferencedDoc
      ? 'The referenced document\'s pages are ALREADY in HYBRID RRF DOCUMENT CHUNKS above — do NOT call search_docs; call query_tables_with_lookup immediately to inspect live table rows.'
      : 'Inspect COMPACT 5-TURN MEMORY and HYBRID RRF CHUNKS already retrieved above. You MUST call query_tables_with_lookup BEFORE returning final_answer whenever verifying database rows, quantities, statuses, or cross-table comparisons.';
  return `REACT STEP ${step}/${maxSteps} (CROSS-SOURCE READ MODE — READ-ONLY; CURRENT_DATE UTC: ${currentDateIso}):
Expanded Search Hints: ${JSON.stringify(routerResult?.expanded_queries || [])}
INSTRUCTIONS:
1. ${step1Guidance} NEVER invent status, tier, or category filters that the user did not explicitly request; when asked to list all/every matching item across a document and a table, pass filters: [] (unfiltered) with limit: 100.
2. Once you have the exact PostgreSQL rows/comparisons, return action="final_answer" with all relevant details in final_payload.answer, matching IDs in highlighted_row_ids, and verified citations. When citing policy math (reserves, buffers, thresholds, or percentage adjustments), state the exact policy threshold figure from the document alongside the live value and computed result.${docCompletenessRule} Never invent data or propose mutations.
${schemaHint}`;
}

function stripInternalRowHelperKeys(row = {}) {
  if (!row || typeof row !== 'object') return row;
  const clean = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === '_row_id' || k === '_table_name' || k === 'table_name') continue;
    clean[k] = v;
  }
  return clean;
}

function buildFinalReadResult({
  answer,
  category = 'cross_source_read',
  missingInformation = [],
  highlightedRowIds = [],
  claimedCitations = [],
  context,
  routerResult,
  requestEntity,
  stepsTaken,
  effectiveMaxSteps,
  tokenReadings,
  startedAt,
  toolTrace,
}) {
  const safeAnswer =
    requestEntity === 'customer'
      ? sanitizeCustomerResponseText(answer, routerResult?.tables || [])
      : String(answer || '').trim();

  const verifiedCitations = buildVerifiedCitationsList(
    claimedCitations,
    context.observedChunks,
    context.observedRows,
    requestEntity
  );

  // Deduplicate all observed rows by (table_name, row_identifier) preserving observation order
  const dedupedObsRows = [];
  const seenRowKeys = new Set();
  for (const r of context.observedRows) {
    const key = `${r.table_name}::${r.row_identifier}`.toLowerCase();
    if (!seenRowKeys.has(key)) {
      seenRowKeys.add(key);
      dedupedObsRows.push(r);
    }
  }

  // Collect exact matched row identifiers from:
  // 1) explicit highlighted_row_ids, 2) verified table citations, 3) row IDs/SKUs/names cited in final answer text
  const explicitlyHighlightedIdSet = new Set();
  for (const id of Array.isArray(highlightedRowIds) ? highlightedRowIds : []) {
    const cleanId = String(id ?? '').trim().toLowerCase();
    if (cleanId) explicitlyHighlightedIdSet.add(cleanId);
  }
  for (const cit of verifiedCitations) {
    if (cit && typeof cit === 'object' && (cit.source_type === 'table' || cit.row_identifier)) {
      const rid = String(cit.row_identifier || String(cit.locator || '').replace(/^row\s+/i, '')).trim().toLowerCase();
      if (rid) explicitlyHighlightedIdSet.add(rid);
    }
  }

  const answerLower = safeAnswer.toLowerCase();
  const normalizedAnswerForMatch = safeAnswer.replace(/[\u2010-\u2015\u2212]/g, '-');
  const answerMatchedObs = [];
  const escapedTokenRx = (tok) =>
    new RegExp(`(?<![a-z0-9-])${tok.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}(?![a-z0-9-])`, 'i');

  for (const obs of dedupedObsRows) {
    const ridLower = String(obs.row_identifier || '').trim().toLowerCase();
    const isExplicit = ridLower && explicitlyHighlightedIdSet.has(ridLower);
    let inAnswer = false;
    if (!isExplicit && ridLower.length >= 3 && answerLower) {
      inAnswer = escapedTokenRx(ridLower).test(normalizedAnswerForMatch);
    }
    if (!isExplicit && !inAnswer && obs.row && typeof obs.row === 'object' && answerLower) {
      for (const [k, v] of Object.entries(obs.row)) {
        if (typeof v !== 'string') continue;
        const val = v.trim();
        if (
          val.length >= 4 &&
          /(?:^id$|_id$|_code$|sku|order|account|invoice|unit|transfer|preorder|nurse|po_|product|item|name|company)/i.test(k) &&
          escapedTokenRx(val).test(normalizedAnswerForMatch)
        ) {
          inAnswer = true;
          break;
        }
      }
    }
    if (isExplicit || inAnswer) {
      answerMatchedObs.push(obs);
    }
  }

  // If no explicit subset was singled out in the answer or highlighted_row_ids, fall back to observed rows
  const effectiveMatchedObs = answerMatchedObs.length > 0 ? answerMatchedObs : dedupedObsRows;

  const matchedRowsByTable = {};
  for (const obs of effectiveMatchedObs) {
    const tName = String(obs.table_name || '').trim();
    if (!tName) continue;
    if (!matchedRowsByTable[tName]) matchedRowsByTable[tName] = [];
    if (matchedRowsByTable[tName].length < 100) {
      matchedRowsByTable[tName].push(stripInternalRowHelperKeys(obs.row));
    }
  }

  const primaryRouterTable = String(routerResult?.primary_table || '').trim();
  const tableNames = Object.keys(matchedRowsByTable);
  const matchingPrimaryKey = primaryRouterTable
    ? tableNames.find((k) => k.toLowerCase() === primaryRouterTable.toLowerCase())
    : null;
  const targetEntity =
    matchingPrimaryKey ||
    tableNames.sort((a, b) => matchedRowsByTable[b].length - matchedRowsByTable[a].length)[0] ||
    primaryRouterTable ||
    null;

  const primaryRows = targetEntity && matchedRowsByTable[targetEntity]
    ? matchedRowsByTable[targetEntity].slice(0, 100)
    : effectiveMatchedObs.slice(0, 100).map((r) => stripInternalRowHelperKeys(r.row));

  const resolvedHighlighted = effectiveMatchedObs.slice(0, 100).map((r) => ({
    table_name: r.table_name,
    row_identifier: r.row_identifier,
    row_data: stripInternalRowHelperKeys(r.row),
  }));

  const avgTokens =
    tokenReadings.length > 0
      ? Math.round(tokenReadings.reduce((a, b) => a + b, 0) / tokenReadings.length)
      : 0;

  return {
    status: 'CONVERSATIONAL',
    conversational: true,
    intent: requestEntity === 'customer' ? 'customer_reply' : 'cross_source_read',
    message: safeAnswer,
    answer: safeAnswer,
    category,
    missing_information: Array.isArray(missingInformation) ? missingInformation : [],
    target_entity: requestEntity === 'customer' ? undefined : targetEntity || undefined,
    rows: requestEntity === 'customer' ? [] : primaryRows,
    matched_rows_by_table: requestEntity === 'customer' ? undefined : matchedRowsByTable,
    highlighted_rows: requestEntity === 'customer' ? [] : resolvedHighlighted,
    matched_row_ids: resolvedHighlighted.map((h) => h.row_identifier).filter(Boolean),
    citations: verifiedCitations,
    react_telemetry: {
      steps_taken: stepsTaken,
      max_steps: effectiveMaxSteps,
      estimated_input_tokens_per_call: tokenReadings,
      avg_estimated_input_tokens: avgTokens,
      duration_ms: Date.now() - startedAt,
      tool_trace: toolTrace,
      expanded_queries: routerResult?.expanded_queries || [],
    },
  };
}

function isRawInternalThought(text = '') {
  const s = String(text || '').trim();
  if (!s) return true;
  return /^(?:identify\b|the user (?:asks|requests|wants|is asking)\b|i need to\b|let me\b|first,\s*i\s*(?:will|should)\b|step\s*\d|we need to\b|looking at the (?:user|prompt)\b)/i.test(
    s
  );
}

function buildGroundedFallbackAnswer(observedRows = [], observedChunks = [], requestEntity = 'user') {
  if (requestEntity === 'customer') {
    if (observedRows.length > 0) {
      const parts = [];
      for (const item of observedRows.slice(0, 3)) {
        const row = item?.row || {};
        const statusKey = Object.keys(row).find((k) => /status/i.test(k));
        const qtyKey = Object.keys(row).find((k) => /stock|available|qty|quantity|balance/i.test(k));
        const bits = [item.row_identifier];
        if (statusKey && row[statusKey] !== undefined) bits.push(`status: ${row[statusKey]}`);
        if (qtyKey && row[qtyKey] !== undefined) bits.push(`quantity: ${row[qtyKey]}`);
        parts.push(bits.join(' — '));
      }
      if (parts.length > 0) {
        return `Based on your account records on file (${parts.join('; ')}), please let us know if you need any changes or additional details.`;
      }
    }
    if (observedChunks.length > 0) {
      const topDoc = observedChunks[0];
      return `Per ${topDoc.filename || 'our policy'} (${String(topDoc.raw_text || '').slice(0, 220).replace(/\s+/g, ' ').trim()}...), please let us know how you would like to proceed.`;
    }
  }
  if (observedRows.length > 0) {
    const summary = observedRows
      .slice(0, 8)
      .map((r) => `${r.table_name}:${r.row_identifier}`)
      .join(', ');
    return `Reviewed ${observedRows.length} record(s) (${summary}) alongside active workspace documents, though automatic completion did not finalize cleanly. Please refine or narrow the requested action.`;
  }
  return 'I reviewed the workspace documents and records, but could not complete the operation automatically. Please refine your request.';
}

function collectPriorityTokens({ prompt, memoryTurns = [], customerContext = {} }) {
  const rawSet = new Set();
  const addMatches = (text) => {
    const s = String(text || '');
    for (const m of s.matchAll(/\b[A-Z]{1,6}(?:-[A-Z0-9]{1,8})+\b|\b[A-Z]{2,}\d{2,}\b/g)) {
      rawSet.add(m[0]);
    }
    for (const tok of s.split(/[^a-zA-Z0-9_-]+/)) {
      if (tok.length >= 4 && !/^(?:that|this|with|from|only|what|which|when|where|have|will|been|they|them|their|both|please|about|could|would|should|check|email|draft|leave)$/i.test(tok)) {
        rawSet.add(tok);
      }
    }
  };
  addMatches(prompt);
  if (customerContext && typeof customerContext === 'object') {
    for (const val of Object.values(customerContext)) {
      if (typeof val === 'string' && val.trim()) addMatches(val);
    }
  }
  for (const t of Array.isArray(memoryTurns) ? memoryTurns : []) {
    for (const k of Array.isArray(t?.touched_row_keys) ? t.touched_row_keys : []) {
      if (k) rawSet.add(String(k));
    }
  }
  return [...rawSet].slice(0, 40);
}

/**
 * Bounded ReAct Orchestrator (max 3 steps, hard ceiling 4).
 * Uses cache-ordered prompts (<=4500 tokens), Zod structured outputs with 1 self-repair retry,
 * parallel read-only tool dispatch, and strict Stage 1 HITL boundaries.
 *
 * @param {object} params
 */
async function runBoundedReActLoop({
  businessId,
  prompt,
  entity = null,
  requestEntity = 'user',
  customerContext = {},
  routerResult,
  sessionId = null,
  maxSteps = MAX_REACT_STEPS,
  providerFn = null,
}) {
  const startedAt = Date.now();
  const normalizedEntity =
    String(requestEntity || 'user').trim().toLowerCase() === 'customer'
      ? 'customer'
      : 'user';
  let dynamicMaxSteps = Math.max(
    1,
    Math.min(HARD_REACT_STEP_CEILING, Number(maxSteps) || MAX_REACT_STEPS)
  );

  const prefetchedChunks = [...(routerResult?.prefetchedChunks || [])];
  const referencedDocChunks = await fetchReferencedDocumentCoalescedChunks({
    workspaceId: businessId,
    prompt,
    expandedQueries: routerResult?.expanded_queries || [],
  }).catch(() => []);
  const hasReferencedDoc = referencedDocChunks.length > 0;
  const mergedInitialChunks = [];
  const seenInitChunkIds = new Set();
  for (const c of [...referencedDocChunks, ...prefetchedChunks]) {
    if (!c) continue;
    const cid = String(c.chunk_id || c.id || '').trim().toLowerCase();
    if (cid && seenInitChunkIds.has(cid)) continue;
    if (cid) seenInitChunkIds.add(cid);
    mergedInitialChunks.push(c);
  }

  const promptRequestsEmail =
    Boolean(routerResult?.requests_email) ||
    /\b(?:email|mail|notify|message|alert|send\s+(?:an?\s+)?(?:email|notice|update))\b/i.test(
      String(prompt || '')
    );

  const context = {
    businessId,
    prompt,
    entity: entity || routerResult?.primary_table || null,
    requestEntity: normalizedEntity,
    customerContext,
    targetAudienceScope: routerResult?.target_audience_scope || 'none',
    tables: routerResult?.tables || [],
    observedChunks: mergedInitialChunks,
    observedRows: [],
    loadedTablesByName: new Map(),
    proposedMutations: [],
    mutatedRowContacts: [],
    draftedEmails: [],
    socraticClarification: null,
  };

  const toolDefinitions = getToolDefinitionsForEntity(normalizedEntity, {
    intent: routerResult?.intent,
    requestsEmail: promptRequestsEmail,
  });
  const memoryTurns = routerResult?.memoryWindow?.turns || [];
  const observations = [];
  const tokenReadings = [];
  const toolTrace = [];
  let stepsTaken = 0;
  let forceReasoningNextStep = false;
  const priorityTokens = collectPriorityTokens({ prompt, memoryTurns, customerContext });

  if (routerResult?.telemetry?.estimatedTokens) {
    tokenReadings.push(routerResult.telemetry.estimatedTokens);
  }

  for (let step = 1; step <= dynamicMaxSteps; step += 1) {
    stepsTaken = step;
    const grantOneRecoveryStepIfAllowed = () => {
      if (
        routerResult?.intent === 'AGENTIC_OPERATION' &&
        normalizedEntity !== 'customer' &&
        step === dynamicMaxSteps &&
        dynamicMaxSteps < HARD_REACT_STEP_CEILING
      ) {
        dynamicMaxSteps += 1;
        return true;
      }
      return false;
    };
    const observedTableLowerSet =
      routerResult?.intent === 'CROSS_SOURCE_READ' &&
      context.observedRows.length > 0 &&
      step > 1
        ? new Set(
            context.observedRows
              .map((r) => String(r?.table_name || '').trim().toLowerCase())
              .filter(Boolean)
          )
        : new Set();

    const rawActiveTargetTableNames = Array.from(
      new Set([
        ...(Array.isArray(routerResult?.target_tables) ? routerResult.target_tables : []),
        ...(routerResult?.primary_table ? [routerResult.primary_table] : []),
        ...Array.from(context.loadedTablesByName.values())
          .map((t) => t?.tableName)
          .filter(Boolean),
        ...memoryTurns.flatMap((m) => (Array.isArray(m?.touched_tables) ? m.touched_tables : [])),
      ])
    ).filter((t) => !observedTableLowerSet.has(String(t || '').trim().toLowerCase()));
    // Keep non-empty sentinel when all tables are observed so formatSerializedTables keeps compact mode instead of expanding idx < 3
    const activeTargetTableNames =
      observedTableLowerSet.size > 0 && rawActiveTargetTableNames.length === 0
        ? ['__observed_tables_compacted__']
        : rawActiveTargetTableNames;

    const stepToolDefinitions =
      routerResult?.intent === 'AGENTIC_OPERATION' &&
      normalizedEntity !== 'customer' &&
      context.observedRows.length > 0 &&
      (step === dynamicMaxSteps || forceReasoningNextStep)
        ? toolDefinitions.filter((t) =>
            ['propose_table_mutations', 'draft_emails', 'ask_socratic_clarification'].includes(t.name)
          )
        : routerResult?.intent === 'CROSS_SOURCE_READ' &&
            hasReferencedDoc &&
            context.observedRows.length === 0
          ? toolDefinitions.filter((t) => t.name === 'query_tables_with_lookup')
          : toolDefinitions;

    const stepChunks = hasReferencedDoc
      ? [
          ...context.observedChunks.filter((c) => !c?.isReferencedDocument).slice(-2),
          ...context.observedChunks.filter((c) => c?.isReferencedDocument).slice(0, 10),
        ].slice(0, 12)
      : context.observedChunks.slice(0, 6);

    const promptObj = buildCacheOrderedPrompt({
      entity: normalizedEntity,
      toolDefinitions: stepToolDefinitions,
      tables: context.tables,
      targetTableNames: activeTargetTableNames,
      memoryTurns,
      rrfChunks: stepChunks,
      sqlObservations: observations,
      userPrompt: prompt,
      extraInstruction: buildStepInstruction({
        step,
        maxSteps: dynamicMaxSteps,
        routerResult,
        requestEntity: normalizedEntity,
        customerContext,
        hasObservedRows: context.observedRows.length > 0,
        hasReferencedDoc,
        mutationsStagedCount: context.proposedMutations.length,
        stagedMutations: context.proposedMutations,
        mutatedContacts: context.mutatedRowContacts,
        requestsEmail: promptRequestsEmail,
      }),
    });

    const stepTier =
      forceReasoningNextStep ||
      routerResult?.intent === 'AGENTIC_OPERATION' ||
      step > 1
        ? 'reasoning'
        : 'fast';
    forceReasoningNextStep = false;

    const isCrossReadWithDoc =
      routerResult?.intent === 'CROSS_SOURCE_READ' && hasReferencedDoc;
    const maxBudgetTokens =
      stepTier === 'reasoning'
        ? isCrossReadWithDoc
          ? 6200
          : hasReferencedDoc
            ? 5200
            : 4600
        : 3900;
    const stepMaxOutputTokens =
      routerResult?.intent === 'AGENTIC_OPERATION'
        ? step === 1
          ? 900
          : 1600
        : stepTier === 'fast'
          ? 700
          : 1600;

    const { data: stepData, meta } = await invokeStructuredLLM({
      promptBlocks: promptObj.blocks,
      zodSchema: ReActStepSchema,
      modelTier: stepTier,
      stage: step === 1 ? 'react_step' : 'socratic_analysis',
      maxInputTokens: maxBudgetTokens,
      maxTokens: stepMaxOutputTokens,
      priorityTokens,
      providerFn,
    });
    if (Number.isFinite(meta?.estimatedTokens)) {
      tokenReadings.push(meta.estimatedTokens);
    }

    // Execute requested tool call(s)
    const requestedCalls =
      Array.isArray(stepData.tool_calls) && stepData.tool_calls.length > 0
        ? stepData.tool_calls
        : stepData.tool_name
          ? [{ tool_name: stepData.tool_name, tool_args: stepData.tool_args || {} }]
          : [];
    console.info(
      `[ReAct Step ${step}/${dynamicMaxSteps}] model=${meta?.candidateKey || 'override'} action=${stepData.action} tools=[${requestedCalls.map((c) => c.tool_name).join(',')}] trimmed=${Boolean(meta?.trimmed)} trimLog=${JSON.stringify(meta?.trimLog || [])}`
    );

    if (
      ['call_tool', 'socratic_pause', 'preview_ready'].includes(stepData.action) &&
      requestedCalls.length > 0
    ) {
      const readToolNames = new Set(['search_docs', 'query_tables_with_lookup']);
      const writeToolNames = new Set(['propose_table_mutations', 'draft_emails']);
      const hasReadCalls = requestedCalls.some((c) => readToolNames.has(c.tool_name));
      const hasWriteCalls = requestedCalls.some((c) => writeToolNames.has(c.tool_name));

      // Step-1 Read-Before-Write Guard: execute read tools first so Step 2 uses real _row_ids & emails
      let callsToExecute = requestedCalls;
      let deferredWriteNote = null;
      if (
        routerResult?.intent === 'AGENTIC_OPERATION' &&
        context.observedRows.length === 0 &&
        hasReadCalls &&
        hasWriteCalls &&
        step < dynamicMaxSteps
      ) {
        callsToExecute = requestedCalls.filter((c) => readToolNames.has(c.tool_name));
        deferredWriteNote = {
          tool_name: 'react_controller',
          ok: true,
          note: 'Read-only tools executed first. Now call propose_table_mutations and draft_emails together in Step 2 using exact _row_id values, live numbers, and emails returned above.',
        };
      }

      const allReadOnly = callsToExecute.every((c) => readToolNames.has(c.tool_name));

      let stepResults = [];
      if (allReadOnly && callsToExecute.length > 1) {
        stepResults = await Promise.all(
          callsToExecute.map((c) => executeToolCall(c.tool_name, c.tool_args, context))
        );
      } else {
        for (const c of callsToExecute) {
          const res = await executeToolCall(c.tool_name, c.tool_args, context);
          stepResults.push(res);
          if (context.socraticClarification) break;
        }
      }

      for (let i = 0; i < callsToExecute.length; i += 1) {
        toolTrace.push({
          step,
          tool_name: callsToExecute[i].tool_name,
          ok: Boolean(stepResults[i]?.ok),
        });
        if (!stepResults[i]?.ok) {
          console.warn(`[ReAct Step ${step}] tool=${callsToExecute[i].tool_name} failed:`, stepResults[i]?.error || '');
        }
      }
      if (deferredWriteNote) {
        stepResults.push(deferredWriteNote);
      }
      observations.push({
        step,
        thought: stepData.thought,
        results: stepResults,
      });

      if (context.socraticClarification) {
        break;
      }
      // Fast completion: once Stage 1 mutations (+ emails if requested) succeed cleanly, compile PREVIEW_READY immediately
      if (
        routerResult?.intent === 'AGENTIC_OPERATION' &&
        stepResults.every((r) => r.ok !== false) &&
        context.proposedMutations.length > 0 &&
        (!routerResult.requests_email || context.draftedEmails.length > 0)
      ) {
        break;
      }
      // If on the final allowed step the agent just completed mutation + email staging cleanly, stop and compile preview!
      if (
        step === dynamicMaxSteps &&
        (context.proposedMutations.length > 0 || context.draftedEmails.length > 0) &&
        stepResults.every((r) => r.ok !== false)
      ) {
        break;
      }
      // If a read tool ran on dynamicMaxSteps in AGENTIC_OPERATION and mutations aren't staged yet, allow 1 write recovery step
      if (
        step === dynamicMaxSteps &&
        context.proposedMutations.length === 0 &&
        !context.socraticClarification
      ) {
        grantOneRecoveryStepIfAllowed();
      }
      continue;
    }

    // Recover cleanly if model emitted action="call_tool" with empty tool_calls
    if (stepData.action === 'call_tool' && requestedCalls.length === 0) {
      console.warn(`[ReAct Step ${step}] Empty tool_calls returned with action="call_tool"; retrying with reasoning tier.`);
      if (step < dynamicMaxSteps || grantOneRecoveryStepIfAllowed()) {
        observations.push({
          step,
          thought: stepData.thought,
          results: [
            {
              tool_name: 'react_controller',
              ok: false,
              error:
                'You returned action="call_tool" with an empty tool_calls array. You MUST provide concrete tool_calls (e.g., query_tables_with_lookup) OR emit action="final_answer" with a complete final_payload.answer.',
            },
          ],
        });
        forceReasoningNextStep = true;
        continue;
      }
    }

    // Handle terminal Socratic pause emitted directly (with or without tool call)
    if (stepData.action === 'socratic_pause' && context.socraticClarification) {
      break;
    }
    if (stepData.action === 'socratic_pause' && !context.socraticClarification) {
      if (step < dynamicMaxSteps || grantOneRecoveryStepIfAllowed()) {
        console.warn(`[ReAct Step ${step}] action="socratic_pause" emitted with empty tool_calls; retrying with reasoning tier.`);
        const missingEmailNudge =
          context.proposedMutations.length > 0 && promptRequestsEmail && context.draftedEmails.length === 0
            ? `You already staged ${context.proposedMutations.length} valid mutation(s). Call draft_emails now using verified emails/record_ids in STAGED_MUTATIONS_SO_FAR.`
            : 'You emitted action="socratic_pause" without calling ask_socratic_clarification. Either call propose_table_mutations + draft_emails now if policy rules are clear, OR call ask_socratic_clarification with concrete socratic_questions.';
        observations.push({
          step,
          thought: stepData.thought,
          results: [
            {
              tool_name: 'react_controller',
              ok: false,
              error: missingEmailNudge,
            },
          ],
        });
        forceReasoningNextStep = true;
        continue;
      }
      if (normalizedEntity !== 'customer') {
        break;
      }
    }

    // Handle terminal PREVIEW_READY emitted directly
    if (
      stepData.action === 'preview_ready' &&
      (context.proposedMutations.length > 0 || context.draftedEmails.length > 0)
    ) {
      break;
    }
    if (stepData.action === 'preview_ready') {
      console.warn(`[ReAct Step ${step}] Premature preview_ready without staged mutations/emails; forcing tool follow-up or synthesis.`);
      if (step < dynamicMaxSteps || grantOneRecoveryStepIfAllowed()) {
        observations.push({
          step,
          thought: stepData.thought,
          results: [{ ok: false, error: 'You must call propose_table_mutations (and draft_emails if emails requested) BEFORE emitting action="preview_ready".' }],
        });
        forceReasoningNextStep = true;
        continue;
      }
    }

    // Operational requests must stage mutations/emails (HITL preview) rather than narrate changes.
    // Nudge once; if the model still answers directly, fall through to the normal final answer.
    if (
      stepData.action === 'final_answer' &&
      routerResult?.intent === 'AGENTIC_OPERATION' &&
      normalizedEntity !== 'customer' &&
      context.proposedMutations.length === 0 &&
      context.draftedEmails.length === 0 &&
      !context.socraticClarification &&
      !context._finalAnswerNudged &&
      (step < dynamicMaxSteps || grantOneRecoveryStepIfAllowed())
    ) {
      context._finalAnswerNudged = true;
      observations.push({
        step,
        thought: stepData.thought,
        results: [
          {
            ok: false,
            error:
              'This is an operational request: do NOT narrate changes in final_answer. Call propose_table_mutations (and draft_emails if emails were requested) in tool_calls so the changes are staged for user approval, or ask_socratic_clarification if a rule is ambiguous.',
          },
        ],
      });
      continue;
    }

    // Step-1 SQL Grounding Guard: prevent fast/fallback models from answering directly before querying SQL tables
    if (
      step === 1 &&
      stepData.action === 'final_answer' &&
      context.observedRows.length === 0 &&
      context.tables.length > 0 &&
      ['CROSS_SOURCE_READ', 'AGENTIC_OPERATION'].includes(routerResult?.intent) &&
      step < dynamicMaxSteps
    ) {
      console.warn('[ReAct Step 1] Blocked premature final_answer before querying PostgreSQL tables; escalating to reasoning tier.');
      observations.push({
        step,
        thought: stepData.thought,
        results: [
          {
            tool_name: 'react_controller',
            ok: false,
            error:
              'You returned action="final_answer" before calling query_tables_with_lookup. Call query_tables_with_lookup on the relevant workspace table(s) now before answering.',
          },
        ],
      });
      forceReasoningNextStep = true;
      continue;
    }

    // Handle terminal final_answer
    if (stepData.action === 'final_answer' && stepData.final_payload?.answer) {
      const readRes = buildFinalReadResult({
        answer: stepData.final_payload.answer,
        category: stepData.final_payload.category || routerResult?.intent || 'cross_source_read',
        missingInformation: stepData.final_payload.missing_information || [],
        highlightedRowIds: stepData.final_payload.highlighted_row_ids || [],
        claimedCitations: stepData.final_payload.citations || [],
        context,
        routerResult,
        requestEntity: normalizedEntity,
        stepsTaken,
        effectiveMaxSteps: dynamicMaxSteps,
        tokenReadings,
        startedAt,
        toolTrace,
      });

      await recordTurnState({
        workspaceId: businessId,
        sessionId,
        entity: normalizedEntity,
        userIntentSummary: prompt,
        actionTaken:
          normalizedEntity === 'customer'
            ? `CUSTOMER_REPLY (${readRes.category})`
            : 'READ cross_source_read',
        touchedTables: [
          ...new Set(context.observedRows.map((r) => r.table_name).filter(Boolean)),
        ],
        touchedRowKeys: readRes.matched_row_ids,
        touchedDocCitations: context.observedChunks
          .slice(0, 6)
          .map((c) => `${c.filename}#p${c.page_number || 1}`),
        outcomeSummary: readRes.answer,
      }).catch(() => {});

      return readRes;
    }

    // Fallback termination if model issued terminal action prematurely
    break;
  }

  // Unified AGENTIC_OPERATION HITL safety net: never degrade an active operation with observed rows
  // into a generic CONVERSATIONAL narration when Socratic confirmation can compile the deterministic preview cleanly.
  if (
    routerResult?.intent === 'AGENTIC_OPERATION' &&
    normalizedEntity !== 'customer' &&
    context.observedRows.length > 0 &&
    context.proposedMutations.length === 0 &&
    context.draftedEmails.length === 0 &&
    !context.socraticClarification
  ) {
    context.socraticClarification = {
      conflict_summary: `Reviewed ${context.observedRows.length} workspace record(s). Confirm policy enforcement before compiling staged changes.`,
      affected_rows_count: context.observedRows.length,
      conflicting_rows_count: 0,
      socratic_questions: [
        {
          question_id: 'policy_enforcement_mode',
          question_text:
            'How should this operation enforce the workspace policy and reserve/buffer constraints?',
          options: [
            {
              option_id: 'enforce_policy',
              label: 'Enforce governing workspace policy & reserve/buffer limits strictly',
              rule_interpretation:
                'Enforce all mandatory reserve/buffer rules strictly, apply only qualifying mutations, leave breaching rows unmutated, and notify all evaluated contacts.',
            },
            {
              option_id: 'hold_for_review',
              label: 'Hold all changes pending manual review',
              rule_interpretation:
                'Do not modify records or send external emails automatically; leave all items unchanged for operator review.',
            },
          ],
        },
      ],
      citations: [],
    };
  }

  // Handle CLARIFICATION_REQUIRED (Stage 1 Socratic Pause)
  if (context.socraticClarification && normalizedEntity !== 'customer') {
    const workflowId = crypto.randomUUID();
    const multiHopResult = await buildMultiHopCompatibleState(businessId, routerResult, context);
    const verifiedCitations = buildVerifiedCitationsList(
      context.socraticClarification.citations,
      context.observedChunks,
      context.observedRows,
      normalizedEntity
    );
    const avgTokens =
      tokenReadings.length > 0
        ? Math.round(tokenReadings.reduce((a, b) => a + b, 0) / tokenReadings.length)
        : 0;

    const workflow = {
      workflow_id: workflowId,
      business_id: businessId,
      session_id: sessionId || null,
      status: 'CLARIFICATION_REQUIRED',
      prompt,
      target_entity:
        multiHopResult.hop2.targetTable?.tableName || context.entity,
      conflict_summary: context.socraticClarification.conflict_summary,
      affected_rows_count: context.socraticClarification.affected_rows_count,
      conflicting_rows_count: context.socraticClarification.conflicting_rows_count,
      socratic_questions: context.socraticClarification.socratic_questions,
      citations: verifiedCitations,
      multiHopResult,
    };
    await saveWorkflowState(workflow);

    const clarifRes = {
      status: 'CLARIFICATION_REQUIRED',
      workflow_id: workflowId,
      target_entity: workflow.target_entity,
      matched_row_ids: context.observedRows
        .map((r) => r.row_identifier)
        .filter(Boolean)
        .slice(0, 25),
      conflict_summary: workflow.conflict_summary,
      affected_rows_count: workflow.affected_rows_count,
      conflicting_rows_count: workflow.conflicting_rows_count,
      socratic_questions: workflow.socratic_questions,
      citations: verifiedCitations,
      react_telemetry: {
        steps_taken: stepsTaken,
        max_steps: dynamicMaxSteps,
        estimated_input_tokens_per_call: tokenReadings,
        avg_estimated_input_tokens: avgTokens,
        duration_ms: Date.now() - startedAt,
        tool_trace: toolTrace,
        expanded_queries: routerResult?.expanded_queries || [],
      },
    };

    await recordTurnState({
      workspaceId: businessId,
      sessionId,
      entity: normalizedEntity,
      userIntentSummary: prompt,
      actionTaken: 'SOCRATIC_PAUSE',
      touchedTables: routerResult?.target_tables || [],
      touchedRowKeys: clarifRes.matched_row_ids,
      touchedDocCitations: context.observedChunks
        .slice(0, 6)
        .map((c) => `${c.filename}#p${c.page_number || 1}`),
      outcomeSummary: workflow.conflict_summary,
    }).catch(() => {});

    return clarifRes;
  }

  // Handle PREVIEW_READY (Stage 1 HITL Approval Gate)
  if (
    (context.proposedMutations.length > 0 || context.draftedEmails.length > 0) &&
    normalizedEntity !== 'customer'
  ) {
    const workflowId = crypto.randomUUID();
    const multiHopResult = await buildMultiHopCompatibleState(businessId, routerResult, context);
    const publicMutationsPreview = context.proposedMutations.map(
      ({ table_name, row_identifier, before, after }) => ({
        table_name,
        row_identifier,
        before,
        after,
      })
    );
    const verifiedCitations = buildVerifiedCitationsList(
      [],
      context.observedChunks,
      context.observedRows,
      normalizedEntity
    );
    const avgTokens =
      tokenReadings.length > 0
        ? Math.round(tokenReadings.reduce((a, b) => a + b, 0) / tokenReadings.length)
        : 0;

    const workflow = {
      workflow_id: workflowId,
      business_id: businessId,
      session_id: sessionId || null,
      status: 'PREVIEW_READY',
      prompt,
      target_entity:
        multiHopResult.hop2.targetTable?.tableName ||
        publicMutationsPreview[0]?.table_name ||
        context.entity,
      selected_option_id: 'apply_policy',
      mutations_preview: context.proposedMutations,
      emails_preview: context.draftedEmails,
      citations: verifiedCitations,
      multiHopResult,
    };
    await saveWorkflowState(workflow);

    const previewRes = {
      status: 'PREVIEW_READY',
      workflow_id: workflowId,
      target_entity: workflow.target_entity,
      matched_row_ids: publicMutationsPreview
        .map((m) => m.row_identifier)
        .filter(Boolean),
      mutations_preview: publicMutationsPreview,
      emails_preview: context.draftedEmails,
      citations: verifiedCitations,
      react_telemetry: {
        steps_taken: stepsTaken,
        max_steps: dynamicMaxSteps,
        estimated_input_tokens_per_call: tokenReadings,
        avg_estimated_input_tokens: avgTokens,
        duration_ms: Date.now() - startedAt,
        tool_trace: toolTrace,
        expanded_queries: routerResult?.expanded_queries || [],
      },
    };

    await recordTurnState({
      workspaceId: businessId,
      sessionId,
      entity: normalizedEntity,
      userIntentSummary: prompt,
      actionTaken: 'PREVIEW_READY',
      touchedTables: [
        ...new Set(context.proposedMutations.map((m) => m.table_name).filter(Boolean)),
      ],
      touchedRowKeys: previewRes.matched_row_ids,
      touchedDocCitations: context.observedChunks
        .slice(0, 6)
        .map((c) => `${c.filename}#p${c.page_number || 1}`),
      outcomeSummary: `Staged ${publicMutationsPreview.length} mutation(s), ${context.draftedEmails.length} email(s)`,
    }).catch(() => {});

    return previewRes;
  }

  // Force-Termination Safety: execute 1 final synthesis call summarizing findings on reasoning tier
  const synthTargetTableNames = Array.from(
    new Set([
      ...(Array.isArray(routerResult?.target_tables) ? routerResult.target_tables : []),
      ...(routerResult?.primary_table ? [routerResult.primary_table] : []),
      ...Array.from(context.loadedTablesByName.values())
        .map((t) => t?.tableName)
        .filter(Boolean),
    ])
  );
  const synthChunks = hasReferencedDoc
    ? [
        ...context.observedChunks.filter((c) => !c?.isReferencedDocument).slice(-2),
        ...context.observedChunks.filter((c) => c?.isReferencedDocument).slice(0, 10),
      ].slice(0, 12)
    : context.observedChunks.slice(0, 6);
  const synthPromptObj = buildCacheOrderedPrompt({
    entity: normalizedEntity,
    toolDefinitions: null,
    tables: context.tables,
    targetTableNames: synthTargetTableNames,
    memoryTurns,
    rrfChunks: synthChunks,
    sqlObservations: observations,
    userPrompt: prompt,
    extraInstruction: buildStepInstruction({
      step: stepsTaken,
      maxSteps: dynamicMaxSteps,
      routerResult,
      requestEntity: normalizedEntity,
      customerContext,
      hasReferencedDoc,
      stagedMutations: context.proposedMutations,
      mutatedContacts: context.mutatedRowContacts,
      requestsEmail: promptRequestsEmail,
      forceSynthesis: true,
    }),
  });

  const { data: synthData, meta: synthMeta } = await invokeStructuredLLM({
    promptBlocks: synthPromptObj.blocks,
    zodSchema: ReActStepSchema,
    modelTier: 'reasoning',
    stage: 'socratic_analysis',
    maxInputTokens: hasReferencedDoc ? 6200 : 4600,
    maxTokens: 1600,
    priorityTokens,
    providerFn,
  });
  if (Number.isFinite(synthMeta?.estimatedTokens)) {
    tokenReadings.push(synthMeta.estimatedTokens);
  }

  const candidateAnswer = String(synthData?.final_payload?.answer || '').trim();
  const candidateThought = String(synthData?.thought || '').trim();
  const finalAnswerText =
    candidateAnswer && !isRawInternalThought(candidateAnswer)
      ? candidateAnswer
      : candidateThought && !isRawInternalThought(candidateThought)
        ? candidateThought
        : buildGroundedFallbackAnswer(context.observedRows, context.observedChunks, normalizedEntity);

  const finalReadRes = buildFinalReadResult({
    answer: finalAnswerText,
    category: synthData?.final_payload?.category || routerResult?.intent || 'cross_source_read',
    missingInformation: synthData?.final_payload?.missing_information || [],
    highlightedRowIds: synthData?.final_payload?.highlighted_row_ids || [],
    claimedCitations: synthData?.final_payload?.citations || [],
    context,
    routerResult,
    requestEntity: normalizedEntity,
    stepsTaken,
    effectiveMaxSteps: dynamicMaxSteps,
    tokenReadings,
    startedAt,
    toolTrace,
  });

  await recordTurnState({
    workspaceId: businessId,
    sessionId,
    entity: normalizedEntity,
    userIntentSummary: prompt,
    actionTaken:
      normalizedEntity === 'customer'
        ? `CUSTOMER_REPLY (${finalReadRes.category})`
        : 'READ cross_source_read',
    touchedTables: [
      ...new Set(context.observedRows.map((r) => r.table_name).filter(Boolean)),
    ],
    touchedRowKeys: finalReadRes.matched_row_ids,
    touchedDocCitations: context.observedChunks
      .slice(0, 6)
      .map((c) => `${c.filename}#p${c.page_number || 1}`),
    outcomeSummary: finalReadRes.answer,
  }).catch(() => {});

  return finalReadRes;
}

module.exports = {
  MAX_REACT_STEPS,
  HARD_REACT_STEP_CEILING,
  runBoundedReActLoop,
  sanitizeCustomerResponseText,
  buildVerifiedCitationsList,
};
