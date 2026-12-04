const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isSubstantiveWorkspaceInquiry,
} = require('../src/services/operations/workspaceIntentRouter');
const {
  evaluateRelativeNumericValue,
  normalizeMutationUpdates,
  extractSecondaryReserveRule,
} = require('../src/services/operations/toolRegistry');
const {
  enforceTokenBudget,
  estimateTokens,
} = require('../src/services/llm/tokenBudgetService');
const {
  serializeTableForPrompt,
} = require('../src/utils/schemaPromptSerializer');
const env = require('../src/config/env');
const {
  getTierWaterfall,
  parseRetryAfterFromMessage,
} = require('../src/services/llm/llmGatewayService');

test('isSubstantiveWorkspaceInquiry: distinguishes pure greetings from policy/data follow-ups', () => {
  const sampleTables = [
    {
      tableName: 'warehouse_inventory_batches',
      displayName: 'Warehouse Inventory Batches',
      schema: { columns: { Batch_Code: {}, Available_Units: {} } },
    },
  ];
  const sampleDocs = [{ filename: 'QA_Recall_Bulletin.pdf' }];
  const memoryTurns = [
    {
      turn_number: 1,
      touched_tables: ['orders', 'warehouse_inventory_batches'],
      touched_row_keys: ['ORD-2026-1015', 'B-409'],
    },
  ];

  assert.equal(isSubstantiveWorkspaceInquiry('Hi', sampleTables, sampleDocs, []), false);
  assert.equal(isSubstantiveWorkspaceInquiry('Thanks!', sampleTables, sampleDocs, memoryTurns), false);
  assert.equal(
    isSubstantiveWorkspaceInquiry(
      "Got it. Before we touch anything, what's our rule on how many units we have to leave untouched at each hub, and does that bulletin also flag those KVM switches on B-412?",
      sampleTables,
      sampleDocs,
      memoryTurns
    ),
    true
  );
  assert.equal(
    isSubstantiveWorkspaceInquiry(
      'is my order delayed or affected by the overheating dock recall',
      sampleTables,
      sampleDocs,
      []
    ),
    true
  );
});

test('evaluateRelativeNumericValue & normalizeMutationUpdates handle relative strings and delta objects safely', () => {
  const schema = {
    tableName: 'hospital_units',
    columns: {
      clean_beds: { exactName: 'clean_beds', type: 'integer', modifiable: true, virtual: false },
      credit_limit: { exactName: 'credit_limit', type: 'number', modifiable: true, virtual: false },
    },
  };
  const liveRow = { clean_beds: 5, credit_limit: 12000 };

  assert.deepEqual(
    evaluateRelativeNumericValue('clean_beds - 1', 'clean_beds', liveRow, 'integer'),
    { resolved: true, value: 4 }
  );
  assert.deepEqual(
    evaluateRelativeNumericValue('ROUND(credit_limit * 0.75)', 'credit_limit', liveRow, 'number'),
    { resolved: true, value: 9000 }
  );
  assert.deepEqual(
    evaluateRelativeNumericValue({ decrement: 2 }, 'clean_beds', liveRow, 'integer'),
    { resolved: true, value: 3 }
  );
  assert.deepEqual(
    evaluateRelativeNumericValue({ op: '+', value: 3 }, 'clean_beds', liveRow, 'integer'),
    { resolved: true, value: 8 }
  );
  assert.equal(
    evaluateRelativeNumericValue('process.exit(1)', 'clean_beds', liveRow, 'integer').resolved,
    false
  );

  const normalized = normalizeMutationUpdates(
    { clean_beds: 'clean_beds - 1', credit_limit: 'ROUND(credit_limit * 0.75)' },
    schema,
    liveRow
  );
  assert.equal(normalized.find((x) => x.exactName === 'clean_beds').coercedValue, 4);
  assert.equal(normalized.find((x) => x.exactName === 'credit_limit').coercedValue, 9000);
});

test('extractSecondaryReserveRule respects negated waiver wording and extracts dynamic reserve thresholds', () => {
  const ctx = {
    tableName: 'products',
    schemaColumns: [
      { name: 'name', type: 'string' },
      { name: 'stock', type: 'integer' },
    ],
    modifiableColumns: [{ name: 'stock', type: 'integer' }],
  };
  const chunks = [
    {
      filename: 'Company_Policy.pdf',
      raw_text:
        'Every product in products MUST maintain a mandatory minimum safety buffer of 10 units on hand at all times. No backorder may reduce stock below 10 units without written Operations Director waiver.',
    },
  ];

  const ruleWithNegatedOption = extractSecondaryReserveRule(
    ctx,
    chunks,
    'Fulfill only orders keeping safety stock buffer.',
    {
      label: 'Enforce 10-unit buffer without waiver',
      rule_interpretation: 'Do not waive the mandatory safety buffer; allocate only when stock >= 10.',
    }
  );
  assert.deepEqual(ruleWithNegatedOption, { mode: 'constant', minReserve: 10 });

  const ruleWithExplicitWaiver = extractSecondaryReserveRule(
    ctx,
    chunks,
    'Override the safety buffer and allocate all pending orders.',
    { waive_reserve: true }
  );
  assert.equal(ruleWithExplicitWaiver, null);

  const ruleWithAffirmativeTextWaiver = extractSecondaryReserveRule(
    ctx,
    chunks,
    'Please waive the mandatory safety buffer for this emergency run.',
    {}
  );
  assert.equal(ruleWithAffirmativeTextWaiver, null);
});

