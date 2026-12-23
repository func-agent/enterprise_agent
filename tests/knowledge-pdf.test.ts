/**
 * 知识库 PDF 支持 —— 解析 / 分块 / 存储 / MCP 写入检索的回归守卫。
 * 设计见 docs/knowledge-pdf-design.md（v2.1）。
 */
import { describe, expect, it, vi } from 'vitest';
import { PdfParseError, parsePdf } from '../packages/gateway/src/knowledge/pdf.js';
import {
  chunkParsedDocument,
  materializeChunks,
  splitTableByBudget,
} from '../packages/gateway/src/knowledge/chunk.js';
import { SqliteMetadataStore, uuid, type KnowledgeChunkRecord } from '@eap/platform-core';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';
import { readFileSync } from 'node:fs';
import { makePdf } from './helpers/make-pdf.js';

const LIMITS = { maxBytes: 1024 * 1024, maxPages: 10, maxChars: 50_000, maxChunks: 100 };

const ADMIN_CTX = {
  tenant_id: 't-1',
  user_id: 'u-admin',
  role: 'platform-admin',
  dept_id: 'dept-general',
  sensitivity: 'confidential',
  session_id: 'console',
};

describe('PDF 文本层解析（P0 基线）', () => {
  it('按页抽取文本、识别标题与页码，产出结构化元素与 Markdown', async () => {
    const buf = makePdf([
      ['Employee Leave Policy', 'Article 1 Leave days', 'Staff with 1 year service get 5 days leave.'],
      ['Chapter 2 Approval', 'Manager approves the request in 3 days.'],
    ]);
    const doc = await parsePdf(buf, LIMITS);
    expect(doc.pageCount).toBe(2);
    expect(doc.parser).toBe('local-text');
    expect(doc.parserVersion).toContain('chunker@');
    const headings = doc.elements.filter((e) => e.type === 'heading').map((e) => e.text);
    expect(headings.some((h) => h.includes('Article 1'))).toBe(true);
    expect(doc.elements.some((e) => e.page === 2)).toBe(true);
    expect(doc.markdown).toContain('# Article 1');
    expect(doc.quality).toBe('ok');
  });

  it('错误分类：不是 PDF / 超大小 / 超页数 / 无文本层 / 损坏文件', async () => {
    await expect(parsePdf(Buffer.from('not a pdf'), LIMITS)).rejects.toMatchObject({ code: 'not_pdf' });
    const pdf = makePdf([['hello world '.repeat(20)]]);
    await expect(parsePdf(pdf, { ...LIMITS, maxBytes: 10 })).rejects.toMatchObject({ code: 'pdf_too_large' });
    const threePages = makePdf([['page one'], ['page two'], ['page three']]);
    await expect(parsePdf(threePages, { ...LIMITS, maxPages: 2 })).rejects.toMatchObject({ code: 'pdf_too_many_pages' });

    const empty = makePdf([[], []]);
    await expect(parsePdf(empty, LIMITS)).rejects.toMatchObject({ code: 'pdf_no_text_layer' });

    const broken = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.from('garbage-not-a-pdf')]);
    await expect(parsePdf(broken, LIMITS)).rejects.toMatchObject({ code: 'pdf_parse_failed' });

    // 真实加密 PDF 夹具（qpdf --encrypt 256 位）：必须归到 pdf_encrypted，而不是笼统解析失败
    const encrypted = readFileSync(new URL('./fixtures/knowledge/encrypted.pdf', import.meta.url));
    await expect(parsePdf(encrypted, LIMITS)).rejects.toMatchObject({ code: 'pdf_encrypted' });
  });

  it('解析失败抛出的是带错误码的 PdfParseError', async () => {
    try {
      await parsePdf(Buffer.from('x'), LIMITS);
      throw new Error('should throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PdfParseError);
      expect((err as PdfParseError).status).toBe(422);
    }
  });
});

