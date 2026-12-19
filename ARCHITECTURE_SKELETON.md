# ARCHITECTURE_SKELETON.md — Echo AI Workspace & Operations Harness

> Machine-readable architectural blueprint generated via read-only reconnaissance. Target audience: AI architect planning a strangler-fig orchestration refactor. Zero secrets or credentials included.

---

## 1. RUNTIME, DEPENDENCIES & MODULE INVENTORY

### 1.1 Runtime & Build Boundaries
- **Backend (`backend/package.json`)**: CommonJS (`"main": "src/server.js"`), Node `>=20.0.0 <=24.x`, executed via `node --import tsx src/server.js` (bridges `.js` CJS and `.ts` modules).
  - **TypeScript (`backend/tsconfig.json`)**: `strict: true`, `allowJs: true`, `checkJs: false`, `module: Node16`, `noEmit: true`, path alias `@shared/* -> ../shared/*`. Only 2 `.ts` service files exist in backend (`sheetQueryPromptBuilder.ts`, `sheetValidationService.ts`) plus 2 root `.ts` re-export shims.
  - **Key Libraries**: `express@^4.21.2`, `pg@^8.13.3`, `zod@^4.6.7`, `csv-parse@^5.6.0`, `unpdf@^2.1.0`, `nodemailer@^10.2.1`, `googleapis@^189.0.0`, `multer@^1.4.5-lts.1`, `helmet@^8.0.0`, `morgan@^1.10.0`, `dotenv@^16.4.7`, `tsx@^4.23.15`, `typescript@^7.0.2`.
  - **Scripts**: `start`, `dev`, `db:init`, `test` (`node --import tsx --test test/workflow.test.js test/sheetWorkflow.test.js test/universalSheet.test.js test/workspaceContext.test.js`), `typecheck` (`tsc --noEmit`).
- **Frontend (`frontend/package.json`)**: ESM (`"type": "module"`), Vite `^5.4.6`, React `^18.3.1`, `@reduxjs/toolkit@^2.2.7`, `react-router-dom@^6.26.2`, `framer-motion@^11.5.4`, `lucide-react@^0.441.0`, `typescript@^7.0.2`. Build: `tsc --noEmit && vite build`.
- **Shared (`shared/types/contracts.ts`, 577 LOC)**: Pure TypeScript HTTP contract definitions shared across frontend and backend typechecks.

### 1.2 Active `.env` Keys (Names & Roles Only)
- **Server / DB**: `PORT`, `HOST`, `NODE_ENV`, `DATABASE_URL`, `DB_SSL`, `DB_SSL_REJECT_UNAUTHORIZED`, `DB_SSL_CA_PATH`, `PG_POOL_MAX` *(optional, capped `<=6` in `env.js:L95`)*, `MAX_UPLOAD_SIZE_BYTES`, `PROMPT_TOP_K`, `CONVERSATION_HISTORY_LIMIT`.
- **SMTP / Email**: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, `SMTP_TEST_MODE`.
- **Google OAuth2 / Workspace**: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GOOGLE_REFRESH_TOKEN`, `FRONTEND_URL` *(optional, `googleAuthRoutes.js:L37`)*.
- **Multi-Provider LLM Gateway**: `GROQ_API_KEY`, `GROQ_BASE_URL`, `GROQ_FAST_MODEL`, `GROQ_REASONING_MODEL`, `GROQ_REASONING_BACKUP_MODEL`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_KEY`, `CLOUDFLARE_BASE_URL`, `CLOUDFLARE_FAST_MODEL`, `CLOUDFLARE_REASONING_MODEL`, `GEMINI_API_KEY`, `GEMINI_PROJECT_NAME`, `GEMINI_PROJECT_NUMBER`, `GEMINI_MODEL`, `LLM_TIMEOUT_MS` *(optional)*, `LLM_DEFAULT_COOLDOWN_MS` *(optional)*, `LLM_PROVIDER_OVERRIDE` *(optional)*.

### 1.3 Complete Backend & Shared Module Inventory