test('enforceTokenBudget drops error steps before SQL rows and preserves both tables fairly', () => {
  const bigRowsTable1 = Array.from({ length: 22 }, (_, i) => ({
    _row_id: `HU-${i + 1}`,
    unit_id: `HUNIT-${i + 1}`,
    clean_beds: i + 1,
    notes: 'Extensive operational summary repeated across rows to fill token budget quickly.',
  }));
  const targetRowsTable2 = [
    { _row_id: 'TRF-2026-001', transfer_id: 'TRF-2026-001', beds_requested: 1, referring_email: 'a@test.com' },
    { _row_id: 'TRF-2026-003', transfer_id: 'TRF-2026-003', beds_requested: 1, referring_email: 'clin@metroclinical.org' },
    { _row_id: 'TRF-2026-006', transfer_id: 'TRF-2026-006', beds_requested: 1, referring_email: 'bgrant@metroclinical.org' },
  ];

  const sqlObservations = [
    {
      step: 1,
      results: [{ ok: false, tool_name: 'propose_table_mutations', error: 'Placeholder error '.repeat(40) }],
    },
    {
      step: 1,
      results: [
        {
          ok: true,
          tool_name: 'query_tables_with_lookup',
          query_results: [
            { table_name: 'hospital_units', row_count: 22, rows: bigRowsTable1 },
            { table_name: 'patient_transfer_requests', row_count: 3, rows: targetRowsTable2 },
          ],
        },
      ],
    },
  ];

  const blocks = [
    { id: 'system_prompt', role: 'static', kind: 'system', protected: true, content: 'You are Echo.' },
    {
      id: 'sql_rows',
      role: 'dynamic',
      kind: 'sql_rows',
      protected: false,
      items: sqlObservations,
      render: (items) => `TOOL & POSTGRESQL OBSERVATIONS:\n${JSON.stringify(items)}`,
    },
    { id: 'user_prompt', role: 'dynamic', kind: 'user_prompt', protected: true, content: 'Handle TRF-2026-003 and TRF-2026-006.' },
  ];

  const budgeted = enforceTokenBudget(blocks, {
    maxTokens: 900,
    priorityTokens: ['TRF-2026-003', 'TRF-2026-006', 'HUNIT-22'],
  });

  assert.ok(budgeted.estimatedTokens <= 900, `Expected <= 900 tokens, got ${budgeted.estimatedTokens}`);
  assert.ok(budgeted.userPrompt.includes('TRF-2026-003'), 'Expected TRF-2026-003 preserved in second table');
  assert.ok(budgeted.userPrompt.includes('TRF-2026-006'), 'Expected TRF-2026-006 preserved in second table');
  assert.ok(!budgeted.userPrompt.includes('Placeholder error'), 'Expected error-only step pruned first');
});

test('serializeTableForPrompt compact mode slashes non-target table tokens while keeping column names', () => {
  const sampleEntry = {
    tableName: 'dengue_prediction_dataset',
    displayName: 'Dengue Prediction Dataset',
    rowCount: 1500,
    schema: {
      primaryKey: 'case_id',
      columns: Object.fromEntries(
        Array.from({ length: 16 }, (_, idx) => [
          `metric_${idx}`,
          {
            exactName: `metric_${idx}`,
            type: 'string',
            modifiable: true,
            virtual: false,
          },
        ])
      ),
      representativeValues: Object.fromEntries(
        Array.from({ length: 16 }, (_, idx) => [`metric_${idx}`, ['Low', 'Moderate', 'High', 'Critical']])
      ),
    },
    metadata: {
      primary_key_column: 'case_id',
      table_summary: 'Historical dengue prediction climate and epidemiology features spanning multiple years and districts.',
    },
  };

  const fullTokens = estimateTokens(JSON.stringify(serializeTableForPrompt(sampleEntry, { compact: false })));
  const compactObj = serializeTableForPrompt(sampleEntry, { compact: true });
  const compactTokens = estimateTokens(JSON.stringify(compactObj));

  assert.equal(compactObj.table, 'dengue_prediction_dataset');
  assert.equal(compactObj.column_names.length, 16);
  assert.ok(compactTokens < fullTokens * 0.45, `Expected >55% reduction (full=${fullTokens}, compact=${compactTokens})`);
});

test('getTierWaterfall caps groqReasoningBackupModel defaultMaxTokens <= 900 for Groq 1000 OTPM bucket', () => {
  const fastList = getTierWaterfall('fast');
  const reasoningList = getTierWaterfall('reasoning');
  const fastBackup = fastList.find((c) => c.provider === 'groq' && c.model === env.groqReasoningBackupModel);
  const reasoningBackup = reasoningList.find((c) => c.provider === 'groq' && c.model === env.groqReasoningBackupModel);
  if (fastBackup) {
    assert.ok(fastBackup.defaultMaxTokens <= 900, `Expected <= 900, got ${fastBackup.defaultMaxTokens}`);
  }
  if (reasoningBackup) {
    assert.ok(reasoningBackup.defaultMaxTokens <= 900, `Expected <= 900, got ${reasoningBackup.defaultMaxTokens}`);
  }
  assert.equal(
    parseRetryAfterFromMessage('Limit 8000, Used 7555, Requested 4849. Please try again in 33.03s.'),
    33030
  );
  assert.equal(
    parseRetryAfterFromMessage('Please try again in 500ms.'),
    500
  );
});
