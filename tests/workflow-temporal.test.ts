import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { bundleWorkflowCode } from '@temporalio/worker';
import {
  createWorkflowNodeHandlers,
  GatewayRequestError,
  HitlManager,
} from '../packages/agent-core/src/index.js';
import {
  InMemoryWorkflowConcurrencyPort,
  WorkflowRuntime,
  type WorkflowDefinition,
} from '@eap/workflow-core';
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import { createWorkflowActivities } from '../packages/workflow-worker/src/activities.js';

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
});
