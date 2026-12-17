/**
 * 技能表（SQLite）。
 *
 * ⚠ **必须自包含**：迁移子进程（`tests/helpers/migration-child.mjs`）是**独立编译
 * 迁移目录**的 —— 目录外的模块（如 `store/skill.ts`）在临时产物里不存在，
 * 一 import 就 ERR_MODULE_NOT_FOUND，子进程直接退出码 3 ⇒ 中断/并发演练全红。
 * 所以这里的 DDL 是**内联文本**，与 `store/skill.ts` 的同名常量**逐字一致**
 * （一致性由 `tests/skill-migration-parity.test.ts` 守住）。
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
