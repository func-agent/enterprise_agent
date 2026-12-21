/**
 * 技能触发规则表（SQLite）。
 *
 * ⚠ **必须自包含**：迁移子进程（`tests/helpers/migration-child.mjs`）是**独立编译
 * 迁移目录**的 —— 目录外的模块在临时产物里不存在，一 import 就 ERR_MODULE_NOT_FOUND，
 * 子进程直接退出码 3 ⇒ 中断/并发演练全红。所以 DDL 是**内联文本**，
 * 与 `store/skill-trigger.ts` 的同名常量**逐字一致**（一致性由
 * `tests/skill-migration-parity.test.ts` 守住）。
 */
export const SQL = `
CREATE TABLE IF NOT EXISTS skill_triggers (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  mode TEXT NOT NULL CHECK (mode IN ('body','recommend')),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skill_triggers_tenant ON skill_triggers(tenant_id, enabled);
ALTER TABLE sessions ADD COLUMN skill_ids TEXT NOT NULL DEFAULT '[]';
`;
