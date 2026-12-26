const { z } = require('zod');
const { query } = require('../../../db');
const { invokeStructuredLLM } = require('../llm/structuredOutputService');
const { detectConversationalIntent } = require('../rag/contextRetrievalService');
const { listDocumentsForBusiness } = require('../rag/documentIngestionService');
const { listWorkspaceTableMetadataCached } = require('../sheets/workspaceTableMetadataService');
const {
  getRuleTitlesIndex,
  fetchRulesByIdsOrTitles,
} = require('../rules/workspaceRulesService');
const { formatWorkingSetForPrompt } = require('./workingSetStore');

function normalizeIntentGatePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    out[String(k || '').trim().toLowerCase()] = v;
  }
  const rawMode =
    out.mode ?? out.classification ?? out.intent_type ?? out.intent_class ?? out.intent;
  if (typeof rawMode === 'string') {
    const normMode = rawMode.trim().toUpperCase().replace(/-/g, '_');
    if (normMode === 'READ_ONLY' || normMode === 'READONLY' || normMode === 'READ') {
      out.mode = 'READ_ONLY';
    } else if (normMode === 'ACTION') {
      out.mode = 'ACTION';
    } else {
      out.mode = normMode;
    }
  }
  if (typeof out.action_subtype === 'string') {
    out.action_subtype = out.action_subtype.trim().toLowerCase();
  }
  if (Array.isArray(out.expanded_queries)) {
    const cleaned = out.expanded_queries
      .map((q) => String(q || '').trim())
      .filter(Boolean)
      .slice(0, 3);
    if (cleaned.length > 0) out.expanded_queries = cleaned;
  }
  return out;
}

const IntentGateSchema = z.preprocess(
  normalizeIntentGatePayload,
  z.object({
    mode: z.enum(['READ_ONLY', 'ACTION']),
    action_subtype: z.enum(['none', 'mutate_only', 'email_only', 'mutate_and_email']).default('none'),
    requires_document_intake: z.boolean().default(false),
    prefers_clarification: z.boolean().default(false),
    expanded_queries: z.array(z.string().min(1)).min(1).max(3),
    explicitly_requests_email: z.boolean().default(false),
    explicit_rule_references: z.array(z.string()).default([]),
    mentions_unselected_source: z.string().nullable().optional(),
  })
);

const GOVERNANCE_ACTION_RE =
  /\b(?:allocate|update|modify|mutate|process|fulfill|deduct|hold|approve|cancel|import|sync|draft\s+email|send\s+email|policy\s+conflict|conflict|option\s*[ab12]|override\s+(?:the\s+)?(?:buffer|rule|policy)|stage\s+changes)\b/i;
