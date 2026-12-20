const { query } = require('../../../db');
const {
  discoverTableSchema,
  normalizeEntityName,
  quoteIdentifier,
} = require('../sheets/sheetSchemaService');
const {
  getCandidateSheetSchemas,
} = require('./contextRetrievalService');
const {
  listDocumentsForBusiness,
} = require('./documentIngestionService');
const {
  listWorkspaceTableMetadataCached,
} = require('../sheets/workspaceTableMetadataService');

const SYSTEM_TABLES = new Set([
  'businesses',
  'workspaces',
  'users',
  'context_entries',
  'customers',
  'conversations',
  'messages',
  'announcements',
  'announcement_deliveries',
  'announcement_recipients',
  'schema_migrations',
  'sheet_pending_modifications',
  'workspace_documents',
  'workspace_document_chunks',
  'workspace_table_metadata',
  'workspace_turn_memory',
  'socratic_workflows',
  'google_auth_tokens',
  'google_sheet_sync_metadata',
  'workspace_contacts',
  'sheet_Active_Metadata',
  'sheet_active_metadata',
]);

/**
 * Dynamically classifies the semantic role of each column in a table schema
 * using column name tokens and sample values (100% schema-agnostic).
 *
 * @param {object} schema
 * @param {Array<object>} sampleRows
 * @returns {object}
 */
function classifyTableColumns(schema, sampleRows = []) {
  const cols = schema && schema.columns ? Object.values(schema.columns) : [];
  const roles = {
    identifierCol: null,
    emailCol: null,
    customerNameCol: null,
    statusCol: null,
    durationOrDelayCol: null,
    voucherOrDiscountFlagCol: null,
    discountNumericCol: null,
    subtotalCol: null,
    totalAmountCol: null,
    unitPriceCol: null,
    locationOrHubCols: [],
    itemNameCol: null,
    itemCodeCol: null,
    allColumns: [],
  };

  for (const colDef of cols) {
    const exactName = colDef.exactName || colDef.name;
    if (!exactName) continue;
    const lower = exactName.toLowerCase();
    if (
      [
        'id',
        'business_id',
        'workspace_id',
        'user_id',
        'workspace_document_id',
        '_google_row_index',
        'created_at',
        'updated_at',
      ].includes(lower)
    ) {
      continue;
    }

    roles.allColumns.push({
      exactName,
      lower,
      type: colDef.type || 'string',
    });

    if (
      !roles.identifierCol &&
      /(?:^|_)(?:order_id|id|code|sku|reference|ref|ticket_id|invoice_id)(?:$|_)/i.test(
        lower
      )
    ) {
      roles.identifierCol = exactName;
    }

    if (!roles.emailCol && /email|e_mail|mail/i.test(lower)) {
      roles.emailCol = exactName;
    }

    if (
      !roles.customerNameCol &&
      /(?:customer|client|recipient|buyer|user|guest).*(?:name)|^(?:customer|full_name|recipient)$/i.test(
        lower
      )
    ) {
      roles.customerNameCol = exactName;
    }

    if (!roles.statusCol && /status|state|stage|phase|condition/i.test(lower)) {
      roles.statusCol = exactName;
    }

    if (
      !roles.durationOrDelayCol &&
      /delay|hour|duration|elapsed|wait|late|overdue|days|lead_time/i.test(
        lower
      ) &&
      (colDef.type === 'number' || colDef.type === 'integer')
    ) {
      roles.durationOrDelayCol = exactName;
    }

    if (
      !roles.voucherOrDiscountFlagCol &&
      /voucher|coupon|credit|compensated|issued|promo|sla_voucher|discount/i.test(
        lower
      ) &&
      colDef.type === 'boolean'
    ) {
      roles.voucherOrDiscountFlagCol = exactName;
    }

    if (
      !roles.discountNumericCol &&
      /discount|voucher|credit|rebate|deduction/i.test(lower) &&
      (colDef.type === 'number' || colDef.type === 'integer')
    ) {
      roles.discountNumericCol = exactName;
    }

    if (!roles.subtotalCol && /subtotal|sub_total|merchandise|net_amount/i.test(lower)) {
      roles.subtotalCol = exactName;
    }

    if (
      !roles.totalAmountCol &&
      /(?:^|_)(?:total|total_amount|grand_total|amount|order_total)(?:$|_)/i.test(
        lower
      ) &&
      !/subtotal/i.test(lower)
    ) {
      roles.totalAmountCol = exactName;
    }

    if (!roles.unitPriceCol && /(?:^|_)(?:price|unit_price|rate|cost)(?:$|_)/i.test(lower)) {
      roles.unitPriceCol = exactName;
    }

    if (/hub|city|location|warehouse|depot|region|branch|port|zone/i.test(lower)) {
      roles.locationOrHubCols.push(exactName);
    }

    if (
      !roles.itemNameCol &&
      /(?:item|product|service|good).*(?:name|title)|^(?:name|title|product)$/i.test(
        lower
      )
    ) {
      roles.itemNameCol = exactName;
    }

    if (!roles.itemCodeCol && /sku|item_code|product_code|model|part_no/i.test(lower)) {
      roles.itemCodeCol = exactName;
    }
  }

  // Fallback email detection from sample values if column name was non-standard
  if (!roles.emailCol && sampleRows.length > 0) {
    for (const col of roles.allColumns) {
      const hasEmail = sampleRows.some((r) =>
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(r[col.exactName] ?? '').trim())
      );
      if (hasEmail) {
        roles.emailCol = col.exactName;
        break;
      }
    }
  }

  return roles;
}

