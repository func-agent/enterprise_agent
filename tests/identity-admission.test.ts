/**
 * **身份准入收口（Batch 2 / C6，阶段 A）** —— 受限身份的能力边界。
 *
 * ## 要解决什么
 *
 * 外部 IdP 映射缺失时，平台原来**静默兜底**：
 * - 部门兜底 `dept-general` —— 未映射的外部用户全落进那一个部门，
 *   而它同时是**写入兜底部门**，会持续积累文档；读侧也会让所有人都看到那一整个部门。
 * - 密级兜底 `internal` —— 未映射用户**不会**触发 `confidential` 专属的外发限制，
 *   也就是「属性没配」的用户反而拿到了商业模型路由。
 *
 * ## 现在的口径（用户 2026-12-08 拍板）
 *
 * - **属性缺失即受限，默认开，不加开关**；
 * - 受限身份**只读公开资源**（`deptId='all'` 且非涉密），
 *   **禁止写入**、**禁止一切商业模型外发**，其余拒绝并给出明确提示。
 *
 * ## 判据自检
 *
 * 每条限制都做成**正反成对**：既断言「该放行时放行」，也断言「该拒绝时拒绝」。
 * 「正常用户不受影响」这条尤其重要 —— 否则很容易把修复做成大范围停服。
 */
import { describe, expect, it, vi } from 'vitest';
import { SignJWT } from 'jose';
import type { AddressInfo } from 'node:net';
import {
  config,
  identityFromAssertionPayload,
  identityIsRestricted,
  identityMissingAttributes,
  identityRestrictionMessage,
  SENSITIVITY_LEVELS,
  type Identity,
} from '@eap/platform-core';
import { AuthService } from '@eap/auth-middleware';
import { PolicyEngine } from '../packages/gateway/src/policy/engine.js';
// ⚠ `ProviderChatInput` 定义在**网关**的 provider 层，不在 platform-core ——
// 从 platform-core 导入会直接编译不过（typecheck 覆盖 tests/）。
import { ProviderRegistry, type ProviderChatInput } from '../packages/gateway/src/llm/providers.js';
import { parseProviderDefinition } from '../packages/gateway/src/llm/provider-config.js';
import { mutableConfig } from './helpers/mutable-config.js';
import { isDocVisible } from '../packages/gateway/src/routes/knowledge.js';
import { ctxFrom } from '../packages/mcp-hub/src/servers/knowledge.js';

const chatbiCalls = vi.hoisted(() => ({
  callGateway: vi.fn(),
  runReadOnlySql: vi.fn(),
}));
vi.mock('../packages/mcp-hub/src/gateway-client.js', () => ({ callGateway: chatbiCalls.callGateway }));
vi.mock('../packages/mcp-hub/src/sandbox.js', () => ({ runReadOnlySql: chatbiCalls.runReadOnlySql }));

// ── 夹具 ────────────────────────────────────────────────────

// dev 模式用 config.auth.devSecret 验签（见 auth-middleware 的 verify()）。
const DEV_SECRET = config.auth.devSecret;

function baseIdentity(over: Partial<Identity> = {}): Identity {
  return {
    tenantId: 't-1',
    userId: 'u-1',
    role: 'employee',
    deptId: 'dept-east',
    scopes: [],
    sensitivity: 'internal',
    claims: {},
    ...over,
  };
}

/** 未确认属性的身份（受限） */
function restrictedIdentity(over: Partial<Identity> = {}): Identity {
  return baseIdentity({
    deptId: '',
    missingAttributes: ['dept_id', 'sensitivity'],
    ...over,
  });
}

function makeDoc(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'doc-1',
    tenantId: 't-1',
    deptId: 'dept-east',
    title: '制度',
    content: '正文',
    sensitivity: 'internal' as const,
    ownerId: 'u-0',
    updatedAt: '2026-12-08T00:00:00.000Z',
    contentLength: 2,
    ...over,
  } as never;
}

// ── 判定口径 ────────────────────────────────────────────────

describe('受限状态的判定口径', () => {
  it('属性齐全 → 不受限', () => {
    expect(identityIsRestricted(baseIdentity())).toBe(false);
    expect(identityMissingAttributes(baseIdentity())).toEqual([]);
  });

  it('属性缺失 → 受限', () => {
    const id = restrictedIdentity();
    expect(identityIsRestricted(id)).toBe(true);
    expect(identityMissingAttributes(id)).toEqual(['dept_id', 'sensitivity']);
  });

  it('即使调用方漏写受限标记，非法的实际字段也会被中央判定补出', () => {
    const id = baseIdentity({
      deptId: '   ', sensitivity: 'INTERNAL' as Identity['sensitivity'], missingAttributes: [],
    });
    expect(identityIsRestricted(id)).toBe(true);
    expect(identityMissingAttributes(id)).toEqual(['dept_id', 'sensitivity']);
  });

  it('受限提示要说清「缺哪个」与「找谁补」', () => {
    const msg = identityRestrictionMessage(restrictedIdentity({ missingAttributes: ['dept_id'] }));
    expect(msg).toContain('dept_id');
    expect(msg).toContain('管理员');
    expect(msg).toContain('禁止');
  });

  it('数据密级仍是三档（不把「用户属性没配」塞进数据密级）', () => {
    // 敏感度下拉框直接用这个数组 —— 加第四档会串味。
    expect([...SENSITIVITY_LEVELS]).toEqual(['public', 'internal', 'confidential']);
  });
});

// ── 令牌 → 身份：不再静默兜底 ──────────────────────────────

describe('令牌 → 身份：缺失属性被记录而不是被猜出来', () => {
  const service = new AuthService();

  async function identityFrom(claims: Record<string, unknown>): Promise<Identity> {
    const token = await new SignJWT({ sub: 'u-1', ...claims })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('https://kc.internal/realms/eap')
      .setIssuedAt()
      .setExpirationTime('60s')
      .sign(new TextEncoder().encode(DEV_SECRET));
    // dev 模式用同一把密钥签的令牌能被直接解析
    const verified = await service.verify(token);
    expect(verified).toBeTruthy();
    return verified!;
  }

  it('属性齐全 → 正常身份', async () => {
    const id = await identityFrom({
      tenant_id: 't-1',
      role: 'employee',
      dept_id: 'dept-east',
      sensitivity: 'internal',
    });
    expect(id.deptId).toBe('dept-east');
    expect(id.sensitivity).toBe('internal');
    expect(identityIsRestricted(id)).toBe(false);
  });

  it('缺 dept_id → 不再兜底 dept-general（部门留空 + 记进 missingAttributes）', async () => {
    const id = await identityFrom({
      tenant_id: 't-1',
      role: 'employee',
      sensitivity: 'internal',
    });
    expect(id.deptId).not.toBe('dept-general');
    expect(id.deptId).toBe('');
    expect(id.missingAttributes).toContain('dept_id');
    expect(identityIsRestricted(id)).toBe(true);
  });

  it('缺 sensitivity → 记进 missingAttributes（不再默默当 internal 就完事）', async () => {
    const id = await identityFrom({
      tenant_id: 't-1',
      role: 'employee',
      dept_id: 'dept-east',
    });
    expect(id.missingAttributes).toContain('sensitivity');
    expect(identityIsRestricted(id)).toBe(true);
  });

  it('两个都缺 → 两条都记下来', async () => {
    const id = await identityFrom({ tenant_id: 't-1', role: 'employee' });
    expect(id.missingAttributes).toEqual(['dept_id', 'sensitivity']);
  });

  it('空白部门与非法密级都按未确认处理', async () => {
    const blankDept = await identityFrom({
      tenant_id: 't-1', role: 'employee', dept_id: '   ', sensitivity: 'internal',
    });
    expect(blankDept.deptId).toBe('');
    expect(blankDept.missingAttributes).toContain('dept_id');

    const invalidSensitivity = await identityFrom({
      tenant_id: 't-1', role: 'employee', dept_id: 'dept-east', sensitivity: 'INTERNAL',
    });
    expect(invalidSensitivity.sensitivity).toBe('internal');
    expect(invalidSensitivity.missingAttributes).toContain('sensitivity');
    expect(identityIsRestricted(invalidSensitivity)).toBe(true);
  });

  it('密级两端空白会被规范化，不能把 confidential 变成可出网的未知值', async () => {
    const id = await identityFrom({
      tenant_id: 't-1', role: 'employee', dept_id: 'dept-east', sensitivity: ' confidential ',
    });
    expect(id.sensitivity).toBe('confidential');
    expect(id.missingAttributes).toEqual([]);
    const decision = new PolicyEngine().evaluate({
      identity: id, service: 'llm', operation: 'chat', model: 'smart-model', egress: 'external',
    });
    expect(decision.allowed).toBe(false);
    expect(decision.matched).toContain('deny-confidential-egress');
  });

  it('多租户模式缺少 tenant_id 时保持空租户并受限，不落入默认租户', async () => {
    const cfg = mutableConfig(config);
    const original = cfg.auth.singleTenantMode;
    cfg.auth.singleTenantMode = false;
    try {
      const id = await identityFrom({ role: 'employee', dept_id: 'dept-east', sensitivity: 'internal' });
      expect(id.tenantId).toBe('');
      expect(id.missingAttributes).toContain('tenant_id');
      expect(identityIsRestricted(id)).toBe(true);
    } finally {
      cfg.auth.singleTenantMode = original;
    }
  });
});

