/**
 * 知识文档的后台 Contextual 状态（PostgreSQL）。
 * ⚠ 自包含；与 SQLite 版同构。
 */
export const SQL = `
ALTER TABLE knowledge_docs ADD COLUMN IF NOT EXISTS contextual_status TEXT;
ALTER TABLE knowledge_docs ADD COLUMN IF NOT EXISTS contextual_error TEXT;
ALTER TABLE knowledge_docs ADD COLUMN IF NOT EXISTS contextual_updated_at TEXT;
`;
