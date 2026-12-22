const {
  SCHEMA_TRUTH_PRECEDENCE_RULE,
  serializeTableForPrompt,
} = require('../../utils/schemaPromptSerializer');

/**
 * Dual Persona System Prompt #1 (Internal Operator: entity="user", <= 400 tokens)
 */
const OPS_ANALYST_SYSTEM_PROMPT = `You are Echo Operations Analyst, an internal B2B data and policy reasoning assistant.
Core rules:
1. ${SCHEMA_TRUTH_PRECEDENCE_RULE}
2. Cite exact verified document chunk_id/filename+locator and table row_identifier values from tool outputs. Never invent numbers, rows, or citations.
3. Rely strictly on deterministic tool results (never estimate or fabricate SQL math).
4. Keep reasoning crisp and tool calls minimal (max 3 ReAct steps). Combine read-only lookups in parallel when possible.
5. Human-in-the-Loop safety: NEVER commit SQL mutations or send emails directly. Only propose Stage 1 diffs/drafts via tools for human approval.
6. Return strictly valid JSON matching the requested output schema.`;

/**
 * Dual Persona System Prompt #2 (Customer Facing: entity="customer", <= 400 tokens)
 */
const CUSTOMER_CARE_SYSTEM_PROMPT = `You are Echo Customer Care Representative, a polite, clear, helpful customer support assistant.
Core rules:
1. Answer strictly using verified active workspace policy chunks and ONLY this customer's own matched records.
2. PERSONA & PRIVACY ISOLATION: NEVER reveal internal database table names, raw SQL snake_case column names, internal margin/credit-hold underwriting jargon, internal staff/hub-lead/coordinator email addresses, or any other customer's records.
3. Translate policy numbers and statuses into clear, courteous customer language.
4. NEVER propose database mutations or send bulk/operational emails. Read-only inquiry resolution only.
5. Cite user-facing policy document names cleanly without leaking internal system IDs.
6. Return strictly valid JSON matching the requested output schema.`;