| File Path | LOC | Layer | Role Tag | Key Exports |
|---|---:|---|---|---|
| `shared/types/contracts.ts` | 577 | Shared | `[CONTRACT]` | All HTTP request/response interfaces (`WorkspaceExecute*`, `Socratic*`, `Sheet*`, `Announcement*`, `Citation`, `ConversationHistoryTurn`) |
| `backend/db/index.js` | 87 | DB | `[KEEP-PRIMITIVE]` | `getPool`, `setPool`, `query`, `withTransaction` |
| `backend/db/autoMigrate.js` | 167 | DB | `[KEEP-PRIMITIVE]` | `autoMigrateDatabase`, `DEFAULT_BUSINESS_ID`, `DEMO_OPS_BUSINESS_ID` |
| `backend/db/init.js` | 94 | DB | `[KEEP-PRIMITIVE]` | CLI schema initializer |
| `backend/src/db/migrations/phase1_hybrid_rag_and_memory.js` | 126 | DB | `[KEEP-PRIMITIVE]` | `runPhase1Migration` |
| `backend/src/server.js` | 29 | Runtime | `[CONTROLLER-ROUTE]` | Express listen + startup `autoMigrateDatabase()` + SIGINT/SIGTERM pool close |
| `backend/src/app.js` | 94 | Runtime | `[CONTROLLER-ROUTE]` | `app` (Express app, Helmet, CORS, `express.json({limit:'100kb'})`, 14 route mounts) |
| `backend/src/config/env.js` | 159 | Config | `[KEEP-PRIMITIVE]` | `env` object + `resolveCloudflareBaseUrl` |
| `backend/src/middleware/errorHandler.js` | 141 | Middleware | `[KEEP-PRIMITIVE]` | `notFoundHandler`, `errorHandler` |
| `backend/src/middleware/uploadMiddleware.js` | 122 | Middleware | `[KEEP-PRIMITIVE]` | `uploadSingleCsv`, `uploadWorkspaceFiles` |
| `backend/src/middleware/validate.js` | 89 | Middleware | `[KEEP-PRIMITIVE]` | `isValidUuid`, `normalizeEmail`, `isValidEmail`, `validateBusinessIdParam`, `validateConversationIdParam`, `validateAnnouncementIdParam` |
| `backend/src/routes/healthRoutes.js` | 24 | Routes | `[CONTROLLER-ROUTE]` | `GET /health`, `GET /api/health` |
| `backend/src/routes/authRoutes.js` | 57 | Routes | `[CONTROLLER-ROUTE]` | `/api/auth/{demo,login,register,me}` |
| `backend/src/routes/googleAuthRoutes.js` | 163 | Routes | `[CONTROLLER-ROUTE]` | `/api/auth/google/{url,callback,status,logout}` |
| `backend/src/routes/userWorkspaceRoutes.js` | 203 | Routes | `[CONTROLLER-ROUTE]` | `/api/workspaces*` (CRUD, shares, doc chunks/patch/delete) |
| `backend/src/routes/workspaceContactsRoutes.js` | 18 | Routes | `[CONTROLLER-ROUTE]` | `/api/{workspaces,businesses}/:id/contacts*` |
| `backend/src/routes/businessRoutes.js` | 135 | Routes | `[CONTROLLER-ROUTE]` | `/api/businesses*` (CRUD, customers, announcements, conversations, docs, mounts `sheetRoutes`) |
| `backend/src/routes/sheetRoutes.js` | 53 | Routes | `[CONTROLLER-ROUTE]` | `/api/sheets*` & `/api/businesses/:id/sheets*` |
| `backend/src/routes/workspaceRoutes.js` | 26 | Routes | `[CONTROLLER-ROUTE]` | `/api/workspace*`, `/api/{workspaces,businesses}/:id/workspace*` |
| `backend/src/routes/gmailRoutes.js` | 109 | Routes | `[CONTROLLER-ROUTE]` | `/api/google/gmail/{inbox,reply,suggest-reply}` |
| `backend/src/routes/googleSheetsRoutes.js` | 67 | Routes | `[CONTROLLER-ROUTE]` | `/api/google/sheets/{list,import,synced}` |
| `backend/src/routes/googleDocsRoutes.js` | 47 | Routes | `[CONTROLLER-ROUTE]` | `/api/google/docs/{list,import}` |
| `backend/src/controllers/workspaceController.js` | 680 | Controllers | `[CONTROLLER-ROUTE]` | `uploadDocuments`, `getDocuments`, `getDocumentChunks`, `updateDocument`, `deleteDocument`, `clearDocuments`, `seedDemoWorkspace`, `executeOperation`, `resolveSocratic`, `confirmOperation` |
| `backend/src/controllers/sheetController.js` | 1005 | Controllers | `[CONTROLLER-ROUTE]` | `uploadProducts`, `getBusinessTablesList`, `getProductsList`, `querySpreadsheet`, `mutateSpreadsheet`, `insertSheetRow`, `updateSheetRows`, `deleteSheetTable` |
| `backend/src/controllers/conversationController.js` | 548 | Controllers | `[CONTROLLER-ROUTE]` | `listBusinessConversations`, `getCustomerConversationHistory`, `createBusinessConversation`, `getBusinessConversation`, `updateBusinessConversationStatus`, `postConversationMessage`, `generateConversationReplyDraft`, `postAgentReplyToConversation` |
| `backend/src/controllers/announcementController.js` | 242 | Controllers | `[CONTROLLER-ROUTE]` | `listBusinessAnnouncements`, `draftBusinessAnnouncement`, `sendBusinessAnnouncement` |
| `backend/src/controllers/businessController.js` | 151 | Controllers | `[CONTROLLER-ROUTE]` | `findBusinessOrThrow`, `createBusiness`, `getBusiness`, `updateBusiness` |
| `backend/src/controllers/customerController.js` | 88 | Controllers | `[CONTROLLER-ROUTE]` | `createBusinessCustomer` |
| `backend/src/controllers/workspaceContactsController.js` | 95 | Controllers | `[CONTROLLER-ROUTE]` | `uploadMiddleware`, `listContacts`, `addFilteredOneClick`, `deleteContact`, `uploadCsv` |
| `backend/src/services/operations/socraticOperationsService.js` | 4515 | Operations | `[ORCHESTRATION-CORE]` | `executeWorkspaceOperation`, `resolveSocraticWorkflow`, `confirmWorkspaceOperation`, `analyzeCrossDocumentOperation`, `compileResolutionPreview`, `buildPreviewFromResolution`, `evaluateSocraticConflicts`, `clearWorkflowStoreGlobal`, `getDispatchedWorkspaceEmails`, etc. |
| `backend/src/services/operations/workspaceReadService.js` | 2396 | Operations | `[ORCHESTRATION-CORE]` | `validateReadPlan`, `executeReadQuery`, `executeDependentLookupQuery`, `joinAndEvaluateCrossTableComparisons`, `generateCrossSourceReadAnswer`, `executePreplannedSheetQuery`, `selectRelevantTablesForRead`, `selectPassagesForRead` |
| `backend/src/services/operations/toolRegistry.js` | 1950 | Operations | `[ORCHESTRATION-CORE]` | `getToolDefinitionsForEntity`, `executeToolCall`, `ensureTableLoadedWithRows`, `selectAudienceRecipientTables`, `extractSecondaryReserveRule` |
| `backend/src/services/operations/documentTableSyncService.js` | 1320 | Operations | `[ORCHESTRATION-CORE]` | `planDocumentTableSync`, `executeDocumentTableSyncConfirm`, `extractDocumentTableOperations`, `auditAndBuildSyncPreview` |
| `backend/src/services/operations/reactAgentService.js` | 1149 | Operations | `[ORCHESTRATION-CORE]` | `runBoundedReActLoop`, `sanitizeCustomerResponseText`, `buildVerifiedCitationsList`, `MAX_REACT_STEPS`, `HARD_REACT_STEP_CEILING` |
| `backend/src/services/operations/workspaceIntentRouter.js` | 1077 | Operations | `[ROUTER-OR-FASTPATH]` | `classifyIntentAndExpandQueries`, `routeWorkspaceIntent`, `isActiveTableDocumentSyncDirective`, `enforceOperationalIntentPrecedence`, `isUnambiguousCrossSourceReadCandidate`, `inferStrictAudienceScope`, `isSubstantiveWorkspaceInquiry` |
| `backend/src/services/operations/socraticWorkflowStore.js` | 97 | Operations | `[KEEP-PRIMITIVE]` | `WORKFLOW_STORE`, `DISPATCHED_EMAILS_BY_WORKFLOW`, `ensureWorkflowTableExists`, `saveWorkflowState`, `loadWorkflowState`, `clearWorkflowStoreGlobal` |
| `backend/src/services/operations/workspaceReplyService.js` | 81 | Operations | `[ORCHESTRATION-CORE]` | `generateWorkspaceCustomerReply` |
| `backend/src/services/operations/authService.js` | 585 | Operations | `[KEEP-PRIMITIVE]` | `loginUser`, `registerUser`, `loginDemoUser`, `upsertGoogleUser`, `getUserWorkspaces`, `hasWorkspaceAccess`, `shareWorkspaceWithUser`, `getWorkspaceShares`, `revokeWorkspaceShare`, `createWorkspaceForUser`, `updateWorkspaceName`, `DEMO_USER_ID` |
| `backend/src/services/operations/googleAuthService.js` | 417 | Operations | `[KEEP-PRIMITIVE]` | `getAuthUrl`, `handleAuthCallback`, `getAuthStatus`, `assertGoogleServiceAllowed`, `getAuthenticatedClient`, `disconnectGoogleAuth`, `decodeOAuthState` |
| `backend/src/services/sheets/sheetSchemaService.js` | 2382 | Sheets | `[KEEP-PRIMITIVE]` | `discoverTableSchema`, `discoverTableSchemaCached`, `invalidateTableSchemaCache`, `registerTableSchema`, `ensureTableExists`, `normalizeEntityName`, `getSchema`, `findColumnDef`, `quoteIdentifier`, `validateFilter`, `validateMutation` |
| `backend/src/services/sheets/sheetMutationService.js` | 1312 | Sheets | `[KEEP-PRIMITIVE]` | `previewMutation`, `executeMutation`, `computeRowUpdates`, `computePreviewHash`, `buildParameterizedUpdateStatement` |
| `backend/src/services/sheets/sheetCsvImportService.js` | 1302 | Sheets | `[KEEP-PRIMITIVE]` | `normalizeSpreadsheetBuffer`, `detectEntityFromCsv`, `createOrRegisterDynamicTableFromCsv`, `parseAndValidateProductsCsv`, `parseAndValidateSheetCsv`, `importProductsToDatabase`, `importSheetRecordsToDatabase`, `deleteSheetForWorkspace`, `parseCsvBoolean` |
| `backend/src/services/sheets/fastTableQueryService.js` | 1135 | Sheets | `[ROUTER-OR-FASTPATH]` | `tryExecuteFastTableQuery`, `tryRouteBasicTableMutation`, `isBasicTableQueryCandidate`, `isBasicTableMutationCandidate`, `promptReferencesWorkspaceDocument`, `promptSpansMultipleWorkspaceTables`, `requiresRelationalOrColumnComparison`, `resolveSingleTableTarget`, `buildHighlightedRows`, `summarizeQueryRowsWithAi` |
| `backend/src/services/sheets/sheetQueryService.js` | 553 | Sheets | `[KEEP-PRIMITIVE]` | `executeSpreadsheetQuery`, `buildParameterizedSelectQuery`, `getAllRows`, `normalizeProductRow`, `computeTotalStockFromSizeJson` |
| `backend/src/services/sheets/googleSheetsSyncService.js` | 542 | Sheets | `[KEEP-PRIMITIVE]` | `listGoogleSpreadsheets`, `importGoogleSheetToPostgres`, `syncMutationsToGoogleSheet`, `getSyncedSheetsMetadata` |
| `backend/src/services/sheets/sheetQueryPromptBuilder.ts` | 485 | Sheets | `[ROUTER-OR-FASTPATH]` | `interpretNaturalLanguageQuery`, `buildSheetQueryPrompt`, `normalizeInterpretedQuery`, `isHardConstraintValidationError` |
| `backend/src/services/sheets/catalogNameResolver.js` | 459 | Sheets | `[KEEP-PRIMITIVE]` | `loadCatalogNames`, `loadCatalogPromptContext`, `resolveProductName`, `resolveNameFilters` |
| `backend/src/services/sheets/workspaceTableMetadataService.js` | 446 | Sheets | `[KEEP-PRIMITIVE]` | `refreshWorkspaceTableMetadata`, `listWorkspaceTableMetadata`, `listWorkspaceTableMetadataCached`, `invalidateWorkspaceMetadataCache` |
| `backend/src/services/sheets/sheetValidationService.ts` | 387 | Sheets | `[KEEP-PRIMITIVE]` | `validateQueryFilter`, `validateQuerySort`, `validateMutationPlan`, `validateRawGeminiInterpretation`, `validateSheetQueryRequest`, `validateSheetMutationRequest` |
| `backend/src/services/rag/documentIngestionService.js` | 1624 | RAG | `[KEEP-PRIMITIVE]` | `ingestDocument`, `listDocumentsForBusiness`, `getChunksForBusiness`, `prewarmWorkspaceDocumentCaches`, `setDocumentActiveState`, `updateDocumentContentById`, `deleteDocumentById`, `clearDocumentsForBusiness`, `chunkDocumentPages`, `extractPagesFromPdf` |
| `backend/src/services/rag/crossRagService.js` | 1260 | RAG | `[KEEP-PRIMITIVE]` | `hybridSearchDocumentChunks`, `retrieveHybridDocumentChunks`, `fetchReferencedDocumentCoalescedChunks`, `verifyCitations`, `retrieveCrossDocumentContext`, `buildDocumentCitation`, `buildTableRowCitation`, `resolveRowIdentifier`, `resolveRowIdentifierInfo`, `loadTableRowsForSchema` |
| `backend/src/services/rag/contextRetrievalService.js` | 1244 | RAG | `[KEEP-PRIMITIVE]` | `detectConversationalIntent`, `retrieveRelevantContextForBusiness`, `extractQueryKeywords`, `SYNONYM_LOOKUP`, lazy re-exports `hybridSearchDocumentChunks`/`verifyCitations` |
| `backend/src/services/rag/queryRouterService.js` | 866 | RAG | `[ORCHESTRATION-CORE]` | `discoverWorkspaceSources`, `classifyTableColumns`, `loadWorkspaceCustomerRecipients`, `extractHop1RulesAndEntities`, `executeHop2RelationalResolution`, `executeMultiHopQuery` |
| `backend/src/services/rag/embeddingService.js` | 283 | RAG | `[KEEP-PRIMITIVE]` | `embedText`, `embedQuery`, `embedDocuments`, `l2Normalize`, `formatPgVectorLiteral`, `setEmbeddingGenerator`, `isLivePostgresPool`, `EMBEDDING_DIM` |
| `backend/src/services/rag/googleDocsParserService.js` | 252 | RAG | `[KEEP-PRIMITIVE]` | `listGoogleDocs`, `parseGoogleDoc`, `importGoogleDocToRAG` |
| `backend/src/services/memory/turnMemoryService.js` | 352 | Memory | `[KEEP-PRIMITIVE]` | `recordTurnState`, `getCompactMemoryWindow`, `clearSessionMemory`, `MAX_MEMORY_TURNS`, `MAX_MEMORY_TOKENS` |
| `backend/src/services/llm/llmGatewayService.js` | 711 | LLM | `[KEEP-PRIMITIVE]` | `invokeLLM`, `getTierWaterfall`, `getGatewayHealthSnapshot`, `resetGatewayHealth`, `getRecentLLMDiagnostics`, `clearRecentLLMDiagnostics`, `setAdapterOverrides`, `parseRetryAfterFromMessage` |
| `backend/src/services/llm/providerAdapters.js` | 676 | LLM | `[KEEP-PRIMITIVE]` | `callOpenAICompatible`, `callGeminiFallback`, `sanitizeModelOutputText`, `extractAssistantText`, `parseRetryAfterMs`, `ModelHealthRegistry`, `modelHealthRegistry` |
| `backend/src/services/llm/geminiService.js` | 629 | LLM | `[KEEP-PRIMITIVE]` | `callGeminiModelWithMetadata`, `callGeminiModelWithSchema`, `executeGeminiWithFallback`, `generateStructuredJsonWithRetry`, `generateAiSupportResponse`, `generateAiAnnouncementDraft`, `generateAiSheetInterpretation`, 4 test-stub setters |
| `backend/src/services/llm/announcementPromptBuilderService.js` | 473 | LLM | `[KEEP-PRIMITIVE]` | `buildAnnouncementDraftPrompt`, `extractAndValidateAudienceTargeting`, `sanitizeAnnouncementText` |
| `backend/src/services/llm/tokenBudgetService.js` | 468 | LLM | `[KEEP-PRIMITIVE]` | `estimateTokens`, `enforceTokenBudget`, `compactSqlRowObject`, `DEFAULT_MAX_INPUT_TOKENS` |
| `backend/src/services/llm/structuredOutputService.js` | 406 | LLM | `[KEEP-PRIMITIVE]` | `invokeStructuredLLM`, `extractAndParseJson`, `formatZodIssues`, `setStructuredLLMProviderOverride` |
| `backend/src/services/llm/promptTemplates.js` | 373 | LLM | `[ORCHESTRATION-CORE]` | `OPS_ANALYST_SYSTEM_PROMPT`, `CUSTOMER_CARE_SYSTEM_PROMPT`, `ROUTER_FEW_SHOT_EXAMPLES`, `buildCacheOrderedPrompt`, `formatSerializedTables`, `formatMemoryItems`, `formatChunkItems` |
| `backend/src/services/llm/promptBuilderService.js` | 297 | LLM | `[KEEP-PRIMITIVE]` | `buildContextualPrompt`, `buildWorkspaceSupportPrompt` |
| `backend/src/services/llm/schemas.js` | 225 | LLM | `[ORCHESTRATION-CORE]` | `IntentAndExpansionSchema`, `ToolPayloadSchemas`, `ReActStepSchema`, `INTENT_LANES`, `AUDIENCE_SCOPES`, `DOC_TYPES`, `TOOL_NAMES` |
| `backend/src/services/comms/conversationService.js` | 477 | Comms | `[KEEP-PRIMITIVE]` | `createConversation`, `getConversationWithMessages`, `findCustomerConversationWithMessages`, `listConversationsForBusiness`, `saveAiSuggestionForMessageAndConversation`, `addMessageToConversation`, `updateConversationStatus` |
| `backend/src/services/comms/announcementService.js` | 463 | Comms | `[KEEP-PRIMITIVE]` | `saveAnnouncementDraft`, `listAnnouncementsForBusiness`, `sendAnnouncementCampaign` |
| `backend/src/services/comms/customerService.js` | 269 | Comms | `[KEEP-PRIMITIVE]` | `createCustomer`, `getCustomersMatchingAnnouncementCriteria`, `getEligibleCustomersForBusiness`, `findCustomerById` |
| `backend/src/services/comms/workspaceContactsService.js` | 254 | Comms | `[KEEP-PRIMITIVE]` | `getWorkspaceContacts`, `addFilteredContactOneClick`, `removeWorkspaceContact`, `importWorkspaceCustomerCsv` |
| `backend/src/services/comms/gmailService.js` | 248 | Comms | `[KEEP-PRIMITIVE]` | `fetchPrimaryInboxMessages`, `sendGmailThreadReply`, `generateAiDraftForGmailMessage` |
| `backend/src/services/comms/emailService.js` | 181 | Comms | `[KEEP-PRIMITIVE]` | `sendIndividualEmail`, `validateSmtpConfig`, `getMailTransporter`, `setMailTransporter`, `personalizeAnnouncementBody`, `isValidDeliverableEmail` |
| `backend/src/utils/*` (`AppError`, `columnCoercion`, `conversationHistory`, `schemaPromptSerializer`) | 724 | Utils | `[KEEP-PRIMITIVE]` | `AppError`, `coerceValueForColumn`, `normalizeConversationHistory`, `getLatestActiveContext`, `resolveIdentifierFilterForIds`, `serializeTableForPrompt`, `SCHEMA_TRUTH_PRECEDENCE_RULE` |
| `backend/src/services/*.{js,ts}` (33 root files, 1 LOC each) | 33 | Shims | `[SHIM]` | 1-line CJS `require('./<domain>/<mod>')` or TS `export * from './sheets/<mod>'` re-exports |
| `frontend/src/services/api.ts` | 1356 | Frontend | `[UI-CONSUMER]` | Typed HTTP client (`request()` + 57 endpoint helpers) |
| `frontend/src/hooks/useB2BOperationsWorkflow.ts` | 908 | Frontend | `[UI-CONSUMER]` | Client workflow state machine (execute -> clarify -> preview -> confirm/cancel) |
| `frontend/src/components/{SheetManagementPanel,B2BActionStagePanel,CitationInspectorModal,KnowledgeSourceBar,SocraticOperationsWorkbench,TopHeader,CitationBadges}` | 9024 | Frontend | `[UI-CONSUMER]` | Workspace sheets, B2B preview/diff/email editors, doc viewer, citations |
| `frontend/src/pages/{CompanyDashboard,CustomerPortal,LandingPage}` + `store/*` | 6068 | Frontend | `[UI-CONSUMER]` | Inbox/Gmail/announcements UI, customer portal, Redux slices (`companySlice`, `customerSlice`, `sheetSlice`) |