describe('结构感知父子分块', () => {
  const parsed = {
    parser: 'local-text',
    parserVersion: 'test',
    pageCount: 2,
    markdown: '',
    quality: 'ok' as const,
    warnings: [],
    charCount: 100,
    elements: [
      { type: 'heading' as const, page: 1, text: '一、总则', level: 2 },
      { type: 'paragraph' as const, page: 1, text: '第一条 本制度适用于全体员工，入职满一年可享受带薪年假。'.repeat(3) },
      { type: 'heading' as const, page: 2, text: '二、附表', level: 2 },
      { type: 'table' as const, page: 2, text: '司龄\t年假天数\n1-3年\t5 天\n3-5年\t10 天' },
    ],
  };

  it('不跨章节：每节独立 sectionPath；表格整表成块；child 指向 parent', () => {
    const drafts = chunkParsedDocument(parsed, { docTitle: '年假制度', chunkTargetTokens: 200, parentTargetTokens: 600 });
    const parents = drafts.filter((d) => d.level === 'parent');
    const children = drafts.filter((d) => d.level === 'child');
    expect(parents.length).toBeGreaterThanOrEqual(2);
    expect(parents[0]?.sectionPath).toContain('年假制度 > 一、总则');
    expect(parents[1]?.sectionPath).toContain('年假制度 > 二、附表');
    const tableChild = children.find((c) => c.chunkType === 'table');
    expect(tableChild).toBeDefined();
    expect(tableChild!.content).toContain('司龄\t年假天数');
    expect(tableChild!.content).toContain('3-5年\t10 天');
    expect(tableChild!.pageNo).toBe(2);
    // 文本块不夹带另一章节的标题正文
    const textChild = children.find((c) => c.chunkType === 'text');
    expect(textChild!.content).not.toContain('司龄');
    expect(textChild!.parentKey).toBeTruthy();
  });

  it('超长表格按行组切分并重复表头行', () => {
    const rows = ['姓名\t部门', ...Array.from({ length: 20 }, (_, i) => `员工${i}\t生产部`)];
    const parts = splitTableByBudget(rows.join('\n'), 80);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) expect(part.split('\n')[0]).toBe('姓名\t部门');
  });

  it('materializeChunks 建立 parentId 映射并生成稳定 id', () => {
    const drafts = chunkParsedDocument(parsed, { docTitle: '年假制度', chunkTargetTokens: 200 });
    let seq = 0;
    const chunks = materializeChunks(drafts, () => `id-${++seq}`);
    const parents = chunks.filter((c) => c.level === 'parent');
    const children = chunks.filter((c) => c.level === 'child');
    for (const child of children) {
      expect(parents.some((p) => p.id === child.parentId)).toBe(true);
    }
    expect(new Set(chunks.map((c) => c.id)).size).toBe(chunks.length);
  });

  it('块数超上限拒绝（pdf_too_long 语义）', () => {
    expect(() => chunkParsedDocument(parsed, { docTitle: 'x', maxChunks: 1 })).toThrow(PdfParseError);
  });
});

describe('知识库分块存储与审批暂存（SQLite 契约）', () => {
  const buildChunks = (docId: string): KnowledgeChunkRecord[] => {
    const parentId = uuid();
    return [
      { id: parentId, tenantId: 't-1', docId, level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '标题 > 一、总则', pageNo: 1, pageEnd: 2, content: '父块内容', contentHash: 'h1', tokenCount: 4, createdAt: '2026-12-22T00:00:00.000Z' },
      { id: uuid(), tenantId: 't-1', docId, level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '标题 > 一、总则', pageNo: 1, pageEnd: 1, content: '子块内容', contentHash: 'h2', tokenCount: 4, createdAt: '2026-12-22T00:00:00.000Z' },
    ];
  };

  it('事务写入 docs + chunks；按 level 查询；删除文档级联删 chunks', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const docId = 'pdf-doc-1';
    const ok = await store.upsertKnowledgeDocWithChunks(
      {
        id: docId, tenantId: 't-1', deptId: 'dept-general', title: '年假制度 PDF', content: '# 正文',
        sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
        sourceType: 'pdf', sourceName: 'leave.pdf', sourceMime: 'application/pdf', sourceSize: 1234,
        sourceSha256: 'abc', sourceObjectKey: 'knowledge/t-1/pdf-doc-1/x.pdf', pageCount: 2,
        parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
      },
      buildChunks(docId),
    );
    expect(ok).toBe(true);
    const doc = await store.getKnowledgeDoc('t-1', docId);
    expect(doc?.sourceType).toBe('pdf');
    expect(doc?.pageCount).toBe(2);
    expect(doc?.sourceName).toBe('leave.pdf');
    expect((await store.listKnowledgeChunks('t-1', docId, 'child'))).toHaveLength(1);
    expect((await store.listKnowledgeChunks('t-1', docId, 'parent'))).toHaveLength(1);
    expect(await store.listKnowledgeDeptIds('t-1')).toContain('dept-general');

    expect(await store.deleteKnowledgeDoc(docId, 't-1')).toBe(true);
    expect(await store.listKnowledgeChunks('t-1', docId)).toHaveLength(0);
    await store.close();
  });

  it('staging CRUD 与过期清理', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.createKnowledgeStaging({
      id: 's1', tenantId: 't-1', docId: 'd1', payload: '{"chunks":[]}', payloadChars: 10,
      sha256: 'abc', objectKey: 'knowledge/t-1/d1/x.pdf', createdBy: 'u-admin',
      createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z',
    });
    expect((await store.getKnowledgeStaging('t-1', 's1'))?.docId).toBe('d1');
    expect(await store.deleteExpiredKnowledgeStaging('2026-01-03T00:00:00.000Z')).toBe(1);
    expect(await store.getKnowledgeStaging('t-1', 's1')).toBeUndefined();
    await store.close();
  });
});

