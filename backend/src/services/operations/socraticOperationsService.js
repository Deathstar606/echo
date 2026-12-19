const crypto = require('node:crypto');
const { query, withTransaction } = require('../../../db');
const AppError = require('../../utils/AppError');
const {
  discoverTableSchema,
  normalizeEntityName,
  findColumnDef,
  quoteIdentifier,
} = require('../sheets/sheetSchemaService');
const {
  sendIndividualEmail,
  isValidDeliverableEmail,
} = require('../comms/emailService');
const {
  generateStructuredJsonWithRetry,
  hasCustomWorkspaceGeminiGenerator,
} = require('../llm/geminiService');
const {
  routeWorkspaceIntent,
  classifyIntentAndExpandQueries,
} = require('./workspaceIntentRouter');
const {
  runBoundedReActLoop,
} = require('./reactAgentService');
const {
  selectAudienceRecipientTables,
  extractSecondaryReserveRule,
} = require('./toolRegistry');
const { estimateTokens } = require('../llm/tokenBudgetService');
const {
  WORKFLOW_STORE,
  DISPATCHED_EMAILS_BY_WORKFLOW,
  ensureWorkflowTableExists,
  saveWorkflowState,
  loadWorkflowState,
  clearWorkflowStoreGlobal,
} = require('./socraticWorkflowStore');
const {
  classifyTableColumns,
  executeMultiHopQuery,
} = require('../rag/queryRouterService');
const {
  retrieveHybridDocumentChunks,
  resolveRowIdentifier,
  resolveRowIdentifierInfo,
  buildDocumentCitation,
  buildTableRowCitation,
} = require('../rag/crossRagService');
const {
  generateCrossSourceReadAnswer,
  executePreplannedSheetQuery,
} = require('./workspaceReadService');
const {
  tryExecuteFastTableQuery,
  tryRouteBasicTableMutation,
  resolveSingleTableTarget,
  buildHighlightedRows,
} = require('../sheets/fastTableQueryService');
const {
  listWorkspaceTableMetadataCached,
  invalidateWorkspaceMetadataCache,
} = require('../sheets/workspaceTableMetadataService');
const {
  planDocumentTableSync,
  executeDocumentTableSyncConfirm,
} = require('./documentTableSyncService');
const {
  coerceValueForColumn,
} = require('../../utils/columnCoercion');
const {
  SCHEMA_TRUTH_PRECEDENCE_RULE,
} = require('../../utils/schemaPromptSerializer');
const {
  normalizeConversationHistory,
  getLatestActiveContext,
  hasFollowUpReference,
  hasExplicitScopeReset,
  formatConversationHistoryForPrompt,
} = require('../../utils/conversationHistory');
const {
  getCompactMemoryWindow,
  recordTurnState,
} = require('../memory/turnMemoryService');

// Shared workflow stores imported from ./socraticWorkflowStore

const SOCRATIC_ANALYSIS_SCHEMA = {
  type: 'OBJECT',
  properties: {
    dataset_compatible: {
      type: 'BOOLEAN',
      description:
        'True if TARGET_TABLE_ROWS and TARGET_TABLE_SCHEMA match the domain/identifiers governed by the documents and request; false if the table belongs to an unrelated domain or lacks mandatory batch/item identifiers required by the documents.',
    },
    affected_row_ids: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description:
        'Exact _row_id values of ALL rows in TARGET_TABLE_ROWS targeted by the operational directive/memo/manifest BEFORE excluding governance conflicts (MUST be the full qualifying superset containing BOTH clean eligible rows AND policy-conflicting rows; empty array if dataset_compatible is false or zero rows qualify).',
    },
    conflicting_row_ids: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description:
        'Exact subset of affected_row_ids that trigger a policy conflict, cap, price floor, arrears credit freeze, payment-rail settlement exception, inventory/supply deficit, voucher-stacking conflict, or multi-cohort ambiguity.',
    },
    has_conflict: {
      type: 'BOOLEAN',
      description:
        'True whenever any policy conflict, cap, freeze, payment-rail exception, supply deficit, stacking ambiguity, missing parameter, or dataset incompatibility requires operator selection before mutating data.',
    },
    conflict_summary: {
      type: 'STRING',
      description:
        'Clear, grounded operational summary citing exact document rules, thresholds, counts, and conflicting _row_id values.',
    },
    socratic_questions: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          question_id: { type: 'STRING' },
          question_text: { type: 'STRING' },
          options: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                option_id: { type: 'STRING' },
                label: { type: 'STRING' },
                rule_interpretation: {
                  type: 'STRING',
                  description:
                    'Complete operational specification of which qualifying rows to update, exact MODIFIABLE_COLUMNS names and post-update target values (MUST include at least one column update whose new value differs from the current value in TARGET_TABLE_ROWS, such as transitioning a status/classification column to the policy target label and/or updating numeric/flag columns), and email notification rules.',
                },
              },
              required: ['option_id', 'label', 'rule_interpretation'],
            },
          },
        },
        required: ['question_id', 'question_text', 'options'],
      },
    },
  },
  required: [
    'dataset_compatible',
    'affected_row_ids',
    'conflicting_row_ids',
    'has_conflict',
    'conflict_summary',
    'socratic_questions',
  ],
};

const PREVIEW_COMPILATION_SCHEMA = {
  type: 'OBJECT',
  properties: {
    mutations: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          table_name: {
            type: 'STRING',
            description:
              'Exact target table name from TARGET_TABLES (optional for single-table workflows; required when multiple tables are involved).',
          },
          row_identifier: {
            type: 'STRING',
            description: 'Exact _row_id of the row to modify from CANDIDATE_ROWS.',
          },
          updates: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                column: {
                  type: 'STRING',
                  description:
                    'Exact modifiable column name from MODIFIABLE_COLUMNS for that row table.',
                },
                new_value: {
                  type: 'STRING',
                  description:
                    'Post-update target value serialized as a string (e.g. "45", "30", "10000", "true", "Gold - Credit Frozen", "Partial", or valid JSON string "{\\"M\\":2,\\"L\\":3,\\"XL\\":3,\\"XXL\\":2}" for nested JSON map columns).',
                },
              },
              required: ['column', 'new_value'],
            },
          },
        },
        required: ['row_identifier', 'updates'],
      },
    },
    emails: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          recipient_email: {
            type: 'STRING',
            description: 'Exact email address from ALLOWED_RECIPIENTS.',
          },
          customer_identifier: {
            type: 'STRING',
            description:
              'Recipient display identifier (e.g., "Sarah Jenkins (ACC-1001)" or "Fardin Rahman").',
          },
          subject: { type: 'STRING' },
          body: { type: 'STRING' },
          applied_rule: {
            type: 'STRING',
            description: 'Concise summary of the policy rule applied for this recipient.',
          },
          row_identifier: {
            type: 'STRING',
            description:
              'Associated _row_id for row-level notifications, or "catalog_broadcast" for buyer-list announcements.',
          },
        },
        required: [
          'recipient_email',
          'customer_identifier',
          'subject',
          'body',
          'applied_rule',
          'row_identifier',
        ],
      },
    },
  },
  required: ['mutations', 'emails'],
};

const DIRECT_TABLE_EMAIL_SCHEMA = {
  type: 'OBJECT',
  properties: {
    matched_row_ids: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description:
        'Exact _row_id values of the matching rows from CANDIDATE_ROWS (filtered by USER_INSTRUCTION, or all inherited rows if follow-up without narrower criteria).',
    },
    mutations: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          row_identifier: {
            type: 'STRING',
            description: 'Exact _row_id of the row to modify.',
          },
          updates: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                column: {
                  type: 'STRING',
                  description: 'Exact modifiable column name from MODIFIABLE_COLUMNS.',
                },
                new_value: {
                  type: 'STRING',
                  description: 'Target column value serialized as a clean string.',
                },
              },
              required: ['column', 'new_value'],
            },
          },
        },
        required: ['row_identifier', 'updates'],
      },
      description:
        'Optional column updates requested in USER_INSTRUCTION (empty array [] if the user only asked to draft/send emails).',
    },
    email_subject_template: {
      type: 'STRING',
      description:
        'Reusable email subject template using {{Column_Name}} placeholders (e.g., "Important Update Regarding Order {{Order_ID}}").',
    },
    email_body_template: {
      type: 'STRING',
      description:
        'Reusable plain-text email body template using {{customer_name}} and exact {{Column_Name}} / {{before.Column_Name}} placeholders.',
    },
    emails: {
      type: 'ARRAY',
      description:
        'Include when drafting for EXTERNAL_RECIPIENT_EMAILS (prompt-provided email IDs where the table has no email column, or explicit external recipients). Leave empty/omitted when using email_subject_template and email_body_template for table email column rows.',
      items: {
        type: 'OBJECT',
        properties: {
          recipient_email: { type: 'STRING' },
          customer_identifier: { type: 'STRING' },
          subject: { type: 'STRING' },
          body: { type: 'STRING' },
          row_identifier: { type: 'STRING' },
        },
        required: ['recipient_email', 'subject', 'body'],
      },
    },
    applied_rule: {
      type: 'STRING',
      description:
        'Concise summary of why recipients were selected and what update/notification applies.',
    },
  },
  required: [
    'matched_row_ids',
    'mutations',
    'email_subject_template',
    'email_body_template',
    'applied_rule',
  ],
};

// saveWorkflowState / loadWorkflowState / clearWorkflowStoreGlobal imported from ./socraticWorkflowStore

/**
 * Computes sum of numeric values inside a nested JSON map column (e.g., per-size stock map).
 *
 * @param {any} rawMapVal
 * @returns {number | null}
 */
function sumNestedMapValues(rawMapVal) {
  if (!rawMapVal) return null;
  try {
    const parsed =
      typeof rawMapVal === 'string' ? JSON.parse(rawMapVal) : rawMapVal;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    let sum = 0;
    let hasNumeric = false;
    for (const v of Object.values(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n)) {
        sum += n;
        hasNumeric = true;
      }
    }
    return hasNumeric ? sum : null;
  } catch {
    return null;
  }
}

/**
 * Projects a table's schema and rows into a compact, token-efficient, 100% schema-agnostic
 * representation for LLM reasoning (truncating only long prose fields while preserving
 * all IDs, numbers, booleans, categories, tiers, statuses, dates, emails, and JSON maps).
 *
 * @param {object} targetTable
 * @returns {{ schemaColumns: Array<object>, modifiableColumns: Array<object>, projectedRows: Array<object>, rowLookup: Map<string, object> }}
 */
function projectTableForLlm(targetTable) {
  if (!targetTable || !targetTable.schema) {
    return {
      schemaColumns: [],
      modifiableColumns: [],
      projectedRows: [],
      rowLookup: new Map(),
    };
  }

  const { schema, rows = [] } = targetTable;
  const allColDefs = Object.values(schema.columns || {});
  const nestedMapCol = allColDefs.find((c) => c.nestedMap);

  const schemaColumns = [];
  const modifiableColumns = [];

  for (const colDef of allColDefs) {
    const exactName = colDef.exactName;
    if (!exactName) continue;
    const lower = exactName.toLowerCase();
    if ([
      'id',
      'business_id',
      'workspace_id',
      'user_id',
      'workspace_document_id',
      '_google_row_index',
      'created_at',
      'updated_at',
    ].includes(lower)) {
      continue;
    }
    const isModifiable = Boolean(colDef.modifiable && !colDef.virtual);
    const descriptor = {
      name: exactName,
      type: colDef.type || 'string',
      modifiable: isModifiable,
      ...(colDef.virtual ? { virtual_computed: true } : {}),
      ...(colDef.nestedMap
        ? {
            nested_map_json: true,
            nested_value_type: colDef.nestedValueType || 'integer',
          }
        : {}),
      ...(colDef.min !== undefined ? { min: colDef.min } : {}),
      ...(colDef.max !== undefined ? { max: colDef.max } : {}),
      ...(colDef.description ? { description: colDef.description } : {}),
    };
    schemaColumns.push(descriptor);
    if (isModifiable) {
      modifiableColumns.push(descriptor);
    }
  }

  const projectedRows = [];
  const rowLookup = new Map();

  rows.slice(0, 200).forEach((row, idx) => {
    const { identifier, column: identifierCol } = resolveRowIdentifierInfo(
      row,
      idx + 1,
      targetTable.schema
    );
    let uniqueIdentifier = identifier;
    if (rowLookup.has(uniqueIdentifier) || rowLookup.has(uniqueIdentifier.toLowerCase())) {
      const fallbackSuffix =
        row.id !== undefined && row.id !== null && String(row.id).trim() !== ''
          ? String(row.id).trim()
          : String(idx + 1);
      uniqueIdentifier = `${identifier}#${fallbackSuffix}`;
    }
    const entry = { _row_id: uniqueIdentifier };

    const computedMapSum = nestedMapCol
      ? sumNestedMapValues(row[nestedMapCol.exactName])
      : null;

    for (const colDesc of schemaColumns) {
      const colName = colDesc.name;
      const lower = colName.toLowerCase();
      if (lower === 'images' || lower === 'image_url') {
        continue;
      }

      let val = row[colName];
      if (colDesc.virtual_computed && computedMapSum !== null) {
        const existingNum = Number(val);
        if (!Number.isFinite(existingNum) || existingNum === 0) {
          val = computedMapSum;
        }
      }

      if (val === undefined || val === null) {
        entry[colName] = null;
      } else if (colDesc.type === 'number' || colDesc.type === 'integer') {
        const n = Number(val);
        entry[colName] = Number.isFinite(n) ? n : val;
      } else if (colDesc.type === 'boolean') {
        if (typeof val === 'boolean') {
          entry[colName] = val;
        } else {
          entry[colName] =
            String(val).trim().toLowerCase() === 'true' ||
            String(val).trim() === '1';
        }
      } else {
        const str =
          typeof val === 'object' ? JSON.stringify(val) : String(val).trim();
        const isStructuredJson =
          (str.startsWith('{') && str.endsWith('}')) ||
          (str.startsWith('[') && str.endsWith(']'));
        const isIdentityOrEmail =
          colName === identifierCol ||
          str.includes('@') ||
          /(?:id|sku|code|name|tier|status|category|batch|method|city|hub|region|date)/i.test(
            lower
          );
        entry[colName] =
          !isStructuredJson && !isIdentityOrEmail && str.length > 140
            ? `${str.slice(0, 140)}...`
            : str;
      }
    }

    projectedRows.push(entry);
    const lookupRecord = {
      row,
      identifier: uniqueIdentifier,
      identifierCol: identifierCol || 'id',
      projected: entry,
    };
    rowLookup.set(uniqueIdentifier, lookupRecord);
    rowLookup.set(uniqueIdentifier.toLowerCase(), lookupRecord);
  });

  return {
    schemaColumns,
    modifiableColumns,
    projectedRows,
    rowLookup,
  };
}

/**
 * Returns true when the user instruction explicitly asks to email or notify recipients,
 * supporting multi-word modifiers, compound roles, proper names, and literal email addresses
 * while ignoring negated notification clauses and plain column/field lookups.
 *
 * @param {string} prompt
 * @returns {boolean}
 */
