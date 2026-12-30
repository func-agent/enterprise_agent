/**
 * 后端接口封装 —— 统一处理鉴权头、JSON 编解码与错误信息提取。
 *
 * 所有页面都只经由本模块访问后端，避免请求细节散落在组件里。
 */
import type {
  AgentMessage,
  AgentToolSpec,
  Approval,
  AuditEvent,
  AuthConfig,
  ExternalIdpEntry,
  ExternalIdpSettings,
  BudgetSummary,
  ChatResponse,
  DevTokenResponse,
  GatewayTool,
  McpServerHealth,
  SessionSummary,
  TraceRecord,
  VirtualModel,
  AgentModel,
  KnowledgeDoc,
  KnowledgeDocVersionDetail,
  KnowledgeDocVersionSummary,
  KnowledgeSearchResult,
  KnowledgeSummary,
  KnowledgeWriteTicket,
  ProviderCredential,
  ModelConfigList,
  ProviderDefinitionInput,
  ProviderOption,
  ProviderTestResult,
  ManagedTenant,
  UserDirectoryEntry,
  ManagedUser,
  ManagedUserInput,
  ManagedUserMutation,
  ManagedUserUpdate,

  SkillDetail,
  SkillSummary,
} from './types';

/** 读取构建期环境变量，缺省时回落到本地默认端口 */
function readEnv(key: string, fallback: string): string {
  const raw: unknown = import.meta.env[key];
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  return fallback;
}

/**
 * 后端地址 —— 默认走**同源相对路径**（空串），由前置层（本地 vite preview 的
 * proxy / 生产 Nginx / Envoy）反代到网关与 Agent 内核。
 *
 * 为什么不用绝对地址：绝对地址在构建时写死，一旦控制台经公网 IP 访问，
 * 浏览器就会去连「用户自己电脑的 127.0.0.1:8080」而失败。同源相对路径
 * 天然跟随用户实际访问的入口，无需按部署形态重编译。
 *
 * 需要直连时仍可用 VITE_GATEWAY_URL / VITE_AGENT_URL 显式覆盖。
 */
export const GATEWAY_URL = readEnv('VITE_GATEWAY_URL', '');
export const AGENT_URL = readEnv('VITE_AGENT_URL', '');

const TOKEN_KEY = 'eap.token';
const IDENTITY_KEY = 'eap.identity';
const EXPIRES_KEY = 'eap.token.expires';
/** id_token —— RP-initiated 登出时作为 id_token_hint 传给 Keycloak */
const ID_TOKEN_KEY = 'eap.id_token';
const REFRESH_TOKEN_KEY = 'eap.refresh_token';

/** 后端错误码 → 中文提示 */
const CODE_TEXT: Record<string, string> = {
  forbidden: '需要管理员权限',
  unauthorized: '身份凭证无效或已过期，请重新登录',
  not_found: '请求的资源不存在',
  internal_error: '服务内部错误',
  bad_request: '请求参数不合法',
  identity_attributes_unconfirmed: '身份属性缺失或无效，当前为受限只读状态',
  search_failed: '检索失败',
};

/** 统一错误类型：携带 HTTP 状态码，便于上层区分 403 / 401 / 网络故障 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }

  /** 是否为权限不足（网关管理接口对非管理员返回 403） */
  get isForbidden(): boolean {
    return this.status === 403;
  }
}

/* ------------------------------------------------------------------ *
 * 本地身份存储
 * ------------------------------------------------------------------ */

export function getToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getStoredIdentity(): string | null {
  try {
    return window.localStorage.getItem(IDENTITY_KEY);
  } catch {
    return null;
  }
}

/** 保存令牌与身份；expiresIn 为秒 */
export function persistAuth(token: string, identityJson: string, expiresIn: number): void {
  try {
    window.localStorage.setItem(TOKEN_KEY, token);
    window.localStorage.setItem(IDENTITY_KEY, identityJson);
    window.localStorage.setItem(EXPIRES_KEY, String(Date.now() + expiresIn * 1000));
  } catch {
    /* 隐私模式下 localStorage 不可用，忽略即可（本次会话内仍可用） */
  }
}

