export const SQL = `
ALTER TABLE library_items ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS library_space_members (
  tenant_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('user','department')),
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer','editor','owner')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, space_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_library_space_members_subject
  ON library_space_members(tenant_id, subject_type, subject_id);

CREATE TABLE IF NOT EXISTS library_item_versions (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256 TEXT,
  mime_type TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, item_id, version)
);
CREATE INDEX IF NOT EXISTS idx_library_item_versions_item
  ON library_item_versions(tenant_id, item_id, version DESC);
`;
