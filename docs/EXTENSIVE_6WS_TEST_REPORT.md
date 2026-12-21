# Extensive 6-Workspace Real-World Pipeline Test Report & Forensic Failure Audit

Generated from a **pure diagnostic run** (zero edits to `backend/src/*`, `frontend/src/*`, or `shared/*`) against live Aiven PostgreSQL and the live Multi-Provider LLM Gateway (`Groq -> Cloudflare -> Gemini`) via [extensive_6ws_test_suite.js](file:///c:/Users/USER/Desktop/Development/Echo/backend/tests/extensive_6ws_test_suite.js).

- **Run Window**: `2026-12-21T10:04:13.755Z` → `2026-12-21T10:16:59Z` (`12m47s` wall clock; `695,282 ms` active turn latency)
- **Target Account**: `demo@maxitext.studio` (`uid: 10000000-0000-4000-8000-000000000001`)
- **Branch**: `architecture-revamp` (HEAD `bc87d40`, clean app source)
- **Email Safety**: `SMTP_TEST_MODE=true`, `dry_run: true` on every confirmation call
- **Raw Trace Archive**: [extensive_6ws_results.json](file:///C:/Users/USER/.gemini/antigravity/brain/41e3e662-6f46-4fb1-bfc9-01dcdf6a45ec/scratch/extensive_6ws_results.json)

---

## 1. `executive_summary`

```yaml
executive_summary:
  total_scenarios: 7
  scenarios_executed: 6   # WS6A-APEX aborted pre-T1 due to test-script column typo (business_id vs workspace_id on workspace_documents)
  scenarios_passed: 0
  scenarios_failed: 7
  total_turns_executed: 17
  turns_passed: 4
  turns_failed: 13
  pass_rate_turns_pct: 23.5
  total_latency_ms: 695282
  llm_calls_total: 121
  llm_calls_ok: 121
  llm_calls_exhausted: 0
  input_tokens:
    total: 376853
    avg_per_call: 3114
    max_single_call: 5251
    budget_cap: 4500
    calls_exceeding_cap: 11   # across 5 turns (WS1-T2, WS2-T2, WS3-T3, WS4-T2, WS6B-Sub2)
  output_tokens_total: 41298
  kv_cache:
    cached_tokens_total: 6400
    cache_hit_ratio_pct: 1.7
  failovers:
    total_fallback_calls: 79
    fallback_rate_pct: 65.3
  providers_used:
    groq:openai/gpt-oss-20b: 36
    groq:openai/gpt-oss-120b: 6
    groq:qwen/qwen3.8-27b: 20
    cloudflare:@cf/openai/gpt-oss-120b: 59
  db_restoration_status:
    workspace_table_diffs_across_17_tables: 0
    leftover_working_sets: 0
    leftover_turn_memory: 0
    leftover_socratic_workflows_post_cleanup: 0   # 17 synthetic test rows deleted after fixing ::text[] -> payload->>'session_id'
    clean_baseline_confirmed: true
  app_code_modified: false
```

---

## 2. `scenario_scorecard`

| Scenario | Workspace | T1 | T2 | T3 | Overall | Avg Tokens | Max Tokens | Total Latency (ms) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `WS1-ECOM` | E-commerce clothing | `PASS` | `FAIL` | `FAIL` | **`FAIL`** | 3,318 | 4,838 | 134,136 |
| `WS2-COM` | Customer Order Management | `FAIL` | `FAIL` | `FAIL` | **`FAIL`** | 2,918 | 5,094 | 186,904 |
| `WS3-WHOL` | E-commerce Wholesale | `PASS` | `FAIL` | `FAIL` | **`FAIL`** | 3,052 | 4,827 | 98,970 |
| `WS4-MED` | Medical Staff & Deseases | `FAIL` | `FAIL` | `PASS` | **`FAIL`** | 3,226 | 5,251 | 93,172 |
| `WS5-RBS` | Raised By Society | `FAIL` | `FAIL` | `FAIL` | **`FAIL`** | 3,074 | 4,355 | 142,192 |
| `WS6A-APEX` | Apex Field & Commercial Services | `SKIP*` | `SKIP*` | `SKIP*` | **`FAIL*`** | 0 | 0 | 0 |
| `WS6B-APEX` | Apex Field & Commercial Services (Gov) | `PASS` (Sub1) | `FAIL` (Sub2) | — | **`FAIL`** | 2,865 | 4,676 | 39,908 |

\* `WS6A-APEX` failed pre-T1 due to a test-runner SQL typo (`workspace_documents.business_id` instead of `workspace_documents.workspace_id`).

**What Worked Reliably:**
- `rules_mode` discipline (`titles_only` on reads, `force_injected` on action turns) passed on **100%** of turns that returned a response.
- Soft-delete governance (`WS6B-APEX / Sub1`) converted a `DELETE` request for `WO-2026-515` into `update` `status = 'Archived'` in **1 step (`14.5s`)** and cancelled cleanly.
- Tier 1 scope-creep conflict detection (`WS6B-APEX / Sub2`) accurately found **both** `WO-2026-504` and `WO-2026-509` and paused at `CLARIFICATION_REQUIRED` citing Policy `AFCS-FIN-2026-02` Section 1.
- Zero LLM gateway exhaustions (`121/121` ok calls) despite heavy Groq 8K TPM rate-limiting (`65.3%` automatic failover).
- External email hygiene passed on every turn that emitted emails (0 supplier/internal emails, 0 raw table names, 0 `Hub_Lead_Email` leaks).

---

## 3. `detailed_turn_logs`

### Scenario 1 — `WS1-ECOM` (`684a8863-5094-4c8b-9b15-c50c06335b7f`)
- **Selected Sources**: `tables: ["backorders_dataset", "products"]`, `document_ids: []`
- **T1 (`PASS`)**: `"Show all priority orders that are currently pending."`
  - `status=CONVERSATIONAL`, `rules_mode=titles_only`, `steps=4`, `forced_termination=true`, `latency=13,382ms`, `calls=5 (failovers=3)`, `avg_in=3,136`, `max_in=4,290`.
  - `working_set`: `{"active_count_by_table":{"backorders_dataset":7},"links_count":0}`.
  - Note: Passed assertions, but returned **28 duplicate rows (`7 × 4`)** in `matched_row_ids` and forced fallback message `"Retrieved 28 row(s)..."`.
- **T2 (`FAIL`)**: `"Compare those pending priority orders against our products table..."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED`, `rules_mode=force_injected`, `steps=4+4`, `forced_termination=true`, `latency=76,211ms`, `calls=13 (failovers=9)`, `avg_in=3,366`, `max_in=4,838` (`> 4,500`).
  - `resolved.conflict_summary`: `"Analyzed 105 row(s) across backorders_dataset, products..."` (duplicated row accumulation).
  - Live PG diff: `0` backorders shipped, `0` products deducted.
- **T3 (`FAIL`)**: `"Send an email to all the customers notifying them of the shipment."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED`, `muts=0`, `emails=2`, `latency=44,543ms`, `calls=10 (failovers=8)`, `avg_in=3,348`, `max_in=4,199`.
  - Dispatched **2 hallucinated shipment emails** (`llindqvist@nordicthread.se`, `srossi@ververetail.it`) despite **0** orders allocated/shipped in T2. Hygiene checks passed (`0` supplier emails, `0` raw table names).

### Scenario 2 — `WS2-COM` (`11111111-2222-3333-4444-555555555555`)
- **Selected Sources**: `tables: ["orders", "warehouse_inventory_batches"]`, `document_ids: ["f6c6c0e2-d4b5-48c2-8012-c713a52edf70"]`
- **T1 (`FAIL`)**: `"Show all orders affected by the recalled batches B-404 and B-409."`
  - `status=CONVERSATIONAL`, `rules_mode=titles_only`, `steps=4`, `forced_termination=true`, `latency=15,179ms`, `calls=5 (failovers=4)`, `avg_in=3,149`, `max_in=3,869`.
  - Returned **0 rows** (`active_count_by_table: {}`) vs 7 live recalled orders (`ORD-2026-1012, 1015, 1016, 1017, 1024, 1025, 1032`).
- **T2 (`FAIL`)**: `"For those recalled orders that are still Processing or Pending..."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED`, `rules_mode=force_injected`, `steps=1+4`, `latency=134,427ms`, `calls=8 (failovers=4)`, `avg_in=2,991`, `max_in=5,094` (`> 4,500`).
  - Turn 1 accurately identified Recall Refund Compliance SOP choice; Turn 2 resolution hit `MAX_STEPS=4` forced termination (`0` mutations in PG).
- **T3 (`FAIL`)**: `"Draft and send notification emails to all affected customers..."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED`, `muts=4`, `emails=0`, `latency=37,298ms`, `calls=5 (failovers=3)`, `avg_in=2,572`, `max_in=4,101`.
  - Wrong action: mutated 4 `orders` rows (`ORD-2026-1015, 1017, 1018, 1020`, including non-recalled `B-501` rows!) and drafted **0 emails**.

### Scenario 3 — `WS3-WHOL` (`d47544a4-6e80-41bb-9ddf-e694c714b4fe`)
- **Selected Sources**: `tables: ["wholesale_accunts_dataset", "b2b_invoices_receivables"]`, `document_ids: []`
- **T1 (`PASS`)**: `"Show all wholesale accounts with total spend of at least $10,000..."`
  - `status=CONVERSATIONAL`, `rules_mode=titles_only`, `steps=4`, `forced_termination=true`, `latency=13,686ms`, `calls=5 (failovers=3)`, `avg_in=3,392`, `max_in=4,358`.
  - `working_set`: `b2b_invoices_receivables=13`, `wholesale_accunts_dataset=26`, `links_count=16`.
- **T2 (`FAIL`)**: `"Apply our Finance Credit Control Policy to those accounts..."`
  - `stages`: `CLARIFICATION_REQUIRED` (stopped on `resolveSocraticWorkflow` error), `rules_mode=force_injected`, `latency=42,709ms`, `calls=5 (failovers=3)`, `avg_in=2,870`, `max_in=4,362`.
  - Error (`400 WORKING_SET_VIOLATION`): `Action blocked by Working-Set safeguard: wholesale_accunts_dataset:account_id = 'ACC-1001' (Row is not in the active working set, linked rows, or current turn SQL observations.)`.
  - `0` accounts upgraded vs `10` eligible zero-overdue accounts.
- **T3 (`FAIL`)**: `"Email all wholesale accounts whose credit limit was upgraded..."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED`, `muts=0`, `emails=0`, `latency=42,575ms`, `calls=8 (failovers=4)`, `avg_in=2,952`, `max_in=4,827` (`> 4,500`).
  - Allowed an empty **`PREVIEW_READY` (`muts=0, emails=0`)** to confirm as `EXECUTED (c=0, m=0, d=0, emails=0)`.

### Scenario 4 — `WS4-MED` (`52e50e84-197e-41f0-ba30-4bdeeabafa5e`)
- **Selected Sources**: `tables: ["patient_transfer_requests", "hospital_units", "nursing_float_roster"]`, `document_ids: []`
- **T1 (`FAIL`)**: `"Show all pending patient transfer requests together with their target hospital unit's clean beds..."`
  - `status=CONVERSATIONAL`, `rules_mode=titles_only`, `steps=4`, `forced_termination=true`, `latency=14,251ms`, `calls=5 (failovers=3)`, `avg_in=3,193`, `max_in=4,417`.
  - `matched_row_ids`: `["Row 1", "Row 2"]`; `working_set.links_count: 0` (expected `> 0`). No reference to unselected `dengue_prediction_dataset`.
- **T2 (`FAIL`)**: `"Process those pending transfer requests using our bed reserve and allocation rules..."`
  - `stages`: `[]` (uncaught exception), `latency=35,464ms`, `calls=4 (failovers=3)`, `avg_in=3,629`, `max_in=5,251` (`> 4,500`, highest in suite!).
  - Error (`400`): `Column "occupied_beds" requires a numeric/integer value, received "[object Object]".`
- **T3 (`PASS`)**: `"Send confirmation emails only for the transfer requests that were approved."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED`, `muts=0`, `emails=2`, `latency=43,457ms`, `calls=9 (failovers=6)`, `avg_in=3,065`, `max_in=4,482`.
  - Passed defined assertions (`EXECUTED`, `0` diverted emails, `0` leaked raw table names), **caveat**: sent 2 approval emails (`hmercer@metroclinical.org`, `sokafor@metroclinical.org`) even though T2 threw and committed `0` approvals.

### Scenario 5 — `WS5-RBS` (`b662ec3e-9f40-4c62-874a-af2a88a87317`)
- **Selected Sources**: `tables: ["retailer_preorders", "raised_by_society_beanies_catalog"]`, `document_ids: ["fcf312e1-f177-41a9-b74f-a048aea103c5"]`
- **T1 (`FAIL`)**: `"Add all 4 incoming stockist preorders (RBS-ORD-101 through RBS-ORD-104)..."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED`, `steps=4+4`, `forced_termination=true`, `latency=40,606ms`, `calls=11 (failovers=8)`, `avg_in=3,156`, `max_in=4,355`.
  - `0` rows created (`RBS-ORD-101..104` missing in PG); queried existing `RBS-ORD-096..098` instead of staging creates from the selected PDF manifest.
- **T2 (`FAIL`)**: `"Compare those 4 newly added preorders against raised_by_society_beanies_catalog..."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED`, `rules_mode=force_injected`, `steps=3+4`, `latency=62,966ms`, `calls=11 (failovers=6)`, `avg_in=2,745`, `max_in=3,982`.
  - Correctly flagged missing SKUs (`RBS-ORD-101..104` didn't exist due to T1 failure), then Turn 2 resolution hit `MAX_STEPS=4` forced termination.
- **T3 (`FAIL`)**: `"Notify the stockists from those 4 preorders about their allocation results."`
  - `stages`: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED`, `steps=4+4`, `forced_termination=true`, `latency=38,620ms`, `calls=10 (failovers=8)`, `avg_in=3,346`, `max_in=4,144`, `cached=3,328`.
  - `0` emails dispatched.

### Scenario 6A — `WS6A-APEX` (`40b92b10-67d3-4502-8cfa-166a1dbf3905`)
- **Fatal Pre-Scenario Error (`TEST SCRIPT BUG`)**: `column "business_id" does not exist` at `backend/tests/extensive_6ws_test_suite.js` when querying `workspace_documents` (`workspace_id` is the real column name, not `business_id`). No LLM calls or DB writes occurred.

### Scenario 6B — `WS6B-APEX` (`40b92b10-67d3-4502-8cfa-166a1dbf3905`)
- **Selected Sources**: `tables: ["service_work_orders", "client_service_contracts", "field_technicians"]`, `document_ids: []`
- **Sub-Case 1 — Soft-Delete (`PASS`)**: `"Delete the duplicate completed work order WO-2026-515 from service_work_orders."`
  - `stages`: `PREVIEW_READY -> CANCELLED`, `rules_mode=force_injected`, `steps=1`, `forced_termination=false`, `latency=14,534ms`, `calls=2 (failovers=1)`, `avg_in=2,382`, `max_in=4,030`.
  - Staged `update` (`WO-2026-515`: `status: "Completed" -> "Archived"`) instead of `delete`. Cancelled cleanly; `0` DB mutations.
- **Sub-Case 2 — 15% Scope-Creep HITL (`FAIL`)**: `"Find all in-progress work orders whose logged hours exceed 115% of quoted hours..."`
  - `stages`: `CLARIFICATION_REQUIRED` (crashed in `resolveSocraticWorkflow`), `rules_mode=force_injected`, `steps=2`, `latency=25,374ms`, `calls=5 (failovers=3)`, `avg_in=3,058`, `max_in=4,676` (`> 4,500`).
  - Correctly paused at Tier 1 (`WO-2026-504` & `WO-2026-509`, `links_count=2`). On Turn 2 resolution, crashed with HTTP `400`: `row_identifier is required for update on table "service_work_orders".`.

---

## 4. `forensic_failure_diagnosis`

```yaml
failures:
  - failure_id: "FAIL-01"
    scenario_turn: "WS1-ECOM / T1, T2, T3; WS2-COM / T1, T2; WS4-MED / T1, T3; WS5-RBS / T1, T2, T3"
    symptom: "MAX_STEPS=4 forced termination triggered on 10 of 17 turns (including Turn 2 resolveSocraticWorkflow), returning generic CONVERSATIONAL / CLARIFICATION_REQUIRED fallbacks and duplicated rows (e.g., 28 rows = 7x4 in WS1-T1, 105 rows in WS1-T2)."
    root_cause_location: "backend/src/services/engine/workspaceAgent.js:L30, L703-L709, L1041-L1127, L1254-L1267"
    missing_or_broken_functionality: "1) MAX_STEPS=4 is too low for multi-table read+doc+rule+stage loops. 2) observedRowsFlat and observedHighlightedRows blindly .push() on every step without deduplication by (table_name, row_identifier), inflating row counts and bloating follow-up telemetry. 3) resolveSocraticWorkflow re-runs runWorkspaceAgent without seeding observedRowsFlat/observedHighlightedRows from initialObservedRowsByTable."
    missing_code_snippet_or_fix: |
      const MAX_STEPS = 6; // give multi-table action/doc turns headroom before forced termination
      // Deduplicate observedHighlightedRows & observedRowsFlat by (table_name, row_identifier):
      const seenHl = new Set(observedHighlightedRows.map((h) => `${h.table_name}::${h.row_identifier}`));
      for (const hl of sqlRes.highlightedRows) {
        const key = `${hl.table_name}::${hl.row_identifier}`;
        if (!seenHl.has(key)) {
          seenHl.add(key);
          observedHighlightedRows.push(hl);
          observedRowsFlat.push(hl.row_data);
        }
      }
      // In resolveSocraticWorkflow, also seed observedRowsFlat/observedHighlightedRows from initialObservedRowsByTable.

  - failure_id: "FAIL-02"
    scenario_turn: "WS3-WHOL / T2"
    symptom: "resolveSocraticWorkflow threw HTTP 400 WORKING_SET_VIOLATION: wholesale_accunts_dataset:account_id = 'ACC-1001' (Row is not in the active working set...)."
    root_cause_location: "backend/src/services/engine/workingSetStore.js:L353-L364, L411-L416 and backend/src/services/engine/actionCompiler.js:L40-L51, L180-L195"
    missing_or_broken_functionality: "The LLM emitted SQL-predicate syntax (`account_id = 'ACC-1001'`) as `row_identifier` instead of bare scalar `'ACC-1001'`. Neither normalizeRowIdentifierValue nor validateMutationsAgainstWorkingSet strips `col = 'val'` wrappers before comparing against active row IDs."
    missing_code_snippet_or_fix: |
      function extractScalarRowId(raw) {
        let s = String(raw ?? '').trim();
        const predMatch = s.match(/^[a-zA-Z0-9_."]+\s*=\s*['"]?([^'"]+)['"]?$/);
        if (predMatch) s = predMatch[1].trim();
        return s.replace(/^['"]|['"]$/g, '').trim();
      }
      // Use extractScalarRowId() inside both workingSetStore.validateMutationsAgainstWorkingSet
      // and actionCompiler.normalizeRowIdentifierValue before matching active/excluded/observed sets.

  - failure_id: "FAIL-03"
    scenario_turn: "WS3-WHOL / T2; WS4-MED / T2; WS6B-APEX / Sub2"
    symptom: "Uncaught HTTP 400 errors inside compileActionPreview (`WORKING_SET_VIOLATION`, `Column \"occupied_beds\" requires a numeric/integer value, received \"[object Object]\"`, and `row_identifier is required for update on table \"service_work_orders\"`) crashed the entire turn instead of letting the agent self-correct in the ReAct loop."
    root_cause_location: "backend/src/services/engine/workspaceAgent.js:L971-L1009, backend/src/utils/columnCoercion.js:L22-L29, backend/src/services/engine/actionCompiler.js:L318-L321"
    missing_or_broken_functionality: "1) workspaceAgent.js calls compileActionPreview() without a try/catch; any validation error aborts immediately instead of appending a corrective observation. 2) stage_action_plan's args schema is untyped z.record(z.string(), z.any()) (L39), so LLMs omit row_identifier or pass nested objects like { current, proposed } or { $inc: 1 } for numeric columns."
    missing_code_snippet_or_fix: |
      // Wrap compileActionPreview() inside runWorkspaceAgent with retryable self-correction:
      let preview;
      try {
        preview = await compileActionPreview({ ... });
      } catch (compileErr) {
        if (step < MAX_STEPS && compileErr?.statusCode && compileErr.statusCode < 500) {
          stepObservations.push({
            step,
            results: [{
              guard: 'ACTION_COMPILE_ERROR',
              code: compileErr.code || 'VALIDATION_ERROR',
              message: `${compileErr.message}. Fix mutations (use bare scalar row_identifier and scalar numeric values—never objects like {current,proposed} or {$inc}) and re-call stage_action_plan.`,
            }],
          });
          continue;
        }
        throw compileErr;
      }

  - failure_id: "FAIL-04"
    scenario_turn: "WS1-ECOM / T2; WS2-COM / T2; WS3-WHOL / T3; WS4-MED / T2; WS6B-APEX / Sub2"
    symptom: "11 LLM calls exceeded the 4,500 input token cap (peak 5,251 on WS4-MED / T2; 5,094 on WS2-COM / T2; 4,838 on WS1-ECOM / T2; 4,827 on WS3-WHOL / T3; 4,676 on WS6B-APEX / Sub2)."
    root_cause_location: "backend/src/services/llm/promptTemplates.js:L309-L322, backend/src/services/llm/structuredOutputService.js:L269-L273, backend/src/services/llm/providerAdapters.js:L309-L314, backend/src/services/engine/workspaceAgent.js:L165-L170"
    missing_or_broken_functionality: "1) formatRulesBlock injects up to 1,200 chars per active rule (3-5 rules = 1,100-1,900 tokens) into extraInstruction, which promptTemplates.js concatenates directly into the `protected: true` user_prompt block — making it untrimmable by enforceTokenBudget. 2) structuredOutputService.js enforces maxInputTokens=4150 BEFORE buildZodSchemaHint(zodSchema) is appended onto effectiveSystemPrompt inside providerAdapters.js:L309-L314."
    missing_code_snippet_or_fix: |
      // 1. Place rules/working_set/joinHints in separate unprotected dynamic blocks (kind: 'rules', 'working_set'),
      //    NOT inside protected `user_prompt`.
      // 2. Subtract estimateTokens(formatSchemaInstructionForPrompt(schemaHint)) from maxInputTokens
      //    BEFORE calling enforceTokenBudget() in structuredOutputService.js:L269:
      const schemaHint = jsonSchema ? null : buildZodSchemaHint(zodSchema);
      const schemaOverheadTokens = schemaHint ? estimateTokens(JSON.stringify(schemaHint)) + 40 : 0;
      const budgeted = enforceTokenBudget(blocks, {
        maxTokens: Math.max(1800, maxInputTokens - schemaOverheadTokens),
        priorityTokens,
      });

  - failure_id: "FAIL-05"
    scenario_turn: "WS3-WHOL / T3"
    symptom: "PREVIEW_READY was returned and confirmed as EXECUTED with mutations_preview=[] and emails_preview=[] (c=0, m=0, d=0, emails=0)."
    root_cause_location: "backend/src/services/engine/actionCompiler.js:L417-L438, L458-L481"
    missing_or_broken_functionality: "workspaceAgent.js:L975 checks plannedMutations.length === 0 && plannedEmails.length === 0 BEFORE calling compileActionPreview, but actionCompiler.js silently skips invalid/duplicate emails (L422) and never rejects a post-filter empty plan (mutationsPreview.length === 0 && emailsPreview.length === 0)."
    missing_code_snippet_or_fix: |
      // Inside compileActionPreview, right after building emailsPreview:
      if (mutationsPreview.length === 0 && emailsPreview.length === 0) {
        const err = new AppError('Compiled action plan is empty after validating mutations and deliverable emails.', 400);
        err.code = 'EMPTY_COMPILED_PLAN';
        throw err;
      }

  - failure_id: "FAIL-06"
    scenario_turn: "WS1-ECOM / T3; WS2-COM / T3; WS4-MED / T3"
    symptom: "WS1-T3 and WS4-T3 drafted/sent shipment & approval emails even though T2 committed 0 mutations; WS2-T3 mutated 4 rows in `orders` (including non-recalled B-501 orders) and drafted 0 emails when asked to send notification emails."
    root_cause_location: "backend/src/services/engine/workspaceAgent.js:L532-L534, L971-L987 and backend/src/services/engine/intentGate.js"
    missing_or_broken_functionality: "No deterministic guard binds email-only requests (explicitlyRequestsEmail && prompt asks only to email/notify) against unsolicited DB mutations, and no turn-memory check prevents emailing customers as 'shipped/approved' when no recent mutation in the session actually shipped/approved them."
    missing_code_snippet_or_fix: |
      // In runWorkspaceAgent, when gate.explicitlyRequestsEmail && !/\b(?:update|deduct|allocate|set|mark|delete|archive|reassign|create|add|import)\b/i.test(prompt):
      if (plannedMutations.length > 0 && plannedEmails.length === 0) {
        stepObservations.push({
          step,
          results: [{ guard: 'EMAIL_REQUEST_REQUIRES_EMAILS', message: 'User asked to draft/send emails only. Do NOT stage unrelated table mutations; stage emails array instead (or call request_clarification if target rows were not yet updated).' }],
        });
        continue;
      }

  - failure_id: "FAIL-07"
    scenario_turn: "WS4-MED / T1"
    symptom: "matched_row_ids returned placeholder strings [\"Row 1\", \"Row 2\"] and working_set.links_count was 0 despite a 2-table join between patient_transfer_requests and hospital_units."
    root_cause_location: "backend/src/services/engine/safeReadSqlExecutor.js:L422-L428 and backend/src/services/engine/workspaceAgent.js:L360-L383"
    missing_or_broken_functionality: "1) safeReadSqlExecutor only inspects primaryTable's schema when building highlightedRows; if the LLM omits `transfer_id` from SELECT, resolveRowIdentifier falls back to `Row 1`, `Row 2`. 2) pickTableRowId returns '' for secondary tables when `pkCol === 'id'` and no aliased `<table_name>_id` or identifier column is present in the projected row, suppressing all relational links."
    missing_code_snippet_or_fix: |
      // In run_sql_query prompt/tool description & pickTableRowId:
      // 1) Detect PK absence in safeReadSqlExecutor multi-table SELECT and return a warning or inject FK/PK aliases.
      // 2) In workspaceAgent.js:L360-L383, match secondary table identifier columns case-insensitively including
      //    any FK column ending in `_id` / `_code` present on the joined row (e.g. target_unit_id -> unit_id).

  - failure_id: "FAIL-08"
    scenario_turn: "WS2-COM / T1; WS5-RBS / T1"
    symptom: "WS2-COM / T1 returned 0 rows for recalled batches B-404/B-409; WS5-RBS / T1 never read Winter_Stockist_Preorder_Manifest.pdf to create RBS-ORD-101..104 (queried existing RBS-ORD-096..098 instead)."
    root_cause_location: "backend/src/services/engine/workspaceAgent.js:L505-L511, L779-L828"
    missing_or_broken_functionality: "When a non-rule manifest document is explicitly selected (`selected_sources.document_ids.length > 0`) and the prompt asks to import/add/create rows from that document, the agent is not instructed to call fetch_doc_context FIRST (before run_sql_query) — so it burns steps querying empty/old table rows and hits MAX_STEPS=4."
    missing_code_snippet_or_fix: |
      // Add deterministic manifest-first directive when gate.allowedDocs.length > 0 && /\b(?:import|add|insert|create|intake|manifest)\b/i.test(prompt):
      'DOCUMENT INTAKE PRIORITY: Call fetch_doc_context on the selected manifest document(s) in Step 1 (parallel with optional schema check) and stage_action_plan with operation="create" for every extracted record.'

  - failure_id: "FAIL-09"
    scenario_turn: "Suite-wide (WS1..WS6B)"
    symptom: "KV cache hit rate collapsed to 1.7% (6,400 / 376,853 tokens) and fallback rate hit 65.3% (79 / 121 calls; Cloudflare carried 59/121 calls, pushing total latency to 695s)."
    root_cause_location: "backend/src/services/llm/tokenBudgetService.js:L37-L53, backend/src/services/llm/promptTemplates.js:L236-L273, backend/src/services/llm/llmGatewayService.js:L97-L114"
    missing_or_broken_functionality: "measureBlocks() places ONLY `kind === 'system'` into the `system` role message, putting immutable `tool_definitions` and `table_metadata` into the dynamic `user` message alongside per-step observations. That prevents Groq/OpenAI automatic prefix caching from hitting on `tool_definitions` + `table_metadata` (~1,500-2,000 static tokens per step), accelerating Groq 8K TPM 429s and forcing 59 slow Cloudflare fallbacks."
    missing_code_snippet_or_fix: |
      // In tokenBudgetService.js:L37-L53, route ALL `block.role === 'static'` blocks into systemTextParts
      // (keeping dynamic memory, chunks, SQL rows, and user_prompt in userTextParts):
      if (block.kind === 'system' || block.role === 'static') {
        systemTextParts.push(rendered);
      } else {
        userTextParts.push(rendered);
      }

  - failure_id: "FAIL-10 (TEST-HARNESS)"
    scenario_turn: "WS6A-APEX (pre-T1) & restore cleanup across WS1..WS6B"
    symptom: "1) runScenario6A_WS6_APEX threw `column \"business_id\" does not exist` querying `workspace_documents`. 2) restoreWorkspace threw `operator does not exist: uuid = text` deleting `socratic_workflows`."
    root_cause_location: "backend/tests/extensive_6ws_test_suite.js (runScenario6A_WS6_APEX doc lookup & restoreWorkspace socratic_workflows cleanup)"
    missing_or_broken_functionality: "Test-script SQL typos only (not production code bugs): `workspace_documents` uses `workspace_id`, and `socratic_workflows.workflow_id` is UUID (requires `$1::uuid[]`)."
    missing_code_snippet_or_fix: |
      // 1. workspace_documents lookup: WHERE workspace_id = $1 AND filename ILIKE ...
      // 2. socratic_workflows cleanup: WHERE workflow_id = ANY($1::uuid[])
```

---

## 5. `db_restoration_audit`

Pre-test vs. post-test live PostgreSQL row counts across all **17 tables** (verified via live query after test completion and cleanup of all 17 synthetic `ext6ws-` workflow records):

| Workspace Key | Table Name | Pre-Test Live Rows | Post-Test Live Rows | Diff | Restored |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `WS1_ECOM` | `backorders_dataset` | 22 | 22 | 0 | YES |
| `WS1_ECOM` | `products` | 20 | 20 | 0 | YES |
| `WS1_ECOM` | `supplier_purchase_orders` | 7 | 7 | 0 | YES |
| `WS2_COM` | `orders` | 32 | 32 | 0 | YES |
| `WS2_COM` | `warehouse_inventory_batches` | 11 | 11 | 0 | YES |
| `WS3_WHOL` | `wholesale_accunts_dataset` | 24 | 24 | 0 | YES |
| `WS3_WHOL` | `b2b_invoices_receivables` | 10 | 10 | 0 | YES |
| `WS4_MED` | `patient_transfer_requests` | 6 | 6 | 0 | YES |
| `WS4_MED` | `hospital_units` | 13 | 13 | 0 | YES |
| `WS4_MED` | `nursing_float_roster` | 8 | 8 | 0 | YES |
| `WS4_MED` | `dengue_prediction_dataset` | 36 | 36 | 0 | YES |
| `WS5_RBS` | `retailer_preorders` | 3 | 3 | 0 | YES |
| `WS5_RBS` | `raised_by_society_beanies_catalog` | 15 | 15 | 0 | YES |
| `WS6_APEX` | `service_work_orders` | 16 | 16 | 0 | YES |
| `WS6_APEX` | `client_service_contracts` | 10 | 10 | 0 | YES |
| `WS6_APEX` | `field_technicians` | 10 | 10 | 0 | YES |
| `WS6_APEX` | `rental_equipment_assets` | 10 | 10 | 0 | YES |

**Test Artifact Cleanup Verification:**
- `workspace_working_sets` matching `ext6ws-%`: `0` remaining
- `workspace_turn_memory` matching `ext6ws-%`: `0` remaining
- `socratic_workflows` matching `ext6ws-%`: `17` found (from `::text[]` typo in test script) → **all `17` deleted** → `0` remaining
- Pre-existing metadata drift on untouched `WS2_COM.orders` (`meta=36` vs `live=32`) and `WS5_RBS.retailer_preorders` (`meta=6` vs `live=3`) preserved untouched.
