import { randomBytes } from 'node:crypto';
import {
  AUTHORIZATION_DELETED_FINGERPRINT,
  authorizationFingerprint,
  config,
  normalizeIdentityClaim,
  PLATFORM_ROLES,
} from '@eap/platform-core';

const ROLES = new Set<string>(PLATFORM_ROLES);
const SENSITIVITIES = new Set(['public', 'internal', 'confidential']);
/**
 * 角色目录缓存的 TTL（毫秒）——
 * 角色映射只在**改角色**时变，而列表要按角色分页扫一遍 realm。
 */
const REALM_ROLE_CACHE_TTL_MS = 30_000;
/**
 * 人物目录快照的存活时间 —— 界面只把 ID 显示成用户名，
 * 不值得为此每次都把整个 realm 的用户表翻一遍。
 */
const DIRECTORY_CACHE_TTL_MS = 30_000;
const USERNAME_PATTERN = /^[a-z][a-z0-9._-]{1,62}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface ManagedUser {
  id: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  enabled: boolean;
  role: string;
  tenantId: string;
  deptId: string;
  deptIds: string[];
  sensitivity: string;
  serviceAccount: boolean;
}

export interface ManagedUserInput {
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  tenantId: string;
  deptId: string;
  sensitivity: string;
}

export interface ManagedUserUpdate extends Omit<ManagedUserInput, 'username'> {}
export interface UserAuthorizationChange {
  previous: ManagedUser;
  /** null 表示账号已删除；删除前读取的身份仍可用于撤销旧令牌。 */
  current: ManagedUser | null;
}

export interface ManagedUserMutation {
  user: ManagedUser;
  password?: string;
  sessionRevoked?: boolean;
}

interface KeycloakUserRepresentation {
  id?: string;
  username?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  enabled?: boolean;
  serviceAccountClientId?: string;
  attributes?: Record<string, unknown>;
  [key: string]: unknown;
}

interface KeycloakRoleRepresentation {
  id?: string;
  name?: string;
}

export class KeycloakUserError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'KeycloakUserError';
  }
}

interface UserAdminOptions {
  baseUrl?: string;
  realm?: string;
  clientId?: string;
  clientSecret?: string;
  fetchImpl?: typeof fetch;
  /** 授权写入成功后携带前后快照；跨租户和删除都需要变更前身份才能撤掉旧令牌。 */
  onAuthorizationChanged?: (change: UserAuthorizationChange) => Promise<void>;
}

function attributeValues(user: KeycloakUserRepresentation, key: string): string[] {
  const raw = user.attributes?.[key];
  const values = Array.isArray(raw) ? raw : [raw];
  return [...new Set(values
    .map(normalizeIdentityClaim)
    .filter((value): value is string => Boolean(value)))];
}

function attribute(user: KeycloakUserRepresentation, key: string): string {
  return attributeValues(user, key)[0] ?? '';
}

function generatedPassword(): string {
  return randomBytes(24).toString('base64url');
}

function validateProfile(input: ManagedUserInput): void {
  if (!USERNAME_PATTERN.test(input.username)) {
    throw new KeycloakUserError(400, 'invalid_username', '用户名需以小写字母开头，长度 2–63，只能包含小写字母、数字、点、下划线和连字符');
  }
  if (!EMAIL_PATTERN.test(input.email) || input.email.length > 254) {
    throw new KeycloakUserError(400, 'invalid_email', '请输入有效且不超过 254 字符的邮箱');
  }
  if (!input.firstName.trim() || !input.lastName.trim() || input.firstName.length > 80 || input.lastName.length > 80) {
    throw new KeycloakUserError(400, 'invalid_name', '名字和姓氏必填，且均不能超过 80 字符');
  }
  if (!ROLES.has(input.role)) {
    throw new KeycloakUserError(400, 'invalid_role', '不支持的平台角色');
  }
  if (!ID_PATTERN.test(input.tenantId) || !ID_PATTERN.test(input.deptId)) {
    throw new KeycloakUserError(400, 'invalid_context_id', '租户和部门 ID 只能包含字母、数字、点、下划线、冒号和连字符，最长 64 字符');
  }
  if (!SENSITIVITIES.has(input.sensitivity)) {
    throw new KeycloakUserError(400, 'invalid_sensitivity', '不支持的数据密级');
  }
}

