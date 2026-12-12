import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  SqliteMetadataStore,
  type Identity,
  type LibraryItemView,
  type ObjectStore,
} from '@eap/platform-core';
import { libraryRoutes } from '../packages/gateway/src/routes/library.js';

const EMPLOYEE: Identity = { tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'dept-general', scopes: [], sensitivity: 'internal', claims: {} };
const PEER: Identity = { ...EMPLOYEE, userId: 'u-2' };
const EAST: Identity = { ...EMPLOYEE, userId: 'u-3', deptId: 'dept-east' };
const ADMIN: Identity = { ...EMPLOYEE, userId: 'admin', role: 'platform-admin', deptId: 'dept-platform', sensitivity: 'confidential' };
const OTHER_TENANT: Identity = { ...EMPLOYEE, tenantId: 't-2' };
const RESTRICTED: Identity = { ...EMPLOYEE, userId: 'u-restricted', missingAttributes: ['dept_id'] };
const USERS: Record<string, Identity> = { employee: EMPLOYEE, peer: PEER, east: EAST, admin: ADMIN, other: OTHER_TENANT, restricted: RESTRICTED };

class MemoryObjects implements ObjectStore {
  readonly kind = 'memory';
  readonly retentionDays = 90;
  readonly data = new Map<string, Buffer>();
  async init(): Promise<void> {}
  async put(key: string, data: Buffer | string): Promise<{ key: string; etag: string }> {
    this.data.set(key, Buffer.isBuffer(data) ? data : Buffer.from(data));
    return { key, etag: 'test' };
  }
  async get(key: string): Promise<Buffer> {
    const value = this.data.get(key);
    if (!value) throw new Error('not found');
    return value;
  }
  async exists(key: string): Promise<boolean> { return this.data.has(key); }
  async list(prefix: string): Promise<string[]> { return [...this.data.keys()].filter((key) => key.startsWith(prefix)); }
  async delete(key: string): Promise<void> { this.data.delete(key); }
}

