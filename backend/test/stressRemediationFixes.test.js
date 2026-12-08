const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isSubstantiveWorkspaceInquiry,
} = require('../src/services/operations/workspaceIntentRouter');
const {
  evaluateRelativeNumericValue,
  normalizeMutationUpdates,
  extractSecondaryReserveRule,
  executeToolCall,
} = require('../src/services/operations/toolRegistry');
const {
  isDocumentHeading,
} = require('../src/services/rag/documentIngestionService');
const {
  coalescePageMicroChunks,
} = require('../src/services/rag/crossRagService');
const {
  buildCacheOrderedPrompt,
  formatSqlObservationItems,
} = require('../src/services/llm/promptTemplates');
const {
  enforceTokenBudget,
  estimateTokens,
} = require('../src/services/llm/tokenBudgetService');
const {
  serializeTableForPrompt,
} = require('../src/utils/schemaPromptSerializer');
const env = require('../src/config/env');
const {
  IntentAndExpansionSchema,
  ToolPayloadSchemas,
} = require('../src/services/llm/schemas');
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

test('isDocumentHeading ignores ALL-CAPS tabular SKU/PO lines and keeps real section headers', () => {
  assert.equal(isDocumentHeading('PO-402 /'), null);
  assert.equal(isDocumentHeading('VL-KNIT-MER'), null);
  assert.equal(isDocumentHeading('+ BO-2022 (10)'), null);
  assert.equal(isDocumentHeading('SKU_01'), null);
  assert.ok(isDocumentHeading('6. SECONDARY AIR-FREIGHT & MILL ANNEX TALLY (MANIFEST PRM-2026-1108-AIR)'));
  assert.ok(isDocumentHeading('APPENDIX A: RESERVE SCHEDULE'));
});

test('coalescePageMicroChunks merges fragmented same-page table micro-chunks into one cohesive block', () => {
  const microChunks = [
    { chunk_id: 'c1', filename: 'Manifest.pdf', page_number: 2, locator: 'P2', raw_text: 'PO-402 /' },
    { chunk_id: 'c2', filename: 'Manifest.pdf', page_number: 2, locator: 'P2', raw_text: 'VL-KNIT-MER Merino Knit Pullover 27' },
    { chunk_id: 'c3', filename: 'Manifest.pdf', page_number: 2, locator: 'P2', raw_text: 'PO-403 /' },
    { chunk_id: 'c4', filename: 'Manifest.pdf', page_number: 2, locator: 'P2', raw_text: 'VL-SHIRT-LIN Linen Resort Overshirt 20' },
  ];
  const merged = coalescePageMicroChunks(microChunks);
  assert.equal(merged.length, 1);
  assert.ok(merged[0].raw_text.includes('VL-KNIT-MER'));
  assert.ok(merged[0].raw_text.includes('VL-SHIRT-LIN'));
  assert.deepEqual(merged[0].merged_chunk_ids, ['c1', 'c2', 'c3', 'c4']);
});

test('pipe-delimited SQL rows and compact table serialization keep 22+ rows with emails under budget', () => {
  const rows = Array.from({ length: 24 }, (_, idx) => ({
    _row_id: `BO-${2000 + idx}`,
    backorder_id: `BO-${2000 + idx}`,
    sku_code: idx % 2 === 0 ? 'VL-POLO-BLK' : 'VL-SHIRT-LIN',
    product_name: idx % 2 === 0 ? 'Classic Short-Sleeve Polo' : 'Linen Resort Overshirt',
    buyer_email: `buyer${idx}@example.com`,
    quantity_requested: 10,
    fulfillment_status: 'Pending',
  }));
  const observations = [
    {
      step: 1,
      results: [
        {
          ok: true,
          tool_name: 'query_tables_with_lookup',
          query_results: [{ table_name: 'backorders_dataset', row_count: 24, rows }],
        },
      ],
    },
  ];
  const prompt = buildCacheOrderedPrompt({
    entity: 'user',
    tables: [
      {
        tableName: 'backorders_dataset',
        rowCount: 24,
        schema: {
          primaryKey: 'backorder_id',
          columns: {
            backorder_id: { exactName: 'backorder_id', type: 'string', modifiable: false, virtual: false },
            fulfillment_status: { exactName: 'fulfillment_status', type: 'string', modifiable: true, virtual: false },
          },
          representativeValues: { fulfillment_status: ['Pending'] },
        },
        metadata: { primary_key_column: 'backorder_id', email_column: 'buyer_email' },
      },
    ],
    targetTableNames: ['backorders_dataset'],
    sqlObservations: observations,
    userPrompt: 'List every pending backorder.',
  });
  const budgeted = enforceTokenBudget(prompt.blocks, { maxTokens: 3800 });
  assert.ok(budgeted.estimatedTokens <= 3800);
  assert.ok(budgeted.userPrompt.includes('buyer23@example.com'));
  assert.ok(budgeted.userPrompt.includes('BO-2023'));
  assert.ok(formatSqlObservationItems(observations).includes('backorder_id | sku_code'));
});

