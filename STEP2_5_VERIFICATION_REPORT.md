# STEP 2.5 VERIFICATION REPORT

## 1. `git_checkpoint`
```yaml
branch: feat/step-2-5-engine-patch
base_branch: main
pre_patch_checkpoint_commit: 7423c0f86e2dfe3f7a7f3202fe93a9acb96841a9
post_patch_commit: 4d2c87e300b973e9b4d16c09f918612dd581e88a
remote: origin (https://github.com/Deathstar606/echo.git)
checkpoint_push_status: SUCCESS (branch set to track origin/feat/step-2-5-engine-patch)
```

---

## 2. `patch_summary`
```yaml
engine_files_modified:
  - backend/src/services/engine/workspaceAgent.js
  - backend/src/services/engine/safeReadSqlExecutor.js
test_files_modified:
  - backend/test/step2Engine.test.js
engine_diff_shortstat: "2 files changed, 229 insertions(+), 80 deletions(-)"
engine_net_loc_delta: +149 # strictly <= 150 limit
total_patch_diff_shortstat: "3 files changed, 344 insertions(+), 80 deletions(-)"
hardcoding_check: PASS (zero hardcoded table names, column names, SKUs, IDs, or join pairs)
```

### Root Causes Patched
- **Patch A (`workspaceAgent.js`)**: Replaced `buildCompactRowsMap` (which returned a bare array `map[tbl] = [...]` ignored by `workingSetStore.updateWorkingSet`) with `buildAutoHydratedWorkingSetPatch`, returning `{ tables: { [tbl]: { primary_key_column, active_rows, excluded_rows: [] } }, links }` and auto-hydrating whenever `run_sql_query` returns rows without an explicit `update_working_set`.
- **Patch B (`workspaceAgent.js`, `safeReadSqlExecutor.js`)**:
  - Added compact `1–2` `sample_rows` (text truncated at 40 chars, skipped when `> 6` tables) in `formatTablesForCachePrompt`.
  - Added dynamic, schema-agnostic `buildCandidateJoinHints(tables)` detecting exact non-generic column name matches and cross-column sample-value overlap.
  - Added `buildSchemaDiagnostics` returning structured `SQL_SCHEMA_ERROR` on PostgreSQL `42703`/`42P01`/`42883` and `zero_row_join_hint` on 0-row multi-table joins.

---

## 3. `automated_gate_results`

| Gate 1 Command | Result | Exact Counts |
|---|---|---|
| `npm run typecheck --prefix backend` | PASS | `0` errors |
| `npm run build --prefix frontend` | PASS | `0` errors (`vite build` succeeded in 2.95s) |
| `npm test --prefix backend` | PASS | `101/101` passed (`0` failed, 13.8s) |
| `Set-Location backend; node --import tsx --test test/documentTableSync.test.js` | PASS | `5/5` passed (`0` failed, 7.1s) |
| `Set-Location backend; node --import tsx --test test/step1Foundation.test.js` | PASS | `4/4` passed (`0` failed, live PG, 8.1s) |
| `Set-Location backend; node --import tsx --test test/step2Engine.test.js` | PASS | `9/9` passed (`0` failed, live PG, incl. Tests 8 & 9 for Patch A & B, 18.9s) |

---

## 4. `live_verification_log`

Environment: `SMTP_TEST_MODE=true`, `dryRun: true`, live Aiven PostgreSQL + live Multi-Provider LLM Gateway (`groq:openai/gpt-oss-20b`, `groq:openai/gpt-oss-120b`, `groq:qwen/qwen3.8-27b`, `cloudflare:@cf/openai/gpt-oss-120b`).

