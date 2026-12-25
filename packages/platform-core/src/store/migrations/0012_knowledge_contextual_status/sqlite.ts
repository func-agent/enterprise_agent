/**
 * 知识文档的后台 Contextual 状态（SQLite）：contextual_status / contextual_error / contextual_updated_at。
 * ⚠ 自包含；与 init() 的 addColumnIfMissing 列定义一致。
 */
export const SQL = `
ALTER TABLE knowledge_docs ADD COLUMN contextual_status TEXT;
ALTER TABLE knowledge_docs ADD COLUMN contextual_error TEXT;
ALTER TABLE knowledge_docs ADD COLUMN contextual_updated_at TEXT;
`;
