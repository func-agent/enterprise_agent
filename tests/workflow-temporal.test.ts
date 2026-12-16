import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { bundleWorkflowCode, Worker } from '@temporalio/worker';
import {
  createWorkflowNodeHandlers,
  GatewayRequestError,
  HitlManager,
  TemporalWorkflowService,
  WorkflowReconciler,
} from '../packages/agent-core/src/index.js';
import {
  InMemoryWorkflowConcurrencyPort,
  WorkflowRuntime,
  type WorkflowConcurrencyRequest,
  type WorkflowDefinition,
} from '@eap/workflow-core';
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import { createWorkflowActivities } from '../packages/workflow-worker/src/activities.js';

import { createTemporalClientStub } from './helpers/linear-workflow.js';

function definition(withLlm: boolean): WorkflowDefinition {
  const nodes: WorkflowDefinition['nodes'] = [
    { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
  ];
  const edges: WorkflowDefinition['edges'] = [];
  if (withLlm) {
    nodes.push({
      id: 'review', type: 'llm', implVersion: 1,
      config: { model: 'smart-model', userPrompt: [{ $ref: 'input.question' }] },
    });
    edges.push({ id: 'e1', source: 'start', target: 'review' });
  }
  nodes.push({
    id: 'done', type: 'output', implVersion: 1,
    config: { fields: { text: { $ref: withLlm ? 'nodes.review.output.text' : 'input.question' } } },
  });
  edges.push({ id: 'e2', source: withLlm ? 'review' : 'start', target: 'done' });
  return {
    schemaVersion: 1,
    name: 'Temporal Activity 验证',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    nodes,
    edges,
  };
}

describe('Temporal 工作流执行适配', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    await store.close();
    vi.restoreAllMocks();
  });

  it('Temporal Workflow 可以打成确定性沙箱包', async () => {
    const bundle = await bundleWorkflowCode({
      // 不能写死仓库绝对路径：CI 的工作目录是 /home/runner/work/...，
      // 写死 /opt/agent 只会「本机过、CI 挂」。
      workflowsPath: fileURLToPath(new URL('../packages/workflow-worker/src/workflows.ts', import.meta.url)),
    });
    expect(bundle.code.length).toBeGreaterThan(1000);
  }, 30000);

  it('当前 Worker 可以原生重放旧版 FIFO 拓扑历史', async () => {
    const bundle = await bundleWorkflowCode({
      workflowsPath: fileURLToPath(new URL('../packages/workflow-worker/src/workflows.ts', import.meta.url)),
    });
    const history = JSON.parse(await readFile(
      fileURLToPath(new URL('./fixtures/workflow-legacy-topology-history.json', import.meta.url)), 'utf8',
    ));
    await expect(Worker.runReplayHistory({
      workflowBundle: bundle,
      replayName: 'eap-legacy-topology',
    }, history, 'eap-legacy-history-1797382050273-08df459a289c28')).resolves.toBeUndefined();
  }, 30000);

  it('触发器旧历史重放不会新增子运行失败收尾 Activity', async () => {
    const bundle = await bundleWorkflowCode({
      workflowsPath: fileURLToPath(new URL('../packages/workflow-worker/src/workflows.ts', import.meta.url)),
    });
    const history = JSON.parse(await readFile(
      fileURLToPath(new URL('./fixtures/workflow-legacy-trigger-history.json', import.meta.url)), 'utf8',
    ));
    await expect(Worker.runReplayHistory({
      workflowBundle: bundle,
      replayName: 'eap-legacy-trigger',
    }, history, 'eap-legacy-trigger-failure-1797383454645-951ddc7330f23')).resolves.toBeUndefined();
  }, 30000);

  it('单节点 Activity 能完成输入与输出并释放并发租约', async () => {
    const concurrency = new InMemoryWorkflowConcurrencyPort();
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const hitl = new HitlManager(store);
    const runtime = new WorkflowRuntime({
      store,
      handlers: createWorkflowNodeHandlers(gateway as any, hitl, store),
      concurrency,
    });
    await store.upsertWorkflow({
      id: 'wf-1', tenantId: 't-1', ownerId: 'u-1', name: '测试', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    let token: string | undefined;
    const run = await runtime.start({
      tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: { question: 'hello' }, mode: 'debug', definition: definition(false), definitionChecksum: 'v1',
      onLease: (lease) => { token = lease.token; },
    });
    const activities = createWorkflowActivities({
      store, gateway: gateway as any, hitl, concurrency, maxRepairs: 0,
      activityContext: { cancellationSignal: new AbortController().signal, heartbeat: () => {} },
    });
    const args = { tenantId: 't-1', runId: run.id, concurrencyToken: token };
    await activities.begin(args);
    expect((await activities.execute({ ...args, nodeId: 'start' })).kind).toBe('success');
    expect((await activities.execute({ ...args, nodeId: 'done' })).kind).toBe('success');
    await activities.finish({ ...args, target: 'succeeded' });
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('succeeded');
    expect((await store.getWorkflowStepRun('t-1', run.id, 'done'))?.output).toEqual({ text: 'hello' });
  });

  it('检查点恢复复用成功节点输出，失败节点保持 pending', async () => {
    const concurrency = new InMemoryWorkflowConcurrencyPort();
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const hitl = new HitlManager(store);
    const runtime = new WorkflowRuntime({
      store,
      handlers: createWorkflowNodeHandlers(gateway as any, hitl, store),
      concurrency,
    });
    await store.upsertWorkflow({
      id: 'wf-recovery', tenantId: 't-1', ownerId: 'u-1', name: '恢复', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const source = await runtime.start({
      tenantId: 't-1', workflowId: 'wf-recovery', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: { question: '保留我' }, mode: 'debug', definition: definition(false), definitionChecksum: 'v1',
    });
    const activities = createWorkflowActivities({
      store, gateway: gateway as any, hitl, concurrency, maxRepairs: 0,
      activityContext: { cancellationSignal: new AbortController().signal, heartbeat: () => {} },
    });
    const sourceArgs = { tenantId: 't-1', runId: source.id };
    await activities.begin(sourceArgs);
    expect((await activities.execute({ ...sourceArgs, nodeId: 'start' })).kind).toBe('success');
    await activities.failStep({ ...sourceArgs, nodeId: 'done', code: 'temporary', message: '临时失败' });
    await activities.finish({ ...sourceArgs, target: 'failed', code: 'temporary', message: '临时失败' });
    let token: string | undefined;
    const target = await runtime.start({
      tenantId: 't-1', workflowId: 'wf-recovery', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: { question: '保留我' }, mode: 'debug', definition: definition(false), definitionChecksum: 'v1',
      recoveredFrom: source.id,
      onLease: (lease) => { token = lease.token; },
    });
    const recovered = await activities.restoreRecoveredSteps({
      tenantId: 't-1', runId: target.id, sourceRunId: source.id, concurrencyToken: token,
    });
    expect(recovered.map((step) => step.nodeId)).toEqual(['done', 'start']);
    expect((await store.getWorkflowStepRun('t-1', target.id, 'start'))).toMatchObject({
      status: 'succeeded', output: { question: '保留我' },
    });
    expect((await store.getWorkflowStepRun('t-1', target.id, 'done'))?.status).toBe('pending');
  });

  it('临时失败保持 running，Temporal 重试后才进入成功终态', async () => {
    const concurrency = new InMemoryWorkflowConcurrencyPort();
    const gateway = {
      listTools: vi.fn().mockResolvedValue([]),
      chat: vi.fn()
        .mockRejectedValueOnce(new GatewayRequestError('temporary', 503, 'unavailable'))
        .mockResolvedValueOnce({ content: '通过', toolCalls: [], promptTokens: 1, completionTokens: 1 }),
    };
    const hitl = new HitlManager(store);
    const runtime = new WorkflowRuntime({
      store,
      handlers: createWorkflowNodeHandlers(gateway as any, hitl, store),
      concurrency,
    });
    await store.upsertWorkflow({
      id: 'wf-2', tenantId: 't-1', ownerId: 'u-1', name: '测试', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    let token: string | undefined;
    const run = await runtime.start({
      tenantId: 't-1', workflowId: 'wf-2', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: { question: 'hello' }, mode: 'debug', definition: definition(true), definitionChecksum: 'v1',
      resources: { models: ['smart-model'], tools: [], knowledgeScopes: [] },
      onLease: (lease) => { token = lease.token; },
    });
    const activities = createWorkflowActivities({
      store, gateway: gateway as any, hitl, concurrency, maxRepairs: 0,
      activityContext: { cancellationSignal: new AbortController().signal, heartbeat: () => {} },
    });
    const args = { tenantId: 't-1', runId: run.id, concurrencyToken: token };
    await activities.begin(args);
    expect((await activities.execute({ ...args, nodeId: 'start' })).kind).toBe('success');
    const failed = await activities.execute({ ...args, nodeId: 'review' });
    expect(failed).toMatchObject({ kind: 'failed', retryable: true });
    expect((await store.getWorkflowStepRun('t-1', run.id, 'review'))?.status).toBe('running');
    const succeeded = await activities.execute({ ...args, nodeId: 'review', retry: true });
    expect(succeeded.kind).toBe('success');
    expect((await activities.execute({ ...args, nodeId: 'done' })).kind).toBe('success');
    await activities.finish({ ...args, target: 'succeeded' });
    expect(gateway.chat).toHaveBeenCalledTimes(2);
    expect((await store.getWorkflowStepRun('t-1', run.id, 'review'))).toMatchObject({
      status: 'succeeded', attempt: 2,
    });
  });

  it('循环迭代复用父租约，Webhook 创建运行失败后允许重新投递', async () => {
    const concurrency = new InMemoryWorkflowConcurrencyPort();
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const hitl = new HitlManager(store);
    const runtime = new WorkflowRuntime({
      store, handlers: createWorkflowNodeHandlers(gateway as any, hitl, store), concurrency,
    });
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-loop', tenantId: 't-1', ownerId: 'u-1', name: '循环', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const parent = await runtime.start({
      tenantId: 't-1', workflowId: 'wf-loop', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: { question: 'hello' }, mode: 'debug', definition: definition(false), definitionChecksum: 'v1',
    });
    const activities = createWorkflowActivities({
      store, gateway: gateway as any, hitl, concurrency,
      activityContext: { cancellationSignal: new AbortController().signal, heartbeat: () => {} },
    });
    const start = vi.spyOn(WorkflowRuntime.prototype, 'start');
    await activities.createLoopIteration({
      tenantId: 't-1', runId: parent.id, nodeId: 'loop', index: 0,
      definition: definition(false), input: { question: 'hello' },
    });
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ parentRunId: parent.id, reuseParentLease: true }));

    expect(await store.claimWebhookReceipt('t-1', 'trigger-1', 'event-1', new Date().toISOString())).toBe(true);
    vi.spyOn(store, 'getWorkflowTrigger').mockRejectedValueOnce(new Error('temporary store failure'));
    await expect(activities.createTriggeredRun({
      tenantId: 't-1', triggerId: 'trigger-1', eventId: 'event-1', input: {},
    })).rejects.toThrow('temporary store failure');
    expect(await store.claimWebhookReceipt('t-1', 'trigger-1', 'event-1', new Date().toISOString())).toBe(true);
  });

  it('幂等重试遇到 Temporal 已启动，不会把原运行误判为失败', async () => {
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-idempotent', tenantId: 't-1', ownerId: 'u-1', name: '幂等启动', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const started = new Error('Workflow execution already started');
    started.name = 'WorkflowExecutionAlreadyStartedError';
    const startTemporal = vi.fn().mockRejectedValue(started);
    const client = { workflow: { start: startTemporal, getHandle: vi.fn() } } as any;
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const service = new TemporalWorkflowService({
      store, gateway: gateway as any, hitl: new HitlManager(store),
      concurrency: new InMemoryWorkflowConcurrencyPort(), client,
    });
    const failBeforeExecution = vi.spyOn(service.runtime, 'failBeforeExecution');
    const identity = {
      tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'd-1',
      sensitivity: 'internal' as const, scopes: [], claims: {},
    };
    const request = {
      tenantId: 't-1', workflowId: 'wf-idempotent', workflowVersion: 1, initiatorId: 'u-1',
      input: { question: 'hello' }, mode: 'debug' as const, definition: definition(false),
      definitionChecksum: 'v1', idempotencyKey: 'same-request',
    };
    const first = await service.start(request, identity, 'token');
    const second = await service.start(request, identity, 'token');
    expect(second.id).toBe(first.id);
    await vi.waitFor(() => expect(startTemporal).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(failBeforeExecution).not.toHaveBeenCalled();
    expect((await store.getWorkflowRun('t-1', first.id))?.status).toBe('queued');
    await service.close();
  });

  it('Temporal 初始化只重建并发计数，不改动在途运行', async () => {
    const memory = new InMemoryWorkflowConcurrencyPort();
    const rebuild = vi.fn().mockResolvedValue(1);
    const concurrency = Object.assign(memory, { rebuild });
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const hitl = new HitlManager(store);
    await store.upsertWorkflow({
      id: 'wf-init', tenantId: 't-1', ownerId: 'u-1', name: '初始化', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const runtime = new WorkflowRuntime({
      store, handlers: createWorkflowNodeHandlers(gateway as any, hitl, store), concurrency,
    });
    const run = await runtime.start({
      tenantId: 't-1', workflowId: 'wf-init', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: { question: '继续' }, mode: 'debug', definition: definition(false), definitionChecksum: 'v1',
    });
    await runtime.beginTemporalRun('t-1', run.id);
    const service = new TemporalWorkflowService({
      store, gateway: gateway as any, hitl, concurrency, client: {} as any,
    });
    await service.initialize();
    expect(rebuild).toHaveBeenCalledTimes(1);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('running');
    await service.close();
  });

  it('对账翻过 50 条边界，单条失败不阻断其它运行且下轮会重试', async () => {
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-reconcile', tenantId: 't-1', ownerId: 'u-1', name: '对账', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const stale = Date.now() - 120_000;
    for (let index = 0; index < 55; index += 1) {
      const timestamp = new Date(stale + index * 1000).toISOString();
      expect(await store.insertWorkflowRun({
        id: `run-${String(index).padStart(2, '0')}`, tenantId: 't-1', workflowId: 'wf-reconcile',
        workflowVersion: 1, initiatorId: 'u-1', identitySnapshot: {}, input: {}, mode: 'debug',
        status: 'queued', definitionSnapshot: definition(false), definitionChecksum: 'v1',
        traceId: `trace-${index}`, lockVersion: 0, createdAt: timestamp, updatedAt: timestamp,
      })).toBe(true);
    }
    let failedOnce = false;
    const settled: string[] = [];
    const reconciler = new WorkflowReconciler({
      store,
      temporal: { state: vi.fn().mockResolvedValue('closed') },
      staleMs: 10_000,
      settleRun: async (run, reason) => {
        if (run.id === 'run-54' && !failedOnce) {
          failedOnce = true;
          throw new Error('temporary lease failure');
        }
        settled.push(run.id);
        await store.transitionWorkflowRun(run.tenantId, run.id, run.status, run.lockVersion, {
          status: 'interrupted', errorCode: reason.code, errorMessage: reason.message,
          endedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        });
      },
    });
    const now = Date.now();
    expect(await reconciler.reconcileOnce(now)).toEqual({ checked: 55, fixed: 54 });
    expect(await reconciler.reconcileOnce(now)).toEqual({ checked: 1, fixed: 1 });
    expect(settled).toHaveLength(55);
    expect(settled.filter((id) => id === 'run-54')).toHaveLength(1);
  });

  it('没有租约令牌的老运行也要能被收口（跳开发放，不当故障）', async () => {
    const memory = new InMemoryWorkflowConcurrencyPort();
    const release = vi.fn<(runKey: string, token?: string) => Promise<boolean>>()
      .mockImplementation(async (key, token) => memory.release(key, token));
    const concurrency = {
      acquire: (request: WorkflowConcurrencyRequest) => memory.acquire(request),
      release,
    };
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const service = new TemporalWorkflowService({ store, gateway: gateway as any, hitl: new HitlManager(store), concurrency, client: createTemporalClientStub() });
    await store.upsertWorkflow({
      id: 'wf-legacy', tenantId: 't-1', ownerId: 'u-1', name: '老运行', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const graph: WorkflowDefinition = {
      schemaVersion: 1, name: '老流程',
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ],
      edges: [{ id: 'e1', source: 'start', target: 'done' }],
    };
    const run = await service.runtime.start({
      tenantId: 't-1', workflowId: 'wf-legacy', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: {}, mode: 'debug', definition: graph, definitionChecksum: 'v1',
    });
    // 模拟「令牌落库之前创建的运行」：记录里没有令牌
    expect(run.concurrencyToken).toBeTruthy();
    await store.setWorkflowRunConcurrencyToken('t-1', run.id, undefined);
    await store.transitionWorkflowRun('t-1', run.id, 'queued', 0, {
      status: 'running', updatedAt: new Date().toISOString(),
    });
    const running = await store.getWorkflowRun('t-1', run.id);
    expect(running?.concurrencyToken).toBeUndefined();

    // 收口必须成功：没有令牌就跳开发放，**不能**当成故障一直重试
    await service.settleReconciledRun(running!, { code: 'workflow_missing', message: 'Temporal 已不存在' });
    expect(await store.getWorkflowRun('t-1', run.id)).toMatchObject({
      status: 'interrupted', errorCode: 'workflow_missing',
    });
    // 没有令牌就**根本不碰释放**：带空令牌去释放会被并发端口拒绝，
    // 硬试只会把「不是持有者」误报成故障，导致对账一直重试。
    expect(release).not.toHaveBeenCalled();
  });

  it('释放被拒（不是租约持有者）时仍然收口投影，不再无限重试', async () => {
    const release = vi.fn<(runKey: string, token?: string) => Promise<boolean>>()
      .mockResolvedValue(false);
    const rebuild = vi.fn(async () => 0);
    const concurrency = {
      acquire: (request: WorkflowConcurrencyRequest) => new InMemoryWorkflowConcurrencyPort().acquire(request),
      release,
      rebuild,
    };
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const service = new TemporalWorkflowService({ store, gateway: gateway as any, hitl: new HitlManager(store), concurrency, client: createTemporalClientStub() });
    await store.upsertWorkflow({
      id: 'wf-rejected', tenantId: 't-1', ownerId: 'u-1', name: '释放被拒', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const graph: WorkflowDefinition = {
      schemaVersion: 1, name: '流程',
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ],
      edges: [{ id: 'e1', source: 'start', target: 'done' }],
    };
    const run = await service.runtime.start({
      tenantId: 't-1', workflowId: 'wf-rejected', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: {}, mode: 'debug', definition: graph, definitionChecksum: 'v1',
    });
    await store.transitionWorkflowRun('t-1', run.id, 'queued', 0, {
      status: 'running', updatedAt: new Date().toISOString(),
    });
    const running = await store.getWorkflowRun('t-1', run.id);
    // 「被拒」不是临时故障：投影必须收口，否则这条运行永远是非终态。
    await expect(service.settleReconciledRun(running!, {
      code: 'workflow_closed_without_projection', message: 'Temporal 已关闭',
    })).resolves.toBeUndefined();
    expect(await store.getWorkflowRun('t-1', run.id)).toMatchObject({
      status: 'interrupted', errorCode: 'workflow_closed_without_projection',
    });
    expect(rebuild).toHaveBeenCalledTimes(1);
  });

  it('对账先释放租约再收口，并关闭等待步骤与审批单', async () => {
    const memory = new InMemoryWorkflowConcurrencyPort();
    const release = vi.fn<(runKey: string, token?: string) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('Redis temporarily unavailable'))
      .mockImplementation(async (key, token) => memory.release(key, token));
    const concurrency = {
      acquire: (request: WorkflowConcurrencyRequest) => memory.acquire(request),
      release,
    };
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const service = new TemporalWorkflowService({ store, gateway: gateway as any, hitl: new HitlManager(store), concurrency, client: createTemporalClientStub() });
    await store.upsertWorkflow({
      id: 'wf-settle', tenantId: 't-1', ownerId: 'u-1', name: '对账收口', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const graph: WorkflowDefinition = {
      schemaVersion: 1, name: '审批',
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'review', type: 'approval', implVersion: 1, config: {} },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ],
      edges: [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    };
    const run = await service.runtime.start({
      tenantId: 't-1', workflowId: 'wf-settle', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: {}, mode: 'debug', definition: graph, definitionChecksum: 'v1',
    });
    expect(run.concurrencyToken).toBeTruthy();
    const running = await store.transitionWorkflowRun('t-1', run.id, 'queued', 0, {
      status: 'running', updatedAt: new Date().toISOString(),
    });
    const waiting = await store.transitionWorkflowRun('t-1', run.id, 'running', 1, {
      status: 'waiting_approval', updatedAt: new Date().toISOString(),
    });
    expect(running && waiting).toBeTruthy();
    const step = await store.getWorkflowStepRun('t-1', run.id, 'review');
    await store.createApproval({
      id: 'approval-settle', tenantId: 't-1', userId: 'u-1', sessionId: run.id, traceId: run.traceId,
      tool: 'workflow.review', args: {}, reason: '待处理', status: 'pending', createdAt: new Date().toISOString(),
    });
    expect(await store.upsertWorkflowStepRun('t-1', {
      ...step!, status: 'waiting_approval', approvalId: 'approval-settle', startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })).toBe(true);
    const reason = { code: 'workflow_closed_without_projection', message: 'Temporal 已关闭' };
    await expect(service.settleReconciledRun(waiting!, reason)).rejects.toThrow('Redis temporarily unavailable');
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');
    expect((await store.getApproval('approval-settle'))?.status).toBe('pending');
    await service.settleReconciledRun(waiting!, reason);
    expect(await store.getWorkflowRun('t-1', run.id)).toMatchObject({
      status: 'interrupted', errorCode: 'workflow_closed_without_projection',
    });
    expect(await store.getWorkflowStepRun('t-1', run.id, 'review')).toMatchObject({
      status: 'failed', errorCode: 'workflow_closed_without_projection',
    });
    expect((await store.getApproval('approval-settle'))?.status).toBe('cancelled');
    await service.close();
  });

  it('租约令牌写库失败会收口运行并释放额度，审批步骤失败会关闭审批单', async () => {
    const concurrency = new InMemoryWorkflowConcurrencyPort();
    const gateway = { listTools: vi.fn().mockResolvedValue([]) };
    const hitl = new HitlManager(store);
    const runtime = new WorkflowRuntime({
      store, handlers: createWorkflowNodeHandlers(gateway as any, hitl, store), concurrency,
      concurrencyLimits: { perUser: 1 },
    });
    await store.upsertWorkflow({
      id: 'wf-token', tenantId: 't-1', ownerId: 'u-1', name: '租约令牌', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const request = {
      tenantId: 't-1', workflowId: 'wf-token', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: { role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [] },
      input: { question: 'hello' }, mode: 'debug' as const, definition: definition(false), definitionChecksum: 'v1',
    };
    vi.spyOn(store, 'setWorkflowRunConcurrencyToken').mockRejectedValueOnce(new Error('token write failed'));
    await expect(runtime.start(request)).rejects.toThrow('token write failed');
    const runs = await store.listWorkflowRuns({ tenantId: 't-1', workflowId: 'wf-token', limit: 10 });
    expect(runs[0]).toMatchObject({ status: 'failed', errorCode: 'lease_token_persistence_failed' });
    const second = await runtime.start(request);
    expect(second.concurrencyToken).toBeTruthy();

    const approvalId = 'approval-timeout';
    await store.createApproval({
      id: approvalId, tenantId: 't-1', userId: 'u-1', sessionId: second.id, traceId: second.traceId,
      tool: 'workflow.review', args: {}, reason: '超时', status: 'pending', createdAt: new Date().toISOString(),
    });
    const step = await store.getWorkflowStepRun('t-1', second.id, 'done');
    expect(await store.upsertWorkflowStepRun('t-1', {
      ...step!, status: 'waiting_approval', approvalId, updatedAt: new Date().toISOString(),
    })).toBe(true);
    await runtime.failTemporalStep('t-1', second.id, 'done', 'approval_timeout', '审批等待超时');
    expect((await store.getApproval(approvalId))?.status).toBe('expired');
  });

  it('普通并行 Activity 不改等待投影，最后审批收尾的状态迁移可重入', async () => {
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-parallel-begin', tenantId: 't-1', ownerId: 'u-1', name: '并行恢复', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const now = new Date().toISOString();
    await store.insertWorkflowRun({
      id: 'run-parallel-begin', tenantId: 't-1', workflowId: 'wf-parallel-begin', workflowVersion: 1,
      initiatorId: 'u-1', identitySnapshot: {}, input: {}, mode: 'debug', status: 'waiting_approval',
      definitionSnapshot: definition(false), definitionChecksum: 'v1', traceId: 'trace-parallel-begin',
      lockVersion: 0, createdAt: now, updatedAt: now,
    });
    const runtime = new WorkflowRuntime({ store });
    const parked = await Promise.all([
      runtime.beginTemporalRun('t-1', 'run-parallel-begin'),
      runtime.beginTemporalRun('t-1', 'run-parallel-begin'),
    ]);
    expect(parked.map((run) => run.status)).toEqual(['waiting_approval', 'waiting_approval']);
    const resumed = await Promise.all([
      runtime.beginTemporalRun('t-1', 'run-parallel-begin', true),
      runtime.beginTemporalRun('t-1', 'run-parallel-begin', true),
    ]);
    expect(resumed.map((run) => run.status)).toEqual(['running', 'running']);
  });

  it('对账达到单轮上限后保留游标，下一轮仍能查到更老的孤儿运行', async () => {
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-reconcile-cap', tenantId: 't-1', ownerId: 'u-1', name: '对账上限', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const base = Date.now() - 200_000;
    for (let index = 0; index < 201; index += 1) {
      const timestamp = new Date(base + index * 100).toISOString();
      expect(await store.insertWorkflowRun({
        id: `run-${String(index).padStart(3, '0')}`, tenantId: 't-1', workflowId: 'wf-reconcile-cap',
        workflowVersion: 1, initiatorId: 'u-1', identitySnapshot: {}, input: {}, mode: 'debug', status: 'queued',
        definitionSnapshot: definition(false), definitionChecksum: 'v1', traceId: `trace-cap-${index}`,
        lockVersion: 0, createdAt: timestamp, updatedAt: timestamp,
      })).toBe(true);
    }
    const queried: string[] = [];
    const reconciler = new WorkflowReconciler({
      store,
      staleMs: 10_000,
      temporal: { state: async (runId) => {
        queried.push(runId);
        return runId === 'run-000' ? 'missing' : 'alive';
      } },
      settleRun: async (run, reason) => {
        await store.transitionWorkflowRun(run.tenantId, run.id, run.status, run.lockVersion, {
          status: 'interrupted', errorCode: reason.code, errorMessage: reason.message,
          endedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        });
      },
    });
    expect(await reconciler.reconcileOnce()).toEqual({ checked: 200, fixed: 0 });
    expect(queried).not.toContain('run-000');
    expect(await reconciler.reconcileOnce()).toEqual({ checked: 1, fixed: 1 });
    expect(queried).toContain('run-000');
  });

  it('陈旧运行超过两轮预算时，游标不能被「最新一页」清空（深处的漂移运行必须扫得到）', async () => {
    // 回归：补扫「最新一页」原来**替换**了游标页，而它只有 20 条（< limit 50），
    // 于是被后面的 `runs.length < limit` 判成「本页已扫完」⇒ 游标被清空
    // ⇒ 第三页及以后的漂移运行永远扫不到（运行永远停在 running，租约占到 TTL）。
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-reconcile-deep', tenantId: 't-1', ownerId: 'u-1', name: '深层漂移', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const base = Date.now() - 300_000;
    const total = 450;
    for (let index = 0; index < total; index += 1) {
      const timestamp = new Date(base + index * 100).toISOString();
      expect(await store.insertWorkflowRun({
        id: `run-${String(index).padStart(3, '0')}`, tenantId: 't-1', workflowId: 'wf-reconcile-deep',
        workflowVersion: 1, initiatorId: 'u-1', identitySnapshot: {}, input: {}, mode: 'debug', status: 'queued',
        definitionSnapshot: definition(false), definitionChecksum: 'v1', traceId: `trace-deep-${index}`,
        lockVersion: 0, createdAt: timestamp, updatedAt: timestamp,
      })).toBe(true);
    }
    const queried = new Set<string>();
    const reconciler = new WorkflowReconciler({
      store,
      staleMs: 10_000,
      temporal: { state: async (runId) => {
        queried.add(runId);
        return 'alive';
      } },
      settleRun: async () => undefined,
    });
    // 单轮上限 200 条 ⇒ 450 条至少要三轮才扫得完。
    for (let round = 0; round < 6; round += 1) await reconciler.reconcileOnce();
    expect(queried.size).toBe(total);
  });

  it('游标建立之后新迁入的陈旧运行，几轮内必须被「最新一页」补扫发现', async () => {
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-reconcile-fresh', tenantId: 't-1', ownerId: 'u-1', name: '新迁入', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const base = Date.now() - 300_000;
    for (let index = 0; index < 60; index += 1) {
      const timestamp = new Date(base + index * 100).toISOString();
      expect(await store.insertWorkflowRun({
        id: `run-${String(index).padStart(3, '0')}`, tenantId: 't-1', workflowId: 'wf-reconcile-fresh',
        workflowVersion: 1, initiatorId: 'u-1', identitySnapshot: {}, input: {}, mode: 'debug', status: 'queued',
        definitionSnapshot: definition(false), definitionChecksum: 'v1', traceId: `trace-fresh-${index}`,
        lockVersion: 0, createdAt: timestamp, updatedAt: timestamp,
      })).toBe(true);
    }
    const queried = new Set<string>();
    const reconciler = new WorkflowReconciler({
      store,
      staleMs: 10_000,
      temporal: { state: async (runId) => {
        queried.add(runId);
        return 'alive';
      } },
      settleRun: async () => undefined,
    });
    // 先把游标推到深处。
    await reconciler.reconcileOnce();
    await reconciler.reconcileOnce();
    // 新迁入的陈旧运行：created_at 比游标新 ⇒ 纯游标扫描永远看不到它。
    const freshAt = new Date(Date.now() - 120_000).toISOString();
    expect(await store.insertWorkflowRun({
      id: 'run-newcomer', tenantId: 't-1', workflowId: 'wf-reconcile-fresh',
      workflowVersion: 1, initiatorId: 'u-1', identitySnapshot: {}, input: {}, mode: 'debug', status: 'queued',
      definitionSnapshot: definition(false), definitionChecksum: 'v1', traceId: 'trace-newcomer',
      lockVersion: 0, createdAt: freshAt, updatedAt: freshAt,
    })).toBe(true);
    for (let round = 0; round < 4; round += 1) await reconciler.reconcileOnce();
    expect(queried.has('run-newcomer')).toBe(true);
  });
});
