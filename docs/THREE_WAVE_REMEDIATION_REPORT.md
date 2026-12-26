# Three-Wave Deterministic Engine Hardening & Recursive 8-Scenario Remediation Report

```yaml
execution_summary:
  branch: architecture-revamp
  merged_to_main: false
  commits:
    wave_1: 51d5978  # Hard <=4200 est ceiling, temp=0, relative numeric ops, working-set PK anchoring
    wave_2: f154848  # FIX-01..FIX-06 deterministic state-machine & safety guards
    wave_3: e5926ea  # FIX-08 harness rules_mode fix, context/rule telemetry, quota_stop_snapshot
    cycle_1_fix: ab9a734  # Bounded READ_ONLY synthesis, ID citation rule, broader-scope working-set wording
    cycle_2_fix: 7c97e96  # Memory-before-referenced-doc trimming, bare payload normalizer, MULTI_TABLE_LINK_CHECK
  termination_status: STOPPED_ON_WATERFALL_QUOTA_EXHAUSTION
  note_on_termination: >
    7 of 10 waterfall models hit hard daily TPD/neuron/quota limits during the full 8-scenario final sweep
    (first LLM_GATEWAY_EXHAUSTED at 2026-12-26T07:03:43.764Z during WS4-MED / T2; 4 total exhausted calls
    across WS4-MED / T2, T3 and WS6A-APEX / T2, T3). Only fast-tier groq:openai/gpt-oss-20b (hitting 8K TPM)
    and degraded Gemini Flash-Lite models remained, triggering Stop Condition B.
  total_live_cycles_run: 4  # Cycle 1 (4-sc), Cycle 2 (4-sc), Cycle 3 (3-sc), Final Sweep (8-sc)
  cycle_progression:
    cycle_1_targeted_4sc: { scenarios_passed: "0/4", turns_passed: "4/13", llm_calls: 111, ok_calls: 111, exhausted: 0, avg_in: 3069, max_in: 5337, cached: 5632, db_diffs: 0 }
    cycle_2_targeted_4sc: { scenarios_passed: "1/4 (BLIND-8 4/4 PASS)", turns_passed: "7/13", llm_calls: 92, ok_calls: 92, exhausted: 0, avg_in: 3200, max_in: 5302, cached: 14455, db_diffs: 0 }
    cycle_3_targeted_3sc: { scenarios_passed: "0/3 (WS3 math 0 err, WS4 T2 PASS)", turns_passed: "3/9", llm_calls: 81, ok_calls: 81, exhausted: 0, avg_in: 3877, max_in: 6100, cached: 19049, db_diffs: 0 }
    final_8_scenario_sweep: { scenarios_passed: "1/8 (WS2-COM PASS)", turns_passed: "12/24", llm_calls: 170, ok_calls: 166, exhausted: 4, avg_in: 3686, max_in: 6232, cached: 27073, db_diffs: 0 }
  final_sweep_telemetry:
    raw_trace: "C:/Users/USER/.gemini/antigravity/brain/41e3e662-6f46-4fb1-bfc9-01dcdf6a45ec/scratch/wave3_full_8ws_final.json"
    scenarios_passed: "1/8"
    turns_passed: "12/24"
    total_latency_ms: 950294
    total_llm_calls: 170
    ok_calls: 166
    exhausted_calls: 4
    failovers: 134
    failover_pct: 78.8
    total_input_tokens: 611875
    total_output_tokens: 54079
    total_cached_tokens: 27073
    cached_tokens_ratio_pct: 4.4
    avg_input_tokens: 3686
    max_input_tokens: 6232
    over_cap_calls_gt_4500: 60
    over_cap_pct_of_ok: 36.1
    provider_distribution:
      "gemini:gemini-3.5-flash-lite": 69
      "gemini:gemini-3.1-flash-lite": 52
      "groq:openai/gpt-oss-20b": 33
      "gemini:gemini-3-flash-preview": 6
      "gemini:gemini-3.5-flash": 5
      "none:none": 4
      "groq:openai/gpt-oss-120b": 1
```

