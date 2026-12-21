/**
 * `skill.read` 工具（模型自动取做法卡正文）的契约测试。
 *
 * 这条工具**默认不注册**（`AGENT_SKILL_AUTO_INVOKE=false` 时不进工具目录），
 * 但一旦注册，它的可见性口径必须与网关运行面完全一致：
 * **已发布** 且（**平台级** 或 **本租户**）。
 */
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function makeStore() {
  const { SqliteMetadataStore } = await import('@eap/platform-core');
  const store = new SqliteMetadataStore(':memory:');
  await store.init();
  return store;
}

const CTX = {
  tenant_id: 't-1',
  user_id: 'u-1',
  role: 'employee',
  dept_id: 'dept-general',
  sensitivity: 'internal',
};

async function seedSkill(store: any, overrides: Record<string, unknown> = {}) {
  const record = {
    id: 'skill-1',
    skillId: 'skill-1',
    name: 'hr-leave-calculator',
    description: '按工龄计算年假',
    bodyMd: '## 适用范围\n入职满 1 年按阶梯表计算。',
    version: 1,
    status: 'published',
    scope: 'platform',
    tenantId: '__platform__',
    allowedTools: [],
    sensitivity: 'internal',
    createdBy: 'admin',
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    publishedAt: '2026-12-18T00:00:00.000Z',
    publishedBy: 'admin',
    ...overrides,
  };
  await store.createSkill(record);
  return record;
}

describe('skill.read 工具（模型自动取做法卡正文）', () => {
  it('已发布的平台级技能：能取到正文，且工具是只读、不需确认', async () => {
    const { createSkillTools } = await import('../packages/mcp-hub/src/servers/skills.js');
    const store = await makeStore();
    await seedSkill(store);
    const tool = createSkillTools(store).find((t) => t.name === 'skill.read')!;
    expect(tool).toBeTruthy();
    expect(tool.meta?.readOnly).toBe(true);
    expect(tool.meta?.requiresConfirmation).toBe(false);

    const out = await tool.handler({ name: 'hr-leave-calculator', __ctx: CTX });
    expect(out.isError).toBeFalsy();
    const text = out.content.map((item: any) => item.text).join('\n');
    expect(text).toContain('hr-leave-calculator');
    // 正文**确实**回来了（这正是「自动取」的意义）
    expect(text).toContain('入职满 1 年按阶梯表计算');
    await store.close();
  });

  it('未发布 / 别的租户：取不到（不得泄露存在性）', async () => {
    const { createSkillTools } = await import('../packages/mcp-hub/src/servers/skills.js');
    const store = await makeStore();
    await seedSkill(store, { status: 'draft' });
    await seedSkill(store, {
      id: 'skill-2',
      skillId: 'skill-2',
      name: 'other-tenant-skill',
      scope: 'tenant',
      tenantId: 't-other',
    });
    const tool = createSkillTools(store).find((t) => t.name === 'skill.read')!;

    const draft = await tool.handler({ name: 'hr-leave-calculator', __ctx: CTX });
    expect(draft.isError).toBe(true);
    const other = await tool.handler({ name: 'other-tenant-skill', __ctx: CTX });
    expect(other.isError).toBe(true);
    await store.close();
  });

  it('不给名字就拒绝', async () => {
    const { createSkillTools } = await import('../packages/mcp-hub/src/servers/skills.js');
    const store = await makeStore();
    const tool = createSkillTools(store).find((t) => t.name === 'skill.read')!;
    const out = await tool.handler({ __ctx: CTX });
    expect(out.isError).toBe(true);
    await store.close();
  });
});

describe('自动触发的部署接线', () => {
  it('compose 与 helm 都把开关传给 mcp-hub（工具注册在 mcp-hub 侧）', async () => {
    const compose = await readFile(resolve(ROOT, 'deploy/compose/docker-compose.yml'), 'utf8');
    // mcp-hub 服务块里必须有这个环境变量，否则容器里读不到
    const mcpBlock = compose.slice(compose.indexOf('  mcp-hub:'));
    expect(mcpBlock).toContain('AGENT_SKILL_AUTO_INVOKE');

    const helm = await readFile(resolve(ROOT, 'deploy/helm/templates/agent-deployment.yaml'), 'utf8');
    expect(helm).toContain('AGENT_SKILL_AUTO_INVOKE');

    const values = await readFile(resolve(ROOT, 'deploy/helm/values.yaml'), 'utf8');
    expect(values).toContain('skillAutoInvoke: true');
  });

  it('mcp-hub 走共享 config（不在各处各读一遍 env）', async () => {
    const source = await readFile(resolve(ROOT, 'packages/mcp-hub/src/main.ts'), 'utf8');
    expect(source).toContain('config.agent.skillAutoInvoke');
    expect(source).not.toContain("process.env.AGENT_SKILL_AUTO_INVOKE");
  });
});
