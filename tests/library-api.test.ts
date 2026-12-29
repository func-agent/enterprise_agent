import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { PdfTaskBusyError, pdfTaskTextService } from '../packages/gateway/src/library/pdf-task-text.js';
import { OfficeTaskTextBusyError, officeTaskTextService } from '../packages/gateway/src/library/office-task-text.js';
import { makeDocx } from './helpers/make-office.js';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  config,
  SqliteMetadataStore,
  type Identity,
  type LibraryItemView,
  type ObjectStore,
} from '@eap/platform-core';
import { libraryRoutes } from '../packages/gateway/src/routes/library.js';
import { purgeExpiredLibraryTrash } from '../packages/gateway/src/library/maintenance.js';
import { mutableConfig } from './helpers/mutable-config.js';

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
      audit: {
        record: async (event: { reason: string; kind?: string; detail?: Record<string, unknown> }) => {
          audits.push(event);
          await store.appendAudit({
            id: `audit-${audits.length}`,
            ts: new Date(Date.now() + audits.length).toISOString(),
            kind: event.kind ?? 'library',
            tenantId: 't-1',
            userId: 'u-audit',
            traceId: 'tr-audit',
            status: 'ok',
            reason: event.reason,
            detail: event.detail,
          } as never);
        },
      },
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
    // 版本历史：旧对象保留为 v1，当前版指向新对象 v2
    expect(objects.data.has(oldKey)).toBe(true);
    expect((await objects.get(newKey)).toString()).toBe('# 更新后的正文');
    expect((await store.getLibraryItem(file.id, 't-1'))?.version).toBe(2);
    const versionsRes = await call(`/v1/library/items/${file.id}/versions`);
    expect(versionsRes.status).toBe(200);
    const versionsBody = (await versionsRes.json()) as { data: { currentVersion: number; versions: Array<Record<string, unknown>> } };
    expect(versionsBody.data.currentVersion).toBe(2);
    expect(versionsBody.data.versions.map((v) => v.version)).toEqual([2, 1]);
    expect(JSON.stringify(versionsBody)).not.toContain('objectKey');
    // 旧版本可下载
    const oldDownload = await call(`/v1/library/files/${file.id}/content?version=1`);
    expect(oldDownload.status).toBe(200);
    expect(await oldDownload.text()).toContain('本周工作');
    expect((await call(`/v1/library/files/${file.id}/content?version=99`)).status).toBe(404);
    expect((await call(`/v1/library/files/${file.id}/content?version=abc`)).status).toBe(400);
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

    // PDF 允许内嵌预览（inline + application/pdf），显式 download=1 时仍强制 attachment
    const pdf = await createFile('制度.pdf', Buffer.from('%PDF-1.4\n%%EOF'), { mimeType: 'application/pdf' });
    const pdfInline = await call(`/v1/library/files/${pdf.id}/content`);
    expect(pdfInline.headers.get('content-disposition')).toContain('inline');
    expect(pdfInline.headers.get('content-type')).toContain('application/pdf');
    const pdfDownload = await call(`/v1/library/files/${pdf.id}/content?download=1`);
    expect(pdfDownload.headers.get('content-disposition')).toContain('attachment');
    // 未声明 MIME 的 .pdf（octet-stream）按扩展名兜底为 application/pdf 内联
    const pdfOctet = await createFile('扫描件.pdf', Buffer.from('%PDF-1.4\n%%EOF'), { mimeType: 'application/octet-stream' });
    const octetInline = await call(`/v1/library/files/${pdfOctet.id}/content`);
    expect(octetInline.headers.get('content-disposition')).toContain('inline');
    expect(octetInline.headers.get('content-type')).toContain('application/pdf');
    // 声明为 text/html 的同名 .pdf 不得进入 PDF 内联分支
    const fakePdf = await createFile('伪装.pdf', '<script>alert(1)</script>', { mimeType: 'text/html' });
    expect((await call(`/v1/library/files/${fakePdf.id}/content`)).headers.get('content-disposition')).toContain('attachment');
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

  it('回收站保留期：列表返回 retentionDays 与 deletedAt；开启后过期清理先子后父、删对象、写审计（不记文件名）', async () => {
    const cfg = mutableConfig(config);
    const previous = cfg.library.trashRetentionDays;
    try {
      const folder = await createFolder('过期目录');
      const file = await createFile('过期文件.md', 'old body', { parentId: folder.id });
      const fresh = await createFile('保留文件.md', 'fresh body');
      const expire = async (name: string, content: string) => createFile(name, content);

      // 展示：保留期配置 + 回收站条目带 deletedAt
      await call(`/v1/library/items/${fresh.id}`, 'employee', { method: 'DELETE' });
      cfg.library.trashRetentionDays = 7;
      const trashRes = await call('/v1/library/trash');
      const trashBody = (await trashRes.json()) as { data: LibraryItemView[]; retentionDays: number; total: number };
      expect(trashBody.retentionDays).toBe(7);
      expect(trashBody.data.find((row) => row.id === fresh.id)?.deletedAt).toBeTruthy();

      // 关闭保留期（0）时清理任务直接返回，不动任何数据
      cfg.library.trashRetentionDays = 0;
      const disabled = await purgeExpiredLibraryTrash(
        { store, objects, audit: { record: async () => undefined } } as never,
        { now: new Date('2026-12-25T12:00:00.000Z') },
      );
      expect(disabled).toMatchObject({ purged: 0, retentionDays: 0 });
      expect(await store.getLibraryItem(file.id, 't-1')).toBeTruthy();

      // 删除文件 → 删除目录，并把两个条目的删除时间回填为 3 天前/前 4 天
      expect((await call(`/v1/library/items/${file.id}`, 'employee', { method: 'DELETE' })).status).toBe(200);
      expect((await call(`/v1/library/items/${folder.id}`, 'employee', { method: 'DELETE' })).status).toBe(200);
      const raw = store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } };
      raw.db.prepare('UPDATE library_items SET deleted_at=? WHERE id=?').run('2026-12-20T00:00:00.000Z', file.id);
      raw.db.prepare('UPDATE library_items SET deleted_at=? WHERE id=?').run('2026-12-21T00:00:00.000Z', folder.id);

      cfg.library.trashRetentionDays = 3;
      const out = await purgeExpiredLibraryTrash(
        { store, objects, audit: { record: async (event: unknown) => { audits.push(event as { reason: string; detail?: Record<string, unknown> }); } } } as never,
        { now: new Date('2026-12-25T12:00:00.000Z') },
      );
      // 过期的是 file(20号) 与 folder(21号)，cutoff=22号12:00；fresh 是刚删的不过期
      expect(out).toMatchObject({ purged: 2, objectsDeleted: 1, retentionDays: 3 });
      expect(await store.getLibraryItem(file.id, 't-1')).toBeUndefined();
      expect(await store.getLibraryItem(folder.id, 't-1')).toBeUndefined();
      // 过期文件对象已删；未过期的保留文件对象仍在（data.size = 1）
      expect(objects.data.size).toBe(1);
      expect(await store.getLibraryItem(fresh.id, 't-1')).toMatchObject({ id: fresh.id });
      const audit = audits.find((event) => event.reason === 'library.trash.purged');
      expect(audit?.detail).toMatchObject({ purged: 2, retentionDays: 3 });
      expect(JSON.stringify(audit)).not.toContain('过期文件');
      // 未过期条目仍在回收站
      const remaining = (await (await call('/v1/library/trash')).json()) as { data: LibraryItemView[] };
      expect(remaining.data.map((row) => row.id)).toContain(fresh.id);
      void expire;
    } finally {
      cfg.library.trashRetentionDays = previous;
    }
  });

  it('团队空间成员级 ACL：viewer 只读、editor 可写、owner 可管理；部门主体与撤权即时生效', async () => {
    const shared = await createFile('部门共享.md', 'shared body', { space: 'team', spaceId: 'dept-general' });
    const eastFile = await createFile('东区资料.md', 'east body', { space: 'team', spaceId: 'dept-east', user: 'east' });

    // 初始：跨部门看不到
    expect((await call(`/v1/library/items/${shared.id}`, 'east')).status).toBe(404);
    expect((await call(`/v1/library/items/${eastFile.id}`, 'employee')).status).toBe(404);

    // 非管理员不能管理成员 ACL
    expect((await call('/v1/library/spaces/dept-general/members', 'employee')).status).toBe(403);
    expect((await call('/v1/library/spaces/dept-general/members', 'admin')).status).toBe(200);
    // 参数校验
    expect((await call('/v1/library/spaces/dept-general/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'role', subjectId: 'u-3', role: 'viewer' }),
    })).status).toBe(400);
    expect((await call('/v1/library/spaces/dept-general/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'god' }),
    })).status).toBe(400);
    expect((await call('/v1/library/spaces/all/members', 'admin')).status).toBe(400);

    // 授予跨部门用户 viewer
    const granted = await call('/v1/library/spaces/dept-general/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'viewer' }),
    });
    expect(granted.status).toBe(201);
    const list = await call('/v1/library/items?space=team', 'east');
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { data: LibraryItemView[] };
    const viewed = listBody.data.find((row) => row.id === shared.id);
    expect(viewed).toMatchObject({ id: shared.id, canEdit: false, canManage: false });
    expect((await call(`/v1/library/items/${shared.id}`, 'east')).status).toBe(200);
    expect((await call(`/v1/library/files/${shared.id}/content`, 'east')).status).toBe(200);
    // viewer 不能改名 / 上传到该空间 / 删除
    expect((await call(`/v1/library/items/${shared.id}`, 'east', {
      method: 'PUT', body: JSON.stringify({ name: 'rename-by-viewer' }),
    })).status).toBe(403);
    expect((await call('/v1/library/files?name=v.md&space=team&spaceId=dept-general', 'east', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'v',
    })).status).toBe(403);
    expect((await call(`/v1/library/items/${shared.id}`, 'east', { method: 'DELETE' })).status).toBe(403);

    // 升级为 editor：可改名、可上传，但仍不可删除（非 owner/管理员）
    const updatedMember = await call('/v1/library/spaces/dept-general/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'editor' }),
    });
    expect(updatedMember.status).toBe(200);
    const renamed = await call(`/v1/library/items/${shared.id}`, 'east', {
      method: 'PUT', body: JSON.stringify({ name: '部门共享-已改名.md' }),
    });
    expect(renamed.status).toBe(200);
    const uploaded = await call('/v1/library/files?name=east-add.md&space=team&spaceId=dept-general', 'east', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'added',
    });
    expect(uploaded.status).toBe(201);
    expect((await call(`/v1/library/items/${shared.id}`, 'east', { method: 'DELETE' })).status).toBe(403);

    // 升级为 owner：可管理（删除）该空间资料
    await call('/v1/library/spaces/dept-general/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'owner' }),
    });
    expect((await call(`/v1/library/items/${shared.id}`, 'east')).status).toBe(200);
    expect((await call(`/v1/library/items/${shared.id}`, 'east', { method: 'DELETE' })).status).toBe(200);

    // 部门主体：把 dept-east 的团队空间以 viewer 授予 dept-general ⇒ employee 可见东区资料
    await call('/v1/library/spaces/dept-east/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'department', subjectId: 'dept-general', role: 'viewer' }),
    });
    expect((await call(`/v1/library/items/${eastFile.id}`, 'employee')).status).toBe(200);
    const members = await (await call('/v1/library/spaces/dept-east/members', 'admin')).json() as { data: Array<{ subjectType: string; subjectId: string; role: string }> };
    expect(members.data).toEqual([expect.objectContaining({ subjectType: 'department', subjectId: 'dept-general', role: 'viewer' })]);
    // 撤销后立即失去可见性
    expect((await call('/v1/library/spaces/dept-east/members/department/dept-general', 'admin', { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/v1/library/items/${eastFile.id}`, 'employee')).status).toBe(404);
    expect((await call('/v1/library/spaces/dept-east/members/department/dept-general', 'admin', { method: 'DELETE' })).status).toBe(404);
    expect(audits.some((event) => event.reason === 'library.space_member.upsert')).toBe(true);
    expect(audits.some((event) => event.reason === 'library.space_member.delete')).toBe(true);
  });

  it('文件版本历史：保留最近 3 版并清理旧对象、可下载历史版本、彻底删除联动清理全部版本对象、版本占用计入配额', async () => {
    const created = await createFile('版本文件.txt', 'v1-content');
    const keys: string[] = [(await store.getLibraryItem(created.id, 't-1'))!.objectKey!];
    for (const body of ['v2-content', 'v3-content', 'v4-content']) {
      const res = await call(`/v1/library/files/${created.id}/content`, 'employee', {
        method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body,
      });
      expect(res.status).toBe(200);
      keys.push((await store.getLibraryItem(created.id, 't-1'))!.objectKey!);
    }
    // 保留最近 3 版（含当前）：v4 当前 + 历史 v3/v2；v1 被裁掉且对象已删
    const versionsRes = await call(`/v1/library/items/${created.id}/versions`);
    const versionsBody = (await versionsRes.json()) as { data: { currentVersion: number; versions: Array<{ version: number; current: boolean; sizeBytes: number }> } };
    expect(versionsBody.data.currentVersion).toBe(4);
    expect(versionsBody.data.versions.map((v) => v.version)).toEqual([4, 3, 2]);
    expect(versionsBody.data.versions.find((v) => v.version === 4)?.current).toBe(true);
    expect(objects.data.has(keys[0]!)).toBe(false);
    expect(objects.data.has(keys[1]!)).toBe(true);
    expect(objects.data.has(keys[2]!)).toBe(true);
    expect(objects.data.has(keys[3]!)).toBe(true);
    expect(await (await call(`/v1/library/files/${created.id}/content?version=2`)).text()).toBe('v2-content');
    expect(await (await call(`/v1/library/files/${created.id}/content?version=3`)).text()).toBe('v3-content');
    expect((await call(`/v1/library/files/${created.id}/content?version=1`)).status).toBe(404);

    // 彻底删除联动清理当前对象 + 全部历史版本对象与版本行
    expect((await call(`/v1/library/items/${created.id}`, 'employee', { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/v1/library/items/${created.id}/purge`, 'employee', { method: 'DELETE' })).status).toBe(200);
    expect(objects.data.has(keys[1]!)).toBe(false);
    expect(objects.data.has(keys[2]!)).toBe(false);
    expect(objects.data.has(keys[3]!)).toBe(false);
    expect(await store.listLibraryItemVersions('t-1', created.id)).toEqual([]);

    // 版本占用计入配额：空间 12 字节；文件 5 字节；更新一次后占 10；再更新（净增 5）超限 409
    const cfg = mutableConfig(config);
    const prevSpace = cfg.library.spaceQuotaBytes;
    const prevTenant = cfg.library.tenantQuotaBytes;
    try {
      cfg.library.spaceQuotaBytes = 12;
      cfg.library.tenantQuotaBytes = 1000;
      const quotaFile = await createFile('配额版本.txt', '12345');
      expect((await call(`/v1/library/files/${quotaFile.id}/content`, 'employee', {
        method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: 'abcde',
      })).status).toBe(200);
      const afterFirst = await (await call('/v1/library/items?space=personal')).json() as {
        usage: { personal: { usedBytes: number } };
      };
      expect(afterFirst.usage.personal.usedBytes).toBe(10);
      const blocked = await call(`/v1/library/files/${quotaFile.id}/content`, 'employee', {
        method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: 'zzzzz',
      });
      expect(blocked.status).toBe(409);
      expect(((await blocked.json()) as { error: string }).error).toBe('library_quota_exceeded');
    } finally {
      cfg.library.spaceQuotaBytes = prevSpace;
      cfg.library.tenantQuotaBytes = prevTenant;
    }
  });

  it('团队空间 ACL 批量授权：整批校验失败零落库、去重后覆盖角色、保留已有创建信息并写审计', async () => {
    expect((await call('/v1/library/spaces/dept-general/members/batch', 'employee', {
      method: 'POST', body: JSON.stringify({ members: [{ subjectType: 'user', subjectId: 'u-3', role: 'viewer' }] }),
    })).status).toBe(403);
    expect((await call('/v1/library/spaces/dept-general/members/batch', 'admin', {
      method: 'POST', body: JSON.stringify({ members: [] }),
    })).status).toBe(400);
    expect((await call('/v1/library/spaces/dept-general/members/batch', 'admin', {
      method: 'POST', body: JSON.stringify({ members: Array.from({ length: 101 }, (_, i) => ({ subjectType: 'user', subjectId: `u-${i}`, role: 'viewer' })) }),
    })).status).toBe(400);
    // 含非法项的整批请求必须 400 且一条都不落库
    expect((await call('/v1/library/spaces/dept-general/members/batch', 'admin', {
      method: 'POST',
      body: JSON.stringify({
        members: [
          { subjectType: 'user', subjectId: 'u-3', role: 'viewer' },
          { subjectType: 'user', subjectId: 'u-2', role: 'superuser' },
        ],
      }),
    })).status).toBe(400);
    expect(await store.listLibrarySpaceMembers('t-1', 'dept-general')).toEqual([]);

    // 先单条授予 u-2 viewer，再批量（u-2 升 editor + 重复项取最后角色 + 部门主体）
    const created = await call('/v1/library/spaces/dept-general/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-2', role: 'viewer' }),
    });
    expect(created.status).toBe(201);
    const before = (await store.listLibrarySpaceMembers('t-1', 'dept-general')).find((m) => m.subjectId === 'u-2');
    const batch = await call('/v1/library/spaces/dept-general/members/batch', 'admin', {
      method: 'POST',
      body: JSON.stringify({
        members: [
          { subjectType: 'user', subjectId: 'u-2', role: 'owner' },
          { subjectType: 'user', subjectId: 'u-2', role: 'editor' },
          { subjectType: 'user', subjectId: 'u-3', role: 'viewer' },
          { subjectType: 'department', subjectId: 'dept-east', role: 'editor' },
        ],
      }),
    });
    expect(batch.status).toBe(200);
    const body = (await batch.json()) as { data: { upserted: number; members: Array<{ subjectType: string; subjectId: string; role: string; createdAt: string; createdBy: string }> } };
    expect(body.data.upserted).toBe(3);
    const u2 = body.data.members.find((m) => m.subjectId === 'u-2');
    expect(u2?.role).toBe('editor');
    // 已存在成员保留原 createdBy/createdAt
    expect(u2?.createdBy).toBe(before?.createdBy);
    expect(u2?.createdAt).toBe(before?.createdAt);
    expect(await store.getLibrarySpaceRoles('t-1', 'u-3', [])).toEqual({ 'dept-general': 'viewer' });
    // 跨部门批量授予 dept-east 编辑器后，东区用户可写该团队空间
    const upload = await call('/v1/library/files?name=batch-upload.md&space=team&spaceId=dept-general', 'east', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'from east',
    });
    expect(upload.status).toBe(201);
    expect(audits.some((event) => event.reason === 'library.space_member.batch_upsert')).toBe(true);
    const audit = audits.find((event) => event.reason === 'library.space_member.batch_upsert');
    expect(audit?.detail).toMatchObject({ spaceId: 'dept-general', count: 3 });
  });

  it('文件版本回滚：复制目标历史版本成新当前版（不重写历史）、写审计、校验权限与版本号', async () => {
    const created = await createFile('回滚测试.txt', 'version-one');
    // 更新两次：当前 v3，历史 v2/v1
    for (const body of ['version-two', 'version-three']) {
      expect((await call(`/v1/library/files/${created.id}/content`, 'employee', {
        method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body,
      })).status).toBe(200);
    }
    expect(await (await call(`/v1/library/files/${created.id}/content`)).text()).toBe('version-three');

    // 权限：同租户同事看不到个人文件 => 404；显式 viewer 能看团队文件但不能回滚 => 403
    expect((await call(`/v1/library/files/${created.id}/versions/1/restore`, 'peer', { method: 'POST', body: '{}' })).status).toBe(404);
    const teamFile = await createFile('回滚团队.txt', 'team-v1', { space: 'team', spaceId: 'dept-general' });
    expect((await call(`/v1/library/files/${teamFile.id}/content`, 'employee', {
      method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: 'team-v2',
    })).status).toBe(200);
    await call('/v1/library/spaces/dept-general/members', 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'viewer' }),
    });
    expect((await call(`/v1/library/files/${teamFile.id}/versions/1/restore`, 'east', { method: 'POST', body: '{}' })).status).toBe(403);
    // 非法版本号 400；当前版本 400；不存在版本 404
    expect((await call(`/v1/library/files/${created.id}/versions/abc/restore`, 'employee', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await call(`/v1/library/files/${created.id}/versions/0/restore`, 'employee', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await call(`/v1/library/files/${created.id}/versions/3/restore`, 'employee', { method: 'POST', body: '{}' })).status).toBe(400);
    expect((await call(`/v1/library/files/${created.id}/versions/99/restore`, 'employee', { method: 'POST', body: '{}' })).status).toBe(404);

    // 回滚到 v1：生成新当前版 v4（内容 = v1），历史保留最近 2 个（v3/v2），v1 作为历史行被裁剪但内容已复制
    const restored = await call(`/v1/library/files/${created.id}/versions/1/restore`, 'employee', { method: 'POST', body: '{}' });
    expect(restored.status).toBe(200);
    const restoredBody = (await restored.json()) as { data: LibraryItemView };
    expect(restoredBody.data.version).toBe(4);
    expect(await (await call(`/v1/library/files/${created.id}/content`)).text()).toBe('version-one');
    // 历史版本仍是 v3/v2（回滚不改写历史，目标 v1 行按保留策略被裁）
    const versions = (await (await call(`/v1/library/items/${created.id}/versions`)).json()) as {
      data: { currentVersion: number; versions: Array<{ version: number; current: boolean }> };
    };
    expect(versions.data.currentVersion).toBe(4);
    expect(versions.data.versions.map((v) => v.version)).toEqual([4, 3, 2]);
    expect(versions.data.versions.find((v) => v.version === 4)?.current).toBe(true);
    const audit = audits.find((event) => event.reason === 'library.file.version.restore');
    expect(audit?.detail).toMatchObject({ fromVersion: 3, toVersion: 1, version: 4 });
    // 历史版仍可下载
    expect(await (await call(`/v1/library/files/${created.id}/content?version=2`)).text()).toBe('version-two');
  });

  it('目录级 ACL 继承：授予文件夹后子孙可见并可按角色写、移出目录失去继承、撤销即时生效、变更历史可查', async () => {
    const folder = await createFolder('跨部门共享目录', 'team', 'dept-general');
    const subResp = await call('/v1/library/items', 'employee', {
      method: 'POST',
      body: JSON.stringify({ kind: 'folder', name: '子目录', space: 'team', spaceId: 'dept-general', parentId: folder.id, sensitivity: 'internal' }),
    });
    expect(subResp.status).toBe(201);
    const sub = (await json(subResp)).data;
    const child = await createFile('目录继承文件.txt', 'inherited', { parentId: sub.id, space: 'team', spaceId: 'dept-general' });
    const sibling = await createFile('同级未授权.txt', 'sibling', { space: 'team', spaceId: 'dept-general' });
    const privateFolder = await createFolder('未授权目录', 'team', 'dept-general');
    const personalFolder = await createFolder('个人目录');

    // 初始跨部门用户看不到，非管理员不能管理目录 ACL
    expect((await call(`/v1/library/items/${child.id}`, 'east')).status).toBe(404);
    expect((await call(`/v1/library/items/${folder.id}/members`, 'employee')).status).toBe(403);
    expect((await call(`/v1/library/items/${folder.id}/members/history`, 'employee')).status).toBe(403);
    // 目标必须是团队空间文件夹（文件 / 个人目录拒绝）
    expect((await call(`/v1/library/items/${child.id}/members`, 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-2', role: 'viewer' }),
    })).status).toBe(400);
    expect((await call(`/v1/library/items/${personalFolder.id}/members`, 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-2', role: 'viewer' }),
    })).status).toBe(400);
    expect((await call('/v1/library/items/missing/members', 'admin')).status).toBe(404);

    // 授予 u-3（east）viewer：可见 folder/sub/child，同级 sibling 与未授权目录不可见
    const grant = await call(`/v1/library/items/${folder.id}/members`, 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'viewer' }),
    });
    expect(grant.status).toBe(201);
    const list = (await (await call('/v1/library/items?space=team', 'east')).json()) as { data: LibraryItemView[] };
    const ids = list.data.map((row) => row.id);
    expect(ids).toEqual(expect.arrayContaining([folder.id, sub.id, child.id]));
    expect(ids).not.toContain(sibling.id);
    expect(ids).not.toContain(privateFolder.id);
    expect((await call(`/v1/library/items/${child.id}`, 'east')).status).toBe(200);
    expect((await call(`/v1/library/items/${sibling.id}`, 'east')).status).toBe(404);
    // viewer 不能写子孙项
    expect((await call(`/v1/library/items/${child.id}`, 'east', {
      method: 'PUT', body: JSON.stringify({ name: 'viewer-rename.txt' }),
    })).status).toBe(403);

    // 升级 editor：可改名子孙项、可在授权目录内上传；未授权目录仍 403
    expect((await call(`/v1/library/items/${folder.id}/members`, 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'editor' }),
    })).status).toBe(200);
    expect((await call(`/v1/library/items/${child.id}`, 'east', {
      method: 'PUT', body: JSON.stringify({ name: '目录继承-已改名.txt' }),
    })).status).toBe(200);
    expect((await call(`/v1/library/files?name=继承上传.md&space=team&spaceId=dept-general&parentId=${sub.id}`, 'east', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'uploaded',
    })).status).toBe(201);
    expect((await call(`/v1/library/files?name=越权.md&space=team&spaceId=dept-general&parentId=${privateFolder.id}`, 'east', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: 'denied',
    })).status).toBe(403);

    // 批量授予（含部门主体与非法项整批拒绝）
    expect((await call(`/v1/library/items/${folder.id}/members/batch`, 'admin', {
      method: 'POST',
      body: JSON.stringify({
        members: [
          { subjectType: 'user', subjectId: 'u-2', role: 'viewer' },
          { subjectType: 'department', subjectId: 'dept-north', role: 'viewer' },
        ],
      }),
    })).status).toBe(200);
    expect((await call(`/v1/library/items/${folder.id}/members/batch`, 'admin', {
      method: 'POST',
      body: JSON.stringify({ members: [{ subjectType: 'user', subjectId: 'u-4', role: 'god' }] }),
    })).status).toBe(400);
    expect(await store.listLibraryItemMembers('t-1', folder.id)).toHaveLength(3);

    // 移出授权目录（移动到未授权目录）→ 继承立即失效
    expect((await call(`/v1/library/items/${child.id}`, 'employee', {
      method: 'PUT', body: JSON.stringify({ parentId: privateFolder.id }),
    })).status).toBe(200);
    expect((await call(`/v1/library/items/${child.id}`, 'east')).status).toBe(404);
    // 撤权后 folder/sub 立即不可见；历史可查
    expect((await call(`/v1/library/items/${folder.id}/members/user/u-3`, 'admin', { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/v1/library/items/${folder.id}`, 'east')).status).toBe(404);
    const history = (await (await call(`/v1/library/items/${folder.id}/members/history`, 'admin')).json()) as {
      data: Array<{ reason: string; detail: Record<string, unknown> }>;
    };
    const reasons = history.data.map((row) => row.reason);
    expect(reasons).toEqual(expect.arrayContaining([
      'library.item_member.upsert', 'library.item_member.batch_upsert', 'library.item_member.delete',
    ]));
    expect(reasons.filter((reason) => reason === 'library.item_member.upsert').length).toBeGreaterThanOrEqual(2);
    const spaceHistory = (await (await call('/v1/library/spaces/dept-general/members/history', 'admin')).json()) as {
      data: Array<{ detail: Record<string, unknown> }>;
    };
    expect(spaceHistory.data.some((row) => row.detail.itemId === folder.id)).toBe(true);
  });

  it('版本批量回滚：逐项返回成功/失败并写审计；非法批次 400', async () => {
    const fileA = await createFile('批量回滚-A.txt', 'a-v1');
    const fileB = await createFile('批量回滚-B.txt', 'b-v1');
    for (const [file, body] of [[fileA, 'a-v2'], [fileB, 'b-v2']] as const) {
      expect((await call(`/v1/library/files/${file.id}/content`, 'employee', {
        method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body,
      })).status).toBe(200);
    }
    // 非法批次：空数组 / 超 50 条 / 非正整数版本号 / 缺 id
    expect((await call('/v1/library/files/versions/batch-restore', 'employee', {
      method: 'POST', body: JSON.stringify({ items: [] }),
    })).status).toBe(400);
    expect((await call('/v1/library/files/versions/batch-restore', 'employee', {
      method: 'POST', body: JSON.stringify({ items: Array.from({ length: 51 }, (_, i) => ({ id: `x-${i}`, version: 1 })) }),
    })).status).toBe(400);
    expect((await call('/v1/library/files/versions/batch-restore', 'employee', {
      method: 'POST', body: JSON.stringify({ items: [{ id: fileA.id, version: 0 }] }),
    })).status).toBe(400);
    expect((await call('/v1/library/files/versions/batch-restore', 'employee', {
      method: 'POST', body: JSON.stringify({ items: [{ version: 1 }] }),
    })).status).toBe(400);

    const batch = await call('/v1/library/files/versions/batch-restore', 'employee', {
      method: 'POST',
      body: JSON.stringify({
        items: [
          { id: fileA.id, version: 1 },
          { id: fileB.id, version: 99 },
          { id: 'missing-file', version: 1 },
        ],
      }),
    });
    expect(batch.status).toBe(200);
    const body = (await batch.json()) as {
      data: {
        restoredCount: number;
        failedCount: number;
        restored: Array<{ id: string; version: number; newVersion: number }>;
        failed: Array<{ id: string; version: number; status: number; error: string }>;
      };
    };
    expect(body.data.restoredCount).toBe(1);
    expect(body.data.failedCount).toBe(2);
    expect(body.data.restored[0]).toEqual({ id: fileA.id, version: 1, newVersion: 3 });
    expect(body.data.failed.map((row) => row.status).sort()).toEqual([404, 404]);
    expect(await (await call(`/v1/library/files/${fileA.id}/content`)).text()).toBe('a-v1');
    expect(await (await call(`/v1/library/files/${fileB.id}/content`)).text()).toBe('b-v2');
    const audit = audits.find((event) => event.reason === 'library.file.version.batch_restore');
    expect(audit?.detail).toMatchObject({ requested: 3, restored: [expect.objectContaining({ id: fileA.id })], failed: expect.any(Array) });

  });

  it('权限来源接口：目录 ACL 逐级继承（近级覆盖远级）、不可见父目录脱敏、部门/个人来源与不可见 404', async () => {
    // 最上层目录不对 peer 授权：只通过深层 ACL 进来的 peer 不能看到它的名称
    const upperResponse = await call('/v1/library/items', 'east', {
      method: 'POST',
      body: JSON.stringify({ kind: 'folder', name: '无权父目录', space: 'team', spaceId: 'dept-east', sensitivity: 'internal' }),
    });
    expect(upperResponse.status).toBe(201);
    const upper = (await upperResponse.json() as { data: { id: string } }).data;
    const rootResponse = await call('/v1/library/items', 'east', {
      method: 'POST',
      body: JSON.stringify({ kind: 'folder', name: '根目录', space: 'team', spaceId: 'dept-east', parentId: upper.id, sensitivity: 'internal' }),
    });
    expect(rootResponse.status).toBe(201);
    const root = (await rootResponse.json() as { data: { id: string } }).data;
    const subResponse = await call('/v1/library/items', 'east', {
      method: 'POST',
      body: JSON.stringify({ kind: 'folder', name: '子目录', space: 'team', spaceId: 'dept-east', parentId: root.id, sensitivity: 'internal' }),
    });
    expect(subResponse.status).toBe(201);
    const sub = (await json(subResponse)).data;
    // 只在根目录给 peer（dept-general）viewer；子目录和文件靠继承
    expect((await call(`/v1/library/items/${root.id}/members/batch`, 'admin', {
      method: 'POST',
      body: JSON.stringify({ members: [{ subjectType: 'user', subjectId: 'u-2', role: 'viewer' }] }),
    })).status).toBe(200);
    const inherited = await createFile('继承规则.md', '继承正文', { parentId: sub.id, space: 'team', spaceId: 'dept-east', user: 'east' });
    const before = await call(`/v1/library/items/${inherited.id}/access`, 'peer');
    expect(before.status).toBe(200);
    const beforeBody = ((await before.json()) as { data: {
      effectiveRole: string; canEdit: boolean; canManage: boolean;
      sources: Array<{ kind: string; role?: string; folderName?: string; depth?: number; effective: boolean }>;
      folderChain: Array<{ name: string; role: string | null }>;
    } }).data;
    expect(beforeBody.effectiveRole).toBe('viewer');
    expect(beforeBody.canEdit).toBe(false);
    expect(beforeBody.canManage).toBe(false);
    expect(beforeBody.sources).toContainEqual(expect.objectContaining({
      kind: 'folder-acl', role: 'viewer', folderName: '根目录', depth: 2, effective: true,
    }));
    expect(beforeBody.folderChain.map((row) => [row.name, row.role])).toEqual([['子目录', null], ['根目录', 'viewer']]);
    expect(JSON.stringify(beforeBody)).not.toContain('无权父目录');
    // 部门成员（east 属于 dept-east）有空间级可见性：能看到完整父链（含上层），且 owner 生效时 department 不标 effective
    const eastBody = ((await (await call(`/v1/library/items/${inherited.id}/access`, 'east')).json()) as {
      data: { effectiveRole: string; sources: Array<{ kind: string; effective: boolean }>; folderChain: Array<{ name: string }> };
    }).data;
    expect(eastBody.effectiveRole).toBe('owner');
    expect(eastBody.folderChain.map((row) => row.name)).toEqual(['子目录', '根目录', '无权父目录']);
    expect(eastBody.sources).toContainEqual(expect.objectContaining({ kind: 'owner', effective: true }));
    expect(eastBody.sources).toContainEqual(expect.objectContaining({ kind: 'department', effective: false }));

    // 仅目录自身有 ACL（其父目录都没有授权）：链只返回该目录自身，不暴露其上层
    const selfResponse = await call('/v1/library/items', 'east', {
      method: 'POST',
      body: JSON.stringify({ kind: 'folder', name: '自身授权目录', space: 'team', spaceId: 'dept-east', parentId: upper.id, sensitivity: 'internal' }),
    });
    expect(selfResponse.status).toBe(201);
    const selfFolder = (await selfResponse.json() as { data: { id: string } }).data;
    expect((await call(`/v1/library/items/${selfFolder.id}/members/batch`, 'admin', {
      method: 'POST',
      body: JSON.stringify({ members: [{ subjectType: 'user', subjectId: 'u-2', role: 'viewer' }] }),
    })).status).toBe(200);
    const selfFile = await createFile('自身授权文件.md', '正文', { parentId: selfFolder.id, space: 'team', spaceId: 'dept-east', user: 'east' });
    const selfBody = ((await (await call(`/v1/library/items/${selfFile.id}/access`, 'peer')).json()) as {
      data: { effectiveRole: string; folderChain: Array<{ name: string; role: string | null }> };
    }).data;
    expect(selfBody.effectiveRole).toBe('viewer');
    expect(selfBody.folderChain.map((row) => row.name)).toEqual(['自身授权目录']);
    expect(JSON.stringify(selfBody)).not.toContain('无权父目录');
    // 对目录本身调用 access 同样只暴露自身
    const selfFolderBody = ((await (await call(`/v1/library/items/${selfFolder.id}/access`, 'peer')).json()) as {
      data: { folderChain: Array<{ name: string }> };
    }).data;
    expect(selfFolderBody.folderChain.map((row) => row.name)).toEqual(['自身授权目录']);
    // 无关用户看不到该文件 → 404（不泄露存在性）
    expect((await call(`/v1/library/items/${inherited.id}/access`, 'employee')).status).toBe(404);

    // 再在子目录给 editor：近级 editor 生效，远级 viewer 不再 effective
    expect((await call(`/v1/library/items/${sub.id}/members/batch`, 'admin', {
      method: 'POST',
      body: JSON.stringify({ members: [{ subjectType: 'user', subjectId: 'u-2', role: 'editor' }] }),
    })).status).toBe(200);
    const afterBody = ((await (await call(`/v1/library/items/${inherited.id}/access`, 'peer')).json()) as {
      data: { effectiveRole: string; canEdit: boolean; sources: Array<{ kind: string; role?: string; folderName?: string; effective: boolean }> };
    }).data;
    expect(afterBody.effectiveRole).toBe('editor');
    expect(afterBody.canEdit).toBe(true);
    expect(afterBody.sources).toContainEqual(expect.objectContaining({ kind: 'folder-acl', role: 'editor', folderName: '子目录', effective: true }));
    expect(afterBody.sources).toContainEqual(expect.objectContaining({ kind: 'folder-acl', role: 'viewer', folderName: '根目录', effective: false }));

    // 个人空间：所有者来源
    const personal = await createFile('个人笔记.md', '正文');
    const personalBody = ((await (await call(`/v1/library/items/${personal.id}/access`, 'employee')).json()) as {
      data: { effectiveRole: string; canManage: boolean; sources: Array<{ kind: string; effective: boolean }> };
    }).data;
    expect(personalBody.effectiveRole).toBe('owner');
    expect(personalBody.canManage).toBe(true);
    expect(personalBody.sources).toEqual([{ kind: 'personal-owner', role: 'owner', effective: true }]);
  });

  it('列表行目录继承徽标：文件与子目录标注来源目录与角色，目录直授自身和空间级可见不标', async () => {
    const root = await createFolder('徽标根目录', 'team', 'dept-general');
    const subResponse = await call('/v1/library/items', 'employee', {
      method: 'POST',
      body: JSON.stringify({ kind: 'folder', name: '徽标子目录', space: 'team', spaceId: 'dept-general', parentId: root.id, sensitivity: 'internal' }),
    });
    expect(subResponse.status).toBe(201);
    const sub = (await json(subResponse)).data;
    const child = await createFile('徽标继承文件.md', '继承正文', { parentId: sub.id, space: 'team', spaceId: 'dept-general' });
    const personal = await createFile('个人徽标文件.md', '个人正文');

    // 跨部门用户 east 仅通过根目录 ACL 获得 viewer
    expect((await call(`/v1/library/items/${root.id}/members`, 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'viewer' }),
    })).status).toBe(201);

    const listAsEast = (await (await call('/v1/library/items?space=team', 'east')).json()) as { data: LibraryItemView[] };
    const byId = new Map(listAsEast.data.map((row) => [row.id, row]));
    expect(byId.get(child.id)?.inheritedFromFolder).toEqual({ id: root.id, name: '徽标根目录', role: 'viewer' });
    expect(byId.get(sub.id)?.inheritedFromFolder).toEqual({ id: root.id, name: '徽标根目录', role: 'viewer' });
    // 目录自身被直接授权不是继承，不显示徽标
    expect(byId.get(root.id)?.inheritedFromFolder).toBeUndefined();

    // 目录列表同样带继承来源
    const foldersAsEast = (await (await call('/v1/library/folders?space=team', 'east')).json()) as { data: LibraryItemView[] };
    const folderById = new Map(foldersAsEast.data.map((row) => [row.id, row]));
    expect(folderById.get(sub.id)?.inheritedFromFolder).toEqual({ id: root.id, name: '徽标根目录', role: 'viewer' });
    expect(folderById.get(root.id)?.inheritedFromFolder).toBeUndefined();

    // 同部门成员本来就有空间级 editor，不低于目录 ACL 的 viewer，不显示继承徽标
    const listAsEmployee = (await (await call('/v1/library/items?space=team', 'employee')).json()) as { data: LibraryItemView[] };
    expect(listAsEmployee.data.find((row) => row.id === child.id)?.inheritedFromFolder).toBeUndefined();
    expect(listAsEmployee.data.find((row) => row.id === sub.id)?.inheritedFromFolder).toBeUndefined();
    // 个人空间永不显示目录继承
    const listPersonal = (await (await call('/v1/library/items?space=personal', 'employee')).json()) as { data: LibraryItemView[] };
    expect(listPersonal.data.find((row) => row.id === personal.id)?.inheritedFromFolder).toBeUndefined();

    // 升级目录角色后徽标同步更新
    expect((await call(`/v1/library/items/${root.id}/members`, 'admin', {
      method: 'POST', body: JSON.stringify({ subjectType: 'user', subjectId: 'u-3', role: 'editor' }),
    })).status).toBe(200);
    const upgraded = (await (await call('/v1/library/items?space=team', 'east')).json()) as { data: LibraryItemView[] };
    expect(upgraded.data.find((row) => row.id === child.id)?.inheritedFromFolder).toEqual({
      id: root.id, name: '徽标根目录', role: 'editor',
    });
  });

  it('资料正文搜索：文本与 PDF 命中、片段、limit 截断、非法参数与可见性隔离', async () => {
    const keyword = '资料正文关键词-K9';
    const a = await createFile('正文搜索-A.md', `alpha ${keyword} omega`);
    const b = await createFile('正文搜索-B.txt', `beta ${keyword} beta2`);
    const c = await createFile('正文搜索-C.md', `${keyword} 开头`);
    await createFile('正文搜索-D.md', '无关内容');
    await createFile('二进制搜索.dat', keyword, { mimeType: 'application/octet-stream' });
    const pdfBytes = readFileSync(new URL('./fixtures/knowledge/chinese-policy.pdf', import.meta.url));
    const pdf = await createFile('正文搜索制度.pdf', pdfBytes, { mimeType: 'application/pdf' });

    const pdfSpy = vi.spyOn(pdfTaskTextService, 'extract').mockImplementation(async () => `制度正文 ${keyword} 结束`);
    try {
      // 参数校验
      expect((await call('/v1/library/content-search')).status).toBe(400);
      expect(((await (await call('/v1/library/content-search')).json()) as { error: string }).error).toBe('invalid_library_query');
      expect((await call('/v1/library/content-search?q=%20%20')).status).toBe(400);
      expect((await call(`/v1/library/content-search?q=${'x'.repeat(101)}`)).status).toBe(400);
      const badSpace = await call(`/v1/library/content-search?q=${encodeURIComponent(keyword)}&space=unknown`);
      expect(badSpace.status).toBe(400);
      expect(((await badSpace.json()) as { error: string }).error).toBe('invalid_library_space');

      // 全量搜索：4 个命中（3 文本 + 1 PDF），1 个二进制跳过，1 个无关文本扫描未命中
      const response = await call(`/v1/library/content-search?q=${encodeURIComponent(keyword)}`);
      expect(response.status).toBe(200);
      const data = ((await response.json()) as {
        data: {
          items: Array<{ item: LibraryItemView; snippet: string }>;
          scanned: number; matched: number; skipped: number; total: number; truncated: boolean;
        };
      }).data;
      expect(data.matched).toBe(4);
      expect(data.total).toBe(6);
      expect(data.scanned).toBe(5);
      expect(data.skipped).toBe(1);
      expect(data.truncated).toBe(false);
      expect(data.items.map((row) => row.item.name).sort()).toEqual(
        ['正文搜索-A.md', '正文搜索-B.txt', '正文搜索-C.md', '正文搜索制度.pdf'].sort(),
      );
      const hitA = data.items.find((row) => row.item.id === a.id)!;
      expect(hitA.snippet).toContain(keyword);
      expect(hitA.snippet).toContain('alpha');
      expect(data.items.find((row) => row.item.id === b.id)?.snippet).toContain('beta');
      expect(data.items.find((row) => row.item.id === c.id)?.snippet).toContain(keyword);
      expect(data.items.find((row) => row.item.id === pdf.id)?.snippet).toContain('制度正文');
      expect(pdfSpy).toHaveBeenCalled();

      // limit=1：只返回 1 条并标记 truncated
      const limited = ((await (await call(`/v1/library/content-search?q=${encodeURIComponent(keyword)}&limit=1`)).json()) as {
        data: { items: unknown[]; matched: number; truncated: boolean };
      }).data;
      expect(limited.items).toHaveLength(1);
      expect(limited.matched).toBe(1);
      expect(limited.truncated).toBe(true);

      // 空间过滤与可见性隔离：团队空间没有命中；同部门同事看不到他人个人空间文件
      const teamScope = ((await (await call(`/v1/library/content-search?q=${encodeURIComponent(keyword)}&space=team`)).json()) as {
        data: { items: unknown[]; total: number; matched: number };
      }).data;
      expect(teamScope.items).toEqual([]);
      expect(teamScope.total).toBe(0);
      const peerSearch = ((await (await call(`/v1/library/content-search?q=${encodeURIComponent(keyword)}`, 'peer')).json()) as {
        data: { items: unknown[]; matched: number; scanned: number };
      }).data;
      expect(peerSearch.items).toEqual([]);
      expect(peerSearch.matched).toBe(0);
      expect(peerSearch.scanned).toBe(0);
    } finally {
      pdfSpy.mockRestore();
    }
  });

  it('任务上下文支持历史版本：?version=N 返回旧版文本并写审计，非法或不存在版本报错', async () => {
    const file = await createFile('任务上下文版本.txt', '第一版正文');
    expect((await call(`/v1/library/files/${file.id}/content`, 'employee', {
      method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: '第二版正文',
    })).status).toBe(200);

    const oldVersion = await call(`/v1/library/items/${file.id}/task-context?version=1`);
    expect(oldVersion.status).toBe(200);
    const oldBody = ((await oldVersion.json()) as { data: { content: string; truncated: boolean } }).data;
    expect(oldBody.content).toBe('第一版正文');
    expect(oldBody.truncated).toBe(false);
    expect(audits.some((event) => event.reason === 'library.file.read'
      && event.detail?.purpose === 'task-context' && event.detail?.version === 1)).toBe(true);

    const current = await call(`/v1/library/items/${file.id}/task-context?version=2`);
    expect(current.status).toBe(200);
    expect(((await current.json()) as { data: { content: string } }).data.content).toBe('第二版正文');
    expect(audits.some((event) => event.detail?.purpose === 'task-context' && event.detail?.version === 2)).toBe(true);

    for (const bad of ['abc', '0', '1.5', '-1']) {
      const res = await call(`/v1/library/items/${file.id}/task-context?version=${bad}`);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_library_version');
    }
    const missing = await call(`/v1/library/items/${file.id}/task-context?version=99`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { error: string }).error).toBe('library_version_not_found');

    const folder = await createFolder('任务上下文目录');
    const notFile = await call(`/v1/library/items/${folder.id}/task-context?version=1`);
    expect(notFile.status).toBe(400);
    expect(((await notFile.json()) as { error: string }).error).toBe('invalid_library_version');
  });

  it('PDF 可加入工作任务（抽取文本），不可解析 PDF 返回 422', async () => {
    const pdfBytes = readFileSync(new URL('./fixtures/knowledge/chinese-policy.pdf', import.meta.url));
    const pdf = await createFile('制度.pdf', pdfBytes, { mimeType: 'application/pdf' });
    const response = await call(`/v1/library/items/${pdf.id}/task-context`);
    expect(response.status).toBe(200);
    const body = ((await response.json()) as { data: { content: string; truncated: boolean } }).data;
    expect(body.content).toContain('资料名称：制度.pdf');
    expect(body.content).toContain('第四条');
    expect(body.truncated).toBe(false);
    expect(audits.some((event) => event.reason === 'library.file.read' && event.detail?.purpose === 'task-context')).toBe(true);

    // 解析服务满队列时路由映射 429 pdf_parse_busy
    const busySpy = vi.spyOn(pdfTaskTextService, 'extract').mockRejectedValueOnce(new PdfTaskBusyError());
    const busy = await call(`/v1/library/items/${pdf.id}/task-context`);
    busySpy.mockRestore();
    expect(busy.status).toBe(429);
    expect(((await busy.json()) as { error: string }).error).toBe('pdf_parse_busy');

    const broken = await createFile('坏文件.pdf', Buffer.from('%PDF-1.4 not-a-real-pdf'), { mimeType: 'application/pdf' });
    const failed = await call(`/v1/library/items/${broken.id}/task-context`);
    expect(failed.status).toBe(422);
    expect(((await failed.json()) as { error: string }).error).toMatch(/pdf/i);
  });

  it('Office 可加入工作任务与正文搜索（抽取文本），不可解析 Office 返回 422，忙时 429', async () => {
    const docxBytes = makeDocx([
      { text: '资料空间 Office 预览与任务上下文测试文档', style: 'Title' },
      { text: '这是一段足够长的 Word 正文内容，用于验证资料空间能够抽取 Office 文本、支持正文搜索并加入工作任务。', pageBreak: true },
      { text: '第二页内容：结构化预览应当按页切开，便于前端切换页码与比较历史版本。' },
    ]);
    const docx = await createFile('制度说明.docx', docxBytes, {
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const response = await call(`/v1/library/items/${docx.id}/task-context`);
    expect(response.status).toBe(200);
    const body = ((await response.json()) as {
      data: {
        content: string;
        truncated: boolean;
        sourceType?: string;
        pages?: Array<{ pageNo: number; markdown: string; headings: string[] }>;
      };
    }).data;
    expect(body.content).toContain('资料名称：制度说明.docx');
    expect(body.content).toContain('资料空间 Office 预览与任务上下文测试文档');
    expect(body.truncated).toBe(false);
    expect(body.sourceType).toBe('docx');
    expect(body.pages?.map((page) => page.pageNo)).toEqual([1, 2]);
    expect(body.pages?.[0]?.markdown).toContain('资料空间 Office 预览与任务上下文测试文档');
    expect(body.pages?.[1]?.markdown).toContain('第二页内容');

    const search = await call(`/v1/library/content-search?q=${encodeURIComponent('Office 预览')}`);
    expect(search.status).toBe(200);
    const searchBody = ((await search.json()) as { data: { items: Array<{ item: LibraryItemView; snippet: string }>; matched: number } }).data;
    expect(searchBody.matched).toBe(1);
    expect(searchBody.items[0]?.item.id).toBe(docx.id);
    expect(searchBody.items[0]?.snippet).toContain('Office 预览');

    const busySpy = vi.spyOn(officeTaskTextService, 'extractWithPreview').mockRejectedValueOnce(new OfficeTaskTextBusyError());
    const busy = await call(`/v1/library/items/${docx.id}/task-context`);
    busySpy.mockRestore();
    expect(busy.status).toBe(429);
    expect(((await busy.json()) as { error: string }).error).toBe('office_parse_busy');

    const broken = await createFile('损坏文档.docx', Buffer.from('not an office file'), {
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const failed = await call(`/v1/library/items/${broken.id}/task-context`);
    expect(failed.status).toBe(422);
    expect(((await failed.json()) as { error: string }).error).toBe('not_office');
  });
});