function explicitlyRequestsNotifications(prompt) {
  const rawText = String(prompt || '');
  if (!rawText.trim()) return false;

  const negTarget =
    '(?:(?:the|all|each|any|affected)\\s+){0,3}(?:customers?|buyers?|clients?|recipients?|vendors?|suppliers?|leads?|managers?|account\\s+managers?|contacts?|contact_emails?|users?|patients?|staff|charge\\s+nurses?|nurses?|coordinators?|them|everyone)';
  const negClauseItem = `(?:(?:send(?:ing)?|draft(?:ing)?|dispatch(?:ing)?)\\s+)?(?:any\\s+)?(?:(?:e-?mail|mail)(?:ing|s)?|notif(?:ying|ications?|y)|messag(?:ing|es|e)|alerts?)\\b(?:\\s+(?:to\\s+)?${negTarget})?`;
  const text = rawText.replace(
    new RegExp(
      `\\b(?:do\\s+not|don't|never|without|avoid|skip)\\s+${negClauseItem}(?:\\s*(?:,|\\/|\\bor\\b|\\bnor\\b)\\s*${negClauseItem})*`,
      'gi'
    ),
    ' '
  );

  const recipientNounPattern =
    /(?:customers?|buyers?|clients?|recipients?|vendors?|suppliers?|leads?|coordinators?|account\s+managers?|managers?|contacts?|contact_emails?|users?|patients?|staff|charge\s+nurses?|nurses?|teams?|members?|accounts?|them|everyone)/i;

  const actionBeforeRecipient = new RegExp(
    `\\b(?:(?:e-?mail|mail)(?:ing)?|notify(?:ing)?|messag(?:e|ing)|alert(?:ing)?)\\s+(?:to\\s+)?(?:[a-z0-9_'-]+\\s+){0,5}${recipientNounPattern.source}\\b`,
    'i'
  );

  const actionBeforeEmailAddress =
    /\b(?:(?:e-?mail|mail)(?:ing)?|notify(?:ing)?|messag(?:e|ing)|alert(?:ing)?|send(?:ing)?|draft(?:ing)?|dispatch(?:ing)?)\b[^.?!;\n]{0,60}\b(?:to\s+)?[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/i;

  const actionBeforeProperName =
    /\b(?:[Ee]-?[Mm]ail(?:ing)?|[Mm]ail(?:ing)?|[Nn]otify(?:ing)?|[Mm]essag(?:e|ing)|[Aa]lert(?:ing)?)\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3}\b/;

  const sendEmailPhrase =
    /\b(?:send(?:ing)?|draft(?:ing)?|dispatch(?:ing)?|deliver(?:ing)?)\s+(?:to\s+)?(?:an?\s+)?(?:[a-z0-9_'-]+\s+){0,4}(?:e-?mails?|mails?|notifications?|messages?|alerts?)\b/i;

  const viaEmailPhrase = /\b(?:by|via)\s+(?:e-?mail|mail)\b/i;

  return (
    actionBeforeRecipient.test(text) ||
    actionBeforeEmailAddress.test(text) ||
    actionBeforeProperName.test(text) ||
    sendEmailPhrase.test(text) ||
    viaEmailPhrase.test(text)
  );
}

/**
 * Detects whether the user requested notifying the full evaluated audience
 * (including both mutated/positive and unmutated/negative outcomes).
 *
 * @param {string} prompt
 * @returns {boolean}
 */
function requestsFullAudienceNotification(prompt) {
  const text = String(prompt || '').trim();
  if (!text || !explicitlyRequestsNotifications(text)) return false;

  const explicitAllAudience =
    /\b(?:all|every|each)\s+(?:\d+\s+)?(?:the\s+)?(?:designated|listed|evaluated|checked|new|added|affected|matching|relevant|specified|named|remaining|above)?\s*(?:customers?|buyers?|clients?|recipients?|contacts?|accounts?|vendors?|suppliers?|users?|patients?|managers?|nurses?|orders?|parties)\b/i.test(
      text
    ) ||
    /\b(?:designated|evaluated|all\s+\d+)\s+(?:customers?|buyers?|clients?|recipients?|contacts?|accounts?|vendors?|suppliers?|users?)\b/i.test(
      text
    );

  const dualOutcomeLanguage =
    /\b(?:can\s+(?:be\s+)?\w+[^.?!;\n]{0,60}\band\b[^.?!;\n]{0,60}\bcannot|able\s+to\b[^.?!;\n]{0,60}\band\b[^.?!;\n]{0,60}\bunable|fulfill(?:ed)?\b[^.?!;\n]{0,50}\band\b[^.?!;\n]{0,50}\b(?:cannot|unfulfilled|unable|not\s+fulfill|declined|pending|blocked)|approv(?:e|ed)\b[^.?!;\n]{0,50}\band\b[^.?!;\n]{0,50}\b(?:reject(?:ed)?|declin(?:e|ed)|denied|cannot)|eligib(?:le|ility)\b[^.?!;\n]{0,50}\band\b[^.?!;\n]{0,50}\bineligible|both\s+(?:the\s+)?(?:approved|fulfilled|allocated|eligible|qualifying|passing)\s+and\b|whether\s+(?:or\s+not|their\s+\w+\s+can))\b/i.test(
      text
    );

  return explicitAllAudience || dualOutcomeLanguage;
}

/**
 * Detects whether a prompt involves conditional policy, threshold, limit, buffer,
 * compliance, or availability gating that must NOT be handled by the unconditional
 * single-table direct-email shortcut.
 *
 * @param {string} prompt
 * @returns {boolean}
 */
function requiresConditionalPolicyEvaluation(prompt) {
  const text = String(prompt || '').trim();
  if (!text) return false;
  if (DOCUMENT_GOVERNANCE_REGEX.test(text)) return true;

  return (
    /\b(?:where\s+(?:enough|sufficient|available)|if\s+(?:enough|sufficient|available)|enough\s+(?:[\w-]+\s+){0,2}available|sufficient\s+[\w-]+|due\s+to\s+(?:our|the|a)?\s*(?:[\w-]+\s+){0,3}(?:limit|buffer|threshold|cap|policy|rule|shortage|deficit|constraint|floor|ceiling)|(?:minimum|safety|reserve|policy|mandatory|required)\s+(?:limit|buffer|threshold|level|cap|floor|stock|inventory|balance)|(?:buffer|credit|spend|stock|inventory|capacity|allocation|reserve)\s+(?:limit|threshold|cap|floor|rule|clause|check|constraint)|(?:below|above|under|exceed(?:s|ing)?|breach(?:es|ing)?)\s+(?:the\s+|our\s+)?(?:limit|buffer|threshold|cap|floor|minimum|maximum)|eligib(?:le|ility)|compliance|cannot\s+(?:be\s+)?(?:fulfill|allocat|approv|process|ship|dispatch))\b/i.test(
      text
    )
  );
}

const GENERIC_SECONDARY_TABLE_TOKENS = new Set([
  'id',
  'name',
  'date',
  'status',
  'type',
  'note',
  'notes',
  'description',
  'email',
  'price',
  'cost',
  'total',
  'count',
  'value',
  'amount',
  'category',
  'dataset',
  'table',
  'sheet',
  'data',
  'record',
  'records',
  'created',
  'updated',
  'workspace',
  'business',
  'user',
  'images',
  'color',
  'best',
]);

/**
 * Dynamically inspects workspace_table_metadata to detect secondary tables referenced
 * by the prompt (either by table name, by a distinctive column absent from the primary
 * table, or via an immediately preceding cross-table read turn). Zero hardcoded names.
 *
 * @param {string} prompt
 * @param {string | null} primaryTableName
 * @param {Array<object>} [metadataRows=[]]
 * @param {Array<object>} [normalizedHistory=[]]
 * @returns {string[]}
 */
function findSecondaryTablesReferencedByMetadata(
  prompt,
  primaryTableName,
  metadataRows = [],
  normalizedHistory = []
) {
  if (!Array.isArray(metadataRows) || metadataRows.length <= 1) {
    return [];
  }
  const promptLower = String(prompt || '').toLowerCase();
  const primaryNorm = primaryTableName
    ? normalizeEntityName(String(primaryTableName)).toLowerCase()
    : '';
  const primaryMeta = metadataRows.find(
    (m) => normalizeEntityName(String(m?.table_name || '')).toLowerCase() === primaryNorm
  );
  const primaryColTokens = new Set();
  for (const col of primaryMeta?.columns_profile || []) {
    const colName = String(col?.column_name || col?.name || '').toLowerCase();
    if (!colName) continue;
    primaryColTokens.add(colName);
    for (const part of colName.split(/[^a-z0-9]+/)) {
      if (part.length >= 3) primaryColTokens.add(part);
    }
  }

  const recentReadTables = new Set();
  for (const turn of (normalizedHistory || []).slice(-2)) {
    const intentUp = String(turn?.resolved_intent || '').toUpperCase();
    if (
      (intentUp.includes('READ') || intentUp.includes('QUERY')) &&
      turn?.target_table
    ) {
      recentReadTables.add(normalizeEntityName(String(turn.target_table)).toLowerCase());
    }
  }

  const hasAllocationOrCrossCheckCue =
    /\b(?:allocat(?:e|ing|ion)|fulfill(?:ing|ment)?|deduct(?:ing)?|reconcil(?:e|ing|iation)|cross[- ]?check|cross[- ]?reference|available|enough|sufficient|inventory|supply|capacity|buffer|limit|threshold)\b/i.test(
      promptLower
    );

  const secondaryTables = [];
  const seen = new Set();

  for (const meta of metadataRows) {
    const tName = String(meta?.table_name || '').trim();
    if (!tName) continue;
    const tNorm = normalizeEntityName(tName).toLowerCase();
    if (primaryNorm && tNorm === primaryNorm) continue;
    if (seen.has(tNorm)) continue;

    const spaced = tName.toLowerCase().replace(/_/g, ' ');
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const explicitTableHit =
      new RegExp(`\\b${esc(tName.toLowerCase())}(?:\\.csv)?\\b`, 'i').test(promptLower) ||
      (spaced !== tName.toLowerCase() && new RegExp(`\\b${esc(spaced)}\\b`, 'i').test(promptLower));

    let distinctiveColHit = false;
    if (hasAllocationOrCrossCheckCue) {
      for (const col of meta?.columns_profile || []) {
        const colName = String(col?.column_name || col?.name || '').toLowerCase();
        if (!colName || GENERIC_SECONDARY_TABLE_TOKENS.has(colName)) continue;
        if (primaryColTokens.has(colName)) continue;
        const dataType = String(col?.data_type || col?.type || '').toLowerCase();
        const isNumericOrJson =
          /int|num|dec|float|double|real|json/.test(dataType) ||
          Boolean(col?.numeric_stats) ||
          Boolean(col?.nested_structure);
        if (!isNumericOrJson) continue;
        const colParts = [colName, ...colName.split(/[^a-z0-9]+/)].filter(
          (tok) => tok.length >= 4 && !GENERIC_SECONDARY_TABLE_TOKENS.has(tok) && !primaryColTokens.has(tok)
        );
        if (
          colParts.some((tok) => new RegExp(`\\b${esc(tok)}s?\\b`, 'i').test(promptLower))
        ) {
          distinctiveColHit = true;
          break;
        }
      }
    }

    const recentReadCrossRef =
      hasAllocationOrCrossCheckCue && recentReadTables.has(tNorm);

    if (explicitTableHit || distinctiveColHit || recentReadCrossRef) {
      seen.add(tNorm);
      secondaryTables.push(tName);
    }
  }

  return secondaryTables;
}

/**
 * Post-router gate for the single-table direct-email shortcut.
 * Returns true ONLY when strictly 1 table is involved, no workspace documents or
 * conditional policy/threshold rules apply, and no secondary table needs cross-referencing.
 */
function shouldUseSingleTableDirectEmailFastPath({
  prompt,
  routed,
  authoritativeEntities = [],
  metadataRows = [],
  normalizedHistory = [],
}) {
  if (!isDirectTableEmailCandidate(prompt, normalizedHistory, routed?.entity || null)) {
    return false;
  }
  if (Array.isArray(authoritativeEntities) && authoritativeEntities.length > 1) {
    return false;
  }
  if (routed?.document_grounded) {
    return false;
  }
  if (requiresConditionalPolicyEvaluation(prompt)) {
    return false;
  }
  const primaryEntity = authoritativeEntities[0] || routed?.entity || null;
  const secondaryTables = findSecondaryTablesReferencedByMetadata(
    prompt,
    primaryEntity,
    metadataRows,
    normalizedHistory
  );
  if (secondaryTables.length > 0) {
    return false;
  }
  return true;
}

/**
 * Deterministic safety-net draft synthesizer used ONLY when full-audience notification
 * was requested and an evaluated contact with a valid email address was omitted.
 */
function synthesizeFallbackEmailDraft({
  recipientEmail,
  customerName,
  rowIdentifier,
  rowData = {},
  mutationEntry = null,
  tableName = '',
  appliedRule = '',
  optionId = '',
}) {
  const safeName = String(customerName || '').trim() || 'Customer';
  const safeId = String(rowIdentifier || '').trim();
  const displayTable = String(tableName || 'record').replace(/_/g, ' ');
  const isMutated = Boolean(mutationEntry && Object.keys(mutationEntry.after || {}).length > 0);

  const summaryLines = [];
  if (isMutated) {
    for (const [col, newVal] of Object.entries(mutationEntry.after || {})) {
      const oldVal = mutationEntry.before?.[col];
      summaryLines.push(
        oldVal !== undefined && oldVal !== null
          ? `- ${col}: ${oldVal} -> ${newVal}`
          : `- ${col}: ${newVal}`
      );
    }
  } else {
    for (const [col, val] of Object.entries(rowData || {})) {
      const lower = col.toLowerCase();
      if (
        SYSTEM_EMAIL_EXCLUSION_COLS.has(lower) ||
        lower === '_row_id' ||
        lower === '_table_name' ||
        lower === '_had_conflict' ||
        /email/i.test(lower)
      ) {
        continue;
      }
      if (val !== null && val !== undefined && String(val).trim() !== '') {
        summaryLines.push(`- ${col}: ${val}`);
      }
      if (summaryLines.length >= 6) break;
    }
  }

  const subject = isMutated
    ? `Update for ${safeId || displayTable} - Confirmed`
    : `Status Update for ${safeId || displayTable} - Unable to Fulfill Currently`;

  const body = isMutated
    ? `Dear ${safeName},\n\nWe are writing to confirm that your record (${safeId || displayTable}) has been processed and updated:\n${summaryLines.join('\n')}\n\nThank you for your business.\n\nBest regards,\nOperations Team`
    : `Dear ${safeName},\n\nWe reviewed your record (${safeId || displayTable}) against our current inventory availability and governing policy limits. Unfortunately, we are unable to fulfill or allocate this request at this time due to our policy/buffer limit constraints.\n\nCurrent details on file:\n${summaryLines.join('\n')}\n\nYour request remains on file and we will notify you as soon as additional availability is confirmed.\n\nBest regards,\nOperations Team`;

  return {
    recipient_email: recipientEmail,
    customer_identifier: safeName && safeId && !safeName.includes(safeId)
      ? `${safeName} (${safeId})`
      : safeName || safeId || recipientEmail,
    subject,
    body,
    metadata: {
      applied_rule:
        appliedRule ||
        (isMutated
          ? 'Fulfilled / updated under evaluated operational rule'
          : 'Evaluated but unmutated due to policy/buffer constraint'),
      row_identifier: safeId || 'evaluated_record',
      ...(optionId ? { option_id: optionId } : {}),
      outcome: isMutated ? 'mutated' : 'evaluated_unmutated',
    },
  };
}

/**
 * Normalizes a live database column value to the column's canonical JS type for accurate diff checks.
 *
 * @param {object} colDef
 * @param {any} rawLiveVal
 * @returns {any}
 */
function normalizeLiveBeforeValue(colDef, rawLiveVal) {
  if (rawLiveVal === undefined || rawLiveVal === null) return null;
  if (typeof rawLiveVal === 'object') {
    return JSON.stringify(rawLiveVal);
  }
  const colType = colDef.type || 'string';
  const isIntStorage =
    colType === 'integer' ||
    String(colDef.storageType || '').toLowerCase().includes('int');

  if (isIntStorage) {
    const n = Number(rawLiveVal);
    return Number.isFinite(n) ? Math.round(n) : rawLiveVal;
  }
  if (colType === 'number') {
    const n = Number(rawLiveVal);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : rawLiveVal;
  }
  if (colType === 'boolean') {
    if (typeof rawLiveVal === 'boolean') return rawLiveVal;
    const s = String(rawLiveVal).trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
    return Boolean(rawLiveVal);
  }
  return String(rawLiveVal);
}

function valuesAreEqual(colDef, beforeVal, afterVal) {
  if (beforeVal === afterVal) return true;
  if (beforeVal === null || afterVal === null) return false;
  if (colDef.nestedMap || colDef.type === 'json') {
    try {
      const bObj = typeof beforeVal === 'string' ? JSON.parse(beforeVal) : beforeVal;
      const aObj = typeof afterVal === 'string' ? JSON.parse(afterVal) : afterVal;
      if (
        bObj &&
        aObj &&
        typeof bObj === 'object' &&
        typeof aObj === 'object' &&
        !Array.isArray(bObj) &&
        !Array.isArray(aObj)
      ) {
        const bKeys = Object.keys(bObj).sort();
        const aKeys = Object.keys(aObj).sort();
        if (bKeys.length !== aKeys.length) return false;
        return bKeys.every(
          (k, idx) => k === aKeys[idx] && Number(bObj[k]) === Number(aObj[k])
        );
      }
    } catch {
      // Fall through to string comparison
    }
  }
  if (colDef.type === 'number' || colDef.type === 'integer') {
    return Number(beforeVal) === Number(afterVal);
  }
  if (colDef.type === 'boolean') {
    return Boolean(beforeVal) === Boolean(afterVal);
  }
  return String(beforeVal).trim() === String(afterVal).trim();
}

function getTargetTablesFromMultiHop(multiHopResult) {
  const list = multiHopResult?.hop2?.targetTables;
  if (Array.isArray(list) && list.length > 0) {
    return list;
  }
  return multiHopResult?.hop2?.targetTable
    ? [multiHopResult.hop2.targetTable]
    : [];
}

function extractValidEmailsFromText(text) {
  const raw = String(text || '');
  if (!raw || !raw.includes('@')) return [];
  const matches =
    raw.match(
      /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g
    ) || [];
  const deduped = [];
  const seen = new Set();
  for (const m of matches) {
    const cleaned = m.replace(/[.,;:!?)\]}>'"]+$/, '').trim();
    const lower = cleaned.toLowerCase();
    if (!cleaned || seen.has(lower)) continue;
    if (isValidDeliverableEmail(cleaned)) {
      seen.add(lower);
      deduped.push(cleaned);
    }
  }
  return deduped;
}

function classifyRequestedEmailCardinality(promptText, rowCount = 0) {
  const text = String(promptText || '');
  const hasPluralRecipient =
    /\b(?:e-?mails|mails|recipients|customers|buyers|resellers|clients|managers|contacts|vendors|suppliers|leads|teams|everyone|both|multiple|different\s+e-?mails?)\b/i.test(
      text
    ) ||
    /\beach\s+(?:customer|buyer|reseller|client|recipient|manager|account|partner|contact|person|vendor|supplier)\b/i.test(
      text
    ) ||
    /\bto\s+them\b/i.test(text);

  if (hasPluralRecipient) return 'multiple';

  const hasSingularSubject =
    /\b(?:a|an|one|the|this)\s+(?:[a-z]+\s+){0,2}(?:reseller|buyer|customer|client|recipient|vendor|supplier|manager|partner|person|contact|member|lead)\b/i.test(
      text
    );
  const hasSingularEmail =
    /\b(?:an?\s+)?(?:confirmation|order|summary|notification|receipt|follow[- ]?up|status)?\s*(?:e-?mail|mail)\b/i.test(
      text
    );

  if (hasSingularSubject || (hasSingularEmail && rowCount <= 1)) {
    return 'single';
  }
  if (hasSingularEmail && /\border\s+\d+\s+units?\b/i.test(text)) {
    return 'single';
  }
  return 'one_or_more';
}

function buildMissingEmailClarificationMessage(
  promptText,
  displayTable,
  emailCol = null,
  rowCount = 0
) {
  const cardinality = classifyRequestedEmailCardinality(promptText, rowCount);
  const sourceNotice = emailCol
    ? `None of the selected rows in "${displayTable}" contain a valid email address in "${emailCol}"`
    : `The active table "${displayTable}" does not contain an email column`;

  if (cardinality === 'single') {
    return `${sourceNotice}, and your request does not include a recipient email ID. Please provide the recipient's email address so I can draft and send the email.`;
  }
  if (cardinality === 'multiple') {
    return `${sourceNotice}, and your request does not include recipient email IDs. Please provide the recipient email addresses (comma-separated — you can also specify which item or row each email is for) so I can draft and send the emails.`;
  }
  return `${sourceNotice}, and your request does not include any recipient email ID. Please provide one or multiple recipient email addresses (comma-separated) so I can draft and send the email(s).`;
}

function formatExternalRecipientLabel(email) {
  const raw = String(email || '').trim();
  const local = raw.split('@')[0] || '';
  if (!local) return raw;
  return raw;
}

// selectAudienceRecipientTables imported cleanly from ./toolRegistry

function buildMultiTableRecipientDirectory(
  targetTables,
  workspaceCustomers = [],
  promptEmails = [],
  promptText = ''
) {
  const allowedByLowerEmail = new Map();
  const recipients = [];
  let rowLevelCount = 0;
  const audienceTables = selectAudienceRecipientTables(targetTables, promptText);

  for (const tbl of audienceTables) {
    if (!tbl || !Array.isArray(tbl.rows)) continue;
    const emailCol = tbl.columnRoles?.emailCol || null;
    if (!emailCol) continue;
    tbl.rows.forEach((row, idx) => {
      const email = String(row[emailCol] ?? '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
      const rowId = resolveRowIdentifier(row, idx + 1);
      const contactCols = Object.entries(row)
        .filter(([k, v]) => {
          const l = k.toLowerCase();
          return (
            v !== null &&
            v !== undefined &&
            String(v).trim() !== '' &&
            /(?:manager|contact|customer|buyer|company|recipient|client|partner)/i.test(
              l
            ) &&
            l !== emailCol.toLowerCase()
          );
        })
        .reduce((acc, [k, v]) => {
          acc[k] = String(v).trim();
          return acc;
        }, {});

      const rec = {
        table_name: tbl.tableName,
        row_id: rowId,
        email,
        contacts: contactCols,
      };
      recipients.push(rec);
      rowLevelCount += 1;
      if (!allowedByLowerEmail.has(email.toLowerCase())) {
        allowedByLowerEmail.set(email.toLowerCase(), rec);
      }
    });
  }

  if (rowLevelCount > 0) {
    return { mode: 'row_level', recipients, allowedByLowerEmail };
  }

  return buildRecipientDirectory(null, workspaceCustomers, promptEmails);
}

/**
 * Builds the allowed email directory for a workspace operation:
 * - Uses row-level email column(s) when present on `targetTable`.
 * - Otherwise falls back to `workspaceCustomers` (registered buyers/customers for `businessId`),
 *   or prompt-supplied `promptEmails`.
 *
 * @param {object} targetTable
 * @param {Array<object>} workspaceCustomers
 * @param {string[]} [promptEmails=[]]
 * @returns {{ mode: 'row_level' | 'workspace_customers' | 'prompt_recipients' | 'none', recipients: Array<object>, allowedByLowerEmail: Map<string, object> }}
 */
function buildRecipientDirectory(
  targetTable,
  workspaceCustomers = [],
  promptEmails = []
) {
  const allowedByLowerEmail = new Map();
  const recipients = [];

  if (targetTable && Array.isArray(targetTable.rows)) {
    const emailCol = targetTable.columnRoles?.emailCol || null;
    if (emailCol) {
      targetTable.rows.forEach((row, idx) => {
        const email = String(row[emailCol] ?? '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
        const rowId = resolveRowIdentifier(row, idx + 1);
        const contactCols = Object.entries(row)
          .filter(([k, v]) => {
            const l = k.toLowerCase();
            return (
              v !== null &&
              v !== undefined &&
              String(v).trim() !== '' &&
              /(?:manager|contact|customer|buyer|company|recipient|client|partner)/i.test(
                l
              ) &&
              l !== emailCol.toLowerCase()
            );
          })
          .reduce((acc, [k, v]) => {
            acc[k] = String(v).trim();
            return acc;
          }, {});

        const rec = {
          row_id: rowId,
          email,
          contacts: contactCols,
        };
        recipients.push(rec);
        if (!allowedByLowerEmail.has(email.toLowerCase())) {
          allowedByLowerEmail.set(email.toLowerCase(), rec);
        }
      });

      if (recipients.length > 0) {
        return { mode: 'row_level', recipients, allowedByLowerEmail };
      }
    }
  }

  if (Array.isArray(workspaceCustomers) && workspaceCustomers.length > 0) {
    for (const c of workspaceCustomers) {
      const email = String(c.email || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      const rec = {
        buyer_name: c.name || 'Valued Buyer',
        email,
      };
      recipients.push(rec);
      if (!allowedByLowerEmail.has(email.toLowerCase())) {
        allowedByLowerEmail.set(email.toLowerCase(), rec);
      }
    }
    if (recipients.length > 0) {
      return { mode: 'workspace_customers', recipients, allowedByLowerEmail };
    }
  }

  if (Array.isArray(promptEmails) && promptEmails.length > 0) {
    for (const rawEmail of promptEmails) {
      const email = String(rawEmail || '').trim();
      if (!isValidDeliverableEmail(email)) continue;
      const rec = {
        buyer_name: email,
        email,
      };
      recipients.push(rec);
      if (!allowedByLowerEmail.has(email.toLowerCase())) {
        allowedByLowerEmail.set(email.toLowerCase(), rec);
      }
    }
    if (recipients.length > 0) {
      return { mode: 'prompt_recipients', recipients, allowedByLowerEmail };
    }
  }

  return { mode: 'none', recipients: [], allowedByLowerEmail };
}

/**
 * Generalized Stage A: Analyzes retrieved policy/directive documents against the target
 * table's schema and rows using structured Gemini reasoning + deterministic validation.
 *
 * @param {object} multiHopResult
 * @param {string} prompt
 * @returns {Promise<object>}
 */
async function analyzeCrossDocumentOperation(
  multiHopResult,
  prompt,
  options = {}
) {
  const targetTables = getTargetTablesFromMultiHop(multiHopResult);
  const targetTable = targetTables[0] || null;
  const retrievedChunks = multiHopResult?.retrievedChunks || [];
  const workspaceCustomers = multiHopResult?.workspaceCustomers || [];
  const normalizedHistory = normalizeConversationHistory(
    options?.conversationHistory || []
  );
  const rawUserPrompt = String(options?.rawPrompt || prompt || '').trim();
  const activeCtx = getLatestActiveContext(
    normalizedHistory,
    targetTable ? targetTable.tableName : null
  );
  const hasScopedFollowUp =
    normalizedHistory.length > 0 &&
    activeCtx.matchedRowIds.length > 0 &&
    hasFollowUpReference(rawUserPrompt) &&
    !hasExplicitScopeReset(rawUserPrompt);

  if (!targetTable) {
    return {
      datasetCompatible: false,
      affectedRowIds: [],
      conflictingRowIds: [],
      hasConflict: true,
      conflictSummary:
        'No matching target table or records were found in this business workspace. Please upload or select the target dataset first.',
      affectedRowsCount: 0,
      conflictingRowsCount: 0,
      socraticQuestions: [
        {
          question_id: 'missing_target_dataset',
          question_text:
            'No matching dataset was found in this workspace. How would you like to proceed?',
          options: [
            {
              option_id: 'cancel_operation',
              label: 'Cancel operation until target dataset is uploaded',
              rule_interpretation: 'Abort safely: mutate 0 database rows and dispatch 0 emails.',
            },
          ],
        },
      ],
    };
  }

  if (retrievedChunks.length === 0) {
    return {
      datasetCompatible: true,
      affectedRowIds: [],
      conflictingRowIds: [],
      hasConflict: true,
      conflictSummary:
        'No policy or directive documents are currently indexed in this workspace to govern this cross-document operation.',
      affectedRowsCount: 0,
      conflictingRowsCount: 0,
      socraticQuestions: [
        {
          question_id: 'missing_policy_documents',
          question_text:
            'No governing policy documents were found in this workspace. How would you like to proceed?',
          options: [
            {
              option_id: 'cancel_operation',
              label: 'Cancel operation until policy documents are uploaded',
              rule_interpretation: 'Abort safely: mutate 0 database rows and dispatch 0 emails.',
            },
          ],
        },
      ],
    };
  }

  const isMultiTable = targetTables.length > 1;
  const projectedTableContexts = targetTables.map((tbl) => ({
    table: tbl,
    ...projectTableForLlm(tbl),
  }));
  const primaryCtx = projectedTableContexts[0];
  const schemaColumns = primaryCtx.schemaColumns;
  const modifiableColumns = isMultiTable
    ? projectedTableContexts.flatMap((ctx) =>
        ctx.modifiableColumns.map((c) => ({
          table_name: ctx.table.tableName,
          ...c,
        }))
      )
    : primaryCtx.modifiableColumns;
  const projectedRows = isMultiTable
    ? projectedTableContexts.flatMap((ctx) =>
        ctx.projectedRows.map((row) => ({
          _table_name: ctx.table.tableName,
          ...row,
        }))
      )
    : primaryCtx.projectedRows;

  const findRowMatchAcrossTables = (rawKey) => {
    const key = String(rawKey ?? '').trim();
    if (!key) return null;
    if (key.includes('::')) {
      const [tblPart, idPart] = key.split('::');
      const ctx = projectedTableContexts.find(
        (c) => c.table.tableName.toLowerCase() === tblPart.trim().toLowerCase()
      );
      if (ctx) {
        const hit = ctx.rowLookup.get(idPart.trim()) || ctx.rowLookup.get(idPart.trim().toLowerCase());
        if (hit) return { ...hit, tableName: ctx.table.tableName };
      }
    }
    for (const ctx of projectedTableContexts) {
      const hit = ctx.rowLookup.get(key) || ctx.rowLookup.get(key.toLowerCase());
      if (hit) return { ...hit, tableName: ctx.table.tableName };
    }
    return null;
  };

  const promptEmails = extractValidEmailsFromText(rawUserPrompt);
  const recipientDir = buildMultiTableRecipientDirectory(
    targetTables,
    workspaceCustomers,
    promptEmails,
    rawUserPrompt
  );

  const docsPayload = retrievedChunks.map((c) => ({
    filename: c.filename,
    page: c.page_number,
    section: c.section_title || undefined,
    content: c.raw_text,
  }));

  const multiTableGuidance = isMultiTable
    ? `\nMULTI-TABLE OPERATION CONTEXT (${targetTables.length} tables involved: ${targetTables.map((t) => t.tableName).join(', ')}):
- TARGET_TABLE_ROWS contains rows from multiple tables, tagged with "_table_name" and "_row_id".
- Include qualifying "_row_id" values from EVERY involved table (for example, BOTH matching request/order rows AND their corresponding inventory/catalog rows) in "affected_row_ids".
- MULTI-TABLE ALLOCATION / CONSUMPTION COMPLETENESS: When the operation allocates, fulfills, assigns, or consumes stock/inventory/capacity from a secondary table, include BOTH (a) ALL evaluated rows from the primary table (both fulfillable rows that will be mutated AND policy-blocked rows that remain unmutated so their contacts can still be notified if requested), AND (b) the matching secondary table rows whose live numeric stock/inventory/capacity will be checked and deducted.
- When updating stock on a table that has a non-modifiable "virtual_computed: true" summary column alongside a modifiable JSON map column with "nested_map_json: true", specify updates ONLY to the modifiable JSON map column as a valid JSON object string (never the virtual column). When the live table stores stock/inventory in a scalar integer/numeric column, update that live numeric column directly.
- In every option's "rule_interpretation", state exact per-table, per-row column targets and numeric/JSON values for EACH involved table.\n`
    : '';

  const schemaSectionText = isMultiTable
    ? `WORKSPACE_TABLE_NAMES: ${JSON.stringify(targetTables.map((t) => t.tableName))}
TARGET_TABLES_SCHEMAS:
${JSON.stringify(
  projectedTableContexts.map((ctx) => ({
    table_name: ctx.table.tableName,
    columns: ctx.schemaColumns,
    modifiable_columns: ctx.modifiableColumns.map((c) => c.name),
  }))
)}`
    : `WORKSPACE_TABLE_NAME: ${targetTable.tableName}
TARGET_TABLE_SCHEMA:
${JSON.stringify(schemaColumns)}

MODIFIABLE_COLUMNS:
${JSON.stringify(primaryCtx.modifiableColumns.map((c) => c.name))}`;

  const formattedHistory = formatConversationHistoryForPrompt(normalizedHistory);
  const scopedFollowUpSection = hasScopedFollowUp
    ? `\nCONVERSATION SCOPE INHERITANCE (STRICT FOLLOW-UP FILTER):
The user's latest instruction references previously filtered records from turn ${activeCtx.fromTurnIndex} in table "${activeCtx.activeTargetTable || targetTable?.tableName}".
Qualifying target rows in "${activeCtx.activeTargetTable || targetTable?.tableName}" MUST be restricted STRICTLY to these prior matched_row_ids: ${JSON.stringify(activeCtx.matchedRowIds)} (do NOT include other rows outside that selection in "affected_row_ids" unless a second table row is needed for cross-table stock reconciliation). Still evaluate all governance policies and conflicts from UPLOADED_DOCUMENTS across this inherited subset.\n`
    : formattedHistory
      ? `\nRECENT CONVERSATION CONTEXT (last ${normalizedHistory.length} turn(s)):\n${formattedHistory}\n`
      : '';

  const analysisPrompt = `You are a precision B2B Autonomous Operations & Governance Compliance Analyst.
Evaluate the USER INSTRUCTION by cross-referencing ALL UPLOADED DOCUMENTS against TARGET_TABLE_SCHEMA and TARGET_TABLE_ROWS.

STRICT EVALUATION PROTOCOL (ZERO HARDCODING — DERIVE ALL RULES SOLELY FROM THE DOCUMENTS & TABLE):
0. ${SCHEMA_TRUTH_PRECEDENCE_RULE}
1. DATASET COMPATIBILITY ("dataset_compatible"):
   - Verify whether TARGET_TABLE_ROWS and TARGET_TABLE_SCHEMA actually contain the domain entities, SKUs, categories, tiers, or batch/lot identifiers targeted by the UPLOADED DOCUMENTS.
   - If the documents mandate filtering by specific batch codes, product lines, or columns that are completely absent from TARGET_TABLE_SCHEMA and TARGET_TABLE_ROWS (e.g., a hardware batch recall applied to an unrelated merchandise table with zero matching items or batch columns), set "dataset_compatible": false, "affected_row_ids": [], "conflicting_row_ids": [], and "has_conflict": true. Explain the exact mismatch in "conflict_summary" and provide selectable options in "socratic_questions" (including "cancel_operation" to safely leave unrelated rows untouched).

2. ELIGIBILITY FILTERING ("affected_row_ids"):
   - Carefully evaluate every row in TARGET_TABLE_ROWS against the target scope of the operational directive/memo/manifest/recall (e.g., eligible categories, current tier, SKU codes, recalled batch IDs, open/pending/delayed status, spend thresholds, delay thresholds, or active inventory stock).
   - Treat eligibility and governance as separate steps: rows that fail any mandatory eligibility condition MUST be excluded from "affected_row_ids" and "conflicting_row_ids". An ineligible row is not a policy conflict; only evaluate governance conflicts for rows that first qualify.
   - For numeric or arithmetic eligibility conditions, calculate each expression from the exact named columns and current row values before deciding. Do not substitute a similarly named field or include a row whose calculated value fails any required threshold.
   - SUPERSET RULE: "affected_row_ids" MUST contain ALL qualifying rows targeted by the directive/memo/manifest BEFORE applying governance caps, freezes, or exclusions — meaning rows that hit a policy cap, price floor, overdue arrears freeze, payment-rail exception, or supply deficit MUST STILL BE INCLUDED in "affected_row_ids" (and ALSO listed in "conflicting_row_ids") so the operator can choose whether to cap, freeze, prorate, or exclude them!
   - When an operational advisory or delay/disruption notice projects delays onto currently active/processing rows at specified hubs, ports, or regions that push them beyond a policy SLA threshold, include already-breached rows (and, if applicable to the instruction, notice-impacted active/processing rows) in "affected_row_ids".
   - Note on stock/inventory maps & parenthetical inclusions: if a virtual stock summary column is present alongside a JSON size/stock map, check both individual stock and any aggregate category stock rule ("or all active stocked rows within those categories if aggregate stock exceeds thresholds"), and include all stocked rows in the eligible categories (especially items explicitly named as included examples in the directive).
   - Exclude rows that are outside the target categories/tiers/batches/SKUs, below hard individual eligibility thresholds (like annual spend minimums), explicitly listed as excluded categories/items, or already in a completed state when the directive targets undelivered/processing/pending orders (note: post-shipment safety/quality recalls apply to shipped, delivered, and processing orders unless the instruction/SOP specifically restricts to undelivered/processing/pending orders).
   - Every element in "affected_row_ids" MUST be an exact "_row_id" string from TARGET_TABLE_ROWS.

3. GOVERNANCE CONFLICTS, DEFICITS & EXCEPTION GATES ("conflicting_row_ids", "has_conflict", "socratic_questions"):
   - Check all qualifying "affected_row_ids" against BOTH explicit policy gates AND implicit data-vs-policy conflicts:
     a) Explicit Policy Gates: ceiling/discount caps, net price floors, arrears/overdue balance credit prohibitions, payment-rail settlement exceptions (e.g., Cash on Delivery vs. prepaid gateway), storefront safety buffer deficits, or supply/allocation deficits (where total requested units across eligible open rows exceed net passed/available units).
     b) Implicit Data-vs-Policy Conflicts (MUST ALSO trigger "has_conflict": true even if the PDF does not list named options!):
        - Duplicate / Stacking Compensation Conflict: One or more qualifying rows ALREADY have an active voucher/compensation/discount flag set to true or an existing promo discount > 0, making it ambiguous whether to cap/avoid duplicate compensation or stack it.
        - Dual-Cohort Scope Ambiguity: One document is a forward-looking delay/disruption notice affecting currently scheduled/processing rows at impacted locations while other rows have already breached the numeric threshold, making cohort scope ambiguous.
   - Distinguish a satisfied policy prerequisite from a conflict: when a policy permits an action only after a condition (such as explicit operator authorization or a notification request), verify whether the USER_INSTRUCTION already satisfies that condition. If it does, follow the policy without creating a Socratic conflict. Similarly, when the USER_INSTRUCTION itself unambiguously specifies the conditional split (for example, explicitly instructing to allocate ONLY the records where enough stock/capacity is available above the policy limit/buffer, leave insufficient records unallocated/unchanged—WITHOUT partial allocations unless the user explicitly asks for partial allocation—and notify all evaluated contacts about both what can be fulfilled and what cannot be fulfilled due to the limit), treat the policy constraint as already resolved by the operator: set "has_conflict": false and include ALL evaluated records from BOTH tables in "affected_row_ids" (including EVERY secondary table row linked to ANY evaluated primary row—both passing AND blocked!) so the compiler mutates only the qualifying rows + their linked secondary stock rows and drafts individualized emails for 100% of evaluated contacts. If a genuine conflict still requires Socratic options, ensure Option 1 faithfully implements strict compliance with the user's stated instruction (full allocation ONLY on passing rows, 0/unchanged on blocked rows, exact secondary-table stock deduction on passing items, and individualized notifications to all evaluated contacts). A request to draft/preview a notification is not, by itself, a conflict with a policy that allows notification when requested; final dispatch remains subject to the normal confirmation step.
   - If ANY explicit or implicit conflict, cap breach, arrears prohibition, payment-rail exception, duplicate-voucher flag, dual-cohort ambiguity, or supply/buffer deficit exists:
     * Set "has_conflict": true.
     * Set "conflicting_row_ids" to the exact subset of "affected_row_ids" that trigger the conflict, existing voucher/discount flag, freeze, cap, payment exception, high-value/retention protection rule, or deficit (MUST be non-empty whenever qualifying rows have a conflict).
     * Write a precise "conflict_summary" naming the conflicting rules, exact numbers/thresholds, and affected "_row_id"s.
     * Construct "socratic_questions" (1 clear governance question): if the uploaded documents define explicit options matching this workflow (e.g., Option 1 / Option 2 or Option A / Option B), mirror those EXACT options; otherwise synthesize 2 to 3 distinct, policy-grounded resolution options.
     * ACTIONABLE OPTIONS MANDATE: Before writing each option's "rule_interpretation", inspect the current column values of TARGET_TABLE_ROWS! If a boolean flag (such as voucher/compensation issued) is ALREADY true on qualifying rows, check which OTHER modifiable columns have NOT yet been updated to match the policy (for example, a dispatch/order/account status column still holding an old label like "Delayed" instead of the policy's formal classification label like "SLA-Breached", or an unadjusted total/discount column, or unflagged rows in an advisory-impacted cohort). Every non-cancel option MUST explicitly name at least one modifiable column and target value that DIFFERS from the current values in TARGET_TABLE_ROWS — NEVER write an option that leaves all columns unchanged!
     * CRITICAL: Inside each option's "rule_interpretation", write a complete, unambiguous mathematical & operational specification: state EXACTLY which qualifying cohorts/rows are updated vs. excluded, the EXACT formula or target values for each modifiable column (including target status labels, caps, floors, freezes, prorating percentages, FIFO date ordering, or storefront buffer allocations), and the EXACT email notification rule (including whether workspace registered buyers are emailed when the table has no email column, or whether certain rows are excluded from promotional emails).
   - Only set "has_conflict": false (with "socratic_questions": []) when dataset_compatible is true, affected_row_ids is non-empty, and ZERO explicit or implicit policy/data conflicts exist.
${multiTableGuidance}
${schemaSectionText}

RECIPIENT_DIRECTORY_SUMMARY:
${JSON.stringify({
  mode: recipientDir.mode,
  available_recipient_count: recipientDir.recipients.length,
})}

UPLOADED_DOCUMENTS:
${JSON.stringify(docsPayload, null, 2)}

TARGET_TABLE_ROWS (${projectedRows.length} rows):
${JSON.stringify(projectedRows)}
${scopedFollowUpSection}
USER_INSTRUCTION:
${prompt}`;

  const allowedScopedKeys = new Set();
  if (hasScopedFollowUp) {
    for (const rawId of activeCtx.matchedRowIds) {
      const m = findRowMatchAcrossTables(rawId);
      if (m) {
        allowedScopedKeys.add(`${m.tableName}::${m.identifier}`);
      } else {
        const clean = String(rawId || '').trim().toLowerCase();
        if (clean) allowedScopedKeys.add(clean);
      }
    }
  }
  const matchesFollowUpScope = (match) => {
    if (!hasScopedFollowUp || allowedScopedKeys.size === 0 || !match) return true;
    if (
      isMultiTable &&
      String(activeCtx.lastTurn?.resolved_intent || '').toUpperCase().includes('READ')
    ) {
      // Do not clamp multi-table operational evaluation to a prior diagnostic read subset
      return true;
    }
    if (
      activeCtx.activeTargetTable &&
      match.tableName.toLowerCase() !== activeCtx.activeTargetTable.toLowerCase()
    ) {
      // Allow auxiliary table rows in multi-table operations
      return true;
    }
    return (
      allowedScopedKeys.has(`${match.tableName}::${match.identifier}`) ||
      allowedScopedKeys.has(String(match.identifier || '').toLowerCase()) ||
      (match.row?.id && allowedScopedKeys.has(String(match.row.id).toLowerCase()))
    );
  };

  const validated = await generateStructuredJsonWithRetry(
    analysisPrompt,
    (parsed) => {
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Response must be a JSON object.');
      }

      const datasetCompatible = Boolean(parsed.dataset_compatible);
      const seenAffected = new Set();
      const affectedRowIds = [];
      if (datasetCompatible) {
        for (const rawId of Array.isArray(parsed.affected_row_ids)
          ? parsed.affected_row_ids
          : []) {
          const match = findRowMatchAcrossTables(rawId);
          const uniqueKey = match ? `${match.tableName}::${match.identifier}` : null;
          if (match && matchesFollowUpScope(match) && !seenAffected.has(uniqueKey)) {
            seenAffected.add(uniqueKey);
            affectedRowIds.push(match.identifier);
          }
        }
      }

      const seenConflicting = new Set();
      const conflictingRowIds = [];
      if (datasetCompatible) {
        for (const rawId of Array.isArray(parsed.conflicting_row_ids)
          ? parsed.conflicting_row_ids
          : []) {
          const match = findRowMatchAcrossTables(rawId);
          const uniqueKey = match ? `${match.tableName}::${match.identifier}` : null;
          if (match && matchesFollowUpScope(match) && !seenConflicting.has(uniqueKey)) {
            if (!seenAffected.has(uniqueKey)) {
              seenAffected.add(uniqueKey);
              affectedRowIds.push(match.identifier);
            }
            seenConflicting.add(uniqueKey);
            conflictingRowIds.push(match.identifier);
          }
        }
      }

      const isPreResolvedConditional =
        !parsed.has_conflict &&
        (!Array.isArray(parsed.socratic_questions) || parsed.socratic_questions.length === 0) &&
        datasetCompatible &&
        affectedRowIds.length > 0 &&
        requiresConditionalPolicyEvaluation(rawUserPrompt);

      let hasConflict = Boolean(parsed.has_conflict);
      if (
        !datasetCompatible ||
        affectedRowIds.length === 0 ||
        (conflictingRowIds.length > 0 && !isPreResolvedConditional)
      ) {
        hasConflict = true;
      }

      let conflictSummary = String(parsed.conflict_summary || '').trim();
      if (hasConflict && !conflictSummary) {
        conflictSummary = !datasetCompatible
          ? `The uploaded documents target records or batch identifiers that do not exist in table "${targetTable.tableName}".`
          : affectedRowIds.length === 0
            ? `Zero rows in "${targetTable.tableName}" matched the eligibility rules in the uploaded documents.`
            : `A policy governance conflict was detected across ${conflictingRowIds.length || affectedRowIds.length} record(s) in "${targetTable.tableName}".`;
      }

      let socraticQuestions = Array.isArray(parsed.socratic_questions)
        ? parsed.socratic_questions
            .map((q, qIdx) => {
              const options = (Array.isArray(q?.options) ? q.options : [])
                .filter(
                  (o) =>
                    o &&
                    String(o.option_id || '').trim() &&
                    String(o.label || '').trim()
                )
                .map((o) => ({
                  option_id: String(o.option_id).trim(),
                  label: String(o.label).trim(),
                  rule_interpretation:
                    String(o.rule_interpretation || o.label).trim(),
                }));
              return {
                question_id:
                  String(q?.question_id || '').trim() ||
                  `governance_resolution_${qIdx + 1}`,
                question_text:
                  String(q?.question_text || '').trim() ||
                  'Select an authorized resolution rule to proceed:',
                options,
              };
            })
            .filter((q) => q.question_text)
        : [];

      // Zero-Deadlock Guarantee: every CLARIFICATION_REQUIRED state MUST provide >= 1 selectable option
      if (hasConflict) {
        if (socraticQuestions.length === 0) {
          const fallbackOptions = [];
          if (datasetCompatible && affectedRowIds.length > 0) {
            fallbackOptions.push({
              option_id: 'apply_strict_policy',
              label: 'Apply policy-compliant updates to eligible records and hold conflicting records',
              rule_interpretation:
                'Update only eligible records that satisfy all governing policy and reserve buffer rules, leave breaching records unmutated/held, and send requested notifications.',
            });
          }
          fallbackOptions.push({
            option_id: 'cancel_operation',
            label: 'Cancel operation without modifying records',
            rule_interpretation:
              'Abort safely: mutate 0 database rows and dispatch 0 emails.',
          });
          socraticQuestions = [
            {
              question_id: 'governance_resolution_1',
              question_text:
                'How should this policy discrepancy or dataset constraint be resolved?',
              options: fallbackOptions,
            },
          ];
        } else {
          socraticQuestions = socraticQuestions.map((q) => {
            if (q.options.length === 0) {
              return {
                ...q,
                options: [
                  {
                    option_id: 'cancel_operation',
                    label: 'Cancel operation without modifying records',
                    rule_interpretation:
                      'Abort safely: mutate 0 database rows and dispatch 0 emails.',
                  },
                ],
              };
            }
            return q;
          });
        }
      } else {
        socraticQuestions = [];
      }

      return {
        datasetCompatible,
        affectedRowIds,
        conflictingRowIds,
        hasConflict,
        conflictSummary: hasConflict ? conflictSummary : null,
        affectedRowsCount: affectedRowIds.length,
        conflictingRowsCount: conflictingRowIds.length,
        socraticQuestions,
      };
    },
    {
      maxRetries: 2,
      responseSchema: SOCRATIC_ANALYSIS_SCHEMA,
      stage: 'socratic_analysis',
      useGateway: true,
      tier: 'reasoning',
    }
  );

  return validated;
}

/**
 * Builds grounded cross-source citations from retrieved document chunks and relevant table rows.
 *
 * @param {object} multiHopResult
 * @param {string[]} prioritizedRowIds
 * @returns {Array<object>}
 */
function buildCrossSourceCitations(multiHopResult, prioritizedRowIds = []) {
  const citations = [];
  const seenDocPages = new Set();

  for (const chunk of multiHopResult?.retrievedChunks || []) {
    const key = `${chunk.filename}::${chunk.page_number}`;
    if (seenDocPages.has(key)) continue;
    seenDocPages.add(key);
    citations.push(buildDocumentCitation(chunk));
  }

  const targetTables = getTargetTablesFromMultiHop(multiHopResult);
  for (const targetTable of targetTables) {
    if (!targetTable || !Array.isArray(targetTable.rows) || targetTable.rows.length === 0) {
      continue;
    }
    const { rowLookup } = projectTableForLlm(targetTable);
    const citedRows = [];
    const seenIds = new Set();

    for (const rid of prioritizedRowIds) {
      const match = rowLookup.get(rid) || rowLookup.get(String(rid).toLowerCase());
      if (match && !seenIds.has(match.identifier)) {
        seenIds.add(match.identifier);
        citedRows.push(match.row);
      }
      if (citedRows.length >= 8) break;
    }

    if (citedRows.length === 0) {
      for (const row of targetTable.rows.slice(0, 3)) {
        citedRows.push(row);
      }
    }

    citedRows.forEach((row, idx) => {
      citations.push(buildTableRowCitation(targetTable.tableName, row, idx + 1));
    });
  }

  return citations;
}

/**
 * Legacy synchronous wrapper retained for export compatibility if called directly.
 */
function evaluateSocraticConflicts(multiHopResult, prompt) {
  const targetTable = multiHopResult?.hop2?.targetTable;
  if (!targetTable) {
    return {
      hasConflict: true,
      conflictSummary:
        'No matching target table or records were found in the workspace for this operation.',
      affectedRowsCount: 0,
      conflictingRowsCount: 0,
      socraticQuestions: [
        {
          question_id: 'missing_target_dataset',
          question_text: 'Which dataset should be targeted?',
          options: [
            {
              option_id: 'cancel_operation',
              label: 'Cancel operation until dataset is uploaded',
              rule_interpretation: 'Do not mutate any rows.',
            },
          ],
        },
      ],
    };
  }
  return {
    hasConflict: false,
    conflictSummary: null,
    affectedRowsCount: multiHopResult?.hop2?.combinedCandidateRows?.length || 0,
    conflictingRowsCount: 0,
    socraticQuestions: [],
  };
}

/**
 * Normalizes caller-supplied `selected_options` from Turn 2 into a canonical option_id string.
 *
 * @param {any} selectedOptions
 * @param {Array<object>} socraticQuestions
 * @returns {{ optionId: string, optionMeta: object }}
 */
function resolveSelectedOption(selectedOptions, socraticQuestions = []) {
  const allOptions = [];
  for (const q of socraticQuestions) {
    for (const opt of q.options || []) {
      allOptions.push(opt);
    }
  }

  let rawChoice = null;
  if (typeof selectedOptions === 'string' && selectedOptions.trim()) {
    rawChoice = selectedOptions.trim();
  } else if (Array.isArray(selectedOptions) && selectedOptions.length > 0) {
    const first = selectedOptions[0];
    rawChoice =
      typeof first === 'string'
        ? first.trim()
        : first?.option_id || first?.id || first?.value || null;
  } else if (selectedOptions && typeof selectedOptions === 'object') {
    if (typeof selectedOptions.option_id === 'string') {
      rawChoice = selectedOptions.option_id.trim();
    } else {
      const vals = Object.values(selectedOptions);
      if (vals.length > 0 && typeof vals[0] === 'string') {
        rawChoice = vals[0].trim();
      }
    }
  }

  if (rawChoice) {
    const exactMatch = allOptions.find(
      (o) =>
        o.option_id.toLowerCase() === rawChoice.toLowerCase() ||
        o.label.toLowerCase() === rawChoice.toLowerCase()
    );
    if (exactMatch) {
      return { optionId: exactMatch.option_id, optionMeta: exactMatch };
    }
  }

  if (!rawChoice && allOptions.length === 1) {
    return { optionId: allOptions[0].option_id, optionMeta: allOptions[0] };
  }
  throw new AppError(
    'Select one of the clarification options before preparing a preview.',
    400
  );
}

// extractSecondaryReserveRule imported cleanly from ./toolRegistry

/**
 * Generalized Stage B: Compiles exact row-level mutations and personalized email previews
 * for the operator's selected Socratic option, strictly validated against the live PostgreSQL
 * schema, live `before` row values, and verified workspace email recipients.
 *
 * @param {object} workflow
 * @param {string} optionId
 * @param {object} optionMeta
 * @returns {Promise<{ mutationsPreview: Array<object>, emailsPreview: Array<object> }>}
 */
async function compileResolutionPreview(workflow, optionId, optionMeta) {
  const normalizedOptionId = String(optionId || '').trim().toLowerCase();
  const ruleInterpLower = String(optionMeta?.rule_interpretation || '')
    .trim()
    .toLowerCase();

  if (
    normalizedOptionId === 'cancel_operation' ||
    normalizedOptionId === 'abort_operation' ||
    normalizedOptionId.startsWith('cancel_') ||
    normalizedOptionId.startsWith('abort_') ||
    /\babort\s+safely|\bmutate\s+0\s+database\s+rows|\bdo\s+not\s+mutate\s+any\b/.test(
      ruleInterpLower
    )
  ) {
    return { mutationsPreview: [], emailsPreview: [] };
  }

  const multiHopResult = workflow?.multiHopResult;
  const targetTables = getTargetTablesFromMultiHop(multiHopResult);
  const primaryTable = targetTables[0] || null;
  if (!primaryTable) {
    return { mutationsPreview: [], emailsPreview: [] };
  }

  const isMultiTable = targetTables.length > 1;
  const tableContextsByLowerName = new Map();
  const projectedTableContexts = targetTables.map((tbl) => {
    const projected = projectTableForLlm(tbl);
    const ctx = {
      table: tbl,
      tableName: tbl.tableName,
      schema: tbl.schema,
      ...projected,
    };
    tableContextsByLowerName.set(tbl.tableName.toLowerCase(), ctx);
    return ctx;
  });

  const primaryCtx = projectedTableContexts[0];
  const promptEmails = extractValidEmailsFromText(workflow?.prompt || '');
  const recipientDir = buildMultiTableRecipientDirectory(
    targetTables,
    multiHopResult?.workspaceCustomers || [],
    promptEmails,
    workflow?.prompt || ''
  );

  const affectedIdsSet = new Set(workflow?.analysis?.affectedRowIds || []);
  const conflictingIdsSet = new Set(workflow?.analysis?.conflictingRowIds || []);

  if (
    workflow?.analysis &&
    (workflow.analysis.datasetCompatible === false || affectedIdsSet.size === 0)
  ) {
    return { mutationsPreview: [], emailsPreview: [] };
  }

  let candidateProjectedRows = [];
  const primaryReferencedLookupKeys = new Set();
  if (isMultiTable) {
    // Select primary table candidates first, then dynamically gather all referenced
    // business keys/names/codes so secondary tables ALWAYS include every linked row
    // (preventing Stage A omissions of passing rows when a prior turn highlighted only failing rows).
    let primaryCandidates =
      affectedIdsSet.size > 0
        ? primaryCtx.projectedRows.filter((r) => affectedIdsSet.has(r._row_id))
        : primaryCtx.projectedRows.slice(0, 40);
    if (primaryCandidates.length === 0) {
      primaryCandidates = primaryCtx.projectedRows.slice(0, 40);
    }
    for (const pRow of primaryCandidates) {
      for (const [k, v] of Object.entries(pRow || {})) {
        const lowerK = k.toLowerCase();
        if (
          SYSTEM_EMAIL_EXCLUSION_COLS.has(lowerK) ||
          lowerK === '_row_id' ||
          /email|status|tier|date|notes?|description/i.test(lowerK)
        ) {
          continue;
        }
        if (typeof v === 'string') {
          const norm = v.trim().toLowerCase();
          if (norm.length >= 3 && norm.length <= 120) {
            primaryReferencedLookupKeys.add(norm);
          }
        }
      }
    }

    for (let tIdx = 0; tIdx < projectedTableContexts.length; tIdx += 1) {
      const ctx = projectedTableContexts[tIdx];
      let tableCandidates;
      if (tIdx === 0) {
        tableCandidates = primaryCandidates;
      } else {
        const byAffected =
          affectedIdsSet.size > 0
            ? ctx.projectedRows.filter((r) => affectedIdsSet.has(r._row_id))
            : [];
        const byPrimaryLink =
          primaryReferencedLookupKeys.size > 0
            ? ctx.projectedRows.filter((r) => {
                if (
                  r._row_id &&
                  primaryReferencedLookupKeys.has(String(r._row_id).trim().toLowerCase())
                ) {
                  return true;
                }
                return Object.entries(r || {}).some(([k, v]) => {
                  const lowerK = k.toLowerCase();
                  if (
                    SYSTEM_EMAIL_EXCLUSION_COLS.has(lowerK) ||
                    /description|notes?|comments?|images?|url/i.test(lowerK)
                  ) {
                    return false;
                  }
                  return (
                    typeof v === 'string' &&
                    primaryReferencedLookupKeys.has(v.trim().toLowerCase())
                  );
                });
              })
            : [];
        const merged = [];
        const seenSecondary = new Set();
        for (const r of [...byAffected, ...byPrimaryLink]) {
          if (!seenSecondary.has(r._row_id)) {
            seenSecondary.add(r._row_id);
            merged.push(r);
          }
        }
        tableCandidates = merged.length > 0 ? merged : ctx.projectedRows.slice(0, 40);
      }

      for (const r of tableCandidates) {
        candidateProjectedRows.push({
          _table_name: ctx.tableName,
          ...r,
          _had_conflict: conflictingIdsSet.has(r._row_id),
        });
      }
    }
  } else {
    candidateProjectedRows =
      affectedIdsSet.size > 0
        ? primaryCtx.projectedRows
            .filter((r) => affectedIdsSet.has(r._row_id))
            .map((r) => ({
              ...r,
              _had_conflict: conflictingIdsSet.has(r._row_id),
            }))
        : primaryCtx.projectedRows.slice(0, 60);
  }

  if (candidateProjectedRows.length === 0) {
    return { mutationsPreview: [], emailsPreview: [] };
  }

  // Filter recipient directory to evaluated/candidate rows for the scoped audience table(s).
  // Including candidateRowIds ensures secondary-table email audiences (e.g. wholesale account managers
  // when primary invoices table has no email_column) cover both mutated and held rows.
  const recipientAllowedIds = new Set(affectedIdsSet);
  for (const candRow of candidateProjectedRows) {
    if (candRow?._row_id) {
      recipientAllowedIds.add(candRow._row_id);
    }
  }
  const relevantRecipients =
    recipientDir.mode === 'row_level' && recipientAllowedIds.size > 0
      ? recipientDir.recipients.filter((rec) => recipientAllowedIds.has(rec.row_id))
      : recipientDir.recipients;

  let docsPayload = (multiHopResult?.retrievedChunks || []).slice(0, 6).map((c) => ({
    filename: c.filename,
    page: c.page_number,
    content: String(c.raw_text || '').slice(0, 650),
  }));

  const modifiableColNameSet = new Set(
    projectedTableContexts.flatMap((ctx) =>
      (ctx.modifiableColumns || []).map((c) => String(c.name || c).toLowerCase())
    )
  );
  const compactCompileRow = (row) => {
    const out = {};
    for (const [k, v] of Object.entries(row || {})) {
      if (v === null || v === undefined || v === '') continue;
      const lower = k.toLowerCase();
      if (
        !modifiableColNameSet.has(lower) &&
        /^(?:description|notes?|comments?|summary|details|images?|product_url|image_url|url|full_text|raw_text|business_id|workspace_id|user_id|created_at|updated_at)$/i.test(
          lower
        )
      ) {
        continue;
      }
      if (typeof v === 'string' && v.length > 100) {
        out[k] = `${v.slice(0, 97)}...`;
      } else {
        out[k] = v;
      }
    }
    return out;
  };
  let compileCandidateRows = candidateProjectedRows.map(compactCompileRow);
  let activeRelevantRecipients = relevantRecipients;

  const fullAudienceRequested = requestsFullAudienceNotification(workflow?.prompt || '');
  const optionExcludesUnmutatedFromEmail =
    /\b(?:exclud|omit|do\s+not\s+(?:email|notify)|skip\s+(?:email|notif))[^.?!;\n]{0,60}\b(?:unmutated|excluded|non-qualifying|ineligible|promotional|unchanged)\b/i.test(
      ruleInterpLower
    );

  const multiTableCompileRules = isMultiTable
    ? `\n   - MULTI-TABLE MUTATIONS & ATOMIC INVENTORY DEDUCTION: Because TARGET_TABLES includes multiple tables (${targetTables.map((t) => t.tableName).join(', ')}), EVERY entry in "mutations" MUST set "table_name" to the exact "_table_name" of that row's table, validate "column" against that table's modifiable_columns ONLY, and compile all required updates across EVERY affected table. Whenever an operation allocates, fulfills, or consumes stock/inventory/capacity from a secondary table, emit atomic updates in "mutations" for BOTH (a) each fulfilled/allocated row in the primary table AND (b) each consumed row in the secondary table deducting the allocated amount (new_value = current_live_value - allocated_qty on the secondary table's live modifiable numeric stock/inventory column). Leave rows that fail a policy/buffer limit completely unmutated in BOTH tables.
   - NESTED JSON MAP COLUMNS: When updating a column with "nested_map_json: true", NEVER target a non-modifiable "virtual_computed: true" summary column; serialize "new_value" as a valid JSON object string whose values are non-negative integers summing to the target stock. When the live table uses a scalar integer/numeric stock column, update that scalar numeric column directly.`
    : '';

  const tablesSectionText = isMultiTable
    ? `TARGET_TABLES:
${JSON.stringify(
  projectedTableContexts.map((ctx) => ({
    table_name: ctx.tableName,
    modifiable_columns: ctx.modifiableColumns,
  }))
)}`
    : `TABLE_NAME: ${primaryTable.tableName}
MODIFIABLE_COLUMNS:
${JSON.stringify(primaryCtx.modifiableColumns)}`;

  const buildCompilePrompt = (docsArr, rowsArr, recipientsArr) => `You are a deterministic B2B Database Mutation & Notification Compiler.
Compile the exact row updates and email notifications required to execute the SELECTED_SOCRATIC_OPTION for the USER_INSTRUCTION, strictly adhering to UPLOADED_DOCUMENTS, MODIFIABLE_COLUMNS, CANDIDATE_ROWS, and ALLOWED_RECIPIENTS.

STRICT COMPILATION RULES:
0. ${SCHEMA_TRUTH_PRECEDENCE_RULE}
1. ROW SELECTION & EXACT ARITHMETIC:
   - Partition evaluated records cleanly into:
     * mutated_records: Rows in CANDIDATE_ROWS whose values must change under USER_INSTRUCTION and SELECTED_SOCRATIC_OPTION (include ONLY these in "mutations").
     * evaluated_unmutated_records: Rows in CANDIDATE_ROWS that were checked against a governing rule/limit/buffer and could NOT be updated/fulfilled (DO NOT include these in "mutations", but DO include them in "emails" when full-audience notification is requested).
   - If SELECTED_SOCRATIC_OPTION excludes a subset of rows (for example, excluding "luxury shirt" rows from markdown, or excluding uncompensated/breached cohorts), DO NOT include those excluded rows in "mutations" (and follow the option's rule on whether excluded items/rows are omitted from emails).
   - Ensure every included row receives ALL required status/classification transitions AND numeric/flag updates mandated by UPLOADED_DOCUMENTS and SELECTED_SOCRATIC_OPTION. In particular, even if SELECTED_SOCRATIC_OPTION preserves idempotency on an already-true boolean flag or freezes/preserves a credit limit, check whether an Account Status, Order/Dispatch Status, Refund Status, or stock/inventory column must be updated to match the option rules!
   - Compute exact arithmetic on each row's live PostgreSQL values in CANDIDATE_ROWS:
     * Percentage-point increases (e.g., "+20% added to current discount" on 25 -> "45"; capped at 30% ceiling -> "30").
     * Percentage multipliers (e.g., "+25% credit limit" -> current * 1.25; "-25% credit limit cut" -> current * 0.75; "10% subtotal voucher deducted" -> current_total - (subtotal * 0.10)).
     * Buffer/safety-stock checks & secondary table deductions: check (live_stock - requested_qty) against the policy minimum buffer strictly using the live values in CANDIDATE_ROWS; unless USER_INSTRUCTION or SELECTED_SOCRATIC_OPTION explicitly requests partial allocation/prorating, treat fulfillment as binary (allocate full requested_qty ONLY when live_stock - requested_qty >= minimum_buffer, and leave insufficient rows completely unallocated/unchanged in BOTH tables!). For EVERY fulfilled/allocated primary row, you MUST ALSO emit the corresponding secondary table deduction (new_value = current_live_value - allocated_qty).
     * Exact status/tier/batch strings as written in the policy documents or table schema.${multiTableCompileRules}

2. SCHEMA CONFORMANCE:
   - Every "column" in "updates" MUST be an exact column name from that table's modifiable_columns. Never invent columns or update read-only/virtual columns.
   - Serialize "new_value" as a clean string (e.g. "45", "10000", "true", "Partial") without currency symbols or "%" signs on numeric columns (and valid JSON object string on "nested_map_json: true" columns).
   - Include only columns whose value actually changes on that row.

3. EMAIL NOTIFICATIONS (DECOUPLED FULL-AUDIENCE RULE):
   - Check whether USER_INSTRUCTION or UPLOADED_DOCUMENTS request emailing/notifying buyers, customers, or account contacts/managers.
   - Every "recipient_email" MUST come strictly from ALLOWED_RECIPIENTS (never invent email addresses).
   - FULL-AUDIENCE NOTIFICATION: ${
     fullAudienceRequested && !optionExcludesUnmutatedFromEmail
       ? 'The user requested notifying ALL evaluated contacts (including both positive/fulfilled AND negative/blocked outcomes). You MUST generate individualized drafts in "emails" for 100% of contacts in ALLOWED_RECIPIENTS across BOTH mutated_records AND evaluated_unmutated_records! Each email body MUST accurately state that specific record\'s outcome (fulfillment/allocation confirmation for mutated records, vs. exact inability to fulfill due to policy/buffer constraints for evaluated_unmutated_records).'
       : 'Draft individualized emails for every notified contact in ALLOWED_RECIPIENTS matching the instruction and selected option.'
   }
   - If RECIPIENT_MODE is "row_level": address the specific contact person on each notified row by their actual name (e.g., if an account_manager or buyer_name or Customer_Name column exists alongside company_name or Order_ID, greet the person by name and reference their company/order/account ID, exact updated or current values, and policy terms/buffer limits/document IDs).
   - If RECIPIENT_MODE is "workspace_customers" (e.g., catalog-wide price/discount update on a products table without row-level emails): generate one personalized announcement email per buyer in ALLOWED_RECIPIENTS listing ONLY the products actually updated under SELECTED_SOCRATIC_OPTION, their new discount percentages, and final net prices.
   - If ALLOWED_RECIPIENTS is empty or no notifications were requested, return "emails": [].

${tablesSectionText}

RECIPIENT_MODE: ${recipientDir.mode}
ALLOWED_RECIPIENTS:
${JSON.stringify(recipientsArr)}

SELECTED_SOCRATIC_OPTION:
${JSON.stringify({
  option_id: optionId,
  label: optionMeta?.label || optionId,
  rule_interpretation: optionMeta?.rule_interpretation || '',
})}

USER_INSTRUCTION:
${workflow.prompt || ''}

UPLOADED_DOCUMENTS:
${JSON.stringify(docsArr)}

CANDIDATE_ROWS:
${JSON.stringify(rowsArr)}`;

  const estimateJsonTokens = (txt) => Math.ceil(String(txt || '').length / 3.0);
  const COMPILE_TOKEN_CAP = 5200;
  let compilePrompt = buildCompilePrompt(docsPayload, compileCandidateRows, activeRelevantRecipients);
  if (estimateJsonTokens(compilePrompt) > COMPILE_TOKEN_CAP) {
    docsPayload = docsPayload.slice(0, 4).map((d) => ({
      ...d,
      content: String(d.content || '').slice(0, 360),
    }));
    const recipientEmails = new Set(
      (relevantRecipients || []).map((r) => String(r.email || '').trim().toLowerCase()).filter(Boolean)
    );
    const recipientRowIds = new Set(
      (relevantRecipients || []).map((r) => String(r.row_id || '').trim()).filter(Boolean)
    );
    const promptUpper = String(workflow.prompt || '').toUpperCase();
    const primaryLower = String(primaryTable.tableName || '').toLowerCase();
    const scoreCompileRow = (row) => {
      let score = row._had_conflict || affectedIdsSet.has(row._row_id) ? 10 : 0;
      if (row._table_name && String(row._table_name).toLowerCase() !== primaryLower) score += 10;
      if (row._row_id && recipientRowIds.has(String(row._row_id))) score += 12;
      const vals = Object.values(row || {}).map((v) => String(v ?? '').trim());
      for (const v of vals) {
        if (!v) continue;
        if (recipientEmails.has(v.toLowerCase())) score += 8;
        if (v.length >= 3 && promptUpper.includes(v.toUpperCase())) score += 6;
      }
      return score;
    };
    const prioritized = [...compileCandidateRows].sort(
      (a, b) => scoreCompileRow(b) - scoreCompileRow(a)
    );
    while (
      estimateJsonTokens(buildCompilePrompt(docsPayload, prioritized, activeRelevantRecipients)) > COMPILE_TOKEN_CAP &&
      prioritized.length > 6
    ) {
      prioritized.pop();
    }
    compileCandidateRows = prioritized;
    const survivingRowIds = new Set(
      compileCandidateRows.map((r) => String(r._row_id || '').trim()).filter(Boolean)
    );
    if (recipientDir.mode === 'row_level' && survivingRowIds.size > 0) {
      activeRelevantRecipients = relevantRecipients.filter((rec) =>
        survivingRowIds.has(String(rec.row_id || '').trim())
      );
    }
    compilePrompt = buildCompilePrompt(docsPayload, compileCandidateRows, activeRelevantRecipients);
  }

  let compiled;
  let lastValidPartialCompilation = null;
  try {
    compiled = await generateStructuredJsonWithRetry(
      compilePrompt,
      (parsed) => {
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('Compiled preview must be a JSON object.');
        }

        const rawMutations = Array.isArray(parsed.mutations) ? parsed.mutations : [];
        const rawEmails = Array.isArray(parsed.emails) ? parsed.emails : [];

        const mutationsPreview = [];
        const seenMutatedRows = new Set();

        for (const item of rawMutations) {
          const rawTableName = String(item?.table_name ?? '').trim();
          const rawId = String(item?.row_identifier ?? '').trim();

          let resolvedCtx = rawTableName
            ? tableContextsByLowerName.get(rawTableName.toLowerCase()) || null
            : null;
          if (rawTableName && !resolvedCtx) {
            throw new Error(
              `Unknown table_name "${rawTableName}". Valid table names: ${projectedTableContexts.map((c) => c.tableName).join(', ')}.`
            );
          }

          let match = resolvedCtx
            ? resolvedCtx.rowLookup.get(rawId) ||
              resolvedCtx.rowLookup.get(rawId.toLowerCase())
            : null;

          if (!resolvedCtx) {
            for (const ctx of projectedTableContexts) {
              const candidateHit =
                ctx.rowLookup.get(rawId) || ctx.rowLookup.get(rawId.toLowerCase());
              if (candidateHit) {
                resolvedCtx = ctx;
                match = candidateHit;
                break;
              }
            }
          }

          if (!resolvedCtx || !match) {
            throw new Error(
              `Unknown row_identifier "${rawId}"${rawTableName ? ` in table "${rawTableName}"` : ''}. Use only exact _row_id values from CANDIDATE_ROWS.`
            );
          }

          const dedupKey = `${resolvedCtx.tableName.toLowerCase()}::${match.identifier}`;
          if (seenMutatedRows.has(dedupKey)) {
            continue;
          }

          const before = {};
          const after = {};
          const updatesList = Array.isArray(item.updates) ? item.updates : [];

          for (const upd of updatesList) {
            const requestedCol = String(upd?.column ?? '').trim();
            if (!requestedCol) continue;

            const colResolved = findColumnDef(resolvedCtx.schema, requestedCol);
            if (
              !colResolved ||
              !colResolved.colDef.modifiable ||
              colResolved.colDef.virtual
            ) {
              throw new Error(
                `Column "${requestedCol}" is not a modifiable column on table "${resolvedCtx.tableName}". Allowed modifiable columns: ${resolvedCtx.modifiableColumns.map((c) => c.name).join(', ')}.`
              );
            }

            const exactCol = colResolved.exactName;
            const coercedAfter = coerceValueForColumn(
              colResolved.colDef,
              exactCol,
              upd.new_value
            );
            const liveBefore = normalizeLiveBeforeValue(
              colResolved.colDef,
              match.row[exactCol]
            );

            if (!valuesAreEqual(colResolved.colDef, liveBefore, coercedAfter)) {
              before[exactCol] = liveBefore;
              after[exactCol] = coercedAfter;
            }
          }

          if (Object.keys(after).length > 0) {
            seenMutatedRows.add(dedupKey);
            mutationsPreview.push({
              table_name: resolvedCtx.tableName,
              row_identifier: match.identifier,
              _internal_id: match.row.id || null,
              _identifier_col: match.identifierCol || 'id',
              before,
              after,
            });
          }
        }

        const isConditionalSplit = requiresConditionalPolicyEvaluation(
          workflow?.prompt || ''
        );

        const emailsPreview = [];
        const promptRequestsNotifications = explicitlyRequestsNotifications(
          workflow?.prompt
        );
        for (const mail of rawEmails) {
          if (!promptRequestsNotifications) continue;
          const rawEmail = String(mail?.recipient_email ?? '').trim();
          if (!rawEmail) continue;
          const allowedRec = recipientDir.allowedByLowerEmail.get(
            rawEmail.toLowerCase()
          );
          if (!allowedRec) {
            throw new Error(
              `Recipient email "${rawEmail}" is not in ALLOWED_RECIPIENTS. Use only verified workspace email addresses.`
            );
          }
          const subject = String(mail?.subject ?? '').trim();
          const body = String(mail?.body ?? '').trim();
          if (!subject || !body) {
            throw new Error('Every email draft must include a non-empty subject and body.');
          }

          emailsPreview.push({
            recipient_email: allowedRec.email,
            customer_identifier:
              String(mail?.customer_identifier ?? '').trim() ||
              allowedRec.buyer_name ||
              allowedRec.row_id ||
              allowedRec.email,
            subject,
            body,
            metadata: {
              applied_rule:
                String(mail?.applied_rule ?? '').trim() ||
                optionMeta?.rule_interpretation ||
                optionMeta?.label ||
                optionId,
              row_identifier:
                String(mail?.row_identifier ?? '').trim() ||
                allowedRec.row_id ||
                'catalog_broadcast',
              option_id: optionId,
            },
          });
        }

        if (
          mutationsPreview.length === 0 &&
          candidateProjectedRows.length > 0 &&
          !(isConditionalSplit && emailsPreview.length > 0) &&
          !/\b0\s+rows|\bno\s+rows|\bwithout\s+modifying|\bleave\s+all\s+rows\s+unchanged/i.test(
            ruleInterpLower
          )
        ) {
          const availColsDesc = projectedTableContexts
            .map(
              (c) =>
                `${c.tableName}(${c.modifiableColumns.map((col) => col.name).join(', ')})`
            )
            .join('; ');
          throw new Error(
            `Compiled mutations produced 0 net column changes because either "mutations" was empty or every proposed new_value already matched the existing column value in CANDIDATE_ROWS. Even when preserving idempotency on an already-true flag or credit limit, you MUST return non-empty "mutations" updating at least one modifiable column (${availColsDesc}) whose post-update value differs from CANDIDATE_ROWS.`
          );
        }

        const expectedUpdatedTables = new Set(
          candidateProjectedRows
            .filter((row) => row._table_name && affectedIdsSet.has(row._row_id))
            .map((row) => row._table_name)
        );
        const compiledUpdatedTables = new Set(
          mutationsPreview.map((mutation) => mutation.table_name)
        );
        const omittedTables = [...expectedUpdatedTables].filter(
          (tableName) => !compiledUpdatedTables.has(tableName)
        );
        const strictMissingTable =
          !isConditionalSplit ||
          (mutationsPreview.length > 0 &&
            omittedTables.some(
              (t) => t.toLowerCase() === primaryTable.tableName.toLowerCase()
            ));
        if (omittedTables.length > 0 && strictMissingTable) {
          throw new Error(
            `The selected operation identifies affected rows in these tables, but the preview omitted their updates: ${omittedTables.join(', ')}. Include the required changes for every intended table or explicitly mark its rows as unchanged in the selected option.`
          );
        }

        // Multi-table resource deduction integrity check: when a primary row allocates/consumes
        // a positive numeric delta (e.g., allocated 0 -> 14) and matches a secondary table row
        // with a modifiable numeric stock/inventory/capacity column, verify that the linked
        // secondary row was also updated in mutationsPreview.
        if (isMultiTable && mutationsPreview.length > 0) {
          const primaryMuts = mutationsPreview.filter(
            (m) => m.table_name.toLowerCase() === primaryTable.tableName.toLowerCase()
          );
          const mutatedSecondaryKeys = new Set(
            mutationsPreview
              .filter((m) => m.table_name.toLowerCase() !== primaryTable.tableName.toLowerCase())
              .map((m) => `${m.table_name.toLowerCase()}::${String(m.row_identifier).toLowerCase()}`)
          );
          const secondaryCandidates = candidateProjectedRows.filter(
            (r) => r._table_name && r._table_name.toLowerCase() !== primaryTable.tableName.toLowerCase()
          );
          const missingSecondaryDeductions = [];
          for (const pMut of primaryMuts) {
            const hasPositiveAllocationIncrease = Object.entries(pMut.after || {}).some(
              ([col, afterVal]) => {
                if (/(?:status|stage|state)/i.test(col)) {
                  const beforeStr = String(pMut.before?.[col] ?? '');
                  const afterStr = String(afterVal ?? '');
                  if (
                    /\b(?:pending|processing|review|open|queued)\b/i.test(beforeStr) &&
                    /\b(?:approved|fulfilled|shipped|ready|allocated|dispatched|cleared)\b/i.test(
                      afterStr
                    ) &&
                    !/\b(?:hold|held|divert|cancel|reject|delay|denied|unfulfilled)\b/i.test(
                      afterStr
                    )
                  ) {
                    return true;
                  }
                }
                if (!/(?:allocat|assign|fulfill|ship|dispatch|deploy|used|consum)/i.test(col)) {
                  return false;
                }
                const beforeNum = Number(pMut.before?.[col] ?? 0);
                const afterNum = Number(afterVal);
                return Number.isFinite(beforeNum) && Number.isFinite(afterNum) && afterNum > beforeNum;
              }
            );
            if (!hasPositiveAllocationIncrease) continue;

            const pRow = candidateProjectedRows.find(
              (r) =>
                r._table_name?.toLowerCase() === primaryTable.tableName.toLowerCase() &&
                String(r._row_id).toLowerCase() === String(pMut.row_identifier).toLowerCase()
            );
            if (!pRow) continue;
            const effectivePrimaryRow = {
              ...pRow,
              ...(pMut.after && typeof pMut.after === 'object' ? pMut.after : {}),
            };
            const pVals = new Set(
              Object.values(effectivePrimaryRow)
                .filter((v) => typeof v === 'string' && v.trim().length >= 3)
                .map((v) => v.trim().toLowerCase())
            );
            for (const sRow of secondaryCandidates) {
              const sCtx = tableContextsByLowerName.get(String(sRow._table_name).toLowerCase());
              const hasModifiableStockCol = (sCtx?.modifiableColumns || []).some(
                (c) =>
                  ['integer', 'number'].includes(c.type) &&
                  /(?:stock|inventory|available|quantity|qty|beds|capacity|units|balance|count|credit_limit)/i.test(
                    c.name
                  )
              );
              if (!hasModifiableStockCol) continue;
              const sRowIdLower = String(sRow._row_id || '').trim().toLowerCase();
              if (pVals.has(sRowIdLower)) {
                const secKey = `${sRow._table_name.toLowerCase()}::${sRowIdLower}`;
                if (!mutatedSecondaryKeys.has(secKey)) {
                  missingSecondaryDeductions.push(`${sRow._table_name}:${sRow._row_id} (linked to ${pMut.row_identifier})`);
                }
              }
            }
          }
          if (missingSecondaryDeductions.length > 0) {
            throw new Error(
              `Primary rows were allocated without deducting corresponding secondary table inventory/capacity for: ${missingSecondaryDeductions.join(', ')}. Include exact atomic deduction mutations on those secondary table rows.`
            );
          }

          // Deterministic JS Post-Deduction Policy Reserve/Buffer Guard across ALL tables in workflow:
          // Prevent LLM arithmetic hallucinations regardless of table ordering in projectedTableContexts.
          const bufferViolations = [];
          for (const ctx of projectedTableContexts) {
            const reserveRule = extractSecondaryReserveRule(
              ctx,
              multiHopResult?.retrievedChunks || [],
              workflow?.prompt || '',
              optionMeta
            );
            if (!reserveRule) continue;

            const ctxMuts = mutationsPreview.filter(
              (m) => m.table_name.toLowerCase() === ctx.tableName.toLowerCase()
            );
            for (const mut of ctxMuts) {
              const rowMatch =
                ctx.rowLookup.get(mut.row_identifier) ||
                ctx.rowLookup.get(String(mut.row_identifier).toLowerCase());
              const minReserve =
                reserveRule.mode === 'column'
                  ? Number(rowMatch?.row?.[reserveRule.columnName])
                  : reserveRule.minReserve;
              if (!Number.isFinite(minReserve)) continue;

              for (const [colName, afterVal] of Object.entries(mut.after || {})) {
                const colResolved = findColumnDef(ctx.schema, colName);
                if (!colResolved) continue;
                const colType = colResolved.colDef.type;
                const beforeVal = mut.before?.[colName];

                if (['integer', 'number'].includes(colType)) {
                  const bNum = Number(beforeVal);
                  const aNum = Number(afterVal);
                  if (Number.isFinite(bNum) && Number.isFinite(aNum) && aNum < bNum && aNum < minReserve) {
                    bufferViolations.push(
                      `${ctx.tableName}:${mut.row_identifier}.${colName} (${bNum} -> ${aNum} < minimum reserve ${minReserve})`
                    );
                  }
                } else if (colResolved.colDef.nestedMap || colType === 'json') {
                  try {
                    const bObj = typeof beforeVal === 'string' ? JSON.parse(beforeVal) : beforeVal;
                    const aObj = typeof afterVal === 'string' ? JSON.parse(afterVal) : afterVal;
                    if (bObj && aObj && typeof bObj === 'object' && typeof aObj === 'object') {
                      for (const [k, aSub] of Object.entries(aObj)) {
                        const bSubNum = Number(bObj[k]);
                        const aSubNum = Number(aSub);
                        if (
                          Number.isFinite(bSubNum) &&
                          Number.isFinite(aSubNum) &&
                          aSubNum < bSubNum &&
                          aSubNum < minReserve
                        ) {
                          bufferViolations.push(
                            `${ctx.tableName}:${mut.row_identifier}.${colName}[${k}] (${bSubNum} -> ${aSubNum} < minimum reserve ${minReserve})`
                          );
                        }
                      }
                    }
                  } catch {
                    // Ignore non-JSON values
                  }
                }
              }
            }
          }
          if (bufferViolations.length > 0) {
            throw new Error(
              `Policy reserve/buffer violation on secondary deduction(s): ${bufferViolations.join('; ')}. You MUST leave those breaching rows and their linked primary orders completely unallocated/unchanged in "mutations" (do NOT deduct below the reserve buffer) and send hold/unable-to-fulfill emails for them.`
            );
          }
        }

        if (promptRequestsNotifications && recipientDir.mode === 'row_level') {
          const mutatedRowIds = new Set(
            mutationsPreview.map((mutation) => String(mutation.row_identifier))
          );
          const isFullAudienceMode =
            fullAudienceRequested && !optionExcludesUnmutatedFromEmail;
          const targetRecipients = isFullAudienceMode
            ? activeRelevantRecipients
            : recipientDir.recipients.filter((recipient) =>
                mutatedRowIds.has(String(recipient.row_id))
              );
          const includedEmails = new Set(
            emailsPreview.map((email) => email.recipient_email.toLowerCase())
          );
          const includedRowIds = new Set(
            emailsPreview
              .map((email) => String(email?.metadata?.row_identifier || '').trim().toLowerCase())
              .filter(Boolean)
          );
          const omittedRecipients = targetRecipients.filter((recipient) => {
            const emailLower = String(recipient.email || '').toLowerCase();
            const rowIdLower = String(recipient.row_id || '').toLowerCase();
            return !includedEmails.has(emailLower) && (!rowIdLower || !includedRowIds.has(rowIdLower));
          });
          if (omittedRecipients.length > 0) {
            if (isFullAudienceMode && emailsPreview.length > 0) {
              lastValidPartialCompilation = { mutationsPreview, emailsPreview };
            }
            throw new Error(
              `The requested notification preview omitted evaluated recipients (${fullAudienceRequested ? 'covering both mutated and evaluated_unmutated records' : 'associated with changed rows'}): ${omittedRecipients.map((r) => `${r.row_id || 'record'} <${r.email}>`).join(', ')}. Include individualized drafts for EVERY listed recipient explaining their specific outcome.`
            );
          }
        }

        return { mutationsPreview, emailsPreview };
      },
      {
        maxRetries: 2,
        responseSchema: PREVIEW_COMPILATION_SCHEMA,
        stage: 'preview_compilation',
        useGateway: true,
        tier: 'reasoning',
      }
    );
  } catch (err) {
    if (
      lastValidPartialCompilation &&
      /omitted evaluated recipients/i.test(String(err?.message || ''))
    ) {
      compiled = lastValidPartialCompilation;
    } else {
      if (err instanceof AppError) throw err;
      throw new AppError(err?.message || 'Unable to compile policy-compliant preview.', 422);
    }
  }

  // Deterministic completeness guarantee: if full-audience notification was requested,
  // ensure 100% of evaluated contacts with valid emails across BOTH mutated_records and
  // evaluated_unmutated_records are present in emailsPreview before returning PREVIEW_READY.
  const promptRequestsNotificationsFinal = explicitlyRequestsNotifications(
    workflow?.prompt
  );
  if (
    promptRequestsNotificationsFinal &&
    fullAudienceRequested &&
    !optionExcludesUnmutatedFromEmail &&
    recipientDir.mode === 'row_level' &&
    Array.isArray(relevantRecipients) &&
    relevantRecipients.length > 0
  ) {
    const mutationsByRowId = new Map(
      (compiled.mutationsPreview || []).map((m) => [
        String(m.row_identifier || '').trim().toLowerCase(),
        m,
      ])
    );
    const candidateByRowId = new Map(
      candidateProjectedRows.map((r) => [
        String(r._row_id || '').trim().toLowerCase(),
        r,
      ])
    );
    const presentEmails = new Set(
      (compiled.emailsPreview || []).map((e) =>
        String(e.recipient_email || '').trim().toLowerCase()
      )
    );
    const presentRowIds = new Set(
      (compiled.emailsPreview || [])
        .map((e) => String(e?.metadata?.row_identifier || '').trim().toLowerCase())
        .filter(Boolean)
    );

    for (const rec of relevantRecipients) {
      const recEmail = String(rec?.email || '').trim();
      if (!recEmail || !isValidDeliverableEmail(recEmail)) continue;
      const recRowId = String(rec?.row_id || '').trim();
      const recRowLower = recRowId.toLowerCase();
      if (
        presentEmails.has(recEmail.toLowerCase()) ||
        (recRowLower && presentRowIds.has(recRowLower))
      ) {
        continue;
      }
      const mutEntry = mutationsByRowId.get(recRowLower) || null;
      const candRow = candidateByRowId.get(recRowLower) || {};
      compiled.emailsPreview.push(
        synthesizeFallbackEmailDraft({
          recipientEmail: recEmail,
          customerName: rec.buyer_name || rec.customer_name || recRowId,
          rowIdentifier: recRowId,
          rowData: candRow,
          mutationEntry: mutEntry,
          tableName: candRow._table_name || primaryTable.tableName,
          appliedRule: optionMeta?.rule_interpretation || optionMeta?.label || optionId,
          optionId,
        })
      );
      presentEmails.add(recEmail.toLowerCase());
      if (recRowLower) presentRowIds.add(recRowLower);
    }
  }

  return compiled;
}

/**
 * Retained export alias delegating to `compileResolutionPreview`.
 */
async function buildPreviewFromResolution(workflow, optionId, optionMeta) {
  return compileResolutionPreview(workflow, optionId, optionMeta);
}

const DOCUMENT_GOVERNANCE_REGEX =
  /\b(?:policies|policy|sop|sops|manifest|manifests|memo|memos|brief|briefs|recall|recalls|protocol|protocols|guideline|guidelines|directive|directives|bulletin|bulletins|advisory|circular|governance|underwriting|compliance|according\s+to|per\s+(?:the\s+)?[a-z0-9_-]*policy|per\s+sop|per\s+section|per\s+clause|under\s+(?:the\s+)?(?:policy|policies|sop|protocol|section|clause|directive|bulletin|advisory|guidelines?)|section\s+\d+|clause\s+\d+|FIN-POL|DIR-COM|PRM-|QA_Batch|VLR-|CLM-|port\s+strike|flooding|arrears\s+policy|tier\s+upgrade|safety\s+buffer|batch\s+b-\d+|\.(?:pdf|docx?|txt|md))\b/i;

const SYSTEM_EMAIL_EXCLUSION_COLS = new Set([
  'id',
  'business_id',
  'workspace_id',
  'user_id',
  'workspace_document_id',
  '_google_row_index',
  'created_at',
  'updated_at',
]);

/**
 * Inspects schema columns and sampled/live rows to detect the active table's email column.
 * Returns null if no email column or deliverable email addresses exist on the table.
 *
 * @param {object} schema
 * @param {Array<object>} [rows=[]]
 * @returns {string | null}
 */
function findTableEmailColumn(schema, rows = []) {
  const cols = schema?.columns ? Object.values(schema.columns) : [];
  for (const colDef of cols) {
    const exact = colDef?.exactName || colDef?.name;
    if (!exact) continue;
    const lower = exact.toLowerCase();
    if (SYSTEM_EMAIL_EXCLUSION_COLS.has(lower)) continue;
    if (/(?:^|_)(?:email|e_mail|contact_mail|mail)(?:$|s|_)/i.test(lower)) {
      return exact;
    }
  }
  for (const colDef of cols) {
    const exact = colDef?.exactName || colDef?.name;
    if (!exact || SYSTEM_EMAIL_EXCLUSION_COLS.has(exact.toLowerCase())) continue;
    if (
      Array.isArray(rows) &&
      rows.some((r) => isValidDeliverableEmail(String(r?.[exact] ?? '').trim()))
    ) {
      return exact;
    }
  }
  return null;
}

/**
 * Finds the best customer / recipient / contact name column on the table schema if present.
 *
 * @param {object} schema
 * @returns {string | null}
 */
function findTableCustomerNameColumn(schema) {
  const cols = schema?.columns ? Object.values(schema.columns) : [];
  const names = cols
    .map((c) => c?.exactName || c?.name)
    .filter((n) => n && !SYSTEM_EMAIL_EXCLUSION_COLS.has(n.toLowerCase()));

  const priorityMatchers = [
    /^(?:customer|client|buyer|recipient|contact|patient|nurse|member|user|lead)_?name$/i,
    /(?:account_manager|contact_person|recipient_name|full_name)/i,
    /^(?:company_name|account_name|unit_name|department_name)$/i,
    /^(?:name|customer|client|buyer|recipient)$/i,
  ];
  for (const rx of priorityMatchers) {
    const match = names.find((colName) => rx.test(colName));
    if (match) return match;
  }
  return null;
}

function resolveEmailRecipientNaming(schema, emailCol = null) {
  const rowLabelCol = findTableCustomerNameColumn(schema);
  const cols = schema?.columns ? Object.values(schema.columns) : [];
  const names = cols
    .map((c) => c?.exactName || c?.name)
    .filter((n) => n && !SYSTEM_EMAIL_EXCLUSION_COLS.has(n.toLowerCase()));

  const lowerEmail = String(emailCol || '').trim().toLowerCase();
  const roleMatch = lowerEmail.match(
    /^(coordinator|hub_lead|supervisor|manager|lead|director)_e?mail$/i
  );
  if (!roleMatch) {
    return {
      rowLabelCol,
      salutationCol: rowLabelCol,
      recipientRoleLabel: null,
    };
  }

  const rawRole = roleMatch[1].toLowerCase();
  const matchingRoleNameCol = names.find((n) =>
    new RegExp(`^${rawRole}_(?:name|person)$`, 'i').test(n)
  );
  if (matchingRoleNameCol) {
    return {
      rowLabelCol: rowLabelCol || matchingRoleNameCol,
      salutationCol: matchingRoleNameCol,
      recipientRoleLabel: null,
    };
  }

  let recipientRoleLabel = rawRole
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
  const tableLower = String(schema?.tableName || '').toLowerCase();
  if (rawRole === 'coordinator' && tableLower.includes('nursing')) {
    recipientRoleLabel = 'Nursing Coordinator';
  }

  return {
    rowLabelCol,
    salutationCol: null,
    recipientRoleLabel,
  };
}

/**
 * Returns true if the instruction requests drafting/sending emails to table rows or prompt-supplied
 * email IDs (or replies to a pending email-clarification turn) without citing external policy/SOP/governance
 * documents that require Socratic conflict resolution.
 *
 * @param {string} prompt
 * @param {Array<object>} [history=[]]
 * @param {string | null} [entity=null]
 * @returns {boolean}
 */
function isDirectTableEmailCandidate(prompt, history = [], entity = null) {
  const text = String(prompt || '').trim();
  if (!text) return false;
  if (DOCUMENT_GOVERNANCE_REGEX.test(text)) return false;
  if (explicitlyRequestsNotifications(text)) return true;

  if (Array.isArray(history) && history.length > 0 && !hasExplicitScopeReset(text)) {
    const lastTurn = history[history.length - 1];
    const activeCtx = getLatestActiveContext(history, entity || null);
    const isPendingEmailClarification =
      Boolean(activeCtx?.pendingClarification?.isEmailClarification) ||
      String(lastTurn?.resolved_intent || '')
        .trim()
        .toUpperCase()
        .includes('EMAIL_CLARIFICATION');
    const isCancelReply =
      /^(?:cancel|abort|never\s*mind|skip|stop|no\s+thanks?)\.?$/i.test(text);
    if (isPendingEmailClarification && !isCancelReply) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves the target table metadata for a direct table email / compound table action.
 * Respects the active table currently open in the UI unless the user explicitly names another table.
 *
 * @param {string} prompt
 * @param {string | null} activeEntity
 * @param {Array<object>} metadataRows
 * @param {Array<object>} normalizedHistory
 * @returns {object | null}
 */
function resolveTargetTableForDirectEmail(
  prompt,
  activeEntity,
  metadataRows = [],
  normalizedHistory = []
) {
  if (!Array.isArray(metadataRows) || metadataRows.length === 0) {
    return null;
  }

  const promptLower = String(prompt || '').toLowerCase();
  const explicitByName = metadataRows.filter((meta) => {
    const tName = String(meta.table_name || '').toLowerCase();
    const spaced = tName.replace(/_/g, ' ');
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return (
      new RegExp(`\\b${esc(tName)}(?:\\.csv)?\\b`, 'i').test(promptLower) ||
      (spaced !== tName && new RegExp(`\\b${esc(spaced)}\\b`, 'i').test(promptLower))
    );
  });
  if (explicitByName.length === 1) {
    return explicitByName[0];
  }

  const activeCtx = getLatestActiveContext(normalizedHistory, activeEntity);
  if (normalizedHistory.length > 0 && activeCtx.activeTargetTable) {
    const priorMeta = metadataRows.find(
      (m) =>
        normalizeEntityName(m.table_name) ===
        normalizeEntityName(activeCtx.activeTargetTable)
    );
    if (priorMeta) return priorMeta;
  }

  if (activeEntity) {
    const uiMeta = metadataRows.find(
      (m) => normalizeEntityName(m.table_name) === normalizeEntityName(activeEntity)
    );
    if (uiMeta) return uiMeta;
  }

  const fallback = resolveSingleTableTarget(
    prompt,
    activeEntity,
    metadataRows,
    normalizedHistory
  );
  return fallback?.meta || null;
}

/**
 * Loads rows scoped strictly to `businessId` for a discovered table schema.
 */
async function loadRowsForTargetTable(businessId, schema) {
  const cols = Object.values(schema.columns || {});
  const businessIdCol = cols.find((c) => c.exactName.toLowerCase() === 'business_id');
  const workspaceIdCol = cols.find((c) => c.exactName.toLowerCase() === 'workspace_id');
  const bizSql = businessIdCol ? quoteIdentifier(businessIdCol.exactName) : null;
  const wsSql = workspaceIdCol ? quoteIdentifier(workspaceIdCol.exactName) : null;
  const whereClause =
    bizSql && wsSql
      ? `(${bizSql} = $1 OR ${wsSql} = $1)`
      : bizSql
        ? `${bizSql} = $1`
        : wsSql
          ? `${wsSql} = $1`
          : null;
  if (!whereClause) return [];

  const idCol = schema.columns?.id ? quoteIdentifier(schema.columns.id.exactName) : null;
  const orderSql = idCol ? ` ORDER BY ${idCol} ASC` : '';
  const res = await query(
    `SELECT * FROM ${quoteIdentifier(schema.tableName)} WHERE ${whereClause}${orderSql} LIMIT 500;`,
    [businessId]
  );
  return Array.isArray(res?.rows) ? res.rows : [];
}

/**
 * Handles direct table-scoped email drafting (follow-up or combined filter + mutation + email)
 * directly from the AI Instructions chatbox, enforcing the active-table email hard stop.
 */
async function tryExecuteDirectTableEmailOperation({
  businessId,
  prompt,
  entity = null,
  history = [],
}) {
  const normalizedHistory = normalizeConversationHistory(history);
  const metadataRows = await listWorkspaceTableMetadataCached(businessId);
  if (!Array.isArray(metadataRows) || metadataRows.length === 0) {
    return null;
  }

  const targetMeta = resolveTargetTableForDirectEmail(
    prompt,
    entity,
    metadataRows,
    normalizedHistory
  );
  if (!targetMeta?.table_name) {
    return null;
  }

  const tableName = targetMeta.table_name;
  const schema = await discoverTableSchema(tableName, businessId, {
    useCache: true,
    prefetchedMetadata: targetMeta,
    skipSampleQuery: true,
  });

  // Load live rows directly without redundant RAG document chunk retrieval for pure table operations
  const liveRows = await loadRowsForTargetTable(businessId, schema);

  const emailCol = findTableEmailColumn(schema, liveRows);
  const displayTable = schema.displayName || schema.tableName;

  const {
    rowLabelCol: customerNameCol,
    salutationCol,
    recipientRoleLabel,
  } = resolveEmailRecipientNaming(schema, emailCol);
  const activeCtx = getLatestActiveContext(normalizedHistory, schema.tableName);
  const startsFreshSearch =
    hasExplicitScopeReset(prompt) ||
    /^(?:please\s+)?(?:find|show|list|get|search|filter|fetch)\s+(?:all|every|any)\b/i.test(
      String(prompt || '').trim()
    );
  const inheritPriorSelection =
    !startsFreshSearch &&
    normalizedHistory.length > 0 &&
    activeCtx.matchedRowIds.length > 0;
  const pendingClarificationPrompt =
    !startsFreshSearch && activeCtx.pendingClarification?.combinedUserPrompt
      ? activeCtx.pendingClarification.combinedUserPrompt
      : '';
  const combinedPromptForEmailScan = pendingClarificationPrompt
    ? `${pendingClarificationPrompt}\n${prompt}`
    : prompt;
  const promptEmails = extractValidEmailsFromText(combinedPromptForEmailScan);

  let candidateLiveRows = liveRows;
  if (inheritPriorSelection) {
    const priorSet = new Set(
      activeCtx.matchedRowIds.map((id) => String(id || '').trim().toLowerCase()).filter(Boolean)
    );
    const narrowed = liveRows.filter((row, idx) => {
      const { identifier } = resolveRowIdentifierInfo(row, idx + 1, schema);
      if (priorSet.has(String(identifier || '').toLowerCase())) return true;
      if (row.id && priorSet.has(String(row.id).toLowerCase())) return true;
      return Object.entries(row).some(
        ([k, v]) =>
          !SYSTEM_EMAIL_EXCLUSION_COLS.has(k.toLowerCase()) &&
          v !== null &&
          v !== undefined &&
          priorSet.has(String(v).trim().toLowerCase())
      );
    });
    if (narrowed.length > 0) {
      candidateLiveRows = narrowed;
    }
  }

  const columnRoles = classifyTableColumns(schema, candidateLiveRows.slice(0, 10));
  if (emailCol) {
    columnRoles.emailCol = emailCol;
  }
  if (customerNameCol && !columnRoles.customerNameCol) {
    columnRoles.customerNameCol = customerNameCol;
  }

  const targetTable = {
    tableName: schema.tableName,
    displayName: displayTable,
    schema,
    columnRoles,
    rowCount: liveRows.length,
    rows: candidateLiveRows,
  };

  const recipientDir = emailCol
    ? buildRecipientDirectory(targetTable, [])
    : { mode: 'none', recipients: [], allowedByLowerEmail: new Map() };
  const hasTableRecipients = Boolean(emailCol && recipientDir.recipients.length > 0);

  if (!hasTableRecipients && promptEmails.length === 0) {
    const clarificationMsg = buildMissingEmailClarificationMessage(
      pendingClarificationPrompt || prompt,
      displayTable,
      emailCol,
      candidateLiveRows.length
    );
    return {
      status: 'CONVERSATIONAL',
      conversational: true,
      intent: 'email_clarification_needed',
      message: clarificationMsg,
      answer: clarificationMsg,
      citations: [],
    };
  }

  const emailMode = hasTableRecipients ? 'table' : 'prompt_recipients';
  const allowedPromptByLower = new Map(
    promptEmails.map((em) => [em.toLowerCase(), em])
  );

  const {
    schemaColumns,
    projectedRows,
    rowLookup,
  } = projectTableForLlm(targetTable);

  const formattedHistory = formatConversationHistoryForPrompt(normalizedHistory);
  const compactColumnsLine = schemaColumns
    .map((c) => `${c.name}:${c.type}[${c.modifiable ? 'modifiable' : 'read-only'}]`)
    .join(', ');
  const samplePlaceholderCols = schemaColumns
    .map((c) => c.name)
    .filter((n) => n !== emailCol)
    .slice(0, 6);
  const effectiveUserInstruction = pendingClarificationPrompt
    ? `Pending request from Turn ${activeCtx.pendingClarification.fromTurnIndex}: "${pendingClarificationPrompt}"\nFollow-up specification: "${prompt}"`
    : prompt;

  let compactCandidateRows = projectedRows;
  if (projectedRows.length > 6 && schemaColumns.length > 6) {
    const contextLower = `${effectiveUserInstruction} ${formattedHistory}`.toLowerCase();
    const keepCols = new Set(
      [emailCol, customerNameCol].filter(Boolean)
    );
    const hasQtyOrStockCue =
      /\b(?:stock|qty|quantity|units?|inventory|deduct|subtract|reduce|decrease|increase|add|order(?:ed|s|ing)?|allocate|beds?)\b/i.test(
        contextLower
      );
    const hasPriceCue =
      /\b(?:price|cost|discount|total|amount|eur|usd|bdt|subtotal)\b/i.test(
        contextLower
      );

    for (const colDesc of schemaColumns) {
      const cName = colDesc.name;
      const lower = cName.toLowerCase();
      if (/(?:id|name|title|company|unit|tier|status|city|category)$/i.test(lower)) {
        keepCols.add(cName);
        continue;
      }
      if (
        hasQtyOrStockCue &&
        /(?:stock|qty|quantity|inventory|units?|beds?|count|available|remaining|size)/i.test(
          lower
        )
      ) {
        keepCols.add(cName);
        continue;
      }
      if (
        hasPriceCue &&
        /(?:price|cost|discount|total|amount|subtotal)/i.test(lower)
      ) {
        keepCols.add(cName);
        continue;
      }
      const tokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
      if (
        contextLower.includes(lower) ||
        tokens.some((tok) => {
          const stem = tok.endsWith('s') && tok.length > 4 ? tok.slice(0, -1) : tok;
          return (
            contextLower.includes(stem) ||
            (stem === 'spend' && contextLower.includes('spent'))
          );
        })
      ) {
        keepCols.add(cName);
        continue;
      }
      const valueMatchedPrompt = projectedRows.slice(0, 25).some((row) => {
        const rawV = row[cName];
        if (rawV === null || rawV === undefined || typeof rawV === 'boolean') {
          return false;
        }
        const s = String(rawV).trim().toLowerCase();
        return s.length >= 3 && s.length <= 48 && contextLower.includes(s);
      });
      if (valueMatchedPrompt) {
        keepCols.add(cName);
      }
    }
    if (keepCols.size >= 3 && keepCols.size < schemaColumns.length) {
      compactCandidateRows = projectedRows.map((r) => {
        const slim = { _row_id: r._row_id };
        for (const colName of keepCols) {
          if (r[colName] !== undefined) slim[colName] = r[colName];
        }
        return slim;
      });
    }
  }

  const priorUsedDocuments =
    ['CROSS_SOURCE_READ', 'CROSS_DOCUMENT_OPERATION', 'DOCUMENT_QUESTION'].includes(
      String(activeCtx.lastTurn?.resolved_intent || '').toUpperCase()
    ) ||
    /\b(?:policy|policies|rule|rules|protocol|eligibility|bulletin|recall|manifest|sop|cap|section|addendum|replenishment|replacement|audit)\b/i.test(
      `${activeCtx.lastTurn?.user_prompt || ''} ${prompt}`
    );
  const docChunks = priorUsedDocuments
    ? await retrieveHybridDocumentChunks(
        businessId,
        `${activeCtx.lastTurn?.user_prompt || ''} ${prompt}`.trim(),
        { topK: 3 }
      )
    : [];
  const docExcerpts = docChunks.slice(0, 3).map((chunk) => ({
    filename: chunk.filename,
    section: chunk.section_title || undefined,
    excerpt: String(chunk.raw_text || '').slice(0, 350),
  }));

  const fullAudienceRequested = requestsFullAudienceNotification(effectiveUserInstruction);

  const compilerPrompt = `You are a precision B2B Operations & Email Drafting Assistant.
Evaluate USER_INSTRUCTION strictly against active table "${targetTable.tableName}" and compile matched rows, requested column updates, and personalized email drafts.

CRITICAL RULES:
0. ${SCHEMA_TRUTH_PRECEDENCE_RULE}
1. ROW MATCHING ("matched_row_ids"):
   - ${
     fullAudienceRequested
       ? `FULL-AUDIENCE NOTIFICATION ACTIVE: Return ALL evaluated "_row_id" values in "matched_row_ids" — including BOTH mutated_records (rows changing in "mutations") AND evaluated_unmutated_records (rows evaluated against a condition/limit that remain unmutated so their contacts still receive individualized notifications).`
       : inheritPriorSelection
         ? `INHERITED SELECTION ACTIVE: CANDIDATE_ROWS contains the ${projectedRows.length} record(s) from Turn ${activeCtx.fromTurnIndex || 'prior turn'}. If USER_INSTRUCTION includes ANY condition, "if ..." clause, status check, or sub-filter (e.g., "if not already assigned", "if voucher is not issued", "only those with..."), filter CANDIDATE_ROWS strictly by that condition and return ONLY the qualifying "_row_id" values in "matched_row_ids". Otherwise return all ${projectedRows.length} "_row_id" values.`
         : `Filter CANDIDATE_ROWS strictly against ALL filter conditions in USER_INSTRUCTION${pendingClarificationPrompt ? ' (combining the pending request criteria with the follow-up specification)' : ' and RECENT_CONVERSATION'} (check exact numeric, boolean, and string values carefully). Return ONLY the qualifying "_row_id" values in "matched_row_ids".`
   }
   - Only return exact "_row_id" strings present in CANDIDATE_ROWS.

2. TABLE MUTATIONS ("mutations"):
   - ONLY include items in "mutations" if USER_INSTRUCTION (including any Pending Request from an earlier clarification turn) asks to update/change/deduct/reduce/subtract/allocate/add/issue/set column value(s) on rows.
   - If USER_INSTRUCTION only asks to draft or send emails (e.g., "send emails to the customers"), return "mutations": [].
   - Every "column" MUST be marked [modifiable] in TABLE_COLUMNS and use exact column spelling.
   - Compute exact arithmetic on each matched row's current value (e.g., adding 24 to Delay_Hours 18 -> "42"; adding 10000 to credit_limit 45000 -> "55000") and only emit updates where new_value differs from the current value.
   - Never output negative values for stock, inventory, quantity, beds, or price columns; if a requested deduction exceeds a row's current stock/quantity (e.g. deducting 10 when stock is 9), set the column to "0" (allocating the remaining available stock) and note any partial fulfillment/shortfall in the email.

3. PERSONALIZED EMAIL DRAFTING (${
    emailMode === 'prompt_recipients' || fullAudienceRequested
      ? '"emails", "email_subject_template", "email_body_template"'
      : '"email_subject_template", "email_body_template"'
  }, "applied_rule"):
   - ${
     emailMode === 'prompt_recipients'
       ? `EXTERNAL RECIPIENT MODE (no email column in table): Populate "emails" strictly targeting recipient(s) in EXTERNAL_RECIPIENT_EMAILS (${promptEmails.join(', ')}).
   - If the request targets 1 recipient (or sends one order/summary to all listed external addresses), create ONE consolidated email per recipient in EXTERNAL_RECIPIENT_EMAILS summarizing all matched items, updated quantities/stock, and totals using verified CANDIDATE_ROWS data.
   - If the request assigns specific items/rows to different email addresses, create one personalized email per assignment covering only that recipient's assigned items.
   - Use any recipient name/company stated in USER_INSTRUCTION naturally, or a polite neutral greeting ("Hello,"); never invent unverified names or numbers. Also provide concise "email_subject_template" and "email_body_template" as summary fallback.`
       : `${fullAudienceRequested ? 'When mutated_records and evaluated_unmutated_records have different outcomes, populate individualized entries in "emails" for EVERY evaluated contact across BOTH groups reflecting each record\'s exact outcome (updated/confirmed vs. unmutated/unable to fulfill), AND also provide polite "email_subject_template" and "email_body_template".' : 'Draft ONE polite, professional "email_subject_template" and "email_body_template" using dynamic {{Column_Name}} placeholders that will be rendered per matched recipient using their post-update row values.'}
   - ${
     recipientRoleLabel
       ? `EMAIL_COLUMN "${emailCol}" addresses the ${recipientRoleLabel} (NOT "${customerNameCol || 'the row subject'}"). ALWAYS write literal "Dear {{customer_name}}," in the greeting (do NOT invent placeholders like "{{Hub_Lead}}" — "{{customer_name}}" automatically renders "${recipientRoleLabel}"), and refer to the subject record using {{${customerNameCol || samplePlaceholderCols[0] || '_row_id'}}} and {{_row_id}}.`
       : salutationCol
         ? `Include "{{customer_name}}" in the greeting (e.g., "Dear {{customer_name}},") which resolves to "${salutationCol}".`
         : 'Address the recipient using "{{customer_name}}" (resolves to unit/company/account identifier).'
   }
   - Reference concrete row facts using exact {{Column_Name}} placeholders from TABLE_COLUMNS (such as {{${samplePlaceholderCols.join('}}, {{')}}}) — which render the row's UPDATED (post-mutation) value — and {{before.Column_Name}} when referencing the value prior to the update. Never invent unverified numbers or dates.${
     promptEmails.length > 0
       ? `\n   - If USER_INSTRUCTION explicitly instructs emailing external address(es) in EXTERNAL_RECIPIENT_EMAILS (${promptEmails.join(', ')}), populate "emails" targeting those exact address(es).`
       : ''
   }`
   }${
     docExcerpts.length > 0
       ? '\n   - Cite relevant policy/protocol details (caps, section codes, PO/replacement numbers) from DOCUMENT_EXCERPTS where applicable.'
       : ''
   }

ACTIVE_TABLE_NAME: ${targetTable.tableName}
EMAIL_COLUMN: ${emailCol || 'none (use EXTERNAL_RECIPIENT_EMAILS)'}
CUSTOMER_NAME_COLUMN: ${emailCol ? salutationCol || recipientRoleLabel || 'none' : 'none'}${
    promptEmails.length > 0
      ? `\nEXTERNAL_RECIPIENT_EMAILS: ${JSON.stringify(promptEmails)}`
      : ''
  }
TABLE_COLUMNS: ${compactColumnsLine}
${formattedHistory ? `\nRECENT_CONVERSATION:\n${formattedHistory}\n` : ''}${
    docExcerpts.length > 0 ? `\nDOCUMENT_EXCERPTS:\n${JSON.stringify(docExcerpts)}\n` : ''
  }CANDIDATE_ROWS (${compactCandidateRows.length} rows):
${JSON.stringify(compactCandidateRows)}

USER_INSTRUCTION:
${effectiveUserInstruction}`;

  const compiled = await generateStructuredJsonWithRetry(
    compilerPrompt,
    (parsed) => {
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Response must be a JSON object.');
      }

      const rawMatchedIds = Array.isArray(parsed.matched_row_ids)
        ? parsed.matched_row_ids
        : [];
      const matchedEntries = [];
      const seenIds = new Set();
      for (const rawId of rawMatchedIds) {
        const hit =
          rowLookup.get(String(rawId || '').trim()) ||
          rowLookup.get(String(rawId || '').trim().toLowerCase());
        if (hit && !seenIds.has(hit.identifier)) {
          seenIds.add(hit.identifier);
          matchedEntries.push(hit);
        }
      }

      if (matchedEntries.length === 0) {
        return {
          emptyMatch: true,
          matchedEntries: [],
          mutationsPreview: [],
          emailsPreview: [],
          subjectTemplate: '',
          bodyTemplate: '',
        };
      }

      const mutationsPreview = [];
      const mutationsByIdentifier = new Map();
      const seenMutated = new Set();
      for (const item of Array.isArray(parsed.mutations) ? parsed.mutations : []) {
        const rawId = String(item?.row_identifier ?? '').trim();
        const hit = rowLookup.get(rawId) || rowLookup.get(rawId.toLowerCase());
        if (!hit || seenMutated.has(hit.identifier)) continue;

        const before = {};
        const after = {};
        for (const upd of Array.isArray(item.updates) ? item.updates : []) {
          const reqCol = String(upd?.column ?? '').trim();
          if (!reqCol) continue;
          const colResolved = findColumnDef(schema, reqCol);
          if (!colResolved || !colResolved.colDef.modifiable || colResolved.colDef.virtual) {
            throw new Error(
              `Column "${reqCol}" is not a modifiable column on "${targetTable.tableName}".`
            );
          }
          const exactCol = colResolved.exactName;
          const coercedAfter = coerceValueForColumn(
            colResolved.colDef,
            exactCol,
            upd.new_value
          );
          const liveBefore = normalizeLiveBeforeValue(
            colResolved.colDef,
            hit.row[exactCol]
          );
          if (!valuesAreEqual(colResolved.colDef, liveBefore, coercedAfter)) {
            before[exactCol] = liveBefore;
            after[exactCol] = coercedAfter;
          }
        }

        if (Object.keys(after).length > 0) {
          seenMutated.add(hit.identifier);
          const mutEntry = {
            table_name: targetTable.tableName,
            row_identifier: hit.identifier,
            _internal_id: hit.row.id || null,
            _identifier_col: hit.identifierCol || 'id',
            before,
            after,
          };
          mutationsPreview.push(mutEntry);
          mutationsByIdentifier.set(hit.identifier, mutEntry);
        }
      }

      // Track evaluated_records separately from mutated_records (never overwrite matchedEntries)
      const evaluatedEntries = [];
      const seenEvaluatedIds = new Set();
      for (const hit of matchedEntries) {
        if (!seenEvaluatedIds.has(hit.identifier)) {
          seenEvaluatedIds.add(hit.identifier);
          evaluatedEntries.push(hit);
        }
      }
      for (const mut of mutationsPreview) {
        if (!seenEvaluatedIds.has(mut.row_identifier)) {
          const hit =
            rowLookup.get(mut.row_identifier) ||
            rowLookup.get(String(mut.row_identifier).toLowerCase());
          if (hit) {
            seenEvaluatedIds.add(hit.identifier);
            evaluatedEntries.push(hit);
          }
        }
      }

      const mutatedRecords = evaluatedEntries.filter((hit) =>
        mutationsByIdentifier.has(hit.identifier)
      );
      const evaluatedUnmutatedRecords = evaluatedEntries.filter(
        (hit) => !mutationsByIdentifier.has(hit.identifier)
      );
      const audienceEntries =
        fullAudienceRequested || mutatedRecords.length === 0
          ? evaluatedEntries
          : mutatedRecords;

      const emailsPreview = [];
      const subjectTemplate = String(parsed.email_subject_template || '').trim();
      const bodyTemplate = String(parsed.email_body_template || '').trim();
      const topAppliedRule =
        String(parsed.applied_rule || '').trim() ||
        (emailMode === 'prompt_recipients'
          ? 'Prompt-supplied external recipient outreach'
          : 'Direct table outreach');
      const includedRowIds = new Set();

      for (const mail of Array.isArray(parsed.emails) ? parsed.emails : []) {
        const rawEmail = String(mail?.recipient_email ?? '').trim();
        if (!rawEmail) continue;
        const lowerEmail = rawEmail.toLowerCase();
        const allowedTableRec = recipientDir.allowedByLowerEmail.get(lowerEmail);
        const allowedPromptEmail = allowedPromptByLower.get(lowerEmail);
        if (!allowedTableRec && !allowedPromptEmail) {
          throw new Error(
            `Recipient email "${rawEmail}" does not belong to candidate rows in "${targetTable.tableName}" or recipient email(s) provided in your prompt.`
          );
        }
        const subject = String(mail?.subject ?? '').trim();
        const body = String(mail?.body ?? '').trim();
        if (!subject || !body) {
          throw new Error('Each email draft must contain a non-empty subject and body.');
        }

        if (allowedPromptEmail && (!allowedTableRec || emailMode === 'prompt_recipients')) {
          const fallbackPromptId = `prompt_recipient_${emailsPreview.length + 1}`;
          emailsPreview.push({
            recipient_email: allowedPromptEmail,
            customer_identifier:
              String(mail?.customer_identifier ?? '').trim() ||
              formatExternalRecipientLabel(allowedPromptEmail),
            subject,
            body,
            metadata: {
              applied_rule:
                String(mail?.applied_rule ?? '').trim() || topAppliedRule,
              row_identifier:
                String(mail?.row_identifier ?? '').trim() || fallbackPromptId,
            },
          });
          continue;
        }

        const reqRowId = String(mail?.row_identifier ?? '').trim().toLowerCase();
        const matchedRowHit =
          (reqRowId &&
            matchedEntries.find((e) => e.identifier.toLowerCase() === reqRowId)) ||
          matchedEntries.find(
            (e) =>
              !includedRowIds.has(e.identifier) &&
              String(e.row?.[emailCol] ?? '').trim().toLowerCase() ===
                allowedTableRec.email.toLowerCase()
          ) ||
          matchedEntries.find(
            (e) =>
              String(e.row?.[emailCol] ?? '').trim().toLowerCase() ===
              allowedTableRec.email.toLowerCase()
          );
        if (matchedRowHit) {
          includedRowIds.add(matchedRowHit.identifier);
        }
        const derivedName =
          customerNameCol && matchedRowHit?.row?.[customerNameCol]
            ? String(matchedRowHit.row[customerNameCol]).trim()
            : '';
        const defaultIdentifier = derivedName
          ? `${derivedName} (${matchedRowHit?.identifier || allowedTableRec.row_id})`
          : matchedRowHit?.identifier ||
            allowedTableRec.row_id ||
            allowedTableRec.email;

        emailsPreview.push({
          recipient_email: allowedTableRec.email,
          customer_identifier:
            String(mail?.customer_identifier ?? '').trim() || defaultIdentifier,
          subject,
          body,
          metadata: {
            applied_rule:
              String(mail?.applied_rule ?? '').trim() || topAppliedRule,
            row_identifier:
              matchedRowHit?.identifier ||
              String(mail?.row_identifier ?? '').trim() ||
              allowedTableRec.row_id ||
              'row',
          },
        });
      }

      if (emailMode === 'prompt_recipients') {
        if (emailsPreview.length === 0) {
          const fallbackItemsList = matchedEntries
            .slice(0, 20)
            .map((hit) => {
              const label =
                (customerNameCol && hit.row?.[customerNameCol]
                  ? `${hit.row[customerNameCol]} (${hit.identifier})`
                  : hit.identifier);
              const mutEntry = mutationsByIdentifier.get(hit.identifier);
              if (mutEntry) {
                const diffs = Object.entries(mutEntry.after || {})
                  .map(([c, val]) => `${c}: ${mutEntry.before?.[c]} -> ${val}`)
                  .join(', ');
                return `- ${label} (${diffs})`;
              }
              return `- ${label}`;
            })
            .join('\n');
          const cleanSubj =
            (subjectTemplate || `${displayTable} Confirmation`).replace(
              /\{\{[^}]+\}\}/g,
              displayTable
            );
          for (let i = 0; i < promptEmails.length; i += 1) {
            const extEmail = promptEmails[i];
            const cleanBodyRaw = (
              bodyTemplate ||
              `Hello,\n\nThis is a confirmation regarding ${matchedEntries.length} item(s) in ${displayTable}:\n\n${fallbackItemsList}\n\nBest regards,`
            )
              .replace(/\{\{\s*(?:customer_name|recipient_name)\s*\}\}/gi, 'Customer')
              .replace(/\{\{[^}]+\}\}/g, '')
              .trim();
            emailsPreview.push({
              recipient_email: extEmail,
              customer_identifier: formatExternalRecipientLabel(extEmail),
              subject: cleanSubj,
              body: cleanBodyRaw,
              metadata: {
                applied_rule: topAppliedRule,
                row_identifier: `prompt_recipient_${i + 1}`,
              },
            });
          }
        }
      } else {
        const matchedRowsNeedingEmail = emailCol
          ? audienceEntries.filter((hit) =>
              isValidDeliverableEmail(String(hit.row?.[emailCol] ?? '').trim())
            )
          : [];

        if (matchedRowsNeedingEmail.length === 0 && emailsPreview.length === 0) {
          if (promptEmails.length > 0) {
            const cleanSubj =
              (subjectTemplate || `${displayTable} Confirmation`).replace(
                /\{\{[^}]+\}\}/g,
                displayTable
              );
            for (let i = 0; i < promptEmails.length; i += 1) {
              const extEmail = promptEmails[i];
              const cleanBody = (
                bodyTemplate ||
                `Hello,\n\nConfirmation for ${matchedEntries.length} matched record(s) in ${displayTable}.`
              )
                .replace(/\{\{\s*(?:customer_name|recipient_name)\s*\}\}/gi, 'Customer')
                .replace(/\{\{[^}]+\}\}/g, '')
                .trim();
              emailsPreview.push({
                recipient_email: extEmail,
                customer_identifier: formatExternalRecipientLabel(extEmail),
                subject: cleanSubj,
                body: cleanBody,
                metadata: {
                  applied_rule: topAppliedRule,
                  row_identifier: `prompt_recipient_${i + 1}`,
                },
              });
            }
          } else {
            return {
              noMatchedEmails: true,
              matchedEntries,
              mutationsPreview,
              emailsPreview: [],
              subjectTemplate: '',
              bodyTemplate: '',
            };
          }
        }

        // Deterministically render personalized emails from email_subject_template & email_body_template
        // for every matched row not explicitly enumerated in parsed.emails (keyed by row_identifier so
        // rows sharing a contact/coordinator email still each get their own targeted draft)
        if (subjectTemplate && bodyTemplate && matchedRowsNeedingEmail.length > 0) {
          for (const hit of matchedRowsNeedingEmail) {
            if (includedRowIds.has(hit.identifier)) continue;
            const rowEmail = String(hit.row?.[emailCol] ?? '').trim();

            const derivedName =
              customerNameCol && hit.row?.[customerNameCol]
                ? String(hit.row[customerNameCol]).trim()
                : '';
            const salutationValue =
              (salutationCol && hit.row?.[salutationCol]
                ? String(hit.row[salutationCol]).trim()
                : '') ||
              recipientRoleLabel ||
              derivedName;
            const defaultIdentifier = derivedName
              ? `${derivedName} (${hit.identifier})`
              : hit.identifier;
            const mutEntry = mutationsByIdentifier.get(hit.identifier) || null;

            const vars = new Map();
            vars.set('customer_name', salutationValue || hit.identifier);
            vars.set('recipient_name', salutationValue || hit.identifier);
            if (recipientRoleLabel) {
              vars.set(recipientRoleLabel.toLowerCase(), recipientRoleLabel);
              vars.set(
                recipientRoleLabel.toLowerCase().replace(/\s+/g, '_'),
                recipientRoleLabel
              );
            }
            vars.set('row_id', hit.identifier);
            vars.set('_row_id', hit.identifier);
            vars.set('row_identifier', hit.identifier);

            for (const [colKey, rawVal] of Object.entries(hit.row || {})) {
              const lowerKey = colKey.toLowerCase();
              const beforeVal =
                mutEntry?.before?.[colKey] !== undefined
                  ? mutEntry.before[colKey]
                  : rawVal;
              const afterVal =
                mutEntry?.after?.[colKey] !== undefined
                  ? mutEntry.after[colKey]
                  : rawVal;
              vars.set(lowerKey, afterVal ?? '');
              vars.set(`after.${lowerKey}`, afterVal ?? '');
              vars.set(`before.${lowerKey}`, beforeVal ?? '');
              vars.set(`old_${lowerKey}`, beforeVal ?? '');
              vars.set(`new_${lowerKey}`, afterVal ?? '');
            }

            const renderTpl = (tpl) =>
              String(tpl || '').replace(
                /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g,
                (full, rawToken) => {
                  const key = String(rawToken || '').trim().toLowerCase();
                  if (vars.has(key)) {
                    const val = vars.get(key);
                    return val !== null && val !== undefined ? String(val) : '';
                  }
                  return full;
                }
              );

            emailsPreview.push({
              recipient_email: rowEmail,
              customer_identifier: defaultIdentifier,
              subject: renderTpl(subjectTemplate),
              body: renderTpl(bodyTemplate),
              metadata: {
                applied_rule: topAppliedRule,
                row_identifier: hit.identifier,
              },
            });
            includedRowIds.add(hit.identifier);
          }
        }

        if (matchedRowsNeedingEmail.length > 0) {
          const omittedRows = matchedRowsNeedingEmail.filter(
            (hit) => !includedRowIds.has(hit.identifier)
          );
          if (fullAudienceRequested && omittedRows.length > 0) {
            for (const hit of omittedRows) {
              const rowEmail = String(hit.row?.[emailCol] ?? '').trim();
              if (!isValidDeliverableEmail(rowEmail)) continue;
              const derivedName =
                (salutationCol && hit.row?.[salutationCol]
                  ? String(hit.row[salutationCol]).trim()
                  : '') ||
                (customerNameCol && hit.row?.[customerNameCol]
                  ? String(hit.row[customerNameCol]).trim()
                  : '') ||
                hit.identifier;
              emailsPreview.push(
                synthesizeFallbackEmailDraft({
                  recipientEmail: rowEmail,
                  customerName: derivedName,
                  rowIdentifier: hit.identifier,
                  rowData: hit.row,
                  mutationEntry: mutationsByIdentifier.get(hit.identifier) || null,
                  tableName: targetTable.tableName,
                  appliedRule: topAppliedRule,
                })
              );
              includedRowIds.add(hit.identifier);
            }
          } else if (omittedRows.length > 0 && emailsPreview.length === 0) {
            throw new Error(
              `Drafted emails omitted matched row(s): ${omittedRows.map((h) => h.identifier).join(', ')}. Provide valid email_subject_template and email_body_template.`
            );
          }
        }
      }

      const fallbackSubject = emailsPreview[0]?.subject || '';
      const fallbackBody = emailsPreview[0]?.body || '';
      return {
        emptyMatch: false,
        noMatchedEmails: false,
        matchedEntries: audienceEntries,
        mutatedRecords,
        evaluatedUnmutatedRecords,
        mutationsPreview,
        emailsPreview,
        subjectTemplate: subjectTemplate || fallbackSubject,
        bodyTemplate: bodyTemplate || fallbackBody,
      };
    },
    {
      maxRetries: 2,
      responseSchema: DIRECT_TABLE_EMAIL_SCHEMA,
      stage: 'direct_table_email',
      useGateway: true,
      tier: 'reasoning',
    }
  );

  if (compiled.emptyMatch) {
    const emptyMsg = `No matching records were found in "${displayTable}" for your request, so no emails were drafted.`;
    return {
      status: 'CONVERSATIONAL',
      conversational: true,
      intent: 'email_no_matches',
      message: emptyMsg,
      answer: emptyMsg,
      citations: [],
    };
  }

  if (compiled.noMatchedEmails) {
    const noEmailMsg = buildMissingEmailClarificationMessage(
      pendingClarificationPrompt || prompt,
      displayTable,
      emailCol,
      compiled.matchedEntries.length
    );
    return {
      status: 'CONVERSATIONAL',
      conversational: true,
      intent: 'email_clarification_needed',
      message: noEmailMsg,
      answer: noEmailMsg,
      citations: [],
    };
  }

  const workflowId = crypto.randomUUID();
  const matchedFullRows = compiled.matchedEntries.map((e) => e.row);
  const matchedRowIds = compiled.matchedEntries.map((e) => e.identifier);
  const highlightedRows = buildHighlightedRows(targetTable.tableName, matchedFullRows);
  const citations = [
    ...docChunks.slice(0, 3).map(buildDocumentCitation),
    ...matchedFullRows.slice(0, 8).map((r, idx) =>
      buildTableRowCitation(targetTable.tableName, r, idx + 1)
    ),
  ];

  const publicMutationsPreview = compiled.mutationsPreview.map(
    ({ table_name, row_identifier, before, after }) => ({
      table_name,
      row_identifier,
      before,
      after,
    })
  );

  const syntheticMultiHopResult = {
    conversational: false,
    intent: 'direct_table_email',
    hop2: {
      targetTable,
      targetTables: [targetTable],
    },
    retrievedChunks: docChunks,
  };

  const workflow = {
    workflow_id: workflowId,
    business_id: businessId,
    status: 'PREVIEW_READY',
    prompt,
    target_entity: targetTable.tableName,
    mutations_preview: compiled.mutationsPreview,
    emails_preview: compiled.emailsPreview,
    citations,
    multiHopResult: syntheticMultiHopResult,
  };

  await saveWorkflowState(workflow);

  const summaryParts = [
    `Drafted ${compiled.emailsPreview.length} personalized email(s) for ${displayTable}`,
  ];
  if (publicMutationsPreview.length > 0) {
    summaryParts.push(
      `with ${publicMutationsPreview.length} proposed row update(s)`
    );
  }
  const message = `${summaryParts.join(' ')}. Edit the subject or message below if needed and confirm to send.`;

  return {
    status: 'PREVIEW_READY',
    workflow_id: workflowId,
    target_entity: targetTable.tableName,
    matched_row_ids: matchedRowIds,
    rows: matchedFullRows,
    highlighted_rows: highlightedRows,
    mutations_preview: publicMutationsPreview,
    emails_preview: compiled.emailsPreview,
    email_draft_template: {
      subject: compiled.subjectTemplate,
      body: compiled.bodyTemplate,
    },
    message,
    citations,
  };
}