// ── 出网：受限身份不得走商业模型 ────────────────────────────

describe('出网门控：受限身份不得走商业模型', () => {
  const policy = new PolicyEngine();

  it('受限身份 + 出网 → 拒绝', () => {
    const decision = policy.evaluate({
      identity: restrictedIdentity(),
      service: 'llm',
      operation: 'chat',
      model: 'vm-1',
      egress: 'external',
    });
    expect(decision.allowed).toBe(false);
    expect(decision.matched).toContain('deny-unconfirmed-identity-egress');
  });

  it('正常用户 + 出网 → 放行（不能把修复做成大范围停服）', () => {
    const decision = policy.evaluate({
      identity: baseIdentity(),
      service: 'llm',
      operation: 'chat',
      model: 'vm-1',
      egress: 'external',
    });
    expect(decision.allowed).toBe(true);
  });

  it('涉密身份 + 出网 → 仍然拒绝（原有门控不回归）', () => {
    const decision = policy.evaluate({
      identity: baseIdentity({ sensitivity: 'confidential' }),
      service: 'llm',
      operation: 'chat',
      model: 'vm-1',
      egress: 'external',
    });
    expect(decision.allowed).toBe(false);
    expect(decision.matched).toContain('deny-confidential-egress');
  });

  it('受限身份 + 本地推理 → 不被这条策略拒（本地不出域）', () => {
    const decision = policy.evaluate({
      identity: restrictedIdentity(),
      service: 'llm',
      operation: 'chat',
      model: 'vm-local',
      egress: 'local',
    });
    expect(decision.allowed).toBe(true);
  });

  it('受限身份 + 外部只读 MCP → 同样拒绝', () => {
    const decision = policy.evaluate({
      identity: restrictedIdentity(),
      service: 'tool',
      operation: 'call',
      tool: 'partner.search',
      server: 'partner',
      egress: 'external',
    });
    expect(decision.allowed).toBe(false);
    expect(decision.matched).toContain('deny-unconfirmed-identity-tool-egress');
  });
});

// ── 路由层：第二道防线 ──────────────────────────────────────

describe('路由层：受限身份不会被路由到商业目标', () => {
  it('策略放行时（模拟运维改过策略），路由仍只挑本地目标', async () => {
    // 这条守的是**第二道防线**：默认策略 `deny-unconfirmed-identity-egress` 已经拦住了，
    // 但策略文件是可以被改的（POLICY_FILE）。
    // 路由层再挡一次 —— 策略被改掉时，受限身份**仍然**不会被送到商业 Provider。
    const { LlmRouter } = await import('../packages/gateway/src/llm/router.js');
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: 't-1',
      name: 'T1',
      models: ['vm-mixed'],
      tools: [],
      knowledgeBases: [],
      monthlyBudgetUsd: 0,
      monthlyTokenBudget: 0,
      enabled: true,
    } as never);
    await store.upsertVirtualModel({
      name: 'vm-mixed',
      description: '混合目标',
      // 一个本地目标 + 一个商业目标；测试注册表在下面的 egressOf 中显式分类。
      // ⚠ `role` 必须给：`orderRouteTargets` 按 primary / fallback 过滤，
      // 少了 role 的目标会被**全部滤掉** —— 那样这个用例会**空跑假绿**。
      targets: [
        { provider: 'local', model: 'local-model', account: 'default', role: 'primary', weight: 1 },
        { provider: 'minimax', model: 'commercial-model', account: 'default', role: 'primary', weight: 1 },
      ],
      scenarios: [],
      enabled: true,
    } as never);

    const attempts: string[] = [];
    const adapter = {
      name: 'minimax',
      protocol: 'openai',
      chat: async (input: ProviderChatInput) => {
        attempts.push(input.model);
        // 本地目标**故意失败** —— 这样路由若没拦住，
        // 就一定会继续尝试商业目标（否则测试会因「先试到本地」而假绿）。
        if (input.model === 'local-model') {
          throw new Error('本地目标不可用');
        }
        return { content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1 };
      },
    };
    const router = new LlmRouter(
      {
        get: () => adapter,
        egressOf: (name: string) => name === 'local' ? 'local' : 'external',
      } as never,
      { check: async () => ({ allowed: true, action: 'none' }), record: async () => undefined } as never,
      // ⚠ **策略无条件放行** —— 模拟运维把 deny 策略关掉的情形。
      // 注意混合目标的 `egressClassOf` 本来就判成 'local'（有一个本地目标即可），
      // 所以策略层在混合场景下**根本不会触发** —— 路由层才是真正的防线。
      { evaluate: () => ({ allowed: true, matched: [] }) } as never,
      {
        apply: ({ text }: { text: string }) => ({ text, blocked: false, piiHits: [] }),
        maskOutput: (text: string) => ({ text }),
      } as never,
      { record: async () => undefined } as never,
      store,
      () => 0.5,
    );
    try {
      await router.chat(
        { model: 'vm-mixed', messages: [{ role: 'user', content: 'hello' }] },
        restrictedIdentity(),
      ).catch(() => undefined);
      // ⚠ 先断言「本地目标**确实被尝试了**」——
      // 否则目标列表为空时这条会**空跑假绿**（断言「不含 commercial-model」恒真）。
      expect(attempts).toContain('local-model');
      // 路由层过滤掉了商业目标 —— 绝不能出现 commercial-model
      expect(attempts).not.toContain('commercial-model');
    } finally {
      await store.close();
    }
  });
});

// ── Provider 实际地址与外部工具边界 ─────────────────────────

describe('Provider 出域级别由实际配置决定', () => {
  it('公网地址即使命名为 local 也不能承接受限或涉密流量，内网 Provider 仍可用', async () => {
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const providers = new ProviderRegistry(undefined, store);
    const calls: string[] = [];
    try {
      await store.upsertTenant({
        id: 't-1', name: 'T1', models: [], tools: [], knowledgeBases: [],
        monthlyBudgetUsd: 0, monthlyTokenBudget: 0, enabled: true,
      });
      for (const definition of [
        { name: 'local', baseUrl: 'https://api.example.com/v1' },
        { name: 'vllm', baseUrl: 'http://vllm:8000/v1' },
      ]) {
        const parsed = parseProviderDefinition({
          ...definition, protocol: 'openai', authMode: 'bearer', accounts: ['default'], enabled: true,
        });
        await providers.saveDefinition({
          ...parsed,
          createdAt: '2026-12-11T00:00:00.000Z',
          updatedAt: '2026-12-11T00:00:00.000Z',
          updatedBy: 'test',
        });
      }
      expect(providers.egressOf('local')).toBe('external');
      expect(providers.egressOf('vllm')).toBe('local');

      for (const [provider, model] of [['local', 'remote-model'], ['vllm', 'private-model']] as const) {
        const adapter = providers.get(provider)!;
        adapter.chat = async (input: ProviderChatInput) => {
          calls.push(`${provider}:${input.model}`);
          return { content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1 };
        };
        await store.upsertVirtualModel({
          name: `vm-${provider}`, description: '', scenarios: [], enabled: true,
          targets: [{ provider, model, role: 'primary' }],
        });
      }
      const { LlmRouter } = await import('../packages/gateway/src/llm/router.js');
      const router = new LlmRouter(
        providers,
        { check: async () => ({ allowed: true, action: 'none' }), record: async () => undefined } as never,
        { evaluate: () => ({ allowed: true, matched: [] }) } as never,
        {
          apply: ({ text }: { text: string }) => ({ text, blocked: false, piiHits: [] }),
          maskOutput: (text: string) => ({ text }),
        } as never,
        { record: async () => undefined } as never,
        store,
      );
      const input = { messages: [{ role: 'user' as const, content: 'ordinary text' }] };

      await expect(router.chat({ ...input, model: 'vm-local' }, restrictedIdentity()))
        .rejects.toMatchObject({ status: 403 });
      await expect(router.chat(
        { ...input, model: 'vm-local' },
        baseIdentity({ sensitivity: 'confidential' }),
      )).rejects.toMatchObject({ status: 403 });
      expect(calls).toEqual([]);

      await expect(router.chat({ ...input, model: 'vm-local' }, baseIdentity())).resolves.toMatchObject({ content: 'ok' });
      await expect(router.chat({ ...input, model: 'vm-vllm' }, restrictedIdentity())).resolves.toMatchObject({ content: 'ok' });
      expect(calls).toEqual(['local:remote-model', 'vllm:private-model']);
    } finally {
      providers.stop();
      await store.close();
    }
  });
});

