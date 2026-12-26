const { query } = require('../../../db');
const { estimateTokens } = require('../llm/tokenBudgetService');
const { extractCanonicalRowIdentifier } = require('./engineHelpers');

const MAX_ROWS_PER_TABLE = 100;
const MAX_SUMMARY_FIELDS = 6;
const MAX_SUMMARY_VALUE_CHARS = 60;
const MAX_RECENT_COMMITS = 10;
const FALLBACK_WORKING_SET_STORE = new Map();

function storeKey(workspaceId, sessionId) {
  return `${String(workspaceId || '').trim()}::${String(sessionId || 'default').trim()}`;
}

function createEmptyWorkingSet(selectedSources = { tables: [], document_ids: [] }) {
  return {
    tables: {},
    links: [],
    selected_sources: {
      tables: Array.isArray(selectedSources?.tables) ? selectedSources.tables : [],
      document_ids: Array.isArray(selectedSources?.document_ids)
        ? selectedSources.document_ids
        : [],
    },
    recent_committed_mutations: [],
  };
}

function compactSummary(summaryObj) {
  if (!summaryObj || typeof summaryObj !== 'object') return {};
  const out = {};
  let count = 0;
  for (const [k, v] of Object.entries(summaryObj)) {
    if (count >= MAX_SUMMARY_FIELDS) break;
    if (v === null || v === undefined) continue;
    const raw = typeof v === 'object' ? JSON.stringify(v) : String(v);
    out[k] = raw.length > MAX_SUMMARY_VALUE_CHARS ? `${raw.slice(0, MAX_SUMMARY_VALUE_CHARS - 3)}...` : raw;
    count += 1;
  }
  return out;
}

function normalizeRowEntry(entry) {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'string' || typeof entry === 'number') {
    const id = String(entry).trim();
    return id ? { id, summary: {} } : null;
  }
  const id = String(entry.id ?? entry.row_identifier ?? '').trim();
  if (!id) return null;
  return {
    id,
    summary: compactSummary(entry.summary || {}),
  };
}

function normalizeExcludedEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = String(entry.id ?? entry.row_identifier ?? '').trim();
  if (!id) return null;
  return {
    id,
    reason: String(entry.reason || 'Excluded by rule or filter').slice(0, 160),
    citation: entry.citation ? String(entry.citation).slice(0, 120) : '',
  };
}

function normalizeWorkingSetState(rawState) {
  const base = createEmptyWorkingSet();
  if (!rawState || typeof rawState !== 'object') return base;
  const parsed = typeof rawState === 'string' ? JSON.parse(rawState) : rawState;
  const tables = parsed?.tables && typeof parsed.tables === 'object' ? parsed.tables : {};
  for (const [tblName, tblData] of Object.entries(tables)) {
    if (!tblData || typeof tblData !== 'object') continue;
    base.tables[tblName] = {
      primary_key_column: tblData.primary_key_column || 'id',
      active_rows: (Array.isArray(tblData.active_rows) ? tblData.active_rows : [])
        .map(normalizeRowEntry)
        .filter(Boolean)
        .slice(0, MAX_ROWS_PER_TABLE),
      excluded_rows: (Array.isArray(tblData.excluded_rows) ? tblData.excluded_rows : [])
        .map(normalizeExcludedEntry)
        .filter(Boolean)
        .slice(0, MAX_ROWS_PER_TABLE),
    };
  }
  base.links = Array.isArray(parsed?.links) ? parsed.links.slice(0, 200) : [];
  base.recent_committed_mutations = Array.isArray(parsed?.recent_committed_mutations)
    ? parsed.recent_committed_mutations
        .filter((c) => c && typeof c === 'object' && c.table_name)
        .slice(-MAX_RECENT_COMMITS)
    : [];
  if (parsed?.selected_sources && typeof parsed.selected_sources === 'object') {
    base.selected_sources = {
      tables: Array.isArray(parsed.selected_sources.tables)
        ? parsed.selected_sources.tables
        : [],
      document_ids: Array.isArray(parsed.selected_sources.document_ids)
        ? parsed.selected_sources.document_ids
        : [],
    };
  }
  return base;
}

async function loadWorkingSet(workspaceId, sessionId) {
  const cleanWs = String(workspaceId || '').trim();
  const cleanSession = String(sessionId || 'default').trim();
  if (!cleanWs) return createEmptyWorkingSet();

  const key = storeKey(cleanWs, cleanSession);
  try {
    const res = await query(
      `SELECT state FROM workspace_working_sets WHERE workspace_id = $1 AND session_id = $2 LIMIT 1;`,
      [cleanWs, cleanSession]
    );
    if (res?.rows?.[0]?.state) {
      const normalized = normalizeWorkingSetState(res.rows[0].state);
      FALLBACK_WORKING_SET_STORE.set(key, normalized);
      return normalized;
    }
  } catch {
    // Graceful fallback for non-live/mock pools
  }
  return normalizeWorkingSetState(FALLBACK_WORKING_SET_STORE.get(key));
}

