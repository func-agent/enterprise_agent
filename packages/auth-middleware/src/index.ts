/**
 * 自研鉴权中间件（见 3.1 身份组件「鉴权中间件（自研）—— JWT 校验，替换 AgentScope 占位身份」）。
 *
 * 身份链路第一段：Keycloak 对接企业 AD/LDAP，通过 OIDC 签发 JWT
 *   （含 tenant_id / user_id / role / dept_id），见 7.1。
 */
import type { NextFunction, Request, Response } from 'express';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import {
  config,
  createLogger,
  evaluateEpoch,
  identityFromClaims,
  PLATFORM_ROLES,
  type AuthEpochSource,
  type AuthEpochState,
  type EpochDecision,
  type Identity,
  type SensitivityLevel,
} from '@eap/platform-core';

const log = createLogger('auth');

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      identity?: Identity;
      rawToken?: string;
    }
  }
}

/**
 * 平台内置角色 —— 与 Keycloak realm 角色一一对应。
 *
 * 仍从这里 re-export：既有调用点按 `@eap/auth-middleware` 取这个名字。
 * 实际定义已下沉到 `@eap/platform-core`（与网关、控制台共用同一份），
 * 原来这里自己写的字面量数组是第四份副本。
 */
export { PLATFORM_ROLES };
const PLATFORM_ROLE_SET = new Set<string>(PLATFORM_ROLES);

/** Keycloak realm 角色映射 —— 优先取高权限角色 */
function roleFromClaims(claims: JWTPayload): string {
  const direct = claims['role'];
  if (typeof direct === 'string' && PLATFORM_ROLE_SET.has(direct)) return direct;
  const realmAccess = claims['realm_access'] as { roles?: string[] } | undefined;
  const realmRoles = realmAccess?.roles ?? [];
  for (const r of PLATFORM_ROLES) {
    if (realmRoles.includes(r)) return r;
  }
  // 未命中平台角色时一律降级为 employee —— 不能把 offline_access 之类的
  // Keycloak 内置角色当成业务角色下发（否则会越过角色校验）
  return 'employee';
}

function tenantFromClaims(claims: JWTPayload): string {
  const t = nonEmpty(claims['tenant_id']);
  if (t) return t;
  if (config.auth.singleTenantMode) return config.auth.defaultTenantId;
  const realmAccess = claims['realm_access'] as { roles?: string[] } | undefined;
  const tenantRole = (realmAccess?.roles ?? []).find((r) => r.startsWith('tenant:'));
  return tenantRole ? tenantRole.slice('tenant:'.length) : config.auth.defaultTenantId;
}