export class KeycloakUserService {
  private readonly baseUrl: string;
  private readonly realm: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly fetchImpl: typeof fetch;
  private cachedToken: { value: string; expiresAt: number } | null = null;
  private tokenInflight: Promise<string> | null = null;
  /** 角色目录缓存（见 `realmRoleMap()`）。 */
  private roleMapCache: { at: number; roles: Map<string, string> } | null = null;
  /** 人员目录快照缓存（见 `listCached()`）。 */
  private directoryCache: { at: number; users: ManagedUser[] } | null = null;
  /** 正在进行的目录拉取 —— 并发请求共用一次全量扫描（防惊群）。 */
  private directoryInflight: Promise<ManagedUser[]> | null = null;

  constructor(private readonly options: UserAdminOptions = {}) {
    this.baseUrl = (options.baseUrl ?? config.auth.baseUrl).replace(/\/+$/, '');
    this.realm = options.realm ?? config.auth.realm;
    this.clientId = options.clientId ?? config.auth.userAdminClientId;
    this.clientSecret = options.clientSecret ?? config.auth.userAdminClientSecret;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async token(forceRefresh = false): Promise<string> {
    if (!this.clientId || !this.clientSecret) {
      throw new KeycloakUserError(503, 'user_admin_not_configured', '未配置 KEYCLOAK_USER_ADMIN_CLIENT_ID / KEYCLOAK_USER_ADMIN_CLIENT_SECRET');
    }
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt - 30_000 > Date.now()) {
      return this.cachedToken.value;
    }
    if (this.tokenInflight) return this.tokenInflight;
    this.tokenInflight = (async () => {
      let response: Response;
      try {
        response = await this.fetchImpl(`${this.baseUrl}/realms/${encodeURIComponent(this.realm)}/protocol/openid-connect/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: this.clientId,
            client_secret: this.clientSecret,
          }).toString(),
        });
      } catch {
        throw new KeycloakUserError(502, 'keycloak_unavailable', '无法连接 Keycloak，请检查服务地址和网络');
      }
      const payload = await response.json().catch(() => ({})) as { access_token?: string; expires_in?: number; error_description?: string };
      if (!response.ok || !payload.access_token) {
        this.cachedToken = null;
        throw new KeycloakUserError(503, 'keycloak_admin_auth_failed', payload.error_description || '用户管理服务账号认证失败，请检查客户端凭据');
      }
      this.cachedToken = {
        value: payload.access_token,
        expiresAt: Date.now() + (payload.expires_in ?? 300) * 1000,
      };
      return payload.access_token;
    })();
    try {
      return await this.tokenInflight;
    } finally {
      this.tokenInflight = null;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown, retry = true): Promise<T> {
    const token = await this.token();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}/admin/realms/${encodeURIComponent(this.realm)}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new KeycloakUserError(502, 'keycloak_unavailable', '无法连接 Keycloak，请检查服务地址和网络');
    }
    if (response.status === 401 && retry) {
      this.cachedToken = null;
      await this.token(true);
      return this.request<T>(method, path, body, false);
    }
    const text = await response.text();
    let payload: unknown = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = text;
      }
    }
    if (!response.ok) {
      const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const message = String(record.errorMessage ?? record.error_description ?? record.error ?? `Keycloak 请求失败 HTTP ${response.status}`);
      if (response.status === 404) throw new KeycloakUserError(404, 'user_not_found', '用户不存在');
      if (response.status === 409) throw new KeycloakUserError(409, 'user_conflict', message);
      if (response.status === 400) throw new KeycloakUserError(400, 'invalid_user', message);
      if (response.status === 401 || response.status === 403) {
        throw new KeycloakUserError(503, 'keycloak_admin_forbidden', '用户管理服务账号权限不足，请执行 keycloak-admin.py ensure-user-admin enterprise');
      }
      throw new KeycloakUserError(502, 'keycloak_request_failed', message);
    }
    return payload as T;
  }

  private toManaged(user: KeycloakUserRepresentation, realmRole?: string): ManagedUser {
    return {
      id: String(user.id ?? ''),
      username: String(user.username ?? ''),
      email: String(user.email ?? ''),
      firstName: String(user.firstName ?? ''),
      lastName: String(user.lastName ?? ''),
      enabled: user.enabled !== false,
      role: realmRole && ROLES.has(realmRole) ? realmRole : 'employee',
      tenantId: attribute(user, 'tenant_id') || config.auth.defaultTenantId,
      deptId: attribute(user, 'dept_id') || 'dept-general',
      deptIds: attributeValues(user, 'dept_ids'),
      sensitivity: attribute(user, 'sensitivity') || 'internal',
      serviceAccount: Boolean(user.serviceAccountClientId) || String(user.username ?? '').startsWith('service-account-'),
    };
  }

  private platformRole(roles: KeycloakRoleRepresentation[]): string {
    const names = new Set(roles.map((role) => role.name));
    return PLATFORM_ROLES.find((role) => names.has(role)) ?? 'employee';
  }

  private async assignedRealmRoles(id: string): Promise<KeycloakRoleRepresentation[]> {
    return this.request<KeycloakRoleRepresentation[]>(
      'GET', `/users/${encodeURIComponent(id)}/role-mappings/realm`,
    );
  }

  private async withRealmRole(user: KeycloakUserRepresentation): Promise<ManagedUser> {
    if (!user.id) throw new KeycloakUserError(502, 'role_mapping_failed', 'Keycloak 用户缺少 id，无法读取角色');
    const roles = await this.assignedRealmRoles(user.id);
    return this.toManaged(user, this.platformRole(roles));
  }

  /**
   * 用户 → 平台 realm role 的映射（`/roles/{role}/users` 分页拉取）。
   *
   * ⚠ **带短 TTL 缓存**：角色目录变化很慢（只有改角色才会变），
   * 而这段是「每个角色一次分页扫描」—— 租户上千用户时每次刷新都要几十次请求。
   * 缓存 30 秒：改完角色后**最多 30 秒**才在列表里看到（写操作走的是
   * `syncRealmRole` 的**回读**，不受缓存影响 ⇒ 改完立刻返回的是真值）。
   */
  private async realmRoleMap(): Promise<Map<string, string>> {
    const now = Date.now();
    if (this.roleMapCache && now - this.roleMapCache.at < REALM_ROLE_CACHE_TTL_MS) {
      return this.roleMapCache.roles;
    }
    const result = new Map<string, string>();
    const pageSize = 200;
    for (const role of PLATFORM_ROLES) {
      for (let first = 0; ; first += pageSize) {
        const users = await this.request<KeycloakUserRepresentation[]>(
          'GET', `/roles/${encodeURIComponent(role)}/users?first=${first}&max=${pageSize}`,
        );
        for (const user of users) {
          const id = String(user.id ?? '');
          if (id && !result.has(id)) result.set(id, role);
        }
        if (users.length < pageSize) break;
      }
    }
    this.roleMapCache = { at: now, roles: result };
    return result;
  }

  private async syncRealmRole(id: string, desired: string): Promise<void> {
    const path = `/users/${encodeURIComponent(id)}/role-mappings/realm`;
    const assigned = await this.assignedRealmRoles(id);
    const platform = assigned.filter((role) => role.name && ROLES.has(role.name));
    if (!platform.some((role) => role.name === desired)) {
      const target = await this.request<KeycloakRoleRepresentation>(
        'GET', `/roles/${encodeURIComponent(desired)}`,
      );
      if (!target.id || target.name !== desired) {
        throw new KeycloakUserError(502, 'role_mapping_failed', `Keycloak 角色 ${desired} 不存在或缺少 id`);
      }
      await this.request<void>('POST', path, [target]);
    }
    const removals = platform.filter((role) => role.name !== desired && role.id);
    if (removals.length > 0) await this.request<void>('DELETE', path, removals);
    const verified = (await this.assignedRealmRoles(id)).filter((role) => role.name && ROLES.has(role.name));
    if (verified.length !== 1 || verified[0]?.name !== desired) {
      throw new KeycloakUserError(502, 'role_mapping_failed', `Keycloak 角色回读不一致，期望 ${desired}`);
    }
  }

  private async revokePartialChange(id: string, previous: ManagedUser, cause: unknown): Promise<never> {
    try {
      const partial = await this.get(id);
      await this.logout(id);
      await this.options.onAuthorizationChanged?.({ previous, current: partial });
    } catch {
      throw new KeycloakUserError(
        502, 'authorization_change_incomplete',
        '用户授权可能只完成部分写入，且撤权失败；请立即检查该用户并暂时停用',
      );
    }
    throw cause;
  }

  private assertHuman(user: KeycloakUserRepresentation): void {
    if (this.toManaged(user).serviceAccount) {
      throw new KeycloakUserError(403, 'protected_user', '服务账号不能通过人员用户页面管理');
    }
  }

  private async byUsername(username: string): Promise<KeycloakUserRepresentation> {
    const users = await this.request<KeycloakUserRepresentation[]>('GET', `/users?username=${encodeURIComponent(username)}&exact=true`);
    const user = users.find((item) => item.username === username);
    if (!user) throw new KeycloakUserError(404, 'user_not_found', '用户不存在');
    return user;
  }

  private verifyAttributes(user: KeycloakUserRepresentation, input: ManagedUserInput): void {
    const expected: Record<string, string> = {
      role: input.role,
      tenant_id: input.tenantId,
      dept_id: input.deptId,
      sensitivity: input.sensitivity,
    };
    for (const [key, value] of Object.entries(expected)) {
      if (attribute(user, key) !== value) {
        throw new KeycloakUserError(502, 'attribute_write_mismatch', `Keycloak 未保存授权属性 ${key}，请应用 realm 的 userProfile 与 ADMIN_EDIT 配置`);
      }
    }
  }

  async list(): Promise<ManagedUser[]> {
    const pageSize = 200;
    const users: KeycloakUserRepresentation[] = [];
    const seen = new Set<string>();
    for (let first = 0; ; first += pageSize) {
      const page = await this.request<KeycloakUserRepresentation[]>('GET', `/users?first=${first}&max=${pageSize}`);
      let added = 0;
      for (const user of page) {
        const key = String(user.id ?? user.username ?? '');
        if (seen.has(key)) continue;
        seen.add(key);
        users.push(user);
        added++;
      }
      if (page.length < pageSize || added === 0) break;
    }
    const people = users.filter((user) => !this.toManaged(user).serviceAccount);
    const roles = await this.realmRoleMap();
    return people.map((user) => this.toManaged(user, roles.get(String(user.id ?? ''))))
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  /**
   * 带缓存的人员目录 —— 供「把 ID 显示成用户名」这类只读展示用。
   *
   * 为什么不用 `list()` 直接读：`list()` 会把整个 realm 的用户表分页翻完，
   * 一页 50 条审批卡片各查一次就是 50 次全量扫描。这里给一份短 TTL 快照，
   * 并让并发请求共用同一次扫描（否则惊群会把缓存打穿）。
   *
   * 注意：**管理端要看到实时数据，不要用这个** —— `/v1/admin/users` 仍走 `list()`。
   */
  async listCached(maxAgeMs = DIRECTORY_CACHE_TTL_MS): Promise<ManagedUser[]> {
    const cached = this.directoryCache;
    if (cached && Date.now() - cached.at < maxAgeMs) return cached.users;
    if (!this.directoryInflight) {
      this.directoryInflight = this.list()
        .then((users) => {
          this.directoryCache = { at: Date.now(), users };
          return users;
        })
        .finally(() => {
          this.directoryInflight = null;
        });
    }
    return this.directoryInflight;
  }

  /**
   * 写操作后失效只读缓存。
   *
   * 角色映射（`realmRoleMap()`）与人员目录（`listCached()`）都是 30 秒 TTL 的快照。
   * 不主动失效的话：管理员改完角色，列表最长 30 秒还显示旧角色 —— 界面看着像
   * 「保存没生效」；新建的用户 30 秒内不出现在人员目录；删掉的用户 30 秒内还留在目录里。
   * 写操作本来就少，直接失效缓存，不要等它自己过期。
   */
  private invalidateCaches(): void {
    this.roleMapCache = null;
    this.directoryCache = null;
  }

  async get(id: string): Promise<ManagedUser> {
    const current = await this.request<KeycloakUserRepresentation>('GET', `/users/${encodeURIComponent(id)}`);
    if (!current.username) throw new KeycloakUserError(404, 'user_not_found', '用户不存在');
    const full = await this.byUsername(current.username);
    this.assertHuman(full);
    return this.withRealmRole(full);
  }

  async create(input: ManagedUserInput): Promise<ManagedUserMutation> {
    validateProfile(input);
    const password = generatedPassword();
    const body = {
      username: input.username,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      enabled: true,
      emailVerified: true,
      attributes: {
        role: [input.role],
        tenant_id: [input.tenantId],
        dept_id: [input.deptId],
        sensitivity: [input.sensitivity],
      },
      credentials: [{ type: 'password', value: password, temporary: false }],
    };
    await this.request('POST', '/users', body);
    const created = await this.byUsername(input.username);
    try {
      this.verifyAttributes(created, input);
      if (!created.id) throw new KeycloakUserError(502, 'role_mapping_failed', '新建用户缺少 id，无法分配角色');
      await this.syncRealmRole(created.id, input.role);
      const managed = await this.withRealmRole(created);
      if (managed.role !== input.role) {
        throw new KeycloakUserError(502, 'role_mapping_failed', 'Keycloak 角色回读与请求不一致');
      }
      this.invalidateCaches();
      return { user: managed, password };
    } catch (err) {
      if (created.id) await this.request('DELETE', `/users/${encodeURIComponent(created.id)}`).catch(() => undefined);
      throw err;
    }
  }

  private async logout(id: string): Promise<boolean> {
    try {
      await this.request('POST', `/users/${encodeURIComponent(id)}/logout`);
      return true;
    } catch {
      return false;
    }
  }

  async update(id: string, input: ManagedUserUpdate): Promise<ManagedUserMutation> {
    const summary = await this.request<KeycloakUserRepresentation>('GET', `/users/${encodeURIComponent(id)}`);
    const current = await this.byUsername(String(summary.username ?? ''));
    this.assertHuman(current);
    const previous = await this.withRealmRole(current);
    const profile: ManagedUserInput = { ...input, username: String(current.username ?? '') };
    validateProfile(profile);
    const body = {
      ...current,
      email: input.email,
      firstName: input.firstName,
      lastName: input.lastName,
      attributes: {
        ...(current.attributes ?? {}),
        role: [input.role],
        tenant_id: [input.tenantId],
        dept_id: [input.deptId],
        sensitivity: [input.sensitivity],
      },
    };
    await this.request('PUT', `/users/${encodeURIComponent(id)}`, body);
    try {
      await this.syncRealmRole(id, input.role);
      const updated = await this.byUsername(profile.username);
      this.verifyAttributes(updated, profile);
      const managed = await this.withRealmRole(updated);
      if (managed.role !== input.role) {
        throw new KeycloakUserError(502, 'role_mapping_failed', 'Keycloak 角色回读与请求不一致');
      }
      const sessionRevoked = await this.logout(id);
      // 角色 / 租户 / 部门 / 密级变了 → 旧令牌必须失效（见 revokeUserAuthorization）。
      await this.options.onAuthorizationChanged?.({ previous, current: managed });
      // 角色改了 → 角色映射快照必须立刻失效，否则列表最长 30 秒还显示旧角色。
      this.invalidateCaches();
      return { user: managed, sessionRevoked };
    } catch (err) {
      // 回滚也可能改了 Keycloak 里的状态（部分回滚），同样要失效缓存。
      this.invalidateCaches();
      return this.revokePartialChange(id, previous, err);
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<ManagedUserMutation> {
    const summary = await this.request<KeycloakUserRepresentation>('GET', `/users/${encodeURIComponent(id)}`);
    const current = await this.byUsername(String(summary.username ?? ''));
    this.assertHuman(current);
    const previous = await this.withRealmRole(current);
    await this.request('PUT', `/users/${encodeURIComponent(id)}`, { ...current, enabled });
    try {
      const updated = await this.byUsername(String(current.username ?? ''));
      const sessionRevoked = enabled ? false : await this.logout(id);
      const managed = await this.withRealmRole(updated);
      // 停用 / 启用都撤权：被停用时签发的令牌不该继续可用。
      await this.options.onAuthorizationChanged?.({ previous, current: managed });
      this.invalidateCaches();
      return { user: managed, sessionRevoked };
    } catch (err) {
      return this.revokePartialChange(id, previous, err);
    }
  }

  async resetPassword(id: string): Promise<{ password: string; sessionRevoked: boolean }> {
    const summary = await this.request<KeycloakUserRepresentation>('GET', `/users/${encodeURIComponent(id)}`);
    const current = await this.byUsername(String(summary.username ?? ''));
    this.assertHuman(current);
    const managed = await this.withRealmRole(current);
    const password = generatedPassword();
    await this.request('PUT', `/users/${encodeURIComponent(id)}/reset-password`, {
      type: 'password', value: password, temporary: false,
    });
    const sessionRevoked = await this.logout(id);
    // 改密后旧令牌必须失效（见 revokeUserAuthorization）。
    // 指纹用**改密前**读到的状态：改密不改变角色 / 租户 / 部门 / 密级，
    // 用改密后的读回只会多打一次 Keycloak。
    await this.options.onAuthorizationChanged?.({ previous: managed, current: managed });
    return { password, sessionRevoked };
  }

  async remove(id: string): Promise<void> {
    const summary = await this.request<KeycloakUserRepresentation>('GET', `/users/${encodeURIComponent(id)}`);
    const current = await this.byUsername(String(summary.username ?? ''));
    this.assertHuman(current);
    const previous = await this.withRealmRole(current);
    const sessionRevoked = await this.logout(id);
    await this.request('DELETE', `/users/${encodeURIComponent(id)}`);
    this.invalidateCaches();
    try {
      await this.options.onAuthorizationChanged?.({ previous, current: null });
    } catch {
      throw new KeycloakUserError(
        502,
        'user_delete_revocation_incomplete',
        `用户已删除，但旧令牌撤权未完成${sessionRevoked ? '' : '，且会话注销失败'}；请立即检查撤权存储`,
      );
    }
  }
}

/**
 * 撤掉用户在所有相关租户里的旧令牌。
 *
 * 旧租户也必须递增 epoch：授权记录以 `(tenantId, userId)` 为键，只撤新租户
 * 会让旧租户令牌继续有效。两条记录都写同一个“当前 Keycloak 状态”指纹，
 * 对账看到旧租户行时不会把平台自己的迁移再撤一次。删除写 `!deleted` 墓碑，
 * 后续对账不会反复递增；直接删除有基线用户的补撤逻辑见 `EpochReconciler`。
 *
 * 本副本立即失效；其它副本仍受 `AUTH_EPOCH_CACHE_TTL` 传播窗口约束。
 */
export async function revokeUserAuthorization(
  store: {
    bumpAuthEpoch(tenantId: string, userId: string): Promise<unknown>;
    setAuthEpochFingerprint(tenantId: string, userId: string, fingerprint: string): Promise<void>;
  },
  auth: { invalidateEpoch(tenantId: string, userId: string): void },
  change: UserAuthorizationChange,
): Promise<void> {
  const { previous, current } = change;
  const fingerprint = current
    ? authorizationFingerprint({
        enabled: current.enabled,
        role: current.role,
        tenantId: current.tenantId,
        deptId: current.deptId,
        deptIds: current.deptIds,
        sensitivity: current.sensitivity,
      })
    : AUTHORIZATION_DELETED_FINGERPRINT;
  const tenantIds = new Set([previous.tenantId, ...(current ? [current.tenantId] : [])]);
  for (const tenantId of tenantIds) {
    await store.bumpAuthEpoch(tenantId, previous.id);
    await store.setAuthEpochFingerprint(tenantId, previous.id, fingerprint);
    auth.invalidateEpoch(tenantId, previous.id);
  }
}
