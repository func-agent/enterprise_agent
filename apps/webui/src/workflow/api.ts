/**
 * 工作流 API 客户端 —— 只经 Agent Core 的 `/api/workflows` 与 `/api/workflow-runs`。
 *
 * 事件流必须用 `fetch()` + `ReadableStream` 读：令牌不能放进 query string
 * （会进浏览器历史与网关访问日志），EventSource 也带不了 Authorization 头。
 */
import { AGENT_URL, ApiError, request, unwrap } from '../api';
import type {
  DefinitionValidation,
  WorkflowDefinition,
  WorkflowReviewQueueItem,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStepRun,
  WorkflowSummary,
  WorkflowTemplateBinding,
  WorkflowTemplateDetail,
  WorkflowTemplateScope,
  WorkflowTemplateSummary,
  WorkflowTemplateVersion,
  WorkflowVersion,
  WorkflowRunMetrics,
} from './types';

/** 列表分页 —— 工作流与运行列表共用同一形状。 */
export interface WorkflowListPage<T> {
  items: T[];
  nextCursor?: string;
}

export interface WorkflowListOptions {
  limit?: number;
  cursor?: string;
  mine?: boolean;
}

export async function listWorkflows(
  options: WorkflowListOptions = {},
  signal?: AbortSignal,
): Promise<WorkflowListPage<WorkflowSummary>> {
  const query = new URLSearchParams();
  if (options.limit) query.set('limit', String(options.limit));
  if (options.cursor) query.set('cursor', options.cursor);
  if (options.mine) query.set('mine', 'true');
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const payload = await request<{ data: WorkflowSummary[]; nextCursor?: string }>(
    AGENT_URL,
    `/api/workflows${suffix}`,
    { signal },
  );
  return { items: payload.data ?? [], nextCursor: payload.nextCursor };
}

/**
 * 待审队列 —— **管理员专属**，非管理员会拿到 403。
 *
 * 只在控制台的管理员视图里调用；普通成员根本不该看见别人的待审草稿。
 */
export async function listReviewQueue(
  options: { limit?: number; cursor?: string } = {},
  signal?: AbortSignal,
): Promise<WorkflowListPage<WorkflowReviewQueueItem>> {
  const query = new URLSearchParams();
  if (options.limit) query.set('limit', String(options.limit));
  if (options.cursor) query.set('cursor', options.cursor);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const payload = await request<{ data: WorkflowReviewQueueItem[]; nextCursor?: string }>(
    AGENT_URL,
    `/api/workflows/review-queue${suffix}`,
    { signal },
  );
  return { items: payload.data ?? [], nextCursor: payload.nextCursor };
}

export async function getWorkflow(id: string, signal?: AbortSignal): Promise<WorkflowSummary> {
  return unwrap<WorkflowSummary>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}`, { signal }),
  );
}

export async function createWorkflow(input: {
  name: string;
  description?: string;
  visibility?: string;
  deptId?: string;
  definition?: WorkflowDefinition;
}): Promise<WorkflowSummary> {
  return unwrap<WorkflowSummary>(
    await request(AGENT_URL, '/api/workflows', { method: 'POST', body: input }),
  );
}

export async function deleteWorkflow(id: string): Promise<void> {
  await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** 保存草稿 —— 服务端按最新定义覆盖当前草稿版本。 */
export async function saveDraft(
  id: string,
  input: {
    definition: WorkflowDefinition;
    name?: string;
    description?: string;
    visibility?: string;
    deptId?: string;
  },
): Promise<WorkflowVersion> {
  return unwrap<WorkflowVersion>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/draft`, { method: 'PUT', body: input }),
  );
}

