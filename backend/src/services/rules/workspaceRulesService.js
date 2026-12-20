const { query } = require('../../../db');
const AppError = require('../../utils/AppError');
const { estimateTokens } = require('../llm/tokenBudgetService');
const { hybridSearchDocumentChunks } = require('../rag/crossRagService');
const { invalidateDocumentsCacheForBusiness } = require('../rag/documentIngestionService');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RULE_TITLE_STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'our',
  'my',
  'your',
  'per',
  'by',
  'from',
  'of',
  'for',
  'in',
  'on',
  'to',
  'with',
  'and',
  'or',
  'rule',
  'rules',
  'policy',
  'policies',
  'guideline',
  'guidelines',
  'sop',
  'document',
  'doc',
]);

function normalizeRuleSearchText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeRuleKeywords(text) {
  const normalized = normalizeRuleSearchText(text);
  if (!normalized) return [];
  const rawTokens = normalized.split(' ').filter(Boolean);
  const meaningful = rawTokens.filter((t) => t.length >= 2 && !RULE_TITLE_STOPWORDS.has(t));
  return meaningful.length > 0 ? meaningful : rawTokens;
}

function scoreTitleMatch(rule, queryStr) {
  const normQuery = normalizeRuleSearchText(queryStr);
  if (!normQuery) return 0;

  const candidates = [rule.title, rule.filename].filter(Boolean).map(normalizeRuleSearchText);
  let best = 0;

  const qTokens = tokenizeRuleKeywords(normQuery);

  for (const cand of candidates) {
    if (!cand) continue;
    if (cand === normQuery) return 100;
    if (cand.includes(normQuery)) {
      best = Math.max(best, 80);
    }

    if (qTokens.length > 0) {
      const cTokens = new Set(tokenizeRuleKeywords(cand));
      if (cTokens.size === 0) continue;

      let overlap = 0;
      for (const qt of qTokens) {
        if (cTokens.has(qt)) {
          overlap += 1;
        } else {
          for (const ct of cTokens) {
            if (ct.includes(qt) || qt.includes(ct)) {
              overlap += 0.75;
              break;
            }
          }
        }
      }
      if (overlap > 0) {
        const queryCoverage = overlap / qTokens.length;
        const candCoverage = overlap / cTokens.size;
        const score = Math.round((queryCoverage * 0.7 + candCoverage * 0.3) * 70);
        if (queryCoverage >= 0.5 || overlap >= 1) {
          best = Math.max(best, score);
        }
      }
    }
  }

  return best;
}

function formatRuleRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    title: row.title,
    rule_type: row.rule_type,
    content: row.content ?? null,
    doc_id: row.doc_id ?? null,
    is_active: Boolean(row.is_active),
    priority: Number.isFinite(Number(row.priority)) ? Number(row.priority) : 100,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    filename: row.filename ?? null,
    chunk_count: row.chunk_count !== null && row.chunk_count !== undefined ? Number(row.chunk_count) : null,
    doc_is_active:
      row.doc_is_active !== null && row.doc_is_active !== undefined ? Boolean(row.doc_is_active) : null,
  };
}

async function fetchEnrichedRuleById(workspaceId, ruleId) {
  const res = await query(
    `SELECT r.id, r.workspace_id, r.title, r.rule_type, r.content, r.doc_id,
            r.is_active, r.priority, r.created_at, r.updated_at,
            d.filename, d.chunk_count, d.is_active AS doc_is_active
     FROM workspace_rules r
     LEFT JOIN workspace_documents d
       ON d.doc_id = r.doc_id AND d.workspace_id = r.workspace_id
     WHERE r.workspace_id = $1 AND r.id = $2
     LIMIT 1;`,
    [workspaceId, ruleId]
  );
  return res.rows?.[0] ? formatRuleRow(res.rows[0]) : null;
}

async function syncDocumentIsRuleFlag(workspaceId, docId) {
  if (!workspaceId || !docId || !UUID_RE.test(String(docId))) return;
  const countRes = await query(
    `SELECT COUNT(*)::int AS cnt
     FROM workspace_rules
     WHERE workspace_id = $1 AND doc_id = $2 AND rule_type = 'document';`,
    [workspaceId, docId]
  );
  const hasRuleRef = Number(countRes.rows?.[0]?.cnt || 0) > 0;
  await query(
    `UPDATE workspace_documents
     SET is_rule = $3
     WHERE workspace_id = $1 AND doc_id = $2;`,
    [workspaceId, docId, hasRuleRef]
  );
  invalidateDocumentsCacheForBusiness(workspaceId);
}

