const DEFAULT_MAX_INPUT_TOKENS = 4500;
const DEFAULT_HARD_CEILING_TOKENS = 4200;

const TOKEN_ALLOCATION_GUIDE = Object.freeze({
  systemAndTools: 600,
  tableMetadata: 800,
  rrfChunks: 1200,
  memory: 600,
  sqlRows: 1300,
});

const PROSE_FIELD_PATTERN =
  /^(?:description|notes?|comments?|summary|details|bio|product_url|image_url|images|url|body|full_text|raw_text|enriched_text)$/i;

const KEY_OR_CORE_FIELD_PATTERN =
  /(?:^id$|_id$|_key$|_code$|sku|email|contact|requester|recipient|patient|customer|client|account|vendor|supplier|staff|tech|nurse|unit|bed|batch|order|invoice|product|item|hours|cost|phone|status|state|tier|category|type|flag|active|eligible|date|time|created|updated|stock|qty|quantity|amount|price|total|balance|credit|limit|buffer|reserve|beds|count|score|rate|name|title)/i;

/**
 * Deterministic pre-flight token estimator.
 *
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  const clean = String(text || '');
  if (!clean.trim()) return 0;
  // Dense JSON / pipe-tables / UUIDs / symbol-heavy schemas tokenize closer to ~2.4 chars/token on Qwen/OSS/Gemini BPE tokenizers.
  const denseMatches = clean.match(/[{}\[\]":,_|0-9]/g);
  const ratio = denseMatches && denseMatches.length / clean.length > 0.12 ? 2.4 : 2.8;
  return Math.ceil(clean.length / ratio);
}

function summarizeObservationToOneLine(item) {
  if (!item || typeof item !== 'object') return item;
  const results = Array.isArray(item.results) ? item.results : [];
  if (results.length === 0) return item;
  const parts = results.map((r) => {
    if (!r || typeof r !== 'object') return String(r || '');
    const tool = r.tool_name || r.guard || 'tool';
    const tables = Array.isArray(r.tables_used) && r.tables_used.length > 0
      ? r.tables_used.join('+')
      : '';
    const rowCount = Number.isFinite(Number(r.row_count))
      ? Number(r.row_count)
      : Array.isArray(r.rows)
        ? r.rows.length
        : Array.isArray(r.chunks)
          ? r.chunks.length
          : null;
    const status = r.ok === false ? `err:${String(r.error || r.code || 'failed').slice(0, 60)}` : 'ok';
    return `${tool}${rowCount !== null ? `:${rowCount}` : ''}${tables ? `(${tables})` : ''}[${status}]`;
  });
  return {
    step: item.step,
    results: [{
      tool_name: 'step_summary',
      ok: true,
      summary: `[Step ${item.step ?? '?'}] ${parts.join('; ')}`,
    }],
  };
}

function renderBlockText(block) {
  if (!block) return '';
  if (typeof block.render === 'function' && Array.isArray(block.items)) {
    return String(block.render(block.items) || '');
  }
  return String(block.content || '');
}

function measureBlocks(blocks) {
  let systemTextParts = [];
  let userTextParts = [];
  for (const block of blocks) {
    const rendered = renderBlockText(block).trim();
    if (!rendered) continue;
    // Place ALL immutable static prefix blocks (system, tools, table_metadata, few-shots)
    // in the `system` role message to maximize automatic KV prompt caching across steps & turns.
    if (block.kind === 'system' || block.role === 'static') {
      systemTextParts.push(rendered);
    } else {
      userTextParts.push(rendered);
    }
  }
  const systemPrompt = systemTextParts.join('\n\n');
  const userPrompt = userTextParts.join('\n\n');
  const estimatedTokens = estimateTokens(systemPrompt) + estimateTokens(userPrompt);
  return { systemPrompt, userPrompt, estimatedTokens };
}

function compactSqlRowObject(row, maxProseLen = 48, stripProseCols = false) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return row;
  }
  const compacted = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) continue;
    if (
      stripProseCols &&
      k !== '_row_id' &&
      !KEY_OR_CORE_FIELD_PATTERN.test(k)
    ) {
      continue;
    }
    if (typeof v === 'string') {
      const clean = v.replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      if (PROSE_FIELD_PATTERN.test(k) && !KEY_OR_CORE_FIELD_PATTERN.test(k)) {
        if (clean.length > maxProseLen) {
          compacted[k] = `${clean.slice(0, maxProseLen - 3)}...`;
          continue;
        }
      }
      compacted[k] = clean.length > 120 ? `${clean.slice(0, 117)}...` : clean;
    } else if (typeof v === 'object') {
      const rawJson = JSON.stringify(v);
      if (rawJson.length > 180) {
        compacted[k] = Array.isArray(v) ? `[${v.length} items]` : `${rawJson.slice(0, 140)}...`;
      } else {
        compacted[k] = v;
      }
    } else {
      compacted[k] = v;
    }
  }
  return compacted;
}

function normalizePriorityTokens(priorityTokens = []) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(priorityTokens) ? priorityTokens : []) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean.length < 3 || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function scoreRowRelevance(row, normTokens = []) {
  if (!row || typeof row !== 'object' || normTokens.length === 0) return 0;
  const text = JSON.stringify(row).toLowerCase();
  let score = 0;
  for (const tok of normTokens) {
    if (text.includes(tok)) {
      score += /[0-9]/.test(tok) ? 4 : 2;
    }
  }
  return score;
}

function prioritizeAndSliceRows(rows = [], cap = null, normTokens = []) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const ordered =
    normTokens.length > 0
      ? [...rows]
          .map((row, idx) => ({ row, idx, score: scoreRowRelevance(row, normTokens) }))
          .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.idx - b.idx))
          .map((x) => x.row)
      : rows;
  if (Number.isInteger(cap) && cap > 0 && ordered.length > cap) {
    return ordered.slice(0, cap);
  }
  return ordered;
}

function countTablesInObservation(item) {
  if (!item || typeof item !== 'object') return 1;
  if (Array.isArray(item.results)) {
    return item.results.reduce((acc, r) => acc + countTablesInObservation(r), 0) || 1;
  }
  const qCount = Array.isArray(item.query_results) ? item.query_results.length : 0;
  const lCount = Array.isArray(item.lookup_results) ? item.lookup_results.length : 0;
  return Math.max(1, qCount + lCount);
}

function compactSqlObservationItem(
  item,
  maxRowsPerTable = null,
  stripSecondary = false,
  priorityTokens = []
) {
  const normTokens = normalizePriorityTokens(priorityTokens);
  if (!item || typeof item !== 'object') return item;
  if (Array.isArray(item)) {
    const sliced =
      Number.isInteger(maxRowsPerTable) && maxRowsPerTable > 0
        ? item.slice(0, maxRowsPerTable)
        : item;
    return sliced.map((el) =>
      compactSqlObservationItem(el, maxRowsPerTable, stripSecondary, normTokens)
    );
  }
  const copy = { ...item };
  if (Array.isArray(copy.results)) {
    const totalTables = Math.max(
      1,
      copy.results.reduce((acc, r) => acc + (r?.tool_name === 'query_tables_with_lookup' ? countTablesInObservation(r) : 0), 0)
    );
    const fairCap =
      Number.isInteger(maxRowsPerTable) && maxRowsPerTable > 0
        ? totalTables > 1
          ? Math.max(3, Math.floor(maxRowsPerTable / totalTables))
          : maxRowsPerTable
        : null;
    copy.results = copy.results.map((r) =>
      compactSqlObservationItem(r, fairCap, stripSecondary, normTokens)
    );
  }
  if (Array.isArray(copy.chunks)) {
    const chunksSlice =
      Number.isInteger(maxRowsPerTable) && maxRowsPerTable > 0
        ? copy.chunks.slice(0, Math.min(3, maxRowsPerTable))
        : copy.chunks;
    copy.chunks = chunksSlice.map((c) => ({
      chunk_id: c.chunk_id,
      filename: c.filename,
      locator: c.locator,
      raw_text: stripSecondary ? String(c.raw_text || '').slice(0, 140) : String(c.raw_text || '').slice(0, 320),
    }));
  }
  if (Array.isArray(copy.rows)) {
    const rowsToUse = prioritizeAndSliceRows(copy.rows, maxRowsPerTable, normTokens);
    copy.rows = rowsToUse.map((r) => compactSqlRowObject(r, 40, stripSecondary));
    if (rowsToUse.length < item.rows.length) {
      copy.truncated_rows = item.rows.length - rowsToUse.length;
    }
  }
  if (Array.isArray(copy.highlighted_rows)) {
    if (stripSecondary) {
      delete copy.highlighted_rows;
    } else {
      const hlToUse = prioritizeAndSliceRows(copy.highlighted_rows, maxRowsPerTable, normTokens);
      copy.highlighted_rows = hlToUse.map((r) => compactSqlRowObject(r, 40, stripSecondary));
    }
  }
  if (Array.isArray(copy.query_results)) {
    const perQueryCap =
      Number.isInteger(maxRowsPerTable) && maxRowsPerTable > 0 && (copy.query_results.length + (copy.lookup_results?.length || 0)) > 1
        ? Math.max(3, Math.floor(maxRowsPerTable / (copy.query_results.length + (copy.lookup_results?.length || 0))))
        : maxRowsPerTable;
    copy.query_results = copy.query_results.map((qr) =>
      compactSqlObservationItem(qr, perQueryCap, stripSecondary, normTokens)
    );
  }
  if (Array.isArray(copy.lookup_results)) {
    const perLookupCap =
      Number.isInteger(maxRowsPerTable) && maxRowsPerTable > 0 && ((copy.query_results?.length || 0) + copy.lookup_results.length) > 1
        ? Math.max(3, Math.floor(maxRowsPerTable / ((copy.query_results?.length || 0) + copy.lookup_results.length)))
        : maxRowsPerTable;
    copy.lookup_results = copy.lookup_results.map((lr) =>
      compactSqlObservationItem(lr, perLookupCap, stripSecondary, normTokens)
    );
  }
  if (copy.cross_table_evaluation && typeof copy.cross_table_evaluation === 'object') {
    const evalCopy = { ...copy.cross_table_evaluation };
    if (Array.isArray(evalCopy.pairs)) {
      const pairsToUse = prioritizeAndSliceRows(evalCopy.pairs, maxRowsPerTable, normTokens);
      evalCopy.pairs = pairsToUse.map((p) => ({
        ...p,
        anchor_row: compactSqlRowObject(p.anchor_row, 32, stripSecondary),
        lookup_row: compactSqlRowObject(p.lookup_row, 32, stripSecondary),
      }));
    }
    copy.cross_table_evaluation = evalCopy;
  }
  if (typeof copy.thought === 'string' && copy.thought.length > 120) {
    copy.thought = `${copy.thought.slice(0, 117)}...`;
  }
  return copy;
}

/**
 * deterministically trims oversized prompt blocks in strict reverse priority order:
 * 1. Drop lowest-ranked RRF document chunks first (keeping >= 2 top chunks).
 * 2. Drop oldest turns from 5-turn memory first (keeping >= 1 latest turn).
 * 3. Drop stale error-only observations, then compact SQL rows fairly per table preserving priority tokens.
 * NEVER truncates system prompts, tool definitions, table_metadata keys, or the current user prompt.
 *
 * @param {Array<object>} promptBlocks
 * @param {number | object} [maxInputTokensOrOptions=4500]
 */
