import React, {
  useEffect,
  useState,
  useMemo,
  useRef,
  useCallback,
} from "react";
import { useDispatch, useSelector } from "react-redux";
import { motion, AnimatePresence } from "framer-motion";
import {
  FileSpreadsheet,
  Upload,
  PlusCircle,
  Sparkles,
  Search,
  AlertCircle,
  CheckCircle2,
  SlidersHorizontal,
  ArrowRight,
  RotateCcw,
  RefreshCw,
  Loader2,
  Edit3,
  Save,
  AlertTriangle,
  Info,
  X,
  ArrowRightLeft,
  ExternalLink,
  Cloud,
  Link2,
  FileText,
  Table2,
  MessageSquare,
  Layers,
} from "lucide-react";

import type {
  DynamicSheetRow,
  MutationDiffItem,
  MutationPlan,
  Citation,
  WorkspaceDocument,
  WorkspaceMutationDiff,
  WorkspaceRule,
  ConversationHistoryTurn,
} from "../../../shared/types/contracts";

import {
  loadBusinessSheets,
  loadSheetRows,
  runSheetQuery,
  previewSheetMutation,
  applySheetMutation,
  importSheetCsvFile,
  appendSheetCsvFile,
  insertSingleSheetRow,
  saveManualSheetEdits,
  removeSheetTable,
  setSheetNlPrompt,
  applySheetQueryPayload,
  clearSheetFiltersAndFeedback,
  discardMutationPreview,
  clearRowInsertState,
  setActiveSheetEntity,
  resetSheetWorkspaceState,
  hydrateWorkspaceTablesFromCache,
} from "../store/sheetSlice";

import {
  getCachedWorkspaceContext,
  setCachedWorkspaceDocuments,
  setCachedWorkspaceSyncedSheets,
  setWorkspaceLastActiveEntity,
  removeCachedDocument,
  evictCachedDocumentChunks,
  getCachedDocumentChunks,
  setCachedDocumentChunks,
  runDeduplicatedWorkspaceRequest,
} from "../services/workspaceContextCache";

import {
  getActiveBusinessId,
  getLoggedInUser,
  isDemoUserAccount,
} from "../config/constants";

import {
  fetchWorkspaceDocuments,
  fetchDocumentChunks,
  updateDocumentContentApi,
  uploadWorkspaceDocument,
  deleteWorkspaceDocument,
  listWorkspaceRulesApi,
  setWorkspaceDocumentActiveApi,
  seedWorkspaceDemo,
  listGoogleSpreadsheetsApi,
  importGoogleSheetApi,
  getSyncedGoogleSheetsApi,
  getGoogleAuthStatusApi,
  getGoogleAuthUrlApi,
  type GoogleDriveFile,
  type DocumentInspectionResponse,
} from "../services/api";

import KnowledgeSourceBar from "./KnowledgeSourceBar";
import SocraticOperationsWorkbench from "./SocraticOperationsWorkbench";
import B2BActionStagePanel from "./B2BActionStagePanel";
import CitationBadges from "./CitationBadges";
import CitationInspectorModal from "./CitationInspectorModal";
import WorkspaceRulesDrawer from "./WorkspaceRulesDrawer";
import { useB2BOperationsWorkflow } from "../hooks/useB2BOperationsWorkflow";

const MUTED_DOCS_STORAGE_PREFIX = "echo_muted_docs_";