describe('资料空间接口', () => {
  let store: SqliteMetadataStore;
  let objects: MemoryObjects;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;
  let audits: { reason: string; kind?: string; detail?: Record<string, unknown> }[];

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    objects = new MemoryObjects();
    audits = [];
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const identity = USERS[String(req.headers['x-test-user'])];
      if (identity) (req as unknown as { identity: Identity }).identity = identity;
      next();
    });
    app.use(libraryRoutes({
      store,
      objects,
      audit: { record: async (event: { reason: string; kind?: string; detail?: Record<string, unknown> }) => { audits.push(event); } },
    } as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  const call = (path: string, user = 'employee', init: RequestInit = {}) => fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-test-user': user, ...(init.headers ?? {}) },
  });

  const json = async (response: Response) => response.json() as Promise<{ data: LibraryItemView; error?: string }>;

  const createFolder = async (name: string, space: 'personal' | 'team' = 'personal', spaceId?: string, user = 'employee') => {
    const response = await call('/v1/library/items', user, {
      method: 'POST',
      body: JSON.stringify({ kind: 'folder', name, space, spaceId, sensitivity: 'internal' }),
    });
    expect(response.status).toBe(201);
    return (await json(response)).data;
  };

  const createFile = async (
    name: string,
    content: string | Buffer,
    options: { parentId?: string; space?: 'personal' | 'team'; spaceId?: string; mimeType?: string; sensitivity?: string; user?: string } = {},
  ) => {
    const params = new URLSearchParams({
      name,
      space: options.space ?? 'personal',
      sensitivity: options.sensitivity ?? 'internal',
      mimeType: options.mimeType ?? 'text/markdown',
    });
    if (options.parentId) params.set('parentId', options.parentId);
    if (options.spaceId) params.set('spaceId', options.spaceId);
    const response = await call(`/v1/library/files?${params}`, options.user ?? 'employee', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: typeof content === 'string' ? content : new Uint8Array(content),
    });
    expect(response.status).toBe(201);
    return (await json(response)).data;
  };

  it('个人文件完整闭环，且管理员也不能读取他人个人空间', async () => {
    const folder = await createFolder('项目资料');
    const file = await createFile('周报.md', '# 本周工作\n完成资料空间。', { parentId: folder.id });
    expect((file as unknown as Record<string, unknown>).objectKey).toBeUndefined();
    expect(file.sizeBytes).toBe(Buffer.byteLength('# 本周工作\n完成资料空间。'));
    expect(file.canEdit).toBe(true);
    expect(file.canManage).toBe(true);

    const list = await (await call('/v1/library/items?space=personal')).json();
    expect(list.data.map((row: LibraryItemView) => row.id).sort()).toEqual([file.id, folder.id].sort());
    expect(list.usage.personal.usedBytes).toBe(file.sizeBytes);
    expect(JSON.stringify(list)).not.toContain('objectKey');

    const adminList = await (await call('/v1/library/items?space=personal', 'admin')).json();
    expect(adminList.data).toEqual([]);
    expect((await call(`/v1/library/files/${file.id}/content`, 'peer')).status).toBe(404);

    const content = await call(`/v1/library/files/${file.id}/content`);
    expect(content.status, await content.clone().text()).toBe(200);
    expect(content.headers.get('content-disposition')).toContain('inline');
    expect(await content.text()).toContain('完成资料空间');

    const task = await (await call(`/v1/library/items/${file.id}/task-context`)).json();
    expect(task.data.content).toContain('本周工作');
    expect(task.data.truncated).toBe(false);

    const oldKey = (await store.getLibraryItem(file.id, 't-1'))!.objectKey!;
    const updated = await call(`/v1/library/files/${file.id}/content?mimeType=text%2Fmarkdown`, 'employee', {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: '# 更新后的正文',
    });
    expect(updated.status).toBe(200);
    const newKey = (await store.getLibraryItem(file.id, 't-1'))!.objectKey!;
    expect(newKey).not.toBe(oldKey);
    expect(objects.data.has(oldKey)).toBe(false);
    expect((await objects.get(newKey)).toString()).toBe('# 更新后的正文');
    expect(audits.map((event) => event.reason)).toContain('library.file.create');
    // 读取也要留痕
    expect(audits.map((event) => event.reason)).toContain('library.file.read');
    expect(audits.some((event) => event.detail?.purpose === 'task-context')).toBe(true);
    expect(audits.every((event) => event.kind === 'library')).toBe(true);
  });

  it('团队按部门、密级和受限身份隔离，跨租户读取返回 404', async () => {
    const general = await createFile('部门制度.md', '本部门可见', { space: 'team', spaceId: 'dept-general' });
    const east = await createFile('华东资料.md', '其他部门不可见', { space: 'team', spaceId: 'dept-east', user: 'east' });
    const all = await createFile('全员资料.md', '全员可见', { space: 'team', spaceId: 'all', user: 'admin' });
    const secret = await createFile('全员机密.md', '受限不可见', { space: 'team', spaceId: 'all', user: 'admin', mimeType: 'text/markdown' });
    await store.updateLibraryItem({ ...(await store.getLibraryItem(secret.id, 't-1'))!, sensitivity: 'confidential' }, { spaceBytes: 1000, tenantBytes: 1000 });

    const employeeItems = (await (await call('/v1/library/items?space=team')).json()).data as LibraryItemView[];
    expect(employeeItems.map((row) => row.id).sort()).toEqual([all.id, general.id].sort());
    const peerItems = (await (await call('/v1/library/items?space=team', 'peer')).json()).data as LibraryItemView[];
    expect(peerItems.some((row) => row.id === general.id)).toBe(true);
    const adminItems = (await (await call('/v1/library/items?space=team', 'admin')).json()).data as LibraryItemView[];
    expect(adminItems.map((row) => row.id)).toContain(east.id);
    expect(adminItems.map((row) => row.id)).toContain(secret.id);
    const restrictedOwned = { ...(await store.getLibraryItem(all.id, 't-1'))!, id: 'restricted-owned', name: 'restricted-owned.md', ownerId: RESTRICTED.userId };
    await store.createLibraryItem(restrictedOwned, { spaceBytes: 1000, tenantBytes: 1000 });
    const restrictedItems = (await (await call('/v1/library/items?space=team', 'restricted')).json()).data as LibraryItemView[];
    expect(restrictedItems.map((row) => row.id).sort()).toEqual([all.id, restrictedOwned.id].sort());
    expect(restrictedItems.find((row) => row.id === restrictedOwned.id)?.canManage).toBe(false);
    expect((await call(`/v1/library/files/${general.id}/content`, 'other')).status).toBe(404);
    expect((await call('/v1/library/items', 'restricted', { method: 'POST', body: JSON.stringify({ kind: 'folder', name: '不可写', space: 'personal' }) })).status).toBe(403);
  });

  it('同空间成员可协作改名，但改密级与删除只有所有者和管理员能做', async () => {
    const file = await createFile('协作.md', '正文', { space: 'team', spaceId: 'dept-general' });

    // 同部门同事：可以改名（共享语义）
    const renamed = await call(`/v1/library/items/${file.id}`, 'peer', { method: 'PUT', body: JSON.stringify({ name: '同事改的名.md' }) });
    expect(renamed.status).toBe(200);
    expect((await store.getLibraryItem(file.id, 't-1'))?.name).toBe('同事改的名.md');

    // 同部门同事：不能改密级
    const declassified = await call(`/v1/library/items/${file.id}`, 'peer', { method: 'PUT', body: JSON.stringify({ sensitivity: 'public' }) });
    expect(declassified.status).toBe(403);
    expect((await declassified.json()).error).toBe('library_sensitivity_forbidden');

    // 同部门同事：不能删
    const deleted = await call(`/v1/library/items/${file.id}`, 'peer', { method: 'DELETE' });
    expect(deleted.status).toBe(403);
    expect((await deleted.json()).error).toBe('library_delete_forbidden');

    // 别的部门同事：看不到这份资料 —— 统一 404，不泄露存在性
    const otherDept = await call(`/v1/library/items/${file.id}`, 'east', { method: 'PUT', body: JSON.stringify({ name: '越权.md' }) });
    expect(otherDept.status).toBe(404);
    expect((await otherDept.json()).error).toBe('library_item_not_found');

    // 管理员：可以改密级，且审计要记前后值
    const adminChange = await call(`/v1/library/items/${file.id}`, 'admin', { method: 'PUT', body: JSON.stringify({ sensitivity: 'public' }) });
    expect(adminChange.status).toBe(200);
    const updateAudit = audits.find((event) => event.detail?.sensitivityChanged === true);
    expect(updateAudit?.reason).toBe('library.item.update');
    expect(updateAudit?.detail?.previousSensitivity).toBe('internal');
    expect(updateAudit?.detail?.sensitivity).toBe('public');
  });

  it('密级降级后原本不可见的人就能看到 —— 降级必须留痕且只有管理者能做', async () => {
    const secret = await createFile('机密.md', '机密正文', { space: 'team', spaceId: 'all', user: 'admin', sensitivity: 'confidential' });
    // 员工看不到
    expect((await call(`/v1/library/files/${secret.id}/content`, 'employee')).status).toBe(404);
    // 看不到 ⇒ 写操作也统一 404，不泄露存在性
    expect((await call(`/v1/library/items/${secret.id}`, 'employee', { method: 'PUT', body: JSON.stringify({ sensitivity: 'public' }) })).status).toBe(404);

    // 看得见但不是所有者的人，不能改密级
    const shared = await createFile('共享.md', '共享正文', { space: 'team', spaceId: 'all', user: 'admin' });
    const attempt = await call(`/v1/library/items/${shared.id}`, 'employee', { method: 'PUT', body: JSON.stringify({ sensitivity: 'public' }) });
    expect(attempt.status).toBe(403);
    expect((await attempt.json()).error).toBe('library_sensitivity_forbidden');

    // 管理员可以解密，且审计留痕
    expect((await call(`/v1/library/items/${secret.id}`, 'admin', { method: 'PUT', body: JSON.stringify({ sensitivity: 'public' }) })).status).toBe(200);
    expect((await call(`/v1/library/files/${secret.id}/content`, 'employee')).status).toBe(200);
    const auditEvent = audits.filter((event) => event.reason === 'library.item.update').at(-1);
    expect(auditEvent?.detail?.previousSensitivity).toBe('confidential');
    expect(auditEvent?.detail?.sensitivity).toBe('public');
  });

  it('删除进回收站，可还原，彻底删除才清理对象', async () => {
    const file = await createFile('待删.md', '正文');
    const objectKey = (await store.getLibraryItem(file.id, 't-1'))!.objectKey!;

    const trashed = await call(`/v1/library/items/${file.id}`, 'employee', { method: 'DELETE' });
    expect(trashed.status).toBe(200);
    // 软删除：对象还在（还原后还能取回）
    expect(objects.data.has(objectKey)).toBe(true);
    expect((await call(`/v1/library/files/${file.id}/content`, 'employee')).status).toBe(404);

    const trash = await (await call('/v1/library/trash', 'employee')).json();
    expect(trash.data.map((row: LibraryItemView) => row.id)).toEqual([file.id]);

    const restored = await call(`/v1/library/items/${file.id}/restore`, 'employee', { method: 'POST' });
    expect(restored.status).toBe(200);
    expect((await call(`/v1/library/files/${file.id}/content`, 'employee')).status).toBe(200);

    await call(`/v1/library/items/${file.id}`, 'employee', { method: 'DELETE' });
    const purged = await call(`/v1/library/items/${file.id}/purge`, 'employee', { method: 'DELETE' });
    expect(purged.status).toBe(200);
    expect(objects.data.has(objectKey)).toBe(false);
    expect(await store.getLibraryItem(file.id, 't-1')).toBeUndefined();
  });

  it('目录移动防环、同级重名冲突和非空目录删除失败', async () => {
    const a = await createFolder('A');
    const b = await createFolder('B');
    const file = await createFile('文档.md', '正文', { parentId: a.id });

    const duplicate = await call(`/v1/library/items/${a.id}`, 'employee', { method: 'PUT', body: JSON.stringify({ name: 'B' }) });
    expect(duplicate.status).toBe(409);
    expect((await duplicate.json()).error).toBe('library_name_conflict');

    const movedFile = await call(`/v1/library/items/${file.id}`, 'employee', { method: 'PUT', body: JSON.stringify({ parentId: b.id }) });
    expect(movedFile.status).toBe(200);
    expect((await call(`/v1/library/items/${b.id}`, 'employee', { method: 'PUT', body: JSON.stringify({ parentId: a.id }) })).status).toBe(200);
    const cycle = await call(`/v1/library/items/${a.id}`, 'employee', { method: 'PUT', body: JSON.stringify({ parentId: b.id }) });
    expect(cycle.status).toBe(400);
    expect((await cycle.json()).error).toBe('library_folder_cycle');

    expect((await call(`/v1/library/items/${a.id}`, 'employee', { method: 'DELETE' })).status).toBe(409);
    expect((await call(`/v1/library/items/${file.id}`, 'employee', { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/v1/library/items/${b.id}`, 'employee', { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/v1/library/items/${a.id}`, 'employee', { method: 'DELETE' })).status).toBe(200);
  });

  it('链接只接受 HTTPS，二进制与 HTML 下载安全，任务上下文按预算截断', async () => {
    expect((await call('/v1/library/items', 'employee', { method: 'POST', body: JSON.stringify({ kind: 'link', name: '不安全', space: 'personal', url: 'http://example.com' }) })).status).toBe(400);
    const linkResponse = await call('/v1/library/items', 'employee', { method: 'POST', body: JSON.stringify({ kind: 'link', name: '参考链接', space: 'personal', url: 'https://example.com/docs' }) });
    expect(linkResponse.status).toBe(201);
    const link = (await json(linkResponse)).data;
    expect((await (await call(`/v1/library/items/${link.id}/task-context`)).json()).data.content).toContain('https://example.com/docs');

    const binary = await createFile('素材.bin', Buffer.from([0, 1, 2]), { mimeType: 'application/octet-stream' });
    const unsupportedTask = await call(`/v1/library/items/${binary.id}/task-context`);
    expect(unsupportedTask.status, await unsupportedTask.clone().text()).toBe(409);
    const download = await call(`/v1/library/files/${binary.id}/content`);
    expect(download.headers.get('content-disposition')).toContain('attachment');
    expect(download.headers.get('x-content-type-options')).toBe('nosniff');

    const html = await createFile('页面.html', '<script>alert(1)</script>', { mimeType: 'text/html' });
    const htmlResponse = await call(`/v1/library/files/${html.id}/content`);
    expect(htmlResponse.headers.get('content-disposition')).toContain('attachment');
    const long = await createFile('长文档.md', 'x'.repeat(20_100));
    const task = await (await call(`/v1/library/items/${long.id}/task-context`)).json();
    expect(task.data.truncated).toBe(true);
    expect(task.data.content).toHaveLength(20_000);
  });

  it('搜索、移动到根目录、分页总数与非法文件请求', async () => {
    const folder = await createFolder('归档');
    const file = await createFile('检索目标.md', '正文', { parentId: folder.id });
    await createFile('其它.md', '其它');
    const searched = await (await call('/v1/library/items?q=检索目标')).json();
    expect(searched.data.map((row: LibraryItemView) => row.id)).toEqual([file.id]);

    const moved = await call(`/v1/library/items/${file.id}`, 'employee', { method: 'PUT', body: JSON.stringify({ parentId: null }) });
    expect(moved.status).toBe(200);
    expect((await store.getLibraryItem(file.id, 't-1'))?.parentId).toBeUndefined();

    const wrongBody = await call('/v1/library/files?name=错误.md&space=personal', 'employee', { method: 'POST', body: JSON.stringify({ content: '不能以 JSON 上传' }) });
    expect(wrongBody.status).toBe(400);
    expect((await wrongBody.json()).error).toBe('invalid_library_file_body');

    // 分页：总数与页大小由服务端算
    const paged = await (await call('/v1/library/items?limit=1&offset=0')).json();
    expect(paged.data).toHaveLength(1);
    expect(paged.total).toBe(3);
    const second = await (await call('/v1/library/items?limit=1&offset=1')).json();
    expect(second.data[0].id).not.toBe(paged.data[0].id);

    // 目录树接口只给文件夹
    const folders = await (await call('/v1/library/folders')).json();
    expect(folders.data.map((row: LibraryItemView) => row.id)).toEqual([folder.id]);
  });

  it('最近更新先排除文件夹，回收站分页及非法分页参数', async () => {
    const first = await createFile('recent-a.md', 'a');
    const second = await createFile('recent-b.md', 'b');
    const folder = await createFolder('recent-folder');
    await store.updateLibraryItem({ ...folder, updatedAt: '2999-01-01T00:00:00.000Z' }, { spaceBytes: 1000, tenantBytes: 1000 });

    const recent = await (await call('/v1/library/items?recent=1&limit=1')).json();
    expect(recent.data).toHaveLength(1);
    expect(recent.data[0].kind).not.toBe('folder');
    expect(recent.total).toBe(2);

    // 分页在「排除文件夹」之后仍然生效 ——
    // 第 2 页必须换内容，不能把第 1 页再给一遍（这正是 offset 被归零时的症状）。
    const recentPage1 = await (await call('/v1/library/items?recent=1&limit=1&offset=0')).json();
    const recentPage2 = await (await call('/v1/library/items?recent=1&limit=1&offset=1')).json();
    expect(recentPage1.data[0].id).not.toBe(recentPage2.data[0].id);
    expect(recentPage2.data).toHaveLength(1);
    expect(recentPage2.total).toBe(2);
    // 页大小不被偷偷压到 20：25 条资料在 limit=50 时必须一次给全
    for (let index = 0; index < 23; index += 1) await createFile(`recent-bulk-${index}.md`, 'x');
    const bulk = await (await call('/v1/library/items?recent=1&limit=50&offset=0')).json();
    expect(bulk.data).toHaveLength(25);
    expect(bulk.total).toBe(25);

    await call(`/v1/library/items/${first.id}`, 'employee', { method: 'DELETE' });
    await call(`/v1/library/items/${second.id}`, 'employee', { method: 'DELETE' });
    const firstTrash = await (await call('/v1/library/trash?limit=1&offset=0')).json();
    const secondTrash = await (await call('/v1/library/trash?limit=1&offset=1')).json();
    expect(firstTrash.total).toBe(2);
    expect(firstTrash.data).toHaveLength(1);
    expect(secondTrash.data).toHaveLength(1);
    expect(firstTrash.data[0].id).not.toBe(secondTrash.data[0].id);
    expect((await (await call('/v1/library/trash?q=recent-a')).json()).total).toBe(1);

    for (const query of ['offset=1.5', 'offset=Infinity']) {
      const response = await call(`/v1/library/items?${query}`);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('invalid_pagination');
    }
    expect((await call('/v1/library/trash?offset=Infinity')).status).toBe(400);
  });

  it('容量按空间统计，用量按空间返回而不是跨空间聚合', async () => {
    await createFile('a.md', 'x'.repeat(100), { space: 'team', spaceId: 'all', user: 'admin' });
    await createFile('b.md', 'x'.repeat(200), { space: 'team', spaceId: 'dept-general', user: 'admin' });
    const usage = await (await call('/v1/library/items', 'admin')).json();
    const spaces = usage.usage.team.spaces as { spaceId: string; usedBytes: number }[];
    expect(spaces.find((space) => space.spaceId === 'all')?.usedBytes).toBe(100);
    expect(spaces.find((space) => space.spaceId === 'dept-general')?.usedBytes).toBe(200);
  });
});
