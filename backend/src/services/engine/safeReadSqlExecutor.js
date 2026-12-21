const { Parser } = require('node-sql-parser');
const { withReadOnlyTransaction } = require('../../../db');
const AppError = require('../../utils/AppError');
const {
  discoverTableSchemaCached,
  quoteIdentifier,
} = require('../sheets/sheetSchemaService');
const { resolveRowIdentifier } = require('../rag/crossRagService');

const sqlParser = new Parser();

const FORBIDDEN_FUNCTIONS = new Set([
  'pg_sleep',
  'pg_sleep_for',
  'pg_sleep_until',
  'pg_read_file',
  'pg_read_binary_file',
  'pg_ls_dir',
  'pg_stat_file',
  'dblink',
  'dblink_exec',
  'dblink_connect',
  'lo_import',
  'lo_export',
  'set_config',
  'current_setting',
  'pg_terminate_backend',
  'pg_cancel_backend',
  'pg_reload_conf',
]);

const FORBIDDEN_SCHEMAS = new Set([
  'pg_catalog',
  'information_schema',
  'pg_toast',
]);

const FORBIDDEN_NODE_TYPES = new Set([
  'insert',
  'update',
  'delete',
  'drop',
  'alter',
  'truncate',
  'create',
  'grant',
  'revoke',
  'replace',
  'call',
  'do',
]);

function extractFunctionName(node) {
  if (!node) return '';
  if (typeof node.name === 'string') return node.name.toLowerCase();
  if (node.name && Array.isArray(node.name.name)) {
    const parts = node.name.name
      .map((p) => (typeof p === 'string' ? p : p?.value || ''))
      .filter(Boolean);
    return parts.join('.').toLowerCase();
  }
  if (node.name && typeof node.name.value === 'string') {
    return node.name.value.toLowerCase();
  }
  return '';
}

function extractCteName(cte) {
  if (!cte) return '';
  if (typeof cte.name === 'string') return cte.name.toLowerCase();
  if (cte.name && typeof cte.name.value === 'string') return cte.name.value.toLowerCase();
  return '';
}

function walkAst(node, cteNames, baseTables, seen = new WeakSet()) {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);

  if (Array.isArray(node)) {
    for (const item of node) {
      walkAst(item, cteNames, baseTables, seen);
    }
    return;
  }

  const nodeType = typeof node.type === 'string' ? node.type.toLowerCase() : '';
  if (FORBIDDEN_NODE_TYPES.has(nodeType)) {
    throw new AppError(`Disallowed SQL operation "${nodeType}" in read-only query.`, 400);
  }

  if (nodeType === 'select' && node.into && node.into.expr) {
    throw new AppError('SELECT INTO is disallowed in read-only queries.', 400);
  }

  if (nodeType === 'function' || nodeType === 'aggr_func') {
    const fnName = extractFunctionName(node);
    const shortName = fnName.includes('.') ? fnName.split('.').pop() : fnName;
    if (FORBIDDEN_FUNCTIONS.has(fnName) || FORBIDDEN_FUNCTIONS.has(shortName)) {
      throw new AppError(`Disallowed SQL function "${fnName}" in read-only query.`, 400);
    }
  }

  // Register CTE aliases before walking their bodies and main query
  if (Array.isArray(node.with)) {
    for (const cte of node.with) {
      const cteName = extractCteName(cte);
      const cteStmt = cte?.stmt?.ast || cte?.stmt;
      const cteType = String(cteStmt?.type || '').toLowerCase();
      if (cteType && cteType !== 'select') {
        throw new AppError(`Data-modifying CTE ("${cteType}") is disallowed in read-only query.`, 400);
      }
      if (cteName) cteNames.add(cteName);
      if (cteStmt) walkAst(cteStmt, cteNames, baseTables, seen);
    }
  }

  // Inspect FROM / JOIN table references
  if (Array.isArray(node.from)) {
    for (const item of node.from) {
      if (!item || typeof item !== 'object') continue;
      if (item.db && FORBIDDEN_SCHEMAS.has(String(item.db).toLowerCase())) {
        throw new AppError(`Access to system schema "${item.db}" is disallowed.`, 400);
      }
      if (typeof item.table === 'string' && item.table.trim()) {
        const cleanTbl = item.table.trim();
        const lowerTbl = cleanTbl.toLowerCase();
        if (FORBIDDEN_SCHEMAS.has(lowerTbl)) {
          throw new AppError(`Access to system table "${cleanTbl}" is disallowed.`, 400);
        }
        if (!cteNames.has(lowerTbl)) {
          baseTables.add(cleanTbl);
        }
      }
      if (item.expr) walkAst(item.expr, cteNames, baseTables, seen);
      if (item.on) walkAst(item.on, cteNames, baseTables, seen);
    }
  }

  for (const [key, val] of Object.entries(node)) {
    if (key === 'with' || key === 'from') continue;
    if (val && typeof val === 'object') {
      walkAst(val, cteNames, baseTables, seen);
    }
  }
}

