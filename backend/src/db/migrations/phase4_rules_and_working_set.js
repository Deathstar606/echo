const { getPool } = require('../../../db');

const MIGRATION_KEY = 'phase4_rules_and_working_set.js';

/**
 * Applies backward-compatible Phase 4 foundation tables and columns:
 * - workspace_rules (text & document policy rules)
 * - workspace_working_sets (multi-table session working sets)
 * - workspace_documents.is_rule, workspace_documents.is_customer_default
 * - workspace_table_metadata.is_customer_default
 *
 * 100% idempotent and non-destructive: never drops tables, renames columns,
 * or alters existing column types.
 *
 * @param {import('pg').Pool | null} [customPool=null]
 */
async function runPhase4Migration(customPool = null) {
  const pool = customPool || getPool();
  const isMockPool =
    !pool ||
    typeof pool.query !== 'function' ||
    typeof pool.connect !== 'function';
  if (isMockPool) {
    return { skipped: true, reason: 'non_pg_or_mock_pool' };
  }

  // 1. Workspace Rules table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspace_rules (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      title TEXT NOT NULL CHECK (char_length(btrim(title)) > 0),
      rule_type TEXT NOT NULL CHECK (rule_type IN ('text', 'document')),
      content TEXT,
      doc_id UUID REFERENCES workspace_documents(doc_id) ON DELETE CASCADE,
      is_active BOOLEAN NOT NULL DEFAULT true,
      priority INTEGER NOT NULL DEFAULT 100,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_workspace_rules_ws_active
      ON workspace_rules (workspace_id, is_active, priority ASC, created_at ASC);
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_workspace_rules_doc_id
      ON workspace_rules (doc_id);
  `);

  // 2. Multi-table Working Sets session state table
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspace_working_sets (
      workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL,
      state JSONB NOT NULL DEFAULT '{"tables":{},"links":[],"selected_sources":{"tables":[],"document_ids":[]}}'::jsonb,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (workspace_id, session_id)
    );
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_working_sets_updated
      ON workspace_working_sets (updated_at DESC);
  `);

  // 3. Backward-compatible columns on workspace_documents and workspace_table_metadata
  await pool.query(`
    ALTER TABLE workspace_documents
      ADD COLUMN IF NOT EXISTS is_rule BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS is_customer_default BOOLEAN NOT NULL DEFAULT true;
  `);
  await pool.query(`
    ALTER TABLE workspace_table_metadata
      ADD COLUMN IF NOT EXISTS is_customer_default BOOLEAN NOT NULL DEFAULT true;
  `);

  // 4. Record migration idempotently
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await pool.query(
      'INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING;',
      [MIGRATION_KEY]
    );
  } catch {
    // Non-fatal if running against minimal test schemas
  }

  return {
    skipped: false,
    migration: MIGRATION_KEY,
  };
}

if (require.main === module) {
  require('../../config/env');
  const pool = getPool();
  runPhase4Migration(pool)
    .then((summary) => {
      console.log('[Phase4Migration] Completed:', JSON.stringify(summary));
    })
    .catch((err) => {
      console.error('[Phase4Migration] Failed:', err.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      try {
        await pool.end();
      } catch {
        // Ignore pool close errors
      }
    });
}

module.exports = {
  MIGRATION_KEY,
  runPhase4Migration,
};
