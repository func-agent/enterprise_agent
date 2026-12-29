/**
 * 外部用户撤权基线自动建立（C6 阶段 C 前置）。
 *
 * 放在 auth-middleware 以便网关与 Agent Core 共用同一份实现：
 * - 服务本身只依赖注入的 deps（可单测）；
 * - fetchKeycloakUserForBaseline 用用户管理服务账号读取 Keycloak 当前授权状态，
 *   字段口径与网关 UserAdmin.toManaged / 对账 authorizationFingerprint 一致；
 * - 首次通过验签的外部用户建立基线（只建行不撤权），失败不阻断请求。
 */
import {
  authorizationFingerprint,
  config,
  createLogger,
  PLATFORM_ROLES,
  type Identity,
} from '@eap/platform-core';

const log = createLogger('auth:baseline');

export interface BaselineUserState {
  enabled: boolean;
  role: string;
  tenantId: string;
  deptId: string;
  deptIds?: string[];
  sensitivity: string;
}

export interface ExternalBaselineDeps {
  getAuthEpoch(tenantId: string, userId: string): Promise<unknown | undefined>;
  ensureAuthEpoch(tenantId: string, userId: string, fingerprint: string): Promise<unknown>;
  /** Keycloak 用户不存在（如开发令牌主体）返回 undefined；网络/鉴权错误抛错。 */
  fetchUser(userId: string): Promise<BaselineUserState | undefined>;
}

export interface ExternalBaselineOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