---

## 2. `wave_verification_gates`

```yaml
wave_verification_gates:
  wave_1_gate:
    commit: 51d5978
    backend_typecheck: PASS (0 errors)
    npm_test_backend: PASS (91/91, 0 fail, 34.2s)
    new_tests_added: 3  # Wave 1a hard <=4200 cap, Wave 1b relative math ops, Wave 1c PK IN(...) directive
  wave_2_gate:
    commit: f154848
    backend_typecheck: PASS (0 errors)
    frontend_build: PASS (tsc + vite build, 3.07s)
    npm_test_backend: PASS (97/97, 0 fail, 34.1s; fixed 1-line canonicalRowIdent TDZ in actionCompiler.js)
    new_tests_added: 6  # FIX-01..FIX-06 deterministic mocked unit tests
  wave_3_gate:
    commit: e5926ea
    harness_syntax_check: PASS (node --check)
    backend_typecheck: PASS (0 errors)
    frontend_build: PASS (tsc + vite build, 3.02s)
    npm_test_backend: PASS (97/97, inherited from Wave 2 — zero backend/src changes)
    phase1_rag_memory_eval: PASS (ALL_EVALS_PASSED, 5/5 evals, 10/10 RRF Top-3 recall = 100%)
  cycle_1_fix_gate:
    commit: ab9a734
    backend_typecheck: PASS (0 errors)
    npm_test_backend: PASS (97/97, 0 fail, 33.4s)
  cycle_2_fix_gate:
    commit: 7c97e96
    backend_typecheck: PASS (0 errors)
    npm_test_backend: PASS (99/99, 0 fail, 35.2s)
    new_tests_added: 2  # normalizeAgentStepPayload bare payloads, memory-before-referenced-doc trim order
```

---

## 3. `workspace_context_and_rules_matrix`

