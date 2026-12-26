export const SQL = `
CREATE TABLE IF NOT EXISTS library_item_members (
  tenant_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('user','department')),
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer','editor','owner')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, item_id, subject_type, subject_id)
);
CREATE INDEX IF NOT EXISTS idx_library_item_members_subject
  ON library_item_members(tenant_id, subject_type, subject_id);
`;
