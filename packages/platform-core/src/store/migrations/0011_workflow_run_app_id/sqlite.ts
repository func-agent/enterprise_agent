/**
 * 工作流运行的应用上下文（SQLite）：`workflow_runs.app_id`。
 * ⚠ 自包含（不 import 迁移目录外模块）；与 init() 的 addColumnIfMissing 列定义一致。
 */
export const SQL = `
ALTER TABLE workflow_runs ADD COLUMN app_id TEXT;
`;
