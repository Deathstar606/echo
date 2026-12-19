import React, { useRef, useState, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  FileSpreadsheet,
  FileText,
  Upload,
  PlusCircle,
  Layers,
  Database,
  CheckCircle2,
  AlertCircle,
  FileUp,
  ExternalLink,
  Loader2,
  X,
  FileCheck,
  Link2,
  Trash2,
  ChevronDown,
  Search,
  Eye,
  EyeOff,
  ScrollText,
} from 'lucide-react';
import type { WorkspaceDocument } from '../../../shared/types/contracts';
import {
  listGoogleDocsApi,
  importGoogleDocApi,
  getGoogleAuthStatusApi,
  getGoogleAuthUrlApi,
  type GoogleDriveFile,
  type DocumentInspectionChunk,
} from '../services/api';
import { evictCachedDocumentChunks } from '../services/workspaceContextCache';
import { getActiveBusinessId, getLoggedInUser, isDemoUserAccount } from '../config/constants';

interface KnowledgeSourceBarProps {
  activeBusinessId?: string;
  activeEntity: string;
  activeDisplayName: string;
  activeFileName: string;
  tableList: Array<{ entity: string; displayName: string; rowCount: number }>;
  onSelectTable: (entity: string) => void;
  onRemoveTable?: (entity: string) => Promise<void> | void;
  onUploadCsv: (file: File) => void;
  onOpenAddRow: () => void;
  onOpenImportGoogleSheet: () => void;
  onRefreshTable: () => void;
  documents: WorkspaceDocument[];
  onUploadDocument: (file: File) => void;
  onSelectDocument?: (doc: WorkspaceDocument) => void;
  onRemoveDocument?: (doc: WorkspaceDocument) => Promise<void> | void;
  selectedDocumentId?: string | null;
  selectedDocumentName?: string | null;
  selectedDocChunks?: DocumentInspectionChunk[];
  isLoadingDocChunks?: boolean;
  onSelectDocChunk?: (chunk: DocumentInspectionChunk) => void;
  onSourceActivated?: () => void;
  onLoadDemoScenario?: () => void;
  isSeedingDemo?: boolean;
  isUploadingDoc: boolean;
  isBusy: boolean;
  onRefreshDocuments?: () => void;
  syncedTables?: Array<{ entity: string; google_spreadsheet_id?: string; last_synced_at?: string }>;
  selectedTables?: string[];
  selectedDocIds?: string[];
  onToggleTableSelection?: (entity: string) => void;
  onToggleDocSelection?: (docId: string) => void;
  onSelectAllSources?: () => void;
  onClearAllSources?: () => void;
  onToggleDocumentActive?: (doc: WorkspaceDocument, nextActive: boolean) => Promise<void> | void;
  togglingDocId?: string | null;
  ruleDocIds?: Set<string>;
  activeRulesCount?: number;
  onOpenRulesDrawer?: () => void;
}

