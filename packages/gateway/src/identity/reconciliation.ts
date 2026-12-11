/**
 * **撤权对账**（Batch 2 / C5 阶段二）。
 *
 * ## 它补的是哪条路径
 *
 * 平台自己的管理面改了权限 → `revokeUserAuthorization` 立刻撤权 ✓（阶段一）。
 * 但**有人在 Keycloak 后台直接改了用户**呢？
 * 平台没写 Keycloak，也就不知道授权状态变了 —— 旧令牌照常可用。
 *
 * 这条路径**没有事件可订阅**（Keycloak 的管理事件只进日志，不推给平台），
 * 所以只能用**轮询对账**：定期把 Keycloak 里的当前状态与权威源里记的
 * **基线指纹**比对，不一致就撤权。
 *
 * ## 权威源 / 冲突 / 故障语义
 *
 * | 问题 | 结论 |
 * | --- | --- |
 * | 权威源是谁 | **平台库**（`auth_epochs` 表）。Redis 是可降级层，不能当权威源；Keycloak 用户属性可被人工改动，不能保证原子递增 |
 * | 冲突怎么办 | 指纹是**观察到的状态**，不是事实来源 —— 平台与 Keycloak 不一致时**以 Keycloak 为准**（Keycloak 才是真正在发令牌的地方）。对账发现不一致就以 Keycloak 的状态为准并撤权 |
 * | 对账与平台侧改权撞车 | 平台侧改权会**同时**写新指纹，所以对账看到的是一致状态 → 不会重复撤权 |
 * | Keycloak 不可达 | **不撤权**（撤权是安全动作，不能凭「查不到」就撤 —— 那会把所有人踢下线）。记 ERROR，下一轮重试 |
 * | 窗口 | 对账周期 = `AUTH_EPOCH_RECONCILE_INTERVAL` 秒。这是「直接改 Keycloak」的传播上限，**必须写进文档，不能写「立即生效」** |
 *
 * ## 基线从哪来
 *
 * 每个 Keycloak 用户在第一轮对账时建立**基线指纹**（`ensureAuthEpoch`，
 * **只建行不撤权**）。没有基线就无从判断「后来有没有被改过」——
 * 这是「已知状态」与「未知状态」的区别，不该混为一谈。
 */
import {
  AUTHORIZATION_DELETED_FINGERPRINT,
  authorizationFingerprint,
  createLogger,
} from '@eap/platform-core';

const log = createLogger('gateway:epoch');

/** 对账用到的最小依赖面（便于测试打桩）。 */
export interface EpochReconcileDeps {
  /** 列出所有有撤权记录的用户（含基线指纹）。 */
  listEpochRows(): Promise<{ tenantId: string; userId: string; fingerprint?: string }[]>;
  /** 建基线：确保有记录但**不撤权**。 */
  ensureEpoch(tenantId: string, userId: string, fingerprint: string): Promise<unknown>;
  /** 撤权：epoch +1。 */
  bumpEpoch(tenantId: string, userId: string): Promise<unknown>;
  /** 写新基线指纹。 */
  setFingerprint(tenantId: string, userId: string, fingerprint: string): Promise<void>;
  /** 让本副本的撤权缓存立刻失效。 */
  invalidate(tenantId: string, userId: string): void;
  /** 用户明确不存在（404）时返回 undefined；网络、鉴权等读取失败必须抛错。 */
  fetchUser(userId: string): Promise<
    | { enabled: boolean; role: string; tenantId: string; deptId: string; deptIds?: string[]; sensitivity: string }
    | undefined
  >;
}

/** 一轮对账的结果。 */
export interface EpochReconcileResult {
  /** 核对了多少个用户。 */
  checked: number;
  /** 新建基线的用户数。 */
  seeded: number;
  /** 因状态变化被撤权的用户数。 */
  revoked: number;
  /** 取不到 Keycloak 状态而跳过的用户数。 */
  skipped: number;
}

export class EpochReconciler {
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(private readonly deps: EpochReconcileDeps) {}

  /**
   * 跑一轮对账。
   *
   * **不并发跑**：上一轮没结束就不开下一轮 —— 否则慢的 Keycloak 会把定时任务堆成雪崩。
   */
  async reconcileOnce(): Promise<EpochReconcileResult> {
    const result: EpochReconcileResult = { checked: 0, seeded: 0, revoked: 0, skipped: 0 };
    const rows = await this.deps.listEpochRows();
    for (const row of rows) {
      result.checked += 1;
      let current: Awaited<ReturnType<EpochReconcileDeps['fetchUser']>>;
      try {
        current = await this.deps.fetchUser(row.userId);
      } catch (err) {
        // 查不到 ≠ 状态变了。撤权是安全动作，不能凭「查不到」就撤 ——
        // 那会把所有用户踢下线。记 ERROR，下一轮重试。
        result.skipped += 1;
        log.error('撤权对账：读取用户状态失败，本轮不撤权', {
          userId: row.userId,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      if (!current) {
        // 只有成功读取过 Keycloak 状态、留下基线的用户，404 才能证明“已被删除”。
        // 没有基线的开发令牌主体仍然跳过；删除墓碑避免后续每轮重复撤权。
        if (row.fingerprint && row.fingerprint !== AUTHORIZATION_DELETED_FINGERPRINT) {
          await this.deps.bumpEpoch(row.tenantId, row.userId);
          await this.deps.setFingerprint(row.tenantId, row.userId, AUTHORIZATION_DELETED_FINGERPRINT);
          this.deps.invalidate(row.tenantId, row.userId);
          result.revoked += 1;
          log.warn('撤权对账：已有基线的 Keycloak 用户已删除，旧令牌已撤权', {
            userId: row.userId,
            tenantId: row.tenantId,
          });
        } else {
          result.skipped += 1;
        }
        continue;
      }

      const fingerprint = authorizationFingerprint(current);
      if (!row.fingerprint) {
        // 还没有基线 → 建基线，**不撤权**（不知道之前有没有被改过，不能凭空撤）。
        await this.deps.ensureEpoch(row.tenantId, row.userId, fingerprint);
        result.seeded += 1;
        continue;
      }
      if (row.fingerprint === fingerprint) continue;

      // 状态变了 → 撤权，并记下新基线。
      await this.deps.bumpEpoch(row.tenantId, row.userId);
      await this.deps.setFingerprint(row.tenantId, row.userId, fingerprint);
      this.deps.invalidate(row.tenantId, row.userId);
      result.revoked += 1;
      log.warn('撤权对账：发现授权状态被外部改动，已撤权', {
        userId: row.userId,
        tenantId: row.tenantId,
      });
    }
    return result;
  }

  /** 启动周期对账。间隔 ≤ 0 表示不启用。 */
  start(intervalMs: number): void {
    if (intervalMs <= 0) {
      log.info('撤权对账未启用', { intervalMs });
      return;
    }
    if (this.timer) return;
    const tick = async () => {
      if (this.running) return; // 上一轮还没结束 → 跳过这一轮
      this.running = true;
      try {
        const result = await this.reconcileOnce();
        if (result.revoked > 0 || result.seeded > 0 || result.skipped > 0) {
          log.info('撤权对账完成', { ...result });
        }
      } catch (err) {
        log.error('撤权对账失败', { error: err instanceof Error ? err.message : String(err) });
      } finally {
        this.running = false;
      }
    };
    this.timer = setInterval(() => void tick(), intervalMs);
    // 不要因为这个定时器把进程钉住。
    this.timer.unref?.();
    void tick();
  }

  /** 停止周期对账。 */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
