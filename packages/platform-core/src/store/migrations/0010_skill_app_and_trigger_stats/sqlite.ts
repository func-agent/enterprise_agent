/**
 * 技能应用级绑定 + 触发规则命中统计（SQLite）。
 * ⚠ 自包含（不 import 迁移目录外模块）；与 init() 的 addColumnIfMissing 列定义逐字一致。
 */
export const SQL = `
ALTER TABLE skills ADD COLUMN app_ids TEXT NOT NULL DEFAULT '[]';
ALTER TABLE skill_triggers ADD COLUMN hit_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_triggers ADD COLUMN last_hit_at TEXT;
`;
