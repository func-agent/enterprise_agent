import { config, createLogger, identityFromClaims, serviceToken, signDevToken, type Identity, type WorkflowRunRecord } from '@eap/platform-core';
import type { WorkflowExecutionContext } from './nodes.js';

const log = createLogger('agent:workflow-token-exchange');

interface CachedToken {
  token: string;
  expiresAt: number;
}

export function workflowIdentityFromSnapshot(
  tenantId: string,
  userId: string,
  snapshot: Record<string, unknown>,
): Identity {
  return {
    tenantId,
    userId,
    role: String(snapshot.role ?? 'employee'),
    deptId: String(snapshot.deptId ?? ''),
    sensitivity: (snapshot.sensitivity as Identity['sensitivity'] | undefined) ?? 'internal',
    scopes: Array.isArray(snapshot.scopes) ? snapshot.scopes.map(String) : [],
    claims: {},
    missingAttributes: Array.isArray(snapshot.missingAttributes) ? snapshot.missingAttributes.map(String) : [],
  };
}

export class WorkflowTokenExchanger {
  private readonly cache = new Map<string, CachedToken>();
  private readonly inflight = new Map<string, Promise<string>>();

  async forRun(run: WorkflowRunRecord): Promise<WorkflowExecutionContext> {
    return this.forIdentity(
      workflowIdentityFromSnapshot(run.tenantId, run.initiatorId, run.identitySnapshot),
      run.appId,
    );
  }

  async forIdentity(identity: Identity, appId?: string): Promise<WorkflowExecutionContext> {
    const accessToken = await this.exchange(identity);
    return {
      identity: this.identityFromToken(accessToken, identity),
      accessToken,
      ...(appId ? { appId } : {}),
    };
  }

  /**
   * 身份以**换回来的令牌**为准，快照只当兜底。
   *
   * 快照是启动瞬间的拷贝：如果工作流侧一直用快照，Keycloak 里的撤权/降权
   * （角色、部门、密级）在运行期间**不生效** —— 而设计文档承诺的是
   * 「Keycloak 权限变化在每次续跑时重新生效」。
   *
   * 令牌里的 claims 由 Keycloak 的协议映射器写入（realm 里有 dept_id /
   * sensitivity / tenant_id 的映射），所以这里能拿到**当前**权限；
   * 属性被摘掉时 `identityFromClaims` 会把缺项记进 `missingAttributes`，
   * 受限动作（写节点）随之被挡住 —— 正是「拒绝属性不完整身份」要的行为。
   */
  private identityFromToken(accessToken: string, fallback: Identity): Identity {
    try {
      const payload = accessToken.split('.')[1];
      if (!payload) return fallback;
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
      const rebuilt = identityFromClaims(fallback.userId, claims);
      return {
        ...rebuilt,
        userId: fallback.userId,
        tenantId: rebuilt.tenantId || fallback.tenantId,
        claims: { ...fallback.claims, ...rebuilt.claims },
      };
    } catch (error) {
      log.warn('无法从令牌重建身份，回退到运行快照', { userId: fallback.userId, error: String(error) });
      return fallback;
    }
  }

  private async exchange(identity: Identity): Promise<string> {
    if (config.auth.devMode) {
      return signDevToken({
        sub: identity.userId,
        tenant_id: identity.tenantId,
        role: identity.role,
        dept_id: identity.deptId,
        sensitivity: identity.sensitivity,
        scopes: identity.scopes,
        realm_access: { roles: [identity.role] },
      }, 300);
    }
    const clientId = config.auth.serviceClientId;
    const clientSecret = config.auth.serviceClientSecret;
    if (!clientId || !clientSecret) {
      throw new Error('无人值守工作流需要配置 KEYCLOAK_SERVICE_CLIENT_ID / KEYCLOAK_SERVICE_CLIENT_SECRET');
    }
    const key = `${identity.tenantId}\n${identity.userId}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt - 30_000 > Date.now()) return cached.token;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const request = this.requestToken(clientId, clientSecret, identity, key);
    this.inflight.set(key, request);
    try {
      return await request;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async requestToken(
    clientId: string,
    clientSecret: string,
    identity: Identity,
    cacheKey: string,
  ): Promise<string> {
    const actorToken = await serviceToken({ clientId, clientSecret });
    const base = config.auth.baseUrl.replace(/\/$/, '');
    const response = await fetch(`${base}/realms/${config.auth.realm}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        client_id: clientId,
        client_secret: clientSecret,
        requested_subject: identity.userId,
        subject_token: actorToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      }).toString(),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`工作流用户令牌交换失败 HTTP ${response.status}: ${text.slice(0, 200)}`);
    const body = JSON.parse(text) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('工作流用户令牌交换响应缺少 access_token');
    const expiresAt = Date.now() + Math.max(30, body.expires_in ?? 300) * 1000;
    this.cache.set(cacheKey, { token: body.access_token, expiresAt });
    log.info('已为持久工作流换取短期用户凭证', {
      tenantId: identity.tenantId, userId: identity.userId, expiresInSec: body.expires_in ?? 300,
    });
    return body.access_token;
  }
}
