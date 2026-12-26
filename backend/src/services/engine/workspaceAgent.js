const crypto = require('node:crypto');
const { z } = require('zod');
const AppError = require('../../utils/AppError');
const { buildCacheOrderedPrompt } = require('../llm/promptTemplates');
const { invokeStructuredLLM } = require('../llm/structuredOutputService');
const {
  hybridSearchDocumentChunks,
  fetchAllDocumentChunks,
  verifyCitations,
  resolveRowIdentifier,
} = require('../rag/crossRagService');
const {
  getCompactMemoryWindow,
  recordTurnState,
} = require('../memory/turnMemoryService');
const { fetchRulesByIdsOrTitles } = require('../rules/workspaceRulesService');
const {
  saveWorkflowState,
  loadWorkflowState,
} = require('../operations/socraticWorkflowStore');
const { executeSafeReadSql } = require('./safeReadSqlExecutor');
const {
  loadWorkingSet,
  updateWorkingSet,
  formatWorkingSetForPrompt,
  buildAnchoredWorkingSetDirective,
  buildWorkingSetSummary,
} = require('./workingSetStore');
const { runIntentGate } = require('./intentGate');
const { compileActionPreview, commitActionPreview } = require('./actionCompiler');
const {
  dedupeObservedRows,
  validateStageActionPlanArgs,
} = require('./engineHelpers');
const { query: pgQuery } = require('../../../db');
const { quoteIdentifier } = require('../sheets/sheetSchemaService');

const JOIN_HINTS_CACHE = new Map();

function compactRuleText(rawText, maxLen = 2000) {
  const cleaned = String(rawText || '')
    .replace(/\r/g, '')
    // Drop markdown doc header boilerplate so real policy clauses stay within budget
    .replace(/^\*\*?(?:Document ID|Effective Date|Owner|Version|Applies to|Status)\b[^\n]*\n?/gim, '')
    .replace(/^#+\s+[^\n]*\n?/gm, (hdr) => (hdr.length > 60 ? `${hdr.slice(0, 57)}...\n` : hdr))
    .replace(/\n{2,}/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

/**
 * Dynamically discovers cross-table join keys via PostgreSQL value overlap across
 * candidate text/identifier columns when metadata sample_rows alone miss overlaps.
 * Cached in-memory per (workspaceId, tablesKey). Zero hardcoding.
 */
async function discoverLiveJoinHints(businessId, tables = []) {
  if (!businessId || !Array.isArray(tables) || tables.length < 2) return '';
  const names = tables.map((t) => t?.table_name).filter(Boolean).sort();
  const cacheKey = `${businessId}::${names.join(',')}`;
  if (JOIN_HINTS_CACHE.has(cacheKey)) return JOIN_HINTS_CACHE.get(cacheKey);

  const staticHints = buildCandidateJoinHints(tables);
  const hintSet = new Set(
    staticHints
      ? staticHints.replace(/^CANDIDATE_JOIN_HINTS:\s*/i, '').split(/;\s*/).filter(Boolean)
      : []
  );

  // Sample up to 30 distinct non-empty text values per candidate key/name column
  const candColsByTable = new Map();
  const valMapByTable = new Map();
  const SKIP_JOIN_CHECK = new Set([
    'id', 'business_id', 'workspace_id', 'created_at', 'updated_at',
    'description', 'notes', 'images', 'product_url', 'image_url',
    'status', 'email', 'category', 'color', 'region', 'currency',
  ]);

  try {
    for (const t of tables) {
      const tbl = t?.table_name;
      if (!tbl) continue;
      const cols = (Array.isArray(t.columns_profile) ? t.columns_profile : [])
        .filter((c) => {
          const n = String(c?.column_name || '').toLowerCase();
          if (!n || SKIP_JOIN_CHECK.has(n)) return false;
          const dt = String(c?.data_type || '').toLowerCase();
          if (/(?:int|num|dec|float|double|bool|date|time|json)/.test(dt)) return false;
          return (
            c.semantic_role === 'identifier' ||
            /(?:^name$|^title$|_name$|_id$|_code$|sku)/i.test(n)
          );
        })
        .map((c) => c.column_name)
        .slice(0, 6);
      if (cols.length === 0) continue;
      candColsByTable.set(tbl, cols);
      const colExprs = cols.map((c) => quoteIdentifier(c)).join(', ');
      const res = await pgQuery(
        `SELECT ${colExprs} FROM ${quoteIdentifier(tbl)} WHERE (business_id = $1 OR workspace_id = $1) LIMIT 40;`,
        [businessId]
      ).catch(() => null);
      if (!res || !Array.isArray(res.rows) || res.rows.length === 0) continue;
      const map = new Map();
      for (const c of cols) {
        const s = new Set();
        for (const r of res.rows) {
          const v = r?.[c];
          if (v === null || v === undefined || typeof v === 'object') continue;
          const norm = String(v).trim().toLowerCase();
          if (norm.length >= 3 && norm.length <= 80 && !/^\d{1,4}$/.test(norm)) {
            s.add(norm);
          }
        }
        if (s.size > 0) map.set(c, s);
      }
      valMapByTable.set(tbl, map);
    }

    const tList = Array.from(valMapByTable.keys());
    for (let i = 0; i < tList.length; i += 1) {
      for (let j = i + 1; j < tList.length; j += 1) {
        const tA = tList[i];
        const tB = tList[j];
        const mA = valMapByTable.get(tA);
        const mB = valMapByTable.get(tB);
        for (const [cA, sA] of mA.entries()) {
          for (const [cB, sB] of mB.entries()) {
            let overlap = 0;
            for (const v of sA) {
              if (sB.has(v)) {
                overlap += 1;
                if (overlap >= 2) break;
              }
            }
            if (overlap >= 1 && hintSet.size < 8) {
              const pair = `${tA}.${cA} = ${tB}.${cB}`;
              const reversePair = `${tB}.${cB} = ${tA}.${cA}`;
              if (![...hintSet].some((h) => h.startsWith(pair) || h.startsWith(reversePair))) {
                hintSet.add(`${pair} (verified live value overlap)`);
              }
            }
          }
        }
      }
    }
  } catch {
    // Graceful fallback to static sample-row hints on mock pools
  }

  const out = hintSet.size > 0 ? `CANDIDATE_JOIN_HINTS: ${Array.from(hintSet).join('; ')}` : '';
  if (out) JOIN_HINTS_CACHE.set(cacheKey, out);
  return out;
}

const MAX_STEPS = 5;

const VALID_TOOL_NAMES = new Set([
  'run_sql_query',
  'fetch_doc_context',
  'fetch_workspace_rules',
  'stage_action_plan',
  'request_clarification',
]);

function normalizeAgentStepPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const out = { ...raw };
  const rawAction = typeof out.action === 'string' ? out.action.trim() : '';

  if (Array.isArray(out.tool_calls)) {
    out.tool_calls = out.tool_calls.map((tc) => {
      if (!tc || typeof tc !== 'object') return tc;
      return {
        ...tc,
        tool_name: tc.tool_name || tc.name || tc.tool,
        args: tc.args && typeof tc.args === 'object' ? tc.args : {},
      };
    });
  }

  if (VALID_TOOL_NAMES.has(rawAction)) {
    if (!Array.isArray(out.tool_calls) || out.tool_calls.length === 0) {
      let inferredArgs = out.args && typeof out.args === 'object' ? out.args : null;
      if (!inferredArgs) {
        const rest = {};
        for (const [k, v] of Object.entries(out)) {
          if (k === 'thought' || k === 'action' || k === 'tool_calls' || k === 'final_answer' || k === 'args') continue;
          rest[k] = v;
        }
        inferredArgs = rest;
      }
      out.tool_calls = [{ tool_name: rawAction, args: inferredArgs }];
    }
    out.action = 'call_tools';
  } else if (rawAction !== 'call_tools' && rawAction !== 'final_answer') {
    if (Array.isArray(out.tool_calls) && out.tool_calls.length > 0) {
      out.action = 'call_tools';
    } else if (out.final_answer && typeof out.final_answer === 'object') {
      out.action = 'final_answer';
    } else if (Array.isArray(out.mutations) || Array.isArray(out.emails)) {
      out.action = 'call_tools';
      out.tool_calls = [{
        tool_name: 'stage_action_plan',
        args: {
          mutations: Array.isArray(out.mutations) ? out.mutations : [],
          emails: Array.isArray(out.emails) ? out.emails : [],
          ...(out.workflow_type ? { workflow_type: out.workflow_type } : {}),
          ...(Array.isArray(out.citations) ? { citations: out.citations } : {}),
        },
      }];
    } else if (typeof out.answer === 'string' && out.answer.trim()) {
      out.action = 'final_answer';
      out.final_answer = {
        answer: out.answer,
        citations: Array.isArray(out.citations) ? out.citations : [],
      };
    }
  }
  return out;
}

const ToolCallSchema = z.object({
  tool_name: z.enum([
    'run_sql_query',
    'fetch_doc_context',
    'fetch_workspace_rules',
    'stage_action_plan',
    'request_clarification',
  ]),
  args: z.record(z.string(), z.any()).default({}),
});

const AgentStepSchema = z.preprocess(
  normalizeAgentStepPayload,
  z.object({
    thought: z.string().optional(),
    action: z.enum(['call_tools', 'final_answer']),
    tool_calls: z.array(ToolCallSchema).optional(),
    final_answer: z
      .object({
        answer: z.string(),
        category: z.string().optional(),
        missing_information: z.array(z.string()).optional(),
        citations: z.array(z.any()).optional(),
        unselected_sources_hint: z
          .object({
            tables: z.array(z.string()).optional(),
            documents: z
              .array(z.object({ doc_id: z.string(), filename: z.string() }))
              .optional(),
          })
          .optional(),
      })
      .optional(),
  })
);

const READ_TOOLS = [
  {
    name: 'run_sql_query',
    description:
      'Execute a single read-only PostgreSQL SELECT query against selected workspace tables. When joining >=2 tables, ALWAYS include each joined table PK in SELECT (alias colliding PKs as <table_name>_<pk_col>). When narrowing an existing working set against a doc/rule, pass update_working_set: { mode: "narrow", table_name, active_ids, excluded_rows }.',
    args_schema: {
      sql: 'string (PostgreSQL SELECT only)',
      update_working_set:
        'optional { mode: "replace"|"narrow"|"merge", table_name: string, active_ids?: string[], excluded_rows?: [{ id, reason, citation? }], links?: [{ from_table, from_id, to_table, to_id, via_column }] }',
    },
  },
  {
    name: 'fetch_doc_context',
    description:
      'Search selected workspace documents via hybrid semantic + lexical RRF search. Set fetch_all_chunks=true when importing/extracting all rows from a selected manifest document.',
    args_schema: {
      query: 'string',
      doc_ids: 'optional string[] (must be subset of selected docs)',
      top_k: 'optional number (default 6, max 10)',
      fetch_all_chunks: 'optional boolean (load full ordered manifest up to token cap)',
    },
  },
  {
    name: 'fetch_workspace_rules',
    description:
      'Fetch full content of active Workspace Rules by rule_ids or fuzzy title_queries when a read question references a policy/rule.',
    args_schema: {
      rule_ids: 'optional string[]',
      title_queries: 'optional string[]',
    },
  },
];

const ACTION_TOOLS = [
  {
    name: 'stage_action_plan',
    description:
      'Stage a Stage 1 PREVIEW_READY action plan for table CRUD (create/update/delete) and optional email drafts. Never executes SQL writes or sends emails directly.',
    args_schema: {
      mutations:
        'Array<{ table_name, operation: "create"|"update"|"delete", row_identifier?, updates?: Record<string, scalar | { op: "multiply", factor, round? } | { op: "add"|"subtract", delta, round? } | "+10"|"-10"|"*1.25">, row_data?, reason?, source_locator? }>',
      emails:
        'optional Array<{ recipient_email, customer_identifier?, subject, body, applied_rule?, row_identifier?, outcome_type? }>',
      workflow_type: 'optional "socratic_b2b" | "document_table_sync"',
      citations: 'optional Array<{ source_type, source_name, locator, excerpt }>',
    },
  },
  {
    name: 'request_clarification',
    description:
      'Pause with CLARIFICATION_REQUIRED when policy ambiguity or conflicts exist and user decision is required before staging mutations.',
    args_schema: {
      conflict_summary: 'string',
      affected_rows_count: 'number',
      conflicting_rows_count: 'number',
      socratic_questions:
        'Array<{ question_id, question_text, options: Array<{ option_id, label, rule_interpretation, allow_excluded_override?: boolean }> }>',
      citations: 'optional Array<{ source_type, source_name, locator, excerpt }>',
    },
  },
];

function sanitizeCustomerReply(rawText, allTables = [], customerContext = {}) {
  let text = String(rawText || '').trim();
  const allowedEmail = String(customerContext?.customer_email || '').trim().toLowerCase();

  // Strip leaked internal email addresses not matching the requesting customer
  text = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (found) => {
    if (allowedEmail && found.toLowerCase() === allowedEmail) return found;
    return '[redacted contact]';
  });

  // Strip internal table names & system metadata names
  const internalNames = new Set([
    'workspace_table_metadata',
    'workspace_documents',
    'workspace_document_chunks',
    'workspace_rules',
    'workspace_working_sets',
    'socratic_workflows',
    'workspace_turn_memory',
    ...allTables.map((t) => String(t.table_name || '').toLowerCase()).filter(Boolean),
  ]);

  for (const tbl of internalNames) {
    if (!tbl || tbl.length < 4) continue;
    // Only mask identifiers containing underscores (real internal table names like backorders_dataset)
    // so ordinary English words like "products" or "orders" stay readable.
    if (!tbl.includes('_')) continue;
    const escaped = tbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), 'our records');
  }

  return text;
}

