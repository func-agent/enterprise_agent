/**
 * **审批的撤权 epoch 绑定**（门控契约 §3 第 14 条）。
 *
 * 审批创建时记录申请人的撤权状态；执行前网关再读一次权威源并比对：
 * 状态变化、快照非法或权威源读不到 → 拒绝执行，且**不消费审批、不调用上游**。
 *
 * 盲区：只用 SQLite 内存库与网关桩客户端；不覆盖真实 Keycloak 改权、多副本同时撤权、
 * PG 端往返（那部分由 `tests/approval-write-scope.test.ts` 覆盖）。
 */
import { describe, expect, it } from 'vitest';
import {
  SqliteMetadataStore,
  type ApprovalRequest,
  type Identity,
  type MetadataStore,
  type ToolSpec,
} from '@eap/platform-core';
import { HitlManager } from '../packages/agent-core/src/hitl.js';
import { GuardrailService } from '../packages/gateway/src/guardrails/index.js';
import { McpRegistry } from '../packages/gateway/src/mcp/registry.js';

const identity: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'dept-east',
  scopes: [], sensitivity: 'internal', claims: {},
};

const tool: ToolSpec = {
  name: 'business.write.submit_expense', description: '写操作',
  inputSchema: { type: 'object' }, serverId: 'business',
  requiresConfirmation: true, readOnly: false, sensitivity: 'internal',
};

async function fixture() {
  const store = new SqliteMetadataStore(':memory:');
  await store.init();
  await store.upsertTenant({
    id: 't-1', name: '租户', models: [], tools: [], knowledgeBases: [],
    monthlyBudgetUsd: 0, monthlyTokenBudget: 0, enabled: true,
  });
  const calls: string[] = [];
  const clients = {
    listServers: () => [{ id: 'business' }],
    listToolsCached: async () => [tool],
    callTool: async () => {
      calls.push(tool.name);
      return { content: 'written', isError: false };
    },
  };
  const registry = new McpRegistry(
    clients as never,
    store,
    { evaluate: () => ({ allowed: true, matched: [] }) } as never,
    new GuardrailService(),
    { record: async () => undefined } as never,
    { check: async () => ({ allowed: true, action: 'none' }) } as never,
  );
  const approval = await new HitlManager(store).request({
    identity, sessionId: 's-1', traceId: 'trace-1', tool: tool.name,
    args: { amount: 100, title: '审批 epoch' }, reason: '测试',
  });
  await store.transitionApproval(approval.id, 't-1', 'pending', { status: 'approved' });
  const approved = (await store.getApproval(approval.id))!;
  const input = {
    identity, serverId: 'business', toolName: tool.name, args: approval.args,
    traceId: 'trace-1', sessionId: 's-1', approvalId: approval.id,
  };
  return { store, registry, calls, approved, input };
}

describe('审批 epoch：创建快照与两端读取', () => {
  it('新审批记录 0/0，补建未撤权基线后仍兼容', async () => {
    const { store, approved, input, registry, calls } = await fixture();
    try {
      expect(approved.authorizationEpoch).toEqual({ epoch: 0, revokedAt: 0 });
      await store.ensureAuthEpoch('t-1', 'u-1', 'baseline');
      const result = await registry.call(input);
      expect(result.ok).toBe(true);
      expect(calls).toEqual([tool.name]);
    } finally {
      await store.close();
    }
  });

  it('已有基线会原样打包进审批单，args 不混入平台字段', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    try {
      await store.ensureAuthEpoch('t-1', 'u-1', 'baseline');
      const approval = await new HitlManager(store).request({
        identity, sessionId: 's-1', traceId: 'trace-1', tool: tool.name, args: {}, reason: '测试',
      });
      const got = (await store.getApproval(approval.id))!;
      expect(got.authorizationEpoch).toEqual({ epoch: 1, revokedAt: 0 });
      expect(got.args).toEqual({});
      expect(got.args).not.toHaveProperty('authorizationEpoch');
    } finally {
      await store.close();
    }
  });
});

describe('审批 epoch：执行前统一复核', () => {
  it('未撤权时正常执行并消费审批', async () => {
    const { store, registry, calls, approved, input } = await fixture();
    try {
      const result = await registry.call(input);
      expect(result.ok).toBe(true);
      expect(calls).toEqual([tool.name]);
      expect((await store.getApproval(approved.id))!.status).toBe('executed');
    } finally {
      await store.close();
    }
  });

  it('创建后撤权：拒绝执行、上游零调用、审批不被消费', async () => {
    const { store, registry, calls, approved, input } = await fixture();
    try {
      await store.bumpAuthEpoch('t-1', 'u-1');
      const result = await registry.call(input);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('approval_authorization_changed');
      expect(calls).toEqual([]);
      expect((await store.getApproval(approved.id))!.status).toBe('approved');
    } finally {
      await store.close();
    }
  });

  it('权威源读取失败：fail-closed，不消费审批', async () => {
    const { store, registry, calls, approved, input } = await fixture();
    const failing = Object.create(store) as MetadataStore;
    failing.getAuthEpoch = async () => { throw new Error('epoch unavailable'); };
    const guarded = new McpRegistry(
      {
        listServers: () => [{ id: 'business' }],
        listToolsCached: async () => [tool],
        callTool: async () => { throw new Error('不应调用'); },
      } as never,
      failing,
      { evaluate: () => ({ allowed: true, matched: [] }) } as never,
      new GuardrailService(),
      { record: async () => undefined } as never,
      { check: async () => ({ allowed: true, action: 'none' }) } as never,
    );
    try {
      const result = await guarded.call(input);
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('approval_authorization_unavailable');
      expect(calls).toEqual([]);
      expect((await store.getApproval(approved.id))!.status).toBe('approved');
    } finally {
      await store.close();
    }
  });

  it('旧审批没有快照：从未撤权时兼容，发生撤权后拒绝', async () => {
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const approval: ApprovalRequest = {
      id: 'legacy-approval', tenantId: 't-1', userId: 'u-1', sessionId: 's-1', traceId: 'trace-1',
      tool: tool.name, args: {}, reason: '旧审批', status: 'approved', createdAt: new Date().toISOString(),
    };
    try {
      await store.createApproval(approval);
      expect((await store.getApproval(approval.id))!.authorizationEpoch).toBeUndefined();
      await store.bumpAuthEpoch('t-1', 'u-1');
      const { approvalAuthorizationEpochMatches } = await import('@eap/platform-core');
      const current = await store.getAuthEpoch('t-1', 'u-1');
      expect(approvalAuthorizationEpochMatches(undefined, current)).toBe(false);
    } finally {
      await store.close();
    }
  });
});