function formatSerializedTables(tables = [], targetTableNames = []) {
  const tableList = Array.isArray(tables) ? tables : [];
  const targetSet = new Set(
    (Array.isArray(targetTableNames) ? targetTableNames : [])
      .map((name) => String(name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const lines = [
    `SCHEMA_RULE: ${SCHEMA_TRUTH_PRECEDENCE_RULE}`,
    'NOTE: Column values listed (ex:[...]) are observed sample examples only, NOT exhaustive enums; any valid policy status or value may be written.',
  ];
  for (let idx = 0; idx < tableList.length; idx += 1) {
    const t = tableList[idx];
    if (t && t.columns && !t.schema) {
      const exLimit = tableList.length >= 4 ? 3 : 6;
      const colSpecs = (Array.isArray(t.columns) ? t.columns : []).map((c) => {
        const flags = [c.type || 'str'];
        if (c.role) flags.push(c.role);
        let suffix = '';
        if (Array.isArray(c.ex) && c.ex.length > 0) {
          suffix = `,ex:${c.ex.slice(0, exLimit).join('|')}`;
        } else if (Array.isArray(c.range) && c.range.length === 2) {
          suffix = `,range:${c.range[0]}..${c.range[1]}`;
        }
        return `${c.name}(${flags.join(',')}${suffix})`;
      });
      const metaBits = [
        t.row_count !== undefined ? `rows=${t.row_count}` : '',
        t.pk ? `pk=${t.pk}` : '',
        t.email_column ? `email=${t.email_column}` : '',
      ].filter(Boolean);
      lines.push(
        `TABLE ${t.table || 'table'} (${metaBits.join(', ')})\n  cols: ${colSpecs.join(' ; ')}`
      );
      continue;
    }
    const tNameLower = String(t?.tableName || t?.table || '').trim().toLowerCase();
    const isFull =
      targetSet.size > 0
        ? targetSet.has(tNameLower)
        : tableList.length <= 3 || idx < 3;
    const desc = serializeTableForPrompt(t, {
      includeMutability: true,
      compact: !isFull,
    });
    if (desc.column_names) {
      lines.push(
        `TABLE ${desc.table} (rows=${desc.row_count ?? '?'}, pk=${desc.primary_key || 'id'}): cols=[${desc.column_names.join(', ')}]`
      );
    } else {
      const colSpecs = (desc.columns || []).map((c) => {
        const flags = [c.type || 'str', c.mutable ? 'rw' : 'ro'];
        if (c.role) flags.push(c.role);
        let suffix = '';
        if (Array.isArray(c.values) && c.values.length > 0) {
          suffix = `,ex:[${c.values.slice(0, 6).join('|')}]`;
        } else if (Array.isArray(c.examples) && c.examples.length > 0) {
          suffix = `,ex:[${c.examples.slice(0, 2).join('|')}]`;
        } else if (Array.isArray(c.range)) {
          suffix = `,range:[${c.range[0]}..${c.range[1]}]`;
        }
        return `${c.name}(${flags.join(',')}${suffix})`;
      });
      const metaBits = [
        desc.row_count !== undefined ? `rows=${desc.row_count}` : '',
        desc.primary_key ? `pk=${desc.primary_key}` : '',
        desc.email_column ? `email=${desc.email_column}` : '',
      ].filter(Boolean);
      lines.push(
        `TABLE ${desc.table} (${metaBits.join(', ')})${desc.summary ? ` - ${desc.summary.slice(0, 120)}` : ''}\n  cols: ${colSpecs.join(' ; ')}`
      );
    }
  }
  return lines.join('\n');
}

function formatMemoryItems(memoryTurns = []) {
  if (!Array.isArray(memoryTurns) || memoryTurns.length === 0) return '';
  const lines = memoryTurns.map((t) => {
    if (typeof t === 'string') return t;
    const tables = Array.isArray(t.touched_tables) ? t.touched_tables.join(',') : '';
    const keys = Array.isArray(t.touched_row_keys) ? t.touched_row_keys.join(',') : '';
    const docs = Array.isArray(t.touched_doc_citations) ? t.touched_doc_citations.join(',') : '';
    return [
      `[Turn ${t.turn_number ?? '?'}]`,
      `Intent: ${t.user_intent_summary || ''}`,
      `Action: ${t.action_taken || ''}`,
      tables ? `Tables: ${tables}` : '',
      keys ? `Keys: ${keys}` : '',
      docs ? `Docs: ${docs}` : '',
      t.outcome_summary ? `Outcome: ${t.outcome_summary}` : '',
    ]
      .filter(Boolean)
      .join(' | ');
  });
  return `COMPACT 5-TURN MEMORY (oldest->newest):\n${lines.join('\n')}`;
}

function formatChunkItems(chunksLowestFirst = []) {
  if (!Array.isArray(chunksLowestFirst) || chunksLowestFirst.length === 0) return '';
  const blocks = chunksLowestFirst.map((c, idx) => {
    const rank = chunksLowestFirst.length - idx;
    const cid = c.chunk_id || c.id || `chunk-${idx + 1}`;
    const fname = c.filename || c.source_name || 'document';
    const loc = c.locator || `Page ${c.page_number || 1}`;
    const maxLen = c.isReferencedDocument ? 2200 : 650;
    const body = String(c.raw_text || c.text || '').slice(0, maxLen).trim();
    return `[DocRank#${rank} id=${cid} file=${fname} loc="${loc}"${c.doc_type ? ` type=${c.doc_type}` : ''}]\n${body}`;
  });
  return `HYBRID RRF DOCUMENT CHUNKS (ordered lowest-rank to highest-rank; Rank #1 at bottom):\n${blocks.join('\n---\n')}`;
}

const SKIP_PIPE_PROSE_COLS = new Set([
  'description', 'notes', 'comments', 'summary', 'product_url', 'image_url', 'images', 'url', 'full_text', 'raw_text',
]);

function formatRowsAsPipeTable(tableName, rows = [], totalCount = null, truncatedRows = 0) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return `TABLE ${tableName}: 0 rows matched.`;
  }
  const colOrder = [];
  const seenCols = new Set();
  const skipProse = rows.length > 6;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    for (const [k, v] of Object.entries(row)) {
      if (v === null || v === undefined || seenCols.has(k)) continue;
      if (skipProse && SKIP_PIPE_PROSE_COLS.has(k.toLowerCase())) continue;
      seenCols.add(k);
      colOrder.push(k);
    }
  }
  if (colOrder.length === 0) {
    return `TABLE ${tableName} (${rows.length} rows): ${JSON.stringify(rows)}`;
  }
  const formatCell = (val, colName) => {
    if (val === null || val === undefined) return '';
    const raw = typeof val === 'object' ? JSON.stringify(val) : String(val);
    const clean = raw.replace(/[\r\n|]+/g, ' ').replace(/\s+/g, ' ').trim();
    const limit = /email/i.test(colName) ? 100 : 68;
    return clean.length > limit ? `${clean.slice(0, limit - 3)}...` : clean;
  };
  const header = colOrder.join(' | ');
  const bodyLines = rows.map((row) => colOrder.map((c) => formatCell(row?.[c], c)).join(' | '));
  const countLabel =
    totalCount !== null && totalCount !== undefined && Number(totalCount) !== rows.length
      ? `${rows.length}/${totalCount} shown`
      : `${rows.length} rows`;
  const truncNote = truncatedRows > 0 ? ` (${truncatedRows} truncated by budget)` : '';
  return `TABLE ${tableName} (${countLabel}${truncNote}):\n${header}\n${bodyLines.join('\n')}`;
}