function buildWorkspaceRulesPayload(gate) {
  if (gate.rulesMode === 'force_injected') {
    if (!Array.isArray(gate.injectedRules) || gate.injectedRules.length === 0) {
      return 'ACTIVE WORKSPACE RULES: None configured.';
    }
    return [...gate.injectedRules]
      .sort((a, b) => (Number(a.priority) || 100) - (Number(b.priority) || 100))
      .map((r) => ({
        title: r.title,
        rule_type: r.rule_type,
        filename: r.filename || null,
        priority: Number(r.priority) || 100,
        resolved_content: compactRuleText(r.resolved_content, r.rule_type === 'text' ? 450 : 2000),
      }));
  }

  const lines = [];
  if (Array.isArray(gate.ruleTitlesIndex) && gate.ruleTitlesIndex.length > 0) {
    lines.push(
      `WORKSPACE RULE TITLES INDEX (call fetch_workspace_rules if needed): ${gate.ruleTitlesIndex
        .map((r) => `"${r.title}" [id=${r.id}]`)
        .join(', ')}`
    );
  } else {
    lines.push('WORKSPACE RULE TITLES INDEX: None configured.');
  }

  if (Array.isArray(gate.injectedRules) && gate.injectedRules.length > 0) {
    lines.push('MATCHED WORKSPACE RULES:');
    for (const r of gate.injectedRules) {
      lines.push(
        `- [${r.title}]: ${String(r.resolved_content || '').slice(0, 1000)}`
      );
    }
  }
  return lines.join('\n');
}

function normalizeSelectedOptionEntries(selectedOptions, questions = []) {
  const chosen = [];
  const rawList = Array.isArray(questions) ? questions : [];

  if (typeof selectedOptions === 'string' && selectedOptions.trim()) {
    const targetId = selectedOptions.trim();
    for (const q of rawList) {
      const opt = (q.options || []).find((o) => String(o.option_id) === targetId);
      if (opt) chosen.push({ question_id: q.question_id, ...opt });
    }
    if (chosen.length === 0) {
      chosen.push({
        question_id: 'default',
        option_id: targetId,
        label: targetId,
        rule_interpretation: targetId,
      });
    }
    return chosen;
  }

  if (Array.isArray(selectedOptions)) {
    for (const entry of selectedOptions) {
      if (typeof entry === 'string') {
        chosen.push(...normalizeSelectedOptionEntries(entry, rawList));
      } else if (entry && typeof entry === 'object') {
        const optId = String(entry.option_id || entry.id || '');
        const qId = String(entry.question_id || '');
        const q = rawList.find((item) => String(item.question_id) === qId) || rawList[0];
        const opt = q?.options?.find((o) => String(o.option_id) === optId);
        if (opt) {
          chosen.push({ question_id: q.question_id, ...opt });
        } else {
          chosen.push({
            question_id: qId || 'default',
            option_id: optId || 'custom',
            label: entry.label || optId || 'Selected option',
            rule_interpretation: entry.rule_interpretation || entry.label || optId,
            allow_excluded_override: Boolean(entry.allow_excluded_override),
          });
        }
      }
    }
    return chosen;
  }

  if (selectedOptions && typeof selectedOptions === 'object') {
    for (const [qId, optVal] of Object.entries(selectedOptions)) {
      const q = rawList.find((item) => String(item.question_id) === String(qId));
      const optId = typeof optVal === 'object' ? String(optVal?.option_id || '') : String(optVal || '');
      const opt = q?.options?.find((o) => String(o.option_id) === optId);
      if (opt) {
        chosen.push({ question_id: q.question_id, ...opt });
      } else {
        chosen.push({
          question_id: qId,
          option_id: optId,
          label: optId,
          rule_interpretation: optId,
        });
      }
    }
  }

  return chosen;
}

const SKIP_SAMPLE_COLS = new Set(['business_id', 'workspace_id', 'created_at', 'updated_at', 'images', 'description', 'notes', 'product_url', 'image_url']);
const GENERIC_JOIN_COLS = new Set(['id', 'business_id', 'workspace_id', 'created_at', 'updated_at', 'status', 'name', 'type', 'category', 'description', 'notes', 'price', 'amount', 'total', 'quantity', 'stock', 'email']);

function compactSampleRow(row = {}) {
  const out = {};
  for (const [k, v] of Object.entries(row || {})) {
    if (v === null || v === undefined || SKIP_SAMPLE_COLS.has(k.toLowerCase())) continue;
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    out[k] = s.length > 40 ? `${s.slice(0, 37)}...` : s;
  }
  return out;
}

function buildCandidateJoinHints(tables = []) {
  if (!Array.isArray(tables) || tables.length < 2) return '';
  const hints = [];
  const seen = new Set();
  const pushHint = (h) => { if (!seen.has(h) && hints.length < 6) { seen.add(h); hints.push(h); } };

  for (let i = 0; i < tables.length; i += 1) {
    for (let j = i + 1; j < tables.length; j += 1) {
      const tA = tables[i], tB = tables[j];
      const nameA = tA.table_name || tA.table, nameB = tB.table_name || tB.table;
      if (!nameA || !nameB) continue;
      const colsA = (tA.columns_profile || []).map((c) => c.column_name).filter((c) => c && !SKIP_SAMPLE_COLS.has(c.toLowerCase()));
      const colsB = (tB.columns_profile || []).map((c) => c.column_name).filter((c) => c && !SKIP_SAMPLE_COLS.has(c.toLowerCase()));
      const lowerB = new Map(colsB.map((c) => [c.toLowerCase(), c]));
      for (const cA of colsA) {
        const lc = cA.toLowerCase();
        if (lowerB.has(lc) && !GENERIC_JOIN_COLS.has(lc)) pushHint(`${nameA}.${cA} = ${nameB}.${lowerB.get(lc)}`);
      }
      const sRowsA = Array.isArray(tA.sample_rows) ? tA.sample_rows : [];
      const sRowsB = Array.isArray(tB.sample_rows) ? tB.sample_rows : [];
      if (sRowsA.length > 0 && sRowsB.length > 0) {
        const valSets = (rows, cols) => cols.map((col) => {
          const vals = new Set();
          for (const r of rows) {
            const v = r?.[col];
            if (v === null || v === undefined || typeof v === 'object' || typeof v === 'boolean') continue;
            const norm = String(v).trim().toLowerCase();
            if (norm.length >= 3 && norm.length <= 80 && !/^\d{1,3}$/.test(norm)) vals.add(norm);
          }
          return { col, vals };
        }).filter((e) => e.vals.size > 0);
        const setsA = valSets(sRowsA, colsA), setsB = valSets(sRowsB, colsB);
        for (const a of setsA) {
          for (const b of setsB) {
            if (a.col.toLowerCase() === b.col.toLowerCase()) continue;
            for (const v of a.vals) {
              if (b.vals.has(v)) { pushHint(`${nameA}.${a.col} = ${nameB}.${b.col} (value overlap)`); break; }
            }
          }
        }
      }
    }
  }
  return hints.length > 0 ? `CANDIDATE_JOIN_HINTS: ${hints.join('; ')}` : '';
}

