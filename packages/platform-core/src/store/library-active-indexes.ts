/**
 * 资料空间「未删除」列表的部分索引（迁移 0018）。
 * 与 `migrations/0018_library_active_indexes/{sqlite,postgres}.ts` 逐字一致。
 */
export const LIBRARY_ACTIVE_INDEXES_SQLITE_DDL = `
CREATE INDEX IF NOT EXISTS idx_library_active_order ON library_items(tenant_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_library_active_folders ON library_items(tenant_id, name) WHERE deleted_at IS NULL AND kind = 'folder';
`;
export const LIBRARY_ACTIVE_INDEXES_POSTGRES_DDL = LIBRARY_ACTIVE_INDEXES_SQLITE_DDL;
