/**
 * 知识库 PDF 上传接口（网关）测试。
 *
 * 关注点：
 *   ① 上传即解析：失败（非 PDF / 无文本层）直接 4xx，不产生审批单；
 *   ② 审批单 args 只带元数据 + stagingId，**不含正文/分块**；
 *   ③ 原 PDF 落对象存储，staging 落库；非管理员 403；
 *   ④ 审批回放白名单含 knowledge.upsert_pdf_document；删除 PDF 文档时清理旧对象。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { SqliteMetadataStore, config, uuid, type Identity } from '@eap/platform-core';
import {
  KB_REINDEX_PDF_TOOL,
  KB_UPSERT_PDF_TOOL,
  cleanupRejectedKnowledgeStaging,
  executeApprovedKnowledgeWrite,
  knowledgeRoutes,
} from '../packages/gateway/src/routes/knowledge.js';
import { makePdf } from './helpers/make-pdf.js';

const ADMIN: Identity = {
  tenantId: 't-1', userId: 'u-admin', role: 'platform-admin', deptId: 'dept-general',
  scopes: [], sensitivity: 'confidential', claims: {},
};
const EMPLOYEE: Identity = {
  tenantId: 't-1', userId: 'u-emp', role: 'employee', deptId: 'dept-general',
  scopes: [], sensitivity: 'internal', claims: {},
};

describe('PDF 上传接口', () => {
  let store: SqliteMetadataStore;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;
  const objects = new Map<string, Buffer>();
  const mcpCalls: Array<{ toolName: string; args: Record<string, unknown> }> = [];
  const audits: Array<{ reason?: string; status?: string; detail?: Record<string, unknown> }> = [];
  const cacheCounters = new Map<string, number>();

  const ctx = () =>
    ({
      store,
      cache: {
        incr: async (key: string) => {
          const next = (cacheCounters.get(key) ?? 0) + 1;
          cacheCounters.set(key, next);
          return next;
        },
        del: async (key: string) => {
          cacheCounters.delete(key);
        },
      },
      objects: {
        put: async (key: string, body: Buffer) => { objects.set(key, body); },
        delete: async (key: string) => { objects.delete(key); return true; },
        get: async (key: string) => objects.get(key) ?? Buffer.alloc(0),
      },
      mcp: {
        call: async (params: { identity: Identity; toolName: string; args: Record<string, unknown> }) => {
          mcpCalls.push({ toolName: params.toolName, args: params.args });
          return { ok: true, content: '写入成功', structured: {}, traceId: 't' };
        },
      },
      audit: {
        record: async (event: { reason?: string; status?: string; detail?: Record<string, unknown> }) => {
          audits.push(event);
        },
      },
    }) as never;

  beforeEach(async () => {
    objects.clear();
    mcpCalls.length = 0;
    audits.length = 0;
    cacheCounters.clear();
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = req.headers['x-test-user'];
      const map: Record<string, Identity> = { admin: ADMIN, emp: EMPLOYEE };
      const identity = map[String(who)];
      if (identity) (req as unknown as { identity: Identity }).identity = identity;
      next();
    });
    app.use(knowledgeRoutes(ctx()));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await store.close();
  });

  const upload = (buf: Buffer, user: string, query = 'name=leave.pdf&title=Leave') =>
    fetch(`${baseUrl}/v1/knowledge/pdf?${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': user },
      body: buf as unknown as BodyInit,
    });

  it('管理员上传：解析 + 对象留档 + staging + 审批单（args 不含正文）', async () => {
    const pdf = makePdf([
      ['Employee Leave Policy', 'Article 1 Leave days', 'Staff with 1 year service get 5 days leave.'],
    ]);
    const res = await upload(pdf, 'admin');
    expect(res.status).toBe(202);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.tool).toBe(KB_UPSERT_PDF_TOOL);
    expect(body.data.pageCount).toBe(1);
    expect(typeof body.data.chunkCount).toBe('number');
    expect((body.data.chunkCount as number)).toBeGreaterThan(0);
    expect(Object.keys(body.data)).toContain('approvalId');

    const approvalId = String(body.data.approvalId);
    const approval = await store.getApproval(approvalId);
    expect(approval?.tool).toBe(KB_UPSERT_PDF_TOOL);
    const args = approval!.args as Record<string, unknown>;
    expect(args.stagingId).toBe(body.data.stagingId);
    // 审批载荷只带元数据，不含抽取正文/分块
    expect(JSON.stringify(args)).not.toContain('Article 1 Leave days');
    expect(JSON.stringify(args)).not.toContain('Staff with 1 year service');

    const staging = await store.getKnowledgeStaging('t-1', String(body.data.stagingId));
    expect(staging).toBeDefined();
    expect(JSON.parse(staging!.payload).chunks.length).toBeGreaterThan(0);
    // 原 PDF + 前 N 页原页图片都进对象存储
    const stored = [...objects.entries()];
    const pdfEntry = stored.find(([key]) => key.endsWith('.pdf'));
    expect(pdfEntry?.[1].subarray(0, 5).toString()).toBe('%PDF-');
    const pageEntries = stored.filter(([key]) => key.includes('/page-') && key.endsWith('.png'));
    expect(pageEntries.length).toBe(1);
    expect(pageEntries[0][1].subarray(0, 4).toString('hex')).toBe('89504e47');
  });

  it('非管理员 403；非 PDF / 无文本层返回 4xx 且不产生审批单', async () => {
    const pdf = makePdf([['Employee Leave Policy', 'Staff with 1 year service get 5 days leave.']]);
    const forbidden = await upload(pdf, 'emp');
    expect(forbidden.status).toBe(403);

    const notPdf = await upload(Buffer.from('hello'), 'admin');
    expect(notPdf.status).toBe(422);
    expect((await notPdf.json()).error).toBe('not_pdf');

    const noText = await upload(makePdf([[], []]), 'admin');
    expect(noText.status).toBe(422);
    expect((await noText.json()).error).toBe('pdf_no_text_layer');

    const approvals = await store.listApprovals({ tenantId: 't-1' });
    expect(approvals.length).toBe(0);
    expect(objects.size).toBe(0);
  });

  it('详情按 id 返回 source 与可选父块（?chunks=1）', async () => {
    const docId = 'pdf-detail-1';
    const parentId = uuid();
    await store.upsertKnowledgeDocWithChunks(
      {
        id: docId, tenantId: 't-1', deptId: 'dept-general', title: 'PDF 详情', content: '# 正文',
        sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
        sourceType: 'pdf', sourceName: 'leave.pdf', sourceMime: 'application/pdf', sourceSize: 100,
        sourceSha256: 'abc', sourceObjectKey: 'knowledge/t-1/pdf-detail-1/x.pdf', pageCount: 1,
        parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
      },
      [
        { id: parentId, tenantId: 't-1', docId, level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: 'PDF 详情 > 一、总则', pageNo: 1, pageEnd: 1, content: '父块正文', contentHash: 'h1', tokenCount: 4, createdAt: '2026-12-22T00:00:00.000Z' },
      ],
    );
    const res = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}?chunks=1`, { headers: { 'x-test-user': 'admin' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect((body.data.source as Record<string, unknown>).type).toBe('pdf');
    expect((body.data.source as Record<string, unknown>).pageCount).toBe(1);
    expect((body.data.chunks as Array<Record<string, unknown>>)[0].content).toBe('父块正文');
    expect((body.data.chunks as Array<Record<string, unknown>>)[0].pageNo).toBe(1);
  });

  it('原页图片接口：按页返回 PNG，不可见文档 404', async () => {
    const docId = 'pdf-page-1';
    await store.upsertKnowledgeDocWithChunks(
      {
        id: docId, tenantId: 't-1', deptId: 'dept-general', title: '带页图的 PDF', content: '正文',
        sensitivity: 'confidential', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
        sourceType: 'pdf', pageCount: 1,
      },
      [],
    );
    await store.replaceKnowledgePageImages('t-1', docId, [
      { id: uuid(), tenantId: 't-1', docId, pageNo: 1, objectKey: 'knowledge/t-1/pdf-page-1/page-1.png', embeddingDim: 0, createdAt: '2026-12-22T00:00:00.000Z' },
    ]);
    objects.set('knowledge/t-1/pdf-page-1/page-1.png', Buffer.from('89504e470d0a1a0a', 'hex'));

    const ok = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}/pages/1`, { headers: { 'x-test-user': 'admin' } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await ok.arrayBuffer()).subarray(0, 4).toString('hex')).toBe('89504e47');
    const missing = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}/pages/9`, { headers: { 'x-test-user': 'admin' } });
    expect(missing.status).toBe(404);
    const denied = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}/pages/1`, { headers: { 'x-test-user': 'emp' } });
    expect(denied.status).toBe(404);
  });

  it('审批回放白名单包含 PDF 工具；删除 PDF 文档后清理旧对象', async () => {
    await store.upsertKnowledgeDocWithChunks(
      {
        id: 'pdf-del-1', tenantId: 't-1', deptId: 'dept-general', title: '待删 PDF', content: '正文',
        sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
        sourceType: 'pdf', sourceObjectKey: 'knowledge/t-1/pdf-del-1/x.pdf',
      },
      [],
    );
    objects.set('knowledge/t-1/pdf-del-1/x.pdf', Buffer.from('%PDF-1.4'));
    const approval = {
      id: 'a-1', tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: 'tr-1',
      tool: 'knowledge.delete_document', args: { id: 'pdf-del-1' }, reason: '删除',
      status: 'pending' as const, createdAt: '2026-12-22T00:00:00.000Z',
      identityScope: { role: 'platform-admin', deptId: 'dept-general', sensitivity: 'confidential' as const },
    };
    const outcome = await executeApprovedKnowledgeWrite(ctx(), approval as never, 'u-approver');
    expect(outcome.ok).toBe(true);
    expect(mcpCalls[0]?.toolName).toBe('knowledge.delete_document');
    expect(objects.has('knowledge/t-1/pdf-del-1/x.pdf')).toBe(false);

    // 回放 knowledge.upsert_pdf_document 也被放行
    mcpCalls.length = 0;
    const outcome2 = await executeApprovedKnowledgeWrite(
      ctx(),
      { ...approval, id: 'a-2', tool: KB_UPSERT_PDF_TOOL, args: { stagingId: 's', id: 'pdf-new' } } as never,
      'u-approver',
    );
    expect(outcome2.ok).toBe(true);
    expect(mcpCalls[0]?.toolName).toBe(KB_UPSERT_PDF_TOOL);
  });

  it('审批驳回：立刻清理 staging 行 + PDF 对象 + 页图（不等 TTL）', async () => {
    await store.createKnowledgeStaging({
      id: 'stg-rej', tenantId: 't-1', docId: 'pdf-rej', payload: '{"chunks":[]}', payloadChars: 2,
      sha256: 'sha', objectKey: 'knowledge/t-1/pdf-rej/x.pdf', createdBy: 'u-admin',
      createdAt: '2026-12-22T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
    });
    objects.set('knowledge/t-1/pdf-rej/x.pdf', Buffer.from('%PDF-1.4'));
    objects.set('knowledge/t-1/pdf-rej/page-1.png', Buffer.from('png'));
    await store.replaceKnowledgePageImages('t-1', 'pdf-rej', [{
      id: 'img-1', tenantId: 't-1', docId: 'pdf-rej', pageNo: 1,
      objectKey: 'knowledge/t-1/pdf-rej/page-1.png', embeddingDim: 0, createdAt: '2026-12-22T00:00:00.000Z',
    }]);
    const approval = {
      id: 'a-rej', tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: 'tr-rej',
      tool: KB_UPSERT_PDF_TOOL, args: { stagingId: 'stg-rej', id: 'pdf-rej', title: '待驳回 PDF' },
      reason: '上传 PDF', status: 'pending' as const, createdAt: '2026-12-22T00:00:00.000Z',
    };
    await cleanupRejectedKnowledgeStaging(ctx(), approval as never);
    expect(await store.getKnowledgeStaging('t-1', 'stg-rej')).toBeUndefined();
    expect(objects.has('knowledge/t-1/pdf-rej/x.pdf')).toBe(false);
    expect(objects.has('knowledge/t-1/pdf-rej/page-1.png')).toBe(false);
    expect(await store.listKnowledgePageImages('t-1', 'pdf-rej')).toEqual([]);

    // 与 PDF 上传无关的审批单：原样不动
    objects.set('knowledge/t-1/other/x.pdf', Buffer.from('%PDF-1.4'));
    await cleanupRejectedKnowledgeStaging(
      ctx(),
      { ...approval, id: 'a-del', tool: 'knowledge.delete_document', args: { id: 'other' } } as never,
    );
    expect(objects.has('knowledge/t-1/other/x.pdf')).toBe(true);
  });

  it('审批通过后：Contextual 在**后台**生成并回写，审批调用本身不等模型', async () => {
    const previous = config.knowledge.contextualChunks;
    (config.knowledge as { contextualChunks: boolean }).contextualChunks = true;
    try {
      const parentId = uuid();
      const childId = uuid();
      await store.upsertKnowledgeDocWithChunks(
        {
          id: 'pdf-bg', tenantId: 't-1', deptId: 'dept-general', title: '员工年假制度', content: '第一条 本制度适用于全体员工。',
          sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
          sourceType: 'pdf', sourceName: 'leave.pdf', sourceMime: 'application/pdf', sourceSize: 2048,
          sourceSha256: 'sha', sourceObjectKey: 'knowledge/t-1/pdf-bg/x.pdf', pageCount: 1,
          parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
        },
        [
          { id: parentId, tenantId: 't-1', docId: 'pdf-bg', level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '父块正文', contentHash: 'hp', tokenCount: 18, createdAt: '2026-12-22T00:00:00.000Z' },
          { id: childId, tenantId: 't-1', docId: 'pdf-bg', level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '制度 > 一、总则', pageNo: 1, pageEnd: 1, content: '第一条 本制度适用于全体员工。', contentHash: 'hc', tokenCount: 14, createdAt: '2026-12-22T00:00:00.000Z' },
        ],
      );
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let chatCalls = 0;
      const localCtx = {
        ...(ctx() as unknown as Record<string, unknown>),
        router: {
          chat: async () => {
            chatCalls += 1;
            await gate;
            return { content: '背景：本章说明员工年假天数与申请流程' };
          },
        },
      };
      const approval = {
        id: 'a-bg', tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: 'tr-bg',
        tool: KB_UPSERT_PDF_TOOL, args: { id: 'pdf-bg', title: '员工年假制度' },
        reason: '上传 PDF', status: 'pending' as const, createdAt: '2026-12-22T00:00:00.000Z',
        identityScope: { role: 'platform-admin', deptId: 'dept-general', sensitivity: 'internal' as const },
      };
      const outcome = await executeApprovedKnowledgeWrite(localCtx as never, approval as never, 'u-approver');
      expect(outcome.ok).toBe(true);
      // 审批返回时模型还没吐字 ⇒ 上下文尚未落库（证明不阻塞）
      expect((await store.listKnowledgeChunks('t-1', 'pdf-bg', 'child'))[0]?.contextSummary).toBeUndefined();
      release();
      let summary: string | undefined;
      for (let i = 0; i < 100; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        summary = (await store.listKnowledgeChunks('t-1', 'pdf-bg', 'child'))[0]?.contextSummary;
        if (summary) break;
      }
      expect(summary).toBe('背景：本章说明员工年假天数与申请流程');
      expect(chatCalls).toBeGreaterThan(0);
      // 父块不生成上下文
      expect((await store.listKnowledgeChunks('t-1', 'pdf-bg', 'parent'))[0]?.contextSummary).toBeUndefined();
      // 后台完成后通知 mcp-hub 刷新块级索引
      for (let i = 0; i < 100; i += 1) {
        if (mcpCalls.some((call) => call.toolName === KB_REINDEX_PDF_TOOL)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(mcpCalls.some((call) => call.toolName === KB_REINDEX_PDF_TOOL)).toBe(true);
    } finally {
      (config.knowledge as { contextualChunks: boolean }).contextualChunks = previous;
    }
  });

  it('上传可填文档版本 / 生效日期；解析成功与失败都留审计与延迟', async () => {
    const pdf = makePdf([
      ['Leave Policy', 'Article 1 Leave days', 'Staff with 1 year service get 5 days leave.'],
    ]);
    const res = await upload(pdf, 'admin', 'name=leave.pdf&title=Leave&docVersion=v2.1&effectiveDate=2026-06-01');
    expect(res.status).toBe(202);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.docVersion).toBe('v2.1');
    expect(body.data.effectiveDate).toBe('2026-06-01');
    const approvalId = String(body.data.approvalId);
    const approval = await store.getApproval(approvalId);
    expect(approval?.args).toMatchObject({ docVersion: 'v2.1', effectiveDate: '2026-06-01' });

    // 解析成功审计带延迟指标
    const parsed = audits.find((event) => event.reason === 'knowledge.pdf.parse_completed');
    expect(parsed).toBeDefined();
    expect(parsed?.status).toBe('ok');
    expect(typeof parsed?.detail?.latencyMs).toBe('number');
    expect(parsed?.detail?.pageCount).toBe(1);
    expect(parsed?.detail?.parser).toBe('local-text');
    expect(audits.some((event) => event.reason === 'knowledge.pdf.upload.requested')).toBe(true);

    // 非法生效日期 → 400（不产生审批单）
    const bad = await upload(pdf, 'admin', 'name=leave.pdf&title=Leave&effectiveDate=2026/06/01');
    expect(bad.status).toBe(400);

    // 非 PDF → 明确错误码 + 失败审计带延迟
    audits.length = 0;
    const notPdf = await upload(Buffer.from('plain text, not a pdf'), 'admin', 'name=x.pdf&title=X');
    expect(notPdf.status).toBe(422);
    expect(((await notPdf.json()) as { error: string }).error).toBe('not_pdf');
    const failed = audits.find((event) => event.reason === 'knowledge.pdf.parse_failed');
    expect(failed).toBeDefined();
    expect(failed?.status).toBe('error');
    expect(failed?.detail?.code).toBe('not_pdf');
    expect(typeof failed?.detail?.latencyMs).toBe('number');
  });

  it('详情接口返回文档版本 / 生效日期（含 source 视图）', async () => {
    await store.upsertKnowledgeDocWithChunks(
      {
        id: 'pdf-meta', tenantId: 't-1', deptId: 'dept-general', title: '带元数据 PDF', content: '正文',
        sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
        sourceType: 'pdf', pageCount: 2, chunkCount: 1, docVersion: 'v3', effectiveDate: '2026-03-01',
      },
      [],
    );
    const res = await fetch(`${baseUrl}/v1/knowledge/docs/pdf-meta`, { headers: { 'x-test-user': 'admin' } });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { docVersion?: string; effectiveDate?: string; source: Record<string, unknown> } };
    expect(body.data.docVersion).toBe('v3');
    expect(body.data.effectiveDate).toBe('2026-03-01');
    expect(body.data.source.docVersion).toBe('v3');
    expect(body.data.source.effectiveDate).toBe('2026-03-01');
  });

  it('后台 Contextual：失败重试一次后成功，并写入 knowledge.pdf.contextual_completed 审计', async () => {
    const previous = config.knowledge.contextualChunks;
    (config.knowledge as { contextualChunks: boolean }).contextualChunks = true;
    try {
      const parentId = uuid();
      const childId = uuid();
      await store.upsertKnowledgeDocWithChunks(
        {
          id: 'pdf-bg-retry', tenantId: 't-1', deptId: 'dept-general', title: '重试验证文档', content: '正文',
          sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-24T00:00:00.000Z',
          sourceType: 'pdf', sourceName: 'r.pdf', sourceMime: 'application/pdf', sourceSize: 1024,
          sourceSha256: 'sha', sourceObjectKey: 'knowledge/t-1/pdf-bg-retry/x.pdf', pageCount: 1,
          parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
        },
        [
          { id: parentId, tenantId: 't-1', docId: 'pdf-bg-retry', level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '父块', contentHash: 'hp', tokenCount: 2, createdAt: '2026-12-24T00:00:00.000Z' },
          { id: childId, tenantId: 't-1', docId: 'pdf-bg-retry', level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '子块正文内容', contentHash: 'hc', tokenCount: 6, createdAt: '2026-12-24T00:00:00.000Z' },
        ],
      );
      let chatCalls = 0;
      const localCtx = {
        ...(ctx() as unknown as Record<string, unknown>),
        router: {
          chat: async () => {
            chatCalls += 1;
            if (chatCalls === 1) throw new Error('upstream 429 rate limited');
            return { content: '背景：重试后生成的上下文说明' };
          },
        },
      };
      const approval = {
        id: 'a-bg-retry', tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: 'tr-bg-retry',
        tool: KB_UPSERT_PDF_TOOL, args: { id: 'pdf-bg-retry', title: '重试验证文档' },
        reason: '上传 PDF', status: 'pending' as const, createdAt: '2026-12-24T00:00:00.000Z',
        identityScope: { role: 'platform-admin', deptId: 'dept-general', sensitivity: 'internal' as const },
      };
      const outcome = await executeApprovedKnowledgeWrite(localCtx as never, approval as never, 'u-approver');
      expect(outcome.ok).toBe(true);
      let summary: string | undefined;
      for (let i = 0; i < 200; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        summary = (await store.listKnowledgeChunks('t-1', 'pdf-bg-retry', 'child'))[0]?.contextSummary;
        if (summary) break;
      }
      expect(summary).toBe('背景：重试后生成的上下文说明');
      expect(chatCalls).toBe(2);
      for (let i = 0; i < 100; i += 1) {
        if (audits.some((event) => event.reason === 'knowledge.pdf.contextual_completed')) break;
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      const completed = audits.find((event) => event.reason === 'knowledge.pdf.contextual_completed');
      expect(completed).toBeDefined();
      expect(completed?.detail?.docId).toBe('pdf-bg-retry');
      expect(completed?.detail?.updated).toBe(1);
      expect(typeof completed?.detail?.latencyMs).toBe('number');
    } finally {
      (config.knowledge as { contextualChunks: boolean }).contextualChunks = previous;
    }
  });

  it('Contextual 跨副本去重：拿不到锁的后台任务跳过；详情返回 contextual 进度；列表摘要带版本/生效日期', async () => {
    const previous = config.knowledge.contextualChunks;
    (config.knowledge as { contextualChunks: boolean }).contextualChunks = true;
    try {
      const parentId = uuid();
      const childId = uuid();
      await store.upsertKnowledgeDocWithChunks(
        {
          id: 'pdf-lock', tenantId: 't-1', deptId: 'dept-general', title: '并发去重文档', content: '正文',
          sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-25T00:00:00.000Z',
          sourceType: 'pdf', sourceName: 'l.pdf', sourceMime: 'application/pdf', sourceSize: 1024,
          sourceSha256: 'sha', sourceObjectKey: 'knowledge/t-1/pdf-lock/x.pdf', pageCount: 1,
          parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
          docVersion: 'v7', effectiveDate: '2026-07-01',
        },
        [
          { id: parentId, tenantId: 't-1', docId: 'pdf-lock', level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '父块', contentHash: 'hp', tokenCount: 2, createdAt: '2026-12-25T00:00:00.000Z' },
          { id: childId, tenantId: 't-1', docId: 'pdf-lock', level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '子块正文内容', contentHash: 'hc', tokenCount: 6, createdAt: '2026-12-25T00:00:00.000Z' },
        ],
      );
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let chatCalls = 0;
      const localCtx = {
        ...(ctx() as unknown as Record<string, unknown>),
        router: {
          chat: async () => {
            chatCalls += 1;
            await gate;
            return { content: '背景：并发锁测试的上下文说明' };
          },
        },
      };
      const approval = {
        id: 'a-lock-1', tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: 'tr-lock-1',
        tool: KB_UPSERT_PDF_TOOL, args: { id: 'pdf-lock', title: '并发去重文档' },
        reason: '上传 PDF', status: 'pending' as const, createdAt: '2026-12-25T00:00:00.000Z',
        identityScope: { role: 'platform-admin', deptId: 'dept-general', sensitivity: 'internal' as const },
      };
      const approval2 = { ...approval, id: 'a-lock-2', traceId: 'tr-lock-2' };
      await executeApprovedKnowledgeWrite(localCtx as never, approval as never, 'u-approver');
      // 第二个后台任务在锁被占用期间启动 → 应直接跳过（不调用模型）
      await executeApprovedKnowledgeWrite(localCtx as never, approval2 as never, 'u-approver');
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(chatCalls).toBe(1);
      release();
      for (let i = 0; i < 100; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        if ((await store.listKnowledgeChunks('t-1', 'pdf-lock', 'child'))[0]?.contextSummary) break;
      }
      expect((await store.listKnowledgeChunks('t-1', 'pdf-lock', 'child'))[0]?.contextSummary).toBe('背景：并发锁测试的上下文说明');

      // 详情：contextual 进度 { total: 1, withContext: 1 }，且含版本/生效日期
      const detailRes = await fetch(`${baseUrl}/v1/knowledge/docs/pdf-lock`, { headers: { 'x-test-user': 'admin' } });
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { data: Record<string, unknown> };
      expect(detail.data.contextual).toEqual({ total: 1, withContext: 1 });
      expect(detail.data.docVersion).toBe('v7');
      // 列表摘要也带 docVersion / effectiveDate（控制台列表徽标的数据源）
      const listRes = await fetch(`${baseUrl}/v1/knowledge/docs`, { headers: { 'x-test-user': 'admin' } });
      const list = (await listRes.json()) as { data: Array<Record<string, unknown>> };
      const item = list.data.find((doc) => doc.id === 'pdf-lock');
      expect(item?.docVersion).toBe('v7');
      expect(item?.effectiveDate).toBe('2026-07-01');
      // 锁已释放
      expect(cacheCounters.size).toBe(0);
    } finally {
      (config.knowledge as { contextualChunks: boolean }).contextualChunks = previous;
    }
  });
});
