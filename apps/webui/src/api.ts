/**
 * 后端接口封装 —— 统一处理鉴权头、JSON 编解码与错误信息提取。
 *
 * 所有页面都只经由本模块访问后端，避免请求细节散落在组件里。
 */
import type {
  Approval,
  AuditEvent,
  AuthConfig,
  ExternalIdpEntry,
  ExternalIdpSettings,
  BudgetSummary,
  DevTokenResponse,
  GatewayTool,
  TraceRecord,
  VirtualModel,
  AgentModel,
  ModelConfigList,
  ManagedTenant,
  UserDirectoryEntry,
  ManagedUser,
  ManagedUserInput,
  ManagedUserMutation,
  ManagedUserUpdate,

  SkillDetail,
  SkillSummary,
} from './types';

import { ApiError, GATEWAY_URL, extractError, getToken, request, unwrap } from './api/http';
export * from './api/http';

/* ------------------------------------------------------------------ *
 * 登录（网关，免鉴权）
 * ------------------------------------------------------------------ */

export interface DevLoginInput {
  role: string;
  tenantId: string;
  deptId: string;
  sensitivity: string;
}

export async function devLogin(input: DevLoginInput, signal?: AbortSignal): Promise<DevTokenResponse> {
  return request<DevTokenResponse>(GATEWAY_URL, '/v1/auth/dev-token', {
    method: 'POST',
    auth: false,
    signal,
    body: {
      role: input.role,
      tenant_id: input.tenantId,
      dept_id: input.deptId,
      sensitivity: input.sensitivity,
    },
  });
}

/**
 * 读取网关下发的鉴权模式与 OIDC 授权配置。
 * 该端点公开（免鉴权）—— 控制台据此决定走统一登录还是开发态登录。
 */
export async function getAuthConfig(signal?: AbortSignal): Promise<AuthConfig> {
  return request<AuthConfig>(GATEWAY_URL, '/v1/auth/config', { auth: false, signal });
}

/* ------------------------------------------------------------------ *
 * 网关（端口 8080）
 * ------------------------------------------------------------------ */

// ── 技能（Skills）────────────────────────────────────────────────
// 管理面仅平台管理员（见 permissions.canManageSkills）；运行面 catalog 登录即可。

export interface SkillInput {
  name: string;
  description: string;
  bodyMd: string;
  scope?: 'platform' | 'tenant';
  allowedTools?: string[];
  /** 应用级绑定：空数组 = 所有应用可见；省略则（编辑时）保留原绑定。 */
  appIds?: string[];
}

export async function listSkills(
  params: { q?: string; scope?: string; status?: string; page?: number; pageSize?: number } = {},
  signal?: AbortSignal,
): Promise<{ data: SkillSummary[]; pagination: { page: number; pageSize: number; total: number; totalPages: number } }> {
  const query = new URLSearchParams();
  if (params.q) query.set('q', params.q);
  if (params.scope) query.set('scope', params.scope);
  if (params.status) query.set('status', params.status);
  if (params.page) query.set('page', String(params.page));
  if (params.pageSize) query.set('pageSize', String(params.pageSize));
  const suffix = query.toString() ? `?${query.toString()}` : '';
  return request<{ data: SkillSummary[]; pagination: { page: number; pageSize: number; total: number; totalPages: number } }>(
    GATEWAY_URL,
    `/v1/skills${suffix}`,
    { signal },
  );
}

export async function getSkill(id: string, signal?: AbortSignal): Promise<SkillDetail> {
  const payload = await request<{ data: SkillDetail }>(
    GATEWAY_URL,
    `/v1/skills/${encodeURIComponent(id)}`,
    { signal },
  );
  return payload.data;
}

export async function createSkill(input: SkillInput, signal?: AbortSignal): Promise<SkillSummary> {
  const payload = await request<{ data: SkillSummary }>(GATEWAY_URL, '/v1/skills', {
    method: 'POST', body: input, signal,
  });
  return payload.data;
}