test('evaluateRelativeNumericValue handles delta, reduce_by, and operation object shapes', () => {
  const row = { stock_quantity: 8, staffing_gap: 2 };
  assert.equal(evaluateRelativeNumericValue({ delta: -3 }, 'stock_quantity', row, 'integer').value, 5);
  assert.equal(evaluateRelativeNumericValue({ reduce_by: 3 }, 'stock_quantity', row, 'integer').value, 5);
  assert.equal(
    evaluateRelativeNumericValue({ operation: 'subtract', amount: 1 }, 'staffing_gap', row, 'integer').value,
    1
  );
});

test('draft_emails resolves real buyer email by record_id within primary_customers_only scope', async () => {
  const schema = {
    tableName: 'backorders_dataset',
    primaryKey: 'backorder_id',
    columns: {
      backorder_id: { exactName: 'backorder_id', type: 'string', modifiable: false, virtual: false },
      buyer_name: { exactName: 'buyer_name', type: 'string', modifiable: true, virtual: false },
      buyer_email: { exactName: 'buyer_email', type: 'string', modifiable: true, virtual: false },
    },
  };
  const rows = [
    { backorder_id: 'BO-2015', buyer_name: 'Thomas Wright', buyer_email: 'twright@beaconoutfitters.com' },
  ];
  const ctx = {
    businessId: 'test-ws',
    prompt: 'Allocate BO-2015 and email that customer.',
    targetAudienceScope: 'primary_customers_only',
    tables: [{ tableName: 'backorders_dataset', schema, metadata: { email_column: 'buyer_email', primary_key_column: 'backorder_id' } }],
    loadedTablesByName: new Map([
      [
        'backorders_dataset',
        {
          tableName: 'backorders_dataset',
          schema,
          rows,
          columnRoles: { emailCol: 'buyer_email', customerNameCol: 'buyer_name' },
        },
      ],
    ]),
    observedChunks: [],
    observedRows: [],
    proposedMutations: [],
    draftedEmails: [],
  };
  const res = await executeToolCall(
    'draft_emails',
    {
      audience_scope: 'primary_customers_only',
      recipients: [
        {
          email: 'customer_2015@example.com',
          record_id: 'BO-2015',
          name: 'Thomas Wright',
          outcome_type: 'fulfilled',
          subject: 'Order BO-2015 Update',
          body: 'Allocated 10 units.',
        },
      ],
    },
    ctx
  );
  assert.equal(res.ok, true);
  assert.equal(res.drafted_count, 1);
  assert.equal(ctx.draftedEmails[0].recipient_email, 'twright@beaconoutfitters.com');
});

