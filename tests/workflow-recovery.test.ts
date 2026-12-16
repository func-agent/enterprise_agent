import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HitlManager,
  TemporalWorkflowService,
} from '../packages/agent-core/src/index.js';
import { InMemoryWorkflowConcurrencyPort, type WorkflowDefinition } from '@eap/workflow-core';
import {
  SqliteMetadataStore,
  type Identity,
  type ToolSpec,
  type WorkflowRunRecord,
} from '../packages/platform-core/src/index.js';
import { createTemporalClientStub } from './helpers/linear-workflow.js';

const identity: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'd-1',
  sensitivity: 'internal', scopes: [], claims: {},
};

function definition(): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: '检查点恢复',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } } },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
      { id: 'write', type: 'tool', implVersion: 1, config: { serverId: 'mcp', tool: 'write', args: {} } },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: { content: { $ref: 'nodes.write.output.content' } } } },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'write' },
      { id: 'e2', source: 'write', target: 'done' },
    ],
  };
}

describe('Temporal 人工检查点恢复', () => {
  let store: SqliteMetadataStore;
  let services: TemporalWorkflowService[];
  let client: ReturnType<typeof createTemporalClientStub>;
  let gateway: { listTools: ReturnType<typeof vi.fn>; chat: ReturnType<typeof vi.fn>; callTool: ReturnType<typeof vi.fn> };

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: 't-1', name: '租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 0, monthlyTokenBudget: 0, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-1', tenantId: 't-1', ownerId: 'u-1', name: '流程', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const writeTool: ToolSpec = {
      name: 'write', description: '写工具', inputSchema: { type: 'object' }, serverId: 'mcp',
      requiresConfirmation: true, sensitivity: 'internal',
    };
    gateway = {
      listTools: vi.fn().mockResolvedValue([writeTool]),
      chat: vi.fn(),
      callTool: vi.fn(),
    };
    services = [];
    client = createTemporalClientStub();
  });

  afterEach(async () => {
    for (const service of services.reverse()) await service.close();
    await store.close();
  });

  function service(): TemporalWorkflowService {
    const value = new TemporalWorkflowService({
      store,
      gateway: gateway as any,
      hitl: new HitlManager(store),
      concurrency: new InMemoryWorkflowConcurrencyPort(),
      client,
    });
    services.push(value);
    return value;
  }

  async function seedTerminalRun(
    id: string,
    status: 'failed' | 'interrupted',
    sideEffectUnknown = false,
    expiresAt?: string,
    createdAt?: string,
    timeoutMs = 86_400_000,
  ): Promise<WorkflowRunRecord> {
    const now = new Date().toISOString();
    const graph = definition();
    graph.limits = { timeoutMs, approvalTimeoutMs: timeoutMs };
    const run: WorkflowRunRecord = {
      id, tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1,
      initiatorId: 'u-1', identitySnapshot: { role: 'employee', deptId: 'd-1' },
      input: { question: '恢复' }, mode: 'debug', status,
      definitionSnapshot: graph, definitionChecksum: 'checksum', traceId: `trace-${id}`,
      lockVersion: 1, createdAt: createdAt ?? now, startedAt: now, endedAt: now, updatedAt: now,
      expiresAt,
    };
    expect(await store.insertWorkflowRun(run)).toBe(true);
    for (const step of [
      {
        id: `${id}:start`, runId: id, nodeId: 'start', attempt: 1, status: 'succeeded' as const,
        output: { question: '恢复' }, sideEffectUnknown: false, createdAt: now, startedAt: now, endedAt: now, updatedAt: now,
      },
      {
        id: `${id}:write`, runId: id, nodeId: 'write', attempt: 1, status: 'succeeded' as const,
        output: { ok: true, content: '已写入' }, sideEffectUnknown: false,
        createdAt: now, startedAt: now, endedAt: now, updatedAt: now,
      },
      {
        id: `${id}:done`, runId: id, nodeId: 'done', attempt: 1, status: 'failed' as const,
        errorCode: 'temporary', errorMessage: '临时失败', sideEffectUnknown,
        createdAt: now, startedAt: now, endedAt: now, updatedAt: now,
      },
    ]) {
      expect(await store.upsertWorkflowStepRun('t-1', step)).toBe(true);
    }
    return run;
  }

  it.each(['failed', 'interrupted'] as const)('%s 运行可由原发起人恢复，已成功写节点保留为检查点', async (status) => {
    const instance = service();
    const source = await seedTerminalRun(`run-${status}`, status);
    const result = await instance.recoverRun('t-1', source.id, identity, 'new-token');
    expect(result.run.id).not.toBe(source.id);
    expect(result.run).toMatchObject({
      status: 'queued', recoveredFrom: source.id, workflowVersion: 1,
      input: { question: '恢复' }, initiatorId: 'u-1',
    });
    expect((await store.getWorkflowRun('t-1', source.id))?.status).toBe(status);
    expect((await store.getWorkflowStepRun('t-1', source.id, 'write'))?.status).toBe('succeeded');
  });

  it('恢复继承源运行的剩余期限；源运行已到期则重开一段，不开出一出生就秒失败的运行', async () => {
    const instance = service();
    // 源运行已到期：超时正是恢复的典型场景，不能直接拒绝；
    // 但也不能把已经过去的期限传下去（那会让恢复出来的运行一出生就失败）。
    const expired = await seedTerminalRun(
      'run-expired', 'failed', false, new Date(Date.now() - 60_000).toISOString(),
    );
    const recovered = await instance.recoverRun('t-1', expired.id, identity, 'token');
    expect(Date.parse(recovered.run.expiresAt!)).toBeGreaterThan(Date.now());

    // 源运行还有剩余：继承它，不是「新的 24 小时」
    const alive = await seedTerminalRun(
      'run-alive', 'failed', false, new Date(Date.now() + 3_600_000).toISOString(),
    );
    const result = await instance.recoverRun('t-1', alive.id, identity, 'token');
    expect(result.run.expiresAt).toBe(alive.expiresAt);
  });

  it('无 expiresAt 的旧运行按原定义期限计算剩余时间，不回退到 24 小时', async () => {
    const instance = service();
    const source = await seedTerminalRun(
      'run-legacy-deadline', 'failed', false, undefined, new Date(Date.now() - 30_000).toISOString(), 60_000,
    );
    const before = Date.now();
    const result = await instance.recoverRun('t-1', source.id, identity, 'token');
    const remaining = Date.parse(result.run.expiresAt!) - before;
    expect(remaining).toBeGreaterThan(20_000);
    expect(remaining).toBeLessThanOrEqual(31_000);
  });

  it('其他用户和管理员都不能代替发起人恢复', async () => {
    const instance = service();
    const source = await seedTerminalRun('run-other', 'interrupted');
    const other = { ...identity, userId: 'u-other' };
    const admin = { ...identity, userId: 'u-admin', role: 'admin' };
    await expect(instance.recoverRun('t-1', source.id, other, 'token'))
      .rejects.toMatchObject({ code: 'run_not_found' });
    await expect(instance.recoverRun('t-1', source.id, admin, 'token'))
      .rejects.toMatchObject({ code: 'resume_identity_mismatch' });
  });

  it('非终态运行不能创建恢复运行', async () => {
    const instance = service();
    const source = await seedTerminalRun('run-running', 'failed');
    // 状态机不允许直接重开，这里用独立 running 记录验证恢复入口。
    const now = new Date().toISOString();
    await store.insertWorkflowRun({
      ...source, id: 'run-active', status: 'running', endedAt: undefined,
      lockVersion: 0, createdAt: now, updatedAt: now,
    });
    await expect(instance.recoverRun('t-1', 'run-active', identity, 'token'))
      .rejects.toMatchObject({ code: 'invalid_run_state' });
  });

  it('结果不明的写在创建新运行之前失败关闭，不存在确认后绕过的入口', async () => {
    const instance = service();
    const source = await seedTerminalRun('run-unknown', 'failed', true);
    const before = await store.listWorkflowRuns({ tenantId: 't-1', workflowId: 'wf-1' });
    await expect(instance.recoverRun('t-1', source.id, identity, 'token'))
      .rejects.toMatchObject({ code: 'side_effect_unknown' });
    const after = await store.listWorkflowRuns({ tenantId: 't-1', workflowId: 'wf-1' });
    expect(after).toHaveLength(before.length);
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('并发恢复使用同一幂等键，只创建一条新运行', async () => {
    const instance = service();
    const source = await seedTerminalRun('run-idempotent', 'interrupted');
    const [first, second] = await Promise.all([
      instance.recoverRun('t-1', source.id, identity, 'token'),
      instance.recoverRun('t-1', source.id, identity, 'token'),
    ]);
    expect(first.run.id).toBe(second.run.id);
    const recovered = await store.listWorkflowRuns({
      tenantId: 't-1', workflowId: 'wf-1', recoveredFrom: source.id,
    });
    expect(recovered).toHaveLength(1);
  });
});
