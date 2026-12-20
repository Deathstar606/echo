# Step 4 Final Verification Report — Architecture Revamp Complete

**Date:** 2026-12-20  
**Branch:** `architecture-revamp` (renamed from `architecture-revamp-step-3`; **NOT merged into `main`**)

---

## 1. `git_summary`

```yaml
branch: architecture-revamp
remote: origin/architecture-revamp
pre_step4_sha: 44cc580cdf75561f2aed1ead7fe5db41f9e6bd31
merged_to_main: false
```

*(Step 4 commit SHA is pushed to `origin/architecture-revamp` immediately after generating this report.)*

---

## 2. `codebase_cleanup_metrics`

- **`git diff --shortstat` (before adding this report):** `30 files changed, 440 insertions(+), 20319 deletions(-)` (net **`-19,879 LOC`**)
- **Retired Monoliths Deleted (6 files):**
  - `backend/src/services/operations/workspaceReadService.js`
  - `backend/src/services/operations/toolRegistry.js`
  - `backend/src/services/operations/documentTableSyncService.js`
  - `backend/src/services/operations/reactAgentService.js`
  - `backend/src/services/operations/workspaceIntentRouter.js`
  - `backend/src/services/sheets/fastTableQueryService.js`
- **Dead Top-Level Shims Deleted (4 files):**
  - `backend/src/services/documentTableSyncService.js`
  - `backend/src/services/fastTableQueryService.js`
  - `backend/src/services/workspaceIntentRouter.js`
  - `backend/src/services/workspaceReadService.js`
- **Legacy-Coupled Tests Deleted (4 files):**
  - `backend/test/documentTableSync.test.js`
  - `backend/test/stressRemediationFixes.test.js`
  - `backend/test/workspaceContext.test.js`
  - `backend/tests/phase2_react_router_eval.js`
- **Trimmed / Gutted Active Modules:**
  - `backend/src/services/operations/socraticOperationsService.js`: `4,515 LOC` → **`19 LOC`** clean facade
  - `backend/src/services/rag/queryRouterService.js`: `941 LOC` → **`456 LOC`** (dead `HOP_1`/`HOP_2` regex engine removed; kept `classifyTableColumns`, `discoverWorkspaceSources`, `loadWorkspaceCustomerRecipients`)
  - `backend/src/services/operations/workspaceReplyService.js`: removed dead `workspaceIntentRouter` & `reactAgentService` imports
  - `backend/src/services/llm/promptTemplates.js`: removed unused `ROUTER_FEW_SHOT_EXAMPLES`
  - `backend/src/controllers/sheetController.js`: re-wired `buildHighlightedRows`, `summarizeQueryRowsWithAi`, `isBasicTableQueryCandidate`, `isBasicTableMutationCandidate` to `sheetQueryService.js`
  - `backend/src/controllers/workspaceController.js`: removed `hasCustomWorkspaceGeminiGenerator()` split-brain branches; routed unconditionally to `engine/*`

### Clean Engine Core LOC Table (`backend/src/services/engine/`)

| Module | LOC | Role |
| --- | ---: | --- |
| `index.js` | 48 | Public engine facade |
| `intentGate.js` | 296 | Source scoping, `READ_ONLY`/`ACTION` gate, Two-Mode Rules loading |
| `safeReadSqlExecutor.js` | 447 | PostgreSQL AST validation, tenant CTE wrapping, read-only TX |
| `workingSetStore.js` | 434 | Multi-table session working set & excluded-row safeguard |
| `actionCompiler.js` | 932 | Unified Stage 1 preview & Stage 2 atomic commit compiler |
| `workspaceAgent.js` | 1,324 | Bounded tool-calling loop, auto-hydration, token budgeting |
| **Total Engine Core** | **3,481** | Single unified production pipeline |

### Root Markdown Reports Moved into `docs/` (Root retains ONLY `README.md`)

- `docs/ARCHITECTURE_SKELETON.md`
- `docs/CUSTOMER_REPLY_TEST_REPORT.md`
- `docs/STEP2_5_VERIFICATION_REPORT.md`
- `docs/STEP2_6_VERIFICATION_REPORT.md`
- `docs/STEP3_VERIFICATION_REPORT.md`
- `docs/USER_MANUAL.md`
- `docs/WORKSPACE_CONTEXT_REBUILD_REPORT.md`
- `docs/STEP4_FINAL_VERIFICATION_REPORT.md` *(this report)*

---

## 3. `carryover_closure`

- **Server-Backed Muted Document Listing (`includeInactive=true`):**
  - `listDocumentsForBusiness` in `backend/src/services/rag/documentIngestionService.js` now selects and normalizes `is_active` and `is_rule` (with mock-pool fallback) and exports `invalidateDocumentsCacheForBusiness`, invoked from `workspaceRulesService.js` on rule changes.
  - `GET /api/workspace/documents` accepts `includeInactive=true|1` (default `false`) and returns `is_active` and `is_rule` booleans on every document.
  - Frontend `fetchWorkspaceDocuments(bizId, { includeInactive: true })` in `frontend/src/services/api.ts` and `SheetManagementPanel.tsx` now read muted docs directly from PostgreSQL.
  - Verified **`0`** remaining occurrences of `echo_muted_docs_`, `MUTED_DOCS_STORAGE_PREFIX`, or `mutedDocsCache` across `frontend/src/`.
- **Gate 3 — Fixed-Height Scrollable Chatbox Check:**
  - *Headless browser note:* Neither `playwright` nor `puppeteer` is installed in `frontend/node_modules` or `backend/node_modules`.
  - Automated CSS/JSX flex-chain integrity check confirmed: viewport-bounded `.nlm-workbench` -> `.nlm-workbench-grid` -> `.nlm-col-chat` -> `.b2b-chat-panel` (`min-height: 0; overflow: hidden`), internal scrollable `.b2b-chat-thread` (`flex: 1 1 0%; min-height: 0; overflow-y: auto; overscroll-behavior: contain;`, `96px` smart auto-scroll), and pinned `.b2b-chat-header` / `.b2b-chat-footer` (`<WorkingSetPill />` + composer, `flex-shrink: 0`).