test('IntentAndExpansionSchema auto-slices >3 expanded_queries and propose_table_mutations handles null policy_rule_applied.numeric_column', async () => {
  const parsedIntent = IntentAndExpansionSchema.parse({
    intent: 'CROSS_SOURCE_READ',
    confidence: 0.95,
    primary_table: 'orders',
    target_tables: ['orders'],
    expanded_queries: ['q1', 'q2', 'q3', 'q4', 'q5'],
    doc_types: null,
    requires_multi_table: false,
    requests_email: false,
    target_audience_scope: 'none',
  });
  assert.equal(parsedIntent.expanded_queries.length, 3);
  assert.deepEqual(parsedIntent.expanded_queries, ['q1', 'q2', 'q3']);

  const parsedTool = ToolPayloadSchemas.propose_table_mutations.safeParse({
    mutations: [
      {
        table_name: 'nursing_float_roster',
        operation: 'update',
        row_identifier: 'RN-306',
        updates: { assigned_unit: 'HPCU-01', availability_status: 'Assigned' },
      },
    ],
    policy_rule_applied: { target_table: 'nursing_float_roster', numeric_column: null },
  });
  assert.equal(parsedTool.success, true);

  const rosterSchema = {
    tableName: 'nursing_float_roster',
    primaryKey: 'nurse_id',
    columns: {
      nurse_id: { exactName: 'nurse_id', type: 'string', modifiable: false, virtual: false },
      assigned_unit: { exactName: 'assigned_unit', type: 'string', modifiable: true, virtual: false },
      availability_status: { exactName: 'availability_status', type: 'string', modifiable: true, virtual: false },
    },
  };
  const ctx = {
    businessId: 'test-ws',
    prompt: 'Assign RN-306 to HPCU-01 with status Assigned.',
    tables: [{ tableName: 'nursing_float_roster', schema: rosterSchema, metadata: { primary_key_column: 'nurse_id' } }],
    loadedTablesByName: new Map([
      [
        'nursing_float_roster',
        {
          tableName: 'nursing_float_roster',
          schema: rosterSchema,
          rows: [{ nurse_id: 'RN-306', assigned_unit: 'Float Pool', availability_status: 'Available' }],
          columnRoles: {},
        },
      ],
    ]),
    observedChunks: [],
    observedRows: [],
    proposedMutations: [],
    draftedEmails: [],
  };
  const execRes = await executeToolCall(
    'propose_table_mutations',
    {
      mutations: [
        {
          table_name: 'nursing_float_roster',
          operation: 'update',
          row_identifier: 'RN-306',
          updates: { assigned_unit: 'HPCU-01', availability_status: 'Assigned' },
        },
      ],
      policy_rule_applied: { target_table: 'nursing_float_roster', numeric_column: null },
    },
    ctx
  );
  assert.equal(execRes.ok, true);
  assert.equal(ctx.proposedMutations[0].after.assigned_unit, 'HPCU-01');
  assert.equal(ctx.proposedMutations[0].after.availability_status, 'Assigned');
});

test('enforceTokenBudget preserves >1200-char isReferencedDocument chunks and 22+ rows within 5200 tokens', () => {
  const docBody = [
    'SECTION 2: CONTAINER LINE-ITEM TALLY',
    'VL-POLO-BLK Classic Short-Sleeve Polo | BO-2001',
    'VL-SHIRT-PMB Palm Breeze Shirt | BO-2003',
    'VL-SHIRT-CRL Crinkle Layer Shirt | BO-2005',
    'VL-POLO-RIB Ribbed V-Neck | BO-2011',
    'X'.repeat(850),
    'SECTION 7: CONTAINER DETENTION DEADLINE NOVEMBER 13 2026',
  ].join('\n');
  const rows = Array.from({ length: 22 }, (_, i) => ({
    _row_id: `BO-${2001 + i}`,
    backorder_id: `BO-${2001 + i}`,
    sku_code: i < 9 ? `VL-SKU-${i}` : 'VL-POLO-BLK',
    fulfillment_status: 'Pending',
  }));
  const prompt = buildCacheOrderedPrompt({
    entity: 'user',
    tables: [],
    targetTableNames: [],
    rrfChunks: [
      {
        chunk_id: 'ref-1',
        filename: 'Port Receiving Manifest.pdf',
        locator: 'Page 1',
        isReferencedDocument: true,
        raw_text: docBody,
      },
    ],
    sqlObservations: [
      {
        step: 1,
        results: [
          {
            ok: true,
            tool_name: 'query_tables_with_lookup',
            query_results: [{ table_name: 'backorders_dataset', row_count: 22, rows }],
          },
        ],
      },
    ],
    userPrompt: 'Show all manifest products in backorders_dataset.',
  });
  const budgeted = enforceTokenBudget(prompt.blocks, { maxTokens: 5200 });
  assert.ok(budgeted.estimatedTokens <= 5200);
  assert.ok(budgeted.userPrompt.includes('DETENTION DEADLINE NOVEMBER 13 2026'));
  assert.ok(budgeted.userPrompt.includes('BO-2022'));
});