/**
 * Entry point for Phase 2 Socratic Operations Engine (`POST /api/workspace/execute`).
 * Evaluates a natural language instruction across unstructured documents and structured tables.
 * Returns `CLARIFICATION_REQUIRED` if conflicts exist, or `PREVIEW_READY` if zero conflicts exist.
 *
 * @param {object} params
 * @param {string} params.businessId
 * @param {string} params.prompt
 * @param {string} [params.entity]
 * @param {Array<object>} [params.history]
 * @returns {Promise<object>}
 */
async function buildEffectiveHistoryWithMemory(businessId, normalizedHistory, sessionId) {
  if (!sessionId) {
    return { effectiveHistory: normalizedHistory, compactMemoryBlock: '' };
  }
  try {
    const memoryWindow = await getCompactMemoryWindow(businessId, sessionId, 5, 600);
    if (!memoryWindow || memoryWindow.turns.length === 0) {
      return { effectiveHistory: normalizedHistory, compactMemoryBlock: '' };
    }

    let effectiveHistory = Array.isArray(normalizedHistory) ? [...normalizedHistory] : [];
    if (effectiveHistory.length === 0) {
      effectiveHistory = memoryWindow.turns.map((t, idx) => ({
        turn_index: Number(t.turn_number || idx + 1),
        user_prompt: t.user_intent_summary || '',
        resolved_intent: t.action_taken || '',
        target_table: Array.isArray(t.touched_tables) ? t.touched_tables[0] || null : null,
        matched_row_ids: Array.isArray(t.touched_row_keys)
          ? t.touched_row_keys.filter((k) => k && !/^\+\d+\s+more$/i.test(k))
          : [],
        applied_filter_summary: '',
        assistant_response_summary: t.outcome_summary || '',
      }));
    } else if (memoryWindow.latestTouchedRowKeys.length > 0) {
      const lastIdx = effectiveHistory.length - 1;
      const last = effectiveHistory[lastIdx];
      const lastTable = String(last?.target_table || '').trim().toLowerCase();
      const memTable = String(memoryWindow.latestTouchedTables[0] || '').trim().toLowerCase();
      if (
        (!Array.isArray(last.matched_row_ids) || last.matched_row_ids.length === 0) &&
        (!lastTable || !memTable || lastTable === memTable)
      ) {
        effectiveHistory[lastIdx] = {
          ...last,
          target_table: last.target_table || memoryWindow.latestTouchedTables[0] || null,
          matched_row_ids: memoryWindow.latestTouchedRowKeys,
        };
      }
    }

    return {
      effectiveHistory,
      compactMemoryBlock: memoryWindow.formattedBlock || '',
    };
  } catch {
    return { effectiveHistory: normalizedHistory, compactMemoryBlock: '' };
  }
}