---

## 2. END-TO-END COMMAND EXECUTION PIPELINES (ASCII CALL GRAPHS)

### 2.1 Primary Workspace Command (`POST /api/workspace/execute`)
```text
POST /api/workspace/execute (or /api/{workspaces,businesses}/:id/workspace/execute)
  └─ workspaceController.executeOperation (workspaceController.js:L310-386)
     ├─ requireBusinessId(req) -> findBusinessOrThrow(businessId, x-user-id)
     ├─ IF req.body.entity === 'customer' (L331-372)
     │    └─ workspaceReplyService.generateWorkspaceCustomerReply (workspaceReplyService.js:L10-86)
     │       ├─ IF !hasCustomGenerator(): classifyIntentAndExpandQueries(requestEntity='customer')
     │       │     -> runBoundedReActLoop(requestEntity='customer', maxSteps=3, read-only tools)
     │       └─ ELSE (unit-test stub): retrieveCrossDocumentContext -> buildWorkspaceSupportPrompt -> generateAiSupportResponse
     │       └─ returns { status:'CONVERSATIONAL', intent:'customer_reply', message, answer, suggestedReply, citations }
     │
     └─ ELSE (entity === 'user' / table name):
          └─ socraticOperationsService.executeWorkspaceOperation (socraticOperationsService.js:L3804-4303)
             ├─ buildEffectiveHistoryWithMemory() -> getCompactMemoryWindow(5 turns, <=600 tok)
             ├─ listWorkspaceTableMetadataCached(businessId)
             │
             ├─ [INTERCEPT 1 — 0ms Regex + 1 Fast LLM] tryExecuteFastTableQuery (fastTableQueryService.js:L967-1126)
             │    Guards: !hasCustomWorkspaceGeminiGenerator() && isBasicTableQueryCandidate()
             │            && resolveSingleTableTarget() && !requiresRelationalOrColumnComparison()
             │            && arePromptConceptsCoveredByTable()
             │    └─ interpretNaturalLanguageQuery -> executeSpreadsheetQuery -> summarizeQueryRowsWithAi
             │    └─ persistOperationTurnState -> RETURN { status:'SHEET_QUERY', fast_path:true, rows, highlighted_rows }
             │
             ├─ [INTERCEPT 2 — 0ms Regex] tryRouteBasicTableMutation (fastTableQueryService.js:L1187-1235)
             │    Guards: !hasCustomWorkspaceGeminiGenerator() && isBasicTableMutationCandidate()
             │            && !promptReferencesWorkspaceDocument() && resolveSingleTableTarget()
             │    └─ persistOperationTurnState -> RETURN { status:'SHEET_MUTATION', entity, fast_path:true }
             │         (Frontend immediately forwards to POST /api/sheets/mutation confirm=false)
             │
             ├─ [LIVE PHASE 2/3 PIPELINE] IF !hasCustomWorkspaceGeminiGenerator() (L3863-3928):
             │    └─ workspaceIntentRouter.classifyIntentAndExpandQueries (workspaceIntentRouter.js:L891-1151)
             │       ├─ 0ms greeting check: detectConversationalIntent() (if history empty) -> CONVERSATIONAL
             │       ├─ Promise.all([discoverWorkspaceSources(includeRows:false), getCompactMemoryWindow()])
             │       ├─ invokeStructuredLLM(tier:'fast', zodSchema:IntentAndExpansionSchema, maxInputTokens:4500)
             │       ├─ Post-LLM deterministic overrides (L1028-1097):
             │       │    • isSubstantiveWorkspaceInquiry -> upgrades false CONVERSATIONAL -> CROSS_SOURCE_READ
             │       │    • isActiveTableDocumentSyncDirective && !requestsNotification && !multiTable -> DOCUMENT_TABLE_SYNC
             │       │    • requestsNotificationAction -> forces AGENTIC_OPERATION + inferStrictAudienceScope
             │       │    • analyticalReadLead && !explicitMutationVerb -> downgrades AGENTIC_OPERATION -> CROSS_SOURCE_READ
             │       └─ hybridSearchDocumentChunks(query, expandedQueries[1..3], docTypes, topK:6) [Phase 1 RRF]
             │       │
             │       ├─ intent === 'CONVERSATIONAL'       -> RETURN { status:'CONVERSATIONAL' }
             │       ├─ intent === 'DOCUMENT_TABLE_SYNC'  -> planDocumentTableSync (documentTableSyncService.js:L1001-1068)
             │       │    └─ resolveSourceDocumentsForSync -> extractDocumentTableOperations(tier:'reasoning')
             │       │       -> auditAndBuildSyncPreview -> saveWorkflowState -> persistOperationTurnState
             │       │       -> RETURN { status:'PREVIEW_READY', workflow_type:'document_table_sync', mutations_preview }
             │       ├─ intent === 'SINGLE_TABLE_MUTATION'-> RETURN { status:'SHEET_MUTATION', entity }
             │       └─ intent === 'CROSS_SOURCE_READ' | 'AGENTIC_OPERATION':
             │            └─ reactAgentService.runBoundedReActLoop (reactAgentService.js:L455-1225, maxSteps=3)
             │               ├─ Loop step=1..3: buildCacheOrderedPrompt -> invokeStructuredLLM(ReActStepSchema)
             │               ├─ Tool dispatch via toolRegistry.executeToolCall (toolRegistry.js:L1213-2060):
             │               │    • search_docs -> hybridSearchDocumentChunks
             │               │    • query_tables_with_lookup -> workspaceReadService (Option B + cross-table math)
             │               │    • propose_table_mutations -> schema/type/reserve-buffer validation (Stage 1 ONLY)
             │               │    • draft_emails -> audience_scope guard + dual-outcome completeness (Stage 1 ONLY)
             │               │    • ask_socratic_clarification -> halts loop -> CLARIFICATION_REQUIRED
             │               ├─ Terminal branches:
             │               │    • context.socraticClarification -> saveWorkflowState -> CLARIFICATION_REQUIRED
             │               │    • proposedMutations/draftedEmails -> saveWorkflowState -> PREVIEW_READY
             │               │    • final_answer / force-synthesis  -> verifyCitations -> recordTurnState -> CONVERSATIONAL
             │
             └─ [LEGACY / MOCK-GENERATOR PIPELINE] IF hasCustomWorkspaceGeminiGenerator() (L3932-4303):
                  └─ routeWorkspaceIntent (workspaceIntentRouter.js:L477-749)
                     ├─ cross_source_read / multi-table sheet_query -> generateCrossSourceReadAnswer (workspaceReadService.js:L1816-2398)
                     ├─ single-table preplanned sheet_query         -> executePreplannedSheetQuery (L2399-2501)
                     ├─ sheet_mutation                              -> RETURN { status:'SHEET_MUTATION' }
                     ├─ document_table_sync                         -> planDocumentTableSync
                     ├─ shouldUseSingleTableDirectEmailFastPath     -> tryExecuteDirectTableEmailOperation (L2824-3683)
                     └─ ELSE: executeMultiHopQuery (queryRouterService.js:L840-932)
                          -> analyzeCrossDocumentOperation (L1176-1607)
                          -> IF hasConflict: saveWorkflowState -> CLARIFICATION_REQUIRED
                          -> ELSE: compileResolutionPreview (L1754-2574) -> saveWorkflowState -> PREVIEW_READY
```

### 2.2 Socratic Resolution — Turn 2 (`POST /api/workspace/resolve-socratic`)
```text
POST /api/workspace/resolve-socratic
  └─ workspaceController.resolveSocratic (workspaceController.js:L393-414)
     └─ socraticOperationsService.resolveSocraticWorkflow (L4315-4377)
        ├─ loadWorkflowState(workflowId) [asserts tenant match & status==='CLARIFICATION_REQUIRED']
        ├─ resolveSelectedOption(selectedOptions, socratic_questions)
        ├─ compileResolutionPreview(workflow, optionId, optionMeta) (L1754-2574)
        │    └─ generateStructuredJsonWithRetry(useGateway:true, tier:'reasoning', PREVIEW_COMPILATION_SCHEMA)
        │    └─ validates columns/coercion/reserve thresholds & allowed recipient emails
        ├─ buildCrossSourceCitations(workflow.multiHopResult, mutatedRowIds)
        ├─ workflow.status = 'PREVIEW_READY' -> saveWorkflowState(workflow)
        └─ RETURN { status:'PREVIEW_READY', workflow_id, mutations_preview, emails_preview, citations }
```