function buildTableSamplesBlock(tables = []) {
  if (!Array.isArray(tables) || tables.length === 0 || tables.length > 6) return '';
  const sampleLimit = tables.length >= 4 ? 1 : 2;
  const lines = [];
  for (const t of tables) {
    if (!t?.table_name || !Array.isArray(t.sample_rows) || t.sample_rows.length === 0) continue;
    const samples = t.sample_rows.slice(0, sampleLimit).map(compactSampleRow);
    lines.push(`${t.table_name}: ${JSON.stringify(samples)}`);
  }
  return lines.length > 0 ? `TABLE SAMPLE ROWS:\n${lines.join('\n')}` : '';
}

function formatTablesForCachePrompt(tables = []) {
  return (Array.isArray(tables) ? tables : []).map((t) => {
    if (!t || typeof t !== 'object') return t;
    if (t.columns && !t.columns_profile) return t;
    const colsProfile = Array.isArray(t.columns_profile) ? t.columns_profile : [];
    const filteredCols = colsProfile
      .filter((c) => {
        const n = String(c?.column_name || '').toLowerCase();
        return n && n !== 'business_id' && n !== 'workspace_id' && n !== 'created_at' && n !== 'updated_at';
      })
      .map((c) => {
        const entry = { name: c.column_name, type: c.data_type || 'string' };
        if (c.semantic_role && c.semantic_role !== 'general') entry.role = c.semantic_role;
        if (Array.isArray(c.categorical_values) && c.categorical_values.length > 0) entry.ex = c.categorical_values.slice(0, 6);
        if (c.numeric_stats && (c.numeric_stats.min !== null || c.numeric_stats.max !== null)) entry.range = [c.numeric_stats.min, c.numeric_stats.max];
        return entry;
      });
    return {
      table: t.table_name,
      pk: t.primary_key_column || 'id',
      row_count: Number(t.row_count || 0),
      ...(t.email_column ? { email_column: t.email_column } : {}),
      columns: filteredCols,
    };
  });
}

function pickTableRowId(row, tbl, pkCol, fallbackIdx, isPrimary, highlightedRows, tableMeta = null) {
  const singular = tbl.endsWith('s') && tbl.length > 2 ? tbl.slice(0, -1) : tbl;
  const aliased = row?.[`${tbl}_${pkCol}`] ?? row?.[`${tbl}.${pkCol}`] ?? row?.[`${singular}_${pkCol}`];
  if (aliased !== undefined && aliased !== null && String(aliased).trim() !== '') return String(aliased).trim();
  const direct = row?.[pkCol];
  if (direct !== undefined && direct !== null && String(direct).trim() !== '' && (isPrimary || pkCol !== 'id')) {
    return String(direct).trim();
  }
  const cols = Array.isArray(tableMeta?.columns_profile) ? tableMeta.columns_profile : [];
  for (const c of cols) {
    const col = c?.column_name;
    if (!col || col === pkCol || SKIP_SAMPLE_COLS.has(col.toLowerCase())) continue;
    if (c.semantic_role === 'identifier' || /^(?:name|title|sku|sku_code|code)$/i.test(col)) {
      const v = row?.[col];
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
  }
  // Dynamic foreign-key column fallback for joined rows (e.g., target_unit_id -> hospital_units.unit_id)
  if (!isPrimary && row && typeof row === 'object') {
    const lowerPk = String(pkCol || '').toLowerCase();
    const fkSuffixes = [
      ...(lowerPk && lowerPk !== 'id' ? [`_${lowerPk}`] : []),
      `_${singular.toLowerCase()}_id`,
      `_${tbl.toLowerCase()}_id`,
    ];
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined || v === null || String(v).trim() === '') continue;
      const lk = k.toLowerCase();
      if (fkSuffixes.some((sfx) => lk === sfx.slice(1) || lk.endsWith(sfx))) {
        return String(v).trim();
      }
    }
    // Also match any secondary table identifier column present in the joined row
    const secIdCols = cols
      .filter((c) => c?.semantic_role === 'identifier' && c?.column_name)
      .map((c) => String(c.column_name).toLowerCase());
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined || v === null || String(v).trim() === '') continue;
      const lk = k.toLowerCase();
      if (secIdCols.some((idCol) => idCol !== 'id' && (lk === idCol || lk.endsWith(`_${idCol}`)))) {
        return String(v).trim();
      }
    }
  }
  if (isPrimary) {
    const hId = highlightedRows?.[fallbackIdx]?.row_identifier;
    if (hId !== undefined && hId !== null && String(hId).trim() !== '') return String(hId).trim();
    return String(resolveRowIdentifier(row, fallbackIdx + 1));
  }
  return '';
}

function buildAutoHydratedWorkingSetPatch(tablesUsed = [], rows = [], highlightedRows = [], allowedTables = []) {
  const tables = {};
  const links = [];
  if (tablesUsed.length === 0 || rows.length === 0) return { tables, links };

  const metaByTable = new Map(tablesUsed.map((tbl) => [tbl, allowedTables.find((t) => t.table_name === tbl) || null]));
  const pkByTable = new Map(tablesUsed.map((tbl) => [tbl, metaByTable.get(tbl)?.primary_key_column || 'id']));
  const activeByTable = new Map(tablesUsed.map((tbl) => [tbl, new Map()]));
  const primaryTbl = tablesUsed[0];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const primaryId = pickTableRowId(row, primaryTbl, pkByTable.get(primaryTbl), i, true, highlightedRows, metaByTable.get(primaryTbl));
    if (primaryId) activeByTable.get(primaryTbl).set(primaryId, { id: primaryId, summary: row });

    for (let k = 1; k < tablesUsed.length; k += 1) {
      const tbl = tablesUsed[k];
      const secId = pickTableRowId(row, tbl, pkByTable.get(tbl), i, false, highlightedRows, metaByTable.get(tbl));
      if (!secId) continue;
      activeByTable.get(tbl).set(secId, { id: secId, summary: row });
      if (primaryId && links.length < 100) {
        links.push({ from_table: primaryTbl, from_id: primaryId, to_table: tbl, to_id: secId, via_column: 'join' });
      }
    }
  }

  for (const tbl of tablesUsed) {
    const entries = Array.from(activeByTable.get(tbl).values());
    if (entries.length > 0) tables[tbl] = { primary_key_column: pkByTable.get(tbl), active_rows: entries, excluded_rows: [] };
  }
  return { tables, links };
}

