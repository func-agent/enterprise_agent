/**
 * **技能应用级绑定 + 触发规则命中统计**（迁移 0010）的回归用例。
 *
 * 四件事必须成立：
 *  ① `appIds` 存取：空 = 全局可见；非空 = 只对命中的应用可见（`skillVisibleForApp`）；
 *  ② 运行面（目录 / 正文 / 触发规则）都按 `appId` 过滤，且规则命中统计能落库；
 *  ③ 触发规则命中计数只动统计列，编辑规则不会重置统计；
 *  ④ 迁移 0010 自包含、且与 `init()` 的补列定义逐字一致。
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  matchSkillTriggers,
  parseAppIds,
  skillVisibleForApp,
  SqliteMetadataStore,
  type Identity,
  type SkillRecord,
  type SkillTriggerRecord,
} from '../packages/platform-core/src/index.js';
import { skillRoutes } from '../packages/gateway/src/routes/skills.js';
import { appRoutes } from '../packages/gateway/src/routes/apps.js';
import { PolicyEngine } from '../packages/gateway/src/policy/engine.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const identity = (role: string, tenantId = 't-1'): Identity => ({
  tenantId,
  userId: `u-${role}`,
  role,
  deptId: 'dept-general',
  scopes: [],
  sensitivity: 'internal',
  claims: {},
});

const skill = (over: Partial<SkillRecord> = {}): SkillRecord => ({
  id: 'row-1',
  skillId: 'skill-1',
  tenantId: '__platform__',
  scope: 'platform',
  name: '年假核算',
  description: '按工龄计算年假',
  version: 1,
  status: 'published',
  bodyMd: '# 正文',
  allowedTools: [],
  sensitivity: 'internal',
  createdBy: 'u-admin',
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
  ...over,
});

const trigger = (over: Partial<SkillTriggerRecord> = {}): SkillTriggerRecord => ({
  id: 'trg-1',
  tenantId: 't-1',
  skillId: 'skill-1',
  keywords: ['年假'],
  mode: 'body',
  enabled: true,
  createdBy: 'u-admin',
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
  ...over,
});

describe('应用级可见性：纯函数口径', () => {
  it('parseAppIds 容忍数组 / JSON 串 / 逗号串 / 坏数据', () => {
    expect(parseAppIds(['app-a', 'app-a', ' app-b ', ''])).toEqual(['app-a', 'app-b']);
    expect(parseAppIds('["app-a","app-b"]')).toEqual(['app-a', 'app-b']);
    expect(parseAppIds('app-a, app-b')).toEqual(['app-a', 'app-b']);
    expect(parseAppIds('not-json')).toEqual(['not-json']);
    expect(parseAppIds(undefined)).toEqual([]);
    expect(parseAppIds('')).toEqual([]);
  });

  it('未绑定应用（空数组）= 对所有应用可见（兼容既有技能）', () => {
    expect(skillVisibleForApp({ appIds: [] }, 'app-a')).toBe(true);
    expect(skillVisibleForApp({}, undefined)).toBe(true);
  });

  it('绑定后只有命中的应用可见；没有应用上下文时不可见', () => {
    const bound = { appIds: ['app-a'] };
    expect(skillVisibleForApp(bound, 'app-a')).toBe(true);
    expect(skillVisibleForApp(bound, 'app-b')).toBe(false);
    expect(skillVisibleForApp(bound, undefined)).toBe(false);
    expect(skillVisibleForApp(bound, '')).toBe(false);
  });

  it('matchSkillTriggers 回传命中的规则 id（去重）', () => {
    const matched = matchSkillTriggers(
      [
        trigger({ id: 'trg-1', skillId: 'skill-a' }),
        trigger({ id: 'trg-2', skillId: 'skill-a', keywords: ['算'] }),
        trigger({ id: 'trg-3', skillId: 'skill-b', keywords: ['报销'] }),
      ],
      '年假怎么算',
    );
    expect(matched.body).toEqual(['skill-a']);
    expect(matched.triggerIds).toEqual(['trg-1', 'trg-2']);
  });
});

describe('存储层：appIds 存取与命中统计（SQLite）', () => {
  let store: SqliteMetadataStore;
  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });
  afterEach(async () => {
    await store.close();
  });

  it('createSkill 写入 appIds 并能原样读回', async () => {
    await store.createSkill(skill({ appIds: ['app-a', 'app-b'] }));
    expect((await store.getSkill('row-1'))?.appIds).toEqual(['app-a', 'app-b']);
    await store.createSkill(skill({ id: 'row-2', skillId: 'skill-2', appIds: [] }));
    expect((await store.getSkill('row-2'))?.appIds).toEqual([]);
  });

  it('recordSkillTriggerHits 自增计数并写 lastHitAt（不改 updatedAt）', async () => {
    await store.upsertSkillTrigger(trigger());
    expect(await store.recordSkillTriggerHits(['trg-1', 'trg-1', 'trg-missing'], '2026-12-21T01:00:00.000Z')).toBe(1);
    expect(await store.recordSkillTriggerHits(['trg-1'], '2026-12-21T02:00:00.000Z')).toBe(1);
    const [row] = await store.listSkillTriggers({ tenantId: 't-1' });
    expect(row?.hitCount).toBe(2);
    expect(row?.lastHitAt).toBe('2026-12-21T02:00:00.000Z');
    expect(row?.updatedAt).toBe('2026-12-21T00:00:00.000Z');
  });

  it('空 id 列表不写任何东西', async () => {
    await store.upsertSkillTrigger(trigger());
    expect(await store.recordSkillTriggerHits([], '2026-12-21T01:00:00.000Z')).toBe(0);
    const [row] = await store.listSkillTriggers({ tenantId: 't-1' });
    expect(row?.hitCount).toBe(0);
    expect(row?.lastHitAt).toBeUndefined();
  });
});

describe('迁移 0010：自包含且与 init() 补列逐字一致', () => {
  it('SQLite 迁移脚本的每条 ADD COLUMN 都在 init() 里有一模一样的补列', async () => {
    const sqlite = await import('../packages/platform-core/src/store/migrations/0010_skill_app_and_trigger_stats/sqlite.js');
    const metadata = await readFile(resolve(ROOT, 'packages/platform-core/src/store/metadata.ts'), 'utf8');
    const postgres = await import('../packages/platform-core/src/store/migrations/0010_skill_app_and_trigger_stats/postgres.js');
    const pg = await readFile(resolve(ROOT, 'packages/platform-core/src/store/pg.ts'), 'utf8');
    const parse = (sql: string): { table: string; column: string; type: string }[] =>
      sql
        .split(';')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('ALTER TABLE'))
        .map((line) => {
          const m = /^ALTER TABLE\s+(\w+)\s+ADD COLUMN(?:\s+IF NOT EXISTS)?\s+(\w+)\s+(.+)$/.exec(line);
          if (!m) throw new Error(`无法解析：${line}`);
          return { table: m[1]!, column: m[2]!, type: m[3]!.trim() };
        });
    const sqliteCols = parse(sqlite.SQL);
    const pgCols = parse(postgres.SQL);
    expect(sqliteCols).toEqual([
      { table: 'skills', column: 'app_ids', type: "TEXT NOT NULL DEFAULT '[]'" },
      { table: 'skill_triggers', column: 'hit_count', type: 'INTEGER NOT NULL DEFAULT 0' },
      { table: 'skill_triggers', column: 'last_hit_at', type: 'TEXT' },
    ]);
    expect(pgCols.map((c) => `${c.table}.${c.column}`)).toEqual(sqliteCols.map((c) => `${c.table}.${c.column}`));
    // 源码里类型字符串可能用单引号或双引号（含单引号的值只能用双引号），两种都认。
    const quoted = (value: string): string[] => [`'${value}'`, `"${value}"`];
    for (const col of sqliteCols) {
      const forms = quoted(col.type).map(
        (type) => `this.addColumnIfMissing('${col.table}', '${col.column}', ${type})`,
      );
      expect(forms.some((line) => metadata.includes(line))).toBe(true);
    }
    for (const col of pgCols) {
      const forms = quoted(col.type).map(
        (type) => `await addColumn('${col.table}', '${col.column}', ${type})`,
      );
      expect(forms.some((line) => pg.includes(line))).toBe(true);
    }
  });

  it('迁移目录内的文件不 import 迁移目录之外的模块（自包含）', async () => {
    for (const name of ['sqlite.ts', 'postgres.ts', 'index.ts']) {
      const source = await readFile(
        resolve(ROOT, 'packages/platform-core/src/store/migrations/0010_skill_app_and_trigger_stats', name),
        'utf8',
      );
      expect(source).not.toMatch(/from '\.\.\/\.\.\//);
      expect(source).not.toMatch(/from '@eap\//);
    }
  });
});

describe('技能网关接口：应用级绑定与命中统计', () => {
  let store: SqliteMetadataStore;
  let server: import('node:http').Server;
  let baseUrl: string;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    const ctx = {
      store,
      policy: new PolicyEngine(),
      audit: { record: async () => undefined, list: async () => [], reconstruct: async () => ({ events: [], traces: [] }) },
      mcp: { allTools: async () => [] },
    };
    const identities: Record<string, Identity> = {
      platform: identity('platform-admin'),
      admin: identity('admin'),
      employee: identity('employee'),
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const found = identities[String(req.headers['x-test-user'])];
      if (found) (req as express.Request & { identity?: Identity }).identity = found;
      next();
    });
    app.use(skillRoutes(ctx as never));
    app.use(appRoutes(ctx as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  const call = (path: string, user: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-test-user': user, ...(init.headers ?? {}) },
    });

  const createPublished = async (name: string, appIds?: string[]): Promise<{ id: string; skillId: string }> => {
    const created = await call('/v1/skills', 'platform', {
      method: 'POST',
      body: JSON.stringify({ name, description: `${name} 描述`, bodyMd: '# 正文', ...(appIds ? { appIds } : {}) }),
    });
    expect(created.status).toBe(201);
    const { data } = (await created.json()) as { data: { id: string; skillId: string; appIds: string[] } };
    expect(data.appIds).toEqual(appIds ?? []);
    await call(`/v1/skills/${data.id}/publish`, 'platform', { method: 'POST' });
    return data;
  };

  it('管理面应用 CRUD：读允许 admin，写仅平台管理员；校验/冲突/更新与审计', async () => {
    // 非管理员不能读管理面
    expect((await call('/v1/admin/apps', 'employee')).status).toBe(403);
    // admin 可读不可写
    const listAsAdmin = await call('/v1/admin/apps', 'admin');
    expect(listAsAdmin.status).toBe(200);
    expect((await listAsAdmin.json()).data).toEqual([]);
    expect((await call('/v1/admin/apps', 'admin', {
      method: 'POST', body: JSON.stringify({ name: '越权应用' }),
    })).status).toBe(403);

    // 平台管理员创建（留空 ID 自动生成）
    const created = await call('/v1/admin/apps', 'platform', {
      method: 'POST',
      body: JSON.stringify({ name: '法务应用', qpsLimit: 10, perRequestTokenLimit: 16000, monthlyBudgetUsd: 20 }),
    });
    expect(created.status).toBe(201);
    const app = ((await created.json()) as { data: { id: string; name: string; enabled: boolean; qpsLimit: number } }).data;
    expect(app.id).toMatch(/^app-[0-9a-f]{8}$/);
    expect(app).toMatchObject({ name: '法务应用', enabled: true, qpsLimit: 10 });

    // 显式 ID：重复 409，非法 ID / 越界数值 400
    expect((await call('/v1/admin/apps', 'platform', {
      method: 'POST', body: JSON.stringify({ id: 'app-legal', name: '法务应用' }),
    })).status).toBe(201);
    expect((await call('/v1/admin/apps', 'platform', {
      method: 'POST', body: JSON.stringify({ id: 'app-legal', name: '重复' }),
    })).status).toBe(409);
    expect((await call('/v1/admin/apps', 'platform', {
      method: 'POST', body: JSON.stringify({ id: 'Bad ID!', name: '非法' }),
    })).status).toBe(400);
    expect((await call('/v1/admin/apps', 'platform', {
      method: 'POST', body: JSON.stringify({ name: '越界', qpsLimit: -1 }),
    })).status).toBe(400);

    // 更新：改名 + 停用 + 配额；停用后 /v1/apps 不再返回
    const updated = await call('/v1/admin/apps/app-legal', 'platform', {
      method: 'PUT',
      body: JSON.stringify({ name: '法务应用（停用）', qpsLimit: 5, perRequestTokenLimit: 8000, monthlyBudgetUsd: 10, enabled: false }),
    });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { data: { name: string; enabled: boolean; qpsLimit: number } }).data)
      .toMatchObject({ name: '法务应用（停用）', enabled: false, qpsLimit: 5 });
    const visible = (await (await call('/v1/apps', 'employee')).json()) as { data: Array<{ id: string }> };
    expect(visible.data.map((item) => item.id)).not.toContain('app-legal');
    expect((await call('/v1/admin/apps/app-missing', 'platform', {
      method: 'PUT', body: JSON.stringify({ name: 'x' }),
    })).status).toBe(404);
  });

  it('删除应用：先做引用检查，被引用 409 并返回引用统计；无引用可删且写审计', async () => {
    // 权限 / 不存在
    await store.upsertApplication({ id: 'app-del-ok', tenantId: 't-1', name: '可删应用', qpsLimit: 10, perRequestTokenLimit: 8000, monthlyBudgetUsd: 10, enabled: true });
    await store.upsertApplication({ id: 'app-del-skill', tenantId: 't-1', name: '被技能引用的应用', qpsLimit: 10, perRequestTokenLimit: 8000, monthlyBudgetUsd: 10, enabled: true });
    await store.upsertApplication({ id: 'app-del-trigger', tenantId: 't-1', name: '被触发器引用的应用', qpsLimit: 10, perRequestTokenLimit: 8000, monthlyBudgetUsd: 10, enabled: true });
    expect((await call('/v1/admin/apps/app-del-ok', 'employee', { method: 'DELETE' })).status).toBe(403);
    expect((await call('/v1/admin/apps/app-del-ok', 'admin', { method: 'DELETE' })).status).toBe(403);
    expect((await call('/v1/admin/apps/app-missing', 'platform', { method: 'DELETE' })).status).toBe(404);

    // 被技能引用 ⇒ 409 + references.skills = 1，应用仍存在
    await createPublished('删除检查技能', ['app-del-skill']);
    const blockedBySkill = await call('/v1/admin/apps/app-del-skill', 'platform', { method: 'DELETE' });
    expect(blockedBySkill.status).toBe(409);
    const skillBody = (await blockedBySkill.json()) as { error: string; message: string; references: Record<string, number> };
    expect(skillBody.error).toBe('app_in_use');
    expect(skillBody.message).toContain('停用');
    expect(skillBody.references).toMatchObject({ skills: 1, triggers: 0, workflowRuns: 0, sessions: 0 });
    expect((await store.listApplications('t-1')).some((app) => app.id === 'app-del-skill')).toBe(true);

    // 被触发器 config.appId 引用 ⇒ 409 + references.triggers = 1
    await store.upsertWorkflow({
      id: 'wf-del-check', tenantId: 't-1', ownerId: 'u-admin', name: '删除检查工作流', description: '',
      visibility: 'private', currentDraftVersion: 1,
      createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z',
    });
    expect(await store.upsertWorkflowTrigger({
      id: 'trigger-del-check', tenantId: 't-1', workflowId: 'wf-del-check', kind: 'schedule', enabled: true,
      config: { appId: 'app-del-trigger', cron: '0 0 * * *' },
      createdBy: 'u-admin', createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z',
    })).toBe(true);
    const blockedByTrigger = await call('/v1/admin/apps/app-del-trigger', 'platform', { method: 'DELETE' });
    expect(blockedByTrigger.status).toBe(409);
    expect(((await blockedByTrigger.json()) as { references: Record<string, number> }).references)
      .toMatchObject({ triggers: 1, workflowRuns: 0, sessions: 0 });

    // 无引用 ⇒ 200 删除成功；列表里不再出现；再删 404
    const removed = await call('/v1/admin/apps/app-del-ok', 'platform', { method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect(((await removed.json()) as { data: { id: string; deleted: boolean } }).data).toEqual({ id: 'app-del-ok', deleted: true });
    expect((await store.listApplications('t-1')).some((app) => app.id === 'app-del-ok')).toBe(false);
    expect((await call('/v1/admin/apps/app-del-ok', 'platform', { method: 'DELETE' })).status).toBe(404);
  });

  it('GET /v1/apps：只返回本租户启用中的应用（应用上下文选择器的数据源）', async () => {
    await store.upsertApplication({ id: 'app-finance', tenantId: 't-1', name: '财务应用', qpsLimit: 20, perRequestTokenLimit: 32000, monthlyBudgetUsd: 50, enabled: true });
    await store.upsertApplication({ id: 'app-disabled', tenantId: 't-1', name: '停用应用', qpsLimit: 20, perRequestTokenLimit: 32000, monthlyBudgetUsd: 50, enabled: false });
    await store.upsertApplication({ id: 'app-other', tenantId: 't-2', name: '别的租户', qpsLimit: 20, perRequestTokenLimit: 32000, monthlyBudgetUsd: 50, enabled: true });
    const res = await call('/v1/apps', 'employee');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ id: string; name: string }> };
    expect(body.data).toEqual([{ id: 'app-finance', name: '财务应用' }]);
  });

  it('绑定了应用的技能：目录/正文只对命中的应用可见', async () => {
    const bound = await createPublished('报销助手', ['app-finance']);
    await createPublished('通用助手');

    const finance = (await (await call('/v1/skills/catalog?appId=app-finance', 'employee')).json()) as {
      data: { name: string; appIds: string[]; status: string }[];
      prompt: string;
    };
    expect(finance.data.map((entry) => entry.name).sort()).toEqual(['报销助手', '通用助手']);
    expect(finance.data.find((entry) => entry.name === '报销助手')?.appIds).toEqual(['app-finance']);
    expect(finance.data[0]?.status).toBe('published');

    const hr = (await (await call('/v1/skills/catalog?appId=app-hr', 'employee')).json()) as {
      data: { name: string }[];
      prompt: string;
    };
    expect(hr.data.map((entry) => entry.name)).toEqual(['通用助手']);
    expect(hr.prompt).not.toContain('报销助手');

    // 没有应用上下文 ⇒ 绑定技能不可见
    const noApp = (await (await call('/v1/skills/catalog', 'employee')).json()) as { data: { name: string }[] };
    expect(noApp.data.map((entry) => entry.name)).toEqual(['通用助手']);

    // 正文同口径：错应用 404，命中应用 200
    expect((await call(`/v1/skills/${bound.id}/content?appId=app-hr`, 'employee')).status).toBe(404);
    expect((await call(`/v1/skills/${bound.id}/content`, 'employee')).status).toBe(404);
    expect((await call(`/v1/skills/${bound.id}/content?appId=app-finance`, 'employee')).status).toBe(200);
  });

  it('更新技能可以改应用绑定（已发布 ⇒ 新版本继承/覆盖 appIds）', async () => {
    const created = await createPublished('合同初审', ['app-legal']);
    const updated = await call(`/v1/skills/${created.id}`, 'platform', {
      method: 'PUT',
      body: JSON.stringify({ appIds: ['app-legal', 'app-ops'] }),
    });
    expect(updated.status).toBe(200);
    const { data } = (await updated.json()) as { data: { id: string; appIds: string[]; status: string } };
    expect(data.appIds).toEqual(['app-legal', 'app-ops']);
    expect(data.status).toBe('draft');
  });

  it('触发规则按 appId 过滤；命中上报只记本租户规则并累计计数', async () => {
    const bound = await createPublished('报销助手', ['app-finance']);
    const open = await createPublished('年假助手');
    const mk = (skillId: string, keywords: string[]) =>
      call('/v1/admin/skill-triggers', 'platform', {
        method: 'POST',
        body: JSON.stringify({ skillId, keywords, mode: 'body' }),
      });
    const t1 = (await (await mk(bound.id, ['报销'])).json()) as { data: { id: string; skillId: string } };
    const t2 = (await (await mk(open.id, ['年假'])).json()) as { data: { id: string; skillId: string } };

    // 规则的 skillId 存的是技能行 id（与运行面取正文 / 推荐项 id 一致）
    expect(t1.data.skillId).toBe(bound.id);
    const finance = (await (await call('/v1/skills/triggers?appId=app-finance', 'employee')).json()) as {
      data: { id: string; hitCount: number; lastHitAt: string | null }[];
    };
    expect(finance.data.map((row) => row.id).sort()).toEqual([t1.data.id, t2.data.id].sort());
    expect(finance.data[0]?.hitCount).toBe(0);
    expect(finance.data[0]?.lastHitAt).toBeNull();

    const hr = (await (await call('/v1/skills/triggers?appId=app-hr', 'employee')).json()) as {
      data: { id: string }[];
    };
    expect(hr.data.map((row) => row.id)).toEqual([t2.data.id]);

    const hit = await call('/v1/skills/triggers/hits', 'employee', {
      method: 'POST',
      body: JSON.stringify({ triggerIds: [t2.data.id, t2.data.id, 'trg-not-mine'] }),
    });
    expect(hit.status).toBe(200);
    expect(((await hit.json()) as { data: { recorded: number } }).data.recorded).toBe(1);

    const admin = (await (await call('/v1/admin/skill-triggers', 'platform')).json()) as {
      data: { id: string; hitCount: number; lastHitAt: string | null }[];
    };
    const updated = admin.data.find((row) => row.id === t2.data.id);
    expect(updated?.hitCount).toBe(1);
    expect(updated?.lastHitAt).toBeTruthy();

    // 编辑规则不重置命中统计
    const put = await call(`/v1/admin/skill-triggers/${t2.data.id}`, 'platform', {
      method: 'PUT',
      body: JSON.stringify({ skillId: open.id, keywords: ['年假', '休假'], mode: 'recommend' }),
    });
    expect(put.status).toBe(200);
    const putView = (await put.json()) as { data: { hitCount: number; lastHitAt: string | null } };
    expect(putView.data.hitCount).toBe(1);
    expect(putView.data.lastHitAt).toBeTruthy();
  });
});