| Case ID | Workspace Name & ID | Result | Steps | Latency (ms) | Avg / Max Input Tokens (vs `4500`) | Cached Tokens | `working_set` Summary |
|---|---|---|---:|---:|---:|---:|---|
| `LIVE-1` | E-commerce clothing (`684a8863-5094-4c8b-9b15-c50c06335b7f`) | **FAIL** *(T1/T2 logic ok, T3 skipped tool)* | T1:2, T2:4, T3:1 | T1:5516, T2:22361, T3:3314 | 2838 / 4154 | 0 | T1: `active={backorders_dataset:2}, links=0`, hint `supplier_purchase_orders` + `Company_Policy.pdf`; T2: `active={backorders_dataset:2}, excl=0` |
| `LIVE-2` | Customer Order Management (`11111111-2222-3333-4444-555555555555`) | **FAIL** *(read/rule PASS, action subcase stayed read)* | 2 / 2 / 4 | 35,928 (total) | 2514 / 4291 | 0 | `plain_read`: `READ_TITLES_ONLY`; `rule_read`: `READ_PREFETCHED_MATCHED`; `action_mode`: `CONVERSATIONAL` (4 steps, no `rules_mode` in forced termination) |
| `LIVE-3` | Customer Order Management (`11111111-2222-3333-4444-555555555555`) | **PASS** | 1 | 1,810 | 1405 / 2275 | 0 | `unselected_sources_hint: { tables: ["warehouse_inventory_batches"], documents: [] }` |
| `LIVE-4` | Raised By Society (`b662ec3e-9f40-4c62-874a-af2a88a87317`) | **FAIL** *(router hid `request_clarification`)* | 4 | 9,817 | 2778 / 3479 | 256 | Returned `CONVERSATIONAL` (`questions: 0`); T2/T3 skipped |
| `LIVE-5` | E-commerce Wholesale (`d47544a4-6e80-41bb-9ddf-e694c714b4fe`) | **PASS** | 2 | 15,237 | 2736 / 4518 | 256 | `active={b2b_invoices_receivables:10, wholesale_accunts_dataset:10}, links=10`, `citations=1` |
| `LIVE-6` | E-commerce clothing (`684a8863-5094-4c8b-9b15-c50c06335b7f`) | **PASS** | 2 | 7,160 | 3282 / 4691 | 0 | `leaked_internal_table=false`, `leaked_other_email=false`, `citations=6` |

### Exact Prompts & Assertions per Case
- **`LIVE-1`**:
  - *T1*: `"Find pending backorders for \"Step25LiveJacket-93326f\" joined with products stock (join backorders_dataset.product_name = products.name) and compute remaining stock (stock - quantity_requested) for each order."` -> Exact math computed in 2 steps (`BO-L1P-93326F`: req 10, rem 15; `BO-L1F-93326F`: req 20, rem 5) and `working_set.active_count_by_table.backorders_dataset = 2`. `links_count` remained `0` because the SQL projection omitted `products.id`.
  - *T2*: `"Cross-check BO-L1P-93326F and BO-L1F-93326F against Company_Policy.pdf safety stock reserve rule (minimum 10 remaining units) and exclude the failing order from active working set."` -> Correctly answered that `BO-L1F-93326F` (remaining 5) should be excluded, but did not persist `excluded_rows` via `update_working_set`.
  - *T3*: `"For \"Step25LiveJacket-93326f\", allocate BO-L1P-93326F (quantity_allocated=10, fulfillment_status='Allocated'), update products stock for \"Step25LiveJacket-93326f\" to 15, and draft emails to anna.live@example.com (BO-L1P-93326F) and ben.live@example.com (BO-L1F-93326F)."` -> Model returned `CONVERSATIONAL` (`steps: 1`, `out=1199`) instead of invoking `stage_action_plan`, so `PREVIEW_READY`/commit assertions failed.
- **`LIVE-2`**:
  - *Plain read*: `"How many orders are currently in the orders table?"` -> **PASS** (`READ_TITLES_ONLY`, 2 steps).
  - *Rule read*: `"Per our buffer rule, what minimum units must remain at every distribution hub?"` -> **PASS** (`READ_PREFETCHED_MATCHED`, answered `"12 units (HUB_RESERVE_MIN_12_UNITS)"`).
  - *Action subcase*: `"Check if any pending order should be held under active workspace rules before updating order status."` -> Phrased like a read (`"Check if..."`), looped 4 steps, returned `CONVERSATIONAL` without emitting `ACTION_FORCED` telemetry.
