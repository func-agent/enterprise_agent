import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client as PgClient, Pool } from 'pg';
import {
  LibraryStoreError,
  PgMetadataStore,
  SqliteMetadataStore,
  type LibraryAccessScope,
  type LibraryItem,
  type LibraryItemMember,
  type LibraryItemVersion,
  type LibraryQuotas,
  type LibrarySpaceMember,
  type MetadataStore,
} from '@eap/platform-core';

function item(id: string, patch: Partial<LibraryItem> = {}): LibraryItem {
  return {
    id,
    tenantId: 't-1',
    space: 'personal',
    spaceId: 'u-1',
    kind: 'file',
    name: `${id}.md`,
    mimeType: 'text/markdown',
    sizeBytes: 10,
    objectKey: `library/t-1/${id}`,
    sensitivity: 'internal',
    ownerId: 'u-1',
    updatedBy: 'u-1',
    createdAt: '2026-12-12T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    ...patch,
  };
}

function scope(patch: Partial<LibraryAccessScope> = {}): LibraryAccessScope {
  return {
    tenantId: 't-1',
    userId: 'u-1',
    deptIds: ['dept-general'],
    maxSensitivity: 'internal',
    admin: false,
    restricted: false,
    ...patch,
  };
}

const QUOTAS: LibraryQuotas = { spaceBytes: 1000, tenantBytes: 1000 };

async function seedAccess(store: MetadataStore): Promise<void> {
  const rows = [
    item('personal-own'),
    item('personal-other', { spaceId: 'u-2', ownerId: 'u-2' }),
    item('team-general', { space: 'team', spaceId: 'dept-general' }),
    item('team-east', { space: 'team', spaceId: 'dept-east', sensitivity: 'public' }),
    item('team-all', { space: 'team', spaceId: 'all' }),
    item('team-secret', { space: 'team', spaceId: 'all', sensitivity: 'confidential' }),
    item('other-tenant', { tenantId: 't-2' }),
  ];
  for (const row of rows) await store.createLibraryItem(row, QUOTAS);
}

