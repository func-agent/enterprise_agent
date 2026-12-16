import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HitlManager, createWorkflowNodeHandlers } from '../packages/agent-core/src/index.js';
import { config } from '@eap/platform-core';
import {
  SqliteMetadataStore, type Identity, type WorkflowRunRecord,
} from '../packages/platform-core/src/index.js';
import {
  InMemoryWorkflowConcurrencyPort, WorkflowRuntime, type WorkflowDefinition,
} from '@eap/workflow-core';
import { createWorkflowActivities } from '../packages/workflow-worker/src/activities.js';

const identity: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'd-1',
  sensitivity: 'internal', scopes: [], claims: {},
};

function linear(nodes: WorkflowDefinition['nodes'], limits?: WorkflowDefinition['limits']): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: '回归流程',
    nodes,
    edges: nodes.slice(1).map((node, index) => ({ id: `e-${index}`, source: nodes[index].id, target: node.id })),
    limits,
  };
}

const input = { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } } as const;
const output = { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } } as const;
const llm = {
  id: 'call', type: 'llm', implVersion: 1,
  config: { model: 'smart-model', userPrompt: '回答' },
} as const;

describe('工作流执行底座最终复审回归', () => {
  let store: SqliteMetadataStore;
  let allowedHosts: string[];
  let proxy: string | undefined;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    allowedHosts = [...config.workflow.httpAllowedHosts];
    proxy = config.gateway.egressProxyUrl;
    config.workflow.httpAllowedHosts.splice(0, config.workflow.httpAllowedHosts.length, 'example.test');
    Object.assign(config.gateway, { egressProxyUrl: '' });
    await store.upsertTenant({
      id: identity.tenantId, name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 0, monthlyTokenBudget: 0, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-1', tenantId: 't-1', ownerId: identity.userId, name: '测试', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    config.workflow.httpAllowedHosts.splice(0, config.workflow.httpAllowedHosts.length, ...allowedHosts);
    Object.assign(config.gateway, { egressProxyUrl: proxy });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await store.close();
  });

  async function startRun(
    runtime: WorkflowRuntime,
    definition: WorkflowDefinition,
    overrides: { workflowId?: string; parentRunId?: string; depth?: number } = {},
  ): Promise<WorkflowRunRecord> {
    return runtime.start({
      tenantId: identity.tenantId,
      workflowId: overrides.workflowId ?? 'wf-1',
      workflowVersion: 1,
      initiatorId: identity.userId,
      identitySnapshot: {
        role: identity.role, deptId: identity.deptId, sensitivity: identity.sensitivity, scopes: [],
      },
      input: {}, mode: 'debug', definition, definitionChecksum: 'v1',
      resources: { models: ['smart-model'], tools: [], knowledgeScopes: [] },
      parentRunId: overrides.parentRunId,
      depth: overrides.depth,
      reuseParentLease: overrides.parentRunId !== undefined,
    });
  }

  function activities(
    runtime: WorkflowRuntime,
    gateway: { chat?: ReturnType<typeof vi.fn> } = {},
    signal = new AbortController().signal,
  ) {
    return createWorkflowActivities({
      store,
      runtime,
      gateway: { listTools: vi.fn().mockResolvedValue([]), chat: vi.fn(), ...gateway } as never,
      hitl: new HitlManager(store),
      concurrency: new InMemoryWorkflowConcurrencyPort(),
      executionContextForRun: async () => ({ identity, accessToken: 'test-token' }),
      activityContext: { cancellationSignal: signal, heartbeat: () => undefined },
    });
  }

  it('POST 响应 JSON 非法时留下结果不明，GET 不误判，且都不重试', async () => {
    const gateway = { listTools: vi.fn().mockResolvedValue([]), chat: vi.fn() };
    const runtime = new WorkflowRuntime({
      store, handlers: createWorkflowNodeHandlers(gateway as never, new HitlManager(store), store), maxRepairs: 0,
    });
    const runner = activities(runtime, gateway);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response('not-json', {
      status: 200, headers: { 'content-type': 'application/json' },
    })));
    for (const [method, uncertain] of [['POST', true], ['GET', false]] as const) {
      const definition = linear([
        input,
        { id: 'request', type: 'http', implVersion: 1,
          config: { url: 'https://example.test/write', method } },
        output,
      ]);
      const run = await startRun(runtime, definition);
      const args = { tenantId: run.tenantId, runId: run.id };
      await runner.begin(args);
      await runner.execute({ ...args, nodeId: 'start' });
      const result = await runner.execute({ ...args, nodeId: 'request' });
      // 解析失败有专属错误码（且错误信息里**不含响应正文**）
      expect(result).toMatchObject({ kind: 'failed', retryable: false, code: 'http_response_invalid_json' });
      expect(result.step).toMatchObject({ status: uncertain ? 'failed' : 'running', sideEffectUnknown: uncertain });
      await runner.failStep({ ...args, nodeId: 'request', code: result.kind === 'failed' ? result.code : 'failed', message: 'failed' });
      await runner.finish({ ...args, target: 'failed' });
      const stored = await store.getWorkflowStepRun(run.tenantId, run.id, 'request');
      expect(stored?.sideEffectUnknown).toBe(uncertain);
      expect(stored?.errorCode).toBe('http_response_invalid_json');
      // 错误信息里不能出现响应正文（正文会落进 error_message 并出现在控制台/接口上）
      expect(stored?.errorMessage ?? '').not.toContain('not-json');
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    const audits = await store.listAudit({ tenantId: identity.tenantId, tool: 'http.request', limit: 10 });
    const traces = await store.listTraces({ tenantId: identity.tenantId, limit: 10 });
    expect(audits).toHaveLength(2);
    expect(traces).toHaveLength(2);
    expect(audits.every((event) => event.status === 'error' && event.reason === 'http_response_invalid_json')).toBe(true);
    expect(traces.every((trace) => trace.metadata.runTraceId !== undefined)).toBe(true);
    expect(JSON.stringify({ audits, traces })).not.toContain('not-json');
    expect(JSON.stringify({ audits, traces })).not.toContain('test-token');
  });

  it.each(['timeout', 'cancel'] as const)('POST %s 后不能按检查点重放外部写', async (mode) => {
    const runtime = new WorkflowRuntime({
      store, handlers: createWorkflowNodeHandlers({ listTools: vi.fn() } as never, new HitlManager(store), store),
      nodeTimeoutMs: mode === 'timeout' ? 10 : 60_000,
    });
    const controller = new AbortController();
    const runner = activities(runtime, {}, controller.signal);
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        if (init.signal?.aborted) reject(init.signal.reason);
        else init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    }));
    const run = await startRun(runtime, linear([input, {
      id: 'request', type: 'http', implVersion: 1, config: { url: 'https://example.test/write', method: 'POST' },
    }, output]));
    const args = { tenantId: run.tenantId, runId: run.id };
    await runner.begin(args);
    await runner.execute({ ...args, nodeId: 'start' });
    const executing = runner.execute({ ...args, nodeId: 'request' });
    if (mode === 'cancel') {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      controller.abort(new Error('测试取消'));
    }
    const result = await executing;
    expect(result).toMatchObject({ kind: 'failed' });
    expect(result.step.sideEffectUnknown).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('两个并行子运行只能共享父流程的一次模型额度', async () => {
    const chat = vi.fn().mockResolvedValue({ content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1 });
    const runtime = new WorkflowRuntime({
      store, handlers: createWorkflowNodeHandlers({ chat, listTools: vi.fn() } as never, new HitlManager(store), store),
    });
    const parentDefinition = linear([input, output], { maxLlmCalls: 1 });
    const parent = await startRun(runtime, parentDefinition);
    const childDefinition = linear([input, llm, output]);
    const children = await Promise.all([0, 1].map(() => startRun(runtime, childDefinition, {
      parentRunId: parent.id, depth: 1,
    })));
    const runner = activities(runtime, { chat });
    for (const child of children) {
      const args = { tenantId: child.tenantId, runId: child.id };
      await runner.begin(args);
      expect((await runner.execute({ ...args, nodeId: 'start' })).kind).toBe('success');
    }
    const outcomes = await Promise.all(children.map((child) => runner.execute({
      tenantId: child.tenantId, runId: child.id, nodeId: 'call',
    })));
    expect(outcomes.filter((item) => item.kind === 'success')).toHaveLength(1);
    expect(outcomes.filter((item) => item.kind === 'failed' && item.code === 'llm_call_limit_exceeded')).toHaveLength(1);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('树级步骤额度按展开系数放宽：100 轮循环的迭代不会被「整棵树 50 步」卡死', async () => {
    // 回归：树级步骤额度原来直接用单运行的 maxSteps（默认 50），
    // 于是「每轮 50 步」被压成「整棵树 50 步」——
    // 循环迭代跑到第 49 轮就被 step_limit_exceeded 拦下（实测）。
    // 现在按「展开系数」（循环节点的 maxIterations 之积）放宽。
    const runtime = new WorkflowRuntime({ store });
    const body = linear([input, output]);
    const parentDefinition: WorkflowDefinition = {
      schemaVersion: 1,
      name: '循环展开',
      inputSchema: { type: 'object', properties: {} },
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'batch', type: 'loop', implVersion: 1, config: { items: [1], maxIterations: 100, body } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ],
      edges: [
        { id: 'e1', source: 'start', target: 'batch' },
        { id: 'e2', source: 'batch', target: 'done' },
      ],
    };
    const parent = await startRun(runtime, parentDefinition);
    const runner = activities(runtime);
    // 60 轮迭代，每轮 1 个步骤：整棵树 61 步 —— 旧口径（50）会在第 49 轮被拦。
    for (let index = 0; index < 60; index += 1) {
      const child = await startRun(runtime, body, { parentRunId: parent.id, depth: 1 });
      const args = { tenantId: child.tenantId, runId: child.id };
      await runner.begin(args);
      const outcome = await runner.execute({ ...args, nodeId: 'start' });
      expect(outcome.kind).toBe('success');
    }
  });

  it('根运行终态时回收额度行（不回收的话这张表会随运行数单调增长）', async () => {
    const runtime = new WorkflowRuntime({ store });
    const runner = activities(runtime);
    const run = await startRun(runtime, linear([input, output]));
    const args = { tenantId: run.tenantId, runId: run.id };
    await runner.begin(args);
    await runner.execute({ ...args, nodeId: 'start' });
    expect(await store.getWorkflowBudget(identity.tenantId, run.id)).toBeDefined();
    await runner.finish({ ...args, target: 'succeeded' });
    expect(await store.getWorkflowBudget(identity.tenantId, run.id)).toBeUndefined();
  });

  it('子流程按换取后的当前身份检查可见性和停用状态', async () => {
    const runtime = new WorkflowRuntime({ store });
    const parent = await startRun(runtime, linear([input, output]));
    const runner = activities(runtime);
    const target = linear([input, output]);
    const publish = async (workflowId: string, ownerId: string) => {
      await store.upsertWorkflow({
        id: workflowId, tenantId: identity.tenantId, ownerId, name: workflowId, visibility: 'private',
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      });
      await store.upsertWorkflowVersion({
        workflowId, version: 1, tenantId: identity.tenantId, definition: target, checksum: 'target-v1',
        status: 'draft', createdBy: ownerId, createdAt: new Date().toISOString(),
      });
      await store.publishWorkflowVersion(identity.tenantId, workflowId, 1, {
        reviewer: 'admin', at: new Date().toISOString(),
      });
    };
    await publish('private-target', 'another-user');
    await expect(runner.createSubflowRun({
      tenantId: parent.tenantId, runId: parent.id, nodeId: 'sub',
      targetWorkflowId: 'private-target', version: 1, input: {},
    })).rejects.toMatchObject({ code: 'subflow_not_found' });

    await publish('visible-target', identity.userId);
    const child = await runner.createSubflowRun({
      tenantId: parent.tenantId, runId: parent.id, nodeId: 'sub',
      targetWorkflowId: 'visible-target', version: 1, input: {},
    });
    expect(child.runId).not.toBe(parent.id);
    await store.setWorkflowDisabled(identity.tenantId, 'visible-target', new Date().toISOString());
    await expect(runner.createSubflowRun({
      tenantId: parent.tenantId, runId: parent.id, nodeId: 'sub-2',
      targetWorkflowId: 'visible-target', version: 1, input: {},
    })).rejects.toMatchObject({ code: 'workflow_disabled' });
  });

  it('复合节点复用输出 Schema、64 KiB 和运行树步骤额度校验', async () => {
    const runtime = new WorkflowRuntime({ store, concurrencyLimits: { perUser: 10, perWorkflow: 10 } });
    const runner = activities(runtime);
    const loop: WorkflowDefinition['nodes'][number] = {
      id: 'loop', type: 'loop', implVersion: 1,
      config: { items: [], body: linear([input, output]) },
      outputSchema: { type: 'object', properties: { verdict: { type: 'string' } }, required: ['verdict'] },
    };
    const invalid = await startRun(runtime, linear([input, loop, output]));
    const invalidArgs = { tenantId: invalid.tenantId, runId: invalid.id, nodeId: 'loop' };
    await expect(runner.completeCompositeStep({ ...invalidArgs, output: { items: [] } }))
      .rejects.toMatchObject({ code: 'invalid_output' });
    expect((await store.getWorkflowStepRun(invalid.tenantId, invalid.id, 'loop'))?.status).toBe('running');

    const large = await startRun(runtime, linear([input, {
      id: 'loop', type: 'loop', implVersion: 1, config: { items: [], body: linear([input, output]) },
    }, output]));
    await expect(runner.completeCompositeStep({
      tenantId: large.tenantId, runId: large.id, nodeId: 'loop', output: { items: ['x'.repeat(64 * 1024)] },
    })).rejects.toMatchObject({ code: 'output_too_large' });

    const capped = await startRun(runtime, linear([input, {
      id: 'loop', type: 'loop', implVersion: 1, config: { items: [], body: linear([input, output]) },
    }, output], { maxSteps: 1 }));
    const cappedArgs = { tenantId: capped.tenantId, runId: capped.id };
    await runner.begin(cappedArgs);
    await runner.execute({ ...cappedArgs, nodeId: 'start' });
    await expect(runner.completeCompositeStep({ ...cappedArgs, nodeId: 'loop', output: { items: [], errors: [] } }))
      .rejects.toMatchObject({ code: 'step_limit_exceeded' });

    const bulkNodes: WorkflowDefinition['nodes'] = [input];
    for (let index = 0; index < 18; index += 1) {
      bulkNodes.push({ id: `bulk-${index}`, type: 'transform', implVersion: 1,
        config: { operation: 'template', template: 'bulk' } });
    }
    bulkNodes.push({ id: 'loop', type: 'loop', implVersion: 1,
      config: { items: [], body: linear([input, output]) } }, output);
    const bulk = await startRun(runtime, linear(bulkNodes));
    for (let index = 0; index < 18; index += 1) {
      const step = await store.getWorkflowStepRun(bulk.tenantId, bulk.id, `bulk-${index}`);
      expect(await store.upsertWorkflowStepRun(bulk.tenantId, {
        ...step!, status: 'succeeded', output: { text: 'x'.repeat(60 * 1024) },
      })).toBe(true);
    }
    await expect(runner.completeCompositeStep({
      tenantId: bulk.tenantId, runId: bulk.id, nodeId: 'loop', output: { items: [], errors: [] },
    })).rejects.toMatchObject({ code: 'state_limit_exceeded' });
  });

  it('额度预留幂等且结算只生效一次', async () => {
    const runtime = new WorkflowRuntime({ store });
    const run = await startRun(runtime, linear([input, output], { maxLlmCalls: 2 }));
    const request = {
      tenantId: run.tenantId, rootRunId: run.id, runId: run.id, nodeId: 'call', attempt: 1,
      steps: 1, llmCalls: 2, toolCalls: 0, limits: { maxSteps: 2, maxLlmCalls: 2, maxToolCalls: 10 },
    };
    expect((await store.reserveWorkflowBudget(request)).ok).toBe(true);
    expect((await store.reserveWorkflowBudget(request)).ok).toBe(true);
    const settled = { ...request, steps: 1, llmCalls: 1, toolCalls: 0 };
    await store.settleWorkflowBudget(settled);
    await store.settleWorkflowBudget(settled);
    expect(await store.reserveWorkflowBudget({ ...request, nodeId: 'next', llmCalls: 1 }))
      .toMatchObject({ ok: true });
    expect(await store.reserveWorkflowBudget({ ...request, nodeId: 'last', steps: 0, llmCalls: 1 }))
      .toMatchObject({ ok: false, code: 'llm_call_limit_exceeded' });
    await expect(store.reserveWorkflowBudget({ ...request, nodeId: 'other', attempt: 2, llmCalls: 0 }))
      .resolves.toMatchObject({ ok: false, code: 'step_limit_exceeded' });
  });

});
