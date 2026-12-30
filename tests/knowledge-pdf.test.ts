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
import { MemoryCache, RedisCache, SqliteMetadataStore, uuid, type KnowledgeChunkRecord } from '@eap/platform-core';
import { createKnowledgeTools, hitPageLabel, renderHits } from '../packages/mcp-hub/src/servers/knowledge.js';
import { ParseBusyError, ParseGate } from '../packages/gateway/src/knowledge/parse-gate.js';
import { recordKnowledgeParse, renderKnowledgeParseMetrics, resetKnowledgeParseMetrics } from '../packages/gateway/src/knowledge/parse-metrics.js';
import { parseOfficeFileIsolated, resolveOfficeWorkerPath } from '../packages/gateway/src/knowledge/office-parse.js';
import { RedisParseGate } from '../packages/gateway/src/knowledge/parse-redis-gate.js';
import { UploadRateLimiter } from '../packages/gateway/src/knowledge/upload-rate-limit.js';
import { RedisUploadRateLimiter } from '../packages/gateway/src/knowledge/upload-rate-limit-redis.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeOutlinedPdf, makePdf, makePositionedPdf } from './helpers/make-pdf.js';
import {
  OfficeParseError,
  OFFICE_MIME,
  parseOfficeFile,
} from '../packages/gateway/src/knowledge/office.js';
import {
  makeDocx,
  makeOleBuffer,
  makePptx,
  makeXlsx,
  makeZip,
} from './helpers/make-office.js';

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), 'fixtures/knowledge');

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

describe('Contextual 后台回写与块级索引刷新（P1 异步化）', () => {
  const seedDoc = async (store: SqliteMetadataStore, docId: string) => {
    const parentId = uuid();
    const childId = uuid();
    await store.upsertKnowledgeDocWithChunks(
      {
        id: docId, tenantId: 't-1', deptId: 'dept-general', title: '员工年假制度', content: '第一条 本制度适用于全体员工。',
        sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
        sourceType: 'pdf', sourceName: 'leave.pdf', sourceMime: 'application/pdf', sourceSize: 2048,
        sourceSha256: 'sha', sourceObjectKey: 'knowledge/t-1/pdf-1/x.pdf', pageCount: 1,
        parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
      },
      [
        { id: parentId, tenantId: 't-1', docId, level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '父块：第一条 本制度适用于全体员工。', contentHash: 'hp', tokenCount: 18, createdAt: '2026-12-22T00:00:00.000Z' },
        { id: childId, tenantId: 't-1', docId, level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '第一条 本制度适用于全体员工。', contentHash: 'hc', tokenCount: 14, createdAt: '2026-12-22T00:00:00.000Z' },
      ],
    );
    return { parentId, childId };
  };

  it('updateKnowledgeChunkContexts 只改 context_summary，按租户限定并返回行数', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const { childId, parentId } = await seedDoc(store, 'pdf-ctx');
    const changed = await store.updateKnowledgeChunkContexts('t-1', [
      { id: childId, contextSummary: '背景：本章讲员工年假的天数' },
      { id: childId, contextSummary: '背景：本章讲员工年假的天数' },
      { id: 'missing', contextSummary: 'x' },
      { id: parentId, contextSummary: '   ' },
    ]);
    expect(changed).toBe(2);
    const chunks = await store.listKnowledgeChunks('t-1', 'pdf-ctx');
    expect(chunks.find((c) => c.id === childId)?.contextSummary).toBe('背景：本章讲员工年假的天数');
    expect(chunks.find((c) => c.id === parentId)?.contextSummary).toBeUndefined();
    // 别的租户改不动
    expect(await store.updateKnowledgeChunkContexts('t-2', [{ id: childId, contextSummary: '越权' }])).toBe(0);
    expect(await store.updateKnowledgeChunkContexts('t-1', [])).toBe(0);
    await store.close();
  });

  it('reindex_pdf_document：仅控制台内部可调，按库里的分块（含 context_summary）重建 Infinity 行', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const { childId } = await seedDoc(store, 'pdf-reindex');
    const replaceDocument = vi.fn().mockResolvedValue(true);
    const infinity = { isAvailable: true, capabilities: { vector: false, fullText: true }, search: vi.fn().mockResolvedValue([]), replaceDocument };
    const embedded: string[] = [];
    const tei = {
      withPassagePrefix: (t: string) => t,
      embed: vi.fn(async (texts: string[]) => {
        embedded.push(...texts);
        return texts.map(() => [0.1, 0.2]);
      }),
    };
    const tools = createKnowledgeTools(store, { infinity: infinity as never, tei: tei as never });
    const reindex = tools.find((t) => t.name === 'knowledge.reindex_pdf_document')!;
    expect(reindex.meta?.internalOnly).toBe(true);
    expect(reindex.meta?.requiresConfirmation).toBe(false);

    // Agent 会话不可调
    const denied = await reindex.handler({ __ctx: { ...ADMIN_CTX, session_id: 'sess-chat-1' }, id: 'pdf-reindex' });
    expect(denied.isError).toBe(true);
    expect(replaceDocument).not.toHaveBeenCalled();

    // 先回写上下文，再刷新
    await store.updateKnowledgeChunkContexts('t-1', [{ id: childId, contextSummary: '背景：本章讲员工年假的天数' }]);
    const out = await reindex.handler({ __ctx: ADMIN_CTX, id: 'pdf-reindex' });
    expect(out.isError).not.toBe(true);
    expect(replaceDocument).toHaveBeenCalledTimes(1);
    const rows = replaceDocument.mock.calls[0][1] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0].chunkId).toBe(childId);
    // 上下文说明进检索文本（索引时拼），不污染 content
    expect(embedded[0]).toContain('背景：本章讲员工年假的天数');
    expect(rows[0].content).toBe('第一条 本制度适用于全体员工。');

    // 不存在的文档 / 跨租户 → 报错
    const missing = await reindex.handler({ __ctx: ADMIN_CTX, id: 'pdf-nope' });
    expect(missing.isError).toBe(true);
    const otherTenant = await reindex.handler({ __ctx: { ...ADMIN_CTX, tenant_id: 't-2' }, id: 'pdf-reindex' });
    expect(otherTenant.isError).toBe(true);
    await store.close();
  });
});