async function saveWorkingSet(workspaceId, sessionId, state) {
  const cleanWs = String(workspaceId || '').trim();
  const cleanSession = String(sessionId || 'default').trim();
  if (!cleanWs) return state;

  const normalized = normalizeWorkingSetState(state);
  const key = storeKey(cleanWs, cleanSession);
  FALLBACK_WORKING_SET_STORE.set(key, normalized);

  try {
    await query(
      `INSERT INTO workspace_working_sets (workspace_id, session_id, state, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (workspace_id, session_id)
       DO UPDATE SET state = EXCLUDED.state, updated_at = NOW();`,
      [cleanWs, cleanSession, JSON.stringify(normalized)]
    );
  } catch {
    // In-memory store retains state on mock pools
  }
  return normalized;
}

function dedupeLinks(links = []) {
  const map = new Map();
  for (const link of links) {
    if (!link || !link.from_table || !link.from_id || !link.to_table || !link.to_id) continue;
    const key = `${link.from_table}:${link.from_id}->${link.to_table}:${link.to_id}`;
    if (!map.has(key)) {
      map.set(key, {
        from_table: String(link.from_table),
        from_id: String(link.from_id),
        to_table: String(link.to_table),
        to_id: String(link.to_id),
        via_column: String(link.via_column || ''),
      });
    }
  }
  return Array.from(map.values()).slice(0, 200);
}

/**
 * Updates the persisted multi-table working set using replace, narrow, or merge semantics.
 */
async function updateWorkingSet(
  workspaceId,
  sessionId,
  {
    mode = 'merge',
    tables = {},
    links = [],
    selectedSources = null,
    recentCommittedMutations = null,
  } = {}
) {
  const current = await loadWorkingSet(workspaceId, sessionId);
  const next = normalizeWorkingSetState(current);

  if (Array.isArray(recentCommittedMutations) && recentCommittedMutations.length > 0) {
    next.recent_committed_mutations = [
      ...next.recent_committed_mutations,
      ...recentCommittedMutations,
    ].slice(-MAX_RECENT_COMMITS);
  }

  if (selectedSources && typeof selectedSources === 'object') {
    next.selected_sources = {
      tables: Array.isArray(selectedSources.tables) ? selectedSources.tables : [],
      document_ids: Array.isArray(selectedSources.document_ids)
        ? selectedSources.document_ids
        : [],
    };
  }

  if (mode === 'replace') {
    next.tables = {};
    for (const [tblName, patch] of Object.entries(tables || {})) {
      if (!patch || typeof patch !== 'object') continue;
      next.tables[tblName] = {
        primary_key_column: patch.primary_key_column || 'id',
        active_rows: (Array.isArray(patch.active_rows) ? patch.active_rows : [])
          .map(normalizeRowEntry)
          .filter(Boolean)
          .slice(0, MAX_ROWS_PER_TABLE),
        excluded_rows: (Array.isArray(patch.excluded_rows) ? patch.excluded_rows : [])
          .map(normalizeExcludedEntry)
          .filter(Boolean)
          .slice(0, MAX_ROWS_PER_TABLE),
      };
    }
    next.links = dedupeLinks(links);
    return saveWorkingSet(workspaceId, sessionId, next);
  }

  for (const [tblName, patch] of Object.entries(tables || {})) {
    if (!patch || typeof patch !== 'object') continue;
    const prevTbl = next.tables[tblName] || {
      primary_key_column: patch.primary_key_column || 'id',
      active_rows: [],
      excluded_rows: [],
    };

    const excludedMap = new Map(prevTbl.excluded_rows.map((r) => [r.id, r]));
    const incomingExcluded = (Array.isArray(patch.excluded_rows) ? patch.excluded_rows : [])
      .map(normalizeExcludedEntry)
      .filter(Boolean);
    for (const ex of incomingExcluded) {
      excludedMap.set(ex.id, ex);
    }

    const incomingActive = (Array.isArray(patch.active_rows) ? patch.active_rows : [])
      .map(normalizeRowEntry)
      .filter(Boolean);

    let activeMap;
    if (mode === 'narrow') {
      if (incomingActive.length > 0) {
        activeMap = new Map();
        const prevActiveById = new Map(prevTbl.active_rows.map((r) => [r.id, r]));
        for (const a of incomingActive) {
          if (excludedMap.has(a.id)) continue;
          const prevEntry = prevActiveById.get(a.id);
          activeMap.set(a.id, {
            id: a.id,
            summary: Object.keys(a.summary).length > 0 ? a.summary : prevEntry?.summary || {},
          });
        }
      } else {
        activeMap = new Map(
          prevTbl.active_rows.filter((r) => !excludedMap.has(r.id)).map((r) => [r.id, r])
        );
      }
    } else {
      activeMap = new Map(prevTbl.active_rows.map((r) => [r.id, r]));
      for (const a of incomingActive) {
        // Explicit reactivation removes from excluded if not also in incomingExcluded
        if (!incomingExcluded.some((ex) => ex.id === a.id)) {
          excludedMap.delete(a.id);
        }
        activeMap.set(a.id, a);
      }
      for (const ex of incomingExcluded) {
        activeMap.delete(ex.id);
      }
    }

    next.tables[tblName] = {
      primary_key_column: patch.primary_key_column || prevTbl.primary_key_column || 'id',
      active_rows: Array.from(activeMap.values()).slice(0, MAX_ROWS_PER_TABLE),
      excluded_rows: Array.from(excludedMap.values()).slice(0, MAX_ROWS_PER_TABLE),
    };
  }

  next.links = dedupeLinks([...next.links, ...(Array.isArray(links) ? links : [])]);
  return saveWorkingSet(workspaceId, sessionId, next);
}