export async function getVersion(id: string, version: number, signal?: AbortSignal): Promise<WorkflowVersion> {
  return unwrap<WorkflowVersion>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/versions/${version}`, { signal }),
  );
}

export async function listVersions(
  id: string,
  options: { limit?: number; cursor?: string } = {},
): Promise<WorkflowListPage<WorkflowVersion>> {
  const query = new URLSearchParams();
  if (options.limit) query.set('limit', String(options.limit));
  if (options.cursor) query.set('cursor', options.cursor);
  const payload = await request<{ data: WorkflowVersion[]; nextCursor?: string }>(
    AGENT_URL,
    `/api/workflows/${encodeURIComponent(id)}/versions${query.toString() ? `?${query}` : ''}`,
  );
  return { items: payload.data ?? [], nextCursor: payload.nextCursor };
}

export async function copyVersion(id: string, version: number): Promise<WorkflowVersion> {
  return unwrap<WorkflowVersion>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/versions/${version}/copy`, { method: 'POST' }),
  );
}

export async function exportWorkflowDefinition(id: string, version: number): Promise<WorkflowDefinition> {
  return request<WorkflowDefinition>(
    AGENT_URL,
    `/api/workflows/${encodeURIComponent(id)}/export?version=${version}`,
  );
}

export async function importWorkflowDefinition(input: {
  definition: WorkflowDefinition;
  visibility?: string;
  deptId?: string;
  description?: string;
}): Promise<WorkflowSummary> {
  return unwrap<WorkflowSummary>(
    await request(AGENT_URL, '/api/workflows/import', { method: 'POST', body: input }),
  );
}

export async function setWorkflowDisabled(id: string, disabled: boolean): Promise<WorkflowSummary> {
  return unwrap<WorkflowSummary>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/${disabled ? 'disable' : 'enable'}`, { method: 'POST' }),
  );
}

/** 校验定义（可传草稿外的定义做即时校验）。 */
export async function validateDefinition(
  id: string,
  definition?: WorkflowDefinition,
  signal?: AbortSignal,
): Promise<DefinitionValidation> {
  const payload = await request<{ data: DefinitionValidation & { checksum?: string } }>(
    AGENT_URL,
    `/api/workflows/${encodeURIComponent(id)}/validate`,
    { method: 'POST', body: definition === undefined ? {} : { definition }, signal },
  );
  return payload.data;
}

export async function submitReview(id: string, version?: number): Promise<WorkflowVersion> {
  return unwrap<WorkflowVersion>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/submit-review`, {
      method: 'POST',
      body: version === undefined ? {} : { version },
    }),
  );
}

export async function review(id: string, decision: 'approved' | 'rejected', comment: string, version?: number): Promise<WorkflowVersion> {
  return unwrap<WorkflowVersion>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/review`, {
      method: 'POST',
      body: { decision, comment, ...(version === undefined ? {} : { version }) },
    }),
  );
}

export async function publish(id: string, version?: number): Promise<WorkflowVersion> {
  return unwrap<WorkflowVersion>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      body: version === undefined ? {} : { version },
    }),
  );
}

export interface RunStartOptions {
  input?: Record<string, unknown>;
  /** 应用上下文（用于节点技能的应用级绑定过滤；缺省 = 只看全局技能）。 */
  appId?: string;
  /** 调试运行可指定只执行到某个节点。 */
  nodeId?: string;
  mockOutputs?: Record<string, Record<string, unknown>>;
  idempotencyKey?: string;
}

export async function startDebugRun(id: string, options: RunStartOptions = {}): Promise<WorkflowRun> {
  return unwrap<WorkflowRun>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/debug-runs`, {
      method: 'POST',
      body: {
        input: options.input ?? {},
        ...(options.appId ? { appId: options.appId } : {}),
        ...(options.nodeId ? { nodeId: options.nodeId } : {}),
        ...(options.mockOutputs ? { mockOutputs: options.mockOutputs } : {}),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      },
    }),
  );
}

export async function startPublishedRun(
  id: string,
  options: RunStartOptions & { version?: number } = {},
): Promise<WorkflowRun> {
  return unwrap<WorkflowRun>(
    await request(AGENT_URL, `/api/workflows/${encodeURIComponent(id)}/runs`, {
      method: 'POST',
      body: {
        input: options.input ?? {},
        ...(options.appId ? { appId: options.appId } : {}),
        ...(options.version === undefined ? {} : { version: options.version }),
        ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
      },
    }),
  );
}