### 2.3 Stage 2 Confirmation & Cancellation — Turn 3 (`POST /api/workspace/confirm-operation`)
```text
POST /api/workspace/confirm-operation
  └─ workspaceController.confirmOperation (workspaceController.js:L420-458)
     └─ socraticOperationsService.confirmWorkspaceOperation (L4390-4824)
        ├─ loadWorkflowState(workflowId) [asserts tenant match]
        ├─ IF action === 'cancel' (L4420-4432): status='CANCELLED' -> saveWorkflowState -> RETURN CANCELLED
        ├─ Assert confirm === true && workflow.status === 'PREVIEW_READY'
        │
        ├─ [BRANCH A] workflow.workflow_type === 'document_table_sync' (L4438-4486):
        │    └─ executeDocumentTableSyncConfirm (documentTableSyncService.js:L1069-1450)
        │       ├─ merges editedMutations (row_index, include, after), checks NOT NULL vs allowPartialNullable
        │       ├─ withTransaction: executes INSERT / UPDATE / DELETE scoped by tenant predicate
        │       ├─ refreshWorkspaceTableMetadata() + invalidateWorkspaceMetadataCache()
        │       └─ best-effort syncMutationsToGoogleSheet()
        │    └─ saveWorkflowState(EXECUTED) -> persistOperationTurnState -> RETURN EXECUTED (created/modified/deleted counts)
        │
        └─ [BRANCH B] Socratic / ReAct Operation (L4488-4824):
             ├─ IF editedEmails: verifies every recipient exists in preview & email address unchanged (400 if forged)
             ├─ IF mutationsPreview.length > 0:
             │    ├─ withTransaction: fast batch `UPDATE ... SET col = CASE id::text WHEN ... END` (or per-row fallback)
             │    │    with coerceValueForColumn() + `::jsonb` casts + tenant WHERE guard
             │    ├─ invalidateWorkspaceMetadataCache(businessId)  [NOTE: does NOT call refreshWorkspaceTableMetadata]
             │    └─ IF any table has `_google_row_index`: syncMutationsToGoogleSheet()
             ├─ Email dispatch (Promise.all): IF !dryRun -> emailService.sendIndividualEmail() (or jsonTransport if SMTP_TEST_MODE)
             ├─ Records DISPATCHED_EMAILS_BY_WORKFLOW.set(workflowId, dispatchedEmails)
             └─ saveWorkflowState(EXECUTED) -> persistOperationTurnState -> RETURN EXECUTED
```

### 2.4 Customer Inquiry & Gmail Reply Pipelines
```text
A) Support Inbox Draft: POST /api/businesses/:businessId/conversations/:conversationId/reply-draft
   └─ conversationController.generateConversationReplyDraft (L494-576)
      ├─ Requires x-user-id (401), open conversation, latest msg sender_type==='customer' (409)
      ├─ workspaceReplyService.generateWorkspaceCustomerReply(customerContext, last 5 msgs)
      ├─ conversationService.saveAiSuggestionForMessageAndConversation (FOR UPDATE lock, writes ai_draft_* + ai_citations)
      └─ RETURN { ai_draft_reply, citations, ai_suggestion } (NEVER sends message)

B) Gmail AI Suggest: POST /api/google/gmail/suggest-reply (gmailRoutes.js:L92-114)
   └─ assertGoogleServiceAllowed -> gmailService.generateAiDraftForGmailMessage (gmailService.js:L212-273)
      └─ workspaceReplyService.generateWorkspaceCustomerReply -> RETURN { success, draft, citations }

C) Gmail Send Reply: POST /api/google/gmail/reply (gmailRoutes.js:L65-89)
   └─ assertGoogleServiceAllowed -> gmailService.sendGmailThreadReply (RFC 2822 base64url via Gmail API v1)
```

### 2.5 Direct Sheet Management Endpoints (`/api/sheets/*`, `/api/businesses/:id/sheets/*`, `/api/google/sheets/*`)
```text
CSV Upload/Append: sheetController.uploadProducts (L106-304)
  -> detectEntityFromCsv -> createOrRegisterDynamicTableFromCsv -> parseAndValidate[Products|Sheet]Csv
  -> import[Products|SheetRecords]ToDatabase (withTransaction + BIGINT widen + ADD COLUMN + refreshWorkspaceTableMetadata)

Google Sheet Import: POST /api/google/sheets/import -> googleSheetsSyncService.importGoogleSheetToPostgres (L196-404)
  -> Sheets v4 values.get -> create/replace table with `_google_row_index` -> upsert google_sheet_sync_metadata

NL Query: POST .../sheets/query -> sheetController.querySpreadsheet (L427-528)
  -> discoverTableSchemaCached -> interpretNaturalLanguageQuery (fast tier)
  -> IF op in [update,update_many,create,delete]: executeMutation(confirm:false) [preview]
  -> ELSE: executeSpreadsheetQuery -> buildHighlightedRows -> summarizeQueryRowsWithAi

NL Mutate: POST .../sheets/mutate|mutation -> sheetController.mutateSpreadsheet (L537-636)
  -> IF !body.mutation: interpretNaturalLanguageQuery(isMutation:true)
  -> IF !confirm && op==='filter': executeSpreadsheetQuery
  -> ELSE: executeMutation(confirm, expectedPreviewHash) -> [confirm:true: FOR UPDATE + SHA-256 hash check + SQL + refreshWorkspaceTableMetadata + syncMutationsToGoogleSheet]

Manual Row Ops:
  • POST .../row  -> insertSheetRow (L646-811) -> import[Products|SheetRecords]ToDatabase(mode:'append') -> syncMutationsToGoogleSheet
  • PATCH .../rows-> updateSheetRows (L821-1061) -> withTransaction UPDATE + refreshWorkspaceTableMetadata -> syncMutationsToGoogleSheet
  • DELETE .../:e -> deleteSheetTable (L1068-1091) -> deleteSheetForWorkspace (deletes rows, metadata, sync_metadata, drops empty custom tables)
```

### 2.6 Document Ingestion & Lifecycle Endpoints
```text
Upload: POST /api/workspace/documents/upload (workspaceController.js:L190-279)
  ├─ .csv -> createOrRegisterDynamicTableFromCsv -> parseAndValidateSheetCsv -> importSheetRecordsToDatabase
  └─ .pdf/.md/.txt -> documentIngestionService.ingestDocument (L798-1009)
       -> extractPagesFromPdf (unpdf) -> chunkDocumentPages (260w + 32-45w intra-section overlap + breadcrumb + doc_type)
       -> embeddingService.embedDocuments (gemini-embedding-001, 768-dim L2-normalized, batch 20)
       -> PG insert workspace_documents + workspace_document_chunks (with search_tsv + embedding) + memory cache update

Edit/Re-index: PATCH /api/{workspaces/:id,workspace}/documents/:docIdentifier (L632-656)
  -> updateDocumentContentById (re-chunk + re-embed + transactional PG replace + cache sync)

Delete: DELETE /api/{workspaces/:id,workspace,businesses/:id}/documents/:docIdentifier (L664-703)
  -> deleteDocumentById (PG cascade + memory cache eviction)

Active/Deprecated Toggle: setDocumentActiveState(workspaceId, docId, isActive) exists in documentIngestionService.js:L1241-1297,
  NOT wired to any HTTP route or frontend UI button yet.
```

### 2.7 Bulk Announcements Pipeline
```text
Draft: POST /api/businesses/:businessId/announcements/draft (announcementController.js:L49-151)
  -> buildAnnouncementDraftPrompt -> generateAiAnnouncementDraft (reasoning tier)
  -> extractAndValidateAudienceTargeting (blocks ambiguous/unsupported attrs -> status:'clarification_needed')
  -> getCustomersMatchingAnnouncementCriteria (queries `users` or `workspace_contacts`)
  -> saveAnnouncementDraft (PG `announcements` status='draft') -> 201

Send: POST /api/businesses/:businessId/announcements/:announcementId/send (L160-261)
  -> requires body.confirm === true -> announcementService.sendAnnouncementCampaign (L247-492)
  -> validateSmtpConfig -> FOR UPDATE lock (draft -> sending, 409 if already sent)
  -> sequential sendIndividualEmail() + immediate upsert into `announcement_recipients`
  -> finalize status ('sent' | 'partially_sent' | 'failed')
```

---

## 3. IMMUTABLE FRONTEND <-> BACKEND CONTRACTS

### 3.1 Endpoint Registry Table

| Method | Route | Controller / Handler | Frontend Caller(s) | Purpose |
|---|---|---|---|---|
| GET | `/api/health` | `healthRoutes` | `api.ts:checkBackendHealth` | Health/DB check |
| POST | `/api/auth/{demo,login,register}` | `authRoutes` | `LandingPage.jsx` | User auth / demo login |
| GET | `/api/auth/me` | `authRoutes` | `api.ts:getCurrentUserApi` | Session user + workspaces |
| GET/POST | `/api/auth/google/{url,callback,status,logout}` | `googleAuthRoutes` | `LandingPage`, `TopHeader`, `CompanyDashboard`, `SheetManagementPanel`, `KnowledgeSourceBar` | Google OAuth2 login/link |
| GET/POST/PATCH | `/api/workspaces`, `/api/workspaces/:id` | `userWorkspaceRoutes` | `TopHeader.jsx` | List/create/rename workspaces |
| GET/POST/DELETE | `/api/workspaces/:id/{shares,share}` | `userWorkspaceRoutes` | `TopHeader.jsx` | Workspace collaborator sharing |
| GET/POST/DELETE | `/api/{workspaces,businesses}/:id/contacts*` | `workspaceContactsController` | `CompanyDashboard.jsx` | Workspace contacts & CSV upload |
| POST/GET/PATCH | `/api/businesses`, `/api/businesses/:id` | `businessController` | `api.ts` (legacy alias) | Business CRUD |
| POST | `/api/businesses/:id/customers` | `customerController` | `CustomerPortal.jsx` (`customerSlice`) | Register customer |
| GET/POST/PATCH | `/api/businesses/:id/conversations*` | `conversationController` | `CustomerPortal.jsx`, `CompanyDashboard.jsx` (`companySlice`, `customerSlice`) | Customer chat, company inbox, reply-draft |
| GET/POST | `/api/businesses/:id/announcements*` | `announcementController` | `CompanyDashboard.jsx` (`companySlice`) | History, draft, confirmed send |
| GET | `/api/sheets/tables` | `sheetController.getBusinessTablesList` | `SheetManagementPanel.tsx`, `workspacePrefetch.ts` | Discover all tables + rows |
| GET/DELETE | `/api/sheets/:entity` | `sheetController.{getProductsList,deleteSheetTable}` | `SheetManagementPanel.tsx` (`sheetSlice`) | Fetch rows / delete table |
| POST | `/api/sheets[/:entity]/{upload,append}` | `sheetController.uploadProducts` | `SheetManagementPanel.tsx` (`sheetSlice`) | CSV upload / append |
| POST | `/api/businesses/:id/sheets/query` | `sheetController.querySpreadsheet` | `SheetManagementPanel.tsx` (`sheetSlice`) | Single-table NL query |
| POST | `/api/sheets/mutation` (alias `/mutate`) | `sheetController.mutateSpreadsheet` | `SheetManagementPanel.tsx` (`sheetSlice`) | 2-stage sheet mutation |
| POST/PATCH | `/api/sheets/:entity/{row,rows}` | `sheetController.{insertSheetRow,updateSheetRows}` | `SheetManagementPanel.tsx` (`sheetSlice`) | Add row / inline cell edits |
| GET/POST | `/api/google/gmail/{inbox,reply,suggest-reply}` | `gmailRoutes` | `CompanyDashboard.jsx` | Gmail inbox, AI draft, send |
| GET/POST | `/api/google/sheets/{list,import,synced}` | `googleSheetsRoutes` | `SheetManagementPanel.tsx`, `workspacePrefetch.ts` | Google Sheets import/sync |
| GET/POST | `/api/google/docs/{list,import}` | `googleDocsRoutes` | `KnowledgeSourceBar.tsx` | Google Docs import to RAG |
| GET/POST/PATCH/DELETE | `/api/workspace/documents*` (+ `/api/workspaces/:id/documents/:docId*`) | `workspaceController` | `SheetManagementPanel.tsx`, `CitationInspectorModal.tsx`, `workspacePrefetch.ts` | Doc list, upload, chunk inspect, edit, delete |
| POST | `/api/workspace/demo/seed` | `workspaceController.seedDemoWorkspace` | `SheetManagementPanel.tsx` | 1-click demo seed |
| POST | `/api/workspace/execute` | `workspaceController.executeOperation` | `useB2BOperationsWorkflow.ts` (`SheetManagementPanel`, `SocraticOperationsWorkbench`) | Primary AI command endpoint |
| POST | `/api/workspace/resolve-socratic` | `workspaceController.resolveSocratic` | `useB2BOperationsWorkflow.ts` (`B2BActionStagePanel`) | Turn 2 Socratic option resolution |
| POST | `/api/workspace/confirm-operation` | `workspaceController.confirmOperation` | `useB2BOperationsWorkflow.ts` (`B2BActionStagePanel`) | Turn 3 confirm or cancel |

