/**
 * 资料空间后续专项：团队空间成员级 ACL + 文件版本历史（迁移 0013）。
 *
 * ⚠ DDL 同时被两处使用：
 * 1. 运行时 schema（SQLite / PostgreSQL 的 `*_METADATA_SCHEMA`）；
 * 2. 迁移 `0013_library_acl_and_versions`（自包含，不 import 本文件 ——
 *    一致性由 `tests/library-migration.test.ts` 的 parity 用例守住；改这里必须同步改迁移）。
 */
export const LIBRARY_FOLLOWUPS_SQLITE_DDL = `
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
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  sha256 TEXT,
  mime_type TEXT,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, item_id, version)
);
CREATE INDEX IF NOT EXISTS idx_library_item_versions_item
  ON library_item_versions(tenant_id, item_id, version DESC);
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

export const LIBRARY_FOLLOWUPS_POSTGRES_DDL = `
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
