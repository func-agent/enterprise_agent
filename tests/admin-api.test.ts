import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { SqliteMetadataStore, type Identity } from '@eap/platform-core';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';
import { PolicyEngine, DEFAULT_POLICIES } from '../packages/gateway/src/policy/engine.js';
import { KB_UPSERT_TOOL } from '../packages/gateway/src/routes/knowledge.js';

const identities: Record<string, Identity> = {
  admin: { tenantId: 't-1', userId: 'u-admin', role: 'platform-admin', deptId: 'd', sensitivity: 'internal', scopes: [], claims: {} },
  admin2: { tenantId: 't-1', userId: 'u-admin-2', role: 'platform-admin', deptId: 'd', sensitivity: 'internal', scopes: [], claims: {} },
  manager: { tenantId: 't-1', userId: 'u-manager', role: 'manager', deptId: 'd', sensitivity: 'internal', scopes: [], claims: {} },
  manager2: { tenantId: 't-1', userId: 'u-manager-2', role: 'manager', deptId: 'd', sensitivity: 'internal', scopes: [], claims: {} },
  employee: { tenantId: 't-1', userId: 'u-employee', role: 'employee', deptId: 'd', sensitivity: 'internal', scopes: [], claims: {} },
  other: { tenantId: 't-2', userId: 'u-other', role: 'manager', deptId: 'd', sensitivity: 'internal', scopes: [], claims: {} },
  restrictedAdmin: {
    tenantId: 't-1', userId: 'u-restricted-admin', role: 'platform-admin', deptId: '', sensitivity: 'internal',
    scopes: [], claims: {}, missingAttributes: ['dept_id'],
  },
  restrictedManager: {
    tenantId: 't-1', userId: 'u-restricted-manager', role: 'manager', deptId: 'd', sensitivity: 'internal',
    scopes: [], claims: {}, missingAttributes: ['sensitivity'],
  },
};

