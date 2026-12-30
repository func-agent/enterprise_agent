export const SQL = `
CREATE TABLE IF NOT EXISTS knowledge_doc_versions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  version_no INTEGER NOT NULL,
  title TEXT NOT NULL,
  source_type TEXT,
  doc_version TEXT,
  effective_date TEXT,
  content_length INTEGER NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  snapshot TEXT NOT NULL,
  UNIQUE (tenant_id, doc_id, version_no)
);
CREATE INDEX IF NOT EXISTS idx_kversions_doc ON knowledge_doc_versions(tenant_id, doc_id, version_no);
`;
