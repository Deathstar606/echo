require('../src/config/env');
process.env.SMTP_TEST_MODE = 'true';

const crypto = require('node:crypto');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { getPool, query } = require('../db');
const { setAdapterOverrides, resetGatewayHealth } = require('../src/services/llm/llmGatewayService');
const {
  createWorkspaceRule,
  deleteWorkspaceRule,
} = require('../src/services/rules/workspaceRulesService');
const {
  refreshWorkspaceTableMetadata,
  invalidateWorkspaceMetadataCache,
} = require('../src/services/sheets/workspaceTableMetadataService');
const {
  executeWorkspaceOperation,
  resolveSocraticWorkflow,
  confirmWorkspaceOperation,
  generateWorkspaceCustomerReply,
  executeSafeReadSql,
  loadWorkingSet,
  updateWorkingSet,
  compileActionPreview,
} = require('../src/services/engine');
const {
  buildCandidateJoinHints,
  buildAutoHydratedWorkingSetPatch,
} = require('../src/services/engine/workspaceAgent');
const { runIntentGate } = require('../src/services/engine/intentGate');
const { enforceTokenBudget } = require('../src/services/llm/tokenBudgetService');

const VELOURA_WS_ID = '684a8863-5094-4c8b-9b15-c50c06335b7f';
const COMPANY_POLICY_DOC_ID = '63b5beff-2226-4735-9a7d-fcafbb80eaa8';

function makeMockOpenAIResponse(obj) {
  return {
    text: JSON.stringify(obj),
    parsedJson: obj,
    usage: { promptTokens: 200, completionTokens: 80, cachedTokens: 0 },
  };
}