describe('管理接口授权与审批状态迁移', () => {
  let store: SqliteMetadataStore;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;
  let mcpCalls: number;
  let audits: { kind: string; status?: string; reason?: string; detail?: Record<string, unknown> }[];
  let policy: PolicyEngine;
  /** 审计写入失败的开关（模拟对象存储 / 数据库抖动）。 */
  let auditFails = false;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    mcpCalls = 0;
    audits = [];
    auditFails = false;
    policy = new PolicyEngine();
    const ctx = {
      store,
      budget: { summary: async () => ({}) },
      audit: {
        record: async (event: { kind: string; status?: string; reason?: string; detail?: Record<string, unknown> }) => {
          if (auditFails) throw new Error('审计存储不可用');
          audits.push(event);
        },
        list: async () => [],
        reconstruct: async () => ({ events: [], traces: [] }),
      },
      policy,
      objects: {
        put: async (key: string) => ({ key, etag: 'test' }),
        exists: async () => false,
        get: async () => Buffer.from(''),
      },
      router: { listVirtualModels: async () => [] },
      mcp: {
        call: async () => {
          mcpCalls++;
          return { ok: true, content: 'ok', traceId: 'trace' };
        },
      },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const identity = identities[String(req.headers['x-test-user'])];
      if (identity) req.identity = identity;
      next();
    });
    app.use(adminRoutes(ctx as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  async function call(path: string, user: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-test-user': user, ...(init.headers ?? {}) },
    });
  }

  async function createApproval(id: string, tenantId = 't-1'): Promise<void> {
    await store.createApproval({
      id,
      tenantId,
      userId: 'u-admin',
      sessionId: 'console',
      traceId: `trace-${id}`,
      tool: KB_UPSERT_TOOL,
      args: { id: `doc-${id}`, title: 'title', content: 'content', deptId: 'd', sensitivity: 'internal' },
      reason: 'test',
      // —— 审批单**记录申请人的身份范围**（门控契约 §3 第 4 条 · 第十九批）。
      // 真实审批单由创建方（控制台路由 / HITL）写入这个字段；
      // 这里手工构造审批单，必须**按当前形态**构造。
      // ⚠ 没有这个字段的**旧形态**审批单 → 执行时 **fail-closed**（拒绝写入），
      //    那是**刻意**的行为，见 `tests/approval-write-scope.test.ts`。
      identityScope: {
        role: 'platform-admin',
        deptId: 'dept-general',
        deptIds: ['dept-general'],
        sensitivity: 'confidential',
      },
      status: 'pending',
      createdAt: new Date().toISOString(),
    });
  }

  it('普通员工不能读取管理接口', async () => {
    for (const path of ['/v1/admin/tenants', '/v1/admin/policies', '/v1/admin/agents', '/v1/admin/audit', '/v1/admin/traces']) {
      const res = await call(path, 'employee');
      expect(res.status, path).toBe(403);
    }
  });

  it('普通员工读审批列表只能拿到自己发起的单', async () => {
    // 别人发起的单：看不到
    await createApproval('by-admin');
    // 自己发起的单：对话页据此展示「等待人工确认」的只读状态。
    await store.createApproval({
      id: 'by-employee',
      tenantId: 't-1',
      userId: 'u-employee',
      sessionId: 'console',
      traceId: 'trace-by-employee',
      tool: KB_UPSERT_TOOL,
      args: { id: 'doc-mine', title: 't', content: 'c', deptId: 'd', sensitivity: 'internal' },
      reason: 'test',
      status: 'pending',
      createdAt: new Date().toISOString(),
      // —— 同上：按**当前形态**构造（带申请人的身份范围）。
      identityScope: {
        role: 'employee',
        deptId: 'dept-general',
        deptIds: ['dept-general'],
        sensitivity: 'internal',
      },
    });

    const res = await call('/v1/admin/approvals', 'employee');
    expect(res.status).toBe(200);
    const body = await res.json();
    const ids = (body.data as { id: string }[]).map((a) => a.id);
    expect(ids).toContain('by-employee');
    expect(ids).not.toContain('by-admin');
  });

  it('审批分页先过滤不可见记录，400 条新记录也挡不住最老的具名审批', async () => {
    for (let index = 0; index < 400; index += 1) {
      await store.createApproval({
        id: `hidden-${String(index).padStart(3, '0')}`, tenantId: 't-1', userId: 'u-admin',
        sessionId: 'console', traceId: `trace-hidden-${index}`, tool: 'workflow.review',
        args: { assignment: { userIds: ['someone-else'], roles: [], mode: 'any' } },
        reason: '测试', status: 'pending', createdAt: new Date(Date.now() - index * 1000).toISOString(),
      });
    }
    for (const [id, secondsAgo] of [['assigned-old', 500], ['assigned-next', 400]] as const) {
      await store.createApproval({
        id, tenantId: 't-1', userId: 'u-admin', sessionId: 'console', traceId: `trace-${id}`,
        tool: 'workflow.review',
        args: { assignment: { userIds: ['u-manager'], roles: [], mode: 'all', requiredApprovals: 1 } },
        reason: '测试', status: 'pending', createdAt: new Date(Date.now() - secondsAgo * 1000).toISOString(),
      });
    }
    const firstResponse = await call('/v1/admin/approvals?status=pending&limit=1', 'manager');
    const first = await firstResponse.json();
    expect(firstResponse.status).toBe(200);
    expect(first.data.map((item: { id: string }) => item.id)).toEqual(['assigned-next']);
    expect(first.hasNext).toBe(true);
    const secondResponse = await call(
      `/v1/admin/approvals?status=pending&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`, 'manager',
    );
    const second = await secondResponse.json();
    expect(second.data.map((item: { id: string }) => item.id)).toEqual(['assigned-old']);
    expect(second.hasNext).toBe(false);
  });

  it('主管可以查看审批但不能读取平台策略', async () => {
    expect((await call('/v1/admin/approvals', 'manager')).status).toBe(200);
    expect((await call('/v1/admin/policies', 'manager')).status).toBe(403);
  });

  it('跨租户审批按不存在处理且状态不变', async () => {
    await createApproval('cross-tenant');
    const res = await call('/v1/admin/approvals/cross-tenant/decide', 'other', {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(res.status).toBe(404);
    expect((await store.getApproval('cross-tenant'))?.status).toBe('pending');
    expect(mcpCalls).toBe(0);
  });

  it('审批只能处理一次，知识库写入不会重复执行', async () => {
    await createApproval('once');
    const approved = await call('/v1/admin/approvals/once/decide', 'manager', {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' }),
    });
    expect(approved.status).toBe(200);
    const repeated = await call('/v1/admin/approvals/once/decide', 'manager2', {
      method: 'POST',
      body: JSON.stringify({ decision: 'rejected' }),
    });
    expect(repeated.status).toBe(409);
    expect((await store.getApproval('once'))?.status).toBe('approved');
    expect(mcpCalls).toBe(1);
  });

  it('并发审批只有一个请求完成状态迁移', async () => {
    await createApproval('concurrent');
    const responses = await Promise.all([
      call('/v1/admin/approvals/concurrent/decide', 'manager', {
        method: 'POST',
        body: JSON.stringify({ decision: 'approved' }),
      }),
      call('/v1/admin/approvals/concurrent/decide', 'manager2', {
        method: 'POST',
        body: JSON.stringify({ decision: 'approved' }),
      }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(mcpCalls).toBe(1);
  });

  it('审计写失败不能把「已生效的审批决定」变成 500', async () => {
    await createApproval('audit-fail');
    auditFails = true;
    const res = await call('/v1/admin/approvals/audit-fail/decide', 'manager', {
      method: 'POST',
      body: JSON.stringify({ decision: 'approved' }),
    });
    // 票已经落库、审批单已经终态：这时候报失败，审批人重试只会拿到 409，
    // 两边对不上账。所以必须照常返回成功态。
    expect(res.status).toBe(200);
    expect((await store.getApproval('audit-fail'))?.status).toBe('approved');
  });

  it('审批单超过一页时，指派给自己的单子仍然可见', async () => {
    // 220 张别的单子 + 1 张指派给 manager 的（排在最老的位置）
    for (let index = 0; index < 220; index += 1) {
      await store.createApproval({
        id: `bulk-${String(index).padStart(3, '0')}`,
        tenantId: 't-1',
        userId: 'u-admin',
        sessionId: 'console',
        traceId: `trace-bulk-${index}`,
        tool: KB_UPSERT_TOOL,
        args: { id: `doc-bulk-${index}`, title: 't', content: 'c', deptId: 'd', sensitivity: 'internal' },
        reason: 'test',
        status: 'pending',
        createdAt: new Date(Date.now() - index * 1000).toISOString(),
      });
    }
    await store.createApproval({
      id: 'mine-oldest',
      tenantId: 't-1',
      userId: 'u-admin',
      sessionId: 'console',
      traceId: 'trace-mine',
      tool: KB_UPSERT_TOOL,
      args: {
        id: 'doc-mine', title: 't', content: 'c', deptId: 'd', sensitivity: 'internal',
        assignment: { mode: 'any', userIds: ['u-manager'], roles: [] },
      },
      reason: 'test',
      status: 'pending',
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    });
    const ids: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const path = `/v1/admin/approvals?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await call(path, 'manager');
      expect(res.status).toBe(200);
      const body = await res.json();
      ids.push(...(body.data as { id: string }[]).map((item) => item.id));
      cursor = body.nextCursor ?? undefined;
      pages += 1;
    } while (cursor);
    expect(pages).toBe(2);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('mine-oldest');
  });

  it('受限管理员不能管理或审批，审批列表也只显示本人记录', async () => {
    await createApproval('restricted-decision');
    const tenantWrite = await call('/v1/admin/tenants', 'restrictedAdmin', {
      method: 'POST', body: JSON.stringify({ id: 't-restricted', name: '不应写入' }),
    });
    expect(tenantWrite.status).toBe(403);
    expect((await tenantWrite.json()).error).toBe('identity_attributes_unconfirmed');
    expect(await store.getTenant('t-restricted')).toBeUndefined();
    expect((await call('/v1/admin/users', 'restrictedAdmin')).status).toBe(403);

    const decision = await call('/v1/admin/approvals/restricted-decision/decide', 'restrictedManager', {
      method: 'POST', body: JSON.stringify({ decision: 'approved' }),
    });
    expect(decision.status).toBe(403);
    expect((await store.getApproval('restricted-decision'))?.status).toBe('pending');
    expect(mcpCalls).toBe(0);

    const list = await call('/v1/admin/approvals', 'restrictedManager');
    expect(list.status).toBe(200);
    expect((await list.json()).data).toEqual([]);
    expect(audits.some((event) => event.reason === 'admin.identity_attributes_unconfirmed' && event.status === 'blocked')).toBe(true);
  });
});

describe('管理接口接入策略引擎', () => {
  let store: SqliteMetadataStore;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;
  let audits: { kind: string; status?: string; reason?: string; detail?: Record<string, unknown> }[];
  let policy: PolicyEngine;
  /** 审计写入失败的开关（模拟对象存储 / 数据库抖动）。 */
  let auditFails = false;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    audits = [];
    auditFails = false;
    policy = new PolicyEngine();
    const ctx = {
      store,
      budget: { summary: async () => ({}) },
      audit: {
        record: async (event: { kind: string; status?: string; reason?: string; detail?: Record<string, unknown> }) => {
          if (auditFails) throw new Error('审计存储不可用');
          audits.push(event);
        },
        list: async () => [],
        reconstruct: async () => ({ events: [], traces: [] }),
      },
      policy,
      objects: {
        put: async (key: string) => ({ key, etag: 'test' }),
        exists: async () => false,
        get: async () => Buffer.from(''),
      },
      router: { listVirtualModels: async () => [] },
      providers: { describe: () => [] },
      credentials: { list: () => [] },
      // 凭证主密钥状态（Batch 2 / C3）—— 管理接口会读它的 status/problem
      masterKey: { status: 'ok' as const, previousProblems: [] },
      mcp: { call: async () => ({ ok: true, content: 'ok', traceId: 'trace' }) },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const identity = identities[String(req.headers['x-test-user'])];
      if (identity) req.identity = identity;
      next();
    });
    app.use(adminRoutes(ctx as never));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  async function call(path: string, user: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', 'x-test-user': user, ...(init.headers ?? {}) },
    });
  }

  it('策略拒绝时管理接口返回 403 并留下 blocked 审计', async () => {
    policy.replaceAll([
      {
        id: 'deny-platform-admin',
        effect: 'deny',
        action: { service: 'admin' },
        principal: { role: 'platform-admin' },
        enabled: true,
      },
    ]);

    const res = await call('/v1/admin/tenants', 'admin');
    expect(res.status).toBe(403);
    const blocked = audits.find((a) => a.status === 'blocked');
    expect(blocked?.reason).toBe('admin.policy_denied');
    expect(blocked?.detail?.operation).toBe('GET /v1/admin/tenants');
  });

  it('策略可按接口粒度收紧，其它管理接口不受影响', async () => {
    policy.replaceAll([
      { id: 'allow-admin', effect: 'allow', action: { service: 'admin' }, enabled: true },
      {
        id: 'deny-models-read',
        effect: 'deny',
        action: { service: 'admin', operation: 'GET /v1/admin/models' },
        enabled: true,
      },
    ]);

    expect((await call('/v1/admin/models', 'admin')).status).toBe(403);
    expect((await call('/v1/admin/tenants', 'admin')).status).toBe(200);
  });

  it('角色基线仍然生效：普通员工即便策略放行也进不去', async () => {
    policy.replaceAll([{ id: 'allow-all-admin', effect: 'allow', action: { service: 'admin' }, enabled: true }]);
    expect((await call('/v1/admin/tenants', 'employee')).status).toBe(403);
  });

  it('厂商凭证清单只对管理员开放', async () => {
    expect((await call('/v1/admin/providers', 'employee')).status).toBe(403);
    expect((await call('/v1/admin/providers', 'admin')).status).toBe(200);
  });

  it('策略替换若会把自己挡在门外则拒绝（防自锁）', async () => {
    const before = policy.list().length;
    // 保留 allow-default-admin（否则先被「内置策略必须显式声明删除」拦下），
    // 只加一条把 platform-admin 拒掉的策略 → 操作员把自己挡在门外
    const kept = policy.list().filter((p) => p.id === 'allow-default-admin');
    const res = await call('/v1/admin/policies', 'admin', {
      method: 'PUT',
      body: JSON.stringify({
        policies: [
          ...kept,
          {
            id: 'deny-platform-admin',
            effect: 'deny',
            action: { service: 'admin' },
            principal: { role: 'platform-admin' },
            enabled: true,
          },
        ],
        deletedBuiltinIds: DEFAULT_POLICIES
          .filter((p) => !kept.some((k) => k.id === p.id))
          .map((p) => p.id),
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('policy_self_lock');
    expect(policy.list().length).toBe(before);
    expect(audits.some((a) => a.reason === 'policy.replace.rejected')).toBe(true);
  });

  it('只提交自定义策略会被拒：内置策略的删除必须显式声明', async () => {
    const before = policy.list().length;
    const res = await call('/v1/admin/policies', 'admin', {
      method: 'PUT',
      body: JSON.stringify({
        policies: [
          { id: 'my-custom', effect: 'allow', action: { service: 'admin' }, enabled: true },
        ],
      }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_policy');
    // 内置策略一条都没少（尤其是涉密出网拦截）
    expect(policy.list().length).toBe(before);
    expect(policy.list().some((p) => p.id === 'deny-confidential-egress')).toBe(true);
  });

  it('显式声明删除内置策略可以通过，且该策略确实消失', async () => {
    const keep = policy.list().filter((p) => p.id !== 'deny-write-tools-without-approval');
    const res = await call('/v1/admin/policies', 'admin', {
      method: 'PUT',
      body: JSON.stringify({
        policies: keep,
        deletedBuiltinIds: ['deny-write-tools-without-approval'],
      }),
    });
    expect(res.status).toBe(200);
    expect(policy.list().some((p) => p.id === 'deny-write-tools-without-approval')).toBe(false);
    // 其余内置策略仍在
    expect(policy.list().some((p) => p.id === 'deny-confidential-egress')).toBe(true);
  });

  it('审计不可用时策略替换被拒（意图审计先行，不静默生效）', async () => {
    auditFails = true;
    const res = await call('/v1/admin/policies', 'admin', {
      method: 'PUT',
      body: JSON.stringify({
        // 用一条**不会把管理员自己挡在门外**的策略（deny 只作用于 llm/chat）
        policies: [
          ...policy.list(),
          { id: 'deny-llm-chat', effect: 'deny', action: { service: 'llm', operation: 'chat' }, enabled: true },
        ],
        deletedBuiltinIds: [],
      }),
    });
    expect(res.status).toBe(503);
    // 策略**没有**被替换（审计先行 ⇒ 失败即拒）
    expect(policy.list().some((p) => p.id === 'deny-llm-chat')).toBe(false);
  });

  it('合法策略替换可以生效', async () => {
    const res = await call('/v1/admin/policies', 'admin', {
      method: 'PUT',
      body: JSON.stringify({
        policies: [
          ...policy.list(),
          {
            id: 'deny-manager',
            effect: 'deny',
            action: { service: 'admin' },
            principal: { role: 'manager' },
            enabled: true,
          },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(policy.list().map((p) => p.id)).toContain('deny-manager');
  });

  it('非法策略被拒（缺 id / effect 非法 / enabled 非布尔）', async () => {
    for (const policies of [
      [{ effect: 'allow', enabled: true }],
      [{ id: 'x', effect: 'maybe', enabled: true }],
      [{ id: 'x', effect: 'allow', enabled: 'yes' }],
    ]) {
      const res = await call('/v1/admin/policies', 'admin', {
        method: 'PUT',
        body: JSON.stringify({ policies }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('invalid_policy');
    }
  });
});

describe('外部身份接入（OIDC / 企业 IdP）登录快捷入口管理', () => {
  let store: SqliteMetadataStore;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;
  let audits: { reason?: string; detail?: Record<string, unknown> }[];

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    audits = [];
    const ctx = {
      store,
      audit: {
        record: async (event: { reason?: string; detail?: Record<string, unknown> }) => { audits.push(event); },
        list: async () => [],
        reconstruct: async () => ({ events: [], traces: [] }),
      },
      policy: new PolicyEngine(),
      objects: { put: async (key: string) => ({ key, etag: 'test' }), exists: async () => false, get: async () => Buffer.from('') },
      router: { listVirtualModels: async () => [] },
      mcp: { call: async () => ({ ok: true, content: 'ok', traceId: 'trace' }) },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const identity = identities[String(req.headers['x-test-user'])];
      if (identity) req.identity = identity;
      next();
    });
    app.use(adminRoutes(ctx as never));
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

  it('非管理员 403；默认返回环境变量来源与空 effective', async () => {
    expect((await call('/v1/admin/auth/external-idps', 'employee')).status).toBe(403);
    expect((await call('/v1/admin/auth/external-idps', 'employee', {
      method: 'PUT', body: JSON.stringify({ idps: [] }),
    })).status).toBe(403);
    expect((await call('/v1/admin/auth/external-idps', 'admin', { method: 'DELETE' })).status).toBe(200);
    const res = await call('/v1/admin/auth/external-idps', 'admin');
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { effective: unknown[]; managed: unknown; env: unknown[]; source: string };
    };
    expect(body.data.managed).toBeNull();
    expect(body.data.source).toBe('env');
    expect(body.data.effective).toEqual(body.data.env);
  });

  it('校验非法输入：非数组 / 非法 alias / 缺显示名 / 重复 / 超过 8 个', async () => {
    const cases: unknown[] = [
      undefined,
      'feishu',
      [{ alias: 'bad alias', label: '非法' }],
      [{ alias: 'ok', label: '' }],
      [{ alias: 'ok', label: '一' }, { alias: 'ok', label: '二' }],
      Array.from({ length: 9 }, (_, i) => ({ alias: `idp-${i}`, label: `源${i}` })),
    ];
    for (const idps of cases) {
      const res = await call('/v1/admin/auth/external-idps', 'admin', {
        method: 'PUT', body: JSON.stringify({ idps }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('invalid_external_idps');
    }
    expect(await store.getRuntimeSetting('auth.external_idps')).toBeUndefined();
    expect(audits).toHaveLength(0);
  });

  it('保存覆盖值、写审计并返回 managed；重置后恢复环境来源', async () => {
    const saved = await call('/v1/admin/auth/external-idps', 'admin', {
      method: 'PUT',
      body: JSON.stringify({ idps: [{ alias: 'feishu', label: '飞书' }, { alias: 'wecom', label: ' 企业微信 ' }] }),
    });
    expect(saved.status).toBe(200);
    const savedBody = (await saved.json()) as {
      data: { effective: unknown[]; managed: unknown[]; source: string };
    };
    expect(savedBody.data.source).toBe('managed');
    expect(savedBody.data.effective).toEqual([
      { alias: 'feishu', label: '飞书' },
      { alias: 'wecom', label: '企业微信' },
    ]);
    expect(savedBody.data.managed).toEqual(savedBody.data.effective);
    expect(await store.getRuntimeSetting('auth.external_idps')).toBe(JSON.stringify([
      { alias: 'feishu', label: '飞书' },
      { alias: 'wecom', label: '企业微信' },
    ]));
    expect(audits.some((event) => event.reason === 'admin.external_idps.updated')).toBe(true);

    const empty = await call('/v1/admin/auth/external-idps', 'admin', {
      method: 'PUT', body: JSON.stringify({ idps: [] }),
    });
    expect(((await empty.json()) as { data: { source: string; effective: unknown[] } }).data).toMatchObject({
      source: 'managed', effective: [],
    });

    const reset = await call('/v1/admin/auth/external-idps', 'admin', { method: 'DELETE' });
    expect(reset.status).toBe(200);
    expect(((await reset.json()) as { data: { source: string; managed: unknown } }).data).toMatchObject({
      source: 'env', managed: null,
    });
    expect(await store.getRuntimeSetting('auth.external_idps')).toBeUndefined();
    expect(audits.some((event) => event.reason === 'admin.external_idps.reset')).toBe(true);
  });
});
