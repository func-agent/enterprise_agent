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
