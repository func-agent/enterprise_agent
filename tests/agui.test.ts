/**
 * AG-UI 协议端点测试（控制台流式对话）。
 *
 * 关键断言：
 *   ① 事件映射与 @ag-ui/core 0.0.54 的字段名、语义完全一致；
 *   ② SSE 帧格式为 `data: {json}\n\n`（@ag-ui/client 的 parseSSEStream 依赖它）；
 *   ③ 每次工具调用都有对应的 TOOL_CALL_RESULT —— 缺一个前端就会一直挂在
 *      「等待工具返回」态（react-ag-ui 在 RUN_FINISHED 时按未收口工具判定 requires-action）；
 *   ④ 鉴权与输入校验在 SSE 头发出前完成，能返回正确的 HTTP 状态码。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { SlidingWindowRateLimiter, SqliteMetadataStore, type MetadataStore } from '@eap/platform-core';
import {
  AguiEventMapper,
  AguiSseWriter,
  createAguiHandler,
  parseRunInput,
  pickUserMessage,
  type AguiEvent,
} from '../packages/agent-core/src/agui.js';
import type { AgentRunEvent } from '../packages/agent-core/src/runtime.js';
import { SessionLifecycle } from '../packages/agent-core/src/session-lifecycle.js';
import { sessionRoutes } from '../packages/agent-core/src/session-routes.js';
import { GatewayRequestError, publicErrorText } from '../packages/agent-core/src/gateway-client.js';

// —— 事件映射

describe('AG-UI 事件映射', () => {
  it('iteration 开启一条 assistant 消息，下一轮先关闭上一条', () => {
    const m = new AguiEventMapper('r1');
    const first = m.map({ type: 'iteration', iteration: 1 });
    expect(first).toEqual([
      { type: 'TEXT_MESSAGE_START', messageId: 'r1-msg1', role: 'assistant' },
    ]);

    const second = m.map({ type: 'iteration', iteration: 2 });
    expect(second[0]).toEqual({ type: 'TEXT_MESSAGE_END', messageId: 'r1-msg1' });
    expect(second[1]).toEqual({
      type: 'TEXT_MESSAGE_START',
      messageId: 'r1-msg2',
      role: 'assistant',
    });
  });

  it('text_delta 映射为 TEXT_MESSAGE_CONTENT，且复用当前消息 id', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });
    const out = m.map({ type: 'text_delta', delta: '你好' });
    expect(out).toEqual([
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'r1-msg1', delta: '你好' },
    ]);
  });

  it('空增量不产出事件', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });
    expect(m.map({ type: 'text_delta', delta: '' })).toEqual([]);
  });

  it('工具调用三件套：START 带 parentMessageId，ARGS 透传分片，END 收口', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });

    expect(m.map({ type: 'tool_call_start', toolCallId: 'c1', name: 'knowledge.search', args: {} })).toEqual([
      {
        type: 'TOOL_CALL_START',
        toolCallId: 'c1',
        toolCallName: 'knowledge.search',
        parentMessageId: 'r1-msg1',
      },
    ]);

    expect(m.map({ type: 'tool_call_args', toolCallId: 'c1', delta: '{"query"' })).toEqual([
      { type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: '{"query"' },
    ]);

    expect(m.map({ type: 'tool_call_end', toolCallId: 'c1' })).toEqual([
      { type: 'TOOL_CALL_END', toolCallId: 'c1' },
    ]);
  });

  it('工具结果的 messageId 为 <父消息id>:<toolCallId>', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });
    const out = m.map({ type: 'tool_result', toolCallId: 'c1', ok: true, output: '命中 3 条' });
    expect(out).toEqual([
      {
        type: 'TOOL_CALL_RESULT',
        messageId: 'r1-msg1:c1',
        toolCallId: 'c1',
        content: '命中 3 条',
        role: 'tool',
      },
    ]);
  });

  it('工具结果超长时截断，避免单帧撑爆浏览器', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });
    const out = m.map({
      type: 'tool_result',
      toolCallId: 'c1',
      ok: true,
      output: 'x'.repeat(30000),
    }) as Extract<AguiEvent, { type: 'TOOL_CALL_RESULT' }>[];
    expect(out[0].content.length).toBeLessThan(30000);
    expect(out[0].content).toContain('已截断');
  });

  it('HITL 事件映射为 CUSTOM，携带审批单号与工具名', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });

    const pending = m.map({
      type: 'approval_pending',
      toolCallId: 'c1',
      approvalId: 'a1',
      tool: 'business.write.submit_expense',
      args: { amount: 120 },
    });
    expect(pending[0].type).toBe('CUSTOM');
    expect((pending[0] as { name: string }).name).toBe('eap.approval_pending');
    expect((pending[0] as { value: { approvalId: string; tool: string } }).value).toMatchObject({
      approvalId: 'a1',
      tool: 'business.write.submit_expense',
    });

    const decided = m.map({
      type: 'approval_decided',
      toolCallId: 'c1',
      decision: 'approved',
    });
    expect((decided[0] as { name: string }).name).toBe('eap.approval_decided');
    expect((decided[0] as { value: { decision: string } }).value.decision).toBe('approved');
  });

  it('finish 关闭最后一条消息，且重复调用不重复关闭', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });
    expect(m.finish()).toEqual([{ type: 'TEXT_MESSAGE_END', messageId: 'r1-msg1' }]);
    expect(m.finish()).toEqual([]);
  });
});

// —— 运行输入解析

describe('AG-UI 推理 / 用量 / 状态快照 / 子 Agent 映射', () => {
  it('reasoning_delta 映射为 REASONING_MESSAGE_*，并在正文或下一轮前收口', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });
    const first = m.map({ type: 'reasoning_delta', delta: '先查制度' });
    expect(first).toEqual([
      { type: 'REASONING_MESSAGE_START', messageId: 'r1-reason1', role: 'reasoning' },
      { type: 'REASONING_MESSAGE_CONTENT', messageId: 'r1-reason1', delta: '先查制度' },
    ]);
    const second = m.map({ type: 'reasoning_delta', delta: '再核对' });
    expect(second).toEqual([
      { type: 'REASONING_MESSAGE_CONTENT', messageId: 'r1-reason1', delta: '再核对' },
    ]);
    const text = m.map({ type: 'text_delta', delta: '答案' });
    expect(text).toEqual([
      { type: 'REASONING_MESSAGE_END', messageId: 'r1-reason1' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'r1-msg1', delta: '答案' },
    ]);
    expect(m.finish()).toEqual([{ type: 'TEXT_MESSAGE_END', messageId: 'r1-msg1' }]);
  });

  it('token_usage 映射为 CUSTOM eap.token_usage 并累计 prompt/completion', () => {
    const m = new AguiEventMapper('r1');
    m.map({ type: 'iteration', iteration: 1 });
    m.map({ type: 'iteration', iteration: 2 });
    const one = m.map({
      type: 'token_usage', iteration: 1, model: 'deepseek-chat',
      promptTokens: 10, completionTokens: 5, durationMs: 120,
    });
    expect(one).toEqual([
      {
        type: 'CUSTOM',
        name: 'eap.token_usage',
        value: {
          iteration: 1, final: false, model: 'deepseek-chat',
          promptTokens: 10, completionTokens: 5, totalTokens: 15, durationMs: 120,
          cumulative: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        },
      },
    ]);
    const two = m.map({
      type: 'token_usage', iteration: 2, model: 'deepseek-chat',
      promptTokens: 20, completionTokens: 7, durationMs: 80, final: true,
    });
    expect((two[0] as Extract<AguiEvent, { type: 'CUSTOM' }>).value).toMatchObject({
      final: true,
      totalTokens: 27,
      cumulative: { promptTokens: 30, completionTokens: 12, totalTokens: 42 },
    });
  });

  it('STATE_SNAPSHOT 覆盖阶段流转、工具步骤、审批、用量与最终收口（可注入时钟）', () => {
    let clock = 1_000;
    const m = new AguiEventMapper('run-state', { emitState: true, now: () => clock });
    const initial = m.initialEvents();
    expect(initial).toEqual([
      {
        type: 'STATE_SNAPSHOT',
        snapshot: {
          runId: 'run-state', phase: 'starting', iteration: 0,
          startedAt: 1_000, updatedAt: 1_000, elapsedMs: 0,
          steps: [], tokens: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          tools: { total: 0, running: 0, succeeded: 0, failed: 0 },
          subagents: [],
        },
      },
    ]);
    clock = 1_100;
    const iter = m.map({ type: 'iteration', iteration: 1 });
    expect(iter.filter((e) => e.type === 'STATE_SNAPSHOT')).toEqual([
      expect.objectContaining({
        snapshot: expect.objectContaining({ phase: 'thinking', iteration: 1, elapsedMs: 100 }),
      }),
    ]);
    clock = 1_200;
    const reasoning = m.map({ type: 'reasoning_delta', delta: '思考' });
    expect(reasoning.map((e) => e.type)).toEqual([
      'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT', 'STATE_SNAPSHOT',
    ]);
    expect((reasoning[2] as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot).toMatchObject({
      phase: 'reasoning',
      steps: [{ id: 'reasoning-1-1', kind: 'reasoning', status: 'running', startedAt: 1_200 }],
    });
    clock = 1_300;
    const text = m.map({ type: 'text_delta', delta: '答' });
    expect(text.map((e) => e.type)).toEqual([
      'REASONING_MESSAGE_END', 'TEXT_MESSAGE_CONTENT', 'STATE_SNAPSHOT',
    ]);
    expect((text[2] as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot.steps[0]).toMatchObject({
      status: 'succeeded', endedAt: 1_300,
    });
    clock = 1_400;
    const toolStart = m.map({ type: 'tool_call_start', toolCallId: 'c1', name: 'knowledge_search', args: {} });
    expect((toolStart.at(-1) as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot).toMatchObject({
      phase: 'tool', tools: { total: 1, running: 1, succeeded: 0, failed: 0 },
    });
    clock = 1_450;
    const argChunk = m.map({ type: 'tool_call_args', toolCallId: 'c1', delta: '{"q":"年假"}' });
    expect(argChunk).toEqual([{ type: 'TOOL_CALL_ARGS', toolCallId: 'c1', delta: '{"q":"年假"}' }]);
    clock = 1_500;
    const result = m.map({ type: 'tool_result', toolCallId: 'c1', ok: true, output: 'ok' });
    expect((result.at(-1) as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot).toMatchObject({
      phase: 'thinking', tools: { total: 1, running: 0, succeeded: 1, failed: 0 },
    });
    clock = 1_550;
    const approval = m.map({
      type: 'approval_pending', toolCallId: 'c2', approvalId: 'ap1', tool: 'oa.submit', args: { days: 3 },
    });
    expect(approval[0]).toMatchObject({ type: 'CUSTOM', name: 'eap.approval_pending' });
    expect((approval.at(-1) as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot).toMatchObject({
      phase: 'approval',
      steps: expect.arrayContaining([
        expect.objectContaining({ id: 'ap1', kind: 'approval', status: 'pending' }),
      ]),
    });
    clock = 1_650;
    const decided = m.map({ type: 'approval_decided', toolCallId: 'c2', decision: 'approved' });
    expect((decided.at(-1) as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot).toMatchObject({
      phase: 'thinking',
      steps: expect.arrayContaining([
        expect.objectContaining({ id: 'ap1', status: 'approved', endedAt: 1_650 }),
      ]),
    });
    clock = 1_700;
    const usage = m.map({
      type: 'token_usage', iteration: 1, model: 'deepseek-chat',
      promptTokens: 11, completionTokens: 4, durationMs: 90,
    });
    expect(usage[0]).toMatchObject({
      type: 'CUSTOM', name: 'eap.token_usage',
      value: { cumulative: { promptTokens: 11, completionTokens: 4, totalTokens: 15 } },
    });
    expect((usage.at(-1) as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot).toMatchObject({
      model: 'deepseek-chat',
      tokens: { promptTokens: 11, completionTokens: 4, totalTokens: 15 },
    });
    clock = 1_800;
    const done = m.finish();
    expect(done.at(-1)).toMatchObject({
      type: 'STATE_SNAPSHOT',
      snapshot: { phase: 'done', elapsedMs: 800, updatedAt: 1_800 },
    });
  });

  it('子 Agent 事件映射为 CUSTOM eap.subagent 并进入状态快照；失败收尾标记未完成步骤', () => {
    let clock = 2_000;
    const m = new AguiEventMapper('run-sub', { emitState: true, now: () => clock });
    clock = 2_100;
    const start = m.map({ type: 'subagent_start', subagentId: 's1', name: '检索子任务', task: '查制度' });
    expect(start[0]).toEqual({
      type: 'CUSTOM', name: 'eap.subagent',
      value: { kind: 'start', subagentId: 's1', name: '检索子任务', task: '查制度' },
    });
    expect((start.at(-1) as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot.subagents).toEqual([
      expect.objectContaining({ id: 's1', name: '检索子任务', status: 'running' }),
    ]);
    const delta = m.map({ type: 'subagent_delta', subagentId: 's1', delta: '片段' });
    expect(delta).toEqual([
      { type: 'CUSTOM', name: 'eap.subagent', value: { kind: 'delta', subagentId: 's1', delta: '片段' } },
    ]);
    clock = 2_200;
    const end = m.map({ type: 'subagent_end', subagentId: 's1', status: 'succeeded', summary: '找到 3 篇' });
    expect((end.at(-1) as Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }>).snapshot.subagents[0]).toMatchObject({
      status: 'succeeded', endedAt: 2_200, summary: '找到 3 篇',
    });

    const failed = new AguiEventMapper('run-err', { emitState: true, now: () => clock });
    failed.map({ type: 'subagent_start', subagentId: 's2', name: '子任务' });
    failed.map({ type: 'tool_call_start', toolCallId: 'c9', name: 'knowledge_search', args: {} });
    const errEvents = failed.finish('error');
    expect(errEvents.at(-1)).toMatchObject({
      type: 'STATE_SNAPSHOT',
      snapshot: {
        phase: 'error',
        steps: expect.arrayContaining([expect.objectContaining({ id: 'c9', status: 'failed' })]),
        subagents: [expect.objectContaining({ id: 's2', status: 'failed' })],
      },
    });
  });

  it('POST /ag-ui 输出推理、用量与状态快照帧（运行时事件端到端）', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const auth = req.headers.authorization;
      if (auth?.startsWith('Bearer ')) {
        req.identity = {
          tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'dept-general',
          sensitivity: 'internal', scopes: [], claims: {},
        } as never;
        req.rawToken = auth.slice(7).trim();
      }
      next();
    });
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const runtime = {
      loadTools: async () => [],
      loadSkillCatalog: async () => ({ data: [], prompt: '' }),
      runStream: async (_opts: unknown, emit: (ev: AgentRunEvent) => unknown) => {
        await emit({ type: 'iteration', iteration: 1 });
        await emit({ type: 'reasoning_delta', delta: '先检索' });
        await emit({ type: 'text_delta', delta: '最终答案' });
        await emit({
          type: 'token_usage', iteration: 1, model: 'smart-model',
          promptTokens: 8, completionTokens: 3, durationMs: 25,
        });
        return { content: '最终答案', iterations: 1, toolCalls: [], traceId: 'tr1' };
      },
    };
    app.post('/ag-ui', createAguiHandler({ runtime: runtime as never, store, lifecycle: new SessionLifecycle() }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/ag-ui`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
        body: JSON.stringify({ threadId: 'th-aug', messages: [{ role: 'user', content: '你好' }] }),
      });
      expect(res.status).toBe(200);
      const events = (await res.text())
        .split('\n\n')
        .filter((chunk) => chunk.startsWith('data: '))
        .map((chunk) => JSON.parse(chunk.slice(6)) as AguiEvent);
      expect(events.map((e) => e.type)).toEqual(expect.arrayContaining([
        'STATE_SNAPSHOT', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT',
        'REASONING_MESSAGE_END', 'TEXT_MESSAGE_CONTENT', 'CUSTOM',
      ]));
      expect(events.some((e) => e.type === 'CUSTOM' && e.name === 'eap.token_usage')).toBe(true);
      const snapshots = events.filter(
        (e): e is Extract<AguiEvent, { type: 'STATE_SNAPSHOT' }> => e.type === 'STATE_SNAPSHOT',
      );
      expect(snapshots[0]?.snapshot.phase).toBe('starting');
      expect(snapshots.at(-1)?.snapshot).toMatchObject({
        phase: 'done',
        tokens: { promptTokens: 8, completionTokens: 3, totalTokens: 11 },
      });
      expect(['STATE_SNAPSHOT', 'CUSTOM', 'RUN_FINISHED']).toContain(events.at(-1)?.type);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });
});

describe('RunAgentInput 解析', () => {
  it('缺字段时给出安全默认值', () => {
    const input = parseRunInput(undefined);
    expect(input.threadId).toBe('');
    expect(input.runId).toBe('');
    expect(input.messages).toEqual([]);
    expect(input.forwardedProps).toEqual({});
  });

  it('取最后一条 user 消息作为本轮输入', () => {
    const input = parseRunInput({
      threadId: 't1',
      messages: [
        { role: 'user', content: '第一句' },
        { role: 'assistant', content: '回答' },
        { role: 'user', content: '第二句' },
      ],
    });
    expect(pickUserMessage(input)).toBe('第二句');
  });

  it('没有 user 消息时返回空串', () => {
    const input = parseRunInput({ messages: [{ role: 'assistant', content: 'x' }] });
    expect(pickUserMessage(input)).toBe('');
  });
});

// —— SSE 帧格式

describe('SSE 帧格式', () => {
  it('帧为 data: {json}\\n\\n，可被 @ag-ui/client 的 parseSSEStream 解析', () => {
    const chunks: string[] = [];
    const fake = {
      writableEnded: false,
      writableFinished: false,
      on: () => fake,
      write: (s: string) => {
        chunks.push(s);
        return true;
      },
      end: () => {
        fake.writableEnded = true;
      },
    };
    const writer = new AguiSseWriter(fake as never);
    writer.write({ type: 'RUN_STARTED', threadId: 't1', runId: 'r1' });
    writer.end();

    expect(chunks).toHaveLength(1);
    expect(chunks[0].endsWith('\n\n')).toBe(true);
    expect(chunks[0].startsWith('data: ')).toBe(true);
    const payload = JSON.parse(chunks[0].slice(6));
    expect(payload).toEqual({ type: 'RUN_STARTED', threadId: 't1', runId: 'r1' });
  });
});

// —— 端点级测试

/** 假运行时：按预设事件序列吐事件 */
function fakeRuntime(
  events: AgentRunEvent[],
  result: { content: string; iterations: number; toolCalls: unknown[]; traceId: string } = {
    content: 'ok', iterations: 1, toolCalls: [], traceId: 'trace-1',
  },
  catalog: { data: { name: string; description: string; location: string }[]; prompt: string } = { data: [], prompt: '' },
  onOptions?: (opts: any) => void,
) {
  return {
    loadTools: async () => [],
    loadSkillCatalog: async () => catalog,
    refreshTools: async () => 0,
    runStream: async (opts: unknown, emit: (e: AgentRunEvent) => void) => {
      onOptions?.(opts);
      for (const e of events) emit(e);
      return result;
    },
  };
}

