import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import {
  SqliteMetadataStore,
  type MetadataStore,
  type WorkflowRunRecord,
} from '../packages/platform-core/src/index.js';
import {
  WorkflowRuntime,
  DEFAULT_CONCURRENCY_LIMITS,
  InMemoryWorkflowConcurrencyPort,
  PLATFORM_CONCURRENCY_LIMIT_CAPS,
  assertRunTransition,
  canTransitionRun,
  canTransitionStep,
  resolveConcurrencyLimits,
  topologicalOrder,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowRuntimeOptions,
  type WorkflowStartRequest,
} from '../packages/workflow-core/src/index.js';

const T0 = Date.parse('2026-11-27T00:00:00.000Z');
const tenantId = 't-1';
const resources = {
  models: ['smart-model'],
  tools: ['mcp/read', 'mcp/write'],
  knowledgeScopes: ['scope-1'],
};

function startNode(): WorkflowNode {
  return { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question', 'risk'] } };
}

function llmNode(id: string, userPrompt: unknown = [{ $ref: 'input.question' }]): WorkflowNode {
  return {
    id,
    type: 'llm',
    implVersion: 1,
    config: { model: 'smart-model', userPrompt, maxOutputTokens: 128 },
  };
}

function outputNode(fields: Record<string, unknown> = { text: { $ref: 'nodes.review.output.text' } }): WorkflowNode {
  return { id: 'done', type: 'output', implVersion: 1, config: { fields } };
}

function simpleDefinition(): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: '运行时契约',
    inputSchema: {
      type: 'object',
      properties: { question: { type: 'string' }, risk: { type: 'string' } },
    },
    nodes: [startNode(), llmNode('review'), outputNode()],
    edges: [
      { id: 'e1', source: 'start', target: 'review' },
      { id: 'e2', source: 'review', target: 'done' },
    ],
  };
}

describe('状态机、稳定拓扑与并发端口', () => {
  it('运行和步骤终态不可重开，拓扑顺序不受边数组顺序影响', () => {
    expect(canTransitionRun('queued', 'running')).toBe(true);
    expect(canTransitionRun('running', 'waiting_approval')).toBe(true);
    expect(canTransitionRun('waiting_approval', 'running')).toBe(true);
    expect(canTransitionRun('succeeded', 'running')).toBe(false);
    expect(canTransitionStep('pending', 'skipped')).toBe(true);
    expect(canTransitionStep('running', 'running')).toBe(true);
    expect(canTransitionStep('failed', 'running')).toBe(false);
    expect(() => assertRunTransition('cancelled', 'running')).toThrow(/非法运行状态转换/);

    const nodes = [startNode(), llmNode('a'), llmNode('b'), outputNode({ a: { $ref: 'nodes.a.output.text' } })];
    const edges = [
      { id: 'e4', source: 'b', target: 'done' },
      { id: 'e3', source: 'a', target: 'done' },
      { id: 'e2', source: 'start', target: 'b' },
      { id: 'e1', source: 'start', target: 'a' },
    ];
    expect(topologicalOrder(nodes, edges)?.map((node) => node.id)).toEqual(['start', 'a', 'b', 'done']);
    expect(topologicalOrder(nodes, [...edges].reverse())?.map((node) => node.id)).toEqual(['start', 'a', 'b', 'done']);
  });

  it('并发端口同时隔离租户、用户和工作流，释放后可以重新获取', async () => {
    const port = new InMemoryWorkflowConcurrencyPort();
    const base = {
      runId: 'run-1', tenantId: 't-1', userId: 'u-1', workflowId: 'wf-1',
      limits: { perTenant: 1, perUser: 1, perWorkflow: 1 },
    };
    const lease = await port.acquire(base);
    expect(lease).toBeDefined();
    expect(await port.acquire({ ...base, runId: 'run-2', workflowId: 'wf-2' })).toBeUndefined();
    expect(await port.acquire({ ...base, runId: 'run-3', userId: 'u-2' })).toBeUndefined();
    expect(await port.acquire({ ...base, runId: 'run-4', userId: 'u-2', workflowId: 'wf-2' })).toBeUndefined();
    const otherTenant = await port.acquire({ ...base, runId: 'run-5', tenantId: 't-2' });
    expect(otherTenant).toBeDefined();
    await lease!.release();
    await otherTenant!.release();
    expect(await port.acquire(base)).toBeDefined();
  });

  it('并发限额被平台天花板夹住，缺省值与非法覆盖值保持原有口径', () => {
    const clamped = resolveConcurrencyLimits({ perTenant: 1000 });
    expect(clamped.perTenant).toBe(PLATFORM_CONCURRENCY_LIMIT_CAPS.perTenant);
    expect(clamped.perTenant).toBeLessThan(1000);
    expect(clamped.perUser).toBe(DEFAULT_CONCURRENCY_LIMITS.perUser);
    expect(clamped.perWorkflow).toBe(DEFAULT_CONCURRENCY_LIMITS.perWorkflow);
    expect(resolveConcurrencyLimits()).toEqual({
      perTenant: DEFAULT_CONCURRENCY_LIMITS.perTenant,
      perUser: DEFAULT_CONCURRENCY_LIMITS.perUser,
      perWorkflow: DEFAULT_CONCURRENCY_LIMITS.perWorkflow,
    });
    expect(resolveConcurrencyLimits({ perTenant: NaN, perUser: 0, perWorkflow: -1 })).toEqual({
      perTenant: DEFAULT_CONCURRENCY_LIMITS.perTenant,
      perUser: DEFAULT_CONCURRENCY_LIMITS.perUser,
      perWorkflow: DEFAULT_CONCURRENCY_LIMITS.perWorkflow,
    });
    expect(resolveConcurrencyLimits({ perTenant: 5 }).perTenant).toBe(5);
    expect(resolveConcurrencyLimits({ perUser: 2.9 }).perUser).toBe(2);
    expect(resolveConcurrencyLimits({ perUser: 0.5 }).perUser).toBe(1);
  });
});

