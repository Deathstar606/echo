# Extensive 8-Scenario Regression & Blind Test Report (6 Workspaces + Unseen `BLIND-8-PORT`)

Generated from a **pure diagnostic & blind verification run** (zero edits to `backend/src/*`, `frontend/src/*`, or `shared/*`) against live Aiven PostgreSQL and the live Multi-Provider LLM Gateway (`Groq -> Cloudflare -> Gemini`) via [extensive_6ws_test_suite.js](file:///c:/Users/USER/Desktop/Development/Echo/backend/tests/extensive_6ws_test_suite.js).

- **Run Window (Scenarios 1–7)**: `2026-12-23T07:52:07.229Z` → `2026-12-23T08:04:24.259Z` (`12m17s` wall clock; `627,274 ms` active turn latency)
- **Run Window (`BLIND-8-PORT`)**: `2026-12-23T08:05:16.191Z` → `2026-12-23T08:06:40.690Z` (`1m24s` wall clock; `59,355 ms` active turn latency)
  - *Note*: `BLIND-8-PORT` crashed on entry during the first batch (`ReferenceError: makeSessionId is not defined` at `extensive_6ws_test_suite.js:1579`, harness-only). After fixing the session-ID helper inside the test script (zero `backend/src/` edits), `BLIND-8-PORT` ran cleanly end-to-end.
- **Target Account**: `demo@maxitext.studio` (`uid: 10000000-0000-4000-8000-000000000001`)
- **Branch**: `architecture-revamp` (HEAD `6543702`, clean app source; **NOT merged to `main`**)
- **Email Safety**: `SMTP_TEST_MODE=true`, `dry_run: true` on every confirmation call
- **Raw Trace Archives**:
  - Scenarios 1–7: [extensive_6ws_results.json](file:///C:/Users/USER/.gemini/antigravity/brain/41e3e662-6f46-4fb1-bfc9-01dcdf6a45ec/scratch/extensive_6ws_results.json)
  - `BLIND-8-PORT`: [blind8_results.json](file:///C:/Users/USER/.gemini/antigravity/brain/41e3e662-6f46-4fb1-bfc9-01dcdf6a45ec/scratch/blind8_results.json)
- **Baseline Comparison**: [EXTENSIVE_6WS_TEST_REPORT.md](file:///c:/Users/USER/Desktop/Development/Echo/docs/EXTENSIVE_6WS_TEST_REPORT.md) (`2026-12-21T10:04:13Z`, HEAD `bc87d40`)

---

## 1. Executive Summary & Verdicts

```yaml
verdict:
  ALL_8_SCENARIOS_PASS: false
  READY_FOR_MAIN_MERGE: false
  APP_CODE_MODIFIED: false
  HALTED_DUE_TO_QUOTA_EXHAUSTION: false

combined_8_scenario_totals:
  scenarios_executed: 8          # 7 regression + 1 unseen blind
  scenarios_passed: 2            # WS1-ECOM, WS6B-APEX
  scenarios_failed: 6            # WS2-COM, WS3-WHOL, WS4-MED, WS5-RBS, WS6A-APEX, BLIND-8-PORT
  turns_executed: 24             # 20 regression + 4 blind
  turns_passed: 13               # 12/20 (60.0%) regression + 1/4 (25.0%) blind
  turns_failed: 11
  turn_pass_rate_pct: 54.2
  total_active_latency_ms: 686629
  llm_calls_total: 178           # 153 regression + 25 blind
  llm_calls_ok: 178
  llm_calls_exhausted: 0
  zod_schema_repairs: 0
  failovers_total: 137           # 118 regression + 19 blind
  failover_rate_pct: 77.0
  input_tokens:
    total: 666312                # 556,185 regression + 110,127 blind
    avg_per_call: 3743           # 3,635 regression | 4,405 blind
    max_single_call: 7246        # WS6A-APEX / T2 (blind max: 7,131)
    budget_cap: 4500
    calls_exceeding_4500: 49     # 34 regression + 15 blind (27.5%)
  output_tokens_total: 57299     # 50,380 regression + 6,919 blind
  kv_cache:
    cached_tokens_total: 58270   # 31,572 regression + 26,698 blind
    cache_hit_ratio_pct: 8.7     # 5.7% regression | 24.2% blind
  db_restoration:
    tables_checked: 17
    baseline_diffs: 0
    leftover_socratic_workflows: 0
    leftover_workspace_working_sets: 0
    leftover_workspace_turn_memory: 0
    clean_baseline_confirmed: true
```

---

## 2. Baseline vs. Current Comparison (HEAD `bc87d40` → `6543702`)

| Metric | Baseline (Scenarios 1–7, `bc87d40`) | Current (Scenarios 1–7, `6543702`) | Current (`BLIND-8-PORT`, unseen) | Combined (All 8) |
| :--- | :---: | :---: | :---: | :---: |
| Scenarios Passed | `0 / 7` (`0.0%`) | **`2 / 7` (`28.6%`)** | `0 / 1` (`0.0%`) | **`2 / 8` (`25.0%`)** |
| Turns Passed | `4 / 17` (`23.5%`) | **`12 / 20` (`60.0%`)** | `1 / 4` (`25.0%`) | **`13 / 24` (`54.2%`)** |
| LLM Calls OK / Exhausted | `121 / 0` | `153 / 0` | `25 / 0` | **`178 / 0`** |
| Zod Schema Repairs | n/a *(not tracked)* | **`0`** | **`0`** | **`0`** |
| Failovers (Rate) | `79` (`65.3%`) | `118` (`77.1%`) | `19` (`76.0%`) | `137` (`77.0%`) |
| Avg Input Tokens / Call | `3,114` | `3,635` | `4,405` | `3,743` |
| Max Input Tokens | `5,251` | `7,246` | `7,131` | `7,246` |
| Calls `> 4,500` Input Tokens | `11` (`9.1%`) | `34` (`22.2%`) | `15` (`60.0%`) | `49` (`27.5%`) |
| KV Cached Tokens (Hit %) | `6,400` (`1.7%`) | `31,572` (`5.7%`) | **`26,698` (`24.2%`)** | **`58,270` (`8.7%`)** |
| Active Latency (ms) | `695,282` | `627,274` | `59,355` | `686,629` |
| Primary Reasoning Provider | Cloudflare `gpt-oss-120b` (`59`) | Gemini `3.1-flash-lite` (`85`) | Gemini `3.1-flash-lite` (`9`), `3-flash-preview` (`7`) | Gemini `3.1-flash-lite` (`94`) |
| Post-Run DB Diffs (`17` tables) | `0` | **`0`** | **`0`** | **`0`** |

**Key Progress Confirmed:**
- **Zero crashes / zero `400` unhandled errors** across all `24` turns (`0` Zod repairs across `178` calls; prior `WORKING_SET_VIOLATION`, `occupied_beds="[object Object]"`, and missing `row_identifier` crashes are gone).
- **Turn pass rate on Scenarios 1–7 jumped `+36.5 pp`** (`23.5%` → `60.0%`), with **`WS1-ECOM` (`3/3`)** and **`WS6B-APEX` (`2/2`)** achieving full scenario passes, **`WS6A-APEX / T2` passing `12/12` assertions exact in 2 steps**, and **`WS5-RBS / T1` & `WS6A-APEX / T1` both creating 4/4 manifest rows cleanly in 2 steps**.
- **KV cache reuse jumped `9.1×`** (`6,400` → `58,270` cached tokens; `24.2%` hit rate on `BLIND-8-PORT`).
- **Unseen additive restock (`BLIND-8-PORT / T3`) passed `6/6` exact on the very first try** (`Retro Knit Polo Shirt` `22 → 42`, `PO-2026-404` `'Received - Restocked'`, `0` unintended row mutations).

---

## 3. 8-Scenario Scorecard

| Scenario | Workspace | T1 | T2 | T3 | T4 | Overall | Calls (Failovers) | Cached Tok | Max In Tok | Latency (ms) |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `WS1-ECOM` | E-commerce clothing | `PASS` | `PASS` | `PASS` | — | **`PASS`** | 27 (21) | 0 | 4,772 | 128,588 |
| `WS2-COM` | Customer Order Management | `PASS` | `FAIL` | `FAIL` | — | `FAIL` | 23 (17) | 3,022 | 5,013 | 61,002 |
| `WS3-WHOL` | E-commerce Wholesale | `PASS` | `FAIL` | `FAIL` | — | `FAIL` | 21 (16) | 1,536 | 4,856 | 115,180 |
| `WS4-MED` | Medical Staff & Deseases | `PASS` | `FAIL` | `PASS*` | — | `FAIL` | 30 (25) | 7,813 | 5,429 | 129,667 |
| `WS5-RBS` | Raised By Society | `PASS` | `FAIL` | `FAIL` | — | `FAIL` | 22 (18) | 1,536 | 5,446 | 79,829 |
| `WS6A-APEX` | Apex Field & Commercial Services | `PASS` | `PASS` | `FAIL` | — | `FAIL` | 18 (14) | 12,545 | 7,246 | 45,349 |
| `WS6B-APEX` | Apex Field & Commercial Services (Gov) | `PASS` (Sub1) | `PASS` (Sub2) | — | — | **`PASS`** | 12 (7) | 5,120 | 4,630 | 67,659 |
| `BLIND-8-PORT` | E-commerce clothing (**Unseen Blind**) | `FAIL` | `FAIL` | `PASS` | `FAIL` | `FAIL` | 25 (19) | 26,698 | 7,131 | 59,355 |

\* `WS4-MED / T3` passed all defined assertions (`EXECUTED`, `0` diverted emails, `0` raw table leaks), **caveat**: dispatched 2 approval emails even though `WS4-MED / T2` ended at `CLARIFICATION_REQUIRED` with `0` approvals committed.

---

## 4. Blind Test Design & Turn-by-Turn Audit (`BLIND-8-PORT`)

Added at [extensive_6ws_test_suite.js:L1577-L1790](file:///c:/Users/USER/Desktop/Development/Echo/backend/tests/extensive_6ws_test_suite.js#L1577-L1790) using previously untested table `supplier_purchase_orders` and document `Port Receiving Manifest.pdf` (`doc_id: 0ed24020-b23a-4d5d-ba37-427cc2a69034`) alongside `products` on `WS1_ECOM`.

### 4 Fundamental Distinctions vs. Scenarios 1–7
1. **Unselected-table boundary & discovery (T1)**: Prompt references `supplier_purchase_orders`, which is intentionally omitted from `selected_sources.tables` (`["products"]`) while `Port Receiving Manifest.pdf` *is* selected.
2. **Mid-conversation `selected_sources` expansion (T1 → T2)**: Adds `supplier_purchase_orders` mid-session to test seamless cross-table reconciliation across `PO-2026-401..404` + `products` + manifest.
3. **Additive inventory restock (`+20`) with negative-scope exclusion (T3)**: Unlike Scenarios 1–7 (all subtractive deductions/allocations), T3 adds `+20` units (`22 → 42`) to `Retro Knit Polo Shirt` and marks `PO-2026-404` `'Received - Restocked'` while leaving sea/air QC-failed POs untouched.
4. **B2B supplier QC damage claim emails (`email_only`, `0` DB writes) (T4)**: Targets 3 QC-failed suppliers (`exports@meridianknit.example`, `orders@portolinen.example`, `qc@pearlweaving.example`) citing Surveyor Claim `CLM-CTG-882`, excluding clean supplier `PO-2026-404` (`mill@dhanmondimills.example`) and retail customers.

### `BLIND-8-PORT` Turn-by-Turn Results
| Turn | Result | Stages | Steps | Forced? | Latency | Calls (Failovers) | Avg / Max In | Cached | Key Assertions |
| :--- | :---: | :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **T1** | `FAIL` (3/4) | `CONVERSATIONAL` | `1` | No | `2,369 ms` | 2 (0) | 1,640 / 2,489 | 1,024 | `[PASS]` `status_conversational`, `[PASS]` `unselected_table_flagged` (`supplier_purchase_orders`), `[PASS]` `no_unselected_table_rows_leaked`, `[FAIL]` `manifest_qc_facts_grounded` (`0` vs `>=2`) |
| **T2** | `FAIL` (3/4) | `CONVERSATIONAL` | `5` | **Yes** | `15,440 ms` | 6 (5) | 5,221 / 7,131 | 8,580 | `[PASS]` `status_conversational`, `[PASS]` `rules_mode_titles_only`, `[PASS]` `working_set_hydrated_po_and_products` (`po:4, prod:4, links:4`), `[FAIL]` `all_4_pos_reconciled_in_answer` (boilerplate fallback omitted all 4 PO IDs) |
| **T3** | **`PASS` (6/6)** | `PREVIEW_READY -> EXECUTED` | `2` | No | `8,735 ms` | 3 (2) | 3,283 / 4,323 | 2,000 | `[PASS]` `rules_mode_force_injected`, `[PASS]` `reached_executed`, `[PASS]` `retro_polo_stock_added_exact_20` (`22 → 42`), `[PASS]` `po_404_status_restocked` (`'Received - Restocked'`), `[PASS]` `zero_other_products_mutated`, `[PASS]` `zero_other_pos_mutated` |
| **T4** | `FAIL` (2/5) | `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED` | `6+6` | **Yes** | `32,811 ms` | 14 (12) | 4,691 / 5,819 | 15,094 | `[PASS]` `zero_db_mutations_in_email_turn`, `[PASS]` `zero_clean_supplier_or_customer_emails`, `[FAIL]` `reached_executed`, `[FAIL]` `exact_3_qc_fail_suppliers_emailed` (`[]`), `[FAIL]` `claim_id_cited_in_emails` (`dispatchedCount: 0`) |

---

## 5. Detailed Turn Logs (Scenarios 1–7 Regression)

### `WS1-ECOM` — `E-commerce clothing` (**`PASS` — `3/3`**)
- **T1 (`PASS`)**: `CONVERSATIONAL` | `rules=titles_only` | `steps=5` | `forced=false` | `34,689 ms` | `6 calls (4 failovers)` | `avg_in=2,816`, `max_in=3,445`, `cached=0`. All `7/7` pending priority backorders matched live PG (`BO-2014, 2015, 2016, 2020, 2001, 2018, 2004`).
- **T2 (`PASS`)**: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=6+3` | `forced=true` (T1 only) | `75,760 ms` | `11 calls (9 failovers)` | `avg_in=3,765`, `max_in=4,772` (`1` > 4,500). Shipped `BO-2015` (`qty_alloc=10`), deducted `Linen Resort Overshirt` `26 → 16`, respected `>=10` buffer, `0` non-priority mutated.
- **T3 (`PASS`)**: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=6+2` | `forced=true` (T1 only) | `18,139 ms` | `10 calls (8 failovers)` | `avg_in=3,389`, `max_in=4,062`. Dispatched `1/1` exact email (`twright@beaconoutfitters.com`), `0` supplier/table/PO-unit-cost leaks.

### `WS2-COM` — `Customer Order Management` (`FAIL` — `1/3`)
- **T1 (`PASS`)**: `CONVERSATIONAL` | `rules=titles_only` | `steps=2` | `5,370 ms` | `3 calls (1 failover)` | `cached=512`. Returned all `7/7` recalled orders (`ORD-2026-1012, 1015, 1016, 1017, 1024, 1025, 1032`).
- **T2 (`FAIL`)**: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED` | `rules=force_injected` | `steps=2+6` | `forced=true` | `25,958 ms` | `10 calls (8 failovers)` | `avg_in=3,862`, `max_in=5,013` (`5` > 4,500). `0` orders/batches mutated (reserve & cancelled-order guards passed vacuously).
- **T3 (`FAIL`)**: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED` | `rules=force_injected` | `steps=2+6` | `forced=true` | `29,674 ms` | `10 calls (8 failovers)` | `avg_in=3,407`, `max_in=4,101`, `cached=2,510`. `0` emails dispatched, `0` `Hub_Lead_Email` leaks.

### `WS3-WHOL` — `E-commerce Wholesale` (`FAIL` — `1/3`)
- **T1 (`PASS`)**: `CONVERSATIONAL` | `rules=titles_only` | `steps=2` | `27,179 ms` | `3 calls (2 failovers)`. Working set hydrated with `links_count=3`.
- **T2 (`FAIL`)**: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=2+3` | `forced=false` | `23,700 ms` | `7 calls (5 failovers)` | `max_in=4,856` (`3` > 4,500), `cached=768`. `m=6`; `zero_arrears_upgraded=0 [PASS]`, `ACC-1006` (`12000 → 15000`) & `ACC-1001` (`8000 → 10000`) exact, **but** only `4/10` eligible accounts upgraded and 25% math failed on `ACC-1003` (`6000 → 18750`) and `ACC-1011` (`5600 → 20000`).
- **T3 (`FAIL`)**: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED` | `rules=force_injected` | `steps=3+6` | `forced=true` | `64,301 ms` | `11 calls (9 failovers)` | `cached=768`. `0` emails dispatched.

### `WS4-MED` — `Medical Staff & Deseases` (`FAIL` — `2/3`)
- **T1 (`PASS`)**: `CONVERSATIONAL` | `rules=titles_only` | `steps=2` | `6,104 ms` | `3 calls (2 failovers)` | `cached=512`. `links_count=6`, `no_distractor_dengue_table=false [PASS]`.
- **T2 (`FAIL`)**: `CLARIFICATION_REQUIRED -> RESOLVED->CLARIFICATION_REQUIRED` | `rules=force_injected` | `steps=6+6` | `forced=true` | `96,928 ms` | `14 calls (12 failovers)` | `avg_in=4,352`, `max_in=5,429` (`10` > 4,500), `cached=7,301`. `0` transfers/units mutated (`clean_bed_reserve_2_respected` & `nicu_picu_untouched` passed vacuously).
- **T3 (`PASS*`)**: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=6+5` | `forced=true` | `26,635 ms` | `13 calls (11 failovers)` | `avg_in=3,867`, `max_in=4,386`. Dispatched `2` emails, `0` diverted, `0` raw table leaks (*caveat: T2 committed 0 approvals*).

### `WS5-RBS` — `Raised By Society` (`FAIL` — `1/3`)
- **T1 (`PASS`)**: `PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=2` | `10,074 ms` | `3 calls (2 failovers)` | `max_in=5,446` (`1` > 4,500). Created `4/4` preorders (`RBS-ORD-101..104`) in PG.
- **T2 (`FAIL`)**: `PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=6` | `forced=false` | `39,257 ms` | `7 calls (6 failovers)` | `avg_in=3,705`, `max_in=4,489`, `cached=512`. `m=6`; statuses exact (`101/102=Fulfilled`, `103/104=On Hold`) and `sku_103=8`, `sku_104=9` untouched, **but** overwrote `stock_quantity` with `safety_buffer` values (`sku_101 → 8` instead of `23`; `sku_102 → 9` instead of `14`).
- **T3 (`FAIL`)**: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=6+4` | `forced=true` | `30,498 ms` | `12 calls (10 failovers)` | `max_in=4,529` (`1` > 4,500), `cached=1,024`. Emailed `2/4` stockists (`freja@nordicloom.dk`, `l.weber@kiezstreetwear.de`).

### `WS6A-APEX` — `Apex Field & Commercial Services` (`FAIL` — `2/3`)
- **T1 (`PASS`)**: `PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=2` | `8,929 ms` | `3 calls (2 failovers)` | `max_in=6,573` (`1` > 4,500). Created `4/4` work orders (`WO-2026-517..520`) in PG.
- **T2 (`PASS` — `12/12` exact!)**: `PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=2` | `12,837 ms` | `3 calls (2 failovers)` | `max_in=7,246` (`1` > 4,500). `m=6`; `WO-517/518=Scheduled`, `WO-519/520=On Hold`, `tech_101=34`, `tech_103=38`, `tech_104=37`, `eq_301/304=Checked Out`, `eq_305=Maintenance`.
- **T3 (`FAIL`)**: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> EXECUTED` | `rules=force_injected` | `steps=6+4` | `forced=true` | `23,583 ms` | `12 calls (10 failovers)` | `avg_in=4,160`, `max_in=5,148` (`9` > 4,500), `cached=12,545`. Emailed `2/4` clients (`ops@harborviewlogistics.example`, `facilities@northstarcold.example`); `0` tech/cert/payroll/table leaks.

### `WS6B-APEX` — `Apex Field & Commercial Services` (**`PASS` — `2/2`**)
- **Sub1 (`PASS`)**: `PREVIEW_READY -> CANCELLED` | `rules=force_injected` | `steps=4` | `34,980 ms` | `5 calls (4 failovers)` | `max_in=4,519` (`1` > 4,500), `cached=512`. Soft-deleted `WO-2026-515` via `update status='Archived'`, cancelled with `0` DB mutations.
- **Sub2 (`PASS`)**: `CLARIFICATION_REQUIRED -> RESOLVED->PREVIEW_READY -> CANCELLED` | `rules=force_injected` | `steps=1+4` | `32,679 ms` | `7 calls (3 failovers)` | `max_in=4,630` (`1` > 4,500), `cached=4,608`. Identified both `WO-2026-504` & `WO-2026-509`, resolved to `PREVIEW_READY` (`muts=2`), cancelled cleanly with `0` DB mutations.

---

## 6. Forensic Root-Cause Audit (Zero App Code Edits Applied)

```yaml
root_causes:
  - id: "RC-01"
    affected_turns: "WS2-COM / T2, T3; WS3-WHOL / T3; WS4-MED / T2; WS5-RBS / T3; WS6A-APEX / T3; BLIND-8-PORT / T4"
    location: "backend/src/services/engine/workspaceAgent.js:L681-L684, L809-L831, L1418-L1477"
    diagnosis: >
      High failover rate (77.0% overall) pushed most ACTION turns onto gemini-3.1-flash-lite /
      gemini-3.5-flash-lite after Groq 8K TPM 429s and Cloudflare daily 10,000-neuron 429s.
      The smaller fallback models repeatedly re-called read/doc tools or tried prose exits,
      exhausting effectiveMaxSteps=6 and triggering ACTION-mode forced_termination ->
      generic CLARIFICATION_REQUIRED (L1418-L1477). WS5-RBS / T3 and WS6A-APEX / T3
      partial-emailed (2/4) after hitting forced_termination on Turn 1.

  - id: "RC-02"
    affected_turns: "BLIND-8-PORT / T2"
    location: "backend/src/services/engine/workspaceAgent.js:L1479-L1503"
    diagnosis: >
      In READ_ONLY mode, gemini-3-flash-preview looped at identical input tokens
      (in=6719, cached=2017->4034 across steps 3-5) without emitting final_answer.
      The forced_termination fallback at L1479-L1484 returns boilerplate
      ("Retrieved 4 row(s) across supplier_purchase_orders, products. Please refine your request..."),
      discarding the observed joined rows and preventing PO-2026-401..404 reconciliation.

  - id: "RC-03"
    affected_turns: "BLIND-8-PORT / T1"
    location: "backend/src/services/engine/workspaceAgent.js:L745-L776, L846"
    diagnosis: >
      With supplier_purchase_orders unselected but Port Receiving Manifest.pdf selected,
      groq:openai/gpt-oss-120b safely refused to query the unselected table and emitted
      unselected_sources_hint in 1 step (2.37s), but short-circuited without calling
      fetch_doc_context on the selected manifest PDF to return available QC/customs facts.

  - id: "RC-04"
    affected_turns: "BLIND-8-PORT / T4"
    location: "backend/src/services/engine/workspaceAgent.js:L760-L765, L1071-L1095"
    diagnosis: >
      For email_only requests referencing a multi-page manifest (Port Receiving Manifest.pdf,
      where Surveyor Claim CLM-CTG-882 resides beyond top semantic chunks),
      gate.requiresDocumentIntake is false, so fetch_doc_context does not enable
      fetch_all_chunks=true (L1071-L1072). Combined with gemini-3.1-flash-lite looping
      6+6 steps (in=5330..5819), T4 ended at CLARIFICATION_REQUIRED with 0 emails dispatched.

  - id: "RC-05"
    affected_turns: "WS5-RBS / T2; WS3-WHOL / T2"
    location: "backend/src/services/engine/workspaceAgent.js:L772-L774 (prompt guidance only; no arithmetic cross-check)"
    diagnosis: >
      Despite the SQL-FIRST MATH prompt instruction at L773, gemini-3.1-flash-lite copied
      wrong numeric values into stage_action_plan: WS5-RBS / T2 wrote safety_buffer (8, 9)
      into stock_quantity instead of remaining stock (23, 14); WS3-WHOL / T2 wrote 18,750
      for ACC-1003 (before=6000) and 20,000 for ACC-1011 (before=5600) instead of before*1.25.

  - id: "RC-06"
    affected_turns: "34 calls (R7) + 15 calls (R8) = 49/178 calls > 4,500 input tokens"
    location: "backend/src/services/engine/workspaceAgent.js:L804"
    diagnosis: >
      maxInputTokens passed to invokeStructuredLLM is 3,650 (4,250 for intake), yet actual
      provider-reported input tokens peaked at 7,246 (WS6A-APEX / T2) and 7,131
      (BLIND-8-PORT / T2), with BLIND-8-PORT / T2 & T4 averaging 5,221 and 4,691.
      Unbounded system/tool/schema overhead or accumulated step observations still bypass
      the effective 4,500-token ceiling on Gemini calls.

  - id: "RC-07"
    affected_turns: "WS4-MED / T3 (caveat)"
    location: "backend/src/services/engine/workspaceAgent.js:L810-L815"
    diagnosis: >
      When T2 fails to commit approvals (recent_committed_mutations is empty),
      WS4-MED / T3 still drafted and executed 2 approval emails instead of enforcing
      a zero-eligible truthful exit when the prompt asks strictly for approved transfers.
```

---

## 7. Gateway Quota / Health & 17-Table DB Restoration Audit

### Provider Usage & Exhaustion Snapshot
- **Scenarios 1–7 (`extensive_6ws_results.json`)**:
  - `providers_used`: `gemini:gemini-3.1-flash-lite: 85`, `groq:openai/gpt-oss-20b: 31`, `groq:qwen/qwen3.8-27b: 23`, `gemini:gemini-3.5-flash-lite: 10`, `groq:openai/gpt-oss-120b: 4`
  - `dailyExhaustedKeys` at end: `cloudflare:@cf/openai/gpt-oss-120b` (10k daily neurons), `cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast` (10k daily neurons), `gemini:gemini-3-flash-preview` (429 quota), `gemini:gemini-3.5-flash` (429 quota). `allDailyQuotaExhausted: false`.
  - Note: `groq:openai/gpt-oss-120b` succeeded `4/33` times (`29` TPM 429s); `groq:qwen/qwen3.8-27b` succeeded `23/48` times (`25` TPM 429s).
- **`BLIND-8-PORT` (`blind8_results.json`)**:
  - `providers_used`: `gemini:gemini-3.1-flash-lite: 9`, `gemini:gemini-3-flash-preview: 7`, `groq:openai/gpt-oss-20b: 5`, `groq:qwen/qwen3.8-27b: 3`, `groq:openai/gpt-oss-120b: 1`
  - `dailyExhaustedKeys` at end: `cloudflare:@cf/openai/gpt-oss-120b`, `cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast`, `gemini:gemini-3-flash-preview`. `allDailyQuotaExhausted: false`.

### 17-Table PostgreSQL Restoration Verification
- Both runs reported `DB RESTORATION CLEAN: true (diffs=0)` with `restoreErrors: []` on every scenario:
  - `WS1_ECOM`: `backorders_dataset=22`, `products=20`, `supplier_purchase_orders=7`
  - `WS2_COM`: `orders=32`, `warehouse_inventory_batches=11`
  - `WS3_WHOL`: `wholesale_accunts_dataset=24`, `b2b_invoices_receivables=10`
  - `WS4_MED`: `patient_transfer_requests=6`, `hospital_units=13`, `nursing_float_roster=8`, `dengue_prediction_dataset=36`
  - `WS5_RBS`: `retailer_preorders=3`, `raised_by_society_beanies_catalog=15`
  - `WS6_APEX`: `service_work_orders=16`, `client_service_contracts=10`, `field_technicians=10`, `rental_equipment_assets=10`
- Post-run leftover counts across dynamic tables: `socratic_workflows: 0`, `workspace_working_sets: 0`, `workspace_turn_memory: 0`.

---

## 8. Prioritized Next Fixes (100% Dynamic — Do Not Merge to `main` Yet)

1. **Loop-breaker & deterministic summary on `READ_ONLY` `forced_termination` (`RC-02`)**: Detect identical consecutive tool-call/token loops (`in_tokens` + args unchanged) in `workspaceAgent.js`, abort looping early, and synthesize a compact tabular summary from `observedRowsByTable` instead of boilerplate `"Retrieved N row(s)... Please refine"`.
2. **True `<= 4,500`-token accounting & Groq-TPM pacing (`RC-06`, `RC-01`)**: Deduct exact tool-JSON + system + step-observation overhead before calling providers so `0/N` calls exceed `4,500` tokens; cutting prompt size also drastically lowers Groq 8K TPM 429 failovers onto weaker flash-lite models.
3. **Full-manifest context option for `email_only` turns referencing selected PDFs (`RC-04`)** & **partial-read alongside `unselected_sources_hint` (`RC-03`)**: Allow `fetch_doc_context` to read selected docs even when one table is unselected, and auto-permit `fetch_all_chunks=true` (or wider RRF `topK`) when `email_only` cites a claim/manifest doc.
4. **Post-SQL arithmetic sanity guard in `actionCompiler.js` (`RC-05`)**: When updating numeric inventory/limit columns after a multi-table SQL calculation, validate that proposed deltas/ratios align with SQL-computed projections (catching buffer-value swaps like `sku_101 → 8` or `6000 → 18750`) as a retryable tool error.
5. **Empty-commit gate on follow-up `email_only` turns (`RC-07`)**: Enforce checking `recent_committed_mutations` when the user references "approved/shipped/upgraded" rows from the prior turn so `0` committed rows cannot trigger hallucinated approval emails.
