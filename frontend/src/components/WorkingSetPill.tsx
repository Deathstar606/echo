import React, { useEffect, useRef, useState } from 'react';
import { ChevronUp, Layers, Link2, X } from 'lucide-react';
import type { WorkingSetSummary } from '../../../shared/types/contracts';

interface WorkingSetPillProps {
  workingSet: WorkingSetSummary | null;
  onClear: () => void;
  disabled?: boolean;
}

export default function WorkingSetPill({
  workingSet,
  onClear,
  disabled = false,
}: WorkingSetPillProps): React.ReactElement | null {
  const [expanded, setExpanded] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const activeEntries = Object.entries(workingSet?.active_count_by_table || {}).filter(
    ([, count]) => Number(count) > 0
  );
  const excludedEntries = Object.entries(workingSet?.excluded_count_by_table || {}).filter(
    ([, count]) => Number(count) > 0
  );
  const totalActive = activeEntries.reduce((sum, [, count]) => sum + Number(count), 0);
  const totalExcluded = excludedEntries.reduce((sum, [, count]) => sum + Number(count), 0);
  const linksCount = Number(workingSet?.links_count || 0);
  const tableNames = Array.from(
    new Set([
      ...activeEntries.map(([name]) => name),
      ...excludedEntries.map(([name]) => name),
    ])
  );

  useEffect(() => {
    if (!expanded) return;
    const handleOutsideClick = (event: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setExpanded(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [expanded]);

  if (totalActive === 0 && totalExcluded === 0 && linksCount === 0) {
    return null;
  }

  return (
    <div ref={containerRef} className="working-set-pill-wrap">
      {expanded && (
        <div
          className="working-set-popover"
          role="dialog"
          aria-label="Pinned working set breakdown"
        >
          <div className="working-set-popover-header">
            <span>Pinned Working Set</span>
            <button
              type="button"
              onClick={() => setExpanded(false)}
              aria-label="Close working set details"
              style={{ color: 'var(--text-muted)', display: 'inline-flex' }}
            >
              <X size={13} />
            </button>
          </div>
          <div className="working-set-popover-list">
            {tableNames.map((tableName) => {
              const activeCount = Number(
                workingSet?.active_count_by_table?.[tableName] || 0
              );
              const excludedCount = Number(
                workingSet?.excluded_count_by_table?.[tableName] || 0
              );
              return (
                <div key={tableName} className="working-set-popover-row">
                  <code className="working-set-table-name">{tableName}</code>
                  <span className="working-set-table-counts">
                    <strong>{activeCount}</strong> active
                    {excludedCount > 0 ? (
                      <span className="is-excluded"> · {excludedCount} excluded</span>
                    ) : null}
                  </span>
                </div>
              );
            })}
            {linksCount > 0 && (
              <div className="working-set-popover-row is-links">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                  <Link2 size={11} />
                  <span>Cross-table links</span>
                </span>
                <strong>{linksCount}</strong>
              </div>
            )}
          </div>
        </div>
      )}

      <div className="working-set-pill">
        <button
          type="button"
          className="working-set-pill-main"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          title="View pinned working set breakdown by table"
        >
          <Layers size={12} style={{ color: 'var(--primary-indigo)', flexShrink: 0 }} />
          <span className="working-set-pill-text">
            Active Set: <strong>{totalActive}</strong> row{totalActive === 1 ? '' : 's'}
            {activeEntries.length > 0
              ? ` (${activeEntries.length} table${activeEntries.length === 1 ? '' : 's'})`
              : ''}
            {totalExcluded > 0 ? ` • ${totalExcluded} excluded` : ''}
            {linksCount > 0 ? ` • ${linksCount} link${linksCount === 1 ? '' : 's'}` : ''}
          </span>
          <ChevronUp
            size={12}
            className={`working-set-chevron ${expanded ? 'is-open' : ''}`}
          />
        </button>

        <button
          type="button"
          className="working-set-clear-btn"
          disabled={disabled}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(false);
            onClear();
          }}
          title="Clear pinned working set and start a fresh session"
        >
          Clear
        </button>
      </div>
    </div>
  );
}