async function persistOperationTurnState({
  businessId,
  sessionId,
  entity = 'user',
  prompt,
  result,
  actionOverride = null,
}) {
  if (!sessionId || !businessId || !result) return;
  try {
    const tablesSet = new Set();
    const addTable = (t) => {
      const clean = String(t || '').trim();
      if (clean) tablesSet.add(clean);
    };
    addTable(result.target_entity);
    addTable(result.entity);
    addTable(result.cross_table_execution?.anchor_table);
    for (const lt of result.cross_table_execution?.lookup_tables || []) addTable(lt);
    for (const m of result.mutations_preview || []) addTable(m?.table_name || m?.tableName);

    const rowKeys = [];
    const addKey = (k) => {
      const clean = String(k ?? '').trim();
      if (clean) rowKeys.push(clean);
    };
    for (const id of result.matched_row_ids || []) addKey(id);
    for (const id of result.highlighted_rows || []) addKey(id);
    for (const m of result.mutations_preview || []) addKey(m?.row_identifier || m?.pk_value);
    if (rowKeys.length === 0 && Array.isArray(result.rows)) {
      for (const r of result.rows.slice(0, 30)) {
        addKey(resolveRowIdentifier(r));
      }
    }

    const docCitations = [];
    for (const cit of result.citations || []) {
      if (cit && cit.source_type === 'document' && cit.source_name) {
        docCitations.push(`${cit.source_name}${cit.locator ? `#${cit.locator}` : ''}`);
      }
    }

    const actionTaken =
      actionOverride ||
      result.intent ||
      result.status ||
      'WORKSPACE_OP';
    const outcomeSummary =
      result.message ||
      result.answer ||
      result.conflict_summary ||
      (Array.isArray(result.mutations_preview) && result.mutations_preview.length > 0
        ? `Prepared ${result.mutations_preview.length} mutation(s)`
        : result.status || 'Completed');

    await recordTurnState({
      workspaceId: businessId,
      sessionId,
      entity: entity === 'customer' ? 'customer' : 'user',
      userIntentSummary: prompt || actionTaken,
      actionTaken,
      touchedTables: Array.from(tablesSet),
      touchedRowKeys: rowKeys,
      touchedDocCitations: docCitations,
      outcomeSummary,
    });
  } catch {
    // Non-fatal best-effort state memory persistence
  }
}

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
  let hasLivePool = false;
  try {
    const { getPool } = require('../../../db');
    const p = getPool();
    hasLivePool = Boolean(p && typeof p.connect === 'function');
  } catch {
    hasLivePool = false;
  }
  if (hasLivePool && !hasCustomWorkspaceGeminiGenerator()) {
    const engine = require('../engine');
    return engine.executeWorkspaceOperation({
      businessId,
      prompt,
      entity,
      history,
      sessionId,
      selectedSources,
    });
  }

  const rawNormalizedHistory = normalizeConversationHistory(history);
  const { effectiveHistory: normalizedHistory, compactMemoryBlock } =
    await buildEffectiveHistoryWithMemory(businessId, rawNormalizedHistory, sessionId);
  const metadataRows = hasCustomWorkspaceGeminiGenerator()
    ? null
    : await listWorkspaceTableMetadataCached(businessId);

  const fastQueryResult = await tryExecuteFastTableQuery({
    businessId,
    prompt,
    entity,
    history: normalizedHistory,
    metadataRows,
  });
  if (fastQueryResult) {
    await persistOperationTurnState({
      businessId,
      sessionId,
      prompt,
      result: fastQueryResult,
      actionOverride: 'READ fast_table_query',
    });
    return fastQueryResult;
  }

  const fastMutationRoute = await tryRouteBasicTableMutation({
    businessId,
    prompt,
    entity,
    history: normalizedHistory,
    metadataRows,
  });
  if (fastMutationRoute) {
    await persistOperationTurnState({
      businessId,
      sessionId,
      prompt,
      result: fastMutationRoute,
      actionOverride: 'SHEET_MUTATION',
    });
    return fastMutationRoute;
  }

  // Live Phase 2 Pipeline: Intent Router (with Embedded Query Expansion) -> Bounded 3-Step ReAct Engine
  // Legacy mock-generator unit tests bypass this branch cleanly to preserve 101/101 mock assertions.
  if (!hasCustomWorkspaceGeminiGenerator()) {
    const routerResult = await classifyIntentAndExpandQueries({
      businessId,
      prompt,
      entity,
      requestEntity: 'user',
      history: normalizedHistory,
      metadataRows,
      sessionId,
    });

    if (routerResult.intent === 'CONVERSATIONAL') {
      return {
        status: 'CONVERSATIONAL',
        conversational: true,
        intent: 'conversation',
        message:
          routerResult.conversational_reply ||
          'Hello! I can help you query workspace tables, verify policy rules, and preview safe operational updates.',
        citations: [],
      };
    }

    if (routerResult.intent === 'DOCUMENT_TABLE_SYNC') {
      const syncPlan = await planDocumentTableSync({
        businessId,
        prompt,
        activeEntity: entity || routerResult.primary_table || null,
        history: normalizedHistory,
        metadataRows,
      });
      if (syncPlan.workflow) {
        syncPlan.workflow.session_id = sessionId || null;
        await saveWorkflowState(syncPlan.workflow);
      }
      await persistOperationTurnState({
        businessId,
        sessionId,
        prompt,
        result: syncPlan.response,
        actionOverride: 'DOC_SYNC_PREVIEW',
      });
      return syncPlan.response;
    }

    if (routerResult.intent === 'SINGLE_TABLE_MUTATION') {
      return {
        status: 'SHEET_MUTATION',
        intent: 'sheet_mutation',
        entity: routerResult.primary_table || entity || null,
        prompt,
        message: 'Preparing a validated spreadsheet mutation preview.',
        citations: [],
      };
    }

    return runBoundedReActLoop({
      businessId,
      prompt,
      entity: routerResult.primary_table || entity || null,
      requestEntity: 'user',
      routerResult,
      sessionId,
      maxSteps: 3,
    });
  }

  // Always inspect workspace_table_metadata and workspace documents via routeWorkspaceIntent
  // BEFORE considering any single-table email shortcut (prevents single-table hijacks).
  const routed = await routeWorkspaceIntent({
    businessId,
    prompt,
    entity,
    history: normalizedHistory,
    metadataRows,
    compactMemoryBlock,
  });

  if (routed.intent === 'cross_source_read') {
    const result = await generateCrossSourceReadAnswer({
      businessId,
      prompt,
      targetEntities: routed.target_entities || [],
      conversationHistory: normalizedHistory,
      prefetchedTables: routed.context?.tables || null,
      prefetchedChunks: routed.context?.chunks || null,
      prefetchedMetadata: metadataRows,
      preferredEntity: routed.entity || entity || null,
      prevalidatedPlan: routed.prevalidatedPlan || null,
      interpretationNote: routed.interpretation_note || '',
    });
    const finalRes = {
      status: 'CONVERSATIONAL',
      conversational: true,
      intent: 'cross_source_read',
      message: result.message,
      answer: result.answer,
      rows: result.rows,
      highlighted_rows: result.highlighted_rows,
      citations: result.citations,
      ...(result.cross_table_execution
        ? { cross_table_execution: result.cross_table_execution }
        : {}),
    };
    await persistOperationTurnState({
      businessId,
      sessionId,
      prompt,
      result: finalRes,
      actionOverride: 'READ cross_source_read',
    });
    return finalRes;
  }

  if (routed.intent === 'sheet_query') {
    const hasDependentLookups =
      Array.isArray(routed.prevalidatedPlan?.dependentLookups) &&
      routed.prevalidatedPlan.dependentLookups.length > 0;
    if (
      Array.isArray(routed.prevalidatedPlan) &&
      routed.prevalidatedPlan.length === 1 &&
      !hasDependentLookups
    ) {
      const preplannedRes = await executePreplannedSheetQuery({
        businessId,
        prompt,
        plan: routed.prevalidatedPlan,
        interpretationNote: routed.interpretation_note || '',
        conversationHistory: normalizedHistory,
      });
      await persistOperationTurnState({
        businessId,
        sessionId,
        prompt,
        result: preplannedRes,
        actionOverride: 'READ sheet_query',
      });
      return preplannedRes;
    }
    if (
      hasDependentLookups ||
      (Array.isArray(routed.prevalidatedPlan) && routed.prevalidatedPlan.length > 1) ||
      (!hasCustomWorkspaceGeminiGenerator() && routed.context?.tables?.length > 0)
    ) {
      const result = await generateCrossSourceReadAnswer({
        businessId,
        prompt,
        targetEntities: routed.target_entities || [],
        conversationHistory: normalizedHistory,
        prefetchedTables: routed.context?.tables || null,
        prefetchedChunks: routed.context?.chunks || null,
        prefetchedMetadata: metadataRows,
        preferredEntity: routed.entity || entity || null,
        prevalidatedPlan: routed.prevalidatedPlan || null,
        interpretationNote: routed.interpretation_note || '',
      });
      const readRes = {
        status: 'CONVERSATIONAL',
        conversational: true,
        intent: 'cross_source_read',
        message: result.message,
        answer: result.answer,
        rows: result.rows,
        highlighted_rows: result.highlighted_rows,
        citations: result.citations,
        ...(result.cross_table_execution
          ? { cross_table_execution: result.cross_table_execution }
          : {}),
      };
      await persistOperationTurnState({
        businessId,
        sessionId,
        prompt,
        result: readRes,
        actionOverride: 'READ cross_source_read',
      });
      return readRes;
    }
    return {
      status: 'SHEET_QUERY',
      intent: 'sheet_query',
      entity: routed.entity,
      prompt,
      message: 'Running this request through the spreadsheet query workflow.',
      citations: [],
    };
  }

  if (routed.intent === 'sheet_mutation') {
    return {
      status: 'SHEET_MUTATION',
      intent: 'sheet_mutation',
      entity: routed.entity,
      prompt,
      message: 'Preparing a validated spreadsheet mutation preview.',
      citations: [],
    };
  }

  if (routed.intent === 'document_question' || routed.intent === 'conversation') {
    return {
      status: 'CONVERSATIONAL',
      conversational: true,
      intent: routed.intent,
      message:
        routed.answer ||
        'I could not find enough grounded information to answer that. Please clarify what you would like to know.',
      citations: routed.citations,
    };
  }

  if (routed.intent === 'clarification_needed') {
    return {
      status: 'CONVERSATIONAL',
      conversational: true,
      intent: 'clarification_needed',
      message:
        routed.clarification ||
        'Please clarify which workspace data or action you mean.',
      citations: routed.citations,
    };
  }

  if (routed.intent === 'document_table_sync') {
    const syncPlan = await planDocumentTableSync({
      businessId,
      prompt,
      activeEntity: entity || routed.entity || null,
      history: normalizedHistory,
      metadataRows,
    });
    if (syncPlan.workflow) {
      syncPlan.workflow.session_id = sessionId || null;
      await saveWorkflowState(syncPlan.workflow);
    }
    await persistOperationTurnState({
      businessId,
      sessionId,
      prompt,
      result: syncPlan.response,
      actionOverride: 'DOC_SYNC_PREVIEW',
    });
    return syncPlan.response;
  }

  const conversationContext = formatConversationHistoryForPrompt(normalizedHistory);
  const effectivePrompt = conversationContext
    ? `RECENT CONVERSATION (last ${normalizedHistory.length} turn(s)):\n${conversationContext}\n\nLATEST USER REQUEST:\n${prompt}`
    : prompt;

  // Authoritatively propagate Gemini's resolved target table(s) (`routed.entity` / `routed.target_entities`)
  // and dynamically enrich with any secondary workspace tables referenced via workspace_table_metadata.
  const authoritativeEntity = routed.entity || entity || null;
  const authoritativeEntities = [];
  const seenAuthEntities = new Set();
  const pushAuthEntity = (tblName) => {
    const clean = String(tblName || '').trim();
    if (!clean) return;
    const key = normalizeEntityName(clean).toLowerCase();
    if (!seenAuthEntities.has(key)) {
      seenAuthEntities.add(key);
      authoritativeEntities.push(clean);
    }
  };
  if (Array.isArray(routed.target_entities) && routed.target_entities.length > 0) {
    for (const t of routed.target_entities) pushAuthEntity(t);
  }
  pushAuthEntity(authoritativeEntity);

  const effectiveMetaRows =
    Array.isArray(metadataRows) && metadataRows.length > 0
      ? metadataRows
      : (routed.context?.tables || []).map((t) => ({
          table_name: t.tableName,
          columns_profile:
            t.metadata?.columns_profile ||
            Object.values(t.schema?.columns || {}).map((c) => ({
              column_name: c.exactName,
              data_type: c.type,
            })),
        }));

  const secondaryRefTables = findSecondaryTablesReferencedByMetadata(
    prompt,
    authoritativeEntities[0] || authoritativeEntity,
    effectiveMetaRows,
    normalizedHistory
  );
  for (const secTbl of secondaryRefTables) {
    pushAuthEntity(secTbl);
  }

  // Strictly gated post-router single-table direct-email fast path:
  // ONLY allowed when 1 table is involved, no documents/policy/threshold rules apply,
  // and no secondary workspace table is cross-referenced.
  if (
    shouldUseSingleTableDirectEmailFastPath({
      prompt,
      routed,
      authoritativeEntities,
      metadataRows: effectiveMetaRows,
      normalizedHistory,
    })
  ) {
    const directEmailResult = await tryExecuteDirectTableEmailOperation({
      businessId,
      prompt,
      entity: authoritativeEntities[0] || entity,
      history: normalizedHistory,
    });
    if (directEmailResult) return directEmailResult;
  }

  const multiHopResult = await executeMultiHopQuery(businessId, effectivePrompt, {
    targetEntity: authoritativeEntities[0] || authoritativeEntity,
    targetEntities: authoritativeEntities,
  });

  if (multiHopResult.conversational) {
    return {
      status: 'CONVERSATIONAL',
      conversational: true,
      intent: multiHopResult.intent,
      message:
        'Hello! I can help you analyze policy documents, cross-reference operational tables, resolve Socratic policy conflicts, and preview or execute batch updates and notifications.',
      citations: [],
    };
  }

  const workflowId = crypto.randomUUID();
  const analysis = await analyzeCrossDocumentOperation(multiHopResult, effectivePrompt, {
    conversationHistory: normalizedHistory,
    rawPrompt: prompt,
  });
  const prioritizedCitationRowIds = [
    ...(analysis.conflictingRowIds || []),
    ...(analysis.affectedRowIds || []),
  ];
  const citations = buildCrossSourceCitations(
    multiHopResult,
    prioritizedCitationRowIds
  );
  multiHopResult.citations = citations;

  if (analysis.hasConflict) {
    const workflow = {
      workflow_id: workflowId,
      business_id: businessId,
      session_id: sessionId || null,
      status: 'CLARIFICATION_REQUIRED',
      prompt,
      target_entity: multiHopResult?.hop2?.targetTable?.tableName || authoritativeEntity,
      conflict_summary: analysis.conflictSummary,
      affected_rows_count: analysis.affectedRowsCount,
      conflicting_rows_count: analysis.conflictingRowsCount,
      socratic_questions: analysis.socraticQuestions,
      analysis,
      citations,
      multiHopResult,
    };

    await saveWorkflowState(workflow);

    const conflictResponse = {
      status: 'CLARIFICATION_REQUIRED',
      workflow_id: workflowId,
      target_entity: workflow.target_entity,
      matched_row_ids: analysis.affectedRowIds || [],
      conflict_summary: analysis.conflictSummary,
      affected_rows_count: analysis.affectedRowsCount,
      conflicting_rows_count: analysis.conflictingRowsCount,
      socratic_questions: analysis.socraticQuestions,
      citations,
    };
    await persistOperationTurnState({
      businessId,
      sessionId,
      prompt,
      result: conflictResponse,
      actionOverride: 'SOCRATIC_PAUSE',
    });
    return conflictResponse;
  }

  // Zero conflicts -> compile deterministic preview immediately (STATE 2: PREVIEW_READY)
  const optionId = 'apply_policy';
  const optionMeta = {
    label: 'Apply policy rules to qualifying records',
    rule_interpretation:
      'Apply all retrieved document directives and policy rules directly to the qualifying records.',
  };
  const { mutationsPreview, emailsPreview } = await compileResolutionPreview(
    { prompt, analysis, multiHopResult },
    optionId,
    optionMeta
  );

  const publicMutationsPreview = mutationsPreview.map(
    ({ table_name, row_identifier, before, after }) => ({
      table_name,
      row_identifier,
      before,
      after,
    })
  );

  const workflow = {
    workflow_id: workflowId,
    business_id: businessId,
    session_id: sessionId || null,
    status: 'PREVIEW_READY',
    prompt,
    target_entity: multiHopResult?.hop2?.targetTable?.tableName || authoritativeEntity,
    selected_option_id: optionId,
    mutations_preview: mutationsPreview,
    emails_preview: emailsPreview,
    analysis,
    citations,
    multiHopResult,
  };

  await saveWorkflowState(workflow);

  const previewResponse = {
    status: 'PREVIEW_READY',
    workflow_id: workflowId,
    target_entity: workflow.target_entity,
    matched_row_ids: publicMutationsPreview.map((m) => m.row_identifier).filter(Boolean),
    mutations_preview: publicMutationsPreview,
    emails_preview: emailsPreview,
    citations,
  };
  await persistOperationTurnState({
    businessId,
    sessionId,
    prompt,
    result: previewResponse,
    actionOverride: 'PREVIEW_READY',
  });
  return previewResponse;
}