describe('POST /ag-ui 端点', () => {
  let store: MetadataStore;
  let server: ReturnType<typeof express.prototype.listen> | null = null;
  let baseUrl = '';

  const identity = {
    tenantId: 't-1',
    userId: 'u-1',
    role: 'employee',
    deptId: 'dept-general',
    sensitivity: 'internal' as const,
    scopes: [],
    claims: {},
  };

  beforeEach(async () => {
    store = new SqliteMetadataStore(':memory:');
    await store.init();
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
    await store.close();
  });

  async function listen(runtime: unknown) {
    const app = express();
    app.use(express.json());
    // 模拟 authMiddleware：注入身份与原始令牌
    app.use((req, _res, next) => {
      const auth = req.headers.authorization;
      if (auth?.startsWith('Bearer ')) {
        req.identity = identity;
        req.rawToken = auth.slice(7).trim();
      }
      next();
    });
    const lifecycle = new SessionLifecycle();
    app.post('/ag-ui', createAguiHandler({ runtime: runtime as never, store, lifecycle }));
    app.use('/api/sessions', sessionRoutes(store, lifecycle));
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server!.once('listening', () => r()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  it('缺少令牌返回 401', async () => {
    await listen(fakeRuntime([]));
    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(401);
  });

  it('缺少 user 消息返回 400（且未发出 SSE 头）', async () => {
    await listen(fakeRuntime([]));
    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({ messages: [] }),
    });
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe('missing_user_message');
  });

  it('会话不存在时按客户端 id 新建（会话 id 由客户端生成）', async () => {
    await listen(fakeRuntime([]));
    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        forwardedProps: { sessionId: 'client-generated-id' },
      }),
    });
    expect(res.status).toBe(200);
    const created = await store.getSession('client-generated-id');
    expect(created).toBeTruthy();
    expect(created!.tenantId).toBe('t-1');
  });

  it('同租户不同用户访问他人会话返回 403', async () => {
    await store.createSession({
      id: 'other-user',
      tenantId: 't-1',
      userId: 'u-2',
      title: '同租户其他用户的会话',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await listen(fakeRuntime([]));
    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        forwardedProps: { sessionId: 'other-user' },
      }),
    });
    expect(res.status).toBe(403);
  });

  it('跨租户访问他人会话返回 403', async () => {
    await store.createSession({
      id: 'other-tenant',
      tenantId: 't-other',
      userId: 'u-x',
      title: '别人的会话',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await listen(fakeRuntime([]));
    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'hi' }],
        forwardedProps: { sessionId: 'other-tenant' },
      }),
    });
    expect(res.status).toBe(403);
  });

  it('**流式路径也要带上技能目录**（只做显示）：目录段必须进到 runStream 的参数里', async () => {
    // ⚠ 这条守的是一个**真实缺陷**：控制台走的是 `/ag-ui` 流式路径，
    // 而这条路径以前**只**加载工具快照、**没加载技能目录** ——
    // 于是「模型看得到技能目录」这个契约在真实链路上是失效的
    // （非流式 `/api/chat` 路径一直有加载，两条路不一致）。
    const catalog = {
      data: [{ name: 'hr-leave-calculator', description: '年假计算', location: 'x@v1' }],
      prompt: '<skills-system>\n<skill><name>hr-leave-calculator</name></skill>\n</skills-system>',
    };
    let seen: any = null;
    await listen(fakeRuntime([{ type: 'iteration', iteration: 1 }], undefined, catalog, (opts) => { seen = opts; }));

    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        threadId: 'th-skill',
        runId: 'rn-skill',
        messages: [{ role: 'user', content: '你好' }],
      }),
    });
    expect(res.status).toBe(200);
    expect(seen).toBeTruthy();
    expect(String(seen.skillCatalogPrompt ?? '')).toContain('<skills-system>');
    expect(String(seen.skillCatalogPrompt ?? '')).toContain('hr-leave-calculator');
  });

  it('正常返回 AG-UI 事件流，并回传平台会话号', async () => {
    await listen(
      fakeRuntime([
        { type: 'iteration', iteration: 1 },
        { type: 'text_delta', delta: '答' },
        { type: 'text_delta', delta: '案' },
        { type: 'tool_call_start', toolCallId: 'c1', name: 'knowledge.search', args: {} },
        { type: 'tool_call_args', toolCallId: 'c1', delta: '{}' },
        { type: 'tool_call_end', toolCallId: 'c1' },
        { type: 'tool_result', toolCallId: 'c1', ok: true, output: '命中' },
      ]),
    );

    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        threadId: 'th-1',
        runId: 'rn-1',
        messages: [{ role: 'user', content: '你好' }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const text = await res.text();
    const frames = text
      .split('\n\n')
      .filter(Boolean)
      .map((f) => JSON.parse(f.replace(/^data: /, '')) as AguiEvent);

    expect(frames[0]).toEqual({ type: 'RUN_STARTED', threadId: 'th-1', runId: 'rn-1' });

    // 会话号回传，前端据此续用同一会话
    const session = frames.find((f) => f.type === 'CUSTOM' && f.name === 'eap.session');
    expect(session).toBeTruthy();
    const sessionId = (session as { value: { sessionId: string } }).value.sessionId;
    expect(sessionId).toBeTruthy();

    // 文本增量
    const contents = frames.filter((f) => f.type === 'TEXT_MESSAGE_CONTENT');
    expect(contents).toHaveLength(2);

    // 工具调用三件套 + 结果齐全
    expect(frames.filter((f) => f.type === 'TOOL_CALL_START')).toHaveLength(1);
    expect(frames.filter((f) => f.type === 'TOOL_CALL_ARGS')).toHaveLength(1);
    expect(frames.filter((f) => f.type === 'TOOL_CALL_END')).toHaveLength(1);
    expect(frames.filter((f) => f.type === 'TOOL_CALL_RESULT')).toHaveLength(1);

    // 收尾
    const last = frames[frames.length - 1];
    expect(last.type).toBe('RUN_FINISHED');
    expect((last as { threadId: string }).threadId).toBe('th-1');

    // 会话已落库
    const saved = await store.getSession(sessionId);
    expect(saved).toBeTruthy();
    expect(saved!.tenantId).toBe('t-1');
  });

  it('forwardedProps.sessionId 命中已有会话时复用，不新建', async () => {
    await store.createSession({
      id: 'sess-1',
      tenantId: 't-1',
      userId: 'u-1',
      title: '旧会话',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await listen(fakeRuntime([]));

    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        threadId: 'th-2',
        messages: [{ role: 'user', content: '继续' }],
        forwardedProps: { sessionId: 'sess-1' },
      }),
    });
    const text = await res.text();
    expect(text).toContain('"sessionId":"sess-1"');

    const sessions = await store.listSessions('t-1');
    expect(sessions).toHaveLength(1);
  });

  it('forwardedProps.model 传递到 Agent 运行时', async () => {
    let receivedModel = '';
    const runtime = {
      loadTools: async () => [],
      loadSkillCatalog: async () => ({ data: [], prompt: '' }),
      runStream: async (opts: { model?: string }) => {
        receivedModel = opts.model ?? '';
        return { content: 'ok', iterations: 1, toolCalls: [], traceId: 'trace-model' };
      },
    };
    await listen(runtime);

    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({
        threadId: 'th-model', messages: [{ role: 'user', content: '验证模型' }],
        forwardedProps: { sessionId: 'th-model', model: 'fast-model' },
      }),
    });
    await res.text();
    expect(receivedModel).toBe('fast-model');
  });

  it('运行时异常映射为 RUN_ERROR 并正常收流', async () => {
    const boom = {
      loadTools: async () => [],
      loadSkillCatalog: async () => ({ data: [], prompt: '' }),
      runStream: async () => {
        throw new Error('网关不可用');
      },
    };
    await listen(boom);

    const res = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({ threadId: 'th-3', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('"type":"RUN_ERROR"');
    expect(text).toContain('网关不可用');
    const deleted = await fetch(`${baseUrl}/api/sessions/th-3`, {
      method: 'DELETE', headers: { authorization: 'Bearer t' },
    });
    expect(deleted.status).toBe(204);
  });

  it('流式运行中拒绝删除，结束后删除会清理全部消息', async () => {
    let announceStarted!: () => void;
    let releaseRuntime!: () => void;
    const started = new Promise<void>((resolve) => { announceStarted = resolve; });
    const blocked = new Promise<void>((resolve) => { releaseRuntime = resolve; });
    const runtime = {
      loadTools: async () => [],
      loadSkillCatalog: async () => ({ data: [], prompt: '' }),
      runStream: async () => {
        await store.appendMessage({
          id: 'running-user', sessionId: 'th-running', role: 'user', content: 'hi',
          createdAt: new Date().toISOString(),
        });
        announceStarted();
        await blocked;
        await store.appendMessage({
          id: 'running-assistant', sessionId: 'th-running', role: 'assistant', content: 'late answer',
          createdAt: new Date().toISOString(),
        });
        return { content: 'late answer', iterations: 1, toolCalls: [], traceId: 'trace-running' };
      },
    };
    await listen(runtime);

    const running = await fetch(`${baseUrl}/ag-ui`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
      body: JSON.stringify({ threadId: 'th-running', runId: 'run-running', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await started;
    try {
      const rejected = await fetch(`${baseUrl}/api/sessions/th-running`, {
        method: 'DELETE', headers: { authorization: 'Bearer t' },
      });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toEqual({ error: '会话正在运行，请先停止生成后再删除' });
      expect(await store.getSession('th-running')).toBeDefined();
      expect(await store.listMessages('th-running')).toHaveLength(1);
    } finally {
      releaseRuntime();
    }

    expect(await running.text()).toContain('"type":"RUN_FINISHED"');
    expect(await store.listMessages('th-running')).toHaveLength(2);
    const deleted = await fetch(`${baseUrl}/api/sessions/th-running`, {
      method: 'DELETE', headers: { authorization: 'Bearer t' },
    });
    expect(deleted.status).toBe(204);
    expect(await store.getSession('th-running')).toBeUndefined();
    expect(await store.listMessages('th-running')).toEqual([]);
  });
});

// —— 网关错误 → 终端用户文案（涉密出网 / 受限身份不能被折成「无权操作」）———

describe('网关拒绝的公开文案（publicErrorText）', () => {
  it('涉密出网被拒（confidential_egress_denied）→ 明确的涉密提示，而不是通用无权文案', () => {
    const err = new GatewayRequestError(
      '网关调用失败 HTTP 403',
      403,
      JSON.stringify({ error: { code: 'confidential_egress_denied', message: '命中 deny 策略：deny-confidential-egress' } }),
      'confidential_egress_denied',
    );
    expect(publicErrorText(err)).toBe('机密数据不能发送至商业模型，请改用本地推理服务');
  });

  it('旧网关未带错误码时按响应体里的策略名兜底（同样不落回通用文案）', () => {
    const err = new GatewayRequestError(
      '网关调用失败 HTTP 403',
      403,
      JSON.stringify({ error: { code: 'internal_error', message: '命中 deny 策略：deny-confidential-egress —— 涉密数据禁止出网' } }),
      'internal_error',
    );
    expect(publicErrorText(err)).toBe('机密数据不能发送至商业模型，请改用本地推理服务');
  });

  it('受限身份（identity_restricted）→ 提示去补齐身份属性', () => {
    const err = new GatewayRequestError(
      '网关调用失败 HTTP 403',
      403,
      JSON.stringify({ error: { code: 'identity_restricted', message: '身份属性未确认' } }),
      'identity_restricted',
    );
    expect(publicErrorText(err)).toBe('身份属性未确认，请联系管理员补齐身份属性后重试');
  });

  it('其它 403 仍回落通用文案（不能把所有 403 都说成涉密）', () => {
    const err = new GatewayRequestError('网关调用失败 HTTP 403', 403, '{}', 'gateway_error');
    expect(publicErrorText(err)).toBe('当前身份无权执行该操作');
  });

  it('配额触达（预算熔断 / QPS 或单请求 Token 限流 / 应用停用）给出可操作文案，不折成「模型服务繁忙」', () => {
    const make = (code: string) => new GatewayRequestError(
      '网关调用失败 HTTP 429',
      429,
      JSON.stringify({ error: { code, message: 'internal detail' } }),
      code,
    );
    expect(publicErrorText(make('budget_exceeded'))).toContain('预算配额已触达');
    expect(publicErrorText(make('quota_exceeded'))).toContain('请求配额已触达');
    expect(publicErrorText(make('app_unavailable'))).toContain('应用不存在或已停用');
    expect(publicErrorText(make('tenant_unavailable'))).toContain('租户不存在或已禁用');
    // 未带新错误码的 429 仍保持旧的通用文案
    const generic = new GatewayRequestError('网关调用失败 HTTP 429', 429, '{}', 'gateway_error');
    expect(publicErrorText(generic)).toBe('模型服务繁忙，请稍后再试');
  });
});

describe('AG-UI：涉密出网拒绝以公开文案收流', () => {
  it('RUN_ERROR 的 message 是公开文案，且不回传内部策略细节', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const auth = req.headers.authorization;
      if (auth?.startsWith('Bearer ')) {
        req.identity = {
          tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'dept-general',
          sensitivity: 'confidential', scopes: [], claims: {},
        } as never;
        req.rawToken = auth.slice(7).trim();
      }
      next();
    });
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    const runtime = {
      loadTools: async () => [],
      loadSkillCatalog: async () => ({ data: [], prompt: '' }),
      runStream: async () => {
        throw new GatewayRequestError(
          '网关调用失败 HTTP 403',
          403,
          '{"error":{"code":"confidential_egress_denied","message":"命中 deny 策略：deny-confidential-egress"}}',
          'confidential_egress_denied',
        );
      },
    };
    app.post('/ag-ui', createAguiHandler({ runtime: runtime as never, store, lifecycle: new SessionLifecycle() }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const port = (server.address() as { port: number }).port;
      const res = await fetch(`http://127.0.0.1:${port}/ag-ui`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
        body: JSON.stringify({ threadId: 'th-conf', messages: [{ role: 'user', content: '你好' }] }),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('"type":"RUN_ERROR"');
      expect(text).toContain('机密数据不能发送至商业模型');
      expect(text).not.toContain('deny-confidential-egress');
      expect(text).not.toContain('当前身份无权执行该操作');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });
});

describe('AG-UI 对话发送限流', () => {
  it('超过限流阈值返回 429 + Retry-After，且不进入运行循环', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const auth = req.headers.authorization;
      if (auth?.startsWith('Bearer ')) {
        req.identity = {
          tenantId: 't-1', userId: 'u-1', role: 'employee', deptId: 'dept-general',
          sensitivity: 'internal', scopes: [], claims: {},
        } as never;
        req.rawToken = auth.slice(7).trim();
      }
      next();
    });
    const store = new SqliteMetadataStore(':memory:');
    await store.init();
    let runs = 0;
    const runtime = {
      loadTools: async () => [],
      loadSkillCatalog: async () => ({ data: [], prompt: '' }),
      runStream: async () => {
        runs += 1;
        return { content: 'ok', iterations: 1, toolCalls: [], traceId: 'tr-limit' };
      },
    };
    app.post('/ag-ui', createAguiHandler({
      runtime: runtime as never,
      store,
      lifecycle: new SessionLifecycle(),
      rateLimiter: new SlidingWindowRateLimiter(1, 60_000),
    }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((r) => server.once('listening', () => r()));
    try {
      const port = (server.address() as { port: number }).port;
      const call = () => fetch(`http://127.0.0.1:${port}/ag-ui`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer t' },
        body: JSON.stringify({ threadId: 'th-limit', messages: [{ role: 'user', content: '你好' }] }),
      });
      expect((await call()).status).toBe(200);
      const blocked = await call();
      expect(blocked.status).toBe(429);
      expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await blocked.json()).toMatchObject({ error: 'chat_rate_limited' });
      expect(runs).toBe(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      await store.close();
    }
  });
});
