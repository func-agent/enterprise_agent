/**
 * 工作流运行的应用上下文（PostgreSQL）。
 * ⚠ 自包含；与 SQLite 版同构。
 */
export const SQL = `
ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS app_id TEXT;
`;