/** 空串 / 非字符串一律视为缺失（Keycloak 属性映射器在无属性时会下发空串） */
function nonEmpty(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * 取用户主体标识。
 *
 * `sub` 是 OIDC 标准主体标识，优先使用。但若 IdP 未下发 sub
 * （部分企业 IdP / 自建目录只给用户名），必须回退到用户名 ——
 * 否则所有用户会塌缩成同一个 user_id='unknown'，
 * 审计日志与审批单将无法区分操作者，属于必须堵住的身份混淆。
 */
function subjectFromClaims(claims: JWTPayload): string {
  return (
    nonEmpty(claims['sub']) ?? nonEmpty(claims['preferred_username']) ?? nonEmpty(claims['oid']) ?? 'unknown'
  );
}

/**
 * 服务间静态凭证的规格串。
 * 格式：`<token>[:<role>[:<tenantId>[:<deptId>[:<sensitivity>]]]]`
 * 例：`eap-dbgpt-local-key:employee:t-default:dept-general:internal`
 */
export interface ServiceTokenSpec {
  role: string;
  tenantId: string;
  deptId: string;
  sensitivity: SensitivityLevel;
}

/** 拆解服务凭证条目；token 里不含冒号，故以第一个冒号为分隔点 */
function splitServiceToken(entry: string): [string, ServiceTokenSpec] {
  const idx = entry.indexOf(':');
  const token = (idx >= 0 ? entry.slice(0, idx) : entry).trim();
  const rest = idx >= 0 ? entry.slice(idx + 1).split(':') : [];
  const role = rest[0] && PLATFORM_ROLE_SET.has(rest[0]) ? rest[0] : 'employee';
  return [
    token,
    {
      role,
      tenantId: rest[1]?.trim() || config.auth.defaultTenantId,
      // 服务间静态凭证是**平台自己配的可信主体**（不是外部 IdP 映射进来的用户），
      // 部门 / 密级本来就是可选段 —— 这里保留既有兜底，不套用 C6 的「受限状态」。
      // C6 的受限判定只针对**令牌里的用户身份**（`toIdentity()`）——
      // 静态凭证的授权凭据就是那枚 token 本身，不存在「映射没生效」的问题。
      deptId: rest[2]?.trim() || 'dept-general',
      sensitivity: (rest[3]?.trim() as SensitivityLevel) || 'internal',
    },
  ];
}

/**
 * 由服务凭证构造身份。
 * 重要：服务身份**不走任何治理旁路** —— 策略、预算、护栏、审计照常生效，
 * 只是身份来源不同（静态凭证 vs Keycloak JWT）。
 */
function serviceIdentity(token: string, spec: ServiceTokenSpec): Identity {
  // 只保留 token 前 8 位做标识，日志/审计里不出现完整凭证
  const id = `svc-${token.slice(0, 8)}`;
  return {
    tenantId: spec.tenantId,
    userId: id,
    role: spec.role,
    deptId: spec.deptId,
    sensitivity: spec.sensitivity,
    scopes: ['service-account'],
    claims: { service_account: true, role: spec.role, tenant_id: spec.tenantId },
  };
}

/**
 * 撤权状态的取数口 —— 契约定义在 platform-core（存储层与调用方共用同一份）。
 *
 * 依赖方向是单向的：auth-middleware → platform-core，反过来不行。
 */
export type { AuthEpochSource };

/** 撤权判定的结果分类。 */
export type AuthEpochOutcome = 'not_revoked' | 'revoked' | 'source_unavailable';

/**
 * 撤权导致的鉴权失败（Batch 2 / C5）。
 *
 * 单独一个类型，便于调用方区分「令牌无效」与「令牌已撤权」，
 * 也便于审计里标出真正的撤权事件。
 */
export class AuthEpochError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthEpochError';
  }
}

export class AuthService {
  private jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  /** 服务间静态凭证 → 身份（见 config.auth.serviceTokens） */
  private readonly serviceIdentities = new Map<string, Identity>();

  /**
   * 撤权状态的本地缓存（Batch 2 / C5）。
   *
   * **缓存 TTL 就是撤权的传播窗口**：平台侧改权后，其它副本最长要等这么久才拒绝旧令牌。
   * 本副本自己发起的改权会立刻清掉本地条目（见 `invalidateEpoch`），
   * 但别的副本只能等 TTL —— 这就是「实际窗口」的真实数值，不写「立即全平台生效」。
   */
  private readonly epochCache = new Map<string, { state: AuthEpochState | undefined; expiresAt: number }>();

  constructor(private readonly options: { epochSource?: AuthEpochSource } = {}) {
    const jwksUri = config.auth.jwksUri || `${config.auth.baseUrl}/realms/${config.auth.realm}/protocol/openid-connect/certs`;
    this.jwks = createRemoteJWKSet(new URL(jwksUri));
    // 服务间静态凭证：无法走 OIDC 流程的组件（如 DB-GPT 的 proxy/openai 客户端）
    // 用它访问网关。凭证本身不落日志，只在鉴权失败时提示。
    for (const entry of config.auth.serviceTokens) {
      const [token, spec] = splitServiceToken(entry);
      if (!token) continue;
      this.serviceIdentities.set(token, serviceIdentity(token, spec));
    }
    log.info('鉴权服务初始化', {
      jwksUri,
      devMode: config.auth.devMode,
      serviceTokens: this.serviceIdentities.size,
    });
  }

  /** 校验服务间静态凭证；未配置或未命中返回 undefined */
  verifyServiceToken(token: string): Identity | undefined {
    return this.serviceIdentities.get(token);
  }

  /** 校验 Bearer Token，返回平台身份 */
  async verify(token: string): Promise<Identity> {
    const parts = token.split('.');
    const isJwt = parts.length === 3;

    if (config.auth.devMode && isJwt) {
      const header = decodeSegment(parts[0]);
      if (header?.alg === 'HS256') {
        const payload = await jwtVerify(token, new TextEncoder().encode(config.auth.devSecret), {
          algorithms: ['HS256'],
        });
        // 撤权判定必须在**每一条**验签路径上执行 ——
        // 开发令牌与 Keycloak 令牌都是「用户会话」，漏掉一条就留下一条旁路。
        return this.finish(payload.payload);
      }
    }

    if (!this.jwks) throw new Error('JWKS 未配置');
    const { payload } = await jwtVerify(token, this.jwks, {
      // issuer 允许是数组：Keycloak 按请求 Host 生成 iss，本机 / 公网 / 容器网络
      // 三个入口签出的 iss 不同，必须全部列入白名单（见 config.auth.issuer）。
      issuer: config.auth.issuer.length > 0 ? config.auth.issuer : undefined,
      audience: config.auth.audience || undefined,
    });
    return this.finish(payload);
  }

