/**
 * **技能（Skills）** 的回归用例。
 *
 * 对应实现：
 *  · `packages/platform-core/src/store/skill.ts` —— SKILL.md 解析/渲染 + `<skills-system>` 目录段
 *  · `packages/platform-core/src/store/{metadata,pg}.ts` —— 技能读写（草稿/发布/归档 + 可见性）
 *  · `packages/gateway/src/routes/skills.ts` —— 管理面（仅平台管理员）+ 运行面（目录与正文）
 *  · `packages/agent-core/src/runtime.ts` —— 只做显示：目录进系统提示，正文取不到
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SqliteMetadataStore,
  parseAllowedTools,
  parseSkillDocument,
  renderSkillDocument,
  renderSkillsSystemPrompt,
  type Identity,
  type SkillRecord,
} from '../packages/platform-core/src/index.js';
import { skillRoutes } from '../packages/gateway/src/routes/skills.js';
import { PolicyEngine } from '../packages/gateway/src/policy/engine.js';

const identity = (role: string, tenantId = 't-1'): Identity => ({
  tenantId,
  userId: `u-${role}`,
  role,
  deptId: 'dept-general',
  scopes: [],
  sensitivity: 'internal',
  claims: {},
});

// ── SKILL.md 解析 / 渲染 ─────────────────────────────────────────

describe('SKILL.md 解析与渲染（对齐官方 AgentScope 格式）', () => {
  it('解析 frontmatter + 正文', () => {
    const doc = [
      '---',
      'name: 年假核算',
      'description: 按工龄计算年假余额并给出结转口径',
      'allowed-tools: knowledge.search, llm.chat',
      '---',
      '',
      '# 年假核算',
      '',
      '1. 先查制度',
    ].join('\n');
    const { frontmatter, bodyMd } = parseSkillDocument(doc);
    expect(frontmatter.name).toBe('年假核算');
    expect(frontmatter.description).toBe('按工龄计算年假余额并给出结转口径');
    expect(parseAllowedTools(frontmatter['allowed-tools'])).toEqual(['knowledge.search', 'llm.chat']);
    expect(bodyMd).toContain('# 年假核算');
    expect(bodyMd).not.toContain('name: 年假核算');
  });

  it('没有 frontmatter 时正文原样保留', () => {
    const { frontmatter, bodyMd } = parseSkillDocument('# 直接是正文\n');
    expect(frontmatter).toEqual({});
    expect(bodyMd).toContain('直接是正文');
  });

  it('渲染出的 SKILL.md 能被自己解析回来（往返一致）', () => {
    const rendered = renderSkillDocument({
      name: '合同初审',
      description: '按清单逐条核对合同条款',
      bodyMd: '## 步骤\n1. 读附件',
      allowedTools: ['knowledge.search'],
    });
    const { frontmatter, bodyMd } = parseSkillDocument(rendered);
    expect(frontmatter.name).toBe('合同初审');
    expect(frontmatter.description).toBe('按清单逐条核对合同条款');
    expect(parseAllowedTools(frontmatter['allowed-tools'])).toEqual(['knowledge.search']);
    expect(bodyMd.trim()).toContain('## 步骤');
  });
});

// ── 目录段（与官方 getSkillsPrompt() 同构）─────────────────────────

describe('技能目录段与官方 AgentScope 同构', () => {
  it('包含官方同样的说明与结构，location 用技能 ID@版本（不暴露服务器路径）', () => {
    const prompt = renderSkillsSystemPrompt([
      {
        id: 'row-1',
        skillId: 'skill-1',
        name: '年假核算',
        description: '按工龄计算年假',
        version: 3,
        scope: 'platform',
        allowedTools: [],
      },
    ]);
    expect(prompt).toContain('<skills-system>');
    expect(prompt).toContain('</skills-system>');
    expect(prompt).toContain('**Skill names are NOT callable functions.**');
    expect(prompt).toContain('<name>年假核算</name>');
    expect(prompt).toContain('<description>按工龄计算年假</description>');
    expect(prompt).toContain('<location>skill-1@v3</location>');
    // 不暴露服务器路径（官方 location 是文件系统路径，这里是 技能ID@版本）
    expect(prompt).not.toMatch(/\/skills\//);
    expect(prompt).not.toContain('/home/');
  });

  it('空目录返回空串（不注入空段）', () => {
    expect(renderSkillsSystemPrompt([])).toBe('');
  });
});

// ── 运行时注入（只做显示）────────────────────────────────────────

describe('对话系统提示：技能目录只做显示', () => {
  it('目录段接在基础提示之后，且不改动基础提示', async () => {
    const { buildAgentSystemContent } = await import('../packages/agent-core/src/runtime.js');
    const base = buildAgentSystemContent({ evidenceEnabled: false });
    const withSkills = buildAgentSystemContent({
      evidenceEnabled: false,
      skillPrompt: renderSkillsSystemPrompt([
        {
          id: 'row-1',
          skillId: 'skill-1',
          name: '年假核算',
          description: '按工龄计算年假',
          version: 1,
          scope: 'platform',
          allowedTools: [],
        },
      ]),
    });
    expect(withSkills.startsWith(base)).toBe(true);
    expect(withSkills).toContain('<skills-system>');
    expect(withSkills).toContain('<name>年假核算</name>');
    // 没有技能时**不注入空段**
    expect(buildAgentSystemContent({ evidenceEnabled: false, skillPrompt: '' })).toBe(base);
  });

  it('用户显式 @ 的技能：正文段接在目录段之后（`<skills-active>`）', async () => {
    const { buildAgentSystemContent, renderActiveSkillsPrompt } = await import('../packages/agent-core/src/runtime.js');
    const active = renderActiveSkillsPrompt([
      { name: 'hr-leave-calculator', description: '按工龄算年假', bodyMd: '## 适用范围\n入职满 1 年 …' },
    ]);
    expect(active).toContain('<skills-active>');
    expect(active).toContain('<skill name="hr-leave-calculator">');
    // 正文**确实**进来了（这才叫「激活」）
    expect(active).toContain('入职满 1 年');
    // 没选技能时不注入空段
    expect(renderActiveSkillsPrompt([])).toBe('');

    const full = buildAgentSystemContent({ evidenceEnabled: false, activeSkillPrompt: active });
    expect(full).toContain('<skills-active>');
    // 与目录段并存时，激活段在目录段之后
    const both = buildAgentSystemContent({
      evidenceEnabled: false,
      skillPrompt: '<skills-system>目录</skills-system>',
      activeSkillPrompt: active,
    });
    expect(both.indexOf('<skills-system>')).toBeLessThan(both.indexOf('<skills-active>'));
  });
});

// ── 存储层 ───────────────────────────────────────────────────────

describe('技能存储：版本、发布与可见性', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
  });

  const make = (over: Partial<SkillRecord> = {}): SkillRecord => ({
    id: `row-${over.version ?? 1}`,
    skillId: 'skill-1',
    tenantId: '__platform__',
    scope: 'platform',
    name: '年假核算',
    description: '按工龄计算年假',
    version: 1,
    status: 'draft',
    bodyMd: '# 正文',
    allowedTools: ['knowledge.search'],
    sensitivity: 'internal',
    createdBy: 'u-admin',
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
    ...over,
  });

  it('发布后同技能的旧版本自动归档（同一技能同时只有一个 published）', async () => {
    await store.createSkill(make({ id: 'row-1', version: 1 }));
    await store.publishSkill('row-1', 'u-admin', '2026-12-17T01:00:00.000Z');
    await store.createSkill(make({ id: 'row-2', version: 2, status: 'draft' }));
    await store.publishSkill('row-2', 'u-admin', '2026-12-17T02:00:00.000Z');

    const published = await store.listSkills({ visibility: 'all', status: 'published' });
    expect(published.map((row) => row.id)).toEqual(['row-2']);
    const versions = await store.listSkillVersions('skill-1');
    expect(versions.find((row) => row.id === 'row-1')?.status).toBe('archived');
  });

  it('可见性：平台级人人可见；租户级只本租户可见', async () => {
    await store.createSkill(make({ id: 'row-p', scope: 'platform', tenantId: '__platform__' }));
    await store.createSkill(make({ id: 'row-t1', scope: 'tenant', tenantId: 't-1' }));
    await store.createSkill(make({ id: 'row-t2', scope: 'tenant', tenantId: 't-2' }));

    const forT1 = await store.listSkills({ visibility: 'tenant', tenantId: 't-1' });
    const ids = forT1.map((row) => row.id);
    expect(ids).toContain('row-p');
    expect(ids).toContain('row-t1');
    expect(ids).not.toContain('row-t2');
  });

  it('删除与归档', async () => {
    await store.createSkill(make({ id: 'row-1' }));
    expect(await store.archiveSkill('row-1', '2026-12-17T03:00:00.000Z')).toBe(true);
    expect(await store.deleteSkill('row-1')).toBe(true);
    expect(await store.getSkill('row-1')).toBeUndefined();
  });
});

// ── PostgreSQL 端（同构，且覆盖**多条件占位符**）────────────────────

describe('技能存储 · PostgreSQL 端', () => {
  const pgUrl = process.env.WORKFLOW_TEST_POSTGRES_URL;
  const dbName = 'eap_skill_test';

  it.skipIf(!pgUrl)('多条件过滤（可见性 + 状态 + 关键词）在 PG 上正确', async () => {
    const { Client } = await import('pg');
    const { PgMetadataStore } = await import('../packages/platform-core/src/store/pg.js');
    // postgres:// 不是 WHATWG URL 能解析的 scheme ⇒ 直接按路径换库名
    const adminUrl = pgUrl!.replace(/\/[^/]*$/, '/postgres');
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    const store = new PgMetadataStore(pgUrl!.replace(/\/[^/]*$/, `/${dbName}`));
    try {
      await store.init();
      const now = new Date().toISOString();
      await store.createSkill({
        id: 'pg-1', skillId: 'pg-skill-1', tenantId: '__platform__', scope: 'platform',
        name: 'PG 技能', description: '用于 PG 端断言', version: 1, status: 'published',
        bodyMd: '# 正文', allowedTools: [], sensitivity: 'internal',
        createdBy: 'u-admin', createdAt: now, updatedAt: now,
      });
      await store.createSkill({
        id: 'pg-2', skillId: 'pg-skill-2', tenantId: 't-1', scope: 'tenant',
        name: 'PG 草稿', description: '不该被普通用户看到', version: 1, status: 'draft',
        bodyMd: '# 正文', allowedTools: [], sensitivity: 'internal',
        createdBy: 'u-admin', createdAt: now, updatedAt: now,
      });

      // 多条件同时命中（PG 占位符必须按入参顺序递增）
      const visible = await store.listSkills({
        visibility: 'tenant', tenantId: 't-1', status: 'published', q: 'PG',
      });
      expect(visible.map((row) => row.id)).toEqual(['pg-1']);

      const drafts = await store.listSkills({ visibility: 'all', status: 'draft' });
      expect(drafts.map((row) => row.id)).toEqual(['pg-2']);

      const byId = await store.listSkills({ visibility: 'all', skillId: 'pg-skill-1' });
      expect(byId.map((row) => row.id)).toEqual(['pg-1']);
    } finally {
      await store.close();
    }
    // 并行跑全量时「建库 + 全量 init() 迁移」在 20s 默认超时下会偶发超时，显式放宽。
  }, 60_000);
});

// ── 网关路由 ─────────────────────────────────────────────────────

describe('技能网关接口', () => {
  let store: SqliteMetadataStore;
  let server: ReturnType<typeof express> extends never ? never : import('node:http').Server;
  let baseUrl: string;
  let audits: { reason?: string; status?: string }[];

  const identities: Record<string, Identity> = {
    platform: identity('platform-admin'),
    admin: identity('admin'),
    employee: identity('employee'),
  };

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    audits = [];
    const ctx = {
      store,
      policy: new PolicyEngine(),
      audit: {
        record: async (event: { kind: string; status?: string; reason?: string }) => {
          audits.push(event);
        },
        list: async () => [],
        reconstruct: async () => ({ events: [], traces: [] }),
      },
      mcp: { allTools: async () => [{ name: 'knowledge.search', serverId: 'knowledge' }] },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const found = identities[String(req.headers['x-test-user'])];
      if (found) (req as express.Request & { identity?: Identity }).identity = found;
      next();
    });
    app.use(skillRoutes(ctx as never));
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

  it('只有平台管理员能创建技能；租户管理员 403', async () => {
    const body = JSON.stringify({ name: '年假核算', description: '按工龄计算年假', bodyMd: '# 正文' });
    const created = await call('/v1/skills', 'platform', { method: 'POST', body });
    expect(created.status).toBe(201);
    const denied = await call('/v1/skills', 'admin', { method: 'POST', body });
    expect(denied.status).toBe(403);
    expect(audits.some((event) => event.reason === 'skill.created')).toBe(true);
  });

  it('发布后目录（catalog）才可见，且目录段与官方同构', async () => {
    const created = await call('/v1/skills', 'platform', {
      method: 'POST',
      body: JSON.stringify({ name: '年假核算', description: '按工龄计算年假', bodyMd: '# 正文' }),
    });
    const { data } = (await created.json()) as { data: { id: string } };

    // 未发布 ⇒ 目录里没有
    const before = (await (await call('/v1/skills/catalog', 'employee')).json()) as {
      data: unknown[];
      prompt: string;
    };
    expect(before.data).toHaveLength(0);
    expect(before.prompt).toBe('');

    await call(`/v1/skills/${data.id}/publish`, 'platform', { method: 'POST' });
    const after = (await (await call('/v1/skills/catalog', 'employee')).json()) as {
      data: { name: string }[];
      prompt: string;
    };
    expect(after.data.map((entry) => entry.name)).toEqual(['年假核算']);
    expect(after.prompt).toContain('<skills-system>');
    expect(after.prompt).toContain('**Skill names are NOT callable functions.**');
  });

  it('正文只对已发布且可见的技能开放，并留审计', async () => {
    const created = await call('/v1/skills', 'platform', {
      method: 'POST',
      body: JSON.stringify({ name: '合同初审', description: '逐条核对条款', bodyMd: '# 步骤' }),
    });
    const { data } = (await created.json()) as { data: { id: string } };

    const draft = await call(`/v1/skills/${data.id}/content`, 'employee');
    expect(draft.status).toBe(404);

    await call(`/v1/skills/${data.id}/publish`, 'platform', { method: 'POST' });
    const published = await call(`/v1/skills/${data.id}/content`, 'employee');
    expect(published.status).toBe(200);
    const payload = (await published.json()) as { data: { document: string; bodyMd: string } };
    expect(payload.data.bodyMd).toContain('# 步骤');
    expect(payload.data.document).toContain('name: 合同初审');
    expect(audits.some((event) => event.reason === 'skill.read')).toBe(true);
  });

  it('普通用户只读得到**已发布**的技能（草稿不可见）；平台管理员能读到全部（含草稿）', async () => {
    const created = await call('/v1/skills', 'platform', {
      method: 'POST',
      body: JSON.stringify({ name: '可见性技能', description: '验证读权限', bodyMd: '# 正文' }),
    });
    const { data } = (await created.json()) as { data: { id: string } };

    // 草稿态：普通用户看不到，平台管理员看得到
    const asEmployee = (await (await call('/v1/skills', 'employee')).json()) as { data: { id: string }[] };
    expect(asEmployee.data.map((entry) => entry.id)).not.toContain(data.id);
    const asAdmin = (await (await call('/v1/skills', 'platform')).json()) as { data: { id: string }[] };
    expect(asAdmin.data.map((entry) => entry.id)).toContain(data.id);

    // 发布后：普通用户看得到
    await call(`/v1/skills/${data.id}/publish`, 'platform', { method: 'POST' });
    const afterPublish = (await (await call('/v1/skills', 'employee')).json()) as { data: { id: string }[] };
    expect(afterPublish.data.map((entry) => entry.id)).toContain(data.id);

    // 清理：删除这条技能
    await call(`/v1/skills/${data.id}`, 'platform', { method: 'DELETE' });
  });

  it('普通用户能读**已发布**技能详情；草稿详情对普通用户 404', async () => {
    const created = await call('/v1/skills', 'platform', {
      method: 'POST',
      body: JSON.stringify({ name: '详情可见性技能', description: '验证详情读取权限', bodyMd: '# 正文详情' }),
    });
    const { data } = (await created.json()) as { data: { id: string } };

    // 草稿态：普通用户读不到
    const draftAsEmployee = await call(`/v1/skills/${data.id}`, 'employee');
    expect(draftAsEmployee.status).toBe(404);
    // 平台管理员读得到（含草稿）
    const draftAsAdmin = await call(`/v1/skills/${data.id}`, 'platform');
    expect(draftAsAdmin.status).toBe(200);

    // 发布后：普通用户能读到详情（含正文）
    await call(`/v1/skills/${data.id}/publish`, 'platform', { method: 'POST' });
    const published = await call(`/v1/skills/${data.id}`, 'employee');
    expect(published.status).toBe(200);
    const payload = (await published.json()) as { data: { bodyMd: string } };
    expect(payload.data.bodyMd).toContain('# 正文详情');

    await call(`/v1/skills/${data.id}`, 'platform', { method: 'DELETE' });
  });

  it('工具白名单只接受真实存在的工具', async () => {
    const bad = await call('/v1/skills', 'platform', {
      method: 'POST',
      body: JSON.stringify({
        name: '坏白名单',
        description: '引用了不存在的工具',
        bodyMd: 'x',
        allowedTools: ['not.exists'],
      }),
    });
    expect(bad.status).toBe(400);

    const good = await call('/v1/skills', 'platform', {
      method: 'POST',
      body: JSON.stringify({
        name: '好白名单',
        description: '引用真实工具',
        bodyMd: 'x',
        allowedTools: ['knowledge.search'],
      }),
    });
    expect(good.status).toBe(201);
  });
});
