import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HitlManager,
  createWorkflowNodeHandlers,
  GatewayRequestError,
  type WorkflowExecutionContext,
  type WorkflowGatewayPort,
} from '../packages/agent-core/src/index.js';
import { SqliteMetadataStore } from '../packages/platform-core/src/index.js';
import type { Identity, ToolSpec, WorkflowRunRecord } from '../packages/platform-core/src/index.js';
import {
  WorkflowRuntime,
  type WorkflowDefinition,
  type WorkflowStartRequest,
} from '@eap/workflow-core';

import { createLinearWorkflowHarness, type LinearWorkflowHarness } from './helpers/linear-workflow.js';

const identity: Identity = {
  tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'd-1',
  sensitivity: 'internal', scopes: [], claims: {},
};
const execution: WorkflowExecutionContext = { identity, accessToken: 'memory-only-token' };
const resources = {
  models: ['smart-model'],
  tools: ['knowledge/knowledge.search', 'mcp/read', 'mcp/write'],
  knowledgeScopes: ['d-1'],
};

function definition(type: 'llm' | 'knowledge' | 'tool' | 'approval' | 'agent'): WorkflowDefinition {
  const config = {
    llm: {
      model: 'smart-model',
      systemPrompt: '请输出 JSON',
      userPrompt: ['问题：', { $ref: 'input.question' }],
      maxOutputTokens: 128,
    },
    knowledge: { query: { $ref: 'input.question' }, topK: 7, knowledgeScope: 'd-1' },
    tool: { serverId: 'mcp', tool: 'write', args: { question: { $ref: 'input.question' } } },
    approval: { title: '内容审核', description: '确认后继续', summary: { $ref: 'input.question' } },
    agent: {
      model: 'smart-model',
      instruction: '请回答制度问题',
      maxIterations: 3,
      allowedTools: ['mcp/read'],
    },
  }[type];
  return {
    schemaVersion: 1,
    name: `节点 ${type}`,
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
    nodes: [
      { id: 'start', type: 'input', implVersion: 1, config: { fields: ['question'] } },
      { id: 'action', type, implVersion: 1, config },
      { id: 'done', type: 'output', implVersion: 1, config: { fields: {} } },
    ],
    edges: [
      { id: 'e1', source: 'start', target: 'action' },
      { id: 'e2', source: 'action', target: 'done' },
    ],
  };
}

function readToolDefinition(): WorkflowDefinition {
  const value = definition('tool');
  value.nodes[1].config = { serverId: 'mcp', tool: 'read', args: { question: { $ref: 'input.question' } } };
  return value;
}

function spec(name: string, requiresConfirmation = false, readOnly = !requiresConfirmation): ToolSpec {
  return {
    name,
    description: name,
    inputSchema: { type: 'object' },
    serverId: name.startsWith('knowledge.') ? 'knowledge' : 'mcp',
    requiresConfirmation,
    readOnly,
    sensitivity: 'internal',
  };
}

