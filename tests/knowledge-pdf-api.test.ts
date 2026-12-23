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
import { SqliteMetadataStore, uuid, type Identity } from '@eap/platform-core';
import {
  KB_UPSERT_PDF_TOOL,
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

  const ctx = () =>
    ({
      store,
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
      audit: { record: async () => undefined },
    }) as never;

  beforeEach(async () => {
    objects.clear();
    mcpCalls.length = 0;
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
});