export async function updateSkill(
  id: string,
  input: SkillInput,
  signal?: AbortSignal,
): Promise<SkillSummary> {
  const payload = await request<{ data: SkillSummary }>(
    GATEWAY_URL,
    `/v1/skills/${encodeURIComponent(id)}`,
    { method: 'PUT', body: input, signal },
  );
  return payload.data;
}

export async function publishSkill(id: string, signal?: AbortSignal): Promise<SkillSummary> {
  const payload = await request<{ data: SkillSummary }>(
    GATEWAY_URL,
    `/v1/skills/${encodeURIComponent(id)}/publish`,
    { method: 'POST', signal },
  );
  return payload.data;
}

export async function archiveSkill(id: string, signal?: AbortSignal): Promise<void> {
  await request(
    GATEWAY_URL,
    `/v1/skills/${encodeURIComponent(id)}/archive`,
    { method: 'POST', signal },
  );
}

export async function deleteSkill(id: string, signal?: AbortSignal): Promise<void> {
  await request(GATEWAY_URL, `/v1/skills/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

/** 技能目录（运行面）：模型看得到的清单。 */
/** 技能触发规则（管理面，仅平台管理员）。 */
export interface SkillTriggerView {
  id: string;
  skillId: string;
  keywords: string[];
  mode: 'body' | 'recommend';
  enabled: boolean;
  /** 命中统计：命中次数 / 最近一次命中时间（未命中过为 null）。 */
  hitCount: number;
  lastHitAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listSkillTriggers(signal?: AbortSignal): Promise<SkillTriggerView[]> {
  const payload = await request<{ data?: SkillTriggerView[] }>(
    GATEWAY_URL,
    '/v1/admin/skill-triggers',
    { signal },
  );
  return payload.data ?? [];
}

export async function createSkillTrigger(
  input: { skillId: string; keywords: string[]; mode: 'body' | 'recommend'; enabled?: boolean },
  signal?: AbortSignal,
): Promise<SkillTriggerView> {
  const payload = await request<{ data: SkillTriggerView }>(
    GATEWAY_URL,
    '/v1/admin/skill-triggers',
    { method: 'POST', body: input, signal },
  );
  return payload.data;
}

export async function updateSkillTrigger(
  id: string,
  input: { skillId: string; keywords: string[]; mode: 'body' | 'recommend'; enabled?: boolean },
  signal?: AbortSignal,
): Promise<SkillTriggerView> {
  const payload = await request<{ data: SkillTriggerView }>(
    GATEWAY_URL,
    `/v1/admin/skill-triggers/${encodeURIComponent(id)}`,
    { method: 'PUT', body: input, signal },
  );
  return payload.data;
}

export async function deleteSkillTrigger(id: string, signal?: AbortSignal): Promise<void> {
  await request(GATEWAY_URL, `/v1/admin/skill-triggers/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
}

export async function listSkillCatalog(
  appId?: string,
  signal?: AbortSignal,
): Promise<{ data: SkillSummary[]; prompt: string }> {
  // appId 透传给网关：应用级绑定的技能只在该应用下出现（不传 = 只看全局技能）
  const query = appId?.trim() ? `?appId=${encodeURIComponent(appId.trim())}` : '';
  return request<{ data: SkillSummary[]; prompt: string }>(GATEWAY_URL, `/v1/skills/catalog${query}`, { signal, cacheTtlMs: 3000 });
}

/** 当前租户启用中的应用（只读；控制台应用上下文选择用） */
export interface AppOption {
  id: string;
  name: string;
}

export async function listApps(signal?: AbortSignal): Promise<AppOption[]> {
  const payload = await request<{ data: AppOption[] }>(GATEWAY_URL, '/v1/apps', { signal });
  return payload.data;
}

export async function listModels(signal?: AbortSignal): Promise<VirtualModel[]> {
  return unwrap<VirtualModel[]>(await request(GATEWAY_URL, '/v1/models', { signal, cacheTtlMs: 3000 }));
}

export async function lookupUsers(ids: readonly string[], signal?: AbortSignal): Promise<UserDirectoryEntry[]> {
  const unique = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  const chunks: string[][] = [];
  for (let index = 0; index < unique.length; index += 100) chunks.push(unique.slice(index, index + 100));
  const pages = await Promise.all(chunks.map((chunk) => (
    request<{ data: UserDirectoryEntry[] }>(GATEWAY_URL, `/v1/users/lookup?ids=${encodeURIComponent(chunk.join(','))}`, { signal })
  )));
  return pages.flatMap((page) => page.data);
}

export async function listManagedUsers(signal?: AbortSignal): Promise<ManagedUser[]> {
  return unwrap<ManagedUser[]>(await request(GATEWAY_URL, '/v1/admin/users', { signal }));
}

export async function getExternalIdpSettings(signal?: AbortSignal): Promise<ExternalIdpSettings> {
  const payload = await request<{ data: ExternalIdpSettings }>(GATEWAY_URL, '/v1/admin/auth/external-idps', { signal });
  return payload.data;
}

export async function saveExternalIdpSettings(idps: ExternalIdpEntry[]): Promise<ExternalIdpSettings> {
  const payload = await request<{ data: ExternalIdpSettings }>(GATEWAY_URL, '/v1/admin/auth/external-idps', {
    method: 'PUT',
    body: { idps },
  });
  return payload.data;
}

export async function resetExternalIdpSettings(): Promise<ExternalIdpSettings> {
  const payload = await request<{ data: ExternalIdpSettings }>(GATEWAY_URL, '/v1/admin/auth/external-idps', {
    method: 'DELETE',
  });
  return payload.data;
}

export async function listManagedTenants(signal?: AbortSignal): Promise<ManagedTenant[]> {
  return unwrap<ManagedTenant[]>(await request(GATEWAY_URL, '/v1/admin/tenants', { signal }));
}

export async function createManagedUser(input: ManagedUserInput): Promise<ManagedUserMutation> {
  const payload = await request<{ data: ManagedUser; password: string }>(GATEWAY_URL, '/v1/admin/users', {
    method: 'POST', body: input,
  });
  return { user: payload.data, password: payload.password };
}

export async function updateManagedUser(id: string, input: ManagedUserUpdate): Promise<ManagedUserMutation> {
  const payload = await request<{ data: ManagedUser; sessionRevoked: boolean }>(GATEWAY_URL, `/v1/admin/users/${encodeURIComponent(id)}`, {
    method: 'PUT', body: input,
  });
  return { user: payload.data, sessionRevoked: payload.sessionRevoked };
}

export async function setManagedUserEnabled(id: string, enabled: boolean): Promise<ManagedUserMutation> {
  const payload = await request<{ data: ManagedUser; sessionRevoked: boolean }>(GATEWAY_URL, `/v1/admin/users/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: { enabled },
  });
  return { user: payload.data, sessionRevoked: payload.sessionRevoked };
}

export async function resetManagedUserPassword(id: string): Promise<{ password: string; sessionRevoked: boolean }> {
  return request(GATEWAY_URL, `/v1/admin/users/${encodeURIComponent(id)}/reset-password`, { method: 'POST' });
}

export async function deleteManagedUser(id: string): Promise<ManagedUser> {
  return unwrap<ManagedUser>(await request(GATEWAY_URL, `/v1/admin/users/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export async function listMcpTools(signal?: AbortSignal): Promise<GatewayTool[]> {
  return unwrap<GatewayTool[]>(await request(GATEWAY_URL, '/v1/mcp/tools', { signal }));
}

export interface ApprovalListPage {
  items: Approval[];
  hasNext: boolean;
  nextCursor?: string;
}

export async function listApprovalPage(
  status: 'pending' | 'approved' | 'executed' | 'rejected' | 'cancelled' | 'all' = 'pending',
  options: { limit?: number; cursor?: string; signal?: AbortSignal } = {},
): Promise<ApprovalListPage> {
  const query = new URLSearchParams({ limit: String(options.limit ?? 10) });
  if (status !== 'all') query.set('status', status);
  if (options.cursor) query.set('cursor', options.cursor);
  const payload = await request<{ data: Approval[]; hasNext?: boolean; nextCursor?: string | null }>(
    GATEWAY_URL, `/v1/admin/approvals?${query}`, { signal: options.signal },
  );
  return { items: payload.data, hasNext: payload.hasNext === true, nextCursor: payload.nextCursor ?? undefined };
}

export async function listApprovals(
  status: 'pending' | 'approved' | 'executed' | 'rejected' | 'cancelled' | 'all' = 'pending',
  signal?: AbortSignal,
): Promise<Approval[]> {
  const page = await listApprovalPage(status, { limit: 200, signal });
  return page.items;
}

/**
 * 补派具名审批人 —— 修「会签审批没有具名审批人」这种投不了票的单子。
 *
 * 写入后 worker 的下一次轮询就会拿到新指派，当前运行可以继续跑完。
 */
export async function assignApprovalUsers(
  id: string,
  usernames: string[],
  signal?: AbortSignal,
): Promise<Approval> {
  const payload = await request<{ data: Approval }>(
    GATEWAY_URL,
    `/v1/admin/approvals/${encodeURIComponent(id)}/assignees`,
    { method: 'PATCH', body: { usernames }, signal },
  );
  return payload.data;
}

export async function decideApproval(
  id: string,
  decision: 'approved' | 'rejected',
  signal?: AbortSignal,
  comment?: string,
): Promise<Approval> {
  const payload = await request<{ data: Approval }>(
    GATEWAY_URL,
    `/v1/admin/approvals/${encodeURIComponent(id)}/decide`,
    { method: 'POST', body: { decision, ...(comment ? { comment } : {}) }, signal },
  );
  return payload.data;
}

export async function fetchBudget(signal?: AbortSignal): Promise<BudgetSummary> {
  return request<BudgetSummary>(GATEWAY_URL, '/v1/admin/budget', { signal });
}

/** 应用（预算 / 限流 / 技能应用级绑定的载体）的管理面视图（含停用） */
export interface ManagedApp {
  id: string;
  tenantId: string;
  name: string;
  qpsLimit: number;
  perRequestTokenLimit: number;
  monthlyBudgetUsd: number;
  enabled: boolean;
}

export async function fetchManagedApps(signal?: AbortSignal): Promise<ManagedApp[]> {
  const payload = await request<{ data: ManagedApp[] }>(GATEWAY_URL, '/v1/admin/apps', { signal });
  return payload.data;
}

export async function createManagedApp(input: {
  id?: string;
  name: string;
  qpsLimit: number;
  perRequestTokenLimit: number;
  monthlyBudgetUsd: number;
  enabled: boolean;
}): Promise<ManagedApp> {
  const payload = await request<{ data: ManagedApp }>(GATEWAY_URL, '/v1/admin/apps', {
    method: 'POST',
    body: input,
  });
  return payload.data;
}

/** 删除应用（仅当无技能/触发器/运行/会话引用时成功；被引用返回 409 app_in_use） */
export async function deleteManagedApp(id: string): Promise<{ id: string; deleted: boolean }> {
  const payload = await request<{ data: { id: string; deleted: boolean } }>(
    GATEWAY_URL,
    `/v1/admin/apps/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return payload.data;
}

export async function updateManagedApp(
  id: string,
  input: {
    name: string;
    qpsLimit: number;
    perRequestTokenLimit: number;
    monthlyBudgetUsd: number;
    enabled: boolean;
  },
): Promise<ManagedApp> {
  const payload = await request<{ data: ManagedApp }>(GATEWAY_URL, `/v1/admin/apps/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
  return payload.data;
}

export async function fetchAudit(
  kind: 'llm' | 'tool' | 'admin' | 'all' = 'all',
  limit = 200,
  signal?: AbortSignal,
): Promise<AuditEvent[]> {
  const query = kind === 'all' ? `?limit=${limit}` : `?limit=${limit}&kind=${encodeURIComponent(kind)}`;
  return unwrap<AuditEvent[]>(await request(GATEWAY_URL, `/v1/admin/audit${query}`, { signal }));
}

/**
 * 审计查询条件 —— 与后端列表 / 导出接口一致。
 *
 * 不传即不过滤（后端语义）；`all` 表示该维度不限。
 */
export interface AuditQuery {
  kind?: 'llm' | 'tool' | 'admin' | 'auth' | 'library' | 'all';
  status?: 'ok' | 'error' | 'blocked' | 'all';
  userId?: string;
  tool?: string;
  model?: string;
  appId?: string;
  reason?: string;
  /** 时间下界（含），ISO 字符串 */
  from?: string;
  /** 时间上界（含），ISO 字符串 */
  to?: string;
  limit?: number;
  /** 游标 —— 上一页返回的 nextCursor */
  cursor?: string;
  /** 跨租户查询（仅平台管理员生效） */
  tenantId?: string;
}

/** 审计列表分页结果 */
export interface AuditPageResult {
  data: AuditEvent[];
  /** 下一页游标；null 表示没有下一页 */
  nextCursor: string | null;
}

/** trace 调用链还原结果（后端 GET /v1/admin/audit/:traceId） */
export interface AuditTrace {
  traceId: string;
  events: AuditEvent[];
  traces: TraceRecord[];
}

/** 审计查询串 —— 空值不拼进 URL（后端按「不传即不过滤」处理） */
function auditQueryString(query: AuditQuery): string {
  const params = new URLSearchParams();
  if (query.kind && query.kind !== 'all') params.set('kind', query.kind);
  if (query.status && query.status !== 'all') params.set('status', query.status);
  if (query.userId) params.set('user_id', query.userId);
  if (query.tool) params.set('tool', query.tool);
  if (query.model) params.set('model', query.model);
  if (query.appId) params.set('app_id', query.appId);
  if (query.reason) params.set('reason', query.reason);
  if (query.from) params.set('from', query.from);
  if (query.to) params.set('to', query.to);
  if (query.tenantId) params.set('tenant_id', query.tenantId);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * 审计列表（游标分页）。
 *
 * 后端返回 `{ data: [...], nextCursor }` —— data 仍是数组，旧调用方不受影响。
 */
export async function fetchAuditPage(
  query: AuditQuery = {},
  signal?: AbortSignal,
): Promise<AuditPageResult> {
  const payload = await request<{ data?: AuditEvent[]; nextCursor?: string | null }>(
    GATEWAY_URL,
    `/v1/admin/audit${auditQueryString(query)}`,
    { signal },
  );
  return {
    data: Array.isArray(payload?.data) ? payload.data : [],
    nextCursor: payload?.nextCursor ?? null,
  };
}

/** 按 trace 还原完整调用链（审计事件 + Trace 摘要） */
export async function fetchAuditTrace(traceId: string, signal?: AbortSignal): Promise<AuditTrace> {
  const payload = await request<AuditTrace>(
    GATEWAY_URL,
    `/v1/admin/audit/${encodeURIComponent(traceId)}`,
    { signal },
  );
  return {
    traceId: payload?.traceId ?? traceId,
    events: Array.isArray(payload?.events) ? payload.events : [],
    traces: Array.isArray(payload?.traces) ? payload.traces : [],
  };
}

/**
 * 导出审计 CSV。
 *
 * 走 fetch 而非 <a download>：管理接口要带 Authorization 头，普通链接带不了。
 * 后端已加 UTF-8 BOM，Excel 双击打开不乱码。
 */
async function downloadCsv(path: string, filenamePrefix: string, signal?: AbortSignal): Promise<void> {
  const headers = new Headers({ Accept: 'text/csv' });
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  let response: Response;
  try {
    response = await fetch(`${GATEWAY_URL}${path}`, { headers, signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('网络请求失败，请确认网关服务已启动', 0);
  }

  if (!response.ok) {
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      /* 非 JSON 错误体，按纯文本处理 */
    }
    const { message, code } = extractError(payload, response.status);
    throw new ApiError(message, response.status, code);
  }

  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filenamePrefix}-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function downloadAuditCsv(query: AuditQuery = {}, signal?: AbortSignal): Promise<void> {
  await downloadCsv(`/v1/admin/audit/export${auditQueryString(query)}`, 'audit', signal);
}

/** 导出 Trace 列表 CSV（默认最近 1000 条，与列表接口上限一致）。 */
export async function downloadTracesCsv(signal?: AbortSignal): Promise<void> {
  await downloadCsv('/v1/admin/traces/export', 'traces', signal);
}

/** 导出审批列表 CSV（按当前状态筛选，权限与列表一致）。 */
export async function downloadApprovalsCsv(
  status: 'pending' | 'approved' | 'executed' | 'rejected' | 'cancelled' | 'all' = 'pending',
  signal?: AbortSignal,
): Promise<void> {
  const query = status === 'all' ? '' : `?status=${encodeURIComponent(status)}`;
  await downloadCsv(`/v1/admin/approvals/export${query}`, 'approvals', signal);
}

export interface TracePageQuery {
  limit?: number;
  cursor?: string;
}

export interface TracePageResult {
  data: TraceRecord[];
  /** 下一页游标；null 表示没有下一页 */
  nextCursor: string | null;
}

/** Trace 列表（游标分页，按 ts DESC, trace_id DESC 稳定翻页）。 */
export async function fetchTracePage(
  query: TracePageQuery = {},
  signal?: AbortSignal,
): Promise<TracePageResult> {
  const params = new URLSearchParams();
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  const suffix = params.toString();
  const payload = await request<{ data?: TraceRecord[]; nextCursor?: string | null }>(
    GATEWAY_URL,
    `/v1/admin/traces${suffix ? `?${suffix}` : ''}`,
    { signal },
  );
  return {
    data: Array.isArray(payload?.data) ? payload.data : [],
    nextCursor: typeof payload?.nextCursor === 'string' && payload.nextCursor ? payload.nextCursor : null,
  };
}

export async function fetchTraces(signal?: AbortSignal): Promise<TraceRecord[]> {
  return (await fetchTracePage({}, signal)).data;
}

export async function listModelConfigs(signal?: AbortSignal): Promise<ModelConfigList> {
  return request<ModelConfigList>(GATEWAY_URL, '/v1/admin/models', { signal });
}

export async function createModelConfig(model: AgentModel, signal?: AbortSignal): Promise<AgentModel> {
  const payload = await request<{ data: AgentModel }>(GATEWAY_URL, '/v1/admin/models', {
    method: 'POST', body: model, signal,
  });
  return payload.data;
}

export async function updateModelConfig(model: AgentModel, signal?: AbortSignal): Promise<AgentModel> {
  const payload = await request<{ data: AgentModel }>(
    GATEWAY_URL,
    `/v1/admin/models/${encodeURIComponent(model.name)}`,
    { method: 'PUT', body: model, signal },
  );
  return payload.data;
}

export async function setModelEnabled(name: string, enabled: boolean, signal?: AbortSignal): Promise<AgentModel> {
  const payload = await request<{ data: AgentModel }>(
    GATEWAY_URL,
    `/v1/admin/models/${encodeURIComponent(name)}`,
    { method: 'PATCH', body: { enabled }, signal },
  );
  return payload.data;
}

export async function deleteModelConfig(name: string, signal?: AbortSignal): Promise<void> {
  await request(GATEWAY_URL, `/v1/admin/models/${encodeURIComponent(name)}`, { method: 'DELETE', signal });
}

export * from './api/knowledge';
export * from './api/providers';
export * from './api/agent';