describe('外部 MCP 的受限身份硬门禁', () => {
  it('即使策略被改成放行也零下游调用，正常身份仍可调用', async () => {
    const { McpRegistry } = await import('../packages/gateway/src/mcp/registry.js');
    const calls: string[] = [];
    const tool = {
      name: 'partner.search', serverId: 'partner', description: 'read',
      inputSchema: { type: 'object' as const }, requiresConfirmation: false,
      readOnly: true, sensitivity: 'public' as const,
    };
    const clients = {
      listServers: () => [{ id: 'partner', trust: 'external' }],
      listToolsCached: async () => [tool],
      callTool: async (_server: string, name: string) => {
        calls.push(name);
        return { content: 'remote result', isError: false };
      },
    };
    const registry = new McpRegistry(
      clients as never,
      { getTenant: async () => ({ id: 't-1', enabled: true, tools: [] }) } as never,
      { evaluate: () => ({ allowed: true, matched: [] }) } as never,
      {
        apply: ({ text }: { text: string }) => ({ text, blocked: false, piiHits: [] }),
        maskOutput: (text: string) => ({ text, hits: [] }),
        maskStructured: (value: unknown) => ({ value, hits: [] }),
      } as never,
      { record: async () => undefined } as never,
      { check: async () => ({ allowed: true }) } as never,
    );
    const params = {
      serverId: 'partner', toolName: 'partner.search', args: { query: 'ordinary public query' },
      traceId: 'trace-external-restriction', sessionId: 'session-1',
    };
    const blocked = await registry.call({ ...params, identity: restrictedIdentity() });
    expect(blocked.ok).toBe(false);
    expect(blocked.reason).toBe('identity_attributes_unconfirmed');
    expect(calls).toEqual([]);

    const allowed = await registry.call({ ...params, identity: baseIdentity() });
    expect(allowed.ok).toBe(true);
    expect(calls).toEqual(['partner.search']);
  });
});

describe('MCP 断言的身份字段校验', () => {
  it('非法密级与未标受限的空部门均拒绝，合法受限身份仍可还原', () => {
    const valid = {
      tenant_id: 't-1', sub: 'u-1', role: 'employee', dept_id: 'dept-east', dept_ids: ['dept-east'],
      sensitivity: 'internal', missing_attributes: [] as string[],
    };
    expect(() => identityFromAssertionPayload({ ...valid, sensitivity: 'INTERNAL' })).toThrow(/格式无效/);
    expect(() => identityFromAssertionPayload({ ...valid, dept_id: '   ' })).toThrow(/空部门/);
    expect(identityFromAssertionPayload({
      ...valid, dept_id: '', dept_ids: [], missing_attributes: ['dept_id'],
    })).toMatchObject({ deptId: '', missingAttributes: ['dept_id'] });
  });
});

// ── 知识可见性 ──────────────────────────────────────────────

describe('知识可见性：受限身份只读全员可见的非涉密资源', () => {
  it('受限身份看不到本部门文档', () => {
    expect(isDocVisible(makeDoc({ deptId: 'dept-east' }), restrictedIdentity())).toBe(false);
  });

  it('受限身份看得到 deptId=all 的文档', () => {
    expect(isDocVisible(makeDoc({ deptId: 'all' }), restrictedIdentity())).toBe(true);
  });

  it('受限身份看不到涉密文档（即使 deptId=all）', () => {
    // 受限身份的密级走兜底 internal —— 拿不到 confidential 的 clearance。
    const id = restrictedIdentity();
    expect(id.sensitivity).toBe('internal');
    expect(isDocVisible(makeDoc({ deptId: 'all', sensitivity: 'confidential' }), id)).toBe(false);
    // 密级 internal 的全员可见文档仍可读 —— 这是「只读公开资源」的边界
    expect(isDocVisible(makeDoc({ deptId: 'all', sensitivity: 'internal' }), id)).toBe(true);
  });

  it('正常用户看得到本部门文档（不回归）', () => {
    expect(isDocVisible(makeDoc({ deptId: 'dept-east' }), baseIdentity())).toBe(true);
  });

  it('正常用户看不到别的部门文档（不回归）', () => {
    expect(isDocVisible(makeDoc({ deptId: 'dept-west' }), baseIdentity())).toBe(false);
  });

  it('多部门用户看得到兼管部门的文档（口径与检索侧统一）', () => {
    const id = baseIdentity({
      deptId: 'dept-east',
      claims: { dept_ids: ['dept-east', 'dept-north'] },
    });
    expect(isDocVisible(makeDoc({ deptId: 'dept-north' }), id)).toBe(true);
  });

  it('跨租户一律不可见（不回归）', () => {
    expect(isDocVisible(makeDoc({ tenantId: 't-2' }), baseIdentity())).toBe(false);
  });
});

// ── MCP 侧：写入阻断 ────────────────────────────────────────

describe('MCP 上下文与写入阻断', () => {
  it('受限状态随上下文下发', () => {
    const ctx = ctxFrom({
      __ctx: {
        tenant_id: 't-1',
        user_id: 'u-1',
        role: 'employee',
        dept_id: '',
        sensitivity: 'internal',
        missing_attributes: ['dept_id'],
      },
    });
    expect(ctx.missing_attributes).toEqual(['dept_id']);
  });

  it('上下文缺失时按最小权限（不残留受限标记）', () => {
    const ctx = ctxFrom({});
    expect(ctx.dept_id).toBe('');
    expect(ctx.sensitivity).toBe('public');
    expect(ctx.missing_attributes).toEqual([]);
  });

  it('无有效部门时不能写入（空部门写入曾经是被放行的）', async () => {
    // 曾经的漏洞：ctxDepartments() 返回 {''}，于是 depts.has('') 为真 →
    // 文档被写进一个空部门里，既不属于任何真实部门，也读不回来。
    const { createKnowledgeTools } = await import('../packages/mcp-hub/src/servers/knowledge.js');
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const tool = createKnowledgeTools(store).find((t) => t.name === 'knowledge.upsert_document')!;
    const result = await tool.handler({
      title: 't',
      content: 'c',
      __ctx: {
        tenant_id: 't-1',
        user_id: 'u-1',
        role: 'employee',
        dept_id: '',
        sensitivity: 'internal',
        missing_attributes: ['dept_id'],
      },
    });
    const text = (result.content as Array<{ text: string }>).map((c) => c.text).join('\n');
    expect(text).toMatch(/身份属性未确认|没有有效部门/);
    // 库里不能多出文档
    expect((await store.listKnowledgeDocs('t-1')).length).toBe(0);
    await store.close();
  });
});

// ── 空租户：不得落入默认租户 ────────────────────────────────

