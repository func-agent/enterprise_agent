/**
 * 平台整体排查第三轮（docs/platform-audit-round3-2026-12-17.md）的回归用例：
 *  - R3-1/R3-9 Helm 内置 realm 与 compose realm 的**身份契约一致**（角色、客户端、eap-context 属性映射）
 *  - R3-2 备份/恢复脚本存在且计划里**包含策略文档**与「恢复后校验策略在位」
 *  - R3-3/R3-10 审计 / Trace / 用量 / 会话消息的保留期清理
 *  - R3-5 工具白名单为空时的口径（多租户 = 最小权限）；ChatBI 播种必须显式开关
 *  - R3-6 前置 nginx 的安全响应头
 *  - R3-8 生产 values 渲染口径
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '@eap/platform-core';
// 存储实现直接引**源码**：这样「改了源码但 dist 还是旧的」不会让用例假绿
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import { McpRegistry } from '../packages/gateway/src/mcp/registry.js';
import { mutableConfig } from './helpers/mutable-config.js';

const cfg = mutableConfig(config);

const hasHelm = (() => {
  try {
    execFileSync('helm', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** realm JSON 的最小形状（只声明断言里用到的字段）。 */
interface RealmJson {
  roles?: { realm?: { name: string }[] };
  clientScopes?: { name: string; protocolMappers?: { config?: Record<string, string> }[] }[];
  clients?: { clientId: string; defaultClientScopes?: string[] }[];
  passwordPolicy?: string;
}

/** 从渲染结果里取出**配平**的 JSON 对象（Secret 的 stringData 里是缩进过的 realm JSON）。 */
function extractJsonObject(text: string): RealmJson {
  const start = text.indexOf('{');
  if (start < 0) throw new Error('渲染结果里没有找到 realm JSON');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1)) as RealmJson;
    }
  }
  throw new Error('realm JSON 没有配平');
}