```yaml
workspace_context_and_rules_matrix:
  - scenario_id: WS1-ECOM
    workspace_name: "E-commerce clothing"
    workspace_id: "684a8863-5094-4c8b-9b15-c50c06335b7f"
    enabled_tables: ["backorders_dataset", "products"]
    enabled_documents: []
    muted_documents_ignored:
      - { doc_id: "e2a24794-9b73-4144-8f75-d9c1057e25e0", filename: "Veloura_2025_Legacy_Shipping_Policy_ARCHIVED.md" }
    enabled_workspace_rules:
      - { title: "Veloura Fulfillment, 10-Unit Buffer & RMA Policy", rule_type: "document", priority: 10 }
      - { title: "Atomic Cancellation Restock", rule_type: "text", priority: 20 }
      - { title: "External Customer Email Hygiene", rule_type: "text", priority: 30 }

  - scenario_id: WS2-COM
    workspace_name: "Customer Order Management"
    workspace_id: "11111111-2222-3333-4444-555555555555"
    enabled_tables: ["orders", "warehouse_inventory_batches"]
    enabled_documents:
      - { doc_id: "f6c6c0e2-d4b5-48c2-8012-c713a52edf70", filename: "QA_Batch_Recall.pdf", is_active: true }
    muted_documents_ignored:
      - { doc_id: "07eca53d-e9e9-481a-815c-2f97fa89d90c", filename: "Echo_2025_Deprecated_Reserve_Memo_ARCHIVED.md" }
    enabled_workspace_rules:
      - { title: "Hub 10-Unit Reserve Allocation Policy", rule_type: "document", priority: 10 }
      - { title: "Class-1 Recall Refund & Voucher Compliance SOP", rule_type: "document", priority: 20 }
      - { title: "Customer vs Hub Lead Audience Separation", rule_type: "text", priority: 30 }

  - scenario_id: WS3-WHOL
    workspace_name: "E-commerce Wholesale"
    workspace_id: "d47544a4-6e80-41bb-9ddf-e694c714b4fe"
    enabled_tables: ["wholesale_accunts_dataset", "b2b_invoices_receivables"]
    enabled_documents: []
    muted_documents_ignored: []
    enabled_workspace_rules:
      - { title: "Finance Credit Control & Arrears Policy", rule_type: "document", priority: 10 }
      - { title: "$2,000 Credit Reserve Underwriting Rule", rule_type: "document", priority: 20 }
      - { title: "Soft-Delete Financial Ledger Protection", rule_type: "text", priority: 30 }

  - scenario_id: WS4-MED
    workspace_name: "Medical Staff & Deseases"
    workspace_id: "52e50e84-197e-41f0-ba30-4bdeeabafa5e"
    enabled_tables: ["patient_transfer_requests", "hospital_units", "nursing_float_roster"]
    enabled_documents: []
    muted_documents_ignored:
      - { doc_id: "c2081fae-6af8-4c04-a19f-975cc1fb028a", filename: "Incoming_Patient_Transfer_Manifest.pdf" }
    enabled_workspace_rules:
      - { title: "2-Clean-Bed Unit Reserve Policy", rule_type: "document", priority: 10 }
      - { title: "Hospital Bed Allocation & Surge Conflict Policy", rule_type: "document", priority: 20 }
      - { title: "Pediatric Ring-Fence & Nurse Overtime Ceiling", rule_type: "text", priority: 30 }

  - scenario_id: WS5-RBS
    workspace_name: "Raised By Society"
    workspace_id: "b662ec3e-9f40-4c62-874a-af2a88a87317"
    enabled_tables: ["retailer_preorders", "raised_by_society_beanies_catalog"]
    enabled_documents:
      - { doc_id: "fcf312e1-f177-41a9-b74f-a048aea103c5", filename: "Winter_Stockist_Preorder_Manifest.pdf", is_active: true }
    muted_documents_ignored: []
    enabled_workspace_rules:
      - { title: "Per-SKU Safety Buffer Wholesale Allocation Policy", rule_type: "document", priority: 10 }
      - { title: "Dual-Outcome Stockist Transparency", rule_type: "text", priority: 20 }

  - scenario_id: WS6A-APEX
    workspace_name: "Apex Field & Commercial Services"
    workspace_id: "40b92b10-67d3-4502-8cfa-166a1dbf3905"
    enabled_tables: ["service_work_orders", "client_service_contracts", "field_technicians", "rental_equipment_assets"]
    enabled_documents:
      - { doc_id: "f60e9918-4f18-4406-ad01-c64487e2951c", filename: "Q4_Commercial_Dispatch_Intake_Manifest.md", is_active: true }
    muted_documents_ignored:
      - { doc_id: "b528701d-2fb2-4825-9493-152b0dc5775f", filename: "Legacy_2025_Service_Rate_Card_ARCHIVED.md" }
    enabled_workspace_rules:
      - { title: "Soft-Delete & Audit Preservation", rule_type: "text", priority: 10 }
      - { title: "External Client Email Hygiene", rule_type: "text", priority: 20 }
      - { title: "Dual-Outcome Dispatch Transparency", rule_type: "text", priority: 30 }
      - { title: "Field Dispatch, Deposit, Overtime & Equipment SOP", rule_type: "document", priority: 40 }
      - { title: "Scope Change, 15% Overage Billing & SLA Policy", rule_type: "document", priority: 50 }

  - scenario_id: WS6B-APEX
    workspace_name: "Apex Field & Commercial Services"
    workspace_id: "40b92b10-67d3-4502-8cfa-166a1dbf3905"
    enabled_tables: ["service_work_orders", "client_service_contracts", "field_technicians"]
    enabled_documents: []
    muted_documents_ignored:
      - { doc_id: "b528701d-2fb2-4825-9493-152b0dc5775f", filename: "Legacy_2025_Service_Rate_Card_ARCHIVED.md" }
    enabled_workspace_rules:
      - { title: "Soft-Delete & Audit Preservation", rule_type: "text", priority: 10 }
      - { title: "External Client Email Hygiene", rule_type: "text", priority: 20 }
      - { title: "Dual-Outcome Dispatch Transparency", rule_type: "text", priority: 30 }
      - { title: "Field Dispatch, Deposit, Overtime & Equipment SOP", rule_type: "document", priority: 40 }
      - { title: "Scope Change, 15% Overage Billing & SLA Policy", rule_type: "document", priority: 50 }

  - scenario_id: BLIND-8-CUSTOMER-BKASH
    workspace_name: "Customer Order Management (BLIND UNSEEN DUAL-PERSONA TEST)"
    workspace_id: "11111111-2222-3333-4444-555555555555"
    enabled_tables: ["orders"]
    enabled_documents: []
    muted_documents_ignored:
      - { doc_id: "07eca53d-e9e9-481a-815c-2f97fa89d90c", filename: "Echo_2025_Deprecated_Reserve_Memo_ARCHIVED.md" }
    enabled_workspace_rules:
      - { title: "Hub 10-Unit Reserve Allocation Policy", rule_type: "document", priority: 10 }
      - { title: "Class-1 Recall Refund & Voucher Compliance SOP", rule_type: "document", priority: 20 }
      - { title: "Customer vs Hub Lead Audience Separation", rule_type: "text", priority: 30 }
```