const CLARIFY_DEFERRAL_RE =
  /\b(?:clarify|clarification|request_clarification|ask\s+me|do\s+not\s+stage|don'?t\s+stage|before\s+(?:staging|updating|applying|modifying)|which\s+option|should\s+we\s*\(?[a1]\)?)\b/i;
const MUTATION_VERB_RE =
  /\b(?:create|add|insert|import|sync|load|ingest|update|modify|mutate|allocate|deduct|set|mark|assign|reassign|schedule|approve|divert|fulfill|hold|upgrade|increase|decrease|delete|remove|archive|cancel|refund|process|close|bill)\b/i;
const EMAIL_VERB_RE =
  /\b(?:email|e-mail|notify|notification|send\s+(?:an?\s+)?(?:email|message|update|confirmation)|draft\s+(?:an?\s+)?email)\b/i;
const EMAIL_ACTION_PROMOTE_RE =
  /\b(?:(?:send|draft|compose|write|dispatch|issue|mail)\s+(?:an?\s+|the\s+|all\s+|out\s+|follow[\s-]*up\s+|dispatch[\s-]*status\s+|confirmation\s+|update\s+|notification\s+|client\s+|customer\s+|supplier\s+)*(?:e-?mails?|messages?|updates?|confirmations?|notifications?)|(?:e-?mail|notify)\s+(?:all\s+|every\s+|the\s+|each\s+|affected\s+|upgraded\s+|qualifying\s+|stockist|client|customer|supplier|account|physician|recipient|them|him|her))\b/i;
const EMAIL_NEGATION_RE =
  /\b(?:do\s+not|don'?t|never|without)\s+(?:send|draft|e-?mail|notify|compose|dispatch)\b/i;
const INTAKE_VERB_RE =
  /\b(?:import|add|insert|intake|load|sync|ingest)\b/i;

async function enrichTableFlags(workspaceId, tables = []) {
  if (!Array.isArray(tables) || tables.length === 0) return [];
  const flagMap = new Map();
  try {
    const res = await query(
      `SELECT table_name, is_customer_default
       FROM workspace_table_metadata
       WHERE workspace_id = $1;`,
      [workspaceId]
    );
    for (const r of res.rows || []) {
      flagMap.set(String(r.table_name).toLowerCase(), r.is_customer_default !== false);
    }
  } catch {
    // Graceful default on mock pools without phase4 column
  }
  return tables.map((t) => ({
    ...t,
    is_customer_default: flagMap.has(String(t.table_name).toLowerCase())
      ? flagMap.get(String(t.table_name).toLowerCase())
      : true,
  }));
}

async function enrichDocFlags(workspaceId, docs = []) {
  if (!Array.isArray(docs) || docs.length === 0) return [];
  const flagMap = new Map();
  try {
    const res = await query(
      `SELECT doc_id, is_rule, is_customer_default
       FROM workspace_documents
       WHERE workspace_id = $1;`,
      [workspaceId]
    );
    for (const r of res.rows || []) {
      flagMap.set(String(r.doc_id).toLowerCase(), {
        is_rule: Boolean(r.is_rule),
        is_customer_default: r.is_customer_default !== false,
      });
    }
  } catch {
    // Graceful default on mock pools without phase4 columns
  }
  return docs.map((d) => {
    const id = String(d.doc_id || d.id || '').toLowerCase();
    const extra = flagMap.get(id);
    return {
      ...d,
      is_rule: extra ? extra.is_rule : Boolean(d.is_rule),
      is_customer_default: extra ? extra.is_customer_default : d.is_customer_default !== false,
    };
  });
}

function buildUnselectedCatalog(unselectedTables = [], unselectedDocs = []) {
  const parts = [];
  if (unselectedTables.length > 0) {
    parts.push(`tables=[${unselectedTables.join(', ')}]`);
  }
  if (unselectedDocs.length > 0) {
    parts.push(`docs=[${unselectedDocs.map((d) => d.filename).join(', ')}]`);
  }
  return parts.length > 0 ? parts.join(' | ') : '';
}

function summarizeTablesForGate(tables = []) {
  if (!Array.isArray(tables) || tables.length === 0) return 'None selected';
  return tables
    .map((t) => {
      const cols = Array.isArray(t.columns_profile)
        ? t.columns_profile.map((c) => c.column_name).filter(Boolean).slice(0, 12).join(', ')
        : '';
      return cols ? `${t.table_name}(${cols})` : t.table_name;
    })
    .join('; ');
}

function safeLoadRuleTitlesIndex(workspaceId) {
  return getRuleTitlesIndex(workspaceId).catch(() => []);
}

/**
 * Single deterministic + fast-tier entry gate:
 * 1) 0ms greeting short-circuit
 * 2) NotebookLM-style strict source scoping (selected_sources / customer defaults)
 * 3) Fast-tier READ_ONLY vs ACTION classification + query expansion
 * 4) Two-Mode Workspace Rules injection (ACTION force-injects all; READ injects titles only)
 */
async function runIntentGate({
  businessId,
  prompt,
  entity = 'user',
  selectedSources = undefined,
  workingSet = null,
  memoryTurns = [],
  history = [],
}) {
  const cleanPrompt = String(prompt || '').trim();
  const isCustomer = String(entity || 'user').trim().toLowerCase() === 'customer';

  // 1. 0ms Greeting Check
  if (!isCustomer) {
    const conv = detectConversationalIntent(cleanPrompt);
    if (conv?.isConversational) {
      return {
        shortCircuit: true,
        response: {
          status: 'CONVERSATIONAL',
          conversational: true,
          intent: 'greeting',
          message: conv.reply,
          answer: conv.reply,
          citations: [],
        },
      };
    }
  }

  // 2. Source Scoping
  const [rawTables, rawDocs, ruleTitlesIndex] = await Promise.all([
    listWorkspaceTableMetadataCached(businessId).catch(() => []),
    listDocumentsForBusiness(businessId).catch(() => []),
    safeLoadRuleTitlesIndex(businessId),
  ]);

  const allTables = await enrichTableFlags(businessId, rawTables);
  const allDocs = await enrichDocFlags(businessId, rawDocs);

  let allowedTables = [];
  let allowedDocs = [];
  let unselectedTables = [];
  let unselectedDocs = [];

  if (isCustomer) {
    allowedTables = allTables.filter((t) => t.is_customer_default !== false);
    allowedDocs = allDocs.filter((d) => d.is_customer_default !== false);
  } else if (selectedSources !== undefined && selectedSources !== null) {
    const selTables = new Set(
      (Array.isArray(selectedSources.tables) ? selectedSources.tables : [])
        .map((t) => String(t || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const selDocIds = new Set(
      (Array.isArray(selectedSources.document_ids) ? selectedSources.document_ids : [])
        .map((id) => String(id || '').trim().toLowerCase())
        .filter(Boolean)
    );
    allowedTables = allTables.filter((t) => selTables.has(String(t.table_name).toLowerCase()));
    allowedDocs = allDocs.filter((d) => selDocIds.has(String(d.doc_id || d.id).toLowerCase()));
    unselectedTables = allTables
      .filter((t) => !selTables.has(String(t.table_name).toLowerCase()))
      .map((t) => t.table_name);
    unselectedDocs = allDocs
      .filter((d) => !d.is_rule && !selDocIds.has(String(d.doc_id || d.id).toLowerCase()))
      .map((d) => ({ doc_id: d.doc_id || d.id, filename: d.filename }));
  } else {
    // Backward-compatible default when selected_sources is omitted
    allowedTables = allTables;
    allowedDocs = allDocs.filter((d) => !d.is_rule);
  }

  const unselectedCatalog = buildUnselectedCatalog(unselectedTables, unselectedDocs);
  const wsSummaryText = formatWorkingSetForPrompt(workingSet, 250);
  const recentHistoryText = Array.isArray(memoryTurns) && memoryTurns.length > 0
    ? memoryTurns.slice(-3).map((t) => `[T${t.turn_number}] ${t.action_taken}: ${t.outcome_summary}`).join('\n')
    : Array.isArray(history) && history.length > 0
      ? history.slice(-3).map((h) => `${h.role || 'user'}: ${String(h.content || h.user_prompt || '').slice(0, 120)}`).join('\n')
      : 'None';

  const ruleTitlesLine =
    ruleTitlesIndex.length > 0
      ? ruleTitlesIndex.map((r) => `"${r.title}" (${r.rule_type})`).join(', ')
      : 'None';

  // 3. Fast-Tier Read vs Action Classification + Query Expansion
  const systemPrompt = [
    'You are an intent classifier and query expander for a workspace operations assistant.',
    'Classify the request strictly into the JSON field "mode":',
    '- "READ_ONLY": answering questions, checking/filtering/joining data, cross-checking documents, or inspecting rules WITHOUT modifying table rows, drafting/sending emails, or resolving policy conflicts before action.',
    '- "ACTION": creating, updating, deleting table rows, importing/syncing document rows into a table, drafting/sending emails, OR evaluating policy conflicts/options prior to applying mutations (including requests saying "do not stage changes yet — clarify first").',
    'Set "action_subtype": "none" for READ_ONLY, "email_only" when ONLY drafting/sending emails without table mutations, "mutate_only" when modifying tables without emailing, or "mutate_and_email" when both.',
    'Set "requires_document_intake": true when the user asks to import/add/insert/sync records FROM selected document(s)/manifest(s) into a table.',
    'Set "prefers_clarification": true when the user asks to surface conflicts/options or pause for clarification before staging mutations.',
    'Output 1-3 concise "expanded_queries" translating vague wording into domain/table/policy terms.',
    'Set "explicitly_requests_email": true ONLY when the user explicitly asks to draft, notify, message, or send emails.',
    'List any explicit rule/policy mentions in "explicit_rule_references" (e.g., ["buffer rule"]).',
    'If the user explicitly asks for a table/document listed under UNSELECTED SOURCES, set "mentions_unselected_source" to that exact name.',
    'Return strict JSON only with exact keys: mode, action_subtype, requires_document_intake, prefers_clarification, expanded_queries, explicitly_requests_email, explicit_rule_references, mentions_unselected_source.',
  ].join('\n');

  const userPrompt = [
    `SELECTED TABLES: ${summarizeTablesForGate(allowedTables)}`,
    `SELECTED DOCS: ${allowedDocs.map((d) => d.filename).join(', ') || 'None selected'}`,
    unselectedCatalog ? `UNSELECTED SOURCES: ${unselectedCatalog}` : '',
    `WORKSPACE RULE TITLES: ${ruleTitlesLine}`,
    wsSummaryText ? wsSummaryText : '',
    `RECENT CONTEXT:\n${recentHistoryText}`,
    `REQUEST:\n${cleanPrompt}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  const gateResult = await invokeStructuredLLM({
    systemPrompt,
    userPrompt,
    zodSchema: IntentGateSchema,
    modelTier: 'fast',
    stage: 'intent_gate',
    maxInputTokens: 3500,
    temperature: 0,
  });

  const data = gateResult.data || {};
  const governanceDeferral =
    !isCustomer && GOVERNANCE_ACTION_RE.test(cleanPrompt) && CLARIFY_DEFERRAL_RE.test(cleanPrompt);
  const explicitEmailAction =
    !isCustomer &&
    EMAIL_ACTION_PROMOTE_RE.test(cleanPrompt) &&
    !EMAIL_NEGATION_RE.test(cleanPrompt);
  const prefersClarification =
    !isCustomer && (Boolean(data.prefers_clarification) || governanceDeferral);
  const mode = isCustomer
    ? 'READ_ONLY'
    : data.mode === 'ACTION' || prefersClarification || explicitEmailAction
      ? 'ACTION'
      : 'READ_ONLY';
  const expandedQueries = Array.isArray(data.expanded_queries) && data.expanded_queries.length > 0
    ? data.expanded_queries.slice(0, 3)
    : [cleanPrompt];
  const explicitlyRequestsEmail = isCustomer
    ? false
    : Boolean(data.explicitly_requests_email) ||
      explicitEmailAction ||
      (mode === 'ACTION' && EMAIL_VERB_RE.test(cleanPrompt));
  const explicitRuleReferences = Array.isArray(data.explicit_rule_references)
    ? data.explicit_rule_references.map((s) => String(s || '').trim()).filter(Boolean)
    : [];

  let actionSubtype = 'none';
  if (mode === 'ACTION') {
    const promptHasMutVerb = MUTATION_VERB_RE.test(cleanPrompt);
    const promptHasEmailVerb = EMAIL_VERB_RE.test(cleanPrompt);
    if (explicitlyRequestsEmail && !promptHasMutVerb) {
      actionSubtype = 'email_only';
    } else if (data.action_subtype && data.action_subtype !== 'none') {
      actionSubtype = data.action_subtype;
    } else if (explicitlyRequestsEmail || promptHasEmailVerb) {
      actionSubtype = promptHasMutVerb ? 'mutate_and_email' : 'email_only';
    } else {
      actionSubtype = 'mutate_only';
    }
  }

  const requiresDocumentIntake =
    mode === 'ACTION' &&
    allowedDocs.length > 0 &&
    (Boolean(data.requires_document_intake) || INTAKE_VERB_RE.test(cleanPrompt));

  // 4. Two-Mode Workspace Rules Injection
  let injectedRules = [];
  let rulesMode = 'titles_only';

  if (mode === 'ACTION') {
    injectedRules = await fetchRulesByIdsOrTitles(businessId, {
      includeAllActive: true,
      searchQuery: cleanPrompt,
    }).catch(() => []);
    rulesMode = 'force_injected';
  } else if (explicitRuleReferences.length > 0) {
    injectedRules = await fetchRulesByIdsOrTitles(businessId, {
      titleQueries: explicitRuleReferences,
      searchQuery: cleanPrompt,
    }).catch(() => []);
    rulesMode = injectedRules.length > 0 ? 'on_demand_fetched' : 'titles_only';
  }

  return {
    shortCircuit: false,
    mode,
    actionSubtype,
    requiresDocumentIntake,
    prefersClarification,
    expandedQueries,
    explicitlyRequestsEmail,
    explicitRuleReferences,
    mentionsUnselectedSource: data.mentions_unselected_source || null,
    allowedTables,
    allowedDocs,
    allTables,
    allDocs,
    unselectedTables,
    unselectedDocs,
    unselectedCatalog,
    ruleTitlesIndex,
    injectedRules,
    rulesMode,
  };
}

module.exports = {
  IntentGateSchema,
  runIntentGate,
};
