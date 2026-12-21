/**
 * 技能触发规则表（PostgreSQL）。
 *
 * ⚠ 与 SQLite 版**逐字一致**（`tests/skill-migration-parity.test.ts` 守这条）。
 */
export const SQL = `
CREATE TABLE IF NOT EXISTS skill_triggers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL CHECK (mode IN ('body','recommend')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_triggers_tenant ON skill_triggers(tenant_id, enabled);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS skill_ids TEXT NOT NULL DEFAULT '[]';
`;