### 3.2 Exact Request & Response Contracts

```ts
// --- REQUESTS (all carry X-User-Id header when authenticated) ---
interface WorkspaceExecuteRequest {
  business_id: string;                 // backend also accepts workspace_id/workspaceId/businessId
  prompt: string;                      // backend also accepts instruction/query/message
  entity?: 'user' | 'customer' | string; // defaults 'user'; table name if not user/customer
  table_name?: string;                 // backend also accepts active_table
  session_id?: string;                 // optional; backend defaults `ws:${businessId}:${entity}`
  conversation_history?: ConversationHistoryTurn[]; // last 5 turns
  history?: ConversationHistoryTurn[];              // alias sent identically by api.ts
  customer_context?: { customer_name?: string; customer_email?: string; reference_id?: string; inquiry_id?: string };
}
interface ConversationHistoryTurn {
  turn_index: number; user_prompt: string; resolved_intent: string;
  target_table: string | null; matched_row_ids: Array<string | number>;
  applied_filter_summary: string; assistant_response_summary: string;
}
interface ResolveSocraticRequest { business_id: string; workflow_id: string; selected_options: Record<string, string>; }
interface ConfirmOperationRequest {
  workflow_id: string; business_id: string; action: 'confirm' | 'cancel'; confirm: boolean; dry_run?: boolean;
  edited_emails?: Array<{ customer_identifier: string; recipient_email: string; subject: string; body: string; metadata?: Record<string, unknown> }>;
  edited_mutations?: Array<{ row_index: number; row_identifier?: string | number; operation: 'create'|'update'|'delete'; after?: Record<string, unknown>; include: boolean }>;
  allow_partial_nullable?: boolean;
}
// NOTE contract drift: shared/types/contracts.ts:L370 types AnnouncementDraftRequest as `{ prompt }`,
// but api.ts:L335 and announcementController.js:L52 strictly use `{ announcement: string }`.

// --- RESPONSE STATUS VARIANTS CONSUMED BY UI ---
type WorkspaceExecuteResponse =
  | { status: 'CONVERSATIONAL'; conversational?: boolean; intent?: string; message: string; answer?: string;
      target_entity?: string; matched_row_ids?: Array<string|number>; rows?: Array<Record<string,unknown>>;
      matched_rows_by_table?: Record<string, Array<Record<string,unknown>>>;
      highlighted_rows?: Array<{ table_name: string; row_identifier: string|number; row_data?: Record<string,unknown> }>;
      citations?: Citation[]; }
  | { status: 'SHEET_QUERY'; intent: 'sheet_query'; entity: string | null; prompt: string; message: string; answer?: string;
      query_status?: 'ok' | 'clarification_needed'; count?: number; rows?: Array<Record<string,unknown>>;
      matched_ids?: Array<string|number>; highlighted_rows?: Array<{ table_name: string; row_identifier: string|number }>;
      interpretedQuery?: Record<string,unknown>; applied_filter_summary?: string; fast_path?: boolean; citations: Citation[]; }
  | { status: 'SHEET_MUTATION'; intent: 'sheet_mutation'; entity: string | null; prompt: string; message: string; fast_path?: boolean; citations: Citation[]; }
  | { status: 'CLARIFICATION_REQUIRED'; workflow_id: string; target_entity?: string; matched_row_ids?: Array<string|number>;
      conflict_summary: string; affected_rows_count: number; conflicting_rows_count: number;
      socratic_questions: Array<{ question_id: string; question_text: string; options: Array<{ option_id: string; label: string; rule_interpretation: string }> }>;
      citations: Citation[]; }
  | { status: 'PREVIEW_READY'; workflow_id: string; workflow_type?: 'socratic_b2b' | 'document_table_sync';
      target_entity?: string; matched_row_ids?: Array<string|number>; message?: string; rows?: Array<Record<string,unknown>>;
      highlighted_rows?: Array<{ table_name: string; row_identifier: string|number }>;
      mutations_preview: Array<{ table_name?: string; row_index?: number; row_identifier?: string|number; operation?: 'create'|'update'|'delete';
        before?: Record<string,unknown>; after?: Record<string,unknown>; missing_fields?: string[];
        duplicate_warning?: string|null; unmatched_warning?: string|null; include?: boolean }>;
      emails_preview: Array<{ recipient_email: string; customer_identifier: string; subject: string; body: string;
        metadata?: { applied_rule?: string; row_identifier?: string|number; voucher_amount?: string|number; option_id?: string } }>;
      email_draft_template?: { subject: string; body: string };
      // document_table_sync specific fields (UI NEVER uses `sync_operations`; it reads `mutations_preview`):
      operation_mode?: 'create'|'update'|'delete'|'mixed'; requires_field_completion?: boolean; missing_columns?: string[];
      table_columns?: Array<{ name: string; type: string; required: boolean; nullable: boolean; storage_type?: string; description?: string; representative_values?: unknown[] }>;
      source_documents?: Array<{ doc_id: string; filename: string; page_count: number; chunk_count: number }>;
      citations: Citation[]; }
  | { status: 'EXECUTED'; workflow_id: string; target_entity?: string; updated_rows_count: number;
      created_rows_count?: number; modified_rows_count?: number; deleted_rows_count?: number;
      dispatched_emails_count: number; dispatched_emails?: Array<Record<string,unknown>>; citations?: Citation[]; }
  | { status: 'CANCELLED'; workflow_id: string; target_entity?: string; message?: string; };

interface Citation { source_type: 'document' | 'table'; source_name: string; locator: string; excerpt: string; source_id?: string; }
```

### 3.3 Critical Frontend Behavioral Dependencies
- **Row Highlighting (`useB2BOperationsWorkflow.ts:L411-523`, `sheetSlice.js:L535-589`)**: On `CONVERSATIONAL` with non-empty `rows`/`matched_rows_by_table` or `SHEET_QUERY` with `Array.isArray(res.rows)`, UI dispatches `applySheetQueryPayload`, stripping `table_name`, `_table_name`, `_row_id` and highlighting `highlighted_rows[].row_identifier` / `matched_ids`.
- **Inline Cell Editing (`B2BActionStagePanel.tsx:L314-1398`)**: For `workflow_type==='document_table_sync'`, UI renders editable grid from `mutations_preview` + `table_columns`, sends `edited_mutations` + `allow_partial_nullable` on confirm. For Socratic/email previews, UI initializes master email editor from `email_draft_template` (fallback `emails_preview[0]`) and sends `edited_emails` on confirm.
- **Socratic Auto-Select (`useB2BOperationsWorkflow.ts:L530-536`)**: Automatically pre-selects `options[0].option_id` per question.
- **Document Sync Executed Branch (`B2BActionStagePanel.tsx:L1401-1404`)**: Detects doc-sync completion via `created_rows_count !== undefined || deleted_rows_count !== undefined || modified_rows_count !== undefined`.

---

## 4. DATABASE SCHEMA, MULTI-TENANCY & TRANSACTION MODEL

### 4.1 Static PostgreSQL Tables (Effective Post-Migration `002`–`016` + Phase 1 JS)