test('query_tables_with_lookup falls back to unfiltered rows when strict filter returns 0 on small table (<=30 rows)', async (t) => {
  const readSvcPath = require.resolve('../src/services/operations/workspaceReadService');
  const regPath = require.resolve('../src/services/operations/toolRegistry');
  const origRead = require.cache[readSvcPath];
  const origReg = require.cache[regPath];
  t.after(() => {
    if (origRead) require.cache[readSvcPath] = origRead;
    else delete require.cache[readSvcPath];
    if (origReg) require.cache[regPath] = origReg;
    else delete require.cache[regPath];
  });

  const liveRows = [
    { invoice_id: 'INV-1', account_id: 'ACC-1008', days_past_due: 66 },
    { invoice_id: 'INV-2', account_id: 'ACC-1009', days_past_due: 69 },
    { invoice_id: 'INV-3', account_id: 'ACC-1016', days_past_due: 73 },
  ];
  let callIdx = 0;
  const stubRead = {
    validateReadPlan: (args, tables) => {
      const plan = [
        {
          queryId: 'q_1',
          table: { tableName: tables[0].tableName, schema: tables[0].schema, rowCount: 10 },
          filters: args.table_queries[0].filters || [],
          calculationFilters: [],
          aggregates: [],
          calculations: [],
        },
      ];
      plan.dependentLookups = [];
      plan.crossTableComparisons = [];
      return plan;
    },
    executeReadQuery: async (_ws, plan) => {
      callIdx += 1;
      return { rows: plan.filters.length > 0 ? [] : liveRows, summary: {} };
    },
    executeDependentLookupQuery: async () => ({ rows: [], usedFallback: false }),
    joinAndEvaluateCrossTableComparisons: () => null,
  };
  require.cache[readSvcPath] = { id: readSvcPath, filename: readSvcPath, loaded: true, exports: stubRead };
  delete require.cache[regPath];
  const { executeToolCall: isolatedExec } = require(regPath);

  const schema = {
    tableName: 'b2b_invoices_receivables',
    primaryKey: 'invoice_id',
    columns: {
      invoice_id: { exactName: 'invoice_id', type: 'string', modifiable: false, virtual: false },
      account_id: { exactName: 'account_id', type: 'string', modifiable: false, virtual: false },
      days_past_due: { exactName: 'days_past_due', type: 'integer', modifiable: false, virtual: false },
    },
  };
  const ctx = {
    businessId: 'ws-test',
    prompt: 'Check overdue Silver accounts.',
    requestEntity: 'user',
    tables: [{ tableName: 'b2b_invoices_receivables', schema, rowCount: 10 }],
    loadedTablesByName: new Map(),
    observedChunks: [],
    observedRows: [],
    proposedMutations: [],
    draftedEmails: [],
  };
  const res = await isolatedExec(
    'query_tables_with_lookup',
    {
      table_queries: [
        {
          query_id: 'q_1',
          table_name: 'b2b_invoices_receivables',
          filters: [{ field: 'days_past_due', operator: 'greater_than', value: '999' }],
        },
      ],
    },
    ctx
  );
  assert.equal(res.ok, true);
  assert.equal(callIdx, 2);
  assert.equal(res.query_results[0].zero_row_filter_fallback, true);
  assert.equal(res.query_results[0].rows.length, 3);
  assert.equal(ctx.observedRows.length, 3);
});