describe('空租户上下文：读不到任何租户的数据（不落进默认租户）', () => {
  /**
   * 根因（复核时**实测**发现，不是读代码猜的）：
   *
   * 身份层（`auth-middleware` 的 `tenantFromClaims`）在多租户模式下
   * 已经改成「缺 `tenant_id` ⇒ 租户留空 + 记受限」——
   * 但 MCP 侧的 `ctxFrom()` 还留着 `?? 't-default'`：
   * **这一行把身份层的收紧抵消了**。
   *
   * 实测：租户未确认的调用者 ⇒ `ctx.tenant_id = 't-default'` ⇒
   * 检索按 `t-default` 查 ⇒ 读到默认租户的「全员可见、非涉密」文档
   * —— 正是这批要堵的那类**跨租户读**。
   *
   * 下面的判据守两件事：
   * ① 空租户**不得**变成默认租户（正：不得读到任何租户的数据；反：没有受限标记就拒）；
   * ② 有租户时**照常**能读到本租户的可见文档（别把正常路径改坏）。
   */
  const emptyTenantCtx = {
    tenant_id: '',
    user_id: 'u-1',
    role: 'employee',
    dept_id: 'dept-east',
    sensitivity: 'internal',
    missing_attributes: ['tenant_id'],
  };

  async function withStore(fn: (store: any, tools: any[]) => Promise<void>) {
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const { createKnowledgeTools } = await import('../packages/mcp-hub/src/servers/knowledge.js');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      await fn(store, createKnowledgeTools(store));
    } finally {
      await store.close();
    }
  }

  it('空租户不再兜底成默认租户', () => {
    const ctx = ctxFrom({ __ctx: emptyTenantCtx });
    expect(ctx.tenant_id).toBe('');
    expect(ctx.tenant_id).not.toBe('t-default');
  });

  it('空租户检索不到任何租户的文档（含默认租户的「全员可见」文档）', async () => {
    await withStore(async (store, tools) => {
      await store.upsertKnowledgeDoc({
        id: 'doc-default-all',
        tenantId: 't-default',
        title: '默认租户·全员可见',
        content: '公开制度内容',
        deptId: 'all',
        sensitivity: 'internal',
        ownerId: 'u-1',
        updatedAt: '2026-12-11T00:00:00.000Z',
        updatedBy: 'test',
        createdAt: '2026-12-11T00:00:00.000Z',
      });
      const tool = tools.find((t) => t.name === 'knowledge.search')!;
      const out = await tool.handler({ query: '制度', topK: 10, __ctx: emptyTenantCtx });
      const hits = (out.structuredContent?.hits ?? []) as unknown[];
      expect(hits.length).toBe(0);
    });
  });

  it('有租户时照常能读到本租户的「全员可见」文档（别把正常路径改坏）', async () => {
    await withStore(async (store, tools) => {
      await store.upsertKnowledgeDoc({
        id: 'doc-t1-all',
        tenantId: 't-1',
        title: '本租户·全员可见',
        content: '公开制度内容',
        deptId: 'all',
        sensitivity: 'internal',
        ownerId: 'u-1',
        updatedAt: '2026-12-11T00:00:00.000Z',
        updatedBy: 'test',
        createdAt: '2026-12-11T00:00:00.000Z',
      });
      const tool = tools.find((t) => t.name === 'knowledge.search')!;
      const out = await tool.handler({
        query: '制度',
        topK: 10,
        __ctx: { ...emptyTenantCtx, tenant_id: 't-1', missing_attributes: [] },
      });
      const hits = (out.structuredContent?.hits ?? []) as Array<{ docId: string }>;
      expect(hits.map((h) => h.docId)).toContain('doc-t1-all');
    });
  });

  it('空租户写入被拒（不落进 tenant_id="" 这种不存在的租户）', async () => {
    await withStore(async (store, tools) => {
      const tool = tools.find((t) => t.name === 'knowledge.upsert_document')!;
      const result = await tool.handler({
        title: 't',
        content: 'c',
        deptId: 'dept-east',
        __ctx: { ...emptyTenantCtx, missing_attributes: [] },
      });
      const text = (result.content as Array<{ text: string }>).map((c) => c.text).join('\n');
      expect(text).toMatch(/没有租户归属/);
      // 库里不能多出文档（任何租户下都没有）
      expect((await store.listKnowledgeDocs('')).length).toBe(0);
      expect((await store.listKnowledgeDocs('t-default')).length).toBe(0);
    });
  });

  it('断言层：空租户必须带 tenant_id 受限标记才认（不带就拒）', () => {
    const valid = {
      tenant_id: 't-1',
      sub: 'u-1',
      role: 'employee',
      dept_id: 'dept-east',
      dept_ids: ['dept-east'],
      sensitivity: 'internal',
      missing_attributes: [] as string[],
    };
    // 不带受限标记 ⇒ 拒（那是伪造：声明空租户却不承认它未确认）
    expect(() => identityFromAssertionPayload({ ...valid, tenant_id: '' })).toThrow(/空租户/);
    // 带标记 ⇒ 认，并原样还原成「没有租户归属」的受限身份
    const restored = identityFromAssertionPayload({
      ...valid,
      tenant_id: '',
      missing_attributes: ['tenant_id'],
    });
    expect(restored.tenantId).toBe('');
    expect(restored.missingAttributes).toContain('tenant_id');
  });
});

// ── 空部门：写/删入口的根因修复 ──────────────────────────────

describe('空部门上下文：写入与删除都被拒（不再落到「不存在的部门」）', () => {
  /**
   * 根因（实测发现的**死守卫**）：
   *
   * `ctxDepartments()` 过去返回 `{''}` —— **空串也算一个部门**。
   * 于是：
   * - `depts.size === 0` 那道「无有效部门禁止写入」的守卫**永远不可达**；
   * - `depts.has('')` 为真 —— **空部门写入被放行**，文档落进一个不存在的部门，
   *   既不属于任何真实部门，也读不回来（`canViewKnowledgeDoc` 用 `!!deptId` 排除空串）。
   *
   * 读侧与写侧两套口径打架，正是这条用例守的东西。
   * 下面的「受限标记」刻意**不给** —— 它守的是「守卫本身能不能拦住」，
   * 而不是「受限标记能不能拦住」（后者已由上一节覆盖）。
   */
  const emptyDeptCtx = {
    tenant_id: 't-1',
    user_id: 'u-1',
    role: 'employee',
    dept_id: '',
    sensitivity: 'internal',
  };

  async function withStore(fn: (store: never, tools: never[]) => Promise<void>) {
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const { createKnowledgeTools } = await import('../packages/mcp-hub/src/servers/knowledge.js');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const tools = createKnowledgeTools(store);
      await fn(store as never, tools as never[]);
    } finally {
      await store.close();
    }
  }

  const toolByName = (tools: Array<{ name: string }>, name: string) =>
    tools.find((t) => t.name === name) as never as {
      handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
    };

  const textOf = (result: { content: Array<{ text: string }> }) =>
    result.content.map((c) => c.text).join('\n');

  it('空部门上下文 + 不传 deptId → 写入被拒，库里不多文档', async () => {
    await withStore(async (store, tools) => {
      const tool = toolByName(tools, 'knowledge.upsert_document');
      const result = await tool.handler({
        title: '空部门文档',
        content: 'c',
        sensitivity: 'internal',
        __ctx: emptyDeptCtx,
      });
      expect(textOf(result)).toMatch(/没有有效部门|缺少归属部门/);
      // ⚠ 必须断言「库里没有多出文档」—— 只看提示文本挡不住「先落库再报错」
      expect((await (store as unknown as { listKnowledgeDocs(t: string): Promise<unknown[]> })
        .listKnowledgeDocs('t-1'))).toHaveLength(0);
    });
  });

  it('空部门上下文 + 显式传 deptId → 写入被拒（不能靠指定部门绕过）', async () => {
    await withStore(async (store, tools) => {
      const tool = toolByName(tools, 'knowledge.upsert_document');
      const result = await tool.handler({
        title: '越权文档',
        content: 'c',
        deptId: 'dept-east',
        sensitivity: 'internal',
        __ctx: emptyDeptCtx,
      });
      expect(textOf(result)).toMatch(/没有有效部门/);
      expect((await (store as unknown as { listKnowledgeDocs(t: string): Promise<unknown[]> })
        .listKnowledgeDocs('t-1'))).toHaveLength(0);
    });
  });

  it('管理员身份 + 空目标部门 → 写入同样被拒（管理员跳过部门检查，但空部门没有意义）', async () => {
    await withStore(async (store, tools) => {
      const tool = toolByName(tools, 'knowledge.upsert_document');
      const result = await tool.handler({
        title: '管理员的空部门文档',
        content: 'c',
        sensitivity: 'internal',
        __ctx: { ...emptyDeptCtx, role: 'admin' },
      });
      expect(textOf(result)).toMatch(/缺少归属部门/);
      expect((await (store as unknown as { listKnowledgeDocs(t: string): Promise<unknown[]> })
        .listKnowledgeDocs('t-1'))).toHaveLength(0);
    });
  });

  it('空部门上下文不能删除空部门里的文档', async () => {
    await withStore(async (store, tools) => {
      // 直接落库一个「空部门」文档（绕过工具，模拟历史脏数据）
      await (store as unknown as { upsertKnowledgeDoc(d: unknown): Promise<unknown> }).upsertKnowledgeDoc({
        id: 'doc-empty',
        tenantId: 't-1',
        deptId: '',
        title: '空部门文档',
        content: 'c',
        sensitivity: 'internal',
        ownerId: 'u-0',
        updatedAt: new Date().toISOString(),
      });
      const tool = toolByName(tools, 'knowledge.delete_document');
      const result = await tool.handler({ id: 'doc-empty', __ctx: emptyDeptCtx });
      expect(textOf(result)).toMatch(/无权删除/);
      // 文档必须还在
      expect((await (store as unknown as { listKnowledgeDocs(t: string): Promise<unknown[]> })
        .listKnowledgeDocs('t-1'))).toHaveLength(1);
    });
  });
});