export async function getRun(runId: string, signal?: AbortSignal): Promise<WorkflowRun> {
  return unwrap<WorkflowRun>(
    await request(AGENT_URL, `/api/workflow-runs/${encodeURIComponent(runId)}`, { signal }),
  );
}

export interface RunListOptions {
  limit?: number;
  cursor?: string;
  workflowId?: string;
  status?: WorkflowRunStatus;
  workflowAvailability?: 'active' | 'unavailable';
  initiatorId?: string;
  from?: string;
  to?: string;
  errorCode?: string;
}

/** 运行列表 —— 支持按工作流、运行状态与工作流可用性过滤。 */
export async function listRuns(
  options: RunListOptions = {},
  signal?: AbortSignal,
): Promise<WorkflowListPage<WorkflowRun>> {
  const query = new URLSearchParams();
  if (options.limit) query.set('limit', String(options.limit));
  if (options.cursor) query.set('cursor', options.cursor);
  if (options.workflowId) query.set('workflowId', options.workflowId);
  if (options.status) query.set('status', options.status);
  if (options.workflowAvailability) query.set('workflowAvailability', options.workflowAvailability);
  if (options.initiatorId) query.set('initiatorId', options.initiatorId);
  if (options.from) query.set('from', options.from);
  if (options.to) query.set('to', options.to);
  if (options.errorCode) query.set('errorCode', options.errorCode);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const payload = await request<{ data: WorkflowRun[]; nextCursor?: string }>(
    AGENT_URL,
    `/api/workflow-runs${suffix}`,
    { signal },
  );
  return { items: payload.data ?? [], nextCursor: payload.nextCursor };
}

export async function listRunSteps(runId: string, signal?: AbortSignal): Promise<WorkflowStepRun[]> {
  const payload = await request<{ data: WorkflowStepRun[] }>(
    AGENT_URL,
    `/api/workflow-runs/${encodeURIComponent(runId)}/steps`,
    { signal },
  );
  return payload.data ?? [];
}

export async function cancelRun(runId: string): Promise<WorkflowRun> {
  return unwrap<WorkflowRun>(
    await request(AGENT_URL, `/api/workflow-runs/${encodeURIComponent(runId)}/cancel`, {
      method: 'POST',
      body: {},
    }),
  );
}

export async function recoverRun(runId: string): Promise<WorkflowRun> {
  return unwrap<WorkflowRun>(
    await request(AGENT_URL, `/api/workflow-runs/${encodeURIComponent(runId)}/recover`, {
      method: 'POST',
      body: {},
    }),
  );
}

/* ------------------------------------------------------------------ *
 * 模板市场
 * ------------------------------------------------------------------ */

/** 模板目录 —— 平台模板 + 本租户模板（跨租户的租户模板不可枚举）。 */
export async function listWorkflowTemplates(
  options: { limit?: number; cursor?: string; q?: string } = {},
  signal?: AbortSignal,
): Promise<WorkflowListPage<WorkflowTemplateSummary>> {
  const query = new URLSearchParams();
  if (options.limit) query.set('limit', String(options.limit));
  if (options.cursor) query.set('cursor', options.cursor);
  if (options.q) query.set('q', options.q);
  const suffix = query.toString() ? `?${query.toString()}` : '';
  const payload = await request<{ data: WorkflowTemplateSummary[]; nextCursor?: string }>(
    AGENT_URL,
    `/api/workflow-templates${suffix}`,
    { signal },
  );
  return { items: payload.data ?? [], nextCursor: payload.nextCursor };
}

/** 模板详情 —— 含版本列表与各版本的资源槽位。 */
export async function getWorkflowTemplate(id: string, signal?: AbortSignal): Promise<WorkflowTemplateDetail> {
  return unwrap<WorkflowTemplateDetail>(
    await request(AGENT_URL, `/api/workflow-templates/${encodeURIComponent(id)}`, { signal }),
  );
}

/**
 * 从已发布的工作流版本创建模板。
 *
 * 租户模板要本租户管理员，平台模板要平台管理员；归属租户由令牌决定，
 * 不接受客户端指定（见设计文档 10.3）。
 */
