import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ClarificationRequiredPayload,
  ConversationHistoryTurn,
  ConversationalPayload,
  DocumentSyncColumnSchema,
  ExecutedPayload,
  HitlTier,
  PreviewReadyPayload,
  RoutedSheetInstruction,
  RulesMode,
  SelectedSourcesInput,
  WorkingSetSummary,
  WorkspaceDocument,
  WorkspaceEmailPreview,
  WorkspaceMutationDiff,
} from '../../../shared/types/contracts';
import {
  confirmWorkspaceOperationApi,
  executeWorkspaceOperationApi,
  resolveWorkspaceSocraticApi,
} from '../services/api';

export interface RoutedSheetInstructionResult {
  message: string;
  entity: string;
  matched_row_ids: string[];
  applied_filter_summary: string;
  status: string;
}

export type WorkflowStatus =
  | 'idle'
  | 'executing'
  | 'clarification'
  | 'preview'
  | 'executed'
  | 'conversational';

export interface ConversationChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  stageHint?: 'clarification' | 'preview' | 'executed' | 'conversational' | 'error';
  stageSummary?: string;
  rulesMode?: RulesMode | null;
  unselectedSourcesHint?: WorkingSetSummary['unselected_sources_hint'] | null;
}

export interface UseB2BOperationsWorkflowOptions {
  activeBusinessId?: string;
  activeEntity: string;
  availableTables?: Array<{ entity: string; displayName?: string; rowCount?: number }>;
  documents?: WorkspaceDocument[];
  isBusy: boolean;
  nlPrompt: string;
  onPromptChange: (prompt: string) => void;
  onRefreshTable: () => void;
  onMutationsPreviewChange?: (mutations: WorkspaceMutationDiff[]) => void;
  onRunSheetInstruction: (
    intent: RoutedSheetInstruction['intent'],
    entity: string,
    prompt: string,
    conversationHistory?: ConversationHistoryTurn[]
  ) => Promise<RoutedSheetInstructionResult | string>;
  onApplySheetQueryResult?: (payload: RoutedSheetInstruction) => void;
  onResetWorkspace?: () => void;
}