describe('表格结构化与清洗增强（P1.5）', () => {
  it('表格行转 Markdown 表格；已结构化的表格幂等不重复转换', async () => {
    const { tableToMarkdown } = await import('../packages/gateway/src/knowledge/pdf.js');
    expect(tableToMarkdown('司龄\t年假天数\n1-3年\t5 天\n3-5年\t10 天')).toBe(
      ['| 司龄 | 年假天数 |', '| --- | --- |', '| 1-3年 | 5 天 |', '| 3-5年 | 10 天 |'].join('\n'),
    );
    // 列数不齐补齐；竖线转义；单列/已 Markdown 原样返回
    expect(tableToMarkdown('a  b\nc')).toBe(['| a | b |', '| --- | --- |', '| c |  |'].join('\n'));
    expect(tableToMarkdown('a|b\tc').split('\n')[0]).toBe('| a\\|b | c |');
    const already = '| a | b |\n| --- | --- |\n| 1 | 2 |';
    expect(tableToMarkdown(already)).toBe(already);
    expect(tableToMarkdown('only one column')).toBe('only one column');
  });

  it('PDF 解析按坐标识别表格列并产出 Markdown 表格元素，进 Markdown 正文', async () => {
    // 两列单元格按坐标摆开（x=72 与 x=320，间距远超 1.2 字宽）⇒ 坐标重排插入列分隔
    const pdf = makePositionedPdf([
      [
        { x: 72, y: 720, text: 'Leave Policy' },
        { x: 72, y: 700, text: 'Seniority' },
        { x: 320, y: 700, text: 'Days' },
        { x: 72, y: 680, text: '1-3 years' },
        { x: 320, y: 680, text: '5 days' },
        { x: 72, y: 660, text: '3-5 years' },
        { x: 320, y: 660, text: '10 days' },
        { x: 72, y: 640, text: 'Staff with 1 year service get 5 days leave (details above).' },
      ],
    ]);
    const doc = await parsePdf(pdf, LIMITS);
    const table = doc.elements.find((e) => e.type === 'table');
    expect(table).toBeDefined();
    expect(table!.text).toContain('| Seniority | Days |');
    expect(table!.text).toContain('| --- | --- |');
    expect(table!.text).toContain('| 1-3 years | 5 days |');
    expect(table!.text).toContain('| 3-5 years | 10 days |');
    expect(doc.markdown).toContain('| Seniority | Days |');
    // 表格后的整句段落没被卷进表格
    expect(doc.elements.some((e) => e.type === 'paragraph' && e.text.includes('Staff with 1 year service'))).toBe(true);
  });

  it('Markdown 表格超长切分：每段都保留表头行 + 分隔行', async () => {
    const rows = ['| 姓名 | 部门 |', '| --- | --- |', ...Array.from({ length: 20 }, (_, i) => `| 员工${i} | 生产部 |`)];
    const parts = splitTableByBudget(rows.join('\n'), 80);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const lines = part.split('\n');
      expect(lines[0]).toBe('| 姓名 | 部门 |');
      expect(lines[1]).toBe('| --- | --- |');
    }
    // 所有数据行都还在
    const joined = parts.join('\n');
    expect(joined).toContain('| 员工0 | 生产部 |');
    expect(joined).toContain('| 员工19 | 生产部 |');
  });

  it('清洗增强：页眉页脚、页码、水印与目录行都会去掉并计数', async () => {
    // makePdf 走 latin1，用 ASCII 词表水印/目录（中文水印词表本身在 table/水印词正则里有单独单测）
    const page = (n: number) => [
      'Confidential',
      'ACME Employee Handbook',
      'Table of Contents',
      'Chapter 1 General ........ 2',
      `Page ${n} of 3`,
      `Chapter ${n} body text explaining the policy in detail for employees.`,
    ];
    const pdf = makePdf([page(1), page(2), page(3)]);
    const doc = await parsePdf(pdf, LIMITS);
    const allText = doc.elements.map((e) => e.text).join('\n');
    expect(allText).not.toContain('Confidential');
    expect(allText).not.toContain('ACME Employee Handbook');
    expect(allText).not.toContain('Table of Contents');
    expect(allText).not.toContain('........');
    expect(allText).not.toContain('Page 1 of 3');
    expect(allText).toContain('Chapter 2 body text');
    expect(doc.removed?.watermark).toBe(3);
    expect(doc.removed?.pageNumbers).toBe(3);
    expect(doc.removed?.toc).toBe(6);
    expect(doc.removed?.repeated).toBe(3);
  });
});

describe('文档版本 / 生效日期与检索过滤', () => {
  const seedStaging = async (
    store: SqliteMetadataStore,
    input: { stagingId: string; docId: string; content: string; pageCount?: number },
  ) => {
    const parentId = uuid();
    const childId = uuid();
    const chunks: KnowledgeChunkRecord[] = [
      { id: parentId, tenantId: 't-1', docId: input.docId, level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '制度', pageNo: 1, pageEnd: 1, content: input.content, contentHash: 'hp', tokenCount: 20, createdAt: '2026-12-22T00:00:00.000Z' },
      { id: childId, tenantId: 't-1', docId: input.docId, level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '制度', pageNo: 1, pageEnd: 1, content: input.content, contentHash: 'hc', tokenCount: 20, createdAt: '2026-12-22T00:00:00.000Z' },
    ];
    await store.createKnowledgeStaging({
      id: input.stagingId, tenantId: 't-1', docId: input.docId,
      payload: JSON.stringify({ markdown: input.content, pageCount: input.pageCount ?? 1, parseQuality: 'ok', parseVersion: 'local-text@test', chunks }),
      payloadChars: input.content.length, sha256: 'sha', objectKey: `knowledge/t-1/${input.docId}/x.pdf`, createdBy: 'u-admin',
      createdAt: '2026-12-22T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
    });
  };

  it('upsert_pdf_document 落 docVersion / effectiveDate；非法日期被拒', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const tools = createKnowledgeTools(store);
    const upsertPdf = tools.find((t) => t.name === 'knowledge.upsert_pdf_document')!;
    await seedStaging(store, { stagingId: 'stg-v', docId: 'pdf-ver', content: '版本化文档正文。' });

    const bad = await upsertPdf.handler({
      __ctx: ADMIN_CTX, stagingId: 'stg-v', id: 'pdf-ver', title: '版本化文档', deptId: 'dept-general',
      sensitivity: 'internal', effectiveDate: '2026/01/01',
    });
    expect(bad.isError).toBe(true);
    expect(bad.content?.[0]?.text ?? '').toContain('YYYY-MM-DD');

    const out = await upsertPdf.handler({
      __ctx: ADMIN_CTX, stagingId: 'stg-v', id: 'pdf-ver', title: '版本化文档', deptId: 'dept-general',
      sensitivity: 'internal', docVersion: ' v2.1 ', effectiveDate: '2026-06-01',
    });
    expect(out.isError).not.toBe(true);
    const doc = await store.getKnowledgeDoc('t-1', 'pdf-ver');
    expect(doc?.docVersion).toBe('v2.1');
    expect(doc?.effectiveDate).toBe('2026-06-01');
    await store.close();
  });

  it('knowledge.search 按生效日期区间过滤，并在命中里带版本/生效日期', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const tools = createKnowledgeTools(store);
    const upsertPdf = tools.find((t) => t.name === 'knowledge.upsert_pdf_document')!;
    const search = tools.find((t) => t.name === 'knowledge.search')!;
    await seedStaging(store, { stagingId: 'stg-old', docId: 'pdf-old', content: '差旅报销制度：报销上限三百元。' });
    await seedStaging(store, { stagingId: 'stg-new', docId: 'pdf-new', content: '差旅报销制度：报销上限五百元。' });
    await upsertPdf.handler({
      __ctx: ADMIN_CTX, stagingId: 'stg-old', id: 'pdf-old', title: '旧版报销制度', deptId: 'dept-general',
      sensitivity: 'internal', docVersion: 'v1', effectiveDate: '2024-01-01',
    });
    await upsertPdf.handler({
      __ctx: ADMIN_CTX, stagingId: 'stg-new', id: 'pdf-new', title: '新版报销制度', deptId: 'dept-general',
      sensitivity: 'internal', docVersion: 'v2', effectiveDate: '2026-01-01',
    });

    const hitsOf = async (extra: Record<string, unknown>) => {
      const out = await search.handler({ __ctx: ADMIN_CTX, query: '差旅报销制度', topK: 5, ...extra });
      expect(out.isError).not.toBe(true);
      return (out.structuredContent as { hits: Array<Record<string, unknown>> }).hits;
    };

    const all = await hitsOf({});
    expect(all.map((h) => h.docId).sort()).toEqual(['pdf-new', 'pdf-old']);
    const newest = all.find((h) => h.docId === 'pdf-new');
    expect(newest?.docVersion).toBe('v2');
    expect(newest?.effectiveDate).toBe('2026-01-01');

    expect((await hitsOf({ effectiveAfter: '2025-01-01' })).map((h) => h.docId)).toEqual(['pdf-new']);
    expect((await hitsOf({ effectiveBefore: '2025-01-01' })).map((h) => h.docId)).toEqual(['pdf-old']);
    expect((await hitsOf({ effectiveAfter: '2026-01-01', effectiveBefore: '2026-12-31' })).map((h) => h.docId)).toEqual(['pdf-new']);
    // 反向区间没人 (§ 由上层拦，这里只是返回空)
    expect(await hitsOf({ effectiveAfter: '2030-01-01' })).toEqual([]);
    await store.close();
  });
});

