import React, { useEffect, useRef } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Lightbulb,
  Loader2,
  RotateCcw,
  ScrollText,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import type { WorkingSetSummary } from "../../../shared/types/contracts";
import type {
  ConversationChatMessage,
  WorkflowStatus,
} from "../hooks/useB2BOperationsWorkflow";
import WorkingSetPill from "./WorkingSetPill";

interface SocraticOperationsWorkbenchProps {
  activeEntity: string;
  activeDisplayName: string;
  workflowStatus: WorkflowStatus;
  executingStep: string;
  workflowError: string | null;
  conversationHistory: ConversationChatMessage[];
  workingSet?: WorkingSetSummary | null;
  onClearWorkingSet?: () => void;
  onSelectSourcesAndRerun?: (hint: { tables?: string[]; documentIds?: string[] }) => void;
  activeRulesCount?: number;
  onOpenRulesDrawer?: () => void;
  isBusy: boolean;
  nlPrompt: string;
  onPromptChange: (prompt: string) => void;
  samplePrompts?: Array<{ label: string; text: string }>;
  onExecuteOperation: (customPrompt?: string) => void;
  onDismissError: () => void;
  onResetWorkflow: () => void;
  workbenchRef?: React.RefObject<HTMLElement | null>;
  composerTextareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}

