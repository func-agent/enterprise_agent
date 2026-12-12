export const LIBRARY_TRASH_INDEX_SQL = `CREATE UNIQUE INDEX IF NOT EXISTS idx_library_sibling_name_active ON library_items(
  tenant_id, space, space_id, (COALESCE(parent_id, '')), (lower(name))
) WHERE deleted_at IS NULL`;

export const SQL = `
ALTER TABLE library_items ADD COLUMN deleted_at TEXT;
DROP INDEX IF EXISTS idx_library_sibling_name;
${LIBRARY_TRASH_INDEX_SQL};
`;