describe('PDF 书签大纲与双栏重排', () => {
  it('书签大纲生成章节标题并进入 sectionPath；与正文已有标题同名时不重复补', async () => {
    const pdf = makeOutlinedPdf(
      [
        ['Page one body text without a matching heading pattern in it.'],
        ['Chapter 2', 'Body text inside chapter two for outline verification.'],
      ],
      [
        { title: 'Chapter One Overview', page: 1 },
        { title: 'Chapter 2', page: 2 },
      ],
    );
    const doc = await parsePdf(pdf, LIMITS);
    expect(doc.outline).toEqual([
      { title: 'Chapter One Overview', level: 1, page: 1 },
      { title: 'Chapter 2', level: 1, page: 2 },
    ]);
    expect(doc.markdown).toContain('# Chapter One Overview');
    // 第 2 页正文已有同名行（已识别为 heading）→ 不再补一条重复 heading
    const headingsPage2 = doc.elements.filter((e) => e.type === 'heading' && e.page === 2);
    expect(headingsPage2.filter((h) => h.text === 'Chapter 2')).toHaveLength(1);
    const drafts = chunkParsedDocument(doc, { docTitle: '带书签的文档', chunkTargetTokens: 200 });
    expect(drafts.some((d) => (d.sectionPath ?? '').includes('Chapter 2'))).toBe(true);
  });

  it('入库夹具 outlined.pdf（qpdf 校验通过）：真实书签大纲解析为章节标题与 sectionPath', async () => {
    const doc = await parsePdf(readFileSync(resolve(FIXTURE_DIR, 'outlined.pdf')), LIMITS);
    expect(doc.pageCount).toBe(3);
    expect(doc.warnings).toEqual([]);
    expect(doc.outline).toEqual([
      { title: 'Chapter One Overview', level: 1, page: 1 },
      { title: 'Chapter 2 Budget', level: 1, page: 2 },
      { title: 'Appendix Notes', level: 1, page: 3 },
    ]);
    expect(doc.markdown).toContain('# Chapter One Overview');
    expect(doc.markdown).toContain('# Chapter 2 Budget');
    expect(doc.markdown).toContain('# Appendix Notes');
    // 第 2 页正文已有同名标题「Chapter 2 Budget」→ 不重复补
    expect(doc.elements.filter((e) => e.type === 'heading' && e.text === 'Chapter 2 Budget')).toHaveLength(1);
    const drafts = chunkParsedDocument(doc, { docTitle: '带书签的真实夹具', chunkTargetTokens: 200 });
    expect(drafts.some((d) => (d.sectionPath ?? '').includes('Chapter 2 Budget'))).toBe(true);
    // 第 3 页书签标题下方紧跟正文标题「Chapter 3 Appendix」→ sectionPath 取最近的正文标题
    expect(drafts.some((d) => (d.sectionPath ?? '').includes('Chapter 3 Appendix'))).toBe(true);
  });

  it('入库夹具 two-column.pdf：Chromium 真实双栏版面按栏重排，不误判为表格、不报 multi_column_suspect', async () => {
    const doc = await parsePdf(readFileSync(resolve(FIXTURE_DIR, 'two-column.pdf')), LIMITS);
    expect(doc.pageCount).toBe(1);
    expect(doc.warnings).toEqual([]);
    // 真实逐词拆分的 PDF 曾被旧启发式判成 2 列表格 —— 现在必须按双栏重排为段落
    expect(doc.elements.some((e) => e.type === 'table')).toBe(false);
    const text = doc.markdown;
    const mustOrder = [
      'LEFT-ALPHA one', 'LEFT-BETA two', 'LEFT-GAMMA three', 'LEFT-DELTA four',
      'RIGHT-OMEGA one', 'RIGHT-SIGMA two', 'RIGHT-TAU three', 'RIGHT-PHI four',
    ];
    let prev = -1;
    for (const marker of mustOrder) {
      const idx = text.indexOf(marker);
      expect(idx, `缺少标记 ${marker}`).toBeGreaterThan(-1);
      expect(idx, `${marker} 应排在 ${mustOrder[Math.max(0, mustOrder.indexOf(marker) - 1)]} 之后`).toBeGreaterThan(prev);
      prev = idx;
    }
    // 左栏最后一段必须早于右栏第一段（按栏重排而非按行交错）
    expect(text.indexOf('LEFT-DELTA four')).toBeLessThan(text.indexOf('RIGHT-OMEGA one'));
    // 最后一栏最后一个短语属于右栏，确保右栏尾部没有被截断
    expect(text).toContain('next meeting follow-ups.');
  });

  it('双栏排版按栏重排（左栏读完再读右栏），并避免 multi_column_suspect 误报', async () => {
    const leftLines = [
      'Left column first line with enough characters.',
      'Left column second line continues the story.',
      'Left column third line finishes chapter one.',
      'Left column fourth line is the last one here.',
    ];
    const rightLines = [
      'Right column first line begins chapter two.',
      'Right column second line follows along smoothly.',
      'Right column third line mentions key details.',
      'Right column fourth line closes this page.',
    ];
    // 左右两栏同一 y 行交错摆放：按行读会左-右-左-右；按栏重排应左×4 再右×4
    const cells: Array<{ x: number; y: number; text: string }> = [];
    for (let i = 0; i < 4; i += 1) {
      cells.push({ x: 50, y: 700 - i * 20, text: leftLines[i]! });
      cells.push({ x: 340, y: 700 - i * 20, text: rightLines[i]! });
    }
    const doc = await parsePdf(makePositionedPdf([cells]), LIMITS);
    expect(doc.warnings).not.toContain('multi_column_suspect');
    const text = doc.markdown;
    expect(text.indexOf(leftLines[3]!)).toBeLessThan(text.indexOf(rightLines[0]!));
    for (let i = 0; i < 3; i += 1) {
      expect(text.indexOf(leftLines[i]!)).toBeLessThan(text.indexOf(leftLines[i + 1]!));
      expect(text.indexOf(rightLines[i]!)).toBeLessThan(text.indexOf(rightLines[i + 1]!));
    }
  });
});

