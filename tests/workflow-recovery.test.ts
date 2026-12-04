import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HitlManager,
  WorkflowService,
  type RebuildableWorkflowConcurrencyPort,
} from '../packages/agent-core/src/index.js';
import {
  InMemoryWorkflowConcurrencyPort,
  type WorkflowConcurrencyRequest,
  type WorkflowDefinition,
} from '@eap/workflow-core';
import {
  SqliteMetadataStore,
  type Identity,
  type ToolSpec,
  type WorkflowRunRecord,
} from '../packages/platform-core/src/index.js';

const identity: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'd-1',
  sensitivity: 'internal', scopes: [], claims: {},
};

class TestConcurrency implements RebuildableWorkflowConcurrencyPort {
  private readonly memory = new InMemoryWorkflowConcurrencyPort();
  readonly rebuilt = vi.fn<(runs: string[]) => void>();
  readonly released = vi.fn<(runKey: string) => void>();
  readonly closed = vi.fn<() => void>();

  acquire(request: WorkflowConcurrencyRequest) {
    return this.memory.acquire(request);
  }

  async release(runKey: string): Promise<void> {
    this.released(runKey);
    this.memory.release(runKey);
  }

  async rebuild(load: () => Promise<WorkflowRunRecord[]>): Promise<number> {
    const runs = await load();
    this.rebuilt(runs.map((run) => `${run.tenantId}:${run.id}`));
    return runs.length;
  }

  async close(): Promise<void> {
    this.closed();
  }
}

function writeDefinition(): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: '写工具审批',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } } },
    limits: { timeoutMs: 10_000, approvalTimeoutMs: 500 },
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