export async function createWorkflowTemplate(input: {
  name: string;
  description?: string;
  scope: WorkflowTemplateScope;
  workflowId: string;
  version?: number;
}): Promise<WorkflowTemplateDetail> {
  return unwrap<WorkflowTemplateDetail>(
    await request(AGENT_URL, '/api/workflow-templates', { method: 'POST', body: input }),
  );
}

/** 发布模板版本 —— 发布后不可变。 */
export async function publishWorkflowTemplate(
  id: string,
  version?: number,
): Promise<WorkflowTemplateVersion> {
  return unwrap<WorkflowTemplateVersion>(
    await request(AGENT_URL, `/api/workflow-templates/${encodeURIComponent(id)}/publish`, {
      method: 'POST',
      body: version === undefined ? {} : { version },
    }),
  );
}

/**
 * 为模板准备一个**新的草稿版本**。
 *
 * 模板版本一经发布不可变，所以「改模板」不是改已发布版本，而是生成新的草稿版本，
 * 发布之后才成为新的可安装版本（见设计文档 12.3）。
 */
export async function updateWorkflowTemplateDraft(input: {
  id: string;
  workflowId: string;
  version?: number;
}): Promise<WorkflowTemplateDetail> {
  return unwrap<WorkflowTemplateDetail>(
    await request(AGENT_URL, `/api/workflow-templates/${encodeURIComponent(input.id)}/draft`, {
      method: 'PUT',
      body: {
        workflowId: input.workflowId,
        ...(input.version === undefined ? {} : { version: input.version }),
      },
    }),
  );
}