async function runWorkspaceAgent({
  businessId,
  prompt,
  entity = 'user',
  sessionId = null,
  selectedSources = undefined,
  history = [],
  customerContext = {},
  // Turn 2 resolution overrides
  forcedGate = null,
  initialWorkingSet = null,
  initialObservedRowsByTable = null,
  initialObservedChunks = null,
  allowExcludedOverride = false,
  resolutionWorkflowId = null,
  resolutionContextNote = '',
}) {
  const startMs = Date.now();
  const isCustomer = String(entity || 'user').trim().toLowerCase() === 'customer';
  const effectiveSessionId =
    sessionId || `ws:${businessId}:${isCustomer ? 'customer' : 'user'}`;

  let workingSet =
    initialWorkingSet || (await loadWorkingSet(businessId, effectiveSessionId));
  const memoryTurns = await getCompactMemoryWindow(
    businessId,
    effectiveSessionId,
    5,
    600
  ).catch(() => []);

  const gate =
    forcedGate ||
    (await runIntentGate({
      businessId,
      prompt,
      entity,
      selectedSources,
      workingSet,
      memoryTurns,
      history,
    }));

  if (gate.shortCircuit) {
    return gate.response;
  }

  if (selectedSources && typeof selectedSources === 'object') {
    workingSet = await updateWorkingSet(businessId, effectiveSessionId, {
      mode: 'merge',
      selectedSources,
    }).catch(() => workingSet);
  }

  const allowActionTools = !isCustomer && gate.mode === 'ACTION';
  const isTurn2Resolution = Boolean(resolutionWorkflowId);
  const effectiveMaxSteps =
    allowActionTools && (gate.allowedTables.length >= 2 || gate.allowedDocs.length > 0)
      ? 6
      : MAX_STEPS;
  const activeTools = allowActionTools
    ? [
        ...READ_TOOLS,
        ...ACTION_TOOLS.filter(
          (t) =>
            (!isTurn2Resolution && gate.actionSubtype !== 'email_only') ||
            t.name !== 'request_clarification'
        ),
      ]
    : [...READ_TOOLS];

  const observedChunks = Array.isArray(initialObservedChunks)
    ? [...initialObservedChunks]
    : [];
  const observedRowsByTable = initialObservedRowsByTable
    ? { ...initialObservedRowsByTable }
    : {};
  const observedRowsFlat = [];
  const observedHighlightedRows = [];
  // Seed Turn 2 resolution with Turn 1 observed rows (deduplicated) so it compiles immediately
  if (isTurn2Resolution && initialObservedRowsByTable) {
    const seededMetaMap = new Map(
      (gate.allowedTables || []).map((t) => [String(t.table_name).toLowerCase(), t])
    );
    for (const [tbl, rows] of Object.entries(initialObservedRowsByTable)) {
      if (!Array.isArray(rows) || rows.length === 0) continue;
      const pkCol = seededMetaMap.get(String(tbl).toLowerCase())?.primary_key_column || 'id';
      const incoming = rows.slice(0, 60).map((r, idx) => ({
        table_name: tbl,
        row_identifier: String(r?.[pkCol] ?? resolveRowIdentifier(r, idx + 1)),
        row_data: r,
      }));
      dedupeObservedRows(observedHighlightedRows, observedRowsFlat, incoming);
    }
  }
  const observedCitations = [];
  const stepObservations = [];
  const executedSqlCache = new Map();
  const fetchedDocKeys = new Set();
  let unselectedHint = null;
  let stepsExecuted = 0;
  let dynamicRulesMode = gate.rulesMode;
  const tableSamplesText = buildTableSamplesBlock(gate.allowedTables);
  const joinHintsLine =
    (await discoverLiveJoinHints(businessId, gate.allowedTables)) ||
    buildCandidateJoinHints(gate.allowedTables);

  const allowedTableNames = gate.allowedTables.map((t) => t.table_name);
  const workspaceTableNames = gate.allTables.map((t) => t.table_name);
  const allowedDocIdSet = new Set(
    gate.allowedDocs.map((d) => String(d.doc_id || d.id || '').trim()).filter(Boolean)
  );

  let maxLoopSteps = effectiveMaxSteps;
  let noopRecoveryUsed = false;
  let multiTableReminderUsed = false;

  for (let step = 1; step <= maxLoopSteps; step += 1) {
    stepsExecuted = step;

    const selectedDocsLine =
      gate.allowedDocs.length > 0
        ? `SELECTED DOCS (call fetch_doc_context to read): ${gate.allowedDocs
            .map((d) => `"${d.filename}" [doc_id=${d.doc_id || d.id}]`)
            .join(', ')}`
        : 'SELECTED DOCS: None selected.';

    const extraParts = [
      `RESPONSE CONTRACT: Strict JSON { "thought"?: string, "action": "call_tools"|"final_answer", "tool_calls"?: [{ "tool_name", "args" }], "final_answer"?: { "answer", "category"?, "missing_information"?, "citations"?, "unselected_sources_hint"? } }.`,
      `EXECUTION MODE: ${gate.mode}${gate.actionSubtype && gate.actionSubtype !== 'none' ? ` (${gate.actionSubtype})` : ''}${isCustomer ? ' (CUSTOMER READ-ONLY — NEVER reveal internal table names, raw SQL column names, internal emails, or other customers PII)' : ''}.`,
      selectedDocsLine,
      step === 1
        ? 'STEP 1 EFFICIENCY: Batch independent read calls (run_sql_query, fetch_doc_context) in parallel inside a single step whenever possible.'
        : '',
      gate.unselectedCatalog
        ? `UNSELECTED SOURCES (DO NOT query directly; inform user if requested): ${gate.unselectedCatalog}`
        : '',
      gate.expandedQueries?.length > 0
        ? `EXPANDED QUERIES: ${gate.expandedQueries.join(' | ')}`
        : '',
      isCustomer && customerContext && Object.keys(customerContext).length > 0
        ? `CUSTOMER CONTEXT: ${JSON.stringify(customerContext)}`
        : '',
      gate.requiresDocumentIntake
        ? 'DOCUMENT INTAKE PRIORITY: Call fetch_doc_context with fetch_all_chunks=true on the selected manifest document(s) in Step 1, extract every requested record, and stage operation="create" rows via stage_action_plan.'
        : '',
      gate.actionSubtype === 'email_only'
        ? 'EMAIL-ONLY REQUEST: Draft emails ONLY (mutations MUST be []). NEVER call request_clarification or re-open prior table-mutation policy conflicts on an email-only turn. If RECENT COMMITTED MUTATIONS is listed in the working set, query PostgreSQL strictly for those exact row_ids and read their real email column — NEVER invent email addresses or include unrelated rows. If 0 rows were mutated/eligible, reply honestly via final_answer.'
        : '',
      gate.actionSubtype === 'mutate_only'
        ? 'MUTATION-ONLY REQUEST: Stage table mutations ONLY (emails MUST be [] unless an active workspace rule mandates email notifications). Verify ALL math with SQL. MULTI-TABLE COMPLETENESS: When the request requires updating records across >=2 tables (e.g., both request/order/work-order status AND capacity/inventory/resource counters), include mutations for EVERY affected table in one stage_action_plan call.'
        : '',
      gate.prefersClarification
        ? 'CLARIFICATION DIRECTIVE: Surface policy conflicts/options BEFORE staging writes. Call request_clarification (never reply in plain prose or stage writes prematurely).'
        : '',
      allowActionTools
        ? 'ACTION MODE RULE: Never summarize mutations, emails, or policy conflicts in plain prose final_answer. Finish via stage_action_plan (bare scalar row_identifier) or request_clarification. POLICY-MANDATED PAUSE: If any active Workspace Rule mandates pausing for manager/user approval, decision options (e.g., Option A/B), or clarification before closing/billing/applying conflicting records, you MUST invoke request_clarification (NOT stage_action_plan) presenting those exact options. RELATIVE MATH (ZERO MENTAL ARITHMETIC): For relative numeric updates, ALWAYS pass structured ops ({ "op": "multiply", "factor": 1.25 } or { "op": "add"|"subtract", "delta": 10 }) or safe strings ("*1.25", "+10", "-10") — the server evaluates them deterministically against live PostgreSQL values with zero row-shift errors. Verify EVERY qualifying row in SQL and include ALL of them.'
        : !isCustomer
          ? 'ID CITATION RULE: In final_answer, ALWAYS include the exact primary-key identifier(s) (e.g., order ID, account ID, batch code, SKU) for every matched record you summarize, and quote ALL named policy options verbatim (e.g., Option A and Option B).'
          : '',
      !isCustomer ? buildAnchoredWorkingSetDirective(workingSet) : '',
      resolutionContextNote ? `SOCRATIC TURN 2 RESOLUTION:\n${resolutionContextNote}` : '',
    ].filter(Boolean);

    const built = buildCacheOrderedPrompt({
      entity: isCustomer ? 'customer' : 'user',
      toolDefinitions: activeTools,
      tables: formatTablesForCachePrompt(gate.allowedTables),
      joinHints: joinHintsLine,
      workingSetText: formatWorkingSetForPrompt(workingSet, 400),
      workspaceRules: buildWorkspaceRulesPayload(gate),
      memoryTurns,
      rrfChunks: observedChunks,
      sqlObservations: stepObservations,
      userPrompt: prompt,
      extraInstruction: extraParts.join('\n\n'),
    });

    if (tableSamplesText) {
      const insertAt = built.blocks.findIndex((b) => b.role === 'dynamic');
      const sampleBlock = { id: 'table_samples', role: 'dynamic', kind: 'table_samples', protected: false, content: tableSamplesText };
      if (insertAt >= 0) built.blocks.splice(insertAt, 0, sampleBlock);
      else built.blocks.push(sampleBlock);
    }

    const stepRes = await invokeStructuredLLM({
      promptBlocks: built.blocks,
      zodSchema: AgentStepSchema,
      modelTier: 'reasoning',
      stage: `engine_step_${step}`,
      maxInputTokens: gate.requiresDocumentIntake ? 4200 : 3650,
      temperature: 0,
    });

    const parsed = stepRes.data;

    if (parsed.action === 'final_answer' && parsed.final_answer) {
      const allowTruthfulEmptyEmailExit =
        gate.actionSubtype === 'email_only' &&
        (!Array.isArray(workingSet?.recent_committed_mutations) ||
          workingSet.recent_committed_mutations.length === 0) &&
        /\b(?:no|none|zero|0)\b/i.test(String(parsed.final_answer.answer || ''));

      // Blocker 1: Reject premature prose exit in ACTION mode (unless unselected hint or truthful 0-eligible email exit)
      if (allowActionTools && !unselectedHint && !allowTruthfulEmptyEmailExit) {
        if (step < effectiveMaxSteps) {
          stepObservations.push({
            step,
            results: [{
              guard: 'ACTION_MODE_REQUIRED_TOOL',
              message: gate.prefersClarification
                ? 'You are in ACTION mode with clarification requested. Do NOT reply in prose. Invoke request_clarification with structured options.'
                : 'You are in ACTION mode. Do NOT summarize mutations, emails, or policy conflicts in prose. Invoke stage_action_plan with exact validated mutations/emails, or invoke request_clarification if user resolution is needed.',
            }],
          });
          continue;
        }
        break;
      }
      const rawAnswer = String(parsed.final_answer.answer || '').trim();
      const verifiedCitations = verifyCitations(
        Array.isArray(parsed.final_answer.citations) && parsed.final_answer.citations.length > 0
          ? parsed.final_answer.citations
          : observedCitations,
        observedChunks,
        observedRowsFlat
      );
      const finalCitations =
        verifiedCitations.length > 0 ? verifiedCitations : observedCitations.slice(0, 6);
      const finalAnswer = isCustomer
        ? sanitizeCustomerReply(rawAnswer, gate.allTables, customerContext)
        : rawAnswer;

      const combinedHint = parsed.final_answer.unselected_sources_hint || unselectedHint;

      await recordTurnState({
        workspaceId: businessId,
        sessionId: effectiveSessionId,
        entity: isCustomer ? 'customer' : 'user',
        userIntentSummary: prompt,
        actionTaken: isCustomer ? 'CUSTOMER_REPLY' : `READ_ANSWER (${stepsExecuted} step(s))`,
        touchedTables: Object.keys(observedRowsByTable),
        touchedRowKeys: observedHighlightedRows.map((h) => h.row_identifier).slice(0, 25),
        touchedDocCitations: observedChunks
          .map((c) => `${c.filename || ''}#${c.locator || ''}`)
          .slice(0, 10),
        outcomeSummary: finalAnswer.slice(0, 300),
      }).catch(() => {});

      const matchedRowIds = observedHighlightedRows.map((h) => h.row_identifier);
      const matchedRowsByTable = {};
      for (const [tbl, rows] of Object.entries(observedRowsByTable)) {
        if (rows.length > 0) matchedRowsByTable[tbl] = rows;
      }

      return {
        status: 'CONVERSATIONAL',
        conversational: true,
        intent: isCustomer ? 'customer_reply' : 'cross_source_read',
        message: finalAnswer,
        answer: finalAnswer,
        category: parsed.final_answer.category || 'customer_inquiry',
        missing_information: parsed.final_answer.missing_information || [],
        citations: finalCitations,
        matched_row_ids: matchedRowIds,
        highlighted_rows: observedHighlightedRows,
        rows: observedRowsFlat,
        matched_rows_by_table: matchedRowsByTable,
        working_set: buildWorkingSetSummary(workingSet, combinedHint),
        telemetry: {
          steps: stepsExecuted,
          latency_ms: Date.now() - startMs,
          rules_mode: dynamicRulesMode,
          mode: gate.mode,
        },
      };
    }

    // Handle tool calls
    const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls : [];
    if (toolCalls.length === 0) {
      stepObservations.push({
        step,
        results: [{ error: 'No tool_calls or final_answer provided. Please finalize.' }],
      });
      continue;
    }

    const readCalls = toolCalls.filter((tc) =>
      ['run_sql_query', 'fetch_doc_context', 'fetch_workspace_rules'].includes(tc.tool_name)
    );
    const terminalCalls = allowActionTools
      ? toolCalls.filter((tc) =>
          ['stage_action_plan', 'request_clarification'].includes(tc.tool_name)
        )
      : [];

    // Execute all read-only calls in parallel to slash latency
    if (readCalls.length > 0) {
      const readResults = await Promise.all(
        readCalls.map(async (tc) => {
          const args = tc.args || {};
          if (tc.tool_name === 'run_sql_query') {
            try {
              const normSql = String(args.sql || '').replace(/\s+/g, ' ').trim().toLowerCase();
              if (normSql && executedSqlCache.has(normSql)) {
                const cached = executedSqlCache.get(normSql);
                return {
                  tool_name: 'run_sql_query',
                  ok: true,
                  guard: 'DUPLICATE_SQL_ALREADY_OBSERVED',
                  tables_used: cached.tables_used,
                  row_count: cached.row_count,
                  rows: cached.rows,
                  message: allowActionTools
                    ? 'You ALREADY ran this exact SQL (rows attached below). Do NOT re-run it; call stage_action_plan or request_clarification NOW.'
                    : 'You ALREADY ran this exact SQL (rows attached below). Do NOT re-run it; emit final_answer NOW summarizing the retrieved rows.',
                };
              }
              const sqlRes = await executeSafeReadSql({
                businessId,
                sql: args.sql,
                allowedTables: allowedTableNames,
                workspaceTables: workspaceTableNames,
                tableMetadataList: gate.allowedTables,
                maxRows: args.max_rows || 200,
              });

              if (!sqlRes.ok && sqlRes.code === 'UNSELECTED_TABLE') {
                unselectedHint = {
                  tables: Array.from(
                    new Set([...(unselectedHint?.tables || []), sqlRes.table_name])
                  ),
                  documents: unselectedHint?.documents || [],
                };
                return {
                  tool_name: 'run_sql_query',
                  ok: false,
                  code: 'UNSELECTED_TABLE',
                  table_name: sqlRes.table_name,
                  message: sqlRes.message,
                };
              }
              if (!sqlRes.ok && sqlRes.code === 'SQL_SCHEMA_ERROR') {
                return {
                  tool_name: 'run_sql_query',
                  ok: false,
                  code: 'SQL_SCHEMA_ERROR',
                  pg_code: sqlRes.pg_code,
                  error: sqlRes.error,
                  schema_diagnostics: sqlRes.schema_diagnostics,
                };
              }

              if (normSql && sqlRes.ok && sqlRes.rowCount > 0) {
                executedSqlCache.set(normSql, {
                  tables_used: sqlRes.tablesUsed,
                  row_count: sqlRes.rowCount,
                  rows: sqlRes.rows.slice(0, 25),
                });
              }
              for (const tbl of sqlRes.tablesUsed) {
                observedRowsByTable[tbl] = sqlRes.rows;
              }
              dedupeObservedRows(
                observedHighlightedRows,
                observedRowsFlat,
                sqlRes.highlightedRows
              );
              observedCitations.push(...sqlRes.citations);

              // Honor explicit update_working_set when non-empty; otherwise deterministically auto-hydrate
              const uws = args.update_working_set;
              const hasExplicitUws =
                uws &&
                typeof uws === 'object' &&
                ((Array.isArray(uws.active_ids) && uws.active_ids.length > 0) ||
                  (Array.isArray(uws.excluded_rows) && uws.excluded_rows.length > 0));
              if (hasExplicitUws) {
                const targetTbl = uws.table_name || sqlRes.tablesUsed[0];
                if (targetTbl) {
                  const targetPkCol =
                    gate.allowedTables.find((t) => t.table_name === targetTbl)
                      ?.primary_key_column || 'id';
                  const pickId = (r, i) => {
                    const explicit = r?.[targetPkCol];
                    if (explicit !== undefined && explicit !== null && String(explicit).trim()) {
                      return String(explicit).trim();
                    }
                    return String(resolveRowIdentifier(r, i + 1));
                  };
                  const rowById = new Map(sqlRes.rows.map((r, i) => [pickId(r, i), r]));
                  const activeRows = Array.isArray(uws.active_ids)
                    ? uws.active_ids.map((id) => ({ id: String(id), summary: rowById.get(String(id)) || {} }))
                    : sqlRes.rows.slice(0, 100).map((r, i) => ({ id: pickId(r, i), summary: r }));
                  workingSet = await updateWorkingSet(businessId, effectiveSessionId, {
                    mode: uws.mode || 'merge',
                    tables: {
                      [targetTbl]: {
                        primary_key_column: targetPkCol,
                        active_rows: activeRows,
                        excluded_rows: Array.isArray(uws.excluded_rows) ? uws.excluded_rows : [],
                      },
                    },
                    links: Array.isArray(uws.links) ? uws.links : [],
                  });
                }
              } else if (sqlRes.rows.length > 0 || sqlRes.highlightedRows.length > 0) {
                const autoPatch = buildAutoHydratedWorkingSetPatch(
                  sqlRes.tablesUsed,
                  sqlRes.rows.slice(0, 100),
                  sqlRes.highlightedRows,
                  gate.allowedTables
                );
                if (Object.keys(autoPatch.tables).length > 0) {
                  workingSet = await updateWorkingSet(businessId, effectiveSessionId, {
                    mode: 'merge',
                    tables: autoPatch.tables,
                    links: autoPatch.links,
                  });
                }
              }

              return {
                tool_name: 'run_sql_query',
                ok: true,
                tables_used: sqlRes.tablesUsed,
                row_count: sqlRes.rowCount,
                rows: sqlRes.rows.slice(0, 60),
                ...(sqlRes.missing_pk_warning ? { missing_pk_warning: sqlRes.missing_pk_warning } : {}),
                ...(sqlRes.zero_row_join_hint ? { zero_row_join_hint: sqlRes.zero_row_join_hint } : {}),
              };
            } catch (err) {
              return {
                tool_name: 'run_sql_query',
                ok: false,
                error: err.message,
              };
            }
          }

          if (tc.tool_name === 'fetch_doc_context') {
            try {
              const requestedDocIds = Array.isArray(args.doc_ids) ? args.doc_ids : [];
              const scopedDocIds =
                requestedDocIds.length > 0
                  ? requestedDocIds.filter((id) => allowedDocIdSet.has(String(id).trim()))
                  : Array.from(allowedDocIdSet);

              if (allowedDocIdSet.size === 0 || (requestedDocIds.length > 0 && scopedDocIds.length === 0)) {
                return {
                  tool_name: 'fetch_doc_context',
                  ok: true,
                  chunks: [],
                  note: 'No selected documents match the requested doc_ids.',
                };
              }

              const useAllChunks =
                args.fetch_all_chunks === true || gate.requiresDocumentIntake === true;
              const docFetchKey = `${useAllChunks ? 'ALL' : String(args.query || prompt).trim().toLowerCase().slice(0, 80)}::${[...scopedDocIds].sort().join(',')}`;
              if (fetchedDocKeys.has(docFetchKey) && observedChunks.length > 0) {
                return {
                  tool_name: 'fetch_doc_context',
                  ok: true,
                  guard: 'DOC_CONTEXT_ALREADY_LOADED',
                  count: observedChunks.length,
                  message: allowActionTools
                    ? 'These document chunks are ALREADY loaded in HYBRID RRF DOCUMENT CHUNKS above. Do NOT call fetch_doc_context again; call stage_action_plan or request_clarification NOW.'
                    : 'These document chunks are ALREADY loaded in HYBRID RRF DOCUMENT CHUNKS above. Do NOT call fetch_doc_context again; emit final_answer NOW.',
                };
              }
              const chunks = useAllChunks
                ? await fetchAllDocumentChunks({
                    workspaceId: businessId,
                    docIds: scopedDocIds,
                    maxTokens: 1600,
                  })
                : await hybridSearchDocumentChunks({
                    workspaceId: businessId,
                    query: String(args.query || prompt),
                    expandedQueries: gate.expandedQueries,
                    docIds: scopedDocIds,
                    topK: Math.min(10, Math.max(1, Number(args.top_k) || 6)),
                  });

              for (const c of chunks) {
                if (!observedChunks.some((ex) => ex.chunk_id === c.chunk_id)) {
                  observedChunks.push(c);
                }
                if (c.citation) observedCitations.push(c.citation);
              }
              if (chunks.length > 0) {
                fetchedDocKeys.add(docFetchKey);
              }

              // Return compact metadata only to avoid duplicating full chunk text in BOTH rrf_chunks and stepObservations.
              return {
                tool_name: 'fetch_doc_context',
                ok: true,
                mode: useAllChunks ? 'full_ordered_document' : 'hybrid_rrf',
                count: chunks.length,
                locators: chunks.map((c) => `${c.filename || 'doc'}#${c.locator || c.chunk_index || 0}`).slice(0, 12),
                note: 'Loaded chunk texts are available ONCE in the DOCUMENT CHUNKS section above.',
              };
            } catch (err) {
              return {
                tool_name: 'fetch_doc_context',
                ok: false,
                error: err.message,
              };
            }
          }

          if (tc.tool_name === 'fetch_workspace_rules') {
            try {
              const fetchedRules = await fetchRulesByIdsOrTitles(businessId, {
                ruleIds: Array.isArray(args.rule_ids) ? args.rule_ids : [],
                titleQueries: Array.isArray(args.title_queries) ? args.title_queries : [],
                searchQuery: prompt,
              });
              if (fetchedRules.length > 0 && dynamicRulesMode === 'titles_only') {
                dynamicRulesMode = 'on_demand_fetched';
              }
              for (const r of fetchedRules) {
                if (Array.isArray(r.chunks)) {
                  for (const c of r.chunks) {
                    if (!observedChunks.some((ex) => ex.chunk_id === c.chunk_id)) {
                      observedChunks.push(c);
                    }
                  }
                }
                observedCitations.push({
                  source_type: 'document',
                  source_name: r.filename || r.title,
                  locator: `Rule: ${r.title}`,
                  excerpt: String(r.resolved_content || '').slice(0, 180),
                  source_id: r.id,
                });
              }
              return {
                tool_name: 'fetch_workspace_rules',
                ok: true,
                count: fetchedRules.length,
                rules: fetchedRules.map((r) => ({
                  id: r.id,
                  title: r.title,
                  rule_type: r.rule_type,
                  resolution_mode: r.resolution_mode,
                  resolved_content: compactRuleText(r.resolved_content, 1800),
                })),
              };
            } catch (err) {
              return {
                tool_name: 'fetch_workspace_rules',
                ok: false,
                error: err.message,
              };
            }
          }

          return { tool_name: tc.tool_name, ok: false, error: 'Unsupported read tool.' };
        })
      );

      stepObservations.push({ step, results: readResults });
    }

    // Terminal Action/Clarification Tools (only in ACTION mode, never customer)
    if (terminalCalls.length > 0) {
      const termCall = terminalCalls[0];
      const args = termCall.args || {};

      if (termCall.tool_name === 'request_clarification') {
        // Guard 2 / FIX-06: Never re-ask Turn 1 clarification in Turn 2 OR re-open conflicts on email_only turns
        if (isTurn2Resolution || gate.actionSubtype === 'email_only') {
          if (step < maxLoopSteps) {
            stepObservations.push({
              step,
              results: [{
                guard: isTurn2Resolution
                  ? 'CLARIFICATION_DISALLOWED_IN_TURN2'
                  : 'CLARIFICATION_DISALLOWED_EMAIL_ONLY',
                message: isTurn2Resolution
                  ? 'The user has already resolved Turn 1 clarification. Do NOT call request_clarification again. Call stage_action_plan with the exact mutations/emails honoring the selected option.'
                  : 'This is an email-only turn. Do NOT call request_clarification or re-open mutation conflicts. Call stage_action_plan with mutations=[] and verified emails, or reply honestly via final_answer if 0 rows qualify.',
              }],
            });
            continue;
          }
          break;
        }
        const wfId = crypto.randomUUID();
        const rawCits =
          Array.isArray(args.citations) && args.citations.length > 0
            ? args.citations
            : observedCitations;
        const verified = verifyCitations(rawCits, observedChunks, observedRowsFlat);
        const finalCitations = verified.length > 0 ? verified : observedCitations.slice(0, 8);

        const workflow = {
          workflow_id: wfId,
          business_id: businessId,
          session_id: effectiveSessionId,
          status: 'CLARIFICATION_REQUIRED',
          hitl_tier: 'clarification',
          engine_version: 'v2',
          prompt,
          conflict_summary: String(args.conflict_summary || 'Clarification required before proceeding.'),
          affected_rows_count: Number(args.affected_rows_count) || 0,
          conflicting_rows_count: Number(args.conflicting_rows_count) || 0,
          socratic_questions: Array.isArray(args.socratic_questions) ? args.socratic_questions : [],
          citations: finalCitations,
          explicitly_requests_email: gate.explicitlyRequestsEmail,
          selected_sources: selectedSources || null,
          working_set_snapshot: workingSet,
          observed_rows_by_table: observedRowsByTable,
          observed_chunks: observedChunks,
          target_entity: Object.keys(observedRowsByTable)[0] || allowedTableNames[0] || undefined,
          updated_at: new Date().toISOString(),
        };

        await saveWorkflowState(workflow);

        await recordTurnState({
          workspaceId: businessId,
          sessionId: effectiveSessionId,
          entity: 'user',
          userIntentSummary: prompt,
          actionTaken: 'CLARIFICATION_REQUIRED',
          touchedTables: Object.keys(observedRowsByTable),
          touchedRowKeys: observedHighlightedRows.map((h) => h.row_identifier).slice(0, 25),
          touchedDocCitations: observedChunks.map((c) => `${c.filename || ''}#${c.locator || ''}`).slice(0, 10),
          outcomeSummary: workflow.conflict_summary.slice(0, 250),
        }).catch(() => {});

        return {
          status: 'CLARIFICATION_REQUIRED',
          hitl_tier: 'clarification',
          working_set: buildWorkingSetSummary(workingSet, unselectedHint),
          workflow_id: wfId,
          target_entity: workflow.target_entity,
          matched_row_ids: observedHighlightedRows.map((h) => h.row_identifier),
          conflict_summary: workflow.conflict_summary,
          affected_rows_count: workflow.affected_rows_count,
          conflicting_rows_count: workflow.conflicting_rows_count,
          socratic_questions: workflow.socratic_questions,
          citations: finalCitations,
          telemetry: {
            steps: stepsExecuted,
            latency_ms: Date.now() - startMs,
            rules_mode: dynamicRulesMode,
            mode: gate.mode,
            hitl_tier: 'clarification',
          },
        };
      }

      if (termCall.tool_name === 'stage_action_plan') {
        const validatedArgs = validateStageActionPlanArgs(args);
        if (!validatedArgs.ok) {
          if (step < effectiveMaxSteps) {
            stepObservations.push({
              step,
              results: [{
                guard: 'INVALID_ACTION_PLAN_ARGS',
                errors: validatedArgs.errors,
                message: 'Fix stage_action_plan arguments (every update/delete needs a bare scalar row_identifier and non-empty updates) and re-call stage_action_plan.',
              }],
            });
            continue;
          }
          break;
        }

        const plannedMutations = validatedArgs.mutations;
        const plannedEmails = validatedArgs.emails;

        // Guard 1: Reject empty/no-op action plans (e.g., stripped by fallback Zod repair)
        if (plannedMutations.length === 0 && plannedEmails.length === 0) {
          if (step < effectiveMaxSteps) {
            stepObservations.push({
              step,
              results: [{
                guard: 'EMPTY_ACTION_PLAN_REJECTED',
                message: 'stage_action_plan requires at least 1 validated mutation or email draft. Re-emit stage_action_plan with exact mutations and/or emails.',
              }],
            });
            continue;
          }
          break;
        }

        // Guard 3: Block unsolicited table mutations on email_only requests
        if (gate.actionSubtype === 'email_only' && plannedMutations.length > 0) {
          if (step < effectiveMaxSteps) {
            stepObservations.push({
              step,
              results: [{
                guard: 'EMAIL_ONLY_MUTATION_BLOCKED',
                message: 'This is an EMAIL-ONLY request. Do NOT stage table mutations (set mutations: []). Draft individualized emails in the emails array instead.',
              }],
            });
            continue;
          }
          break;
        }

        // Guard 4: Require live SQL observation before numeric updates on an unqueried table
        if (step < effectiveMaxSteps) {
          const unverifiedNumericMut = plannedMutations.find((m) => {
            if (!m || String(m.operation || '').toLowerCase() !== 'update') return false;
            const tbl = String(m.table_name || '').trim();
            if (!tbl) return false;
            const hasObserved =
              Array.isArray(observedRowsByTable[tbl]) && observedRowsByTable[tbl].length > 0;
            if (hasObserved) return false;
            const upd = m.updates && typeof m.updates === 'object' ? m.updates : {};
            return Object.values(upd).some(
              (v) => typeof v === 'number' || (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim()))
            );
          });
          if (unverifiedNumericMut) {
            const targetTbl = String(unverifiedNumericMut.table_name).trim();
            stepObservations.push({
              step,
              results: [{
                guard: 'VERIFY_LIVE_ROWS_BEFORE_MUTATING',
                table_name: targetTbl,
                message: `You have not queried live rows from "${targetTbl}" yet. Run a single run_sql_query SELECT computing exact current and post-action values (filtering by all active rules) BEFORE calling stage_action_plan.`,
              }],
            });
            continue;
          }
        }

        // Guard 5: Domain-agnostic multi-table link completeness check
        if (
          gate.actionSubtype !== 'email_only' &&
          !multiTableReminderUsed &&
          step < maxLoopSteps &&
          Array.isArray(workingSet?.links) &&
          workingSet.links.length > 0 &&
          plannedMutations.length > 0
        ) {
          const mutatedTableSet = new Set(
            plannedMutations.map((m) => String(m?.table_name || '').trim().toLowerCase()).filter(Boolean)
          );
          if (mutatedTableSet.size === 1) {
            const mutatedLower = Array.from(mutatedTableSet)[0];
            const linkedPrimaryTbl = workingSet.links
              .map((l) =>
                String(l?.to_table || '').toLowerCase() === mutatedLower &&
                String(l?.from_table || '').toLowerCase() !== mutatedLower
                  ? String(l.from_table)
                  : null
              )
              .find(Boolean);
            const activeLinkedRows =
              linkedPrimaryTbl && Array.isArray(workingSet.tables?.[linkedPrimaryTbl]?.active_rows)
                ? workingSet.tables[linkedPrimaryTbl].active_rows
                : [];
            if (linkedPrimaryTbl && activeLinkedRows.length > 0) {
              multiTableReminderUsed = true;
              const sampleIds = activeLinkedRows.slice(0, 12).map((r) => r.id).join(', ');
              stepObservations.push({
                step,
                results: [{
                  guard: 'MULTI_TABLE_LINK_CHECK',
                  mutated_table: mutatedLower,
                  unmutated_linked_table: linkedPrimaryTbl,
                  active_linked_ids: sampleIds,
                  message: `You staged mutations only on "${mutatedLower}" without updating linked active rows in "${linkedPrimaryTbl}" (${sampleIds}). If the request also requires updating statuses/records in "${linkedPrimaryTbl}", include BOTH tables in a single stage_action_plan call. Otherwise re-call stage_action_plan as-is.`,
                }],
              });
              continue;
            }
          }
        }

        const rawCits =
          validatedArgs.citations.length > 0 ? validatedArgs.citations : observedCitations;
        const verified = verifyCitations(rawCits, observedChunks, observedRowsFlat);
        const finalCitations = verified.length > 0 ? verified : observedCitations.slice(0, 8);

        let preview;
        try {
          preview = await compileActionPreview({
            businessId,
            workflowId: resolutionWorkflowId || null,
            workflowType: validatedArgs.workflow_type || null,
            prompt,
            mutations: plannedMutations,
            emails: plannedEmails,
            citations: finalCitations,
            workingSet,
            observedRowsByTable,
            explicitlyRequestsEmail: gate.explicitlyRequestsEmail,
            allowExcludedOverride,
            sessionId: effectiveSessionId,
          });
        } catch (compileErr) {
          const isNoOp = compileErr?.code === 'NOOP_UPDATE_REJECTED';
          if (isNoOp && step >= maxLoopSteps && !noopRecoveryUsed) {
            noopRecoveryUsed = true;
            maxLoopSteps += 1;
          }
          if (
            compileErr?.statusCode &&
            compileErr.statusCode < 500 &&
            step < maxLoopSteps
          ) {
            stepObservations.push({
              step,
              results: [{
                guard: isNoOp ? 'NOOP_UPDATE_REJECTED' : 'ACTION_COMPILE_ERROR',
                code: compileErr.code || 'VALIDATION_ERROR',
                message: compileErr.message,
                ...(isNoOp && compileErr.details ? { live_diagnostics: compileErr.details } : {}),
                hint: isNoOp
                  ? 'Your previous update matched existing live DB values (no-op). Inspect live_diagnostics.skipped_noops and live_diagnostics.candidate_rows (or run_sql_query for pending/unprocessed rows) and re-call stage_action_plan with real state changes.'
                  : 'Fix the invalid row_identifier (bare scalar only), column name, scalar numeric value (never objects like {current,proposed} or {$inc}), or empty plan and re-call stage_action_plan.',
              }],
            });
            continue;
          }
          throw compileErr;
        }

        await recordTurnState({
          workspaceId: businessId,
          sessionId: effectiveSessionId,
          entity: 'user',
          userIntentSummary: prompt,
          actionTaken: `PREVIEW_READY (${preview.mutations_preview.length} mutation(s), ${preview.emails_preview.length} email(s))`,
          touchedTables: Array.from(
            new Set(preview.mutations_preview.map((m) => m.table_name).filter(Boolean))
          ),
          touchedRowKeys: preview.matched_row_ids.slice(0, 25),
          touchedDocCitations: finalCitations
            .filter((c) => c.source_type === 'document')
            .map((c) => `${c.source_name}#${c.locator || ''}`)
            .slice(0, 10),
          outcomeSummary: `Staged preview ${preview.workflow_id} awaiting user confirmation.`,
        }).catch(() => {});

        return {
          ...preview,
          telemetry: {
            steps: stepsExecuted,
            latency_ms: Date.now() - startMs,
            rules_mode: dynamicRulesMode,
            mode: gate.mode,
            hitl_tier: 'action_preview',
          },
        };
      }
    }
  }

  // Force-termination safety:
  // FIX-04: Turn 2 resolution MUST NEVER loop back into CLARIFICATION_REQUIRED.
  // Run 1 bounded stage_action_plan-only finalization pass; if it still fails, throw TURN2_STAGING_FAILED.
  if (allowActionTools && !unselectedHint && isTurn2Resolution) {
    const finalizeTool = ACTION_TOOLS.filter((t) => t.name === 'stage_action_plan');
    const finalizeBuilt = buildCacheOrderedPrompt({
      entity: 'user',
      toolDefinitions: finalizeTool,
      tables: formatTablesForCachePrompt(gate.allowedTables),
      joinHints: joinHintsLine,
      workingSetText: formatWorkingSetForPrompt(workingSet, 400),
      workspaceRules: buildWorkspaceRulesPayload(gate),
      memoryTurns,
      rrfChunks: observedChunks,
      sqlObservations: stepObservations,
      userPrompt: prompt,
      extraInstruction: [
        'FINALIZATION PASS (MANDATORY): Return action="call_tools" with exactly one stage_action_plan call honoring the selected Turn 1 option and observed rows.',
        'Do NOT ask for clarification or return plain prose.',
        resolutionContextNote ? `SOCRATIC TURN 2 RESOLUTION:\n${resolutionContextNote}` : '',
        buildAnchoredWorkingSetDirective(workingSet),
      ].filter(Boolean).join('\n\n'),
    });

    let finalizeDiag = 'missing stage_action_plan call';
    try {
      const finRes = await invokeStructuredLLM({
        promptBlocks: finalizeBuilt.blocks,
        zodSchema: AgentStepSchema,
        modelTier: 'reasoning',
        stage: 'engine_turn2_finalize',
        maxInputTokens: 3850,
        temperature: 0,
      });
      const finCalls = Array.isArray(finRes.data?.tool_calls) ? finRes.data.tool_calls : [];
      const stageCall = finCalls.find((tc) => tc.tool_name === 'stage_action_plan');
      if (stageCall) {
        const validated = validateStageActionPlanArgs(stageCall.args || {});
        if (!validated.ok) {
          finalizeDiag = `invalid stage_action_plan args: ${(validated.errors || []).join('; ')}`;
        } else if (validated.mutations.length === 0 && validated.emails.length === 0) {
          finalizeDiag = 'stage_action_plan contained 0 mutations and 0 emails';
        } else {
          const verifiedFin = verifyCitations(
            Array.isArray(validated.citations) && validated.citations.length > 0
              ? validated.citations
              : observedCitations,
            observedChunks,
            observedRowsFlat
          );
          const finCitations = verifiedFin.length > 0 ? verifiedFin : observedCitations.slice(0, 8);
          const finPreview = await compileActionPreview({
            businessId,
            workflowId: resolutionWorkflowId || null,
            workflowType: validated.workflow_type || null,
            prompt,
            mutations: validated.mutations,
            emails: validated.emails,
            citations: finCitations,
            workingSet,
            observedRowsByTable,
            explicitlyRequestsEmail: gate.explicitlyRequestsEmail,
            allowExcludedOverride,
            sessionId: effectiveSessionId,
          });
          return {
            ...finPreview,
            telemetry: {
              steps: stepsExecuted + 1,
              latency_ms: Date.now() - startMs,
              rules_mode: dynamicRulesMode,
              mode: gate.mode,
              hitl_tier: 'action_preview',
              turn2_finalized: true,
            },
          };
        }
      }
    } catch (finErr) {
      const err = new AppError(
        `Turn 2 resolution could not stage an action plan automatically: ${finErr.message}`,
        422
      );
      err.code = 'TURN2_STAGING_FAILED';
      err.cause = finErr;
      throw err;
    }

    const failErr = new AppError(
      `Turn 2 resolution could not stage an action plan after bounded finalization pass (${finalizeDiag}).`,
      422
    );
    failErr.code = 'TURN2_STAGING_FAILED';
    throw failErr;
  }

  // Force-termination safety: in Turn 1 ACTION mode (except email_only) surface structured clarification
  if (allowActionTools && !unselectedHint && gate.actionSubtype !== 'email_only') {
    const wfId = crypto.randomUUID();
    const conflictSummary =
      observedRowsFlat.length > 0
        ? `Analyzed ${observedRowsFlat.length} row(s) across ${Object.keys(observedRowsByTable).join(', ')} but need confirmation on how to proceed before staging changes.`
        : 'Could not finalize an action plan automatically. Please clarify how you would like to proceed.';
    const socraticQuestions = [
      {
        question_id: 'q_proceed',
        question_text: 'How should we handle this request?',
        options: [
          { option_id: 'opt_compliant', label: 'Apply only policy-compliant changes', rule_interpretation: 'Respect all active workspace rules and exclude conflicting rows.' },
          { option_id: 'opt_override', label: 'Override excluded rows', rule_interpretation: 'Proceed with all affected rows and override working-set exclusions.', allow_excluded_override: true },
        ],
      },
    ];
    const workflow = {
      workflow_id: wfId,
      business_id: businessId,
      session_id: effectiveSessionId,
      status: 'CLARIFICATION_REQUIRED',
      hitl_tier: 'clarification',
      engine_version: 'v2',
      prompt,
      conflict_summary: conflictSummary,
      affected_rows_count: observedRowsFlat.length,
      conflicting_rows_count: 0,
      socratic_questions: socraticQuestions,
      citations: observedCitations.slice(0, 8),
      explicitly_requests_email: gate.explicitlyRequestsEmail,
      selected_sources: selectedSources || null,
      working_set_snapshot: workingSet,
      observed_rows_by_table: observedRowsByTable,
      observed_chunks: observedChunks,
      target_entity: Object.keys(observedRowsByTable)[0] || allowedTableNames[0] || undefined,
      updated_at: new Date().toISOString(),
    };
    await saveWorkflowState(workflow);
    return {
      status: 'CLARIFICATION_REQUIRED',
      hitl_tier: 'clarification',
      working_set: buildWorkingSetSummary(workingSet, unselectedHint),
      workflow_id: wfId,
      target_entity: workflow.target_entity,
      matched_row_ids: observedHighlightedRows.map((h) => h.row_identifier),
      conflict_summary: conflictSummary,
      affected_rows_count: workflow.affected_rows_count,
      conflicting_rows_count: 0,
      socratic_questions: socraticQuestions,
      citations: workflow.citations,
      telemetry: {
        steps: stepsExecuted,
        latency_ms: Date.now() - startMs,
        rules_mode: dynamicRulesMode,
        mode: gate.mode,
        hitl_tier: 'clarification',
        forced_termination: true,
      },
    };
  }

  // Bounded READ_ONLY / customer synthesis pass when MAX_STEPS hit after gathering live observations
  if (
    !allowActionTools &&
    !unselectedHint &&
    (observedRowsFlat.length > 0 || observedChunks.length > 0)
  ) {
    try {
      const readFinBuilt = buildCacheOrderedPrompt({
        entity: isCustomer ? 'customer' : 'user',
        toolDefinitions: [],
        tables: formatTablesForCachePrompt(gate.allowedTables),
        joinHints: joinHintsLine,
        workingSetText: formatWorkingSetForPrompt(workingSet, 300),
        workspaceRules: buildWorkspaceRulesPayload(gate),
        memoryTurns,
        rrfChunks: observedChunks,
        sqlObservations: stepObservations,
        userPrompt: prompt,
        extraInstruction: [
          'FINAL SYNTHESIS PASS: Return action="final_answer" ONLY using the observed SQL rows and document chunks above. Do NOT call any tools.',
          isCustomer
            ? 'CUSTOMER PRIVACY: Answer strictly for the requesting customer. NEVER reveal internal table names, raw SQL column names, internal staff emails, or any other customer PII.'
            : 'Include exact primary-key identifiers for every matched record.',
          isCustomer && customerContext && Object.keys(customerContext).length > 0
            ? `CUSTOMER CONTEXT: ${JSON.stringify(customerContext)}`
            : '',
        ].filter(Boolean).join('\n\n'),
      });
      const readFinRes = await invokeStructuredLLM({
        promptBlocks: readFinBuilt.blocks,
        zodSchema: AgentStepSchema,
        modelTier: 'reasoning',
        stage: 'engine_read_finalize',
        maxInputTokens: 3850,
        temperature: 0,
      });
      const ansRaw = String(readFinRes.data?.final_answer?.answer || '').trim();
      if (ansRaw) {
        const finalAnswer = isCustomer
          ? sanitizeCustomerReply(ansRaw, gate.allTables, customerContext)
          : ansRaw;
        return {
          status: 'CONVERSATIONAL',
          conversational: true,
          intent: isCustomer ? 'customer_reply' : 'cross_source_read',
          message: finalAnswer,
          answer: finalAnswer,
          citations: observedCitations.slice(0, 6),
          matched_row_ids: observedHighlightedRows.map((h) => h.row_identifier),
          highlighted_rows: observedHighlightedRows,
          rows: observedRowsFlat,
          working_set: buildWorkingSetSummary(workingSet, unselectedHint),
          telemetry: {
            steps: stepsExecuted + 1,
            latency_ms: Date.now() - startMs,
            rules_mode: dynamicRulesMode,
            mode: gate.mode,
            read_finalized: true,
          },
        };
      }
    } catch {
      // Fall through cleanly to sanitized fallback below
    }
  }

  const rawFallbackMessage = isCustomer
    ? 'I checked your request, but could not retrieve the complete details right now. Please share any additional order details or contact our support team for immediate assistance.'
    : unselectedHint
      ? `This request references unselected workspace source(s): ${(unselectedHint.tables || []).join(', ')}. Please enable them in Sources to continue.`
      : observedRowsFlat.length > 0
        ? `Retrieved ${observedRowsFlat.length} row(s) across ${Object.keys(observedRowsByTable).join(', ')}. Please refine your request for further action.`
        : 'Completed analysis without modifying any data. Please provide a more specific instruction if you would like to take action.';

  const fallbackMessage = isCustomer
    ? sanitizeCustomerReply(rawFallbackMessage, gate.allTables, customerContext)
    : rawFallbackMessage;

  return {
    status: 'CONVERSATIONAL',
    conversational: true,
    intent: isCustomer ? 'customer_reply' : 'cross_source_read',
    message: fallbackMessage,
    answer: fallbackMessage,
    citations: observedCitations.slice(0, 6),
    matched_row_ids: observedHighlightedRows.map((h) => h.row_identifier),
    highlighted_rows: observedHighlightedRows,
    rows: observedRowsFlat,
    working_set: buildWorkingSetSummary(workingSet, unselectedHint),
    telemetry: {
      steps: stepsExecuted,
      latency_ms: Date.now() - startMs,
      rules_mode: dynamicRulesMode,
      mode: gate.mode,
      forced_termination: true,
    },
  };
}

