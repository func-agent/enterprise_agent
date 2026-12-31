export const SQL = `
CREATE INDEX IF NOT EXISTS idx_library_active_order ON library_items(tenant_id, updated_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_library_active_folders ON library_items(tenant_id, name) WHERE deleted_at IS NULL AND kind = 'folder';
`;