describe('B 阶段启动恢复与租约释放', () => {
  let store: SqliteMetadataStore;
  let services: WorkflowService[];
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
    services = [];
    const writeTool: ToolSpec = {
      name: 'write', description: '写工具', inputSchema: { type: 'object' }, serverId: 'mcp',
      requiresConfirmation: true, sensitivity: 'internal',
    };
    gateway = {
      listTools: vi.fn().mockResolvedValue([writeTool]),
      chat: vi.fn(),
      callTool: vi.fn(),
    };
  });

  afterEach(async () => {
    for (const service of services.reverse()) await service.close();
    await store.close();
  });

  function service(concurrency: TestConcurrency): WorkflowService {
    const value = new WorkflowService({
      store,
      gateway: gateway as any,
      hitl: new HitlManager(store),
      concurrency,
    });
    services.push(value);
    return value;
  }

  it('启动时将遗留 running 标为 interrupted，写步骤保留不确定副作用证据', async () => {
    const definition = writeDefinition();
    const now = new Date().toISOString();
    const run: WorkflowRunRecord = {
      id: 'run-before-restart', tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1,
      initiatorId: 'u-1', identitySnapshot: {}, input: {}, mode: 'debug', status: 'running',
      definitionSnapshot: definition, definitionChecksum: 'checksum', traceId: 'trace-before-restart',
      lockVersion: 0, createdAt: now, startedAt: now, updatedAt: now,
    };
    expect(await store.insertWorkflowRun(run)).toBe(true);
    expect(await store.upsertWorkflowStepRun('t-1', {
      id: 'step-before-restart', runId: run.id, nodeId: 'write', attempt: 1, status: 'running',
      sideEffectUnknown: false, createdAt: now, startedAt: now, updatedAt: now,
    })).toBe(true);
    const concurrency = new TestConcurrency();
    await service(concurrency).initialize();

    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('interrupted');
    expect(await store.getWorkflowStepRun('t-1', run.id, 'write')).toMatchObject({
      status: 'failed', errorCode: 'run_interrupted', sideEffectUnknown: true,
    });
    expect(concurrency.rebuilt).toHaveBeenCalledWith([]);
  });

  it('第二实例只恢复审批计时，超时后运行失败、审批过期并释放重建租约', async () => {
    const firstConcurrency = new TestConcurrency();
    const first = service(firstConcurrency);
    const run = await first.start({
      tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      input: { question: '等待审批' }, mode: 'debug', definition: writeDefinition(), definitionChecksum: 'debug-1',
    }, identity, 'token-before-restart');
    await first.waitForIdle('t-1', run.id);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');
    expect(gateway.callTool).not.toHaveBeenCalled();
    await first.close();

    const step = await store.getWorkflowStepRun('t-1', run.id, 'write');
    await store.upsertWorkflowStepRun('t-1', {
      ...step!,
      startedAt: new Date(Date.now() - 2000).toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const secondConcurrency = new TestConcurrency();
    const second = service(secondConcurrency);
    await second.initialize();
    expect(gateway.callTool).not.toHaveBeenCalled();
    expect(secondConcurrency.rebuilt).toHaveBeenCalledWith([`t-1:${run.id}`]);

    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await store.getWorkflowRun('t-1', run.id)).toMatchObject({
      status: 'failed', errorCode: 'approval_timeout',
    });
    expect((await store.getApproval(step!.approvalId!))?.status).toBe('expired');
    expect(secondConcurrency.released).toHaveBeenCalledWith(`t-1:${run.id}`);
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('重试取消会收口崩溃窗口遗留的步骤与审批，且重复调用保持幂等', async () => {
    const first = service(new TestConcurrency());
    const run = await first.start({
      tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      input: { question: '等待审批' }, mode: 'debug', definition: writeDefinition(), definitionChecksum: 'debug-crash-window',
    }, identity, 'token-before-restart');
    await first.waitForIdle('t-1', run.id);
    const waiting = (await store.getWorkflowRun('t-1', run.id))!;
    const step = (await store.getWorkflowStepRun('t-1', run.id, 'write'))!;

    // 模拟进程死在运行终态已落库、步骤与审批尚未收口的两次写入之间。
    await store.transitionWorkflowRun('t-1', run.id, 'waiting_approval', waiting.lockVersion, {
      status: 'cancelled', errorCode: 'run_cancelled', errorMessage: '运行已取消',
      endedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    expect((await store.getApproval(step.approvalId!))?.status).toBe('pending');

    expect((await first.cancel('t-1', run.id, identity)).status).toBe('cancelled');
    expect(await store.getWorkflowStepRun('t-1', run.id, 'write')).toMatchObject({
      status: 'failed', errorCode: 'run_cancelled',
    });
    expect((await store.getApproval(step.approvalId!))?.status).toBe('cancelled');

    await first.cancel('t-1', run.id, identity);
    expect((await store.getApproval(step.approvalId!))?.status).toBe('cancelled');
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('步骤已失败但审批仍 pending 时，重试取消仍能完成审批收口', async () => {
    const first = service(new TestConcurrency());
    const run = await first.start({
      tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      input: { question: '等待审批' }, mode: 'debug', definition: writeDefinition(), definitionChecksum: 'debug-failed-step-window',
    }, identity, 'token-before-restart');
    await first.waitForIdle('t-1', run.id);
    const waiting = (await store.getWorkflowRun('t-1', run.id))!;
    const step = (await store.getWorkflowStepRun('t-1', run.id, 'write'))!;
    const timestamp = new Date().toISOString();
    await store.transitionWorkflowRun('t-1', run.id, 'waiting_approval', waiting.lockVersion, {
      status: 'cancelled', errorCode: 'run_cancelled', errorMessage: '运行已取消',
      endedAt: timestamp, updatedAt: timestamp,
    });
    expect(await store.upsertWorkflowStepRun('t-1', {
      ...step, status: 'failed', errorCode: 'run_cancelled', errorMessage: '运行已取消',
      endedAt: timestamp, updatedAt: timestamp,
    })).toBe(true);
    expect((await store.getApproval(step.approvalId!))?.status).toBe('pending');

    expect((await first.cancel('t-1', run.id, identity)).status).toBe('cancelled');
    expect((await store.getApproval(step.approvalId!))?.status).toBe('cancelled');
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('清理超时运行的遗留审批时保留 expired，不被重试取消改成 cancelled', async () => {
    const first = service(new TestConcurrency());
    const run = await first.start({
      tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      input: { question: '等待审批' }, mode: 'debug', definition: writeDefinition(), definitionChecksum: 'debug-timeout-window',
    }, identity, 'token-before-restart');
    await first.waitForIdle('t-1', run.id);
    const waiting = (await store.getWorkflowRun('t-1', run.id))!;
    const step = (await store.getWorkflowStepRun('t-1', run.id, 'write'))!;
    await store.transitionWorkflowRun('t-1', run.id, 'waiting_approval', waiting.lockVersion, {
      status: 'failed', errorCode: 'approval_timeout', errorMessage: '审批等待时限已耗尽',
      endedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });

    expect((await first.cancel('t-1', run.id, identity)).status).toBe('failed');
    expect(await store.getWorkflowStepRun('t-1', run.id, 'write')).toMatchObject({
      status: 'failed', errorCode: 'approval_timeout',
    });
    expect((await store.getApproval(step.approvalId!))?.status).toBe('expired');
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('进程内并发端口在重启后按运行表重建计数，限额不会失效', async () => {
    const request = {
      tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      input: { question: '等待审批' }, mode: 'debug' as const,
      definition: writeDefinition(), definitionChecksum: 'debug-1',
    };
    const first = new WorkflowService({
      store,
      gateway: gateway as any,
      hitl: new HitlManager(store),
      concurrency: new InMemoryWorkflowConcurrencyPort(),
      concurrencyLimits: { perUser: 1 },
    });
    services.push(first);
    const run = await first.start(request, identity, 'token-before-restart');
    await first.waitForIdle('t-1', run.id);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');
    await first.close();

    // 重启：新进程内端口从零开始，必须按运行表重建计数，否则限额直接失效
    const second = new WorkflowService({
      store,
      gateway: gateway as any,
      hitl: new HitlManager(store),
      concurrency: new InMemoryWorkflowConcurrencyPort(),
      concurrencyLimits: { perUser: 1 },
    });
    services.push(second);
    await second.initialize();
    await expect(second.start(request, identity, 'token-after-restart'))
      .rejects.toMatchObject({ code: 'too_many_running_runs' });
  });
});

/**
 * 阶段 D：中断运行的人工恢复。
 *
 * 中断是终态、不重开（见 8.3 安全恢复）：恢复的做法是**重放** ——
 * 以原发起人身份新建一条运行，沿用原运行的定义、输入与版本，并记住重放来源。
 */
describe('阶段 D：中断运行的人工恢复', () => {
  let store: SqliteMetadataStore;
  let services: WorkflowService[];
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
    services = [];
    const writeTool: ToolSpec = {
      name: 'write', description: '写工具', inputSchema: { type: 'object' }, serverId: 'mcp',
      requiresConfirmation: true, sensitivity: 'internal',
    };
    gateway = {
      listTools: vi.fn().mockResolvedValue([writeTool]),
      chat: vi.fn(),
      callTool: vi.fn().mockResolvedValue({ ok: true, content: '已写入', traceId: 'trace-tool', httpStatus: 200 }),
    };
  });

  afterEach(async () => {
    for (const service of services.reverse()) await service.close();
    await store.close();
  });

  function service(): WorkflowService {
    const value = new WorkflowService({
      store,
      gateway: gateway as any,
      hitl: new HitlManager(store),
      concurrency: new InMemoryWorkflowConcurrencyPort(),
    });
    services.push(value);
    return value;
  }

  /** 只有输入与输出节点的流程：中断后没有写副作用证据，不需要外部状态确认。 */
  function readOnlyDefinition(): WorkflowDefinition {
    return {
      schemaVersion: 1,
      name: '只读流程',
      inputSchema: { type: 'object', properties: { question: { type: 'string' } } },
      limits: { timeoutMs: 10_000, approvalTimeoutMs: 500 },
      nodes: [
        { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: { reply: '已完成' } } },
      ],
      edges: [{ id: 'e1', source: 'start', target: 'done' }],
    };
  }

  /** 直接落一条 running 运行，模拟进程重启前的遗留状态。 */
  async function seedRunningRun(
    id: string,
    definition: WorkflowDefinition,
    nodeId: string,
  ): Promise<WorkflowRunRecord> {
    const now = new Date().toISOString();
    const run: WorkflowRunRecord = {
      id, tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1,
      initiatorId: 'u-1', identitySnapshot: {}, input: { question: '重放' }, mode: 'debug', status: 'running',
      definitionSnapshot: definition, definitionChecksum: 'checksum', traceId: `trace-${id}`,
      lockVersion: 0, createdAt: now, startedAt: now, updatedAt: now,
    };
    expect(await store.insertWorkflowRun(run)).toBe(true);
    expect(await store.upsertWorkflowStepRun('t-1', {
      id: `step-${id}`, runId: run.id, nodeId, attempt: 1, status: 'running',
      sideEffectUnknown: false, createdAt: now, startedAt: now, updatedAt: now,
    })).toBe(true);
    return run;
  }

  it('原发起人可以重放中断运行：旧运行保持终态，新运行记住重放来源', async () => {
    const instance = service();
    const source = await seedRunningRun('run-interrupted', readOnlyDefinition(), 'start');
    await instance.initialize();
    expect((await store.getWorkflowRun('t-1', source.id))?.status).toBe('interrupted');

    const result = await instance.replayInterruptedRun('t-1', source.id, identity, 'token-after-restart');
    expect(result.run.id).not.toBe(source.id);
    expect(result.run.recoveredFrom).toBe(source.id);
    // 重放沿用原运行的输入、模式与版本
    expect(result.run.input).toEqual({ question: '重放' });
    expect(result.run.mode).toBe('debug');
    expect(result.run.workflowVersion).toBe(source.workflowVersion);
    expect(result.run.initiatorId).toBe('u-1');
    // 旧运行是终态，不被重开
    expect((await store.getWorkflowRun('t-1', source.id))?.status).toBe('interrupted');
    await instance.waitForIdle('t-1', result.run.id);
    expect((await store.getWorkflowRun('t-1', result.run.id))?.status).toBe('succeeded');
  });

  it('存在不确定写副作用时，必须人工确认外部系统状态才能重放', async () => {
    const instance = service();
    const source = await seedRunningRun('run-uncertain', writeDefinition(), 'write');
    await instance.initialize();
    // 写步骤在中断时留下不确定副作用证据
    expect(await store.getWorkflowStepRun('t-1', source.id, 'write')).toMatchObject({
      status: 'failed', sideEffectUnknown: true,
    });

    await expect(instance.replayInterruptedRun('t-1', source.id, identity, 'token-after-restart'))
      .rejects.toMatchObject({ code: 'external_state_confirmation_required' });
    // 未确认时不产生新运行
    expect((await store.listWorkflowRuns({ tenantId: 't-1', limit: 50 })).length).toBe(1);

    const result = await instance.replayInterruptedRun(
      't-1', source.id, identity, 'token-after-restart', { confirmExternalState: true },
    );
    expect(result.run.recoveredFrom).toBe(source.id);
    await instance.waitForIdle('t-1', result.run.id);
  });

  it('恢复只能由原发起人发起：他人与管理员都不能代跑', async () => {
    const instance = service();
    const source = await seedRunningRun('run-owner-only', readOnlyDefinition(), 'start');
    await instance.initialize();

    // 别人连这条运行都看不见：可见范围在 SQL 层判定，先于恢复权限
    const other: Identity = { ...identity, userId: 'u-2' };
    await expect(instance.replayInterruptedRun('t-1', source.id, other, 'token'))
      .rejects.toMatchObject({ code: 'run_not_found' });
    // 管理员看得见，但不能用管理员身份代跑他人的运行（见 8.3）
    const admin: Identity = { ...identity, userId: 'u-admin', role: 'admin' };
    await expect(instance.replayInterruptedRun('t-1', source.id, admin, 'token'))
      .rejects.toMatchObject({ code: 'resume_identity_mismatch' });
  });

  it('非中断状态不能走人工恢复', async () => {
    const instance = service();
    const source = await seedRunningRun('run-not-interrupted', readOnlyDefinition(), 'start');
    // 直接落终态，模拟「其实没中断」
    await store.transitionWorkflowRun('t-1', source.id, 'running', 0, {
      status: 'succeeded', endedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await expect(instance.replayInterruptedRun('t-1', source.id, identity, 'token'))
      .rejects.toMatchObject({ code: 'invalid_run_state' });
  });

  /**
   * 直接落一条**已中断**的运行与若干步骤记录。
   *
   * 走 `initialize()` 只能造出「中断时正在跑的那个步骤」，
   * 而「写步骤已经成功落地」这类状态只能直接落库构造 ——
   * 中断不会把已成功的步骤改写掉，它只会把还在跑的步骤标成结果不明。
   */
  async function seedInterruptedRun(
    id: string,
    options: {
      mode?: 'debug' | 'published';
      definition?: WorkflowDefinition;
      steps?: { nodeId: string; status: 'succeeded' | 'failed' | 'running'; sideEffectUnknown?: boolean }[];
    } = {},
  ): Promise<WorkflowRunRecord> {
    const now = new Date().toISOString();
    const mode = options.mode ?? 'debug';
    const definition = options.definition ?? readOnlyDefinition();
    if (mode === 'published') {
      // 正式模式不落定义快照（见 9.3）：重放时的定义要从已发布版本里取。
      // 版本要走「草稿 → 发布」，普通 upsert 不接受直接写 published（见 9.2）。
      expect(await store.upsertWorkflowVersion({
        workflowId: 'wf-1', version: 1, tenantId: 't-1',
        definition, checksum: 'checksum', status: 'draft',
        createdBy: 'u-1', createdAt: now,
      })).toBe(true);
      expect(await store.publishWorkflowVersion(
        't-1', 'wf-1', 1, { reviewer: 'u-admin', at: now },
      )).toBe(true);
    }
    const run: WorkflowRunRecord = {
      id, tenantId: 't-1', workflowId: 'wf-1', workflowVersion: 1,
      initiatorId: 'u-1', identitySnapshot: {}, input: { question: '重放' },
      mode, status: 'interrupted',
      definitionSnapshot: mode === 'debug' ? definition : undefined,
      definitionChecksum: 'checksum', traceId: `trace-${id}`,
      lockVersion: 0, createdAt: now, startedAt: now, updatedAt: now,
    };
    expect(await store.insertWorkflowRun(run)).toBe(true);
    for (const step of options.steps ?? []) {
      expect(await store.upsertWorkflowStepRun('t-1', {
        id: `step-${id}-${step.nodeId}`, runId: run.id, nodeId: step.nodeId, attempt: 1,
        status: step.status, sideEffectUnknown: step.sideEffectUnknown ?? false,
        createdAt: now, startedAt: now, updatedAt: now,
      })).toBe(true);
    }
    return run;
  }

  it('正式模式的重放取已发布版本的定义，运行本身不落定义快照', async () => {
    const instance = service();
    const source = await seedInterruptedRun('run-published', {
      mode: 'published', definition: readOnlyDefinition(),
    });
    const result = await instance.replayInterruptedRun('t-1', source.id, identity, 'token');
    expect(result.run.mode).toBe('published');
    expect(result.run.recoveredFrom).toBe(source.id);
    // 正式模式只存版本引用 + 校验和，不存定义快照（见 9.3）。
    expect(result.run.definitionSnapshot).toBeUndefined();
    await instance.waitForIdle('t-1', result.run.id);
    expect((await store.getWorkflowRun('t-1', result.run.id))?.status).toBe('succeeded');
  });

  it('已有成功落地的写操作时拒绝重放：人工确认也救不了', async () => {
    const instance = service();
    const source = await seedInterruptedRun('run-write-succeeded', {
      definition: writeDefinition(),
      steps: [{ nodeId: 'write', status: 'succeeded', sideEffectUnknown: true }],
    });
    // 重放是拿原定义从头再跑，已落地的写会被执行第二次 → 直接拒。
    await expect(instance.replayInterruptedRun('t-1', source.id, identity, 'token'))
      .rejects.toMatchObject({ code: 'replay_write_already_succeeded' });
    // 确认外部系统状态也没用：已落地的写确认了照样会重复写。
    await expect(instance.replayInterruptedRun('t-1', source.id, identity, 'token', { confirmExternalState: true }))
      .rejects.toMatchObject({ code: 'replay_write_already_succeeded' });
    // 不产生新运行。
    expect((await store.listWorkflowRuns({ tenantId: 't-1', limit: 50 })).length).toBe(1);
  });

  it('重复重放收敛为同一条运行：上一次重放已终态后才允许再试一次', async () => {
    const instance = service();
    // 用需要审批的流程：重放会停在 waiting_approval（非终态），保证判定稳定。
    const source = await seedInterruptedRun('run-idempotent', { definition: writeDefinition() });
    const first = await instance.replayInterruptedRun('t-1', source.id, identity, 'token');
    await instance.waitForIdle('t-1', first.run.id);
    expect((await store.getWorkflowRun('t-1', first.run.id))?.status).toBe('waiting_approval');

    // 连点：上一次重放还没终态 → 幂等键相同 → 收敛到同一条运行。
    const second = await instance.replayInterruptedRun('t-1', source.id, identity, 'token');
    expect(second.run.id).toBe(first.run.id);
    expect((await store.listWorkflowRuns({ tenantId: 't-1', limit: 50 })).length).toBe(2);
  });

  it('上一次重放已终态后允许再试一次，新运行是独立的一条', async () => {
    const instance = service();
    const source = await seedInterruptedRun('run-retry-after-terminal', { definition: readOnlyDefinition() });
    const first = await instance.replayInterruptedRun('t-1', source.id, identity, 'token');
    await instance.waitForIdle('t-1', first.run.id);
    expect((await store.getWorkflowRun('t-1', first.run.id))?.status).toBe('succeeded');

    // 幂等不等于「永远只能试一次」：上一次重放已终态，再试一次要能新建运行。
    const second = await instance.replayInterruptedRun('t-1', source.id, identity, 'token');
    expect(second.run.id).not.toBe(first.run.id);
    expect(second.run.recoveredFrom).toBe(source.id);
    await instance.waitForIdle('t-1', second.run.id);
  });

  it('前序重放超过 200 条时仍完整计数，不会回退到旧幂等键', async () => {
    const instance = service();
    const source = await seedInterruptedRun('run-many-replays', { definition: readOnlyDefinition() });
    for (let index = 0; index < 201; index += 1) {
      const at = new Date(Date.parse(source.createdAt) + index + 1).toISOString();
      expect(await store.insertWorkflowRun({
        ...source,
        id: `run-many-replays-${index}`,
        status: 'failed',
        recoveredFrom: source.id,
        idempotencyKey: `recover:${source.id}:${index}`,
        traceId: `trace-many-replays-${index}`,
        createdAt: at,
        updatedAt: at,
        endedAt: at,
      })).toBe(true);
    }

    const result = await instance.replayInterruptedRun('t-1', source.id, identity, 'token');
    expect(result.run.idempotencyKey).toBe(`recover:${source.id}:201`);
    expect(result.run.recoveredFrom).toBe(source.id);
    await instance.waitForIdle('t-1', result.run.id);
  });

  it('工作流被软删除时拒绝重放，不静默重建', async () => {
    const instance = service();
    const source = await seedInterruptedRun('run-deleted-workflow', { definition: readOnlyDefinition() });
    await store.deleteWorkflow('t-1', 'wf-1', new Date().toISOString());
    await expect(instance.replayInterruptedRun('t-1', source.id, identity, 'token'))
      .rejects.toMatchObject({ code: 'workflow_deleted' });
    // 不产生新运行。
    expect((await store.listWorkflowRuns({ tenantId: 't-1', limit: 50 })).length).toBe(1);
  });
});