  /**
   * 验签通过后的统一出口：构造身份 + 撤权判定。
   *
   * 两条验签路径（开发令牌 / Keycloak JWKS）都必须经过这里 ——
   * 任何一条绕过它，就等于给撤权留了一条旁路。
   */
  private async finish(payload: JWTPayload): Promise<Identity> {
    const identity = this.toIdentity(payload);
    await this.assertNotRevoked(identity, payload);
    return identity;
  }

  /**
   * 撤权判定（Batch 2 / C5）。
   *
   * 放在 `verify()` 里而不是路由层，因为**这是唯一的验签入口** ——
   * 网关、Agent Core、SSE 新连接都经过它，一处改动就覆盖全部入口。
   *
   * 失败语义：**fail-closed**。取不到当前撤权状态时**拒绝**，
   * 不能当成「没撤过权」放行 —— 否则存储一挂，所有旧令牌立刻复活。
   */
  private async assertNotRevoked(identity: Identity, claims: JWTPayload): Promise<void> {
    if (!config.auth.epochEnabled) return;
    const source = this.options.epochSource;
    // 没有配置数据源 = 平台没接撤权能力 —— 明确记一条日志，别静默放行。
    if (!source) {
      log.warn('撤权判定未启用：未配置撤权状态数据源', { subject: identity.userId });
      return;
    }
    const decision = await this.evaluateIdentityEpoch(identity, claims);
    if (decision.ok) return;
    if (decision.outcome === 'source_unavailable') {
      throw new AuthEpochError('撤权状态不可用，按 fail-closed 拒绝');
    }
    throw new AuthEpochError(`令牌已被撤权：${decision.reason ?? 'unknown'}`);
  }

  /** 取当前撤权状态（带 TTL 缓存）并判定。 */
  private async evaluateIdentityEpoch(
    identity: Identity,
    claims: JWTPayload,
  ): Promise<{ ok: boolean; reason?: string; outcome: AuthEpochOutcome }> {
    const key = `${identity.tenantId}\u0000${identity.userId}`;
    const ttlMs = Math.max(0, config.auth.epochCacheTtlSeconds) * 1000;
    const now = Date.now();
    const cached = this.epochCache.get(key);
    let state: AuthEpochState | undefined;
    if (cached && cached.expiresAt > now) {
      state = cached.state;
    } else {
      try {
        state = await this.options.epochSource!.current(identity.tenantId, identity.userId);
      } catch (err) {
        log.error('撤权状态读取失败，按 fail-closed 处理', {
          subject: identity.userId,
          tenantId: identity.tenantId,
          error: err instanceof Error ? err.message : String(err),
        });
        return { ok: false, outcome: 'source_unavailable' };
      }
      if (ttlMs > 0) this.epochCache.set(key, { state, expiresAt: now + ttlMs });
    }
    const decision: EpochDecision = evaluateEpoch(
      {
        issuedAt: typeof claims['iat'] === 'number' ? claims['iat'] : undefined,
        tokenEpoch: typeof claims['epoch'] === 'number' ? claims['epoch'] : undefined,
      },
      state,
    );
    if (decision.ok) return { ok: true, outcome: 'not_revoked' };
    return { ok: false, reason: decision.reason, outcome: 'revoked' };
  }

  /**
   * 让本地缓存立刻失效（Batch 2 / C5）。
   *
   * 平台自己改了某个用户的权限后调用它 —— **本副本立刻拒绝旧令牌**，
   * 不必等 TTL。别的副本仍然要等 TTL（那是跨副本传播的窗口）。
   */
  invalidateEpoch(tenantId: string, userId: string): void {
    this.epochCache.delete(`${tenantId}\u0000${userId}`);
  }

