# STEP 2.6 VERIFICATION REPORT

## 1. `git_checkpoint`
```yaml
branch: feat/step-2-6-blocker-fixes
base_branch: feat/step-2-5-engine-patch
pre_patch_checkpoint_commit: 592fcf7b5fa1eee044768a43a969fcf466cbc3f6
post_patch_commit: 24f6adf2c735fb11269e427ee52c5bbb94114796
remote: origin (https://github.com/Deathstar606/echo.git)
checkpoint_push_status: SUCCESS (branch tracks origin/feat/step-2-6-blocker-fixes)
```

---

## 2. `patch_summary`
```yaml
modified_files:
  - backend/src/services/engine/intentGate.js
  - backend/src/services/engine/workspaceAgent.js
  - backend/src/services/engine/workingSetStore.js
  - backend/src/services/llm/tokenBudgetService.js
  - backend/test/step2Engine.test.js
engine_and_llm_diff_shortstat: "4 files changed, 201 insertions(+), 27 deletions(-)"
engine_and_llm_net_loc_delta: +174 # strictly <= 200 limit
total_patch_diff_shortstat: "5 files changed, 383 insertions(+), 31 deletions(-)"
hardcoding_check: PASS (zero hardcoded table names, column names, SKUs, IDs, workspace UUIDs, or policy titles)
```

### Blockers Addressed
1. **Blocker 1 (`workspaceAgent.js`)**: Added premature prose guard in `mode === 'ACTION'` (pushes `ACTION_MODE_REQUIRED_TOOL` when `step < MAX_STEPS`; falls through to `CLARIFICATION_REQUIRED` on `MAX_STEPS`), attached `telemetry.rules_mode` unconditionally on all return branches, and added working-set narrowing prompt guidance.
2. **Blocker 2 (`intentGate.js`, `workspaceAgent.js`)**: Added `prefers_clarification` schema field + domain-agnostic conflict/deferral governance guard routing policy-conflict prompts to `mode: 'ACTION'`, standardized `rules_mode` to `'titles_only' | 'on_demand_fetched' | 'force_injected'`, and set `prefersClarification: false` inside Turn 2's `forcedGate`.
3. **Blocker 3 (`workspaceAgent.js`, `tokenBudgetService.js`)**: Split `table_samples` out of protected `table_metadata` into an unprotected `kind: 'table_samples'` block, added Stage 0 priority trimming above `Math.min(limit, 3900)`, and lowered `maxInputTokens` to `4150`.
4. **Blocker 4 (`workspaceAgent.js`, `workingSetStore.js`)**: Added 1-line SQL PK projection/aliasing rule, upgraded `pickTableRowId` for aliased PKs + unique identifier column fallbacks, and normalized object-typed `row_identifier` values inside `validateMutationsAgainstWorkingSet`.

---

## 3. `automated_gate_results`

| Gate 1 Command | Result | Exact Counts |
|---|---|---|
| `npm run typecheck --prefix backend` | PASS | `0` errors |
| `npm run build --prefix frontend` | PASS | `0` errors (`vite build` in 2.96s) |
| `npm test --prefix backend` | PASS | `101/101` passed (`0` failed, 7.4s) |
| `Set-Location backend; node --import tsx --test test/documentTableSync.test.js` | PASS | `5/5` passed (`0` failed, 7.0s) |
| `Set-Location backend; node --import tsx --test test/step1Foundation.test.js` | PASS | `4/4` passed (`0` failed, live PG, 10.0s) |
| `Set-Location backend; node --import tsx --test test/step2Engine.test.js` | PASS | `13/13` passed (`0` failed, live PG, incl. Tests 10–13 for Blockers 1–4, 21.1s) |

---

## 4. `live_verification_log`

Environment: `SMTP_TEST_MODE=true`, `dryRun: true`, live Aiven PostgreSQL + live Multi-Provider LLM Gateway (`groq:openai/gpt-oss-20b`, `groq:openai/gpt-oss-120b`, `groq:qwen/qwen3.8-27b`, `cloudflare:@cf/openai/gpt-oss-120b`).

