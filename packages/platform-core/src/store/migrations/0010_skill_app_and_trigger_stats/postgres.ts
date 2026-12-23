/**
 * 技能应用级绑定 + 触发规则命中统计（PostgreSQL）。
 * ⚠ 自包含；与 SQLite 版同构。
 */
export const SQL = `
ALTER TABLE skills ADD COLUMN IF NOT EXISTS app_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE skill_triggers ADD COLUMN IF NOT EXISTS hit_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_triggers ADD COLUMN IF NOT EXISTS last_hit_at TEXT;
`;