// ── 控制台写入路径 ──────────────────────────────────────────

describe('控制台写入路径：受限身份被拒', () => {
  it('受限身份即使是管理员也不能写知识库（403，且不生成审批单）', async () => {
    // ⚠ 守的是**控制台**这条路径（`POST /v1/knowledge/docs`）——
    // 它与 MCP 工具路径是**两条**写入口，只守一条就等于没守。
    const express = (await import('express')).default;
    const { knowledgeRoutes } = await import('../packages/gateway/src/routes/knowledge.js');
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();

    const mcpCalls: unknown[] = [];
    const ctx = {
      store,
      mcp: {
        call: async (params: unknown) => {
          mcpCalls.push(params);
          return { ok: true, content: '写入成功', structured: {}, traceId: 't' };
        },
      },
      audit: { record: async () => undefined },
    };

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      // 受限身份：**角色是 admin**（最坏情况 —— 权限高但属性没配）
      (req as unknown as { identity: unknown }).identity = {
        tenantId: 't-1',
        userId: 'u-1',
        role: 'admin',
        deptId: '',
        scopes: [],
        sensitivity: 'internal',
        claims: {},
        missingAttributes: ['dept_id', 'sensitivity'],
      };
      next();
    });
    app.use(knowledgeRoutes(ctx as never));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/knowledge/docs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '标题', content: '正文', deptId: 'dept-east', sensitivity: 'internal' }),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error?: string; message?: string };
      expect(body.error).toBe('identity_attributes_unconfirmed');
      expect(body.message).toContain('dept_id');
      // 不能生成审批单 —— 否则「被拒」只是表面上的
      expect(mcpCalls).toHaveLength(0);
      expect(await store.listApprovals({ tenantId: 't-1', status: 'pending' })).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });
});

// ── Agent / 工作流路径：受限身份不得发起写操作 ────────────────

describe('Agent / 工作流路径：受限身份不得发起写操作', () => {
  /**
   * ⚠ 这条路径曾经是**漏的**：
   *
   * 控制台写入口已经拒了受限身份，MCP 侧的写工具也拦了一道，
   * 但 **Agent 运行时**与**工作流工具节点**都是先 `hitl.request()` 生成审批单、
   * 再等管理员批准 —— 生成的那一步没人拦。
   *
   * 于是受限身份仍能为写工具生成审批单，管理员一批准，
   * 写就以受限身份执行了，「只读公开资源」的契约就破了。
   *
   * 门禁落在**生成审批单之前**（不是执行时），理由同控制台那条路径：
   * 「被拒」不能只是表面上的。
   */
  const agentWriteSpec = {
    name: 'business.write.submit_expense',
    description: '提交报销单',
    inputSchema: { type: 'object' as const },
    serverId: 'business',
    requiresConfirmation: true,
    readOnly: false,
    sensitivity: 'internal' as const,
  };

  it('Agent 运行时：受限身份请求写工具 → 拒绝，且不生成审批单', async () => {
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const { AgentRuntime } = await import('../packages/agent-core/src/runtime.js');
    const { HitlManager } = await import('../packages/agent-core/src/hitl.js');
    const { Toolkit } = await import('../packages/agent-core/src/toolkit.js');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const gateway = {
        chat: async () => ({
          content: '',
          toolCalls: [{ id: 'call_1', name: agentWriteSpec.name, arguments: {} }],
          promptTokens: 1,
          completionTokens: 1,
          traceId: 'llm-trace',
        }),
        listTools: async () => [agentWriteSpec],
      };
      const toolkit = new Toolkit();
      toolkit.replaceAll([agentWriteSpec]);
      const runtime = new AgentRuntime(gateway as never, toolkit, new HitlManager(store), store, {
        maxIterations: 1,
        approvalTimeoutMs: 50,
        defaultModel: 'vm-1',
      });
      await expect(
        runtime.run({
          identity: restrictedIdentity(),
          token: 'tok',
          sessionId: 's-1',
          message: '帮我提交报销单',
          tools: [agentWriteSpec],
        }),
      ).rejects.toThrow(/身份属性未确认/);
      // ⚠ 关键断言：不能留下待审批单
      expect(await store.listApprovals({ tenantId: 't-1' })).toHaveLength(0);
    } finally {
      await store.close();
    }
  });

  it('Agent 运行时：正常用户请求写工具 → 审批单照常生成（不能做成大范围停服）', async () => {
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const { AgentRuntime } = await import('../packages/agent-core/src/runtime.js');
    const { HitlManager } = await import('../packages/agent-core/src/hitl.js');
    const { Toolkit } = await import('../packages/agent-core/src/toolkit.js');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const gateway = {
        chat: async () => ({
          content: '好的',
          toolCalls: [{ id: 'call_1', name: agentWriteSpec.name, arguments: {} }],
          promptTokens: 1,
          completionTokens: 1,
          traceId: 'llm-trace',
        }),
        listTools: async () => [agentWriteSpec],
      };
      const toolkit = new Toolkit();
      toolkit.replaceAll([agentWriteSpec]);
      const runtime = new AgentRuntime(gateway as never, toolkit, new HitlManager(store), store, {
        maxIterations: 1,
        approvalTimeoutMs: 50,
        defaultModel: 'vm-1',
      });
      // 不抛错即为放行；审批会因超时被收口，但**审批单必须存在过**
      await runtime.run({
        identity: baseIdentity(),
        token: 'tok',
        sessionId: 's-1',
        message: '帮我提交报销单',
        tools: [agentWriteSpec],
      });
      expect(await store.listApprovals({ tenantId: 't-1' })).toHaveLength(1);
    } finally {
      await store.close();
    }
  });

  it('工作流工具节点：受限身份请求写工具 → 节点失败，且不生成审批单', async () => {
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const { HitlManager, createWorkflowNodeHandlers } = await import('../packages/agent-core/src/index.js');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      const workflowWriteSpec = {
        name: 'write',
        description: '写工具',
        inputSchema: { type: 'object' as const },
        serverId: 'mcp',
        requiresConfirmation: true,
        readOnly: false,
        sensitivity: 'internal' as const,
      };
      const gateway = {
        listTools: async () => [workflowWriteSpec],
        callTool: async () => ({ ok: true, content: 'ok', structured: {}, traceId: 't' }),
      };
      const handlers = createWorkflowNodeHandlers(
        gateway as never,
        new HitlManager(store),
        store,
      );
      const handler = handlers['tool:1']!;
      const context = {
        run: {
          id: 'run-1',
          traceId: 'trace-1',
          workflowId: 'wf-1',
          tenantId: 't-1',
          initiatorId: 'u-1',
        },
        node: { id: 'n1', type: 'tool', implVersion: 1, config: {} },
        config: { serverId: 'mcp', tool: 'write', args: {} },
        input: {},
        context: {},
        attempt: 1,
        resuming: false,
        signal: undefined as unknown as AbortSignal,
        remainingCalls: { llm: 0, tool: 0 },
        executionContext: { identity: restrictedIdentity(), accessToken: 'tok' },
      };
      await expect(handler(context as never)).rejects.toMatchObject({
        code: 'identity_attributes_unconfirmed',
      });
      expect(await store.listApprovals({ tenantId: 't-1' })).toHaveLength(0);
    } finally {
      await store.close();
    }
  });
});


