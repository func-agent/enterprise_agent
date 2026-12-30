import { gzipSync, gunzipSync } from 'node:zlib';

/**
 * 知识库 PDF 支持 —— 分块表（父子两级）与审批暂存表。
 *
 * 设计见 `docs/knowledge-pdf-design.md`（v2.1）：
 * - `knowledge_chunks`：PDF 文档切分后的父块 / 子块；检索只索引 child，命中后按
 *   `parent_id` 取父块返回给生成侧；`section_path` / `page_no` 用于引用与展示。
 * - `knowledge_doc_staging`：审批前暂存解析结果（Markdown + 分块），审批单 args 只带
 *   `stagingId`，避免把整篇正文塞进 `approvals.args`；TTL 到期惰性清理。
 *
 * ⚠ DDL 同时被两处使用：
 * 1. 运行时 schema（SQLite / PostgreSQL 的 `*_METADATA_SCHEMA`）；
 * 2. 迁移 `0009_knowledge_pdf`（自包含，不 import 本文件 —— 一致性由
 *    `tests/knowledge-pdf-parity.test.ts` 守住；改这里必须同步改迁移）。
 */

export interface KnowledgeChunkRecord {
  id: string;
  tenantId: string;
  docId: string;
  level: 'parent' | 'child';
  /** child 指向所属 parent；parent 为 undefined */
  parentId?: string;
  chunkIndex: number;
  chunkType: string;
  sectionPath?: string;
  /** child：块首所在页（1 起） */
  pageNo?: number;
  /** 跨页块结束页 */
  pageEnd?: number;
  /** JSON 数组文本（VLM / 版式解析器才有） */
  bbox?: string;
  /** P1 Contextual Retrieval：块背景说明 */
  contextSummary?: string;
  content: string;
  contentHash: string;
  tokenCount: number;
  createdAt: string;
}

/** 原页图片（页图预览 + 视觉检索向量；见设计文档第十节） */
export interface KnowledgePageImageRecord {
  id: string;
  tenantId: string;
  docId: string;
  pageNo: number;
  objectKey: string;
  /** 视觉向量（JSON 数组文本）；未启用视觉索引或非索引页为 undefined */
  embedding?: string;
  embeddingDim: number;
  createdAt: string;
}

export function encodeKnowledgeVersionSnapshot(snapshot: string): string {
  // 历史快照按 gzip 压缩后 base64 存储（大文档多版本更省空间）；旧明文快照仍可直接读取。
  return `gz:${gzipSync(Buffer.from(snapshot, 'utf8')).toString('base64')}`;
}

export function decodeKnowledgeVersionSnapshot(stored: string): string {
  if (!stored.startsWith('gz:')) return stored;
  try {
    return gunzipSync(Buffer.from(stored.slice(3), 'base64')).toString('utf8');
  } catch {
    return stored;
  }
}

export interface KnowledgeDocVersionSummary {
  id: string;
  tenantId: string;
  docId: string;
  versionNo: number;
  title: string;
  sourceType?: string;
  docVersion?: string;
  effectiveDate?: string;
  contentLength: number;
  createdBy?: string;
  createdAt: string;
}

export interface KnowledgeDocVersion extends KnowledgeDocVersionSummary {
  /** JSON 快照：{ doc: KnowledgeDoc; chunks: KnowledgeChunkRecord[] } */
  snapshot: string;
}

export function knowledgeDocVersionFromRow(row: Record<string, unknown>): KnowledgeDocVersion {
  const str = (value: unknown): string | undefined => value === null || value === undefined ? undefined : String(value);
  return {
    id: String(row.id ?? ''),
    tenantId: String(row.tenant_id ?? ''),
    docId: String(row.doc_id ?? ''),
    versionNo: Number(row.version_no ?? 0),
    title: String(row.title ?? ''),
    sourceType: str(row.source_type),
    docVersion: str(row.doc_version),
    effectiveDate: str(row.effective_date),
    contentLength: Number(row.content_length ?? 0),
    createdBy: str(row.created_by),
    createdAt: String(row.created_at ?? ''),
    snapshot: decodeKnowledgeVersionSnapshot(String(row.snapshot ?? '{}')),
  };
}

export interface KnowledgeDocStaging {
  id: string;
  tenantId: string;
  docId: string;
  /** JSON：ParsedDocument 的 markdown + 分块（chunks 含 parent/child） */
  payload: string;
  payloadChars: number;
  sha256: string;
  objectKey: string;
  createdBy: string;
  approvalId?: string;
  createdAt: string;
  expiresAt: string;
}

export const KNOWLEDGE_PDF_SQLITE_DDL = `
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
`;

export const KNOWLEDGE_PDF_POSTGRES_DDL = `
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
`;

/** 两端通用：把数据库行映射成 KnowledgeChunkRecord */
export function knowledgeChunkFromRow(row: Record<string, unknown>): KnowledgeChunkRecord {
  const num = (value: unknown): number | undefined =>
    value === null || value === undefined ? undefined : Number(value);
  const str = (value: unknown): string | undefined =>
    value === null || value === undefined ? undefined : String(value);
  return {
    id: String(row.id ?? ''),
    tenantId: String(row.tenant_id ?? ''),
    docId: String(row.doc_id ?? ''),
    level: (String(row.level ?? 'child') === 'parent' ? 'parent' : 'child') as KnowledgeChunkRecord['level'],
    parentId: str(row.parent_id),
    chunkIndex: Number(row.chunk_index ?? 0),
    chunkType: String(row.chunk_type ?? 'text'),
    sectionPath: str(row.section_path),
    pageNo: num(row.page_no),
    pageEnd: num(row.page_end),
    bbox: str(row.bbox),
    contextSummary: str(row.context_summary),
    content: String(row.content ?? ''),
    contentHash: String(row.content_hash ?? ''),
    tokenCount: Number(row.token_count ?? 0),
    createdAt: String(row.created_at ?? ''),
  };
}

/** 两端通用：把数据库行映射成 KnowledgeDocStaging */
export function knowledgeStagingFromRow(row: Record<string, unknown>): KnowledgeDocStaging {
  const str = (value: unknown): string | undefined =>
    value === null || value === undefined ? undefined : String(value);
  return {
    id: String(row.id ?? ''),
    tenantId: String(row.tenant_id ?? ''),
    docId: String(row.doc_id ?? ''),
    payload: String(row.payload ?? ''),
    payloadChars: Number(row.payload_chars ?? 0),
    sha256: String(row.sha256 ?? ''),
    objectKey: String(row.object_key ?? ''),
    createdBy: String(row.created_by ?? ''),
    approvalId: str(row.approval_id),
    createdAt: String(row.created_at ?? ''),
    expiresAt: String(row.expires_at ?? ''),
  };
}

/** 两端通用：把数据库行映射成 KnowledgePageImageRecord */
export function knowledgePageImageFromRow(row: Record<string, unknown>): KnowledgePageImageRecord {
  const str = (value: unknown): string | undefined =>
    value === null || value === undefined ? undefined : String(value);
  return {
    id: String(row.id ?? ''),
    tenantId: String(row.tenant_id ?? ''),
    docId: String(row.doc_id ?? ''),
    pageNo: Number(row.page_no ?? 0),
    objectKey: String(row.object_key ?? ''),
    embedding: str(row.embedding),
    embeddingDim: Number(row.embedding_dim ?? 0),
    createdAt: String(row.created_at ?? ''),
  };
}

export const KNOWLEDGE_VERSIONS_SQLITE_DDL = `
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
export const KNOWLEDGE_VERSIONS_POSTGRES_DDL = `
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
