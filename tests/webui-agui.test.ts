import { describe, expect, it, vi } from 'vitest';
import { createAguiHttpAgent } from '../apps/webui/src/api/agui';

function sseResponse(events: Record<string, unknown>[]): Response {
  const body = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

function agentWithResponse(response: Response) {
  return createAguiHttpAgent({
    threadId: 'thread-1',
    fetch: async () => response,
  });
}

describe('Web AG-UI 错误状态适配', () => {
  it('RUN_ERROR 转为运行失败，且不再合成 RUN_FINISHED 覆盖错误', async () => {
    const onRunFailed = vi.fn();
    const onRunFinalized = vi.fn();
    const agent = agentWithResponse(sseResponse([
      { type: 'RUN_STARTED', threadId: 'thread-1', runId: 'run-1' },
      { type: 'RUN_ERROR', message: '涉密数据禁止出网', code: 'agent_error' },
    ]));

    await agent.runAgent({}, { onRunFailed, onRunFinalized });

    expect(onRunFailed).toHaveBeenCalledOnce();
    expect(onRunFailed.mock.calls[0][0].error.message).toBe('涉密数据禁止出网');
    expect(onRunFailed.mock.calls[0][0].error.code).toBe('agent_error');
    expect(onRunFinalized).not.toHaveBeenCalled();
  });

  it('正常完成时仍执行原有收尾逻辑', async () => {
    const onRunFailed = vi.fn();
    const onRunFinalized = vi.fn();
    const agent = agentWithResponse(sseResponse([
      { type: 'RUN_STARTED', threadId: 'thread-1', runId: 'run-2' },
      { type: 'RUN_FINISHED', threadId: 'thread-1', runId: 'run-2' },
    ]));

    await agent.runAgent({}, { onRunFailed, onRunFinalized });

    expect(onRunFailed).not.toHaveBeenCalled();
    expect(onRunFinalized).toHaveBeenCalledOnce();
  });

  it('每次运行读取动态模型，恢复默认后不再传 model', async () => {
    const bodies: Record<string, any>[] = [];
    let selectedModel: string | undefined = 'fast-model';
    const agent = createAguiHttpAgent({
      threadId: () => 'thread-model',
      forwardedProps: () => ({
        sessionId: 'thread-model',
        ...(selectedModel ? { model: selectedModel } : {}),
      }),
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        return sseResponse([
          { type: 'RUN_STARTED', threadId: body.threadId, runId: body.runId },
          { type: 'RUN_FINISHED', threadId: body.threadId, runId: body.runId },
        ]);
      },
    });

    await agent.runAgent({});
    selectedModel = undefined;
    await agent.runAgent({});

    expect(bodies[0].forwardedProps).toMatchObject({ sessionId: 'thread-model', model: 'fast-model' });
    expect(bodies[1].forwardedProps).toEqual({ sessionId: 'thread-model' });
  });

  it('HTTP 失败同样保留失败状态并抑制伪正常收尾', async () => {
    const onRunFailed = vi.fn();
    const onRunFinalized = vi.fn();
    const agent = agentWithResponse(new Response('provider unavailable', { status: 503 }));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      await expect(agent.runAgent({}, { onRunFailed, onRunFinalized })).rejects.toThrow('HTTP 503');
      expect(onRunFailed).toHaveBeenCalledOnce();
      expect(onRunFinalized).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});

import {
  formatDurationMs,
  formatTokenCount,
  isRunLive,
  readRunState,
  runPhaseLabel,
  runPhaseTone,
  stepKindLabel,
  stepStatusLabel,
} from '../apps/webui/src/runtime/run-state';

describe('运行状态快照解析与格式化', () => {
  it('读取合法 STATE_SNAPSHOT，过滤畸形步骤并保留工具/用量/子 Agent/模型', () => {
    const snapshot = readRunState({
      runId: 'run-1',
      phase: 'tool',
      iteration: 2,
      startedAt: 1_000,
      updatedAt: 1_650,
      elapsedMs: 650,
      model: 'deepseek-chat',
      steps: [
        { id: 'c1', kind: 'tool', name: 'knowledge_search', status: 'running', startedAt: 1_200, iteration: 2, detail: '{"q":"年假"}' },
        { id: 'bad', kind: 'unknown', name: 'x', status: 'running', startedAt: 1 },
        { id: 'r1', kind: 'reasoning', name: '思考过程', status: 'succeeded', startedAt: 1_100, endedAt: 1_150 },
      ],
      tools: { total: 1, running: 1, succeeded: 0, failed: 0 },
      tokens: { promptTokens: 120, completionTokens: 30, totalTokens: 150 },
      subagents: [
        { id: 's1', name: '检索子任务', status: 'running', startedAt: 1_300 },
        { id: 'bad-sub', name: 'x', status: 'weird', startedAt: 1 },
      ],
    });
    expect(snapshot).not.toBeNull();
    expect(snapshot).toMatchObject({
      runId: 'run-1',
      phase: 'tool',
      iteration: 2,
      elapsedMs: 650,
      model: 'deepseek-chat',
      tools: { total: 1, running: 1, succeeded: 0, failed: 0 },
      tokens: { promptTokens: 120, completionTokens: 30, totalTokens: 150 },
    });
    expect(snapshot?.steps.map((step) => step.id)).toEqual(['c1', 'r1']);
    expect(snapshot?.steps[0]?.detail).toBe('{"q":"年假"}');
    expect(snapshot?.subagents.map((sub) => sub.id)).toEqual(['s1']);
  });

  it('缺少 runId 或非法 phase 返回 null；空对象不崩溃', () => {
    expect(readRunState(null)).toBeNull();
    expect(readRunState('bad')).toBeNull();
    expect(readRunState({})).toBeNull();
    expect(readRunState({ runId: 'r', phase: 'unknown' })).toBeNull();
    expect(readRunState({ runId: 'r', phase: 'streaming' })).toMatchObject({
      runId: 'r', phase: 'streaming', iteration: 0, steps: [], subagents: [],
      tokens: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    });
  });

  it('阶段/步骤文案与 tone、运行态标记覆盖全部枚举', () => {
    expect(runPhaseLabel('starting')).toBe('准备中');
    expect(runPhaseLabel('reasoning')).toBe('推理中');
    expect(runPhaseLabel('approval')).toBe('等待审批');
    expect(runPhaseLabel('done')).toBe('已完成');
    expect(runPhaseLabel('error')).toBe('已失败');
    expect(runPhaseTone('streaming')).toBe('running');
    expect(runPhaseTone('approval')).toBe('warning');
    expect(runPhaseTone('done')).toBe('success');
    expect(runPhaseTone('error')).toBe('error');
    expect(isRunLive('tool')).toBe(true);
    expect(isRunLive('approval')).toBe(false);
    expect(stepStatusLabel('approved')).toBe('已批准');
    expect(stepStatusLabel('rejected')).toBe('已驳回');
    expect(stepKindLabel('reasoning')).toBe('思考');
    expect(stepKindLabel('approval')).toBe('审批');
  });

  it('时长与 token 数量格式化稳定', () => {
    expect(formatDurationMs(0)).toBe('0ms');
    expect(formatDurationMs(420)).toBe('420ms');
    expect(formatDurationMs(1_840)).toBe('1.8s');
    expect(formatDurationMs(65_000)).toBe('1m5s');
    expect(formatTokenCount(1284)).toBe('1,284');
    expect(formatTokenCount(-5)).toBe('0');
  });
});

import {
  knowledgeQueryFromArgs,
  parseKnowledgeOutput,
  stringifyToolValue,
  toolOutcomeState,
} from '../apps/webui/src/lib/tool-card-utils';

describe('工具结果卡片解析', () => {
  it('renderHits 格式解析为命中列表（标题/页码/章节/得分/片段）', () => {
    const text = [
      '[1] 《员工年假管理制度》，第 3 页 [员工年假管理制度, p.3]（来源 doc-1，章节「休假」，密级 internal，得分 0.92）',
      '入职满 1 年可享受 5 天带薪年假。',
      '',
      '[2] 《员工手册》（来源 doc-2，密级 internal，得分 0.61）',
      '考勤以打卡记录为准。',
    ].join('\n');
    const parsed = parseKnowledgeOutput(text);
    expect(parsed.empty).toBe(false);
    expect(parsed.hits).toHaveLength(2);
    expect(parsed.hits[0]).toMatchObject({
      index: 1, title: '员工年假管理制度', page: 3, section: '休假', score: 0.92, sensitivity: 'internal',
    });
    expect(parsed.hits[0]?.snippet).toContain('入职满 1 年');
    expect(parsed.hits[1]).toMatchObject({ index: 2, title: '员工手册', score: 0.61 });
    expect(parsed.hits[1]?.page).toBeUndefined();
  });

  it('空检索提示、JSON 命中结构、查询参数提取与转义', () => {
    expect(parseKnowledgeOutput('未检索到权限范围内的文档。')).toMatchObject({ hits: [], empty: true });
    const json = parseKnowledgeOutput(JSON.stringify({
      hits: [{ title: '制度 A', content: '正文', pageNo: 2, score: 0.8 }],
    }));
    expect(json.hits[0]).toMatchObject({ title: '制度 A', snippet: '正文', page: 2, score: 0.8 });
    expect(knowledgeQueryFromArgs({ query: '  年假制度  ' })).toBe('年假制度');
    expect(knowledgeQueryFromArgs({ q: '报销' })).toBe('报销');
    expect(knowledgeQueryFromArgs(null)).toBe('');
    expect(stringifyToolValue({ a: 1 })).toContain('"a": 1');
  });

  it('工具状态判断：running/complete/incomplete 与失败标记', () => {
    expect(toolOutcomeState(undefined, 'running')).toBe('running');
    expect(toolOutcomeState(undefined, 'complete')).toBe('succeeded');
    expect(toolOutcomeState('任意错误', 'incomplete')).toBe('failed');
    expect(toolOutcomeState('{"ok":false,"error":"boom"}', 'complete')).toBe('failed');
    expect(toolOutcomeState('{"ok":true}', 'complete')).toBe('succeeded');
    expect(toolOutcomeState('错误：参数非法', 'complete')).toBe('failed');
    expect(toolOutcomeState('正常输出', 'complete')).toBe('succeeded');
  });
});
