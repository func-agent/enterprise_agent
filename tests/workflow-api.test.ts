import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  GatewayRequestError,
  HitlManager,
  WorkflowEventBroker,
  TemporalWorkflowService,
  agentErrorHandler,
  runRoutes,
  workflowRoutes,
  workflowRunRoutes,
  workflowTemplateRoutes,
  workflowIdentitySnapshot,
  type WorkflowGatewayPort,
} from '../packages/agent-core/src/index.js';
import {
  SqliteMetadataStore,
  type Identity,
  type ToolSpec,
  type WorkflowRunRecord,
} from '../packages/platform-core/src/index.js';
import type { LlmNodeConfig, WorkflowDefinition } from '@eap/workflow-core';
import { adminRoutes } from '../packages/gateway/src/routes/admin.js';

import { createLinearTemporalClient, createLinearWorkflowHarness, createTemporalClientStub, type LinearWorkflowHarness } from './helpers/linear-workflow.js';

const users: Record<string, Identity> = {
  owner: { tenantId: 't-1', userId: 'u-owner', role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  other: { tenantId: 't-1', userId: 'u-other', role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  multi: {
    tenantId: 't-1', userId: 'u-multi', role: 'employee', deptId: 'd-1', sensitivity: 'internal', scopes: [],
    claims: { dept_ids: ['d-2'] },
  },
  approver: { tenantId: 't-1', userId: 'u-manager', role: 'manager', deptId: 'd-2', sensitivity: 'internal', scopes: [], claims: {} },
  admin: { tenantId: 't-1', userId: 'u-admin', role: 'admin', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  // 第二个管理员：并发审核用 —— 同一版本只能被一个人审成功。
  admin2: { tenantId: 't-1', userId: 'u-admin-2', role: 'admin', deptId: 'd-1', sensitivity: 'internal', scopes: [], claims: {} },
  restrictedAdmin: {
    tenantId: 't-1', userId: 'u-restricted-admin', role: 'admin', deptId: '', sensitivity: 'internal',
    scopes: [], claims: { dept_ids: ['d-1'] }, missingAttributes: ['dept_id'],
  },
};

function llmDefinition(withTool = false): WorkflowDefinition {
  const nodes: WorkflowDefinition['nodes'] = [
    { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
    {
      id: 'review', type: 'llm', implVersion: 1,
      config: { model: 'smart-model', userPrompt: [{ $ref: 'input.question' }], maxOutputTokens: 64 },
    },
  ];
  const edges: WorkflowDefinition['edges'] = [{ id: 'e1', source: 'start', target: 'review' }];
  if (withTool) {
    nodes.push({
      id: 'write', type: 'tool', implVersion: 1,
      config: { serverId: 'mcp', tool: 'write', args: { question: { $ref: 'input.question' } } },
    });
    edges.push({ id: 'e2', source: 'review', target: 'write' });
  }
  nodes.push({
    id: 'done', type: 'output', implVersion: 1,
    config: { fields: { text: { $ref: withTool ? 'nodes.write.output.content' : 'nodes.review.output.text' } } },
  });
  edges.push({ id: 'e3', source: withTool ? 'write' : 'review', target: 'done' });
  return {
    schemaVersion: 1,
    name: '制度审查',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    nodes,
    edges,
  };
}

function tool(name: string, confirmation: boolean): ToolSpec {
  return {
    name, description: name, inputSchema: { type: 'object' }, serverId: 'mcp',
    requiresConfirmation: confirmation, sensitivity: 'internal',
  };
}

describe('B 阶段工作流 REST / SSE', () => {
  let store: SqliteMetadataStore;
  let service: TemporalWorkflowService;
  let linear: LinearWorkflowHarness;
  let events: WorkflowEventBroker;
  let gateway: { chat: ReturnType<typeof vi.fn>; callTool: ReturnType<typeof vi.fn>; listTools: ReturnType<typeof vi.fn> };
  let mcpCall: ReturnType<typeof vi.fn>;
  let server: ReturnType<express.Express['listen']>;
  let baseUrl: string;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertTenant({
      id: 't-1', name: '测试租户', models: ['smart-model'], tools: [], knowledgeBases: ['hr', 'd-1', 'd-2'],
      monthlyBudgetUsd: 100, monthlyTokenBudget: 100000, enabled: true,
    });
    await store.upsertVirtualModel({
      name: 'smart-model', description: '测试模型', targets: [], scenarios: [], enabled: true,
    });
    gateway = {
      chat: vi.fn().mockResolvedValue({
        content: '审查通过', toolCalls: [], promptTokens: 2, completionTokens: 2, traceId: 'llm-trace',
      }),
      callTool: vi.fn().mockResolvedValue({ ok: true, content: '已写入', traceId: 'tool-trace', httpStatus: 200 }),
      listTools: vi.fn().mockResolvedValue([tool('write', true), tool('read', false)]),
    };
    const client = createTemporalClientStub();
    const hitl = new HitlManager(store);
    service = new TemporalWorkflowService({
      store,
      gateway: gateway as unknown as WorkflowGatewayPort as any,
      hitl,
      client,
    });
    linear = createLinearWorkflowHarness({
      store,
      runtime: service.runtime,
      gateway: gateway as any,
      hitl,
      executionContextForRun: async (run) => {
        const name = Object.keys(users).find((key) => users[key].userId === run.initiatorId) ?? 'owner';
        return { identity: users[name], accessToken: `token-${name}` };
      },
    });
    client.workflow = createLinearTemporalClient(store, linear).workflow;
    events = new WorkflowEventBroker(store, { intervalMs: 20 });
    const app = express();
    // 与生产一致：请求体上限远大于工作流定义体积上限，
    // 这样「定义超限」才会走到定义自身的体积校验而不是被请求体限制先拦下。
    app.use(express.json({ limit: '8mb' }));
    app.use((req, _res, next) => {
      const user = String(req.headers['x-test-user'] ?? 'owner');
      req.identity = users[user] ?? users.owner;
      req.rawToken = `token-${user}`;
      next();
    });
    app.use('/api/workflows', workflowRoutes({ store, service }));
    app.use('/api/workflows', workflowRunRoutes({ store, service }));
    app.use('/api/workflow-runs', runRoutes({ store, service, events }));
    app.use('/api/workflow-templates', workflowTemplateRoutes({ store, service }));
    mcpCall = vi.fn();
    app.use(adminRoutes({
      store,
      audit: { record: vi.fn() },
      mcp: { call: mcpCall },
      userAdmin: { list: vi.fn().mockResolvedValue([
        { id: 'u-manager', username: 'manager', enabled: true, tenantId: 't-1', role: 'manager' },
        { id: 'u-manager-2', username: 'manager-2', enabled: true, tenantId: 't-1', role: 'manager' },
        { id: 'u-cross', username: 'cross-manager', enabled: true, tenantId: 't-2', role: 'manager' },
        { id: 'u-employee', username: 'employee', enabled: true, tenantId: 't-1', role: 'employee' },
      ]) },
    } as any));
    app.use(agentErrorHandler);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    events.close();
    await service.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  async function api(path: string, method = 'GET', user = 'owner', body?: unknown): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'x-test-user': user,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function create(user = 'owner', definition?: WorkflowDefinition): Promise<string> {
    const response = await api('/api/workflows', 'POST', user, {
      name: '测试流程', visibility: 'private', definition,
    });
    expect(response.status).toBe(201);
    return (await response.json() as any).data.id;
  }

  async function publish(id: string, user = 'owner'): Promise<void> {
    expect((await api(`/api/workflows/${id}/submit-review`, 'POST', user, {})).status).toBe(200);
    const response = await api(`/api/workflows/${id}/review`, 'POST', 'admin', { decision: 'approved' });
    expect(response.status).toBe(200);
  }

  async function latestRun(id: string): Promise<WorkflowRunRecord> {
    const runs = await store.listWorkflowRuns({ tenantId: 't-1', workflowId: id, limit: 200 });
    return runs[0];
  }

  it('创建、私有隔离、草稿更新、软删除和游标错误均有明确语义', async () => {
    const id = await create();
    await expect((await api('/api/workflows')).json()).resolves.toMatchObject({ data: [{ id }] });
    expect((await (await api('/api/workflows', 'GET', 'other')).json()).data).toEqual([]);
    expect((await api(`/api/workflows/${id}`, 'GET', 'other')).status).toBe(404);
    expect((await api(`/api/workflows/${id}`, 'GET', 'admin')).status).toBe(200);

    const version = await (await api(`/api/workflows/${id}/versions/1`)).json() as any;
    const updated = await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: version.data.definition,
      description: '更新草稿',
    });
    expect(updated.status).toBe(200);
    expect((await api(`/api/workflows/${id}/draft`, 'PUT', 'other', {
      definition: version.data.definition,
    })).status).toBe(404);
    expect((await api('/api/workflows?cursor=garbage')).status).toBe(400);
    expect((await api(`/api/workflows/${id}`, 'DELETE', 'other')).status).toBe(404);
    expect((await api(`/api/workflows/${id}`, 'DELETE')).status).toBe(204);
    expect((await api(`/api/workflows/${id}`)).status).toBe(404);
  });

  it('运行列表支持现存与历史筛选，非法可用性参数明确拒绝', async () => {
    const activeId = await create();
    const historicalId = await create();
    const start = async (workflowId: string): Promise<WorkflowRunRecord> => {
      const response = await api(`/api/workflows/${workflowId}/debug-runs`, 'POST', 'owner', { input: {} });
      expect(response.status).toBe(202);
      const run = (await response.json() as any).data as WorkflowRunRecord;
      await service.waitForIdle(run.tenantId, run.id);
      return run;
    };
    const activeRun = await start(activeId);
    const historicalRun = await start(historicalId);
    expect((await api(`/api/workflows/${historicalId}`, 'DELETE')).status).toBe(204);

    const ids = async (query = ''): Promise<string[]> => {
      const response = await api(`/api/workflow-runs${query}`);
      expect(response.status).toBe(200);
      const payload = await response.json() as any;
      return payload.data.map((item: WorkflowRunRecord) => item.id);
    };
    expect(await ids()).toEqual(expect.arrayContaining([activeRun.id, historicalRun.id]));
    expect(await ids('?workflowAvailability=active')).toEqual([activeRun.id]);
    expect(await ids('?workflowAvailability=unavailable')).toEqual([historicalRun.id]);
    expect((await api('/api/workflow-runs?workflowAvailability=other')).status).toBe(400);
  });

  it('并行运行的多个待审批节点可以按 approvalId 分别唤醒', async () => {
    const workflowId = await create();
    const now = new Date().toISOString();
    const run: WorkflowRunRecord = {
      id: 'run-parallel-approvals', tenantId: 't-1', workflowId, workflowVersion: 1,
      initiatorId: 'u-owner', identitySnapshot: {}, input: {}, mode: 'debug', status: 'waiting_approval',
      definitionSnapshot: llmDefinition(), definitionChecksum: 'v1', traceId: 'trace-parallel-approvals',
      lockVersion: 0, createdAt: now, updatedAt: now,
    };
    expect(await store.insertWorkflowRun(run)).toBe(true);
    for (const nodeId of ['review-a', 'review-b']) {
      const approvalId = `approval-${nodeId}`;
      const assignee = nodeId === 'review-b' ? 'u-manager' : 'u-admin';
      await store.createApproval({
        id: approvalId, tenantId: 't-1', userId: 'u-owner', sessionId: run.id, traceId: run.traceId,
        tool: 'workflow.review', args: { assignment: { mode: 'any', userIds: [assignee], roles: [] } },
        reason: nodeId, status: 'pending', createdAt: now,
      });
      expect(await store.upsertWorkflowStepRun('t-1', {
        id: `${run.id}:${nodeId}`, runId: run.id, nodeId, attempt: 1, status: 'waiting_approval',
        approvalId, sideEffectUnknown: false, createdAt: now, updatedAt: now,
      })).toBe(true);
    }
    await store.transitionApproval('approval-review-b', 't-1', 'pending', {
      status: 'approved', decidedBy: 'u-manager', decidedAt: now,
    });
    const notify = vi.spyOn(service, 'notifyApprovalDecided').mockResolvedValue(true);
    const response = await api(`/api/workflow-runs/${run.id}/approval-decided`, 'POST', 'approver', {
      approvalId: 'approval-review-b',
    });
    expect(response.status).toBe(202);
    expect((await response.json() as any).data).toEqual({
      runId: run.id, approvalId: 'approval-review-b', notified: true,
    });
    expect(notify).toHaveBeenCalledWith('t-1', run.id);
    expect((await api(`/api/workflow-runs/${run.id}/approval-decided`, 'POST', 'admin', {
      approvalId: 'approval-review-a',
    })).status).toBe(409);
    expect((await api(`/api/workflow-runs/${run.id}/approval-decided`, 'POST', 'admin2', {
      approvalId: 'approval-review-a',
    })).status).toBe(403);
    expect((await api(`/api/workflow-runs/${run.id}/approval-decided`, 'POST', 'admin', {
      approvalId: 'approval-not-bound',
    })).status).toBe(409);
  });

  it('补派会签只允许本租户审批角色，且决定后拒绝慢请求改写', async () => {
    const now = new Date().toISOString();
    await store.createApproval({
      id: 'approval-assign-api', tenantId: 't-1', userId: 'u-owner', sessionId: 'run-assign-api',
      traceId: 'trace-assign-api', tool: 'workflow.review', reason: '补派', status: 'pending', createdAt: now,
      args: { assignment: { mode: 'all', userIds: [], roles: [], requiredApprovals: 1 } },
    });
    for (const [user, username, status] of [
      ['restrictedAdmin', 'manager', 403],
      ['admin', 'cross-manager', 400],
      ['admin', 'employee', 400],
    ] as const) {
      expect((await api('/v1/admin/approvals/approval-assign-api/assignees', 'PATCH', user, {
        usernames: [username],
      })).status).toBe(status);
    }
    const response = await api('/v1/admin/approvals/approval-assign-api/assignees', 'PATCH', 'admin', {
      usernames: ['manager'],
    });
    expect(response.status).toBe(200);
    expect((await response.json() as any).data).toMatchObject({
      id: 'approval-assign-api', tenantId: 't-1', status: 'pending',
      args: { assignment: { userIds: ['u-manager'] } },
    });
    expect(await store.transitionApproval('approval-assign-api', 't-1', 'pending', {
      status: 'approved', decidedBy: 'u-manager', decidedAt: now,
    })).toBe(true);
    expect((await api('/v1/admin/approvals/approval-assign-api/assignees', 'PATCH', 'admin', {
      usernames: ['manager-2'],
    })).status).toBe(409);
    expect(await store.getApproval('approval-assign-api')).toMatchObject({
      status: 'approved', decidedBy: 'u-manager',
      args: { assignment: { userIds: ['u-manager'] } },
    });
  });

  it('知识范围白名单按当前用户部门收窄，管理员保留租户范围', async () => {
    const ownerScope = await service.resourceScope(users.owner, 'token-owner');
    expect(ownerScope.knowledgeScopes).toEqual(['d-1']);
    const multiScope = await service.resourceScope(users.multi, 'token-multi');
    expect(multiScope.knowledgeScopes).toEqual(['d-1', 'd-2']);
    const adminScope = await service.resourceScope(users.admin, 'token-admin');
    expect(adminScope.knowledgeScopes).toEqual(['hr', 'd-1', 'd-2']);
  });

  it('送审由管理员发布，管理员只能直接发布自己的草稿', async () => {
    const id = await create('owner', llmDefinition());
    expect((await api(`/api/workflows/${id}/publish`, 'POST', 'owner', {})).status).toBe(403);
    await publish(id);
    const published = await (await api(`/api/workflows/${id}/versions/1`)).json() as any;
    expect(published.data).toMatchObject({
      status: 'published', createdBy: 'u-owner', reviewedBy: 'u-admin', publishedBy: 'u-admin',
    });

    const adminOwned = await create('admin');
    expect((await api(`/api/workflows/${adminOwned}/publish`, 'POST', 'admin', {})).status).toBe(200);
    const another = await create('owner');
    expect((await api(`/api/workflows/${another}/publish`, 'POST', 'admin', {})).status).toBe(403);

    const newDraft = await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: llmDefinition(),
    });
    expect(newDraft.status).toBe(200);
    expect((await newDraft.json() as any).data).toMatchObject({ version: 2, status: 'draft' });
  });

  it('正式发布运行使用当前用户令牌，运行和步骤按所有权授权', async () => {
    const id = await create('owner', llmDefinition());
    await publish(id);
    expect((await api(`/api/workflows/${id}/runs`, 'POST', 'other', {
      version: 1, input: { question: 'Q' },
    })).status).toBe(404);
    const response = await api(`/api/workflows/${id}/runs`, 'POST', 'owner', {
      version: 1, input: { question: '请审查制度' }, idempotencyKey: 'request-1',
    });
    expect(response.status).toBe(202);
    const queued = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(queued.tenantId, queued.id);
    const finished = await store.getWorkflowRun('t-1', queued.id);
    expect(finished?.status).toBe('succeeded');
    expect(gateway.chat).toHaveBeenCalledWith('token-owner', expect.objectContaining({ sessionId: queued.id }));

    expect((await api(`/api/workflow-runs/${queued.id}`)).status).toBe(200);
    expect((await api(`/api/workflow-runs/${queued.id}/steps`)).status).toBe(200);
    expect((await api(`/api/workflow-runs/${queued.id}`, 'GET', 'other')).status).toBe(404);
    expect((await api(`/api/workflow-runs/${queued.id}/steps`, 'GET', 'other')).status).toBe(404);
    expect((await api(`/api/workflow-runs/${queued.id}`, 'GET', 'admin')).status).toBe(200);
    expect((await api(`/api/workflow-runs/${queued.id}/steps?cursor=bad`)).status).toBe(400);

    const replay = await api(`/api/workflows/${id}/runs`, 'POST', 'owner', {
      version: 1, input: { question: '请审查制度' }, idempotencyKey: 'request-1',
    });
    expect((await replay.json() as any).data.id).toBe(queued.id);
    const conflict = await api(`/api/workflows/${id}/runs`, 'POST', 'owner', {
      version: 1, input: { question: '不同输入' }, idempotencyKey: 'request-1',
    });
    expect(conflict.status).toBe(409);
  });

  it('按节点调试只执行目标及其必要祖先，不触发后续写工具', async () => {
    const id = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '只调试模型' }, nodeId: 'review',
    });
    expect(response.status).toBe(202);
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('succeeded');
    expect(gateway.chat).toHaveBeenCalledTimes(1);
    expect(gateway.callTool).not.toHaveBeenCalled();
    expect(await store.getWorkflowStepRun('t-1', run.id, 'write')).toBeUndefined();
    const steps = await store.listWorkflowStepRuns('t-1', run.id);
    expect(steps.map((step) => step.nodeId).sort()).toEqual(['debug-output', 'review', 'start']);
  });

  it('审批决定后由 Temporal 续跑，原参数只执行一次', async () => {
    const id = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '提交写入' },
    });
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');
    expect(gateway.callTool).not.toHaveBeenCalled();

    const step = await store.getWorkflowStepRun('t-1', run.id, 'write');
    await store.transitionApproval(step!.approvalId!, 't-1', 'pending', {
      status: 'approved', decidedBy: 'u-admin', decidedAt: new Date().toISOString(),
    });
    expect((await linear.resume(run)).status).toBe('succeeded');
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
    expect(gateway.callTool).toHaveBeenCalledWith('token-owner', expect.objectContaining({
      approvalId: step!.approvalId, traceId: run.traceId, sessionId: run.id,
    }));
    expect((await api(`/api/workflow-runs/${run.id}/resume`, 'POST', 'owner', {})).status).toBe(404);
  });

  it('取消运行会同步取消审批单，历史僵尸待办也不能继续批准', async () => {
    const id = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '等待取消' },
    });
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    const step = await store.getWorkflowStepRun('t-1', run.id, 'write');
    expect((await api(`/api/workflow-runs/${run.id}/cancel`, 'POST', 'owner', {})).status).toBe(200);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('cancelled');
    expect((await store.getApproval(step!.approvalId!))?.status).toBe('cancelled');
    expect(gateway.callTool).not.toHaveBeenCalled();

    const decide = await api(`/v1/admin/approvals/${step!.approvalId}/decide`, 'POST', 'admin', {
      decision: 'approved',
    });
    expect(decide.status).toBe(409);
    expect((await decide.json() as any).error).toBe('approval_already_decided');

    // 模拟修复前遗留的 pending 审批：即使状态被脏数据恢复，运行状态也会拦住审批。
    await store.transitionApproval(step!.approvalId!, 't-1', 'cancelled', { status: 'pending' });
    const legacy = await api(`/v1/admin/approvals/${step!.approvalId}/decide`, 'POST', 'admin', {
      decision: 'approved',
    });
    expect(legacy.status).toBe(409);
    expect((await legacy.json() as any).error).toBe('workflow_run_not_waiting');
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('审批单已建、运行尚在停到审批点的路上时，审批决策不被误判为 409', async () => {
    const id = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '等待审批' },
    });
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    const step = await store.getWorkflowStepRun('t-1', run.id, 'write');
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');

    // 模拟「节点已建审批单、运行时还没把运行转成 waiting_approval」的窗口
    const current = (await store.getWorkflowRun('t-1', run.id))!;
    await store.transitionWorkflowRun('t-1', run.id, 'waiting_approval', current.lockVersion, {
      status: 'running',
      updatedAt: new Date().toISOString(),
    });
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('running');

    const decide = await api(`/v1/admin/approvals/${step!.approvalId}/decide`, 'POST', 'admin', {
      decision: 'approved',
    });
    // 关键：审批人正常的决策不能被这个窗口误判成 409
    expect(decide.status).toBe(200);
    expect((await store.getApproval(step!.approvalId!))?.status).toBe('approved');
  });

  it('工作流知识库写审批只批准不提前执行，实际写入留给节点恢复', async () => {
    const id = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '等待知识写入' },
    });
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');
    const approvalId = `${run.id}-knowledge-write`;
    await store.createApproval({
      id: approvalId, tenantId: 't-1', userId: 'u-owner', sessionId: run.id, traceId: run.traceId,
      tool: 'knowledge.upsert_document', args: { title: '制度', content: '正文' },
      reason: '工作流知识写入', status: 'pending', createdAt: new Date().toISOString(),
    });

    const decided = await api(`/v1/admin/approvals/${approvalId}/decide`, 'POST', 'admin', {
      decision: 'approved',
    });
    expect(decided.status).toBe(200);
    const payload = await decided.json() as any;
    expect(payload.data.status).toBe('approved');
    expect(payload).not.toHaveProperty('executed');
    expect(mcpCall).not.toHaveBeenCalled();
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('审批等待期间撤销工具权限后，恢复重新鉴权且不会调用旧工具', async () => {
    const id = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '等待权限变化' },
    });
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    const step = await store.getWorkflowStepRun('t-1', run.id, 'write');
    await store.transitionApproval(step!.approvalId!, 't-1', 'pending', { status: 'approved' });
    gateway.listTools.mockResolvedValue([]);

    expect((await linear.resume(run)).status).toBe('failed');
    expect(await store.getWorkflowRun('t-1', run.id)).toMatchObject({
      status: 'failed', errorCode: 'tool_not_allowed',
    });
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('SSE 首帧为完整快照，终态发送 done；越权订阅返回 404', async () => {
    const id = await create('owner', llmDefinition());
    await publish(id);
    const response = await api(`/api/workflows/${id}/runs`, 'POST', 'owner', {
      version: 1, input: { question: 'SSE' },
    });
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    expect((await api(`/api/workflow-runs/${run.id}/events`, 'GET', 'other')).status).toBe(404);
    const stream = await api(`/api/workflow-runs/${run.id}/events`);
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toContain('text/event-stream');
    const text = await stream.text();
    expect(text).toContain('event: snapshot\n');
    expect(text).toContain('event: done\n');
    expect(text.indexOf('event: snapshot')).toBeLessThan(text.indexOf('event: done'));
    expect(text).not.toContain('token-owner');
  });

  it('审批仍在等待步骤中时就推送 approval_decided', async () => {
    const id = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '等待审批事件' },
    });
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    const step = await store.getWorkflowStepRun('t-1', run.id, 'write');
    const controller = new AbortController();
    const stream = await fetch(`${baseUrl}/api/workflow-runs/${run.id}/events`, {
      headers: { 'x-test-user': 'owner' }, signal: controller.signal,
    });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      while (!text.includes('event: snapshot')) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain('event: snapshot');

      expect((await api(`/v1/admin/approvals/${step!.approvalId}/decide`, 'POST', 'admin', {
        decision: 'approved',
      })).status).toBe(200);
      while (!text.includes('event: approval_decided')) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
      }
      expect(text).toContain('event: approval_decided');
      expect(text).toContain('"decision":"approved"');
      expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');
      expect(gateway.callTool).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
      await api(`/api/workflow-runs/${run.id}/cancel`, 'POST', 'owner', {});
    }
  });

  it('待审队列只有管理员可见，并标出不能自审的条目', async () => {
    const id = await create('owner', llmDefinition());
    expect((await api(`/api/workflows/${id}/submit-review`, 'POST', 'owner', {})).status).toBe(200);

    // 队列会暴露他人草稿的存在与作者：非管理员连看都不该看见
    expect((await api('/api/workflows/review-queue', 'GET', 'owner')).status).toBe(403);
    expect((await api('/api/workflows/review-queue', 'GET', 'other')).status).toBe(403);
    expect((await api('/api/workflows/review-queue', 'GET', 'multi')).status).toBe(403);

    // 管理员能看见，且自己不是作者 → 可判定
    const queueOf = async (user: string): Promise<Array<Record<string, unknown>>> => {
      const response = await api('/api/workflows/review-queue', 'GET', user);
      return (await response.json()).data as Array<Record<string, unknown>>;
    };
    const view = await api('/api/workflows/review-queue', 'GET', 'admin');
    expect(view.status).toBe(200);
    const items = await queueOf('admin');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      workflowId: id, version: 1, createdBy: 'u-owner', canDecide: true,
    });

    // 管理员自己维护的草稿：别人代为送审后，作者在队列里**不可判定**（禁止自审）
    const ownId = await create('admin', llmDefinition());
    expect((await api(`/api/workflows/${ownId}/submit-review`, 'POST', 'admin2', {})).status).toBe(200);
    const forAuthor = await queueOf('admin');
    expect(forAuthor.find((item) => item.workflowId === ownId)?.canDecide).toBe(false);
    const forOther = await queueOf('admin2');
    expect(forOther.find((item) => item.workflowId === ownId)?.canDecide).toBe(true);

    // 作者不是当前管理员、但最后修改人是当前管理员时，同样不能给出审核入口
    const editedId = await create('owner', llmDefinition());
    const original = await (await api(`/api/workflows/${editedId}/versions/1`, 'GET', 'owner')).json() as any;
    const edited = await api(`/api/workflows/${editedId}/draft`, 'PUT', 'admin', {
      definition: original.data.definition,
    });
    expect(edited.status).toBe(200);
    expect((await edited.json()).data.lastModifiedBy).toBe('u-admin');
    expect((await api(`/api/workflows/${editedId}/submit-review`, 'POST', 'owner', {})).status).toBe(200);
    expect((await queueOf('admin')).find((item) => item.workflowId === editedId)).toMatchObject({
      createdBy: 'u-owner', lastModifiedBy: 'u-admin', canDecide: false,
    });
    expect((await queueOf('admin2')).find((item) => item.workflowId === editedId)?.canDecide).toBe(true);

    // 审核完成后条目离队
    expect((await api(`/api/workflows/${id}/review`, 'POST', 'admin', { decision: 'approved' })).status).toBe(200);
    const after = await queueOf('admin');
    expect(after.find((item) => item.workflowId === id)).toBeUndefined();
  });

  it('待审队列按游标翻页：不重不漏，被审掉的条目不会复活', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const id = await create('owner', llmDefinition());
      expect((await api(`/api/workflows/${id}/submit-review`, 'POST', 'owner', {})).status).toBe(200);
      ids.push(id);
    }

    // 逐页取完（limit=1，每页一条）：收集到的条目必须与播种的完全一致 —— 不重不漏
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const query = `/api/workflows/review-queue?limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const response = await api(query, 'GET', 'admin');
      expect(response.status).toBe(200);
      const payload = await response.json() as { data: Array<{ workflowId: string }>; nextCursor?: string };
      pages += 1;
      // 游标不推进就是死循环：先把测试钉住，别让 CI 空转
      expect(pages).toBeLessThan(10);
      for (const item of payload.data) seen.push(item.workflowId);
      if (!payload.nextCursor) break;
      cursor = payload.nextCursor;
    }
    expect(seen).toHaveLength(ids.length);
    expect(new Set(seen).size).toBe(ids.length);
    expect([...seen].sort()).toEqual([...ids].sort());

    // 一次取完（条数小于 limit）时不该再给游标：客户端没有下一页可取
    const all = await (await api('/api/workflows/review-queue?limit=10', 'GET', 'admin')).json() as any;
    expect(all.data).toHaveLength(ids.length);
    expect(all.nextCursor).toBeUndefined();

    // 翻页途中被审掉的条目不会在后续页复活（游标是「排在他后面」，不是「重新从头找」）
    const firstPage = await (await api('/api/workflows/review-queue?limit=1', 'GET', 'admin')).json() as any;
    const nextCursor = String(firstPage.nextCursor);
    const victim = String(firstPage.data[0].workflowId);
    expect((await api(`/api/workflows/${victim}/review`, 'POST', 'admin', { decision: 'approved' })).status).toBe(200);
    const rest = await (await api(
      `/api/workflows/review-queue?limit=10&cursor=${encodeURIComponent(nextCursor)}`, 'GET', 'admin',
    )).json() as any;
    const restIds = (rest.data as Array<{ workflowId: string }>).map((item) => item.workflowId);
    expect(restIds).not.toContain(victim);
    expect(restIds).toHaveLength(ids.length - 1);

    // 游标来自客户端：结构非法时明确 400，不能静默从头开始（那会让客户端拿到重复数据）
    expect((await api('/api/workflows/review-queue?cursor=garbage', 'GET', 'admin')).status).toBe(400);
    expect((await api('/api/workflows/review-queue?limit=0', 'GET', 'admin')).status).toBe(400);
  });

  it('待审队列按真实送审时刻排序与显示，而不是按草稿创建时刻', async () => {
    // 先建 A 再建 B，但**后**送审 A：按草稿创建时刻排会把 B 排在前面，按送审时刻排才对
    const idA = await create('owner', llmDefinition());
    const idB = await create('owner', llmDefinition());
    expect((await api(`/api/workflows/${idB}/submit-review`, 'POST', 'owner', {})).status).toBe(200);
    // 拉开两个送审时刻：毫秒级排序键分不出先后
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect((await api(`/api/workflows/${idA}/submit-review`, 'POST', 'owner', {})).status).toBe(200);

    const queue = (await (await api('/api/workflows/review-queue', 'GET', 'admin')).json()).data as Array<Record<string, unknown>>;
    expect(queue).toHaveLength(2);
    const ids = queue.map((item) => item.workflowId);
    expect(ids.indexOf(idA)).toBeLessThan(ids.indexOf(idB));

    // 条目带的是送审时刻本身：两者相差约一秒，而不是同一时刻
    const submittedA = Date.parse(String(queue[0].submittedAt));
    const submittedB = Date.parse(String(queue[1].submittedAt));
    expect(submittedA - submittedB).toBeGreaterThan(900);
  });

  it('中断运行的人工恢复：原发起人可重放，他人不可，管理员也不能代跑', async () => {
    const id = await create('owner', llmDefinition());
    // 直接落一条 running 运行，再由运行时打成 interrupted（模拟进程重启遗留）
    const now = new Date().toISOString();
    const runId = 'run-interrupted-api';
    expect(await store.insertWorkflowRun({
      id: runId, tenantId: 't-1', workflowId: id, workflowVersion: 1,
      initiatorId: 'u-owner', identitySnapshot: {}, input: { question: '重放' }, mode: 'debug', status: 'running',
      definitionSnapshot: llmDefinition(), definitionChecksum: 'checksum-interrupted', traceId: 'trace-interrupted',
      lockVersion: 0, createdAt: now, startedAt: now, updatedAt: now,
    })).toBe(true);
    await service.runtime.interrupt('t-1', runId);
    expect((await store.getWorkflowRun('t-1', runId))?.status).toBe('interrupted');

    // 别人连这条运行都看不见：可见范围先于恢复权限判定
    expect((await api(`/api/workflow-runs/${runId}`, 'GET', 'other')).status).toBe(404);
    expect((await api(`/api/workflow-runs/${runId}/recover`, 'POST', 'other', {})).status).toBe(404);
    // 管理员看得见，但不能用管理员身份代跑他人的运行（见 8.3）
    expect((await api(`/api/workflow-runs/${runId}/recover`, 'POST', 'admin', {})).status).toBe(403);

    // 原发起人重放：服务端新建一条运行，旧运行保持终态
    const recovered = await api(`/api/workflow-runs/${runId}/recover`, 'POST', 'owner', {});
    expect(recovered.status).toBe(202);
    const payload = await recovered.json() as any;
    expect(payload.data.id).not.toBe(runId);
    expect(payload.data.recoveredFrom).toBe(runId);
    expect((await store.getWorkflowRun('t-1', runId))?.status).toBe('interrupted');
  });

  it('两个管理员并发审核同一版本：只有一个生效，另一个收到 409', async () => {
    const id = await create('owner', llmDefinition());
    expect((await api(`/api/workflows/${id}/submit-review`, 'POST', 'owner', {})).status).toBe(200);

    const [first, second] = await Promise.all([
      api(`/api/workflows/${id}/review`, 'POST', 'admin', { decision: 'approved' }),
      api(`/api/workflows/${id}/review`, 'POST', 'admin2', { decision: 'approved' }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 409]);
    // 落败方的错误码取决于竞态时序：读到的版本已经不在审核中 → invalid_version_state；
    // 读到的仍在审核中但条件更新没命中 → workflow_review_rejected。两者都是 409。
    const loser = (await first.json()).error ?? (await second.json()).error;
    expect(['invalid_version_state', 'workflow_review_rejected']).toContain(loser);

    // 最终状态唯一：不会既发布又被驳回
    const version = await (await api(`/api/workflows/${id}/versions/1`, 'GET', 'admin')).json() as any;
    expect(['published', 'rejected']).toContain(version.data.status);
    expect(version.data.status).toBe('published');
    // 队列里也已经不在了
    const queue = (await (await api('/api/workflows/review-queue', 'GET', 'admin')).json()).data as Array<Record<string, unknown>>;
    expect(queue.find((item) => item.workflowId === id)).toBeUndefined();
  });

  it('并发审核给出相反结论时，终态仍然唯一', async () => {
    const id = await create('owner', llmDefinition());
    expect((await api(`/api/workflows/${id}/submit-review`, 'POST', 'owner', {})).status).toBe(200);

    const [approve, reject] = await Promise.all([
      api(`/api/workflows/${id}/review`, 'POST', 'admin', { decision: 'approved' }),
      api(`/api/workflows/${id}/review`, 'POST', 'admin2', { decision: 'rejected', comment: '流程说明不足' }),
    ]);
    const statuses = [approve.status, reject.status].sort();
    expect(statuses).toEqual([200, 409]);
    const version = await (await api(`/api/workflows/${id}/versions/1`, 'GET', 'admin')).json() as any;
    // 赢的那一个决定终态：要么发布，要么驳回，不存在中间态
    expect(['published', 'rejected']).toContain(version.data.status);
    if (version.data.status === 'published') {
      expect(approve.status).toBe(200);
      expect(version.data.reviewedBy).toBe('u-admin');
    } else {
      expect(reject.status).toBe(200);
      expect(version.data.reviewedBy).toBe('u-admin-2');
    }
  });

  it('可见范围翻转为部门可见时不会落进「对所有者也不可见」的死状态', async () => {
    const id = await create('owner');
    const version = await (await api(`/api/workflows/${id}/versions/1`)).json() as any;
    // 单部门用户省略 deptId：按新建路径同款规则自动绑定唯一部门
    const flipped = await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: version.data.definition, visibility: 'department',
    });
    expect(flipped.status).toBe(200);
    const workflow = await store.getWorkflow('t-1', id);
    expect(workflow?.visibility).toBe('department');
    expect(workflow?.deptId).toBe('d-1');
    // 关键：工作流对所有者本人仍然可见，也没有从列表里消失
    expect((await api(`/api/workflows/${id}`, 'GET', 'owner')).status).toBe(200);
    expect((await (await api('/api/workflows', 'GET', 'owner')).json()).data).toHaveLength(1);

    // 多部门用户省略 deptId：必须显式选择部门，否则整条拒绝
    const multiId = await create('multi');
    const multiVersion = await (await api(`/api/workflows/${multiId}/versions/1`, 'GET', 'multi')).json() as any;
    const rejected = await api(`/api/workflows/${multiId}/draft`, 'PUT', 'multi', {
      definition: multiVersion.data.definition, visibility: 'department',
    });
    // 归属不合法是**请求问题**（400），不是状态冲突（409）
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toBe('workflow_department_invalid');
    // 拒绝后可见范围没有被改掉，工作流仍然可见
    expect((await store.getWorkflow('t-1', multiId))?.visibility).toBe('private');
    expect((await api(`/api/workflows/${multiId}`, 'GET', 'multi')).status).toBe(200);
    // 关键：拒绝发生在写版本之前 —— 不留下孤儿草稿版本
    const listed = await store.listWorkflowVersions('t-1', multiId);
    expect(listed).toHaveLength(1);
    expect((await store.getWorkflow('t-1', multiId))?.currentDraftVersion).toBe(1);
  });

  it('更新时省略 deptId 保留库中原值；显式清空按可见范围分别放行或拒绝', async () => {
    const id = await create('owner');
    const version = await (await api(`/api/workflows/${id}/versions/1`)).json() as any;
    // 先翻到部门可见（单部门身份自动绑定 d-1）
    expect((await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: version.data.definition, visibility: 'department',
    })).status).toBe(200);
    expect((await store.getWorkflow('t-1', id))?.deptId).toBe('d-1');

    // 关键：后续更新**省略** deptId —— 归属必须保留，不能被清空。
    // 清空后 visibility=department 的工作流对所有者与整个部门同时消失，且没有报错。
    expect((await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: version.data.definition, name: '只改名字',
    })).status).toBe(200);
    const kept = await store.getWorkflow('t-1', id);
    expect(kept?.deptId).toBe('d-1');
    expect(kept?.visibility).toBe('department');
    expect((await api(`/api/workflows/${id}`, 'GET', 'owner')).status).toBe(200);

    // 显式清空：部门可见时必须拒绝（否则落进「对谁都不可见」的死状态）
    const rejected = await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: version.data.definition, deptId: '',
    });
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error).toBe('workflow_department_invalid');
    expect((await store.getWorkflow('t-1', id))?.deptId).toBe('d-1');

    // 可见范围不是部门可见时，显式清空是允许的
    const privateId = await create('owner');
    const privateVersion = await (await api(`/api/workflows/${privateId}/versions/1`)).json() as any;
    expect((await api(`/api/workflows/${privateId}/draft`, 'PUT', 'owner', {
      definition: privateVersion.data.definition, deptId: 'd-1',
    })).status).toBe(200);
    expect((await store.getWorkflow('t-1', privateId))?.deptId).toBe('d-1');
    expect((await api(`/api/workflows/${privateId}/draft`, 'PUT', 'owner', {
      definition: privateVersion.data.definition, deptId: '',
    })).status).toBe(200);
    expect((await store.getWorkflow('t-1', privateId))?.deptId).toBeUndefined();
  });

  it('软删除后已发布版本仍然可读，非属主删除返回 403', async () => {
    const id = await create('owner', llmDefinition());
    await publish(id);
    // 租户可见时，非属主也能看到工作流
    const visible = await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: llmDefinition(), visibility: 'tenant',
    });
    expect(visible.status).toBe(200);
    expect((await api(`/api/workflows/${id}/draft`, 'PUT', 'other', {
      definition: llmDefinition(),
    })).status).toBe(403);

    expect((await api(`/api/workflows/${id}`, 'DELETE', 'other')).status).toBe(403);
    expect((await api(`/api/workflows/${id}`, 'DELETE', 'owner')).status).toBe(204);
    // 软删除移除工作流本身，但不删除版本证据：已发布版本仍然可读
    expect((await api(`/api/workflows/${id}`, 'GET', 'owner')).status).toBe(404);
    const version = await api(`/api/workflows/${id}/versions/1`, 'GET', 'owner');
    expect(version.status).toBe(200);
    expect((await version.json() as any).data).toMatchObject({ status: 'published', version: 1 });
  });

  it('非属主调试返回 403 而不是 404，定义体积超限返回 413', async () => {
    const id = await create('owner', llmDefinition());
    // 先把可见范围放开到租户，非属主才看得到工作流
    expect((await api(`/api/workflows/${id}/draft`, 'PUT', 'owner', {
      definition: llmDefinition(), visibility: 'tenant',
    })).status).toBe(200);
    const debug = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'other', {
      input: { question: '越权调试' },
    });
    expect(debug.status).toBe(403);
    expect((await debug.json() as any).error).toBe('debug_forbidden');

    const huge = llmDefinition();
    // 节点配置是联合类型，这里要往 LLM 节点塞超长提示词，先按成员类型取。
    const hugeConfig = huge.nodes[1].config as LlmNodeConfig;
    hugeConfig.userPrompt = ['x'.repeat(1024 * 1024 + 16)];
    const tooLarge = await api('/api/workflows', 'POST', 'owner', {
      name: '超大定义', visibility: 'private', definition: huge,
    });
    expect(tooLarge.status).toBe(413);
    expect((await tooLarge.json() as any).error).toBe('definition_too_large');
  });

  it('网关不可达时启动如实报错，旧手动恢复接口不再可用', async () => {
    const id = await create('owner', llmDefinition());
    // 网关不可达：启动直接报错，不会创建一个永远跑不起来的运行
    gateway.listTools.mockRejectedValue(new Error('网关不可达'));
    const failed = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '网关不可达' },
    });
    expect(failed.status).toBe(503);
    expect((await failed.json() as any).error).toBe('resource_scope_unavailable');
    expect(await store.listWorkflowRuns({ tenantId: 't-1' })).toHaveLength(0);

    gateway.listTools.mockResolvedValue([tool('write', true), tool('read', false)]);
    const toolId = await create('owner', llmDefinition(true));
    const response = await api(`/api/workflows/${toolId}/debug-runs`, 'POST', 'owner', {
      input: { question: '等待审批' },
    });
    expect(response.status).toBe(202);
    const run = (await response.json() as any).data as WorkflowRunRecord;
    await service.waitForIdle(run.tenantId, run.id);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');

    // 旧手动恢复协议已移除；审批续跑只由 Temporal Signal / Timer 驱动。
    expect((await api(`/api/workflow-runs/${run.id}/resume`, 'POST', 'owner', {})).status).toBe(404);
    expect((await store.getWorkflowRun('t-1', run.id))?.status).toBe('waiting_approval');
  });

  it('资源目录返回 401 时要求重新认证，且不会创建运行', async () => {
    const id = await create('owner', llmDefinition());
    gateway.listTools.mockRejectedValue(new GatewayRequestError('unauthorized', 401, '', 'unauthorized'));
    const response = await api(`/api/workflows/${id}/debug-runs`, 'POST', 'owner', {
      input: { question: '过期令牌' },
    });
    expect(response.status).toBe(401);
    expect((await response.json() as any).error).toBe('authentication_expired');
    expect(await store.listWorkflowRuns({ tenantId: 't-1' })).toHaveLength(0);
  });

  it('同一运行最多五个事件订阅，释放后可重新订阅', async () => {
    const id = await create();
    const now = new Date().toISOString();
    const definition: WorkflowDefinition = {
      schemaVersion: 1, name: '等待', inputSchema: { type: 'object', properties: {} },
      nodes: [{ id: 'start', type: 'input', implVersion: 1, config: { fields: [] } },
        { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } }],
      edges: [{ id: 'e', source: 'start', target: 'done' }],
    };
    const run: WorkflowRunRecord = {
      id: 'run-queued', tenantId: 't-1', workflowId: id, workflowVersion: 1, initiatorId: 'u-owner',
      identitySnapshot: {}, input: {}, mode: 'debug', status: 'queued', definitionSnapshot: definition,
      definitionChecksum: 'debug-checksum', traceId: 'trace-queued', lockVersion: 0, createdAt: now, updatedAt: now,
    };
    expect(await store.insertWorkflowRun(run)).toBe(true);
    const closes: Array<() => void> = [];
    for (let index = 0; index < 5; index++) {
      const close = events.subscribe(run, () => undefined);
      expect(close).toBeDefined();
      closes.push(close!);
    }
    expect(events.subscribe(run, () => undefined)).toBeUndefined();
    expect(events.subscriberCount('t-1', run.id)).toBe(5);
    closes[0]();
    expect(events.subscriberCount('t-1', run.id)).toBe(4);
    expect(events.subscribe(run, () => undefined)).toBeDefined();
    events.close();
    expect(events.subscriberCount('t-1', run.id)).toBe(0);
  });

  it('C6：受限管理员不继承他人私有数据、审核权限或任何变更入口', async () => {
    const id = await create('owner');
    const now = new Date().toISOString();
    const run: WorkflowRunRecord = {
      id: 'run-other', tenantId: 't-1', workflowId: id, workflowVersion: 1, initiatorId: 'u-owner',
      identitySnapshot: {}, input: {}, mode: 'debug', status: 'queued', definitionSnapshot: llmDefinition(),
      definitionChecksum: 'other-checksum', traceId: 'trace-other', lockVersion: 0, createdAt: now, updatedAt: now,
    };
    expect(await store.insertWorkflowRun(run)).toBe(true);
    await store.upsertWorkflow({
      id: 'tenant-visible', tenantId: 't-1', ownerId: 'u-other', deptId: 'd-1', name: '租户只读对照',
      visibility: 'tenant', currentDraftVersion: 1, createdAt: now, updatedAt: now,
    });

    expect((await (await api('/api/workflows', 'GET', 'restrictedAdmin')).json()).data)
      .toMatchObject([{ id: 'tenant-visible' }]);
    expect((await api('/api/workflows/tenant-visible', 'GET', 'restrictedAdmin')).status).toBe(200);
    expect((await api(`/api/workflows/${id}`, 'GET', 'restrictedAdmin')).status).toBe(404);
    expect((await api(`/api/workflow-runs/${run.id}`, 'GET', 'restrictedAdmin')).status).toBe(404);
    expect((await api('/api/workflows/review-queue', 'GET', 'restrictedAdmin')).status).toBe(403);

    const mutations: Array<[string, string, unknown?]> = [
      ['/api/workflows', 'POST', { name: '不应创建' }],
      [`/api/workflows/${id}/draft`, 'PUT', { definition: llmDefinition() }],
      [`/api/workflows/${id}/validate`, 'POST', { definition: llmDefinition() }],
      [`/api/workflows/${id}/submit-review`, 'POST', {}],
      [`/api/workflows/${id}/review`, 'POST', { decision: 'approved' }],
      [`/api/workflows/${id}/publish`, 'POST', {}],
      [`/api/workflows/${id}`, 'DELETE'],
      [`/api/workflows/${id}/debug-runs`, 'POST', { input: { question: '不应运行' } }],
      [`/api/workflow-runs/${run.id}/cancel`, 'POST', {}],
      [`/api/workflow-runs/${run.id}/recover`, 'POST', {}],
      ['/api/workflow-templates', 'POST', { name: '不应创建', scope: 'tenant', workflowId: id, version: 1 }],
      ['/api/workflow-templates/template-1/install', 'POST', { bindings: [] }],
    ];
    for (const [path, method, body] of mutations) {
      const response = await api(path, method, 'restrictedAdmin', body);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect((await response.json() as any).error).toBe('identity_attributes_unconfirmed');
    }
    expect(await store.listWorkflows({ tenantId: 't-1' })).toHaveLength(2);
    expect(await store.listWorkflowRuns({ tenantId: 't-1' })).toHaveLength(1);
    expect(await store.listWorkflowTemplates('t-1', { limit: 200 })).toHaveLength(0);
  });

  it('C6：身份快照记录受限状态（事后审计要能看出当时属性未确认）', () => {
    // 少了这一项，快照里的 role/deptId 看起来与正常身份一样 ——
    // 事后翻记录会误判成「当时是个正常管理员」。
    expect(workflowIdentitySnapshot(users.restrictedAdmin).missingAttributes).toEqual(['dept_id']);
    expect(workflowIdentitySnapshot(users.admin).missingAttributes).toEqual([]);
    // ⚠ 受限身份即使声称自己是管理员，快照里也不该把「受限」抹掉。
    const snapshot = workflowIdentitySnapshot(users.restrictedAdmin);
    expect(snapshot.role).toBe('admin');
    expect(snapshot.deptId).toBe('');
    expect(snapshot.missingAttributes).toContain('dept_id');
  });
});