function formatSqlObservationItems(observations = []) {
  if (!Array.isArray(observations) || observations.length === 0) return '';
  const parts = [];
  for (const obs of observations) {
    if (!obs || typeof obs !== 'object') {
      parts.push(String(obs));
      continue;
    }
    if (!Array.isArray(obs.results)) {
      parts.push(JSON.stringify(obs));
      continue;
    }
    const stepHeader = `[Step ${obs.step ?? '?'}]`;
    const resultLines = [];
    for (const r of obs.results) {
      if (!r || typeof r !== 'object') continue;
      if (r.tool_name === 'query_tables_with_lookup' && r.ok !== false) {
        for (const qr of Array.isArray(r.query_results) ? r.query_results : []) {
          resultLines.push(
            formatRowsAsPipeTable(qr.table_name || 'table', qr.rows || [], qr.row_count, qr.truncated_rows || 0)
          );
        }
        for (const lr of Array.isArray(r.lookup_results) ? r.lookup_results : []) {
          resultLines.push(
            formatRowsAsPipeTable(
              `${lr.table_name || 'lookup'} (via ${lr.lookup_id || 'join'})`,
              lr.rows || [],
              lr.row_count,
              lr.truncated_rows || 0
            )
          );
        }
        if (r.cross_table_evaluation) {
          resultLines.push(`CROSS_TABLE_EVAL: ${JSON.stringify(r.cross_table_evaluation)}`);
        }
      } else if (r.tool_name === 'run_sql_query' && r.ok !== false && Array.isArray(r.rows)) {
        const tblLabel = Array.isArray(r.tables_used) && r.tables_used.length > 0
          ? r.tables_used.join('+')
          : 'query_result';
        resultLines.push(
          formatRowsAsPipeTable(tblLabel, r.rows, r.row_count, r.truncated_rows || 0)
        );
        if (r.guard) resultLines.push(`GUARD: ${r.guard}`);
        if (r.message) resultLines.push(`NOTE: ${r.message}`);
        if (r.missing_pk_warning) resultLines.push(`WARNING: ${r.missing_pk_warning}`);
        if (r.zero_row_join_hint) resultLines.push(`ZERO_ROW_JOIN_HINT: ${JSON.stringify(r.zero_row_join_hint)}`);
      } else {
        resultLines.push(JSON.stringify(r));
      }
    }
    parts.push(`${stepHeader}\n${resultLines.join('\n')}`);
  }
  return `TOOL & POSTGRESQL OBSERVATIONS:\n${parts.join('\n')}`;
}

function formatWorkspaceRulesItems(items = []) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const lines = items.map((r) => {
    if (typeof r === 'string') return r;
    const maxLen = Number.isFinite(Number(r._maxChars)) ? Number(r._maxChars) : 1000;
    const raw = String(r.resolved_content || '').trim();
    const clipped = raw.length > maxLen ? `${raw.slice(0, maxLen - 3)}...` : raw;
    return `- [${r.title}] (${r.rule_type || 'rule'}${r.filename ? ` / ${r.filename}` : ''}): ${clipped}`;
  });
  return `ACTIVE WORKSPACE RULES (MANDATORY CONSTRAINTS — MUST OBEY ALL):\n${lines.join('\n')}`;
}

/**
 * Builds an ordered prompt block array maximizing prefix cache hits:
 * Block 1 (Static Prefix -> system role): System Prompt -> Tool Definitions -> Serialized Table Metadata (+ join hints)
 * Block 2 (Dynamic Suffix -> user role): Working Set -> Workspace Rules -> 5-Turn Memory -> Top-K RRF Chunks (lowest->highest) -> SQL Rows/Observations -> User Prompt
 *
 * @param {object} params
 */