function renderHelm(values?: string): string {
  const args = ['template', 'eap', 'deploy/helm'];
  if (values) args.push('-f', values);
  return execFileSync('helm', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

// —— R3-1 / R3-9：两份 realm 的身份契约必须一致 ————————————————

describe('R3-1/R3-9 Keycloak realm 身份契约一致（compose 与 Helm）', () => {
  it.skipIf(!hasHelm)('Helm 内置 realm 含 eap-context 属性映射与平台角色名', () => {
    const rendered = renderHelm();
    const start = rendered.indexOf('realm-enterprise.json: |');
    expect(start).toBeGreaterThan(0);
    const realm = extractJsonObject(rendered.slice(start));

    const roles = (realm.roles?.realm ?? []).map((r: { name: string }) => r.name).sort();
    // 平台只认这四个（platform-core/src/types.ts 的 PLATFORM_ROLES）
    expect(roles).toEqual(expect.arrayContaining(['platform-admin', 'admin', 'manager', 'employee']));
    // 旧的角色名（eap-*）平台代码不认，必须没有
    expect(roles.filter((r: string) => r.startsWith('eap-'))).toEqual([]);

    // 属性映射作用域：缺了它 ⇒ 令牌不带 tenant_id/dept_id/sensitivity ⇒ 全员受限
    const scope = (realm.clientScopes ?? []).find((c) => c.name === 'eap-context');
    expect(scope).toBeTruthy();
    const claims = (scope?.protocolMappers ?? []).map((m) => m.config?.['claim.name']).sort();
    expect(claims).toEqual(['dept_id', 'dept_ids', 'role', 'sensitivity', 'tenant_id']);

    // 用户管理客户端必须存在（网关用 eap-gateway 管理 Keycloak 用户）
    const clientIds = (realm.clients ?? []).map((c: { clientId: string }) => c.clientId);
    expect(clientIds).toEqual(expect.arrayContaining(['eap-webui', 'eap-agent', 'eap-gateway']));
    // 每个客户端都要带上 eap-context
    for (const client of realm.clients ?? []) {
      expect(client.defaultClientScopes ?? []).toContain('eap-context');
    }
    // 口令策略
    expect(String(realm.passwordPolicy ?? '')).toContain('length(');
  });

  it('compose realm 与 Helm realm 的角色名、客户端集合一致（防双源漂移）', () => {
    const compose = JSON.parse(readFileSync('deploy/compose/keycloak/realm-eap.json', 'utf8'));
    const composeRoles = (compose.roles?.realm ?? []).map((r: { name: string }) => r.name).sort();
    const composeClients = (compose.clients ?? []).map((c: { clientId: string }) => c.clientId).sort();
    const composeScope = (compose.clientScopes ?? []).find((c: { name: string }) => c.name === 'eap-context');
    expect(composeScope).toBeTruthy();

    if (!hasHelm) return; // 没装 helm 时至少把 compose 侧钉住
    const rendered = renderHelm();
    const start = rendered.indexOf('realm-enterprise.json: |');
    const realm = extractJsonObject(rendered.slice(start));
    const helmRoles = (realm.roles?.realm ?? []).map((r: { name: string }) => r.name).sort();
    const helmClients = (realm.clients ?? []).map((c: { clientId: string }) => c.clientId).sort();

    expect(helmRoles).toEqual(composeRoles);
    expect(helmClients).toEqual(composeClients);
  });
});

// —— R3-2：备份 / 恢复脚本 ————————————————————————————————

describe('R3-2 备份 / 恢复脚本', () => {
  it('backup.sh --plan 列出 PG、对象存储（含策略文档）与 Infinity 三个目标', () => {
    const plan = JSON.parse(execFileSync('bash', ['scripts/backup.sh', '--plan'], { encoding: 'utf8' }));
    const names = plan.targets.map((t: { name: string }) => t.name);
    expect(names).toEqual(expect.arrayContaining(['postgres', 'objects', 'infinity']));
    const objects = plan.targets.find((t: { name: string }) => t.name === 'objects');
    // 对象存储备份**必须**包含策略文档（第二轮把策略持久化放到了这里）
    expect(objects.includes).toContain('policy/active.json');
    expect(plan.checksums).toBe('sha256');
  });

  it('restore.sh --plan 含「恢复后校验策略在位」这一步', () => {
    const plan = JSON.parse(
      execFileSync('bash', ['scripts/restore.sh', '--from', '/tmp/does-not-matter', '--plan'], { encoding: 'utf8' }),
    );
    const names = plan.steps.map((s: { name: string }) => s.name);
    expect(names).toEqual(expect.arrayContaining(['verify', 'postgres', 'objects', 'policy-check']));
  });

  it('备份目录缺失时恢复脚本拒绝执行（不静默成功）', () => {
    expect(() => execFileSync('bash', ['scripts/restore.sh', '--from', '/tmp/eap-not-here'], { stdio: 'pipe' }))
      .toThrow();
  });
});

// —— R3-3 / R3-10：保留期清理 ————————————————————————————

describe('R3-3/R3-10 审计 / Trace / 用量 / 会话消息保留期清理', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const nowIso = new Date().toISOString();
    await store.appendAudit({
      id: 'a-old', ts: old, kind: 'tool', tenantId: 't-1', userId: 'u-1',
      traceId: 'tr-old', status: 'ok',
    } as never);
    await store.appendAudit({
      id: 'a-new', ts: nowIso, kind: 'tool', tenantId: 't-1', userId: 'u-1',
      traceId: 'tr-new', status: 'ok',
    } as never);
    await store.appendTrace({
      traceId: 'tr-old', tenantId: 't-1', userId: 'u-1', name: 'llm', ts: old,
      promptTokens: 1, completionTokens: 1, costUsd: 0, metadata: {},
    } as never);
    await store.addUsage({
      scope: 'tenant', scopeId: 't-1', month: '2020-01',
      promptTokens: 1, completionTokens: 1, costUsd: 0.1, requests: 1,
    } as never);
    await store.createSession({
      id: 's-old', tenantId: 't-1', userId: 'u-1', title: '旧会话',
      createdAt: old, updatedAt: old,
    } as never);
    await store.appendMessage({
      id: 'm-old', sessionId: 's-old', role: 'user', content: '很久以前', createdAt: old,
    } as never);
  });

  afterEach(async () => {
    await store.close();
  });

  it('过期审计事件被清理，新的保留', async () => {
    const removed = await store.purgeExpiredAuditEvents(Date.now(), 90);
    expect(removed).toBe(1);
    const rest = await store.listAudit({ limit: 100 });
    expect(rest.map((e) => e.id)).toEqual(['a-new']);
  });

  it('过期 Trace 被清理', async () => {
    expect(await store.purgeExpiredTraces(Date.now(), 30)).toBe(1);
    expect(await store.listTraces({ tenantId: 't-1', limit: 100 })).toHaveLength(0);
  });

  it('过期用量按月清理', async () => {
    expect(await store.purgeExpiredUsage(Date.now(), 400)).toBe(1);
  });

  it('长期不活跃会话的消息被清理（会话本身保留）', async () => {
    expect(await store.purgeExpiredSessionMessages(Date.now(), 180)).toBe(1);
    expect(await store.listMessages('s-old')).toHaveLength(0);
    expect(await store.getSession('s-old')).toBeTruthy();
  });
});