function enforceTokenBudget(promptBlocks, maxInputTokensOrOptions = DEFAULT_MAX_INPUT_TOKENS) {
  const opts =
    maxInputTokensOrOptions && typeof maxInputTokensOrOptions === 'object'
      ? maxInputTokensOrOptions
      : { maxTokens: maxInputTokensOrOptions };
  const maxInputTokens = opts.maxTokens;
  const priorityTokens = normalizePriorityTokens(opts.priorityTokens || []);
  const requestedLimit =
    Number.isFinite(Number(maxInputTokens)) && Number(maxInputTokens) > 0
      ? Number(maxInputTokens)
      : DEFAULT_MAX_INPUT_TOKENS;
  const limit = opts.disableHardCeiling
    ? requestedLimit
    : Math.min(requestedLimit, DEFAULT_HARD_CEILING_TOKENS);

  const workingBlocks = (Array.isArray(promptBlocks) ? promptBlocks : []).map((b) => ({
    ...b,
    items: Array.isArray(b?.items) ? [...b.items] : undefined,
  }));

  const trimLog = [];
  let trimmed = false;
  let measured = measureBlocks(workingBlocks);

  // Stage 0: Drop unprotected table_samples first before touching chunks, memory, or SQL rows.
  const sampleTrimThreshold = Math.min(limit, 3800);
  if (measured.estimatedTokens > sampleTrimThreshold) {
    const sampleBlock = workingBlocks.find((b) => b.kind === 'table_samples' && !b.protected);
    if (sampleBlock && (sampleBlock.content || (Array.isArray(sampleBlock.items) && sampleBlock.items.length > 0))) {
      sampleBlock.content = '';
      if (Array.isArray(sampleBlock.items)) sampleBlock.items = [];
      trimmed = true;
      trimLog.push('Dropped table_samples block');
      measured = measureBlocks(workingBlocks);
    }
  }

  // Stage 1a: Compact older step observations into 1-line summaries BEFORE touching the latest real SQL data or latest guard/error.
  if (measured.estimatedTokens > limit) {
    const sqlBlock = workingBlocks.find((b) => b.kind === 'sql_rows' && !b.protected);
    if (sqlBlock && Array.isArray(sqlBlock.items) && sqlBlock.items.length > 1) {
      const hasRealData = (it) =>
        Array.isArray(it?.results) &&
        it.results.some(
          (r) =>
            r &&
            r.ok === true &&
            (r.tool_name === 'query_tables_with_lookup' ||
              (Array.isArray(r.rows) && r.rows.length > 0) ||
              r.cross_table_evaluation)
        );
      let lastDataIdx = -1;
      for (let i = sqlBlock.items.length - 1; i >= 0; i -= 1) {
        if (hasRealData(sqlBlock.items[i])) {
          lastDataIdx = i;
          break;
        }
      }
      const lastIdx = sqlBlock.items.length - 1;
      let compactedCount = 0;
      for (let i = 0; i < sqlBlock.items.length; i += 1) {
        if (i === lastIdx || i === lastDataIdx) continue;
        if (sqlBlock.items[i]?.results?.[0]?.tool_name === 'step_summary') continue;
        sqlBlock.items[i] = summarizeObservationToOneLine(sqlBlock.items[i]);
        compactedCount += 1;
      }
      if (compactedCount > 0) {
        trimmed = true;
        trimLog.push(`Compacted ${compactedCount} older step observation(s) to 1-line summaries`);
        measured = measureBlocks(workingBlocks);
      }
    }
  }

  // Stage 1: Drop lowest-ranked non-referenced RRF chunks first, keeping at least top 2.
  // Preserve explicitly referenced full-document coalesced chunks whenever present.
  if (measured.estimatedTokens > limit) {
    const chunkBlock = workingBlocks.find((b) => b.kind === 'rrf_chunks' && !b.protected);
    if (chunkBlock && Array.isArray(chunkBlock.items)) {
      let droppedChunks = 0;
      while (measured.estimatedTokens > limit && chunkBlock.items.length > 2) {
        const dropIdx = chunkBlock.items.findIndex((c) => !c?.isReferencedDocument);
        if (dropIdx === -1) break;
        chunkBlock.items.splice(dropIdx, 1);
        droppedChunks += 1;
        trimmed = true;
        measured = measureBlocks(workingBlocks);
      }
      if (droppedChunks > 0) {
        trimLog.push(`Dropped ${droppedChunks} lowest-ranked RRF chunk(s), kept ${chunkBlock.items.length}`);
      }
      // If still over budget, trim NON-referenced chunk excerpt length first so manifest/referenced docs stay intact until rules & memory are trimmed.
      if (measured.estimatedTokens > limit && chunkBlock.items.length > 0) {
        let nonRefTrimmed = false;
        chunkBlock.items = chunkBlock.items.map((c) => {
          const next = { ...c };
          if (next.isReferencedDocument) return next;
          const maxLen = 380;
          if (typeof next.raw_text === 'string' && next.raw_text.length > maxLen) {
            next.raw_text = next.raw_text.slice(0, maxLen);
            nonRefTrimmed = true;
          } else if (typeof next.text === 'string' && next.text.length > maxLen) {
            next.text = next.text.slice(0, maxLen);
            nonRefTrimmed = true;
          }
          return next;
        });
        if (nonRefTrimmed) {
          trimmed = true;
          trimLog.push('Compacted remaining non-referenced RRF chunk text');
          measured = measureBlocks(workingBlocks);
        }
      }
    }
  }

  // Stage 2: Drop oldest turns from 5-turn memory window first, keeping at least latest 1 turn
  if (measured.estimatedTokens > limit) {
    const memoryBlock = workingBlocks.find((b) => b.kind === 'memory' && !b.protected);
    if (memoryBlock && Array.isArray(memoryBlock.items)) {
      let droppedTurns = 0;
      while (measured.estimatedTokens > limit && memoryBlock.items.length > 1) {
        memoryBlock.items.shift();
        droppedTurns += 1;
        trimmed = true;
        measured = measureBlocks(workingBlocks);
      }
      if (droppedTurns > 0) {
        trimLog.push(`Dropped ${droppedTurns} oldest memory turn(s), kept latest ${memoryBlock.items.length}`);
      }
    }
  }

  // Stage 3: Drop stale error-only observations FIRST, then fairly compact SQL rows per table
  if (measured.estimatedTokens > limit) {
    const sqlBlock = workingBlocks.find((b) => b.kind === 'sql_rows' && !b.protected);
    if (sqlBlock) {
      if (Array.isArray(sqlBlock.items) && sqlBlock.items.length > 0) {
        // 3a. Prune earlier error-only steps BEFORE capping any live SQL rows!
        while (measured.estimatedTokens > limit && sqlBlock.items.length > 1) {
          const earlierItems = sqlBlock.items.slice(0, -1);
          const errorOnlyIdx = earlierItems.findIndex((it) => {
            const results = Array.isArray(it?.results) ? it.results : [];
            const hasSqlData = results.some(
              (r) =>
                r &&
                r.ok === true &&
                (r.tool_name === 'query_tables_with_lookup' ||
                  Array.isArray(r.rows) ||
                  r.cross_table_evaluation)
            );
            return !hasSqlData;
          });
          if (errorOnlyIdx === -1) break;
          sqlBlock.items.splice(errorOnlyIdx, 1);
          trimmed = true;
          trimLog.push('Dropped earlier error-only observation before trimming live SQL rows');
          measured = measureBlocks(workingBlocks);
        }

        if (measured.estimatedTokens > limit) {
          sqlBlock.items = sqlBlock.items.map((item) =>
            compactSqlObservationItem(item, null, false, priorityTokens)
          );
          trimmed = true;
          trimLog.push('Compacted SQL row prose columns');
          measured = measureBlocks(workingBlocks);

          const compactRrfBeforeRowTrim = () => {
            const chunkBlock = workingBlocks.find((b) => b.kind === 'rrf_chunks' && !b.protected);
            if (chunkBlock && Array.isArray(chunkBlock.items) && chunkBlock.items.length > 0) {
              chunkBlock.items = chunkBlock.items.map((c) => {
                const next = { ...c };
                const capLen = next.isReferencedDocument ? 1200 : 180;
                if (typeof next.raw_text === 'string' && next.raw_text.length > capLen) {
                  next.raw_text = next.raw_text.slice(0, capLen);
                } else if (typeof next.text === 'string' && next.text.length > capLen) {
                  next.text = next.text.slice(0, capLen);
                }
                return next;
              });
              trimmed = true;
              trimLog.push('Applied excerpt cap on top RRF chunks');
              measured = measureBlocks(workingBlocks);
            }
          };

          const caps = [
            { cap: null, strip: true, shrinkChunksFirst: false },
            { cap: null, strip: true, shrinkChunksFirst: true },
            { cap: 40, strip: true, shrinkChunksFirst: false },
            { cap: 30, strip: true, shrinkChunksFirst: false },
            { cap: 24, strip: true, shrinkChunksFirst: false },
            { cap: 16, strip: true, shrinkChunksFirst: false },
            { cap: 10, strip: true, shrinkChunksFirst: false },
          ];
          let chunksShrunk = false;
          for (const { cap, strip, shrinkChunksFirst } of caps) {
            if (measured.estimatedTokens <= limit) break;
            if (shrinkChunksFirst && !chunksShrunk) {
              compactRrfBeforeRowTrim();
              chunksShrunk = true;
              if (measured.estimatedTokens <= limit) break;
            }
            if (cap !== null || !chunksShrunk) {
              sqlBlock.items = sqlBlock.items.map((item) =>
                compactSqlObservationItem(item, cap, strip, priorityTokens)
              );
              trimmed = true;
              trimLog.push(`Capped SQL rows fairly (budget=${cap ?? 'unbounded'}) keeping priority matches`);
              measured = measureBlocks(workingBlocks);
            }
          }
        }
      } else if (typeof sqlBlock.content === 'string' && sqlBlock.content.length > 600) {
        try {
          const parsed = JSON.parse(sqlBlock.content);
          sqlBlock.content = JSON.stringify(
            Array.isArray(parsed)
              ? parsed.map((item) => compactSqlObservationItem(item, 10, false, priorityTokens))
              : compactSqlObservationItem(parsed, 10, false, priorityTokens)
          );
          trimmed = true;
          trimLog.push('Compacted serialized sql_rows JSON');
          measured = measureBlocks(workingBlocks);
        } catch {
          const keepChars = Math.max(400, Math.floor((limit - (measured.estimatedTokens - estimateTokens(sqlBlock.content))) * 3.2));
          if (sqlBlock.content.length > keepChars) {
            sqlBlock.content = `${sqlBlock.content.slice(0, keepChars)}...[compacted]`;
            trimmed = true;
            trimLog.push('Truncated raw sql_rows content to fit token budget');
            measured = measureBlocks(workingBlocks);
          }
        }
      }
    }
  }

  // Stage 3b: Compact verbose workspace_rules bodies in reverse priority order.
  // NEVER truncate short text rules (<= 420 chars) so critical governance instructions stay intact!
  if (measured.estimatedTokens > limit) {
    const rulesBlock = workingBlocks.find((b) => b.kind === 'workspace_rules' && !b.protected);
    if (rulesBlock && Array.isArray(rulesBlock.items) && rulesBlock.items.length > 0) {
      for (const capChars of [1400, 1000, 680, 440, 320]) {
        if (measured.estimatedTokens <= limit) break;
        rulesBlock.items = rulesBlock.items.map((r, idx) => {
          if (!r || typeof r !== 'object') return r;
          const rawLen = String(r.resolved_content || '').length;
          if (r.rule_type === 'text' && rawLen <= 420 && capChars >= 440) {
            return { ...r, _maxChars: 420 };
          }
          const effectiveCap = idx === 0 && capChars >= 440 ? Math.min(1800, capChars + 300) : capChars;
          return { ...r, _maxChars: effectiveCap };
        });
        trimmed = true;
        trimLog.push(`Compacted verbose workspace_rules bodies to <=${capChars} chars`);
        measured = measureBlocks(workingBlocks);
      }
    } else if (rulesBlock && typeof rulesBlock.content === 'string' && rulesBlock.content.length > 500) {
      rulesBlock.content = `${rulesBlock.content.slice(0, 497)}...`;
      trimmed = true;
      trimLog.push('Compacted workspace_rules text block');
      measured = measureBlocks(workingBlocks);
    }
  }

  // Stage 3c: Compact working_set block if still over budget
  if (measured.estimatedTokens > limit) {
    const wsBlock = workingBlocks.find((b) => b.kind === 'working_set' && !b.protected);
    if (wsBlock && typeof wsBlock.content === 'string' && wsBlock.content.length > 500) {
      wsBlock.content = `${wsBlock.content.slice(0, 497)}...`;
      trimmed = true;
      trimLog.push('Compacted working_set block');
      measured = measureBlocks(workingBlocks);
    }
  }

  // Stage 3d: Drop older SQL observation items & tighten below 10 rows ONLY after rules & working_set
  // are compacted. NEVER drop the last item containing real SQL rows when a later item is guard/error-only!
  if (measured.estimatedTokens > limit) {
    const sqlBlock = workingBlocks.find((b) => b.kind === 'sql_rows' && !b.protected);
    if (sqlBlock && Array.isArray(sqlBlock.items) && sqlBlock.items.length > 0) {
      const hasRealSqlData = (it) => {
        const results = Array.isArray(it?.results) ? it.results : [];
        return results.some(
          (r) =>
            r &&
            r.ok === true &&
            (r.tool_name === 'query_tables_with_lookup' ||
              (Array.isArray(r.rows) && r.rows.length > 0) ||
              r.cross_table_evaluation)
        );
      };
      const pruneOldestSqlSafely = () => {
        let lastDataIdx = -1;
        for (let i = sqlBlock.items.length - 1; i >= 0; i -= 1) {
          if (hasRealSqlData(sqlBlock.items[i])) {
            lastDataIdx = i;
            break;
          }
        }
        const latestIsGuardOrError = lastDataIdx >= 0 && lastDataIdx < sqlBlock.items.length - 1;
        while (measured.estimatedTokens > limit && sqlBlock.items.length > (latestIsGuardOrError ? 2 : 1)) {
          const dropIdx = sqlBlock.items.findIndex((it, idx) => idx < sqlBlock.items.length - 1 && !hasRealSqlData(it));
          if (dropIdx >= 0) {
            sqlBlock.items.splice(dropIdx, 1);
            trimLog.push('Dropped older non-SQL/guard observation entry from sql_rows');
          } else if (lastDataIdx > 0) {
            sqlBlock.items.splice(0, 1);
            lastDataIdx -= 1;
            trimLog.push('Dropped oldest SQL observation entry from sql_rows');
          } else {
            break;
          }
          trimmed = true;
          measured = measureBlocks(workingBlocks);
        }
      };

      pruneOldestSqlSafely();
      for (const lowCap of [6, 4]) {
        if (measured.estimatedTokens <= limit) break;
        sqlBlock.items = sqlBlock.items.map((item) =>
          compactSqlObservationItem(item, lowCap, true, priorityTokens)
        );
        trimmed = true;
        trimLog.push(`Capped SQL rows fairly (budget=${lowCap}) keeping priority matches`);
        measured = measureBlocks(workingBlocks);
      }

      if (measured.estimatedTokens > limit && sqlBlock.items.length === 1) {
        sqlBlock.items = sqlBlock.items.map((item) =>
          compactSqlObservationItem(item, 3, true, priorityTokens)
        );
        trimmed = true;
        trimLog.push('Applied compact multi-table <=3 row summary per table');
        measured = measureBlocks(workingBlocks);

        if (measured.estimatedTokens > limit) {
          sqlBlock.items = sqlBlock.items.map((item) =>
            compactSqlObservationItem(item, 2, true, priorityTokens)
          );
          trimmed = true;
          trimLog.push('Applied strict <=2 row summary per table');
          measured = measureBlocks(workingBlocks);
        }
      }
    }
  }

  // Final safeguard only on non-protected dynamic chunks/memory text if still marginally over
  if (measured.estimatedTokens > limit) {
    const chunkBlock = workingBlocks.find((b) => b.kind === 'rrf_chunks' && !b.protected);
    if (chunkBlock && Array.isArray(chunkBlock.items) && chunkBlock.items.length > 0) {
      chunkBlock.items = chunkBlock.items.map((c) => {
        const next = { ...c };
        const capLen = next.isReferencedDocument ? (limit >= 2500 ? 1100 : 750) : 160;
        if (typeof next.raw_text === 'string' && next.raw_text.length > capLen) {
          next.raw_text = next.raw_text.slice(0, capLen);
        } else if (typeof next.text === 'string' && next.text.length > capLen) {
          next.text = next.text.slice(0, capLen);
        }
        return next;
      });
      trimmed = true;
      trimLog.push('Applied final excerpt cap on RRF chunks');
      measured = measureBlocks(workingBlocks);
    }
  }

  // Stage 4: Drop remaining memory FIRST before hard-truncating referenced document chunks
  if (measured.estimatedTokens > limit) {
    const memBlock = workingBlocks.find((b) => b.kind === 'memory' && !b.protected);
    if (memBlock && Array.isArray(memBlock.items) && memBlock.items.length > 0) {
      memBlock.items = [];
      trimmed = true;
      trimLog.push('Dropped remaining memory block to satisfy hard ceiling');
      measured = measureBlocks(workingBlocks);
    }
  }
  if (measured.estimatedTokens > limit) {
    const chunkBlock = workingBlocks.find((b) => b.kind === 'rrf_chunks' && !b.protected);
    if (chunkBlock && Array.isArray(chunkBlock.items) && chunkBlock.items.length > 0) {
      const caps = [900, 650, 450, 300, 200];
      for (const maxLen of caps) {
        if (measured.estimatedTokens <= limit) break;
        chunkBlock.items = chunkBlock.items.map((c) => {
          const next = { ...c };
          const effectiveCap = maxLen;
          if (typeof next.raw_text === 'string' && next.raw_text.length > effectiveCap) {
            next.raw_text = next.raw_text.slice(0, effectiveCap);
          } else if (typeof next.text === 'string' && next.text.length > effectiveCap) {
            next.text = next.text.slice(0, effectiveCap);
          }
          return next;
        });
        trimmed = true;
        trimLog.push(`Hard-compacted rrf_chunks (incl. referenced docs) to <=${maxLen} chars`);
        measured = measureBlocks(workingBlocks);
      }
      while (measured.estimatedTokens > limit && chunkBlock.items.length > 2) {
        const dropIdx = chunkBlock.items.findIndex((c) => !c?.isReferencedDocument);
        const removeAt = dropIdx >= 0 ? dropIdx : 0;
        chunkBlock.items.splice(removeAt, 1);
        trimmed = true;
        trimLog.push('Hard-dropped excess lowest-priority chunk to satisfy hard ceiling');
        measured = measureBlocks(workingBlocks);
      }
    }
  }
  if (measured.estimatedTokens > limit) {
    const sqlBlock = workingBlocks.find((b) => b.kind === 'sql_rows' && !b.protected);
    if (sqlBlock && Array.isArray(sqlBlock.items) && sqlBlock.items.length > 1) {
      const hasRealRows = (it) =>
        Array.isArray(it?.results) &&
        it.results.some((r) => r?.ok === true && Array.isArray(r.rows) && r.rows.length > 0);
      let lastSqlIdx = -1;
      for (let i = sqlBlock.items.length - 1; i >= 0; i -= 1) {
        if (hasRealRows(sqlBlock.items[i])) {
          lastSqlIdx = i;
          break;
        }
      }
      if (lastSqlIdx >= 0 && lastSqlIdx < sqlBlock.items.length - 1) {
        sqlBlock.items = [sqlBlock.items[lastSqlIdx], sqlBlock.items[sqlBlock.items.length - 1]];
        trimLog.push('Hard-trimmed sql_rows to latest real SQL data + latest guard/error');
      } else {
        sqlBlock.items = sqlBlock.items.slice(-1);
        trimLog.push('Hard-trimmed sql_rows to latest observation');
      }
      trimmed = true;
      measured = measureBlocks(workingBlocks);
    }
    if (measured.estimatedTokens > limit && sqlBlock && Array.isArray(sqlBlock.items) && sqlBlock.items.length > 0) {
      sqlBlock.items = sqlBlock.items.map((item) => compactSqlObservationItem(item, 2, true, priorityTokens));
      trimmed = true;
      trimLog.push('Hard-compacted sql_rows observation to <=2 rows/table');
      measured = measureBlocks(workingBlocks);
    }
  }

  const finalBlocks = workingBlocks.map((b) => ({
    ...b,
    renderedText: renderBlockText(b),
  }));

  return {
    blocks: finalBlocks,
    systemPrompt: measured.systemPrompt,
    userPrompt: measured.userPrompt,
    estimatedTokens: measured.estimatedTokens,
    trimmed,
    trimLog,
  };
}

module.exports = {
  DEFAULT_MAX_INPUT_TOKENS,
  DEFAULT_HARD_CEILING_TOKENS,
  TOKEN_ALLOCATION_GUIDE,
  estimateTokens,
  enforceTokenBudget,
  compactSqlRowObject,
  summarizeObservationToOneLine,
};