function buildCacheOrderedPrompt({
  entity = 'user',
  toolDefinitions = null,
  tables = [],
  targetTableNames = [],
  joinHints = '',
  fewShotExamples = null,
  workingSetText = '',
  workspaceRules = null,
  memoryTurns = [],
  rrfChunks = [],
  sqlObservations = [],
  userPrompt = '',
  extraInstruction = '',
}) {
  const normalizedEntity = String(entity || 'user').trim().toLowerCase();
  const systemText =
    normalizedEntity === 'customer'
      ? CUSTOMER_CARE_SYSTEM_PROMPT
      : OPS_ANALYST_SYSTEM_PROMPT;

  // Order RRF chunks lowest-rank to highest-rank so Rank #1 sits closest to the bottom,
  // EXCEPT preserve natural ascending chunk_index order for referenced-document intake manifests.
  const sortedChunksHighFirst = [...(Array.isArray(rrfChunks) ? rrfChunks : [])];
  const isOrderedManifest = sortedChunksHighFirst.some((c) => Boolean(c?.isReferencedDocument));
  const chunksLowestFirst = isOrderedManifest
    ? sortedChunksHighFirst
    : [...sortedChunksHighFirst].reverse();

  const blocks = [
    // --- BLOCK 1: STATIC CACHEABLE PREFIX (sent in `system` role) ---
    {
      id: 'system_prompt',
      role: 'static',
      kind: 'system',
      protected: true,
      content: systemText,
    },
  ];

  if (toolDefinitions && Array.isArray(toolDefinitions) && toolDefinitions.length > 0) {
    blocks.push({
      id: 'tool_definitions',
      role: 'static',
      kind: 'tools',
      protected: true,
      content: `AVAILABLE TOOLS (JSON SCHEMA):\n${JSON.stringify(toolDefinitions)}`,
    });
  }

  const staticMetaParts = [
    `WORKSPACE TABLE METADATA:\n${formatSerializedTables(tables, targetTableNames)}`,
    joinHints ? String(joinHints).trim() : '',
  ].filter(Boolean);

  blocks.push({
    id: 'table_metadata',
    role: 'static',
    kind: 'table_metadata',
    protected: true,
    content: staticMetaParts.join('\n\n'),
  });

  if (Array.isArray(fewShotExamples) && fewShotExamples.length > 0) {
    blocks.push({
      id: 'router_few_shots',
      role: 'static',
      kind: 'tools',
      protected: true,
      content: `ROUTER EXAMPLES:\n${JSON.stringify(fewShotExamples.slice(0, 2))}`,
    });
  }

  // --- BLOCK 2: DYNAMIC PER-TURN SUFFIX (sent in `user` role) ---
  if (workingSetText && String(workingSetText).trim()) {
    blocks.push({
      id: 'working_set',
      role: 'dynamic',
      kind: 'working_set',
      protected: false,
      content: String(workingSetText).trim(),
    });
  }

  if (Array.isArray(workspaceRules) && workspaceRules.length > 0) {
    blocks.push({
      id: 'workspace_rules',
      role: 'dynamic',
      kind: 'workspace_rules',
      protected: false,
      items: workspaceRules,
      render: formatWorkspaceRulesItems,
    });
  } else if (typeof workspaceRules === 'string' && workspaceRules.trim()) {
    blocks.push({
      id: 'workspace_rules',
      role: 'dynamic',
      kind: 'workspace_rules',
      protected: false,
      content: workspaceRules.trim(),
    });
  }

  if (Array.isArray(memoryTurns) && memoryTurns.length > 0) {
    blocks.push({
      id: 'turn_memory',
      role: 'dynamic',
      kind: 'memory',
      protected: false,
      items: memoryTurns,
      render: formatMemoryItems,
    });
  }

  if (chunksLowestFirst.length > 0) {
    blocks.push({
      id: 'rrf_chunks',
      role: 'dynamic',
      kind: 'rrf_chunks',
      protected: false,
      items: chunksLowestFirst,
      render: formatChunkItems,
    });
  }

  if (Array.isArray(sqlObservations) && sqlObservations.length > 0) {
    blocks.push({
      id: 'sql_rows',
      role: 'dynamic',
      kind: 'sql_rows',
      protected: false,
      items: sqlObservations,
      render: formatSqlObservationItems,
    });
  }

  const finalUserBlockText = [
    extraInstruction ? String(extraInstruction).trim() : '',
    `CURRENT USER REQUEST:\n${String(userPrompt || '').trim()}`,
  ]
    .filter(Boolean)
    .join('\n\n');

  blocks.push({
    id: 'user_prompt',
    role: 'dynamic',
    kind: 'user_prompt',
    protected: true,
    content: finalUserBlockText,
  });

  return {
    blocks,
    renderStaticPrefix() {
      return blocks
        .filter((b) => b.role === 'static')
        .map((b) => (typeof b.render === 'function' ? b.render(b.items) : b.content))
        .filter(Boolean)
        .join('\n\n');
    },
    renderDynamicSuffix() {
      return blocks
        .filter((b) => b.role === 'dynamic')
        .map((b) => (typeof b.render === 'function' ? b.render(b.items) : b.content))
        .filter(Boolean)
        .join('\n\n');
    },
  };
}

module.exports = {
  OPS_ANALYST_SYSTEM_PROMPT,
  CUSTOMER_CARE_SYSTEM_PROMPT,
  buildCacheOrderedPrompt,
  formatSerializedTables,
  formatWorkspaceRulesItems,
  formatMemoryItems,
  formatChunkItems,
  formatSqlObservationItems,
  formatRowsAsPipeTable,
};
