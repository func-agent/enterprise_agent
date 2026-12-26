/**
 * **对象存储孤儿巡检 / 清理接口**（item 5 低风险版）回归。
 *
 * 验证：
 *   ① 引用判定覆盖 knowledge_docs / staging / page_images / library_items；
 *   ② 孤儿清单只列「未被引用且非 audit/ 托管前缀」的对象；
 *   ③ 清理默认 dry-run（不删），confirm:true 才删，且删除前重新计算引用；
 *   ④ 仅平台管理员可用，清理写审计。
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FsObjectStore, MinioObjectStore, SqliteMetadataStore, type Identity } from '@eap/platform-core';
import { observeOrphansOnce, runOrphanGcOnce, scanOrphanObjects, storageRoutes } from '../packages/gateway/src/routes/storage.js';
import {
  getMaintenanceHealthSummary,
  getMaintenanceStatus,
  resetMaintenanceStatus,
} from '../packages/gateway/src/maintenance-status.js';

const PLATFORM: Identity = {
  tenantId: 't-1', userId: 'u-platform', role: 'platform-admin', deptId: 'dept-general',
  scopes: [], sensitivity: 'internal', claims: {},
};
const EMPLOYEE: Identity = {
  tenantId: 't-1', userId: 'u-emp', role: 'employee', deptId: 'dept-general',
  scopes: [], sensitivity: 'internal', claims: {},
};

describe('对象存储孤儿巡检与清理', () => {
  it('列出孤儿、dry-run 不删、confirm 才删并审计；非平台管理员 403', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertKnowledgeDocWithChunks(
      {
        id: 'pdf-orphan-test', tenantId: 't-1', deptId: 'dept-general', title: '引用文档', content: '正文',
        sensitivity: 'internal', ownerId: 'u-admin', updatedAt: '2026-12-25T00:00:00.000Z',
        sourceType: 'pdf', sourceObjectKey: 'knowledge/t-1/pdf-orphan-test/doc.pdf',
      },
      [],
    );
    await store.createKnowledgeStaging({
      id: 'stg-orphan-test', tenantId: 't-1', docId: 'pdf-orphan-test', payload: '{}', payloadChars: 2,
      sha256: 'sha', objectKey: 'knowledge/t-1/stg/stg.pdf', createdBy: 'u-admin',
      createdAt: '2026-12-25T00:00:00.000Z', expiresAt: '2099-01-01T00:00:00.000Z',
    });
    await store.replaceKnowledgePageImages('t-1', 'pdf-orphan-test', [{
      id: 'img-orphan-test', tenantId: 't-1', docId: 'pdf-orphan-test', pageNo: 1,
      objectKey: 'knowledge/t-1/pages/p1.png', embeddingDim: 0, createdAt: '2026-12-25T00:00:00.000Z',
    }]);

    const objects = new Map<string, Buffer>([
      ['knowledge/t-1/pdf-orphan-test/doc.pdf', Buffer.from('doc')],
      ['knowledge/t-1/stg/stg.pdf', Buffer.from('stg')],
      ['knowledge/t-1/pages/p1.png', Buffer.from('png')],
      ['library/t-1/orphan.bin', Buffer.from('orphan')],
      ['audit/2026/12/event.json', Buffer.from('audit')],
    ]);
    const audits: Array<{ reason?: string; detail?: Record<string, unknown> }> = [];
    const fakeObjects = {
      kind: 'fake',
      async init() {},
      async put(key: string, body: Buffer) { objects.set(key, body); return { key, etag: 'e' }; },
      async get(key: string) { return objects.get(key) ?? Buffer.alloc(0); },
      async exists(key: string) { return objects.has(key); },
      async list(prefix: string) {
        return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      },
      async delete(key: string) { objects.delete(key); },
      retentionDays: 90,
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = String(req.headers['x-test-user'] ?? '');
      if (who === 'platform') (req as unknown as { identity: Identity }).identity = PLATFORM;
      if (who === 'employee') (req as unknown as { identity: Identity }).identity = EMPLOYEE;
      next();
    });
    app.use(storageRoutes({
      store,
      objects: fakeObjects,
      audit: { record: async (event: { reason?: string; detail?: Record<string, unknown> }) => { audits.push(event); } },
    } as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = (path: string, user: string, init: RequestInit = {}): Promise<Response> =>
      fetch(`${base}${path}`, {
        ...init,
        headers: { 'content-type': 'application/json', 'x-test-user': user, ...(init.headers ?? {}) },
      });
    try {
      // 非平台管理员 403
      expect((await call('/v1/admin/storage/orphans', 'employee')).status).toBe(403);
      expect((await call('/v1/admin/storage/maintenance', 'employee')).status).toBe(403);
      const maintenanceRes = await call('/v1/admin/storage/maintenance', 'platform');
      expect(maintenanceRes.status).toBe(200);
      const maintenanceBody = ((await maintenanceRes.json()) as { data: { orphanGc: { mode: string } } }).data;
      expect(['off', 'observe', 'apply']).toContain(maintenanceBody.orphanGc.mode);

      // 孤儿清单：只列 library/t-1/orphan.bin（audit/ 被忽略，受引用对象不算孤儿）
      const scanRes = await call('/v1/admin/storage/orphans', 'platform');
      expect(scanRes.status).toBe(200);
      const scan = ((await scanRes.json()) as { data: Record<string, unknown> }).data;
      expect(scan.orphanCount).toBe(1);
      expect(scan.orphans).toEqual(['library/t-1/orphan.bin']);
      expect(scan.ignoredPrefixes).toEqual(['audit/']);
      expect((scan.referencedObjectCount as number)).toBeGreaterThanOrEqual(3);

      // 前缀过滤：knowledge/ 下没有孤儿
      const prefixed = ((await (await call('/v1/admin/storage/orphans?prefix=knowledge/', 'platform')).json()) as {
        data: { orphanCount: number };
      }).data;
      expect(prefixed.orphanCount).toBe(0);

      // 默认 dry-run：只算不删
      const dry = await call('/v1/admin/storage/orphans/purge', 'platform', { method: 'POST', body: '{}' });
      expect(dry.status).toBe(200);
      const dryBody = ((await dry.json()) as { data: { dryRun: boolean; matchedCount: number; deleted: number; wouldDelete: string[] } }).data;
      expect(dryBody).toMatchObject({ dryRun: true, matchedCount: 1, deleted: 0, wouldDelete: ['library/t-1/orphan.bin'] });
      expect(objects.has('library/t-1/orphan.bin')).toBe(true);

      // 显式 confirm 才删；被引用对象与 audit 归档都不动
      const purge = await call('/v1/admin/storage/orphans/purge', 'platform', {
        method: 'POST',
        body: JSON.stringify({ confirm: true, keys: ['library/t-1/orphan.bin', 'knowledge/t-1/pdf-orphan-test/doc.pdf'] }),
      });
      const purgeBody = ((await purge.json()) as { data: { dryRun: boolean; deleted: number; skipped: string[] } }).data;
      expect(purgeBody).toMatchObject({ dryRun: false, deleted: 1 });
      expect(purgeBody.skipped).toEqual(['knowledge/t-1/pdf-orphan-test/doc.pdf']);
      expect(objects.has('library/t-1/orphan.bin')).toBe(false);
      expect(objects.has('knowledge/t-1/pdf-orphan-test/doc.pdf')).toBe(true);
      expect(objects.has('audit/2026/12/event.json')).toBe(true);
      expect(audits.some((event) => event.reason === 'storage.orphans.purged')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.close();
    }
  });

  it('自动 GC 观察模式：只统计并返回前 10 个样例，不删除任何对象；关闭时直接跳过', async () => {
    const store = { listReferencedObjectKeys: async () => ['ref/a'] } as never;
    const objects = {
      list: async () => ['ref/a', 'audit/2026/12/event.json', ...Array.from({ length: 12 }, (_, i) => `library/t-1/orphan-${String(i).padStart(2, '0')}.bin`)],
      delete: async () => { throw new Error('观察模式绝不能删除对象'); },
    } as never;
    const disabled = await observeOrphansOnce({ store, objects }, { enabled: false });
    expect(disabled).toEqual({ enabled: false, objectTotal: 0, referenced: 0, orphanCount: 0, sample: [] });
    const observed = await observeOrphansOnce({ store, objects }, { enabled: true });
    expect(observed.enabled).toBe(true);
    expect(observed.objectTotal).toBe(14);
    expect(observed.referenced).toBe(1);
    expect(observed.orphanCount).toBe(12);
    expect(observed.sample).toHaveLength(10);
    expect(observed.sample[0]).toBe('library/t-1/orphan-00.bin');
    expect(observed.sample).not.toContain('audit/2026/12/event.json');
  });

  it('自动 GC 应用模式（apply）：白名单 + 最小年龄 + 缺失时间 fail-closed + 删除前重算引用 + 单轮上限', async () => {
    const now = new Date('2026-12-25T12:00:00.000Z');
    const old = new Date('2026-12-24T00:00:00.000Z'); // 36h 前
    const fresh = new Date('2026-12-25T11:50:00.000Z'); // 10 分钟前
    const refKey = 'library/t-1/referenced.bin';
    let refCalls = 0;
    const store = {
      listReferencedObjectKeys: async () => {
        refCalls += 1;
        // 第一次扫描无引用；删除前重算时才出现「新引用」⇒ late-ref 必须被跳过
        return refCalls === 1 ? [] : ['library/t-1/late-ref.bin'];
      },
    } as never;
    const deleted: string[] = [];
    const objects = {
      listWithMeta: async () => [
        { key: 'library/t-1/old-a.bin', lastModified: old },
        { key: 'library/t-1/old-b.bin', lastModified: old },
        { key: 'library/t-1/late-ref.bin', lastModified: old },
        { key: 'library/t-1/new.bin', lastModified: fresh },
        { key: 'library/t-1/no-mtime.bin' },
        { key: 'ops/other-old.bin', lastModified: old },
        { key: 'audit/2026/event.json', lastModified: old },
      ],
      list: async () => ['library/t-1/old-a.bin'],
      delete: async (key: string) => { deleted.push(key); },
    } as never;
    const result = await runOrphanGcOnce({ store, objects }, {
      mode: 'apply',
      now,
      minAgeMs: 60 * 60 * 1000,
      allowPrefixes: ['library/'],
      maxDeletePerRun: 1,
    });
    expect(result.enabled).toBe(true);
    expect(result.mode).toBe('apply');
    // 孤儿扫描阶段：audit/ 被忽略，其余 6 个都是候选（含 ops/ 与无时间/新对象）
    expect(result.orphanCount).toBe(6);
    expect(result.skipped).toMatchObject({
      prefix: 1, // ops/other-old.bin
      missingAge: 1, // no-mtime.bin
      tooNew: 1, // new.bin
      referenced: 1, // late-ref.bin（删除前重算引用）
      limit: 1, // 第二个符合条件的 old-b 受单轮上限 1 限制
    });
    expect(result.eligibleCount).toBe(3); // old-a / old-b / late-ref
    expect(result.deletedCount).toBe(1);
    expect(result.deletedKeys).toEqual(['library/t-1/old-a.bin']);
    expect(deleted).toEqual(['library/t-1/old-a.bin']);
    expect(deleted).not.toContain('library/t-1/late-ref.bin');
    expect(refCalls).toBe(2);

    // observe 模式不删除；off 模式直接返回
    deleted.length = 0;
    const observe = await runOrphanGcOnce({ store, objects }, { mode: 'observe' });
    expect(observe.deletedCount).toBe(0);
    expect(deleted).toEqual([]);
    const off = await runOrphanGcOnce({ store, objects }, { mode: 'off' });
    expect(off).toMatchObject({ enabled: false, mode: 'off', orphanCount: 0, deletedCount: 0 });
    // 默认配置（未开）时 runOrphanGcOnce() 也应是 off（测试环境默认）
    expect((await runOrphanGcOnce({ store, objects })).mode).toBe('off');
  });

  it('本地文件系统对象存储 listWithMeta：返回对象最后修改时间（供自动 GC 最小年龄门槛）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eap-object-meta-'));
    try {
      const store = new FsObjectStore(dir, 90);
      await store.init();
      await store.put('library/t-1/a.bin', 'a');
      await store.put('audit/2026/x.json', 'x');
      const metas = await store.listWithMeta('library/');
      expect(metas).toHaveLength(1);
      expect(metas[0]?.key).toBe('library/t-1/a.bin');
      expect(metas[0]?.lastModified).toBeInstanceOf(Date);
      expect(Number.isNaN(metas[0]!.lastModified!.getTime())).toBe(false);
      expect(await store.list('library/')).toEqual(['library/t-1/a.bin']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('自动 GC apply：租户白名单 + 每租户上限 + 告警标记 + 维护状态/healthz 摘要', async () => {
    resetMaintenanceStatus();
    const now = new Date('2026-12-26T12:00:00.000Z');
    const old = new Date('2026-12-24T00:00:00.000Z');
    const deleted: string[] = [];
    const store = { listReferencedObjectKeys: async () => [] } as never;
    const objects = {
      listWithMeta: async () => [
        { key: 'knowledge/t-allow/doc/old3.bin', lastModified: old },
        { key: 'library/t-allow/old1.bin', lastModified: old },
        { key: 'library/t-allow/old2.bin', lastModified: old },
        { key: 'library/t-deny/old4.bin', lastModified: old },
        { key: 'ops/other.bin', lastModified: old },
      ],
      list: async () => [],
      delete: async (key: string) => { deleted.push(key); },
    } as never;
    const result = await runOrphanGcOnce({ store, objects }, {
      mode: 'apply',
      now,
      minAgeMs: 0,
      allowPrefixes: ['library/', 'knowledge/'],
      tenantAllowlist: ['t-allow'],
      maxDeletePerRun: 10,
      maxDeletePerTenant: 1,
      alertThreshold: 3,
    });
    expect(result.alert).toBe(true);
    expect(result.orphanCount).toBe(5);
    expect(result.eligibleCount).toBe(3);
    expect(result.deletedCount).toBe(1);
    expect(result.deletedKeys).toEqual(['knowledge/t-allow/doc/old3.bin']);
    expect(deleted).toEqual(['knowledge/t-allow/doc/old3.bin']);
    expect(result.skipped).toMatchObject({ prefix: 1, tenantPolicy: 1, perTenantLimit: 2 });

    const status = getMaintenanceStatus();
    expect(status.orphanGc.lastRun).toMatchObject({
      mode: 'apply', orphanCount: 5, deletedCount: 1, alert: true,
    });
    expect(status.orphanGc.maxDeletePerTenant).toBeGreaterThanOrEqual(1);
    expect(status.orphanGc.tenantAllowlist).toBeDefined();
    const health = getMaintenanceHealthSummary();
    expect(health).toMatchObject({
      orphanGc: {
        mode: expect.any(String),
        lastRun: { orphanCount: 5, deletedCount: 1, alert: true },
      },
    });
    // /healthz 摘要不得泄露租户白名单配置
    expect(JSON.stringify(health)).not.toContain('t-allow');

    // 低于告警阈值且无删除 → alert=false
    const quiet = await runOrphanGcOnce({ store, objects }, {
      mode: 'observe', alertThreshold: 10,
    });
    expect(quiet.alert).toBe(false);
    resetMaintenanceStatus();
  });

  it('真实 MinIO 对象存储：put/get/list/delete 与孤儿前缀隔离（不可达时跳过）', async () => {
    const endpoint = process.env.MINIO_ENDPOINT || '127.0.0.1';
    const port = Number(process.env.MINIO_PORT || 9000);
    const healthy = await fetch(`http://${endpoint}:${port}/minio/health/live`).then((r) => r.ok).catch(() => false);
    if (!healthy) {
      console.warn('[tests] MinIO 未运行，跳过真实对象存储契约');
      return;
    }
    const store = new MinioObjectStore(
      {
        endPoint: endpoint,
        port,
        accessKey: process.env.MINIO_ACCESS_KEY || 'eapadmin',
        secretKey: process.env.MINIO_SECRET_KEY || 'eap-local-password',
        bucket: process.env.MINIO_BUCKET || 'eap-audit',
      },
      90,
    );
    await store.init();
    const prefix = `ops-check/${Date.now()}`;
    const key = `${prefix}/hello.txt`;
    try {
      const put = await store.put(key, 'hello-minio');
      expect(put.etag).toBeTruthy();
      expect(await store.exists(key)).toBe(true);
      expect((await store.get(key)).toString('utf8')).toBe('hello-minio');
      expect(await store.list(prefix)).toContain(key);
      expect(await store.list(`${prefix}/missing`)).toEqual([]);
      // listWithMeta 带 lastModified，供自动 GC 最小年龄门槛使用
      const metas = await store.listWithMeta(prefix);
      expect(metas).toHaveLength(1);
      expect(metas[0]?.key).toBe(key);
      expect(metas[0]?.lastModified).toBeInstanceOf(Date);
      expect(Number.isNaN(metas[0]!.lastModified!.getTime())).toBe(false);
      // 真实 MinIO 上跑孤儿扫描：同一前缀下未被引用的对象会被识别，被引用的不会
      const orphanKey = `${prefix}/orphan.tmp`;
      await store.put(orphanKey, 'orphan-minio');
      try {
        const scan = await scanOrphanObjects(
          {
            store: { listReferencedObjectKeys: async () => [key] },
            objects: store,
          } as never,
          prefix,
        );
        expect(scan.orphans).toEqual([orphanKey]);
      } finally {
        await store.delete(orphanKey);
      }
      expect(await store.exists(orphanKey)).toBe(false);
    } finally {
      await store.delete(key);
    }
    expect(await store.exists(key)).toBe(false);
    expect(await store.list(prefix)).not.toContain(key);
  });
  it('真实 MinIO apply：白名单+最小年龄下只删除孤儿对象、保留被引用对象（不可达时跳过）', async () => {
    const endpoint = process.env.MINIO_ENDPOINT || '127.0.0.1';
    const port = Number(process.env.MINIO_PORT || 9000);
    const healthy = await fetch(`http://${endpoint}:${port}/minio/health/live`).then((r) => r.ok).catch(() => false);
    if (!healthy) {
      console.warn('[tests] MinIO 未运行，跳过真实 MinIO apply 契约');
      return;
    }
    const minio = new MinioObjectStore(
      {
        endPoint: endpoint,
        port,
        accessKey: process.env.MINIO_ACCESS_KEY || 'eapadmin',
        secretKey: process.env.MINIO_SECRET_KEY || 'eap-local-password',
        bucket: process.env.MINIO_BUCKET || 'eap-audit',
      },
      90,
    );
    await minio.init();
    const tenant = `opsapply-${Date.now().toString(36)}`;
    const prefix = `library/${tenant}/apply-check`;
    const orphanKey = `${prefix}/orphan.bin`;
    const referencedKey = `${prefix}/referenced.bin`;
    await minio.put(orphanKey, 'orphan-real-minio');
    await minio.put(referencedKey, 'ref-real-minio');
    resetMaintenanceStatus();
    try {
      const wrapper = {
        kind: minio.kind,
        listWithMeta: async () => (await minio.listWithMeta(`library/${tenant}/`)).filter((item) => item.key.startsWith(prefix)),
        list: async () => (await minio.list(`library/${tenant}/`)).filter((key) => key.startsWith(prefix)),
        delete: async (key: string) => minio.delete(key),
      } as never;
      const result = await runOrphanGcOnce(
        {
          store: { listReferencedObjectKeys: async () => [referencedKey] },
          objects: wrapper,
        } as never,
        {
          mode: 'apply',
          now: new Date(Date.now() + 60_000),
          minAgeMs: 0,
          allowPrefixes: [`library/${tenant}/`],
          tenantAllowlist: [tenant],
          maxDeletePerRun: 10,
          maxDeletePerTenant: 5,
        },
      );
      expect(result.deletedKeys).toEqual([orphanKey]);
      expect(await minio.exists(orphanKey)).toBe(false);
      expect(await minio.exists(referencedKey)).toBe(true);
    } finally {
      await minio.delete(orphanKey).catch(() => undefined);
      await minio.delete(referencedKey).catch(() => undefined);
      resetMaintenanceStatus();
    }
  });
});