export class ExternalBaselineService {
  private readonly checked = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(
    private readonly deps: ExternalBaselineDeps,
    options: ExternalBaselineOptions = {},
  ) {
    this.ttlMs = Math.max(0, options.ttlMs ?? 5 * 60 * 1000);
    this.maxEntries = Math.max(1, options.maxEntries ?? 2000);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * 确保该用户有撤权基线；返回是否本次新建了基线。
   * 所有错误都在内部吞掉并记日志，绝不阻断正常请求。
   */
  async ensure(identity: Identity): Promise<boolean> {
    if (identity.claims?.service_account === true) return false;
    if (identity.missingAttributes && identity.missingAttributes.length > 0) return false;
    if (!identity.tenantId || !identity.userId) return false;
    const key = `${identity.tenantId}\u0000${identity.userId}`;
    const now = this.now();
    const until = this.checked.get(key);
    if (until !== undefined && until > now) return false;
    try {
      const existing = await this.deps.getAuthEpoch(identity.tenantId, identity.userId);
      if (existing) {
        this.remember(key, now);
        return false;
      }
      const user = await this.deps.fetchUser(identity.userId);
      if (!user || user.tenantId !== identity.tenantId) {
        this.remember(key, now);
        return false;
      }
      await this.deps.ensureAuthEpoch(
        identity.tenantId,
        identity.userId,
        authorizationFingerprint(user),
      );
      this.remember(key, now);
      return true;
    } catch (err) {
      log.warn('自动建立撤权基线失败（不阻断请求）', {
        subject: identity.userId,
        tenantId: identity.tenantId,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  private remember(key: string, now: number): void {
    if (this.checked.size >= this.maxEntries) {
      const oldest = this.checked.keys().next().value;
      if (oldest !== undefined) this.checked.delete(oldest);
    }
    this.checked.delete(key);
    this.checked.set(key, now + this.ttlMs);
  }
}

interface KeycloakUserRep {
  id?: string;
  enabled?: boolean;
  attributes?: Record<string, string[] | string>;
  serviceAccountClientId?: string;
  username?: string;
}

function attributeValues(user: KeycloakUserRep, key: string): string[] {
  const raw = user.attributes?.[key];
  const values = Array.isArray(raw) ? raw : [raw];
  return [...new Set(values
    .filter((value): value is string => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean))];
}

let cachedAdminToken: { value: string; expiresAt: number } | null = null;
let adminTokenInflight: Promise<string> | null = null;

async function keycloakAdminToken(fetchImpl: typeof fetch): Promise<string> {
  if (cachedAdminToken && cachedAdminToken.expiresAt > Date.now() + 5000) return cachedAdminToken.value;
  if (adminTokenInflight) return adminTokenInflight;
  adminTokenInflight = (async () => {
    const baseUrl = config.auth.baseUrl.replace(/\/+$/, '');
    const response = await fetchImpl(
      `${baseUrl}/realms/${encodeURIComponent(config.auth.realm)}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: config.auth.userAdminClientId,
          client_secret: config.auth.userAdminClientSecret,
        }).toString(),
      },
    ).catch(() => { throw new Error('无法连接 Keycloak'); });
    const payload = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number };
    if (!response.ok || !payload.access_token) throw new Error('用户管理服务账号认证失败');
    cachedAdminToken = {
      value: payload.access_token,
      expiresAt: Date.now() + (payload.expires_in ?? 300) * 1000,
    };
    return payload.access_token;
  })();
  try {
    return await adminTokenInflight;
  } finally {
    adminTokenInflight = null;
  }
}

/**
 * 读取 Keycloak 用户当前授权状态（与网关 userAdmin 对账口径一致）。
 * 404（开发令牌主体）返回 undefined；网络/鉴权错误抛出，由服务吞掉并记日志。
 */
export async function fetchKeycloakUserForBaseline(
  userId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BaselineUserState | undefined> {
  const baseUrl = config.auth.baseUrl.replace(/\/+$/, '');
  const realmBase = `${baseUrl}/admin/realms/${encodeURIComponent(config.auth.realm)}`;
  const requestOnce = async (path: string, retried = false): Promise<Response> => {
    const token = await keycloakAdminToken(fetchImpl);
    const response = await fetchImpl(`${realmBase}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    }).catch(() => { throw new Error('无法连接 Keycloak'); });
    if (response.status === 401 && !retried) {
      cachedAdminToken = null;
      return requestOnce(path, true);
    }
    return response;
  };
  const userResponse = await requestOnce(`/users/${encodeURIComponent(userId)}`);
  if (userResponse.status === 404) return undefined;
  if (!userResponse.ok) throw new Error(`读取 Keycloak 用户失败 HTTP ${userResponse.status}`);
  const user = await userResponse.json() as KeycloakUserRep;
  if (!user.id || !user.username || user.serviceAccountClientId
    || String(user.username).startsWith('service-account-')) return undefined;
  if (user.attributes) {
    // 继续读取 realm role；无角色映射时按 employee 兜底，与 UserAdmin.toManaged 一致。
  }
  const rolesResponse = await requestOnce(`/users/${encodeURIComponent(userId)}/role-mappings/realm`);
  if (!rolesResponse.ok) throw new Error(`读取 Keycloak 角色失败 HTTP ${rolesResponse.status}`);
  const roles = await rolesResponse.json() as Array<{ name?: string }>;
  const names = new Set(roles.map((role) => role.name).filter((name): name is string => Boolean(name)));
  const role = PLATFORM_ROLES.find((candidate) => names.has(candidate)) ?? 'employee';
  const attr = (key: string): string => attributeValues(user, key)[0] ?? '';
  return {
    enabled: user.enabled !== false,
    role,
    tenantId: attr('tenant_id') || config.auth.defaultTenantId,
    deptId: attr('dept_id') || 'dept-general',
    deptIds: attributeValues(user, 'dept_ids'),
    sensitivity: attr('sensitivity') || 'internal',
  };
}

/** 鉴权后中间件：无身份直接放行；有身份先确保基线已建立再继续（失败不影响请求）。 */
export function createExternalBaselineMiddleware(service: ExternalBaselineService) {
  return (req: { identity?: Identity }, _res: unknown, next: (err?: unknown) => void): void => {
    const identity = req.identity;
    if (!identity) {
      next();
      return;
    }
    void service.ensure(identity).finally(() => next());
  };
}
