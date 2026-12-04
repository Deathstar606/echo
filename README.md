# Echo

An AI operations and customer-support platform that lets teams query, cross-reference, and safely mutate live PostgreSQL inventory and B2B tables alongside PDF policies, Google Docs, and customer email threads.

Instead of letting an LLM write directly to production tables or hallucinate numbers from stale uploads, Echo pairs a **2-tier multi-provider LLM gateway** and **hybrid RAG pipeline** with a **Socratic ambiguity gate** and **two-phase diff previews** (`PREVIEW_READY` → atomic `EXECUTED`).

**Stack:** React 18 · Redux Toolkit · TypeScript · Node.js / Express · PostgreSQL (`pgvector`, `pg_trgm`, `tsvector`) · Groq / Cloudflare Workers AI / Google Gemini · Google Workspace OAuth2 · Nodemailer · Docker

---

## Core Engineering Capabilities

### 1. 2-Tier Multi-Provider LLM Gateway & Circuit Breaker
- **Tiered Model Routing**: Separates low-latency routing/ReAct planning (`fast` tier) from multi-table policy synthesis (`reasoning` tier) across **Groq** (`openai/gpt-oss-20b`, `openai/gpt-oss-120b`, `qwen/qwen3.8-27b`), **Cloudflare Workers AI** (`@cf/qwen/qwen3-30b-a3b-fp8`, `@cf/openai/gpt-oss-120b`), and **Google Gemini** (`gemini-3.5-flash`).
- **Failure Isolation**: `ModelHealthRegistry` tracks per-model `429` / `5xx` cooldowns, dynamically scales `max_tokens` for tight OTPM/TPM provider caps, skips daily-quota-exhausted endpoints, strips `<think>` blocks and markdown fences from reasoning outputs, and enforces Zod schemas via `structuredOutputService`.
- **KV-Cache-Friendly Prompt Ordering**: Static system rules and compact table schemas precede volatile turn context and retrieved rows to maximize prompt cache hits on OpenAI-compatible inference endpoints.

### 2. Hybrid Retrieval (Dense + Sparse + Relational) & Token Budgeting
- **Document + SQL Fusion**: Combines `768`-dimensional `gemini-embedding-001` vectors (`pgvector` `halfvec(768)` / `vector(768)`), PostgreSQL `tsvector` GIN full-text search, `pg_trgm` trigram matching, and BM25 scored via Reciprocal Rank Fusion (RRF) across uploaded PDFs and live SQL tables.
- **5-Turn Persistent Memory**: `turnMemoryService` tracks resolved table names, entity keys, and intent summaries over a 5-turn (`600`-token) sliding window per session so follow-up questions resolve cleanly without bloating context.
- **Fair Multi-Table Budgeting**: `schemaPromptSerializer` and `tokenBudgetService` introspect `information_schema` dynamically, serialize non-target tables in compact form, prune error-only tool observations before live SQL rows, and preserve balanced row quotas across multiple queried tables.

### 3. Bounded ReAct Agent & Socratic Governance Gate
- **Intent Classification with Safety Overrides**: Routes requests dynamically across single-table SQL fast paths, cross-source RAG reads, PDF-to-table synchronization (`documentTableSyncService`), and multi-step tool workflows (`reactAgentService`).
- **Read-Before-Write & Policy Invariants**: Prevents blind mutations on uninspected rows, evaluates relative arithmetic expressions deterministically against live database rows (without `eval`), and enforces policy reserve/buffer rules extracted from uploaded PDFs.
- **Human-in-the-Loop Two-Phase Commits**: Operations involving conflicting policy rules, missing columns, or external notifications pause via the **Socratic Resolution Gate** or return a **Stage 1 Diff Preview** (exact `Before → After` row mutations, external recipient list, and clickable page/row provenance citations) before committing inside a Postgres transaction.

### 4. Multi-Tenant Workspaces & Google Integrations
- **User-Centric Multi-Tenancy**: Supports account auth, workspace creation and switching, shared workspaces (`workspace_shares`), CSV/PDF upload ingestion (`csv-parse`, `unpdf`), and horizontal-scroll live table editing.
- **Google Workspace & Email Execution**: Optional Google OAuth2 integration imports Google Sheets and Docs, triages Gmail threads with policy-grounded drafts, and dispatches recipient-scoped customer emails via Gmail API or Nodemailer SMTP (with `SMTP_TEST_MODE=true` dry-run support).

### 5. Selective Strict TypeScript
- Domain contracts live in [`shared/types/contracts.ts`](shared/types/contracts.ts) and enforce `tsc --noEmit` across critical validation, query compilation, and frontend state boundaries (`api.ts`, `SheetManagementPanel.tsx`, `B2BActionStagePanel.tsx`, `SocraticOperationsWorkbench.tsx`, `KnowledgeSourceBar.tsx`, `CitationInspectorModal.tsx`) without forcing unnecessary boilerplate onto standard Express route handlers.

---

## System Architecture