describe('Infinity 路径的生效日期过滤与命中元信息', () => {
  it('Infinity 可用时同样按生效日期区间过滤，并在命中里带 docVersion / effectiveDate', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const seedDoc = async (id: string, title: string, docVersion: string, effectiveDate: string) => {
      await store.upsertKnowledgeDocWithChunks(
        {
          id, tenantId: 't-1', deptId: 'dept-general', title, content: '正文',
          sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-24T00:00:00.000Z',
          sourceType: 'pdf', docVersion, effectiveDate,
        },
        [],
      );
    };
    await seedDoc('doc-old', '旧版制度', 'v1', '2024-01-01');
    await seedDoc('doc-new', '新版制度', 'v2', '2026-01-01');
    const infHit = (docId: string, title: string, score: number) => ({
      docId, title, deptId: 'dept-general', sensitivity: 'internal', score,
      snippet: `${title} 片段`, chunkId: `${docId}-c1`, parentId: null, chunkIndex: 1,
      sectionPath: '制度', pageNo: 1, pageEnd: 1, chunkType: 'text',
    });
    const infinity = {
      isAvailable: true,
      capabilities: { vector: false, fullText: true },
      search: async () => [infHit('doc-old', '旧版制度', 0.9), infHit('doc-new', '新版制度', 0.8)],
    };
    const search = createKnowledgeTools(store, { infinity: infinity as never }).find((t) => t.name === 'knowledge.search')!;
    const run = async (args: Record<string, unknown>) => {
      const out = await search.handler({ __ctx: ADMIN_CTX, query: '制度', topK: 5, ...args });
      expect(out.isError).not.toBe(true);
      const structured = out.structuredContent as { engine?: string; hits: Array<Record<string, unknown>> };
      expect(structured.engine).toBe('infinity');
      return structured.hits;
    };
    const all = await run({});
    expect(all.map((hit) => hit.docId).sort()).toEqual(['doc-new', 'doc-old']);
    const newest = all.find((hit) => hit.docId === 'doc-new');
    expect(newest?.docVersion).toBe('v2');
    expect(newest?.effectiveDate).toBe('2026-01-01');
    expect((await run({ effectiveAfter: '2025-01-01' })).map((hit) => hit.docId)).toEqual(['doc-new']);
    expect((await run({ effectiveBefore: '2025-01-01' })).map((hit) => hit.docId)).toEqual(['doc-old']);
    await store.close();
  });
});