/**
 * Formats the working set into a dense, token-bounded prompt block.
 */
function formatWorkingSetForPrompt(workingSet, maxTokens = 400) {
  const ws = normalizeWorkingSetState(workingSet);
  const tableNames = Object.keys(ws.tables);
  const hasCommits = Array.isArray(ws.recent_committed_mutations) && ws.recent_committed_mutations.length > 0;
  if (tableNames.length === 0 && !hasCommits) return '';

  const lines = ['PINNED MULTI-TABLE WORKING SET:'];
  // Place Recent Committed Mutations FIRST so token trimming NEVER drops committed-state truth!
  if (Array.isArray(ws.recent_committed_mutations) && ws.recent_committed_mutations.length > 0) {
    const commitStr = ws.recent_committed_mutations
      .slice(-5)
      .map((c) => {
        const ids = Array.isArray(c.row_ids) ? c.row_ids.slice(0, 12).join(', ') : '';
        return `${c.table_name}(${c.operation}: [${ids}]${c.summary ? ` ${c.summary}` : ''})`;
      })
      .join('; ');
    lines.push(`- RECENT COMMITTED MUTATIONS (ground truth from prior turns): ${commitStr}`);
  }
  for (const tbl of tableNames) {
    const data = ws.tables[tbl];
    const activeIds = data.active_rows.map((r) => r.id).slice(0, 20);
    const activePreview = data.active_rows
      .slice(0, 8)
      .map((r) => {
        const s = Object.entries(r.summary || {})
          .map(([k, v]) => `${k}=${v}`)
          .join(',');
        return s ? `${r.id}(${s})` : r.id;
      })
      .join('; ');
    const exclPreview = data.excluded_rows
      .slice(0, 15)
      .map((r) => `${r.id}[${r.reason}]`)
      .join('; ');

    lines.push(
      `- Table ${tbl} (pk=${data.primary_key_column}): active=${data.active_rows.length} [${activeIds.length > 8 ? activeIds.join(', ') : activePreview || 'none'}]${
        data.excluded_rows.length > 0 ? ` | excluded=${data.excluded_rows.length} [${exclPreview}]` : ''
      }`
    );
  }
  if (ws.links.length > 0) {
    const linkStr = ws.links
      .slice(0, 15)
      .map((l) => `${l.from_table}:${l.from_id}->${l.to_table}:${l.to_id}`)
      .join('; ');
    lines.push(`- Links (${ws.links.length}): ${linkStr}`);
  }

  let output = lines.join('\n');
  while (estimateTokens(output) > maxTokens && lines.length > 2) {
    lines.pop();
    output = `${lines.join('\n')}\n...(truncated)`;
  }
  return output;
}

function buildWorkingSetSummary(workingSet, unselectedSourcesHint = null) {
  const ws = normalizeWorkingSetState(workingSet);
  const active_count_by_table = {};
  const excluded_count_by_table = {};
  for (const [tbl, data] of Object.entries(ws.tables)) {
    active_count_by_table[tbl] = data.active_rows.length;
    excluded_count_by_table[tbl] = data.excluded_rows.length;
  }
  const hasHint =
    unselectedSourcesHint &&
    ((Array.isArray(unselectedSourcesHint.tables) && unselectedSourcesHint.tables.length > 0) ||
      (Array.isArray(unselectedSourcesHint.documents) && unselectedSourcesHint.documents.length > 0));
  return {
    active_count_by_table,
    excluded_count_by_table,
    links_count: ws.links.length,
    ...(hasHint ? { unselected_sources_hint: unselectedSourcesHint } : {}),
  };
}