/**
 * Lists rules for a workspace, joined with workspace_documents metadata for document rules.
 */
async function listWorkspaceRules(workspaceId, { activeOnly = false } = {}) {
  const cleanWs = String(workspaceId || '').trim();
  if (!cleanWs || !UUID_RE.test(cleanWs)) {
    throw new AppError('Valid workspaceId UUID is required.', 400);
  }

  const res = await query(
    `SELECT r.id, r.workspace_id, r.title, r.rule_type, r.content, r.doc_id,
            r.is_active, r.priority, r.created_at, r.updated_at,
            d.filename, d.chunk_count, d.is_active AS doc_is_active
     FROM workspace_rules r
     LEFT JOIN workspace_documents d
       ON d.doc_id = r.doc_id AND d.workspace_id = r.workspace_id
     WHERE r.workspace_id = $1
       AND ($2::boolean = false OR (r.is_active = true AND (r.rule_type = 'text' OR COALESCE(d.is_active, true) = true)))
     ORDER BY r.priority ASC, r.created_at ASC;`,
    [cleanWs, Boolean(activeOnly)]
  );

  return (res.rows || []).map(formatRuleRow);
}

/**
 * Ultra-compact index of active rules (~20-40 tokens total) for read-mode prompts.
 */
async function getRuleTitlesIndex(workspaceId) {
  const activeRules = await listWorkspaceRules(workspaceId, { activeOnly: true });
  return activeRules.map((rule) => ({
    id: rule.id,
    title: rule.title,
    rule_type: rule.rule_type,
    doc_id: rule.doc_id,
    filename: rule.filename,
  }));
}

/**
 * Resolves full active rule payloads by IDs, fuzzy title queries, or includeAllActive.
 * Text rules return verbatim content; document rules return full ordered text when <= 1200 tokens,
 * or doc-scoped Hybrid RRF chunks otherwise.
 */