describe('资料空间存储（SQLite）', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  it('个人、团队、部门、密级、受限身份和租户使用同一套过滤口径', async () => {
    await seedAccess(store);

    const visible = await store.listLibraryItems(scope());
    expect(visible.items.map((row) => row.id).sort()).toEqual([
      'personal-own', 'team-all', 'team-general',
    ]);
    expect(visible.total).toBe(3);
    const adminView = await store.listLibraryItems(scope({ userId: 'admin', admin: true }));
    expect(adminView.items.map((row) => row.id).sort()).toEqual([
      'team-all', 'team-east', 'team-general',
    ]);
    expect((await store.listLibraryItems(scope({ restricted: true }))).items.map((row) => row.id)).toEqual(['team-all']);
    expect((await store.listLibraryItems(scope({ maxSensitivity: 'confidential' }))).items.map((row) => row.id)).toContain('team-secret');
    expect((await store.listLibraryItems(scope({ tenantId: 't-2' }))).items.map((row) => row.id)).toEqual(['other-tenant']);
    expect(await store.getLibraryItem('personal-own', 't-2')).toBeUndefined();
  });

  it('列表分页与目录、名称过滤在存储层完成', async () => {
    for (let index = 0; index < 5; index += 1) {
      await store.createLibraryItem(item(`page-${index}`, { name: `分页-${index}.md`, updatedAt: `2026-12-12T00:00:0${index}.000Z` }), QUOTAS);
    }
    const folder = item('folder-a', { kind: 'folder', name: '目录', sizeBytes: 0, objectKey: undefined });
    await store.createLibraryItem(folder, QUOTAS);
    await store.createLibraryItem(item('in-folder', { parentId: folder.id, name: '目录内.md' }), QUOTAS);

    const firstPage = await store.listLibraryItems(scope(), { limit: 2, offset: 0 });
    expect(firstPage.items).toHaveLength(2);
    expect(firstPage.total).toBeGreaterThan(2);

    const rootOnly = await store.listLibraryItems(scope(), { parentId: null });
    expect(rootOnly.items.some((row) => row.id === 'in-folder')).toBe(false);

    const inFolder = await store.listLibraryItems(scope(), { parentId: folder.id });
    expect(inFolder.items.map((row) => row.id)).toEqual(['in-folder']);

    const searched = await store.listLibraryItems(scope(), { q: '目录内' });
    expect(searched.items.map((row) => row.id)).toEqual(['in-folder']);

    // 搜索词里的 % 不该被当成通配符
    const literal = await store.listLibraryItems(scope(), { q: '%' });
    expect(literal.items).toHaveLength(0);
  });

  it('目录树只返回文件夹，且不含已删除资料', async () => {
    await store.createLibraryItem(item('folder-x', { kind: 'folder', name: '树', sizeBytes: 0, objectKey: undefined }), QUOTAS);
    await store.createLibraryItem(item('file-y'), QUOTAS);
    const folders = await store.listLibraryFolders(scope());
    expect(folders.map((row) => row.id)).toEqual(['folder-x']);
  });

  it('目录重名失败、容量原子预检、更新与空目录删除有效', async () => {
    const small: LibraryQuotas = { spaceBytes: 100, tenantBytes: 1000 };
    const folder = item('folder', { kind: 'folder', name: '项目', sizeBytes: 0, objectKey: undefined });
    await store.createLibraryItem(folder, small);
    await store.createLibraryItem(item('large', { parentId: folder.id, sizeBytes: 60 }), small);
    await expect(store.createLibraryItem(item('overflow', { parentId: folder.id, sizeBytes: 50 }), small)).rejects.toMatchObject({
      code: 'quota_exceeded',
    });
    await expect(store.createLibraryItem(item('large-copy', { parentId: folder.id, name: 'large.md', sizeBytes: 1 }), small)).rejects.toThrow(/UNIQUE/);

    const renamed = { ...item('large', { parentId: folder.id, sizeBytes: 60 }), name: ' renamed.md ', sizeBytes: 70 };
    await store.updateLibraryItem(renamed, small);
    expect((await store.getLibraryItem('large', 't-1'))?.name).toBe(' renamed.md ');
    await expect(store.deleteLibraryItem(folder.id, 't-1')).rejects.toMatchObject({ code: 'folder_not_empty' });
    expect(await store.deleteLibraryItem('large', 't-1')).toBe(true);
    expect(await store.deleteLibraryItem(folder.id, 't-1')).toBe(true);
    expect(await store.deleteLibraryItem(folder.id, 't-1')).toBe(false);
  });

  it('租户级容量上限独立于单空间上限', async () => {
    const quotas: LibraryQuotas = { spaceBytes: 100, tenantBytes: 100 };
    await store.createLibraryItem(item('a', { space: 'team', spaceId: 'dept-1', sizeBytes: 40 }), quotas);
    await store.createLibraryItem(item('b', { space: 'team', spaceId: 'dept-2', sizeBytes: 40 }), quotas);
    // 两个空间各 40，单空间都没超 100 —— 但租户总量 80 + 40 = 120 > 100
    await expect(store.createLibraryItem(item('c', { space: 'team', spaceId: 'dept-3', sizeBytes: 40 }), quotas)).rejects.toMatchObject({
      code: 'tenant_quota_exceeded',
    });
  });

  it('软删除进回收站、还原后恢复、彻底删除才移除记录', async () => {
    const folder = item('trash-folder', { kind: 'folder', name: '待删', sizeBytes: 0, objectKey: undefined });
    await store.createLibraryItem(folder, QUOTAS);
    await store.createLibraryItem(item('trash-file', { parentId: folder.id }), QUOTAS);

    // 非空目录不能删
    await expect(store.deleteLibraryItem(folder.id, 't-1')).rejects.toMatchObject({ code: 'folder_not_empty' });

    expect(await store.deleteLibraryItem('trash-file', 't-1')).toBe(true);
    // 已删除的资料不再出现在可见列表里
    expect((await store.listLibraryItems(scope())).items.map((row) => row.id)).not.toContain('trash-file');
    // 但在回收站里
    const trash = await store.listLibraryTrash(scope());
    expect(trash.items.map((row) => row.id)).toEqual(['trash-file']);

    // 已删除的同名**不占位**（部分唯一索引只约束未删除的）
    await store.createLibraryItem(item('trash-file-2', { parentId: folder.id, name: 'trash-file.md' }), QUOTAS);

    // 但还原时同名冲突 —— 唯一索引拦住
    await expect(store.restoreLibraryItem('trash-file', 't-1', QUOTAS)).rejects.toThrow(/UNIQUE/);
    expect((await store.listLibraryTrash(scope())).items.map((row) => row.id)).toEqual(['trash-file']);
    await store.deleteLibraryItem('trash-file-2', 't-1');
    await store.purgeLibraryItem('trash-file-2', 't-1');
    expect(await store.restoreLibraryItem('trash-file', 't-1', QUOTAS)).toBe(true);
    expect((await store.listLibraryItems(scope())).items.map((row) => row.id)).toContain('trash-file');

    await store.deleteLibraryItem('trash-file', 't-1');
    const purged = await store.purgeLibraryItem('trash-file', 't-1');
    expect(purged?.id).toBe('trash-file');
    expect(await store.getLibraryItem('trash-file', 't-1')).toBeUndefined();
  });

  it('还原重验两层配额与父目录，允许目录含子项且禁止直接彻底删除有效资料', async () => {
    const old = item('restore-old', { sizeBytes: 60 });
    await store.createLibraryItem(old, QUOTAS);
    expect(await store.deleteLibraryItem(old.id, 't-1')).toBe(true);
    await store.createLibraryItem(item('restore-new', { sizeBytes: 60 }), QUOTAS);

    await expect(store.restoreLibraryItem(old.id, 't-1', { spaceBytes: 100, tenantBytes: 1000 })).rejects.toMatchObject({ code: 'quota_exceeded' });
    await expect(store.restoreLibraryItem(old.id, 't-1', { spaceBytes: 1000, tenantBytes: 100 })).rejects.toMatchObject({ code: 'tenant_quota_exceeded' });
    expect(await store.purgeLibraryItem('restore-new', 't-1')).toBeUndefined();
    await store.deleteLibraryItem('restore-new', 't-1');
    expect((await store.purgeLibraryItem('restore-new', 't-1'))?.id).toBe('restore-new');
    expect(await store.restoreLibraryItem(old.id, 't-1', QUOTAS)).toBe(true);

    await store.createLibraryItem(item('restore-folder', { kind: 'folder', sizeBytes: 0, objectKey: undefined }), QUOTAS);
    await store.createLibraryItem(item('restore-child', { parentId: 'restore-folder', sizeBytes: 0 }), QUOTAS);
    await store.deleteLibraryItem('restore-child', 't-1');
    await store.deleteLibraryItem('restore-folder', 't-1');
    await expect(store.restoreLibraryItem('restore-child', 't-1', QUOTAS)).rejects.toMatchObject({ code: 'parent_deleted' });
    expect(await store.restoreLibraryItem('restore-folder', 't-1', QUOTAS)).toBe(true);
    expect(await store.restoreLibraryItem('restore-child', 't-1', QUOTAS)).toBe(true);
  });

  it('回收站过期扫描按 deleted_at 升序且只取过期条目，分批上限生效', async () => {
    await seedAccess(store);
    await store.createLibraryItem(item('exp-old', { name: 'old.md' }), QUOTAS);
    await store.createLibraryItem(item('exp-mid', { name: 'mid.md' }), QUOTAS);
    await store.createLibraryItem(item('exp-fresh', { name: 'fresh.md' }), QUOTAS);
    for (const id of ['exp-old', 'exp-mid', 'exp-fresh']) {
      expect(await store.deleteLibraryItem(id, 't-1')).toBe(true);
    }
    const raw = store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } };
    raw.db.prepare('UPDATE library_items SET deleted_at=? WHERE id=?').run('2026-01-01T00:00:00.000Z', 'exp-old');
    raw.db.prepare('UPDATE library_items SET deleted_at=? WHERE id=?').run('2026-02-01T00:00:00.000Z', 'exp-mid');
    raw.db.prepare('UPDATE library_items SET deleted_at=? WHERE id=?').run('2026-04-01T00:00:00.000Z', 'exp-fresh');
    const cutoff = '2026-03-01T00:00:00.000Z';
    expect((await store.listExpiredLibraryTrash(cutoff)).map((row) => row.id)).toEqual(['exp-old', 'exp-mid']);
    expect((await store.listExpiredLibraryTrash(cutoff, 1)).map((row) => row.id)).toEqual(['exp-old']);
    expect(await store.purgeLibraryItem('exp-old', 't-1')).toMatchObject({ id: 'exp-old' });
    expect((await store.listExpiredLibraryTrash(cutoff)).map((row) => row.id)).toEqual(['exp-mid']);
  });


  it('团队空间 ACL 角色聚合与撤销；版本表保留策略/清理与配额', async () => {
    await seedAccess(store);
    const now = '2026-12-25T00:00:00.000Z';
    const member = (patch: Partial<LibrarySpaceMember>): LibrarySpaceMember => ({
      tenantId: 't-1', spaceId: 'team-x', subjectType: 'user', subjectId: 'u-x', role: 'viewer',
      createdBy: 'admin', createdAt: now, updatedAt: now, ...patch,
    });
    await store.upsertLibrarySpaceMember(member({}));
    await store.upsertLibrarySpaceMember(member({ subjectType: 'department', subjectId: 'dept-east', role: 'editor' }));
    expect(await store.getLibrarySpaceRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'team-x': 'editor' });
    expect(await store.getLibrarySpaceRoles('t-1', 'u-x', ['dept-general'])).toEqual({ 'team-x': 'viewer' });
    expect((await store.listLibrarySpaceMembers('t-1', 'team-x')).map((row) => `${row.subjectType}:${row.subjectId}:${row.role}`)).toEqual([
      'department:dept-east:editor', 'user:u-x:viewer',
    ]);
    await store.upsertLibrarySpaceMember(member({ role: 'owner', updatedAt: '2026-12-25T01:00:00.000Z' }));
    expect(await store.getLibrarySpaceRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'team-x': 'owner' });
    expect(await store.deleteLibrarySpaceMember('t-1', 'team-x', 'user', 'u-x')).toBe(true);
    expect(await store.deleteLibrarySpaceMember('t-1', 'team-x', 'user', 'u-x')).toBe(false);
    expect(await store.getLibrarySpaceRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'team-x': 'editor' });

    const base = item('version-item', { objectKey: 'k1', sizeBytes: 10 });
    await store.createLibraryItem(base, QUOTAS);
    const previous1: LibraryItemVersion = {
      tenantId: 't-1', itemId: 'version-item', version: 1, objectKey: 'k1', sizeBytes: 10,
      sha256: 'h1', mimeType: 'text/markdown', createdBy: 'u-1', createdAt: base.updatedAt,
    };
    const r1 = await store.replaceLibraryItemContent(
      { ...base, objectKey: 'k2', sizeBytes: 12, updatedBy: 'u-2', updatedAt: '2026-12-25T01:00:00.000Z' },
      previous1, QUOTAS, 2,
    );
    expect(r1.item).toMatchObject({ version: 2, objectKey: 'k2', sizeBytes: 12 });
    expect(r1.prunedObjectKeys).toEqual([]);
    expect((await store.listLibraryItemVersions('t-1', 'version-item')).map((row) => row.version)).toEqual([1]);
    expect(await store.getLibraryItemVersion('t-1', 'version-item', 1)).toMatchObject({ objectKey: 'k1', sha256: 'h1' });
    const previous2: LibraryItemVersion = {
      tenantId: 't-1', itemId: 'version-item', version: 2, objectKey: 'k2', sizeBytes: 12,
      mimeType: 'text/markdown', createdBy: 'u-2', createdAt: '2026-12-25T01:00:00.000Z',
    };
    const r2 = await store.replaceLibraryItemContent(
      { ...r1.item, objectKey: 'k3', sizeBytes: 8, updatedBy: 'u-3', updatedAt: '2026-12-25T02:00:00.000Z' },
      previous2, QUOTAS, 2,
    );
    expect(r2.item).toMatchObject({ version: 3, objectKey: 'k3', sizeBytes: 8 });
    expect(r2.prunedObjectKeys).toEqual(['k1']);
    expect((await store.listLibraryItemVersions('t-1', 'version-item')).map((row) => row.version)).toEqual([2]);
    // 版本占用计入用量（个人空间可见基础 10 + 当前 8 + 历史 12）
    expect((await store.getLibraryUsage({ ...scope(), space: 'personal' }, 1000)).usedBytes).toBe(10 + 8 + 12);
    await store.deleteLibraryItem('version-item', 't-1');
    expect(await store.purgeLibraryItem('version-item', 't-1')).toBeTruthy();
    expect(await store.listLibraryItemVersions('t-1', 'version-item')).toEqual([]);
  });


  it('目录级 ACL：文件夹角色聚合、父链/子树查询与 scope 过滤', async () => {
    await seedAccess(store);
    await store.createLibraryItem(item('acl-root', { space: 'team', spaceId: 'team-x', kind: 'folder', objectKey: undefined, mimeType: undefined, sizeBytes: 0 }), QUOTAS);
    await store.createLibraryItem(item('acl-child', { space: 'team', spaceId: 'team-x', kind: 'folder', parentId: 'acl-root', objectKey: undefined, mimeType: undefined, sizeBytes: 0 }), QUOTAS);
    await store.createLibraryItem(item('acl-file', { space: 'team', spaceId: 'team-x', kind: 'file', parentId: 'acl-child' }), QUOTAS);
    await store.createLibraryItem(item('acl-other', { space: 'team', spaceId: 'team-x', kind: 'file' }), QUOTAS);
    const now = '2026-12-26T00:00:00.000Z';
    const member = (patch: Partial<LibraryItemMember>): LibraryItemMember => ({
      tenantId: 't-1', itemId: 'acl-root', subjectType: 'user', subjectId: 'u-x', role: 'viewer',
      createdBy: 'admin', createdAt: now, updatedAt: now, ...patch,
    });
    await store.upsertLibraryItemMember(member({}));
    await store.upsertLibraryItemMember(member({ subjectType: 'department', subjectId: 'dept-east', role: 'editor' }));
    expect(await store.listLibraryFolderAclRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'acl-root': 'editor' });
    expect(await store.listLibraryFolderAclRoles('t-1', 'u-x', [])).toEqual({ 'acl-root': 'viewer' });
    expect((await store.listLibraryItemMembers('t-1', 'acl-root')).map((row) => row.subjectType).sort())
      .toEqual(['department', 'user']);
    expect(await store.listLibraryFolderParents('t-1')).toMatchObject({ 'acl-root': undefined, 'acl-child': 'acl-root' });
    const subtree = await store.listLibraryFolderSubtreeIds('t-1', ['acl-root']);
    expect(subtree).toEqual(expect.arrayContaining(['acl-root', 'acl-child', 'acl-file']));
    expect(subtree).not.toContain('acl-other');
    // scope.memberItemIds：非本部门用户只有子树内可见（space=team）
    const filtered = await store.listLibraryItems(scope({ space: 'team', userId: 'u-x', deptIds: [], memberItemIds: subtree }));
    expect(filtered.items.map((row) => row.id)).toEqual(expect.arrayContaining(['acl-root', 'acl-child', 'acl-file']));
    expect(filtered.items.map((row) => row.id)).not.toContain('acl-other');
    await store.upsertLibraryItemMember(member({ role: 'owner' }));
    expect(await store.listLibraryFolderAclRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'acl-root': 'owner' });
    expect(await store.deleteLibraryItemMember('t-1', 'acl-root', 'user', 'u-x')).toBe(true);
    expect(await store.deleteLibraryItemMember('t-1', 'acl-root', 'user', 'u-x')).toBe(false);
    expect(await store.listLibraryFolderAclRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'acl-root': 'editor' });
  });

  it('个人与团队用量分开统计，并可按空间细分', async () => {
    await store.createLibraryItem(item('personal', { sizeBytes: 20 }), QUOTAS);
    await store.createLibraryItem(item('team', { space: 'team', spaceId: 'dept-general', sizeBytes: 30 }), QUOTAS);
    await store.createLibraryItem(item('team2', { space: 'team', spaceId: 'all', sizeBytes: 10 }), QUOTAS);
    expect((await store.getLibraryUsage({ ...scope(), space: 'personal' }, 100)).usedBytes).toBe(20);
    expect((await store.getLibraryUsage({ ...scope(), space: 'team' }, 100)).usedBytes).toBe(40);
    const spaces = await store.listLibrarySpaceUsage({ ...scope(), space: 'team' }, 100);
    expect(spaces.map((space) => [space.spaceId, space.usedBytes]).sort()).toEqual([['all', 10], ['dept-general', 30]]);
  });
});