describe('受限身份的 MCP 知识读写与管理员边界', () => {
  const restrictedCtx = {
    tenant_id: 't-1', user_id: 'u-1', role: 'admin', dept_id: 'dept-east',
    dept_ids: ['dept-east'], sensitivity: 'confidential', missing_attributes: ['dept_id'],
  };

  async function seededStore() {
    const { SqliteMetadataStore } = await import('@eap/platform-core');
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: 't-1', name: '租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 0, monthlyTokenBudget: 0, enabled: true,
    });
    for (const doc of [
      { id: 'dept-internal', deptId: 'dept-east', sensitivity: 'internal' },
      { id: 'all-internal', deptId: 'all', sensitivity: 'internal' },
      { id: 'all-confidential', deptId: 'all', sensitivity: 'confidential' },
    ] as const) {
      await store.upsertKnowledgeDoc({
        ...doc, tenantId: 't-1', title: '制度', content: '正文', ownerId: 'u-0',
        updatedAt: '2026-12-10T00:00:00.000Z',
      });
    }
    return store;
  }

  it('本地检索与列表只返回全员可见的非涉密文档', async () => {
    const store = await seededStore();
    try {
      const { createKnowledgeTools } = await import('../packages/mcp-hub/src/servers/knowledge.js');
      const tools = createKnowledgeTools(store);
      const search = await tools.find((tool) => tool.name === 'knowledge.search')!.handler({
        query: '制度', __ctx: restrictedCtx,
      });
      const searchData = search.structuredContent as { count: number; hits: { docId: string }[] };
      expect(searchData.count).toBe(1);
      expect(searchData.hits.map((hit) => hit.docId)).toEqual(['all-internal']);

      const list = await tools.find((tool) => tool.name === 'knowledge.list_documents')!.handler({
        __ctx: restrictedCtx,
      });
      expect((list.structuredContent as { count: number }).count).toBe(1);
    } finally {
      await store.close();
    }
  });

  it('Infinity 下推条件与返回后复核都只允许全员非涉密文档', async () => {
    const store = await seededStore();
    let scope: Record<string, unknown> | undefined;
    try {
      const { createKnowledgeTools } = await import('../packages/mcp-hub/src/servers/knowledge.js');
      const infinity = {
        isAvailable: true,
        capabilities: { vector: false, fullText: true },
        search: async (_query: string, filter: Record<string, unknown>) => {
          scope = filter;
          return [
            { docId: 'dept-internal', title: '制度', deptId: 'dept-east', sensitivity: 'internal', score: 1, snippet: '正文' },
            { docId: 'all-internal', title: '制度', deptId: 'all', sensitivity: 'internal', score: 1, snippet: '正文' },
            { docId: 'all-confidential', title: '制度', deptId: 'all', sensitivity: 'confidential', score: 1, snippet: '正文' },
          ];
        },
      };
      const tools = createKnowledgeTools(store, { infinity: infinity as never });
      const result = await tools.find((tool) => tool.name === 'knowledge.search')!.handler({
        query: '制度', __ctx: restrictedCtx,
      });
      const data = result.structuredContent as { count: number; hits: { docId: string }[] };
      expect(scope).toMatchObject({ deptId: 'all', maxSensitivity: 'internal', extraDepts: ['all'] });
      expect(data.count).toBe(1);
      expect(data.hits.map((hit) => hit.docId)).toEqual(['all-internal']);
    } finally {
      await store.close();
    }
  });

  it('受限管理员不能删除知识文档，文档保持原样', async () => {
    const store = await seededStore();
    try {
      const { createKnowledgeTools } = await import('../packages/mcp-hub/src/servers/knowledge.js');
      const tool = createKnowledgeTools(store).find((item) => item.name === 'knowledge.delete_document')!;
      const result = await tool.handler({ id: 'dept-internal', __ctx: restrictedCtx });
      expect(result.isError).toBe(true);
      expect((await store.listKnowledgeDocs('t-1')).some((doc) => doc.id === 'dept-internal')).toBe(true);
    } finally {
      await store.close();
    }
  });
});