const SHEET_MIME_TYPES = new Set([
  'application/vnd.google-apps.spreadsheet',
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

function isSelectablePolicyDoc(doc: WorkspaceDocument): boolean {
  if (!doc?.doc_id) return false;
  if (doc.is_active === false || doc.is_rule === true) return false;
  const mime = String(doc.mime_type || '').trim().toLowerCase();
  if (SHEET_MIME_TYPES.has(mime)) return false;
  const fname = String(doc.filename || '').trim().toLowerCase();
  return !fname.endsWith('.csv');
}

function createWorkspaceSessionId(businessId?: string): string {
  const cleanBiz = String(businessId || 'default').trim() || 'default';
  const uuid =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
  return `ws-ui-${cleanBiz}-${uuid}`;
}

function summarizeInterpretedFilters(interpretedQuery: any): string {
  const filters = Array.isArray(interpretedQuery?.filters)
    ? interpretedQuery.filters
    : [];
  if (filters.length === 0) return '';
  const logic = String(interpretedQuery?.filter_logic || 'AND').toUpperCase();
  return filters
    .map((f: any) => `${f.field || f.column} ${f.operator} ${JSON.stringify(f.value)}`)
    .join(` ${logic} `);
}

function createMessageId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function extractRecipientDisplayName(customerIdentifier: string): string {
  const raw = String(customerIdentifier || '').trim();
  if (!raw) return 'Customer';
  const parenMatch = raw.match(/\(([^)]+)\)\s*$/);
  if (parenMatch && parenMatch[1]?.trim()) {
    return parenMatch[1].trim();
  }
  return raw;
}

function isChatConfirmationPrompt(prompt: string): boolean {
  const trimmed = String(prompt || '').trim();
  if (!trimmed || trimmed.length > 64) return false;
  return /^(?:(?:yes|yeah|yep|ok(?:ay)?|sure|please)[\s,]*)*(?:confirm(?:\s+(?:all|it|them|and\s+send(?:\s+(?:the\s+)?emails?)?))?|approve(?:\s+(?:all|it|them|and\s+send))?|proceed|go\s+ahead|execute|do\s+it|send(?:\s+(?:it|them|all|now|(?:the\s+)?(?:draft|drafts|email|emails)))?)(?:[\s,]*(?:please|now))?[.!]*$/i.test(
    trimmed
  );
}

function isChatCancelPrompt(prompt: string): boolean {
  const trimmed = String(prompt || '').trim();
  if (!trimmed || trimmed.length > 64) return false;
  return /^(?:stop|cancel|abort|never\s*mind|discard|no\s+thanks?|don't\s+(?:update|add|do\s+it|proceed)|stop\s+(?:the\s+)?(?:table\s+)?(?:update|sync|import))[.!\s]*$/i.test(
    trimmed
  );
}

function isCellValueMissing(val: unknown): boolean {
  return val === null || val === undefined || String(val).trim() === '';
}

function recomputeMutationMissingFields(
  mut: WorkspaceMutationDiff,
  tableColumns?: DocumentSyncColumnSchema[],
  originalMissingFields?: string[]
): string[] {
  if (mut.operation === 'delete') return [];
  if (mut.operation === 'create') {
    const colNames =
      Array.isArray(tableColumns) && tableColumns.length > 0
        ? tableColumns.map((c) => c.name)
        : Object.keys(mut.after || {});
    return colNames.filter((col) => isCellValueMissing(mut.after?.[col]));
  }
  const origSet = new Set(originalMissingFields || []);
  return Object.keys(mut.after || {}).filter(
    (col) => origSet.has(col) && isCellValueMissing(mut.after?.[col])
  );
}

export function useB2BOperationsWorkflow({
  activeBusinessId,
  activeEntity,
  availableTables = [],
  documents = [],
  isBusy,
  nlPrompt,
  onPromptChange,
  onRefreshTable,
  onMutationsPreviewChange,
  onRunSheetInstruction,
  onApplySheetQueryResult,
  onResetWorkspace,
}: UseB2BOperationsWorkflowOptions) {
  const [workflowStatus, setWorkflowStatus] = useState<WorkflowStatus>('idle');
  const [executingStep, setExecutingStep] = useState<string>('');
  const [workflowError, setWorkflowError] = useState<string | null>(null);

  const [sessionId, setSessionId] = useState<string>(() =>
    createWorkspaceSessionId(activeBusinessId)
  );
  const [selectedTables, setSelectedTables] = useState<string[]>(() =>
    availableTables.map((t) => t.entity).filter(Boolean)
  );
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>(() =>
    documents.filter(isSelectablePolicyDoc).map((d) => d.doc_id)
  );
  const [workingSet, setWorkingSet] = useState<WorkingSetSummary | null>(null);
  const [rulesMode, setRulesMode] = useState<RulesMode | null>(null);
  const [hitlTier, setHitlTier] = useState<HitlTier | null>(null);
  const [lastExecutedPrompt, setLastExecutedPrompt] = useState<string>('');

  const seenTablesRef = useRef<Set<string>>(
    new Set(availableTables.map((t) => t.entity).filter(Boolean))
  );
  const seenDocsRef = useRef<Set<string>>(
    new Set(documents.filter(isSelectablePolicyDoc).map((d) => d.doc_id))
  );
  const selectionBizIdRef = useRef<string | undefined>(activeBusinessId);

  const [currentWorkflowId, setCurrentWorkflowId] = useState<string | null>(null);
  const [clarificationData, setClarificationData] =
    useState<ClarificationRequiredPayload | null>(null);
  const [selectedOptionsMap, setSelectedOptionsMap] = useState<Record<string, string>>({});
  const [previewData, setPreviewData] = useState<PreviewReadyPayload | null>(null);
  const [editedEmails, setEditedEmails] = useState<WorkspaceEmailPreview[]>([]);
  const [editedMutations, setEditedMutations] = useState<WorkspaceMutationDiff[]>([]);
  const [allowPartialNullable, setAllowPartialNullable] = useState<boolean>(false);
  const [executedData, setExecutedData] = useState<ExecutedPayload | null>(null);
  const [conversationalData, setConversationalData] =
    useState<ConversationalPayload | null>(null);
  const [conversationHistory, setConversationHistory] = useState<ConversationChatMessage[]>(
    []
  );
  const [structuredHistory, setStructuredHistory] = useState<ConversationHistoryTurn[]>([]);

  // Reset workflow state whenever workspace changes so previous workspace's workflow never leaks
  useEffect(() => {
    setWorkflowStatus('idle');
    setCurrentWorkflowId(null);
    setClarificationData(null);
    setSelectedOptionsMap({});
    setPreviewData(null);
    setEditedEmails([]);
    setEditedMutations([]);
    setAllowPartialNullable(false);
    setExecutedData(null);
    setConversationalData(null);
    setWorkflowError(null);
    setConversationHistory([]);
    setStructuredHistory([]);
    setWorkingSet(null);
    setRulesMode(null);
    setHitlTier(null);
    setLastExecutedPrompt('');
    setSessionId(createWorkspaceSessionId(activeBusinessId));
    seenTablesRef.current = new Set();
    seenDocsRef.current = new Set();
    selectionBizIdRef.current = activeBusinessId;
    setSelectedTables([]);
    setSelectedDocIds([]);
    onMutationsPreviewChange?.([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeBusinessId]);

  // Checked-by-default table selection sync (auto-select newly discovered tables; remove deleted ones)
  useEffect(() => {
    if (selectionBizIdRef.current !== activeBusinessId) return;
    const validEntities = availableTables.map((t) => t.entity).filter(Boolean);
    const validSet = new Set(validEntities);
    const newlyAdded = validEntities.filter((e) => !seenTablesRef.current.has(e));
    for (const e of validEntities) seenTablesRef.current.add(e);
    for (const e of Array.from(seenTablesRef.current)) {
      if (!validSet.has(e)) seenTablesRef.current.delete(e);
    }

    setSelectedTables((prev) => {
      const kept = prev.filter((e) => validSet.has(e));
      const nextSet = new Set([...kept, ...newlyAdded]);
      const next = validEntities.filter((e) => nextSet.has(e));
      if (next.length === prev.length && next.every((v, i) => v === prev[i])) {
        return prev;
      }
      return next;
    });
  }, [activeBusinessId, availableTables]);

  // Checked-by-default document selection sync (exclude muted/rule/sheet docs; auto-select new active docs)
  useEffect(() => {
    if (selectionBizIdRef.current !== activeBusinessId) return;
    const selectableIds = documents.filter(isSelectablePolicyDoc).map((d) => d.doc_id);
    const selectableSet = new Set(selectableIds);
    const newlyAdded = selectableIds.filter((id) => !seenDocsRef.current.has(id));
    for (const id of selectableIds) seenDocsRef.current.add(id);
    for (const id of Array.from(seenDocsRef.current)) {
      if (!selectableSet.has(id)) seenDocsRef.current.delete(id);
    }

    setSelectedDocIds((prev) => {
      const kept = prev.filter((id) => selectableSet.has(id));
      const nextSet = new Set([...kept, ...newlyAdded]);
      const next = selectableIds.filter((id) => nextSet.has(id));
      if (next.length === prev.length && next.every((v, i) => v === prev[i])) {
        return prev;
      }
      return next;
    });
  }, [activeBusinessId, documents]);

  const toggleTableSelection = useCallback((entity: string) => {
    if (!entity) return;
    setSelectedTables((prev) =>
      prev.includes(entity) ? prev.filter((item) => item !== entity) : [...prev, entity]
    );
  }, []);

  const toggleDocSelection = useCallback((docId: string) => {
    if (!docId) return;
    setSelectedDocIds((prev) =>
      prev.includes(docId) ? prev.filter((item) => item !== docId) : [...prev, docId]
    );
  }, []);

  const selectAllSources = useCallback(() => {
    setSelectedTables(availableTables.map((t) => t.entity).filter(Boolean));
    setSelectedDocIds(documents.filter(isSelectablePolicyDoc).map((d) => d.doc_id));
  }, [availableTables, documents]);

  const clearAllSources = useCallback(() => {
    setSelectedTables([]);
    setSelectedDocIds([]);
  }, []);

  const clearWorkingSet = useCallback(() => {
    setWorkingSet(null);
    setSessionId(createWorkspaceSessionId(activeBusinessId));
  }, [activeBusinessId]);

  const handleSelectSocraticOption = (questionId: string, optionId: string) => {
    setSelectedOptionsMap((prev) => ({
      ...prev,
      [questionId]: optionId,
    }));
  };

  const handleUpdateEmailDraft = (
    index: number,
    patch: { subject?: string; body?: string }
  ) => {
    setEditedEmails((prev) =>
      prev.map((item, idx) =>
        idx === index
          ? {
              ...item,
              ...(typeof patch.subject === 'string' ? { subject: patch.subject } : {}),
              ...(typeof patch.body === 'string' ? { body: patch.body } : {}),
            }
          : item
      )
    );
  };

  const handleApplyTemplateToAllEmails = (template: {
    subject?: string;
    body?: string;
  }) => {
    setEditedEmails((prev) =>
      prev.map((item) => {
        const displayName = extractRecipientDisplayName(item.customer_identifier);
        const replaceTokens = (text: string) =>
          text
            .replace(/\{\{\s*customer_name\s*\}\}/gi, displayName)
            .replace(/\{\{\s*recipient_name\s*\}\}/gi, displayName)
            .replace(/\{\{\s*identifier\s*\}\}/gi, item.customer_identifier || displayName)
            .replace(/\{\{\s*recipient_email\s*\}\}/gi, item.recipient_email || '');
        return {
          ...item,
          ...(typeof template.subject === 'string'
            ? { subject: replaceTokens(template.subject) }
            : {}),
          ...(typeof template.body === 'string'
            ? { body: replaceTokens(template.body) }
            : {}),
        };
      })
    );
  };

  const handleRestoreOriginalEmails = () => {
    if (previewData?.emails_preview) {
      setEditedEmails(previewData.emails_preview.map((e) => ({ ...e })));
    }
  };

  const handleUpdateMutationCell = (
    rowIndex: number,
    column: string,
    value: string
  ) => {
    setEditedMutations((prev) =>
      prev.map((item, idx) => {
        const itemIdx = item.row_index ?? idx;
        if (itemIdx !== rowIndex) return item;
        const nextAfter = {
          ...(item.after || {}),
          [column]: value === '' ? null : value,
        };
        const origMissing = previewData?.mutations_preview?.[idx]?.missing_fields;
        const nextItem: WorkspaceMutationDiff = { ...item, after: nextAfter };
        nextItem.missing_fields = recomputeMutationMissingFields(
          nextItem,
          previewData?.table_columns,
          origMissing
        );
        return nextItem;
      })
    );
  };

  const handleFillMissingColumn = (column: string, value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    setEditedMutations((prev) =>
      prev.map((item, idx) => {
        if (item.include === false || item.operation === 'delete') return item;
        const canTouchCol =
          item.operation === 'create' ||
          (item.after && Object.prototype.hasOwnProperty.call(item.after, column));
        if (!canTouchCol) return item;
        if (!isCellValueMissing(item.after?.[column])) return item;

        const nextAfter = {
          ...(item.after || {}),
          [column]: value,
        };
        const origMissing = previewData?.mutations_preview?.[idx]?.missing_fields;
        const nextItem: WorkspaceMutationDiff = { ...item, after: nextAfter };
        nextItem.missing_fields = recomputeMutationMissingFields(
          nextItem,
          previewData?.table_columns,
          origMissing
        );
        return nextItem;
      })
    );
  };

  const handleToggleMutationRow = (rowIndex: number, include: boolean) => {
    setEditedMutations((prev) =>
      prev.map((item, idx) =>
        (item.row_index ?? idx) === rowIndex ? { ...item, include } : item
      )
    );
  };

  // Turn 1..N: Run AI Instruction with 5-turn sliding conversational memory
  const handleExecuteOperation = async (
    customPrompt?: string,
    options?: { overrideSelectedSources?: SelectedSourcesInput }
  ) => {
    const promptToRun = (
      typeof customPrompt === 'string' ? customPrompt : nlPrompt
    ).trim();
    if (!promptToRun || isBusy || workflowStatus === 'executing') return;

    const effectiveSelectedSources: SelectedSourcesInput =
      options?.overrideSelectedSources ?? {
        tables: selectedTables,
        document_ids: selectedDocIds,
      };
    setLastExecutedPrompt(promptToRun);

    // Support natural cancellation via chat while a preview is open
    if (
      workflowStatus === 'preview' &&
      previewData &&
      currentWorkflowId &&
      isChatCancelPrompt(promptToRun)
    ) {
      onPromptChange('');
      setConversationHistory((previous) => [
        ...previous,
        {
          id: createMessageId('user'),
          role: 'user',
          content: promptToRun,
        },
      ]);
      await handleCancelOperation();
      return;
    }

    // Support natural back-and-forth confirmation via chat while a preview is active
    if (
      workflowStatus === 'preview' &&
      previewData &&
      currentWorkflowId &&
      (editedEmails.length > 0 || (previewData.mutations_preview?.length || 0) > 0) &&
      isChatConfirmationPrompt(promptToRun)
    ) {
      onPromptChange('');
      setConversationHistory((previous) => [
        ...previous,
        {
          id: createMessageId('user'),
          role: 'user',
          content: promptToRun,
        },
      ]);

      if (previewData.workflow_type === 'document_table_sync') {
        const included = editedMutations.filter((m) => m.include !== false);
        const colRequiredMap = new Map(
          (previewData.table_columns || []).map((c) => [c.name, Boolean(c.required)])
        );
        const missingReq = new Set<string>();
        const missingNull = new Set<string>();
        for (const m of included) {
          for (const col of m.missing_fields || []) {
            if (colRequiredMap.get(col)) missingReq.add(col);
            else missingNull.add(col);
          }
        }
        if (missingReq.size > 0 || (missingNull.size > 0 && !allowPartialNullable)) {
          const allMissing = [...missingReq, ...missingNull];
          setConversationHistory((previous) => [
            ...previous,
            {
              id: createMessageId('assistant'),
              role: 'assistant',
              content: `Cannot confirm yet — missing column(s): ${allMissing.join(', ')}. Fill them in the preview table on the fly or click Stop / Cancel Update.`,
              stageHint: 'preview',
            },
          ]);
          return;
        }
      }

      await handleConfirmOperation();
      return;
    }

    const windowHistory = structuredHistory.slice(-5);

    setWorkflowError(null);
    setWorkflowStatus('executing');
    setExecutingStep('Discovering sources & evaluating multi-hop policy constraints...');
    setClarificationData(null);
    setPreviewData(null);
    setEditedEmails([]);
    setEditedMutations([]);
    setAllowPartialNullable(false);
    setExecutedData(null);
    setConversationalData(null);
    onPromptChange('');

    setConversationHistory((previous) => [
      ...previous,
      {
        id: createMessageId('user'),
        role: 'user',
        content: promptToRun,
      },
    ]);

    try {
      const res = await executeWorkspaceOperationApi({
        prompt: promptToRun,
        entity: 'user',
        table_name: activeEntity,
        session_id: sessionId,
        selected_sources: effectiveSelectedSources,
        conversation_history: windowHistory,
        history: windowHistory,
        businessId: activeBusinessId,
      });

      const resWorkingSet = ((res as any)?.working_set ?? null) as WorkingSetSummary | null;
      const resRulesMode = ((res as any)?.telemetry?.rules_mode ?? null) as RulesMode | null;
      const resHitlTier = ((res as any)?.hitl_tier ??
        (res.status === 'CLARIFICATION_REQUIRED'
          ? 'clarification'
          : res.status === 'PREVIEW_READY'
            ? 'action_preview'
            : null)) as HitlTier | null;
      if (resWorkingSet) {
        setWorkingSet(resWorkingSet);
      }
      setRulesMode(resRulesMode);
      setHitlTier(resHitlTier);

      let routedMessage = '';
      let turnIntent = String(res.status || 'UNKNOWN');
      let turnTable: string | null = activeEntity || null;
      let turnMatchedIds: string[] = [];
      let turnFilterSummary = '';
      let stageHint: ConversationChatMessage['stageHint'] = 'conversational';
      let stageSummary: string | undefined;

      if (res.status === 'SHEET_QUERY' && Array.isArray(res.rows)) {
        onApplySheetQueryResult?.(res);
        routedMessage = res.answer || res.message;
        turnIntent =
          (res as any).query_status === 'clarification_needed'
            ? 'SHEET_QUERY_CLARIFICATION'
            : 'SHEET_QUERY';
        turnTable = res.entity || activeEntity || null;
        turnMatchedIds =
          (res as any).query_status === 'clarification_needed'
            ? []
            : Array.isArray(res.highlighted_rows) && res.highlighted_rows.length > 0
              ? res.highlighted_rows.map((h) => String(h.row_identifier || '').trim()).filter(Boolean)
              : Array.isArray(res.matched_ids) && res.matched_ids.length > 0
                ? res.matched_ids.map((id) => String(id).trim()).filter(Boolean)
                : res.rows.map((r) => String(r?.id || '').trim()).filter(Boolean);
        turnFilterSummary =
          (res as any).query_status === 'clarification_needed'
            ? ''
            : String((res as any).applied_filter_summary || '').trim() ||
              summarizeInterpretedFilters(res.interpretedQuery);

        setConversationalData({
          status: 'CONVERSATIONAL',
          conversational: true,
          intent: res.intent,
          message: routedMessage,
          answer: routedMessage,
          rows: res.rows.map((row) => ({ table_name: res.entity, ...row })),
          highlighted_rows: res.highlighted_rows,
          citations: res.citations || [],
        });
        setWorkflowStatus('conversational');
        onMutationsPreviewChange?.([]);
        stageSummary = `${res.rows.length} matched row(s) shown in table`;
      } else if (res.status === 'SHEET_QUERY' || res.status === 'SHEET_MUTATION') {
        const routedResult = await onRunSheetInstruction(
          res.intent,
          res.entity,
          promptToRun,
          windowHistory
        );
        if (typeof routedResult === 'string') {
          routedMessage = routedResult;
          turnTable = res.entity || activeEntity || null;
          turnIntent = res.status;
        } else {
          routedMessage = routedResult.message;
          turnTable = routedResult.entity || res.entity || activeEntity || null;
          turnMatchedIds = routedResult.matched_row_ids || [];
          turnFilterSummary = routedResult.applied_filter_summary || '';
          turnIntent =
            routedResult.status === 'clarification_needed'
              ? `${res.status}_CLARIFICATION`
              : res.status;
        }
        setConversationalData({
          status: 'CONVERSATIONAL',
          conversational: true,
          intent: res.intent,
          message: routedMessage || res.message,
          citations: res.citations || [],
        });
        setWorkflowStatus('conversational');
        if (res.status !== 'SHEET_MUTATION') {
          onMutationsPreviewChange?.([]);
        }
      } else if (res.status === 'CONVERSATIONAL') {
        turnIntent =
          res.intent === 'cross_source_read'
            ? 'CROSS_SOURCE_READ'
            : String(res.intent || 'CONVERSATIONAL').toUpperCase();
        turnTable =
          res.target_entity ||
          res.highlighted_rows?.[0]?.table_name ||
          (res.matched_rows_by_table ? Object.keys(res.matched_rows_by_table)[0] : undefined) ||
          res.rows?.[0]?.table_name ||
          activeEntity ||
          null;
        turnMatchedIds =
          Array.isArray(res.matched_row_ids) && res.matched_row_ids.length > 0
            ? res.matched_row_ids
            : Array.isArray(res.highlighted_rows) && res.highlighted_rows.length > 0
              ? res.highlighted_rows.map((h) => String(h.row_identifier || '').trim()).filter(Boolean)
              : Array.isArray(res.rows)
                ? res.rows.map((r) => String(r?.id || '').trim()).filter(Boolean)
                : [];
        const matchedTableRows =
          Array.isArray(res.rows) && res.rows.length > 0
            ? res.rows
            : turnTable && res.matched_rows_by_table && Array.isArray(res.matched_rows_by_table[turnTable])
              ? res.matched_rows_by_table[turnTable]
              : [];
        if (matchedTableRows.length > 0 && turnTable) {
          onApplySheetQueryResult?.({
            status: 'SHEET_QUERY',
            intent: 'sheet_query',
            entity: turnTable,
            prompt: promptToRun,
            message: res.answer || res.message || '',
            answer: res.answer || res.message || '',
            count: matchedTableRows.length,
            rows: matchedTableRows,
            matched_ids: turnMatchedIds,
            matched_rows_by_table: res.matched_rows_by_table,
            highlighted_rows: res.highlighted_rows,
            citations: res.citations || [],
          });
          stageSummary = `${matchedTableRows.length} matched row(s) shown in table`;
        }
        setConversationalData(res);
        setWorkflowStatus('conversational');
        onMutationsPreviewChange?.([]);
      } else if (res.status === 'CLARIFICATION_REQUIRED') {
        turnIntent = 'CROSS_DOCUMENT_OPERATION';
        turnTable = res.target_entity || activeEntity || null;
        turnMatchedIds = Array.isArray(res.matched_row_ids) ? res.matched_row_ids : [];
        setCurrentWorkflowId(res.workflow_id);
        setClarificationData(res);
        const initialOptions: Record<string, string> = {};
        for (const q of res.socratic_questions) {
          if (q.options && q.options.length > 0) {
            initialOptions[q.question_id] = q.options[0].option_id;
          }
        }
        setSelectedOptionsMap(initialOptions);
        setWorkflowStatus('clarification');
        onMutationsPreviewChange?.([]);
        stageHint = 'clarification';
        stageSummary = `${res.conflicting_rows_count} conflict(s) • Opened in main panel`;
      } else if (res.status === 'PREVIEW_READY') {
        turnIntent = 'CROSS_DOCUMENT_OPERATION';
        turnTable =
          res.target_entity ||
          res.mutations_preview?.[0]?.table_name ||
          activeEntity ||
          null;
        turnMatchedIds =
          Array.isArray(res.matched_row_ids) && res.matched_row_ids.length > 0
            ? res.matched_row_ids
            : (res.mutations_preview || []).length > 0
              ? (res.mutations_preview || [])
                  .map((m) => String(m.row_identifier || '').trim())
                  .filter(Boolean)
              : (res.emails_preview || [])
                  .map((e) => String(e.customer_identifier || '').trim())
                  .filter(Boolean);

        if (Array.isArray(res.rows) && res.rows.length > 0) {
          onApplySheetQueryResult?.({
            status: 'SHEET_QUERY',
            intent: 'sheet_query',
            entity: res.target_entity || activeEntity,
            prompt: promptToRun,
            message: res.message || '',
            count: res.rows.length,
            rows: res.rows,
            matched_ids: turnMatchedIds,
            highlighted_rows: res.highlighted_rows,
            citations: res.citations || [],
          });
        }

        setCurrentWorkflowId(res.workflow_id);
        setPreviewData(res);
        setEditedEmails(
          Array.isArray(res.emails_preview)
            ? res.emails_preview.map((e) => ({ ...e }))
            : []
        );
        setEditedMutations(
          Array.isArray(res.mutations_preview)
            ? res.mutations_preview.map((m, idx) => ({
                ...m,
                row_index: m.row_index ?? idx,
                after: m.after ? { ...m.after } : undefined,
                before: m.before ? { ...m.before } : undefined,
                missing_fields: Array.isArray(m.missing_fields)
                  ? [...m.missing_fields]
                  : [],
              }))
            : []
        );
        setAllowPartialNullable(false);
        setWorkflowStatus('preview');
        onMutationsPreviewChange?.(
          (res.mutations_preview || []).filter((m) => m.operation !== 'create')
        );
        stageHint = 'preview';
        stageSummary =
          res.workflow_type === 'document_table_sync'
            ? `${res.mutations_preview?.length || 0} row(s) from document${res.requires_field_completion ? ` • Missing: ${(res.missing_columns || []).join(', ')}` : ' • Ready to review'}`
            : (res.mutations_preview?.length || 0) === 0 && (res.emails_preview?.length || 0) > 0
              ? `${res.emails_preview?.length || 0} email draft(s) • Editable in main panel`
              : `${res.mutations_preview?.length || 0} DB row(s), ${res.emails_preview?.length || 0} email(s) • Review in main panel`;
      }

      const structuredSummaryText =
        res.status === 'CONVERSATIONAL'
          ? res.message
          : res.status === 'SHEET_QUERY' || res.status === 'SHEET_MUTATION'
            ? routedMessage || res.message
            : res.status === 'CLARIFICATION_REQUIRED'
              ? [
                  res.conflict_summary,
                  ...res.socratic_questions.flatMap((question) => [
                    question.question_text,
                    ...question.options.map((option) => option.label),
                  ]),
                ].join('\n')
              : res.status === 'PREVIEW_READY'
                ? res.message || 'Prepared a preview of the requested actions.'
                : 'Completed the requested operation.';

      const chatBubbleMessage =
        res.status === 'CLARIFICATION_REQUIRED'
          ? `${res.conflict_summary}\n\nPlease select your preferred policy resolution in the Clarification panel on the left.`
          : res.status === 'PREVIEW_READY'
            ? res.message ||
              `Prepared an action preview (${res.mutations_preview?.length || 0} row mutation(s) and ${res.emails_preview?.length || 0} email draft(s)). Review and confirm to execute.`
            : structuredSummaryText;

      setConversationHistory((previous) => [
        ...previous,
        {
          id: createMessageId('assistant'),
          role: 'assistant',
          content: chatBubbleMessage,
          stageHint,
          stageSummary,
          rulesMode: resRulesMode,
          unselectedSourcesHint: resWorkingSet?.unselected_sources_hint ?? null,
        },
      ]);

      setStructuredHistory((previous) => {
        const nextIndex =
          previous.length > 0
            ? Number(previous[previous.length - 1].turn_index || previous.length) + 1
            : 1;
        const entry: ConversationHistoryTurn = {
          turn_index: nextIndex,
          user_prompt: promptToRun,
          resolved_intent: turnIntent,
          target_table: turnTable,
          matched_row_ids: turnMatchedIds,
          applied_filter_summary: turnFilterSummary,
          assistant_response_summary: String(structuredSummaryText || '').slice(0, 600),
        };
        return [...previous, entry].slice(-5);
      });
    } catch (err: any) {
      const errorText = err?.message || 'Failed to execute cross-document instruction.';
      setWorkflowError(errorText);
      setConversationHistory((previous) => [
        ...previous,
        {
          id: createMessageId('error'),
          role: 'assistant',
          content: errorText,
          stageHint: 'error',
          stageSummary: 'Execution failed',
        },
      ]);
      setWorkflowStatus('idle');
    }
  };

  // Turn 2: Resolve Socratic Conflict
  const handleResolveSocratic = async () => {
    if (!currentWorkflowId || !clarificationData) return;

    setWorkflowError(null);
    setWorkflowStatus('executing');
    setExecutingStep('Applying selected Socratic resolution & compiling action preview...');

    try {
      const res = await resolveWorkspaceSocraticApi({
        workflowId: currentWorkflowId,
        selectedOptions: selectedOptionsMap,
        businessId: activeBusinessId,
      });

      const resolveWorkingSet = ((res as any)?.working_set ?? null) as WorkingSetSummary | null;
      const resolveRulesMode = ((res as any)?.telemetry?.rules_mode ?? null) as RulesMode | null;
      const resolveHitlTier = ((res as any)?.hitl_tier ?? 'action_preview') as HitlTier;
      if (resolveWorkingSet) setWorkingSet(resolveWorkingSet);
      setRulesMode(resolveRulesMode);
      setHitlTier(resolveHitlTier);

      setPreviewData(res);
      setEditedEmails(
        Array.isArray(res.emails_preview)
          ? res.emails_preview.map((e) => ({ ...e }))
          : []
      );
      setWorkflowStatus('preview');
      onMutationsPreviewChange?.(res.mutations_preview || []);

      const selectedLabels = clarificationData?.socratic_questions
        .flatMap((question) =>
          question.options
            .filter(
              (option) => selectedOptionsMap[question.question_id] === option.option_id
            )
            .map((option) => option.label)
        )
        .join('; ');

      setConversationHistory((previous) => [
        ...previous,
        ...(selectedLabels
          ? [
              {
                id: createMessageId('user'),
                role: 'user' as const,
                content: `Selected resolution: ${selectedLabels}`,
              },
            ]
          : []),
        {
          id: createMessageId('assistant'),
          role: 'assistant',
          content: `Prepared Stage 1 action preview (${res.mutations_preview?.length || 0} row mutation(s), ${res.emails_preview?.length || 0} email(s)) in the main panel.`,
          stageHint: 'preview',
          stageSummary: `${res.mutations_preview?.length || 0} DB row(s), ${res.emails_preview?.length || 0} email(s) • Ready for review`,
          rulesMode: resolveRulesMode,
          unselectedSourcesHint: resolveWorkingSet?.unselected_sources_hint ?? null,
        },
      ]);

      setStructuredHistory((previous) => {
        if (previous.length === 0) return previous;
        const next = [...previous];
        const last = { ...next[next.length - 1] };
        const previewIds = (res.mutations_preview || [])
          .map((m) => String(m.row_identifier || '').trim())
          .filter(Boolean);
        last.target_table =
          res.target_entity ||
          res.mutations_preview?.[0]?.table_name ||
          last.target_table ||
          null;
        if (previewIds.length > 0) {
          last.matched_row_ids = previewIds;
        }
        last.assistant_response_summary = selectedLabels
          ? `Selected "${selectedLabels}" -> prepared preview for ${previewIds.length} row(s).`
          : `Prepared the action preview for ${previewIds.length} row(s).`;
        next[next.length - 1] = last;
        return next.slice(-5);
      });
    } catch (err: any) {
      setWorkflowError(err?.message || 'Failed to resolve Socratic conflict.');
      setWorkflowStatus('clarification');
    }
  };

  // Turn 3: Confirm & Apply Operation (Stage 2 Confirm)
  const handleConfirmOperation = async () => {
    if (!currentWorkflowId || !previewData) return;

    setWorkflowError(null);
    setWorkflowStatus('executing');
    setExecutingStep('Atomically committing database row changes...');

    const isDocumentSync = previewData.workflow_type === 'document_table_sync';
    try {
      const res = await confirmWorkspaceOperationApi({
        workflowId: currentWorkflowId,
        action: 'confirm',
        confirm: true,
        dryRun: false,
        businessId: activeBusinessId,
        ...(isDocumentSync
          ? {
              editedMutations: editedMutations.map((m, idx) => ({
                row_index: m.row_index ?? idx,
                row_identifier: m.row_identifier,
                operation: m.operation,
                after: m.after,
                include: m.include,
              })),
              allowPartialNullable,
            }
          : {
              editedEmails:
                editedEmails.length > 0 ? editedEmails : previewData.emails_preview,
            }),
      });

      if (res.status === 'CANCELLED') {
        setPreviewData(null);
        setEditedMutations([]);
        setAllowPartialNullable(false);
        setCurrentWorkflowId(null);
        setHitlTier(null);
        setWorkflowStatus('idle');
        onMutationsPreviewChange?.([]);
        return;
      }

      const execWorkingSet = ((res as any)?.working_set ?? null) as WorkingSetSummary | null;
      const execRulesMode = ((res as any)?.telemetry?.rules_mode ?? null) as RulesMode | null;
      if (execWorkingSet) setWorkingSet(execWorkingSet);
      if (execRulesMode) setRulesMode(execRulesMode);
      setHitlTier(null);

      setExecutedData(res);
      setEditedMutations([]);
      setAllowPartialNullable(false);
      setWorkflowStatus('executed');
      onMutationsPreviewChange?.([]);

      const committedSyncIds = isDocumentSync
        ? editedMutations
            .filter((m) => m.include !== false)
            .map((m) => String(m.row_identifier || '').trim())
            .filter(Boolean)
        : [];

      let completedSummary: string;
      if (isDocumentSync) {
        const parts: string[] = [];
        if (res.created_rows_count) parts.push(`added ${res.created_rows_count} row(s)`);
        if (res.modified_rows_count) parts.push(`updated ${res.modified_rows_count} row(s)`);
        if (res.deleted_rows_count) parts.push(`deleted ${res.deleted_rows_count} row(s)`);
        const detail =
          parts.length > 0
            ? parts.join(', ')
            : `applied ${res.updated_rows_count} row change(s)`;
        const idSuffix =
          committedSyncIds.length > 0
            ? ` (${committedSyncIds.slice(0, 12).join(', ')})`
            : '';
        completedSummary = `Committed document sync to ${res.target_entity || previewData.target_entity || activeEntity}: ${detail}${idSuffix}.`;
      } else {
        completedSummary = `Completed the approved operation: updated ${res.updated_rows_count} row(s) and sent ${res.dispatched_emails_count} email(s).`;
      }

      setConversationHistory((previous) => [
        ...previous,
        {
          id: createMessageId('assistant'),
          role: 'assistant',
          content: completedSummary,
          stageHint: 'executed',
          stageSummary: isDocumentSync
            ? `Committed • ${res.updated_rows_count} row change(s)`
            : `Committed • ${res.updated_rows_count} rows, ${res.dispatched_emails_count} emails`,
        },
      ]);

      setStructuredHistory((previous) => {
        if (previous.length === 0) return previous;
        const next = [...previous];
        const last = { ...next[next.length - 1] };
        if (committedSyncIds.length > 0) {
          last.matched_row_ids = committedSyncIds;
        }
        last.assistant_response_summary = completedSummary;
        next[next.length - 1] = last;
        return next.slice(-5);
      });

      // Auto-refresh the live database table so updated rows display immediately
      onRefreshTable();
    } catch (err: any) {
      setWorkflowError(err?.message || 'Failed to confirm and execute operation.');
      setWorkflowStatus('preview');
    }
  };

  const handleCancelOperation = async () => {
    const wfId = currentWorkflowId;
    if (wfId) {
      try {
        await confirmWorkspaceOperationApi({
          workflowId: wfId,
          action: 'cancel',
          confirm: false,
          businessId: activeBusinessId,
        });
      } catch {
        // Still clear local UI preview if workflow expired
      }
    }

    setWorkflowStatus('idle');
    setCurrentWorkflowId(null);
    setClarificationData(null);
    setSelectedOptionsMap({});
    setPreviewData(null);
    setEditedEmails([]);
    setEditedMutations([]);
    setAllowPartialNullable(false);
    setExecutedData(null);
    setHitlTier(null);
    setWorkflowError(null);
    onMutationsPreviewChange?.([]);

    setConversationHistory((previous) => [
      ...previous,
      {
        id: createMessageId('assistant'),
        role: 'assistant',
        content: 'Operation cancelled. No rows were modified.',
        stageHint: 'conversational',
        stageSummary: 'Update cancelled',
      },
    ]);
  };

  const handleBackToClarification = () => {
    if (clarificationData) {
      setWorkflowStatus('clarification');
      setHitlTier('clarification');
    }
  };

  const handleDismissError = () => {
    setWorkflowError(null);
  };

  const selectSourcesAndRerun = async (hint: {
    tables?: string[];
    documentIds?: string[];
  }) => {
    const nextTables = Array.from(
      new Set([...selectedTables, ...(hint.tables || []).filter(Boolean)])
    );
    const nextDocIds = Array.from(
      new Set([...selectedDocIds, ...(hint.documentIds || []).filter(Boolean)])
    );
    setSelectedTables(nextTables);
    setSelectedDocIds(nextDocIds);
    if (lastExecutedPrompt.trim()) {
      await handleExecuteOperation(lastExecutedPrompt, {
        overrideSelectedSources: {
          tables: nextTables,
          document_ids: nextDocIds,
        },
      });
    }
  };

  // Clears active AI conversational summary (e.g. when showing all rows / resetting query filter)
  const handleClearConversationalData = () => {
    setConversationalData(null);
    if (workflowStatus === 'conversational') {
      setWorkflowStatus('idle');
    }
  };

  // Reset workflow back to idle
  const handleResetWorkflow = () => {
    setWorkflowStatus('idle');
    setCurrentWorkflowId(null);
    setClarificationData(null);
    setSelectedOptionsMap({});
    setPreviewData(null);
    setEditedEmails([]);
    setEditedMutations([]);
    setAllowPartialNullable(false);
    setExecutedData(null);
    setConversationalData(null);
    setWorkflowError(null);
    setConversationHistory([]);
    setStructuredHistory([]);
    setWorkingSet(null);
    setRulesMode(null);
    setHitlTier(null);
    setLastExecutedPrompt('');
    setSessionId(createWorkspaceSessionId(activeBusinessId));
    onPromptChange('');
    onMutationsPreviewChange?.([]);
    onResetWorkspace?.();
  };

  return {
    workflowStatus,
    executingStep,
    workflowError,
    sessionId,
    selectedTables,
    selectedDocIds,
    workingSet,
    rulesMode,
    hitlTier,
    clarificationData,
    selectedOptionsMap,
    previewData,
    editedEmails,
    editedMutations,
    allowPartialNullable,
    setAllowPartialNullable,
    executedData,
    conversationalData,
    conversationHistory,
    toggleTableSelection,
    toggleDocSelection,
    selectAllSources,
    clearAllSources,
    clearWorkingSet,
    selectSourcesAndRerun,
    handleSelectSocraticOption,
    handleUpdateEmailDraft,
    handleApplyTemplateToAllEmails,
    handleRestoreOriginalEmails,
    handleUpdateMutationCell,
    handleFillMissingColumn,
    handleToggleMutationRow,
    handleExecuteOperation,
    handleResolveSocratic,
    handleConfirmOperation,
    handleCancelOperation,
    handleBackToClarification,
    handleDismissError,
    handleResetWorkflow,
    handleClearConversationalData,
  };
}
