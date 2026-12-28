/**
 * 知识库 PDF 上传接口（网关）测试。
 *
 * 关注点：
 *   ① 上传即解析：失败（非 PDF / 无文本层）直接 4xx，不产生审批单；
 *   ② 审批单 args 只带元数据 + stagingId，**不含正文/分块**；
 *   ③ 原 PDF 落对象存储，staging 落库；非管理员 403；
 *   ④ 审批回放白名单含 knowledge.upsert_pdf_document；删除 PDF 文档时清理旧对象。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { makeDocx, makeOleBuffer, makeXlsx } from './helpers/make-office.js';
import { OFFICE_MIME } from '../packages/gateway/src/knowledge/office.js';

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
  }, 30_000);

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
  }, 30_000);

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
      expect(detail.data.contextual).toMatchObject({ total: 1, withContext: 1, status: 'ok', error: null });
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
  }, 30_000);

  it('列表支持生效日期区间过滤与排序，摘要带 contextualStatus', async () => {
    const base = {
      tenantId: 't-1', deptId: 'dept-general', content: '正文', sensitivity: 'internal' as const,
      ownerId: 'u-admin', sourceType: 'pdf' as const, sourceName: 'x.pdf', sourceMime: 'application/pdf',
      sourceSize: 1024, sourceSha256: 'sha', pageCount: 1, parseQuality: 'ok' as const,
      parseVersion: 'local-text@test', chunkCount: 0,
    };
    await store.upsertKnowledgeDocWithChunks(
      { ...base, id: 'list-ctx-1', title: '列表筛选-B', updatedAt: '2026-01-01T00:00:00.000Z', effectiveDate: '2024-01-01', docVersion: 'v1' },
      [],
    );
    await store.upsertKnowledgeDocWithChunks(
      { ...base, id: 'list-ctx-2', title: '列表筛选-A', updatedAt: '2026-03-01T00:00:00.000Z', effectiveDate: '2025-06-01' },
      [],
    );
    await store.upsertKnowledgeDocWithChunks(
      { ...base, id: 'list-ctx-3', title: '列表筛选-C', updatedAt: '2026-02-01T00:00:00.000Z', effectiveDate: '2026-02-01' },
      [],
    );
    await store.upsertKnowledgeDocWithChunks(
      { ...base, id: 'list-ctx-4', title: '列表筛选-D', updatedAt: '2026-04-01T00:00:00.000Z' },
      [],
    );
    await store.updateKnowledgeDocContextualState('t-1', 'list-ctx-1', {
      status: 'ok', error: null, updatedAt: '2026-04-02T00:00:00.000Z',
    });
    const get = async (query: string) => {
      const res = await fetch(`${baseUrl}/v1/knowledge/docs?q=${encodeURIComponent('列表筛选-')}${query}`, {
        headers: { 'x-test-user': 'admin' },
      });
      return { status: res.status, body: (await res.json()) as { data?: Array<Record<string, unknown>>; message?: string } };
    };
    const ids = async (query: string) => {
      const out = await get(query);
      expect(out.status).toBe(200);
      return out.body.data!.map((d) => d.id);
    };

    // 默认按更新时间倒序；摘要带 contextualStatus
    expect(await ids('')).toEqual(['list-ctx-4', 'list-ctx-2', 'list-ctx-3', 'list-ctx-1']);
    const listed = await get('');
    const first = listed.body.data!.find((d) => d.id === 'list-ctx-1');
    expect(first?.contextualStatus).toBe('ok');
    const none = listed.body.data!.find((d) => d.id === 'list-ctx-2');
    expect(none?.contextualStatus).toBe('none');
    // 生效日期排序：无生效日期的文档永远排最后
    expect(await ids('&sort=effectiveDate&order=asc')).toEqual(['list-ctx-1', 'list-ctx-2', 'list-ctx-3', 'list-ctx-4']);
    expect(await ids('&sort=effectiveDate&order=desc')).toEqual(['list-ctx-3', 'list-ctx-2', 'list-ctx-1', 'list-ctx-4']);
    expect(await ids('&sort=title&order=asc')).toEqual(['list-ctx-2', 'list-ctx-1', 'list-ctx-3', 'list-ctx-4']);
    // 生效日期区间过滤：未填生效日期的文档不命中（与检索同口径）
    expect(await ids('&effectiveAfter=2025-01-01')).toEqual(['list-ctx-2', 'list-ctx-3']);
    expect(await ids('&effectiveBefore=2025-06-01')).toEqual(['list-ctx-2', 'list-ctx-1']);
    expect(await ids('&effectiveAfter=2025-01-01&effectiveBefore=2026-01-01')).toEqual(['list-ctx-2']);
    expect(await ids('&effectiveAfter=2030-01-01')).toEqual([]);
    // 参数校验
    expect((await get('&effectiveAfter=2025/01/01')).status).toBe(400);
    expect((await get('&effectiveAfter=2026-01-01&effectiveBefore=2025-01-01')).status).toBe(400);
    expect((await get('&sort=owner')).status).toBe(400);
    expect((await get('&order=up')).status).toBe(400);
  });

  it('Contextual 锁降级：缓存不可用时不做跨副本互斥，仍生成并回写状态', async () => {
    const previous = config.knowledge.contextualChunks;
    (config.knowledge as { contextualChunks: boolean }).contextualChunks = true;
    try {
      const parentId = uuid();
      const childId = uuid();
      await store.upsertKnowledgeDocWithChunks(
        {
          id: 'pdf-lock-degrade', tenantId: 't-1', deptId: 'dept-general', title: '锁降级文档', content: '正文',
          sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-25T00:00:00.000Z',
          sourceType: 'pdf', sourceName: 'd.pdf', sourceMime: 'application/pdf', sourceSize: 1024,
          sourceSha256: 'sha', sourceObjectKey: 'knowledge/t-1/pdf-lock-degrade/x.pdf', pageCount: 1,
          parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
        },
        [
          { id: parentId, tenantId: 't-1', docId: 'pdf-lock-degrade', level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '父块', contentHash: 'hp', tokenCount: 2, createdAt: '2026-12-25T00:00:00.000Z' },
          { id: childId, tenantId: 't-1', docId: 'pdf-lock-degrade', level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '子块正文内容', contentHash: 'hc', tokenCount: 6, createdAt: '2026-12-25T00:00:00.000Z' },
        ],
      );
      const localCtx = {
        ...(ctx() as unknown as Record<string, unknown>),
        cache: {
          incr: async () => { throw new Error('redis down'); },
          del: async () => { throw new Error('redis down'); },
        },
        router: { chat: async () => ({ content: '背景：缓存故障下仍生成上下文' }) },
      };
      const approval = {
        id: 'a-lock-degrade', tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: 'tr-lock-degrade',
        tool: KB_UPSERT_PDF_TOOL, args: { id: 'pdf-lock-degrade', title: '锁降级文档' },
        reason: '上传 PDF', status: 'pending' as const, createdAt: '2026-12-25T00:00:00.000Z',
        identityScope: { role: 'platform-admin', deptId: 'dept-general', sensitivity: 'internal' as const },
      };
      const outcome = await executeApprovedKnowledgeWrite(localCtx as never, approval as never, 'u-approver');
      expect(outcome.ok).toBe(true);
      let summary: string | undefined;
      let status: string | undefined;
      for (let i = 0; i < 150; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        summary = (await store.listKnowledgeChunks('t-1', 'pdf-lock-degrade', 'child'))[0]?.contextSummary;
        status = (await store.getKnowledgeDoc('t-1', 'pdf-lock-degrade'))?.contextualStatus;
        if (summary && status === 'ok') break;
      }
      expect(summary).toBe('背景：缓存故障下仍生成上下文');
      expect(status).toBe('ok');
    } finally {
      (config.knowledge as { contextualChunks: boolean }).contextualChunks = previous;
    }
  }, 30_000);

  it('Contextual 索引刷新（reindex）失败会重试一次；失败时详情状态为 blocked 并带错误摘要', async () => {
    const previous = config.knowledge.contextualChunks;
    (config.knowledge as { contextualChunks: boolean }).contextualChunks = true;
    try {
      const parentId = uuid();
      const childId = uuid();
      await store.upsertKnowledgeDocWithChunks(
        {
          id: 'pdf-reindex-retry', tenantId: 't-1', deptId: 'dept-general', title: '索引重试文档', content: '正文',
          sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-25T00:00:00.000Z',
          sourceType: 'pdf', sourceName: 'r.pdf', sourceMime: 'application/pdf', sourceSize: 1024,
          sourceSha256: 'sha', sourceObjectKey: 'knowledge/t-1/pdf-reindex-retry/x.pdf', pageCount: 1,
          parseQuality: 'ok', parseVersion: 'local-text@test', chunkCount: 1,
        },
        [
          { id: parentId, tenantId: 't-1', docId: 'pdf-reindex-retry', level: 'parent', chunkIndex: 0, chunkType: 'parent', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '父块', contentHash: 'hp', tokenCount: 2, createdAt: '2026-12-25T00:00:00.000Z' },
          { id: childId, tenantId: 't-1', docId: 'pdf-reindex-retry', level: 'child', parentId, chunkIndex: 1, chunkType: 'text', sectionPath: '章', pageNo: 1, pageEnd: 1, content: '子块正文内容', contentHash: 'hc', tokenCount: 6, createdAt: '2026-12-25T00:00:00.000Z' },
        ],
      );
      let reindexAttempts = 0;
      const localCtx = {
        ...(ctx() as unknown as Record<string, unknown>),
        router: { chat: async () => ({ content: '背景：索引重试测试上下文' }) },
        mcp: {
          call: async (params: { toolName: string }) => {
            if (params.toolName === 'knowledge.reindex_pdf_document') {
              reindexAttempts += 1;
              if (reindexAttempts === 1) return { ok: false, content: 'mcp timeout' };
            }
            return { ok: true, content: 'ok', structured: {}, traceId: 't' };
          },
        },
      };
      const approval = {
        id: 'a-reindex', tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: 'tr-reindex',
        tool: KB_UPSERT_PDF_TOOL, args: { id: 'pdf-reindex-retry', title: '索引重试文档' },
        reason: '上传 PDF', status: 'pending' as const, createdAt: '2026-12-25T00:00:00.000Z',
        identityScope: { role: 'platform-admin', deptId: 'dept-general', sensitivity: 'internal' as const },
      };
      await executeApprovedKnowledgeWrite(localCtx as never, approval as never, 'u-approver');
      for (let i = 0; i < 150; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const doc = await store.getKnowledgeDoc('t-1', 'pdf-reindex-retry');
        if (doc?.contextualStatus === 'ok') break;
      }
      expect(reindexAttempts).toBe(2);
      const doc = await store.getKnowledgeDoc('t-1', 'pdf-reindex-retry');
      expect(doc?.contextualStatus).toBe('ok');

      // 再跑一次：这次 reindex 两次都失败 → 状态 blocked，详情带 reindex 错误摘要
      const localCtx2 = {
        ...(ctx() as unknown as Record<string, unknown>),
        router: { chat: async () => ({ content: '背景：第二次上下文' }) },
        mcp: {
          call: async (params: { toolName: string }) =>
            params.toolName === 'knowledge.reindex_pdf_document'
              ? { ok: false, content: 'mcp down' }
              : { ok: true, content: 'ok', structured: {}, traceId: 't' },
        },
      };
      const approval2 = { ...approval, id: 'a-reindex-2', traceId: 'tr-reindex-2' };
      await executeApprovedKnowledgeWrite(localCtx2 as never, approval2 as never, 'u-approver');
      for (let i = 0; i < 150; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        const latest = await store.getKnowledgeDoc('t-1', 'pdf-reindex-retry');
        if (latest?.contextualStatus === 'blocked') break;
      }
      const blocked = await store.getKnowledgeDoc('t-1', 'pdf-reindex-retry');
      expect(blocked?.contextualStatus).toBe('blocked');
      expect(blocked?.contextualError ?? '').toContain('mcp down');
      const detailRes = await fetch(`${baseUrl}/v1/knowledge/docs/pdf-reindex-retry`, {
        headers: { 'x-test-user': 'admin' },
      });
      const detail = (await detailRes.json()) as { data: { contextual: Record<string, unknown> } };
      expect(detail.data.contextual).toMatchObject({ status: 'blocked', error: expect.stringContaining('索引刷新失败') });
      // 列表摘要也带同一状态（控制台列表徽标数据源）
      const listRes = await fetch(`${baseUrl}/v1/knowledge/docs?q=${encodeURIComponent('索引重试文档')}`, {
        headers: { 'x-test-user': 'admin' },
      });
      const list = (await listRes.json()) as { data: Array<Record<string, unknown>> };
      expect(list.data.find((d) => d.id === 'pdf-reindex-retry')?.contextualStatus).toBe('blocked');
    } finally {
      (config.knowledge as { contextualChunks: boolean }).contextualChunks = previous;
    }
  }, 30_000);

  it('Office 管理员上传 docx：解析 + 原件留档 + staging + 审批单（args 含 sourceType/MIME，不含正文）', async () => {
    const docx = makeDocx(
      [
        { text: '员工差旅与报销管理制度', style: 'Title' },
        { text: '第一章 报销标准', style: 'Heading1' },
        { text: '员工出差产生的交通与住宿费用按公司标准据实报销，需在返回后七个工作日内提交审批材料。', pageBreak: true },
        { text: '第二章 审批流程', style: 'Heading1' },
        { text: '报销申请由部门负责人审批，超过五千元需财务复核后由分管领导批准。' },
      ],
      { table: [['城市类别', '住宿上限'], ['一线城市', '600'], ['二线城市', '450']] },
    );
    const res = await fetch(`${baseUrl}/v1/knowledge/office?name=travel.docx&title=差旅制度&docVersion=v1.2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': 'admin' },
      body: docx as unknown as BodyInit,
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { data: Record<string, unknown> };
    expect(body.data.tool).toBe(KB_UPSERT_PDF_TOOL);
    expect(body.data.pageCount).toBe(2);
    expect((body.data.chunkCount as number)).toBeGreaterThan(0);
    const approval = await store.getApproval(String(body.data.approvalId));
    const args = approval!.args as Record<string, unknown>;
    expect(args.sourceType).toBe('docx');
    expect(args.sourceMime).toBe(OFFICE_MIME.docx);
    expect(String(args.sourceObjectKey)).toMatch(/\.docx$/);
    expect(args.docVersion).toBe('v1.2');
    expect(JSON.stringify(args)).not.toContain('七个工作日内');
    expect(JSON.stringify(args)).not.toContain('财务复核');
    const staging = await store.getKnowledgeStaging('t-1', String(body.data.stagingId));
    const payload = JSON.parse(staging!.payload) as { sourceType: string; chunks: unknown[] };
    expect(staging).toBeDefined();
    expect(payload.sourceType).toBe('docx');
    expect(payload.chunks.length).toBeGreaterThan(0);
    const stored = [...objects.entries()];
    const docxEntry = stored.find(([key]) => key.endsWith('.docx'));
    expect(docxEntry?.[1].equals(docx)).toBe(true);
    // Office 不生成 PDF 页图
    expect(stored.filter(([key]) => key.includes('/page-') && key.endsWith('.png'))).toHaveLength(0);
    expect(audits.some((event) => event.reason === 'knowledge.office.upload.requested')).toBe(true);
    expect(audits.some((event) => event.reason === 'knowledge.office.parse_completed')).toBe(true);
  });

  it('Office 错误分类 / 权限 / 开关：非管理员 403、非 Office 422、旧版与加密 422、开关关闭 404', async () => {
    const docx = makeDocx([{ text: '这是一段用于权限校验的测试文档正文内容，长度需要明显超过五十个字符，才能稳定通过解析器对空文本与过短正文的检查。' }]);
    const forbidden = await fetch(`${baseUrl}/v1/knowledge/office?name=x.docx&title=X`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': 'emp' },
      body: docx as unknown as BodyInit,
    });
    expect(forbidden.status).toBe(403);

    const notOffice = await fetch(`${baseUrl}/v1/knowledge/office?name=x.docx&title=X`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': 'admin' },
      body: Buffer.from('hello not office'),
    });
    expect(notOffice.status).toBe(422);
    expect(((await notOffice.json()) as { error: string }).error).toBe('not_office');

    const legacy = await fetch(`${baseUrl}/v1/knowledge/office?name=legacy.xls&title=旧表`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': 'admin' },
      body: makeOleBuffer() as unknown as BodyInit,
    });
    expect(legacy.status).toBe(422);
    expect(((await legacy.json()) as { error: string }).error).toBe('office_legacy_format');

    const encrypted = await fetch(`${baseUrl}/v1/knowledge/office?name=lock.docx&title=加密`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': 'admin' },
      body: makeOleBuffer() as unknown as BodyInit,
    });
    expect(encrypted.status).toBe(422);
    expect(((await encrypted.json()) as { error: string }).error).toBe('office_encrypted');

    const previous = config.knowledge.officeEnabled;
    (config.knowledge as { officeEnabled: boolean }).officeEnabled = false;
    try {
      const disabled = await fetch(`${baseUrl}/v1/knowledge/office?name=x.docx&title=X`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': 'admin' },
        body: docx as unknown as BodyInit,
      });
      expect(disabled.status).toBe(404);
      expect(((await disabled.json()) as { error: string }).error).toBe('knowledge_office_disabled');
    } finally {
      (config.knowledge as { officeEnabled: boolean }).officeEnabled = previous;
    }
    const failures = audits.filter((event) => event.reason === 'knowledge.office.parse_failed');
    expect(failures.some((event) => event.detail?.code === 'not_office')).toBe(true);
    expect(failures.some((event) => event.detail?.code === 'office_legacy_format')).toBe(true);
    expect((await store.listApprovals({ tenantId: 't-1' })).length).toBe(0);
    expect(objects.size).toBe(0);
  });

  it('Office 原件下载与详情：xlsx 返回 attachment + 正确 MIME；/pdf 只服务 PDF；不可见 404', async () => {
    const xlsx = makeXlsx([{ name: '预算表', rows: [['部门', '预算'], ['研发部', 100]] }]);
    const docId = 'office-download-1';
    const objectKey = 'knowledge/t-1/office-download-1/x.xlsx';
    objects.set(objectKey, xlsx);
    await store.upsertKnowledgeDocWithChunks(
      {
        id: docId, tenantId: 't-1', deptId: 'dept-general', title: 'Office 预算', content: '# 预算表',
        sensitivity: 'confidential', ownerId: 'u-admin', updatedAt: '2026-12-22T00:00:00.000Z',
        sourceType: 'xlsx', sourceName: '预算 2026.xlsx', sourceMime: OFFICE_MIME.xlsx,
        sourceSize: xlsx.length, sourceObjectKey: objectKey, pageCount: 1,
        parseQuality: 'ok', parseVersion: 'ooxml@1+chunker@1', chunkCount: 1,
      },
      [],
    );
    const detailRes = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}`, { headers: { 'x-test-user': 'admin' } });
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as { data: { source: Record<string, unknown> } };
    expect(detail.data.source).toMatchObject({ type: 'xlsx', mime: OFFICE_MIME.xlsx, name: '预算 2026.xlsx' });

    const sourceRes = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}/source`, { headers: { 'x-test-user': 'admin' } });
    expect(sourceRes.status).toBe(200);
    expect(sourceRes.headers.get('content-type')).toBe(OFFICE_MIME.xlsx);
    expect(sourceRes.headers.get('content-disposition') ?? '').toContain('attachment;');
    expect(sourceRes.headers.get('content-disposition') ?? '').toContain(encodeURIComponent('预算 2026.xlsx'));
    expect(sourceRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await sourceRes.arrayBuffer()).equals(xlsx)).toBe(true);

    const pdfRoute = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}/pdf`, { headers: { 'x-test-user': 'admin' } });
    expect(pdfRoute.status).toBe(404);
    const denied = await fetch(`${baseUrl}/v1/knowledge/docs/${docId}/source`, { headers: { 'x-test-user': 'emp' } });
    expect(denied.status).toBe(404);
  });

  it('Office 驳回清理：删除 staging 行与原件对象（复用 PDF 清理链路）', async () => {
    const docx = makeDocx([{ text: '这是一段用于驳回清理校验的测试文档正文内容，长度需要明显超过五十个字符，才能稳定通过解析器对空文本与过短正文的检查。' }]);
    const res = await fetch(`${baseUrl}/v1/knowledge/office?name=reject.docx&title=待驳回说明`, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-test-user': 'admin' },
      body: docx as unknown as BodyInit,
    });
    expect(res.status).toBe(202);
    const data = (await res.json()) as { data: { approvalId: string; stagingId: string; docId: string } };
    const approval = await store.getApproval(data.data.approvalId);
    expect(approval).toBeDefined();
    expect([...objects.keys()].some((key) => key.endsWith('.docx'))).toBe(true);
    await cleanupRejectedKnowledgeStaging(ctx(), approval!);
    expect(await store.getKnowledgeStaging('t-1', data.data.stagingId)).toBeUndefined();
    expect([...objects.keys()].some((key) => key.endsWith('.docx'))).toBe(false);
  });
});

describe('迁移 0012（knowledge_docs.contextual_*）自包含与补列一致', () => {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  it('两端 DDL 自包含、列名一致，且与 init() 的补列逐字对得上', async () => {
    const sqlite = await import('../packages/platform-core/src/store/migrations/0012_knowledge_contextual_status/sqlite.js');
    const postgres = await import('../packages/platform-core/src/store/migrations/0012_knowledge_contextual_status/postgres.js');
    const columns = ['contextual_status', 'contextual_error', 'contextual_updated_at'];
    const sqliteStmts = sqlite.SQL.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const pgStmts = postgres.SQL.split(';').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
    expect(sqliteStmts).toEqual(columns.map((c) => `ALTER TABLE knowledge_docs ADD COLUMN ${c} TEXT`));
    expect(pgStmts).toEqual(columns.map((c) => `ALTER TABLE knowledge_docs ADD COLUMN IF NOT EXISTS ${c} TEXT`));
    const metadata = await readFile(resolve(ROOT, 'packages/platform-core/src/store/metadata.ts'), 'utf8');
    const pg = await readFile(resolve(ROOT, 'packages/platform-core/src/store/pg.ts'), 'utf8');
    for (const col of columns) {
      expect(metadata).toContain(`this.addColumnIfMissing('knowledge_docs', '${col}', 'TEXT')`);
      expect(pg).toContain(`await addColumn('knowledge_docs', '${col}', 'TEXT')`);
    }
    for (const name of ['sqlite.ts', 'postgres.ts', 'index.ts']) {
      const source = await readFile(resolve(ROOT, 'packages/platform-core/src/store/migrations/0012_knowledge_contextual_status', name), 'utf8');
      expect(source).not.toMatch(/from '\.\.\/\.\.\//);
      expect(source).not.toMatch(/from '@eap\//);
    }
  });
});