describe('ChatBI 的受限身份边界', () => {
  const restrictedCtx = {
    tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: '',
    dept_ids: [], sensitivity: 'internal', missing_attributes: ['dept_id'],
  };
  const confirmedCtx = {
    ...restrictedCtx, dept_id: 'dept-east', dept_ids: ['dept-east'], missing_attributes: [],
  };

  it('查询、指标与 SQL 都在工具层拒绝，模型和数据库调用次数为零', async () => {
    vi.clearAllMocks();
    const { createChatbiTools } = await import('../packages/mcp-hub/src/servers/chatbi.js');
    const tools = createChatbiTools('unused-restricted.db');
    const calls = [
      ['chatbi.query', { question: '销售额是多少', __ctx: restrictedCtx }],
      ['chatbi.list_metrics', { __ctx: restrictedCtx }],
      ['chatbi.run_sql', { sql: 'SELECT 1', __ctx: restrictedCtx }],
    ] as const;
    for (const [name, args] of calls) {
      const result = await tools.find((tool) => tool.name === name)!.handler(args);
      expect(result.isError).toBe(true);
      expect(result.content.map((item) => item.text).join('\n')).toContain('身份属性未确认');
    }
    expect(chatbiCalls.callGateway).not.toHaveBeenCalled();
    expect(chatbiCalls.runReadOnlySql).not.toHaveBeenCalled();
  });

  it('正常身份的模型、指标与只读 SQL 路径保持可用', async () => {
    vi.clearAllMocks();
    chatbiCalls.callGateway.mockResolvedValue({
      content: 'SELECT 1 AS value', toolCalls: [], promptTokens: 0, completionTokens: 0, model: 'smart-model',
    });
    chatbiCalls.runReadOnlySql.mockResolvedValue({ ok: true, columns: ['value'], rows: [{ value: 1 }] });
    const { createChatbiTools } = await import('../packages/mcp-hub/src/servers/chatbi.js');
    const tools = createChatbiTools('unused-confirmed.db');
    for (const [name, args] of [
      ['chatbi.query', { question: '销售额是多少', __ctx: confirmedCtx }],
      ['chatbi.list_metrics', { __ctx: confirmedCtx }],
      ['chatbi.run_sql', { sql: 'SELECT 1 AS value', __ctx: confirmedCtx }],
    ] as const) {
      expect((await tools.find((tool) => tool.name === name)!.handler(args)).isError).not.toBe(true);
    }
    expect(chatbiCalls.callGateway).toHaveBeenCalledTimes(1);
    expect(chatbiCalls.runReadOnlySql).toHaveBeenCalledTimes(2);
  });

  it('内部工具显式声明受限准入：读工具允许过滤，写工具与 ChatBI 要求已确认身份', async () => {
    const { createChatbiTools } = await import('../packages/mcp-hub/src/servers/chatbi.js');
    const { createKnowledgeTools } = await import('../packages/mcp-hub/src/servers/knowledge.js');
    const { createBusinessTools } = await import('../packages/mcp-hub/src/servers/business.js');
    const chatbi = createChatbiTools('unused-capability.db');
    expect(chatbi.length).toBeGreaterThan(0);
    for (const tool of chatbi) {
      expect(tool.meta?.requiresConfirmedIdentity, tool.name).toBe(true);
    }
    const knowledge = createKnowledgeTools({} as never);
    const business = createBusinessTools();
    for (const tool of [...knowledge, ...business]) {
      expect(tool.meta?.requiresConfirmedIdentity, tool.name).toBe(tool.meta?.readOnly === true ? false : true);
    }
  });

  it('能力位经 `_meta` 通道原样到达网关的 ToolSpec（通道断了要能看见）', async () => {
    // 通道必须保留 true / false / undefined 三态：true 拒绝、false 显式允许受限读取、
    // undefined 表示适配器未声明，网关同样失败关闭。
    const { startMcpHttpServer } = await import('../packages/mcp-hub/src/server-base.js');
    const { McpClientManager } = await import('../packages/mcp-hub/src/client.js');
    const { createChatbiTools } = await import('../packages/mcp-hub/src/servers/chatbi.js');

    const handle = await startMcpHttpServer({
      name: 'capability-test',
      version: '1.0.0',
      port: 0,
      host: '127.0.0.1',
      tools: [
        {
          name: 'restricted.scope',
          description: '声明了「没有全员公开语义」的工具',
          meta: { requiresConfirmation: false, readOnly: true, sensitivity: 'internal', requiresConfirmedIdentity: true },
          handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
        },
        {
          name: 'public.scope',
          description: '显式支持受限读取的工具',
          meta: { requiresConfirmation: false, readOnly: true, sensitivity: 'public', requiresConfirmedIdentity: false },
          handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
        },
        {
          name: 'legacy.scope',
          description: '未声明受限准入的工具',
          meta: { requiresConfirmation: false, readOnly: true, sensitivity: 'internal' },
          handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
        },
      ],
    });
    try {
      const port = (handle.address() as { port: number }).port;
      const manager = new McpClientManager([
        { id: 'capability', url: `http://127.0.0.1:${port}/mcp`, trust: 'internal' },
      ]);
      const specs = await manager.listTools('capability');
      const byName = new Map(specs.map((s) => [s.name, s]));
      expect(byName.get('restricted.scope')?.requiresConfirmedIdentity).toBe(true);
      expect(byName.get('public.scope')?.requiresConfirmedIdentity).toBe(false);
      expect(byName.get('legacy.scope')?.requiresConfirmedIdentity).toBeUndefined();

      // —— 真实的 ChatBI 工具经同一条通道也要带上能力位。
      const chatbiSpecs = createChatbiTools('unused-capability.db').map((tool) => ({
        name: tool.name,
        requiresConfirmedIdentity: tool.meta?.requiresConfirmedIdentity === true,
      }));
      expect(chatbiSpecs.length).toBeGreaterThan(0);
      for (const spec of chatbiSpecs) {
        expect(spec.requiresConfirmedIdentity, spec.name).toBe(true);
      }
    } finally {
      await new Promise<void>((r) => handle.close(() => r()));
    }
  });

  it('网关在进入 ChatBI 前拒绝受限身份，策略被改成放行也零下游调用', async () => {
    const { McpRegistry } = await import('../packages/gateway/src/mcp/registry.js');
    const calls: string[] = [];
    const tool = {
      name: 'chatbi.run_sql', serverId: 'chatbi', description: 'read',
      inputSchema: { type: 'object' as const }, requiresConfirmation: false,
      readOnly: true, sensitivity: 'internal' as const,
      // ⚠ 触发条件是**能力位**，不是 serverId —— 换 id 也要拦。
      requiresConfirmedIdentity: true,
    };
    const registry = new McpRegistry(
      {
        listServers: () => [{ id: 'chatbi', trust: 'internal' }],
        listToolsCached: async () => [tool],
        callTool: async (_server: string, name: string) => {
          calls.push(name);
          return { content: 'result', isError: false };
        },
      } as never,
      { getTenant: async () => ({ id: 't-1', enabled: true, tools: [] }) } as never,
      { evaluate: () => ({ allowed: true, matched: [] }) } as never,
      {
        apply: ({ text }: { text: string }) => ({ text, blocked: false, piiHits: [] }),
        maskOutput: (text: string) => ({ text, hits: [] }),
        maskStructured: (value: unknown) => ({ value, hits: [] }),
      } as never,
      { record: async () => undefined } as never,
      { check: async () => ({ allowed: true }) } as never,
    );
    const params = {
      serverId: 'chatbi', toolName: 'chatbi.run_sql', args: { sql: 'SELECT 1' },
      traceId: 'trace-chatbi-restriction', sessionId: 'session-1',
    };
    expect(await registry.call({ ...params, identity: restrictedIdentity() })).toMatchObject({
      ok: false, reason: 'identity_attributes_unconfirmed',
    });
    expect(calls).toEqual([]);
    expect((await registry.call({ ...params, identity: baseIdentity() })).ok).toBe(true);
    expect(calls).toEqual(['chatbi.run_sql']);
  });

  it('未声明能力位的内部工具默认拒绝；只有显式支持受限读取才可调用', async () => {
    const { McpRegistry } = await import('../packages/gateway/src/mcp/registry.js');
    const calls: string[] = [];
    const tool = {
      name: 'chatbi.run_sql', serverId: 'chatbi', description: 'read',
      inputSchema: { type: 'object' as const }, requiresConfirmation: false,
      readOnly: true, sensitivity: 'internal' as const,
      requiresConfirmedIdentity: undefined as boolean | undefined,
    };
    const registry = new McpRegistry(
      {
        listServers: () => [{ id: 'chatbi', trust: 'internal' }],
        listToolsCached: async () => [tool],
        callTool: async (_server: string, name: string) => {
          calls.push(name);
          return { content: 'result', isError: false };
        },
      } as never,
      { getTenant: async () => ({ id: 't-1', enabled: true, tools: [] }) } as never,
      { evaluate: () => ({ allowed: true, matched: [] }) } as never,
      {
        apply: ({ text }: { text: string }) => ({ text, blocked: false, piiHits: [] }),
        maskOutput: (text: string) => ({ text, hits: [] }),
        maskStructured: (value: unknown) => ({ value, hits: [] }),
      } as never,
      { record: async () => undefined } as never,
      { check: async () => ({ allowed: true }) } as never,
    );
    const params = {
      serverId: 'chatbi', toolName: 'chatbi.run_sql', args: { sql: 'SELECT 1' },
      traceId: 'trace-chatbi-capability', sessionId: 'session-1', identity: restrictedIdentity(),
    };
    expect(await registry.call(params)).toMatchObject({
      ok: false, reason: 'identity_attributes_unconfirmed',
    });
    expect(calls).toEqual([]);

    tool.requiresConfirmedIdentity = false;
    expect((await registry.call(params)).ok).toBe(true);
    expect(calls).toEqual(['chatbi.run_sql']);
  });
});


// ⚠ 没有 python3 的机器上**跳过**，不要判红 ——
// 但也不能「提前 return 当作通过」（那是 R-05 的假绿：计为 passed、断言数为 0）。
// 所以用**可见的 skipped**。
const { execFile: execFileRaw } = await import('node:child_process');
const { promisify: promisifyRaw } = await import('node:util');
const execFileAsync = promisifyRaw(execFileRaw);
let pythonAvailable = true;
try {
  await execFileAsync('python3', ['-c', 'pass']);
} catch {
  pythonAvailable = false;
}
const itPython = pythonAvailable ? it : it.skip;