/**
 * Primary Turn 1 entrypoint.
 */
async function executeWorkspaceOperation({
  businessId,
  prompt,
  entity = null,
  history = [],
  sessionId = null,
  selectedSources = undefined,
}) {
  if (!businessId) {
    throw new AppError('A business ID is required to execute a workspace operation.', 400);
  }
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
    throw new AppError('Prompt is required to execute a workspace operation.', 400);
  }

  return runWorkspaceAgent({
    businessId,
    prompt,
    entity: entity || 'user',
    sessionId,
    selectedSources,
    history,
  });
}

/**
 * Turn 2 Socratic resolution — preserves working set, active Workspace Rules, and
 * compiles the PREVIEW_READY payload via the exact same unified actionCompiler.
 */
async function resolveSocraticWorkflow({
  workflowId,
  selectedOptions,
  businessId = null,
}) {
  if (!workflowId) {
    throw new AppError('workflow_id is required to resolve Socratic conflict.', 400);
  }

  const workflow = await loadWorkflowState(workflowId);
  if (!workflow) {
    throw new AppError(`Workflow "${workflowId}" was not found.`, 404);
  }
  if (businessId && String(workflow.business_id) !== String(businessId)) {
    throw new AppError('Access denied: workflow belongs to another workspace.', 403);
  }
  if (workflow.status !== 'CLARIFICATION_REQUIRED') {
    throw new AppError('Only a workflow awaiting clarification can be resolved.', 409);
  }

  const targetWsId = businessId || workflow.business_id;
  const chosenOptions = normalizeSelectedOptionEntries(
    selectedOptions,
    workflow.socratic_questions || []
  );

  const allowExcludedOverride = chosenOptions.some(
    (o) =>
      o.allow_excluded_override === true ||
      /\b(?:override|waive|ignore|include excluded|fulfill all|proceed anyway)\b/i.test(
        `${o.label || ''} ${o.rule_interpretation || ''}`
      )
  );

  const forcedRules = await fetchRulesByIdsOrTitles(targetWsId, {
    includeAllActive: true,
    searchQuery: workflow.prompt || '',
  }).catch(() => []);

  const workingSet =
    workflow.working_set_snapshot ||
    (await loadWorkingSet(targetWsId, workflow.session_id));

  // Build forced ACTION gate reusing persisted selected_sources / workspace tables
  const baseGate = await runIntentGate({
    businessId: targetWsId,
    prompt: workflow.prompt || '',
    entity: 'user',
    selectedSources: workflow.selected_sources || undefined,
    workingSet,
  });

  const forcedGate = baseGate.shortCircuit
    ? {
        shortCircuit: false,
        mode: 'ACTION',
        expandedQueries: [workflow.prompt || ''],
        explicitlyRequestsEmail: Boolean(workflow.explicitly_requests_email),
        explicitRuleReferences: [],
        allowedTables: [],
        allowedDocs: [],
        allTables: [],
        allDocs: [],
        unselectedTables: [],
        unselectedDocs: [],
        unselectedCatalog: '',
        ruleTitlesIndex: [],
        injectedRules: forcedRules,
        rulesMode: 'force_injected',
        prefersClarification: false,
      }
    : {
        ...baseGate,
        mode: 'ACTION',
        actionSubtype: baseGate.actionSubtype === 'none' ? 'mutate_only' : baseGate.actionSubtype,
        prefersClarification: false,
        explicitlyRequestsEmail: Boolean(
          workflow.explicitly_requests_email || baseGate.explicitlyRequestsEmail
        ),
        injectedRules: forcedRules,
        rulesMode: 'force_injected',
      };

  const resolutionNote = [
    `USER SELECTED SOCRATIC OPTION(S):`,
    ...chosenOptions.map(
      (o) =>
        `- [${o.question_id}] ${o.option_id}: "${o.label}" (${o.rule_interpretation || ''})`
    ),
    `allow_excluded_override=${allowExcludedOverride}`,
    `Call stage_action_plan to compile the exact PREVIEW_READY mutations and emails honoring the selected option(s) and all active workspace rules.`,
  ].join('\n');

  return runWorkspaceAgent({
    businessId: targetWsId,
    prompt: workflow.prompt || '',
    entity: 'user',
    sessionId: workflow.session_id,
    selectedSources: workflow.selected_sources || undefined,
    forcedGate,
    initialWorkingSet: workingSet,
    initialObservedRowsByTable: workflow.observed_rows_by_table || {},
    initialObservedChunks: workflow.observed_chunks || [],
    allowExcludedOverride,
    resolutionWorkflowId: workflowId,
    resolutionContextNote: resolutionNote,
  });
}

