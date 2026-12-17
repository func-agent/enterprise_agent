/**
 * 技能表（PostgreSQL）—— 与 SQLite 同文（字段都是 TEXT/INTEGER）。
 *
 * ⚠ 同 sqlite.ts：**必须自包含**，不能 import 迁移目录之外的模块。
 * 与 `store/skill.ts` 的常量逐字一致（见 `tests/skill-migration-parity.test.ts`）。
 */
export const SQL = `
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('platform','tenant')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL CHECK (status IN ('draft','published','archived')),
  body_md TEXT NOT NULL DEFAULT '',
  allowed_tools TEXT NOT NULL DEFAULT '[]',
  sensitivity TEXT NOT NULL DEFAULT 'internal',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  published_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_skills_skill ON skills(skill_id, version);
CREATE INDEX IF NOT EXISTS idx_skills_scope ON skills(tenant_id, scope, status);
`;