describe('Office（Word / Excel / PPT）OOXML 解析', () => {
  it('docx：标题层级 / 段落 / 列表 / 表格 / 显式分页符 → 结构化元素与 Markdown', () => {
    const docx = makeDocx(
      [
        { text: '员工年假与考勤管理制度', style: 'Title' },
        { text: '第一章 总则', style: 'Heading1' },
        { text: '本制度适用于公司全体员工，旨在规范年假申请与考勤管理流程，保障员工合法权益。' },
        { text: '第一条 年假天数按司龄计算，入职满一年可享受带薪年假。', list: true, pageBreak: true },
        { text: '第二章 请假流程', style: 'Heading2' },
        { text: '员工需提前在系统中提交请假申请，并经直属主管批准后方可休假。' },
      ],
      {
        table: [
          ['司龄', '年假天数'],
          ['满 1 年', '5 天'],
          ['满 3 年', '10 天'],
        ],
      },
    );
    const parsed = parseOfficeFile(docx, LIMITS, 'leave.docx');
    expect(parsed.sourceType).toBe('docx');
    expect(parsed.sourceMime).toBe(OFFICE_MIME.docx);
    expect(parsed.document.parser).toBe('local-office');
    expect(parsed.document.pageCount).toBe(2);
    expect(parsed.document.quality).toBe('ok');
    expect(parsed.document.elements.some((el) => el.type === 'heading' && el.level === 1 && el.text === '第一章 总则')).toBe(true);
    expect(parsed.document.elements.some((el) => el.type === 'heading' && el.level === 2 && el.page === 2)).toBe(true);
    expect(parsed.document.elements.some((el) => el.type === 'list' && el.page === 1)).toBe(true);
    const table = parsed.document.elements.find((el) => el.type === 'table');
    expect(table?.text).toContain('| 司龄 | 年假天数 |');
    expect(table?.text).toContain('| 满 3 年 | 10 天 |');
    expect(parsed.document.markdown).toContain('# 员工年假与考勤管理制度');
    expect(parsed.document.markdown).toContain('# 第一章 总则');
    expect(parsed.document.charCount).toBeGreaterThan(50);
  });

  it('docx：文本框内容抽取，页眉/页脚不混入正文', () => {
    const docx = makeDocx(
      [
        { text: '员工手册正文说明，内容长度需要超过五十个字符以确保通过空文本检查并进入结构化解析流程。' },
        { text: '以下段落携带文本框：', textbox: ['文本框内的制度补充条款：年假可跨年度顺延一个季度。'] },
      ],
      { headerText: '内部资料 · 页眉不应进入正文', footerText: '第 1 页 · 页脚不应进入正文' },
    );
    const parsed = parseOfficeFile(docx, LIMITS, 'textbox.docx');
    const markdown = parsed.document.markdown;
    expect(markdown).toContain('文本框内的制度补充条款');
    expect(markdown).toContain('年假可跨年度顺延一个季度');
    expect(markdown).not.toContain('页眉不应进入正文');
    expect(markdown).not.toContain('页脚不应进入正文');
  });

  it('docx：自定义样式经 styles.xml 的 heading/outlineLvl 识别为标题', () => {
    const stylesXml = `<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:style w:type="paragraph" w:styleId="MyOutline"><w:name w:val="自定义标题"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
    </w:styles>`;
    const docx = makeDocx(
      [
        { text: '自定义章节标题', style: 'MyOutline' },
        { text: '这里是自定义章节下的正文内容，用来验证样式映射与分块输入是否正常工作，内容长度需要超过五十个字符。' },
      ],
      { stylesXml },
    );
    const parsed = parseOfficeFile(docx, LIMITS, 'custom.docx');
    const heading = parsed.document.elements.find((el) => el.type === 'heading');
    expect(heading).toMatchObject({ text: '自定义章节标题', level: 2 });
  });

  it('xlsx：共享字符串 / 内联字符串 / 数字 / 布尔 / 公式缓存值 + 多工作表各一页', () => {
    const xlsx = makeXlsx([
      {
        name: '差旅费用标准表',
        rows: [
          ['城市级别', '住宿上限', '餐补', '是否超标', '计算公式'],
          ['一线城市', 600, 120, true, { value: '720', formula: 'B2+C2' }],
          ['二线城市', 450, { value: '内联餐补', inline: true }, false, { value: '540' }],
        ],
      },
      {
        name: '年度预算汇总',
        rows: [
          ['部门', '预算金额'],
          ['研发部', 1200000],
          ['市场部', 800000],
        ],
      },
    ]);
    const parsed = parseOfficeFile(xlsx, LIMITS, 'budget.xlsx');
    expect(parsed.sourceType).toBe('xlsx');
    expect(parsed.sourceMime).toBe(OFFICE_MIME.xlsx);
    expect(parsed.document.pageCount).toBe(2);
    const headings = parsed.document.elements.filter((el) => el.type === 'heading');
    expect(headings.map((el) => el.text)).toEqual(['差旅费用标准表', '年度预算汇总']);
    expect(headings.map((el) => el.page)).toEqual([1, 2]);
    const tables = parsed.document.elements.filter((el) => el.type === 'table');
    expect(tables).toHaveLength(2);
    expect(tables[0]?.text).toContain('| 一线城市 | 600 | 120 | TRUE | 720 |');
    expect(tables[0]?.text).toContain('| 二线城市 | 450 | 内联餐补 | FALSE | 540 |');
    expect(tables[1]?.text).toContain('| 研发部 | 1200000 |');
    expect(parsed.document.elements.find((el) => el.type === 'table' && el.page === 2)?.text).toContain('市场部');
  });

  it('xlsx：空工作表跳过不占页，错误单元格（t=e）保留文本', () => {
    const xlsx = makeXlsx([
      { name: '空白表', rows: [] },
      {
        name: '异常与费用表',
        rows: [
          ['项目', '结果说明'],
          ['公式错误', { value: '#DIV/0!', error: true }],
          ['正常汇总', 1024],
          ['费用说明文字', '差旅住宿超标部分需由部门负责人审批后报销，凭证需上传系统归档。'],
        ],
      },
    ]);
    const parsed = parseOfficeFile(xlsx, LIMITS, 'error.xlsx');
    expect(parsed.document.pageCount).toBe(1);
    const headings = parsed.document.elements.filter((el) => el.type === 'heading');
    expect(headings.map((el) => el.text)).toEqual(['异常与费用表']);
    expect(parsed.document.elements.find((el) => el.type === 'table')?.text).toContain('#DIV/0!');
    expect(parsed.document.markdown).not.toContain('空白表');
  });

  it('pptx：按 presentation 关系顺序解析幻灯片，标题为二级标题、项目符号为列表', () => {
    const pptx = makePptx([
      {
        title: '新员工入职培训',
        bullets: ['公司组织架构与企业文化介绍', '考勤制度与年假申请流程说明'],
      },
      {
        title: '信息安全规范',
        paragraphs: ['请勿将内部敏感资料通过非授权渠道对外发送或存储，违者按制度处理。'],
      },
    ]);
    const parsed = parseOfficeFile(pptx, LIMITS, 'onboarding.pptx');
    expect(parsed.sourceType).toBe('pptx');
    expect(parsed.sourceMime).toBe(OFFICE_MIME.pptx);
    expect(parsed.document.pageCount).toBe(2);
    const slide1 = parsed.document.elements.filter((el) => el.page === 1);
    expect(slide1[0]).toMatchObject({ type: 'heading', level: 2, text: '新员工入职培训' });
    expect(slide1.some((el) => el.type === 'list' && el.text.includes('考勤制度'))).toBe(true);
    const slide2 = parsed.document.elements.filter((el) => el.page === 2);
    expect(slide2[0]).toMatchObject({ type: 'heading', level: 2, text: '信息安全规范' });
    expect(slide2.some((el) => el.type === 'paragraph' && el.text.includes('敏感资料'))).toBe(true);
  });

  it('pptx：组合形状与表格可见，演讲者备注不混入正文', () => {
    const pptx = makePptx([
      {
        title: '季度复盘与下季度重点工作安排',
        group: ['组合形状中的补充说明：本季度重点推进流程自动化与知识库建设，后续持续跟踪落地效果并纳入考核。'],
        table: [
          ['指标名称', '季度数值'],
          ['客户满意度', '92%'],
        ],
        notes: '演讲者备注：不要把这个秘密口径写进正文。',
      },
    ]);
    const parsed = parseOfficeFile(pptx, LIMITS, 'review.pptx');
    expect(parsed.document.pageCount).toBe(1);
    const text = parsed.document.markdown;
    expect(text).toContain('组合形状中的补充说明');
    expect(text).toContain('满意度');
    expect(text).toContain('92%');
    expect(text).not.toContain('演讲者备注');
  });

  it('命中引用文案按来源类型区分页 / 工作表 / 幻灯片', () => {
    expect(hitPageLabel('pdf', 3)).toBe('第 3 页');
    expect(hitPageLabel('docx', 2)).toBe('第 2 页');
    expect(hitPageLabel('xlsx', 1)).toBe('第 1 个工作表');
    expect(hitPageLabel('pptx', 2)).toBe('第 2 张幻灯片');
    const rendered = renderHits([
      { docId: 'd-x', title: '预算表', sensitivity: 'internal', score: 0.9, snippet: '研发部', pageNo: 1, sourceType: 'xlsx' },
      { docId: 'd-p', title: '培训课件', sensitivity: 'internal', score: 0.8, snippet: '入职', pageNo: 2, sourceType: 'pptx' },
    ]);
    expect(rendered).toContain('第 1 个工作表 [预算表, p.1]');
    expect(rendered).toContain('第 2 张幻灯片 [培训课件, p.2]');
  });

  it('错误分类：非 Office / 旧版二进制 / 加密 / 空文本 / 超页数 / 超大小 / 超字符 / 损坏 ZIP', () => {
    expect(() => parseOfficeFile(Buffer.from('not an office file'), LIMITS, 'x.docx')).toThrowError(OfficeParseError);
    expect(() => parseOfficeFile(Buffer.from('not an office file'), LIMITS, 'x.docx')).toThrowError(expect.objectContaining({ code: 'not_office' }));

    const ole = makeOleBuffer();
    expect(() => parseOfficeFile(ole, LIMITS, 'legacy.doc')).toThrowError(expect.objectContaining({ code: 'office_legacy_format' }));
    expect(() => parseOfficeFile(ole, LIMITS, 'encrypted.docx')).toThrowError(expect.objectContaining({ code: 'office_encrypted' }));

    const encryptedZip = makeZip({ 'word/document.xml': '<w:document/>' }, { encrypted: true });
    expect(() => parseOfficeFile(encryptedZip, LIMITS, 'lock.docx')).toThrowError(expect.objectContaining({ code: 'office_encrypted' }));

    const unrelatedZip = makeZip({ 'notes.txt': 'plain text' });
    expect(() => parseOfficeFile(unrelatedZip, LIMITS, 'x.docx')).toThrowError(expect.objectContaining({ code: 'not_office' }));

    const short = makeDocx([{ text: '太短' }]);
    expect(() => parseOfficeFile(short, LIMITS, 'short.docx')).toThrowError(expect.objectContaining({ code: 'office_no_text' }));

    const longEnough = '这是一段足够长的文档正文内容，用来触发页数与字符数等上限校验并确保解析器不会返回空壳文档。';
    const manyPages = makeDocx([
      { text: longEnough, pageBreak: true },
      { text: longEnough, pageBreak: true },
      { text: longEnough },
    ]);
    expect(() => parseOfficeFile(manyPages, { ...LIMITS, maxPages: 2 }, 'pages.docx'))
      .toThrowError(expect.objectContaining({ code: 'office_too_many_pages' }));
    expect(() => parseOfficeFile(manyPages, { ...LIMITS, maxBytes: 10 }, 'pages.docx'))
      .toThrowError(expect.objectContaining({ code: 'office_too_large', status: 413 }));
    expect(() => parseOfficeFile(manyPages, { ...LIMITS, maxChars: 60 }, 'pages.docx'))
      .toThrowError(expect.objectContaining({ code: 'office_too_long' }));

    const corrupt = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('garbage')]);
    expect(() => parseOfficeFile(corrupt, LIMITS, 'broken.docx')).toThrowError(OfficeParseError);
  });
});