async function fetchRulesByIdsOrTitles(
  workspaceId,
  { ruleIds = [], titleQueries = [], includeAllActive = false, searchQuery = '' } = {}
) {
  const cleanWs = String(workspaceId || '').trim();
  if (!cleanWs || !UUID_RE.test(cleanWs)) {
    throw new AppError('Valid workspaceId UUID is required.', 400);
  }

  const activeRules = await listWorkspaceRules(cleanWs, { activeOnly: true });
  if (activeRules.length === 0) return [];

  const requestedIdSet = new Set(
    (Array.isArray(ruleIds) ? ruleIds : [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const cleanTitleQueries = (Array.isArray(titleQueries) ? titleQueries : [])
    .map((q) => String(q || '').trim())
    .filter(Boolean);

  const matchedWithScore = [];
  for (const rule of activeRules) {
    if (includeAllActive) {
      matchedWithScore.push({ rule, score: 100 });
      continue;
    }

    if (requestedIdSet.has(String(rule.id).toLowerCase())) {
      matchedWithScore.push({ rule, score: 100 });
      continue;
    }

    let bestTitleScore = 0;
    for (const q of cleanTitleQueries) {
      bestTitleScore = Math.max(bestTitleScore, scoreTitleMatch(rule, q));
    }
    if (bestTitleScore >= 25) {
      matchedWithScore.push({ rule, score: bestTitleScore });
    }
  }

  if (matchedWithScore.length === 0) return [];

  matchedWithScore.sort((a, b) => {
    if (a.rule.priority !== b.rule.priority) return a.rule.priority - b.rule.priority;
    return b.score - a.score;
  });

  const hydrated = [];
  for (const { rule, score } of matchedWithScore) {
    if (rule.rule_type === 'text') {
      hydrated.push({
        ...rule,
        match_score: score,
        resolution_mode: 'verbatim_text',
        resolved_content: String(rule.content || ''),
        chunks: [],
      });
      continue;
    }

    // Document rule: load ordered active chunks first
    const chunkRes = await query(
      `SELECT chunk_id, doc_id, filename, page_number, chunk_index, section_title,
              locator, breadcrumb_header, raw_text, enriched_text, token_count
       FROM workspace_document_chunks
       WHERE workspace_id = $1 AND doc_id = $2 AND is_active = true
       ORDER BY page_number ASC, chunk_index ASC;`,
      [cleanWs, rule.doc_id]
    );
    const orderedChunks = chunkRes.rows || [];
    const totalTokens = orderedChunks.reduce(
      (sum, c) => sum + (Number(c.token_count) > 0 ? Number(c.token_count) : estimateTokens(c.raw_text || '')),
      0
    );

    if (totalTokens <= 1200) {
      const fullText = orderedChunks
        .map((c) => String(c.raw_text || '').trim())
        .filter(Boolean)
        .join('\n\n');
      hydrated.push({
        ...rule,
        match_score: score,
        resolution_mode: 'full_document',
        resolved_content: fullText || String(rule.content || ''),
        chunks: orderedChunks,
      });
      continue;
    }

    const effectiveQuery = [searchQuery, ...cleanTitleQueries, rule.title]
      .map((s) => String(s || '').trim())
      .filter(Boolean)
      .join(' ');
    const ragChunks = await hybridSearchDocumentChunks({
      workspaceId: cleanWs,
      query: effectiveQuery || rule.title,
      docIds: [rule.doc_id],
      topK: 6,
    });

    if (ragChunks.length > 0) {
      hydrated.push({
        ...rule,
        match_score: score,
        resolution_mode: 'hybrid_rag_scoped',
        resolved_content: ragChunks
          .map((c) => `[${c.locator || c.filename}] ${String(c.raw_text || '').trim()}`)
          .join('\n\n'),
        chunks: ragChunks,
      });
    } else {
      // Deterministic cap fallback if search returns nothing
      const capped = [];
      let accTokens = 0;
      for (const c of orderedChunks) {
        const t = Number(c.token_count) > 0 ? Number(c.token_count) : estimateTokens(c.raw_text || '');
        if (capped.length > 0 && accTokens + t > 1200) break;
        capped.push(c);
        accTokens += t;
      }
      hydrated.push({
        ...rule,
        match_score: score,
        resolution_mode: 'truncated_document_fallback',
        resolved_content: capped.map((c) => String(c.raw_text || '').trim()).join('\n\n'),
        chunks: capped,
      });
    }
  }

  return hydrated;
}

/**
 * Creates a new workspace rule (type: 'text' | 'document').
 */
async function createWorkspaceRule(
  workspaceId,
  { title, rule_type, content = null, doc_id = null, is_active = true, priority = 100 } = {}
) {
  const cleanWs = String(workspaceId || '').trim();
  if (!cleanWs || !UUID_RE.test(cleanWs)) {
    throw new AppError('Valid workspaceId UUID is required.', 400);
  }

  const cleanTitle = String(title || '').trim();
  if (!cleanTitle) {
    throw new AppError('Rule title is required.', 400);
  }

  const cleanType = String(rule_type || '').trim().toLowerCase();
  if (cleanType !== 'text' && cleanType !== 'document') {
    throw new AppError('rule_type must be either "text" or "document".', 400);
  }

  const cleanPriority = Number.isFinite(Number(priority)) ? Math.trunc(Number(priority)) : 100;
  const cleanIsActive = typeof is_active === 'boolean' ? is_active : true;
  let cleanContent = content !== null && content !== undefined ? String(content).trim() : null;
  let cleanDocId = doc_id ? String(doc_id).trim() : null;

  if (cleanType === 'text') {
    if (!cleanContent) {
      throw new AppError('Non-empty content is required for rule_type="text".', 400);
    }
    cleanDocId = null;
  } else {
    if (!cleanDocId || !UUID_RE.test(cleanDocId)) {
      throw new AppError('Valid doc_id UUID is required for rule_type="document".', 400);
    }
    const docCheck = await query(
      `SELECT doc_id FROM workspace_documents WHERE workspace_id = $1 AND doc_id = $2 LIMIT 1;`,
      [cleanWs, cleanDocId]
    );
    if (!docCheck.rows || docCheck.rows.length === 0) {
      throw new AppError('Referenced doc_id does not exist in this workspace.', 404);
    }
  }

  const insertRes = await query(
    `INSERT INTO workspace_rules (workspace_id, title, rule_type, content, doc_id, is_active, priority)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id;`,
    [cleanWs, cleanTitle, cleanType, cleanContent || null, cleanDocId, cleanIsActive, cleanPriority]
  );

  const createdId = insertRes.rows?.[0]?.id;
  if (cleanType === 'document' && cleanDocId) {
    await syncDocumentIsRuleFlag(cleanWs, cleanDocId);
  }

  return fetchEnrichedRuleById(cleanWs, createdId);
}

/**
 * Updates an existing workspace rule within the tenant boundary.
 */
async function updateWorkspaceRule(workspaceId, ruleId, patch = {}) {
  const cleanWs = String(workspaceId || '').trim();
  const cleanRuleId = String(ruleId || '').trim();
  if (!cleanWs || !UUID_RE.test(cleanWs)) {
    throw new AppError('Valid workspaceId UUID is required.', 400);
  }
  if (!cleanRuleId || !UUID_RE.test(cleanRuleId)) {
    throw new AppError('Valid ruleId UUID is required.', 400);
  }

  const existing = await fetchEnrichedRuleById(cleanWs, cleanRuleId);
  if (!existing) {
    throw new AppError('Workspace rule not found.', 404);
  }

  const nextTitle = patch.title !== undefined ? String(patch.title || '').trim() : existing.title;
  if (!nextTitle) {
    throw new AppError('Rule title cannot be empty.', 400);
  }

  const nextType =
    patch.rule_type !== undefined
      ? String(patch.rule_type || '').trim().toLowerCase()
      : existing.rule_type;
  if (nextType !== 'text' && nextType !== 'document') {
    throw new AppError('rule_type must be either "text" or "document".', 400);
  }

  const nextContent =
    patch.content !== undefined
      ? patch.content === null
        ? null
        : String(patch.content).trim()
      : existing.content;
  let nextDocId =
    patch.doc_id !== undefined
      ? patch.doc_id
        ? String(patch.doc_id).trim()
        : null
      : existing.doc_id;
  const nextIsActive =
    patch.is_active !== undefined ? Boolean(patch.is_active) : existing.is_active;
  const nextPriority =
    patch.priority !== undefined && Number.isFinite(Number(patch.priority))
      ? Math.trunc(Number(patch.priority))
      : existing.priority;

  if (nextType === 'text') {
    if (!nextContent) {
      throw new AppError('Non-empty content is required for rule_type="text".', 400);
    }
    nextDocId = null;
  } else {
    if (!nextDocId || !UUID_RE.test(nextDocId)) {
      throw new AppError('Valid doc_id UUID is required for rule_type="document".', 400);
    }
    const docCheck = await query(
      `SELECT doc_id FROM workspace_documents WHERE workspace_id = $1 AND doc_id = $2 LIMIT 1;`,
      [cleanWs, nextDocId]
    );
    if (!docCheck.rows || docCheck.rows.length === 0) {
      throw new AppError('Referenced doc_id does not exist in this workspace.', 404);
    }
  }

  await query(
    `UPDATE workspace_rules
     SET title = $3,
         rule_type = $4,
         content = $5,
         doc_id = $6,
         is_active = $7,
         priority = $8,
         updated_at = NOW()
     WHERE workspace_id = $1 AND id = $2;`,
    [cleanWs, cleanRuleId, nextTitle, nextType, nextContent || null, nextDocId, nextIsActive, nextPriority]
  );

  if (existing.doc_id && existing.doc_id !== nextDocId) {
    await syncDocumentIsRuleFlag(cleanWs, existing.doc_id);
  }
  if (nextType === 'document' && nextDocId) {
    await syncDocumentIsRuleFlag(cleanWs, nextDocId);
  }

  return fetchEnrichedRuleById(cleanWs, cleanRuleId);
}

/**
 * Deletes a workspace rule and reconciles workspace_documents.is_rule if unreferenced.
 */
async function deleteWorkspaceRule(workspaceId, ruleId) {
  const cleanWs = String(workspaceId || '').trim();
  const cleanRuleId = String(ruleId || '').trim();
  if (!cleanWs || !UUID_RE.test(cleanWs)) {
    throw new AppError('Valid workspaceId UUID is required.', 400);
  }
  if (!cleanRuleId || !UUID_RE.test(cleanRuleId)) {
    throw new AppError('Valid ruleId UUID is required.', 400);
  }

  const delRes = await query(
    `DELETE FROM workspace_rules
     WHERE workspace_id = $1 AND id = $2
     RETURNING id, title, rule_type, doc_id;`,
    [cleanWs, cleanRuleId]
  );

  const deleted = delRes.rows?.[0];
  if (!deleted) {
    throw new AppError('Workspace rule not found.', 404);
  }

  if (deleted.doc_id) {
    await syncDocumentIsRuleFlag(cleanWs, deleted.doc_id);
  }

  return {
    deleted: true,
    id: deleted.id,
    title: deleted.title,
    doc_id: deleted.doc_id || null,
  };
}

module.exports = {
  listWorkspaceRules,
  getRuleTitlesIndex,
  fetchRulesByIdsOrTitles,
  createWorkspaceRule,
  updateWorkspaceRule,
  deleteWorkspaceRule,
};