function validateAndExtractAst(rawSql) {
  const cleanedSql = String(rawSql || '').trim().replace(/;+\s*$/, '').trim();
  if (!cleanedSql) {
    throw new AppError('SQL query cannot be empty.', 400);
  }

  // Belt-and-suspenders quick checks before AST parsing
  if (/\b(?:pg_catalog|information_schema|pg_toast)\s*\./i.test(cleanedSql)) {
    throw new AppError('Access to PostgreSQL system catalogs is disallowed.', 400);
  }
  if (/\b(?:pg_sleep|pg_read_file|pg_read_binary_file|dblink|lo_import|lo_export|set_config|current_setting)\s*\(/i.test(cleanedSql)) {
    throw new AppError('Disallowed PostgreSQL administrative or sleep function detected.', 400);
  }

  let ast;
  try {
    ast = sqlParser.astify(cleanedSql, { database: 'postgresql' });
  } catch (err) {
    throw new AppError(`Invalid PostgreSQL SELECT query: ${err.message}`, 400);
  }

  const stmts = Array.isArray(ast) ? ast : [ast];
  if (stmts.length !== 1) {
    throw new AppError('Only a single SELECT statement is allowed.', 400);
  }
  const root = stmts[0];
  if (!root || String(root.type || '').toLowerCase() !== 'select') {
    throw new AppError(`Only SELECT statements are allowed, received "${root?.type || 'unknown'}".`, 400);
  }

  const cteNames = new Set();
  const baseTables = new Set();
  walkAst(root, cteNames, baseTables);

  return {
    cleanedSql,
    root,
    cteNames,
    referencedTables: Array.from(baseTables),
  };
}

function enforceRowLimit(sqlText, rootAst, maxRows) {
  const safeMax = Math.max(1, Math.min(1000, Math.trunc(Number(maxRows) || 200)));
  const limitValArr = rootAst?.limit?.value;
  if (Array.isArray(limitValArr) && limitValArr.length > 0) {
    const firstLimit = Number(limitValArr[0]?.value);
    if (Number.isFinite(firstLimit) && firstLimit <= safeMax && firstLimit >= 0) {
      return sqlText;
    }
    if (Number.isFinite(firstLimit) && firstLimit > safeMax) {
      return sqlText.replace(/\bLIMIT\s+\d+\b(?![\s\S]*\bLIMIT\s+\d+\b)/i, `LIMIT ${safeMax}`);
    }
    return sqlText;
  }
  return `${sqlText}\nLIMIT ${safeMax}`;
}

/**
 * Dynamically wraps unquoted mixed-case PostgreSQL column identifiers (e.g., `Batch_Code`,
 * `Order_ID`) in double quotes while skipping string literals, already-quoted identifiers,
 * and SQL comments. 100% schema-driven via `information_schema` / metadata.
 */
function autoQuoteMixedCaseColumns(sqlText, mixedCaseMap) {
  if (!sqlText || !mixedCaseMap || mixedCaseMap.size === 0) return sqlText;
  let out = '';
  let i = 0;
  const len = sqlText.length;

  while (i < len) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];

    // Single-quoted string literal (respect escaped '')
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (sqlText[j] === "'" && sqlText[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (sqlText[j] === "'") {
          j += 1;
          break;
        }
        j += 1;
      }
      out += sqlText.slice(i, j);
      i = j;
      continue;
    }

    // Already double-quoted identifier
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (sqlText[j] === '"' && sqlText[j + 1] === '"') {
          j += 2;
          continue;
        }
        if (sqlText[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      out += sqlText.slice(i, j);
      i = j;
      continue;
    }

    // Line comment --
    if (ch === '-' && next === '-') {
      const nl = sqlText.indexOf('\n', i + 2);
      const end = nl === -1 ? len : nl + 1;
      out += sqlText.slice(i, end);
      i = end;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && next === '*') {
      const close = sqlText.indexOf('*/', i + 2);
      const end = close === -1 ? len : close + 2;
      out += sqlText.slice(i, end);
      i = end;
      continue;
    }

    // Identifier token
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(sqlText[j])) j += 1;
      const ident = sqlText.slice(i, j);
      const exact = mixedCaseMap.get(ident.toLowerCase());
      // Do not rewrite SQL function calls (followed by '(')
      let k = j;
      while (k < len && /\s/.test(sqlText[k])) k += 1;
      const isFunctionCall = sqlText[k] === '(';
      out += exact && !isFunctionCall ? `"${exact}"` : ident;
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function wrapSqlWithTenantCtes(cleanedSql, rootAst, canonicalTables, tenantPredicatesByTable, maxRows) {
  const limitedSql = enforceRowLimit(cleanedSql, rootAst, maxRows);
  if (canonicalTables.length === 0) return limitedSql;

  const cteDefs = canonicalTables.map(
    (tbl) =>
      `${quoteIdentifier(tbl)} AS (SELECT * FROM ${quoteIdentifier(tbl)} WHERE ${tenantPredicatesByTable.get(tbl)})`
  );

  const withMatch = limitedSql.match(/^\s*WITH\s+(RECURSIVE\s+)?/i);
  if (withMatch) {
    const hasRecursive = Boolean(withMatch[1]);
    const rest = limitedSql.slice(withMatch[0].length);
    return `WITH ${hasRecursive ? 'RECURSIVE ' : ''}${cteDefs.join(', ')},\n${rest}`;
  }

  return `WITH ${cteDefs.join(',\n')}\n${limitedSql}`;
}

async function resolveTenantPredicate(clientOrSchemaFn, tableName, businessId) {
  const schema = await discoverTableSchemaCached(tableName, businessId).catch(() => null);
  const cols = schema?.columns || {};
  const colNames = new Set(Object.keys(cols).map((c) => c.toLowerCase()));

  let hasBusinessId = colNames.has('business_id');
  let hasWorkspaceId = colNames.has('workspace_id');

  // If schema discovery did not report system columns, confirm directly via information_schema
  if (!hasBusinessId && !hasWorkspaceId && clientOrSchemaFn) {
    const res = await clientOrSchemaFn.query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = $1
         AND column_name IN ('business_id', 'workspace_id');`,
      [tableName]
    );
    for (const row of res.rows || []) {
      const name = String(row.column_name || '').toLowerCase();
      if (name === 'business_id') hasBusinessId = true;
      if (name === 'workspace_id') hasWorkspaceId = true;
    }
  }

  if (hasBusinessId && hasWorkspaceId) {
    return { predicate: `(business_id = $1 OR workspace_id = $1)`, schema };
  }
  if (hasBusinessId) {
    return { predicate: `business_id = $1`, schema };
  }
  if (hasWorkspaceId) {
    return { predicate: `workspace_id = $1`, schema };
  }
  throw new AppError(
    `Table "${tableName}" does not support tenant isolation (missing business_id/workspace_id).`,
    400
  );
}

const SCHEMA_ERROR_CODES = new Set(['42703', '42P01', '42883']);

function buildSchemaDiagnostics(tableMetadataList = [], filterTables = null) {
  const filterSet = Array.isArray(filterTables) && filterTables.length > 0
    ? new Set(filterTables.map((t) => String(t).toLowerCase()))
    : null;
  const skipCols = new Set(['business_id', 'workspace_id', 'created_at', 'updated_at', 'images', 'description', 'notes']);
  return (Array.isArray(tableMetadataList) ? tableMetadataList : [])
    .filter((t) => t?.table_name && (!filterSet || filterSet.has(String(t.table_name).toLowerCase())))
    .map((t) => {
      const columns = (Array.isArray(t.columns_profile) ? t.columns_profile : [])
        .map((c) => c.column_name)
        .filter((c) => c && !skipCols.has(c.toLowerCase()));
      const rawSample = Array.isArray(t.sample_rows) && t.sample_rows[0] ? t.sample_rows[0] : null;
      const sample = {};
      if (rawSample) {
        for (const col of columns) {
          const v = rawSample[col];
          if (v === null || v === undefined) continue;
          const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
          sample[col] = s.length > 40 ? `${s.slice(0, 37)}...` : s;
        }
      }
      return { table: t.table_name, columns, sample };
    });
}

/**
 * Validates a PostgreSQL SELECT query via AST, wraps every base table in a
 * tenant-scoped CTE, and executes inside a read-only transaction with timeout.
 *
 * @param {{
 *   businessId: string,
 *   sql: string,
 *   allowedTables?: string[],
 *   workspaceTables?: string[],
 *   tableMetadataList?: Array<object>,
 *   maxRows?: number,
 *   statementTimeoutMs?: number,
 * }} params
 */
async function executeSafeReadSql({
  businessId,
  sql,
  allowedTables = [],
  workspaceTables = [],
  tableMetadataList = [],
  maxRows = 200,
  statementTimeoutMs = 5000,
}) {
  if (!businessId || !String(businessId).trim()) {
    throw new AppError('businessId is required for safe SQL execution.', 400);
  }

  const { cleanedSql, root, referencedTables } = validateAndExtractAst(sql);

  const allowedMap = new Map();
  for (const tbl of Array.isArray(allowedTables) ? allowedTables : []) {
    const clean = String(tbl || '').trim();
    if (clean) allowedMap.set(clean.toLowerCase(), clean);
  }

  const workspaceMap = new Map(allowedMap);
  for (const tbl of Array.isArray(workspaceTables) ? workspaceTables : []) {
    const clean = String(tbl || '').trim();
    if (clean && !workspaceMap.has(clean.toLowerCase())) {
      workspaceMap.set(clean.toLowerCase(), clean);
    }
  }

  const canonicalTables = [];
  const seenCanon = new Set();
  for (const refTbl of referencedTables) {
    const lower = refTbl.toLowerCase();
    if (!allowedMap.has(lower)) {
      if (workspaceMap.has(lower)) {
        const canonicalName = workspaceMap.get(lower);
        return {
          ok: false,
          code: 'UNSELECTED_TABLE',
          table_name: canonicalName,
          message: `Table "${canonicalName}" exists in this workspace but is not currently selected in selected_sources.`,
          rows: [],
          rowCount: 0,
          tablesUsed: [],
          citations: [],
          highlightedRows: [],
        };
      }
      throw new AppError(`Table "${refTbl}" is not accessible in this workspace.`, 400);
    }
    const canon = allowedMap.get(lower);
    if (!seenCanon.has(canon)) {
      seenCanon.add(canon);
      canonicalTables.push(canon);
    }
  }

  const safeMax = Math.max(1, Math.min(1000, Math.trunc(Number(maxRows) || 200)));
  let executedSql = '';
  const schemasByTable = new Map();

  let rows = [];
  try {
    rows = await withReadOnlyTransaction(
      async (client) => {
        const tenantPredicates = new Map();
        const mixedCaseMap = new Map();
        for (const tbl of canonicalTables) {
          const { predicate, schema } = await resolveTenantPredicate(client, tbl, businessId);
          tenantPredicates.set(tbl, predicate);
          if (schema) schemasByTable.set(tbl, schema);
          for (const colName of Object.keys(schema?.columns || {})) {
            if (/[A-Z]/.test(colName)) {
              mixedCaseMap.set(colName.toLowerCase(), colName);
            }
          }
        }
        // Also populate mixed-case columns directly from tableMetadataList / information_schema if missing
        for (const meta of Array.isArray(tableMetadataList) ? tableMetadataList : []) {
          if (!canonicalTables.includes(meta?.table_name)) continue;
          for (const c of Array.isArray(meta?.columns_profile) ? meta.columns_profile : []) {
            if (c?.column_name && /[A-Z]/.test(c.column_name)) {
              mixedCaseMap.set(c.column_name.toLowerCase(), c.column_name);
            }
          }
        }
        if (mixedCaseMap.size === 0 && canonicalTables.length > 0) {
          const colRes = await client.query(
            `SELECT column_name FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = ANY($1::text[]);`,
            [canonicalTables]
          ).catch(() => ({ rows: [] }));
          for (const r of colRes?.rows || []) {
            if (r?.column_name && /[A-Z]/.test(r.column_name)) {
              mixedCaseMap.set(r.column_name.toLowerCase(), r.column_name);
            }
          }
        }

        const quotedSql = autoQuoteMixedCaseColumns(cleanedSql, mixedCaseMap);
        executedSql = wrapSqlWithTenantCtes(
          quotedSql,
          root,
          canonicalTables,
          tenantPredicates,
          safeMax
        );
        const res = await client.query(executedSql, [businessId]);
        return Array.isArray(res.rows) ? res.rows.slice(0, safeMax) : [];
      },
      { statementTimeoutMs }
    );
  } catch (err) {
    if (err && SCHEMA_ERROR_CODES.has(String(err.code || ''))) {
      return {
        ok: false,
        code: 'SQL_SCHEMA_ERROR',
        pg_code: String(err.code),
        error: err.message,
        schema_diagnostics: buildSchemaDiagnostics(tableMetadataList),
        rows: [],
        rowCount: 0,
        tablesUsed: canonicalTables,
        citations: [],
        highlightedRows: [],
      };
    }
    throw err;
  }

  const primaryTable = canonicalTables[0] || null;
  const primarySchema = primaryTable ? schemasByTable.get(primaryTable) || null : null;
  const metaByTable = new Map(
    (Array.isArray(tableMetadataList) ? tableMetadataList : [])
      .filter((t) => t?.table_name)
      .map((t) => [String(t.table_name).toLowerCase(), t])
  );

  const pickProjectedPk = (row, tbl) => {
    if (!row || typeof row !== 'object' || !tbl) return '';
    const meta = metaByTable.get(String(tbl).toLowerCase());
    const pkCol = meta?.primary_key_column || schemasByTable.get(tbl)?.primaryKey || 'id';
    const singular = tbl.endsWith('s') && tbl.length > 2 ? tbl.slice(0, -1) : tbl;
    const candidates = [`${tbl}_${pkCol}`, `${tbl}.${pkCol}`, `${singular}_${pkCol}`, pkCol];
    for (const c of candidates) {
      const val = row[c];
      if (val !== undefined && val !== null && String(val).trim() !== '') {
        return String(val).trim();
      }
    }
    const lowerPk = String(pkCol).toLowerCase();
    for (const [k, v] of Object.entries(row)) {
      if (v === undefined || v === null || String(v).trim() === '') continue;
      const lk = k.toLowerCase();
      if (lk === lowerPk || (lowerPk !== 'id' && lk.endsWith(`_${lowerPk}`))) {
        return String(v).trim();
      }
    }
    return '';
  };

  const citations = canonicalTables.map((tbl) => ({
    source_type: 'table',
    source_name: tbl,
    locator: `${tbl} (${rows.length} row${rows.length === 1 ? '' : 's'})`,
    excerpt:
      rows.length > 0
        ? JSON.stringify(rows[0]).slice(0, 180)
        : `0 rows returned from ${tbl}`,
    source_id: tbl,
  }));

  const highlightedRows = primaryTable
    ? rows.slice(0, 100).map((row, idx) => {
        const metaPk = pickProjectedPk(row, primaryTable);
        const resolved = metaPk || String(resolveRowIdentifier(row, idx + 1, primarySchema));
        return {
          table_name: primaryTable,
          row_identifier: resolved,
          row_data: row,
        };
      })
    : [];

  let missingPkWarning = null;
  if (rows.length > 0) {
    const missingPks = [];
    for (const tbl of canonicalTables) {
      const meta = metaByTable.get(String(tbl).toLowerCase());
      const pkCol = meta?.primary_key_column || schemasByTable.get(tbl)?.primaryKey || 'id';
      const found = pickProjectedPk(rows[0], tbl);
      if (!found && pkCol) {
        missingPks.push(`${tbl}.${pkCol}`);
      }
    }
    const hasGenericRowLabel = highlightedRows.some((h) => /^Row \d+$/i.test(h.row_identifier));
    if (missingPks.length > 0 || hasGenericRowLabel) {
      missingPkWarning =
        missingPks.length > 0
          ? `Missing PK column(s) in SELECT: ${missingPks.join(', ')} — include them in SELECT for accurate row linking and updates.`
          : 'Query returned generic Row N labels — include primary key columns in SELECT.';
    }
  }

  return {
    ok: true,
    rows,
    rowCount: rows.length,
    tablesUsed: canonicalTables,
    citations,
    highlightedRows,
    executedSql,
    ...(missingPkWarning ? { missing_pk_warning: missingPkWarning } : {}),
    ...(canonicalTables.length >= 2 && rows.length === 0
      ? { zero_row_join_hint: buildSchemaDiagnostics(tableMetadataList, canonicalTables) }
      : {}),
  };
}

module.exports = {
  executeSafeReadSql,
  validateAndExtractAst,
  autoQuoteMixedCaseColumns,
};
