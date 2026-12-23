/**
 * 知识库 PDF 的 P1/P2/P3 能力测试：
 *  - 解析器注册表（Docling / MinerU HTTP 适配器 + 失败回退 + 扫描件 OCR 兜底）
 *  - Contextual Retrieval（块背景说明生成，失败不阻塞）
 *  - Reranker（命中重排，失败回落）
 *  - 视觉检索（页图向量召回 + 权限过滤 + 与文本命中 RRF 融合）
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { SqliteMetadataStore, uuid } from '@eap/platform-core';
import { parsePdfWithFallback } from '../packages/gateway/src/knowledge/parsers.js';
import { generateChunkContexts, generateChunkContextsWithChat, type ContextualizableChunk } from '../packages/gateway/src/knowledge/contextual.js';
import { renderPdfPageImages } from '../packages/gateway/src/knowledge/page-images.js';
import { createKnowledgeTools } from '../packages/mcp-hub/src/servers/knowledge.js';
import { makePdf } from './helpers/make-pdf.js';

const LIMITS = { maxBytes: 1024 * 1024, maxPages: 10, maxChars: 50_000, maxChunks: 100 };

let servers: Array<ReturnType<express.Express['listen']>> = [];
afterEach(async () => {
  for (const s of servers) await new Promise<void>((r) => s.close(() => r()));
  servers = [];
});

async function startParserServer(handler: (body: Buffer, req: express.Request, res: express.Response) => void): Promise<string> {
  const app = express();
  app.post('/parse', express.raw({ type: '*/*', limit: '10mb' }), (req, res) => handler(req.body as Buffer, req, res));
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise<void>((r) => server.once('listening', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('解析器注册表（Docling / MinerU 适配器）', () => {
  it('docling 适配器：POST /parse 返回结构化文档并标 parser=docling', async () => {
    const url = await startParserServer((_body, _req, res) => {
      res.json({
        pageCount: 2,
        parserVersion: 'docling@2.1',
        quality: 'ok',
        elements: [
          { type: 'heading', page: 1, level: 1, text: 'Leave Policy' },
          { type: 'paragraph', page: 1, text: 'Staff with one year service get five days annual leave.' },
          { type: 'table', page: 2, text: 'Years\tDays\n1\t5\n3\t10' },
        ],
      });
    });
    const pdf = makePdf([['placeholder text '.repeat(5)]]);
    const doc = await parsePdfWithFallback(pdf, LIMITS, {
      requested: 'docling', defaultParser: 'local', doclingUrl: url, mineruUrl: '', timeoutMs: 5000,
    });
    expect(doc.parser).toBe('docling');
    expect(doc.parserVersion).toBe('docling@2.1');
    expect(doc.pageCount).toBe(2);
    expect(doc.elements.some((e) => e.type === 'table')).toBe(true);
    expect(doc.markdown).toContain('# Leave Policy');
  });

  it('外部解析器不可用/失败时回退 local-text 并标低质量 + warning', async () => {
    const url = await startParserServer((_body, _req, res) => res.status(500).json({ error: 'boom' }));
    const pdf = makePdf([['Employee Leave Policy', 'Article 1 Annual leave', 'Staff gets five days annual leave after one year.']]);
    const doc = await parsePdfWithFallback(pdf, LIMITS, {
      requested: 'docling', defaultParser: 'local', doclingUrl: url, mineruUrl: '', timeoutMs: 5000,
    });
    expect(doc.parser).toBe('local-text');
    expect(doc.quality).toBe('low');
    expect(doc.warnings).toContain('parser_fallback_local');
  });

  it('扫描件（无文本层）：配置了 MinerU 时走外部解析器做 OCR 兜底', async () => {
    const url = await startParserServer((_body, _req, res) => {
      res.json({
        markdown: '# 扫描合同\n甲方与乙方就年度采购达成如下约定，合同总额不超过一千二百万元，有效期自签署之日起三年，双方应于每季度末对账结算。',
        pageCount: 1,
        quality: 'low',
      });
    });
    const scanned = makePdf([[], []]); // 无文本层
    const doc = await parsePdfWithFallback(scanned, LIMITS, {
      requested: 'local', defaultParser: 'local', doclingUrl: '', mineruUrl: url, timeoutMs: 5000,
    });
    expect(doc.parser).toBe('mineru');
    expect(doc.warnings).toContain('ocr_via_external_parser');
    expect(doc.markdown).toContain('年度采购');
  });

  it('没有外部解析器时扫描件仍然被明确拒绝（pdf_no_text_layer）', async () => {
    const scanned = makePdf([[], []]);
    await expect(parsePdfWithFallback(scanned, LIMITS, {
      requested: 'local', defaultParser: 'local', doclingUrl: '', mineruUrl: '', timeoutMs: 5000,
    })).rejects.toMatchObject({ code: 'pdf_no_text_layer' });
  });
});

describe('Contextual Retrieval', () => {
  it('为 child 块生成背景说明；parent 跳过；失败不抛错', async () => {
    const chunks: ContextualizableChunk[] = [
      { level: 'parent', content: '父块内容', sectionPath: '制度 > 一、总则' },
      { level: 'child', content: '第一条 本制度适用于全体员工。', sectionPath: '制度 > 一、总则' },
      { level: 'child', content: '第二条 年假天数按司龄计算。', sectionPath: '制度 > 二、年假' },
    ];
    let calls = 0;
    const fetchOk = vi.fn(async (_url: unknown, init?: RequestInit) => {
      calls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      expect(body.model).toBe('cheap-model');
      return new Response(JSON.stringify({ choices: [{ message: { content: '本段说明制度适用对象与年假计算口径。' } }] }), { status: 200 });
    });
    const okCount = await generateChunkContexts(chunks, '年假制度', {
      url: 'http://llm.local/v1', model: 'cheap-model', timeoutMs: 5000, maxChunks: 10,
    }, fetchOk as unknown as typeof fetch);
    expect(okCount).toBe(2);
    expect(chunks[0].contextSummary).toBeUndefined();
    expect(chunks[1].contextSummary).toContain('本段说明制度');
    expect(calls).toBe(2);

    // 失败不阻塞：所有请求 500 时返回 0，不抛错
    const failing = vi.fn(async () => new Response('err', { status: 500 }));
    const chunks2: ContextualizableChunk[] = [{ level: 'child', content: '片段' }];
    const failedCount = await generateChunkContexts(chunks2, 'doc', {
      url: 'http://llm.local/v1', model: 'm', timeoutMs: 5000, maxChunks: 10,
    }, failing as unknown as typeof fetch);
    expect(failedCount).toBe(0);
  });

  it('平台模型路径（generateChunkContextsWithChat）：注入 chat 即可生成；chat 抛错跳过不阻塞', async () => {
    const chunks: ContextualizableChunk[] = [
      { level: 'child', content: '第一条 本制度适用于全体员工。', sectionPath: '制度 > 一、总则' },
    ];
    const seen: string[] = [];
    const chat = vi.fn(async (messages: Array<{ role: string; content: string }>) => {
      seen.push(messages[1].content);
      return '本节说明制度适用对象。';
    });
    expect(await generateChunkContextsWithChat(chunks, '年假制度', chat, 10)).toBe(1);
    expect(chunks[0].contextSummary).toBe('本节说明制度适用对象。');
    expect(seen[0]).toContain('年假制度');

    const failingChat = vi.fn(async () => { throw new Error('router blocked'); });
    const chunks2: ContextualizableChunk[] = [{ level: 'child', content: '片段' }];
    expect(await generateChunkContextsWithChat(chunks2, 'doc', failingChat, 10)).toBe(0);
    expect(chunks2[0].contextSummary).toBeUndefined();
  });
});

describe('Reranker（命中重排）', () => {
  const ctx = { tenant_id: 't-1', user_id: 'u', role: 'platform-admin', dept_id: 'dept-general', sensitivity: 'confidential' } as const;

  it('启用重排后按 rerank 分数排序；rerank 失败回落原顺序', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    for (const [id, content] of [
      ['d-a', '年假 年假 公司制度 第一条 年假 天数说明'],
      ['d-b', '差旅费报销标准与年假补偿的补充规定'],
    ] as Array<[string, string]>) {
      await store.upsertKnowledgeDoc({
        id, tenantId: 't-1', deptId: 'dept-general', title: id, content,
        sensitivity: 'internal', ownerId: 'o', updatedAt: new Date().toISOString(),
      });
    }
    const baseTools = createKnowledgeTools(store);
    const search = baseTools.find((t) => t.name === 'knowledge.search')!;
    const baseline = await search.handler({ __ctx: ctx, query: '年假', topK: 5 });
    const baselineIds = (baseline.structuredContent as { hits: Array<{ docId: string }> }).hits.map((h) => h.docId);
    expect(baselineIds.length).toBe(2);

    const targetId = baselineIds[1];
    const rerank = vi.fn(async (_q: string, texts: string[]) => texts.map((_t, i) => ({ index: i, score: i === 1 ? 0.99 : 0.01 })));
    const rerankedTools = createKnowledgeTools(store, { rerank: { rerank } as never });
    const reranked = await rerankedTools.find((t) => t.name === 'knowledge.search')!.handler({ __ctx: ctx, query: '年假', topK: 5 });
    expect(rerank).toHaveBeenCalledTimes(1);
    const ids = (reranked.structuredContent as { hits: Array<{ docId: string }> }).hits.map((h) => h.docId);
    expect(ids[0]).toBe(targetId);

    const failing = vi.fn(async () => { throw new Error('rerank down'); });
    const fallbackTools = createKnowledgeTools(store, { rerank: { rerank: failing } as never });
    const fallback = await fallbackTools.find((t) => t.name === 'knowledge.search')!.handler({ __ctx: ctx, query: '年假', topK: 5 });
    expect((fallback.structuredContent as { hits: Array<{ docId: string }> }).hits.map((h) => h.docId)).toEqual(baselineIds);
    await store.close();
  });
});

describe('Reranker 候选上限与内部工具标记', () => {
  it('重排只送前 N 条候选（rerankMaxCandidates），尾部命中按原分保留在后面', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    for (const id of ['d-1', 'd-2', 'd-3']) {
      await store.upsertKnowledgeDoc({
        id, tenantId: 't-1', deptId: 'dept-general', title: id,
        content: '年假 年假 制度 说明 年假天数', sensitivity: 'internal', ownerId: 'o',
        updatedAt: new Date().toISOString(),
      });
    }
    const rerank = vi.fn(async (_q: string, texts: string[]) => texts.map((_t, i) => ({ index: i, score: 0.5 + i * 0.1 })));
    const tools = createKnowledgeTools(store, { rerank: { rerank } as never, rerankMaxCandidates: 2 });
    const out = await tools.find((t) => t.name === 'knowledge.search')!.handler({
      __ctx: { tenant_id: 't-1', user_id: 'u', role: 'platform-admin', dept_id: 'dept-general', sensitivity: 'confidential' },
      query: '年假 制度', topK: 5,
    });
    expect(rerank).toHaveBeenCalledTimes(1);
    expect((rerank.mock.calls[0][1] as string[]).length).toBe(2);
    const hits = (out.structuredContent as { hits: Array<{ docId: string }> }).hits;
    expect(hits).toHaveLength(3);
    await store.close();
  });

  it('knowledge.upsert_pdf_document 标记 internalOnly（目录不下发）', () => {
    const store = new SqliteMetadataStore(':memory:');
    const tools = createKnowledgeTools(store);
    const pdfTool = tools.find((t) => t.name === 'knowledge.upsert_pdf_document')!;
    expect(pdfTool.meta?.internalOnly).toBe(true);
    const searchTool = tools.find((t) => t.name === 'knowledge.search')!;
    expect(searchTool.meta?.internalOnly).toBeUndefined();
  });
});