/** 单独保存 id_token（登出时用） */
export function persistIdToken(idToken: string): void {
  try {
    window.localStorage.setItem(ID_TOKEN_KEY, idToken);
  } catch {
    /* ignore */
  }
}

export function getIdToken(): string | null {
  try {
    return window.localStorage.getItem(ID_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function persistRefreshToken(refreshToken: string): void {
  try {
    window.localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
  } catch {
    /* ignore */
  }
}

export function getRefreshToken(): string | null {
  try {
    return window.localStorage.getItem(REFRESH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getTokenExpiresAt(): number | null {
  try {
    const value = Number(window.localStorage.getItem(EXPIRES_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function clearAuth(): void {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
    window.localStorage.removeItem(IDENTITY_KEY);
    window.localStorage.removeItem(EXPIRES_KEY);
    window.localStorage.removeItem(ID_TOKEN_KEY);
    window.localStorage.removeItem(REFRESH_TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

/** 令牌是否已过期（缺失视为未登录） */
export function isTokenExpired(): boolean {
  try {
    const raw = window.localStorage.getItem(EXPIRES_KEY);
    if (!raw) return true;
    const expiresAt = Number(raw);
    return Number.isFinite(expiresAt) && Date.now() > expiresAt;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 请求内核
 * ------------------------------------------------------------------ */

/**
 * 把服务端返回的 `detail` 明细展开进错误信息。
 *
 * 工作流定义校验失败时，服务端返回 `{ error, message, detail: [{ code, message }] }`，
 * 只取 `message` 会丢掉「哪个节点、哪个字段不合法」——
 * 那是用户真正需要的信息，所以逐条拼进同一条消息（ErrorNotice 按行渲染）。
 */
function appendDetails(message: string, detail: unknown): string {
  if (!Array.isArray(detail) || detail.length === 0) return message;
  const lines: string[] = [];
  for (const item of detail) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.message === 'string' ? rec.message : '';
    if (!text) continue;
    const where = typeof rec.nodeId === 'string' && rec.nodeId ? `${rec.nodeId} · ` : '';
    lines.push(`${where}${text}`);
  }
  if (lines.length === 0) return message;
  return `${message}\n${lines.join('\n')}`;
}

function extractError(payload: unknown, status: number): { message: string; code?: string } {
  if (typeof payload === 'string' && payload.trim()) {
    const text = payload.trim();
    // 非 JSON 正文（nginx 413/502 的 HTML 错误页、纯文本）不整段塞进 toast：
    // 看起来像标记语言或超长时只给状态码文案。
    const looksLikeMarkup = /^<(!doctype|html|head|body)\b/i.test(text) || text.startsWith('<!');
    if (looksLikeMarkup || text.length > 300) {
      return { message: `请求失败（HTTP ${status}）` };
    }
    return { message: text };
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const err = rec.error;
    if (typeof err === 'string' && err) {
      const text = CODE_TEXT[err] ?? (typeof rec.message === 'string' ? rec.message : err);
      return { message: appendDetails(text, rec.detail), code: err };
    }
    if (err && typeof err === 'object') {
      const inner = err as Record<string, unknown>;
      const type = typeof inner.type === 'string' ? inner.type : undefined;
      const message =
        typeof inner.message === 'string' ? inner.message : type ? CODE_TEXT[type] ?? type : undefined;
      if (message) return { message: appendDetails(message, rec.detail), code: type };
    }
    if (typeof rec.message === 'string') return { message: appendDetails(rec.message, rec.detail) };
  }
  return { message: `请求失败（HTTP ${status}）` };
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  /** 是否附带 Authorization 头（登录接口不需要） */
  auth?: boolean;
}

/**
 * 统一请求入口 —— 对外导出以便工作流模块复用同一套鉴权与错误处理，
 * 避免每个模块各写一份 fetch 包装（鉴权头、错误码提取就会分叉）。
 */
export async function request<T>(base: string, path: string, options: RequestOptions = {}): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (options.auth !== false) {
    const token = getToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }

  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('网络请求失败，请确认网关与 Agent 服务已启动', 0);
  }

  const text = await response.text();
  let payload: unknown;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }

  if (!response.ok) {
    const { message, code } = extractError(payload, response.status);
    throw new ApiError(message, response.status, code);
  }
  return payload as T;
}

export async function requestRaw<T>(
  base: string,
  path: string,
  options: Omit<RequestOptions, 'body'> & { body?: BodyInit; responseType?: 'json' | 'blob' } = {},
): Promise<T> {
  const headers = new Headers({ Accept: options.responseType === 'blob' ? '*/*' : 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/octet-stream');
  if (options.auth !== false) {
    const token = getToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body,
      signal: options.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError('网络请求失败，请确认网关与 Agent 服务已启动', 0);
  }
  if (!response.ok) {
    const text = await response.text();
    let payload: unknown = text;
    try {
      payload = JSON.parse(text);
    } catch {
      // Keep the plain-text response for the shared error mapper.
    }
    const { message, code } = extractError(payload, response.status);
    throw new ApiError(message, response.status, code);
  }
  if (options.responseType === 'blob') return await response.blob() as T;
  return await response.json() as T;
}

/** 解包 `{ data: [...] }` 包装 */
/** 取响应体里的 `data` 字段；没有就原样返回。 */
export function unwrap<T>(payload: unknown): T {
  if (payload && typeof payload === 'object' && 'data' in (payload as Record<string, unknown>)) {
    return (payload as { data: T }).data;
  }
  return payload as T;
}

/** 把任意异常转换为可展示的中文提示 */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return '未知错误';
}

/** 是否为用户主动取消的请求 */
export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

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
  return request<{ data: SkillSummary[]; prompt: string }>(GATEWAY_URL, `/v1/skills/catalog${query}`, { signal });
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
  return unwrap<VirtualModel[]>(await request(GATEWAY_URL, '/v1/models', { signal }));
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
export async function downloadAuditCsv(query: AuditQuery = {}, signal?: AbortSignal): Promise<void> {
  const headers = new Headers({ Accept: 'text/csv' });
  const token = getToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  let response: Response;
  try {
    response = await fetch(`${GATEWAY_URL}/v1/admin/audit/export${auditQueryString(query)}`, {
      headers,
      signal,
    });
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
  link.download = `audit-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export async function fetchTraces(signal?: AbortSignal): Promise<TraceRecord[]> {
  return unwrap<TraceRecord[]>(await request(GATEWAY_URL, '/v1/admin/traces', { signal }));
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

/* ------------------------------------------------------------------ *
 * 厂商凭证（商业大模型 key）
 * ------------------------------------------------------------------ */

/** 凭证列表 + 主密钥是否已配置 */
export interface ProviderCredentialList {
  data: ProviderCredential[];
  masterKeyConfigured: boolean;
}

/**
 * 读取厂商凭证视图。
 *
 * 只返回掩码与来源，**永不返回明文**。
 */
export async function listProviderCredentials(signal?: AbortSignal): Promise<ProviderCredentialList> {
  return request<ProviderCredentialList>(GATEWAY_URL, '/v1/admin/providers', { signal });
}

/** 写入厂商凭证（管理员）。写入后网关立即生效，无需重启。 */
export async function setProviderCredential(
  provider: string,
  apiKey: string,
  account = 'default',
  signal?: AbortSignal,
): Promise<ProviderCredential> {
  const payload = await request<{ data: ProviderCredential }>(
    GATEWAY_URL,
    `/v1/admin/providers/${encodeURIComponent(provider)}`,
    { method: 'PUT', body: { apiKey, account }, signal },
  );
  return payload.data;
}

/** 删除厂商凭证（管理员）。删除后回落到环境变量 / OAuth 凭证文件。 */
export async function deleteProviderCredential(
  provider: string,
  account = 'default',
  signal?: AbortSignal,
): Promise<ProviderCredential> {
  const payload = await request<{ data: ProviderCredential }>(
    GATEWAY_URL,
    `/v1/admin/providers/${encodeURIComponent(provider)}?account=${encodeURIComponent(account)}`,
    { method: 'DELETE', signal },
  );
  return payload.data;
}

export async function createProviderDefinition(input: ProviderDefinitionInput): Promise<ProviderOption> {
  const payload = await request<{ data: ProviderOption }>(GATEWAY_URL, '/v1/admin/provider-definitions', { method: 'POST', body: input });
  return payload.data;
}

export async function updateProviderDefinition(name: string, input: ProviderDefinitionInput): Promise<ProviderOption> {
  const payload = await request<{ data: ProviderOption }>(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}`, { method: 'PUT', body: input });
  return payload.data;
}

export async function setProviderEnabled(name: string, enabled: boolean): Promise<ProviderOption> {
  const payload = await request<{ data: ProviderOption }>(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}`, { method: 'PATCH', body: { enabled } });
  return payload.data;
}

export async function deleteProviderDefinition(name: string): Promise<void> {
  await request(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

export async function testProviderConnection(name: string, account = 'default'): Promise<ProviderTestResult> {
  const payload = await request<{ data: ProviderTestResult }>(GATEWAY_URL, `/v1/admin/provider-definitions/${encodeURIComponent(name)}/test`, { method: 'POST', body: { account } });
  return payload.data;
}

export async function fetchMcpHealth(signal?: AbortSignal): Promise<McpServerHealth[]> {
  const payload = await request<{ servers: McpServerHealth[] }>(GATEWAY_URL, '/v1/mcp/health', { signal });
  return payload.servers ?? [];
}

/* ------------------------------------------------------------------ *
 * 知识库
 * ------------------------------------------------------------------ */

/** 知识库文档列表（按当前身份的部门与密级过滤） */
export interface KnowledgeListPage {
  data: KnowledgeSummary[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
}

export async function listKnowledgeDocs(
  filter: {
    deptId?: string;
    sensitivity?: string;
    q?: string;
    effectiveAfter?: string;
    effectiveBefore?: string;
    sort?: 'updatedAt' | 'effectiveDate' | 'title';
    order?: 'asc' | 'desc';
    page?: number;
    pageSize?: number;
  } = {},
  signal?: AbortSignal,
): Promise<KnowledgeListPage> {
  const query = new URLSearchParams();
  if (filter.deptId) query.set('dept_id', filter.deptId);
  if (filter.sensitivity) query.set('sensitivity', filter.sensitivity);
  if (filter.q) query.set('q', filter.q);
  if (filter.effectiveAfter) query.set('effectiveAfter', filter.effectiveAfter);
  if (filter.effectiveBefore) query.set('effectiveBefore', filter.effectiveBefore);
  if (filter.sort) query.set('sort', filter.sort);
  if (filter.order) query.set('order', filter.order);
  query.set('page', String(filter.page ?? 1));
  query.set('pageSize', String(filter.pageSize ?? 50));
  return request<KnowledgeListPage>(GATEWAY_URL, `/v1/knowledge/docs?${query.toString()}`, { signal });
}

/** 知识库文档详情（includeChunks=true 时一并取父块，PDF 详情按节/页预览用） */
export async function getKnowledgeDoc(
  id: string,
  options: { includeChunks?: boolean; signal?: AbortSignal } = {},
): Promise<KnowledgeDoc> {
  const query = options.includeChunks ? '?chunks=1' : '';
  const payload = await request<{ data: KnowledgeDoc }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}${query}`,
    { signal: options.signal },
  );
  return payload.data;
}

/** 列出知识库文档的历史版本（覆盖写入前的快照） */
export async function listKnowledgeDocVersions(id: string, signal?: AbortSignal): Promise<KnowledgeDocVersionSummary[]> {
  const payload = await request<{ data: KnowledgeDocVersionSummary[] }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/versions`,
    { signal },
  );
  return payload.data;
}

/** 取某个历史版本的内容快照（用于版本对比） */
export async function getKnowledgeDocVersion(
  id: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<KnowledgeDocVersionDetail> {
  const payload = await request<{ data: KnowledgeDocVersionDetail }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}`,
    { signal },
  );
  return payload.data;
}

/** 回滚知识库文档到历史版本（审批制：返回审批单，通过后才生效） */
export async function restoreKnowledgeDocVersion(
  id: string,
  versionId: string,
  signal?: AbortSignal,
): Promise<KnowledgeWriteTicket> {
  const payload = await request<{ data: KnowledgeWriteTicket }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}/restore`,
    { method: 'POST', signal },
  );
  return payload.data;
}

/** 批量重索引知识库文档（内部索引刷新，不走审批；返回逐篇结果） */
export async function batchReindexKnowledgeDocs(
  ids: string[],
  signal?: AbortSignal,
): Promise<{ total: number; reindexed: number; failed: number; results: Array<{ id: string; ok: boolean; error?: string }> }> {
  const payload = await request<{
    data: { total: number; reindexed: number; failed: number; results: Array<{ id: string; ok: boolean; error?: string }> };
  }>(GATEWAY_URL, '/v1/knowledge/batch/reindex', { method: 'POST', body: { ids }, signal });
  return payload.data;
}

/** 取原 PDF 二进制（权限同详情；用于详情页「查看原 PDF」） */
export async function getKnowledgePdfBlob(id: string, signal?: AbortSignal): Promise<Blob> {
  return requestRaw<Blob>(GATEWAY_URL, `/v1/knowledge/docs/${encodeURIComponent(id)}/pdf`, {
    responseType: 'blob',
    signal,
  });
}

/** 取原件二进制（PDF / Word / Excel / PPT；网关以 attachment + nosniff 返回） */
export async function getKnowledgeSourceBlob(id: string, signal?: AbortSignal): Promise<Blob> {
  return requestRaw<Blob>(GATEWAY_URL, `/v1/knowledge/docs/${encodeURIComponent(id)}/source`, {
    responseType: 'blob',
    signal,
  });
}

/** 取某页原图 PNG（权限同详情；用于详情页按页查看原图） */
export async function getKnowledgePageImageBlob(
  id: string,
  pageNo: number,
  signal?: AbortSignal,
): Promise<Blob> {
  return requestRaw<Blob>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}/pages/${pageNo}`,
    { responseType: 'blob', signal },
  );
}

/** 解析型文档上传摘要（PDF / Office 上传接口返回） */
export interface KnowledgePdfUploadTicket extends KnowledgeWriteTicket {
  stagingId: string;
  docId: string;
  pageCount: number;
  chunkCount: number;
  charCount: number;
  parseQuality: 'ok' | 'low';
  warnings: string[];
  sourceType?: 'pdf' | 'docx' | 'xlsx' | 'pptx';
}

/** 解析型文档上传元信息 */
export interface KnowledgeParsedUploadMeta {
  name: string;
  title: string;
  deptId: string;
  sensitivity: string;
  /** 文档版本（可选，如 v2.1 / 2026修订版） */
  docVersion?: string;
  /** 生效日期（可选，YYYY-MM-DD；检索时可据此过滤） */
  effectiveDate?: string;
  /** 上传进度回调（0–100，XMLHttpRequest.upload.onprogress） */
  onProgress?: (percent: number) => void;
}

/** 上传二进制并回报进度/支持取消（XHR 才能拿到 upload.onprogress）。 */
function uploadRawWithProgress<T>(
  path: string,
  body: BodyInit,
  options: { onProgress?: (percent: number) => void; signal?: AbortSignal } = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${GATEWAY_URL}${path}`);
    xhr.setRequestHeader('Accept', 'application/json');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    const onAbort = (): void => xhr.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    const cleanup = (): void => options.signal?.removeEventListener('abort', onAbort);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && options.onProgress) {
        options.onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new ApiError('网络请求失败，请确认网关与 Agent 服务已启动', 0));
    };
    xhr.onabort = () => {
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    xhr.onload = () => {
      cleanup();
      let payload: unknown = xhr.responseText;
      if (xhr.responseText) {
        try {
          payload = JSON.parse(xhr.responseText);
        } catch {
          // keep plain text
        }
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        const { message, code } = extractError(payload, xhr.status);
        reject(new ApiError(message, xhr.status, code));
        return;
      }
      resolve(payload as T);
    };
    xhr.send(body as XMLHttpRequestBodyInit | null);
  });
}

async function uploadKnowledgeParsed(
  endpoint: 'pdf' | 'office',
  file: File,
  meta: KnowledgeParsedUploadMeta,
  signal?: AbortSignal,
): Promise<KnowledgePdfUploadTicket> {
  const query = new URLSearchParams({
    name: meta.name,
    title: meta.title,
    deptId: meta.deptId,
    sensitivity: meta.sensitivity,
  });
  if (meta.docVersion?.trim()) query.set('docVersion', meta.docVersion.trim());
  if (meta.effectiveDate?.trim()) query.set('effectiveDate', meta.effectiveDate.trim());
  const payload = await uploadRawWithProgress<{ data: KnowledgePdfUploadTicket }>(
    `/v1/knowledge/${endpoint}?${query.toString()}`,
    file,
    { onProgress: meta.onProgress, signal },
  );
  return payload.data;
}

/**
 * 上传 PDF 到知识库（octet-stream + query 元信息；提交后生成审批单）。
 * 解析失败由网关返回明确错误码（如 pdf_no_text_layer / pdf_encrypted），错误信息为中文。
 */
export async function uploadKnowledgePdf(
  file: File,
  meta: KnowledgeParsedUploadMeta,
  signal?: AbortSignal,
): Promise<KnowledgePdfUploadTicket> {
  return uploadKnowledgeParsed('pdf', file, meta, signal);
}

/**
 * 上传 Word（.docx）/ Excel（.xlsx）/ PPT（.pptx）到知识库（复用 PDF 解析与审批链路）。
 * 解析失败错误码如 office_encrypted / office_legacy_format / office_no_text，错误信息为中文。
 */
export async function uploadKnowledgeOffice(
  file: File,
  meta: KnowledgeParsedUploadMeta,
  signal?: AbortSignal,
): Promise<KnowledgePdfUploadTicket> {
  return uploadKnowledgeParsed('office', file, meta, signal);
}

/** 检索测试 —— 走与 Agent 完全相同的知识检索链路（Infinity 向量 + 全文召回） */
export async function searchKnowledge(
  query: string,
  topK = 5,
  options: { effectiveAfter?: string; effectiveBefore?: string; signal?: AbortSignal } = {},
): Promise<KnowledgeSearchResult> {
  const body: Record<string, unknown> = { query, topK };
  if (options.effectiveAfter?.trim()) body.effectiveAfter = options.effectiveAfter.trim();
  if (options.effectiveBefore?.trim()) body.effectiveBefore = options.effectiveBefore.trim();
  const payload = await request<{ data: KnowledgeSearchResult }>(GATEWAY_URL, '/v1/knowledge/search', {
    method: 'POST',
    body,
    signal: options.signal,
  });
  return payload.data;
}

/**
 * 新增 / 更新知识库文档。
 *
 * 注意：写操作**不直接落库** —— 网关只生成审批单（HTTP 202），
 * 需由另一位有审批权限的人在「审批中心」通过后才真正生效。
 */
export async function createKnowledgeDoc(
  input: { id?: string; title: string; content: string; deptId: string; sensitivity: string },
  signal?: AbortSignal,
): Promise<KnowledgeWriteTicket> {
  const payload = await request<{ data: KnowledgeWriteTicket }>(GATEWAY_URL, '/v1/knowledge/docs', {
    method: 'POST',
    body: input,
    signal,
  });
  return payload.data;
}

/** 删除知识库文档（同为审批制：返回审批单，审批通过后才真正删除） */
export async function deleteKnowledgeDoc(id: string, signal?: AbortSignal): Promise<KnowledgeWriteTicket> {
  const payload = await request<{ data: KnowledgeWriteTicket }>(
    GATEWAY_URL,
    `/v1/knowledge/docs/${encodeURIComponent(id)}`,
    { method: 'DELETE', signal },
  );
  return payload.data;
}

/* ------------------------------------------------------------------ *
 * Agent（端口 8090）
 * ------------------------------------------------------------------ */

export async function listSessions(signal?: AbortSignal): Promise<SessionSummary[]> {
  return unwrap<SessionSummary[]>(await request(AGENT_URL, '/api/sessions', { signal }));
}

export async function listMessages(sessionId: string, signal?: AbortSignal): Promise<AgentMessage[]> {
  return unwrap<AgentMessage[]>(
    await request(AGENT_URL, `/api/sessions/${encodeURIComponent(sessionId)}/messages`, { signal }),
  );
}

/**
 * 读取会话的**常驻技能**（本会话每轮都自动带正文）。
 */
export async function getSessionSkillIds(sessionId: string, signal?: AbortSignal): Promise<string[]> {
  const payload = await request<{ data?: { skillIds?: string[] } }>(
    AGENT_URL,
    `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
    { signal },
  );
  return payload.data?.skillIds ?? [];
}

/** 改会话的常驻技能（钉住 / 取消钉住）。 */
export async function setSessionSkillIds(
  sessionId: string,
  skillIds: string[],
  signal?: AbortSignal,
): Promise<string[]> {
  const payload = await request<{ data?: { skillIds?: string[] } }>(
    AGENT_URL,
    `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
    { method: 'PATCH', body: { skillIds }, signal },
  );
  return payload.data?.skillIds ?? [];
}

export async function deleteSession(sessionId: string, signal?: AbortSignal): Promise<void> {
  await request<void>(AGENT_URL, `/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', signal });
}

export async function listAgentTools(signal?: AbortSignal): Promise<AgentToolSpec[]> {
  return unwrap<AgentToolSpec[]>(await request(AGENT_URL, '/api/tools', { signal }));
}

export interface ChatInput {
  message: string;
  sessionId?: string;
  appId?: string;
  model?: string;
}

/**
 * 发起一次对话。
 *
 * 注意：后端 agent-core 读取的是 `sessionId` / `appId`（驼峰），
 * 而网关 OpenAI 兼容层读取 `session_id` / `app_id`（下划线）。
 * 此处同时下发两种写法，兼容两端实现。
 */
export async function chat(input: ChatInput, signal?: AbortSignal): Promise<ChatResponse> {
  const body: Record<string, unknown> = { message: input.message };
  if (input.sessionId) {
    body.sessionId = input.sessionId;
    body.session_id = input.sessionId;
  }
  if (input.appId) {
    body.appId = input.appId;
    body.app_id = input.appId;
  }
  if (input.model) body.model = input.model;

  return request<ChatResponse>(AGENT_URL, '/api/chat', { method: 'POST', body, signal });
}

/* ===== 对象存储孤儿巡检（平台管理员） ===== */

export interface StorageOrphanScan {
  prefix: string;
  objectTotal: number;
  referencedObjectCount: number;
  orphanCount: number;
  orphans: string[];
  truncated: boolean;
  ignoredPrefixes: string[];
}

export interface StorageOrphanPurgeResult {
  dryRun: boolean;
  matchedCount: number;
  deleted: number;
  remaining?: number;
  wouldDelete?: string[];
  deletedKeys?: string[];
  skipped?: string[];
}

export async function fetchStorageOrphans(prefix?: string, signal?: AbortSignal): Promise<StorageOrphanScan> {
  const query = prefix ? `?prefix=${encodeURIComponent(prefix)}` : '';
  const payload = await request<{ data: StorageOrphanScan }>(
    GATEWAY_URL,
    `/v1/admin/storage/orphans${query}`,
    { signal },
  );
  return payload.data;
}

export async function purgeStorageOrphans(
  input: { keys?: string[]; prefix?: string; confirm?: boolean } = {},
): Promise<StorageOrphanPurgeResult> {
  const payload = await request<{ data: StorageOrphanPurgeResult }>(
    GATEWAY_URL,
    '/v1/admin/storage/orphans/purge',
    { method: 'POST', body: input },
  );
  return payload.data;
}


/* ===== 后台维护状态（回收站保留期 / 孤儿自动 GC） ===== */

export type OrphanGcMode = 'off' | 'observe' | 'apply';

export interface MaintenanceStatusSnapshot {
  trash: {
    retentionDays: number;
    configRetentionDays: number;
    overrideRetentionDays?: number;
    lastRun?: {
      at: string; retentionDays: number; purged: number; objectsDeleted: number;
      skipped: number; batches: number; cutoff?: string;
    };
  };
  orphanGc: {
    mode: OrphanGcMode;
    configMode: OrphanGcMode;
    overrideMode?: OrphanGcMode;
    intervalMs: number;
    allowPrefixes: string[];
    minAgeMs: number;
    maxDeletePerRun: number;
    maxDeletePerTenant: number;
    tenantAllowlist: string[];
    alertThreshold: number;
    lastRun?: {
      at: string; mode: OrphanGcMode; objectTotal: number; referenced: number;
      orphanCount: number; eligibleCount: number; deletedCount: number; alert: boolean;
      skipped: Record<string, number>;
    };
  };
}

export interface MaintenanceSettingsUpdate {
  orphanGcMode?: OrphanGcMode | null;
  trashRetentionDays?: number | null;
}

export interface OrphanGcRunResult {
  enabled: boolean;
  mode: OrphanGcMode;
  objectTotal: number;
  referenced: number;
  orphanCount: number;
  eligibleCount: number;
  deletedCount: number;
  deletedKeys: string[];
  alert: boolean;
  sample: string[];
  skipped: Record<string, number>;
}

export async function fetchStorageMaintenance(signal?: AbortSignal): Promise<MaintenanceStatusSnapshot> {
  const payload = await request<{ data: MaintenanceStatusSnapshot }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance',
    { signal },
  );
  return payload.data;
}

/** 修改存储维护开关（二次确认由调用方对话框承担，请求固定携带 confirm: true）。 */
export async function updateStorageMaintenanceSettings(
  update: MaintenanceSettingsUpdate,
): Promise<MaintenanceStatusSnapshot> {
  const payload = await request<{ data: MaintenanceStatusSnapshot }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance/settings',
    { method: 'PUT', body: { ...update, confirm: true } },
  );
  return payload.data;
}

/** 清除控制台覆盖值，回落到环境变量/默认配置。 */
export async function resetStorageMaintenanceSettings(): Promise<MaintenanceStatusSnapshot> {
  const payload = await request<{ data: MaintenanceStatusSnapshot }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance/settings',
    { method: 'DELETE', body: { confirm: true } },
  );
  return payload.data;
}

/** 立即按当前生效模式运行一次孤儿 GC（apply 模式由调用方二次确认后传 confirm: true）。 */
export async function runStorageOrphanGc(confirm = false): Promise<OrphanGcRunResult> {
  const payload = await request<{ data: OrphanGcRunResult }>(
    GATEWAY_URL,
    '/v1/admin/storage/maintenance/orphan-gc/run',
    { method: 'POST', body: { confirm } },
  );
  return payload.data;
}