function extractGoogleDocId(input: string): string {
  const match = input.match(/\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  return input.trim();
}

export default function KnowledgeSourceBar({
  activeBusinessId: activeBusinessIdProp,
  activeEntity,
  activeDisplayName,
  tableList,
  onSelectTable,
  onRemoveTable,
  onUploadCsv,
  onOpenAddRow,
  onOpenImportGoogleSheet,
  documents,
  onUploadDocument,
  onSelectDocument,
  onRemoveDocument,
  selectedDocumentId,
  selectedDocumentName,
  selectedDocChunks = [],
  isLoadingDocChunks = false,
  onSelectDocChunk,
  onSourceActivated,
  isUploadingDoc,
  isBusy,
  onRefreshDocuments,
  syncedTables = [],
  selectedTables = [],
  selectedDocIds = [],
  onToggleTableSelection,
  onToggleDocSelection,
  onSelectAllSources,
  onClearAllSources,
  onToggleDocumentActive,
  togglingDocId = null,
  ruleDocIds,
  activeRulesCount = 0,
  onOpenRulesDrawer,
}: KnowledgeSourceBarProps): React.ReactElement {
  const csvInputRef = useRef<HTMLInputElement>(null);
  const docInputRef = useRef<HTMLInputElement>(null);
  const resolvedBusinessId = activeBusinessIdProp || getActiveBusinessId();

  // Google Doc Import Modal State
  const [showGoogleDocModal, setShowGoogleDocModal] = useState(false);
  const [googleDocsList, setGoogleDocsList] = useState<GoogleDriveFile[]>([]);
  const [selectedDocId, setSelectedDocId] = useState('');
  const [customDocInput, setCustomDocInput] = useState('');
  const [docsLoading, setDocsLoading] = useState(false);
  const [checkingDocGoogleAuth, setCheckingDocGoogleAuth] = useState(false);
  const [isDocGoogleConnected, setIsDocGoogleConnected] = useState(false);
  const [connectingDocGoogle, setConnectingDocGoogle] = useState(false);
  const [importingDoc, setImportingDoc] = useState(false);
  const [docImportError, setDocImportError] = useState<string | null>(null);
  const [docImportSuccess, setDocImportSuccess] = useState<string | null>(null);

  const [pendingRemoval, setPendingRemoval] = useState<
    | { kind: 'table'; entity: string; label: string; rowCount: number }
    | { kind: 'doc'; doc: WorkspaceDocument; label: string; chunkCount: number }
    | null
  >(null);
  const [isRemovingSource, setIsRemovingSource] = useState(false);
  const [removeSourceError, setRemoveSourceError] = useState<string | null>(null);
  const [sourceSearchQuery, setSourceSearchQuery] = useState('');
  const [tablesExpanded, setTablesExpanded] = useState(true);
  const [docsExpanded, setDocsExpanded] = useState(true);

  // Reset modals cleanly whenever active workspace changes
  useEffect(() => {
    setShowGoogleDocModal(false);
    setGoogleDocsList([]);
    setSelectedDocId('');
    setCustomDocInput('');
    setDocImportError(null);
    setDocImportSuccess(null);
    setPendingRemoval(null);
    setRemoveSourceError(null);
    setSourceSearchQuery('');
  }, [resolvedBusinessId]);

  const hasActiveDocument = Boolean(selectedDocumentId || selectedDocumentName);

  const syncedTableMap = React.useMemo(() => {
    const map = new Map<string, { google_spreadsheet_id?: string; last_synced_at?: string }>();
    for (const s of syncedTables) {
      if (s.entity) {
        map.set(s.entity.toLowerCase(), s);
      }
    }
    return map;
  }, [syncedTables]);

  const policyDocuments = React.useMemo(() => {
    const sheetMimes = new Set([
      'application/vnd.google-apps.spreadsheet',
      'text/csv',
      'application/csv',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ]);
    return documents.filter((doc) => {
      const mime = String((doc as any).mime_type || '').trim().toLowerCase();
      if (sheetMimes.has(mime)) return false;
      const fname = String(doc.filename || '').trim().toLowerCase();
      return !fname.endsWith('.csv');
    });
  }, [documents]);

  const filteredTableList = useMemo(() => {
    const q = sourceSearchQuery.trim().toLowerCase();
    if (!q) return tableList;
    return tableList.filter(
      (t) =>
        t.displayName.toLowerCase().includes(q) || t.entity.toLowerCase().includes(q)
    );
  }, [tableList, sourceSearchQuery]);

  const filteredDocuments = useMemo(() => {
    const q = sourceSearchQuery.trim().toLowerCase();
    if (!q) return policyDocuments;
    return policyDocuments.filter((doc) =>
      String(doc.filename || '').toLowerCase().includes(q)
    );
  }, [policyDocuments, sourceSearchQuery]);

  const selectedTableSet = useMemo(() => new Set(selectedTables), [selectedTables]);
  const selectedDocSet = useMemo(() => new Set(selectedDocIds), [selectedDocIds]);
  const selectedTablesCount = useMemo(
    () => tableList.filter((t) => selectedTableSet.has(t.entity)).length,
    [tableList, selectedTableSet]
  );
  const selectedDocsCount = useMemo(
    () =>
      policyDocuments.filter((doc) => {
        if (!doc.doc_id || doc.is_active === false) return false;
        const isRuleDoc = Boolean(doc.is_rule || ruleDocIds?.has(doc.doc_id));
        if (isRuleDoc) return false;
        return selectedDocSet.has(doc.doc_id);
      }).length,
    [policyDocuments, selectedDocSet, ruleDocIds]
  );

  const handleOpenGoogleDocModal = async () => {
    setShowGoogleDocModal(true);
    setDocImportError(null);
    setDocImportSuccess(null);
    setGoogleDocsList([]);

    const currentUser = getLoggedInUser();
    if (isDemoUserAccount(currentUser)) {
      setIsDocGoogleConnected(false);
      setCheckingDocGoogleAuth(false);
      return;
    }
    const statusTarget = currentUser?.id || resolvedBusinessId;

    setCheckingDocGoogleAuth(true);
    setIsDocGoogleConnected(false);
    try {
      const authStatus = await getGoogleAuthStatusApi(statusTarget);
      if (!authStatus?.connected) {
        setIsDocGoogleConnected(false);
        return;
      }

      setIsDocGoogleConnected(true);
      setDocsLoading(true);
      try {
        const files = await listGoogleDocsApi(resolvedBusinessId);
        setGoogleDocsList(files);
        if (files.length > 0) {
          setSelectedDocId((prev) =>
            prev && files.some((f) => f.id === prev) ? prev : files[0].id
          );
        }
      } catch {
        // Graceful fallback: Drive listing is optional. User can paste Doc URL/ID directly.
        setGoogleDocsList([]);
      } finally {
        setDocsLoading(false);
      }
    } catch {
      setIsDocGoogleConnected(false);
    } finally {
      setCheckingDocGoogleAuth(false);
    }
  };

  const handleConnectGoogleForDocs = async () => {
    const currentUser = getLoggedInUser();
    const isDemo = isDemoUserAccount(currentUser);
    setConnectingDocGoogle(true);
    setDocImportError(null);
    try {
      const url = !isDemo && currentUser?.id
        ? await getGoogleAuthUrlApi(currentUser.id, {
            mode: 'link',
            userId: currentUser.id,
            workspaceId: resolvedBusinessId,
            tab: 'sheets',
          })
        : await getGoogleAuthUrlApi('');
      window.location.href = url;
    } catch (err: any) {
      setDocImportError(err?.message || 'Failed to initiate Google account connection.');
      setConnectingDocGoogle(false);
    }
  };

  const handleImportGoogleDoc = async () => {
    const targetId = extractGoogleDocId(customDocInput.trim() || selectedDocId);
    if (!targetId) {
      setDocImportError('Please select a Google Doc or enter a valid Document ID or URL.');
      return;
    }

    setImportingDoc(true);
    setDocImportError(null);
    try {
      const res = await importGoogleDocApi(targetId, resolvedBusinessId);
      if (res?.doc_id) evictCachedDocumentChunks(resolvedBusinessId, res.doc_id);
      if (res?.filename) evictCachedDocumentChunks(resolvedBusinessId, res.filename);
      setDocImportSuccess(
        `Successfully imported "${res.filename}" (${res.page_count} page(s), ${res.chunk_count} chunk(s)).`
      );
      if (onRefreshDocuments) {
        onRefreshDocuments();
      }
      setTimeout(() => {
        setShowGoogleDocModal(false);
        setDocImportSuccess(null);
      }, 1500);
    } catch (err: any) {
      if (err?.status === 401 || /no google workspace account/i.test(err?.message || '')) {
        setIsDocGoogleConnected(false);
      }
      setDocImportError(err?.message || 'Failed to import and index Google Doc.');
    } finally {
      setImportingDoc(false);
    }
  };

  const handleCsvChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUploadCsv(file);
      e.target.value = '';
    }
  };

  const handleDocChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUploadDocument(file);
      e.target.value = '';
    }
  };

  return (
    <aside className="nlm-sources-panel" aria-label="Workspace Sources">
      {/* NotebookLM-Style Panel Header */}
      <div className="nlm-panel-header">
        <div className="nlm-panel-title-group">
          <span className="nlm-panel-icon is-indigo" aria-hidden="true">
            <Layers size={14} />
          </span>
          <span className="nlm-panel-title">Sources</span>
          <span className="nlm-panel-count-pill">
            {tableList.length + policyDocuments.length}
          </span>
        </div>
        {onOpenRulesDrawer ? (
          <button
            type="button"
            className="nlm-rules-trigger-btn"
            onClick={onOpenRulesDrawer}
            title="Manage Workspace Rules"
          >
            <ScrollText size={12} />
            <span>Rules ({activeRulesCount} active)</span>
          </button>
        ) : (
          <span className="nlm-panel-submeta">
            {tableList.length} Table{tableList.length === 1 ? '' : 's'} · {policyDocuments.length} Doc{policyDocuments.length === 1 ? '' : 's'}
          </span>
        )}
      </div>

      {/* NotebookLM Source Selection Summary Bar */}
      {(onToggleTableSelection || onToggleDocSelection || onSelectAllSources || onClearAllSources) && (
        <div className="nlm-selection-bar" aria-label="AI context source selection summary">
          <span className="nlm-selection-summary">
            {selectedTablesCount} Table{selectedTablesCount === 1 ? '' : 's'} · {selectedDocsCount} Doc{selectedDocsCount === 1 ? '' : 's'} selected
          </span>
          <div className="nlm-selection-actions">
            {onSelectAllSources && (
              <button
                type="button"
                className="nlm-selection-action-btn"
                onClick={onSelectAllSources}
                disabled={isBusy}
              >
                Select All
              </button>
            )}
            {onClearAllSources && (
              <button
                type="button"
                className="nlm-selection-action-btn"
                onClick={onClearAllSources}
                disabled={isBusy || (selectedTablesCount === 0 && selectedDocsCount === 0)}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      )}

      {/* Quick Filter Input */}
      <div className="nlm-sources-search-wrap">
        <div className="nlm-sources-search-box">
          <Search size={13} className="nlm-sources-search-icon" />
          <input
            type="text"
            className="nlm-sources-search-input"
            value={sourceSearchQuery}
            onChange={(e) => setSourceSearchQuery(e.target.value)}
            placeholder="Filter tables & documents..."
            aria-label="Filter tables and documents"
          />
          {sourceSearchQuery && (
            <button
              type="button"
              className="nlm-sources-search-clear"
              onClick={() => setSourceSearchQuery('')}
              aria-label="Clear source filter"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Vertical Categories: Tables & Documents */}
      <div className="nlm-sources-body">
        {/* Category 1: Tables */}
        <section className="nlm-source-category" aria-label="Tables">
          <button
            type="button"
            className="nlm-category-header-btn"
            onClick={() => setTablesExpanded((prev) => !prev)}
            aria-expanded={tablesExpanded}
          >
            <div className="nlm-category-title-left">
              <span className="ksb-pane-dot is-indigo" aria-hidden="true">
                <Database size={12} />
              </span>
              <span>Tables</span>
              <span className="nlm-category-count">{tableList.length}</span>
            </div>
            <ChevronDown
              size={14}
              className={`nlm-category-chevron ${tablesExpanded ? 'is-open' : ''}`}
            />
          </button>

          {tablesExpanded && (
            <div className="nlm-category-content">
              <div className="nlm-category-actions">
                <input
                  ref={csvInputRef}
                  type="file"
                  accept=".csv"
                  style={{ display: 'none' }}
                  onChange={handleCsvChange}
                />
                <button
                  type="button"
                  className="nlm-mini-action-btn"
                  onClick={() => csvInputRef.current?.click()}
                  disabled={isBusy}
                  title="Upload CSV to replace or create table"
                >
                  <Upload size={11} />
                  <span>Upload CSV</span>
                </button>
                <button
                  type="button"
                  className="nlm-mini-action-btn is-emerald"
                  onClick={onOpenImportGoogleSheet}
                  disabled={isBusy}
                  title="Import and 2-way sync a Google Sheet into this workspace"
                >
                  <ExternalLink size={11} />
                  <span>Import Sheet</span>
                </button>
                <button
                  type="button"
                  className="nlm-mini-action-btn is-indigo"
                  onClick={onOpenAddRow}
                  disabled={isBusy || !activeEntity}
                  title={
                    activeEntity
                      ? 'Add new row to active table'
                      : 'Upload or select a CSV table first'
                  }
                >
                  <PlusCircle size={11} />
                  <span>Row</span>
                </button>
              </div>

              <div className="nlm-source-list">
                {filteredTableList.length === 0 ? (
                  <div className="nlm-source-empty">
                    {tableList.length === 0
                      ? 'No tables yet. Upload a CSV or import a Google Sheet.'
                      : 'No tables match your filter.'}
                  </div>
                ) : (
                  filteredTableList.map((t) => {
                    const isActive =
                      !hasActiveDocument &&
                      Boolean(activeEntity) &&
                      t.entity.toLowerCase() === activeEntity.toLowerCase();
                    const isSynced = syncedTableMap.has(t.entity.toLowerCase());
                    const isTableChecked = selectedTableSet.has(t.entity);
                    return (
                      <div
                        key={t.entity}
                        className={`nlm-source-row is-table ${isActive ? 'is-active' : ''} ${
                          onToggleTableSelection
                            ? isTableChecked
                              ? 'is-selected-source'
                              : 'is-unselected-source'
                            : ''
                        }`}
                      >
                        {onToggleTableSelection && (
                          <input
                            type="checkbox"
                            className="nlm-source-checkbox"
                            checked={isTableChecked}
                            disabled={isBusy}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => onToggleTableSelection(t.entity)}
                            aria-label={`Include table ${t.displayName} in AI context`}
                            title={
                              isTableChecked
                                ? `Exclude "${t.displayName}" from AI context`
                                : `Include "${t.displayName}" in AI context`
                            }
                          />
                        )}
                        <button
                          type="button"
                          className="nlm-source-row-btn"
                          onClick={() => {
                            onSelectTable(t.entity);
                            onSourceActivated?.();
                          }}
                          title={`Open table "${t.displayName}" (${t.rowCount} rows)${isSynced ? ' [Synced with Google Sheets]' : ''}`}
                        >
                          <span className="nlm-source-row-icon">
                            <FileSpreadsheet size={14} />
                          </span>
                          <span className="nlm-source-row-main">
                            <span className="nlm-source-row-name">{t.displayName}</span>
                            <span className="nlm-source-row-meta">
                              {t.rowCount} row{t.rowCount === 1 ? '' : 's'}
                              {isSynced ? ' · Sheets Sync' : ''}
                            </span>
                          </span>
                        </button>
                        {onRemoveTable && (
                          <button
                            type="button"
                            className={`ksb-pill-remove-btn ${isActive ? 'is-active' : ''}`}
                            disabled={isBusy || isRemovingSource}
                            onClick={() => {
                              setRemoveSourceError(null);
                              setPendingRemoval({
                                kind: 'table',
                                entity: t.entity,
                                label: t.displayName || t.entity,
                                rowCount: t.rowCount,
                              });
                            }}
                            title={`Remove "${t.displayName}" from workspace database`}
                            aria-label={`Remove sheet ${t.displayName}`}
                          >
                            <Trash2 size={11.5} />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </section>

        {/* Category 2: Documents */}
        <section className="nlm-source-category" aria-label="Documents">
          <button
            type="button"
            className="nlm-category-header-btn"
            onClick={() => setDocsExpanded((prev) => !prev)}
            aria-expanded={docsExpanded}
          >
            <div className="nlm-category-title-left">
              <span className="ksb-pane-dot is-blue" aria-hidden="true">
                <FileText size={12} />
              </span>
              <span>Documents</span>
              <span className="nlm-category-count">{policyDocuments.length}</span>
            </div>
            <ChevronDown
              size={14}
              className={`nlm-category-chevron ${docsExpanded ? 'is-open' : ''}`}
            />
          </button>

          {docsExpanded && (
            <div className="nlm-category-content">
              <div className="nlm-category-actions">
                <input
                  ref={docInputRef}
                  type="file"
                  accept=".pdf,.md,.markdown,.txt"
                  style={{ display: 'none' }}
                  onChange={handleDocChange}
                />
                <button
                  type="button"
                  className="nlm-mini-action-btn"
                  onClick={() => docInputRef.current?.click()}
                  disabled={isUploadingDoc || isBusy}
                  title="Upload an unstructured business document (.pdf, .md, .txt)"
                >
                  <FileUp size={11} />
                  <span>{isUploadingDoc ? 'Ingesting...' : 'Upload Doc'}</span>
                </button>
                <button
                  type="button"
                  className="nlm-mini-action-btn is-blue"
                  onClick={handleOpenGoogleDocModal}
                  disabled={isBusy}
                  title="Import and index a document from Google Docs"
                >
                  <ExternalLink size={11} />
                  <span>Import Doc</span>
                </button>
              </div>

              <div className="nlm-source-list">
                {filteredDocuments.length === 0 ? (
                  <div className="nlm-source-empty">
                    {policyDocuments.length === 0
                      ? 'No documents yet. Upload a PDF/MD or import a Google Doc.'
                      : 'No documents match your filter.'}
                  </div>
                ) : (
                  filteredDocuments.map((doc) => {
                    const isGDoc =
                      doc.filename.endsWith('.gdoc') ||
                      (doc as any).mime_type === 'application/vnd.google-apps.document';
                    const isDocActive = Boolean(
                      (selectedDocumentId && doc.doc_id === selectedDocumentId) ||
                        (selectedDocumentName &&
                          doc.filename.toLowerCase() === selectedDocumentName.toLowerCase())
                    );
                    const isMuted = doc.is_active === false;
                    const isRuleDoc = Boolean(
                      doc.is_rule || (doc.doc_id && ruleDocIds?.has(doc.doc_id))
                    );
                    const isDocChecked = Boolean(
                      !isMuted && !isRuleDoc && doc.doc_id && selectedDocSet.has(doc.doc_id)
                    );
                    const isTogglingThis = Boolean(doc.doc_id && togglingDocId === doc.doc_id);
                    return (
                      <div
                        key={doc.doc_id || doc.filename}
                        className={`nlm-source-row is-doc ${isDocActive ? 'is-active' : ''} ${
                          isMuted ? 'is-muted' : ''
                        } ${
                          onToggleDocSelection && !isMuted && !isRuleDoc
                            ? isDocChecked
                              ? 'is-selected-source'
                              : 'is-unselected-source'
                            : ''
                        }`}
                      >
                        {onToggleDocSelection && doc.doc_id && (
                          <input
                            type="checkbox"
                            className="nlm-source-checkbox"
                            checked={isDocChecked}
                            disabled={isBusy || isMuted || isRuleDoc}
                            onClick={(e) => e.stopPropagation()}
                            onChange={() => onToggleDocSelection(doc.doc_id)}
                            aria-label={`Include document ${doc.filename} in AI context`}
                            title={
                              isMuted
                                ? 'Muted document is excluded from AI context'
                                : isRuleDoc
                                  ? 'Managed as a Workspace Rule'
                                  : isDocChecked
                                    ? `Exclude "${doc.filename}" from AI context`
                                    : `Include "${doc.filename}" in AI context`
                            }
                          />
                        )}
                        <button
                          type="button"
                          className="nlm-source-row-btn"
                          onClick={() => {
                            onSelectDocument?.(doc);
                            onSourceActivated?.();
                          }}
                          title={`View full document "${doc.filename}" (${doc.page_count} page(s), ${doc.chunk_count} chunk(s))${isGDoc ? ' [Google Docs RAG Ingested]' : ''}${isMuted ? ' [Muted]' : ''}${isRuleDoc ? ' [Workspace Rule]' : ''}`}
                        >
                          <span className="nlm-source-row-icon">
                            <FileText size={14} />
                          </span>
                          <span className="nlm-source-row-main">
                            <span className="nlm-source-row-name-wrap">
                              <span className="nlm-source-row-name">{doc.filename}</span>
                              {isRuleDoc && <span className="nlm-rule-badge">Rule</span>}
                            </span>
                            <span className="nlm-source-row-meta">
                              {doc.chunk_count} chunk{doc.chunk_count === 1 ? '' : 's'}
                              {isGDoc ? ' · GDOC' : ''}
                              {isMuted ? ' · Muted' : ''}
                            </span>
                          </span>
                        </button>
                        {onToggleDocumentActive && doc.doc_id && (
                          <button
                            type="button"
                            className={`nlm-doc-active-toggle ${isMuted ? 'is-muted' : 'is-on'}`}
                            disabled={isBusy || isTogglingThis}
                            onClick={(e) => {
                              e.stopPropagation();
                              onToggleDocumentActive(doc, isMuted);
                            }}
                            title={
                              isMuted
                                ? `Re-enable "${doc.filename}" for AI retrieval`
                                : `Mute "${doc.filename}" (exclude from AI retrieval without deleting)`
                            }
                            aria-label={
                              isMuted
                                ? `Activate document ${doc.filename}`
                                : `Mute document ${doc.filename}`
                            }
                          >
                            {isTogglingThis ? (
                              <Loader2 size={10} className="spin" />
                            ) : isMuted ? (
                              <EyeOff size={10} />
                            ) : (
                              <Eye size={10} />
                            )}
                            <span>{isMuted ? 'Muted' : 'Active'}</span>
                          </button>
                        )}
                        {onRemoveDocument && doc.doc_id && (
                          <button
                            type="button"
                            className={`ksb-pill-remove-btn ${isDocActive ? 'is-active' : 'is-doc'}`}
                            disabled={isBusy || isRemovingSource}
                            onClick={() => {
                              setRemoveSourceError(null);
                              setPendingRemoval({
                                kind: 'doc',
                                doc,
                                label: doc.filename,
                                chunkCount: Number(doc.chunk_count || 0),
                              });
                            }}
                            title={`Remove "${doc.filename}" and all indexed chunks`}
                            aria-label={`Remove document ${doc.filename}`}
                          >
                            <Trash2 size={11.5} />
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </section>

        {/* Active Document Indexed Chunks Quick Inspector */}
        {hasActiveDocument && onSelectDocChunk && (
          <section className="nlm-source-chunks-box" aria-label="Selected document chunks">
            <div className="nlm-source-chunks-header">
              <span>Indexed Chunks</span>
              <span className="nlm-category-count">{selectedDocChunks.length}</span>
            </div>
            {isLoadingDocChunks ? (
              <div className="nlm-source-empty" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Loader2 size={12} className="spin" />
                <span>Loading chunks...</span>
              </div>
            ) : selectedDocChunks.length === 0 ? (
              <div className="nlm-source-empty">No chunks indexed for this document.</div>
            ) : (
              <div className="nlm-source-chunks-pills">
                {selectedDocChunks.map((chunk) => (
                  <button
                    key={chunk.id || chunk.chunk_index}
                    type="button"
                    className="nlm-chunk-chip"
                    onClick={() => onSelectDocChunk(chunk)}
                    title={`${chunk.locator}\nClick to inspect chunk`}
                  >
                    <span className="nlm-chunk-chip-idx">#{chunk.chunk_index + 1}</span>
                    <span className="nlm-chunk-chip-loc">{chunk.locator}</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Google Docs Import Modal (Portal to document.body) */}
      {showGoogleDocModal &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            style={{
              position: 'fixed',
              inset: 0,
              backgroundColor: 'rgba(6, 7, 14, 0.72)',
              backdropFilter: 'blur(4px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 9999,
              padding: '16px',
            }}
            onClick={() => setShowGoogleDocModal(false)}
          >
          <div
            style={{
              backgroundColor: 'var(--bg-card)',
              borderRadius: '14px',
              boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
              width: '100%',
              maxWidth: '520px',
              padding: '22px',
              display: 'flex',
              flexDirection: 'column',
              gap: '14px',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                borderBottom: '1px solid var(--border-warm)',
                paddingBottom: '10px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <FileText size={18} color="#2563eb" />
                <h3 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: 'var(--text-primary)' }}>
                  Import Google Doc into Knowledge Base
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setShowGoogleDocModal(false)}
                style={{
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: 'var(--text-secondary)',
                }}
              >
                <X size={18} />
              </button>
            </div>

            {checkingDocGoogleAuth ? (
              <div
                style={{
                  padding: '28px 16px',
                  textAlign: 'center',
                  fontSize: '13px',
                  color: 'var(--text-secondary)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px',
                }}
              >
                <Loader2 size={16} className="spin" />
                <span>Checking Google Workspace account connection...</span>
              </div>
            ) : !isDocGoogleConnected ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <div
                  style={{
                    padding: '14px',
                    borderRadius: '10px',
                    backgroundColor: 'var(--accent-lavender-bg)',
                    border: '1px solid var(--accent-lavender-border)',
                    color: '#1e3a8a',
                    fontSize: '13px',
                    lineHeight: 1.5,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '6px',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 700 }}>
                    <Link2 size={16} color="#2563eb" />
                    <span>Connect Google Account Required</span>
                  </div>
                  <span>
                    You are currently signed in with email and password without a linked Google account. Please connect your Google account first to access and import documents from Google Docs.
                  </span>
                </div>

                {docImportError && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '8px 12px',
                      borderRadius: '8px',
                      backgroundColor: 'var(--status-error-bg)',
                      border: '1px solid rgba(248, 113, 113, 0.38)',
                      color: 'var(--status-error)',
                      fontSize: '12px',
                    }}
                  >
                    <AlertCircle size={15} style={{ flexShrink: 0 }} />
                    <span>{docImportError}</span>
                  </div>
                )}

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                  <button
                    type="button"
                    className="btn-warm-outlined"
                    style={{ fontSize: '12.5px', padding: '7px 14px' }}
                    onClick={() => setShowGoogleDocModal(false)}
                    disabled={connectingDocGoogle}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn-primary-indigo"
                    style={{
                      fontSize: '12.5px',
                      padding: '7px 16px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '8px',
                    }}
                    onClick={handleConnectGoogleForDocs}
                    disabled={connectingDocGoogle}
                  >
                    {connectingDocGoogle ? (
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
                <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                  Select a Google Doc from your connected Google Drive, or paste a Google Docs URL / ID below. The document will be structurally parsed, chunked, and indexed into your RAG knowledge base.
                </p>

                {docsLoading ? (
                  <div
                    style={{
                      padding: '24px',
                      textAlign: 'center',
                      fontSize: '13px',
                      color: 'var(--text-secondary)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: '8px',
                    }}
                  >
                    <Loader2 size={16} className="spin" />
                    <span>Loading your Google Docs...</span>
                  </div>
                ) : googleDocsList.length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)' }}>
                      Choose from your Google Drive:
                    </label>
                    <select
                      value={selectedDocId}
                      onChange={(e) => {
                        setSelectedDocId(e.target.value);
                        setCustomDocInput('');
                      }}
                      style={{
                        padding: '8px 12px',
                        borderRadius: '8px',
                        border: '1px solid var(--border-warm)',
                        fontSize: '13px',
                        backgroundColor: 'var(--bg-card)',
                      }}
                    >
                      {googleDocsList.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name} {f.modifiedTime ? `(Updated ${new Date(f.modifiedTime).toLocaleDateString()})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : null}

                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <label style={{ fontSize: '12px', fontWeight: 600, color: 'var(--text-primary)' }}>
                    Or enter Google Doc URL or ID:
                  </label>
                  <input
                    type="text"
                    placeholder="https://docs.google.com/document/d/1BxiMVs.../edit"
                    value={customDocInput}
                    onChange={(e) => setCustomDocInput(e.target.value)}
                    style={{
                      padding: '8px 12px',
                      borderRadius: '8px',
                      border: '1px solid var(--border-warm)',
                      fontSize: '13px',
                    }}
                  />
                </div>

                {docImportError && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '8px 12px',
                      borderRadius: '8px',
                      backgroundColor: 'var(--status-error-bg)',
                      border: '1px solid rgba(248, 113, 113, 0.38)',
                      color: 'var(--status-error)',
                      fontSize: '12px',
                    }}
                  >
                    <AlertCircle size={15} style={{ flexShrink: 0 }} />
                    <span>{docImportError}</span>
                  </div>
                )}

                {docImportSuccess && (
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      padding: '8px 12px',
                      borderRadius: '8px',
                      backgroundColor: 'var(--status-success-bg)',
                      border: '1px solid rgba(52, 211, 153, 0.35)',
                      color: 'var(--status-success)',
                      fontSize: '12px',
                    }}
                  >
                    <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
                    <span>{docImportSuccess}</span>
                  </div>
                )}

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'flex-end',
                    gap: '8px',
                    marginTop: '6px',
                  }}
                >
                  <button
                    type="button"
                    className="btn-warm-outlined"
                    style={{ fontSize: '12.5px', padding: '6px 14px' }}
                    onClick={() => setShowGoogleDocModal(false)}
                    disabled={importingDoc}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn-primary-indigo"
                    style={{
                      fontSize: '12.5px',
                      padding: '6px 16px',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '6px',
                    }}
                    onClick={handleImportGoogleDoc}
                    disabled={importingDoc || (!selectedDocId && !customDocInput.trim())}
                  >
                    {importingDoc ? (
                      <>
                        <Loader2 size={14} className="spin" />
                        <span>Parsing &amp; Ingesting...</span>
                      </>
                    ) : (
                      <>
                        <FileCheck size={14} />
                        <span>Import to RAG</span>
                      </>
                    )}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>,
          document.body
        )}

      {/* Remove Knowledge Source Confirmation Modal (Portal to document.body) */}
      {pendingRemoval &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="modal-backdrop"
            style={{ zIndex: 9999 }}
            onClick={() => {
              if (!isRemovingSource) setPendingRemoval(null);
            }}
          >
          <div
            className="modal-card liquid-glass-modal"
            style={{ maxWidth: '450px', gap: '14px', borderRadius: '16px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <div
                  style={{
                    width: 34,
                    height: 34,
                    borderRadius: '10px',
                    backgroundColor: 'var(--status-error-bg)',
                    color: '#dc2626',
                    border: '1px solid rgba(248, 113, 113, 0.38)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <Trash2 size={16} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 700, color: 'var(--text-primary)' }}>
                    {pendingRemoval.kind === 'table'
                      ? 'Remove Sheet From Workspace'
                      : 'Remove Document & Chunks'}
                  </h3>
                  <p style={{ margin: 0, fontSize: '12px', color: 'var(--text-secondary)' }}>
                    Permanent cleanup for this workspace context
                  </p>
                </div>
              </div>
              <button
                type="button"
                className="icon-action-btn"
                disabled={isRemovingSource}
                onClick={() => setPendingRemoval(null)}
                aria-label="Close removal dialog"
              >
                <X size={16} />
              </button>
            </div>

            <div
              style={{
                padding: '11px 13px',
                borderRadius: '10px',
                backgroundColor: 'var(--bg-subtle-warm)',
                border: '1px solid var(--border-warm)',
                fontSize: '12.5px',
                lineHeight: 1.5,
                color: 'var(--text-secondary)',
              }}
            >
              {pendingRemoval.kind === 'table' ? (
                <>
                  This will remove sheet <strong>{pendingRemoval.label}</strong> (
                  <strong>{pendingRemoval.rowCount}</strong> database row(s)), its workspace table
                  metadata, and any Google Sheet sync entry for this workspace.
                </>
              ) : (
                <>
                  This will remove <strong>{pendingRemoval.label}</strong> from workspace documents
                  and delete all <strong>{pendingRemoval.chunkCount}</strong> indexed document
                  chunk(s) belonging to it.
                </>
              )}
            </div>

            {removeSourceError && (
              <div className="alert-banner error" style={{ fontSize: '12px' }}>
                <AlertCircle size={14} style={{ flexShrink: 0 }} />
                <span>{removeSourceError}</span>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <button
                type="button"
                className="btn-warm-outlined"
                style={{ fontSize: '12.5px', padding: '6px 14px' }}
                disabled={isRemovingSource}
                onClick={() => setPendingRemoval(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                style={{
                  fontSize: '12.5px',
                  padding: '6px 16px',
                  borderRadius: '10px',
                  border: '1px solid #dc2626',
                  backgroundColor: '#dc2626',
                  color: '#ffffff',
                  fontWeight: 600,
                  cursor: isRemovingSource ? 'not-allowed' : 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  opacity: isRemovingSource ? 0.7 : 1,
                }}
                disabled={isRemovingSource}
                onClick={async () => {
                  setIsRemovingSource(true);
                  setRemoveSourceError(null);
                  try {
                    if (pendingRemoval.kind === 'table' && onRemoveTable) {
                      await onRemoveTable(pendingRemoval.entity);
                    } else if (pendingRemoval.kind === 'doc' && onRemoveDocument) {
                      await onRemoveDocument(pendingRemoval.doc);
                    }
                    setPendingRemoval(null);
                  } catch (err: any) {
                    setRemoveSourceError(err?.message || 'Failed to remove context source.');
                  } finally {
                    setIsRemovingSource(false);
                  }
                }}
              >
                {isRemovingSource ? (
                  <>
                    <Loader2 size={13.5} className="spin" />
                    <span>Removing...</span>
                  </>
                ) : (
                  <>
                    <Trash2 size={13.5} />
                    <span>Remove</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>,
          document.body
        )}
    </aside>
  );
}