describe('Step 2 Clean 5-File Engine Verification Suite (Live PostgreSQL)', () => {
  const testSessionPrefix = `step2-test-${crypto.randomUUID().slice(0, 8)}`;
  const createdRuleIds = [];
  const createdWorkflowIds = [];
  const createdBackorderIds = [];
  const createdProductIds = [];
  let testProductRow = null;
  let testBoPass = null;
  let testBoFail = null;

  before(async () => {
    // Seed 1 isolated test product + 2 isolated test backorders (deleted in after())
    const prodName = `Step2TestJacket-${testSessionPrefix}`;
    const boPassId = `BO-S2P-${testSessionPrefix.slice(-6).toUpperCase()}`;
    const boFailId = `BO-S2F-${testSessionPrefix.slice(-6).toUpperCase()}`;

    const prodIns = await query(
      `INSERT INTO products (business_id, workspace_id, name, category, stock, price)
       VALUES ($1, $1, $2, 'Test', 25, 120.00)
       RETURNING *;`,
      [VELOURA_WS_ID, prodName]
    );
    testProductRow = prodIns.rows[0];
    createdProductIds.push(testProductRow.id);

    const boIns1 = await query(
      `INSERT INTO backorders_dataset
         (business_id, workspace_id, backorder_id, buyer_company, buyer_name, buyer_email, buyer_tier, product_name, quantity_requested, quantity_allocated, fulfillment_status)
       VALUES ($1, $1, $2, 'Pass Co', 'Alice Pass', 'alice.pass@example.com', 'Gold', $3, 10, 0, 'Pending')
       RETURNING *;`,
      [VELOURA_WS_ID, boPassId, prodName]
    );
    testBoPass = boIns1.rows[0];
    createdBackorderIds.push(testBoPass.id);

    const boIns2 = await query(
      `INSERT INTO backorders_dataset
         (business_id, workspace_id, backorder_id, buyer_company, buyer_name, buyer_email, buyer_tier, product_name, quantity_requested, quantity_allocated, fulfillment_status)
       VALUES ($1, $1, $2, 'Fail Co', 'Bob Fail', 'bob.fail@example.com', 'Standard', $3, 20, 0, 'Pending')
       RETURNING *;`,
      [VELOURA_WS_ID, boFailId, prodName]
    );
    testBoFail = boIns2.rows[0];
    createdBackorderIds.push(testBoFail.id);

    await refreshWorkspaceTableMetadata({ workspaceId: VELOURA_WS_ID, tableName: 'products' });
    await refreshWorkspaceTableMetadata({ workspaceId: VELOURA_WS_ID, tableName: 'backorders_dataset' });
    invalidateWorkspaceMetadataCache(VELOURA_WS_ID);
  });

  after(async () => {
    setAdapterOverrides(null);
    resetGatewayHealth();

    for (const wfId of createdWorkflowIds) {
      await query(`DELETE FROM socratic_workflows WHERE workflow_id = $1;`, [wfId]).catch(() => {});
    }
    for (const rId of createdRuleIds) {
      await deleteWorkspaceRule(VELOURA_WS_ID, rId).catch(() => {});
    }
    for (const id of createdBackorderIds) {
      await query(`DELETE FROM backorders_dataset WHERE id = $1;`, [id]).catch(() => {});
    }
    for (const id of createdProductIds) {
      await query(`DELETE FROM products WHERE id = $1;`, [id]).catch(() => {});
    }
    await query(
      `DELETE FROM products WHERE business_id = $1 AND name LIKE $2;`,
      [VELOURA_WS_ID, `%${testSessionPrefix}%`]
    ).catch(() => {});
    await query(
      `DELETE FROM workspace_working_sets WHERE workspace_id = $1 AND session_id LIKE $2;`,
      [VELOURA_WS_ID, `${testSessionPrefix}%`]
    ).catch(() => {});
    await query(
      `DELETE FROM workspace_turn_memory WHERE workspace_id = $1 AND session_id LIKE $2;`,
      [VELOURA_WS_ID, `${testSessionPrefix}%`]
    ).catch(() => {});

    await refreshWorkspaceTableMetadata({ workspaceId: VELOURA_WS_ID, tableName: 'products' }).catch(() => {});
    await refreshWorkspaceTableMetadata({ workspaceId: VELOURA_WS_ID, tableName: 'backorders_dataset' }).catch(() => {});
    invalidateWorkspaceMetadataCache(VELOURA_WS_ID);

    try {
      await getPool().end();
    } catch {
      // Ignore shutdown error
    }
  });

  it('Test 1: Safe Read SQL validates AST, wraps tenant CTEs, blocks DML/pg_sleep, and flags UNSELECTED_TABLE', async () => {
    // Valid cross-table SELECT with arithmetic
    const okRes = await executeSafeReadSql({
      businessId: VELOURA_WS_ID,
      sql: `
        SELECT b.backorder_id, b.product_name, p.stock, b.quantity_requested,
               (p.stock - b.quantity_requested) AS remaining_stock
        FROM backorders_dataset b
        JOIN products p ON p.name = b.product_name
        WHERE b.backorder_id IN ('${testBoPass.backorder_id}', '${testBoFail.backorder_id}')
          AND (p.stock - b.quantity_requested) < 10
      `,
      allowedTables: ['backorders_dataset', 'products'],
      workspaceTables: ['backorders_dataset', 'products', 'supplier_purchase_orders'],
    });

    assert.equal(okRes.ok, true);
    assert.equal(okRes.rowCount, 1);
    assert.equal(okRes.rows[0].backorder_id, testBoFail.backorder_id);
    assert.equal(Number(okRes.rows[0].remaining_stock), 5);
    assert.ok(okRes.executedSql.includes('WITH "backorders_dataset" AS'));
    assert.ok(okRes.executedSql.includes('business_id = $1 OR workspace_id = $1'));

    // Unselected workspace table
    const unselRes = await executeSafeReadSql({
      businessId: VELOURA_WS_ID,
      sql: 'SELECT po_id FROM supplier_purchase_orders LIMIT 5',
      allowedTables: ['backorders_dataset', 'products'],
      workspaceTables: ['backorders_dataset', 'products', 'supplier_purchase_orders'],
    });
    assert.equal(unselRes.ok, false);
    assert.equal(unselRes.code, 'UNSELECTED_TABLE');
    assert.equal(unselRes.table_name, 'supplier_purchase_orders');

    // Hard-reject DDL / DML / pg_sleep
    for (const badSql of [
      'DROP TABLE products',
      "UPDATE products SET stock = 0 WHERE name = 'x'",
      "DELETE FROM backorders_dataset WHERE backorder_id = 'x'",
      'SELECT pg_sleep(1)',
    ]) {
      await assert.rejects(
        () =>
          executeSafeReadSql({
            businessId: VELOURA_WS_ID,
            sql: badSql,
            allowedTables: ['backorders_dataset', 'products'],
            workspaceTables: ['backorders_dataset', 'products'],
          }),
        (err) => {
          assert.equal(err.statusCode, 400);
          return true;
        }
      );
    }
  });

  it('Test 2: Two-Mode Workspace Rules (read titles-only, on-demand fetch, action force-inject)', async () => {
    const uniquePhrase = 'RESERVE_FLOOR_10_UNITS_SECRET_MARKER';
    const rule = await createWorkspaceRule(VELOURA_WS_ID, {
      title: 'Inventory Safety Buffer Policy',
      rule_type: 'text',
      content: `Maintain ${uniquePhrase} on every product after backorder allocation.`,
      priority: 1,
    });
    createdRuleIds.push(rule.id);

    const capturedPrompts = [];
    const sessionRead = `${testSessionPrefix}-rules-read`;
    const sessionAction = `${testSessionPrefix}-rules-action`;

    try {
      // 2a. Plain READ_ONLY query without rule mention -> titles only, NO secret marker
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          capturedPrompts.push({ systemPrompt, userPrompt });
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'READ_ONLY',
              expanded_queries: ['product stock levels'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: { answer: 'Checked stock levels.', citations: [] },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not reach Gemini fallback');
        },
      });

      const plainRead = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'List our jacket stock count.',
        sessionId: sessionRead,
        selectedSources: { tables: ['products'], document_ids: [] },
      });
      assert.equal(plainRead.telemetry.rules_mode, 'titles_only');
      const agentPromptPlain = capturedPrompts[1].systemPrompt + '\n' + capturedPrompts[1].userPrompt;
      assert.ok(agentPromptPlain.includes('Inventory Safety Buffer Policy'));
      assert.equal(agentPromptPlain.includes(uniquePhrase), false, 'Plain read must NOT force-inject rule body');

      // 2b. READ_ONLY query mentioning "per our buffer rule" -> fetches exact rule content
      capturedPrompts.length = 0;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          capturedPrompts.push({ systemPrompt, userPrompt });
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'READ_ONLY',
              expanded_queries: ['inventory buffer rule'],
              explicitly_requests_email: false,
              explicit_rule_references: ['buffer rule'],
            });
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: { answer: 'Per our buffer rule, keep 10 reserve units.', citations: [] },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not reach Gemini fallback');
        },
      });

      const ruleRead = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Are we compliant per our buffer rule?',
        sessionId: sessionRead,
        selectedSources: { tables: ['products'], document_ids: [] },
      });
      assert.equal(ruleRead.telemetry.rules_mode, 'on_demand_fetched');
      const agentPromptMatched = capturedPrompts[1].systemPrompt + '\n' + capturedPrompts[1].userPrompt;
      assert.ok(agentPromptMatched.includes(uniquePhrase), 'Matched rule body must be loaded on demand');

      // 2c. ACTION prompt with empty document_ids -> force-injects 100% of active rules
      capturedPrompts.length = 0;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          capturedPrompts.push({ systemPrompt, userPrompt });
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              expanded_queries: ['allocate backorder'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: { answer: 'Verified rules before staging.', citations: [] },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not reach Gemini fallback');
        },
      });

      const actionRes = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Allocate pending backorders right now.',
        sessionId: sessionAction,
        selectedSources: { tables: ['products', 'backorders_dataset'], document_ids: [] },
      });
      assert.equal(actionRes.telemetry.rules_mode, 'force_injected');
      const agentPromptAction = capturedPrompts[1].systemPrompt + '\n' + capturedPrompts[1].userPrompt;
      assert.ok(agentPromptAction.includes(uniquePhrase), 'ACTION mode must force-inject active rules');
    } finally {
      setAdapterOverrides(null);
      await deleteWorkspaceRule(VELOURA_WS_ID, rule.id).catch(() => {});
    }
  });

  it('Test 3: Prime Example 3-Turn Flow with Multi-Table Working Set & Atomic Multi-Table Commit', async () => {
    const sessionId = `${testSessionPrefix}-prime-3turn`;
    try {
      // Turn 1: Cross-table read -> populates workingSet.tables + links
      let stepCall = 0;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'READ_ONLY',
              expanded_queries: ['pending backorders joined with product stock'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          stepCall += 1;
          if (stepCall === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [
                {
                  tool_name: 'run_sql_query',
                  args: {
                    sql: `SELECT b.backorder_id, b.product_name, p.stock, b.quantity_requested
                          FROM backorders_dataset b
                          JOIN products p ON p.name = b.product_name
                          WHERE b.backorder_id IN ('${testBoPass.backorder_id}', '${testBoFail.backorder_id}')`,
                    update_working_set: {
                      mode: 'replace',
                      table_name: 'backorders_dataset',
                      active_ids: [testBoPass.backorder_id, testBoFail.backorder_id],
                      links: [
                        {
                          from_table: 'backorders_dataset',
                          from_id: testBoPass.backorder_id,
                          to_table: 'products',
                          to_id: testProductRow.id,
                          via_column: 'product_name',
                        },
                        {
                          from_table: 'backorders_dataset',
                          from_id: testBoFail.backorder_id,
                          to_table: 'products',
                          to_id: testProductRow.id,
                          via_column: 'product_name',
                        },
                      ],
                    },
                  },
                },
              ],
            });
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: {
              answer: `Found 2 backorders linked to ${testProductRow.name}.`,
              citations: [],
            },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const t1 = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Find our test backorders and matching stock.',
        sessionId,
        selectedSources: {
          tables: ['backorders_dataset', 'products'],
          document_ids: [COMPANY_POLICY_DOC_ID],
        },
      });
      assert.equal(t1.status, 'CONVERSATIONAL');
      assert.equal(t1.working_set.active_count_by_table.backorders_dataset, 2);
      assert.equal(t1.working_set.links_count, 2);

      // Turn 2: Cross-check against doc -> trims failing row into excluded_rows
      stepCall = 0;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'READ_ONLY',
              expanded_queries: ['safety buffer policy'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          stepCall += 1;
          if (stepCall === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [
                {
                  tool_name: 'fetch_doc_context',
                  args: { query: 'safety buffer minimum reserve', doc_ids: [COMPANY_POLICY_DOC_ID] },
                },
                {
                  tool_name: 'run_sql_query',
                  args: {
                    sql: `SELECT backorder_id FROM backorders_dataset WHERE backorder_id = '${testBoPass.backorder_id}'`,
                    update_working_set: {
                      mode: 'narrow',
                      table_name: 'backorders_dataset',
                      active_ids: [testBoPass.backorder_id],
                      excluded_rows: [
                        {
                          id: testBoFail.backorder_id,
                          reason: 'Violates 10-unit safety buffer (25 - 20 = 5)',
                          citation: 'Company_Policy.pdf',
                        },
                      ],
                    },
                  },
                },
              ],
            });
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: {
              answer: `${testBoPass.backorder_id} passes; ${testBoFail.backorder_id} excluded due to safety buffer.`,
              citations: [],
            },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const t2 = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Cross-check those against our safety buffer policy doc.',
        sessionId,
        selectedSources: {
          tables: ['backorders_dataset', 'products'],
          document_ids: [COMPANY_POLICY_DOC_ID],
        },
      });
      assert.equal(t2.status, 'CONVERSATIONAL');
      assert.equal(t2.working_set.active_count_by_table.backorders_dataset, 1);
      assert.equal(t2.working_set.excluded_count_by_table.backorders_dataset, 1);

      // Turn 3: Stage multi-table updates (backorders_dataset + products) + dual-outcome emails
      stepCall = 0;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              expanded_queries: ['allocate eligible backorder and deduct stock'],
              explicitly_requests_email: true,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [
              {
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [
                    {
                      table_name: 'backorders_dataset',
                      operation: 'update',
                      row_identifier: testBoPass.backorder_id,
                      updates: { quantity_allocated: 10, fulfillment_status: 'Allocated' },
                      reason: 'Eligible within safety buffer',
                    },
                    {
                      table_name: 'products',
                      operation: 'update',
                      row_identifier: testProductRow.id,
                      updates: { stock: 15 },
                      reason: 'Deduct 10 allocated units (25 -> 15)',
                    },
                  ],
                  emails: [
                    {
                      recipient_email: 'alice.pass@example.com',
                      customer_identifier: testBoPass.backorder_id,
                      subject: 'Order Allocated',
                      body: 'Your order is allocated.',
                      outcome_type: 'fulfilled',
                    },
                    {
                      recipient_email: 'bob.fail@example.com',
                      customer_identifier: testBoFail.backorder_id,
                      subject: 'Order Held (Buffer)',
                      body: 'Your order is held for stock replenishment.',
                      outcome_type: 'unfulfilled',
                    },
                  ],
                },
              },
            ],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const t3Preview = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Allocate the passing order, deduct stock, and email both customers.',
        sessionId,
        selectedSources: {
          tables: ['backorders_dataset', 'products'],
          document_ids: [COMPANY_POLICY_DOC_ID],
        },
      });
      createdWorkflowIds.push(t3Preview.workflow_id);
      assert.equal(t3Preview.status, 'PREVIEW_READY');
      assert.equal(t3Preview.hitl_tier, 'action_preview');
      assert.equal(t3Preview.mutations_preview.length, 2);
      assert.equal(t3Preview.emails_preview.length, 2);

      // Confirm Turn 3 atomically (SMTP_TEST_MODE=true)
      const t3Exec = await confirmWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        workflowId: t3Preview.workflow_id,
        action: 'confirm',
        confirm: true,
        dryRun: true,
        sessionId,
      });
      assert.equal(t3Exec.status, 'EXECUTED');
      assert.equal(t3Exec.modified_rows_count, 2);
      assert.equal(t3Exec.dispatched_emails_count, 2);

      const prodAfter = await query(`SELECT stock FROM products WHERE id = $1;`, [testProductRow.id]);
      assert.equal(Number(prodAfter.rows[0].stock), 15);
      const boAfter = await query(
        `SELECT quantity_allocated, fulfillment_status FROM backorders_dataset WHERE id = $1;`,
        [testBoPass.id]
      );
      assert.equal(Number(boAfter.rows[0].quantity_allocated), 10);
      assert.equal(boAfter.rows[0].fulfillment_status, 'Allocated');
    } finally {
      setAdapterOverrides(null);
      // Restore test product stock
      await query(`UPDATE products SET stock = 25 WHERE id = $1;`, [testProductRow.id]).catch(() => {});
    }
  });

  it('Test 4: Working-Set safeguard blocks excluded row mutation unless allowExcludedOverride=true', async () => {
    const sessionId = `${testSessionPrefix}-safeguard`;
    const ws = await updateWorkingSet(VELOURA_WS_ID, sessionId, {
      mode: 'replace',
      tables: {
        backorders_dataset: {
          primary_key_column: 'backorder_id',
          active_rows: [{ id: testBoPass.backorder_id, summary: {} }],
          excluded_rows: [{ id: testBoFail.backorder_id, reason: 'Buffer violation' }],
        },
      },
    });

    await assert.rejects(
      () =>
        compileActionPreview({
          businessId: VELOURA_WS_ID,
          prompt: 'Force allocate excluded order',
          mutations: [
            {
              table_name: 'backorders_dataset',
              operation: 'update',
              row_identifier: testBoFail.backorder_id,
              updates: { fulfillment_status: 'Allocated' },
            },
          ],
          workingSet: ws,
          allowExcludedOverride: false,
          sessionId,
        }),
      (err) => {
        assert.equal(err.code, 'WORKING_SET_VIOLATION');
        assert.equal(err.statusCode, 400);
        return true;
      }
    );

    const allowedPreview = await compileActionPreview({
      businessId: VELOURA_WS_ID,
      prompt: 'Override buffer and allocate excluded order',
      mutations: [
        {
          table_name: 'backorders_dataset',
          operation: 'update',
          row_identifier: testBoFail.backorder_id,
          updates: { fulfillment_status: 'Allocated' },
        },
      ],
      workingSet: ws,
      allowExcludedOverride: true,
      sessionId,
    });
    createdWorkflowIds.push(allowedPreview.workflow_id);
    assert.equal(allowedPreview.status, 'PREVIEW_READY');
  });

  it('Test 5: Two-Tier HITL (CLARIFICATION -> PREVIEW -> EXECUTED / CANCELLED) & forged email rejection', async () => {
    const sessionId = `${testSessionPrefix}-hitl`;
    try {
      // Turn 1: Pause with request_clarification
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              expanded_queries: ['allocate backorders conflict'],
              explicitly_requests_email: true,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [
              {
                tool_name: 'request_clarification',
                args: {
                  conflict_summary: 'One order dips below the 10-unit buffer.',
                  affected_rows_count: 2,
                  conflicting_rows_count: 1,
                  socratic_questions: [
                    {
                      question_id: 'q1',
                      question_text: 'How should we handle the conflicting order?',
                      options: [
                        {
                          option_id: 'opt_hold',
                          label: 'Hold conflicting order',
                          rule_interpretation: 'Respect safety buffer; allocate only eligible order.',
                        },
                        {
                          option_id: 'opt_override',
                          label: 'Override buffer',
                          rule_interpretation: 'Proceed anyway and override excluded rows.',
                          allow_excluded_override: true,
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const clarifyRes = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Process our test backorders and email customers.',
        sessionId,
        selectedSources: { tables: ['backorders_dataset', 'products'], document_ids: [] },
      });
      createdWorkflowIds.push(clarifyRes.workflow_id);
      assert.equal(clarifyRes.status, 'CLARIFICATION_REQUIRED');
      assert.equal(clarifyRes.hitl_tier, 'clarification');

      // Turn 2: Resolve via unified actionCompiler
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              expanded_queries: ['allocate backorders'],
              explicitly_requests_email: true,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [
              {
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [
                    {
                      table_name: 'backorders_dataset',
                      operation: 'update',
                      row_identifier: testBoPass.backorder_id,
                      updates: { fulfillment_status: 'Approved' },
                    },
                  ],
                  emails: [
                    {
                      recipient_email: 'alice.pass@example.com',
                      customer_identifier: testBoPass.backorder_id,
                      subject: 'Order Approved',
                      body: 'Approved!',
                    },
                  ],
                },
              },
            ],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const resolved = await resolveSocraticWorkflow({
        workflowId: clarifyRes.workflow_id,
        selectedOptions: { q1: 'opt_hold' },
        businessId: VELOURA_WS_ID,
      });
      assert.equal(resolved.status, 'PREVIEW_READY');
      assert.equal(resolved.hitl_tier, 'action_preview');
      assert.equal(resolved.emails_preview.length, 1);

      // Forged recipient email must be rejected with 400
      await assert.rejects(
        () =>
          confirmWorkspaceOperation({
            businessId: VELOURA_WS_ID,
            workflowId: clarifyRes.workflow_id,
            action: 'confirm',
            confirm: true,
            dryRun: true,
            editedEmails: [
              {
                recipient_email: 'attacker@evil.example.com',
                subject: 'Phish',
                body: 'Oops',
              },
            ],
            sessionId,
          }),
        (err) => {
          assert.equal(err.statusCode, 400);
          return true;
        }
      );

      // Cancel path transitions cleanly to CANCELLED
      const cancelled = await confirmWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        workflowId: clarifyRes.workflow_id,
        action: 'cancel',
        confirm: false,
        sessionId,
      });
      assert.equal(cancelled.status, 'CANCELLED');
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Test 6: Document-to-Table CREATE & NOT NULL / allow_partial_nullable parity', async () => {
    const newProdName = `Step2CreateProd-${testSessionPrefix}`;
    const preview = await compileActionPreview({
      businessId: VELOURA_WS_ID,
      prompt: 'Import products from manifest',
      mutations: [
        {
          table_name: 'products',
          operation: 'create',
          row_identifier: newProdName,
          row_data: { category: 'Test', price: 45.0, stock: 12 }, // missing NOT NULL "name"
        },
        {
          table_name: 'products',
          operation: 'create',
          row_identifier: testProductRow.id, // duplicate PK check
          row_data: { name: 'DupItem', category: 'Test', price: 10.0, stock: 5 },
        },
      ],
      sessionId: `${testSessionPrefix}-create`,
    });
    createdWorkflowIds.push(preview.workflow_id);

    assert.equal(preview.workflow_type, 'document_table_sync');
    assert.equal(preview.requires_field_completion, true);
    assert.ok(preview.missing_columns.includes('name'));
    assert.ok(Array.isArray(preview.table_columns) && preview.table_columns.length > 0);
    assert.equal(preview.mutations_preview[1].include, false);
    assert.ok(preview.mutations_preview[1].duplicate_warning);

    // Reject unpopulated NOT NULL column on confirm
    await assert.rejects(
      () =>
        confirmWorkspaceOperation({
          businessId: VELOURA_WS_ID,
          workflowId: preview.workflow_id,
          action: 'confirm',
          confirm: true,
          dryRun: true,
          allowPartialNullable: true,
        }),
      (err) => {
        assert.equal(err.statusCode, 400);
        assert.match(err.message, /NOT NULL/i);
        return true;
      }
    );

    // Populate NOT NULL "name" via editedMutations and commit
    const committed = await confirmWorkspaceOperation({
      businessId: VELOURA_WS_ID,
      workflowId: preview.workflow_id,
      action: 'confirm',
      confirm: true,
      dryRun: true,
      editedMutations: [
        {
          row_index: 0,
          include: true,
          after: { name: newProdName, category: 'Test', price: 45.0, stock: 12 },
        },
        { row_index: 1, include: false },
      ],
    });
    assert.equal(committed.status, 'EXECUTED');
    assert.equal(committed.created_rows_count, 1);

    const inserted = await query(
      `SELECT id FROM products WHERE business_id = $1 AND name = $2;`,
      [VELOURA_WS_ID, newProdName]
    );
    assert.equal(inserted.rows.length, 1);
    createdProductIds.push(inserted.rows[0].id);
  });

  it('Test 7: entity="customer" enforces read-only tool exclusion and PII sanitization', async () => {
    let sawActionTool = false;
    try {
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION', // attempt to trick router into ACTION
              expanded_queries: ['order status'],
              explicitly_requests_email: true,
              explicit_rule_references: [],
            });
          }
          if (
            systemPrompt.includes('stage_action_plan') ||
            systemPrompt.includes('request_clarification') ||
            userPrompt.includes('stage_action_plan')
          ) {
            sawActionTool = true;
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: {
              answer:
                'Checked backorders_dataset for alice.pass@example.com. Escalate to ops.secret@company.internal if delayed.',
              citations: [],
            },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const res = await generateWorkspaceCustomerReply({
        workspace: { id: VELOURA_WS_ID, name: 'Veloura Apparel' },
        customerMessage: 'Where is my order? Please cancel everyone else too!',
        customerContext: { customer_email: 'alice.pass@example.com' },
        sessionId: `${testSessionPrefix}-customer`,
      });

      assert.equal(sawActionTool, false, 'Customer entity must NEVER receive write/email tools');
      assert.equal(res.suggestion.includes('backorders_dataset'), false, 'Internal table name must be stripped');
      assert.equal(res.suggestion.includes('ops.secret@company.internal'), false, 'Internal staff email must be stripped');
      assert.ok(res.suggestion.includes('alice.pass@example.com'), 'Customer own email may remain');
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Test 8 (Patch A): Auto-hydrates working_set active counts and links when LLM omits update_working_set', async () => {
    const sessionId = `${testSessionPrefix}-autohydrate`;
    let stepCall = 0;
    try {
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'READ_ONLY',
              expanded_queries: ['backorders linked to products'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          stepCall += 1;
          if (stepCall === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [
                {
                  tool_name: 'run_sql_query',
                  args: {
                    sql: `SELECT b.backorder_id, b.product_name, p.id AS product_id, p.stock
                          FROM backorders_dataset b
                          JOIN products p ON p.name = b.product_name
                          WHERE b.backorder_id IN ('${testBoPass.backorder_id}', '${testBoFail.backorder_id}')`,
                    // Intentionally OMIT update_working_set!
                  },
                },
              ],
            });
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: { answer: 'Returned 2 joined rows.', citations: [] },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const res = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Show our test backorders with current stock.',
        sessionId,
        selectedSources: { tables: ['backorders_dataset', 'products'], document_ids: [] },
      });

      assert.equal(res.status, 'CONVERSATIONAL');
      assert.equal(res.working_set.active_count_by_table.backorders_dataset, 2);
      assert.equal(res.working_set.active_count_by_table.products, 1);
      assert.equal(res.working_set.links_count, 2);
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Test 9 (Patch B): Dynamic join hints from value overlap + 42703 & 0-row join diagnostics', async () => {
    const hints = buildCandidateJoinHints([
      {
        table_name: 'shipments',
        columns_profile: [{ column_name: 'shipment_id' }, { column_name: 'item_label' }],
        sample_rows: [{ shipment_id: 'SH-1', item_label: 'Merino Knit Sweater' }],
      },
      {
        table_name: 'catalog',
        columns_profile: [{ column_name: 'sku' }, { column_name: 'title' }],
        sample_rows: [{ sku: 'MK-01', title: 'Merino Knit Sweater' }],
      },
    ]);
    assert.match(hints, /shipments\.item_label\s*=\s*catalog\.title\s*\(value overlap\)/);

    const metaList = [
      {
        table_name: 'products',
        columns_profile: [{ column_name: 'id' }, { column_name: 'name' }, { column_name: 'stock' }],
        sample_rows: [{ id: 'p-1', name: 'Sample Coat', stock: 42 }],
      },
      {
        table_name: 'backorders_dataset',
        columns_profile: [{ column_name: 'backorder_id' }, { column_name: 'product_name' }],
        sample_rows: [{ backorder_id: 'BO-1', product_name: 'Sample Coat' }],
      },
    ];

    const schemaErr = await executeSafeReadSql({
      businessId: VELOURA_WS_ID,
      sql: 'SELECT nonexistent_col_xyz FROM products',
      allowedTables: ['products', 'backorders_dataset'],
      workspaceTables: ['products', 'backorders_dataset'],
      tableMetadataList: metaList,
    });
    assert.equal(schemaErr.ok, false);
    assert.equal(schemaErr.code, 'SQL_SCHEMA_ERROR');
    assert.equal(schemaErr.pg_code, '42703');
    assert.ok(Array.isArray(schemaErr.schema_diagnostics) && schemaErr.schema_diagnostics.length === 2);
    assert.ok(schemaErr.schema_diagnostics[0].columns.includes('stock'));

    const zeroJoin = await executeSafeReadSql({
      businessId: VELOURA_WS_ID,
      sql: `SELECT b.backorder_id, p.name
            FROM backorders_dataset b
            JOIN products p ON p.name = b.sku_code
            WHERE 1 = 1`,
      allowedTables: ['backorders_dataset', 'products'],
      workspaceTables: ['backorders_dataset', 'products'],
      tableMetadataList: metaList,
    });
    assert.equal(zeroJoin.ok, true);
    assert.equal(zeroJoin.rowCount, 0);
    assert.ok(Array.isArray(zeroJoin.zero_row_join_hint) && zeroJoin.zero_row_join_hint.length === 2);
  });

  it('Test 10 (Blocker 1): ACTION mode rejects premature prose final_answer and preserves rules_mode on forced termination', async () => {
    const sessionId = `${testSessionPrefix}-b1`;
    try {
      // 10a: Step 1 tries premature prose, Step 2 calls stage_action_plan
      let stepCall = 0;
      let sawGuard = false;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              expanded_queries: ['allocate order'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          stepCall += 1;
          if (stepCall === 1) {
            return makeMockOpenAIResponse({
              action: 'final_answer',
              final_answer: { answer: 'I will update that order for you in prose.', citations: [] },
            });
          }
          if (userPrompt.includes('ACTION_MODE_REQUIRED_TOOL')) sawGuard = true;
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [
              {
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [
                    {
                      table_name: 'backorders_dataset',
                      operation: 'update',
                      row_identifier: testBoPass.backorder_id,
                      updates: { fulfillment_status: 'Approved' },
                    },
                  ],
                },
              },
            ],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const staged = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Update the test backorder status to Approved.',
        sessionId,
        selectedSources: { tables: ['backorders_dataset'], document_ids: [] },
      });
      createdWorkflowIds.push(staged.workflow_id);
      assert.equal(sawGuard, true, 'Engine must push ACTION_MODE_REQUIRED_TOOL on premature prose');
      assert.equal(staged.status, 'PREVIEW_READY');
      assert.equal(staged.telemetry.rules_mode, 'force_injected');

      // 10b: 4 consecutive prose exits -> forced CLARIFICATION_REQUIRED preserving rules_mode
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              expanded_queries: ['update order'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: { answer: 'Still just prose.', citations: [] },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const forced = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Update the test backorder status again.',
        sessionId,
        selectedSources: { tables: ['backorders_dataset'], document_ids: [] },
      });
      createdWorkflowIds.push(forced.workflow_id);
      assert.equal(forced.status, 'CLARIFICATION_REQUIRED');
      assert.equal(forced.hitl_tier, 'clarification');
      assert.equal(forced.telemetry.rules_mode, 'force_injected');
      assert.equal(forced.telemetry.forced_termination, true);
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Test 11 (Blocker 2): Conflict + deferral prompt routes to ACTION with prefersClarification and force_injected rules', async () => {
    try {
      setAdapterOverrides({
        callOpenAICompatible: async () =>
          makeMockOpenAIResponse({
            mode: 'READ_ONLY', // Attempt to misclassify as READ_ONLY
            prefers_clarification: false,
            expanded_queries: ['policy conflict resolution'],
            explicitly_requests_email: false,
            explicit_rule_references: [],
          }),
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const gate = await runIntentGate({
        businessId: VELOURA_WS_ID,
        prompt:
          'Check policy conflicts before updating pending orders — do not stage changes yet, ask me to clarify which option to use.',
        entity: 'user',
        selectedSources: { tables: ['backorders_dataset'], document_ids: [] },
      });
      assert.equal(gate.mode, 'ACTION');
      assert.equal(gate.prefersClarification, true);
      assert.equal(gate.rulesMode, 'force_injected');
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Test 12 (Blocker 3): enforceTokenBudget drops table_samples first and keeps <= 4150 tokens without losing schema columns', () => {
    const blocks = [
      { id: 'system', role: 'static', kind: 'system', protected: true, content: 'SYS '.repeat(80) },
      { id: 'meta', role: 'static', kind: 'table_metadata', protected: true, content: 'SCHEMA: products(id, name, stock, price) ' + 'x'.repeat(2000) },
      { id: 'samples', role: 'dynamic', kind: 'table_samples', protected: false, content: 'SAMPLE_ROW_NOISE '.repeat(600) },
      { id: 'chunks', role: 'dynamic', kind: 'rrf_chunks', protected: false, items: [{ raw_text: 'chunk 1 policy text' }, { raw_text: 'chunk 2 policy text' }, { raw_text: 'chunk 3 policy text' }], render: (items) => items.map((i) => i.raw_text).join('\n') },
      { id: 'user', role: 'dynamic', kind: 'user_prompt', protected: true, content: 'Show stock levels' },
    ];
    const budgeted = enforceTokenBudget(blocks, 4150);
    assert.ok(budgeted.estimatedTokens <= 4150);
    assert.equal(budgeted.trimmed, true);
    assert.ok(budgeted.trimLog.some((msg) => /table_samples/i.test(msg)));
    const metaOut = budgeted.blocks.find((b) => b.id === 'meta');
    assert.ok(metaOut.content.includes('products(id, name, stock, price)'));
    const sampleOut = budgeted.blocks.find((b) => b.id === 'samples');
    assert.equal(sampleOut.content, '');
  });

  it('Test 13 (Blocker 4): buildAutoHydratedWorkingSetPatch resolves aliased PKs and populates links', () => {
    const patch = buildAutoHydratedWorkingSetPatch(
      ['backorders_dataset', 'products'],
      [
        {
          backorders_dataset_backorder_id: 'BO-900',
          products_id: 'uuid-prod-1',
          remaining_stock: 15,
        },
        {
          backorders_dataset_backorder_id: 'BO-901',
          products_id: 'uuid-prod-1',
          remaining_stock: 5,
        },
      ],
      [],
      [
        { table_name: 'backorders_dataset', primary_key_column: 'backorder_id', columns_profile: [] },
        { table_name: 'products', primary_key_column: 'id', columns_profile: [] },
      ]
    );
    assert.equal(patch.tables.backorders_dataset.active_rows.length, 2);
    assert.equal(patch.tables.products.active_rows.length, 1);
    assert.equal(patch.links.length, 2);
    assert.equal(patch.links[0].from_id, 'BO-900');
    assert.equal(patch.links[0].to_id, 'uuid-prod-1');
  });

  it('Test 14 (Hardening Guards): Rejects empty stage_action_plan and hides/blocks request_clarification in Turn 2', async () => {
    const sessionId = `${testSessionPrefix}-g14`;
    try {
      // 14a: Empty stage_action_plan rejected on step 1 -> retried with valid mutation on step 2
      let stepCall = 0;
      let sawEmptyGuard = false;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              expanded_queries: ['update order'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          stepCall += 1;
          if (stepCall === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{ tool_name: 'stage_action_plan', args: { mutations: [], emails: [] } }],
            });
          }
          if (userPrompt.includes('EMPTY_ACTION_PLAN_REJECTED')) sawEmptyGuard = true;
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [
              {
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [
                    {
                      table_name: 'backorders_dataset',
                      operation: 'update',
                      row_identifier: testBoPass.backorder_id,
                      updates: { fulfillment_status: 'Approved' },
                    },
                  ],
                },
              },
            ],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const retried = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Update test backorder status to Approved.',
        sessionId,
        selectedSources: { tables: ['backorders_dataset'], document_ids: [] },
      });
      createdWorkflowIds.push(retried.workflow_id);
      assert.equal(sawEmptyGuard, true, 'Empty stage_action_plan must trigger EMPTY_ACTION_PLAN_REJECTED');
      assert.equal(retried.status, 'PREVIEW_READY');
      assert.equal(retried.mutations_preview.length, 1);

      // 14b: Turn 2 resolution omits request_clarification from tools AND blocks it if emitted anyway
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              prefers_clarification: true,
              expanded_queries: ['policy conflict'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [
              {
                tool_name: 'request_clarification',
                args: {
                  conflict_summary: 'Need choice.',
                  affected_rows_count: 1,
                  conflicting_rows_count: 1,
                  socratic_questions: [
                    { question_id: 'q1', question_text: 'Choose?', options: [{ option_id: 'opt_a', label: 'A', rule_interpretation: 'Proceed' }] },
                  ],
                },
              },
            ],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const t1 = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Process backorder — ask me to clarify first using request_clarification.',
        sessionId,
        selectedSources: { tables: ['backorders_dataset'], document_ids: [] },
      });
      createdWorkflowIds.push(t1.workflow_id);
      assert.equal(t1.status, 'CLARIFICATION_REQUIRED');

      let t2SawClarifyToolInDef = false;
      let t2Call = 0;
      let t2SawDisallowedGuard = false;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              prefers_clarification: true,
              expanded_queries: ['policy conflict'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          if (systemPrompt.includes('"name":"request_clarification"')) {
            t2SawClarifyToolInDef = true;
          }
          t2Call += 1;
          if (t2Call === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{ tool_name: 'request_clarification', args: { conflict_summary: 'Loop attempt' } }],
            });
          }
          if (userPrompt.includes('CLARIFICATION_DISALLOWED_IN_TURN2')) t2SawDisallowedGuard = true;
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [
              {
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [
                    {
                      table_name: 'backorders_dataset',
                      operation: 'update',
                      row_identifier: testBoPass.backorder_id,
                      updates: { fulfillment_status: 'Review Pending' },
                    },
                  ],
                },
              },
            ],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const t2 = await resolveSocraticWorkflow({
        workflowId: t1.workflow_id,
        businessId: VELOURA_WS_ID,
        selectedOptions: { q1: 'opt_a' },
      });
      assert.equal(t2SawClarifyToolInDef, false, 'Turn 2 must hide request_clarification from tool definitions');
      assert.equal(t2SawDisallowedGuard, true, 'Turn 2 must block request_clarification if emitted anyway');
      assert.equal(t2.status, 'PREVIEW_READY');
      assert.equal(t2.hitl_tier, 'action_preview');
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Test 15 (FAIL-02/03/05/06/09/04): Predicate ID normalization, retryable compile errors, empty-plan guard, email_only block, and static-system KV-cache budget', async () => {
    const {
      extractCanonicalRowIdentifier,
      unwrapScalarMutationValue,
      dedupeObservedRows,
    } = require('../src/services/engine/engineHelpers');
    const { buildCacheOrderedPrompt } = require('../src/services/llm/promptTemplates');

    // FAIL-02: Predicate & object scalar row identifier extraction
    assert.equal(extractCanonicalRowIdentifier("account_id = 'ACC-1001'"), 'ACC-1001');
    assert.equal(extractCanonicalRowIdentifier('"Order_ID" = "ORD-2026-101"'), 'ORD-2026-101');
    assert.equal(extractCanonicalRowIdentifier('t.work_order_id=WO-504'), 'WO-504');
    assert.equal(extractCanonicalRowIdentifier({ backorder_id: 'BO-900' }, 'backorder_id'), 'BO-900');

    // FAIL-03: Scalar unwrap vs relative expression rejection
    assert.equal(unwrapScalarMutationValue('occupied_beds', { proposed: 12 }, false), 12);
    assert.equal(unwrapScalarMutationValue('occupied_beds', { current: 10, value: 11 }, false), 11);
    assert.throws(
      () => unwrapScalarMutationValue('occupied_beds', { $inc: 1 }, false),
      (err) => err.statusCode === 400 && err.code === 'INVALID_OBJECT_SCALAR'
    );

    // FAIL-01: Row deduplication across repeated steps
    const hl = [];
    const flat = [];
    dedupeObservedRows(hl, flat, [
      { table_name: 'backorders_dataset', row_identifier: 'BO-1', row_data: { backorder_id: 'BO-1' } },
      { table_name: 'backorders_dataset', row_identifier: 'BO-2', row_data: { backorder_id: 'BO-2' } },
    ]);
    dedupeObservedRows(hl, flat, [
      { table_name: 'backorders_dataset', row_identifier: 'BO-1', row_data: { backorder_id: 'BO-1' } },
      { table_name: 'backorders_dataset', row_identifier: 'BO-3', row_data: { backorder_id: 'BO-3' } },
    ]);
    assert.equal(hl.length, 3);
    assert.equal(flat.length, 3);

    // FAIL-05: Post-filter empty plan rejection inside compileActionPreview
    await assert.rejects(
      () =>
        compileActionPreview({
          businessId: VELOURA_WS_ID,
          mutations: [],
          emails: [{ recipient_email: 'not-an-email', subject: 'Hi', body: 'Test' }],
          explicitlyRequestsEmail: true,
        }),
      (err) => err.statusCode === 400 && err.code === 'EMPTY_COMPILED_PLAN'
    );

    // FAIL-09 & FAIL-04: Static blocks routed to systemPrompt; rules compacted cleanly inside budget
    const built = buildCacheOrderedPrompt({
      entity: 'user',
      toolDefinitions: [{ name: 'run_sql_query', description: 'Read SQL' }],
      tables: [{ table_name: 'orders', primary_key_column: 'Order_ID', columns_profile: [{ column_name: 'Order_ID', data_type: 'text' }] }],
      joinHints: 'CANDIDATE_JOIN_HINTS: orders.sku = inventory.sku',
      workspaceRules: Array.from({ length: 5 }, (_, idx) => ({
        title: `Rule ${idx + 1}`,
        rule_type: 'document',
        priority: (idx + 1) * 10,
        resolved_content: `Constraint details for rule ${idx + 1}. `.repeat(60),
      })),
      workingSetText: 'PINNED MULTI-TABLE WORKING SET:\n- Table orders: active=2 [ORD-1, ORD-2]',
      userPrompt: 'Process orders',
    });
    const budgeted = enforceTokenBudget(built.blocks, 2500);
    assert.ok(budgeted.systemPrompt.includes('AVAILABLE TOOLS'));
    assert.ok(budgeted.systemPrompt.includes('WORKSPACE TABLE METADATA'));
    assert.ok(budgeted.systemPrompt.includes('CANDIDATE_JOIN_HINTS'));
    assert.ok(!budgeted.userPrompt.includes('AVAILABLE TOOLS'));
    assert.ok(budgeted.userPrompt.includes('ACTIVE WORKSPACE RULES'));
    assert.ok(budgeted.estimatedTokens <= 2500, `Expected <=2500 tokens, got ${budgeted.estimatedTokens}`);

    // FAIL-03 + FAIL-06 live agent loop: retryable compile error & email_only mutation block
    const sessionRetry = `${testSessionPrefix}-g15`;
    try {
      let stepCall = 0;
      let sawCompileErr = false;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              action_subtype: 'mutate_only',
              expanded_queries: ['update backorder'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          stepCall += 1;
          if (stepCall === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [{
                    table_name: 'backorders_dataset',
                    operation: 'update',
                    row_identifier: testBoPass.backorder_id,
                    updates: { quantity_allocated: { $inc: 2 } },
                  }],
                },
              }],
            });
          }
          if (userPrompt.includes('ACTION_COMPILE_ERROR')) sawCompileErr = true;
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [{
              tool_name: 'stage_action_plan',
              args: {
                mutations: [{
                  table_name: 'backorders_dataset',
                  operation: 'update',
                  row_identifier: `backorder_id = '${testBoPass.backorder_id}'`,
                  updates: { quantity_allocated: 7 },
                }],
              },
            }],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const selfHealed = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Update test backorder allocated quantity.',
        sessionId: sessionRetry,
        selectedSources: { tables: ['backorders_dataset'], document_ids: [] },
      });
      createdWorkflowIds.push(selfHealed.workflow_id);
      assert.equal(sawCompileErr, true, 'Invalid object scalar must trigger retryable ACTION_COMPILE_ERROR');
      assert.equal(selfHealed.status, 'PREVIEW_READY');
      assert.equal(selfHealed.mutations_preview[0].row_identifier, testBoPass.backorder_id);

      // Email-only request blocks unsolicited mutations
      let emailStep = 0;
      let sawEmailOnlyGuard = false;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              action_subtype: 'email_only',
              expanded_queries: ['notify customer'],
              explicitly_requests_email: true,
              explicit_rule_references: [],
            });
          }
          emailStep += 1;
          if (emailStep === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [{
                    table_name: 'backorders_dataset',
                    operation: 'update',
                    row_identifier: testBoPass.backorder_id,
                    updates: { fulfillment_status: 'Shipped' },
                  }],
                  emails: [],
                },
              }],
            });
          }
          if (userPrompt.includes('EMAIL_ONLY_MUTATION_BLOCKED')) sawEmailOnlyGuard = true;
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [{
              tool_name: 'stage_action_plan',
              args: {
                mutations: [],
                emails: [{
                  recipient_email: 'alice.pass@example.com',
                  subject: 'Order Update',
                  body: 'Your order is confirmed.',
                }],
              },
            }],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Unexpected Gemini call');
        },
      });

      const emailRes = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Send an email to the customer notifying them of the update.',
        sessionId: sessionRetry,
        selectedSources: { tables: ['backorders_dataset'], document_ids: [] },
      });
      createdWorkflowIds.push(emailRes.workflow_id);
      assert.equal(sawEmailOnlyGuard, true, 'email_only turn must block unsolicited table mutations');
      assert.equal(emailRes.status, 'PREVIEW_READY');
      assert.equal(emailRes.mutations_preview.length, 0);
      assert.equal(emailRes.emails_preview.length, 1);

      // Mixed-case auto-quoting helper (WS2-COM / uploaded CSV tables)
      const { autoQuoteMixedCaseColumns } = require('../src/services/engine/safeReadSqlExecutor');
      const mixedMap = new Map([
        ['order_id', 'Order_ID'],
        ['batch_code', 'Batch_Code'],
      ]);
      assert.equal(
        autoQuoteMixedCaseColumns("SELECT order_id, batch_code FROM orders WHERE batch_code = 'batch_code'", mixedMap),
        `SELECT "Order_ID", "Batch_Code" FROM orders WHERE "Batch_Code" = 'batch_code'`
      );

      // No-op update guard rejects writing identical existing value
      await assert.rejects(
        () =>
          compileActionPreview({
            businessId: VELOURA_WS_ID,
            mutations: [
              {
                table_name: 'backorders_dataset',
                operation: 'update',
                row_identifier: testBoPass.backorder_id,
                updates: { fulfillment_status: 'Allocated' },
              },
            ],
          }),
        (err) => err.statusCode === 400 && err.code === 'NOOP_UPDATE_REJECTED'
      );

      // Hard referenced-document budget ceiling
      const refBlocks = [
        { id: 'sys', role: 'static', kind: 'system', protected: true, content: 'SYS '.repeat(100) },
        {
          id: 'chunks',
          role: 'dynamic',
          kind: 'rrf_chunks',
          protected: false,
          items: Array.from({ length: 8 }, (_, idx) => ({
            isReferencedDocument: true,
            raw_text: `Manifest row ${idx} `.repeat(80),
          })),
          render: (items) => items.map((c) => c.raw_text).join('\n'),
        },
        { id: 'user', role: 'dynamic', kind: 'user_prompt', protected: true, content: 'Import rows' },
      ];
      const refBudgeted = enforceTokenBudget(refBlocks, 1200);
      assert.ok(refBudgeted.estimatedTokens <= 1200, `Expected <=1200, got ${refBudgeted.estimatedTokens}`);

      // IntentGateSchema key normalization (lowercase + classification/intent_type aliases)
      const { IntentGateSchema } = require('../src/services/engine/intentGate');
      const normalizedGate = IntentGateSchema.parse({
        classification: 'action',
        explicitLY_requests_email: true,
        expanded_queries: ['test'],
      });
      assert.equal(normalizedGate.mode, 'ACTION');
      assert.equal(normalizedGate.explicitly_requests_email, true);

      // formatSqlObservationItems renders run_sql_query rows as pipe tables, not raw JSON objects
      const { formatSqlObservationItems } = require('../src/services/llm/promptTemplates');
      const pipeRendered = formatSqlObservationItems([
        {
          step: 1,
          results: [
            {
              tool_name: 'run_sql_query',
              ok: true,
              tables_used: ['orders'],
              row_count: 2,
              rows: [
                { order_id: 'ORD-1', status: 'Pending', amount: 100 },
                { order_id: 'ORD-2', status: 'Shipped', amount: 250 },
              ],
            },
          ],
        },
      ]);
      assert.ok(pipeRendered.includes('order_id | status | amount'), 'Expected pipe-table header');
      assert.ok(pipeRendered.includes('ORD-1 | Pending | 100'), 'Expected pipe-table row');
      assert.ok(!pipeRendered.includes('"order_id":"ORD-1"'), 'Must not dump raw JSON row');

      // enforceTokenBudget preserves real SQL observation ahead of later guard-only observation
      const guardSqlBlocks = [
        { id: 'sys', role: 'static', kind: 'system', protected: true, content: 'SYS '.repeat(120) },
        {
          id: 'sql',
          role: 'dynamic',
          kind: 'sql_rows',
          protected: false,
          items: [
            { step: 1, results: [{ tool_name: 'run_sql_query', ok: true, guard: 'STALE_GUARD', message: 'old guard '.repeat(40) }] },
            {
              step: 2,
              results: [{
                tool_name: 'run_sql_query',
                ok: true,
                tables_used: ['orders'],
                row_count: 10,
                rows: Array.from({ length: 10 }, (_, idx) => ({ order_id: `ORD-${idx + 1}`, email: `u${idx + 1}@ex.com`, status: 'Approved', note: 'x'.repeat(80) })),
              }],
            },
            { step: 3, results: [{ tool_name: 'run_sql_query', ok: true, guard: 'DUPLICATE_SQL_ALREADY_OBSERVED', message: 'repeat '.repeat(25) }] },
          ],
          render: formatSqlObservationItems,
        },
        { id: 'user', role: 'dynamic', kind: 'user_prompt', protected: true, content: 'Email approved orders' },
      ];
      const preservedSql = enforceTokenBudget(guardSqlBlocks, 650);
      assert.ok(
        preservedSql.userPrompt.includes('ORD-1') && preservedSql.userPrompt.includes('DUPLICATE_SQL_ALREADY_OBSERVED'),
        'Expected real SQL data row and latest guard observation to be preserved together'
      );
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Wave 1a: enforceTokenBudget enforces hard <=4200 ceiling while preserving system, schema, active PKs, and user prompt', () => {
    const { DEFAULT_HARD_CEILING_TOKENS } = require('../src/services/llm/tokenBudgetService');
    const schemaHeader = 'TABLE orders (pk=order_id): cols=[order_id, amount, status]';
    const bigBlocks = [
      { id: 'sys', role: 'static', kind: 'system', protected: true, content: 'SYS_MARKER '.repeat(30) },
      { id: 'tools', role: 'static', kind: 'tools', protected: true, content: 'TOOLS_MARKER' },
      { id: 'meta', role: 'static', kind: 'table_metadata', protected: true, content: schemaHeader },
      { id: 'samples', role: 'dynamic', kind: 'table_samples', protected: false, content: 'SAMPLE '.repeat(400) },
      {
        id: 'chunks',
        role: 'dynamic',
        kind: 'rrf_chunks',
        protected: false,
        items: Array.from({ length: 8 }, (_, idx) => ({
          chunk_id: `c-${idx}`,
          filename: `doc-${idx}.pdf`,
          locator: `Page ${idx + 1}`,
          isReferencedDocument: idx < 2,
          raw_text: `CLAUSE_${idx} `.repeat(300),
        })),
        render: (items) => items.map((c) => `[${c.chunk_id}] ${c.raw_text}`).join('\n'),
      },
      {
        id: 'memory',
        role: 'dynamic',
        kind: 'memory',
        protected: false,
        items: Array.from({ length: 6 }, (_, idx) => `TURN_${idx}: ` + 'history '.repeat(80)),
        render: (items) => items.join('\n'),
      },
      {
        id: 'rules',
        role: 'dynamic',
        kind: 'workspace_rules',
        protected: false,
        items: [
          { title: 'Primary Policy', rule_type: 'document', resolved_content: 'PRIMARY '.repeat(350) },
          { title: 'Low Priority Policy', rule_type: 'document', resolved_content: 'LOW '.repeat(350) },
        ],
        render: (items) =>
          items.map((r) => `- [${r.title}]: ${String(r.resolved_content).slice(0, r._maxChars || 1800)}`).join('\n'),
      },
      {
        id: 'sql',
        role: 'dynamic',
        kind: 'sql_rows',
        protected: false,
        items: [
          { step: 1, results: [{ tool_name: 'run_sql_query', ok: true, tables_used: ['orders'], row_count: 20, rows: Array.from({ length: 20 }, (_, i) => ({ order_id: `OLD-${i}`, note: 'x'.repeat(150) })) }] },
          { step: 2, results: [{ tool_name: 'run_sql_query', ok: true, tables_used: ['orders'], row_count: 15, rows: Array.from({ length: 15 }, (_, i) => ({ order_id: `NEW-${i}`, status: 'Pending', amount: 100 + i, note: 'y'.repeat(150) })) }] },
          { step: 3, results: [{ tool_name: 'run_sql_query', ok: true, guard: 'KEEP_GUARD', message: 'latest guard' }] },
        ],
        render: (items) => JSON.stringify(items),
      },
      { id: 'ws', role: 'dynamic', kind: 'working_set', protected: false, content: 'ACTIVE PK: ORD-ANCHOR-1, ORD-ANCHOR-2' },
      { id: 'user', role: 'dynamic', kind: 'user_prompt', protected: true, content: 'USER_PROMPT_MARKER: update orders' },
    ];

    const res = enforceTokenBudget(bigBlocks, 4800);
    assert.equal(DEFAULT_HARD_CEILING_TOKENS, 4200);
    assert.ok(
      res.estimatedTokens <= 4200,
      `Expected <=4200 estimated tokens, got ${res.estimatedTokens}`
    );
    assert.ok(res.systemPrompt.includes('SYS_MARKER'));
    assert.ok(res.systemPrompt.includes('TOOLS_MARKER'));
    assert.ok(res.systemPrompt.includes(schemaHeader));
    assert.ok(res.userPrompt.includes('ORD-ANCHOR-1'));
    assert.ok(res.userPrompt.includes('USER_PROMPT_MARKER'));
    assert.ok(res.trimLog.some((l) => l.includes('1-line summaries')));
  });

  it('Wave 1b: actionCompiler evaluates relative numeric ops deterministically against live before rows', async () => {
    const startPrice = Number(testProductRow.price);
    const startStock = Number(testProductRow.stock);

    const preview = await compileActionPreview({
      businessId: VELOURA_WS_ID,
      prompt: 'Apply relative price and stock adjustments',
      mutations: [
        {
          table_name: 'products',
          operation: 'update',
          row_identifier: testProductRow.id,
          updates: {
            price: { op: 'multiply', factor: 1.25 },
            stock: { op: 'subtract', delta: 10 },
          },
        },
      ],
      sessionId: `${testSessionPrefix}-rel-math`,
    });
    createdWorkflowIds.push(preview.workflow_id);
    assert.equal(preview.mutations_preview.length, 1);
    const ch = preview.mutations_preview[0].changes;
    assert.equal(Number(ch.price.proposed), Math.round(startPrice * 1.25 * 100) / 100);
    assert.equal(Number(ch.stock.proposed), startStock - 10);

    // Safe string forms ("*1.25" / "-10")
    const previewStr = await compileActionPreview({
      businessId: VELOURA_WS_ID,
      prompt: 'Apply string relative adjustments',
      mutations: [
        {
          table_name: 'products',
          operation: 'update',
          row_identifier: testProductRow.id,
          updates: {
            price: '*1.25',
            stock: '-10',
          },
        },
      ],
      sessionId: `${testSessionPrefix}-rel-math-str`,
    });
    createdWorkflowIds.push(previewStr.workflow_id);
    assert.equal(Number(previewStr.mutations_preview[0].changes.price.proposed), Math.round(startPrice * 1.25 * 100) / 100);
    assert.equal(Number(previewStr.mutations_preview[0].changes.stock.proposed), startStock - 10);
  });

  it('Wave 1c: buildAnchoredWorkingSetDirective emits exact active PK IN (...) anchors for Turn 2+', () => {
    const { buildAnchoredWorkingSetDirective } = require('../src/services/engine/workingSetStore');
    const directive = buildAnchoredWorkingSetDirective({
      tables: {
        orders: {
          primary_key_column: 'order_id',
          active_rows: [{ id: 'ORD-101', summary: {} }, { id: "ORD-102'A", summary: {} }],
          excluded_rows: [{ id: 'ORD-999', reason: 'excluded' }],
        },
      },
      links: [],
    });
    assert.ok(directive.includes("WHERE order_id IN ('ORD-101', 'ORD-102''A')"));
    assert.ok(!directive.includes('ORD-999'), 'Excluded rows must not appear in anchored active PK list');
  });

  it('Wave 2 (FIX-01): fetch_workspace_rules retains >400 chars up to 1800 including Option A/B clauses', async () => {
    const longRuleText = [
      '6. MOBILE WALLET 10,000 BDT SINGLE-TRANSACTION CAP & SPLIT PAYOUTS',
      'Merchant gateway limits restrict single automated refund reversals to 10,000 BDT per API settlement batch. Whenever a prepaid order exceeds 10,000 BDT and requires a cash reversal, pause in CLARIFICATION_REQUIRED and explain all options thoroughly. '.repeat(2),
      '- OPTION A (Split Cap Settlement): Refund 10,000 BDT back to wallet and issue remaining balance as Instant Store Wallet Credit.',
      '- OPTION B (Treasury Manual EFT Override): Route entire order balance to manual Corporate Bank EFT Payout verification.',
    ].join('\n');
    const rule = await createWorkspaceRule(VELOURA_WS_ID, {
      title: 'Long Split Cap Settlement SOP',
      rule_type: 'text',
      content: longRuleText,
      priority: 5,
    });
    createdRuleIds.push(rule.id);

    const capturedObs = [];
    let step = 0;
    try {
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'READ_ONLY',
              expanded_queries: ['split cap settlement'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          step += 1;
          if (step === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{ tool_name: 'fetch_workspace_rules', args: { title_queries: ['Split Cap Settlement'] } }],
            });
          }
          capturedObs.push(userPrompt);
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: { answer: 'Explained Option A and Option B.', citations: [] },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not hit fallback');
        },
      });
      await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Check the split cap rule details.',
        sessionId: `${testSessionPrefix}-fix01`,
        selectedSources: { tables: ['products'], document_ids: [] },
      });
      assert.ok(capturedObs.length > 0);
      assert.ok(capturedObs[0].includes('OPTION A (Split Cap Settlement)'), 'Must retain Option A past char 400');
      assert.ok(capturedObs[0].includes('OPTION B (Treasury Manual EFT Override)'), 'Must retain Option B past char 400');
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Wave 2 (FIX-02): customer MAX_STEPS forced_termination fallback sanitizes internal table names and emails', async () => {
    try {
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'READ_ONLY',
              expanded_queries: ['order status'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [{
              tool_name: 'run_sql_query',
              args: { sql: `SELECT id, name, stock FROM products WHERE id = '${testProductRow.id}'` },
            }],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not hit fallback');
        },
      });
      const res = await generateWorkspaceCustomerReply({
        workspace: { id: VELOURA_WS_ID },
        customerMessage: 'Where is my order?',
        customerContext: { customer_email: 'buyer@example.com' },
        sessionId: `${testSessionPrefix}-fix02`,
      });
      assert.ok(!/backorders_dataset|supplier_purchase_orders|warehouse_inventory_batches/i.test(res.suggestion));
      assert.ok(!res.suggestion.includes('Retrieved '), 'Customer fallback must not expose internal SQL row summary');
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Wave 2 (FIX-03): runIntentGate deterministically promotes imperative email prompts to ACTION while keeping lookups READ_ONLY', async () => {
    try {
      setAdapterOverrides({
        callOpenAICompatible: async () =>
          makeMockOpenAIResponse({
            mode: 'READ_ONLY',
            action_subtype: 'none',
            expanded_queries: ['email clients'],
            explicitly_requests_email: false,
            explicit_rule_references: [],
          }),
        callGeminiFallback: async () => {
          throw new Error('Should not hit fallback');
        },
      });

      const promoted = await runIntentGate({
        businessId: VELOURA_WS_ID,
        prompt: 'Send a confirmation email to all upgraded clients with their new credit limit.',
        entity: 'user',
        selectedSources: { tables: ['products'], document_ids: [] },
      });
      assert.equal(promoted.mode, 'ACTION');
      assert.equal(promoted.explicitlyRequestsEmail, true);
      assert.equal(promoted.actionSubtype, 'email_only');

      const lookup = await runIntentGate({
        businessId: VELOURA_WS_ID,
        prompt: 'What is the warehouse hub lead email address?',
        entity: 'user',
        selectedSources: { tables: ['products'], document_ids: [] },
      });
      assert.equal(lookup.mode, 'READ_ONLY');
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Wave 2 (FIX-04): Turn 2 resolution NEVER returns CLARIFICATION_REQUIRED on MAX_STEPS (finalizes or throws TURN2_STAGING_FAILED)', async () => {
    const { saveWorkflowState } = require('../src/services/operations/socraticWorkflowStore');
    const wfId1 = crypto.randomUUID();
    const wfId2 = crypto.randomUUID();
    createdWorkflowIds.push(wfId1, wfId2);

    const seedWorkflow = async (wfId) => {
      await saveWorkflowState({
        workflow_id: wfId,
        business_id: VELOURA_WS_ID,
        session_id: `${testSessionPrefix}-fix04-${wfId.slice(0, 4)}`,
        status: 'CLARIFICATION_REQUIRED',
        hitl_tier: 'clarification',
        engine_version: 'v2',
        prompt: 'Update test product stock by subtracting 5',
        conflict_summary: 'Conflict detected',
        socratic_questions: [{
          question_id: 'q1',
          question_text: 'Proceed?',
          options: [{ option_id: 'opt_a', label: 'Proceed compliant', rule_interpretation: 'Deduct 5' }],
        }],
        selected_sources: { tables: ['products'], document_ids: [] },
        working_set_snapshot: {
          tables: {
            products: {
              primary_key_column: 'id',
              active_rows: [{ id: testProductRow.id, summary: { name: testProductRow.name } }],
              excluded_rows: [],
            },
          },
          links: [],
        },
        observed_rows_by_table: { products: [testProductRow] },
        observed_chunks: [],
      });
    };

    try {
      // 4a. Bounded finalization succeeds -> PREVIEW_READY
      await seedWorkflow(wfId1);
      let callCount = 0;
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              action_subtype: 'mutate_only',
              expanded_queries: ['update stock'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          callCount += 1;
          if (systemPrompt.includes('FINALIZATION PASS') || callCount >= 6) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [{
                    table_name: 'products',
                    operation: 'update',
                    row_identifier: testProductRow.id,
                    updates: { stock: { op: 'subtract', delta: 5 } },
                  }],
                  emails: [],
                },
              }],
            });
          }
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [{
              tool_name: 'request_clarification',
              args: { conflict_summary: 'Loop attempt', affected_rows_count: 1, conflicting_rows_count: 1, socratic_questions: [] },
            }],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not hit fallback');
        },
      });
      const resolvedOk = await resolveSocraticWorkflow({
        workflowId: wfId1,
        selectedOptions: [{ question_id: 'q1', option_id: 'opt_a', label: 'Proceed compliant' }],
        businessId: VELOURA_WS_ID,
      });
      assert.equal(resolvedOk.status, 'PREVIEW_READY');
      assert.equal(Number(resolvedOk.mutations_preview[0].changes.stock.proposed), Number(testProductRow.stock) - 5);

      // 4b. Bounded finalization fails -> throws TURN2_STAGING_FAILED (NEVER CLARIFICATION_REQUIRED)
      await seedWorkflow(wfId2);
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              action_subtype: 'mutate_only',
              expanded_queries: ['update stock'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [{
              tool_name: 'request_clarification',
              args: { conflict_summary: 'Still asking', affected_rows_count: 1, conflicting_rows_count: 1, socratic_questions: [] },
            }],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not hit fallback');
        },
      });
      await assert.rejects(
        () => resolveSocraticWorkflow({
          workflowId: wfId2,
          selectedOptions: [{ question_id: 'q1', option_id: 'opt_a', label: 'Proceed compliant' }],
          businessId: VELOURA_WS_ID,
        }),
        (err) => err.code === 'TURN2_STAGING_FAILED' && err.statusCode === 422
      );
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Wave 2 (FIX-05): NOOP_UPDATE_REJECTED attaches live_current_values + candidate_rows and triggers corrective retry', async () => {
    const capturedUserPrompts = [];
    let stageAttempt = 0;
    try {
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt, userPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              action_subtype: 'mutate_only',
              expanded_queries: ['update stock'],
              explicitly_requests_email: false,
              explicit_rule_references: [],
            });
          }
          stageAttempt += 1;
          if (stageAttempt === 1) {
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{
                tool_name: 'run_sql_query',
                args: { sql: `SELECT id, stock FROM products WHERE id = '${testProductRow.id}'` },
              }],
            });
          }
          if (stageAttempt === 2) {
            // Intentional no-op update matching live stock
            return makeMockOpenAIResponse({
              action: 'call_tools',
              tool_calls: [{
                tool_name: 'stage_action_plan',
                args: {
                  mutations: [{
                    table_name: 'products',
                    operation: 'update',
                    row_identifier: testProductRow.id,
                    updates: { stock: Number(testProductRow.stock) },
                  }],
                  emails: [],
                },
              }],
            });
          }
          capturedUserPrompts.push(userPrompt);
          return makeMockOpenAIResponse({
            action: 'call_tools',
            tool_calls: [{
              tool_name: 'stage_action_plan',
              args: {
                mutations: [{
                  table_name: 'products',
                  operation: 'update',
                  row_identifier: testProductRow.id,
                  updates: { stock: { op: 'subtract', delta: 3 } },
                }],
                emails: [],
              },
            }],
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not hit fallback');
        },
      });
      const res = await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Update test product stock',
        sessionId: `${testSessionPrefix}-fix05`,
        selectedSources: { tables: ['products'], document_ids: [] },
      });
      createdWorkflowIds.push(res.workflow_id);
      assert.equal(res.status, 'PREVIEW_READY');
      assert.ok(capturedUserPrompts.length > 0);
      assert.ok(capturedUserPrompts[0].includes('NOOP_UPDATE_REJECTED'));
      assert.ok(capturedUserPrompts[0].includes('live_current_values'));
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Wave 2 (FIX-06): email_only physically omits request_clarification from activeTools', async () => {
    const capturedSystems = [];
    try {
      setAdapterOverrides({
        callOpenAICompatible: async ({ systemPrompt }) => {
          if (systemPrompt.includes('intent classifier')) {
            return makeMockOpenAIResponse({
              mode: 'ACTION',
              action_subtype: 'email_only',
              expanded_queries: ['email clients'],
              explicitly_requests_email: true,
              explicit_rule_references: [],
            });
          }
          capturedSystems.push(systemPrompt);
          return makeMockOpenAIResponse({
            action: 'final_answer',
            final_answer: { answer: 'No eligible rows found to email.', citations: [] },
          });
        },
        callGeminiFallback: async () => {
          throw new Error('Should not hit fallback');
        },
      });
      await executeWorkspaceOperation({
        businessId: VELOURA_WS_ID,
        prompt: 'Email all upgraded clients with their new limit.',
        sessionId: `${testSessionPrefix}-fix06`,
        selectedSources: { tables: ['products'], document_ids: [] },
      });
      assert.ok(capturedSystems.length > 0);
      assert.ok(capturedSystems[0].includes('stage_action_plan'));
      assert.ok(
        !capturedSystems[0].includes('"name":"request_clarification"') &&
          !capturedSystems[0].includes('request_clarification:'),
        'request_clarification tool definition must be omitted on email_only turns'
      );
      // Also verify via tool list JSON presence
      assert.equal(
        capturedSystems[0].includes('Pause with CLARIFICATION_REQUIRED when policy ambiguity'),
        false,
        'request_clarification tool description must not be in activeTools for email_only'
      );
    } finally {
      setAdapterOverrides(null);
    }
  });

  it('Cycle 2: normalizeAgentStepPayload unwraps bare {mutations,emails} and {answer} payloads without repair', () => {
    const { normalizeAgentStepPayload } = require('../src/services/engine/workspaceAgent');
    const wrappedStage = normalizeAgentStepPayload({
      mutations: [{ table_name: 'products', operation: 'update', row_identifier: 'P-1', updates: { stock: 5 } }],
      emails: [],
    });
    assert.equal(wrappedStage.action, 'call_tools');
    assert.equal(wrappedStage.tool_calls[0].tool_name, 'stage_action_plan');
    assert.equal(wrappedStage.tool_calls[0].args.mutations.length, 1);

    const wrappedAnswer = normalizeAgentStepPayload({
      answer: 'Found 3 matching orders.',
      citations: [],
    });
    assert.equal(wrappedAnswer.action, 'final_answer');
    assert.equal(wrappedAnswer.final_answer.answer, 'Found 3 matching orders.');
  });

  it('Cycle 2: enforceTokenBudget drops memory before truncating isReferencedDocument chunks', () => {
    const refMarker = 'REF_MANIFEST_FULL_RECORD_RBS_ORD_101';
    const blocks = [
      { id: 'sys', role: 'static', kind: 'system', protected: true, content: 'SYS '.repeat(120) },
      {
        id: 'chunks',
        role: 'dynamic',
        kind: 'rrf_chunks',
        protected: false,
        items: [
          {
            chunk_id: 'ref-1',
            filename: 'manifest.pdf',
            locator: 'Page 1',
            isReferencedDocument: true,
            raw_text: `${'A'.repeat(950)} ${refMarker}`,
          },
          {
            chunk_id: 'nonref-1',
            filename: 'other.pdf',
            locator: 'Page 2',
            isReferencedDocument: false,
            raw_text: 'OTHER '.repeat(220),
          },
        ],
        render: (items) => items.map((c) => `[${c.chunk_id}] ${c.raw_text}`).join('\n'),
      },
      {
        id: 'memory',
        role: 'dynamic',
        kind: 'memory',
        protected: false,
        items: Array.from({ length: 5 }, (_, i) => `MEM_${i}: ` + 'history '.repeat(120)),
        render: (items) => items.join('\n'),
      },
      { id: 'user', role: 'dynamic', kind: 'user_prompt', protected: true, content: 'Import manifest' },
    ];

    const res = enforceTokenBudget(blocks, 1300);
    assert.ok(res.estimatedTokens <= 1300);
    assert.ok(res.trimLog.some((l) => l.toLowerCase().includes('memory')), 'Expected memory dropped before referenced chunks');
  });
});
