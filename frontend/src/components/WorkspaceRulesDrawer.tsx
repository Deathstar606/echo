import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertCircle,
  Check,
  Edit3,
  FileText,
  Loader2,
  Plus,
  ScrollText,
  Trash2,
  X,
} from 'lucide-react';
import type { WorkspaceDocument, WorkspaceRule } from '../../../shared/types/contracts';
import {
  createWorkspaceRuleApi,
  deleteWorkspaceRuleApi,
  updateWorkspaceRuleApi,
} from '../services/api';

interface WorkspaceRulesDrawerProps {
  isOpen: boolean;
  workspaceId: string;
  rules: WorkspaceRule[];
  documents: WorkspaceDocument[];
  isLoading?: boolean;
  onClose: () => void;
  onRulesChanged: () => Promise<void> | void;
}

const SHEET_MIME_TYPES = new Set([
  'application/vnd.google-apps.spreadsheet',
  'text/csv',
  'application/csv',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

export default function WorkspaceRulesDrawer({
  isOpen,
  workspaceId,
  rules,
  documents,
  isLoading = false,
  onClose,
  onRulesChanged,
}: WorkspaceRulesDrawerProps): React.ReactElement | null {
  const [addTab, setAddTab] = useState<'text' | 'document'>('text');
  const [showAddForm, setShowAddForm] = useState<boolean>(false);

  // Add Typed Rule state
  const [newTitle, setNewTitle] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newPriority, setNewPriority] = useState('100');
  const [newActive, setNewActive] = useState(true);

  // Add Document Rule state
  const [selectedDocId, setSelectedDocId] = useState('');
  const [docRuleTitle, setDocRuleTitle] = useState('');
  const [docRulePriority, setDocRulePriority] = useState('100');

  // Inline Edit state
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editPriority, setEditPriority] = useState('100');
  const [editActive, setEditActive] = useState(true);

  // Delete confirm & feedback state
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) {
      setShowAddForm(false);
      setEditingRuleId(null);
      setConfirmDeleteId(null);
      setDrawerError(null);
    }
  }, [isOpen, workspaceId]);

  const sortedRules = useMemo(
    () =>
      [...rules].sort((a, b) => {
        const diff = Number(a.priority ?? 100) - Number(b.priority ?? 100);
        if (diff !== 0) return diff;
        return String(a.created_at || '').localeCompare(String(b.created_at || ''));
      }),
    [rules]
  );

  const activeCount = useMemo(
    () => sortedRules.filter((r) => r.is_active).length,
    [sortedRules]
  );

  const linkedDocIds = useMemo(
    () =>
      new Set(
        sortedRules
          .filter((r) => r.rule_type === 'document' && r.doc_id)
          .map((r) => String(r.doc_id))
      ),
    [sortedRules]
  );

  const availableDocsForRule = useMemo(
    () =>
      documents.filter((doc) => {
        if (!doc.doc_id || doc.is_active === false) return false;
        if (linkedDocIds.has(doc.doc_id)) return false;
        const mime = String(doc.mime_type || '').trim().toLowerCase();
        if (SHEET_MIME_TYPES.has(mime)) return false;
        return !String(doc.filename || '').trim().toLowerCase().endsWith('.csv');
      }),
    [documents, linkedDocIds]
  );

  useEffect(() => {
    if (addTab === 'document' && availableDocsForRule.length > 0) {
      const stillValid = availableDocsForRule.some((d) => d.doc_id === selectedDocId);
      if (!stillValid) {
        const first = availableDocsForRule[0];
        setSelectedDocId(first.doc_id);
        setDocRuleTitle(first.filename.replace(/\.[^.]+$/, ''));
      }
    } else if (availableDocsForRule.length === 0) {
      setSelectedDocId('');
    }
  }, [addTab, availableDocsForRule, selectedDocId]);

  const handleCreateTextRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceId) return;
    const title = newTitle.trim();
    const content = newContent.trim();
    if (!title || !content) {
      setDrawerError('Both rule title and content are required.');
      return;
    }
    const priority = Number.isFinite(Number(newPriority)) ? Math.round(Number(newPriority)) : 100;
    setIsCreating(true);
    setDrawerError(null);
    try {
      await createWorkspaceRuleApi(workspaceId, {
        rule_type: 'text',
        title,
        content,
        priority,
        is_active: newActive,
      });
      setNewTitle('');
      setNewContent('');
      setNewPriority('100');
      setNewActive(true);
      setShowAddForm(false);
      await onRulesChanged();
    } catch (err: any) {
      setDrawerError(err?.message || 'Failed to create typed rule.');
    } finally {
      setIsCreating(false);
    }
  };

  const handleCreateDocumentRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspaceId) return;
    if (!selectedDocId) {
      setDrawerError('Please select an active workspace document to link as a rule.');
      return;
    }
    const matchedDoc = availableDocsForRule.find((d) => d.doc_id === selectedDocId);
    const title = docRuleTitle.trim() || matchedDoc?.filename || 'Document Rule';
    const priority = Number.isFinite(Number(docRulePriority))
      ? Math.round(Number(docRulePriority))
      : 100;
    setIsCreating(true);
    setDrawerError(null);
    try {
      await createWorkspaceRuleApi(workspaceId, {
        rule_type: 'document',
        doc_id: selectedDocId,
        title,
        priority,
        is_active: true,
      });
      setDocRuleTitle('');
      setDocRulePriority('100');
      setShowAddForm(false);
      await onRulesChanged();
    } catch (err: any) {
      setDrawerError(err?.message || 'Failed to link document rule.');
    } finally {
      setIsCreating(false);
    }
  };

  const handleToggleRuleActive = async (rule: WorkspaceRule) => {
    if (!workspaceId) return;
    setMutatingId(rule.id);
    setDrawerError(null);
    try {
      await updateWorkspaceRuleApi(workspaceId, rule.id, {
        is_active: !rule.is_active,
      });
      await onRulesChanged();
    } catch (err: any) {
      setDrawerError(err?.message || 'Failed to toggle rule status.');
    } finally {
      setMutatingId(null);
    }
  };

  const handleStartEdit = (rule: WorkspaceRule) => {
    setConfirmDeleteId(null);
    setDrawerError(null);
    setEditingRuleId(rule.id);
    setEditTitle(rule.title);
    setEditContent(rule.content || '');
    setEditPriority(String(rule.priority ?? 100));
    setEditActive(Boolean(rule.is_active));
  };

  const handleSaveEdit = async (rule: WorkspaceRule) => {
    if (!workspaceId) return;
    const title = editTitle.trim();
    if (!title) {
      setDrawerError('Rule title cannot be empty.');
      return;
    }
    if (rule.rule_type === 'text' && !editContent.trim()) {
      setDrawerError('Typed rule content cannot be empty.');
      return;
    }
    const priority = Number.isFinite(Number(editPriority))
      ? Math.round(Number(editPriority))
      : 100;
    setMutatingId(rule.id);
    setDrawerError(null);
    try {
      await updateWorkspaceRuleApi(workspaceId, rule.id, {
        title,
        ...(rule.rule_type === 'text' ? { content: editContent.trim() } : {}),
        priority,
        is_active: editActive,
      });
      setEditingRuleId(null);
      await onRulesChanged();
    } catch (err: any) {
      setDrawerError(err?.message || 'Failed to update rule.');
    } finally {
      setMutatingId(null);
    }
  };

  const handleConfirmDelete = async (rule: WorkspaceRule) => {
    if (!workspaceId) return;
    setMutatingId(rule.id);
    setDrawerError(null);
    try {
      await deleteWorkspaceRuleApi(workspaceId, rule.id);
      setConfirmDeleteId(null);
      await onRulesChanged();
    } catch (err: any) {
      setDrawerError(err?.message || 'Failed to delete rule.');
    } finally {
      setMutatingId(null);
    }
  };

  if (typeof document === 'undefined') return null;

  return createPortal(
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            key="rules-drawer-backdrop"
            className="rules-drawer-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
          />
          <motion.aside
            key="rules-drawer-panel"
            className="rules-drawer-panel"
            role="dialog"
            aria-modal="true"
            aria-label="Workspace Rules"
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
          >
            {/* Header */}
            <div className="rules-drawer-header">
              <div className="nlm-panel-title-group">
                <span className="nlm-panel-icon is-indigo" aria-hidden="true">
                  <ScrollText size={14} />
                </span>
                <span className="nlm-panel-title">Workspace Rules</span>
                <span className="nlm-panel-count-pill">{activeCount} active</span>
              </div>
              <button
                type="button"
                className="icon-action-btn"
                onClick={onClose}
                aria-label="Close Workspace Rules drawer"
              >
                <X size={17} />
              </button>
            </div>

            {/* Body */}
            <div className="rules-drawer-body">
              <p className="rules-drawer-note">
                Active rules apply automatically to all table edits and email drafts, and are
                referenced on demand during read queries.
              </p>

              {drawerError && (
                <div className="alert-banner error" role="alert" style={{ fontSize: '12px' }}>
                  <AlertCircle size={15} style={{ flexShrink: 0 }} />
                  <span style={{ flex: 1 }}>{drawerError}</span>
                  <button
                    type="button"
                    onClick={() => setDrawerError(null)}
                    aria-label="Dismiss rules error"
                    style={{ color: 'inherit' }}
                  >
                    <X size={13} />
                  </button>
                </div>
              )}

              {/* Add Rule Toggle / Form */}
              {!showAddForm ? (
                <button
                  type="button"
                  className="btn-primary-indigo"
                  style={{
                    width: '100%',
                    padding: '9px 14px',
                    fontSize: '12.5px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: '6px',
                  }}
                  onClick={() => {
                    setDrawerError(null);
                    setShowAddForm(true);
                  }}
                >
                  <Plus size={14} />
                  <span>Add Workspace Rule</span>
                </button>
              ) : (
                <div className="rules-add-card">
                  <div className="rules-add-tabs">
                    <button
                      type="button"
                      className={`rules-add-tab-btn ${addTab === 'text' ? 'is-active' : ''}`}
                      onClick={() => {
                        setAddTab('text');
                        setDrawerError(null);
                      }}
                    >
                      Typed Rule
                    </button>
                    <button
                      type="button"
                      className={`rules-add-tab-btn ${addTab === 'document' ? 'is-active' : ''}`}
                      onClick={() => {
                        setAddTab('document');
                        setDrawerError(null);
                      }}
                    >
                      Document Rule
                    </button>
                    <button
                      type="button"
                      className="rules-add-close-btn"
                      onClick={() => {
                        setShowAddForm(false);
                        setDrawerError(null);
                      }}
                      aria-label="Cancel adding rule"
                    >
                      <X size={14} />
                    </button>
                  </div>

                  {addTab === 'text' ? (
                    <form className="rules-form" onSubmit={handleCreateTextRule}>
                      <label className="rules-field">
                        <span>Title</span>
                        <input
                          type="text"
                          value={newTitle}
                          onChange={(e) => setNewTitle(e.target.value)}
                          placeholder="e.g., Inventory Safety Buffer Policy"
                          disabled={isCreating}
                        />
                      </label>
                      <label className="rules-field">
                        <span>Content</span>
                        <textarea
                          rows={4}
                          value={newContent}
                          onChange={(e) => setNewContent(e.target.value)}
                          placeholder="Enter operational rule instructions..."
                          disabled={isCreating}
                        />
                      </label>
                      <div className="rules-form-row">
                        <label className="rules-field" style={{ width: '110px' }}>
                          <span>Priority</span>
                          <input
                            type="number"
                            value={newPriority}
                            onChange={(e) => setNewPriority(e.target.value)}
                            disabled={isCreating}
                          />
                        </label>
                        <label className="rules-checkbox-field">
                          <input
                            type="checkbox"
                            checked={newActive}
                            onChange={(e) => setNewActive(e.target.checked)}
                            disabled={isCreating}
                          />
                          <span>Active immediately</span>
                        </label>
                      </div>
                      <div className="rules-form-actions">
                        <button
                          type="button"
                          className="btn-warm-outlined"
                          onClick={() => setShowAddForm(false)}
                          disabled={isCreating}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="btn-primary-indigo"
                          disabled={isCreating || !newTitle.trim() || !newContent.trim()}
                        >
                          {isCreating ? (
                            <>
                              <Loader2 size={13} className="spin" />
                              <span>Saving...</span>
                            </>
                          ) : (
                            <span>Save Rule</span>
                          )}
                        </button>
                      </div>
                    </form>
                  ) : (
                    <form className="rules-form" onSubmit={handleCreateDocumentRule}>
                      {availableDocsForRule.length === 0 ? (
                        <div className="nlm-source-empty">
                          No unlinked active documents available. Upload a document first or unlink
                          an existing document rule.
                        </div>
                      ) : (
                        <>
                          <label className="rules-field">
                            <span>Workspace Document</span>
                            <select
                              value={selectedDocId}
                              onChange={(e) => {
                                const nextId = e.target.value;
                                setSelectedDocId(nextId);
                                const found = availableDocsForRule.find(
                                  (d) => d.doc_id === nextId
                                );
                                if (found) {
                                  setDocRuleTitle(found.filename.replace(/\.[^.]+$/, ''));
                                }
                              }}
                              disabled={isCreating}
                            >
                              {availableDocsForRule.map((doc) => (
                                <option key={doc.doc_id} value={doc.doc_id}>
                                  {doc.filename} ({doc.chunk_count} chunk
                                  {doc.chunk_count === 1 ? '' : 's'})
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="rules-field">
                            <span>Rule Title</span>
                            <input
                              type="text"
                              value={docRuleTitle}
                              onChange={(e) => setDocRuleTitle(e.target.value)}
                              placeholder="Rule display title"
                              disabled={isCreating}
                            />
                          </label>
                          <label className="rules-field" style={{ width: '110px' }}>
                            <span>Priority</span>
                            <input
                              type="number"
                              value={docRulePriority}
                              onChange={(e) => setDocRulePriority(e.target.value)}
                              disabled={isCreating}
                            />
                          </label>
                        </>
                      )}
                      <div className="rules-form-actions">
                        <button
                          type="button"
                          className="btn-warm-outlined"
                          onClick={() => setShowAddForm(false)}
                          disabled={isCreating}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="btn-primary-indigo"
                          disabled={isCreating || availableDocsForRule.length === 0 || !selectedDocId}
                        >
                          {isCreating ? (
                            <>
                              <Loader2 size={13} className="spin" />
                              <span>Linking...</span>
                            </>
                          ) : (
                            <span>Link Document Rule</span>
                          )}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )}

              {/* Rules List */}
              <div className="rules-list">
                {isLoading && sortedRules.length === 0 ? (
                  <div className="nlm-source-empty" style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <Loader2 size={14} className="spin" />
                    <span>Loading workspace rules...</span>
                  </div>
                ) : sortedRules.length === 0 ? (
                  <div className="rules-empty-state">
                    <ScrollText size={22} />
                    <strong>No Workspace Rules yet</strong>
                    <span>
                      Add a typed rule or link an uploaded policy document to enforce it across
                      edits and email drafts.
                    </span>
                  </div>
                ) : (
                  sortedRules.map((rule) => {
                    const isEditing = editingRuleId === rule.id;
                    const isConfirmingDelete = confirmDeleteId === rule.id;
                    const isMutating = mutatingId === rule.id;

                    return (
                      <div
                        key={rule.id}
                        className={`rules-item-card ${!rule.is_active ? 'is-inactive' : ''}`}
                      >
                        {isEditing ? (
                          <div className="rules-form">
                            <label className="rules-field">
                              <span>Title</span>
                              <input
                                type="text"
                                value={editTitle}
                                onChange={(e) => setEditTitle(e.target.value)}
                                disabled={isMutating}
                              />
                            </label>
                            {rule.rule_type === 'text' && (
                              <label className="rules-field">
                                <span>Content</span>
                                <textarea
                                  rows={3}
                                  value={editContent}
                                  onChange={(e) => setEditContent(e.target.value)}
                                  disabled={isMutating}
                                />
                              </label>
                            )}
                            <div className="rules-form-row">
                              <label className="rules-field" style={{ width: '100px' }}>
                                <span>Priority</span>
                                <input
                                  type="number"
                                  value={editPriority}
                                  onChange={(e) => setEditPriority(e.target.value)}
                                  disabled={isMutating}
                                />
                              </label>
                              <label className="rules-checkbox-field">
                                <input
                                  type="checkbox"
                                  checked={editActive}
                                  onChange={(e) => setEditActive(e.target.checked)}
                                  disabled={isMutating}
                                />
                                <span>Active</span>
                              </label>
                            </div>
                            <div className="rules-form-actions">
                              <button
                                type="button"
                                className="btn-warm-outlined"
                                onClick={() => setEditingRuleId(null)}
                                disabled={isMutating}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="btn-primary-indigo"
                                onClick={() => handleSaveEdit(rule)}
                                disabled={isMutating}
                              >
                                {isMutating ? (
                                  <Loader2 size={13} className="spin" />
                                ) : (
                                  <Check size={13} />
                                )}
                                <span>Save</span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="rules-item-top">
                              <div className="rules-item-title-wrap">
                                <span className="rules-item-title">{rule.title}</span>
                                <div className="rules-item-badges">
                                  <span
                                    className={`rules-type-badge ${
                                      rule.rule_type === 'document' ? 'is-doc' : 'is-text'
                                    }`}
                                  >
                                    {rule.rule_type === 'document' ? (
                                      <>
                                        <FileText size={10} />
                                        <span>Document Rule</span>
                                      </>
                                    ) : (
                                      <span>Typed Rule</span>
                                    )}
                                  </span>
                                  <span className="rules-priority-pill">
                                    Priority: {rule.priority ?? 100}
                                  </span>
                                </div>
                              </div>

                              <button
                                type="button"
                                className={`rules-active-switch ${rule.is_active ? 'is-on' : 'is-off'}`}
                                onClick={() => handleToggleRuleActive(rule)}
                                disabled={isMutating}
                                aria-pressed={rule.is_active}
                                title={rule.is_active ? 'Disable rule' : 'Enable rule'}
                              >
                                {isMutating ? (
                                  <Loader2 size={10} className="spin" />
                                ) : (
                                  <span className="rules-active-switch-dot" />
                                )}
                                <span>{rule.is_active ? 'On' : 'Off'}</span>
                              </button>
                            </div>

                            {rule.rule_type === 'document' ? (
                              <div className="rules-item-content is-doc">
                                <FileText size={12} />
                                <span>{rule.filename || 'Linked workspace document'}</span>
                              </div>
                            ) : (
                              <div className="rules-item-content">{rule.content}</div>
                            )}

                            <div className="rules-item-actions">
                              {isConfirmingDelete ? (
                                <>
                                  <span className="rules-delete-confirm-label">
                                    Delete this rule?
                                  </span>
                                  <button
                                    type="button"
                                    className="rules-inline-btn is-danger"
                                    onClick={() => handleConfirmDelete(rule)}
                                    disabled={isMutating}
                                  >
                                    {isMutating ? 'Deleting...' : 'Confirm Delete'}
                                  </button>
                                  <button
                                    type="button"
                                    className="rules-inline-btn"
                                    onClick={() => setConfirmDeleteId(null)}
                                    disabled={isMutating}
                                  >
                                    Cancel
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="rules-inline-btn"
                                    onClick={() => handleStartEdit(rule)}
                                    disabled={isMutating}
                                  >
                                    <Edit3 size={11} />
                                    <span>Edit</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="rules-inline-btn is-danger"
                                    onClick={() => setConfirmDeleteId(rule.id)}
                                    disabled={isMutating}
                                  >
                                    <Trash2 size={11} />
                                    <span>Delete</span>
                                  </button>
                                </>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </motion.aside>
        </>
      )}
    </AnimatePresence>,
    document.body
  );
}
