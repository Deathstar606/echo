require('../src/config/env');

const crypto = require('node:crypto');
const http = require('node:http');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const app = require('../src/app');
const { getPool, query, withReadOnlyTransaction } = require('../db');
const {
  WORKFLOW_STORE,
  saveWorkflowState,
  loadWorkflowState,
} = require('../src/services/operations/socraticWorkflowStore');
const {
  listWorkspaceRules,
  getRuleTitlesIndex,
  fetchRulesByIdsOrTitles,
  createWorkspaceRule,
  updateWorkspaceRule,
  deleteWorkspaceRule,
} = require('../src/services/rules/workspaceRulesService');
const { runPhase4Migration } = require('../src/db/migrations/phase4_rules_and_working_set');
const { verifyCitations } = require('../src/services/rag/crossRagService');

async function requestJson(baseUrl, method, urlPath, body = null, headers = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== null ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

describe('Step 1 Foundation Layer (Live PostgreSQL)', () => {
  let targetWorkspaceId = null;
  let targetOwnerId = null;
  let targetDocId = null;
  let targetDocOriginalIsRule = false;
  let targetDocOriginalIsActive = true;
  let server = null;
  let baseUrl = '';

  before(async () => {
    const pool = getPool();
    await runPhase4Migration(pool);

    const wsDocRes = await query(`
      SELECT w.id AS workspace_id,
             w.user_id AS owner_id,
             d.doc_id,
             d.filename,
             COALESCE(d.is_rule, false) AS is_rule,
             COALESCE(d.is_active, true) AS is_active
      FROM workspaces w
      JOIN workspace_documents d ON d.workspace_id = w.id
      WHERE COALESCE(d.is_active, true) = true
        AND d.chunk_count > 0
      ORDER BY d.created_at ASC
      LIMIT 1;
    `);

    assert.ok(
      wsDocRes.rows && wsDocRes.rows.length > 0,
      'Expected at least one workspace with an active document in PostgreSQL'
    );

    targetWorkspaceId = wsDocRes.rows[0].workspace_id;
    targetOwnerId = wsDocRes.rows[0].owner_id;
    targetDocId = wsDocRes.rows[0].doc_id;
    targetDocOriginalIsRule = Boolean(wsDocRes.rows[0].is_rule);
    targetDocOriginalIsActive = Boolean(wsDocRes.rows[0].is_active);

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (targetDocId && targetWorkspaceId) {
      await query(
        `UPDATE workspace_documents SET is_rule = $3, is_active = $4 WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId, targetDocOriginalIsRule, targetDocOriginalIsActive]
      ).catch(() => {});
      await query(
        `UPDATE workspace_document_chunks SET is_active = $3 WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId, targetDocOriginalIsActive]
      ).catch(() => {});
    }

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }

    try {
      await getPool().end();
    } catch {
      // Ignore pool shutdown errors
    }
  });

  it('withReadOnlyTransaction allows SELECT 1 and hard-rejects DDL/DML with PG 25006', async () => {
    const selectValue = await withReadOnlyTransaction(async (client) => {
      const res = await client.query('SELECT 1 AS ok;');
      return res.rows[0].ok;
    });
    assert.equal(selectValue, 1);

    await assert.rejects(
      () =>
        withReadOnlyTransaction(async (client) => {
          await client.query('CREATE TEMP TABLE _step1_ro_probe (id INT);');
        }),
      (err) => {
        assert.equal(err.code, '25006');
        return true;
      }
    );

    await assert.rejects(
      () =>
        withReadOnlyTransaction(async (client) => {
          await client.query(
            `INSERT INTO workspace_rules (workspace_id, title, rule_type, content)
             VALUES ($1, 'Should Fail RO', 'text', 'Nope');`,
            [targetWorkspaceId]
          );
        }),
      (err) => {
        assert.equal(err.code, '25006');
        return true;
      }
    );
  });

  it('saveWorkflowState awaits PostgreSQL persistence and survives in-memory cache eviction', async () => {
    const workflowId = crypto.randomUUID();
    const payload = {
      workflow_id: workflowId,
      business_id: targetWorkspaceId,
      status: 'CLARIFICATION_REQUIRED',
      prompt: 'Step 1 foundation workflow persistence test',
      marker: 'awaited-pg-check',
    };

    try {
      await saveWorkflowState(payload);
      // Clear only this key from in-memory map so loadWorkflowState must query PostgreSQL
      WORKFLOW_STORE.delete(workflowId);

      const loaded = await loadWorkflowState(workflowId);
      assert.ok(loaded, 'Expected loadWorkflowState to retrieve persisted row from PostgreSQL');
      assert.equal(loaded.workflow_id, workflowId);
      assert.equal(loaded.marker, 'awaited-pg-check');
      assert.equal(loaded.status, 'CLARIFICATION_REQUIRED');
    } finally {
      WORKFLOW_STORE.delete(workflowId);
      await query(`DELETE FROM socratic_workflows WHERE workflow_id = $1;`, [workflowId]).catch(
        () => {}
      );
    }
  });

  it('workspaceRulesService supports text & document rule CRUD, compact index, and fuzzy lookup', async () => {
    const createdIds = [];
    try {
      const textRule = await createWorkspaceRule(targetWorkspaceId, {
        title: 'Inventory Safety Buffer Policy',
        rule_type: 'text',
        content: 'Maintain at least 15 reserve units in stock before fulfilling backorders.',
        priority: 10,
      });
      createdIds.push(textRule.id);
      assert.equal(textRule.rule_type, 'text');
      assert.equal(textRule.is_active, true);

      const docRule = await createWorkspaceRule(targetWorkspaceId, {
        title: 'Vendor SLA Contract Rule',
        rule_type: 'document',
        doc_id: targetDocId,
        priority: 20,
      });
      createdIds.push(docRule.id);
      assert.equal(docRule.rule_type, 'document');
      assert.equal(docRule.doc_id, targetDocId);

      const docFlagRes = await query(
        `SELECT is_rule FROM workspace_documents WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId]
      );
      assert.equal(Boolean(docFlagRes.rows[0]?.is_rule), true);

      const listed = await listWorkspaceRules(targetWorkspaceId);
      assert.ok(listed.some((r) => r.id === textRule.id));
      assert.ok(listed.some((r) => r.id === docRule.id));

      const index = await getRuleTitlesIndex(targetWorkspaceId);
      const indexedText = index.find((r) => r.id === textRule.id);
      assert.ok(indexedText);
      assert.equal(indexedText.title, 'Inventory Safety Buffer Policy');
      assert.equal('content' in indexedText, false, 'Index must stay compact without rule content');

      const fuzzyMatches = await fetchRulesByIdsOrTitles(targetWorkspaceId, {
        titleQueries: ['per our buffer rule'],
      });
      assert.ok(fuzzyMatches.some((r) => r.id === textRule.id));
      const matchedText = fuzzyMatches.find((r) => r.id === textRule.id);
      assert.equal(matchedText.resolution_mode, 'verbatim_text');
      assert.match(matchedText.resolved_content, /15 reserve units/i);

      const docMatches = await fetchRulesByIdsOrTitles(targetWorkspaceId, {
        ruleIds: [docRule.id],
        searchQuery: 'policy requirements',
      });
      assert.ok(docMatches.some((r) => r.id === docRule.id));
      assert.ok(
        String(docMatches.find((r) => r.id === docRule.id).resolved_content || '').trim().length > 0
      );

      const paused = await updateWorkspaceRule(targetWorkspaceId, textRule.id, {
        is_active: false,
        priority: 50,
      });
      assert.equal(paused.is_active, false);
      assert.equal(paused.priority, 50);

      const activeOnly = await listWorkspaceRules(targetWorkspaceId, { activeOnly: true });
      assert.equal(
        activeOnly.some((r) => r.id === textRule.id),
        false
      );

      await deleteWorkspaceRule(targetWorkspaceId, docRule.id);
      await deleteWorkspaceRule(targetWorkspaceId, textRule.id);

      const docFlagAfterDelete = await query(
        `SELECT is_rule FROM workspace_documents WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId]
      );
      assert.equal(Boolean(docFlagAfterDelete.rows[0]?.is_rule), false);
    } finally {
      for (const id of createdIds) {
        await query(`DELETE FROM workspace_rules WHERE id = $1;`, [id]).catch(() => {});
      }
      await query(
        `UPDATE workspace_documents SET is_rule = $3 WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId, targetDocOriginalIsRule]
      ).catch(() => {});
    }
  });

  it('HTTP routes toggle document is_active across documents & chunks and expose rules CRUD', async () => {
    const authHeaders = targetOwnerId ? { 'x-user-id': targetOwnerId } : {};
    let createdRuleId = null;

    try {
      // 1. Toggle document active -> false
      const deactivateRes = await requestJson(
        baseUrl,
        'PATCH',
        `/api/workspaces/${targetWorkspaceId}/documents/${targetDocId}/active`,
        { is_active: false },
        authHeaders
      );
      assert.equal(deactivateRes.status, 200);
      assert.equal(deactivateRes.json.is_active, false);

      const docCheckFalse = await query(
        `SELECT is_active FROM workspace_documents WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId]
      );
      assert.equal(Boolean(docCheckFalse.rows[0]?.is_active), false);

      const chunkCheckFalse = await query(
        `SELECT COUNT(*)::int AS active_cnt
         FROM workspace_document_chunks
         WHERE workspace_id = $1 AND doc_id = $2 AND is_active = true;`,
        [targetWorkspaceId, targetDocId]
      );
      assert.equal(Number(chunkCheckFalse.rows[0]?.active_cnt), 0);

      // 2. Toggle document active -> true
      const reactivateRes = await requestJson(
        baseUrl,
        'PATCH',
        `/api/workspaces/${targetWorkspaceId}/documents/${targetDocId}/active`,
        { is_active: true },
        authHeaders
      );
      assert.equal(reactivateRes.status, 200);
      assert.equal(reactivateRes.json.is_active, true);

      const chunkCheckTrue = await query(
        `SELECT COUNT(*)::int AS inactive_cnt
         FROM workspace_document_chunks
         WHERE workspace_id = $1 AND doc_id = $2 AND is_active = false;`,
        [targetWorkspaceId, targetDocId]
      );
      assert.equal(Number(chunkCheckTrue.rows[0]?.inactive_cnt), 0);

      // 3. Rules HTTP CRUD smoke check
      const postRes = await requestJson(
        baseUrl,
        'POST',
        `/api/workspaces/${targetWorkspaceId}/rules`,
        {
          title: 'HTTP Route Verification Rule',
          rule_type: 'text',
          content: 'Verify CRUD route roundtrip.',
        },
        authHeaders
      );
      assert.equal(postRes.status, 201);
      createdRuleId = postRes.json?.rule?.id;
      assert.ok(createdRuleId);

      const getRes = await requestJson(
        baseUrl,
        'GET',
        `/api/workspaces/${targetWorkspaceId}/rules`,
        null,
        authHeaders
      );
      assert.equal(getRes.status, 200);
      assert.ok(getRes.json.rules.some((r) => r.id === createdRuleId));

      const patchRes = await requestJson(
        baseUrl,
        'PATCH',
        `/api/workspaces/${targetWorkspaceId}/rules/${createdRuleId}`,
        { is_active: false },
        authHeaders
      );
      assert.equal(patchRes.status, 200);
      assert.equal(patchRes.json.rule.is_active, false);

      const delRes = await requestJson(
        baseUrl,
        'DELETE',
        `/api/workspaces/${targetWorkspaceId}/rules/${createdRuleId}`,
        null,
        authHeaders
      );
      assert.equal(delRes.status, 200);
      assert.equal(delRes.json.deleted, true);
      createdRuleId = null;
    } finally {
      if (createdRuleId) {
        await query(`DELETE FROM workspace_rules WHERE id = $1;`, [createdRuleId]).catch(() => {});
      }
      await query(
        `UPDATE workspace_documents SET is_active = $3 WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId, targetDocOriginalIsActive]
      ).catch(() => {});
      await query(
        `UPDATE workspace_document_chunks SET is_active = $3 WHERE workspace_id = $1 AND doc_id = $2;`,
        [targetWorkspaceId, targetDocId, targetDocOriginalIsActive]
      ).catch(() => {});
    }
  });

  it('GET /api/workspace/documents supports includeInactive=true with is_active/is_rule and verifyCitations drops fabricated sources', async () => {
    const authHeaders = targetOwnerId ? { 'X-User-Id': String(targetOwnerId) } : {};
    try {
      const muteRes = await requestJson(
        baseUrl,
        'PATCH',
        `/api/workspaces/${targetWorkspaceId}/documents/${targetDocId}/active`,
        { is_active: false },
        authHeaders
      );
      assert.equal(muteRes.status, 200);

      const defaultList = await requestJson(
        baseUrl,
        'GET',
        `/api/workspace/documents?business_id=${targetWorkspaceId}`,
        null,
        authHeaders
      );
      assert.equal(defaultList.status, 200);
      assert.equal(
        defaultList.json.documents.some((d) => d.doc_id === targetDocId),
        false,
        'Default GET /api/workspace/documents must omit muted docs'
      );

      const allList = await requestJson(
        baseUrl,
        'GET',
        `/api/workspace/documents?business_id=${targetWorkspaceId}&includeInactive=true`,
        null,
        authHeaders
      );
      assert.equal(allList.status, 200);
      const mutedEntry = allList.json.documents.find((d) => d.doc_id === targetDocId);
      assert.ok(mutedEntry, 'includeInactive=true must include muted docs');
      assert.equal(mutedEntry.is_active, false);
      assert.equal(typeof mutedEntry.is_rule, 'boolean');

      const verified = verifyCitations(
        [
          { source_type: 'document', source_name: 'known.pdf', locator: 'p1', excerpt: 'ok' },
          { source_type: 'document', source_name: 'ghost.pdf', locator: 'p9', excerpt: 'fake' },
        ],
        [{ source_type: 'document', source_name: 'known.pdf', locator: 'p1', excerpt: 'ok' }]
      );
      assert.equal(verified.length, 1);
      assert.equal(verified[0].source_name, 'known.pdf');
    } finally {
      await requestJson(
        baseUrl,
        'PATCH',
        `/api/workspaces/${targetWorkspaceId}/documents/${targetDocId}/active`,
        { is_active: targetDocOriginalIsActive },
        authHeaders
      ).catch(() => {});
    }
  });
});
