import { afterEach, describe, expect, it, vi } from 'vitest';
import { canManageWorkflowTemplate } from '../apps/webui/src/permissions';
import { identityDepartmentIds } from '../apps/webui/src/workflow/departments';
import { nextFieldKey, renameFieldKey } from '../apps/webui/src/workflow/fields';
import { parseWorkflowHash } from '../apps/webui/src/workflow/router';
import { sortWorkflowSteps } from '../apps/webui/src/workflow/timeline';
import type { WorkflowDefinition, WorkflowStepRun } from '../apps/webui/src/workflow/types';
import { subscribeRunEvents, type RunEventFrame } from '../apps/webui/src/workflow/api';

const SNAPSHOT = 'event: snapshot\ndata: {"run":{}}\n\n';
const DONE = 'event: done\ndata: {"run":{}}\n\n';

function streamedResponse(text: string, status = 200): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  }), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('阶段 C 前端纯函数与事件流', () => {
  it('模板写权限按作用域区分，租户管理员不能管理平台模板', () => {
    const base = {
      tenant_id: 't-1', user_id: 'u-1', dept_id: 'd-1', sensitivity: 'internal',
    };
    expect(canManageWorkflowTemplate({ ...base, role: 'platform-admin' }, 'platform')).toBe(true);
    expect(canManageWorkflowTemplate({ ...base, role: 'admin' }, 'platform')).toBe(false);
    expect(canManageWorkflowTemplate({ ...base, role: 'admin' }, 'tenant')).toBe(true);
    expect(canManageWorkflowTemplate({ ...base, role: 'employee' }, 'tenant')).toBe(false);
  });

  it('多部门身份合并主部门与附加部门，并去重', () => {
    expect(identityDepartmentIds({
      tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'd-1',
      dept_ids: ['d-2', 'd-1'],
      sensitivity: 'internal',
    })).toEqual(['d-1', 'd-2']);
    // 没有附加部门时退回主部门
    expect(identityDepartmentIds({
      tenant_id: 't-1', user_id: 'u-1', role: 'employee', dept_id: 'd-1',
      sensitivity: 'internal',
    })).toEqual(['d-1']);
  });

  it('字段重命名拒绝覆盖和原型污染键，新增字段不覆盖现有名称', () => {
    const fields = { first: 1, field2: 2 };
    expect(renameFieldKey(fields, 'first', 'field2', 1)).toMatchObject({ ok: false });
    expect(renameFieldKey(fields, 'first', '__proto__', 1)).toMatchObject({ ok: false });
    expect(renameFieldKey(fields, 'first', 'renamed', 1)).toMatchObject({
      ok: true, key: 'renamed', value: { field2: 2, renamed: 1 },
    });
    expect(nextFieldKey(fields)).toBe('field3');
  });

  it('非法 URI hash 不会让整页崩溃', () => {
    expect(parseWorkflowHash('#/workflows/%E0%A4%A')).toEqual({ kind: 'list' });
    expect(parseWorkflowHash('#/workflows/wf-1/runs/run-1')).toEqual({
      kind: 'run', workflowId: 'wf-1', runId: 'run-1',
    });
  });

  it('步骤时间线按实际执行时间和拓扑顺序排列，不按批量创建时间排序', () => {
    const definition: WorkflowDefinition = {
      schemaVersion: 1, name: 'test', inputSchema: { type: 'object', properties: {} },
      nodes: [
        { id: 'start', type: 'input', config: { fields: [] } },
        { id: 'review', type: 'approval', config: {} },
        { id: 'done', type: 'output', config: { fields: {} } },
      ],
      edges: [
        { id: 'e1', source: 'start', target: 'review' },
        { id: 'e2', source: 'review', target: 'done' },
      ],
    };
    const step = (nodeId: string, startedAt?: string): WorkflowStepRun => ({
      id: `run:${nodeId}`, runId: 'run', nodeId, attempt: 1, status: 'pending',
      sideEffectUnknown: false, startedAt, createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    expect(sortWorkflowSteps(definition, [
      step('done', '2026-01-01T00:00:03.000Z'),
      step('start', '2026-01-01T00:00:01.000Z'),
      step('review', '2026-01-01T00:00:02.000Z'),
    ]).map((item) => item.nodeId)).toEqual(['start', 'review', 'done']);
    expect(sortWorkflowSteps(definition, [step('done'), step('review'), step('start')])
      .map((item) => item.nodeId)).toEqual(['start', 'review', 'done']);
  });

  it('SSE 非终态断流后自动重连，done 后正常结束', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamedResponse(SNAPSHOT))
      .mockResolvedValueOnce(streamedResponse(SNAPSHOT + DONE));
    vi.stubGlobal('fetch', fetchMock);
    const frames: RunEventFrame[] = [];
    const onError = vi.fn();
    await subscribeRunEvents('run-1', {
      onEvent: (frame) => frames.push(frame), onError,
      retry: { maxRetries: 1, retryDelayMs: 0, heartbeatTimeoutMs: 100 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(frames.map((frame) => frame.type)).toEqual(['snapshot', 'snapshot', 'done']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('SSE 鉴权失败不重连，直接交给页面续期', async () => {
    const fetchMock = vi.fn().mockResolvedValue(streamedResponse('', 401));
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    await subscribeRunEvents('run-1', {
      onEvent: vi.fn(), onError,
      retry: { maxRetries: 5, retryDelayMs: 0, heartbeatTimeoutMs: 100 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ status: 401 }));
  });

  it('SSE 终态错误帧不重连，立即上报', async () => {
    // run_not_found 是终态：重连永远不会成功，全量退避只会把结论拖到 5 秒后。
    const fetchMock = vi.fn().mockResolvedValue(
      streamedResponse('event: error\ndata: {"code":"run_not_found","message":"运行不存在"}\n\n'),
    );
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    await subscribeRunEvents('run-1', {
      onEvent: vi.fn(), onError,
      retry: { maxRetries: 5, retryDelayMs: 0, heartbeatTimeoutMs: 100 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: '运行不存在' }));
  });

  it('SSE 瞬时错误帧会重连', async () => {
    // event_stream_unavailable 是存储层暂时读不到，重连有意义。
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(streamedResponse(
        'event: error\ndata: {"code":"event_stream_unavailable","message":"运行事件暂时不可用"}\n\n',
      ))
      .mockResolvedValueOnce(streamedResponse(SNAPSHOT + DONE));
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    const frames: RunEventFrame[] = [];
    await subscribeRunEvents('run-1', {
      onEvent: (frame) => frames.push(frame), onError,
      retry: { maxRetries: 2, retryDelayMs: 0, heartbeatTimeoutMs: 100 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(frames.map((frame) => frame.type)).toEqual(['snapshot', 'done']);
    expect(onError).not.toHaveBeenCalled();
  });

  it('SSE 心跳超时后重连，而不是永久停在等待态', async () => {
    const hanging = vi.fn().mockImplementationOnce((_url: string, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), { once: true });
        },
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });
    const fetchMock = hanging.mockResolvedValueOnce(streamedResponse(DONE));
    vi.stubGlobal('fetch', fetchMock);
    const onError = vi.fn();
    const frames: RunEventFrame[] = [];
    await subscribeRunEvents('run-1', {
      onEvent: (frame) => frames.push(frame), onError,
      retry: { maxRetries: 1, retryDelayMs: 0, heartbeatTimeoutMs: 20 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(frames.map((frame) => frame.type)).toEqual(['done']);
    expect(onError).not.toHaveBeenCalled();
  });
});
