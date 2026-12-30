/**
 * 低层 HTTP 封装：环境地址、令牌存储、统一请求/错误提取与 GET 并发去重。
 * 由 api.ts 再导出，所有页面仍只经由 api 模块访问后端。
 */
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

export function extractError(payload: unknown, status: number): { message: string; code?: string } {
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
  /** 仅 GET 生效：短 TTL 读缓存毫秒（任意非 GET 请求会清空全部读缓存） */
  cacheTtlMs?: number;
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
async function runRequest<T>(base: string, path: string, options: RequestOptions = {}): Promise<T> {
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


const inFlightGets = new Map<string, Promise<unknown>>();
const getCache = new Map<string, { expiresAt: number; value: unknown }>();

/**
 * 在 runRequest 之上做 GET 并发去重：同一时刻相同的 GET（URL + 当前令牌）
 * 只发一次请求，结束后立即移除，不做 TTL 缓存避免读到审批后的旧列表。
 */
export async function request<T>(base: string, path: string, options: RequestOptions = {}): Promise<T> {
  const method = (options.method ?? 'GET').toUpperCase();
  if (method !== 'GET') getCache.clear();
  if (method === 'GET' && options.body === undefined && !options.signal) {
    const key = `${base}${path}|${getToken() ?? ''}`;
    const ttl = options.cacheTtlMs ?? 0;
    if (ttl > 0) {
      const hit = getCache.get(key);
      if (hit && hit.expiresAt > Date.now()) return hit.value as T;
    }
    const existing = inFlightGets.get(key);
    if (existing) return existing as Promise<T>;
    const promise = runRequest<T>(base, path, options);
    inFlightGets.set(key, promise);
    void promise.finally(() => {
      if (inFlightGets.get(key) === promise) inFlightGets.delete(key);
    }).catch(() => undefined);
    if (ttl > 0) {
      return promise.then((value) => {
        getCache.set(key, { expiresAt: Date.now() + ttl, value });
        return value;
      });
    }
    return promise;
  }
  return runRequest<T>(base, path, options);
}
