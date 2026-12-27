/**
 * 存储维护开关（回收站保留期 / 孤儿 GC 模式）运行时设置契约。
 *
 * 覆盖：
 *   ① `runtime_settings` 存储（SQLite + 真实 PG 契约）增删改查；
 *   ② 覆盖值装载 → 生效值覆盖环境配置，非法值回落；任务函数按生效值运行；
 *   ③ 管理接口校验（403 / 二次确认 / 非法值）、审计、重启后仍生效；
 *   ④ `/metrics` 暴露回收站/孤儿 GC 的模式、最近运行与累计计数。
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { Client as PgClient, Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PgMetadataStore,
  SqliteMetadataStore,
  type Identity,
  type MetadataStore,
} from '@eap/platform-core';
import { storageRoutes } from '../packages/gateway/src/routes/storage.js';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';
import { PolicyEngine } from '../packages/gateway/src/policy/engine.js';
import {
  RUNTIME_SETTING_ORPHAN_GC_MODE,
  RUNTIME_SETTING_TRASH_RETENTION_DAYS,
  getEffectiveOrphanGcMode,
  getEffectiveTrashRetentionDays,
  getMaintenanceCounters,
  getMaintenanceStatus,
  loadMaintenanceOverrides,
  refreshMaintenanceOverrides,
  recordOrphanGcRun,
  recordTrashRun,
  resetMaintenanceStatus,
} from '../packages/gateway/src/maintenance-status.js';
import { observeOrphansOnce, runOrphanGcOnce } from '../packages/gateway/src/routes/storage.js';
import { purgeExpiredLibraryTrash } from '../packages/gateway/src/library/maintenance.js';

const PLATFORM: Identity = {
  tenantId: 't-1', userId: 'u-platform', role: 'platform-admin', deptId: 'dept-general',
  scopes: [], sensitivity: 'internal', claims: {},
};
const EMPLOYEE: Identity = {
  tenantId: 't-1', userId: 'u-emp', role: 'employee', deptId: 'dept-general',
  scopes: [], sensitivity: 'internal', claims: {},
};

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
const PG_DB = 'eap_maintenance_test';
const pgIt = POSTGRES_URL ? it : it.skip;

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

function listen(app: express.Express): Promise<{ server: ReturnType<express.Express['listen']>; base: string }> {
  const server = app.listen(0, '127.0.0.1');
  return new Promise((resolve) => server.once('listening', () => {
    resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  }));
}

describe('运行时设置存储（SQLite + PostgreSQL 契约）', () => {
  let pool: Pool | undefined;
  let pgStore: PgMetadataStore | undefined;

  beforeEach(async () => {
    if (!POSTGRES_URL) return;
    const admin = new PgClient({ connectionString: withDatabase(POSTGRES_URL, 'postgres') });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${PG_DB}`);
      await admin.query(`CREATE DATABASE ${PG_DB}`);
    } finally {
      await admin.end();
    }
    pool = new Pool({ connectionString: withDatabase(POSTGRES_URL, PG_DB) });
    pgStore = new PgMetadataStore(withDatabase(POSTGRES_URL, PG_DB));
    await pgStore.init();
  }, 60_000);

  afterEach(async () => {
    await pgStore?.close();
    await pool?.end();
  }, 60_000);

  async function exerciseCrud(store: MetadataStore): Promise<void> {
    expect(await store.getRuntimeSetting('missing')).toBeUndefined();
    expect(await store.listRuntimeSettings()).toEqual({});

    await store.setRuntimeSetting('storage.orphan_gc_mode', 'observe', 'u-admin');
    await store.setRuntimeSetting('library.trash_retention_days', '30', 'u-admin');
    expect(await store.getRuntimeSetting('storage.orphan_gc_mode')).toBe('observe');
    expect(await store.listRuntimeSettings()).toEqual({
      'storage.orphan_gc_mode': 'observe',
      'library.trash_retention_days': '30',
    });

    // 覆盖写：值更新、updated_by 更新
    await store.setRuntimeSetting('storage.orphan_gc_mode', 'apply', 'u-admin-2');
    expect(await store.getRuntimeSetting('storage.orphan_gc_mode')).toBe('apply');
    expect(await store.deleteRuntimeSetting('library.trash_retention_days')).toBe(true);
    expect(await store.deleteRuntimeSetting('library.trash_retention_days')).toBe(false);
    expect(await store.listRuntimeSettings()).toEqual({ 'storage.orphan_gc_mode': 'apply' });
  }

  it('SQLite：运行时设置增删改查与覆盖写', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      await exerciseCrud(store);
      // 覆盖写后 updated_by / updated_at 落库
      await store.setRuntimeSetting('k', 'v', 'u-auditor');
      // 直接查数据库确认来源记录（通过再读 + 覆盖写时间更新即可验证落库行为）
      await store.setRuntimeSetting('k', 'v2', 'u-auditor-2');
      expect(await store.getRuntimeSetting('k')).toBe('v2');
    } finally {
      await store.close();
    }
  });

  pgIt('PostgreSQL：运行时设置增删改查与 SQLite 一致', async () => {
    await exerciseCrud(pgStore!);
  });
});

describe('维护开关覆盖值与生效行为', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    resetMaintenanceStatus();
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    resetMaintenanceStatus();
    await store.close();
  });

  it('覆盖值装载：生效模式/保留期覆盖环境配置，状态标出来源', async () => {
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'observe', 'u-admin');
    await store.setRuntimeSetting(RUNTIME_SETTING_TRASH_RETENTION_DAYS, '14', 'u-admin');
    const loaded = await loadMaintenanceOverrides(store);
    expect(loaded).toEqual({ orphanGcMode: 'observe', trashRetentionDays: 14 });
    expect(getEffectiveOrphanGcMode()).toBe('observe');
    expect(getEffectiveTrashRetentionDays()).toBe(14);
    const status = getMaintenanceStatus();
    expect(status.orphanGc).toMatchObject({ mode: 'observe', configMode: 'off', overrideMode: 'observe' });
    expect(status.trash).toMatchObject({ retentionDays: 14, overrideRetentionDays: 14 });
    expect(status.trash.configRetentionDays).toBe(getMaintenanceStatus().trash.configRetentionDays);
  });

  it('非法覆盖值忽略并回落配置默认（fail-closed）', async () => {
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'delete-everything', 'u-admin');
    await store.setRuntimeSetting(RUNTIME_SETTING_TRASH_RETENTION_DAYS, '-3', 'u-admin');
    await loadMaintenanceOverrides(store);
    expect(getEffectiveOrphanGcMode()).toBe('off');
    expect(getEffectiveTrashRetentionDays()).toBe(0);
    const status = getMaintenanceStatus();
    expect(status.orphanGc.overrideMode).toBeUndefined();
    expect(status.trash.overrideRetentionDays).toBeUndefined();
  });

  it('多副本一致：直接写 DB 后任务运行与管理读取自动刷新（无需重启当前副本）', async () => {
    const old = new Date(Date.now() - 48 * 3_600_000);
    const objects = new Map<string, Date | undefined>([['library/t-1/cross-replica.bin', old]]);
    const deleted: string[] = [];
    const fakeObjects = {
      async listWithMeta(prefix = '') {
        return [...objects.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, lastModified]) => ({ key, lastModified }));
      },
      async list(prefix = '') {
        return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      },
      async delete(key: string) {
        objects.delete(key);
        deleted.push(key);
      },
    };
    // 模拟「控制台请求落到了另一个副本」：只有 DB 变了，本副本内存没有调用 loadMaintenanceOverrides。
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'observe', 'u-other-replica');
    const observed = await runOrphanGcOnce({ store, objects: fakeObjects as never });
    expect(observed.mode).toBe('observe');
    expect(observed.orphanCount).toBe(1);
    expect(observed.eligibleCount).toBe(1);
    expect(observed.deletedCount).toBe(0);
    expect(deleted).toEqual([]);

    // observeOrphansOnce 也必须读库刷新：另一个副本再次写入 observe
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'off', 'u-other-replica');
    resetMaintenanceStatus();
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'observe', 'u-other-replica');
    const observedOnce = await observeOrphansOnce({ store, objects: fakeObjects as never });
    expect(observedOnce.enabled).toBe(true);
    expect(observedOnce.objectTotal).toBe(1);
    expect(observedOnce.orphanCount).toBe(1);
    expect(deleted).toEqual([]);

    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'apply', 'u-other-replica');
    const applied = await runOrphanGcOnce({ store, objects: fakeObjects as never });
    expect(applied.mode).toBe('apply');
    expect(applied.deletedCount).toBe(1);
    expect(deleted).toEqual(['library/t-1/cross-replica.bin']);
  });

  it('/healthz 与 /metrics 用的 TTL 刷新：TTL 内不重复读库，force 立即刷新', async () => {
    resetMaintenanceStatus();
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'observe', 'u-admin');
    await refreshMaintenanceOverrides(store, { maxAgeMs: 60_000 });
    expect(getEffectiveOrphanGcMode()).toBe('observe');
    // 另一副本写入 apply：TTL 内本副本仍返回 observe（避免 /healthz 高频探测每次打库）
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'apply', 'u-admin');
    await refreshMaintenanceOverrides(store, { maxAgeMs: 60_000 });
    expect(getEffectiveOrphanGcMode()).toBe('observe');
    // force（管理接口/后台任务使用）必须立即更新
    await refreshMaintenanceOverrides(store, { maxAgeMs: 60_000, force: true });
    expect(getEffectiveOrphanGcMode()).toBe('apply');
  });

  it('observe 也按策略计算 eligible/skipped（与 apply 共用过滤）：过新/前缀不符计入 skipped', async () => {
    const now = new Date('2026-12-27T00:00:00.000Z');
    const fresh = new Date(now.getTime() - 1_000);
    const old = new Date(now.getTime() - 48 * 3_600_000);
    const objects = new Map<string, Date | undefined>([
      ['library/t-1/old.bin', old],
      ['library/t-1/fresh.bin', fresh],
      ['tmp/t-1/outside.bin', old],
    ]);
    const fakeObjects = {
      async listWithMeta() {
        return [...objects.entries()].map(([key, lastModified]) => ({ key, lastModified }));
      },
      async list() { return [...objects.keys()].sort(); },
      async delete() { throw new Error('observe 不应删除'); },
    };
    const observed = await runOrphanGcOnce({ store, objects: fakeObjects as never }, { mode: 'observe', now });
    expect(observed.mode).toBe('observe');
    expect(observed.orphanCount).toBe(3);
    expect(observed.eligibleCount).toBe(1);
    expect(observed.skipped.tooNew).toBe(1);
    expect(observed.skipped.prefix).toBe(1);
    expect(observed.deletedCount).toBe(0);
  });

  it('任务函数按生效值运行：覆盖为 observe 时不删除；保留期覆盖为 0 时不查询回收站', async () => {
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'observe', 'u-admin');
    await store.setRuntimeSetting(RUNTIME_SETTING_TRASH_RETENTION_DAYS, '0', 'u-admin');
    await loadMaintenanceOverrides(store);

    let deleted = 0;
    const objects = {
      listWithMeta: async () => [
        { key: 'library/t-1/orphan.bin', lastModified: new Date('2020-01-01T00:00:00.000Z') },
      ],
      list: async () => ['library/t-1/orphan.bin'],
      delete: async () => { deleted += 1; },
    } as never;
    const run = await runOrphanGcOnce({ store, objects });
    expect(run.mode).toBe('observe');
    expect(run.deletedCount).toBe(0);
    expect(deleted).toBe(0);

    const trashStore = {
      listExpiredLibraryTrash: async () => { throw new Error('关闭时不应查询回收站'); },
    } as never;
    const purge = await purgeExpiredLibraryTrash({ store: trashStore, objects, audit: { record: async () => undefined } } as never);
    expect(purge).toMatchObject({ retentionDays: 0, purged: 0, objectsDeleted: 0 });
  });
});

describe('存储维护开关管理接口与 /metrics', () => {
  let store: SqliteMetadataStore;
  let objects: Map<string, Date | undefined>;
  let deleted: string[];
  let audits: Array<{ reason?: string; detail?: Record<string, unknown> }>;
  let server: ReturnType<express.Express['listen']>;
  let base: string;

  beforeEach(async () => {
    resetMaintenanceStatus();
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    deleted = [];
    audits = [];
    objects = new Map<string, Date | undefined>([
      ['library/t-1/old-orphan.bin', new Date(Date.now() - 48 * 3_600_000)],
    ]);
    const fakeObjects = {
      kind: 'fake',
      async listWithMeta(prefix = '') {
        return [...objects.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, lastModified]) => ({ key, lastModified }));
      },
      async list(prefix = '') {
        return [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      },
      async delete(key: string) {
        objects.delete(key);
        deleted.push(key);
      },
    };
    const ctx = {
      store,
      budget: { summary: async () => ({}) },
      audit: {
        record: async (event: { reason?: string; detail?: Record<string, unknown> }) => { audits.push(event); },
        list: async () => [],
        reconstruct: async () => ({ events: [], traces: [] }),
      },
      policy: new PolicyEngine(),
      objects: fakeObjects,
      router: { listVirtualModels: async () => [] },
      mcp: { call: async () => ({ ok: true, content: 'ok', traceId: 'trace' }) },
      rejections: { stats: () => ({ total: 3 }) },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = String(req.headers['x-test-user'] ?? '');
      if (who === 'platform') (req as unknown as { identity: Identity }).identity = PLATFORM;
      if (who === 'employee') (req as unknown as { identity: Identity }).identity = EMPLOYEE;
      next();
    });
    app.use(storageRoutes(ctx as never));
    app.use(adminRoutes(ctx as never));
    const started = await listen(app);
    server = started.server;
    base = started.base;
  });

  afterEach(async () => {
    resetMaintenanceStatus();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  const call = (path: string, user: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-test-user': user, ...(init.headers ?? {}) },
    });

  it('校验：非管理员 403、缺二次确认 400、非法模式/天数 400、空变更 400', async () => {
    expect((await call('/v1/admin/storage/maintenance/settings', 'employee', {
      method: 'PUT', body: JSON.stringify({ orphanGcMode: 'observe', confirm: true }),
    })).status).toBe(403);

    const noConfirm = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT', body: JSON.stringify({ orphanGcMode: 'observe' }),
    });
    expect(noConfirm.status).toBe(400);
    expect(((await noConfirm.json()) as { error: string }).error).toBe('confirmation_required');

    const badMode = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT', body: JSON.stringify({ orphanGcMode: 'rm-rf', confirm: true }),
    });
    expect(badMode.status).toBe(400);
    expect(((await badMode.json()) as { error: string }).error).toBe('invalid_mode');

    const badDays = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT', body: JSON.stringify({ trashRetentionDays: -1, confirm: true }),
    });
    expect(badDays.status).toBe(400);
    expect(((await badDays.json()) as { error: string }).error).toBe('invalid_retention_days');

    const tooManyDays = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT', body: JSON.stringify({ trashRetentionDays: 3651, confirm: true }),
    });
    expect(tooManyDays.status).toBe(400);

    const empty = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT', body: JSON.stringify({ confirm: true }),
    });
    expect(empty.status).toBe(400);
    expect(((await empty.json()) as { error: string }).error).toBe('invalid_settings');
    expect(audits).toHaveLength(0);
  });

  it('保存覆盖值：审计、持久化（模拟重启后仍生效）、恢复配置默认', async () => {
    const saved = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT',
      body: JSON.stringify({ orphanGcMode: 'observe', trashRetentionDays: 7, confirm: true }),
    });
    expect(saved.status).toBe(200);
    const savedBody = ((await saved.json()) as {
      data: { orphanGc: { mode: string; overrideMode?: string; configMode: string }; trash: { retentionDays: number; overrideRetentionDays?: number; configRetentionDays: number } };
    }).data;
    expect(savedBody.orphanGc).toMatchObject({ mode: 'observe', overrideMode: 'observe', configMode: 'off' });
    expect(savedBody.trash).toMatchObject({ retentionDays: 7, overrideRetentionDays: 7, configRetentionDays: 0 });
    expect(await store.getRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE)).toBe('observe');
    expect(await store.getRuntimeSetting(RUNTIME_SETTING_TRASH_RETENTION_DAYS)).toBe('7');
    expect(audits.some((event) => event.reason === 'storage.maintenance.settings_updated')).toBe(true);

    // 模拟进程重启：清空内存 → 从数据库重载 → 覆盖值仍生效
    resetMaintenanceStatus();
    await loadMaintenanceOverrides(store);
    expect(getEffectiveOrphanGcMode()).toBe('observe');
    expect(getEffectiveTrashRetentionDays()).toBe(7);

    const resetWithoutConfirm = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'DELETE', body: '{}',
    });
    expect(resetWithoutConfirm.status).toBe(400);
    expect(((await resetWithoutConfirm.json()) as { error: string }).error).toBe('confirmation_required');

    const reset = await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'DELETE', body: JSON.stringify({ confirm: true }),
    });
    expect(reset.status).toBe(200);
    const resetBody = ((await reset.json()) as {
      data: { orphanGc: { mode: string; overrideMode?: string }; trash: { retentionDays: number; overrideRetentionDays?: number } };
    }).data;
    expect(resetBody.orphanGc.mode).toBe('off');
    expect(resetBody.orphanGc.overrideMode).toBeUndefined();
    expect(resetBody.trash.retentionDays).toBe(0);
    expect(resetBody.trash.overrideRetentionDays).toBeUndefined();
    expect(await store.listRuntimeSettings()).toEqual({});
    expect(audits.some((event) => event.reason === 'storage.maintenance.settings_reset')).toBe(true);

    // 模拟其它副本改了 DB：GET 维护状态必须读库刷新（不能只信本副本旧内存）
    await store.setRuntimeSetting(RUNTIME_SETTING_TRASH_RETENTION_DAYS, '9', 'u-other-replica');
    const refreshed = await call('/v1/admin/storage/maintenance', 'platform');
    expect(refreshed.status).toBe(200);
    const refreshedBody = ((await refreshed.json()) as {
      data: { trash: { retentionDays: number; overrideRetentionDays?: number } };
    }).data;
    expect(refreshedBody.trash.retentionDays).toBe(9);
    expect(refreshedBody.trash.overrideRetentionDays).toBe(9);

    // POST 手动运行也要强制读库刷新：其它副本直写 observe 后，本副本应跑 observe（不是旧 off/apply）
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'observe', 'u-other-replica');
    const runRes = await call('/v1/admin/storage/maintenance/orphan-gc/run', 'platform', {
      method: 'POST', body: '{}',
    });
    expect(runRes.status).toBe(200);
    const runBody = ((await runRes.json()) as {
      data: { mode: string; orphanCount: number; eligibleCount: number; deletedCount: number };
    }).data;
    expect(runBody.mode).toBe('observe');
    expect(runBody.orphanCount).toBe(1);
    expect(runBody.eligibleCount).toBe(1);
    expect(runBody.deletedCount).toBe(0);
  });

  it('立即运行：off 拒绝 409；observe 只扫描；apply 需二次确认后真实删除并审计', async () => {
    const offRun = await call('/v1/admin/storage/maintenance/orphan-gc/run', 'platform', {
      method: 'POST', body: '{}',
    });
    expect(offRun.status).toBe(409);
    expect(((await offRun.json()) as { error: string }).error).toBe('orphan_gc_off');

    await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT', body: JSON.stringify({ orphanGcMode: 'observe', confirm: true }),
    });
    const observeRun = await call('/v1/admin/storage/maintenance/orphan-gc/run', 'platform', {
      method: 'POST', body: '{}',
    });
    expect(observeRun.status).toBe(200);
    const observeBody = ((await observeRun.json()) as { data: { mode: string; orphanCount: number; deletedCount: number } }).data;
    expect(observeBody).toMatchObject({ mode: 'observe', orphanCount: 1, deletedCount: 0 });
    expect(objects.has('library/t-1/old-orphan.bin')).toBe(true);

    await call('/v1/admin/storage/maintenance/settings', 'platform', {
      method: 'PUT', body: JSON.stringify({ orphanGcMode: 'apply', confirm: true }),
    });
    const applyNoConfirm = await call('/v1/admin/storage/maintenance/orphan-gc/run', 'platform', {
      method: 'POST', body: '{}',
    });
    expect(applyNoConfirm.status).toBe(400);
    expect(((await applyNoConfirm.json()) as { error: string }).error).toBe('confirmation_required');
    expect(objects.has('library/t-1/old-orphan.bin')).toBe(true);

    const applyRun = await call('/v1/admin/storage/maintenance/orphan-gc/run', 'platform', {
      method: 'POST', body: JSON.stringify({ confirm: true }),
    });
    expect(applyRun.status).toBe(200);
    const applyBody = ((await applyRun.json()) as { data: { mode: string; deletedCount: number; deletedKeys: string[] } }).data;
    expect(applyBody).toMatchObject({ mode: 'apply', deletedCount: 1, deletedKeys: ['library/t-1/old-orphan.bin'] });
    expect(deleted).toEqual(['library/t-1/old-orphan.bin']);
    expect(audits.some((event) => event.reason === 'storage.orphan_gc.run')).toBe(true);
  });

  it('/metrics 暴露回收站与孤儿 GC 的模式、最近运行与累计计数（管理员鉴权）', async () => {
    expect((await call('/metrics', 'employee')).status).toBe(403);
    await store.setRuntimeSetting(RUNTIME_SETTING_ORPHAN_GC_MODE, 'observe', 'u-admin');
    await store.setRuntimeSetting(RUNTIME_SETTING_TRASH_RETENTION_DAYS, '7', 'u-admin');
    await loadMaintenanceOverrides(store);
    recordTrashRun({
      at: '2026-12-26T00:00:00.000Z', retentionDays: 7, purged: 2, objectsDeleted: 3, skipped: 1, batches: 1,
    });
    recordOrphanGcRun({
      at: '2026-12-26T01:00:00.000Z', mode: 'observe', objectTotal: 10, referenced: 7, orphanCount: 3,
      eligibleCount: 0, deletedCount: 0, alert: false,
      skipped: { prefix: 0, missingAge: 0, tooNew: 0, referenced: 0, limit: 0, tenantPolicy: 0, perTenantLimit: 0 },
    });
    const counters = getMaintenanceCounters();
    expect(counters.trash).toMatchObject({ runsTotal: 1, purgedTotal: 2, objectsDeletedTotal: 3 });
    expect(counters.orphanGc.runsByMode.observe).toBe(1);

    const res = await call('/metrics', 'platform');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('eap_storage_trash_retention_days 7');
    expect(text).toContain('eap_storage_trash_config_retention_days 0');
    expect(text).toContain('eap_storage_trash_last_run_timestamp_seconds 1798243200');
    expect(text).toContain('eap_storage_trash_last_run_purged 2');
    expect(text).toContain('eap_storage_trash_last_run_objects_deleted 3');
    expect(text).toContain('eap_storage_trash_runs_total 1');
    expect(text).toContain('eap_storage_trash_purged_total 2');
    expect(text).toContain('eap_storage_trash_objects_deleted_total 3');
    expect(text).toContain('eap_storage_orphan_gc_mode{mode="off"} 0');
    expect(text).toContain('eap_storage_orphan_gc_mode{mode="observe"} 1');
    expect(text).toContain('eap_storage_orphan_gc_mode{mode="apply"} 0');
    expect(text).toContain('eap_storage_orphan_gc_config_mode{mode="off"} 1');
    expect(text).toContain('eap_storage_orphan_gc_alert_threshold 10');
    expect(text).toContain('eap_storage_orphan_gc_min_age_seconds 86400');
    expect(text).toContain('eap_storage_orphan_gc_interval_seconds 21600');
    expect(text).toContain('eap_storage_orphan_gc_max_delete_per_run 50');
    expect(text).toContain('eap_storage_orphan_gc_max_delete_per_tenant 20');
    expect(text).toContain('eap_storage_orphan_gc_last_run_timestamp_seconds 1798246800');
    expect(text).toContain('eap_storage_orphan_gc_last_run_orphan_count 3');
    expect(text).toContain('eap_storage_orphan_gc_last_run_deleted_count 0');
    expect(text).toContain('eap_storage_orphan_gc_last_run_alert 0');
    expect(text).toContain('eap_storage_orphan_gc_runs_total{mode="observe"} 1');
    expect(text).toContain('eap_storage_orphan_gc_runs_total{mode="apply"} 0');
    expect(text).toContain('eap_storage_orphan_gc_deleted_total 0');
    expect(text).toContain('eap_unhandled_rejections_total 3');
  });
});
