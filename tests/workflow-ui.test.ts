import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

const repo = (rel: string) => fileURLToPath(new URL(`../${rel}`, import.meta.url));

describe('模板市场页的列表契约', () => {
  const page = readFileSync(repo('apps/webui/src/pages/WorkflowTemplatesPage.tsx'), 'utf8');

  it('模板目录必须走游标分页，不许一次性把整本目录拉下来', () => {
    // workflows 这个 pane 是 overflow-hidden（外层不让滚），
    // 目录本身必须分页 —— 否则模板一多就既没有滚动条、也翻不到后面的模板。
    expect(page).toContain('CursorPagination');
    expect(page).toMatch(/cursors/);
    expect(page).not.toMatch(/listWorkflowTemplates\(\{\s*limit:\s*100/);
  });

  it('列表区必须有自己的滚动容器，且外层要有界高', () => {
    expect(page).toMatch(/overflow-y-auto/);
    expect(page).toMatch(/h-full min-h-0/);
  });

  it('必须提供查询入口（名称 / 描述）', () => {
    expect(page).toMatch(/搜索模板/);
    expect(page).toMatch(/q:\s*keyword/);
  });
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

describe('工作流编辑器右侧栏的排版契约', () => {
  const panel = readFileSync(repo('apps/webui/src/components/workflow/VersionHistoryPanel.tsx'), 'utf8');
  const editor = readFileSync(repo('apps/webui/src/pages/WorkflowEditorPage.tsx'), 'utf8');

  it('「版本与发布」与兄弟分节同构：section + 12px 小标题，不再套 Panel 卡片', () => {
    // 320px 侧栏里再套一层 px-4 的 Panel：标题被三颗按钮挤成两行（实测 65px 高的表头），
    // 卡片底边还紧贴下一节「工作流属性」。
    expect(panel).not.toMatch(/<Panel\b/);
    expect(panel).not.toContain(", Panel } from '../ui'");
    expect(panel).toContain('<section className="mb-4">');
    expect(panel).toContain('text-xs font-semibold whitespace-nowrap');
  });

  it('版本下拉跟侧栏其它下拉同宽，不写死 w-48', () => {
    expect(panel).not.toMatch(/className="w-48"/);
    expect(panel).toContain('aria-label="历史版本"');
  });

  it('右侧栏四个分节的标题字号与间距一致', () => {
    expect(editor).toContain('<h2 className="mb-2 text-xs font-semibold">工作流属性</h2>');
    expect(editor).toContain('whitespace-nowrap">{nodeMeta(selectedNode.type).label}节点</h2>');
    expect(editor).toContain('className="mb-2 flex items-center gap-2"');
  });

  it('反向对照：把卡片塞回侧栏或去掉不折行约束时必须判红', () => {
    const withPanel = '<Panel title="版本与发布" extra={...}>';
    expect(withPanel).not.toContain('<section className="mb-4">');
    const wrappingTitle = '<h2 className="text-xs font-semibold">版本与发布</h2>';
    expect(wrappingTitle).not.toContain('whitespace-nowrap');
  });
});

describe('正式运行按钮的状态门禁', () => {
  const editor = readFileSync(repo('apps/webui/src/pages/WorkflowEditorPage.tsx'), 'utf8');

  it('未发布 / 已停用 / 受限身份时置灰并给出原因', () => {
    // 与服务端 POST /:id/runs 的前置检查对齐：未发布、已停用、受限身份都不能正式运行。
    expect(editor).toContain('尚未发布：先发布一个版本才能正式运行');
    expect(editor).toContain('工作流已停用，启用后才能正式运行');
    expect(editor).toContain('身份属性未确认，暂不能正式运行');
    expect(editor).toContain('disabled={!canRunPublished}');
    expect(editor).toContain('title={runPublishedBlockedReason ?? undefined}');
  });

  it('按钮常显而不是按条件消失，停用状态有徽标', () => {
    expect(editor).not.toMatch(/\{canRunPublished \? \(\s*<RunInputButton/);
    expect(editor).toContain('<Badge tone="warning">已停用</Badge>');
  });

  it('反向对照：去掉 disabled 绑定或原因映射时必须判红', () => {
    const withoutDisabled = '<RunInputButton mode="published" busy={busy !== null} onRun={...} />';
    expect(withoutDisabled).not.toContain('disabled={!canRunPublished}');
    const withoutReason = 'const runPublishedBlockedReason = null;';
    expect(withoutReason).not.toContain('尚未发布：先发布一个版本才能正式运行');
  });
});