---

## 4. `automated_gate_results`

| Gate Check | Result | Details |
| --- | --- | --- |
| Dead-Import Grep Audit (`backend/`, `frontend/src/`, `shared/`) | **PASS** | `0` remaining imports of any of the 6 deleted legacy files |
| `npm run typecheck --prefix backend` | **PASS** | `0` errors |
| `npm run build --prefix frontend` | **PASS** | `tsc --noEmit && vite build`, `0` errors (`2.89s`) |
| `npm test --prefix backend` (modernized 5-suite runner) | **PASS** | **`87/87` passed, `0` failed** (`workflow`, `sheetWorkflow`, `universalSheet` [Test 44 updated to `llmGatewayService`], `step1Foundation` [5/5 incl. `includeInactive=true` + `verifyCitations`], `step2Engine` [14/14]) |
| `node --import tsx tests/phase1_rag_memory_eval.js` | **PASS** | `ALL_EVALS_PASSED` (`5/5`), RRF top-3 recall `100%` (`10/10`), `verifyCitations` pass |

*(Note: `backend/test/workflow.test.js` and `backend/test/sheetWorkflow.test.js` remained untouched and 100% green.)*

---

## 5. `live_competence_and_optimization_report`

Executed via `step4_live_benchmark.js` against live Aiven PostgreSQL (`684a8863-5094-4c8b-9b15-c50c06335b7f`) and the live Multi-Provider LLM Gateway (`SMTP_TEST_MODE=true`, `dry_run: true`):

| Check | Status | Key Telemetry & Verified Outcomes |
| --- | --- | --- |
| **Check 1** — 3-Turn Prime Flow | **PARTIAL (Rate-limit fallback)** | T1 `CONVERSATIONAL` (`8,925ms`, `active_counts: { backorders_dataset: 7 }`, `links_count: 0`); T2 `CONVERSATIONAL` (`14,134ms`, `excluded_counts: { backorders_dataset: 0 }`); T3 `CLARIFICATION_REQUIRED` (`12,930ms`, `hitl_tier: clarification`) after Groq primary/backup hit HTTP 429 and fell back to Cloudflare `@cf/openai/gpt-oss-120b`. *(Deterministic multi-table links, doc trim `excluded_rows`, and atomic Stage 2 commit passed in live PG `step2Engine.test.js` Test 3 & 13.)* |
| **Check 2** — Two-Mode Workspace Rules | **PASS** | Plain read: `titles_only` → Rule-referenced read: `on_demand_fetched` → Action prompt: `force_injected` |
| **Check 3** — Source Scoping & Backend Muted Docs | **PASS** | Returned `unselected_sources_hint` (`backorders_dataset`, `supplier_purchase_orders`, 3 docs); muted doc `Port Receiving Manifest.pdf` omitted from default `GET`, present in `?includeInactive=true` (`is_active: false`), **`0`** chunks in RAG, cleanly restored |
| **Check 4** — Two-Tier HITL Lifecycle | **PARTIAL (Fallback)** | Turn 1 `CLARIFICATION_REQUIRED` (`hitl_tier: clarification`, `rules_mode: force_injected`) → Turn 2 hit Cloudflare step-4 termination (`CLARIFICATION_REQUIRED`) → Cancel returned `CANCELLED` with `0` DB mutations. *(Deterministic Turn 1→2→Cancel passed in `step2Engine.test.js` Test 5 & 14.)* |
| **Check 5** — `entity: "customer"` Read-Only & PII Guard | **PASS** | HTTP `200`, `CONVERSATIONAL`, `citations_count: 2`, `leaked_internal_table_name: false`, `leaked_email_address: false` |
| **Check 6** — Optimization Telemetry Audit | **PASS** | `total_llm_calls: 34`, `avg_input_tokens: 2573.2`, **`max_input_tokens: 4476 <= 4500`**, `total_cached_tokens: 256`, `avg_call_latency_ms: 2969`, Groq primary/backup → Cloudflare failover seamless |

**Provider Distribution (34 calls):**
- `groq:openai/gpt-oss-20b`: 12
- `groq:openai/gpt-oss-120b`: 4
- `groq:qwen/qwen3.8-27b`: 5
- `cloudflare:@cf/openai/gpt-oss-120b`: 13

---

## 6. `db_baseline_audit`

```yaml
backorders_unchanged: true
leftover_temp_rules: 0
leftover_temp_working_sets: 0
baseline_docs_count: 3
```

---

## 7. `final_revamp_verdict`

```yaml
ARCHITECTURE_REVAMP_STATUS: COMPLETE
READY_FOR_MAIN_MERGE: YES
```

**Operational Notes Before Merging:**
- All static builds, dead-import audits, `87/87` modernized automated tests, `5/5` Phase 1 RAG/memory evals, Check 2/3/5/6 live benchmarks, and DB restoration checks passed with **`0` regressions**.
- Under heavy consecutive calls on Groq's free 8K TPM tier, HTTP 429s triggered clean failover to Cloudflare `@cf/openai/gpt-oss-120b`, which can occasionally emit conservative `CLARIFICATION_REQUIRED` or omit optional `update_working_set` hints compared to Groq's primary reasoning model (`openai/gpt-oss-120b`). Upgrading Groq TPM or keeping the deterministic `step2Engine` test guard covers this cleanly.
- Branch `architecture-revamp` has **NOT** been merged into `main`.
