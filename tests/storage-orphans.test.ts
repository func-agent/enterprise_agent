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
import { describe, expect, it } from 'vitest';
import { SqliteMetadataStore, type Identity } from '@eap/platform-core';
import { storageRoutes } from '../packages/gateway/src/routes/storage.js';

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
});
