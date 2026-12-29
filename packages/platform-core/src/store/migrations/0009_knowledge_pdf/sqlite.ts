/**
 * 知识库 PDF 支持（SQLite）。
 *
 * ⚠ **必须自包含**：迁移子进程独立编译迁移目录，不能 import 目录外模块；
 * DDL 与 `store/knowledge-pdf.ts` 的同名常量逐字一致
 * （一致性由 `tests/knowledge-pdf-parity.test.ts` 守住）。
 */
export const SQL = `
ALTER TABLE knowledge_docs ADD COLUMN source_type TEXT NOT NULL DEFAULT 'text';
ALTER TABLE knowledge_docs ADD COLUMN source_name TEXT;
ALTER TABLE knowledge_docs ADD COLUMN source_mime TEXT;
ALTER TABLE knowledge_docs ADD COLUMN source_size INTEGER;
ALTER TABLE knowledge_docs ADD COLUMN source_sha256 TEXT;
ALTER TABLE knowledge_docs ADD COLUMN source_object_key TEXT;
ALTER TABLE knowledge_docs ADD COLUMN page_count INTEGER;
ALTER TABLE knowledge_docs ADD COLUMN parse_quality TEXT;
ALTER TABLE knowledge_docs ADD COLUMN parse_version TEXT;
ALTER TABLE knowledge_docs ADD COLUMN chunk_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE knowledge_docs ADD COLUMN doc_version TEXT;
ALTER TABLE knowledge_docs ADD COLUMN effective_date TEXT;
CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('parent','child')),
  parent_id TEXT,
  chunk_index INTEGER NOT NULL,
  chunk_type TEXT NOT NULL DEFAULT 'text',
  section_path TEXT,
  page_no INTEGER,
  page_end INTEGER,
  bbox TEXT,
  context_summary TEXT,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kchunks_doc ON knowledge_chunks(tenant_id, doc_id, level, chunk_index);
CREATE INDEX IF NOT EXISTS idx_kchunks_parent ON knowledge_chunks(tenant_id, parent_id);
CREATE TABLE IF NOT EXISTS knowledge_doc_staging (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  payload_chars INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  object_key TEXT NOT NULL,
  created_by TEXT NOT NULL,
  approval_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kstaging_tenant ON knowledge_doc_staging(tenant_id, expires_at);

CREATE TABLE IF NOT EXISTS knowledge_page_images (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  page_no INTEGER NOT NULL,
  object_key TEXT NOT NULL,
  embedding TEXT,
  embedding_dim INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kpage_doc ON knowledge_page_images(tenant_id, doc_id, page_no);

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