describe('MCP：PDF 写入工具与块级检索', () => {
  it('upsert_pdf_document 从 staging 写 docs/chunks、同步 Infinity 分块并清理 staging', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const replaceDocument = vi.fn().mockResolvedValue(true);
    const infinity = { isAvailable: true, capabilities: { vector: false, fullText: true }, search: vi.fn().mockResolvedValue([]), replaceDocument };
    const tei = { withPassagePrefix: (t: string) => t, embed: vi.fn(async (texts: string[]) => texts.map(() => [0.1, 0.2]) ) };
    const tools = createKnowledgeTools(store, { infinity: infinity as never, tei: tei as never });
    const upsertPdf = tools.find((t) => t.name === 'knowledge.upsert_pdf_document')!;
    const toolsCount = tools.filter((t) => t.name === 'knowledge.upsert_pdf_document').length;
    expect(toolsCount).toBe(1);

    const parentId = uuid();
    const childId = uuid();
    const chunks: KnowledgeChunkRecord[] = [
      { id: parentId, tenantId: 't-1', docId: 'pdf-1', level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '父块：第一条 本制度适用于全体员工。', contentHash: 'hp', tokenCount: 18, createdAt: '2026-12-22T00:00:00.000Z' },
      { id: childId, tenantId: 't-1', docId: 'pdf-1', level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '第一条 本制度适用于全体员工。', contentHash: 'hc', tokenCount: 14, createdAt: '2026-12-22T00:00:00.000Z' },
    ];
    await store.createKnowledgeStaging({
      id: 'stg-1', tenantId: 't-1', docId: 'pdf-1',
      payload: JSON.stringify({ markdown: '# 一、总则\n第一条 本制度适用于全体员工。', pageCount: 1, parseQuality: 'ok', parseVersion: 'local-text@test', chunks }),
      payloadChars: 40, sha256: 'sha', objectKey: 'knowledge/t-1/pdf-1/x.pdf', createdBy: 'u-admin',
      createdAt: '2026-12-22T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const out = await upsertPdf.handler({
      __ctx: ADMIN_CTX, stagingId: 'stg-1', id: 'pdf-1', title: '员工年假制度 PDF', deptId: 'dept-general',
      sensitivity: 'internal', sourceName: 'leave.pdf', sourceSize: 2048, sourceSha256: 'sha',
      sourceObjectKey: 'knowledge/t-1/pdf-1/x.pdf', pageCount: 1, chunkCount: 1, parseVersion: 'local-text@test',
    });
    expect(out.isError).not.toBe(true);
    const doc = await store.getKnowledgeDoc('t-1', 'pdf-1');
    expect(doc?.sourceType).toBe('pdf');
    expect(doc?.chunkCount).toBe(1);
    expect(await store.listKnowledgeChunks('t-1', 'pdf-1')).toHaveLength(2);
    expect(await store.getKnowledgeStaging('t-1', 'stg-1')).toBeUndefined();
    expect(replaceDocument).toHaveBeenCalledTimes(1);
    const rows = replaceDocument.mock.calls[0][1] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].chunkId).toBe(childId);
    expect(rows[0].pageNo).toBe(1);
    expect(rows[0].sectionPath).toBe('制度 > 一、总则');

    // —— 块级检索（BM25 降级）：命中带页码、章节与父块上下文 ——
    const search = tools.find((t) => t.name === 'knowledge.search')!;
    const hit = await search.handler({ __ctx: ADMIN_CTX, query: '本制度适用于全体员工', topK: 5 });
    expect(hit.isError).not.toBe(true);
    const hits = (hit.structuredContent as { hits: Array<Record<string, unknown>> }).hits;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].docId).toBe('pdf-1');
    expect(hits[0].pageNo).toBe(1);
    expect(hits[0].sectionPath).toBe('制度 > 一、总则');
    expect(String(hits[0].context)).toContain('父块：');
    await store.close();
  });

  it('upsert_pdf_document 拒绝非控制台会话（Agent 不可直调）', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const tools = createKnowledgeTools(store);
    const upsertPdf = tools.find((t) => t.name === 'knowledge.upsert_pdf_document')!;
    const out = await upsertPdf.handler({
      __ctx: { ...ADMIN_CTX, session_id: 'sess-chat-1' },
      stagingId: 'whatever', id: 'pdf-agent', title: 'x', deptId: 'dept-general', sensitivity: 'internal',
    });
    expect(out.isError).toBe(true);
    expect(out.content?.[0]?.text ?? '').toContain('仅供控制台');
    await store.close();
  });

  it('upsert_pdf_document 拒绝过期 staging（不会写空文档）', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const tools = createKnowledgeTools(store);
    const upsertPdf = tools.find((t) => t.name === 'knowledge.upsert_pdf_document')!;
    await store.createKnowledgeStaging({
      id: 'stg-old', tenantId: 't-1', docId: 'pdf-2', payload: '{"chunks":[]}', payloadChars: 1,
      sha256: 's', objectKey: 'k', createdBy: 'u-admin',
      createdAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z',
    });
    const out = await upsertPdf.handler({ __ctx: ADMIN_CTX, stagingId: 'stg-old', id: 'pdf-2', title: 'x', deptId: 'dept-general', sensitivity: 'internal' });
    expect(out.isError).toBe(true);
    expect(await store.getKnowledgeDoc('t-1', 'pdf-2')).toBeUndefined();
    await store.close();
  });
});