describe('知识库解析并发闸门（ParseGate）', () => {
  it('超过并发上限时排队并顺序执行，排队时间回传', async () => {
    let clock = 1000;
    const gate = new ParseGate({ maxConcurrent: 1, maxQueue: 2, queueTimeoutMs: 1000, now: () => clock });
    let releaseFirst!: () => void;
    const holdFirst = new Promise<void>((done) => { releaseFirst = done; });
    const waitMs: number[] = [];
    const first = gate.run(async () => {
      await holdFirst;
      return 'first';
    }, (ms) => waitMs.push(ms));
    const second = gate.run(async () => 'second', (ms) => waitMs.push(ms));
    expect(gate.snapshot()).toMatchObject({ active: 1, queued: 1 });
    clock = 1350;
    releaseFirst();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(waitMs).toEqual([0, 350]);
    expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0 });
  });

  it('队列满时直接拒绝（ParseBusyError / 503）', async () => {
    const gate = new ParseGate({ maxConcurrent: 1, maxQueue: 0, queueTimeoutMs: 1000 });
    let release!: () => void;
    const hold = new Promise<void>((done) => { release = done; });
    const first = gate.run(async () => {
      await hold;
      return 1;
    });
    await expect(gate.run(async () => 2)).rejects.toBeInstanceOf(ParseBusyError);
    await expect(gate.run(async () => 2)).rejects.toMatchObject({ code: 'parse_busy', status: 503 });
    release();
    await expect(first).resolves.toBe(1);
  });

  it('排队超时被拒绝后名额释放不会泄漏', async () => {
    const gate = new ParseGate({ maxConcurrent: 1, maxQueue: 2, queueTimeoutMs: 25 });
    let release!: () => void;
    const hold = new Promise<void>((done) => { release = done; });
    const first = gate.run(async () => {
      await hold;
      return 'ok';
    });
    await expect(gate.run(async () => 'timeout')).rejects.toMatchObject({ code: 'parse_busy' });
    expect(gate.snapshot()).toMatchObject({ active: 1, queued: 0 });
    release();
    await expect(first).resolves.toBe('ok');
    await expect(gate.run(async () => 'after')).resolves.toBe('after');
    expect(gate.snapshot()).toMatchObject({ active: 0, queued: 0 });
  });
});

describe('知识库解析 Prometheus 指标', () => {
  it('按来源与结果累加并输出排队耗时统计', () => {
    resetKnowledgeParseMetrics();
    recordKnowledgeParse('pdf', 'ok', 0);
    recordKnowledgeParse('office', 'ok', 120);
    recordKnowledgeParse('office', 'failed');
    recordKnowledgeParse('pdf', 'busy', 300);
    const text = renderKnowledgeParseMetrics().join('\n');
    expect(text).toContain('eap_knowledge_parse_total{kind="pdf",result="ok"} 1');
    expect(text).toContain('eap_knowledge_parse_total{kind="office",result="ok"} 1');
    expect(text).toContain('eap_knowledge_parse_total{kind="office",result="failed"} 1');
    expect(text).toContain('eap_knowledge_parse_total{kind="pdf",result="busy"} 1');
    expect(text).toContain('eap_knowledge_parse_total{kind="office",result="busy"} 0');
    expect(text).toContain('eap_knowledge_parse_queue_wait_ms_sum 420');
    expect(text).toContain('eap_knowledge_parse_queue_wait_ms_count 2');
    expect(text).toContain('eap_knowledge_parse_queue_wait_ms_max 300');
    resetKnowledgeParseMetrics();
  });
});

describe('Office 安全拦截（宏格式）', () => {
  it('拒绝 .docm/.xlsm/.pptm 扩展名与内嵌 vbaProject.bin 的文档', () => {
    const docx = makeDocx([{ text: '这是一段足够长的正文内容，用于验证宏格式安全拦截不会误伤正常文档解析流程。' }]);
    expect(() => parseOfficeFile(docx, LIMITS, 'policy.docm')).toThrowError(/含宏/);
    const withVba = makeZip({
      'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:body></w:document>',
      'word/vbaProject.bin': Buffer.from([1, 2, 3]),
    });
    expect(() => parseOfficeFile(withVba, LIMITS, 'policy.docx')).toThrowError(/vbaProject/);
  });
});