/**
 * Turn 3 confirmation / cancellation entrypoint.
 */
async function confirmWorkspaceOperation(params) {
  return commitActionPreview(params);
}

/**
 * Customer-facing strict read-only grounded reply generator.
 */
async function generateWorkspaceCustomerReply({
  workspace,
  customerMessage,
  customerContext = {},
  conversationHistory = [],
  sessionId = null,
}) {
  const res = await runWorkspaceAgent({
    businessId: workspace.id,
    prompt: customerMessage,
    entity: 'customer',
    sessionId,
    history: conversationHistory,
    customerContext,
  });

  const suggestion = res.answer || res.message;
  return {
    aiResponse: {
      category: res.category || 'customer_inquiry',
      suggestions: [suggestion],
      missing_information: res.missing_information || [],
    },
    retrievedContext: {
      citations: res.citations || [],
      document_chunks: [],
      table_rows: res.rows || [],
    },
    suggestion,
    citations: res.citations || [],
    reactTelemetry: res.telemetry || null,
  };
}

module.exports = {
  MAX_STEPS,
  normalizeAgentStepPayload,
  runWorkspaceAgent,
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
  generateWorkspaceCustomerReply,
  sanitizeCustomerReply,
  buildCandidateJoinHints,
  discoverLiveJoinHints,
  buildAutoHydratedWorkingSetPatch,
};