  private toIdentity(claims: JWTPayload): Identity {
    const sub = subjectFromClaims(claims);
    const tenantId = tenantFromClaims(claims);
    // Keycloak 的 user-attribute 映射器在用户没有该属性时会下发空串 ——
    // 空串必须按「缺失」处理，否则会得到空部门 / 空密级的畸形身份。
    //
    // ⚠ Batch 2 / C6：**缺失就记成缺失，不再静默兜底**。
    // 原来的兜底是 `dept-general` / `internal`，两个后果：
    // - 部门兜底：未映射的外部用户全落进 `dept-general`，而它同时是**写入兜底部门**，
    //   会持续积累文档；读侧也会让所有人都能看到那一整个部门的文档。
    // - 密级兜底：未映射用户被当成 `internal`，于是**不会**触发 `confidential`
    //   专属的外发限制 —— 未知身份反而拿到了商业模型路由。
    //
    // 现在缺哪个就记哪个（`missingAttributes`），该用户进入**受限状态**：
    // 禁写入 + 禁一切商业模型外发 + 只读全员可见的非涉密资源。
    // 判定口径统一走 `identityIsRestricted()`。
    const rawDeptId = nonEmpty(claims['dept_id']);
    const rawSensitivity = nonEmpty(claims['sensitivity']);
    const missingAttributes: string[] = [];
    if (!rawDeptId) missingAttributes.push('dept_id');
    if (!rawSensitivity) missingAttributes.push('sensitivity');
    // 兜底值只用于**展示与比较**（`sensitivity` 的类型是数据密级三档，不加第四档）——
    // 受限状态由 missingAttributes 承载，所以这个兜底**不会**变成外发许可。
    const deptId = rawDeptId ?? '';
    const sensitivity = (rawSensitivity ?? 'internal') as SensitivityLevel;
    const role = roleFromClaims(claims);
    // scopes 既支持标准 OAuth scope 字符串，也支持平台自定义的 scopes 数组
    const scopeList: string[] = [];
    if (Array.isArray(claims['scopes'])) {
      scopeList.push(...(claims['scopes'] as unknown[]).map((s) => String(s)));
    }
    if (Array.isArray(claims['scope'])) {
      scopeList.push(...(claims['scope'] as unknown[]).map((s) => String(s).split(' ').join('')));
    } else if (typeof claims['scope'] === 'string') {
      scopeList.push(...claims['scope'].split(' ').filter(Boolean));
    }
    // Keycloak realm 角色并入 scopes —— 让 approver / auditor 之类能力位可直接被策略引用
    const realmAccess = claims['realm_access'] as { roles?: string[] } | undefined;
    for (const r of realmAccess?.roles ?? []) {
      if (r && !['offline_access', 'uma_authorization', 'default-roles'].includes(r)) {
        scopeList.push(r);
      }
    }
    const scopes = [...new Set(scopeList)];

    const enriched: Record<string, unknown> = {
      ...claims,
      tenant_id: tenantId,
      role,
      dept_id: deptId,
      sensitivity,
      scopes,
    };
    return {
      ...identityFromClaims(sub, enriched),
      tenantId,
      role,
      deptId,
      sensitivity,
      scopes,
      // Batch 2 / C6：未确认的属性随身份一起下发，
      // 下游（路由 / 策略 / 知识可见性）据此判定**受限状态**。
      missingAttributes,
    };
  }
}

function decodeSegment(seg: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(Buffer.from(seg, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

/** Express 中间件 —— 解析并注入身份上下文 */
export function authMiddleware(service: AuthService) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const header = req.headers.authorization;
    if (!header || !header.toLowerCase().startsWith('bearer ')) {
      res.status(401).json({ error: 'missing_token', message: '缺少 Authorization: Bearer <token>' });
      return;
    }
    const token = header.slice(7).trim();
    try {
      // 1) 服务间静态凭证（组件场景）
      const svc = service.verifyServiceToken(token);
      if (svc) {
        req.identity = svc;
        req.rawToken = token;
        next();
        return;
      }
      // 2) Keycloak JWT / 开发态令牌
      req.identity = await service.verify(token);
      req.rawToken = token;
      next();
    } catch (err: any) {
      log.warn('令牌校验失败', { error: err?.message });
      res.status(401).json({ error: 'invalid_token', message: '令牌无效或已过期' });
    }
  };
}

/** 取身份，未认证则抛错 */
export function requireIdentity(req: Request): Identity {
  if (!req.identity) throw new Error('未认证请求');
  return req.identity;
}