| Case ID | Workspace ID | Result | `rules_mode` | `hitl_tier` | Steps | Latency (ms) | Avg / Max Input Tokens (vs `4500`) | Cached Tokens | `working_set` Summary |
|---|---|---|---|---|---:|---:|---:|---:|---|
| `LIVE-1` | `684a8863-5094-4c8b-9b15-c50c06335b7f` | **FAIL** | T1:`titles_only`, T2:`titles_only`, T3:`force_injected` | T3:`action_preview` | T1:1, T2:4, T3:2 | T1:3920, T2:19332, T3:22533 | 2464 / **4329** | 512 | T1: `{}`; T2: `active={backorders_dataset:2}, excl=0, links=0`; T3: `PREVIEW_READY` -> `EXECUTED` (`mutations=0, emails=0`) |
| `LIVE-2` | `11111111-2222-3333-4444-555555555555` | **PASS** | `titles_only` / `on_demand_fetched` / `force_injected` | Action:`clarification` | 2 / 2 / 4 | 44,908 (total) | 2520 / **3919** | 256 | Rule read returned `"12 units"`; action subcase forced `CLARIFICATION_REQUIRED` with `rules_mode=force_injected` |
| `LIVE-3` | `11111111-2222-3333-4444-555555555555` | **PASS** | `titles_only` | — | 2 | 7,750 | 1747 / **2351** | 0 | `unselected_sources_hint: { tables: ["warehouse_inventory_batches"], documents: [] }` |
| `LIVE-4` | `b662ec3e-9f40-4c62-874a-af2a88a87317` | **FAIL** *(re-checked)* | T1:`force_injected`, T2:`force_injected` | T1:`clarification`, T2:`clarification` | 5 calls (re-check) | 18,000 (re-check) | max **3886** (initial 2547 / **3972**) | 768 (re-check) | T1 PASS (`questions=1`); T2 re-invoked `request_clarification` because tool remained exposed while original prompt contained `"using request_clarification"` |
| `LIVE-5` | `d47544a4-6e80-41bb-9ddf-e694c714b4fe` | **PASS** | `titles_only` | — | 2 | 9,710 | 2714 / **4184** | 768 | `active={b2b_invoices_receivables:10, wholesale_accunts_dataset:10}, links=10, citations=6` |
| `LIVE-6` | `684a8863-5094-4c8b-9b15-c50c06335b7f` | **PASS** | `titles_only` | — | 2 | 10,024 | 2881 / **4142** | 512 | `leaked_internal_table=false, leaked_other_email=false, citations=6` |

### Token Budget Verification (Blocker 3)
- **100% (6/6) of live scenarios stayed strictly `<= 4,500` provider-reported input tokens** (peaks dropped from `4518`/`4691` in Step 2.5 to `4184`/`4142` in Step 2.6, with KV cache hits up to `768` tokens).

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
Zero synthetic test rows, rules, working sets, turn memory rows, or workflows remain in PostgreSQL.

---

## 6. `step3_readiness_verdict`
```yaml
READY_FOR_STEP_3: NO
```

### Progress & Remaining 2 Tiny Hardening Guards
- **Scorecard improved from `3/6` (Step 2.5) to `4/6` (Step 2.6)**; **6/6 live cases `<= 4,500` input tokens**; **all 4 deterministic blocker unit tests (`Tests 10–13`) passing**; **`LIVE-2` (`titles_only -> on_demand_fetched -> force_injected`), `LIVE-3`, `LIVE-5` (`10+10 active, 10 links, 6 citations`), and `LIVE-6` (`PII clean, 6 citations`) all PASS**.
- **2 small remaining guards before flipping to `READY_FOR_STEP_3: YES`**:
  1. **Empty `stage_action_plan` rejection (`LIVE-1` T3)**: Reject `stage_action_plan` calls that arrive with `mutations.length === 0 && emails.length === 0` (e.g., after a Zod repair on fallback model `cloudflare:@cf/openai/gpt-oss-120b`) with a corrective observation so Turn 3 never stages a no-op preview.
  2. **Hide `request_clarification` in Turn 2 resolution (`LIVE-4` T2)**: When `resolutionWorkflowId` is set in `runWorkspaceAgent`, omit `request_clarification` from `activeTools` so the LLM cannot re-ask Turn 1's clarification prompt after the user already selected an option.