describe('Temporal 运行创建与投影', () => {
  let store: MetadataStore;
  let clock: number;
  let sequence: number;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    clock = T0;
    sequence = 0;
    await store.upsertWorkflow({
      id: 'wf-1', tenantId, ownerId: 'u-1', name: '运行时契约', visibility: 'private',
      createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(),
    });
  });

  afterEach(async () => {
    await store.close();
  });

  function runtime(options: Partial<WorkflowRuntimeOptions> = {}): WorkflowRuntime {
    return new WorkflowRuntime({
      store,
      now: () => clock,
      createRunId: () => `run-${++sequence}`,
      createTraceId: () => `trace-${++sequence}`,
      ...options,
    });
  }

  function request(
    definition: WorkflowDefinition,
    overrides: Partial<WorkflowStartRequest> = {},
  ): WorkflowStartRequest {
    return {
      tenantId,
      workflowId: 'wf-1',
      workflowVersion: 1,
      initiatorId: 'u-1',
      identitySnapshot: { sub: 'u-1', tenantId, role: 'employee' },
      input: { question: '审查制度', risk: 'high' },
      mode: 'debug',
      definition,
      definitionChecksum: 'checksum-1',
      resources,
      ...overrides,
    };
  }

  it('启动先固化 run 和全部 pending 步骤，幂等键不会创建第二次运行', async () => {
    const executor = runtime();
    const definition = simpleDefinition();
    const firstRequest = request(definition, { idempotencyKey: 'key-1' });
    const first = await executor.start(firstRequest);
    expect(first.status).toBe('queued');
    const pending = await store.listWorkflowStepRuns(tenantId, first.id);
    expect(pending).toHaveLength(3);
    expect(pending.every((item) => item.status === 'pending' && item.attempt === 1)).toBe(true);

    expect((await executor.start(request(definition, {
      idempotencyKey: 'key-1', input: { risk: 'high', question: '审查制度' },
    }))).id).toBe(first.id);
    await expect(executor.start(request(definition, {
      idempotencyKey: 'key-1', input: { question: '另一个输入' },
    }))).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(executor.start(request(definition, {
      idempotencyKey: 'key-1', recoveredFrom: 'run-source',
    }))).rejects.toMatchObject({ code: 'idempotency_conflict' });

    const concurrent = await Promise.all([
      executor.start(request(definition, { idempotencyKey: 'key-concurrent' })),
      executor.start(request(definition, { idempotencyKey: 'key-concurrent' })),
    ]);
    expect(concurrent[0].id).toBe(concurrent[1].id);
    expect(await store.listWorkflowStepRuns(tenantId, concurrent[0].id)).toHaveLength(3);
  });

  it('启动拒绝非法输入和未完成资源鉴权的定义', async () => {
    const executor = runtime();
    const definition = simpleDefinition();
    definition.inputSchema!.required = ['question'];
    await expect(executor.start(request(definition, { input: {} })))
      .rejects.toMatchObject({ code: 'invalid_input' });
    await expect(executor.start(request(definition, { resources: undefined })))
      .rejects.toMatchObject({ code: 'resource_check_required' });
  });

  it('并发同幂等键但输入不同时必须报幂等冲突', async () => {
    const executor = runtime();
    const definition = simpleDefinition();
    const results = await Promise.allSettled([
      executor.start(request(definition, { idempotencyKey: 'key-race', input: { question: 'AAA', risk: 'high' } })),
      executor.start(request(definition, { idempotencyKey: 'key-race', input: { question: 'BBB', risk: 'high' } })),
    ]);
    const rejected = results.filter((item) => item.status === 'rejected');
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'idempotency_conflict' });
  });

  it('共享初始化失败不会牵连同键的合法请求', async () => {
    const executor = runtime();
    const definition = simpleDefinition();
    const key = 'key-shared-init-failure';
    const results = await Promise.allSettled([
      executor.start(request(definition, {
        idempotencyKey: key,
        resources: { models: [], tools: [], knowledgeScopes: [] },
      })),
      executor.start(request(definition, { idempotencyKey: key })),
    ]);
    expect(results[0].status).toBe('rejected');
    expect((results[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'invalid_definition' });
    expect(results[1].status).toBe('fulfilled');
    const run = (results[1] as PromiseFulfilledResult<WorkflowRunRecord>).value;
    expect(await store.listWorkflowRuns({ tenantId, workflowId: 'wf-1' })).toHaveLength(1);
    expect(run.status).toBe('queued');
  });

  it('运行创建时固化总截止时间，子运行取父截止时间与自身上限的较小值', async () => {
    const executor = runtime();
    const definition = simpleDefinition();
    definition.limits = { timeoutMs: 60_000, approvalTimeoutMs: 60_000 };
    const own = await executor.start(request(definition));
    expect(own.expiresAt).toBe(new Date(T0 + 60_000).toISOString());
    const child = await executor.start(request(definition, {
      idempotencyKey: 'child', expiresAt: new Date(T0 + 10_000).toISOString(),
    }));
    expect(child.expiresAt).toBe(new Date(T0 + 10_000).toISOString());
    await expect(executor.start(request(definition, { expiresAt: 'not-a-date' })))
      .rejects.toMatchObject({ code: 'invalid_run_request' });
  });

  it('执行前失败和取消都释放租约，并收口等待步骤与审批单', async () => {
    const executor = runtime({ concurrencyLimits: { perUser: 1 } });
    const definition = simpleDefinition();
    const failed = await executor.start(request(definition));
    await executor.failBeforeExecution(tenantId, failed.id, 'temporal_start_failed', 'Temporal 不可用');
    expect((await store.getWorkflowRun(tenantId, failed.id))?.status).toBe('failed');

    const waiting = await executor.start(request(definition, { idempotencyKey: 'waiting' }));
    let current = await store.transitionWorkflowRun(tenantId, waiting.id, 'queued', 0, {
      status: 'running', startedAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(),
    });
    current = await store.transitionWorkflowRun(tenantId, waiting.id, 'running', current!.lockVersion, {
      status: 'waiting_approval', updatedAt: new Date(clock).toISOString(),
    });
    const step = await store.getWorkflowStepRun(tenantId, waiting.id, 'review');
    await store.createApproval({
      id: 'approval-cancel', tenantId, userId: 'u-1', sessionId: waiting.id, traceId: waiting.traceId,
      tool: 'workflow.review', args: {}, reason: '取消收口', status: 'pending', createdAt: new Date(clock).toISOString(),
    });
    await store.upsertWorkflowStepRun(tenantId, {
      ...step!, status: 'waiting_approval', approvalId: 'approval-cancel', startedAt: new Date(clock).toISOString(),
    });
    expect((await executor.cancel(tenantId, waiting.id)).status).toBe('cancelled');
    expect(await store.getWorkflowStepRun(tenantId, waiting.id, 'review')).toMatchObject({
      status: 'failed', errorCode: 'run_cancelled',
    });
    expect((await store.getApproval('approval-cancel'))?.status).toBe('cancelled');
    const third = await executor.start(request(definition, { idempotencyKey: 'after-release' }));
    expect(third.status).toBe('queued');
    expect(current?.status).toBe('waiting_approval');
  });
});