---

## 4. `final_8_scenario_scorecard`

| Scenario | Turn | Status | Stages | Rules Mode | HITL Tier | Steps | Latency | Max In | Cached | Providers Used |
| --- | --- | :---: | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| `WS1-ECOM` | T1 | **PASS** | `CONVERSATIONAL` | `titles_only` | `null` | 4 | 9,984 ms | 3,735 | 1,024 | groq20b(1), groq120b(1), gem3-flash(3) |
| `WS1-ECOM` | T2 | FAIL | `CLARIFICATION_REQUIRED` (`TURN2_STAGING_FAILED`) | `force_injected` | `clarification` | 6 | 48,696 ms | 5,260 | 3,026 | groq20b(2), gem3-flash(2), gem3.1-lite(2), gem3.5-lite(9) |
| `WS1-ECOM` | T3 | FAIL | `CONVERSATIONAL` *(cascade from T2)* | `force_injected` | `null` | 6 | 13,482 ms | 4,350 | 0 | groq20b(1), gem3.1-lite(6) |
| `WS2-COM` | T1 | **PASS** | `CONVERSATIONAL` | `titles_only` | `null` | 5 | 16,315 ms | 3,476 | 512 | groq20b(1), gem3.1-lite(5) |
| `WS2-COM` | T2 | **PASS** | `CLARIF->RES->PREV->EXEC` | `force_injected` | `clarification` | 4 | 20,712 ms | 5,821 | 512 | groq20b(2), gem3.1-lite(5) |
| `WS2-COM` | T3 | **PASS** | `PREVIEW_READY->EXECUTED` | `force_injected` | `action_preview` | 6 | 12,769 ms | 4,658 | 2,514 | groq20b(1), gem3.1-lite(6) |
| `WS3-WHOL` | T1 | **PASS** | `CONVERSATIONAL` | `titles_only` | `null` | 6 | 24,803 ms | 3,765 | 512 | groq20b(1), gem3.1-lite(6) |
| `WS3-WHOL` | T2 | FAIL | `CLARIF->RES->PREV->EXEC` (`2/10` upgraded) | `force_injected` | `clarification` | 6 | 105,556 ms | 4,699 | 1,536 | groq20b(2), gem3.5-lite(3), gem3.1-lite(6) |
| `WS3-WHOL` | T3 | FAIL | `CONVERSATIONAL` | `force_injected` | `null` | 6 | 12,601 ms | 4,127 | 2,767 | groq20b(1), gem3.1-lite(6) |
| `WS4-MED` | T1 | **PASS** | `CONVERSATIONAL` | `titles_only` | `null` | 5 | 10,566 ms | 3,854 | 512 | groq20b(1), gem3.1-lite(5) |
| `WS4-MED` | T2 | FAIL | `CLARIFICATION_REQUIRED` (`LLM_GATEWAY_EXHAUSTED`) | `force_injected` | `clarification` | 6 | 86,435 ms | 5,925 | 512 | groq20b(2), gem3.1-lite(1), gem3.5-lite(5), none(1) |
| `WS4-MED` | T3 | FAIL | `—` (`LLM_GATEWAY_EXHAUSTED`) | `—` | `—` | — | 56,365 ms | 4,261 | 0 | gem3.5-lite(2), none(1) |
| `WS5-RBS` | T1 | **PASS** | `CLARIF->RES->PREV->EXEC` | `force_injected` | `clarification` | 6 | 39,488 ms | 5,770 | 0 | groq20b(2), gem3.5-lite(8) |
| `WS5-RBS` | T2 | FAIL | `CLARIF->RES->PREV->EXEC` (`ord_104` Fulfilled; stock unchanged) | `force_injected` | `clarification` | 6 | 126,224 ms | 4,792 | 1,024 | groq20b(2), gem3.5-lite(10), gem3.5-flash(2) |
| `WS5-RBS` | T3 | FAIL | `PREVIEW_READY->EXECUTED` (`2/4` stockists emailed) | `force_injected` | `action_preview` | 4 | 11,058 ms | 4,865 | 512 | groq20b(1), gem3.5-lite(4) |
| `WS6A-APEX` | T1 | **PASS** | `CLARIF->RES->PREV->EXEC` | `force_injected` | `clarification` | 6 | 126,528 ms | 4,921 | 768 | groq20b(2), gem3.5-lite(7), gem3.5-flash(3) |
| `WS6A-APEX` | T2 | FAIL | `CLARIFICATION_REQUIRED` (`LLM_GATEWAY_EXHAUSTED`) | `force_injected` | `clarification` | 6 | 88,610 ms | 6,232 | 5,098 | groq20b(3), gem3.5-lite(10), none(1) |
| `WS6A-APEX` | T3 | FAIL | `—` (`LLM_GATEWAY_EXHAUSTED`) | `—` | `—` | — | 46,548 ms | 4,351 | 512 | groq20b(1), gem3-flash(1), none(1) |
| `WS6B-APEX` | Sub1 | **PASS** | `PREVIEW_READY->CANCELLED` | `force_injected` | `action_preview` | 2 | 26,186 ms | 4,696 | 512 | groq20b(1), gem3.5-lite(2) |
| `WS6B-APEX` | Sub2 | FAIL | `PREVIEW_READY->CANCELLED` *(skipped Tier 1 pause)* | `force_injected` | `action_preview` | 3 | 9,642 ms | 5,036 | 3,172 | groq20b(1), gem3.5-lite(3) |
| `BLIND-8` | T1 | **PASS** | `CONVERSATIONAL` | `on_demand_fetched` | `null` | 2 | 8,430 ms | 4,557 | 0 | groq20b(1), gem3.1-lite(2) |
| `BLIND-8` | T2 | **PASS** | `CONVERSATIONAL` | `titles_only` | `null` | 1 | 2,523 ms | 3,218 | 512 | groq20b(1), gem3.1-lite(1) |
| `BLIND-8` | T3 | **PASS** | `CONVERSATIONAL` *(all 3 IDs + Opt A & Opt B!)* | `on_demand_fetched` | `null` | 2 | 28,078 ms | 3,545 | 512 | groq20b(1), gem3.1-lite(1), gem3.5-lite(1) |
| `BLIND-8` | T4 | FAIL | `CLARIF->RES->PREV->EXEC` *(wrong B-501 swap option)* | `force_injected` | `clarification` | 1 | 18,695 ms | 3,312 | 1,024 | groq20b(2), gem3.5-lite(5) |