describe('B1 真实节点端口适配', () => {
  let store: SqliteMetadataStore;
  let gateway: {
    chat: ReturnType<typeof vi.fn>;
    callTool: ReturnType<typeof vi.fn>;
    listTools: ReturnType<typeof vi.fn>;
  };
  let hitl: HitlManager;
  let runtime: WorkflowRuntime;
  let linear: LinearWorkflowHarness;
  let version: number;

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
    await store.upsertWorkflow({
      id: 'wf-1', tenantId: identity.tenantId, ownerId: identity.userId,
      name: '测试流程', visibility: 'private', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    gateway = {
      chat: vi.fn().mockResolvedValue({
        content: '{"answer":"通过"}', toolCalls: [], promptTokens: 8, completionTokens: 3, traceId: 'llm-trace',
      }),
      callTool: vi.fn().mockResolvedValue({
        ok: true, content: '工具结果', structured: {}, traceId: 'tool-trace', httpStatus: 200,
      }),
      listTools: vi.fn().mockImplementation(async () => [
        spec('knowledge.search'), spec('read'), spec('write', true),
      ]),
    };
    hitl = new HitlManager(store);
    runtime = new WorkflowRuntime({
      store,
      handlers: createWorkflowNodeHandlers(gateway as unknown as WorkflowGatewayPort, hitl, store),
    });
    linear = createLinearWorkflowHarness({
      store, runtime, gateway: gateway as any, hitl,
      executionContextForRun: async () => execution,
    });
    version = 1;
  });

  afterEach(async () => {
    await store.close();
  });

  async function start(value: WorkflowDefinition): Promise<WorkflowRunRecord> {
    const checksum = `checksum-${version}`;
    expect(await store.upsertWorkflowVersion({
      workflowId: 'wf-1', version, tenantId: identity.tenantId, definition: value, checksum,
      status: 'draft', createdBy: identity.userId, createdAt: new Date().toISOString(),
    })).toBe(true);
    expect(await store.submitWorkflowVersionForReview(identity.tenantId, 'wf-1', version)).toBe(true);
    expect(await store.publishWorkflowVersion(identity.tenantId, 'wf-1', version, {
      reviewer: 'admin-1', at: new Date().toISOString(),
    })).toBe(true);
    const request: WorkflowStartRequest = {
      tenantId: identity.tenantId,
      workflowId: 'wf-1',
      workflowVersion: version,
      initiatorId: identity.userId,
      identitySnapshot: { role: identity.role, deptId: identity.deptId },
      input: { question: '年假如何计算' },
      mode: 'published',
      definition: value,
      definitionChecksum: checksum,
      resources,
    };
    version += 1;
    return runtime.start(request);
  }

  function execute(run: WorkflowRunRecord, resuming = false) {
    return resuming ? linear.resume(run) : linear.execute(run);
  }

  async function actionStep(run: WorkflowRunRecord) {
    return store.getWorkflowStepRun(run.tenantId, run.id, 'action');
  }

  it('LLM 使用虚拟模型与运行上下文，输出归一并写入下游', async () => {
    const run = await start(definition('llm'));
    const finished = await execute(run);
    expect(finished.status).toBe('succeeded');
    expect(gateway.chat).toHaveBeenCalledWith('memory-only-token', expect.objectContaining({
      model: 'smart-model',
      maxTokens: 128,
      sessionId: run.id,
      workflow: { workflowId: 'wf-1', runId: run.id, nodeId: 'action' },
      messages: [
        { role: 'system', content: '请输出 JSON' },
        { role: 'user', content: '问题：年假如何计算' },
      ],
    }));
    expect((await actionStep(run))?.output).toEqual({
      text: '{"answer":"通过"}', structured: { answer: '通过' },
      promptTokens: 8, completionTokens: 3, model: 'smart-model', traceId: 'llm-trace',
    });
    expect(JSON.stringify(finished.identitySnapshot)).not.toContain('memory-only-token');
    expect(JSON.stringify(finished)).not.toContain('memory-only-token');
  });

  it('知识节点使用受治理检索并只暴露 text/sources', async () => {
    gateway.callTool.mockResolvedValue({
      ok: true,
      content: '命中制度',
      structured: { count: 1, hits: [{ docId: 'doc-1', title: '休假制度' }], engine: 'infinity', internal: 'hidden' },
      traceId: 'knowledge-trace',
      httpStatus: 200,
    });
    const run = await start(definition('knowledge'));
    expect((await execute(run)).status).toBe('succeeded');
    expect(gateway.callTool).toHaveBeenCalledWith('memory-only-token', expect.objectContaining({
      serverId: 'knowledge', tool: 'knowledge.search',
      args: { query: '年假如何计算', topK: 7, deptScope: 'd-1' },
      sessionId: run.id, traceId: run.traceId,
    }));
    expect((await actionStep(run))?.output).toEqual({
      text: '命中制度', sources: [{ docId: 'doc-1', title: '休假制度' }],
    });
  });

  it('只读工具不建审批单，写工具先建单再等待', async () => {
    const read = await start(readToolDefinition());
    expect((await execute(read)).status).toBe('succeeded');
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
    expect(await store.listApprovals({ tenantId: identity.tenantId })).toHaveLength(0);

    const write = await start(definition('tool'));
    const waiting = await execute(write);
    expect(waiting.status).toBe('waiting_approval');
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
    const approvals = await store.listApprovals({ tenantId: identity.tenantId });
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      id: (await actionStep(write))?.approvalId,
      sessionId: write.id,
      traceId: write.traceId,
      tool: 'write',
      args: { question: '年假如何计算' },
      status: 'pending',
    });
  });

  it('审批批准后原参数只执行一次，终态 Activity 拒绝重复执行', async () => {
    const run = await start(definition('tool'));
    const waiting = await execute(run);
    const approvalId = (await actionStep(run))?.approvalId!;
    expect(await store.transitionApproval(approvalId, identity.tenantId, 'pending', {
      status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'manager-1',
    })).toBe(true);

    expect((await execute(waiting, true)).status).toBe('succeeded');
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
    expect(gateway.callTool).toHaveBeenCalledWith('memory-only-token', expect.objectContaining({
      approvalId, sessionId: run.id, traceId: run.traceId, args: { question: '年假如何计算' },
    }));
    const repeated = await linear.activities.execute({
      tenantId: run.tenantId, runId: run.id, nodeId: 'action', resuming: true,
    });
    expect(repeated).toMatchObject({ kind: 'failed', code: 'run_already_terminal' });
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
  });

  it('审批驳回和已消费未知结果都不会执行或重放写工具', async () => {
    const rejectedRun = await start(definition('tool'));
    await execute(rejectedRun);
    const rejectedId = (await actionStep(rejectedRun))?.approvalId!;
    await store.transitionApproval(rejectedId, identity.tenantId, 'pending', {
      status: 'rejected', decidedAt: new Date().toISOString(), decidedBy: 'manager-1',
    });
    const rejected = await execute(rejectedRun, true);
    expect(rejected.status).toBe('succeeded');
    expect((await actionStep(rejectedRun))?.output).toMatchObject({ ok: false, reason: 'approval_rejected' });
    expect(gateway.callTool).not.toHaveBeenCalled();

    const consumedRun = await start(definition('tool'));
    await execute(consumedRun);
    const consumedId = (await actionStep(consumedRun))?.approvalId!;
    await store.transitionApproval(consumedId, identity.tenantId, 'pending', { status: 'approved' });
    await store.transitionApproval(consumedId, identity.tenantId, 'approved', { status: 'executed' });
    const failed = await execute(consumedRun, true);
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'approval_already_consumed' });
    expect((await actionStep(consumedRun))?.sideEffectUnknown).toBe(true);
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('人工审核节点显式输出 approved，LLM 临时故障只读重试', async () => {
    const reviewRun = await start(definition('approval'));
    await execute(reviewRun);
    const approvalId = (await actionStep(reviewRun))?.approvalId!;
    await store.transitionApproval(approvalId, identity.tenantId, 'pending', {
      status: 'approved', decidedAt: new Date().toISOString(), decidedBy: 'manager-1',
    });
    expect((await execute(reviewRun, true)).status).toBe('succeeded');
    expect((await actionStep(reviewRun))?.output).toMatchObject({ approved: true, decidedBy: 'manager-1' });

    gateway.chat
      .mockRejectedValueOnce(new GatewayRequestError('temporary', 503, '', 'temporary_unavailable'))
      .mockResolvedValueOnce({ content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1 });
    const llmRun = await start(definition('llm'));
    expect((await execute(llmRun)).status).toBe('succeeded');
    expect(gateway.chat).toHaveBeenCalledTimes(2);
    expect((await actionStep(llmRun))?.attempt).toBe(2);
  });

  it('只读工具的传输失败按只读重试，不会被误标成写副作用不明', async () => {
    gateway.callTool
      .mockRejectedValueOnce(new GatewayRequestError('连接重置', 503, '', 'temporary_unavailable'))
      .mockResolvedValueOnce({ ok: true, content: '只读结果', structured: {}, traceId: 'tool-trace', httpStatus: 200 });
    const run = await start(readToolDefinition());
    expect((await execute(run)).status).toBe('succeeded');
    expect(gateway.callTool).toHaveBeenCalledTimes(2);
    const step = await actionStep(run);
    expect(step?.attempt).toBe(2);
    // 只读工具没有写副作用：不能留下「结果不明」的痕迹
    expect(step?.sideEffectUnknown).toBe(false);
  });

  it('知识节点的只读失败与工具节点口径一致：传输失败同样重试', async () => {
    // 网关把传输失败压成 HTTP 400 + reason=mcp_error，
    // 知识节点必须按 reason 判据重试 —— 否则同一次只读故障
    // 在工具节点上重试、在知识节点上直接失败（见 6.4 / 7.4）。
    gateway.callTool
      .mockResolvedValueOnce({
        ok: false, content: 'MCP 调用失败：连接重置', reason: 'mcp_error', traceId: 'knowledge-trace', httpStatus: 400,
      })
      .mockResolvedValueOnce({
        ok: true, content: '命中制度', structured: { count: 0, hits: [] }, traceId: 'knowledge-trace', httpStatus: 200,
      });
    const run = await start(definition('knowledge'));
    expect((await execute(run)).status).toBe('succeeded');
    expect(gateway.callTool).toHaveBeenCalledTimes(2);
    const step = await actionStep(run);
    expect(step?.attempt).toBe(2);
    expect(step?.sideEffectUnknown).toBe(false);
  });

  it('知识节点被业务拒绝时不重试（策略拒绝重试没有意义）', async () => {
    gateway.callTool.mockResolvedValue({
      ok: false, content: '护栏拦截', reason: 'guardrail_blocked', traceId: 'knowledge-trace', httpStatus: 400,
    });
    const run = await start(definition('knowledge'));
    const failed = await execute(run);
    expect(failed.status).toBe('failed');
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
  });

  it('拉工具目录失败属于只读故障，不能被当成写工具的结果不明', async () => {
    gateway.listTools
      .mockRejectedValueOnce(new Error('网关不可达'))
      .mockResolvedValueOnce([spec('knowledge.search'), spec('read'), spec('write', true)]);
    const run = await start(readToolDefinition());
    expect((await execute(run)).status).toBe('succeeded');
    expect(gateway.listTools).toHaveBeenCalledTimes(2);
    const step = await actionStep(run);
    expect(step?.sideEffectUnknown).toBe(false);
    expect(step?.attempt).toBe(2);
  });

  it('网关在执行前拒绝工具时按业务失败返回，不留结果不明', async () => {
    gateway.callTool.mockResolvedValue({
      ok: false, content: '工具不可用', reason: 'tool_not_allowed', traceId: 'tool-trace', httpStatus: 400,
    });
    const run = await start(readToolDefinition());
    expect((await execute(run)).status).toBe('succeeded');
    const step = await actionStep(run);
    expect(step?.output).toMatchObject({ ok: false, reason: 'tool_not_allowed' });
    expect(step?.sideEffectUnknown).toBe(false);
  });

  it('写工具执行中断按结果不明留痕，禁止自动重放', async () => {
    const run = await start(definition('tool'));
    expect((await execute(run)).status).toBe('waiting_approval');
    const approvalId = (await actionStep(run))?.approvalId!;
    expect(await store.transitionApproval(approvalId, identity.tenantId, 'pending', {
      status: 'approved', decidedBy: 'manager-1', decidedAt: new Date().toISOString(),
    })).toBe(true);
    gateway.callTool.mockResolvedValue({
      ok: false, content: 'MCP 调用失败：连接中断', reason: 'mcp_error', traceId: 'tool-trace', httpStatus: 400,
    });
    const failed = await execute(run, true);
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'mcp_error' });
    const step = await actionStep(run);
    // 写操作可能已经落地：必须留痕，且不得自动重放
    expect(step?.sideEffectUnknown).toBe(true);
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
  });

  it('未显式声明只读的写工具不会自动重试', async () => {
    gateway.listTools.mockResolvedValue([spec('write', false, false)]);
    gateway.callTool.mockResolvedValue({
      ok: false, content: '写结果未知', reason: 'mcp_error', traceId: 'tool-trace', httpStatus: 400,
    });
    const run = await start(definition('tool'));
    const failed = await execute(run);
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'mcp_error' });
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
    expect((await actionStep(run))?.sideEffectUnknown).toBe(true);
  });

  it('网关 401 按身份中断处理，不误留写副作用不明', async () => {
    const run = await start(definition('tool'));
    expect((await execute(run)).status).toBe('waiting_approval');
    const approvalId = (await actionStep(run))?.approvalId!;
    await store.transitionApproval(approvalId, identity.tenantId, 'pending', {
      status: 'approved', decidedBy: 'manager-1', decidedAt: new Date().toISOString(),
    });
    gateway.callTool.mockRejectedValue(new GatewayRequestError('unauthorized', 401, '', 'unauthorized'));
    const interrupted = await execute(run, true);
    expect(interrupted).toMatchObject({ status: 'interrupted', errorCode: 'run_interrupted' });
    expect((await actionStep(run))?.sideEffectUnknown).toBe(false);
    expect(gateway.callTool).toHaveBeenCalledTimes(1);
  });

  it('LLM 节点的自定义 outputSchema 字段在顶层产出', async () => {
    const value = definition('llm');
    value.nodes[1].outputSchema = {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
    };
    gateway.chat.mockResolvedValue({
      content: '{"answer":"通过"}', toolCalls: [], promptTokens: 1, completionTokens: 1, traceId: 'llm-trace',
    });
    const run = await start(value);
    expect((await execute(run)).status).toBe('succeeded');
    expect((await actionStep(run))?.output).toMatchObject({
      answer: '通过',
      text: '{"answer":"通过"}',
      structured: { answer: '通过' },
    });
  });

  it('模型返回的原型污染键不会进入节点输出', async () => {
    const value = definition('llm');
    value.nodes[1].outputSchema = {
      type: 'object',
      properties: { safe: { type: 'string' }, polluted: { type: 'object' } },
    };
    gateway.chat.mockResolvedValue({
      content: '{"__proto__":{"polluted":true},"safe":"ok"}',
      toolCalls: [], promptTokens: 1, completionTokens: 1, traceId: 'llm-trace',
    });
    const run = await start(value);
    expect((await execute(run)).status).toBe('succeeded');
    const output = (await actionStep(run))?.output as Record<string, unknown>;
    expect(output.safe).toBe('ok');
    expect(Object.prototype.hasOwnProperty.call(output, '__proto__')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  /* ---------------- 阶段 D：Agent 节点 ---------------- */

  it('Agent 节点跑 ReAct 循环：先调工具再给结论，输出归一为 content/toolCalls/traceId', async () => {
    // handler 会原地往 messages 里追加工具调用结果，mock 记的是同一个数组引用 ——
    // 断言要看「当次调用长什么样」，所以在调用时先快照一份。
    const chatCalls: Array<Record<string, unknown>> = [];
    let turn = 0;
    gateway.chat.mockImplementation(async (_token: string, options: Record<string, unknown>) => {
      chatCalls.push(JSON.parse(JSON.stringify(options)));
      turn += 1;
      if (turn === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'call-1', name: 'read', arguments: { question: '年假' } }],
          promptTokens: 5, completionTokens: 2, traceId: 'agent-trace-1',
        };
      }
      return {
        content: '年假按工作日计', toolCalls: [], promptTokens: 6, completionTokens: 4, traceId: 'agent-trace-2',
      };
    });
    const run = await start(definition('agent'));
    const finished = await execute(run);
    expect(finished.status).toBe('succeeded');
    // 内部会话 id 用 runId:nodeId（见 6.6），不写普通会话
    expect(chatCalls).toHaveLength(2);
    expect(chatCalls[0]).toMatchObject({
      model: 'smart-model',
      sessionId: `${run.id}:action`,
      workflow: { workflowId: 'wf-1', runId: run.id, nodeId: 'action' },
      messages: [
        { role: 'system', content: '请回答制度问题' },
        { role: 'user', content: expect.stringContaining('年假如何计算') },
      ],
    });
    // 只把允许集合里的工具喂给模型
    expect((chatCalls[0].tools as Array<{ function: { name: string } }>)[0].function.name).toBe('read');
    expect(gateway.callTool).toHaveBeenCalledWith('memory-only-token', expect.objectContaining({
      serverId: 'mcp', tool: 'read', args: { question: '年假' },
    }));
    expect((await actionStep(run))?.output).toEqual({
      content: '年假按工作日计',
      toolCalls: [{ name: 'read', args: { question: '年假' }, ok: true, output: '工具结果' }],
      traceId: 'agent-trace-2',
    });
  });

  it('Agent 节点拒绝需人工确认的工具：自主循环里没有审批点', async () => {
    const value = definition('agent');
    value.nodes[1].config = { ...value.nodes[1].config, allowedTools: ['mcp/write'] };
    const run = await start(value);
    const finished = await execute(run);
    expect(finished.status).toBe('failed');
    expect((await actionStep(run))?.errorCode).toBe('agent_tool_requires_approval');
    expect(gateway.chat).not.toHaveBeenCalled();
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('Agent 节点拒绝未明确只读的工具，写操作必须走工具节点', async () => {
    gateway.listTools.mockResolvedValue([spec('write', false, false)]);
    const value = definition('agent');
    value.nodes[1].config = { ...value.nodes[1].config, allowedTools: ['mcp/write'] };
    const run = await start(value);
    expect((await execute(run)).status).toBe('failed');
    expect((await actionStep(run))?.errorCode).toBe('agent_tool_not_read_only');
    expect(gateway.chat).not.toHaveBeenCalled();
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('模型请求了允许集合外的工具时直接拒绝，不执行', async () => {
    gateway.chat.mockResolvedValueOnce({
      content: '',
      toolCalls: [{ id: 'call-1', name: 'write', arguments: {} }],
      promptTokens: 1, completionTokens: 1, traceId: 'agent-trace',
    });
    const run = await start(definition('agent'));
    const finished = await execute(run);
    expect(finished.status).toBe('failed');
    expect((await actionStep(run))?.errorCode).toBe('agent_tool_not_allowed');
    expect(gateway.callTool).not.toHaveBeenCalled();
  });

  it('Agent 节点迭代用完仍无结论时显式失败，不会空转', async () => {
    gateway.chat.mockResolvedValue({
      content: '',
      toolCalls: [{ id: 'call-x', name: 'read', arguments: {} }],
      promptTokens: 1, completionTokens: 1, traceId: 'agent-trace',
    });
    const value = definition('agent');
    value.nodes[1].config = { ...value.nodes[1].config, maxIterations: 2 };
    const run = await start(value);
    const finished = await execute(run);
    expect(finished.status).toBe('failed');
    expect((await actionStep(run))?.errorCode).toBe('agent_max_iterations_exceeded');
    expect(gateway.chat).toHaveBeenCalledTimes(2);
    // 失败前已经发生的调用不能因 handler 抛错而从运行额度里消失。
    expect(await actionStep(run)).toMatchObject({ llmCalls: 2, toolCalls: 2 });
  });

  it('Agent 节点不许越过运行级模型额度', async () => {
    gateway.chat.mockResolvedValue({
      content: '',
      toolCalls: [{ id: 'call-x', name: 'read', arguments: {} }],
      promptTokens: 1, completionTokens: 1, traceId: 'agent-trace',
    });
    const value = definition('agent');
    value.limits = { maxLlmCalls: 1, maxToolCalls: 5 };
    const run = await start(value);
    const finished = await execute(run);
    expect(finished.status).toBe('failed');
    expect((await actionStep(run))?.errorCode).toBe('llm_call_limit_exceeded');
  });
});