```
  React 18 + Redux Toolkit + TypeScript
  (/  Landing  |  /customer  Customer Portal  |  /company  Operations Workspace)
                                  │
                        REST API (Express :3000)
                                  │
               ┌──────────────────┼──────────────────┐
               ▼                  ▼                  ▼
      Intent Router &       Hybrid RAG Engine   Auth, Contacts &
      ReAct Agent Loop      (halfvec + GIN +    Google OAuth Sync
      + Socratic Gate        BM25/RRF + 5-Turn  (Gmail/Sheets/Docs)
               │             Memory)                 │
               └──────────────────┬──────────────────┘
                                  ▼
                    2-Tier Multi-Provider LLM Gateway
             (Groq -> Cloudflare Workers AI -> Google Gemini)
                                  │
               ┌──────────────────┴──────────────────┐
               ▼                                     ▼
     PostgreSQL (pgvector)                  Nodemailer / Gmail API
     Schema introspection,                  Scoped customer drafts
     atomic Stage 2 commits                 & delivery audit logs
```

---

## Repository Structure

```text
├── backend/
│   ├── db/                      # Schema initialization, SQL migrations, auto-migrator
│   ├── scripts/                 # RAG backfill and workspace context rebuild utilities
│   ├── src/
│   │   ├── config/              # Env normalization and multi-provider URL resolution
│   │   ├── controllers/         # Auth, workspace, sheet, customer, contact, Google handlers
│   │   ├── routes/              # REST endpoints (/api/auth, /api/workspaces, /api/sheets, /api/google)
│   │   └── services/
│   │       ├── llm/             # Gateway, provider adapters, Zod schemas, prompt budgets
│   │       ├── rag/             # Embeddings, PDF/Docs chunking, hybrid RRF retrieval
│   │       ├── memory/          # 5-turn sliding window session memory
│   │       ├── operations/      # Intent router, ReAct agent, tool registry, Socratic gate, doc sync
│   │       ├── sheets/          # Dynamic schema introspection, SQL query/mutation compilers
│   │       └── comms/           # Conversations, Gmail triage, SMTP dispatch, announcements
│   ├── test/                    # Unit, workflow, document-sync, and remediation tests
│   └── tests/                   # Live multi-workspace stress harness and Phase 1–3 eval scripts
├── frontend/                    # Vite + React 18 + Redux Toolkit + TypeScript UI
├── shared/types/contracts.ts    # Shared strict TS domain contracts
├── demo-workspaces/             # Sample multi-domain CSVs & PDFs (orders, apparel, B2B, hospital, streetwear)
├── USER_MANUAL.md               # End-user walkthrough and sample workflows
└── docker-compose.yml           # Full-stack local container setup
```

---

## Local Setup

### Prerequisites
- Node.js 20+ (tested up to v24.x / v26)
- PostgreSQL 13+ with `pgvector` and `pg_trgm` extensions (local or managed Postgres such as Aiven / Supabase)

### 1. Backend
```bash
cd backend
npm install
cp .env.example .env
```

Configure `backend/.env`:
- **Database**: `DATABASE_URL` (and `DB_SSL=true` for hosted Postgres).
- **LLM & Embeddings**: `GEMINI_API_KEY` (used for `gemini-embedding-001` vector indexing and Gemini fallback). To enable Groq and Cloudflare Workers AI in the failover waterfall, also set `GROQ_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_API_KEY`. See [`backend/src/config/env.js`](backend/src/config/env.js) for model ID overrides (`GROQ_FAST_MODEL`, `GROQ_REASONING_MODEL`, `GROQ_REASONING_BACKUP_MODEL`, `CLOUDFLARE_FAST_MODEL`, `CLOUDFLARE_REASONING_MODEL`, `GEMINI_MODEL`).
- **Email / Integrations (optional)**: Set `SMTP_TEST_MODE=true` for local dry-runs without dispatching live emails, or configure `SMTP_HOST`, `SMTP_USER`, `SMTP_PASS`, and `GOOGLE_*` OAuth credentials for live Gmail/Sheets/Docs sync.

Initialize the database and start the server (`http://localhost:3000`):
```bash
npm run db:init
npm run dev
```

### 2. Frontend
```bash
cd frontend
npm install
VITE_API_BASE_URL=http://localhost:3000 npm run dev
```
The UI runs at `http://localhost:5173`. `VITE_API_BASE_URL` targets your local backend (default fallback in [`frontend/src/config/constants.js`](frontend/src/config/constants.js) points to the hosted Vercel deployment).

### 3. Docker Compose
```bash
cp .env.example ./backend/.env
docker compose up --build
```

---

## Verification & Testing

Run static checks and offline unit suites from the repository root:

```bash
# TypeScript verification across backend and frontend
npm run typecheck --prefix backend
npm run typecheck --prefix frontend

# Core workflow, universal sheet, and workspace context test suites
npm test --prefix backend

# Targeted structural & document-sync test suites
cd backend
node --import tsx --test test/stressRemediationFixes.test.js
node --import tsx test/documentTableSync.test.js
```

Live multi-provider evaluation and 5-workspace end-to-end stress tests (requires configured Postgres + active API keys in `backend/.env`):

```bash
cd backend
node --import tsx tests/phase3_multimodel_eval.js
SMTP_TEST_MODE=true node --import tsx tests/stress_test_5_workspaces.js
```

For sample multi-workspace workflows and test prompts, see [`USER_MANUAL.md`](USER_MANUAL.md).