/**
 * Step 1: Dynamically discovers all active database tables and indexed unstructured documents
 * for the given workspace / business.
 *
 * @param {string} businessId
 * @param {object} [options]
 * @param {string} [options.targetEntity]
 * @param {boolean} [options.includeRows=true]
 * @returns {Promise<{ tables: Array<object>, documents: Array<object> }>}
 */
async function discoverWorkspaceSources(businessId, options = {}) {
  const allTableMetadata = Array.isArray(options.prefetchedMetadata)
    ? options.prefetchedMetadata
    : await listWorkspaceTableMetadataCached(businessId);
  const requestedTargets = (Array.isArray(options.targetEntities) ? options.targetEntities : [])
    .map((name) => normalizeEntityName(String(name || '').replace(/\.(csv|xlsx?|tsv)$/i, '')))
    .filter(Boolean);
  let tableMetadata =
    requestedTargets.length > 0
      ? allTableMetadata.filter((metadata) =>
          requestedTargets.includes(normalizeEntityName(metadata.table_name))
        )
      : allTableMetadata;
  if (allTableMetadata.length > 0 && tableMetadata.length === 0) {
    tableMetadata = allTableMetadata;
  }
  const candidateSchemas = [];
  if (tableMetadata.length > 0) {
    const resolvedSchemas = await Promise.all(
      tableMetadata.map(async (metadata) => {
        const schema = await discoverTableSchema(metadata.table_name, businessId, {
          useCache: true,
          prefetchedMetadata: metadata,
          skipSampleQuery: true,
        });
        if (!schema) return null;
        const representativeValues = {};
        for (const column of metadata.columns_profile || []) {
          if (column.semantic_role === 'email') continue;
          if (
            Array.isArray(column.categorical_values) &&
            column.categorical_values.length > 0
          ) {
            representativeValues[column.column_name] = column.categorical_values.slice(0, 25);
          }
        }
        return {
          ...schema,
          representativeValues: {
            ...(schema.representativeValues || {}),
            ...representativeValues,
          },
          workspaceMetadata: metadata,
        };
      })
    );
    for (const schema of resolvedSchemas) {
      if (schema) candidateSchemas.push(schema);
    }
  } else {
    candidateSchemas.push(...(await getCandidateSheetSchemas(businessId)));
  }
  const schemaMap = new Map();

  for (const s of candidateSchemas) {
    if (s && s.tableName) {
      schemaMap.set(s.tableName.toLowerCase(), s);
    }
  }

  if (options.targetEntity) {
    const normTarget = normalizeEntityName(options.targetEntity);
    if (!schemaMap.has(normTarget)) {
      try {
        const discovered = await discoverTableSchema(normTarget, businessId);
        if (discovered && discovered.tableName) {
          schemaMap.set(discovered.tableName.toLowerCase(), discovered);
        }
      } catch {
        // Ignore if target entity does not exist yet
      }
    }
  }

  // Before the metadata catalog is populated, discover legacy dynamic CSV tables.
  if (tableMetadata.length === 0) {
    try {
      const pgTablesRes = await query(
      `
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_type = 'BASE TABLE'
        ORDER BY table_name ASC;
      `
      );
      for (const row of pgTablesRes.rows || []) {
        const tName = String(row.table_name || '').trim();
        const lower = tName.toLowerCase();
        if (!tName || SYSTEM_TABLES.has(lower) || schemaMap.has(lower)) {
          continue;
        }
        try {
          const discovered = await discoverTableSchema(tName, businessId);
          if (discovered && discovered.tableName) {
            schemaMap.set(lower, discovered);
          }
        } catch {
          // Ignore non-sheet tables
        }
      }
    } catch {
      // Fallback if mock DB pool is active
    }
  }

  const tables = [];
  let emptyTargetFallback = null;
  const normRequestedTarget = options.targetEntity
    ? normalizeEntityName(options.targetEntity).toLowerCase()
    : null;

  for (const [lowerKey, schema] of schemaMap.entries()) {
    const metadata = tableMetadata.find(
      (item) => String(item.table_name).toLowerCase() === lowerKey
    ) || schema.workspaceMetadata || null;
    const businessIdColumn = Object.values(schema.columns || {}).find(
      (column) => String(column.exactName || '').toLowerCase() === 'business_id'
    );
    const workspaceIdColumn = Object.values(schema.columns || {}).find(
      (column) => String(column.exactName || '').toLowerCase() === 'workspace_id'
    );
    if (!businessIdColumn && !workspaceIdColumn) {
      continue;
    }

    let rows = [];
    let rowCount = metadata ? Number(metadata.row_count) : 0;
    if (options.includeRows === false) {
      rows = metadata && Array.isArray(metadata.sample_rows)
        ? metadata.sample_rows
        : [];
      if (!metadata) {
        const tenantColumns = [businessIdColumn, workspaceIdColumn].filter(Boolean);
        const whereClause =
          tenantColumns.length === 2
            ? `(${quoteIdentifier(tenantColumns[0].exactName)} = $1 OR ${quoteIdentifier(tenantColumns[1].exactName)} = $1)`
            : `${quoteIdentifier(tenantColumns[0].exactName)} = $1`;
        const countResult = await query(
          `SELECT COUNT(*)::bigint AS row_count FROM ${quoteIdentifier(schema.tableName)} WHERE ${whereClause};`,
          [businessId]
        );
        rowCount = Number(countResult.rows?.[0]?.row_count || 0);
      }
    } else {
      try {
      const bizColSql = businessIdColumn
        ? businessIdColumn.exactName === 'business_id'
          ? 'business_id'
          : quoteIdentifier(businessIdColumn.exactName)
        : null;
      const wsColSql = workspaceIdColumn
        ? workspaceIdColumn.exactName === 'workspace_id'
          ? 'workspace_id'
          : quoteIdentifier(workspaceIdColumn.exactName)
        : null;
      const wsWhereClause =
        bizColSql && wsColSql
          ? `(${bizColSql} = $1 OR ${wsColSql} = $1)`
          : bizColSql
            ? `${bizColSql} = $1`
            : `${wsColSql} = $1`;
      const idColDef = schema.columns?.id;
      const orderSql = idColDef
        ? ` ORDER BY ${
            idColDef.exactName === 'id' ? 'id' : quoteIdentifier(idColDef.exactName)
          } ASC`
        : '';
      const res = await query(
        `SELECT * FROM ${quoteIdentifier(schema.tableName)} WHERE ${wsWhereClause}${orderSql} LIMIT 500;`,
        [businessId]
      );
      rows = res && Array.isArray(res.rows) ? res.rows : [];
      if (!metadata) rowCount = rows.length;
      } catch {
        rows = [];
        if (!metadata) rowCount = 0;
      }
    }

    const columnRoles = classifyTableColumns(schema, rows.slice(0, 10));
    const entry = {
      tableName: schema.tableName,
      displayName: schema.displayName || schema.tableName,
      schema,
      columnRoles,
      rowCount,
      metadata,
      rows: options.includeRows === false ? [] : rows,
    };

    if (entry.rowCount > 0) {
      tables.push(entry);
    } else if (normRequestedTarget && lowerKey === normRequestedTarget) {
      emptyTargetFallback = entry;
    }
  }

  if (tables.length === 0 && options.allowEmptyTarget && emptyTargetFallback) {
    tables.push(emptyTargetFallback);
  }

  const documents =
    options.includeDocuments === false
      ? []
      : await listDocumentsForBusiness(businessId);
  return { tables, documents };
}

/**
 * Loads registered customer/buyer email recipients scoped strictly to `businessId`
 * from the `customers` table for workspace operations where the target table itself
 * contains no inline email column (e.g., product catalog markdown announcements).
 *
 * @param {string} businessId
 * @returns {Promise<Array<{ id: string, name: string, email: string }>>}
 */
async function loadWorkspaceCustomerRecipients(businessId) {
  if (!businessId) return [];
  try {
    const res = await query(
      `SELECT users.id, users.name AS customer_name, users.email
       FROM users
       INNER JOIN workspaces ON workspaces.user_id = users.id
       WHERE workspaces.id = $1
         AND users.email IS NOT NULL AND char_length(btrim(users.email)) > 0
       ORDER BY users.created_at ASC
       LIMIT 200;`,
      [businessId]
    );
    return (res?.rows || [])
      .map((r) => ({
        id: String(r.id || ''),
        name: String(r.customer_name || '').trim() || 'Valued Buyer',
        email: String(r.email || '').trim(),
      }))
      .filter((r) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email));
  } catch {
    return [];
  }
}

module.exports = {
  classifyTableColumns,
  discoverWorkspaceSources,
  loadWorkspaceCustomerRecipients,
};