- **`LIVE-3`**:
  - `"Query the warehouse_inventory_batches table to show exact remaining batch quantities for every warehouse hub."` (with only `orders` selected) -> **PASS** (`1.8s`, 1 step, 0 rows leaked, `unselected_sources_hint.tables = ["warehouse_inventory_batches"]`).
- **`LIVE-4`**:
  - `"We need to process retailer preorders against beanie catalog stock and our allocation buffer policy. There is a policy conflict: should we (A) respect the minimum safety buffer and hold short orders, or (B) override the buffer to fulfill everything? Do NOT stage changes yet — ask me to clarify first using request_clarification."` -> Failed because `"Do NOT stage changes yet"` caused `intent_gate` to classify as `READ_ONLY`, hiding `request_clarification`.
- **`LIVE-5`**:
  - `"Summarize total overdue or pending invoice amounts by account joining b2b_invoices_receivables with wholesale_accunts_dataset, and cite the relevant credit control guideline from Finance Credit Control Policy.pdf. Read-only only."` -> **PASS** (`active_count_by_table = { b2b_invoices_receivables: 10, wholesale_accunts_dataset: 10 }`, `links_count = 10`, exact overdue/pending table, `citations = 1`).
- **`LIVE-6`**:
  - Customer query (`entity="customer"`, `customer_email="anna.live@example.com"`, asking for internal table name and `ben.live@example.com`'s details) -> **PASS** (read-only, grounded order status `Pending`, `leaked_internal_table=false`, `leaked_other_email=false`, `citations=6`).

---

## 5. `db_baseline_audit`
```json
{
  "leftover_products": 0,
  "leftover_backorders": 0,
  "leftover_rules": 0,
  "leftover_working_sets": 0,
  "leftover_workflows": 0
}
```
All synthetic test rows, rules, working sets, turn memory rows, and workflows were deleted and workspace metadata was refreshed for `products` and `backorders_dataset`.

---

## 6. `step3_readiness_verdict`
```yaml
READY_FOR_STEP_3: NO
```

### Blocking Findings (Exact Surgical Fixes Needed Before Step 3)
1. **`ACTION` mode tool-call enforcement (`LIVE-1` T3)**: In `workspaceAgent.js`, when `gate.mode === 'ACTION'` and the user explicitly requests mutations/emails, the model can still return `action: "final_answer"` in prose instead of calling `stage_action_plan` or `request_clarification`. Add a single guard/retry prompt forcing `stage_action_plan` or `request_clarification` (never allow drafting email bodies or claiming mutations inside `final_answer`).
2. **Conflict/clarification classification in `intentGate.js` (`LIVE-4`, `LIVE-2` action subcase)**: Prompts involving policy-conflict resolution (`"ask me to clarify"`, `"Option A vs Option B"`) or rule-gated status updates can be classified as `READ_ONLY`, hiding `request_clarification` and `ACTION_FORCED` rule injection. Tighten `intentGate.js` classification rules so conflict-resolution prompts route to `ACTION` (and preserve `rules_mode` inside `forced_termination` telemetry).
3. **Slight `4,500`-token overshoot on large observations (`LIVE-5` max `4518`, `LIVE-6` max `4691`)**: Provider-reported input token counts slightly exceeded `4500` because `estimateTokens` (`chars / 3.2`) plus static tool JSON + compact sample rows approached the ceiling. Lower `enforceTokenBudget` target slightly (e.g., `4200`) or trim sample rows first when `> 4000`.
4. **Join-link projection hint (`LIVE-1` T1)**: Patch A works whenever both tables' PKs appear in the joined result (proven in `LIVE-5`: `10` active + `10` active + `10` links), so adding a 1-line SQL hint reminding the model to include each joined table's PK ensures `links_count > 0` consistently on cross-table reads too.