const POSTGRES_URL = process.env.WORKFLOW_TEST_POSTGRES_URL;
/** 独立库 —— 不能与其它 PG 用例共用（vitest 并行跑文件）。 */
const PG_DB = 'eap_library_test';
/**
 * 租户额度取 140 —— **别卡在边界上**。
 *
 * 判定是「超过才拒」（`used + size > quota`），恰好等于上限是**允许**的。
 * 用 150 时：seed 60 + quota 60 = 120，还原后仍是 120，再加 30 恰好 150 = 上限 ⇒ 不拒，
 * 断言就会因为「差 1」而红 —— 那是断言没落在真正的「超过」上，不是实现有问题。
 */
const PG_QUOTAS = { spaceBytes: 100, tenantBytes: 140 };
const pgIt = POSTGRES_URL ? it : it.skip;

function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/]*$/, `/${db}`);
}

describe('资料空间存储（PostgreSQL 契约）', () => {
  let pool: Pool | undefined;
  let store: PgMetadataStore | undefined;

  // ⚠ 真实 PG 契约只在探测到 `WORKFLOW_TEST_POSTGRES_URL` 时跑；并行跑全量时
  //    这里要「建库 + 全量 init() 迁移」，20s 默认超时会偶发超时（不是实现慢，
  //    是同一台机上的其它 PG 用例在抢连接）。显式放宽到 60s。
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
    store = new PgMetadataStore(withDatabase(POSTGRES_URL, PG_DB));
    await store.init();
  }, 60_000);

  afterEach(async () => {
    await store?.close();
    await pool?.end();
  }, 60_000);

  pgIt('与 SQLite 保持相同的授权过滤、重名、容量与回收站行为', async () => {
    await seedAccess(store!);
    const visible = await store!.listLibraryItems(scope());
    expect(visible.items.map((row) => row.id).sort()).toEqual([
      'personal-own', 'team-all', 'team-general',
    ]);
    expect((await store!.listLibraryItems(scope({ restricted: true }))).items.map((row) => row.id)).toEqual(['team-all']);

    // 批量取名（GET /access 父链用）：命中同一租户的给定 id，忽略缺失/其它租户
    expect((await store!.getLibraryItems(['personal-own', 'team-general', 'missing-id'], 't-1')).map((row) => row.id).sort())
      .toEqual(['personal-own', 'team-general']);
    expect(await store!.getLibraryItems([], 't-1')).toEqual([]);

    await store!.createLibraryItem(item('quota', { sizeBytes: 60 }), PG_QUOTAS);
    await expect(store!.createLibraryItem(item('quota-overflow', { sizeBytes: 50 }), PG_QUOTAS)).rejects.toEqual(
      new LibraryStoreError('quota_exceeded'),
    );
    await expect(store!.createLibraryItem(item('quota-copy', { name: 'quota.md' }), PG_QUOTAS)).rejects.toMatchObject({ code: '23505' });

    expect(await store!.deleteLibraryItem('quota', 't-1')).toBe(true);
    await store!.createLibraryItem(item('quota-replacement', { sizeBytes: 60 }), PG_QUOTAS);
    await expect(store!.restoreLibraryItem('quota', 't-1', PG_QUOTAS)).rejects.toMatchObject({ code: 'quota_exceeded' });
    await store!.deleteLibraryItem('quota-replacement', 't-1');
    expect(await store!.purgeLibraryItem('quota-replacement', 't-1')).toBeTruthy();
    expect(await store!.restoreLibraryItem('quota', 't-1', PG_QUOTAS)).toBe(true);

    await expect(store!.createLibraryItem(item('tenant-over', { space: 'team', spaceId: 'dept-9', sizeBytes: 30 }), PG_QUOTAS)).rejects.toMatchObject({
      code: 'tenant_quota_exceeded',
    });

    expect(await store!.deleteLibraryItem('personal-own', 't-1')).toBe(true);
    expect((await store!.listLibraryTrash(scope())).items.map((row) => row.id)).toEqual(['personal-own']);
    expect(await store!.restoreLibraryItem('personal-own', 't-1', PG_QUOTAS)).toBe(true);
    await store!.deleteLibraryItem('personal-own', 't-1');
    expect(await store!.purgeLibraryItem('personal-own', 't-1')).toBeTruthy();
    expect(await store!.getLibraryItem('personal-own', 't-1')).toBeUndefined();
  }, 60_000);

  pgIt('回收站过期扫描按 deleted_at 升序且只取过期条目，分批上限生效', async () => {
    await seedAccess(store!);
    await store!.createLibraryItem(item('exp-old', { name: 'old.md' }), PG_QUOTAS);
    await store!.createLibraryItem(item('exp-mid', { name: 'mid.md' }), PG_QUOTAS);
    await store!.createLibraryItem(item('exp-fresh', { name: 'fresh.md' }), PG_QUOTAS);
    for (const id of ['exp-old', 'exp-mid', 'exp-fresh']) {
      expect(await store!.deleteLibraryItem(id, 't-1')).toBe(true);
    }
    await pool!.query('UPDATE library_items SET deleted_at=$1 WHERE id=$2', ['2026-01-01T00:00:00.000Z', 'exp-old']);
    await pool!.query('UPDATE library_items SET deleted_at=$1 WHERE id=$2', ['2026-02-01T00:00:00.000Z', 'exp-mid']);
    await pool!.query('UPDATE library_items SET deleted_at=$1 WHERE id=$2', ['2026-04-01T00:00:00.000Z', 'exp-fresh']);
    const cutoff = '2026-03-01T00:00:00.000Z';
    expect((await store!.listExpiredLibraryTrash(cutoff)).map((row) => row.id)).toEqual(['exp-old', 'exp-mid']);
    expect((await store!.listExpiredLibraryTrash(cutoff, 1)).map((row) => row.id)).toEqual(['exp-old']);
    expect(await store!.purgeLibraryItem('exp-old', 't-1')).toMatchObject({ id: 'exp-old' });
    expect((await store!.listExpiredLibraryTrash(cutoff)).map((row) => row.id)).toEqual(['exp-mid']);
  }, 60_000);

  pgIt('团队空间 ACL 角色聚合与撤销；版本表保留策略/清理与配额', async () => {
    await seedAccess(store!);
    const now = '2026-12-25T00:00:00.000Z';
    const member = (patch: Partial<LibrarySpaceMember>): LibrarySpaceMember => ({
      tenantId: 't-1', spaceId: 'team-x', subjectType: 'user', subjectId: 'u-x', role: 'viewer',
      createdBy: 'admin', createdAt: now, updatedAt: now, ...patch,
    });
    await store!.upsertLibrarySpaceMember(member({}));
    await store!.upsertLibrarySpaceMember(member({ subjectType: 'department', subjectId: 'dept-east', role: 'editor' }));
    expect(await store!.getLibrarySpaceRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'team-x': 'editor' });
    expect(await store!.getLibrarySpaceRoles('t-1', 'u-x', ['dept-general'])).toEqual({ 'team-x': 'viewer' });
    expect(await store!.getLibrarySpaceRoles('t-1', 'u-x', [])).toEqual({ 'team-x': 'viewer' });
    expect((await store!.listLibrarySpaceMembers('t-1', 'team-x')).map((row) => `${row.subjectType}:${row.subjectId}:${row.role}`)).toEqual([
      'department:dept-east:editor', 'user:u-x:viewer',
    ]);
    await store!.upsertLibrarySpaceMember(member({ role: 'owner' }));
    expect(await store!.getLibrarySpaceRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'team-x': 'owner' });
    expect(await store!.deleteLibrarySpaceMember('t-1', 'team-x', 'user', 'u-x')).toBe(true);
    expect(await store!.deleteLibrarySpaceMember('t-1', 'team-x', 'user', 'u-x')).toBe(false);
    expect(await store!.getLibrarySpaceRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'team-x': 'editor' });

    const base = item('version-item', { objectKey: 'k1', sizeBytes: 10 });
    await store!.createLibraryItem(base, PG_QUOTAS);
    const previous1: LibraryItemVersion = {
      tenantId: 't-1', itemId: 'version-item', version: 1, objectKey: 'k1', sizeBytes: 10,
      sha256: 'h1', mimeType: 'text/markdown', createdBy: 'u-1', createdAt: base.updatedAt,
    };
    const r1 = await store!.replaceLibraryItemContent(
      { ...base, objectKey: 'k2', sizeBytes: 12, updatedBy: 'u-2', updatedAt: '2026-12-25T01:00:00.000Z' },
      previous1, PG_QUOTAS, 2,
    );
    expect(r1.item).toMatchObject({ version: 2, objectKey: 'k2', sizeBytes: 12 });
    expect(r1.prunedObjectKeys).toEqual([]);
    const previous2: LibraryItemVersion = {
      tenantId: 't-1', itemId: 'version-item', version: 2, objectKey: 'k2', sizeBytes: 12,
      mimeType: 'text/markdown', createdBy: 'u-2', createdAt: '2026-12-25T01:00:00.000Z',
    };
    const r2 = await store!.replaceLibraryItemContent(
      { ...r1.item, objectKey: 'k3', sizeBytes: 8, updatedBy: 'u-3', updatedAt: '2026-12-25T02:00:00.000Z' },
      previous2, PG_QUOTAS, 2,
    );
    expect(r2.item).toMatchObject({ version: 3, objectKey: 'k3', sizeBytes: 8 });
    expect(r2.prunedObjectKeys).toEqual(['k1']);
    expect((await store!.listLibraryItemVersions('t-1', 'version-item')).map((row) => row.version)).toEqual([2]);
    await store!.deleteLibraryItem('version-item', 't-1');
    expect(await store!.purgeLibraryItem('version-item', 't-1')).toBeTruthy();
    expect(await store!.listLibraryItemVersions('t-1', 'version-item')).toEqual([]);
  }, 60_000);

  pgIt('目录级 ACL：文件夹角色聚合、父链/子树查询与 scope 过滤', async () => {
    await seedAccess(store!);
    await store!.createLibraryItem(item('acl-root', { space: 'team', spaceId: 'team-x', kind: 'folder', objectKey: undefined, mimeType: undefined, sizeBytes: 0 }), PG_QUOTAS);
    await store!.createLibraryItem(item('acl-child', { space: 'team', spaceId: 'team-x', kind: 'folder', parentId: 'acl-root', objectKey: undefined, mimeType: undefined, sizeBytes: 0 }), PG_QUOTAS);
    await store!.createLibraryItem(item('acl-file', { space: 'team', spaceId: 'team-x', kind: 'file', parentId: 'acl-child' }), PG_QUOTAS);
    await store!.createLibraryItem(item('acl-other', { space: 'team', spaceId: 'team-x', kind: 'file' }), PG_QUOTAS);
    const now = '2026-12-26T00:00:00.000Z';
    const member = (patch: Partial<LibraryItemMember>): LibraryItemMember => ({
      tenantId: 't-1', itemId: 'acl-root', subjectType: 'user', subjectId: 'u-x', role: 'viewer',
      createdBy: 'admin', createdAt: now, updatedAt: now, ...patch,
    });
    await store!.upsertLibraryItemMember(member({}));
    await store!.upsertLibraryItemMember(member({ subjectType: 'department', subjectId: 'dept-east', role: 'editor' }));
    expect(await store!.listLibraryFolderAclRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'acl-root': 'editor' });
    expect(await store!.listLibraryFolderAclRoles('t-1', 'u-x', [])).toEqual({ 'acl-root': 'viewer' });
    expect((await store!.listLibraryItemMembers('t-1', 'acl-root')).map((row) => row.subjectType).sort())
      .toEqual(['department', 'user']);
    expect(await store!.listLibraryFolderParents('t-1')).toMatchObject({ 'acl-root': undefined, 'acl-child': 'acl-root' });
    const subtree = await store!.listLibraryFolderSubtreeIds('t-1', ['acl-root']);
    expect(subtree).toEqual(expect.arrayContaining(['acl-root', 'acl-child', 'acl-file']));
    expect(subtree).not.toContain('acl-other');
    const filtered = await store!.listLibraryItems(scope({ space: 'team', userId: 'u-x', deptIds: [], memberItemIds: subtree }));
    expect(filtered.items.map((row) => row.id)).toEqual(expect.arrayContaining(['acl-root', 'acl-child', 'acl-file']));
    expect(filtered.items.map((row) => row.id)).not.toContain('acl-other');
    await store!.upsertLibraryItemMember(member({ role: 'owner' }));
    expect(await store!.listLibraryFolderAclRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'acl-root': 'owner' });
    expect(await store!.deleteLibraryItemMember('t-1', 'acl-root', 'user', 'u-x')).toBe(true);
    expect(await store!.deleteLibraryItemMember('t-1', 'acl-root', 'user', 'u-x')).toBe(false);
    expect(await store!.listLibraryFolderAclRoles('t-1', 'u-x', ['dept-east'])).toEqual({ 'acl-root': 'editor' });
  }, 60_000);
});