/**
 * Multi-table working-set safeguard:
 * Blocks silent mutation of excluded_rows unless allowExcludedOverride === true,
 * and ensures update/delete mutations on tables with an active working set target
 * an active row, a linked row, or a row freshly observed in the current turn.
 */
function validateMutationsAgainstWorkingSet(
  workingSet,
  mutations = [],
  observedRowKeysByTable = {},
  allowExcludedOverride = false
) {
  const ws = normalizeWorkingSetState(workingSet);
  const violations = [];

  for (const m of Array.isArray(mutations) ? mutations : []) {
    const op = String(m?.operation || 'update').toLowerCase();
    if (op === 'create') continue;

    const tbl = String(m?.table_name || '').trim();
    const wsTable = tbl ? ws.tables[tbl] : null;
    const rowId = extractCanonicalRowIdentifier(
      m?.row_identifier,
      wsTable?.primary_key_column || 'id'
    );
    if (!tbl || !rowId) continue;

    if (!wsTable) continue;

    const excludedEntry = wsTable.excluded_rows.find(
      (r) => r.id.toLowerCase() === rowId.toLowerCase()
    );
    if (excludedEntry && !allowExcludedOverride) {
      violations.push({
        code: 'EXCLUDED_ROW_BLOCKED',
        table_name: tbl,
        row_identifier: rowId,
        reason: excludedEntry.reason || 'Row is excluded in the current working set.',
      });
      continue;
    }

    if (wsTable.active_rows.length > 0) {
      const inActive = wsTable.active_rows.some(
        (r) => r.id.toLowerCase() === rowId.toLowerCase()
      );
      if (inActive) continue;

      if (excludedEntry && allowExcludedOverride) continue;

      const observedSet = observedRowKeysByTable?.[tbl] || observedRowKeysByTable?.[tbl.toLowerCase()];
      const inObserved =
        observedSet instanceof Set
          ? observedSet.has(rowId) || observedSet.has(rowId.toLowerCase())
          : Array.isArray(observedSet)
            ? observedSet.some((k) => String(k).toLowerCase() === rowId.toLowerCase())
            : false;
      if (inObserved) continue;

      const inLinks = ws.links.some((link) => {
        if (link.to_table === tbl && link.to_id.toLowerCase() === rowId.toLowerCase()) {
          const fromActive = ws.tables[link.from_table]?.active_rows || [];
          return fromActive.some((r) => r.id.toLowerCase() === link.from_id.toLowerCase());
        }
        if (link.from_table === tbl && link.from_id.toLowerCase() === rowId.toLowerCase()) {
          const toActive = ws.tables[link.to_table]?.active_rows || [];
          return toActive.some((r) => r.id.toLowerCase() === link.to_id.toLowerCase());
        }
        return false;
      });
      if (inLinks) continue;

      violations.push({
        code: 'OUT_OF_WORKING_SET',
        table_name: tbl,
        row_identifier: rowId,
        reason: 'Row is not in the active working set, linked rows, or current turn SQL observations.',
      });
    }
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

/**
 * Builds an explicit PK-anchoring SQL directive for Turn 2+ queries whenever the
 * working set has active rows, preventing silent pivoting to a different row batch.
 */
function buildAnchoredWorkingSetDirective(workingSet, maxIdsPerTable = 40) {
  const ws = normalizeWorkingSetState(workingSet);
  const lines = [];
  for (const [tbl, data] of Object.entries(ws.tables)) {
    const ids = (Array.isArray(data?.active_rows) ? data.active_rows : [])
      .map((r) => String(r?.id ?? '').trim())
      .filter(Boolean);
    if (ids.length === 0) continue;
    const pkCol = data.primary_key_column || 'id';
    const shown = ids.slice(0, maxIdsPerTable);
    const quoted = shown.map((id) => `'${id.replace(/'/g, "''")}'`).join(', ');
    const more = ids.length > maxIdsPerTable ? ` /* +${ids.length - maxIdsPerTable} more */` : '';
    lines.push(`- ${tbl} (pk=${pkCol}, count=${ids.length}): WHERE ${pkCol} IN (${quoted})${more}`);
  }
  if (lines.length === 0) return '';
  return [
    'ANCHORED WORKING-SET PKs (When acting strictly on the previously returned subset — e.g. "those rows", "the approved ones" — constrain SQL with WHERE <pk> IN (...). When the prompt specifies a broader table-wide condition — e.g. "all rows with zero overdue balance" — query ALL qualifying rows in PostgreSQL instead of over-restricting to prior subset):',
    ...lines,
  ].join('\n');
}

module.exports = {
  createEmptyWorkingSet,
  loadWorkingSet,
  saveWorkingSet,
  updateWorkingSet,
  formatWorkingSetForPrompt,
  buildAnchoredWorkingSetDirective,
  buildWorkingSetSummary,
  validateMutationsAgainstWorkingSet,
};