describe('Office worker 线程解析与 Redis 分布式闸门', () => {
  it('Office 解析走 worker 线程（构建产物存在时 threadId>0）且结果与同步一致', async () => {
    const docx = makeDocx([
      { text: 'Worker 线程解析测试文档标题', style: 'Title' },
      { text: '这是一段足够长的正文内容，用于验证 Office 解析在独立 worker 线程中执行并返回正确的结构化结果。', pageBreak: true },
      { text: '第二页内容：验证分页信息在 worker 序列化后仍然保留。' },
    ]);
    const sync = parseOfficeFile(docx, LIMITS, 'worker.docx');
    const isolated = await parseOfficeFileIsolated(docx, LIMITS, 'worker.docx', { worker: true, timeoutMs: 5000 });
    expect(isolated.sourceType).toBe(sync.sourceType);
    expect(isolated.document.pageCount).toBe(2);
    expect(isolated.document.markdown).toBe(sync.document.markdown);
    if (resolveOfficeWorkerPath()) {
      expect(typeof isolated.workerThreadId).toBe('number');
      expect(isolated.workerThreadId).toBeGreaterThan(0);
    }
  });

  it('Redis 分布式闸门限制跨副本并发并释放租约', async () => {
    const url = process.env.WORKFLOW_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
    const fallback = new ParseGate({ maxConcurrent: 2, maxQueue: 4, queueTimeoutMs: 2000 });
    const gate = new RedisParseGate({
      url,
      maxConcurrent: 1,
      queueTimeoutMs: 4000,
      keyPrefix: `eap:test:parse:${Date.now()}`,
      fallback,
    });
    try {
      const order: string[] = [];
      let releaseFirst!: () => void;
      const first = gate.run(async () => {
        order.push('start-1');
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        order.push('end-1');
        return 1;
      });
      const second = gate.run(async () => {
        order.push('start-2');
        return 2;
      });
      const deadline = Date.now() + 2000;
      while (order.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(order).toEqual(['start-1']);
      releaseFirst();
      await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
      expect(order).toEqual(['start-1', 'end-1', 'start-2']);
      await expect(gate.run(async () => 'again')).resolves.toBe('again');
    } finally {
      await gate.close();
    }
  });
});

describe('知识库文档版本快照', () => {
  it('覆盖前保存快照，版本列表倒序且快照可读', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-kv-'));
    try {
      const store = new SqliteMetadataStore(join(dir, 'meta.db'));
      await store.init();
      const base = {
        id: 'doc-v', tenantId: 't-v', deptId: 'dept-a', title: '制度旧版', content: '旧版正文内容',
        sensitivity: 'internal' as const, ownerId: 'u1', updatedAt: '2026-01-01T00:00:00.000Z', sourceType: 'text' as const,
      };
      await store.upsertKnowledgeDoc(base);
      await store.snapshotKnowledgeDocVersion('t-v', base, [], 'u1');
      const next = { ...base, title: '制度新版', content: '新版正文内容', updatedAt: '2026-01-02T00:00:00.000Z' };
      await store.upsertKnowledgeDoc(next);
      await store.snapshotKnowledgeDocVersion('t-v', next, [], 'u2');
      const versions = await store.listKnowledgeDocVersions('t-v', 'doc-v');
      expect(versions.map((v) => v.versionNo)).toEqual([2, 1]);
      const old = await store.getKnowledgeDocVersion('t-v', 'doc-v', versions[1]!.id);
      expect(old?.snapshot).toContain('旧版正文内容');
      expect(old?.title).toBe('制度旧版');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Office 安全边界与上传限流', () => {
  it('拒绝路径穿越条目、扩展名与内容不一致的 Office 文件', () => {
    const withTraversal = makeZip({
      '../evil.xml': '<x/>',
      'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>正文</w:t></w:r></w:p></w:body></w:document>',
    });
    expect(() => parseOfficeFile(withTraversal, LIMITS, 'evil.docx')).toThrowError(/非法路径/);
    const docx = makeDocx([{ text: '这是一段足够长的测试文档正文内容，用于验证扩展名与文档实际内容格式不一致时，解析器会在进入正文校验前明确拒绝并返回可识别的错误信息，避免伪装扩展名绕过检查。' }]);
    expect(() => parseOfficeFile(docx, LIMITS, 'fake.xlsx')).toThrowError(/不一致/);
    expect(() => parseOfficeFile(docx, LIMITS, 'fake.png')).toThrowError(/扩展名必须是/);
  });

  it('拒绝超过单条目大小上限的压缩炸弹（声明体积超限）', () => {
    const huge = makeZip({
      'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body/></w:document>',
      'word/big.bin': Buffer.alloc(33 * 1024 * 1024, 0x61),
    });
    expect(() => parseOfficeFile(huge, LIMITS, 'bomb.docx')).toThrowError(/内部条目过大|超过上限/);
  });

  it('上传限流按用户滑动窗口拒绝超额请求，时间窗后恢复', () => {
    let now = 1_000_000;
    const limiter = new UploadRateLimiter(2, 60_000, () => now);
    expect(limiter.check('t:u1').allowed).toBe(true);
    expect(limiter.check('t:u1').allowed).toBe(true);
    const third = limiter.check('t:u1');
    expect(third.allowed).toBe(false);
    expect(third.retryAfterMs).toBe(60_000);
    expect(limiter.check('t:u2').allowed).toBe(true);
    now += 60_001;
    expect(limiter.check('t:u1').allowed).toBe(true);
  });

  it('Redis 上传限流跨实例共享窗口，不可用时降级进程内', async () => {
    const url = process.env.WORKFLOW_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
    const prefix = `eap:test:rate:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const a = new RedisUploadRateLimiter({
      url, limit: 2, windowMs: 60_000, keyPrefix: prefix,
      fallback: new UploadRateLimiter(2, 60_000),
    });
    const b = new RedisUploadRateLimiter({
      url, limit: 2, windowMs: 60_000, keyPrefix: prefix,
      fallback: new UploadRateLimiter(2, 60_000),
    });
    try {
      expect((await a.check('t:u')).allowed).toBe(true);
      expect((await a.check('t:u')).allowed).toBe(true);
      const denied = await b.check('t:u');
      expect(denied.allowed).toBe(false);
      expect(denied.retryAfterMs).toBeGreaterThan(0);
      expect((await b.check('t:u2')).allowed).toBe(true);
    } finally {
      await a.close();
      await b.close();
    }

    let degraded = 0;
    const broken = new RedisUploadRateLimiter({
      url: 'redis://127.0.0.1:1',
      limit: 1,
      fallback: new UploadRateLimiter(1, 60_000),
      clientFactory: async () => { throw new Error('redis down'); },
      onDegraded: () => { degraded += 1; },
    });
    expect((await broken.check('t:u')).allowed).toBe(true);
    expect((await broken.check('t:u')).allowed).toBe(false);
    expect(degraded).toBe(2);
  });
});

describe('BM25 检索共享缓存与跨副本失效', () => {
  const ctx = { tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'dept-general', sensitivity: 'internal' as const };

  async function seeded(tenantId = 't-1'): Promise<SqliteMetadataStore> {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertKnowledgeDoc({
      id: 'd1', tenantId, deptId: 'dept-general', sensitivity: 'internal', title: '员工年假管理制度',
      content: '入职满 1 年可享受 5 天带薪年假。', ownerId: 'owner', updatedAt: new Date().toISOString(),
    });
    return store;
  }

  it('共享缓存跨实例命中，写入工具递增版本键后精确失效', async () => {
    const store = await seeded();
    const cache = new MemoryCache();
    await cache.init();
    try {
      const toolsA = createKnowledgeTools(store, { cache });
      const toolsB = createKnowledgeTools(store, { cache });
      const searchA = toolsA.find((t) => t.name === 'knowledge.search')!;
      const searchB = toolsB.find((t) => t.name === 'knowledge.search')!;
      const deleteA = toolsA.find((t) => t.name === 'knowledge.delete_document')!;

      const first = await searchA.handler({ __ctx: ctx, query: '年假', topK: 5 });
      expect((first.structuredContent as { hits: Array<{ snippet: string }> }).hits[0]!.snippet).toContain('入职满');

      // 绕过缓存失效直接改库：B 实例仍应命中 A 写入的共享缓存
      await store.upsertKnowledgeDoc({
        id: 'd1', tenantId: 't-1', deptId: 'dept-general', sensitivity: 'internal', title: '员工年假管理制度',
        content: '更新后的制度文本', ownerId: 'owner', updatedAt: new Date().toISOString(),
      });
      const shared = await searchB.handler({ __ctx: ctx, query: '年假', topK: 5 });
      expect((shared.structuredContent as { hits: Array<{ snippet: string }> }).hits[0]!.snippet).toContain('入职满');

      // 走写工具删除：版本键递增后 B 实例立即看不到旧缓存
      await deleteA.handler({ __ctx: ctx, id: 'd1' });
      const after = await searchB.handler({ __ctx: ctx, query: '年假', topK: 5 });
      expect((after.structuredContent as { count: number }).count).toBe(0);
    } finally {
      await cache.close();
      await store.close();
    }
  });

  it('真实 Redis 缓存跨实例共享结果并随版本失效', async () => {
    const url = process.env.WORKFLOW_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
    const tenantId = `t-bm25-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const store = await seeded(tenantId);
    const cacheA = new RedisCache(url);
    const cacheB = new RedisCache(url);
    await cacheA.init();
    await cacheB.init();
    const tenantCtx = { ...ctx, tenant_id: tenantId, role: 'admin' };
    try {
      const toolsA = createKnowledgeTools(store, { cache: cacheA });
      const toolsB = createKnowledgeTools(store, { cache: cacheB });
      const searchA = toolsA.find((t) => t.name === 'knowledge.search')!;
      const searchB = toolsB.find((t) => t.name === 'knowledge.search')!;
      const deleteA = toolsA.find((t) => t.name === 'knowledge.delete_document')!;

      const first = await searchA.handler({ __ctx: tenantCtx, query: '年假', topK: 5 });
      expect((first.structuredContent as { hits: Array<{ snippet: string }> }).hits[0]!.snippet).toContain('入职满');

      await store.upsertKnowledgeDoc({
        id: 'd1', tenantId, deptId: 'dept-general', sensitivity: 'internal', title: '员工年假管理制度',
        content: '更新后的制度文本', ownerId: 'owner', updatedAt: new Date().toISOString(),
      });
      const shared = await searchB.handler({ __ctx: tenantCtx, query: '年假', topK: 5 });
      expect((shared.structuredContent as { hits: Array<{ snippet: string }> }).hits[0]!.snippet).toContain('入职满');

      await deleteA.handler({ __ctx: tenantCtx, id: 'd1' });
      const after = await searchB.handler({ __ctx: tenantCtx, query: '年假', topK: 5 });
      expect((after.structuredContent as { count: number }).count).toBe(0);
    } finally {
      await cacheA.close();
      await cacheB.close();
      await store.close();
    }
  });
});

describe('Office 解析模糊语料与版本保留/级联', () => {
  it('畸形 ZIP/XML/超大实体声明等确定性语料只抛 OfficeParseError 不崩溃', () => {
    const samples: Buffer[] = [
      Buffer.alloc(0),
      Buffer.from('PK\x03\x04'),
      Buffer.from([0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
      Buffer.from('<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "A".repeat(9999)><w:document/>'),
      makeZip({ 'word/document.xml': '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>' }),
    ];
    for (const buf of samples) {
      let thrown: unknown;
      try { parseOfficeFile(buf, LIMITS, 'fuzz.docx'); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(OfficeParseError);
    }
  });

  it('版本快照每个文档最多保留 20 版，删除文档时级联删除版本', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-kv2-'));
    try {
      const store = new SqliteMetadataStore(join(dir, 'meta.db'));
      await store.init();
      const doc = {
        id: 'doc-ret', tenantId: 't-ret', deptId: 'dept-a', title: 'v0', content: 'content',
        sensitivity: 'internal' as const, ownerId: 'u1', updatedAt: '2026-01-01T00:00:00.000Z', sourceType: 'text' as const,
      };
      await store.upsertKnowledgeDoc(doc);
      for (let i = 1; i <= 25; i += 1) {
        await store.snapshotKnowledgeDocVersion('t-ret', { ...doc, title: `v${i}` }, []);
      }
      const versions = await store.listKnowledgeDocVersions('t-ret', 'doc-ret');
      expect(versions).toHaveLength(20);
      expect(versions[0]?.versionNo).toBe(25);
      expect(versions[versions.length - 1]?.versionNo).toBe(6);
      await store.deleteKnowledgeDoc('doc-ret', 't-ret');
      expect(await store.listKnowledgeDocVersions('t-ret', 'doc-ret')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('解析器确定性语料与安全头', () => {
  it('固定种子随机字节不会让 Office/PDF 解析崩溃（只抛出结构化解析错误）', async () => {
    let seed = 0x12345678;
    const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
    for (let i = 0; i < 8; i += 1) {
      const randomLength = 32 + (next() % 256);
      const buf = Buffer.alloc(randomLength);
      for (let j = 0; j < randomLength; j += 1) buf[j] = next() & 0xff;
      expect(() => parseOfficeFile(buf, LIMITS, 'fuzz.docx')).toThrowError(OfficeParseError);
      await expect(parsePdf(buf, LIMITS)).rejects.toBeInstanceOf(PdfParseError);
    }
  });
});