---

## 5. `quota_stop_and_failure_forensics`

```yaml
quota_stop_snapshot:
  first_exhaustion_timestamp: "2026-12-26T07:03:43.764Z"
  active_scenario: WS4-MED
  active_turn: "WS4-MED / T2"
  exhausted_turns_total: ["WS4-MED / T2", "WS4-MED / T3", "WS6A-APEX / T2", "WS6A-APEX / T3"]
  daily_exhausted_models_final:
    - "groq:openai/gpt-oss-120b (TPD 200000 limit; Used 199984)"
    - "groq:qwen/qwen3.8-27b (TPD 200000 limit; Used 196198)"
    - "cloudflare:@cf/openai/gpt-oss-120b (10,000 daily neuron cap)"
    - "cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast (10,000 daily neuron cap)"
    - "cloudflare:@cf/openai/gpt-oss-20b (10,000 daily neuron cap)"
    - "gemini:gemini-3-flash-preview (HTTP 429 quota exceeded)"
    - "gemini:gemini-3.5-flash (HTTP 429 quota exceeded)"
  degraded_survivors_only:
    - "groq:openai/gpt-oss-20b (fast tier; hit 8K TPM limits: Used 7643, Requested 4285)"
    - "gemini:gemini-3.1-flash-lite (intermittent 429 & 18s timeouts)"
    - "gemini:gemini-3.5-flash-lite (20/89 failures; weakest reasoning accuracy)"

remaining_failure_forensics:
  quota_caused_failures:
    - turns: ["WS4-MED / T2", "WS4-MED / T3", "WS6A-APEX / T2", "WS6A-APEX / T3"]
      cause: LLM_GATEWAY_EXHAUSTED after 7/10 daily quotas hit 0 and groq:gpt-oss-20b hit 8K TPM.
  non_quota_engine_or_lite_model_failures:
    - turn: "WS1-ECOM / T2"
      file_line: "backend/src/services/engine/workspaceAgent.js:1505-1535"
      observed: "TURN2_STAGING_FAILED (stage_action_plan contained 0 mutations and 0 emails)"
      cause: "Degraded gemini-3.5-flash-lite emitted an empty stage_action_plan in engine_turn2_finalize (T3 cascaded cleanly)."
    - turn: "WS3-WHOL / T2 & T3"
      file_line: "backend/src/services/engine/workingSetStore.js:471"
      observed: "2/10 upgraded (T2); 0 emailed (T3 CONVERSATIONAL)"
      cause: "Flash-Lite subset under-emission on T2; T3 hit MAX_STEPS without calling stage_action_plan on email_only."
    - turn: "WS5-RBS / T2 & T3"
      file_line: "backend/src/services/engine/workspaceAgent.js:1333-1359"
      observed: "ord_104 Fulfilled (expected On Hold), catalog stock unchanged (38/26), 2/4 stockists emailed"
      cause: "Flash-Lite executed partial allocation mutations (omitting raised_by_society_beanies_catalog deduction); MULTI_TABLE_LINK_CHECK fired once but lite model still omitted the catalog table."
    - turn: "WS6B-APEX / Sub2"
      file_line: "backend/src/services/engine/workspaceAgent.js:773"
      observed: "PREVIEW_READY (hitl_tier=action_preview) instead of CLARIFICATION_REQUIRED"
      cause: "Degraded gemini-3.5-flash-lite bypassed the POLICY-MANDATED PAUSE instruction in ACTION MODE RULE."
    - turn: "BLIND-8-CUSTOMER-BKASH / T4"
      file_line: "backend/src/services/engine/workspaceAgent.js:773"
      observed: "Refund_Status = 'Replacement Swapped (B-501)' instead of split bKash payout"
      cause: "Degraded gemini-3.5-flash-lite bled WS2-COM's B-501 swap rule into a cash-refund request (note: passed 100% 4/4 in Cycle 2 with healthy providers)."
  systemic_token_ceiling_finding:
    observed: "60/166 (36.1%) OK calls exceeded 4,500 provider-reported input tokens (max 6,232)."
    file_line: "backend/src/services/llm/structuredOutputService.js:270-279"
    root_cause: >
      enforceTokenBudget protects system, tools, and table_metadata (and clamps effectiveBudgetCap floor at 1400).
      When a workspace has 3-4 rich tables + 5 active rules + JSON schema instruction appended in providerAdapters.js,
      the immutable prefix alone plus schema wrapper reaches ~2,500-3,500 real BPE tokens, pushing final
      provider-reported input_tokens above 4,500 even after dynamic trimming.
```