| Table | PK & FKs | Key Columns & Types | Indexes & Constraints |
|---|---|---|---|
| `schema_migrations` | `filename VARCHAR(255)` PK | `applied_at TIMESTAMPTZ` | Tracks SQL + `phase1_hybrid_rag_and_memory.js` |
| `users` *(was `customers`)* | `id UUID` PK | `name VARCHAR(255)`, `email VARCHAR(320)`, `password VARCHAR(255)`, `created_at`, `updated_at` | `UNIQUE(email)` |
| `workspaces` *(was `businesses`)* | `id UUID` PK; `user_id` FK `users(id)` | `name VARCHAR(255) NOT NULL`, `created_at` | `CHECK(char_length(btrim(name))>0)` |
| `workspace_shares` | `(workspace_id, user_id)` PK; FKs to `workspaces`,`users` | `role VARCHAR(32) DEFAULT 'editor'`, `created_at` | `idx_workspace_shares_user_id (user_id)` |
| `workspace_documents` | `doc_id UUID` PK; `workspace_id` FK `workspaces`; `user_id` FK `users` | `filename VARCHAR(255)`, `mime_type`, `page_count INT`, `chunk_count INT`, `full_text TEXT`, `is_active BOOLEAN DEFAULT true`, `doc_type TEXT DEFAULT 'general'`, timestamps | `(workspace_id, created_at)`, `(workspace_id, LOWER(filename))` |
| `workspace_document_chunks` | `chunk_id UUID` PK; `doc_id`/`workspace_document_id` FK `workspace_documents`; `workspace_id` FK `workspaces`; `user_id` FK `users` | `filename`, `page_number INT`, `chunk_index INT`, `section_title`, `raw_text TEXT`, `locator TEXT`, `breadcrumb_header TEXT`, `enriched_text TEXT`, `extracted_entities JSONB`, `embedding halfvec(768)` *(or `vector(768)`)*, `search_tsv tsvector`, `is_active BOOLEAN DEFAULT true`, `doc_type TEXT DEFAULT 'general'`, `token_count INT`, `overlap_chars INT` | B-Tree `(workspace_id, filename, page_number, chunk_index)`; B-Tree `(workspace_id, is_active, doc_type)`; GIN `extracted_entities`; GIN `search_tsv`; GIN `enriched_text gin_trgm_ops`; HNSW `embedding halfvec_cosine_ops WITH (m=8, ef_construction=32)` |
| `workspace_table_metadata` | `id UUID` PK; `workspace_id` FK `workspaces` | `table_name TEXT`, `source_filename TEXT`, `row_count BIGINT`, `primary_key_column TEXT`, `email_column TEXT`, `columns_profile JSONB`, `sample_rows JSONB`, `table_summary TEXT`, `updated_at` | `UNIQUE(workspace_id, table_name)`, `(workspace_id)` |
| `workspace_turn_memory` | `id UUID` PK | `workspace_id UUID`, `session_id TEXT`, `turn_number INT`, `entity TEXT DEFAULT 'user'`, `user_intent_summary TEXT`, `action_taken TEXT`, `touched_tables JSONB`, `touched_row_keys JSONB`, `touched_doc_citations JSONB`, `outcome_summary TEXT`, `created_at` | `idx_turn_memory_ws_session_created (workspace_id, session_id, created_at DESC)` |
| `socratic_workflows` | `workflow_id UUID` PK; `business_id` FK `workspaces` | `workspace_id UUID`, `status VARCHAR(64)`, `prompt TEXT`, `payload JSONB`, `created_at`, `updated_at` | `(business_id, updated_at DESC)`, `(workspace_id)` |
| `google_auth_tokens` | `user_id UUID` PK FK `users` | `email`, `name`, `picture`, `access_token`, `refresh_token`, `expiry_date BIGINT`, `is_env_connected BOOLEAN`, `updated_at` | 1 row per user |
| `google_sheet_sync_metadata` | `id UUID` PK; `business_id`/`workspace_id` FK `workspaces`; `workspace_document_id` FK `workspace_documents` | `table_name VARCHAR(128)`, `google_spreadsheet_id`, `google_sheet_tab_name`, `column_letter_map JSONB`, `row_count INT`, `last_synced_at` | `UNIQUE(business_id, table_name)` |
| `workspace_contacts` | `id UUID` PK; `workspace_id` FK `workspaces` | `workspace_name`, `panel_type TEXT ('filtered'\|'workspace_csv')`, `email TEXT`, `customer_name`, `metadata JSONB`, timestamps | `UNIQUE(workspace_id, panel_type, email)`, `(LOWER(email))` |
| `conversations` | `id UUID` PK; `business_id` FK `workspaces`; `customer_id` FK `users` | `workspace_id`, `status ('open'\|'closed')`, `ai_draft_reply`, `ai_draft_category`, `ai_draft_missing_info JSONB`, `ai_draft_citations JSONB`, `ai_draft_message_id`, `ai_draft_updated_at` | `(business_id)`, `(business_id, customer_id)`, `(workspace_id)` |
| `messages` | `id UUID` PK; `conversation_id` FK `conversations` | `sender_type ('customer'\|'agent')`, `content TEXT`, `ai_suggestion`, `ai_category`, `ai_missing_info JSONB`, `ai_citations JSONB`, `created_at` | `(conversation_id, created_at ASC, id ASC)` |
| `announcements` | `id UUID` PK; `business_id` FK `workspaces` | `workspace_id`, `announcement_prompt`, `subject`, `body`, `target_criteria JSONB`, `audience_description`, `status ('draft'\|'sending'\|'sent'\|'partially_sent'\|'failed')`, `total_recipients`, `sent_count`, `failed_count`, `sent_at` | `(business_id, created_at DESC)`, `(workspace_id)` |
| `announcement_recipients` | `id UUID` PK; `announcement_id` FK `announcements`; `customer_id` FK `users` | `customer_name`, `email`, `status ('sent'\|'failed')`, `error_message`, `sent_at` | `UNIQUE(announcement_id, email)` |
| `context_entries` | `id BIGSERIAL` PK; `business_id` FK `workspaces` | `workspace_id`, `category`, `title`, `content`, `source_file` | `UNIQUE(business_id, category, title)` |
| `products` *(built-in sheet)* | `id UUID` PK; `business_id` FK `workspaces` | `workspace_id`, `name`, `category`, `description`, `best BOOL`, `color`, `discount NUMERIC`, `ordered INT`, `images`, `size TEXT/JSONB`, `price NUMERIC` *(live Veloura also has `stock`)* | B-Tree indexes on tenant + filter cols |
| `electronics_inventory`, `grocery_inventory` | `id UUID` PK; `business_id` FK `workspaces` | Built-in domain sheet schemas from migration `006` | B-Tree indexes on tenant + domain cols |

### 4.2 Dynamic Uploaded Sheet/CSV Tables & Multi-Tenancy
- **Naming**: Sanitized lowercase snake_case (`replace(/[^a-z0-9_]/gi, '_')`); protected system tables cannot be dropped; built-in shared tables (`products`, `orders`, `electronics_inventory`, `grocery_inventory`) are row-deleted, never `DROP TABLE`d.
- **System Columns**: `id UUID PK DEFAULT gen_random_uuid()`, `business_id UUID NOT NULL FK workspaces(id)`, `workspace_id UUID FK workspaces(id)`, `created_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`, plus `_google_row_index INT` if Google-Sheet-synced.
- **Tenant Isolation**: Dual predicate `(business_id = $1 OR workspace_id = $1)` whenever both columns exist; both columns receive the same workspace UUID on insert.
- **Type Inference & Coercion**: CSV sampling maps `boolean->BOOLEAN`, `integer->BIGINT` (leading-zero or >15 digits stay `VARCHAR(255)`), `number->NUMERIC(18,2)`, `date->DATE`, else `VARCHAR(255)`. Imports auto-widen `INT`/`SMALLINT` to `BIGINT` and `ALTER TABLE ADD COLUMN IF NOT EXISTS <col> TEXT`. JSON/nested maps are coerced via `coerceValueForColumn` and cast `::jsonb`.
- **Metadata Sync**: `refreshWorkspaceTableMetadata()` profiles rows, creates `idx_wtm_*` indexes, upserts `workspace_table_metadata`, and clears 5-min WeakMap TTL caches in both `workspaceTableMetadataService` and `sheetSchemaService`.