export default function SocraticOperationsWorkbench({
  activeEntity,
  activeDisplayName,
  workflowStatus,
  executingStep,
  workflowError,
  conversationHistory,
  workingSet = null,
  onClearWorkingSet,
  onSelectSourcesAndRerun,
  activeRulesCount = 0,
  onOpenRulesDrawer,
  isBusy,
  nlPrompt,
  onPromptChange,
  onExecuteOperation,
  onDismissError,
  onResetWorkflow,
  workbenchRef,
  composerTextareaRef,
}: SocraticOperationsWorkbenchProps): React.ReactElement {
  const threadRef = useRef<HTMLDivElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const forceScrollNextRef = useRef<boolean>(false);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = composerTextareaRef || internalTextareaRef;

  const handleThreadScroll = () => {
    const el = threadRef.current;
    if (!el) return;
    isNearBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight <= 96;
  };

  useEffect(() => {
    if (
      (conversationHistory.length > 0 || workflowStatus === "executing") &&
      (isNearBottomRef.current || forceScrollNextRef.current)
    ) {
      forceScrollNextRef.current = false;
      const el = threadRef.current;
      if (el) {
        el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
      } else {
        threadEndRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "end",
        });
      }
    }
  }, [conversationHistory.length, workflowStatus]);

  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!nlPrompt.trim() || isBusy || workflowStatus === "executing") return;
    forceScrollNextRef.current = true;
    onExecuteOperation();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const isEmptyThread =
    conversationHistory.length === 0 && workflowStatus === "idle";
  const showResetButton =
    conversationHistory.length > 0 || workflowStatus !== "idle";
  const unselectedHint = workingSet?.unselected_sources_hint;
  const hintedTables = Array.isArray(unselectedHint?.tables)
    ? unselectedHint!.tables.filter(Boolean)
    : [];
  const hintedDocs = Array.isArray(unselectedHint?.documents)
    ? unselectedHint!.documents.filter((d) => Boolean(d?.doc_id))
    : [];
  const showInlineUnselectedBanner =
    (hintedTables.length > 0 || hintedDocs.length > 0) &&
    Boolean(onSelectSourcesAndRerun) &&
    workflowStatus !== "clarification" &&
    workflowStatus !== "preview";

  return (
    <aside
      ref={workbenchRef}
      aria-label="B2B Autonomous Operations Copilot"
      className="copilot-side-card socratic-operations-workbench b2b-chat-panel"
    >
      {/* Zone 1: Pinned Header */}
      <div className="copilot-header b2b-chat-header nlm-panel-header">
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            flexShrink: 0,
            minWidth: 0,
          }}
        >
          {(activeDisplayName || activeEntity) && (
            <span
              className="liquid-glass-pill"
              style={{
                fontSize: "10.5px",
                fontWeight: 700,
                color: "var(--primary-indigo-text)",
                padding: "2px 8px",
                borderRadius: "999px",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: "150px",
              }}
            >
              {(activeDisplayName || activeEntity).toUpperCase()}
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
          {onOpenRulesDrawer && (
            <button
              type="button"
              className="nlm-rules-trigger-btn"
              onClick={onOpenRulesDrawer}
              title="Open Workspace Rules drawer"
            >
              <ScrollText size={11} />
              <span>Rules ({activeRulesCount})</span>
            </button>
          )}

          {showResetButton && (
            <button
              type="button"
              className="btn-warm-outlined"
              onClick={onResetWorkflow}
              title="Reset conversation & table filters"
              style={{
                padding: "4px 8px",
                fontSize: "11px",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
              }}
            >
              <RotateCcw size={12} />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {/* Zone 2: Scrollable Conversation Thread */}
      <div
        ref={threadRef}
        onScroll={handleThreadScroll}
        className={`b2b-chat-thread ${isEmptyThread ? "is-empty" : ""}`}
        role="log"
        aria-live="polite"
      >
        {isEmptyThread ? (
          <div
            className="b2b-chat-tips-card"
            role="note"
            aria-label="Prompting tips"
          >
            <div className="b2b-chat-tips-header">
              <Lightbulb size={13} color="#581AFF" style={{ flexShrink: 0 }} />
              <span>Prompting Tips</span>
            </div>
            <ul className="b2b-chat-tips-list">
              <li>
                <strong>Be specific:</strong> Reference exact column names, IDs,
                or values (e.g.{" "}
                <em>
                  &ldquo;Show orders where Dispatch_Status is Delayed&rdquo;
                </em>
                ).
              </li>
              <li>
                <strong>State clear edits:</strong> Include the filter condition
                and target change (e.g.{" "}
                <em>&ldquo;Set discount to 10% for price &gt; 1500&rdquo;</em>).
              </li>
              <li>
                <strong>See matching rows:</strong> If you want to see all rows
                that match a certain criteria type (e.g.{" "}
                <em>&ldquo;Show matching rows&rdquo;</em>).
              </li>
              <li>
                <strong>Combine docs &amp; sheets:</strong> Ask to cross-check
                an uploaded SLA or policy doc before staging emails or updates.
              </li>
            </ul>
          </div>
        ) : (
          conversationHistory.map((turn) => {
            const isUser = turn.role === "user";
            return (
              <div
                key={turn.id}
                className={`b2b-chat-row ${isUser ? "is-user" : "is-assistant"}`}
              >
                {!isUser && (
                  <div
                    className="b2b-chat-avatar is-assistant"
                    aria-hidden="true"
                  >
                    <Sparkles size={13} />
                  </div>
                )}

                <div
                  className={`b2b-chat-bubble ${isUser ? "is-user" : "is-assistant"}`}
                >
                  <div className="b2b-chat-bubble-text">{turn.content}</div>
                  {!isUser && (turn.stageSummary || turn.rulesMode === "force_injected" || turn.rulesMode === "on_demand_fetched") && (
                    <div className="b2b-chat-meta-pills">
                      {turn.stageSummary && (
                        <div
                          className={`b2b-chat-stage-pill is-${turn.stageHint || "conversational"}`}
                        >
                          {turn.stageSummary}
                        </div>
                      )}
                      {turn.rulesMode === "force_injected" && (
                        <span className="b2b-rule-mode-pill is-active">
                          Rules: Active
                        </span>
                      )}
                      {turn.rulesMode === "on_demand_fetched" && (
                        <span className="b2b-rule-mode-pill is-referenced">
                          Rule Referenced
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}

        {workflowStatus === "executing" && (
          <div className="b2b-chat-row is-assistant">
            <div className="b2b-chat-avatar is-assistant" aria-hidden="true">
              <Loader2 size={13} className="animate-spin" />
            </div>
            <div className="b2b-chat-bubble is-assistant is-thinking">
              <div
                style={{
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "var(--primary-indigo-text)",
                }}
              >
                Evaluating operation...
              </div>
              <div
                style={{
                  fontSize: "11.5px",
                  color: "var(--text-secondary)",
                  marginTop: "2px",
                }}
              >
                {executingStep || "Processing request..."}
              </div>
            </div>
          </div>
        )}

        {showInlineUnselectedBanner && (
          <div className="unselected-source-banner is-compact" role="alert">
            <div className="unselected-source-banner-text">
              <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: "1px" }} />
              <div>
                <strong>Unselected source:</strong>{" "}
                {[
                  ...(hintedTables.length > 0 ? hintedTables : []),
                  ...hintedDocs.map((d) => d.filename),
                ].join(", ")}
              </div>
            </div>
            <button
              type="button"
              className="unselected-source-rerun-btn"
              disabled={isBusy || workflowStatus === "executing"}
              onClick={() => {
                forceScrollNextRef.current = true;
                onSelectSourcesAndRerun?.({
                  tables: hintedTables,
                  documentIds: hintedDocs.map((d) => d.doc_id),
                });
              }}
            >
              + Select &amp; Re-run
            </button>
          </div>
        )}

        <div ref={threadEndRef} />
      </div>

      {/* Zone 3: Pinned Footer (Working-Set Pill + Error + Composer) */}
      <div className="b2b-chat-footer">
        <WorkingSetPill
          workingSet={workingSet}
          onClear={() => onClearWorkingSet?.()}
          disabled={isBusy || workflowStatus === "executing"}
        />

        {/* Concise Error Banner */}
        {workflowError && (
          <div
            className="alert-banner error"
            style={{
              fontSize: "12px",
              padding: "8px 10px",
              margin: "0 14px 8px 14px",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "8px",
                minWidth: 0,
              }}
            >
              <AlertCircle
                size={15}
                style={{ flexShrink: 0, marginTop: "1px" }}
              />
              <span style={{ wordBreak: "break-word" }}>{workflowError}</span>
            </div>
            <button
              type="button"
              onClick={onDismissError}
              aria-label="Dismiss error"
              style={{ color: "inherit", padding: "2px", flexShrink: 0 }}
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* Chat Composer Box */}
        <form className="b2b-chat-composer" onSubmit={handleSubmit}>
          <div className="b2b-chat-composer-box">
            <textarea
              ref={textareaRef}
              className="b2b-chat-textarea"
              rows={3}
              style={{ minHeight: "64px" }}
              placeholder="Message B2B Operations Copilot... (Enter to send)"
              value={nlPrompt}
              onChange={(e) => onPromptChange(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={isBusy || workflowStatus === "executing"}
            />

            <div className="b2b-chat-composer-actions">
              <span style={{ fontSize: "11px", color: "var(--text-muted)" }}>
                Enter to send • Shift+Enter for new line
              </span>

              <button
                type="submit"
                className="btn-primary-indigo b2b-chat-send-btn"
                disabled={
                  !nlPrompt.trim() || isBusy || workflowStatus === "executing"
                }
                title="Run AI Instruction"
              >
                {workflowStatus === "executing" ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Send size={14} />
                )}
                <span>Send</span>
              </button>
            </div>
          </div>
        </form>
      </div>
    </aside>
  );
}