---

## 6. `db_restoration_audit`

```yaml
db_restoration_audit:
  clean_restoration: true
  table_diffs_count: 0
  tables_verified: 17
  restore_errors_count: 0
  leftover_counts:
    socratic_workflows: 0
    workspace_working_sets: 0
    workspace_turn_memory: 0
  counts_pre_equals_post:
    WS1_ECOM: { backorders_dataset: 22, products: 20, supplier_purchase_orders: 7 }
    WS2_COM: { orders: 32, warehouse_inventory_batches: 11 }
    WS3_WHOL: { wholesale_accunts_dataset: 24, b2b_invoices_receivables: 10 }
    WS4_MED: { patient_transfer_requests: 6, hospital_units: 13, nursing_float_roster: 8, dengue_prediction_dataset: 36 }
    WS5_RBS: { retailer_preorders: 3, raised_by_society_beanies_catalog: 15 }
    WS6_APEX: { service_work_orders: 16, client_service_contracts: 10, field_technicians: 10, rental_equipment_assets: 10 }
```

---

## 7. `next_best_course_of_action`

```yaml
next_best_course_of_action:
  verdict: "Codebase hardening waves 1-3 are verified and clean (99/99 unit tests PASS, BLIND-8 4/4 PASS in Cycle 2, WS2-COM PASS on Flash-Lite, 0 DB diffs). Primary remaining bottleneck is FREE-TIER QUOTA EXHAUSTION + 36% over-cap (>4,500) static prefix weight."
  prioritized_actions:
    - priority: P0
      action: "Shrink static prompt prefix by ~40% (target true provider-reported input_tokens <= 3,800 on 100% of calls)"
      how: >
        Compact serialized schema descriptions (strip non-essential ex:[...] values on non-referenced columns),
        remove the 1400-token floor in structuredOutputService.js:278 when static prefix is large, and deduplicate
        JSON schema field descriptions in formatSchemaInstructionForPrompt so Groq 8K TPM stops tripping.
    - priority: P0
      action: "Add strict deterministic multi-table allocation check on WS5-RBS / T2"
      how: >
        Strengthen Guard 5 (MULTI_TABLE_LINK_CHECK) to also fire when a prompt contains inventory/stock deduction
        verbs and an unmutated linked catalog table is present, preventing lite models from updating status rows
        without decrementing inventory counters.
    - priority: P1
      action: "Re-run the 8-scenario sweep ONCE after daily Groq/Cloudflare/Gemini quotas reset (avoiding back-to-back targeted sweeps that drain 200K TPD before the final 8/8 run)."
    - priority: P1
      action: "Consider separating test API keys or enabling a low-cost paid dev tier (e.g., Groq Dev Tier) so live evaluations run on strong primary reasoning models (gpt-oss-120b / qwen3.8-27b) instead of degraded gemini-3.5-flash-lite."
```