### 4.3 DB Access Layer (`backend/db/index.js:L1-99`)
- Exports: `getPool()`, `setPool(customPool)`, `query(text, params=[])`, `withTransaction(callback)`.
- Pool limits: `max: Math.min(6, Number(env.pgPoolMax) || 6)`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 10000`. Strips `?sslmode=...` from `DATABASE_URL` when explicit `DB_SSL` is set.
- **Read-only transaction support**: None currently (`withTransaction` runs plain `BEGIN` / `COMMIT` / `ROLLBACK`; no `SET TRANSACTION READ ONLY` helper exists).

---

## 5. REUSABLE PRIMITIVES CATALOG (EXACT SIGNATURES)

- **RAG & Embeddings (`backend/src/services/rag/`)**:
  - `embeddingService.js`: `embedQuery(text)`, `embedDocuments(texts, {batchSize=20, taskType='RETRIEVAL_DOCUMENT'})` -> `{ok, vectors, literals, fallbackReason?}`, `l2Normalize(vec)`, `formatPgVectorLiteral(vec)`. Strictly bound to `gemini-embedding-001` (768-dim).
  - `documentIngestionService.js`: `ingestDocument({businessId, userId, filename, buffer, ...})`, `listDocumentsForBusiness(businessId, {includeInactive=false})`, `getChunksForBusiness(businessId, {includeInactive=false})`, `setDocumentActiveState(wsId, docId, isActive)`, `updateDocumentContentById({businessId, docId, content})`, `deleteDocumentById({businessId, docId})`, `prewarmWorkspaceDocumentCaches(businessId)`. *Side effect*: `listDocumentsForBusiness` cold-cache fires `DELETE` cleanup of legacy CSV/Sheet rows in `workspace_documents`.
  - `crossRagService.js`: `hybridSearchDocumentChunks({workspaceId, query, expandedQueries=[], docTypes=null, topK=6})` (PG RRF k=60: `halfvec_cosine_ops` Top-20 + `ts_rank_cd`/`word_similarity` Top-20; graceful lexical fallback), `fetchReferencedDocumentCoalescedChunks({workspaceId, prompt, ...})`, `verifyCitations(claimed, retrievedChunks, retrievedRows)`, `buildDocumentCitation(chunk)`, `buildTableRowCitation(tableName, row, idx)`, `resolveRowIdentifier(row, idx, schema)`.
  - `contextRetrievalService.js`: `detectConversationalIntent(msg)`, `extractQueryKeywords(msg)`, `retrieveRelevantContextForBusiness(businessId, msg, limit)` (legacy `context_entries` + sheets).
- **Memory (`backend/src/services/memory/turnMemoryService.js`)**:
  - `recordTurnState({workspaceId, sessionId, turnNumber, entity, userIntentSummary, actionTaken, touchedTables, touchedRowKeys, touchedDocCitations, outcomeSummary})` (caps `<=25` keys/turn, `<=120` tok/turn; falls back to in-memory Map on mock pools).
  - `getCompactMemoryWindow(workspaceId, sessionId, maxTurns=5, maxTokens=600)` -> `{turns, formattedBlock, estimatedTokens, latestTouchedTables, latestTouchedRowKeys}`.
  - `clearSessionMemory(workspaceId, sessionId)`.
- **Schema, Metadata & Coercion (`sheets/` + `utils/`)**:
  - `workspaceTableMetadataService.js`: `listWorkspaceTableMetadataCached(workspaceId)` (WeakMap pool-keyed, 300s TTL), `refreshWorkspaceTableMetadata({client, workspaceId, tableName, sourceFilename})`, `invalidateWorkspaceMetadataCache(wsId, tableName)`.
  - `sheetSchemaService.js`: `discoverTableSchema(tableName, businessId, {useCache, prefetchedMetadata, skipSampleQuery})`, `findColumnDef(schema, fieldName)`, `quoteIdentifier(id)`, `normalizeEntityName(raw)`, `ensureTableExists(schema)`.
  - `schemaPromptSerializer.js`: `serializeTableForPrompt(tableEntry, {includeMutability, compact})`, `SCHEMA_TRUTH_PRECEDENCE_RULE`.
  - `columnCoercion.js`: `coerceValueForColumn(colDef, colName, rawValue)`.
  - `sheetCsvImportService.js`: `normalizeSpreadsheetBuffer`, `createOrRegisterDynamicTableFromCsv`, `parseAndValidateSheetCsv`, `importSheetRecordsToDatabase`, `deleteSheetForWorkspace`.
- **Workflow Persistence (`operations/socraticWorkflowStore.js`)**:
  - `saveWorkflowState(workflow)` (**sync** in-memory `WORKFLOW_STORE` write + **fire-and-forget** async PG upsert), `loadWorkflowState(workflowId)` (memory-first, PG fallback), `clearWorkflowStoreGlobal()`.
- **Comms & External Sync (`comms/` + `sheets/googleSheetsSyncService.js`)**:
  - `emailService.js`: `sendIndividualEmail({to, subject, text})` (single-recipient only, honors `SMTP_TEST_MODE` via `jsonTransport`), `validateSmtpConfig()`, `setMailTransporter(t)`.
  - `gmailService.js`: `fetchPrimaryInboxMessages`, `sendGmailThreadReply`, `generateAiDraftForGmailMessage`.
  - `googleSheetsSyncService.js`: `syncMutationsToGoogleSheet(businessId, tableName, mutations)` (no-op unless table in `google_sheet_sync_metadata`), `importGoogleSheetToPostgres`.
- **LLM Gateway, Budget & Structured Outputs (`backend/src/services/llm/`)**:
  - `llmGatewayService.js`: `invokeLLM({tier, systemPrompt, userPrompt, expectJson, jsonSchema, temperature, maxTokens, operationName, timeoutMs, excludeCandidates})` -> `{text, provider, model, candidateKey, tier, fallbackUsed, attemptedCandidates, usage:{inputTokens,outputTokens,cachedTokens}, durationMs}`. 2-tier waterfall (`L94-135`) with circuit-breaker cooldowns, short-cooldown wait/retry, and tier-downgrade fallback (`L500-725`); 50-entry diagnostics buffer (`getRecentLLMDiagnostics`, `setAdapterOverrides`).
  - `providerAdapters.js`: `callOpenAICompatible`, `callGeminiFallback`, `sanitizeModelOutputText`, `ModelHealthRegistry`, `getGatewayHealthSnapshot`, `resetGatewayHealth`.
  - `structuredOutputService.js`: `invokeStructuredLLM({systemPrompt, userPrompt, promptBlocks, zodSchema, jsonSchema, modelTier, maxInputTokens=4500, stage, providerFn})` -> `{data, meta}` (pre-flight `enforceTokenBudget`, Zod validate, max 1 fast-tier targeted repair, max 1 cross-provider retry on live gateway).
  - `tokenBudgetService.js`: `estimateTokens(text)` (`ceil(len/3.5)`), `enforceTokenBudget(blocks, maxInputTokens=4500)` (trims RRF chunks -> memory -> SQL rows; never trims protected static prefix or user prompt).
  - `promptTemplates.js`: `OPS_ANALYST_SYSTEM_PROMPT`, `CUSTOMER_CARE_SYSTEM_PROMPT`, `buildCacheOrderedPrompt(...)`.
  - `schemas.js`: `IntentAndExpansionSchema`, `ToolPayloadSchemas` (5 tools), `ReActStepSchema` (with `z.preprocess` action/thought normalizer).

---

## 6. ORCHESTRATION TANGLE, DUPLICATION & FAILURE MODES MAP

### 6.1 Monolith Breakdown (Files > 500 LOC in Orchestration/Routing)

| File (LOC) | Internal Responsibilities by Line Range |
|---|---|
| `socraticOperationsService.js` (4,515) | `L1-324` schemas/regexes; `L325-918` table projection, notification/conditional/secondary-table/fast-path heuristics, value equality; `L919-1175` email extraction & multi-table recipient directory; `L1176-1607` legacy Turn 1 conflict analysis LLM (`analyzeCrossDocumentOperation`); `L1608-1753` citations & Socratic option resolver; `L1754-2599` Turn 2 preview compiler (`compileResolutionPreview`, still called by `resolveSocraticWorkflow`); `L2600-3683` single-table direct-email shortcut (`tryExecuteDirectTableEmailOperation`, ~1,080 LOC); `L3684-3803` history+memory helpers; `L3804-4303` master dispatcher (`executeWorkspaceOperation` splitting live Phase 2/3 vs legacy mock path); `L4315-4835` Turn 2 resolve + Turn 3 transactional confirm/cancel + email dispatch. |
| `workspaceReadService.js` (2,396) | `L1-307` schema/SQL arithmetic + doc arithmetic regex extraction; `L308-956` huge custom JSON read-plan validator (`validateReadPlan`); `L957-1101` single-table SQL builder (`executeReadQuery`); `L1102-1631` Option B dependent lookup + dynamic join-pair inference + cross-table math (`executeDependentLookupQuery`, `joinAndEvaluateCrossTableComparisons`); `L1632-1815` table/passage scoring & follow-up ID chaining; `L1816-2398` legacy 2-call read planner + synthesizer (`generateCrossSourceReadAnswer`); `L2399-2501` `executePreplannedSheetQuery`. |
| `toolRegistry.js` (1,950) | `L27-89` 5 tool JSON definitions; `L91-414` audience-table isolation (`selectAudienceRecipientTables`) & reserve-buffer regex extractor (`extractSecondaryReserveRule`); `L415-686` LLM read-arg normalizer (filter/sort/join alias + invalid-column drop on `<=100` row tables); `L687-801` row compaction & customer redaction; `L802-1092` live table loader, relative numeric evaluator (`+`/`-`/`*`), fuzzy row matcher (`findMatchingLiveRow`); `L1093-2060` Zod arg preprocessing & 5 tool executors (`search_docs`, `query_tables_with_lookup`, `propose_table_mutations`, `draft_emails`, `ask_socratic_clarification`). |
| `documentTableSyncService.js` (1,320) | `L1-185` schema & null/domain-literal helpers; `L186-341` source document resolver; `L342-486` active-table context builder; `L487-579` LLM extraction (`extractDocumentTableOperations`); `L580-1000` deterministic missing-field/duplicate-PK/unmatched-row preview auditor; `L1001-1068` `planDocumentTableSync`; `L1069-1450` transactional Stage 2 confirm (`executeDocumentTableSyncConfirm`). |
| `reactAgentService.js` (1,149) | `L24-128` customer text sanitizer, citation verifier, multi-hop state adapter; `L129-380` step prompt builder + final read result builder; `L381-454` raw-thought detector, grounded fallback answer, priority token collector; `L455-1225` bounded 3-step ReAct loop (`runBoundedReActLoop`), premature `preview_ready`/`final_answer` nudges, Socratic/preview workflow builder, force-synthesis termination. |
| `fastTableQueryService.js` (1,135) | `L1-203` regex allow/deny classifiers (`isBasicTableQueryCandidate`, `isBasicTableMutationCandidate`); `L204-662` token scoring, multi-table span detector, relational-comparison guard, `resolveSingleTableTarget`; `L663-966` row redaction, deterministic summary, AI summary, concept coverage gate; `L967-1236` `tryExecuteFastTableQuery`, `promptReferencesWorkspaceDocument`, `tryRouteBasicTableMutation`. |
| `workspaceIntentRouter.js` (1,077) | `L1-476` source formatter, doc-sync directive regex, operational intent precedence rules, cross-source read heuristics; `L477-749` **legacy** `routeWorkspaceIntent` (only runs when `hasCustomWorkspaceGeminiGenerator()` is true); `L751-890` table-name resolver, audience-scope regex, substantive-inquiry guard; `L891-1151` **live** `classifyIntentAndExpandQueries`. |
| `queryRouterService.js` (866) | `L59-459` column role classifier & `discoverWorkspaceSources` (still used everywhere); `L470-932` legacy regex HOP_1/HOP_2 multi-hop engine (only reached by legacy mock path). |

### 6.2 Competing Paths & Duplicate Logic
- **4 Separate Intent Routers**: (1) `fastTableQueryService` regex interceptors, (2) live `classifyIntentAndExpandQueries` (`workspaceIntentRouter.js:L891`), (3) legacy `routeWorkspaceIntent` (`L477`, active only under `hasCustomWorkspaceGeminiGenerator()`), and (4) `sheetQueryPromptBuilder.interpretNaturalLanguageQuery` (which also auto-flips between read & mutation in `sheetController.js:L469,L595`).
- **3 Separate SQL Read Engines**: `sheetQueryService.buildParameterizedSelectQuery` (single-table), `workspaceReadService.executeReadQuery` + Option B `executeDependentLookupQuery` (multi-table/ReAct), and `crossRagService.loadTableRowsForSchema` (keyword ILIKE loader).
- **3 Separate Mutation Preview + Commit Engines**: `sheetMutationService` (single-table SHA-256 preview), `documentTableSyncService` (doc-to-active-table create/update/delete), and `toolRegistry.propose_table_mutations` + `socraticOperationsService.compileResolutionPreview` + `confirmWorkspaceOperation` (multi-table CASE batch update).
- **2 Separate Email Drafting Paths**: `toolRegistry.draft_emails` (live ReAct) vs. `socraticOperationsService.compileResolutionPreview` (Turn 2 Socratic resolve) & `tryExecuteDirectTableEmailOperation` (legacy mock path).
- **2 Separate Citation Builders**: `crossRagService.verifyCitations` + `reactAgentService.buildVerifiedCitationsList` vs. `socraticOperationsService.buildCrossSourceCitations`.

### 6.3 Custom DSLs vs. Raw SQL
- **Sheet Query/Mutation DSL (`sheetValidationService.ts` / `sheetQueryPromptBuilder.ts`)**: JSON `{ operation: 'filter'|'create'|'update'|'update_many'|'delete', filters:[{field,operator,value}], filter_logic:'AND'|'OR', sort:[{field,direction}], updates:[{field,action,value,unit,size_key}] }`.
- **Option B Cross-Table Read DSL (`workspaceReadService.js` / `toolRegistry.js`)**: JSON `{ table_queries:[{query_id,table_name,filters,calculation_filters,aggregates,calculations,order_by,limit}], dependent_lookups:[{lookup_id,source_query_id,source_join_column,target_table,target_join_column,match_mode}], cross_table_comparisons:[{left_source,left_column,operator,right_source,right_column,result_alias,threshold_filter}] }`. All SQL is constructed dynamically from validated JSON DSLs; zero LLM-generated raw SQL is ever executed.

### 6.4 Re-export Shims & Dead/Legacy Paths
- **33 Top-Level Shims**: `backend/src/services/*.{js,ts}` (1 line each) forwarding to `rag/`, `llm/`, `operations/`, `sheets/`, `memory/`, `comms/`. Required by older tests and scripts.
- **Dead / Mock-Only Paths**:
  - `socraticOperationsService.js:L3932-4303` (`routeWorkspaceIntent` -> `tryExecuteDirectTableEmailOperation` -> `executeMultiHopQuery` -> `analyzeCrossDocumentOperation`) ONLY executes when `hasCustomWorkspaceGeminiGenerator()` is true (unit tests). Note: `compileResolutionPreview` (`L1754-2574`) is **NOT dead** — it is still invoked live by `resolveSocraticWorkflow` (Turn 2)!
  - `contextRetrievalService.retrieveRelevantContextForBusiness` (`context_entries` table): legacy Phase 1 CSV-context path, used by `workflow.test.js`.
  - `workspaceReplyService.js:L55-81`: legacy path only runs when `hasCustomGenerator()` is true.
  - `documentIngestionService.setDocumentActiveState`: implemented & eval-tested, no HTTP route yet.

### 6.5 Model Variance & Multi-Provider Quirks
- **`providerAdapters.js`**: Injects `STRICT_OUTPUT_JSON_SCHEMA` into system prompt for OpenAI-compatible models; appends `"Respond with a valid JSON object only."` to avoid Groq HTTP 400; sets `reasoning_effort: 'low'` for `/gpt-oss/i` models (auto-dropped on 400); retries without `response_format` on 400; strips `<think>...</think>` and markdown fences; handles empty `content` by retrying leaner or checking `reasoning_content`; always passes explicit `max_tokens` to prevent Cloudflare's 256-token default; assigns 30-min cooldown on HTTP `410 Gone` deprecated models.
- **`llmGatewayService.js`**: Caps `groqReasoningBackupModel` to `850` output tokens (Groq 1000 OTPM free-tier limit); parses `"try again in Xs"` from Groq 429 bodies (`parseRetryAfterFromMessage`); supports short-cooldown retry wait + tier-downgrade (`reasoning` -> `fast`) before returning `503 LLM_GATEWAY_EXHAUSTED`.
- **`schemas.js` & `toolRegistry.js`**: `ReActStepSchema` preprocesses omitted `action`/`thought` or tool-named `action`; `toolRegistry` normalizes filter/sort/join aliases, drops empty `IN []` filters, drops unknown filter columns on small (`<=100` row) tables, and evaluates relative numeric strings (`"stock - 10"`).

---

## 7. TEST & EVAL HARNESS COUPLING MAP

| Test File | LOC | Type | Imports Directly From (Internal Services vs. HTTP App) | Mocked Dependencies | Breaks on Orch. Swap? |
|---|---:|---|---|---|---|
| `backend/test/workflow.test.js` *(in `npm test`)* | 2,636 | Integration/HTTP | **HTTP `app`**: `/api/businesses/*`, `/api/health`; **Direct**: `geminiService`, `emailService`, `sheetSchemaService`, `documentIngestionService`, `contextRetrievalService`, `promptBuilderService` | `setPool`, `setGeminiGenerator`, `setAnnouncementGeminiGenerator`, `setMailTransporter` | **NO** |
| `backend/test/sheetWorkflow.test.js` *(in `npm test`)* | 2,091 | Integration/HTTP | **HTTP `app`**: `/api/sheets/*`; **Direct**: `geminiService`, `sheetSchemaService`, `contextRetrievalService`, `sheetQueryService` | `setPool`, `setSheetGeminiGenerator` | **NO** |
| `backend/test/universalSheet.test.js` *(in `npm test`)* | 2,372 | Integration/HTTP | **HTTP `app`**: `/api/sheets/*`, `/api/workspace/execute` (test 44); **Direct**: `geminiService`, `sheetSchemaService`, `sheetMutationService`, `sheetQueryPromptBuilder`, `contextRetrievalService` | `setPool`, `setSheetGeminiGenerator`, `setWorkspaceGeminiGenerator` | **PARTIAL** (test 44 only) |
| `backend/test/workspaceContext.test.js` *(in `npm test`)* | 1,782 | Unit | **Direct**: `workspaceIntentRouter`, `workspaceReadService`, `socraticOperationsService`, `fastTableQueryService`, `documentIngestionService`, `workspaceTableMetadataService`, `sheetSchemaService`, `schemaPromptSerializer`, `crossRagService`, `geminiService`, `sheetQueryPromptBuilder` | `setPool`, `setWorkspaceGeminiGenerator`, `global.fetch` (asserts 3-model Gemini ceiling at L1334) | **YES** (4 orch. services) |
| `backend/test/documentTableSync.test.js` | 878 | Unit | **Direct**: `socraticOperationsService`, `fastTableQueryService`, `workspaceIntentRouter`, `workspaceController.confirmOperation`, `documentIngestionService`, `workspaceTableMetadataService`, `geminiService` | `setPool`, `setWorkspaceGeminiGenerator` | **YES** (3 orch. services) |
| `backend/test/stressRemediationFixes.test.js` | 903 | Unit | **Direct**: `operations/workspaceIntentRouter`, `operations/toolRegistry`, `rag/*`, `llm/*`, `utils/schemaPromptSerializer` | `require.cache` patches on `workspaceReadService`, `toolRegistry`, `providerAdapters`, `llmGatewayService` | **YES** (hardest coupling) |
| `backend/tests/phase1_rag_memory_eval.js` | 462 | Eval | **Direct**: `rag/documentIngestionService`, `rag/crossRagService`, `memory/turnMemoryService`, `db` | None (live DB + embeddings) | **NO** |
| `backend/tests/phase2_react_router_eval.js` | 757 | Eval | **Direct**: `operations/socraticOperationsService` (`execute/confirm/resolve`), `operations/toolRegistry`, `operations/workspaceReplyService`, `llm/*`, `rag/crossRagService`, `memory/turnMemoryService` | `SMTP_TEST_MODE='true'` | **YES** |
| `backend/tests/phase3_multimodel_eval.js` | 753 | Eval | **Direct**: `operations/socraticOperationsService` (`execute/confirm/resolve`), `operations/workspaceReplyService`, `llm/{providerAdapters,llmGatewayService}`, `memory/turnMemoryService` | `setAdapterOverrides`, `resetGatewayHealth`, `SMTP_TEST_MODE='true'` | **YES** (facade-safe) |
| `backend/tests/stress_test_{5_workspaces,realistic_5ws,realistic_7_scenarios}.js` (3 files) | 2,860 | Stress | **Direct**: `operations/socraticOperationsService` (`execute/confirm/resolve`), `operations/workspaceReplyService`, `llm/llmGatewayService`, `memory/turnMemoryService` | `SMTP_TEST_MODE='true'`, `resetGatewayHealth` | **YES** (facade-safe) |
| `backend/tests/{conversational_memory_verification,demo_workflow_verification,stress_test_runner,verify_all_4_scenarios,verify_three_new_scenarios}.js` (5 files) | 2,459 | Live-E2E | **HTTP `app`**: `/api/workspace/{execute,resolve-socratic,confirm-operation}`, `/api/sheets/*`; **Direct**: `socraticOperationsService.clearWorkflowStoreGlobal` | `SMTP_TEST_MODE='true'` (some), live DB+LLM | **YES (minor)** (only `clearWorkflowStoreGlobal`) |
| `backend/tests/{customer_response_test_runner,verify_custom_business_1111,verify_customer_inquiry_overhaul}.js` (3 files) | 564 | Live-E2E | **HTTP `app`** or direct `comms/` primitives only | `SMTP_TEST_MODE='true'` / live DB | **NO** |

---

## 8. STRANGLER RESET CUT-LINE & HIDDEN SIDE EFFECTS

### 8.1 Keep Untouched (Foundation & Contract Layer)
- **HTTP / Middleware / Contracts**: `shared/types/contracts.ts`, `backend/src/app.js`, `backend/src/routes/*`, `backend/src/controllers/*` *(except delegating `workspaceController` to new orchestrator)*, `backend/src/middleware/*`, `backend/src/config/env.js`.
- **DB & Migrations**: `backend/db/*`, `backend/src/db/migrations/*`.
- **RAG & Memory Primitives**: `rag/{embeddingService,documentIngestionService,crossRagService,contextRetrievalService,googleDocsParserService}.js`, `memory/turnMemoryService.js`, `rag/queryRouterService.js` (`discoverWorkspaceSources` & `classifyTableColumns` only).
- **Sheet Primitives**: `sheets/{sheetSchemaService,sheetCsvImportService,sheetQueryService,sheetMutationService,workspaceTableMetadataService,googleSheetsSyncService,catalogNameResolver,sheetValidationService.ts,sheetQueryPromptBuilder.ts}`.
- **LLM Gateway & Utils**: `llm/{llmGatewayService,providerAdapters,structuredOutputService,tokenBudgetService,geminiService,promptBuilderService,announcementPromptBuilderService}.js`, `utils/*`.
- **Comms, Auth & Workflow Store**: `comms/*`, `operations/{authService,googleAuthService,socraticWorkflowStore}.js`.

### 8.2 Replace / Collapse (Orchestration Target Surface)
- **Collapse into unified Orchestrator + Facade** (~12,500 LOC -> clean modular engine):
  1. `operations/socraticOperationsService.js` (4,515 LOC) — split Stage 2 commit executor cleanly from legacy Turn 1/2/direct-email monolith; keep thin exported facade (`executeWorkspaceOperation`, `resolveSocraticWorkflow`, `confirmWorkspaceOperation`, `clearWorkflowStoreGlobal`) so all eval/stress scripts & HTTP controllers continue working seamlessly.
  2. `operations/workspaceIntentRouter.js` (1,077 LOC) + `sheets/fastTableQueryService.js` (1,135 LOC) — unify routing & remove dual live/legacy router split.
  3. `operations/reactAgentService.js` (1,149 LOC) + `operations/toolRegistry.js` (1,950 LOC) + `operations/workspaceReadService.js` (2,396 LOC) + `operations/documentTableSyncService.js` (1,320 LOC) + `operations/workspaceReplyService.js` (81 LOC) + `llm/{promptTemplates,schemas}.js` — consolidate overlapping read/mutation/email/citation loops behind one deterministic tool/execution harness.
  4. `rag/queryRouterService.js:L470-932` — retire legacy regex HOP_1/HOP_2 once `workspaceContext.test.js` is migrated.

### 8.3 Hidden Side Effects Checklist (MUST Preserve in Replacement Orchestrator)
- [ ] **Pool & Metadata Cache Invalidation**: Every write path MUST call `refreshWorkspaceTableMetadata({ client, workspaceId, tableName })` (or at minimum `invalidateWorkspaceMetadataCache(workspaceId)`), which also clears `sheetSchemaService`'s 5-min pool-keyed TTL cache. *(Note: current `confirmWorkspaceOperation` Branch B only calls `invalidateWorkspaceMetadataCache`, not `refreshWorkspaceTableMetadata` — refreshing metadata is safer.)*
- [ ] **Turn Memory Recording**: Call `recordTurnState` after reads, Socratic pauses, previews, Stage 2 confirms, and customer replies (capped `<=25` row keys, `<=120` tokens/turn; non-fatal `.catch(() => {})`).
- [ ] **Workflow Persistence**: `saveWorkflowState` updates `WORKFLOW_STORE` synchronously + upserts `socratic_workflows` asynchronously; `resolveSocraticWorkflow` and `confirmWorkspaceOperation` enforce tenant `workflow.business_id === businessId` and status transitions (`CLARIFICATION_REQUIRED -> PREVIEW_READY -> EXECUTED|CANCELLED`).
- [ ] **Google Sheets Write-Back Sync**: After committed writes on any table with `_google_row_index` (or tracked in `google_sheet_sync_metadata`), invoke best-effort `syncMutationsToGoogleSheet(businessId, tableName, mutations)`.
- [ ] **SMTP / Dry-Run Safety**: Never dispatch emails during Stage 1 (`execute`/`resolve-socratic`). On Stage 2 confirm, honor `dryRun: true` (skip SMTP) and `SMTP_TEST_MODE=true` (`jsonTransport`), verify `edited_emails` against preview recipients (block forged email addresses with 400), and record dispatches in `DISPATCHED_EMAILS_BY_WORKFLOW`.
- [ ] **Document Sync `NOT NULL` & `allowPartialNullable` Rules**: On `document_table_sync` confirm, honor `edited_mutations[].include`, reject empty required (`NOT NULL`) fields, reject empty nullable fields unless `allowPartialNullable === true`, and preserve `created_rows_count` / `modified_rows_count` / `deleted_rows_count` in `EXECUTED` response.
- [ ] **JSONB Coercion & Preview Serialization**: Coerce every mutation value through `coerceValueForColumn()`, cast `::jsonb` in SQL `UPDATE`/`INSERT`, and serialize nested JSON objects cleanly as JSON strings in `mutations_preview` diffs.
- [ ] **Customer Persona & PII Isolation**: `entity === 'customer'` is strictly read-only (never mutate/email), strips internal table names (`backorders_dataset`, `workspace_table_metadata`, etc.) and internal staff/hub-lead emails, and filters private record tables to the requesting customer's own rows only.
- [ ] **Legacy Unit-Test Hooks**: `generateStructuredJsonWithRetry` without `options.useGateway === true` must keep Gemini's 3-model fallback path (`workspaceContext.test.js:L1334`), and `listDocumentsForBusiness` cold-cache cleanup must remain intact.