test('invokeLLM retries transient LLM_TIMEOUT once with extended timeout before exhausting', async (t) => {
  const adaptersPath = require.resolve('../src/services/llm/providerAdapters');
  const gatewayPath = require.resolve('../src/services/llm/llmGatewayService');
  const origAdapters = require.cache[adaptersPath];
  const origGateway = require.cache[gatewayPath];
  t.after(() => {
    if (origAdapters) require.cache[adaptersPath] = origAdapters;
    else delete require.cache[adaptersPath];
    if (origGateway) require.cache[gatewayPath] = origGateway;
    else delete require.cache[gatewayPath];
  });

  const realAdapters = require(adaptersPath);
  const seenTimeouts = [];
  let calls = 0;
  const stubAdapters = {
    ...realAdapters,
    callOpenAICompatible: async ({ timeoutMs }) => {
      seenTimeouts.push(timeoutMs);
      calls += 1;
      if (Number(timeoutMs) >= 36000) {
        return { text: '{"ok":true}', usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } };
      }
      const err = new Error('Simulated upstream timeout');
      err.code = 'LLM_TIMEOUT';
      throw err;
    },
    callGeminiFallback: async ({ timeoutMs }) => {
      seenTimeouts.push(timeoutMs);
      calls += 1;
      if (Number(timeoutMs) >= 36000) {
        return { text: '{"ok":true}', usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } };
      }
      const err = new Error('Simulated Gemini timeout');
      err.code = 'LLM_TIMEOUT';
      throw err;
    },
  };
  require.cache[adaptersPath] = { id: adaptersPath, filename: adaptersPath, loaded: true, exports: stubAdapters };
  delete require.cache[gatewayPath];
  const isolatedGateway = require(gatewayPath);
  isolatedGateway.resetGatewayHealth();

  const res = await isolatedGateway.invokeLLM({
    tier: 'reasoning',
    systemPrompt: 'sys',
    userPrompt: 'usr',
    expectJson: true,
    operationName: 'timeout_retry_unit_test',
  });
  assert.equal(res.text, '{"ok":true}');
  assert.equal(res.fallbackUsed, true);
  assert.notEqual(res.tierDowngraded, true);
  assert.ok(seenTimeouts.some((ms) => Number(ms) >= 38000), `Expected >=38000ms retry timeout, got ${JSON.stringify(seenTimeouts)}`);
});

test('parseRetryAfterFromMessage parses minute+second durations and query_tables_with_lookup drops bogus comparison sources', async (t) => {
  assert.equal(
    parseRetryAfterFromMessage('Limit 200000, Used 197244. Please try again in 5m55.536s.'),
    355536
  );

  const readSvcPath = require.resolve('../src/services/operations/workspaceReadService');
  const regPath = require.resolve('../src/services/operations/toolRegistry');
  const origRead = require.cache[readSvcPath];
  const origReg = require.cache[regPath];
  t.after(() => {
    if (origRead) require.cache[readSvcPath] = origRead;
    else delete require.cache[readSvcPath];
    if (origReg) require.cache[regPath] = origReg;
    else delete require.cache[regPath];
  });

  let capturedComparisons = null;
  const stubRead = {
    validateReadPlan: (args, tables) => {
      capturedComparisons = args.cross_table_comparisons || [];
      const plan = [
        {
          queryId: 'q_1',
          table: { tableName: tables[0].tableName, schema: tables[0].schema, rowCount: 2 },
          filters: [],
          calculationFilters: [],
          aggregates: [],
          calculations: [],
        },
      ];
      plan.dependentLookups = [];
      plan.crossTableComparisons = capturedComparisons;
      return plan;
    },
    executeReadQuery: async () => ({ rows: [{ id: '1', name: 'Linen Resort Overshirt', stock: 26 }], summary: {} }),
    executeDependentLookupQuery: async () => ({ rows: [], usedFallback: false }),
    joinAndEvaluateCrossTableComparisons: () => null,
  };
  require.cache[readSvcPath] = { id: readSvcPath, filename: readSvcPath, loaded: true, exports: stubRead };
  delete require.cache[regPath];
  const { executeToolCall: isolatedExec } = require(regPath);

  const schema = {
    tableName: 'products',
    primaryKey: 'id',
    columns: {
      id: { exactName: 'id', type: 'string', modifiable: false, virtual: false },
      name: { exactName: 'name', type: 'string', modifiable: false, virtual: false },
      stock: { exactName: 'stock', type: 'integer', modifiable: true, virtual: false },
    },
  };
  const ctx = {
    businessId: 'ws-test',
    prompt: 'Check stock',
    requestEntity: 'user',
    tables: [{ tableName: 'products', schema, rowCount: 2 }],
    loadedTablesByName: new Map(),
    observedChunks: [],
    observedRows: [],
    proposedMutations: [],
    draftedEmails: [],
  };
  const res = await isolatedExec(
    'query_tables_with_lookup',
    {
      table_queries: [{ query_id: 'q_1', table_name: 'products', filters: [] }],
      cross_table_comparisons: [
        {
          left_source: 'q_1',
          left_column: 'stock',
          operator: '-',
          right_source: 'static',
          right_column: 'buffer',
          result_alias: 'allocatable',
          threshold_filter: { op: '>=', value: true },
        },
      ],
    },
    ctx
  );
  assert.equal(res.ok, true);
  assert.deepEqual(capturedComparisons, []);
});