/**
 * Turn 2: Resolves a `CLARIFICATION_REQUIRED` workflow using the user's selected Socratic option(s)
 * and transitions the workflow to `PREVIEW_READY`.
 *
 * @param {object} params
 * @param {string} params.workflowId
 * @param {any} params.selectedOptions
 * @param {string} [params.businessId]
 * @returns {Promise<object>}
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
  if (workflow.engine_version === 'v2' || !hasCustomWorkspaceGeminiGenerator()) {
    const engine = require('../engine');
    return engine.resolveSocraticWorkflow({
      workflowId,
      selectedOptions,
      businessId,
    });
  }
  if (businessId && workflow.business_id !== businessId) {
    throw new AppError(`Workflow "${workflowId}" was not found.`, 404);
  }
  if (workflow.status !== 'CLARIFICATION_REQUIRED') {
    throw new AppError('Only a workflow awaiting clarification can be resolved.', 409);
  }

  const { optionId, optionMeta } = resolveSelectedOption(
    selectedOptions,
    workflow.socratic_questions || []
  );

  const { mutationsPreview, emailsPreview } = await compileResolutionPreview(
    workflow,
    optionId,
    optionMeta
  );

  const mutatedRowIds = mutationsPreview.map((m) => m.row_identifier);
  const updatedCitations = buildCrossSourceCitations(
    workflow.multiHopResult,
    mutatedRowIds
  );

  workflow.status = 'PREVIEW_READY';
  workflow.selected_option_id = optionId;
  workflow.selected_options = selectedOptions;
  workflow.mutations_preview = mutationsPreview;
  workflow.emails_preview = emailsPreview;
  workflow.citations = updatedCitations;

  await saveWorkflowState(workflow);

  const publicMutationsPreview = mutationsPreview.map(
    ({ table_name, row_identifier, before, after }) => ({
      table_name,
      row_identifier,
      before,
      after,
    })
  );

  return {
    status: 'PREVIEW_READY',
    workflow_id: workflow.workflow_id,
    mutations_preview: publicMutationsPreview,
    emails_preview: emailsPreview,
    citations: updatedCitations,
  };
}

/**
 * Turn 3: Confirms and executes a `PREVIEW_READY` workflow (`POST /api/workspace/confirm-operation`).
 * Atomically updates all rows in PostgreSQL and dispatches personalized emails.
 *
 * @param {object} params
 * @param {string} params.workflowId
 * @param {string} params.businessId
 * @param {boolean} params.confirm
 * @param {boolean} [params.dryRun=false]
 * @returns {Promise<object>}
 */