// —— R3-5：工具白名单为空的口径 + ChatBI 播种开关 ———————————

describe('R3-5 工具白名单为空时的口径与 ChatBI 播种开关', () => {
  const fakeTenant = (tools: string[]) => ({
    id: 't-1', name: '租户', models: [], tools, knowledgeBases: [],
    monthlyBudgetUsd: 0, monthlyTokenBudget: 0, enabled: true,
  });

  function makeRegistry(tools: string[]) {
    const clients = {
      listServers: () => [{ id: 'srv-1', url: 'http://x', trust: 'internal' }],
      listToolsCached: async () => ([{ name: 'knowledge.search', serverId: 'srv-1' }]),
    } as never;
    const store = { getTenant: async () => fakeTenant(tools) } as never;
    const registry = new McpRegistry(
      clients,
      store,
      {} as never,
      {} as never,
      { record: async () => undefined } as never,
      {} as never,
    );
    return registry;
  }

  it('多租户模式下：租户未配工具白名单 ⇒ 拿不到任何工具（最小权限）', async () => {
    const prev = cfg.auth.singleTenantMode;
    cfg.auth.singleTenantMode = false;
    try {
      expect(await makeRegistry([]).catalog({ tenantId: 't-1' } as never)).toEqual([]);
    } finally {
      cfg.auth.singleTenantMode = prev;
    }
  });

  it('单租户模式（本地演示）：未配白名单仍可用全部工具', async () => {
    const prev = cfg.auth.singleTenantMode;
    cfg.auth.singleTenantMode = true;
    try {
      const catalog = await makeRegistry([]).catalog({ tenantId: 't-1' } as never);
      expect(catalog.length).toBe(1);
    } finally {
      cfg.auth.singleTenantMode = prev;
    }
  });

  it('ChatBI 演示数据播种必须显式开关（CHATBI_SEED_DEMO）', () => {
    const source = readFileSync('packages/mcp-hub/src/main.ts', 'utf8');
    expect(source).toContain('CHATBI_SEED_DEMO');
    expect(source).toMatch(/if \(\(process\.env\.CHATBI_SEED_DEMO/);
    // ChatBI 服务器注册也必须显式开关
    expect(source).toContain('CHATBI_ENABLED');
  });
});

// —— R3-6：前置 nginx 安全响应头 ————————————————————————————

describe('R3-6 前置 nginx 安全响应头', () => {
  it('compose 与 Helm 的 webui.conf 都带 X-Frame-Options / nosniff / frame-ancestors', () => {
    for (const file of ['deploy/compose/nginx/webui.conf', 'deploy/helm/templates/configmap.yaml']) {
      const content = readFileSync(file, 'utf8');
      // 断言**指令本身**（注释里提到这些名字不算数 —— 否则反向验证恒绿）
      expect(content, file).toMatch(/add_header +X-Frame-Options +"DENY" +always;/);
      expect(content, file).toMatch(/add_header +X-Content-Type-Options +"nosniff" +always;/);
      expect(content, file).toMatch(/add_header +Content-Security-Policy +"frame-ancestors 'none'" +always;/);
    }
  });
});

// —— R3-8：生产 values 渲染口径 ————————————————————————————

describe('R3-8 生产 values 渲染口径', () => {
  it.skipIf(!hasHelm)('生产覆盖层渲染出生产环境变量、断言密钥、就绪探针与上传上限', () => {
    const rendered = renderHelm('deploy/helm/values.production.yaml');
    expect(rendered).toMatch(/name: EAP_ENVIRONMENT\s+value: "production"/);
    expect((rendered.match(/name: MCP_INTERNAL_ASSERTION_KEYS_FILE/g) ?? []).length).toBeGreaterThanOrEqual(4);
    expect((rendered.match(/path: \/readyz/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(rendered).toMatch(/client_max_body_size 20m;/);
    expect(rendered).toContain('X-Frame-Options');
  });

  it('生产覆盖层把环境口径钉成 production', () => {
    const values = readFileSync('deploy/helm/values.production.yaml', 'utf8');
    expect(values).toMatch(/environment:\s*production/);
  });
});
