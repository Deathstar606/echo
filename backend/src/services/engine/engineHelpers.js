'use strict';

const { z } = require('zod');
const AppError = require('../../utils/AppError');

const SQL_EQUALITY_PREDICATE_RE =
  /^\s*["`]?(?:[a-zA-Z0-9_]+\.)?[a-zA-Z0-9_]+["`]?\s*=\s*['"]?([^'"]+)['"]?\s*$/;

const SCALAR_WRAPPER_KEYS = [
  'proposed',
  'value',
  'new_value',
  'after',
  'target',
  'amount',
];

/**
 * Extracts a bare scalar row identifier from primitives, object wrappers,
 * or LLM-emitted SQL equality predicates (e.g., `account_id = 'ACC-1004'`).
 */
function extractCanonicalRowIdentifier(rawValue, primaryKeyCol = 'id') {
  if (rawValue === null || rawValue === undefined) return '';
  let candidate = rawValue;
  if (typeof candidate === 'object') {
    candidate =
      candidate[primaryKeyCol] ??
      candidate.id ??
      candidate.row_identifier ??
      candidate.key ??
      candidate.pk ??
      Object.values(candidate).find(
        (v) => v !== null && v !== undefined && typeof v !== 'object' && String(v).trim() !== ''
      );
    if (candidate === null || candidate === undefined) return '';
  }

  let s = String(candidate).trim();
  if (!s) return '';

  const predMatch = s.match(SQL_EQUALITY_PREDICATE_RE);
  if (predMatch && predMatch[1]) {
    s = predMatch[1].trim();
  }

  if (
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2) ||
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2)
  ) {
    s = s.slice(1, -1).trim();
  }

  return s;
}

/**
 * Prevents non-JSONB scalar columns from crashing coercion with "[object Object]".
 * Safely unwraps unambiguous wrapper objects (e.g. { proposed: 5 }, { value: 5 })
 * and rejects relative expressions (e.g. { $inc: 1 }) with a retryable AppError(400).
 */
function unwrapScalarMutationValue(colName, rawValue, isJsonb = false) {
  if (
    isJsonb ||
    rawValue === null ||
    rawValue === undefined ||
    typeof rawValue !== 'object' ||
    rawValue instanceof Date
  ) {
    return rawValue;
  }

  if (Array.isArray(rawValue)) {
    const err = new AppError(
      `Column "${colName}" requires a scalar value, received an array. Compute and pass a single scalar value directly.`,
      400
    );
    err.code = 'INVALID_OBJECT_SCALAR';
    throw err;
  }

  for (const key of SCALAR_WRAPPER_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawValue, key)) {
      const inner = rawValue[key];
      if (
        inner === null ||
        typeof inner === 'string' ||
        typeof inner === 'number' ||
        typeof inner === 'boolean'
      ) {
        return inner;
      }
    }
  }

  const err = new AppError(
    `Column "${colName}" requires a final scalar value, not an object (${JSON.stringify(rawValue).slice(0, 80)}). Compute and pass the final scalar value directly.`,
    400
  );
  err.code = 'INVALID_OBJECT_SCALAR';
  throw err;
}

function buildRowDedupeKey(highlightedEntry) {
  const tbl = String(highlightedEntry?.table_name || '').trim().toLowerCase();
  const rawIdent = String(highlightedEntry?.row_identifier || '').trim();
  if (rawIdent && !/^Row \d+$/i.test(rawIdent)) {
    return `${tbl}::${rawIdent.toLowerCase()}`;
  }
  const data = highlightedEntry?.row_data;
  if (data && typeof data === 'object') {
    const sorted = {};
    for (const k of Object.keys(data).sort()) {
      const v = data[k];
      sorted[k] = v instanceof Date ? v.toISOString() : v;
    }
    return `${tbl}::hash::${JSON.stringify(sorted)}`;
  }
  return `${tbl}::${rawIdent.toLowerCase()}`;
}

/**
 * Deduplicates incoming highlighted SQL rows against existing accumulated arrays
 * using composite `${table_name}::${canonicalRowId}` (or canonical JSON fallback).
 */
function dedupeObservedRows(existingHighlighted, existingFlat, incomingHighlighted) {
  const seen = new Set();
  for (const h of Array.isArray(existingHighlighted) ? existingHighlighted : []) {
    seen.add(buildRowDedupeKey(h));
  }

  let added = 0;
  for (const h of Array.isArray(incomingHighlighted) ? incomingHighlighted : []) {
    if (!h || typeof h !== 'object') continue;
    const key = buildRowDedupeKey(h);
    if (seen.has(key)) continue;
    seen.add(key);
    existingHighlighted.push(h);
    if (h.row_data !== undefined) {
      existingFlat.push(h.row_data);
    }
    added += 1;
  }
  return added;
}

const StageMutationInputSchema = z.object({
  table_name: z.string().min(1),
  operation: z.enum(['create', 'update', 'delete']).default('update'),
  row_identifier: z.any().optional(),
  id: z.any().optional(),
  pk: z.any().optional(),
  key: z.any().optional(),
  where: z.any().optional(),
  updates: z.record(z.string(), z.any()).optional(),
  row_data: z.record(z.string(), z.any()).optional(),
  reason: z.string().optional(),
  source_locator: z.string().optional(),
});

const StageEmailInputSchema = z.object({
  recipient_email: z.string().optional(),
  to: z.string().optional(),
  customer_identifier: z.string().optional(),
  name: z.string().optional(),
  subject: z.string().optional(),
  body: z.string().optional(),
  applied_rule: z.string().optional(),
  row_identifier: z.any().optional(),
  outcome_type: z.string().optional(),
});

/**
 * Validates and normalizes `stage_action_plan` arguments before invoking actionCompiler.
 * Ensures every update/delete mutation supplies a non-empty normalized scalar row_identifier.
 */
function validateStageActionPlanArgs(rawArgs = {}) {
  const errors = [];
  const rawMutations = Array.isArray(rawArgs?.mutations) ? rawArgs.mutations : [];
  const rawEmails = Array.isArray(rawArgs?.emails) ? rawArgs.emails : [];

  const normalizedMutations = [];
  for (let i = 0; i < rawMutations.length; i += 1) {
    const parsed = StageMutationInputSchema.safeParse(rawMutations[i]);
    if (!parsed.success) {
      errors.push(
        `mutations[${i}] invalid: ${parsed.error.issues.map((iss) => `${iss.path.join('.')}: ${iss.message}`).join('; ')}`
      );
      continue;
    }
    const m = parsed.data;
    const op = String(m.operation || 'update').toLowerCase();
    const rawIdent = m.row_identifier ?? m.id ?? m.pk ?? m.key ?? m.where;
    const normalizedIdent = extractCanonicalRowIdentifier(rawIdent);

    if ((op === 'update' || op === 'delete') && !normalizedIdent) {
      errors.push(
        `mutations[${i}] (${op} on ${m.table_name}) is missing a non-empty scalar row_identifier.`
      );
      continue;
    }
    if (op === 'update' && (!m.updates || Object.keys(m.updates).length === 0)) {
      errors.push(
        `mutations[${i}] (update on ${m.table_name}:${normalizedIdent}) has no column updates.`
      );
      continue;
    }

    normalizedMutations.push({
      table_name: m.table_name.trim(),
      operation: op,
      ...(normalizedIdent ? { row_identifier: normalizedIdent } : {}),
      ...(m.updates ? { updates: m.updates } : {}),
      ...(m.row_data ? { row_data: m.row_data } : {}),
      ...(m.reason ? { reason: m.reason } : {}),
      ...(m.source_locator ? { source_locator: m.source_locator } : {}),
    });
  }

  const normalizedEmails = [];
  for (let i = 0; i < rawEmails.length; i += 1) {
    const parsed = StageEmailInputSchema.safeParse(rawEmails[i]);
    if (!parsed.success) {
      errors.push(
        `emails[${i}] invalid: ${parsed.error.issues.map((iss) => `${iss.path.join('.')}: ${iss.message}`).join('; ')}`
      );
      continue;
    }
    const e = parsed.data;
    const recipient = String(e.recipient_email || e.to || '').trim();
    if (!recipient) {
      errors.push(`emails[${i}] is missing recipient_email.`);
      continue;
    }
    normalizedEmails.push({
      recipient_email: recipient,
      customer_identifier: e.customer_identifier || e.name || recipient,
      subject: String(e.subject || 'Workspace Update'),
      body: String(e.body || ''),
      ...(e.applied_rule ? { applied_rule: e.applied_rule } : {}),
      ...(e.row_identifier !== undefined
        ? { row_identifier: extractCanonicalRowIdentifier(e.row_identifier) }
        : {}),
      ...(e.outcome_type ? { outcome_type: e.outcome_type } : {}),
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    mutations: normalizedMutations,
    emails: normalizedEmails,
    workflow_type: rawArgs?.workflow_type || null,
    citations: Array.isArray(rawArgs?.citations) ? rawArgs.citations : [],
  };
}

const RELATIVE_STRING_OP_RE = /^([+\-*])\s*(\d+(?:\.\d+)?)$/;

/**
 * Evaluates structured relative numeric mutation expressions against the live
 * PostgreSQL `beforeValue` so the LLM never performs error-prone mental arithmetic.
 *
 * Supported forms:
 * - Object: { op: 'multiply', factor: number, round?: number }
 *           { op: 'add', delta: number, round?: number }
 *           { op: 'subtract', delta: number, round?: number }
 * - Safe numeric string (only when isNumeric === true): "+10", "-10", "*1.25"
 *
 * @returns {{ matched: boolean, value: any }}
 */
function resolveRelativeNumericMutationValue(
  colName,
  rawValue,
  beforeValue,
  { isNumeric = false, isInteger = false } = {}
) {
  let op = null;
  let operand = null;
  let explicitRound = null;

  if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue) && !(rawValue instanceof Date)) {
    const rawOp = typeof rawValue.op === 'string' ? rawValue.op.trim().toLowerCase() : '';
    if (['multiply', 'add', 'subtract'].includes(rawOp)) {
      op = rawOp;
      operand = rawOp === 'multiply' ? Number(rawValue.factor) : Number(rawValue.delta);
      if (Number.isInteger(rawValue.round)) {
        explicitRound = Math.max(0, Math.min(6, rawValue.round));
      }
    }
  } else if (isNumeric && typeof rawValue === 'string') {
    const match = rawValue.trim().match(RELATIVE_STRING_OP_RE);
    if (match) {
      op = match[1] === '*' ? 'multiply' : match[1] === '+' ? 'add' : 'subtract';
      operand = Number(match[2]);
    }
  }

  if (!op) {
    return { matched: false, value: rawValue };
  }

  if (!Number.isFinite(operand)) {
    const err = new AppError(
      `Invalid relative numeric operand for column "${colName}": ${JSON.stringify(rawValue).slice(0, 80)}.`,
      400
    );
    err.code = 'INVALID_RELATIVE_EXPRESSION';
    throw err;
  }

  const base = Number(beforeValue);
  if (beforeValue === null || beforeValue === undefined || beforeValue === '' || !Number.isFinite(base)) {
    const err = new AppError(
      `Cannot apply relative "${op}" to column "${colName}" because live base value (${JSON.stringify(beforeValue)}) is not numeric.`,
      400
    );
    err.code = 'INVALID_RELATIVE_EXPRESSION';
    throw err;
  }

  const rawResult =
    op === 'multiply' ? base * operand : op === 'add' ? base + operand : base - operand;
  if (!Number.isFinite(rawResult)) {
    const err = new AppError(
      `Relative "${op}" produced a non-finite result for column "${colName}".`,
      400
    );
    err.code = 'INVALID_RELATIVE_EXPRESSION';
    throw err;
  }

  const decimals = explicitRound !== null ? explicitRound : isInteger ? 0 : 2;
  const scale = 10 ** decimals;
  return {
    matched: true,
    value: Math.round((rawResult + Number.EPSILON) * scale) / scale,
  };
}

module.exports = {
  extractCanonicalRowIdentifier,
  unwrapScalarMutationValue,
  resolveRelativeNumericMutationValue,
  dedupeObservedRows,
  validateStageActionPlanArgs,
};