function readMutedDocsFromStorage(workspaceId: string): WorkspaceDocument[] {
  if (!workspaceId || typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(`${MUTED_DOCS_STORAGE_PREFIX}${workspaceId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((d) => d && typeof d.doc_id === "string" && d.doc_id.trim())
      : [];
  } catch {
    return [];
  }
}

function writeMutedDocsToStorage(workspaceId: string, docs: WorkspaceDocument[]): void {
  if (!workspaceId || typeof window === "undefined") return;
  try {
    const key = `${MUTED_DOCS_STORAGE_PREFIX}${workspaceId}`;
    if (docs.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(docs));
    }
  } catch {
    // Ignore storage quota errors
  }
}

interface SamplePrompt {
  type: "query" | "mutation";
  label: string;
  text: string;
}

interface SheetSliceState {
  businessId?: string | null;
  activeEntity: string;
  activeDisplayName: string;
  activeFileName: string;
  activeColumns: string[];
  availableTables?: Array<{
    entity: string;
    tableName?: string;
    displayName: string;
    fileName?: string;
    columns?: string[];
    rowCount: number;
  }>;
  rowsByEntity: Record<string, DynamicSheetRow[]>;
  sheetLoadStatus: "idle" | "loading" | "succeeded" | "failed";
  sheetLoadError: string | null;
  nlPrompt: string;
  queryStatus: "idle" | "loading" | "succeeded" | "failed";
  queryError: string | null;
  queryResult: {
    status?: string;
    count?: number;
    promptUsed?: string;
    matchedIds?: string[];
    message?: string;
    rows?: DynamicSheetRow[];
  } | null;
  mutationPreviewStatus: "idle" | "loading" | "succeeded" | "failed";
  mutationPreviewError: string | null;
  mutationPreview: {
    status: string;
    message?: string;
    entity?: string;
    operation?: string;
    affected_count?: number;
    preview_hash?: string;
    confirmation_required?: boolean;
    promptUsed?: string;
    approved_mutation?: MutationPlan;
    proposed_changes?: Record<string, unknown>;
    target_rows?: DynamicSheetRow[];
    diff?: MutationDiffItem[];
  } | null;
  mutationApplyStatus: "idle" | "loading" | "succeeded" | "failed";
  mutationApplyError: string | null;
  mutationApplySuccessMessage: string | null;
  csvUploadStatus: "idle" | "loading" | "succeeded" | "failed";
  csvUploadMessage: string | null;
  csvUploadError: string | null;
  csvAppendStatus: "idle" | "loading" | "succeeded" | "failed";
  csvAppendMessage: string | null;
  csvAppendError: string | null;
  rowInsertStatus: "idle" | "loading" | "succeeded" | "failed";
  rowInsertMessage: string | null;
  rowInsertError: string | null;
  sheetDeleteStatus?: "idle" | "loading" | "succeeded" | "failed";
  sheetDeleteError?: string | null;
}

const PRODUCT_COLUMNS: string[] = [
  "name",
  "category",
  "price",
  "discount",
  "best",
  "ordered",
  "color",
  "size",
  "description",
  "images",
];

const BASE_SAMPLE_PROMPTS: SamplePrompt[] = [
  {
    type: "query",
    label: "Best-selling products",
    text: "Show all best-selling products.",
  },
  {
    type: "query",
    label: "Black shirts under 1500",
    text: "Find products available in Black with price below 1500.",
  },
  {
    type: "query",
    label: "Products with orders > 0",
    text: "List products with ordered count greater than 0.",
  },
  {
    type: "query",
    label: "Luxury shirts",
    text: "Show products in the luxury shirt category.",
  },
  {
    type: "mutation",
    label: "Increase summer shirts discount by 5%",
    text: "Increase the discount of all summer shirts by 5%.",
  },
  {
    type: "mutation",
    label: "Reduce price by 200 where discount >= 25%",
    text: "Reduce the price of products with a discount of 25% or more by 200.",
  },
];

const ELECTRONICS_SAMPLE_PROMPTS: SamplePrompt[] = [
  {
    type: "query",
    label: "Laptops in Dhaka warehouse",
    text: "Show all products in warehouse Dhaka.",
  },
  {
    type: "query",
    label: "Dell laptops < 1500",
    text: "Find Dell laptops with Current_Price below 1500.",
  },
  {
    type: "query",
    label: "Low stock items",
    text: "Show products with Stock_Qty below 10.",
  },
  {
    type: "mutation",
    label: "Increase Dell laptops price by $50",
    text: "Increase the Current_Price of Dell laptops by $50.",
  },
  {
    type: "mutation",
    label: "Increase stock of Asus ROG by 5",
    text: "Increase the Stock_Qty of Asus ROG Strix G16 by 5.",
  },
];

const GROCERY_SAMPLE_PROMPTS: SamplePrompt[] = [
  {
    type: "query",
    label: "Products from Acme",
    text: "Show all products from supplier Acme.",
  },
  {
    type: "query",
    label: "Items in Dhaka warehouse",
    text: "List items in warehouse Dhaka.",
  },
  {
    type: "mutation",
    label: "Reduce NorthStar cost by 5%",
    text: "Reduce the unit cost of products from supplier NorthStar by 5%.",
  },
  {
    type: "mutation",
    label: "Increase Dhaka quantity by 15",
    text: "Increase the quantity of products in warehouse Dhaka by 15 units.",
  },
];

function looksLikeMutationInstruction(text: string): boolean {
  const lower = String(text || "")
    .trim()
    .toLowerCase();
  return /^(?:change|update|set|modify|increase|decrease|reduce|raise|lower|mark|make|delete|remove|drop|erase|clear|insert|add|create|append)\b|\b(?:change\s+the|update\s+the|set\s+the|delete\s+the|remove\s+the|insert\s+a|add\s+a|create\s+a)\b/.test(
    lower,
  );
}

function formatCellValue(col: string, value: unknown): string {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const lowerCol = String(col).toLowerCase();

  if (typeof value === "boolean" || lowerCol === "best") {
    return value === true || String(value).toLowerCase() === "true"
      ? "True"
      : "False";
  }

  if (
    lowerCol.includes("price") ||
    lowerCol.includes("cost") ||
    lowerCol.includes("rate")
  ) {
    const num = Number(value);
    return Number.isFinite(num) ? `${num}` : String(value);
  }

  if (
    lowerCol.includes("discount") ||
    lowerCol.includes("percentage") ||
    lowerCol.includes("pct")
  ) {
    const num = Number(value);
    return Number.isFinite(num) ? `${num}%` : String(value);
  }

  if (
    lowerCol.includes("qty") ||
    lowerCol.includes("quantity") ||
    lowerCol.includes("level") ||
    lowerCol.includes("ordered") ||
    lowerCol.includes("months")
  ) {
    const num = Number(value);
    return Number.isFinite(num) ? `${num}` : String(value);
  }

  if (lowerCol.includes("date") || lowerCol.includes("time")) {
    const d = String(value).slice(0, 10);
    return d || String(value);
  }

  if (lowerCol === "size") {
    const raw = String(value);
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        return Object.entries(parsed)
          .map(([k, v]) => `${k}: ${v}`)
          .join(", ");
      }
    } catch {
      // Fall through
    }
    return raw;
  }

  if (lowerCol.includes("desc")) {
    const str = String(value).replace(/\s+/g, " ").trim();
    return str.length > 90 ? `${str.slice(0, 90)}...` : str;
  }

  if (lowerCol.includes("image")) {
    const urls = String(value)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (urls.length === 0) return "—";
    return `${urls.length} image(s)`;
  }

  return String(value);
}

function formatMutationValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function getMutationRecordLabel(
  diff: MutationDiffItem,
  targetRows: DynamicSheetRow[],
  index: number,
): string {
  const targetRow = targetRows.find(
    (row) => String(row.id ?? "") === String(diff.id ?? ""),
  );
  const labelField = Object.keys(targetRow || {}).find((field) =>
    /(?:^|_)(?:name|title|label)$/i.test(field),
  );
  const labelValue = labelField ? targetRow?.[labelField] : undefined;

  if (diff.name && diff.name !== diff.id) return diff.name;
  if (
    labelValue !== null &&
    labelValue !== undefined &&
    String(labelValue).trim()
  ) {
    return String(labelValue);
  }
  return diff.id || `Row ${index + 1}`;
}

function extractSpreadsheetId(input: string): string {
  const match = input.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  return input.trim();
}

const SYSTEM_COLUMNS = new Set([
  "id",
  "business_id",
  "workspace_id",
  "user_id",
  "workspace_document_id",
  "_google_row_index",
  "created_at",
  "updated_at",
]);

export default function SheetManagementPanel(): React.ReactElement {
  const dispatch = useDispatch<any>();
  const [clientAppendError, setClientAppendError] = useState<string | null>(
    null,
  );

  const [activeBusinessId, setActiveBusinessId] = useState<string>(() =>
    getActiveBusinessId(),
  );
  const [cacheUserId, setCacheUserId] = useState<string>(
    () => getLoggedInUser()?.id || "",
  );
  const activeBusinessIdRef = useRef<string>(activeBusinessId);
  activeBusinessIdRef.current = activeBusinessId;

  const {
    activeEntity = "",
    activeDisplayName = "",
    activeFileName = "",
    activeColumns = [],
    availableTables = [],
    rowsByEntity = {},
    sheetLoadStatus,
    sheetLoadError,
    nlPrompt = "",
    queryStatus,
    queryError,
    queryResult,
    mutationPreviewStatus,
    mutationPreviewError,
    mutationPreview,
    mutationApplyStatus,
    mutationApplyError,
    mutationApplySuccessMessage,
    csvUploadStatus,
    csvUploadMessage,
    csvUploadError,
    csvAppendStatus,
    csvAppendMessage,
    csvAppendError,
    rowInsertStatus,
    rowInsertMessage,
    rowInsertError,
    sheetDeleteStatus,
  } = useSelector((state: { sheets: SheetSliceState }) => state.sheets);

  const [isAddRowModalOpen, setIsAddRowModalOpen] = useState<boolean>(false);
  const [newRowData, setNewRowData] = useState<Record<string, string>>({});
  const [addRowError, setAddRowError] = useState<string | null>(null);
  const [addRowSuccessToast, setAddRowSuccessToast] = useState<string | null>(
    null,
  );

  // Manual Inline Spreadsheet Editing state
  const [isEditingSheet, setIsEditingSheet] = useState<boolean>(false);
  const [editedCellsByRowId, setEditedCellsByRowId] = useState<
    Record<string, Record<string, string>>
  >({});
  const [isSavingManualEdits, setIsSavingManualEdits] =
    useState<boolean>(false);
  const [manualSaveError, setManualSaveError] = useState<string | null>(null);

  useEffect(() => {
    setIsEditingSheet(false);
    setEditedCellsByRowId({});
    setManualSaveError(null);
  }, [activeBusinessId, activeEntity]);

  const formatCellForEditInput = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    if (typeof value === "object") {
      try {
        return JSON.stringify(value);
      } catch {
        return String(value);
      }
    }
    if (typeof value === "boolean") return value ? "true" : "false";
    return String(value);
  };

  const handleStartManualEdit = () => {
    if (!activeEntity || displayedRows.length === 0 || isBusy) return;
    setManualSaveError(null);
    setEditedCellsByRowId({});
    setIsEditingSheet(true);
  };

  const handleCancelManualEdit = () => {
    setIsEditingSheet(false);
    setEditedCellsByRowId({});
    setManualSaveError(null);
  };

  const handleCellDraftChange = (
    rowKey: string,
    col: string,
    nextValue: string,
  ) => {
    setEditedCellsByRowId((prev) => ({
      ...prev,
      [rowKey]: {
        ...(prev[rowKey] || {}),
        [col]: nextValue,
      },
    }));
  };

  const handleSaveManualEdits = async () => {
    if (!activeEntity || isSavingManualEdits) return;
    setManualSaveError(null);

    const edits: Array<{
      id: string | number;
      changes: Record<string, unknown>;
    }> = [];
    for (const row of displayedRows) {
      if (row.id === undefined || row.id === null) continue;
      const rowKey = String(row.id);
      const rowDrafts = editedCellsByRowId[rowKey];
      if (!rowDrafts) continue;

      const changes: Record<string, unknown> = {};
      for (const [col, draftVal] of Object.entries(rowDrafts)) {
        if (draftVal !== formatCellForEditInput(row[col])) {
          changes[col] = draftVal;
        }
      }
      if (Object.keys(changes).length > 0) {
        edits.push({ id: row.id as string | number, changes });
      }
    }

    if (edits.length === 0) {
      setIsEditingSheet(false);
      setEditedCellsByRowId({});
      return;
    }

    setIsSavingManualEdits(true);
    try {
      const res = await dispatch(
        saveManualSheetEdits({ entity: activeEntity, edits }),
      ).unwrap();
      setIsEditingSheet(false);
      setEditedCellsByRowId({});
      setAddRowSuccessToast(
        res?.message || `Saved manual edits to ${edits.length} row(s).`,
      );
      setTimeout(() => setAddRowSuccessToast(null), 4000);
    } catch (err: any) {
      setManualSaveError(err?.message || "Failed to save spreadsheet edits.");
    } finally {
      setIsSavingManualEdits(false);
    }
  };

  // Cross-Document RAG & Socratic Operations state
  const [documents, setDocuments] = useState<WorkspaceDocument[]>([]);
  const [mutedDocsCache, setMutedDocsCache] = useState<WorkspaceDocument[]>(() =>
    readMutedDocsFromStorage(activeBusinessId)
  );
  const [workspaceRules, setWorkspaceRules] = useState<WorkspaceRule[]>([]);
  const [isLoadingRules, setIsLoadingRules] = useState<boolean>(false);
  const [isRulesDrawerOpen, setIsRulesDrawerOpen] = useState<boolean>(false);
  const [togglingDocId, setTogglingDocId] = useState<string | null>(null);
  const [isUploadingDoc, setIsUploadingDoc] = useState<boolean>(false);
  const [isSeedingDemo, setIsSeedingDemo] = useState<boolean>(false);
  const [activeCitation, setActiveCitation] = useState<Citation | null>(null);
  const [selectedChunkId, setSelectedChunkId] = useState<string | null>(null);
  const [selectedDoc, setSelectedDoc] = useState<WorkspaceDocument | null>(
    null,
  );
  const [docInspection, setDocInspection] =
    useState<DocumentInspectionResponse | null>(null);
  const [docLoading, setDocLoading] = useState<boolean>(false);
  const [docLoadError, setDocLoadError] = useState<string | null>(null);
  const [isEditingDoc, setIsEditingDoc] = useState<boolean>(false);
  const [docDraftText, setDocDraftText] = useState<string>("");
  const [isSavingDoc, setIsSavingDoc] = useState<boolean>(false);
  const [docSaveError, setDocSaveError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedDoc(null);
    setDocInspection(null);
    setDocLoading(false);
    setDocLoadError(null);
    setIsEditingDoc(false);
    setDocDraftText("");
    setDocSaveError(null);
    setSelectedChunkId(null);
    setIsRulesDrawerOpen(false);
    setTogglingDocId(null);
    setMutedDocsCache(readMutedDocsFromStorage(activeBusinessId));
  }, [activeBusinessId]);

  const loadWorkspaceRules = useCallback(
    async (targetBizId = activeBusinessId) => {
      const cleanBizId = String(targetBizId || "").trim();
      if (!cleanBizId) {
        setWorkspaceRules([]);
        return;
      }
      setIsLoadingRules(true);
      try {
        const res = await listWorkspaceRulesApi(cleanBizId);
        if (activeBusinessIdRef.current === cleanBizId) {
          setWorkspaceRules(Array.isArray(res?.rules) ? res.rules : []);
        }
      } catch {
        if (activeBusinessIdRef.current === cleanBizId) {
          setWorkspaceRules([]);
        }
      } finally {
        if (activeBusinessIdRef.current === cleanBizId) {
          setIsLoadingRules(false);
        }
      }
    },
    [activeBusinessId],
  );

  useEffect(() => {
    if (!activeBusinessId) {
      setWorkspaceRules([]);
      return;
    }
    loadWorkspaceRules(activeBusinessId);
  }, [activeBusinessId, loadWorkspaceRules]);

  const ruleDocIds = useMemo(
    () =>
      new Set(
        workspaceRules
          .filter((r) => r.rule_type === "document" && r.doc_id)
          .map((r) => String(r.doc_id)),
      ),
    [workspaceRules],
  );

  const activeRulesCount = useMemo(
    () => workspaceRules.filter((r) => r.is_active).length,
    [workspaceRules],
  );

  // Merge active docs from API with persisted muted docs so muted items remain visible for 1-click re-enable
  const enrichedDocuments = useMemo<WorkspaceDocument[]>(() => {
    const activeIds = new Set(documents.map((d) => d.doc_id).filter(Boolean));
    const merged: WorkspaceDocument[] = documents.map((d) => ({
      ...d,
      is_active: d.is_active !== false,
      is_rule: Boolean(d.is_rule || (d.doc_id && ruleDocIds.has(d.doc_id))),
    }));
    for (const muted of mutedDocsCache) {
      if (muted.doc_id && !activeIds.has(muted.doc_id)) {
        merged.push({
          ...muted,
          is_active: false,
          is_rule: Boolean(muted.is_rule || ruleDocIds.has(muted.doc_id)),
        });
      }
    }
    return merged;
  }, [documents, mutedDocsCache, ruleDocIds]);
  const [flashHighlightedLocator, setFlashHighlightedLocator] = useState<
    string | null
  >(null);
  const [pendingMutations, setPendingMutations] = useState<
    WorkspaceMutationDiff[]
  >([]);

  // Google Sheets 2-Way Sync & Import state
  const [syncedSheets, setSyncedSheets] = useState<
    Array<{
      table_name: string;
      google_spreadsheet_id: string;
      google_sheet_tab_name: string;
      row_count: number;
      last_synced_at: string;
    }>
  >([]);
  const [showImportSheetModal, setShowImportSheetModal] =
    useState<boolean>(false);
  const [googleSpreadsheetsList, setGoogleSpreadsheetsList] = useState<
    GoogleDriveFile[]
  >([]);
  const [selectedSpreadsheetId, setSelectedSpreadsheetId] =
    useState<string>("");
  const [customSpreadsheetInput, setCustomSpreadsheetInput] =
    useState<string>("");
  const [sheetTabNameInput, setSheetTabNameInput] = useState<string>("Sheet1");
  const [customEntityInput, setCustomEntityInput] = useState<string>("");
  const [sheetsListLoading, setSheetsListLoading] = useState<boolean>(false);
  const [checkingSheetGoogleAuth, setCheckingSheetGoogleAuth] =
    useState<boolean>(false);
  const [isSheetGoogleConnected, setIsSheetGoogleConnected] =
    useState<boolean>(false);
  const [connectingSheetGoogle, setConnectingSheetGoogle] =
    useState<boolean>(false);
  const [importingSheet, setImportingSheet] = useState<boolean>(false);
  const [importSheetError, setImportSheetError] = useState<string | null>(null);
  const [isManualSyncing, setIsManualSyncing] = useState<boolean>(false);

  const loadDocuments = useCallback(
    async (
      targetBizId = activeBusinessId,
      options: { forceRefresh?: boolean; silent?: boolean } = {},
    ) => {
      const cleanBizId = String(targetBizId || "").trim();
      if (!cleanBizId) {
        setDocuments([]);
        return;
      }
      const userId = getLoggedInUser()?.id || cacheUserId || null;
      if (!options.forceRefresh) {
        const cached = getCachedWorkspaceContext(cleanBizId, userId);
        if (
          cached?.freshness?.documentsUsable &&
          Array.isArray(cached.snapshot?.documents)
        ) {
          if (activeBusinessIdRef.current === cleanBizId && !options.silent) {
            setDocuments(cached.snapshot.documents);
          }
          if (cached.freshness.documentsFresh) {
            return;
          }
        }
      }
      try {
        const res = await runDeduplicatedWorkspaceRequest(
          "documents",
          cleanBizId,
          () => fetchWorkspaceDocuments(cleanBizId),
          { force: options.forceRefresh, userId },
        );
        if (Array.isArray(res?.documents)) {
          setCachedWorkspaceDocuments(cleanBizId, res.documents, userId);
          if (activeBusinessIdRef.current === cleanBizId) {
            setDocuments(res.documents);
          }
        }
      } catch {
        // Best effort load
      }
    },
    [activeBusinessId, cacheUserId],
  );

  const loadSyncedSheets = useCallback(
    async (
      targetBizId = activeBusinessId,
      options: { forceRefresh?: boolean; silent?: boolean } = {},
    ) => {
      const cleanBizId = String(targetBizId || "").trim();
      if (!cleanBizId) {
        setSyncedSheets([]);
        return;
      }
      const userId = getLoggedInUser()?.id || cacheUserId || null;
      if (!options.forceRefresh) {
        const cached = getCachedWorkspaceContext(cleanBizId, userId);
        if (
          cached?.freshness?.syncedSheetsUsable &&
          Array.isArray(cached.snapshot?.syncedSheets)
        ) {
          if (activeBusinessIdRef.current === cleanBizId && !options.silent) {
            setSyncedSheets(cached.snapshot.syncedSheets);
          }
          if (cached.freshness.syncedSheetsFresh) {
            return;
          }
        }
      }
      try {
        const sheets = await runDeduplicatedWorkspaceRequest(
          "syncedSheets",
          cleanBizId,
          () => getSyncedGoogleSheetsApi(cleanBizId),
          { force: options.forceRefresh, userId },
        );
        setCachedWorkspaceSyncedSheets(cleanBizId, sheets, userId);
        if (activeBusinessIdRef.current === cleanBizId) {
          setSyncedSheets(sheets);
        }
      } catch {
        // Best effort load
      }
    },
    [activeBusinessId, cacheUserId],
  );

  // Subscribe to workspace switching and auth changes
  useEffect(() => {
    const handleWorkspaceOrAuthSync = () => {
      const nextBizId = getActiveBusinessId();
      const nextUserId = getLoggedInUser()?.id || "";
      setCacheUserId(nextUserId);
      setActiveBusinessId((prev) => {
        if (prev !== nextBizId) {
          setPendingMutations([]);
          setActiveCitation(null);
          setClientAppendError(null);
          setAddRowError(null);
          setAddRowSuccessToast(null);
          setShowImportSheetModal(false);
          setGoogleSpreadsheetsList([]);
          setSelectedSpreadsheetId("");
          setCustomSpreadsheetInput("");
          setImportSheetError(null);
          setIsAddRowModalOpen(false);
        }
        return nextBizId;
      });
    };

    window.addEventListener("workspaceChanged", handleWorkspaceOrAuthSync);
    window.addEventListener("authChanged", handleWorkspaceOrAuthSync);
    return () => {
      window.removeEventListener("workspaceChanged", handleWorkspaceOrAuthSync);
      window.removeEventListener("authChanged", handleWorkspaceOrAuthSync);
    };
  }, []);

  // Discover, hydrate from L1/L2 cache instantaneously, and revalidate only when missing or stale
  useEffect(() => {
    activeBusinessIdRef.current = activeBusinessId;
    if (!activeBusinessId) {
      dispatch(resetSheetWorkspaceState());
      setDocuments([]);
      setSyncedSheets([]);
      return;
    }

    const effectiveUserId = getLoggedInUser()?.id || cacheUserId || null;
    const cached = getCachedWorkspaceContext(activeBusinessId, effectiveUserId);

    if (
      cached?.freshness?.tablesUsable &&
      Array.isArray(cached.snapshot.tables)
    ) {
      dispatch(
        hydrateWorkspaceTablesFromCache({
          businessId: activeBusinessId,
          tables: cached.snapshot.tables,
          rowsByEntity: cached.snapshot.rowsByEntity,
          preferredEntity: cached.snapshot.lastActiveEntity,
        }),
      );
      if (!cached.freshness.tablesFresh) {
        dispatch(
          loadBusinessSheets({
            businessId: activeBusinessId,
            preferredEntity: cached.snapshot.lastActiveEntity,
            silent: true,
            forceRefresh: Boolean(cached.snapshot.rowsTruncatedInL2),
          }),
        );
      }
    } else {
      dispatch(resetSheetWorkspaceState());
      dispatch(loadBusinessSheets({ businessId: activeBusinessId }));
    }

    if (
      cached?.freshness?.documentsUsable &&
      Array.isArray(cached.snapshot.documents)
    ) {
      setDocuments(cached.snapshot.documents);
      if (!cached.freshness.documentsFresh) {
        loadDocuments(activeBusinessId, { forceRefresh: true, silent: true });
      }
    } else {
      setDocuments([]);
      loadDocuments(activeBusinessId);
    }

    if (
      cached?.freshness?.syncedSheetsUsable &&
      Array.isArray(cached.snapshot.syncedSheets)
    ) {
      setSyncedSheets(cached.snapshot.syncedSheets);
      if (!cached.freshness.syncedSheetsFresh) {
        loadSyncedSheets(activeBusinessId, {
          forceRefresh: true,
          silent: true,
        });
      }
    } else {
      setSyncedSheets([]);
      loadSyncedSheets(activeBusinessId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch, activeBusinessId, cacheUserId]);

  const handleOpenImportSheetModal = async () => {
    if (!activeBusinessId) {
      setClientAppendError("Please create or select a workspace first.");
      return;
    }
    setShowImportSheetModal(true);
    setImportSheetError(null);
    setGoogleSpreadsheetsList([]);

    const currentUser = getLoggedInUser();
    if (isDemoUserAccount(currentUser)) {
      setIsSheetGoogleConnected(false);
      setCheckingSheetGoogleAuth(false);
      return;
    }
    const statusTarget = currentUser?.id || activeBusinessId;

    setCheckingSheetGoogleAuth(true);
    setIsSheetGoogleConnected(false);
    try {
      const authStatus = await getGoogleAuthStatusApi(statusTarget);
      if (!authStatus?.connected) {
        setIsSheetGoogleConnected(false);
        return;
      }

      setIsSheetGoogleConnected(true);
      setSheetsListLoading(true);
      try {
        const files = await listGoogleSpreadsheetsApi(activeBusinessId);
        setGoogleSpreadsheetsList(files);
        if (files.length > 0) {
          setSelectedSpreadsheetId((prev) =>
            prev && files.some((f) => f.id === prev) ? prev : files[0].id,
          );
        }
      } catch {
        // Graceful fallback: Drive listing is optional. User can paste Spreadsheet URL/ID directly.
        setGoogleSpreadsheetsList([]);
      } finally {
        setSheetsListLoading(false);
      }
    } catch {
      setIsSheetGoogleConnected(false);
    } finally {
      setCheckingSheetGoogleAuth(false);
    }
  };

  const handleConnectGoogleForSheets = async () => {
    const currentUser = getLoggedInUser();
    const isDemo = isDemoUserAccount(currentUser);
    setConnectingSheetGoogle(true);
    setImportSheetError(null);
    try {
      const url =
        !isDemo && currentUser?.id
          ? await getGoogleAuthUrlApi(currentUser.id, {
              mode: "link",
              userId: currentUser.id,
              workspaceId: activeBusinessId,
              tab: "sheets",
            })
          : await getGoogleAuthUrlApi("");
      window.location.href = url;
    } catch (err: any) {
      setImportSheetError(
        err?.message || "Failed to initiate Google account connection.",
      );
      setConnectingSheetGoogle(false);
    }
  };

  const selectedImportTargetId = useMemo(
    () =>
      extractSpreadsheetId(
        customSpreadsheetInput.trim() || selectedSpreadsheetId,
      ),
    [customSpreadsheetInput, selectedSpreadsheetId],
  );

  const isReSyncingExistingSheet = useMemo(
    () =>
      Boolean(selectedImportTargetId) &&
      syncedSheets.some(
        (s) => s.google_spreadsheet_id === selectedImportTargetId,
      ),
    [selectedImportTargetId, syncedSheets],
  );

  const handleImportGoogleSheetSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeBusinessId) {
      setImportSheetError("No active workspace selected.");
      return;
    }
    const targetId = extractSpreadsheetId(
      customSpreadsheetInput.trim() || selectedSpreadsheetId,
    );
    if (!targetId) {
      setImportSheetError(
        "Please select a Google Sheet or enter a valid Spreadsheet ID or URL.",
      );
      return;
    }

    const isUpdatingSyncedSheet = syncedSheets.some(
      (s) => s.google_spreadsheet_id === targetId,
    );
    if (syncedSheets.length >= 5 && !isUpdatingSyncedSheet) {
      setImportSheetError(
        "Workspace limit reached: Maximum 5 Google Sheets can be actively synced per workspace. Please disconnect an existing synced sheet before importing a new one.",
      );
      return;
    }

    setImportingSheet(true);
    setImportSheetError(null);
    try {
      const res = await importGoogleSheetApi({
        spreadsheetId: targetId,
        sheetTabName: sheetTabNameInput.trim() || "Sheet1",
        customEntityName: customEntityInput.trim() || undefined,
        businessId: activeBusinessId,
      });

      await dispatch(
        loadBusinessSheets({
          preferredEntity: res.entity,
          businessId: activeBusinessId,
          forceRefresh: true,
        }),
      );
      await loadSyncedSheets(activeBusinessId, { forceRefresh: true });
      setShowImportSheetModal(false);
      setAddRowSuccessToast(
        `Successfully imported & synced "${res.entity}" from Google Sheets (${res.rowCount} rows).`,
      );
      setTimeout(() => setAddRowSuccessToast(null), 5000);
    } catch (err: any) {
      if (
        err?.status === 401 ||
        /no google workspace account/i.test(err?.message || "")
      ) {
        setIsSheetGoogleConnected(false);
      }
      setImportSheetError(err?.message || "Failed to import Google Sheet.");
    } finally {
      setImportingSheet(false);
    }
  };

  const handleManualSyncGoogleSheet = async () => {
    if (!activeEntity || !activeBusinessId) return;
    const meta = syncedSheets.find(
      (s) => s.table_name.toLowerCase() === activeEntity.toLowerCase(),
    );
    if (!meta) return;

    setIsManualSyncing(true);
    try {
      const res = await importGoogleSheetApi({
        spreadsheetId: meta.google_spreadsheet_id,
        sheetTabName: meta.google_sheet_tab_name,
        customEntityName: meta.table_name,
        businessId: activeBusinessId,
      });
      await dispatch(
        loadSheetRows({
          entity: activeEntity,
          businessId: activeBusinessId,
          forceRefresh: true,
        }),
      );
      await loadSyncedSheets(activeBusinessId, { forceRefresh: true });
      setAddRowSuccessToast(
        `Successfully synchronized "${activeEntity}" with Google Sheets (${res.rowCount} rows).`,
      );
      setTimeout(() => setAddRowSuccessToast(null), 4000);
    } catch (err: any) {
      setAddRowError(err?.message || "Failed to sync with Google Sheet.");
    } finally {
      setIsManualSyncing(false);
    }
  };

  const currentSyncedMetadata = useMemo(() => {
    if (!activeEntity) return null;
    return (
      syncedSheets.find(
        (s) => s.table_name.toLowerCase() === activeEntity.toLowerCase(),
      ) || null
    );
  }, [activeEntity, syncedSheets]);

  const activeRows: DynamicSheetRow[] = activeEntity
    ? rowsByEntity[activeEntity] || []
    : [];

  // Determine dynamic table columns from the active sheet (excluding internal system fields)
  const displayedColumns: string[] = useMemo(() => {
    if (!activeEntity) {
      return [];
    }
    if (Array.isArray(activeColumns) && activeColumns.length > 0) {
      const filtered = activeColumns.filter(
        (k) => !SYSTEM_COLUMNS.has(k.toLowerCase()),
      );
      if (filtered.length > 0) return filtered;
    }
    if (activeRows.length > 0) {
      const keys = Object.keys(activeRows[0]).filter(
        (k) => !SYSTEM_COLUMNS.has(k.toLowerCase()),
      );
      if (keys.length > 0) return keys;
    }
    if (activeEntity === "electronics_inventory") {
      return [
        "Product_Name",
        "Brand_Name",
        "Model",
        "Current_Price",
        "Stock_Qty",
        "Warehouse",
        "Reorder_Level",
        "Warranty_Months",
      ];
    }
    if (activeEntity === "grocery_inventory") {
      return [
        "Item_Name",
        "Supplier",
        "Unit_Cost",
        "Selling_Price",
        "Expiry_Date",
        "Batch_No",
        "Quantity",
        "Warehouse_Location",
        "Stock",
      ];
    }
    if (activeEntity === "products") {
      return PRODUCT_COLUMNS;
    }
    return [];
  }, [activeRows, activeColumns, activeEntity]);

  // Dynamic table list strictly restricted to tables belonging to the active business
  const tableList = useMemo(() => {
    const list: Array<{
      entity: string;
      displayName: string;
      rowCount: number;
    }> = [];
    const seen = new Set<string>();

    for (const tbl of availableTables) {
      if (!tbl || !tbl.entity) continue;
      const key = tbl.entity.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const rows = rowsByEntity[tbl.entity];
      list.push({
        entity: tbl.entity,
        displayName:
          tbl.entity === "orders"
            ? "Commercial Orders"
            : tbl.displayName || tbl.entity,
        rowCount: Array.isArray(rows) ? rows.length : (tbl.rowCount ?? 0),
      });
    }

    for (const [key, rows] of Object.entries(rowsByEntity)) {
      if (
        !seen.has(key.toLowerCase()) &&
        Array.isArray(rows) &&
        rows.length > 0
      ) {
        seen.add(key.toLowerCase());
        list.push({
          entity: key,
          displayName:
            key === "orders"
              ? "Commercial Orders"
              : key.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
          rowCount: rows.length,
        });
      }
    }

    return list;
  }, [availableTables, rowsByEntity]);

  // 1-Click Demo Scenario Loader
  const handleLoadDemoScenario = async () => {
    if (!activeBusinessId) {
      setClientAppendError("Please create or select a workspace first.");
      return;
    }
    setIsSeedingDemo(true);
    setClientAppendError(null);
    try {
      const res = await seedWorkspaceDemo(activeBusinessId);
      await loadDocuments(activeBusinessId, { forceRefresh: true });
      await dispatch(
        loadBusinessSheets({
          preferredEntity: "orders",
          businessId: activeBusinessId,
          forceRefresh: true,
        }),
      );
      dispatch(
        setSheetNlPrompt(
          "Check which orders in our spreadsheet are affected by this shipment delay, update their status, and notify those customers per our SLA policy.",
        ),
      );
      setAddRowSuccessToast(
        res?.message ||
          "Demo scenario loaded: Commercial Orders & SLA policies ready.",
      );
      setTimeout(() => setAddRowSuccessToast(null), 5000);
    } catch (err: any) {
      setClientAppendError(err?.message || "Failed to load demo scenario.");
    } finally {
      setIsSeedingDemo(false);
    }
  };

  // Upload an unstructured policy/notice document (.pdf, .md, .txt)
  const handleUploadDocument = async (file: File) => {
    if (!activeBusinessId) {
      setClientAppendError("Please create or select a workspace first.");
      return;
    }
    setIsUploadingDoc(true);
    setClientAppendError(null);
    try {
      await uploadWorkspaceDocument(file, activeBusinessId);
      evictCachedDocumentChunks(activeBusinessId, file.name);
      await loadDocuments(activeBusinessId, { forceRefresh: true });
      setAddRowSuccessToast(
        `Successfully ingested and indexed "${file.name}".`,
      );
      setTimeout(() => setAddRowSuccessToast(null), 4000);
    } catch (err: any) {
      setClientAppendError(err?.message || "Failed to upload document.");
    } finally {
      setIsUploadingDoc(false);
    }
  };

  // Remove a sheet/table and its workspace database entries
  const handleRemoveTable = async (entity: string) => {
    if (!activeBusinessId) {
      throw new Error("Please select a workspace first.");
    }
    setClientAppendError(null);
    const res = await dispatch(
      removeSheetTable({ entity, businessId: activeBusinessId }),
    ).unwrap();
    await loadSyncedSheets(activeBusinessId, { forceRefresh: true });
    if (
      activeCitation &&
      activeCitation.source_type === "table" &&
      String(activeCitation.source_name || "").toLowerCase() ===
        entity.toLowerCase()
    ) {
      setActiveCitation(null);
    }
    setAddRowSuccessToast(
      res?.message || `Removed sheet "${entity}" from workspace.`,
    );
    setTimeout(() => setAddRowSuccessToast(null), 4000);
  };

  // Load full (non-chunked) document + designated chunks into main/top panels
  const handleSelectDocument = async (doc: WorkspaceDocument) => {
    const docIdentifier = doc.doc_id || doc.filename;
    if (!docIdentifier || !activeBusinessId) return;

    setIsEditingSheet(false);
    setEditedCellsByRowId({});
    setManualSaveError(null);

    setSelectedDoc(doc);
    setIsEditingDoc(false);
    setDocSaveError(null);
    setDocLoadError(null);

    const cached = getCachedDocumentChunks(activeBusinessId, docIdentifier);
    if (cached && cached.document && cached.document.full_text !== undefined) {
      setDocInspection(cached);
      setDocLoading(false);
      return;
    }

    setDocLoading(true);
    try {
      const data = await runDeduplicatedWorkspaceRequest(
        `docChunks:${String(docIdentifier).trim().toLowerCase()}`,
        activeBusinessId,
        () => fetchDocumentChunks(activeBusinessId, docIdentifier),
      );
      setCachedDocumentChunks(activeBusinessId, docIdentifier, data);
      setDocInspection(data);
    } catch (err: any) {
      setDocInspection(null);
      setDocLoadError(err?.message || "Could not load document contents.");
    } finally {
      setDocLoading(false);
    }
  };

  // Save edited full document text & re-index its chunks
  const handleSaveDocEdit = async () => {
    if (!selectedDoc || !activeBusinessId || isSavingDoc) return;
    const docIdentifier =
      docInspection?.document?.id || selectedDoc.doc_id || selectedDoc.filename;
    if (!docIdentifier) return;
    if (!docDraftText.trim()) {
      setDocSaveError("Document content cannot be empty.");
      return;
    }

    setDocSaveError(null);
    setIsSavingDoc(true);
    try {
      const res = await updateDocumentContentApi(
        activeBusinessId,
        docIdentifier,
        docDraftText,
      );
      const nextInspection: DocumentInspectionResponse = {
        document: res.document,
        chunks: res.chunks,
      };
      setDocInspection(nextInspection);
      setCachedDocumentChunks(activeBusinessId, docIdentifier, nextInspection);
      if (res.document?.filename) {
        setCachedDocumentChunks(
          activeBusinessId,
          res.document.filename,
          nextInspection,
        );
      }
      setDocuments((prev) =>
        prev.map((d) =>
          d.doc_id === res.document?.id ||
          d.filename.toLowerCase() ===
            String(res.document?.filename || "").toLowerCase()
            ? {
                ...d,
                chunk_count: res.document.total_chunks,
                total_chunks: res.document.total_chunks,
                full_text: res.document.full_text,
              }
            : d,
        ),
      );
      setIsEditingDoc(false);
      setAddRowSuccessToast(
        res?.message || `Saved edits to "${res.document.filename}".`,
      );
      setTimeout(() => setAddRowSuccessToast(null), 4000);
    } catch (err: any) {
      setDocSaveError(err?.message || "Failed to save document changes.");
    } finally {
      setIsSavingDoc(false);
    }
  };

  // Remove an unstructured policy/notice document and all of its chunks
  const handleRemoveDocument = async (doc: WorkspaceDocument) => {
    if (!activeBusinessId || !doc?.doc_id) {
      throw new Error("Document ID and workspace ID are required.");
    }
    setClientAppendError(null);
    const res = await deleteWorkspaceDocument(doc.doc_id, activeBusinessId);
    removeCachedDocument(activeBusinessId, doc.doc_id || doc.filename);
    setMutedDocsCache((prev) => {
      const next = prev.filter((item) => item.doc_id !== doc.doc_id);
      writeMutedDocsToStorage(activeBusinessId, next);
      return next;
    });
    await loadDocuments(activeBusinessId, { forceRefresh: true });
    await loadWorkspaceRules(activeBusinessId);
    if (activeCitation && activeCitation.source_id === doc.doc_id) {
      setActiveCitation(null);
      setSelectedChunkId(null);
    }
    if (
      selectedDoc &&
      (selectedDoc.doc_id === doc.doc_id ||
        selectedDoc.filename.toLowerCase() === doc.filename.toLowerCase())
    ) {
      setSelectedDoc(null);
      setDocInspection(null);
      setIsEditingDoc(false);
      setDocDraftText("");
    }
    setAddRowSuccessToast(
      res?.message || `Removed "${doc.filename}" and its indexed chunks.`,
    );
    setTimeout(() => setAddRowSuccessToast(null), 4000);
  };

  const handleToggleDocumentActive = async (
    doc: WorkspaceDocument,
    nextActive: boolean,
  ) => {
    if (!activeBusinessId || !doc?.doc_id) return;
    setTogglingDocId(doc.doc_id);
    setClientAppendError(null);
    try {
      await setWorkspaceDocumentActiveApi(activeBusinessId, doc.doc_id, nextActive);
      if (nextActive) {
        setMutedDocsCache((prev) => {
          const next = prev.filter((item) => item.doc_id !== doc.doc_id);
          writeMutedDocsToStorage(activeBusinessId, next);
          return next;
        });
        await loadDocuments(activeBusinessId, { forceRefresh: true });
      } else {
        setMutedDocsCache((prev) => {
          const filtered = prev.filter((item) => item.doc_id !== doc.doc_id);
          const next = [...filtered, { ...doc, is_active: false }];
          writeMutedDocsToStorage(activeBusinessId, next);
          return next;
        });
        setDocuments((prev) => prev.filter((item) => item.doc_id !== doc.doc_id));
      }
      if (ruleDocIds.has(doc.doc_id)) {
        await loadWorkspaceRules(activeBusinessId);
      }
      setAddRowSuccessToast(
        nextActive
          ? `Re-enabled "${doc.filename}" for AI retrieval.`
          : `Muted "${doc.filename}". It will be excluded from AI retrieval until re-enabled.`,
      );
      setTimeout(() => setAddRowSuccessToast(null), 3500);
    } catch (err: any) {
      setClientAppendError(
        err?.message || `Failed to update active state for "${doc.filename}".`,
      );
    } finally {
      setTogglingDocId(null);
    }
  };

  // Dynamic sample prompts according to active entity and workspace sources
  const samplePrompts: SamplePrompt[] = useMemo(() => {
    const multiHopB2BPrompt: SamplePrompt = {
      type: "mutation",
      label: "Cross-Reference Delay Notice & SLA",
      text: "Check which orders in our spreadsheet are affected by this shipment delay, update their status, and notify those customers per our SLA policy.",
    };

    let base = [multiHopB2BPrompt, ...BASE_SAMPLE_PROMPTS];
    if (activeEntity === "orders") {
      base = [
        multiHopB2BPrompt,
        {
          type: "mutation",
          label: "Apply 10% SLA Vouchers to Delayed Orders",
          text: "Apply the 10% merchandise subtotal SLA store credit voucher to all delayed orders exceeding 48 hours.",
        },
        {
          type: "query",
          label: "Orders in Dhaka Central hub",
          text: "Show all orders fulfilled from Dhaka Central hub.",
        },
        {
          type: "query",
          label: "Delayed orders > 48h",
          text: "Find all orders with Delay_Hours greater than 48.",
        },
      ];
    } else if (activeEntity === "electronics_inventory") {
      base = [multiHopB2BPrompt, ...ELECTRONICS_SAMPLE_PROMPTS];
    } else if (activeEntity === "grocery_inventory") {
      base = [multiHopB2BPrompt, ...GROCERY_SAMPLE_PROMPTS];
    }

    if (activeRows.length > 0) {
      const first = activeRows[0];
      const itemName = (first.name ||
        first.Product_Name ||
        first.Item_Name ||
        first.Order_ID) as string | undefined;
      if (itemName) {
        if (first.size) {
          return [
            ...base,
            {
              type: "mutation",
              label: `Increase ${itemName} (XL & M) stock by 2`,
              text: `Increase stock of product ${itemName} for sizes XL and M by 2.`,
            },
          ];
        }
        if (first.Current_Price !== undefined) {
          return [
            ...base,
            {
              type: "mutation",
              label: `Increase price of ${itemName} by 20`,
              text: `Increase the Current_Price of ${itemName} by 20.`,
            },
          ];
        }
        if (first.Selling_Price !== undefined) {
          return [
            ...base,
            {
              type: "mutation",
              label: `Increase price of ${itemName} by 10`,
              text: `Increase the Selling_Price of ${itemName} by 10.`,
            },
          ];
        }
      }
    }
    return base;
  }, [activeEntity, activeRows]);

  const matchedIdsSet = useMemo(
    () =>
      new Set(
        Array.isArray(queryResult?.matchedIds) ? queryResult.matchedIds : [],
      ),
    [queryResult?.matchedIds],
  );
  const isQueryFilterActive = Boolean(
    queryResult &&
    queryResult.status !== "clarification_needed" &&
    Array.isArray(queryResult.matchedIds),
  );
  const hasActiveQueryFilter = isQueryFilterActive;

  // When a natural-language query is active, show ONLY the rows that match the query
  const displayedRows: DynamicSheetRow[] = useMemo(() => {
    if (!isQueryFilterActive) {
      return activeRows;
    }
    if (Array.isArray(queryResult?.rows) && queryResult.rows.length > 0) {
      return queryResult.rows;
    }
    return activeRows.filter(
      (row) => row.id && matchedIdsSet.has(row.id as string),
    );
  }, [activeRows, isQueryFilterActive, queryResult, matchedIdsSet]);

  // Run Natural-Language Query
  const handleRunQuery = async (
    customText?: string,
    conversationHistory: ConversationHistoryTurn[] = [],
  ) => {
    const text = (
      typeof customText === "string" ? customText : nlPrompt
    ).trim();
    if (!text || queryStatus === "loading") return;

    await dispatch(
      runSheetQuery({
        entity: activeEntity,
        message: text,
        conversation_history: conversationHistory.slice(-5),
      }),
    );
  };

  // Run Stage 1 Mutation Preview (confirm: false)
  const handleRunMutationPreview = async (
    customText?: string,
    conversationHistory: ConversationHistoryTurn[] = [],
  ) => {
    const text = (
      typeof customText === "string" ? customText : nlPrompt
    ).trim();
    if (!text || mutationPreviewStatus === "loading") return;

    await dispatch(
      previewSheetMutation({
        entity: activeEntity,
        message: text,
        conversation_history: conversationHistory.slice(-5),
      }),
    );
  };

  // Unified instruction handler (dynamically routes query vs. mutation preview)
  const handleRunInstruction = async (customText?: string) => {
    const text = (
      typeof customText === "string" ? customText : nlPrompt
    ).trim();
    if (!text) return;

    if (looksLikeMutationInstruction(text)) {
      await handleRunMutationPreview(text);
    } else {
      await handleRunQuery(text);
    }
  };

  const handleRoutedSheetInstruction = async (
    intent: "sheet_query" | "sheet_mutation",
    entity: string,
    text: string,
    conversationHistory: ConversationHistoryTurn[] = [],
  ): Promise<{
    message: string;
    entity: string;
    matched_row_ids: string[];
    applied_filter_summary: string;
    status: string;
  }> => {
    dispatch(setActiveSheetEntity(entity));
    const slicedHistory = Array.isArray(conversationHistory)
      ? conversationHistory.slice(-5)
      : [];

    if (intent === "sheet_query") {
      const result = await dispatch(
        runSheetQuery({
          entity,
          message: text,
          conversation_history: slicedHistory,
        }),
      ).unwrap();
      const matchedIds =
        Array.isArray(result.highlighted_rows) &&
        result.highlighted_rows.length > 0
          ? result.highlighted_rows
              .map((h: any) => String(h.row_identifier || "").trim())
              .filter(Boolean)
          : Array.isArray(result.matched_ids) && result.matched_ids.length > 0
            ? result.matched_ids
                .map((id: any) => String(id).trim())
                .filter(Boolean)
            : Array.isArray(result.rows)
              ? result.rows
                  .map((r: any) => String(r?.id || "").trim())
                  .filter(Boolean)
              : [];
      const filterList = Array.isArray(result.filters)
        ? result.filters
        : Array.isArray(result.interpretedQuery?.filters)
          ? result.interpretedQuery.filters
          : [];
      const filterSummary = filterList
        .map(
          (f: any) =>
            `${f.field || f.column} ${f.operator} ${JSON.stringify(f.value)}`,
        )
        .join(
          ` ${result.filter_logic || result.interpretedQuery?.filter_logic || "AND"} `,
        );

      if (result.status === "clarification_needed") {
        return {
          message: result.message || "Please clarify the spreadsheet query.",
          entity,
          matched_row_ids: [],
          applied_filter_summary: "",
          status: result.status,
        };
      }
      return {
        message:
          result.answer ||
          result.message ||
          `Query complete: found ${result.count} matching row(s) in ${entity}. The rows are shown in the spreadsheet results.`,
        entity: result.entity || entity,
        matched_row_ids: matchedIds,
        applied_filter_summary: filterSummary,
        status: result.status || "ok",
      };
    }

    const result = await dispatch(
      previewSheetMutation({
        entity,
        message: text,
        conversation_history: slicedHistory,
      }),
    ).unwrap();
    if (result.status === "clarification_needed") {
      const clarifyIds =
        Array.isArray(result.target_rows) && result.target_rows.length > 0
          ? result.target_rows
              .map((r: any) => {
                if (!r || typeof r !== "object") return "";
                const bKey = Object.keys(r).find(
                  (k) =>
                    !/^(?:business_id|workspace_id|user_id)$/i.test(k) &&
                    /_id$/i.test(k) &&
                    k.toLowerCase() !== "id" &&
                    r[k] != null,
                );
                return String((bKey ? r[bKey] : r.id) || "").trim();
              })
              .filter(Boolean)
          : [];
      return {
        message:
          result.message || "Please clarify the requested spreadsheet update.",
        entity: result.entity || entity,
        matched_row_ids: clarifyIds,
        applied_filter_summary: "",
        status: result.status,
      };
    }
    if (result.status === "not_found") {
      return {
        message: result.message || `No matching rows were found in ${entity}.`,
        entity: result.entity || entity,
        matched_row_ids: [],
        applied_filter_summary: "",
        status: result.status,
      };
    }
    const pickRowBusinessId = (row: any, fallbackId?: any): string => {
      if (!row || typeof row !== "object") {
        return String(fallbackId || "").trim();
      }
      const keys = Object.keys(row).filter(
        (k) =>
          !/^(?:business_id|workspace_id|user_id|created_at|updated_at)$/i.test(
            k,
          ) &&
          row[k] != null &&
          String(row[k]).trim() !== "",
      );
      const businessIdKey = keys.find(
        (k) => /_id$/i.test(k) && k.toLowerCase() !== "id",
      );
      if (businessIdKey) {
        return String(row[businessIdKey]).trim();
      }
      if (row.id != null && String(row.id).trim() !== "") {
        return String(row.id).trim();
      }
      return String(fallbackId || "").trim();
    };

    const diffIds =
      Array.isArray(result.target_rows) && result.target_rows.length > 0
        ? result.target_rows
            .map((r: any, idx: number) =>
              pickRowBusinessId(
                r,
                result.diff?.[idx]?.row_identifier || result.diff?.[idx]?.id,
              ),
            )
            .filter(Boolean)
        : Array.isArray(result.diff)
          ? result.diff
              .map((d: any) => String(d.row_identifier || d.id || "").trim())
              .filter(Boolean)
          : [];
    const proposedSummary = String(
      (result as any).applied_filter_summary ||
        result.message ||
        result.approved_mutation?.update_description ||
        "",
    )
      .trim()
      .slice(0, 220);
    return {
      message: `Mutation preview ready: ${result.affected_count} row(s) in ${entity} are affected. Review the diff and confirm it in the spreadsheet panel.`,
      entity: result.entity || entity,
      matched_row_ids: diffIds,
      applied_filter_summary: proposedSummary,
      status: result.status || "preview",
    };
  };

  // Unified form submit (auto-detects query vs mutation intent)
  const handlePrimaryPromptSubmit = async (
    e: React.FormEvent<HTMLFormElement>,
  ) => {
    e.preventDefault();
    await handleRunInstruction(nlPrompt);
  };

  // Stage 2: Confirm & Apply Mutation (confirm: true)
  const handleConfirmMutation = async () => {
    if (
      !mutationPreview ||
      mutationPreview.status !== "preview" ||
      mutationApplyStatus === "loading"
    ) {
      return;
    }

    const messageToConfirm = mutationPreview.promptUsed || nlPrompt.trim();
    await dispatch(
      applySheetMutation({
        entity: mutationPreview.entity || activeEntity,
        message: messageToConfirm,
        mutation: mutationPreview.approved_mutation,
        expectedPreviewHash: mutationPreview.preview_hash,
      }),
    );
  };

  // "Upload CSV" (Replaces sheet records or loads a new sheet structure)
  const handleCsvFileUpload = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setClientAppendError(null);

    await dispatch(
      importSheetCsvFile({
        entity: "",
        file,
      }),
    );
    e.target.value = "";
  };

  // "Add Rows" (Appends new rows to existing active CSV sheet with strict column validation)
  const handleAppendRowsUpload = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setClientAppendError(null);

    // Client-side pre-validation: check that new rows have the same columns as active sheet
    try {
      const text = await file.slice(0, 4096).text();
      const firstLine = text.split(/\r?\n/)[0] || "";
      const uploadedHeaders = firstLine
        .split(",")
        .map((h) =>
          h
            .replace(/^["']|["']$/g, "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean);

      const missingCols = displayedColumns.filter(
        (col) => !uploadedHeaders.includes(col.toLowerCase()),
      );

      if (missingCols.length > 0) {
        setClientAppendError(
          `Invalid CSV headers for append. Uploaded row columns do not match active sheet (${activeDisplayName || activeEntity}). Missing column(s): ${missingCols.join(
            ", ",
          )}. Expected columns: ${displayedColumns.join(", ")}.`,
        );
        e.target.value = "";
        return;
      }
    } catch {
      // If client-side slice fails, continue to server-side validation
    }

    await dispatch(
      appendSheetCsvFile({
        entity: activeEntity,
        file,
      }),
    );
    e.target.value = "";
  };

  const handleOpenAddRowModal = () => {
    const initialValues: Record<string, string> = {};
    for (const col of displayedColumns) {
      initialValues[col] = col.toLowerCase() === "best" ? "false" : "";
    }
    setNewRowData(initialValues);
    setAddRowError(null);
    dispatch(clearRowInsertState());
    setIsAddRowModalOpen(true);
  };

  const handleRowFieldChange = (col: string, value: string) => {
    setNewRowData((prev) => ({
      ...prev,
      [col]: value,
    }));
  };

  const handleAddRowSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setAddRowError(null);

    const hasValues = Object.entries(newRowData).some(
      ([_, val]) => String(val ?? "").trim() !== "",
    );
    if (!hasValues) {
      setAddRowError("Please enter at least one column value.");
      return;
    }

    try {
      const res = await dispatch(
        insertSingleSheetRow({ entity: activeEntity, row: newRowData }),
      ).unwrap();
      setIsAddRowModalOpen(false);
      setAddRowSuccessToast(res?.message || "Row added successfully.");
      setTimeout(() => setAddRowSuccessToast(null), 4000);
    } catch (err: any) {
      setAddRowError(err?.message || "Failed to add row to active sheet.");
    }
  };

  const isBusy =
    sheetLoadStatus === "loading" ||
    queryStatus === "loading" ||
    mutationPreviewStatus === "loading" ||
    mutationApplyStatus === "loading" ||
    csvUploadStatus === "loading" ||
    csvAppendStatus === "loading" ||
    rowInsertStatus === "loading" ||
    sheetDeleteStatus === "loading" ||
    isSavingManualEdits ||
    isSavingDoc;

  const pendingMutationMap = useMemo(() => {
    const map = new Map<string, WorkspaceMutationDiff>();
    for (const m of pendingMutations) {
      if (m.id !== undefined && m.id !== null) {
        map.set(String(m.id).toLowerCase(), m);
      }
      if (m.row_identifier !== undefined && m.row_identifier !== null) {
        map.set(String(m.row_identifier).toLowerCase(), m);
      }
      if ((m as any).order_id) {
        map.set(String((m as any).order_id).toLowerCase(), m);
      }
      if ((m as any).Order_ID) {
        map.set(String((m as any).Order_ID).toLowerCase(), m);
      }
      if (m.name) {
        map.set(String(m.name).toLowerCase(), m);
      }
    }
    return map;
  }, [pendingMutations]);

  const b2bWorkflow = useB2BOperationsWorkflow({
    activeBusinessId,
    activeEntity,
    availableTables: tableList,
    documents: enrichedDocuments,
    isBusy,
    nlPrompt,
    onPromptChange: (prompt) => dispatch(setSheetNlPrompt(prompt)),
    onRefreshTable: () =>
      dispatch(
        loadBusinessSheets({
          businessId: activeBusinessId,
          preferredEntity: activeEntity,
          forceRefresh: true,
        }),
      ),
    onMutationsPreviewChange: (mutations) => setPendingMutations(mutations),
    onRunSheetInstruction: handleRoutedSheetInstruction,
    onApplySheetQueryResult: (payload) => {
      setSelectedDoc(null);
      dispatch(applySheetQueryPayload(payload));
    },
    onResetWorkspace: () => {
      dispatch(clearSheetFiltersAndFeedback());
      dispatch(discardMutationPreview());
      setPendingMutations([]);
    },
  });

  const aiResponseCitations = b2bWorkflow.conversationalData?.citations || [];

  const copilotWorkbenchRef = useRef<HTMLElement | null>(null);
  const copilotTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [mobileActivePanel, setMobileActivePanel] = useState<
    "context" | "content"
  >("content");
  const [showMobileCopilotModal, setShowMobileCopilotModal] = useState(false);
  const [isInquiryDrawerOpen, setIsInquiryDrawerOpen] = useState(false);

  useEffect(() => {
    const handleSidebarState = (e: Event) => {
      const detail = (e as CustomEvent<{ open?: boolean }>)?.detail;
      if (typeof detail?.open === "boolean") {
        setIsInquiryDrawerOpen(detail.open);
      }
    };
    window.addEventListener("customerInquirySidebarState", handleSidebarState);
    return () => {
      window.removeEventListener(
        "customerInquirySidebarState",
        handleSidebarState,
      );
    };
  }, []);

  const handleShowAllRows = () => {
    setIsEditingSheet(false);
    setEditedCellsByRowId({});
    setManualSaveError(null);
    dispatch(clearSheetFiltersAndFeedback());
    b2bWorkflow.handleClearConversationalData();
  };

  const totalSourcesCount = useMemo(() => {
    const nonSheetDocs = documents.filter((doc) => {
      const mime = String((doc as any).mime_type || "")
        .trim()
        .toLowerCase();
      const fname = String(doc.filename || "")
        .trim()
        .toLowerCase();
      return (
        !fname.endsWith(".csv") &&
        mime !== "application/vnd.google-apps.spreadsheet" &&
        mime !== "text/csv" &&
        mime !== "application/csv"
      );
    }).length;
    return tableList.length + nonSheetDocs;
  }, [tableList.length, documents]);

  const activeContentHeaderLabel = selectedDoc
    ? docInspection?.document?.filename || selectedDoc.filename
    : activeEntity
      ? activeDisplayName || activeEntity
      : "Content Workspace";

  return (
    <motion.div
      className="nlm-workbench"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.2 }}
    >
      {/* Mobile / Tablet 2-Panel Switcher (NotebookLM Mobile Pattern: Sources vs Content) */}
      <div
        className="nlm-mobile-switcher"
        role="tablist"
        aria-label="Workspace panels"
      >
        <button
          type="button"
          role="tab"
          aria-selected={mobileActivePanel === "context"}
          className={`nlm-mobile-tab-btn ${mobileActivePanel === "context" ? "is-active" : ""}`}
          onClick={() => setMobileActivePanel("context")}
        >
          {mobileActivePanel === "context" && (
            <motion.div
              layoutId="nlm-mobile-panel-slider"
              className="nlm-mobile-tab-slider"
              transition={{ type: "spring", stiffness: 420, damping: 32 }}
            />
          )}
          <span className="nlm-mobile-tab-label">
            <Layers size={14} />
            <span>Sources</span>
            <span className="nlm-mobile-tab-pill">{totalSourcesCount}</span>
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={mobileActivePanel === "content"}
          className={`nlm-mobile-tab-btn ${mobileActivePanel === "content" ? "is-active" : ""}`}
          onClick={() => setMobileActivePanel("content")}
        >
          {mobileActivePanel === "content" && (
            <motion.div
              layoutId="nlm-mobile-panel-slider"
              className="nlm-mobile-tab-slider"
              transition={{ type: "spring", stiffness: 420, damping: 32 }}
            />
          )}
          <span className="nlm-mobile-tab-label">
            {selectedDoc ? (
              <FileText size={14} />
            ) : (
              <FileSpreadsheet size={14} />
            )}
            <span className="nlm-mobile-tab-text">
              {activeContentHeaderLabel}
            </span>
          </span>
        </button>
      </div>

      {/* NotebookLM 3-Panel Desktop / 2-Panel Mobile Grid */}
      <div className={`nlm-workbench-grid is-mobile-${mobileActivePanel}`}>
        {/* Panel 1 (Left): Workspace Sources (Tables & Documents) */}
        <div className="nlm-col-sources">
          <KnowledgeSourceBar
            activeBusinessId={activeBusinessId}
            activeEntity={activeEntity}
            activeDisplayName={activeDisplayName}
            activeFileName={activeFileName}
            tableList={tableList}
            onSelectTable={(entity) => {
              setSelectedDoc(null);
              setDocInspection(null);
              setIsEditingDoc(false);
              setDocSaveError(null);
              dispatch(setActiveSheetEntity(entity));
              setWorkspaceLastActiveEntity(activeBusinessId, entity);
              const existingRows = rowsByEntity[entity];
              const tableMeta = availableTables.find(
                (t) => t.entity.toLowerCase() === entity.toLowerCase(),
              );
              const expectedCount = Number(tableMeta?.rowCount ?? 0);
              const hasCompleteRows =
                Array.isArray(existingRows) &&
                (expectedCount === 0 ||
                  existingRows.length >= Math.min(expectedCount, 500));
              if (!hasCompleteRows) {
                dispatch(
                  loadSheetRows({
                    entity,
                    businessId: activeBusinessId,
                    forceRefresh: true,
                  }),
                );
              }
            }}
            onSourceActivated={() => setMobileActivePanel("content")}
            onRemoveTable={handleRemoveTable}
            onUploadCsv={(file) => {
              setSelectedDoc(null);
              setDocInspection(null);
              setIsEditingDoc(false);
              setDocSaveError(null);
              setClientAppendError(null);
              dispatch(importSheetCsvFile({ entity: "", file }));
            }}
            onOpenAddRow={handleOpenAddRowModal}
            onOpenImportGoogleSheet={handleOpenImportSheetModal}
            onRefreshTable={() => {
              if (activeEntity) {
                dispatch(
                  loadSheetRows({
                    entity: activeEntity,
                    businessId: activeBusinessId,
                    forceRefresh: true,
                  }),
                );
              } else {
                dispatch(
                  loadBusinessSheets({
                    businessId: activeBusinessId,
                    forceRefresh: true,
                  }),
                );
              }
              loadSyncedSheets(activeBusinessId, { forceRefresh: true });
            }}
            documents={enrichedDocuments}
            onUploadDocument={handleUploadDocument}
            onRemoveDocument={handleRemoveDocument}
            onSelectDocument={handleSelectDocument}
            selectedTables={b2bWorkflow.selectedTables}
            selectedDocIds={b2bWorkflow.selectedDocIds}
            onToggleTableSelection={b2bWorkflow.toggleTableSelection}
            onToggleDocSelection={b2bWorkflow.toggleDocSelection}
            onSelectAllSources={b2bWorkflow.selectAllSources}
            onClearAllSources={b2bWorkflow.clearAllSources}
            onToggleDocumentActive={handleToggleDocumentActive}
            togglingDocId={togglingDocId}
            ruleDocIds={ruleDocIds}
            activeRulesCount={activeRulesCount}
            onOpenRulesDrawer={() => setIsRulesDrawerOpen(true)}
            selectedDocumentId={selectedDoc?.doc_id || null}
            selectedDocumentName={
              selectedDoc
                ? docInspection?.document?.filename || selectedDoc.filename
                : null
            }
            selectedDocChunks={selectedDoc ? docInspection?.chunks || [] : []}
            isLoadingDocChunks={docLoading}
            onSelectDocChunk={(chunk) => {
              const docName =
                docInspection?.document?.filename ||
                selectedDoc?.filename ||
                "Document";
              const docId =
                docInspection?.document?.id || selectedDoc?.doc_id || docName;
              setSelectedChunkId(chunk.id || null);
              setActiveCitation({
                source_type: "document",
                source_id: docId,
                source_name: docName,
                locator: chunk.locator,
                excerpt: chunk.raw_text,
              });
            }}
            isUploadingDoc={isUploadingDoc}
            isBusy={isBusy}
            onRefreshDocuments={() =>
              loadDocuments(activeBusinessId, { forceRefresh: true })
            }
            syncedTables={syncedSheets.map((s) => ({
              entity: s.table_name,
              google_spreadsheet_id: s.google_spreadsheet_id,
              last_synced_at: s.last_synced_at,
            }))}
          />
        </div>

        {/* Panel 2 (Middle): Active Context Content Viewer */}
        <div
          className="portal-card sheet-panel-card sheet-table-card nlm-col-content"
          style={{ padding: 0, overflow: "hidden", gap: 0 }}
        >
          <div className="nlm-panel-header">
            <div className="nlm-panel-title-group" style={{ minWidth: 0 }}>
              <span className="nlm-panel-icon is-indigo" aria-hidden="true">
                {selectedDoc ? (
                  <FileText size={14} />
                ) : (
                  <FileSpreadsheet size={14} />
                )}
              </span>
              <span
                className="nlm-panel-title"
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {activeContentHeaderLabel}
              </span>
            </div>
            <span className="nlm-panel-submeta">
              {selectedDoc
                ? `${docInspection?.document?.total_chunks ?? selectedDoc.chunk_count ?? 0} chunks`
                : activeEntity
                  ? `${activeRows.length} rows`
                  : "Select a source"}
            </span>
          </div>
          <div className="sheet-card-body">
            {/* Status & Feedback Banners */}
            {sheetLoadError && (
              <div className="alert-banner error">
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{sheetLoadError}</span>
              </div>
            )}

            {manualSaveError && (
              <div className="alert-banner error" role="alert">
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span style={{ flex: 1 }}>{manualSaveError}</span>
                <button
                  type="button"
                  className="btn-warm-outlined"
                  onClick={() => setManualSaveError(null)}
                  aria-label="Dismiss save error"
                  style={{ padding: "2px 6px" }}
                >
                  <X size={13} />
                </button>
              </div>
            )}

            {clientAppendError && (
              <div className="alert-banner error">
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{clientAppendError}</span>
              </div>
            )}

            {csvUploadError && (
              <div className="alert-banner error">
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{csvUploadError}</span>
              </div>
            )}

            {csvAppendError && (
              <div className="alert-banner error">
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{csvAppendError}</span>
              </div>
            )}

            {csvUploadMessage && (
              <div className="alert-banner success">
                <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
                <span>{csvUploadMessage}</span>
              </div>
            )}

            {csvAppendMessage && (
              <div className="alert-banner success">
                <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
                <span>{csvAppendMessage}</span>
              </div>
            )}

            {mutationApplySuccessMessage && (
              <div className="alert-banner success">
                <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
                <span>{mutationApplySuccessMessage}</span>
              </div>
            )}

            {addRowSuccessToast && (
              <div className="alert-banner success">
                <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
                <span>{addRowSuccessToast}</span>
              </div>
            )}

            {mutationPreviewStatus === "loading" && (
              <div className="alert-banner" role="status">
                <Loader2 size={16} className="spin" style={{ flexShrink: 0 }} />
                <span>Preparing a safe spreadsheet mutation preview…</span>
              </div>
            )}

            {mutationPreviewError && (
              <div className="alert-banner error" role="alert">
                <AlertCircle size={16} style={{ flexShrink: 0 }} />
                <span>{mutationPreviewError}</span>
              </div>
            )}

            {mutationPreview?.status === "clarification_needed" && (
              <div
                className="alert-banner"
                role="alert"
                style={{
                  backgroundColor: "var(--status-warning-bg)",
                  borderColor: "#f59e0b",
                  color: "var(--status-warning)",
                  alignItems: "flex-start",
                }}
              >
                <AlertTriangle
                  size={16}
                  style={{ flexShrink: 0, marginTop: 1 }}
                />
                <div style={{ flex: 1 }}>
                  <strong>
                    More information is needed before any change can be
                    previewed.
                  </strong>
                  <div style={{ marginTop: 4 }}>
                    {mutationPreview.message ||
                      "Please clarify the target records, field, or requested value."}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-warm-outlined"
                  onClick={() => dispatch(discardMutationPreview())}
                  aria-label="Dismiss clarification"
                >
                  <X size={14} />
                </button>
              </div>
            )}

            {mutationPreview?.status === "not_found" && (
              <div className="alert-banner" role="status">
                <Info size={16} style={{ flexShrink: 0 }} />
                <span>
                  {mutationPreview.message ||
                    "No records matched the requested update. No changes were made."}
                </span>
              </div>
            )}

            {mutationPreview?.status === "preview" &&
              !(
                b2bWorkflow.workflowStatus === "preview" &&
                (b2bWorkflow.previewData?.mutations_preview?.length || 0) > 0
              ) &&
              !(
                b2bWorkflow.workflowStatus === "executed" &&
                (b2bWorkflow.executedData?.updated_rows_count || 0) > 0
              ) && (
                <section
                  aria-label="Spreadsheet mutation preview"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 12,
                    padding: 16,
                    background: "var(--bg-card)",
                    border: "2px solid var(--primary-indigo)",
                    borderRadius: 10,
                    boxShadow: "0 4px 14px rgba(88, 26, 255, 0.16)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <div>
                      <strong style={{ color: "var(--primary-indigo-text)" }}>
                        Mutation preview — confirmation required
                      </strong>
                      <div
                        style={{
                          marginTop: 4,
                          fontSize: 12,
                          color: "var(--text-secondary)",
                        }}
                      >
                        {mutationPreview.message ||
                          `${mutationPreview.affected_count || 0} row(s) will be affected.`}{" "}
                        Table:{" "}
                        <code>{mutationPreview.entity || activeEntity}</code>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn-warm-outlined"
                      onClick={() => dispatch(discardMutationPreview())}
                      aria-label="Discard mutation preview"
                    >
                      <X size={14} />
                      Discard
                    </button>
                  </div>

                  <div style={{ maxHeight: 340, overflow: "auto" }}>
                    {(mutationPreview.diff || []).length === 0 ? (
                      <div
                        style={{ fontSize: 12, color: "var(--text-secondary)" }}
                      >
                        {mutationPreview.operation === "delete"
                          ? "The listed records will be deleted after confirmation."
                          : "No row-level differences were returned. Review the operation summary before confirming."}
                      </div>
                    ) : (
                      <table
                        style={{
                          width: "100%",
                          borderCollapse: "collapse",
                          fontSize: 12,
                        }}
                      >
                        <thead>
                          <tr>
                            <th
                              style={{ textAlign: "left", padding: "7px 8px" }}
                            >
                              Record
                            </th>
                            <th
                              style={{ textAlign: "left", padding: "7px 8px" }}
                            >
                              Field
                            </th>
                            <th
                              style={{ textAlign: "left", padding: "7px 8px" }}
                            >
                              Current value
                            </th>
                            <th
                              style={{ textAlign: "left", padding: "7px 8px" }}
                            >
                              Proposed value
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {(mutationPreview.diff || []).flatMap(
                            (row, rowIndex) => {
                              const changes = Object.entries(row.changes || {});
                              const recordLabel = getMutationRecordLabel(
                                row,
                                mutationPreview.target_rows || [],
                                rowIndex,
                              );
                              if (changes.length === 0) {
                                return [
                                  <tr key={`${row.id || rowIndex}-summary`}>
                                    <td style={{ padding: "7px 8px" }}>
                                      {recordLabel}
                                    </td>
                                    <td
                                      colSpan={3}
                                      style={{ padding: "7px 8px" }}
                                    >
                                      {mutationPreview.operation === "delete"
                                        ? "Will be deleted"
                                        : "New record"}
                                    </td>
                                  </tr>,
                                ];
                              }
                              return changes.map(([field, change]) => (
                                <tr key={`${row.id || rowIndex}-${field}`}>
                                  <td
                                    style={{
                                      padding: "7px 8px",
                                      verticalAlign: "top",
                                    }}
                                  >
                                    {recordLabel}
                                  </td>
                                  <td
                                    style={{
                                      padding: "7px 8px",
                                      verticalAlign: "top",
                                    }}
                                  >
                                    <code>{field}</code>
                                  </td>
                                  <td
                                    style={{
                                      padding: "7px 8px",
                                      verticalAlign: "top",
                                    }}
                                  >
                                    {formatMutationValue(
                                      change.before !== undefined
                                        ? change.before
                                        : change.current !== undefined
                                          ? change.current
                                          : row.before?.[field],
                                    )}
                                  </td>
                                  <td
                                    style={{
                                      padding: "7px 8px",
                                      verticalAlign: "top",
                                      color: "var(--status-success)",
                                      fontWeight: 700,
                                    }}
                                  >
                                    {formatMutationValue(
                                      change.after !== undefined
                                        ? change.after
                                        : change.proposed !== undefined
                                          ? change.proposed
                                          : row.after?.[field],
                                    )}
                                  </td>
                                </tr>
                              ));
                            },
                          )}
                        </tbody>
                      </table>
                    )}
                  </div>

                  <div
                    style={{
                      display: "flex",
                      justifyContent: "flex-end",
                      gap: 8,
                      borderTop: "1px solid var(--border-warm)",
                      paddingTop: 10,
                    }}
                  >
                    <button
                      type="button"
                      className="btn-primary-indigo"
                      disabled={
                        !mutationPreview.approved_mutation ||
                        mutationApplyStatus === "loading"
                      }
                      onClick={handleConfirmMutation}
                    >
                      {mutationApplyStatus === "loading" ? (
                        <>
                          <Loader2 size={14} className="spin" />
                          Applying…
                        </>
                      ) : (
                        "Confirm & Apply"
                      )}
                    </button>
                  </div>
                </section>
              )}

            {/* Stage 1 & Socratic B2B Action Panels (clarification / preview / executed) */}
            <B2BActionStagePanel
              workflowStatus={b2bWorkflow.workflowStatus}
              activeEntity={activeEntity}
              isBusy={isBusy || b2bWorkflow.workflowStatus === "executing"}
              hitlTier={b2bWorkflow.hitlTier}
              workingSet={b2bWorkflow.workingSet}
              onSelectSourcesAndRerun={b2bWorkflow.selectSourcesAndRerun}
              clarificationData={b2bWorkflow.clarificationData}
              selectedOptionsMap={b2bWorkflow.selectedOptionsMap}
              previewData={b2bWorkflow.previewData}
              editedEmails={b2bWorkflow.editedEmails}
              editedMutations={b2bWorkflow.editedMutations}
              allowPartialNullable={b2bWorkflow.allowPartialNullable}
              executedData={b2bWorkflow.executedData}
              onSelectSocraticOption={b2bWorkflow.handleSelectSocraticOption}
              onResolveSocratic={b2bWorkflow.handleResolveSocratic}
              onUpdateEmailDraft={b2bWorkflow.handleUpdateEmailDraft}
              onApplyTemplateToAllEmails={
                b2bWorkflow.handleApplyTemplateToAllEmails
              }
              onRestoreOriginalEmails={b2bWorkflow.handleRestoreOriginalEmails}
              onUpdateMutationCell={b2bWorkflow.handleUpdateMutationCell}
              onFillMissingColumn={b2bWorkflow.handleFillMissingColumn}
              onToggleMutationRow={b2bWorkflow.handleToggleMutationRow}
              onToggleAllowPartialNullable={b2bWorkflow.setAllowPartialNullable}
              onConfirmOperation={async () => {
                if (
                  (b2bWorkflow.previewData?.mutations_preview?.length || 0) >
                    0 &&
                  mutationPreview?.status === "preview"
                ) {
                  dispatch(discardMutationPreview());
                }
                await b2bWorkflow.handleConfirmOperation();
              }}
              onCancelOperation={b2bWorkflow.handleCancelOperation}
              onBackToClarification={b2bWorkflow.handleBackToClarification}
              onResetWorkflow={b2bWorkflow.handleResetWorkflow}
              onSelectCitation={(citation) => {
                setSelectedChunkId(null);
                setActiveCitation(citation);
              }}
            />

            {selectedDoc ? (
              /* Full (Non-Chunked) Document View & Inline Editor */
              <div
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "12px",
                }}
              >
                {/* Top Bar with Doc Info & Edit / Save Controls */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "8px",
                    padding: "10px 14px",
                    backgroundColor: "var(--bg-subtle-warm)",
                    borderRadius: "8px",
                    border: "1px solid var(--accent-lavender-border)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap",
                      minWidth: 0,
                    }}
                  >
                    <FileText
                      size={15}
                      color="#2563eb"
                      style={{ flexShrink: 0 }}
                    />
                    <span
                      style={{
                        fontWeight: 700,
                        fontSize: "13.5px",
                        color: "var(--text-primary)",
                      }}
                    >
                      {docInspection?.document?.filename ||
                        selectedDoc.filename}
                    </span>
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        backgroundColor: "var(--accent-lavender-bg)",
                        color: "#a78bfa",
                        border: "1px solid var(--accent-lavender-border)",
                      }}
                    >
                      Full Document (Non-Chunked)
                    </span>
                    {docInspection?.document && (
                      <span
                        style={{
                          fontSize: "12px",
                          color: "var(--text-secondary)",
                          fontWeight: 600,
                        }}
                      >
                        {docInspection.document.total_chunks} chunk(s)
                      </span>
                    )}
                  </div>

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    {!isEditingDoc ? (
                      <button
                        type="button"
                        className="btn-warm-outlined"
                        disabled={
                          docLoading || Boolean(docLoadError) || isSavingDoc
                        }
                        onClick={() => {
                          setDocSaveError(null);
                          setDocDraftText(
                            docInspection?.document?.full_text || "",
                          );
                          setIsEditingDoc(true);
                        }}
                        title="Edit full document text"
                        style={{
                          fontSize: "11.5px",
                          padding: "3px 10px",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        <Edit3 size={12} />
                        <span>Edit</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn-primary-indigo"
                          disabled={isSavingDoc}
                          onClick={handleSaveDocEdit}
                          title="Save document changes and update chunks"
                          style={{
                            fontSize: "11.5px",
                            padding: "4px 10px",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "5px",
                          }}
                        >
                          {isSavingDoc ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Save size={12} />
                          )}
                          <span>{isSavingDoc ? "Saving…" : "Save"}</span>
                        </button>
                        <button
                          type="button"
                          className="btn-warm-outlined"
                          disabled={isSavingDoc}
                          onClick={() => {
                            setIsEditingDoc(false);
                            setDocDraftText(
                              docInspection?.document?.full_text || "",
                            );
                            setDocSaveError(null);
                          }}
                          title="Discard document edits"
                          style={{
                            fontSize: "11.5px",
                            padding: "3px 9px",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                          }}
                        >
                          <X size={12} />
                          <span>Cancel</span>
                        </button>
                      </>
                    )}

                    {activeEntity && (
                      <button
                        type="button"
                        className="btn-warm-outlined"
                        disabled={isSavingDoc}
                        onClick={() => {
                          setSelectedDoc(null);
                          setDocInspection(null);
                          setIsEditingDoc(false);
                          setDocSaveError(null);
                        }}
                        title={`Return to ${activeDisplayName || activeEntity} table`}
                        style={{
                          fontSize: "11.5px",
                          padding: "3px 10px",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        <Table2 size={12} />
                        <span>Back to Table</span>
                      </button>
                    )}
                  </div>
                </div>

                {docSaveError && (
                  <div className="alert-banner error" role="alert">
                    <AlertCircle size={16} style={{ flexShrink: 0 }} />
                    <span style={{ flex: 1 }}>{docSaveError}</span>
                    <button
                      type="button"
                      className="btn-warm-outlined"
                      onClick={() => setDocSaveError(null)}
                      style={{ padding: "2px 6px" }}
                      aria-label="Dismiss document save error"
                    >
                      <X size={13} />
                    </button>
                  </div>
                )}

                {/* Document Full Body */}
                <div
                  style={{
                    border: "1px solid var(--border-warm)",
                    borderRadius: "8px",
                    backgroundColor: "var(--bg-card)",
                    overflow: "hidden",
                  }}
                >
                  {docLoading ? (
                    <div
                      style={{
                        padding: "48px 20px",
                        textAlign: "center",
                        color: "var(--text-secondary)",
                        fontSize: "13.5px",
                      }}
                    >
                      <Loader2
                        size={22}
                        className="spin"
                        style={{ margin: "0 auto 8px auto" }}
                      />
                      <div>Loading full document...</div>
                    </div>
                  ) : docLoadError ? (
                    <div
                      className="alert-banner error"
                      style={{ margin: "16px" }}
                    >
                      <AlertCircle size={16} style={{ flexShrink: 0 }} />
                      <span>{docLoadError}</span>
                    </div>
                  ) : isEditingDoc ? (
                    <textarea
                      value={docDraftText}
                      onChange={(e) => setDocDraftText(e.target.value)}
                      disabled={isSavingDoc}
                      aria-label="Edit full document content"
                      style={{
                        width: "100%",
                        minHeight: "420px",
                        maxHeight: "560px",
                        padding: "16px 18px",
                        fontSize: "13px",
                        lineHeight: 1.65,
                        border: "none",
                        outline: "none",
                        resize: "vertical",
                        fontFamily: "inherit",
                        color: "var(--text-primary)",
                        backgroundColor: "var(--bg-panel)",
                        boxSizing: "border-box",
                      }}
                    />
                  ) : (
                    <div
                      style={{
                        maxHeight: "560px",
                        overflowY: "auto",
                        padding: "18px 20px",
                        fontSize: "13.5px",
                        lineHeight: 1.7,
                        color: "var(--text-primary)",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {docInspection?.document?.full_text ||
                        "No readable text available for this document."}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <>
                {/* Query / Match Status Bar */}
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: "8px",
                    padding: "10px 14px",
                    backgroundColor:
                      queryResult?.status === "clarification_needed"
                        ? "var(--status-warning-bg)"
                        : queryResult && queryResult.count === 0
                          ? "var(--status-error-bg)"
                          : isQueryFilterActive
                            ? "var(--accent-lavender-bg)"
                            : "var(--bg-subtle-warm)",
                    borderRadius: "8px",
                    border:
                      queryResult?.status === "clarification_needed"
                        ? "1px solid rgba(251, 191, 36, 0.45)"
                        : queryResult && queryResult.count === 0
                          ? "1px solid rgba(248, 113, 113, 0.45)"
                          : isQueryFilterActive
                            ? "1px solid var(--accent-lavender-border)"
                            : "1px solid var(--border-warm)",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap",
                    }}
                  >
                    <SlidersHorizontal
                      size={15}
                      color="var(--primary-indigo)"
                    />
                    <span style={{ fontWeight: 600, fontSize: "13px" }}>
                      {!activeEntity
                        ? "No table loaded in the current workspace yet."
                        : !queryResult
                          ? `(${activeFileName || `${activeEntity}.csv`}) all (${activeRows.length})`
                          : queryResult.status === "clarification_needed"
                            ? `Clarification Needed: ${queryResult.message}`
                            : queryResult.count === 0
                              ? `0 records matched "${queryResult.promptUsed}".`
                              : `Showing ${displayedRows.length} matching record(s) for "${queryResult.promptUsed}".`}
                    </span>
                  </div>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "10px",
                      flexWrap: "wrap",
                    }}
                  >
                    {currentSyncedMetadata && (
                      <div
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "3px 9px",
                          borderRadius: "999px",
                          backgroundColor: "var(--status-success-bg)",
                          border: "1px solid #10b981",
                          color: "var(--status-success)",
                          fontSize: "11px",
                          fontWeight: 600,
                        }}
                        title={`2-Way Synced with Google Sheet: ${currentSyncedMetadata.google_spreadsheet_id} (Tab: ${currentSyncedMetadata.google_sheet_tab_name})`}
                      >
                        <Cloud size={12} color="#059669" />
                        <span>Google Sheet Synced</span>
                        <button
                          type="button"
                          onClick={handleManualSyncGoogleSheet}
                          disabled={isManualSyncing}
                          style={{
                            background: "none",
                            border: "none",
                            cursor: "pointer",
                            color: "#059669",
                            display: "inline-flex",
                            alignItems: "center",
                            padding: "0 2px",
                          }}
                          title="Manually pull latest changes from Google Sheet"
                        >
                          <RefreshCw
                            size={11}
                            className={isManualSyncing ? "spin" : ""}
                          />
                        </button>
                      </div>
                    )}
                    <span
                      style={{
                        fontSize: "12px",
                        color: isQueryFilterActive
                          ? "var(--primary-indigo-text)"
                          : "var(--text-secondary)",
                        fontWeight: 600,
                      }}
                    >
                      {isQueryFilterActive
                        ? `Showing ${displayedRows.length} of ${activeRows.length} rows`
                        : `Total Rows: ${activeRows.length}`}
                    </span>
                    {!isEditingSheet ? (
                      <button
                        type="button"
                        className="btn-warm-outlined"
                        disabled={
                          !activeEntity || displayedRows.length === 0 || isBusy
                        }
                        onClick={handleStartManualEdit}
                        title={
                          !activeEntity
                            ? "Load a table to edit"
                            : displayedRows.length === 0
                              ? "No rows visible to edit"
                              : "Edit cells in this spreadsheet"
                        }
                        style={{
                          fontSize: "11.5px",
                          padding: "3px 10px",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        <Edit3 size={12} />
                        <span>Edit</span>
                      </button>
                    ) : (
                      <div
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                        }}
                      >
                        <button
                          type="button"
                          className="btn-primary-indigo"
                          disabled={isSavingManualEdits}
                          onClick={handleSaveManualEdits}
                          title="Save edited cells to database"
                          style={{
                            fontSize: "11.5px",
                            padding: "4px 10px",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "5px",
                          }}
                        >
                          {isSavingManualEdits ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Save size={12} />
                          )}
                          <span>
                            {isSavingManualEdits ? "Saving…" : "Save"}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="btn-warm-outlined"
                          disabled={isSavingManualEdits}
                          onClick={handleCancelManualEdit}
                          title="Discard unsaved cell edits"
                          style={{
                            fontSize: "11.5px",
                            padding: "3px 9px",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                          }}
                        >
                          <X size={12} />
                          <span>Cancel</span>
                        </button>
                      </div>
                    )}
                    {Boolean(activeEntity) && (
                      <button
                        type="button"
                        className="icon-action-btn"
                        disabled={sheetLoadStatus === "loading"}
                        onClick={() =>
                          dispatch(
                            loadSheetRows({
                              entity: activeEntity,
                              businessId: activeBusinessId,
                              forceRefresh: true,
                            }),
                          )
                        }
                        title={`Refresh ${activeDisplayName || activeEntity} sheet from database`}
                      >
                        <RefreshCw
                          size={14}
                          className={
                            sheetLoadStatus === "loading" ? "spin" : ""
                          }
                        />
                      </button>
                    )}
                    {isQueryFilterActive && (
                      <button
                        type="button"
                        className="btn-warm-outlined"
                        style={{
                          fontSize: "11.5px",
                          padding: "3px 9px",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                        onClick={handleShowAllRows}
                        title="Show all records without query filter"
                      >
                        <RotateCcw size={12} />
                        Show All Rows ({activeRows.length})
                      </button>
                    )}
                  </div>
                </div>

                {/* Universal Spreadsheet Table */}
                <div className="sheet-table-wrap">
                  {sheetLoadStatus === "loading" && activeRows.length === 0 ? (
                    <div
                      style={{
                        padding: "48px 20px",
                        textAlign: "center",
                        color: "var(--text-secondary)",
                        fontSize: "13.5px",
                      }}
                    >
                      <Loader2
                        size={22}
                        className="spin"
                        style={{ margin: "0 auto 8px auto" }}
                      />
                      <div>
                        Loading{" "}
                        {activeEntity
                          ? `${activeDisplayName || activeEntity} records...`
                          : "tables for current workspace..."}
                      </div>
                    </div>
                  ) : !activeEntity ? (
                    <div
                      style={{
                        padding: "48px 20px",
                        textAlign: "center",
                        color: "var(--text-secondary)",
                        fontSize: "13.5px",
                      }}
                    >
                      <div
                        style={{
                          fontWeight: 600,
                          color: "var(--text-primary)",
                          marginBottom: "6px",
                          fontSize: "14px",
                        }}
                      >
                        No CSV or Table in This Workspace Yet
                      </div>
                      <div>
                        Import a <strong>Google Sheet</strong> or click{" "}
                        <strong>Upload CSV</strong> in the Structured Tables
                        section above to add data.
                      </div>
                    </div>
                  ) : displayedRows.length === 0 ? (
                    <div
                      style={{
                        padding: "48px 20px",
                        textAlign: "center",
                        color: "var(--text-secondary)",
                        fontSize: "13.5px",
                      }}
                    >
                      {isQueryFilterActive ? (
                        <div>
                          <div
                            style={{
                              fontWeight: 600,
                              color: "var(--text-primary)",
                              marginBottom: "6px",
                              fontSize: "14px",
                            }}
                          >
                            No matching records found
                          </div>
                          <div>
                            0 records matched &ldquo;{queryResult?.promptUsed}
                            &rdquo;.
                          </div>
                          <button
                            type="button"
                            className="btn-warm-outlined"
                            style={{
                              marginTop: "12px",
                              fontSize: "12px",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                            }}
                            onClick={handleShowAllRows}
                          >
                            <RotateCcw size={13} />
                            Show All Records ({activeRows.length})
                          </button>
                        </div>
                      ) : (
                        <div>
                          No records found in{" "}
                          {activeDisplayName || activeEntity}. Click{" "}
                          <strong>Upload CSV</strong> above to import your
                          sheet.
                        </div>
                      )}
                    </div>
                  ) : (
                    <table className="sheet-table">
                      <thead>
                        <tr>
                          <th style={{ width: "54px" }}>#</th>
                          {displayedColumns.map((col) => (
                            <th key={col}>{col.replace(/_/g, " ")}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {displayedRows.map((row, idx) => {
                          const rowId =
                            row.id !== undefined && row.id !== null
                              ? String(row.id).toLowerCase()
                              : undefined;
                          const rowOrderId =
                            row.Order_ID || (row as any).order_id
                              ? String(
                                  row.Order_ID || (row as any).order_id,
                                ).toLowerCase()
                              : undefined;
                          const rowName =
                            row.name ||
                            (row as any).Product_Name ||
                            (row as any).Item_Name
                              ? String(
                                  row.name ||
                                    (row as any).Product_Name ||
                                    (row as any).Item_Name,
                                ).toLowerCase()
                              : undefined;

                          const mutationDiff =
                            (rowId
                              ? pendingMutationMap.get(rowId)
                              : undefined) ??
                            (rowOrderId
                              ? pendingMutationMap.get(rowOrderId)
                              : undefined) ??
                            (rowName
                              ? pendingMutationMap.get(rowName)
                              : undefined);

                          const isPendingMutation = Boolean(mutationDiff);

                          const isFlashHighlighted = Boolean(
                            flashHighlightedLocator &&
                            ((rowOrderId &&
                              flashHighlightedLocator
                                .toLowerCase()
                                .includes(rowOrderId)) ||
                              (rowId &&
                                flashHighlightedLocator
                                  .toLowerCase()
                                  .includes(rowId)) ||
                              (rowName &&
                                flashHighlightedLocator
                                  .toLowerCase()
                                  .includes(rowName)) ||
                              Object.values(row).some(
                                (v) =>
                                  v !== null &&
                                  v !== undefined &&
                                  typeof v !== "object" &&
                                  String(v).trim().length >= 3 &&
                                  flashHighlightedLocator
                                    .toLowerCase()
                                    .includes(String(v).toLowerCase()),
                              )),
                          );

                          const isHighlighted =
                            isQueryFilterActive ||
                            (rowId ? matchedIdsSet.has(rowId) : false);

                          const rowClassNames = [
                            isHighlighted ? "highlighted-row" : "",
                            isPendingMutation ? "pending-mutation-row" : "",
                            isFlashHighlighted ? "flash-highlighted-row" : "",
                          ]
                            .filter(Boolean)
                            .join(" ");

                          return (
                            <tr
                              key={rowId || rowOrderId || idx}
                              className={rowClassNames}
                            >
                              <td
                                style={{
                                  fontWeight: 700,
                                  whiteSpace: "nowrap",
                                }}
                              >
                                <span>{idx + 1}</span>
                                {isHighlighted && (
                                  <span
                                    style={{
                                      marginLeft: "6px",
                                      display: "inline-block",
                                      padding: "1px 6px",
                                      borderRadius: "999px",
                                      backgroundColor: "var(--primary-indigo)",
                                      color: "#ffffff",
                                      fontSize: "9.5px",
                                      fontWeight: 700,
                                    }}
                                  >
                                    MATCH
                                  </span>
                                )}
                                {isPendingMutation && (
                                  <span
                                    style={{
                                      marginLeft: "6px",
                                      display: "inline-block",
                                      padding: "1px 6px",
                                      borderRadius: "999px",
                                      backgroundColor: "#f59e0b",
                                      color: "#ffffff",
                                      fontSize: "9.5px",
                                      fontWeight: 700,
                                    }}
                                    title="Proposed modification pending confirmation"
                                  >
                                    PROPOSED
                                  </span>
                                )}
                              </td>
                              {displayedColumns.map((col) => {
                                const colChanges = (
                                  mutationDiff?.changes as any
                                )?.[col];
                                const proposedVal =
                                  mutationDiff?.after &&
                                  (mutationDiff.after as any)[col] !== undefined
                                    ? (mutationDiff.after as any)[col]
                                    : colChanges?.proposed;
                                const currentVal =
                                  colChanges?.current !== undefined
                                    ? colChanges.current
                                    : ((mutationDiff?.before as any)?.[col] ??
                                      row[col]);

                                const hasCellDiff =
                                  isPendingMutation &&
                                  proposedVal !== undefined &&
                                  String(proposedVal) !== String(row[col]);

                                if (hasCellDiff) {
                                  return (
                                    <td
                                      key={col}
                                      style={{
                                        backgroundColor:
                                          "rgba(245, 158, 11, 0.08)",
                                      }}
                                    >
                                      <div
                                        style={{
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "5px",
                                          flexWrap: "wrap",
                                        }}
                                      >
                                        <del
                                          style={{
                                            color: "#dc2626",
                                            fontSize: "11px",
                                            opacity: 0.85,
                                          }}
                                        >
                                          {formatCellValue(col, currentVal)}
                                        </del>
                                        <ArrowRight
                                          size={11}
                                          color="var(--primary-indigo)"
                                        />
                                        <strong
                                          style={{
                                            color: "#16a34a",
                                            fontSize: "12.5px",
                                            fontWeight: 700,
                                          }}
                                        >
                                          {formatCellValue(col, proposedVal)}
                                        </strong>
                                      </div>
                                    </td>
                                  );
                                }

                                if (
                                  isEditingSheet &&
                                  row.id !== undefined &&
                                  row.id !== null
                                ) {
                                  const rowKey = String(row.id);
                                  const originalDraft = formatCellForEditInput(
                                    row[col],
                                  );
                                  const hasDraft =
                                    editedCellsByRowId[rowKey]?.[col] !==
                                    undefined;
                                  const cellValue = hasDraft
                                    ? editedCellsByRowId[rowKey][col]
                                    : originalDraft;
                                  const isDirtyCell =
                                    hasDraft && cellValue !== originalDraft;

                                  return (
                                    <td
                                      key={col}
                                      style={{ padding: "4px 6px" }}
                                    >
                                      {typeof row[col] === "boolean" ? (
                                        <select
                                          value={
                                            cellValue.toLowerCase() === "true"
                                              ? "true"
                                              : "false"
                                          }
                                          onChange={(e) =>
                                            handleCellDraftChange(
                                              rowKey,
                                              col,
                                              e.target.value,
                                            )
                                          }
                                          disabled={isSavingManualEdits}
                                          aria-label={`Edit ${col} for row ${idx + 1}`}
                                          style={{
                                            minWidth: "88px",
                                            width: "100%",
                                            padding: "5px 7px",
                                            fontSize: "12.5px",
                                            borderRadius: "6px",
                                            border: `1.5px solid ${
                                              isDirtyCell
                                                ? "var(--primary-indigo)"
                                                : "var(--border-warm)"
                                            }`,
                                            backgroundColor: isDirtyCell
                                              ? "var(--accent-lavender-bg)"
                                              : "var(--bg-card)",
                                            color: "var(--text-primary)",
                                          }}
                                        >
                                          <option value="true">True</option>
                                          <option value="false">False</option>
                                        </select>
                                      ) : (
                                        <input
                                          type="text"
                                          value={cellValue}
                                          onChange={(e) =>
                                            handleCellDraftChange(
                                              rowKey,
                                              col,
                                              e.target.value,
                                            )
                                          }
                                          disabled={isSavingManualEdits}
                                          aria-label={`Edit ${col} for row ${idx + 1}`}
                                          style={{
                                            minWidth: "110px",
                                            width: "100%",
                                            padding: "5px 8px",
                                            fontSize: "12.5px",
                                            borderRadius: "6px",
                                            border: `1.5px solid ${
                                              isDirtyCell
                                                ? "var(--primary-indigo)"
                                                : "var(--border-warm)"
                                            }`,
                                            backgroundColor: isDirtyCell
                                              ? "var(--accent-lavender-bg)"
                                              : "var(--bg-card)",
                                            color: "var(--text-primary)",
                                          }}
                                        />
                                      )}
                                    </td>
                                  );
                                }

                                return (
                                  <td
                                    key={col}
                                    title={
                                      row[col] !== null &&
                                      row[col] !== undefined
                                        ? String(row[col])
                                        : ""
                                    }
                                  >
                                    {formatCellValue(col, row[col])}
                                  </td>
                                );
                              })}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
              </>
            )}

            {/* Provenance citations below larger matched rows table */}
            {aiResponseCitations.length > 0 && (
              <section
                aria-label="Provenance citations"
                className="sheet-ai-summary-card"
              >
                <CitationBadges
                  citations={aiResponseCitations}
                  onSelectCitation={(citation) => {
                    setSelectedChunkId(null);
                    setActiveCitation(citation);
                  }}
                />
              </section>
            )}
          </div>
        </div>

        {/* Panel 3 (Right): ChatGPT / Gemini-Style B2B Copilot Conversation */}
        <div className="nlm-col-chat">
          <SocraticOperationsWorkbench
            workbenchRef={copilotWorkbenchRef}
            composerTextareaRef={copilotTextareaRef}
            activeEntity={activeEntity}
            activeDisplayName={activeDisplayName}
            workflowStatus={b2bWorkflow.workflowStatus}
            executingStep={b2bWorkflow.executingStep}
            workflowError={b2bWorkflow.workflowError}
            conversationHistory={b2bWorkflow.conversationHistory}
            workingSet={b2bWorkflow.workingSet}
            onClearWorkingSet={b2bWorkflow.clearWorkingSet}
            onSelectSourcesAndRerun={b2bWorkflow.selectSourcesAndRerun}
            activeRulesCount={activeRulesCount}
            onOpenRulesDrawer={() => setIsRulesDrawerOpen(true)}
            isBusy={isBusy}
            nlPrompt={nlPrompt}
            onPromptChange={(prompt) => dispatch(setSheetNlPrompt(prompt))}
            samplePrompts={samplePrompts}
            onExecuteOperation={b2bWorkflow.handleExecuteOperation}
            onDismissError={b2bWorkflow.handleDismissError}
            onResetWorkflow={b2bWorkflow.handleResetWorkflow}
          />
        </div>
      </div>

      {/* Citation Inspector Modal */}
      <CitationInspectorModal
        citation={activeCitation}
        workspaceId={activeBusinessId}
        selectedChunkId={selectedChunkId}
        badgeLabel={
          selectedChunkId ? "Selected Chunk" : "★ Cited in AI Response"
        }
        onClose={() => {
          setActiveCitation(null);
          setSelectedChunkId(null);
        }}
        onHighlightRow={(locator) => {
          setSelectedDoc(null);
          setDocInspection(null);
          setIsEditingDoc(false);
          setFlashHighlightedLocator(locator);
          setActiveCitation(null);
          setSelectedChunkId(null);
          setTimeout(() => setFlashHighlightedLocator(null), 3500);
        }}
        onAskAboutSection={(promptText) => {
          dispatch(setSheetNlPrompt(promptText));
          const cmdInput = document.querySelector(
            'textarea, input[placeholder*="instruction"], input[placeholder*="command"]',
          ) as HTMLTextAreaElement | HTMLInputElement | null;
          if (cmdInput) {
            cmdInput.focus();
            cmdInput.selectionStart = cmdInput.value.length;
            cmdInput.selectionEnd = cmdInput.value.length;
          }
        }}
        onDocumentDeleted={async (deletedIdentifier) => {
          if (deletedIdentifier) {
            removeCachedDocument(activeBusinessId, deletedIdentifier);
          }
          if (
            selectedDoc &&
            (selectedDoc.doc_id === deletedIdentifier ||
              selectedDoc.filename.toLowerCase() ===
                String(deletedIdentifier || "").toLowerCase())
          ) {
            setSelectedDoc(null);
            setDocInspection(null);
            setIsEditingDoc(false);
            setDocDraftText("");
          }
          await loadDocuments(activeBusinessId, { forceRefresh: true });
          setAddRowSuccessToast(
            "Document successfully removed from workspace.",
          );
          setTimeout(() => setAddRowSuccessToast(null), 3000);
        }}
      />

      {/* Dynamic Add Row Modal for Current Active Table */}
      <AnimatePresence>
        {isAddRowModalOpen && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2, ease: "easeOut" }}
            onClick={() => setIsAddRowModalOpen(false)}
          >
            <motion.div
              className="modal-card liquid-glass-modal"
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              style={{
                maxWidth: "560px",
                maxHeight: "88vh",
                display: "flex",
                flexDirection: "column",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: "4px",
                }}
              >
                <div
                  style={{ display: "flex", alignItems: "center", gap: "8px" }}
                >
                  <div
                    className="brand-logo-box"
                    style={{ width: 28, height: 28, fontSize: 14 }}
                  >
                    +
                  </div>
                  <div>
                    <h3
                      style={{ fontSize: "15.5px", fontWeight: 700, margin: 0 }}
                    >
                      Add New Row
                    </h3>
                    <span
                      style={{
                        fontSize: "11.5px",
                        color: "var(--text-secondary)",
                      }}
                    >
                      Active Table:{" "}
                      <strong>{activeDisplayName || activeEntity}</strong> (
                      {activeFileName || `${activeEntity}.csv`})
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  className="icon-action-btn"
                  onClick={() => setIsAddRowModalOpen(false)}
                  aria-label="Close modal"
                >
                  <X size={17} />
                </button>
              </div>

              <p
                style={{
                  fontSize: "12px",
                  color: "var(--text-secondary)",
                  margin: "0 0 10px 0",
                  lineHeight: 1.4,
                }}
              >
                Enter column information for the current active table. Column
                fields are dynamically loaded based on the schema of{" "}
                <code>{activeDisplayName || activeEntity}</code>.
              </p>

              {addRowError && (
                <div
                  className="alert-banner error"
                  style={{ fontSize: "12px", padding: "8px 12px" }}
                >
                  <AlertCircle size={14} style={{ flexShrink: 0 }} />
                  <span>{addRowError}</span>
                </div>
              )}

              <form
                onSubmit={handleAddRowSubmit}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "12px",
                  overflowY: "auto",
                  paddingRight: "4px",
                  maxHeight: "calc(88vh - 180px)",
                }}
              >
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                    gap: "12px",
                  }}
                >
                  {displayedColumns.map((col) => {
                    const lower = col.toLowerCase();
                    const isBoolean =
                      lower === "best" ||
                      lower.endsWith("_bool") ||
                      lower === "stock";
                    const isNumeric =
                      lower.includes("price") ||
                      lower.includes("discount") ||
                      lower.includes("cost") ||
                      lower.includes("ordered") ||
                      lower.includes("qty") ||
                      lower.includes("months") ||
                      lower.includes("warranty");
                    const isLongText = lower === "description";

                    return (
                      <div
                        key={col}
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "4px",
                          gridColumn: isLongText ? "1 / -1" : "auto",
                        }}
                      >
                        <label
                          style={{
                            fontSize: "12px",
                            fontWeight: 600,
                            color: "var(--text-primary)",
                            textTransform: "capitalize",
                          }}
                        >
                          {col.replace(/_/g, " ")}
                        </label>
                        {isBoolean ? (
                          <select
                            className="form-input"
                            value={newRowData[col] ?? "false"}
                            onChange={(e) =>
                              handleRowFieldChange(col, e.target.value)
                            }
                            style={{ fontSize: "12.5px", padding: "7px 10px" }}
                          >
                            <option value="false">false</option>
                            <option value="true">true</option>
                          </select>
                        ) : isLongText ? (
                          <textarea
                            rows={2}
                            className="form-input"
                            value={newRowData[col] ?? ""}
                            placeholder={`Enter ${col.replace(/_/g, " ")}...`}
                            onChange={(e) =>
                              handleRowFieldChange(col, e.target.value)
                            }
                            style={{
                              fontSize: "12.5px",
                              padding: "7px 10px",
                              resize: "vertical",
                            }}
                          />
                        ) : (
                          <input
                            type={isNumeric ? "number" : "text"}
                            step={isNumeric ? "any" : undefined}
                            className="form-input"
                            value={newRowData[col] ?? ""}
                            placeholder={`Enter ${col.replace(/_/g, " ")}...`}
                            onChange={(e) =>
                              handleRowFieldChange(col, e.target.value)
                            }
                            style={{ fontSize: "12.5px", padding: "7px 10px" }}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>

                <div
                  style={{
                    display: "flex",
                    justifyContent: "flex-end",
                    gap: "8px",
                    marginTop: "8px",
                    paddingTop: "12px",
                    borderTop: "1px solid var(--border-warm)",
                  }}
                >
                  <button
                    type="button"
                    className="btn-warm-outlined"
                    onClick={() => setIsAddRowModalOpen(false)}
                    disabled={rowInsertStatus === "loading"}
                    style={{ fontSize: "12.5px", padding: "7px 14px" }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn-primary-indigo"
                    disabled={rowInsertStatus === "loading"}
                    style={{ fontSize: "12.5px", padding: "7px 16px" }}
                  >
                    {rowInsertStatus === "loading" ? (
                      <>
                        <Loader2 size={13} className="spin" />
                        Adding Row...
                      </>
                    ) : (
                      <>
                        <PlusCircle size={14} />
                        Add Row
                      </>
                    )}
                  </button>
                </div>
              </form>
            </motion.div>
          </motion.div>
        )}

        {/* Google Sheets Import Modal */}
        {showImportSheetModal && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setShowImportSheetModal(false)}
            style={{
              position: "fixed",
              inset: 0,
              backgroundColor: "rgba(15, 23, 42, 0.45)",
              backdropFilter: "blur(3px)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 9999,
              padding: "16px",
            }}
          >
            <motion.div
              className="modal-box"
              initial={{ scale: 0.95, opacity: 0, y: 10 }}
              animate={{ scale: 1, opacity: 1, y: 0 }}
              exit={{ scale: 0.95, opacity: 0, y: 10 }}
              onClick={(e) => e.stopPropagation()}
              style={{
                backgroundColor: "var(--bg-card)",
                borderRadius: "14px",
                boxShadow:
                  "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)",
                width: "100%",
                maxWidth: "540px",
                padding: "24px",
                display: "flex",
                flexDirection: "column",
                gap: "14px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  borderBottom: "1px solid var(--border-warm)",
                  paddingBottom: "12px",
                }}
              >
                <div
                  style={{ display: "flex", alignItems: "center", gap: "8px" }}
                >
                  <div
                    style={{
                      width: 28,
                      height: 28,
                      borderRadius: 6,
                      backgroundColor: "var(--status-success-bg)",
                      border: "1px solid #10b981",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <FileSpreadsheet size={16} color="#059669" />
                  </div>
                  <div>
                    <h3
                      style={{
                        fontSize: "15px",
                        fontWeight: 700,
                        margin: 0,
                        color: "var(--text-primary)",
                      }}
                    >
                      Import Google Sheet (2-Way Sync)
                    </h3>
                    <span
                      style={{
                        fontSize: "11.5px",
                        color: "var(--text-secondary)",
                      }}
                    >
                      {syncedSheets.length} / 5 Google Sheets connected
                    </span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowImportSheetModal(false)}
                  style={{
                    background: "none",
                    border: "none",
                    cursor: "pointer",
                    color: "var(--text-secondary)",
                  }}
                  aria-label="Close modal"
                >
                  <X size={17} />
                </button>
              </div>

              {checkingSheetGoogleAuth ? (
                <div
                  style={{
                    padding: "28px 16px",
                    textAlign: "center",
                    fontSize: "13px",
                    color: "var(--text-secondary)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "8px",
                  }}
                >
                  <Loader2 size={16} className="spin" />
                  <span>Checking Google Workspace account connection...</span>
                </div>
              ) : !isSheetGoogleConnected ? (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "14px",
                  }}
                >
                  <div
                    style={{
                      padding: "14px",
                      borderRadius: "10px",
                      backgroundColor: "var(--status-success-bg)",
                      border: "1px solid rgba(52, 211, 153, 0.38)",
                      color: "var(--status-success)",
                      fontSize: "13px",
                      lineHeight: 1.5,
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "7px",
                        fontWeight: 700,
                      }}
                    >
                      <Link2 size={16} color="#059669" />
                      <span>Connect Google Account Required</span>
                    </div>
                    <span>
                      You are currently signed in with email and password
                      without a linked Google account. Please connect your
                      Google account first to browse and sync Google Sheets.
                    </span>
                  </div>

                  {importSheetError && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        padding: "8px 12px",
                        borderRadius: "8px",
                        backgroundColor: "var(--status-error-bg)",
                        border: "1px solid rgba(248, 113, 113, 0.38)",
                        color: "var(--status-error)",
                        fontSize: "12px",
                      }}
                    >
                      <AlertCircle size={15} style={{ flexShrink: 0 }} />
                      <span>{importSheetError}</span>
                    </div>
                  )}

                  <div
                    style={{
                      display: "flex",
                      justifyContent: "flex-end",
                      gap: "8px",
                      paddingTop: "6px",
                    }}
                  >
                    <button
                      type="button"
                      className="btn-warm-outlined"
                      style={{ fontSize: "12.5px", padding: "7px 14px" }}
                      onClick={() => setShowImportSheetModal(false)}
                      disabled={connectingSheetGoogle}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn-primary-indigo"
                      style={{
                        fontSize: "12.5px",
                        padding: "7px 16px",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "8px",
                        backgroundColor: "#059669",
                        borderColor: "#047857",
                      }}
                      onClick={handleConnectGoogleForSheets}
                      disabled={connectingSheetGoogle}
                    >
                      {connectingSheetGoogle ? (
                        <>
                          <Loader2 size={14} className="spin" />
                          <span>Redirecting to Google...</span>
                        </>
                      ) : (
                        <>
                          <Link2 size={14} />
                          <span>Connect Google Account</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <p
                    style={{
                      margin: 0,
                      fontSize: "12px",
                      color: "var(--text-secondary)",
                      lineHeight: 1.45,
                    }}
                  >
                    Connect a Google Sheet into this workspace. Imported sheets
                    create relational PostgreSQL tables for ultra-fast queries,
                    and any confirmed updates in the workspace automatically
                    write back to the live Google Sheet in real time.
                  </p>

                  {syncedSheets.length >= 5 && !isReSyncingExistingSheet && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        padding: "8px 12px",
                        borderRadius: "8px",
                        backgroundColor: "var(--status-warning-bg)",
                        border: "1px solid rgba(251, 191, 36, 0.38)",
                        color: "var(--status-warning)",
                        fontSize: "11.5px",
                      }}
                    >
                      <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                      <span>
                        <strong>Sheet Limit Reached:</strong> This workspace has
                        reached the maximum cap of 5 active Google Sheets.
                        Select an already synced sheet to re-sync, or remove one
                        first.
                      </span>
                    </div>
                  )}

                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      padding: "6px 10px",
                      borderRadius: "8px",
                      backgroundColor: "var(--accent-lavender-bg)",
                      border: "1px solid var(--accent-lavender-border)",
                      fontSize: "11px",
                      color: "var(--text-secondary)",
                    }}
                  >
                    <Info
                      size={13}
                      color="var(--primary-indigo)"
                      style={{ flexShrink: 0 }}
                    />
                    <span>
                      <strong>Safety limits:</strong> Max 2 MB, 2,000 rows, 40
                      columns per sheet.
                    </span>
                  </div>

                  {sheetsListLoading ? (
                    <div
                      style={{
                        padding: "20px",
                        textAlign: "center",
                        fontSize: "12.5px",
                        color: "var(--text-secondary)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: "8px",
                      }}
                    >
                      <Loader2 size={15} className="spin" />
                      <span>Discovering spreadsheets from Google Drive...</span>
                    </div>
                  ) : googleSpreadsheetsList.length > 0 ? (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "4px",
                      }}
                    >
                      <label
                        style={{
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "var(--text-primary)",
                        }}
                      >
                        Select from your Google Drive:
                      </label>
                      <select
                        className="form-input"
                        value={selectedSpreadsheetId}
                        onChange={(e) => {
                          setSelectedSpreadsheetId(e.target.value);
                          setCustomSpreadsheetInput("");
                        }}
                        style={{ fontSize: "12.5px", padding: "7px 10px" }}
                      >
                        {googleSpreadsheetsList.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}{" "}
                            {f.modifiedTime
                              ? `(Updated ${new Date(f.modifiedTime).toLocaleDateString()})`
                              : ""}
                          </option>
                        ))}
                      </select>
                    </div>
                  ) : null}

                  <form
                    onSubmit={handleImportGoogleSheetSubmit}
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "10px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "4px",
                      }}
                    >
                      <label
                        style={{
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "var(--text-primary)",
                        }}
                      >
                        Or enter Spreadsheet URL / ID:
                      </label>
                      <input
                        type="text"
                        className="form-input"
                        placeholder="https://docs.google.com/spreadsheets/d/1BxiMVs.../edit"
                        value={customSpreadsheetInput}
                        onChange={(e) =>
                          setCustomSpreadsheetInput(e.target.value)
                        }
                        style={{ fontSize: "12.5px", padding: "7px 10px" }}
                      />
                    </div>

                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns: "1fr 1fr",
                        gap: "10px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "4px",
                        }}
                      >
                        <label
                          style={{
                            fontSize: "12px",
                            fontWeight: 600,
                            color: "var(--text-primary)",
                          }}
                        >
                          Sheet Tab Name:
                        </label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="e.g. Sheet1"
                          value={sheetTabNameInput}
                          onChange={(e) => setSheetTabNameInput(e.target.value)}
                          style={{ fontSize: "12.5px", padding: "7px 10px" }}
                        />
                      </div>

                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "4px",
                        }}
                      >
                        <label
                          style={{
                            fontSize: "12px",
                            fontWeight: 600,
                            color: "var(--text-primary)",
                          }}
                        >
                          Entity Name (Optional):
                        </label>
                        <input
                          type="text"
                          className="form-input"
                          placeholder="e.g. wholesale_inventory"
                          value={customEntityInput}
                          onChange={(e) => setCustomEntityInput(e.target.value)}
                          style={{ fontSize: "12.5px", padding: "7px 10px" }}
                        />
                      </div>
                    </div>

                    {importSheetError && (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "8px",
                          padding: "8px 12px",
                          borderRadius: "8px",
                          backgroundColor: "var(--status-error-bg)",
                          border: "1px solid rgba(248, 113, 113, 0.38)",
                          color: "var(--status-error)",
                          fontSize: "12px",
                        }}
                      >
                        <AlertCircle size={15} style={{ flexShrink: 0 }} />
                        <span>{importSheetError}</span>
                      </div>
                    )}

                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "flex-end",
                        gap: "8px",
                        marginTop: "8px",
                        paddingTop: "12px",
                        borderTop: "1px solid var(--border-warm)",
                      }}
                    >
                      <button
                        type="button"
                        className="btn-warm-outlined"
                        style={{ fontSize: "12.5px", padding: "7px 14px" }}
                        onClick={() => setShowImportSheetModal(false)}
                        disabled={importingSheet}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="btn-primary-indigo"
                        style={{
                          fontSize: "12.5px",
                          padding: "7px 16px",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          backgroundColor: "#059669",
                          borderColor: "#047857",
                        }}
                        disabled={
                          importingSheet ||
                          (syncedSheets.length >= 5 &&
                            !isReSyncingExistingSheet) ||
                          (!selectedSpreadsheetId &&
                            !customSpreadsheetInput.trim())
                        }
                      >
                        {importingSheet ? (
                          <>
                            <Loader2 size={13} className="spin" />
                            <span>Connecting &amp; Ingesting...</span>
                          </>
                        ) : (
                          <>
                            <ExternalLink size={14} />
                            <span>Import &amp; Connect Sync</span>
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                </>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mobile Chat Pop-up Modal (Opened via Floating Action Button) */}
      <AnimatePresence>
        {showMobileCopilotModal && (
          <motion.div
            className="modal-backdrop mobile-copilot-modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={() => setShowMobileCopilotModal(false)}
            style={{ zIndex: 1200, padding: "12px", alignItems: "flex-end" }}
          >
            <motion.div
              className="modal-card mobile-copilot-modal-card"
              initial={{ opacity: 0, y: 40, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 40, scale: 0.96 }}
              transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
              onClick={(e) => e.stopPropagation()}
              style={{
                width: "100%",
                maxWidth: "540px",
                height: "82dvh",
                maxHeight: "88dvh",
                padding: "10px",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                overflow: "hidden",
                borderRadius: "16px",
                backgroundColor: "var(--bg-panel)",
                border: "1px solid var(--border-warm)",
                boxShadow: "var(--shadow-modal)",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "2px 4px 8px 4px",
                  borderBottom: "1px solid var(--border-subtle)",
                  gap: "8px",
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  {activeEntity && (
                    <span
                      style={{
                        padding: "2px 7px",
                        borderRadius: "999px",
                        fontSize: "10px",
                        fontWeight: 700,
                        backgroundColor: "var(--accent-lavender-bg)",
                        border: "1px solid var(--accent-lavender-border)",
                        color: "var(--primary-indigo-text)",
                        textTransform: "uppercase",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        maxWidth: "135px",
                      }}
                    >
                      {activeDisplayName || activeEntity}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="icon-action-btn"
                  onClick={() => setShowMobileCopilotModal(false)}
                  aria-label="Close AI chat popup"
                  style={{ flexShrink: 0 }}
                >
                  <X size={17} />
                </button>
              </div>
              <div
                style={{
                  flex: 1,
                  minHeight: 0,
                  display: "flex",
                  flexDirection: "column",
                  overflow: "hidden",
                }}
              >
                <SocraticOperationsWorkbench
                  activeEntity={activeEntity}
                  activeDisplayName={activeDisplayName}
                  workflowStatus={b2bWorkflow.workflowStatus}
                  executingStep={b2bWorkflow.executingStep}
                  workflowError={b2bWorkflow.workflowError}
                  conversationHistory={b2bWorkflow.conversationHistory}
                  workingSet={b2bWorkflow.workingSet}
                  onClearWorkingSet={b2bWorkflow.clearWorkingSet}
                  onSelectSourcesAndRerun={b2bWorkflow.selectSourcesAndRerun}
                  activeRulesCount={activeRulesCount}
                  onOpenRulesDrawer={() => setIsRulesDrawerOpen(true)}
                  isBusy={isBusy}
                  nlPrompt={nlPrompt}
                  onPromptChange={(prompt) =>
                    dispatch(setSheetNlPrompt(prompt))
                  }
                  samplePrompts={samplePrompts}
                  onExecuteOperation={b2bWorkflow.handleExecuteOperation}
                  onDismissError={b2bWorkflow.handleDismissError}
                  onResetWorkflow={b2bWorkflow.handleResetWorkflow}
                />
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mobile Floating Animated Copilot Chat Pop-up Button (Hidden when popup or Inquiry Drawer is open) */}
      <AnimatePresence>
        {!showMobileCopilotModal && !isInquiryDrawerOpen && (
          <motion.button
            type="button"
            className="mobile-copilot-fab"
            onClick={() => setShowMobileCopilotModal(true)}
            aria-label="Open B2B Operations Copilot chat popup"
            title="Open AI Copilot Chat"
            initial={{ opacity: 0, scale: 0.75, y: 16 }}
            animate={{ opacity: 1, scale: 1, y: [0, -5, 0] }}
            exit={{ opacity: 0, scale: 0.75, y: 16 }}
            transition={{
              opacity: { duration: 0.2 },
              scale: { duration: 0.2 },
              y: { duration: 2.2, repeat: Infinity, ease: "easeInOut" },
            }}
            whileTap={{ scale: 0.92 }}
          >
            <span className="mobile-copilot-fab-pulse" aria-hidden="true" />
            <MessageSquare
              size={20}
              strokeWidth={2.2}
              style={{ position: "relative", zIndex: 2 }}
            />
            <Sparkles
              size={11}
              style={{
                position: "absolute",
                top: 8,
                right: 8,
                zIndex: 2,
                color: "#fde68a",
              }}
            />
          </motion.button>
        )}
      </AnimatePresence>
      {/* Workspace Rules Slide-Over Drawer */}
      <WorkspaceRulesDrawer
        isOpen={isRulesDrawerOpen}
        workspaceId={activeBusinessId}
        rules={workspaceRules}
        documents={enrichedDocuments}
        isLoading={isLoadingRules}
        onClose={() => setIsRulesDrawerOpen(false)}
        onRulesChanged={async () => {
          await loadWorkspaceRules(activeBusinessId);
          await loadDocuments(activeBusinessId, { forceRefresh: true });
        }}
      />
    </motion.div>
  );
}
