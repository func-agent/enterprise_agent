/**
 * 知识库 PDF 存储契约 —— PostgreSQL 端（独立数据库，避免与其它测试互相 DROP）。
 *
 * 覆盖：事务写 docs + 父子分块、页图替换/查询、staging 创建/过期清理、
 * 删除文档时级联清理 chunks / page_images。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client as PgClient } from 'pg';
import { PgMetadataStore, uuid, type KnowledgeChunkRecord, type MetadataStore } from '@eap/platform-core';

const DB = 'eap_knowledge_pdf_test';
const available = Boolean(process.env.WORKFLOW_TEST_POSTGRES_URL);
const suite = available ? describe : describe.skip;

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

suite('知识库 PDF 存储契约（PostgreSQL）', () => {
  let store: MetadataStore;

  beforeAll(async () => {
    const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
    const admin = new PgClient({ connectionString: withDatabase(url, 'postgres') });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
      await admin.query(`CREATE DATABASE ${DB}`);
    } finally {
      await admin.end();
    }
    store = new PgMetadataStore(withDatabase(url, DB));
    await store.init();
    // 建独立库 + 全量 init() 迁移在并行全量下可能超过默认 20s hook 超时。
  }, 120_000);

  afterAll(async () => {
    await store?.close();
    const url = process.env.WORKFLOW_TEST_POSTGRES_URL!;
    const admin = new PgClient({ connectionString: withDatabase(url, 'postgres') });
    await admin.connect();
    try {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [DB]);
      await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    } finally {
      await admin.end();
    }
  }, 60_000);

  it('写 docs + 父子分块、页图、staging，删除文档级联清理', async () => {
    const docId = 'pg-pdf-doc-1';
    const parentId = uuid();
    const childId = uuid();
    const chunks: KnowledgeChunkRecord[] = [
      {
        id: parentId, tenantId: 't-1', docId, level: 'parent', chunkIndex: 0, chunkType: 'parent',
        sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '父块', contentHash: 'hp', tokenCount: 2,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
      {
        id: childId, tenantId: 't-1', docId, level: 'child', parentId, chunkIndex: 1, chunkType: 'text',
        sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '子块正文', contentHash: 'hc', tokenCount: 4,
        createdAt: '2026-12-23T00:00:00.000Z',
      },
    ];
    const written = await store.upsertKnowledgeDocWithChunks(
      {
        id: docId, tenantId: 't-1', deptId: 'dept-general', title: 'PG PDF 制度', content: '# 正文',
        sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-23T00:00:00.000Z',
        sourceType: 'pdf', sourceName: 'leave.pdf', sourceMime: 'application/pdf', sourceSize: 1024,
        sourceSha256: 'sha', sourceObjectKey: 'knowledge/t-1/doc/x.pdf', pageCount: 1,
        parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
      },
      chunks,
    );
    expect(written).toBe(true);
    const doc = await store.getKnowledgeDoc('t-1', docId);
    expect(doc?.sourceType).toBe('pdf');
    expect(doc?.pageCount).toBe(1);
    expect(doc?.sourceObjectKey).toBe('knowledge/t-1/doc/x.pdf');
    expect(await store.listKnowledgeChunks('t-1', docId, 'child')).toHaveLength(1);
    expect(await store.listKnowledgeChunks('t-1', docId, 'parent')).toHaveLength(1);
    const byIds = await store.getKnowledgeChunksByIds('t-1', [parentId, childId]);
    expect(byIds).toHaveLength(2);

    await store.replaceKnowledgePageImages('t-1', docId, [
      { id: uuid(), tenantId: 't-1', docId, pageNo: 1, objectKey: 'knowledge/t-1/doc/page-1.png', embedding: JSON.stringify([0.1, 0.2]), embeddingDim: 2, createdAt: '2026-12-23T00:00:00.000Z' },
    ]);
    const images = await store.listKnowledgePageImages('t-1', docId);
    expect(images).toHaveLength(1);
    expect(images[0].embeddingDim).toBe(2);
    expect(images[0].embedding).toContain('0.1');

    await store.createKnowledgeStaging({
      id: 'pg-stg-1', tenantId: 't-1', docId, payload: '{"chunks":[]}', payloadChars: 2,
      sha256: 'sha', objectKey: 'k', createdBy: 'u-admin', createdAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-02T00:00:00.000Z',
    });
    expect((await store.getKnowledgeStaging('t-1', 'pg-stg-1'))?.docId).toBe(docId);
    expect(await store.deleteExpiredKnowledgeStaging('2026-01-03T00:00:00.000Z')).toBeGreaterThanOrEqual(1);
    expect(await store.getKnowledgeStaging('t-1', 'pg-stg-1')).toBeUndefined();

    expect(await store.deleteKnowledgeDoc(docId, 't-1')).toBe(true);
    expect(await store.listKnowledgeChunks('t-1', docId)).toHaveLength(0);
    expect(await store.listKnowledgePageImages('t-1', docId)).toHaveLength(0);
  });
});
