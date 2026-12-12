export const SQL = `
CREATE TABLE IF NOT EXISTS library_items (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  space TEXT NOT NULL CHECK (space IN ('personal', 'team')),
  space_id TEXT NOT NULL,
  parent_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('folder', 'file', 'link')),
  name TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  object_key TEXT,
  url TEXT,
  sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public', 'internal', 'confidential')),
  owner_id TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    (kind = 'file' AND object_key IS NOT NULL AND url IS NULL)
    OR (kind = 'link' AND url IS NOT NULL AND object_key IS NULL AND size_bytes = 0)
    OR (kind = 'folder' AND object_key IS NULL AND url IS NULL AND size_bytes = 0)
  )
);
CREATE INDEX IF NOT EXISTS idx_library_tenant_space ON library_items(tenant_id, space, space_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_library_parent ON library_items(tenant_id, parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_library_sibling_name ON library_items(
  tenant_id, space, space_id, (COALESCE(parent_id, '')), (lower(name))
);
`;