/** 下架模板 —— 软删除目录条目，已发布版本与已安装副本不受影响。 */
export async function deleteWorkflowTemplate(id: string): Promise<void> {
  await request(AGENT_URL, `/api/workflow-templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * 安装模板 —— 复制为调用者租户内的一份草稿（见 12.2）。
 *
 * 传 workflowId 表示升级：在该工作流下生成**新的草稿**，
 * 已发布版本与正在运行的流程不动（见 12.3）。
 */
export async function installWorkflowTemplate(
  id: string,
  input: {
    bindings: WorkflowTemplateBinding[];
    version?: number;
    name?: string;
    workflowId?: string;
  },
): Promise<{
  workflow: WorkflowSummary;
  version: WorkflowVersion;
  templateId: string;
  templateVersion: number;
  sourceChecksum?: string;
  mode: 'install' | 'upgrade';
}> {
  const payload = await request<{ data: {
    workflow: WorkflowSummary;
    version: WorkflowVersion;
    templateId: string;
    templateVersion: number;
    sourceChecksum?: string;
    mode: 'install' | 'upgrade';
  } }>(AGENT_URL, `/api/workflow-templates/${encodeURIComponent(id)}/install`, {
    method: 'POST',
    body: {
      bindings: input.bindings,
      ...(input.version === undefined ? {} : { version: input.version }),
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.workflowId === undefined ? {} : { workflowId: input.workflowId }),
    },
  });
  return payload.data;
}

export interface RunEventFrame {
  type: string;
  data: Record<string, unknown>;
}
/**
 * 订阅运行事件流。
 *
 * 逐帧回调；40 秒无帧会重连，最多重连 5 次，耗尽后以 `onError` 通知调用方降级。
 * 收到 done 正常结束；令牌放在 `Authorization` 头里，不能进 query string。
 */
export async function subscribeRunEvents(
  runId: string,
  handlers: {
    onEvent: (frame: RunEventFrame) => void;
    onError?: (error: unknown) => void;
    signal?: AbortSignal;
    retry?: { maxRetries?: number; heartbeatTimeoutMs?: number; retryDelayMs?: number };
  },
): Promise<void> {
  const maxRetries = Math.max(0, Math.floor(handlers.retry?.maxRetries ?? 5));
  const heartbeatTimeoutMs = Math.max(1, Math.floor(handlers.retry?.heartbeatTimeoutMs ?? 40_000));
  const retryDelayMs = Math.max(0, Math.floor(handlers.retry?.retryDelayMs ?? 1000));
  let lastError: unknown = new Error('事件流已断开');

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (handlers.signal?.aborted) return;
    if (attempt > 0 && !await waitForRetry(retryDelayMs, handlers.signal)) return;
    try {
      if (await consumeEventStream(runId, handlers, heartbeatTimeoutMs)) return;
      lastError = new Error('事件流在 done 帧之前结束');
    } catch (error) {
      if (handlers.signal?.aborted) return;
      lastError = error;
      // 终态错误不重连：重连既不会成功，又会把「运行不存在」这类结论拖到 5 秒后才显示。
      if (!isRetryableStreamError(error)) break;
    }
  }
  if (!handlers.signal?.aborted) handlers.onError?.(lastError);
}

/**
 * 值得重连的流错误。
 *
 * 服务端的 error 帧有两种语义（见 packages/agent-core/src/workflow/events.ts）：
 * - `run_not_found`：**终态**，运行不存在，重连永远不会成功；
 * - `event_stream_unavailable`：**瞬时**，存储层暂时读不到，重连有意义。
 *
 * 两者都当可重试处理的话，终态错误要等满 5 次退避（约 5 秒）才出现在界面上，
 * 用户会以为页面卡死了。反过来把瞬时错误当终态，又会让偶发的存储抖动直接变成失败。
 */
const RETRYABLE_STREAM_CODES = new Set(['event_stream_unavailable']);

/** 判断一次流错误是否值得重连。 */
export function isRetryableStreamError(error: unknown): boolean {
  // 网络层异常（连接被重置、心跳超时）没有 code，可以重试
  if (!(error instanceof ApiError)) return true;
  // 鉴权与权限类错误重试没有意义：令牌不会自己变好
  if ([400, 401, 403, 404].includes(error.status)) return false;
  if (error.code) return RETRYABLE_STREAM_CODES.has(error.code);
  return true;
}

async function consumeEventStream(
  runId: string,
  handlers: {
    onEvent: (frame: RunEventFrame) => void;
    signal?: AbortSignal;
  },
  heartbeatTimeoutMs: number,
): Promise<boolean> {
  const headers = new Headers({ Accept: 'text/event-stream' });
  const token = await readToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const controller = new AbortController();
  const abort = (): void => controller.abort(handlers.signal?.reason);
  handlers.signal?.addEventListener('abort', abort, { once: true });
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  const armHeartbeat = (): void => {
    if (heartbeat) clearTimeout(heartbeat);
    heartbeat = setTimeout(() => controller.abort(new Error('事件流心跳超时')), heartbeatTimeoutMs);
  };
  armHeartbeat();
  try {
    const response = await fetch(`${AGENT_URL}/api/workflow-runs/${encodeURIComponent(runId)}/events`, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) throw new ApiError(`事件流建立失败 HTTP ${response.status}`, response.status);
    if (!response.body) throw new Error('事件流响应缺少正文');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return false;
        armHeartbeat();
        buffer += decoder.decode(value, { stream: true });
        buffer = buffer.replace(/\r\n/g, '\n');
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const frame = parseFrame(chunk);
          if (frame) {
            if (frame.type === 'error') {
              const message = typeof frame.data.message === 'string' ? frame.data.message : '运行事件暂时不可用';
              throw new ApiError(
                message,
                response.status,
                typeof frame.data.code === 'string' ? frame.data.code : undefined,
              );
            }
            handlers.onEvent(frame);
            if (frame.type === 'done') {
              await reader.cancel().catch(() => undefined);
              return true;
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  } finally {
    if (heartbeat) clearTimeout(heartbeat);
    handlers.signal?.removeEventListener('abort', abort);
  }
}

async function waitForRetry(milliseconds: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  return new Promise((resolve) => {
    const done = (completed: boolean): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(completed);
    };
    const timer = setTimeout(() => done(true), milliseconds);
    const onAbort = (): void => done(false);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 解析一段 SSE 文本（以空行分隔的一帧）。 */
function parseFrame(chunk: string): RunEventFrame | undefined {
  let type = '';
  const dataLines: string[] = [];
  for (const line of chunk.split('\n')) {
    if (line.startsWith(':')) continue; // 注释帧（心跳）
    if (line.startsWith('event:')) {
      type = line.slice(6).trim();
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim());
    }
  }
  if (!type && dataLines.length === 0) return undefined;
  let data: Record<string, unknown> = {};
  if (dataLines.length > 0) {
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as unknown;
      if (parsed && typeof parsed === 'object') data = parsed as Record<string, unknown>;
    } catch {
      return undefined;
    }
  }
  return { type, data };
}

/** 取本地令牌 —— 事件流不走统一 request 封装，这里单独读一次。 */
async function readToken(): Promise<string | null> {
  try {
    const { getToken } = await import('../api');
    return getToken();
  } catch {
    return null;
  }
}

export async function getRunMetrics(workflowId?: string): Promise<WorkflowRunMetrics> {
  const suffix = workflowId ? `?workflowId=${encodeURIComponent(workflowId)}` : '';
  const payload = await request<{ data: WorkflowRunMetrics }>(AGENT_URL, `/api/workflow-runs/metrics${suffix}`);
  return payload.data;
}

/** 工作流触发器（定时 / Webhook）。 */
export type WorkflowTriggerKind = 'schedule' | 'webhook';

export interface WorkflowTrigger {
  id: string;
  workflowId: string;
  kind: WorkflowTriggerKind;
  enabled: boolean;
  config: Record<string, unknown>;
  temporalScheduleId?: string;
  /** 定时触发器：下次触发 / 最近一次触发时间（来自 Temporal schedule） */
  nextRunAt?: string;
  lastTriggeredAt?: string;
  /** 最近一次由该触发器拉起的运行（幂等键 trigger:<id>:*） */
  lastRunId?: string;
  lastRunStatus?: string;
  lastRunAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  /** 仅创建或轮换密钥时返回一次：Webhook 私钥（base64 PKCS#8），服务端只存公钥 */
  secret?: string;
  /** 仅创建时返回：Webhook 回调路径（`/api/workflow-hooks/<id>`） */
  webhookPath?: string;
}

export async function listWorkflowTriggers(
  workflowId?: string,
  signal?: AbortSignal,
): Promise<WorkflowTrigger[]> {
  const suffix = workflowId ? `?workflowId=${encodeURIComponent(workflowId)}` : '';
  const payload = await request<{ data: WorkflowTrigger[] }>(
    AGENT_URL,
    `/api/workflow-triggers${suffix}`,
    { signal },
  );
  return payload.data ?? [];
}

export async function createWorkflowTrigger(input: {
  workflowId: string;
  kind: WorkflowTriggerKind;
  config: Record<string, unknown>;
  enabled?: boolean;
}): Promise<WorkflowTrigger> {
  return unwrap<WorkflowTrigger>(
    await request(AGENT_URL, '/api/workflow-triggers', { method: 'POST', body: input }),
  );
}

export async function setWorkflowTriggerEnabled(
  id: string,
  enabled: boolean,
): Promise<WorkflowTrigger> {
  return unwrap<WorkflowTrigger>(
    await request(AGENT_URL, `/api/workflow-triggers/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, {
      method: 'POST',
    }),
  );
}

export async function rotateWorkflowTriggerSecret(id: string): Promise<WorkflowTrigger> {
  return unwrap<WorkflowTrigger>(
    await request(AGENT_URL, `/api/workflow-triggers/${encodeURIComponent(id)}/rotate-secret`, {
      method: 'POST',
    }),
  );
}

export async function fireWorkflowTrigger(
  id: string,
  input?: Record<string, unknown>,
): Promise<{ fired: boolean; triggerId: string; eventId: string; runId?: string; runStatus?: string }> {
  const payload = await request<{
    data: { fired: boolean; triggerId: string; eventId: string; runId?: string; runStatus?: string };
  }>(
    AGENT_URL,
    `/api/workflow-triggers/${encodeURIComponent(id)}/trigger`,
    { method: 'POST', body: input === undefined ? {} : { input } },
  );
  return payload.data;
}

export async function deleteWorkflowTrigger(id: string): Promise<void> {
  await request(AGENT_URL, `/api/workflow-triggers/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
