/**
 * 外部用户撤权基线自动建立（Batch 2 / C6 阶段 C 前置）。
 *
 * 背景：对账任务（EpochReconciler）只遍历 `auth_epochs` 已有记录的用户 ——
 * 从未建立基线的外部 IdP 用户永远不会被对账覆盖。这里在用户第一次通过验签的
 * 受保护请求上，向 Keycloak 读取其当前授权状态并写入基线指纹（只建行不撤权）。
 *
 * 约束：
 * - 不阻断请求：读取 Keycloak 失败只记 WARN，下一轮请求再试；
 * - 不覆写已有基线：已存在 `auth_epochs` 行（含撤权记录）直接跳过；
 * - 受限身份（属性未确认）不建基线，避免把不完整状态固化成基线；
 * - 服务账号 Token 跳过；本进程内按 `tenantId/userId` 做 TTL 缓存避免每次请求打 Keycloak。
 */
import {
  authorizationFingerprint,
  createLogger,
  type Identity,
} from '@eap/platform-core';

const log = createLogger('gateway:baseline');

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