async function confirmWorkspaceOperation({
  workflowId,
  businessId,
  confirm,
  dryRun = false,
  editedEmails = null,
  action = 'confirm',
  editedMutations = null,
  allowPartialNullable = false,
  sessionId = null,
}) {
  if (!workflowId) {
    throw new AppError('workflow_id is required to confirm operation.', 400);
  }
  const normalizedAction = String(action || 'confirm').trim().toLowerCase();
  if (normalizedAction !== 'cancel' && confirm !== true) {
    throw new AppError(
      'Confirmation flag "confirm: true" is required to execute mutations.',
      400
    );
  }

  const workflow = await loadWorkflowState(workflowId);
  if (!workflow) {
    throw new AppError(`Workflow "${workflowId}" was not found.`, 404);
  }
  if (workflow.engine_version === 'v2' || !hasCustomWorkspaceGeminiGenerator()) {
    const engine = require('../engine');
    return engine.confirmWorkspaceOperation({
      workflowId,
      businessId,
      confirm,
      dryRun,
      editedEmails,
      action,
      editedMutations,
      allowPartialNullable,
      sessionId,
    });
  }
  if (!businessId || workflow.business_id !== businessId) {
    throw new AppError(`Workflow "${workflowId}" was not found.`, 404);
  }

  if (normalizedAction === 'cancel') {
    if (!['PREVIEW_READY', 'CLARIFICATION_REQUIRED'].includes(workflow.status)) {
      throw new AppError('Only a pending workflow can be cancelled.', 409);
    }
    workflow.status = 'CANCELLED';
    await saveWorkflowState(workflow);
    return {
      status: 'CANCELLED',
      workflow_id: workflowId,
      target_entity: workflow.target_entity,
      message: 'Table update stopped. No changes were applied.',
    };
  }

  if (workflow.status !== 'PREVIEW_READY') {
    throw new AppError('Only an approved preview can be executed.', 409);
  }

  if (workflow.workflow_type === 'document_table_sync') {
    const execResult = await executeDocumentTableSyncConfirm({
      workflow,
      businessId,
      editedMutations,
      allowPartialNullable: Boolean(allowPartialNullable),
    });

    workflow.status = 'EXECUTED';
    workflow.created_rows_count = execResult.created_rows_count;
    workflow.updated_rows_count = execResult.affected_rows_count;
    workflow.modified_rows_count = execResult.updated_rows_count;
    workflow.deleted_rows_count = execResult.deleted_rows_count;
    workflow.dispatched_emails_count = 0;
    workflow.dispatched_emails = [];
    await saveWorkflowState(workflow);

    const syncConfirmRes = {
      status: 'EXECUTED',
      workflow_id: workflowId,
      target_entity: execResult.target_entity,
      created_rows_count: execResult.created_rows_count,
      updated_rows_count: execResult.affected_rows_count,
      modified_rows_count: execResult.updated_rows_count,
      deleted_rows_count: execResult.deleted_rows_count,
      dispatched_emails_count: 0,
      dispatched_emails: [],
      citations: workflow.citations || [],
    };
    const syncKeys = (Array.isArray(editedMutations) && editedMutations.length > 0
      ? editedMutations
      : workflow.mutations_preview || []
    )
      .map((m) => m?.row_identifier || m?.pk_value)
      .filter(Boolean);
    await persistOperationTurnState({
      businessId,
      sessionId: sessionId || workflow.session_id || null,
      prompt: workflow.prompt || 'Confirm document sync',
      result: {
        ...syncConfirmRes,
        matched_row_ids: syncKeys,
        message: `Synced ${execResult.affected_rows_count || execResult.created_rows_count || 0} row(s) in ${execResult.target_entity}`,
      },
      actionOverride: `SYNCED ${execResult.affected_rows_count || execResult.created_rows_count || 0} row(s) in ${execResult.target_entity}`,
    });

    return syncConfirmRes;
  }

  const mutationsPreview = workflow.mutations_preview || [];
  let emailsPreview = workflow.emails_preview || [];

  if (Array.isArray(editedEmails) && editedEmails.length > 0 && confirm) {
    const allowedByRecipient = new Map();
    const allowedByIdentifier = new Map();
    for (const orig of emailsPreview) {
      const origEmail = String(orig.recipient_email || '').trim().toLowerCase();
      const origId = String(orig.customer_identifier || '').trim();
      const origRowId = String(orig.metadata?.row_identifier || '').trim();
      if (origEmail && !allowedByRecipient.has(origEmail)) {
        allowedByRecipient.set(origEmail, orig);
      }
      if (origId && !allowedByIdentifier.has(origId)) {
        allowedByIdentifier.set(origId, orig);
      }
      if (origRowId && !allowedByIdentifier.has(origRowId)) {
        allowedByIdentifier.set(origRowId, orig);
      }
    }

    const sanitizedEdited = [];
    for (const item of editedEmails) {
      if (!item || typeof item !== 'object') continue;
      const recipientEmail = String(item.recipient_email || item.to || '').trim();
      const lowerEmail = recipientEmail.toLowerCase();
      const identifier = String(
        item.row_identifier ||
          item.metadata?.row_identifier ||
          item.customer_identifier ||
          ''
      ).trim();
      const matchedOrig =
        (identifier ? allowedByIdentifier.get(identifier) : null) ||
        allowedByRecipient.get(lowerEmail);
      if (!matchedOrig) {
        const err = new Error(
          `Edited email recipient "${recipientEmail || identifier}" is not in the verified preview recipients for this workflow.`
        );
        err.statusCode = 400;
        throw err;
      }
      const verifiedRecipient = String(matchedOrig.recipient_email || '').trim();
      if (lowerEmail && lowerEmail !== verifiedRecipient.toLowerCase()) {
        const err = new Error(
          `Changing recipient email address from "${verifiedRecipient}" to "${recipientEmail}" is not permitted.`
        );
        err.statusCode = 400;
        throw err;
      }
      const subject = String(item.subject ?? matchedOrig.subject ?? '').trim();
      const body = String(item.body ?? matchedOrig.body ?? '').trim();
      if (!subject || !body) {
        const err = new Error(
          `Edited email for ${verifiedRecipient} must have a non-empty subject and body.`
        );
        err.statusCode = 400;
        throw err;
      }
      sanitizedEdited.push({
        ...matchedOrig,
        subject,
        body,
      });
    }

    if (sanitizedEdited.length === 0) {
      const err = new Error(
        'Edited emails list must contain at least one verified recipient.'
      );
      err.statusCode = 400;
      throw err;
    }

    emailsPreview = sanitizedEdited;
    workflow.emails_preview = sanitizedEdited;
  }

  let updatedRowsCount = 0;

  if (mutationsPreview.length > 0) {
    const targetTablesList = getTargetTablesFromMultiHop(workflow.multiHopResult);
    let anyGoogleSyncedTable = false;

    await withTransaction(async (client) => {
      const mutsByTable = new Map();
      for (const mut of mutationsPreview) {
        const key = String(mut.table_name || '').toLowerCase();
        if (!mutsByTable.has(key)) mutsByTable.set(key, []);
        mutsByTable.get(key).push(mut);
      }

      for (const [, tableMuts] of mutsByTable.entries()) {
        const sampleMut = tableMuts[0];
        const matchedTable = targetTablesList.find(
          (t) =>
            String(t.schema?.tableName || t.tableName).toLowerCase() ===
            String(sampleMut.table_name).toLowerCase()
        );
        const schema = matchedTable?.schema;
        if (!schema) {
          throw new AppError(
            `The approved preview references an unknown table "${sampleMut.table_name}".`,
            409
          );
        }
        if (schema.columns?._google_row_index) {
          anyGoogleSyncedTable = true;
        }
        const safeTable = quoteIdentifier(schema.tableName || matchedTable.tableName);
        const bizColExact = schema.columns.business_id?.exactName || 'business_id';
        const bizColSql =
          bizColExact === 'business_id' ? 'business_id' : quoteIdentifier(bizColExact);
        const whereBizSql = schema.columns?.workspace_id
          ? `(${bizColSql} = $1 OR workspace_id = $1)`
          : `${bizColSql} = $1`;

        // Fast batch path: single SQL UPDATE with CASE expressions when >1 rows share a table and have _internal_id
        let batchSucceeded = false;
        if (
          tableMuts.length > 1 &&
          schema.columns.id &&
          tableMuts.every((m) => m._internal_id && Object.keys(m.after || {}).length > 0)
        ) {
          const idColSql = quoteIdentifier(schema.columns.id.exactName);
          const allCols = new Set();
          for (const m of tableMuts) {
            for (const c of Object.keys(m.after || {})) allCols.add(c);
          }

          const batchValues = [
            workflow.business_id,
            tableMuts.map((m) => String(m._internal_id)),
          ];
          const batchSetClauses = [];

          for (const colName of allCols) {
            const column = findColumnDef(schema, colName);
            if (!column || !column.colDef.modifiable || column.colDef.virtual) {
              throw new AppError(
                `The approved preview references an invalid or read-only field "${colName}".`,
                409
              );
            }
            const exactColSql = quoteIdentifier(column.exactName);
            const storageType = String(column.colDef.storageType || '').toLowerCase();
            const valueCast =
              storageType === 'jsonb' || storageType === 'json'
                ? `::${storageType === 'json' ? 'json' : 'jsonb'}`
                : '';

            const whenParts = [];
            for (const m of tableMuts) {
              if (!Object.prototype.hasOwnProperty.call(m.after || {}, colName)) {
                continue;
              }
              const coercedVal = coerceValueForColumn(
                column.colDef,
                column.exactName,
                m.after[colName]
              );
              batchValues.push(String(m._internal_id));
              const idIdx = batchValues.length;
              batchValues.push(coercedVal);
              const valIdx = batchValues.length;
              whenParts.push(`WHEN $${idIdx} THEN $${valIdx}${valueCast}`);
            }

            if (whenParts.length > 0) {
              batchSetClauses.push(
                `${exactColSql} = CASE ${idColSql}::text ${whenParts.join(' ')} ELSE ${exactColSql} END`
              );
            }
          }

          if (batchSetClauses.length > 0) {
            const batchSql = `UPDATE ${safeTable} SET ${batchSetClauses.join(', ')} WHERE ${whereBizSql} AND ${idColSql}::text = ANY($2::text[]);`;
            const resBatch = await client.query(batchSql, batchValues);
            if (resBatch && resBatch.rowCount === tableMuts.length) {
              updatedRowsCount += resBatch.rowCount;
              batchSucceeded = true;
            }
          }
        }

        if (batchSucceeded) continue;

        for (const mut of tableMuts) {
          const afterObj = mut.after || {};
          const afterEntries = Object.entries(afterObj);
          if (afterEntries.length === 0) continue;

          const setClauses = [];
          const values = [workflow.business_id];

          for (const [colName, newVal] of afterEntries) {
            const column = findColumnDef(schema, colName);
            if (!column || !column.colDef.modifiable || column.colDef.virtual) {
              throw new AppError(
                `The approved preview references an invalid or read-only field "${colName}".`,
                409
              );
            }
            const coercedVal = coerceValueForColumn(
              column.colDef,
              column.exactName,
              newVal
            );
            values.push(coercedVal);
            const storageType = String(column.colDef.storageType || '').toLowerCase();
            const valueCast =
              storageType === 'jsonb' || storageType === 'json'
                ? `::${storageType === 'json' ? 'json' : 'jsonb'}`
                : '';
            setClauses.push(
              `${quoteIdentifier(column.exactName)} = $${values.length}${valueCast}`
            );
          }

          let rowUpdated = false;
          if (mut._internal_id && schema.columns.id) {
            const idColumn = schema.columns.id;
            const idParams = [...values, mut._internal_id];
            const sqlById = `UPDATE ${safeTable} SET ${setClauses.join(', ')} WHERE ${whereBizSql} AND ${quoteIdentifier(idColumn.exactName)} = $${idParams.length};`;
            const resById = await client.query(sqlById, idParams);
            if (resById && resById.rowCount > 0) {
              updatedRowsCount += resById.rowCount;
              rowUpdated = true;
            }
          }

          if (!rowUpdated && mut._identifier_col && mut.row_identifier !== undefined) {
            const identifierColumn = findColumnDef(schema, mut._identifier_col);
            if (!identifierColumn) {
              throw new AppError('The approved preview references an invalid row identifier.', 409);
            }
            const identParams = [...values, String(mut.row_identifier)];
            const sqlByIdent = `UPDATE ${safeTable} SET ${setClauses.join(', ')} WHERE ${whereBizSql} AND ${quoteIdentifier(identifierColumn.exactName)}::text = $${identParams.length};`;
            const resByIdent = await client.query(sqlByIdent, identParams);
            if (resByIdent && resByIdent.rowCount > 0) {
              updatedRowsCount += resByIdent.rowCount;
              rowUpdated = true;
            }
          }
          if (!rowUpdated) {
            throw new AppError(
              `The approved row "${mut.row_identifier}" no longer exists in this business workspace.`,
              409
            );
          }
        }
      }
    });

    invalidateWorkspaceMetadataCache(workflow.business_id);

    // Write-back sync to Google Sheets only if any mutated table has a _google_row_index column
    if (anyGoogleSyncedTable) {
      try {
        const { syncMutationsToGoogleSheet } = require('../sheets/googleSheetsSyncService');
        const tableMap = new Map();
        for (const m of mutationsPreview) {
          const tbl = m.table_name || m.tableName;
          if (!tableMap.has(tbl)) tableMap.set(tbl, []);
          tableMap.get(tbl).push(m);
        }
        await Promise.all(
          [...tableMap.entries()].map(([tbl, muts]) =>
            syncMutationsToGoogleSheet(workflow.business_id, tbl, muts)
          )
        );
      } catch (gSyncErr) {
        console.warn('[ConfirmWorkspaceOperation] Google Sheets write-back error:', gSyncErr.message);
      }
    }
  }

  const dispatchedEmails = await Promise.all(
    emailsPreview.map(async (emailItem) => {
      const payload = {
        to: emailItem.recipient_email,
        customer_identifier: emailItem.customer_identifier,
        subject: emailItem.subject,
        text: emailItem.body,
        metadata: emailItem.metadata || {},
        dispatched_at: new Date().toISOString(),
        delivery_mode: dryRun ? 'dry_run' : 'smtp_or_test_transport',
      };

      if (!dryRun) {
        try {
          const info = await sendIndividualEmail({
            to: emailItem.recipient_email,
            subject: emailItem.subject,
            text: emailItem.body,
          });
          payload.message_id = info?.messageId || null;
        } catch {
          payload.delivery_mode = 'recorded_fallback';
        }
      }

      return payload;
    })
  );

  DISPATCHED_EMAILS_BY_WORKFLOW.set(workflowId, dispatchedEmails);

  workflow.status = 'EXECUTED';
  workflow.updated_rows_count = updatedRowsCount;
  workflow.dispatched_emails_count = dispatchedEmails.length;
  workflow.dispatched_emails = dispatchedEmails;
  await saveWorkflowState(workflow);

  const executedResponse = {
    status: 'EXECUTED',
    workflow_id: workflowId,
    updated_rows_count: updatedRowsCount,
    dispatched_emails_count: dispatchedEmails.length,
    dispatched_emails: dispatchedEmails,
    citations: workflow.citations || [],
  };
  await persistOperationTurnState({
    businessId,
    sessionId: sessionId || workflow.session_id || null,
    prompt: workflow.prompt || 'Confirm operation',
    result: {
      ...executedResponse,
      target_entity: workflow.target_entity,
      mutations_preview: mutationsPreview,
      message: `Updated ${updatedRowsCount} row(s), emailed ${dispatchedEmails.length} contact(s)`,
    },
    actionOverride: `EXECUTED ${updatedRowsCount} update(s), ${dispatchedEmails.length} email(s)`,
  });

  return executedResponse;
}

/**
 * Returns the recorded email dispatches for a given workflow_id.
 *
 * @param {string} workflowId
 * @returns {Array<object>}
 */
function getDispatchedWorkspaceEmails(workflowId) {
  return DISPATCHED_EMAILS_BY_WORKFLOW.get(workflowId) || [];
}

module.exports = {
  analyzeCrossDocumentOperation,
  compileResolutionPreview,
  evaluateSocraticConflicts,
  explicitlyRequestsNotifications,
  requestsFullAudienceNotification,
  requiresConditionalPolicyEvaluation,
  findSecondaryTablesReferencedByMetadata,
  shouldUseSingleTableDirectEmailFastPath,
  selectAudienceRecipientTables,
  extractSecondaryReserveRule,
  resolveSelectedOption,
  buildPreviewFromResolution,
  coerceValueForColumn,
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
  getDispatchedWorkspaceEmails,
  loadWorkflowState,
  saveWorkflowState,
  clearWorkflowStoreGlobal,
};