describe('视觉检索（页图向量）', () => {
  it('文本无命中时按页图向量返回页面命中；跨密级不可见', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const docId = 'pdf-visual-1';
    await store.upsertKnowledgeDocWithChunks(
      {
        id: docId, tenantId: 't-1', deptId: 'dept-general', title: '扫描合同 PDF', content: '合同正文',
        sensitivity: 'confidential', ownerId: 'o', updatedAt: new Date().toISOString(),
        sourceType: 'pdf', pageCount: 2,
      },
      [],
    );
    await store.replaceKnowledgePageImages('t-1', docId, [
      { id: uuid(), tenantId: 't-1', docId, pageNo: 1, objectKey: 'k/p1.png', embedding: JSON.stringify([1, 0]), embeddingDim: 2, createdAt: '2026-12-22T00:00:00.000Z' },
      { id: uuid(), tenantId: 't-1', docId, pageNo: 2, objectKey: 'k/p2.png', embedding: JSON.stringify([0, 1]), embeddingDim: 2, createdAt: '2026-12-22T00:00:00.000Z' },
    ]);
    const visual = { embedText: vi.fn(async () => [1, 0]) };
    const tools = createKnowledgeTools(store, { visual: visual as never });
    const search = tools.find((t) => t.name === 'knowledge.search')!;

    // confidential 身份：可看到，视觉命中第 1 页
    const hit = await search.handler({
      __ctx: { tenant_id: 't-1', user_id: 'u', role: 'platform-admin', dept_id: 'dept-general', sensitivity: 'confidential' },
      query: '完全匹配不到文本的关键词xyz',
      topK: 5,
    });
    const hits = (hit.structuredContent as { hits: Array<Record<string, unknown>> }).hits;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].pageNo).toBe(1);
    expect(hits[0].chunkType).toBe('page_image');
    expect(hits[0].source).toBe('visual');
    expect(String(hits[0].snippet)).toContain('第 1 页');

    // internal 身份：机密文档不可见，视觉路径也不能绕过密级
    const denied = await search.handler({
      __ctx: { tenant_id: 't-1', user_id: 'u', role: 'platform-admin', dept_id: 'dept-general', sensitivity: 'internal' },
      query: '完全匹配不到文本的关键词xyz',
      topK: 5,
    });
    const deniedHits = (denied.structuredContent as { hits?: unknown[] } | undefined)?.hits ?? [];
    expect(deniedHits.length).toBe(0);
    await store.close();
  });
});


describe('原页图片渲染', () => {
  it('按页渲染 PNG 并遵守 maxPages 上限（不会把整本长 PDF 一次渲染完）', async () => {
    const pdf = makePdf([
      ['Page one text for render test', 'Second line on page one.'],
      ['Page two text for render test', 'Second line on page two.'],
      ['Page three text for render test'],
    ]);
    const pages = await renderPdfPageImages(pdf, { maxPages: 2, scale: 1 });
    expect(pages.map((p) => p.pageNo)).toEqual([1, 2]);
    for (const page of pages) {
      expect(Buffer.from(page.png).subarray(0, 4).toString('hex')).toBe('89504e47');
      expect(page.png.length).toBeGreaterThan(1000);
    }
  }, 30_000);
});