test('invokeLLM clamps explicit maxTokens to candidate.defaultMaxTokens and 6200 budget preserves 22 rows + 6K-char referenced doc', async (t) => {
  const adaptersPath = require.resolve('../src/services/llm/providerAdapters');
  const gatewayPath = require.resolve('../src/services/llm/llmGatewayService');
  const origAdapters = require.cache[adaptersPath];
  const origGateway = require.cache[gatewayPath];
  t.after(() => {
    if (origAdapters) require.cache[adaptersPath] = origAdapters;
    else delete require.cache[adaptersPath];
    if (origGateway) require.cache[gatewayPath] = origGateway;
    else delete require.cache[gatewayPath];
  });

  let observedMaxTokens = null;
  const realAdapters = require(adaptersPath);
  const stubAdapters = {
    ...realAdapters,
    callOpenAICompatible: async ({ maxTokens, model }) => {
      observedMaxTokens = { model, maxTokens };
      return { text: '{"ok":true}', usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0 } };
    },
  };
  require.cache[adaptersPath] = { id: adaptersPath, filename: adaptersPath, loaded: true, exports: stubAdapters };
  delete require.cache[gatewayPath];
  const isolatedGateway = require(gatewayPath);
  isolatedGateway.resetGatewayHealth();

  await isolatedGateway.invokeLLM({
    tier: 'reasoning',
    systemPrompt: 'sys',
    userPrompt: 'usr',
    expectJson: true,
    maxTokens: 1600,
    excludeCandidates: [`groq:${env.groqReasoningModel}`],
    operationName: 'max_tokens_clamp_test',
  });
  assert.ok(observedMaxTokens && observedMaxTokens.maxTokens <= 850, `Expected <= 850 clamp on backup candidate, got ${JSON.stringify(observedMaxTokens)}`);

  const docChunks = Array.from({ length: 4 }, (_, i) => ({
    chunk_id: `ref-p-${i}`,
    filename: 'Port Receiving Manifest.pdf',
    locator: `Page ${i < 2 ? 1 : 2}`,
    isReferencedDocument: true,
    raw_text: `SECTION_${i}: ${i === 3 ? 'VL-POLO-HEN VL-SHIRT-OXF ' : ''}${'D'.repeat(1350)}`,
  }));
  const rows = Array.from({ length: 22 }, (_, i) => ({
    _row_id: `BO-${2001 + i}`,
    backorder_id: `BO-${2001 + i}`,
    sku_code: `VL-SKU-${i}`,
    fulfillment_status: 'Pending',
  }));
  const prompt = buildCacheOrderedPrompt({
    entity: 'user',
    tables: [],
    targetTableNames: ['__observed_tables_compacted__'],
    rrfChunks: docChunks,
    sqlObservations: [
      {
        step: 1,
        results: [
          {
            ok: true,
            tool_name: 'query_tables_with_lookup',
            query_results: [{ table_name: 'backorders_dataset', row_count: 22, rows }],
          },
        ],
      },
    ],
    userPrompt: 'Show all manifest products in backorders_dataset.',
  });
  const budgeted = enforceTokenBudget(prompt.blocks, { maxTokens: 6200 });
  assert.ok(budgeted.estimatedTokens <= 6200);
  assert.ok(budgeted.userPrompt.includes('BO-2001') && budgeted.userPrompt.includes('BO-2022'));
  assert.ok(budgeted.userPrompt.includes('VL-POLO-HEN'));
});

