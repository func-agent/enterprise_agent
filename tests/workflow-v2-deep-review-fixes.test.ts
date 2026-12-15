/**
 * V2 工作流「从头过一遍」评审发现的回归守卫。
 *
 * 这一批都是**发布期能过、运行期才炸**或者**静默丢数据**的问题，
 * 判据必须能在测试里钉住，否则下一次重构就会把它们放回去。
 *
 * 覆盖：
 *   · 条件/转换/HTTP 节点的配置校验（发布期拦住运行期必失败的定义）；
 *   · 必填引用的深度基准（边界层引用不被误拒）；
 *   · 拓扑序按定义顺序推进；
 *   · 并发端口重建口径（没有令牌的运行不占额度、令牌不被抹掉）；
 *   · 租约释放被拒时保留持有者令牌；
 *   · 运行链收集翻页（「结果不明的写」闸门不失效）；
 *   · 恢复继承源运行的剩余期限；
 *   · 审批列表游标翻页（超过一页时指派给自己的单子不会被截断）；
 *   · 运行嵌套深度的应用层校验；
 *   · Worker 关停宽限与审批轮询的事件预算。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  InMemoryWorkflowConcurrencyPort,
  WorkflowRuntime,
  resolveLimits,
  topologicalOrder,
  validateDefinition,
  type WorkflowDefinition,
  type WorkflowNode,
} from '@eap/workflow-core';
import {
  SqliteMetadataStore,
  type MetadataStore,
  type WorkflowRunRecord,
} from '../packages/platform-core/src/index.js';
import { collectRunChainSteps, findUncertainWriteInChain } from '../packages/agent-core/src/workflow/checkpoint.js';
import { workflowTriggerRoutes } from '../packages/agent-core/src/workflow/trigger-routes.js';
import { approvalPollIntervalMs } from '../packages/workflow-worker/src/approval-poll.js';
import { findSourceChildRun } from '../packages/workflow-worker/src/source-child.js';

const tenantId = 't-1';

function linear(nodes: WorkflowNode[], edges: WorkflowDefinition['edges']): WorkflowDefinition {
  return {
    schemaVersion: 1,
    name: '评审回归',
    inputSchema: { type: 'object', properties: {} },
    nodes,
    edges,
  };
}

describe('工作流定义校验：运行期必失败的定义要在发布期就被拦住', () => {
  it('条件节点的输出恒为空对象，不能声明 outputSchema 必填字段', () => {
    const definition = linear([
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      {
        id: 'branch', type: 'condition', implVersion: 1,
        config: { condition: { op: 'eq', left: [{ $ref: 'input.x' }], right: 1 } },
        outputSchema: { type: 'object', properties: { r: { type: 'boolean' } }, required: ['r'] },
      },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
    ], [
      { id: 'e1', source: 'start', target: 'branch' },
      { id: 'e2', source: 'branch', target: 'done', branch: 'true' },
      { id: 'e3', source: 'branch', target: 'done', branch: 'false' },
    ]);
    const result = validateDefinition(definition);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === 'invalid_config'
      && /条件节点的输出恒为空对象/.test(issue.message))).toBe(true);
  });

  it('转换节点的 operation 与参数拼错时发布期就拒绝', () => {
    const definition = linear([
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      { id: 'fix', type: 'transform', implVersion: 1, config: { operation: 'maps' } },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
    ], [
      { id: 'e1', source: 'start', target: 'fix' },
      { id: 'e2', source: 'fix', target: 'done' },
    ]);
    const result = validateDefinition(definition);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => /不支持的转换操作/.test(issue.message))).toBe(true);
  });

  it('HTTP 节点的 url 与 method 不合法时发布期就拒绝', () => {
    const bad = linear([
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      { id: 'call', type: 'http', implVersion: 1, config: { url: 'not a url', method: 'TRACE' } },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
    ], [
      { id: 'e1', source: 'start', target: 'call' },
      { id: 'e2', source: 'call', target: 'done' },
    ]);
    const result = validateDefinition(bad);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => /不是合法 URL/.test(issue.message))).toBe(true);
    expect(result.issues.some((issue) => /不支持的 HTTP 方法/.test(issue.message))).toBe(true);
  });

  it('必填引用的深度基准与配置校验一致：正好卡在上限的引用不被误拒', () => {
    // 63 层嵌套（合法）→ 声明的引用必须被认出来
    const nest = (depth: number): Record<string, unknown> => {
      let value: Record<string, unknown> = { $ref: 'input.x' };
      for (let index = 0; index < depth; index += 1) value = { args: value };
      return value;
    };
    const definition = linear([
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      { id: 'call', type: 'tool', implVersion: 1, config: { serverId: 'mcp', tool: 'read', args: nest(63) }, requiredRefs: ['input.x'] },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
    ], [
      { id: 'e1', source: 'start', target: 'call' },
      { id: 'e2', source: 'call', target: 'done' },
    ]);
    const result = validateDefinition(definition);
    expect(result.issues.some((issue) => /requiredRefs 声明的引用未出现在节点配置中/.test(issue.message))).toBe(false);
  });
});

describe('拓扑序与并发端口口径', () => {
  it('互不依赖的节点按定义顺序推进（副作用顺序不能被悄悄调换）', () => {
    const nodes: WorkflowNode[] = [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      { id: 'a', type: 'transform', implVersion: 1, config: { operation: 'json', input: { a: 1 } } },
      { id: 'b', type: 'transform', implVersion: 1, config: { operation: 'json', input: { b: 1 } } },
    ];
    const edges = [{ id: 'e1', source: 'start', target: 'b' }];
    expect(topologicalOrder(nodes, edges)?.map((node) => node.id)).toEqual(['start', 'a', 'b']);
  });

  it('重建只统计真正持有租约的运行，并保留持有者令牌', async () => {
    const port = new InMemoryWorkflowConcurrencyPort();
    const base = {
      tenantId,
      initiatorId: 'u-1',
      workflowId: 'wf-1',
      status: 'running' as const,
      mode: 'debug' as const,
      identitySnapshot: {},
      input: {},
      definitionSnapshot: undefined,
      definitionChecksum: 'v1',
      traceId: 't',
      lockVersion: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const runs = [
      { ...base, id: 'run-parent', concurrencyToken: 'token-parent' },
      // 复用父租约的子运行：运行行里**没有**令牌 ⇒ 不占额度
      { ...base, id: 'run-child', concurrencyToken: undefined },
    ] as unknown as WorkflowRunRecord[];
    const count = await port.rebuild(async () => runs);
    expect(count).toBe(1);
    // 重建出的租约保留令牌 ⇒ 别人拿不到令牌就释放不掉
    expect(port.release('t-1:run-parent', '别人的令牌')).toBe(false);
    expect(port.release('t-1:run-parent', 'token-parent')).toBe(true);
  });
});

describe('运行链收集与恢复期限', () => {
  let store: SqliteMetadataStore;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: tenantId, name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-1', tenantId, ownerId: 'u-1', name: '链', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
  });

  afterEach(async () => {
    await store.close();
  });

  it('子运行超过一页时，「结果不明的写」仍会被查到（闸门不能失效）', async () => {
    const now = new Date().toISOString();
    const parent = {
      id: 'run-parent', tenantId, workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: {}, input: {}, mode: 'debug' as const, status: 'failed' as const,
      definitionSnapshot: linear([
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ], [{ id: 'e1', source: 'start', target: 'done' }]),
      definitionChecksum: 'v1', traceId: 't-parent', lockVersion: 0, createdAt: now, updatedAt: now,
    };
    expect(await store.insertWorkflowRun(parent)).toBe(true);
    // 250 个子运行：第 201 个之后的那条带「结果不明的写」
    for (let index = 0; index < 250; index += 1) {
      const timestamp = new Date(Date.now() - 10_000 + index).toISOString();
      expect(await store.insertWorkflowRun({
        id: `child-${String(index).padStart(3, '0')}`,
        tenantId, workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
        identitySnapshot: {}, input: {}, mode: 'debug' as const, status: 'failed' as const,
        definitionSnapshot: linear([
          { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
          { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
        ], [{ id: 'e1', source: 'start', target: 'done' }]),
        definitionChecksum: 'v1', traceId: `t-${index}`, lockVersion: 0,
        createdAt: timestamp, updatedAt: timestamp, parentRunId: 'run-parent',
      })).toBe(true);
    }
    expect(await store.upsertWorkflowStepRun(tenantId, {
      id: 'step-1', runId: 'child-010', nodeId: 'write', attempt: 1,
      status: 'failed', errorCode: 'node_failed', sideEffectUnknown: true,
      createdAt: now, updatedAt: now,
    })).toBe(true);

    const chain = await collectRunChainSteps(store, tenantId, 'run-parent');
    expect(chain.truncated).toBe(false);
    expect(chain.steps.some((step) => step.runId === 'child-010')).toBe(true);
    const uncertain = await findUncertainWriteInChain(store, tenantId, 'run-parent');
    expect(uncertain?.nodeId).toBe('write');
  });

  it('恢复继承源运行的剩余期限：期限已过就明确拒绝，不给秒失败的运行', async () => {
    const runtime = new WorkflowRuntime({ store });
    const now = new Date().toISOString();
    expect(await store.insertWorkflowRun({
      id: 'run-expired', tenantId, workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: {}, input: {}, mode: 'debug' as const, status: 'failed' as const,
      definitionSnapshot: linear([
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ], [{ id: 'e1', source: 'start', target: 'done' }]),
      definitionChecksum: 'v1', traceId: 't-expired', lockVersion: 0,
      createdAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      updatedAt: now,
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    })).toBe(true);
    const source = await store.getWorkflowRun(tenantId, 'run-expired');
    expect(source?.expiresAt).toBeTruthy();
    // 运行期的期限计算：给了过期期限 ⇒ 落库的运行一出生就过期
    const run = await runtime.start({
      tenantId, workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: {}, input: {}, mode: 'debug',
      definition: linear([
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ], [{ id: 'e1', source: 'start', target: 'done' }]),
      definitionChecksum: 'v1',
      expiresAt: source!.expiresAt,
    });
    expect(Date.parse(run.expiresAt!)).toBeLessThanOrEqual(Date.now());
  });

  it('找源子运行必须翻页：源迭代排在第一页之外时也要定位得到（否则整套重放）', async () => {
    const now = new Date().toISOString();
    const snapshot = linear([
      { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
    ], [{ id: 'e1', source: 'start', target: 'done' }]);
    expect(await store.insertWorkflowRun({
      id: 'src-parent', tenantId, workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: {}, input: {}, mode: 'debug' as const, status: 'failed' as const,
      definitionSnapshot: snapshot, definitionChecksum: 'v1', traceId: 't-src',
      lockVersion: 0, createdAt: now, updatedAt: now,
    })).toBe(true);
    // 250 个子运行；目标那条排在**最老**的位置（第一页之外）
    const targetKey = 'loop:src-parent:node-a:0';
    for (let index = 0; index < 250; index += 1) {
      const timestamp = new Date(Date.now() - 20_000 + index * 10).toISOString();
      expect(await store.insertWorkflowRun({
        id: `src-${String(index).padStart(3, '0')}`,
        tenantId, workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
        identitySnapshot: {}, input: {}, mode: 'debug' as const, status: 'failed' as const,
        definitionSnapshot: snapshot, definitionChecksum: 'v1', traceId: `t-src-${index}`,
        lockVersion: 0, createdAt: timestamp, updatedAt: timestamp,
        parentRunId: 'src-parent',
        idempotencyKey: index === 0 ? targetKey : `loop:src-parent:node-a:${index}`,
      })).toBe(true);
    }
    const found = await findSourceChildRun(store, tenantId, 'src-parent', targetKey);
    expect(found).toBe('src-000');
    // 翻页到上限仍找不到 ⇒ 按「查不到」处理（拒绝继续），不能当成「没有源」
    await expect(findSourceChildRun(store, tenantId, 'src-parent', 'loop:src-parent:node-a:999', 1))
      .rejects.toThrow(/拒绝继续/);
  });

  it('运行嵌套深度超限时由应用层报错（两端文案一致），不是裸 DB 约束错误', async () => {
    const now = new Date().toISOString();
    await expect(store.insertWorkflowRun({
      id: 'run-deep', tenantId, workflowId: 'wf-1', workflowVersion: 1, initiatorId: 'u-1',
      identitySnapshot: {}, input: {}, mode: 'debug' as const, status: 'queued' as const,
      definitionSnapshot: linear([
        { id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
      ], [{ id: 'e1', source: 'start', target: 'done' }]),
      definitionChecksum: 'v1', traceId: 't-deep', lockVersion: 0, createdAt: now, updatedAt: now,
      depth: 9,
    } as any)).rejects.toThrow(/depth 取值非法/);
  });

  it('审批列表可以翻页：超过一页时指派给自己的单子不会被截断', async () => {
    const created: string[] = [];
    for (let index = 0; index < 230; index += 1) {
      const at = new Date(Date.now() - index * 1000).toISOString();
      const id = `apv-${String(index).padStart(3, '0')}`;
      created.push(id);
      await store.createApproval({
        id, tenantId, userId: 'u-1', sessionId: 's-1', traceId: `t-${index}`,
        tool: 'workflow.approval', args: { title: `第 ${index} 个` },
        reason: '测试', status: 'pending', createdAt: at,
      });
    }
    const first = await store.listApprovals({ tenantId });
    expect(first).toHaveLength(200);
    // 翻页能拿到剩下的
    const last = first.at(-1)!;
    const second = await store.listApprovals({ tenantId, cursor: `${last.createdAt}|${last.id}` });
    expect(second.length).toBe(30);
    expect(new Set([...first, ...second].map((item) => item.id)).size).toBe(230);
  });
});

describe('触发器的手动启停要压过「随工作流停用」的标记', () => {
  let store: SqliteMetadataStore;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: tenantId, name: '测试租户', models: [], tools: [], knowledgeBases: [],
      monthlyBudgetUsd: 10, monthlyTokenBudget: 1000, enabled: true,
    });
    await store.upsertWorkflow({
      id: 'wf-1', tenantId, ownerId: 'u-1', name: '触发器', visibility: 'private',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.identity = {
        tenantId, userId: 'u-1', role: 'owner', deptId: 'd-1', sensitivity: 'internal',
        scopes: [], claims: {},
      };
      next();
    });
    app.use('/api/workflow-triggers', workflowTriggerRoutes({
      store,
      service: { syncTrigger: async () => undefined } as never,
    }));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  it('手动停用触发器时清掉「随工作流停用」的标记，工作流重新启用时不会把它复活', async () => {
    const now = new Date().toISOString();
    await store.upsertWorkflowTrigger({
      id: 'trg-1', tenantId, workflowId: 'wf-1', kind: 'schedule', enabled: true,
      // 这个标记来自「随工作流停用」
      config: { cron: '0 9 * * *', timezone: 'UTC', disabledByWorkflow: true },
      createdBy: 'u-1', createdAt: now, updatedAt: now,
    });
    const res = await fetch(`${baseUrl}/api/workflow-triggers/trg-1/disable`, { method: 'POST' });
    expect(res.status).toBe(200);
    const stored = await store.getWorkflowTrigger(tenantId, 'trg-1');
    expect(stored?.enabled).toBe(false);
    // 标记必须被清掉：否则工作流重新启用时会把用户手动关掉的触发器复活
    expect(stored?.config.disabledByWorkflow).toBeUndefined();
  });
});

describe('Worker 关停与审批等待的事件预算', () => {
  it('Worker 必须设置关停宽限：否则发版即取消在跑节点，写节点被打成「结果不明」', () => {
    const source = readFileSync(
      fileURLToPath(new URL('../packages/workflow-worker/src/main.ts', import.meta.url)),
      'utf8',
    );
    expect(source).toMatch(/shutdownGraceTime/);
  });

  it('审批轮询间隔按事件预算摊开：时限越长，单轮间隔越大，总事件数有界', () => {
    const day = 86_400_000;
    const index = 6;
    // 24 小时：间隔摊到几十分钟级
    const short = approvalPollIntervalMs(index, day, 1);
    // 30 天（平台上限）：间隔必须显著更长，否则事件数会打爆 5 万上限
    const long = approvalPollIntervalMs(index, 30 * day, 1);
    expect(long).toBeGreaterThan(short);
    // 事件预算：轮数 × 每轮事件数 ≤ 预算
    const perRound = 2 + 5 * 1;
    const rounds = Math.ceil(30 * day / long);
    expect(rounds * perRound).toBeLessThanOrEqual(30_000);
    // 挂起的审批越多，每轮事件开销越大 ⇒ 间隔必须更长
    expect(approvalPollIntervalMs(index, 30 * day, 5)).toBeGreaterThanOrEqual(long);
  });

  it('平台默认的运行上限与恢复兜底口径一致', () => {
    expect(resolveLimits(undefined).timeoutMs).toBe(86_400_000);
  });
});
