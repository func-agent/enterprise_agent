/**
 * 审计检索与归档保留期契约。
 *
 * 审计事件字段一直很完整（主体、资源、成本、结果、原因都有），
 * 但存储层此前只开放 tenantId/kind/limit 三个过滤条件 ——
 * 合规场景最常问的「谁做了什么」「哪些失败了」根本查不出来。
 */
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  FsObjectStore,
  SqliteMetadataStore,
  type AuditEvent,
  type Identity,
  type MetadataStore,
  type TraceRecord,
} from '../packages/platform-core/src/index.js';
import { AuditService } from '../packages/gateway/src/audit/service.js';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const identity: Identity = {
  tenantId: 't-1',
  userId: 'u-1',
  role: 'employee',
  deptId: 'dept-general',
  sensitivity: 'internal',
  scopes: [],
  claims: {},
};

function event(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: `e-${Math.random().toString(36).slice(2, 10)}`,
    ts: '2026-11-27T00:00:00.000Z',
    kind: 'llm',
    tenantId: 't-1',
    userId: 'u-1',
    role: 'employee',
    deptId: 'dept-general',
    traceId: 'trace-1',
    model: 'smart-model',
    provider: 'minimax',
    status: 'ok',
    ...overrides,
  };
}

describe('审计检索维度与游标分页', () => {
  let store: MetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  it('按用户、状态、工具、模型过滤', async () => {
    await store.appendAudit(event({ id: 'a', userId: 'u-1', status: 'ok', tool: 'chatbi.list_metrics', model: 'smart-model' }));
    await store.appendAudit(event({ id: 'b', userId: 'u-2', status: 'error', tool: 'chatbi.query', model: 'minimax' }));
    await store.appendAudit(event({ id: 'c', userId: 'u-3', status: 'blocked', tool: 'chatbi.list_metrics', model: 'minimax' }));

    expect((await store.listAudit({ userId: 'u-2' })).map((e) => e.id)).toEqual(['b']);
    expect((await store.listAudit({ status: 'blocked' })).map((e) => e.id)).toEqual(['c']);
    expect((await store.listAudit({ tool: 'chatbi.list_metrics' })).map((e) => e.id).sort()).toEqual(['a', 'c']);
    expect((await store.listAudit({ model: 'minimax' })).map((e) => e.id).sort()).toEqual(['b', 'c']);

    await store.appendAudit(event({ id: 'd', appId: 'app-finance', reason: 'library.item_member.upsert' }));
    await store.appendAudit(event({ id: 'e', appId: 'app-hr', reason: 'library.item_member.delete' }));
    expect((await store.listAudit({ appId: 'app-finance' })).map((e) => e.id)).toEqual(['d']);
    expect((await store.listAudit({ reason: 'library.item_member.delete' })).map((e) => e.id)).toEqual(['e']);
    expect((await store.listAudit({ appId: 'app-finance', reason: 'library.item_member.upsert' })).map((e) => e.id)).toEqual(['d']);
    expect((await store.listAudit({ appId: 'app-finance', reason: 'library.item_member.delete' }))).toEqual([]);
  });

  it('按时间区间与 Trace 过滤', async () => {
    await store.appendAudit(event({ id: 'old', ts: '2026-11-01T00:00:00.000Z', traceId: 'trace-old' }));
    await store.appendAudit(event({ id: 'mid', ts: '2026-11-15T00:00:00.000Z', traceId: 'trace-mid' }));
    await store.appendAudit(event({ id: 'new', ts: '2026-11-25T00:00:00.000Z', traceId: 'trace-new' }));

    expect((await store.listAudit({ from: '2026-11-10T00:00:00.000Z' })).map((e) => e.id).sort())
      .toEqual(['mid', 'new']);
    expect((await store.listAudit({ to: '2026-11-20T00:00:00.000Z' })).map((e) => e.id).sort())
      .toEqual(['mid', 'old']);
    expect((await store.listAudit({ traceId: 'trace-mid' })).map((e) => e.id)).toEqual(['mid']);
  });

  it('游标分页不漏不重：同一毫秒的多条记录也要翻得完', async () => {
    const sameTs = '2026-11-27T00:00:00.000Z';
    // 5 条同 ts + 5 条不同 ts
    for (let i = 0; i < 5; i += 1) {
      await store.appendAudit(event({ id: `same-${i}`, ts: sameTs }));
    }
    for (let i = 0; i < 5; i += 1) {
      await store.appendAudit(event({ id: `other-${i}`, ts: `2026-11-2${i}T00:00:00.000Z` }));
    }

    const seen: string[] = [];
    let cursor: { ts: string; id: string } | undefined;
    for (let page = 0; page < 20; page += 1) {
      const rows = await store.listAudit({ limit: 2, cursor });
      if (!rows.length) break;
      seen.push(...rows.map((e) => e.id));
      const last = rows[rows.length - 1];
      cursor = { ts: last.ts, id: last.id };
    }
    expect(seen.length).toBe(10);
    expect(new Set(seen).size).toBe(10);
  });

  it('不传任何过滤条件时保持原有语义：只按 limit 截断', async () => {
    for (let i = 0; i < 5; i += 1) {
      await store.appendAudit(event({ id: `e-${i}` }));
    }
    expect((await store.listAudit({})).length).toBe(5);
    expect((await store.listAudit({ limit: 2 })).length).toBe(2);
    expect((await store.listAudit({ limit: 0 })).length).toBe(0);
  });

  it('按 trace 还原调用链不再受「最近 1000 条」限制', async () => {
    // 先灌 1200 条其它 trace 的事件，再写目标 trace 的事件
    for (let i = 0; i < 1200; i += 1) {
      await store.appendAudit(event({ id: `noise-${i}`, traceId: `trace-noise-${i}` }));
    }
    await store.appendAudit(event({ id: 'target', traceId: 'trace-target' }));
    await store.appendTrace({
      traceId: 'trace-target', tenantId: 't-1', userId: 'u-1', name: '目标调用',
      ts: '2026-11-27T00:00:00.000Z', promptTokens: 10, completionTokens: 5, costUsd: 0.01,
      metadata: {},
    });

    const objects = new FsObjectStore(join(tmpdir(), `eap-audit-empty-${Date.now()}`));
    await objects.init();
    const audit = new AuditService(store, objects);
    const chain = await audit.reconstruct('trace-target', 't-1');

    expect(chain.events.map((e) => e.id)).toEqual(['target']);
    expect(chain.traces.map((t) => t.traceId)).toEqual(['trace-target']);
  });

  it('Trace 列表游标分页：按 (ts, trace_id) 倒序稳定翻页，不漏不重且末页 nextCursor 为 null', async () => {
    const sameTs = '2026-11-27T00:00:00.000Z';
    for (let i = 0; i < 5; i += 1) {
      await store.appendTrace({
        traceId: `trace-same-${i}`, tenantId: 't-1', userId: 'u-1', name: 'chat', ts: sameTs,
        input: { seq: i }, output: { ok: true }, promptTokens: 1, completionTokens: 1, costUsd: 0, metadata: {},
      });
    }
    for (let i = 0; i < 3; i += 1) {
      await store.appendTrace({
        traceId: `trace-other-${i}`, tenantId: 't-1', userId: 'u-1', name: 'chat',
        ts: `2026-11-2${i}T00:00:00.000Z`, promptTokens: 1, completionTokens: 1, costUsd: 0, metadata: {},
      });
    }
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.identity = { ...identity, role: 'admin' };
      next();
    });
    app.use(adminRoutes({
      store,
      policy: { evaluate: () => ({ allowed: true, matched: [] }) },
      audit: { record: async () => undefined },
    } as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const suffix = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
        const response = await fetch(`${root}/v1/admin/traces?limit=2${suffix}`);
        expect(response.status).toBe(200);
        const payload = await response.json() as { data: TraceRecord[]; nextCursor: string | null };
        expect(payload.data.length).toBeLessThanOrEqual(2);
        seen.push(...payload.data.map((trace) => trace.traceId));
        cursor = payload.nextCursor;
        pages += 1;
      } while (cursor && pages < 20);
      expect(pages).toBe(4);
      expect(cursor).toBeNull();
      expect(seen).toHaveLength(8);
      expect(new Set(seen).size).toBe(8);
      // 同一毫秒按 trace_id 倒序兜底，翻页顺序稳定
      expect(seen.slice(0, 5)).toEqual([
        'trace-same-4', 'trace-same-3', 'trace-same-2', 'trace-same-1', 'trace-same-0',
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('非法时间、游标和分页参数明确返回 400，不再静默扩大查询范围', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.identity = { ...identity, role: 'admin' };
      next();
    });
    app.use(adminRoutes({
      store,
      policy: { evaluate: () => ({ allowed: true, matched: [] }) },
      audit: { record: async () => undefined },
    } as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const path of [
        '/v1/admin/audit?cursor=garbage',
        '/v1/admin/audit?from=not-a-date',
        '/v1/admin/audit?limit=abc',
        '/v1/admin/audit/export?from=not-a-date',
        '/v1/admin/audit/export?limit=abc',
        '/v1/admin/traces?cursor=garbage',
        '/v1/admin/traces?limit=0',
      ]) {
        const response = await fetch(`${root}${path}`);
        expect(response.status, path).toBe(400);
        expect((await response.json()).error, path).toMatch(/^invalid_(request|pagination)$/);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('审计归档保留期', () => {
  let store: MetadataStore;
  let root: string;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    root = join(tmpdir(), `eap-audit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  });

  afterEach(async () => {
    await store.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('只删除超过保留期的归档，未到期的必须留着', async () => {
    const objects = new FsObjectStore(root, 90);
    await objects.init();
    const audit = new AuditService(store, objects);

    const today = new Date('2026-11-27T00:00:00.000Z');
    // 100 天前（过期）、10 天前（未过期）、今天
    await objects.put('audit/t-1/2026-08-19/e1.json', '{}');
    await objects.put('audit/t-1/2026-11-17/e2.json', '{}');
    await objects.put('audit/t-1/2026-11-27/e3.json', '{}');

    const removed = await audit.purgeExpiredArchives(today);
    expect(removed).toBe(1);
    const left = await objects.list('audit/');
    expect(left.sort()).toEqual(['audit/t-1/2026-11-17/e2.json', 'audit/t-1/2026-11-27/e3.json']);
  });

  it('保留期未配置（<=0）时不删除任何归档', async () => {
    const objects = new FsObjectStore(root, 0);
    await objects.init();
    const audit = new AuditService(store, objects);
    await objects.put('audit/t-1/2020-01-01/e1.json', '{}');
    expect(await audit.purgeExpiredArchives(new Date('2026-11-27T00:00:00.000Z'))).toBe(0);
    expect((await objects.list('audit/')).length).toBe(1);
  });

  it('删除归档时不能误删日期无法识别的对象', async () => {
    const objects = new FsObjectStore(root, 90);
    await objects.init();
    const audit = new AuditService(store, objects);
    await objects.put('audit/t-1/不是日期/e1.json', '{}');
    await objects.put('other/前缀/e2.json', '{}');
    expect(await audit.purgeExpiredArchives(new Date('2026-11-27T00:00:00.000Z'))).toBe(0);
  });
});

describe('Trace 与审批 CSV 导出', () => {
  let store: MetadataStore;
  let server: ReturnType<ReturnType<typeof express>['listen']>;
  let root: string;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.identity = { ...identity, role: 'admin' };
      next();
    });
    app.use(adminRoutes({
      store,
      policy: { evaluate: () => ({ allowed: true, matched: [] }) },
      audit: { record: async () => undefined },
    } as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  it('导出 Trace CSV：含 BOM、表头、载荷 JSON 与公式注入防护', async () => {
    await store.appendTrace({
      traceId: 'trace-csv-1', sessionId: 's-1', tenantId: 't-1', userId: 'u-1',
      name: '=HYPERLINK("http://evil")', ts: '2026-12-30T10:00:00.000Z',
      input: { q: '年假' }, output: { answer: '5 天' }, promptTokens: 12, completionTokens: 8,
      costUsd: 0.002, model: 'smart-model', metadata: { origin: 'test' },
    });
    const response = await fetch(`${root}/v1/admin/traces/export`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/csv');
    expect(response.headers.get('content-disposition')).toContain('traces-');
    const bytes = new Uint8Array(await response.clone().arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const body = await response.text();
    expect(body).toContain('trace_id,name,tenant_id,user_id');
    expect(body).toContain('trace-csv-1');
    expect(body).toContain("'=HYPERLINK");
    expect(body).toContain('""q"":""年假""');
    expect(body).toContain('""origin"":""test""');

    const bad = await fetch(`${root}/v1/admin/traces/export?limit=0`);
    expect(bad.status).toBe(400);
  });

  it('审计导出跨页流式：>1000 条分页导出完整、无 Content-Length（chunked 流式）', async () => {
    const base = event({});
    for (let i = 0; i < 1100; i += 1) {
      await store.appendAudit({
        ...base,
        id: `audit-stream-${i}`,
        ts: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
        traceId: `trace-stream-${String(i).padStart(4, '0')}`,
      });
    }
    const response = await fetch(`${root}/v1/admin/audit/export?limit=1100`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBeNull();
    const body = await response.text();
    const lines = body.replace(/^\uFEFF/, '').split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(1101);
    expect(body).toContain('trace-stream-0000');
    expect(body).toContain('trace-stream-1099');
  }, 30_000);

  it('审批导出跨页：>200 条时游标循环无重复无遗漏且 limit 上限生效', async () => {
    const base = {
      tenantId: 't-1', userId: 'u-1', sessionId: 's-1', traceId: 'tr-bulk', tool: 'knowledge.upsert_document',
      args: { id: 'd1' }, reason: 'bulk', status: 'pending' as const,
    };
    for (let i = 0; i < 230; i += 1) {
      await store.createApproval({
        ...base,
        id: `apr-bulk-${String(i).padStart(3, '0')}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      });
    }
    const response = await fetch(`${root}/v1/admin/approvals/export?limit=230`);
    expect(response.status).toBe(200);
    const body = await response.text();
    const lines = body.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines).toHaveLength(231);
    const ids = lines.slice(1).map((line) => line.split(',')[0]);
    expect(new Set(ids).size).toBe(230);
    expect(ids).toContain('apr-bulk-000');
    expect(ids).toContain('apr-bulk-229');

    const capped = await fetch(`${root}/v1/admin/approvals/export?limit=205`);
    expect(capped.status).toBe(200);
    const cappedLines = (await capped.text()).replace(/^\uFEFF/, '').split('\r\n');
    expect(cappedLines).toHaveLength(206);
    expect(new Set(cappedLines.slice(1).map((line) => line.split(',')[0])).size).toBe(205);
  }, 30_000);

  it('导出审批 CSV：按状态过滤、按权限收敛，非法参数明确 400', async () => {
    const base = {
      tenantId: 't-1', userId: 'u-1', sessionId: 's-1', traceId: 'tr-1', tool: 'knowledge.upsert_document',
      args: { id: 'd1' }, createdAt: '2026-12-30T10:00:00.000Z',
    };
    await store.createApproval({ ...base, id: 'apr-pending', reason: '=cmd|calc', status: 'pending' });
    await store.createApproval({ ...base, id: 'apr-approved', reason: 'ok', status: 'approved' });
    const response = await fetch(`${root}/v1/admin/approvals/export?status=pending`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/csv');
    expect(response.headers.get('content-disposition')).toContain('approvals-');
    const bytes = new Uint8Array(await response.clone().arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const body = await response.text();
    expect(body).toContain('id,status,tenant_id,user_id');
    expect(body).toContain('apr-pending');
    expect(body).not.toContain('apr-approved');
    expect(body).toContain("'=cmd|calc");

    for (const path of [
      '/v1/admin/approvals/export?status=bogus',
      '/v1/admin/approvals/export?limit=abc',
      '/v1/admin/approvals/export?cursor=garbage',
    ]) {
      const res = await fetch(`${root}${path}`);
      expect(res.status, path).toBe(400);
    }
  });
});