test('normalizeReadArgsForPlanner drops unrequested status filters on exhaustive prompts while keeping explicit filters', async (t) => {
  const readSvcPath = require.resolve('../src/services/operations/workspaceReadService');
  const regPath = require.resolve('../src/services/operations/toolRegistry');
  const origRead = require.cache[readSvcPath];
  const origReg = require.cache[regPath];
  t.after(() => {
    if (origRead) require.cache[readSvcPath] = origRead;
    else delete require.cache[readSvcPath];
    if (origReg) require.cache[regPath] = origReg;
    else delete require.cache[regPath];
  });

  const capturedFilters = [];
  const stubRead = {
    validateReadPlan: (args, tables) => {
      capturedFilters.push(args.table_queries[0].filters || []);
      const plan = [
        {
          queryId: 'q_1',
          table: { tableName: tables[0].tableName, schema: tables[0].schema, rowCount: tables[0].rowCount },
          filters: args.table_queries[0].filters || [],
          calculationFilters: [],
          aggregates: [],
          calculations: [],
        },
      ];
      plan.dependentLookups = [];
      plan.crossTableComparisons = [];
      return plan;
    },
    executeReadQuery: async () => ({ rows: [{ id: '1', backorder_id: 'BO-2003', fulfillment_status: 'Fulfilled' }], summary: {} }),
    executeDependentLookupQuery: async () => ({ rows: [], usedFallback: false }),
    joinAndEvaluateCrossTableComparisons: () => null,
  };
  require.cache[readSvcPath] = { id: readSvcPath, filename: readSvcPath, loaded: true, exports: stubRead };
  delete require.cache[regPath];
  const { executeToolCall: isolatedExec } = require(regPath);

  const boSchema = {
    tableName: 'backorders_dataset',
    primaryKey: 'backorder_id',
    columns: {
      backorder_id: { exactName: 'backorder_id', type: 'string', modifiable: false, virtual: false },
      fulfillment_status: { exactName: 'fulfillment_status', type: 'string', modifiable: true, virtual: false },
    },
  };
  await isolatedExec(
    'query_tables_with_lookup',
    {
      table_queries: [
        {
          query_id: 'q_1',
          table_name: 'backorders_dataset',
          filters: [{ field: 'fulfillment_status', operator: 'equals', value: 'Pending' }],
        },
      ],
    },
    {
      businessId: 'ws-test',
      prompt: 'show all the products in port receiving manifest that are in the backorders dataset',
      requestEntity: 'user',
      tables: [{ tableName: 'backorders_dataset', schema: boSchema, rowCount: 22 }],
      loadedTablesByName: new Map(),
      observedChunks: [],
      observedRows: [],
      proposedMutations: [],
      draftedEmails: [],
    }
  );
  assert.deepEqual(capturedFilters[0], []);

  const trfSchema = {
    tableName: 'patient_transfer_requests',
    primaryKey: 'transfer_id',
    columns: {
      transfer_id: { exactName: 'transfer_id', type: 'string', modifiable: false, virtual: false },
      transfer_status: { exactName: 'transfer_status', type: 'string', modifiable: true, virtual: false },
    },
  };
  await isolatedExec(
    'query_tables_with_lookup',
    {
      table_queries: [
        {
          query_id: 'q_1',
          table_name: 'patient_transfer_requests',
          filters: [{ field: 'transfer_status', operator: 'equals', value: 'Diverted' }],
        },
      ],
    },
    {
      businessId: 'ws-test',
      prompt: 'show all patient transfer requests that are currently Diverted',
      requestEntity: 'user',
      tables: [{ tableName: 'patient_transfer_requests', schema: trfSchema, rowCount: 12 }],
      loadedTablesByName: new Map(),
      observedChunks: [],
      observedRows: [],
      proposedMutations: [],
      draftedEmails: [],
    }
  );
  assert.equal(capturedFilters[1].length, 1);
  assert.equal(capturedFilters[1][0].value, 'Diverted');
});