describe('DB-GPT Python ChatBI 适配器的受限身份契约', () => {

  const script = String.raw`
import asyncio
import base64
import hashlib
import hmac
import json
import os
import runpy
import sys
import tempfile
import time
import types

registry = {}
class FastMCP:
    def __init__(self, *args, **kwargs):
        pass
    def tool(self, *args, **kwargs):
        def decorate(fn):
            registry[kwargs['name']] = (fn, kwargs.get('meta') or {})
            return fn
        return decorate
    def run(self, **kwargs):
        pass
class Context:
    pass
class ToolError(Exception):
    pass
fastmcp = types.ModuleType('mcp.server.fastmcp')
fastmcp.FastMCP = FastMCP
fastmcp.Context = Context
exceptions = types.ModuleType('mcp.server.fastmcp.exceptions')
exceptions.ToolError = ToolError
sys.modules['mcp'] = types.ModuleType('mcp')
sys.modules['mcp.server'] = types.ModuleType('mcp.server')
sys.modules['mcp.server.fastmcp'] = fastmcp
sys.modules['mcp.server.fastmcp.exceptions'] = exceptions
runpy.run_path(sys.argv[1], run_name='adapter_contract_test')

calls = []
def schema_text():
    calls.append('schema')
    return 'table orders (value integer)'
def call_dbgpt_llm(*args):
    calls.append('llm')
    return 'SELECT 1 AS value'
def run_query(sql):
    calls.append('sql')
    return True, ['value'], [{'value': 1}], ''
for fn, _ in registry.values():
    fn.__globals__.update(
        schema_text=schema_text,
        call_dbgpt_llm=call_dbgpt_llm,
        run_query=run_query,
        load_metrics=lambda: [],
    )

SECRET = 'internal-assertion-secret-0123456789abcdef0123456789'
AUDIENCE = 'eap-internal-mcp'

def b64u(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b'=').decode('ascii')

def sign(payload, secret=SECRET):
    header = b64u(json.dumps({'alg': 'HS256', 'typ': 'JWT'}, separators=(',', ':')).encode())
    body = b64u(json.dumps(payload, separators=(',', ':')).encode())
    signing_input = f'{header}.{body}'.encode('ascii')
    sig = hmac.new(secret.encode(), signing_input, hashlib.sha256).digest()
    return f'{header}.{body}.{b64u(sig)}'

def assertion_payload(**over):
    now = int(time.time())
    payload = {
        'tenant_id': 't-1', 'role': 'employee', 'dept_id': 'dept-east',
        'dept_ids': ['dept-east'], 'sensitivity': 'internal',
        'missing_attributes': [], 'sub': 'u-1', 'aud': AUDIENCE,
        'iss': 'eap-gateway', 'jti': f'audit-{time.time_ns()}',
        'iat': now, 'exp': now + 60,
    }
    payload.update(over)
    return payload

class Request:
    def __init__(self, identity, assertion=None):
        self.identity = identity
        self.assertion = assertion
    async def body(self):
        args = {'__ctx': self.identity}
        if self.assertion is not None:
            args['__assertion'] = self.assertion
        return json.dumps({'params': {'arguments': args}}).encode()
class RequestContext:
    def __init__(self, identity, assertion=None):
        self.request = Request(identity, assertion)
class ToolContext:
    def __init__(self, identity, assertion=None):
        self.request_context = RequestContext(identity, assertion)

restricted = {
    'tenant_id': 't-1', 'user_id': 'u-1', 'role': 'employee',
    'dept_id': '', 'sensitivity': 'internal', 'missing_attributes': ['dept_id'],
}
confirmed = {**restricted, 'dept_id': 'dept-east', 'missing_attributes': []}

async def invoke(name, identity, assertion=None):
    fn, _ = registry[name]
    kwargs = {}
    if name == 'chatbi.query':
        kwargs['question'] = 'sales'
    elif name == 'chatbi.run_sql':
        kwargs['sql'] = 'SELECT 1 AS value'
    return await fn(**kwargs, ctx=ToolContext(identity, assertion))

async def expect_refused(name, identity, assertion=None, needle='身份属性未确认'):
    try:
        result = await invoke(name, identity, assertion)
    except ToolError as exc:
        assert needle in str(exc), (name, str(exc))
        return str(exc)
    raise AssertionError((name, '应当抛 ToolError，实际返回', result))

async def main():
    assert set(registry) == {'chatbi.query', 'chatbi.list_metrics', 'chatbi.run_sql'}
    for name, (_, meta) in registry.items():
        assert meta.get('requiresConfirmedIdentity') is True, (name, meta)
        assert meta.get('readOnly') is True, (name, meta)

    # —— ① 明文信任域（未启用内部断言）：受限身份必须被**拒绝**，
    #    而且拒绝要**抛 ToolError** —— 返回 {"ok": False} 的话，
    #    MCP 协议层看到的是「成功」（isError=false），网关审计会记成 status: 'ok'。
    for name in registry:
        await expect_refused(name, restricted)
    assert calls == [], calls
    await expect_refused('chatbi.run_sql', {**confirmed, 'sensitivity': 'INTERNAL'}, needle='sensitivity')
    assert calls == [], calls
    for name in registry:
        result = await invoke(name, confirmed)
        assert result.get('ok') is True, (name, result)
    assert calls.count('llm') == 1 and calls.count('sql') == 2, calls

    # —— ② 启用内部断言：身份只认**验签后**的断言，明文 __ctx 一律不作数。
    with tempfile.TemporaryDirectory() as workdir:
        keys_path = os.path.join(workdir, 'assertion-keys.json')
        with open(keys_path, 'w', encoding='utf-8') as fh:
            json.dump({AUDIENCE: SECRET}, fh)
        os.chmod(keys_path, 0o600)
        os.environ['MCP_INTERNAL_ASSERTION_KEYS_FILE'] = keys_path
        os.environ['DBGPT_MCP_ASSERTION_REPLAY_DB'] = os.path.join(workdir, 'replay.db')
        calls.clear()

        good = sign(assertion_payload())
        # 明文说自己是受限的，断言说自己是正常的 ⇒ **以断言为准**（明文不作数）。
        result = await invoke('chatbi.list_metrics', restricted, good)
        assert result.get('ok') is True, result
        await expect_refused('chatbi.list_metrics', confirmed, good, needle='禁止重放')
        # 断言说是受限的，明文说自己是正常的 ⇒ **以断言为准**（仍然受限）。
        await expect_refused(
            'chatbi.list_metrics', confirmed,
            sign(assertion_payload(missing_attributes=['dept_id'], dept_id='')),
        )
        # 断言缺失 / 验签失败 / audience、issuer、时间或 jti 不对 ⇒ 全部失败关闭。
        await expect_refused('chatbi.list_metrics', confirmed, None, needle='缺少身份断言')
        await expect_refused('chatbi.list_metrics', confirmed, good[:-3] + 'aaa', needle='身份断言校验失败')
        invalid_payloads = [
            assertion_payload(aud='wrong-audience'),
            assertion_payload(iss='untrusted'),
            assertion_payload(exp=int(time.time()) - 10),
            assertion_payload(exp='not-a-number'),
            # ⚠ 「未来生效」的阈值**不是 0** —— 两侧共用 60 秒时钟容差
            #    （TS: MCP_ASSERTION_CLOCK_SKEW_SECONDS；Python 同值），
            #    所以这里要用**明显**在未来的 iat，别用 now+60（那在容差内）。
            assertion_payload(iat=int(time.time()) + 3600),
            assertion_payload(nbf=int(time.time()) + 3600),
        ]
        # —— 时钟容差内（iat 在当前时间之后 30 秒）⇒ **仍然接受**，
        #    与 TS 侧同一容差常量（两侧不能各写各的，否则同一枚断言两边结果不同）。
        within_skew = sign(assertion_payload(iat=int(time.time()) + 30))
        result = await invoke('chatbi.list_metrics', confirmed, within_skew)
        assert result.get('ok') is True, result
        for missing_claim in ('exp', 'iat', 'jti'):
            payload = assertion_payload()
            payload.pop(missing_claim)
            invalid_payloads.append(payload)
        for payload in invalid_payloads:
            await expect_refused(
                'chatbi.list_metrics', confirmed, sign(payload), needle='身份断言校验失败'
            )
        assert calls == [], calls

        # —— ③ 已配置但密钥无效 / 权限过宽 ⇒ 失败关闭，绝不回落明文。
        invalid_key_values = [{}, {AUDIENCE: ''}, {AUDIENCE: []}, {AUDIENCE: 'short'}, {AUDIENCE: [SECRET, 3]}]
        for value in invalid_key_values:
            with open(keys_path, 'w', encoding='utf-8') as fh:
                json.dump(value, fh)
            await expect_refused('chatbi.list_metrics', confirmed, good, needle='内部断言密钥不可用')
        with open(keys_path, 'w', encoding='utf-8') as fh:
            fh.write('{ not json')
        await expect_refused('chatbi.list_metrics', confirmed, good, needle='内部断言密钥不可用')
        with open(keys_path, 'w', encoding='utf-8') as fh:
            json.dump({AUDIENCE: SECRET}, fh)
        os.chmod(keys_path, 0o644)
        await expect_refused('chatbi.list_metrics', confirmed, good, needle='内部断言密钥不可用')
        os.environ.pop('MCP_INTERNAL_ASSERTION_KEYS_FILE', None)
        os.environ['EAP_ENVIRONMENT'] = 'production'
        await expect_refused('chatbi.list_metrics', confirmed, good, needle='内部断言密钥不可用')
        os.environ.pop('EAP_ENVIRONMENT', None)
        os.environ.pop('DBGPT_MCP_ASSERTION_REPLAY_DB', None)

    print(json.dumps({
        'tools': len(registry),
        'restrictedDownstreamCalls': 0,
        'assertionPathChecked': True,
        'confirmedCalls': ['llm', 'sql'],
    }))

asyncio.run(main())
`;
  itPython('三个工具声明能力位；受限调用零模型/SQL且拒绝体现为异常；启用内部断言后只认验签身份', async () => {
    const { stdout } = await execFileAsync('python3', [
      '-c', script, 'deploy/compose/dbgpt/mcp_adapter.py',
    ]);
    expect(JSON.parse(stdout)).toMatchObject({
      tools: 3, restrictedDownstreamCalls: 0, assertionPathChecked: true,
    });
  });
});
