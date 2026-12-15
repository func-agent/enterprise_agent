import { randomUUID } from 'node:crypto';
import type { WorkflowRunRecord } from '@eap/platform-core';
import {
  DEFAULT_CONCURRENCY_LIMITS,
  PLATFORM_CONCURRENCY_LIMIT_CAPS,
  effectiveConcurrencyLimitCap,
  type WorkflowConcurrencyLimitKey,
} from './limits.js';

export interface WorkflowConcurrencyLimits {
  perTenant: number;
  perUser: number;
  perWorkflow: number;
}

export interface WorkflowConcurrencyRequest {
  runId: string;
  tenantId: string;
  userId: string;
  workflowId: string;
  limits: WorkflowConcurrencyLimits;
}

export interface WorkflowConcurrencyLease {
  /** 跨进程执行时传给最终释放者；不得写入日志。 */
  readonly token?: string;
  /**
   * 释放租约。
   *
   * 返回 `false` 表示**释放被拒**（令牌不匹配、租约已不在等），
   * 调用方据此决定要不要清掉运行记录里的持有者令牌 ——
   * 被拒时清掉令牌就再也没人能释放这条租约（额度锁到 TTL）。
   */
  release(): Promise<boolean | void> | boolean | void;
}

export interface WorkflowConcurrencyPort {
  acquire(request: WorkflowConcurrencyRequest): Promise<WorkflowConcurrencyLease | undefined> | WorkflowConcurrencyLease | undefined;
  /**
   * 启动重建后没有本地 lease 对象时，按组合运行键释放远端计数。
   *
   * **必须校验租约持有者**：端口实现要核对调用方给出的租约令牌，
   * 拿不出令牌的调用不得释放别人的租约 —— 否则任何副本都能提前释放
   * 他人运行占用的额度，R5 并发上限形同虚设。
   */
  release?(runKey: string, token?: string): Promise<boolean | void> | boolean | void;
}

/**
 * 解析并发限额：取产品默认值、调用方提交值与平台上限的交集。
 *
 * 语义与 `resolveLimits` 一致（见 7.5 与 R5）：
 * - 业务用户只能调低，不能突破平台上限 —— 提交值一律被天花板夹住；
 * - 内部防御性归一化**绝不放大正数请求** —— 小数向下取整且至少为 1，
 *   并且不会因为取整或回落把限额放大；
 * - 非法覆盖值（NaN / 0 / 负数 / 非有限）回落到默认值，不产生 `NaN`；
 * - 缺省值仍保持 `DEFAULT_CONCURRENCY_LIMITS` 不变。
 *
 * `caps` 可以只覆盖部分限额，缺失项按内置平台上限处理。
 */
export function resolveConcurrencyLimits(
  overrides: Partial<WorkflowConcurrencyLimits> = {},
  caps: Partial<Record<WorkflowConcurrencyLimitKey, number>> = PLATFORM_CONCURRENCY_LIMIT_CAPS,
): WorkflowConcurrencyLimits {
  const pick = (key: keyof WorkflowConcurrencyLimits): number => {
    const cap = effectiveConcurrencyLimitCap(caps, key);
    const base = Math.min(DEFAULT_CONCURRENCY_LIMITS[key], cap);
    const wanted = overrides[key];
    if (typeof wanted !== 'number' || !Number.isFinite(wanted) || wanted <= 0) return base;
    return Math.min(Math.max(1, Math.floor(wanted)), cap);
  };
  return { perTenant: pick('perTenant'), perUser: pick('perUser'), perWorkflow: pick('perWorkflow') };
}

/** 单进程开发与测试实现；Temporal 生产部署必须注入 Redis 端口。 */
export class InMemoryWorkflowConcurrencyPort implements WorkflowConcurrencyPort {
  private readonly counts = new Map<string, number>();
  /**
   * 运行键 → 租约。
   *
   * `token` 是租约持有者令牌：只有持令牌的调用方才能释放这条租约。
   * 启动重建出来的租约没有令牌（没有活着的持有者），才允许按运行键释放。
   * 与 Redis 端口同构 —— 否则两个端口的权限语义不一致（见 7.5）。
   */
  private readonly leases = new Map<string, {
    tenant: string;
    user: string;
    workflow: string;
    token?: string;
  }>();

  acquire(request: WorkflowConcurrencyRequest): WorkflowConcurrencyLease | undefined {
    const runKey = `${request.tenantId}:${request.runId}`;
    if (this.leases.has(runKey)) return undefined;
    const tenant = `tenant:${request.tenantId}`;
    const user = `user:${request.tenantId}:${request.userId}`;
    const workflow = `workflow:${request.tenantId}:${request.workflowId}`;
    if ((this.counts.get(tenant) ?? 0) >= request.limits.perTenant) return undefined;
    if ((this.counts.get(user) ?? 0) >= request.limits.perUser) return undefined;
    if ((this.counts.get(workflow) ?? 0) >= request.limits.perWorkflow) return undefined;
    const token = randomUUID();
    this.counts.set(tenant, (this.counts.get(tenant) ?? 0) + 1);
    this.counts.set(user, (this.counts.get(user) ?? 0) + 1);
    this.counts.set(workflow, (this.counts.get(workflow) ?? 0) + 1);
    this.leases.set(runKey, { tenant, user, workflow, token });
    let released = false;
    return {
      token,
      release: () => {
        if (released) return true;
        released = true;
        return this.release(runKey, token);
      },
    };
  }

  /**
   * 释放租约。
   *
   * `token` 是持有者令牌：**拿不出令牌就不能释放别人的租约**；
   * 只有启动重建出来的租约（没有令牌，代表没有活着的持有者）才允许按运行键释放。
   * 被拒绝的释放不改动计数 —— 否则任何调用方都能提前释放他人运行占用的额度。
   */
  release(runKey: string, token?: string): boolean {
    const lease = this.leases.get(runKey);
    if (!lease) return true;
    if (lease.token && lease.token !== token) return false;
    this.leases.delete(runKey);
    for (const key of [lease.tenant, lease.user, lease.workflow]) {
      const left = Math.max(0, (this.counts.get(key) ?? 0) - 1);
      if (left === 0) this.counts.delete(key);
      else this.counts.set(key, left);
    }
    return true;
  }

  /**
   * 启动重建：按运行表重新统计仍然活跃的运行。
   *
   * 进程重启后进程内计数会清零，不重建就会让 R5 限额在重启后直接失效
   * —— 重启前已经在跑的运行不占名额，等于凭空多出一倍并发额度。
   * Redis 端口做同一件事（见 redis-concurrency.ts），此处是单进程等价实现。
   *
   * 重建是**增量**的：已经在途的租约（先拿租约后写入运行行的窗口）必须保留，
   * 否则这些运行的额度会被少算，R5 上限被悄悄放宽。
   */
  async rebuild(loadRuns: () => Promise<WorkflowRunRecord[]>): Promise<number> {
    const runs = await loadRuns();
    let count = 0;
    for (const run of runs) {
      // **没有租约令牌的运行不占额度**（与 Redis 端口同口径）：
      // 复用父租约的子运行（循环迭代 / 子流程）运行行里没有令牌 ——
      // 把它们算进去等于凭空多占一份并发额度，重启后额度上限被误判为已满
      // （实际只持有 1 个租约，重建后却按 3 个算）。
      if (!run.concurrencyToken) continue;
      const runKey = `${run.tenantId}:${run.id}`;
      count += 1;
      // 已在途：不重复计数，保留原租约（含持有者令牌）。
      if (this.leases.has(runKey)) continue;
      const tenant = `tenant:${run.tenantId}`;
      const user = `user:${run.tenantId}:${run.initiatorId}`;
      const workflow = `workflow:${run.tenantId}:${run.workflowId}`;
      this.counts.set(tenant, (this.counts.get(tenant) ?? 0) + 1);
      this.counts.set(user, (this.counts.get(user) ?? 0) + 1);
      this.counts.set(workflow, (this.counts.get(workflow) ?? 0) + 1);
      // 重建出的租约**保留运行记录里的令牌**：
      // 令牌是持有者的凭证，没有它任何人都能释放这条租约（额度被提前放掉）。
      // Redis 端口也是这么做的（见 redis-concurrency.ts）。
      this.leases.set(runKey, { tenant, user, workflow, token: run.concurrencyToken });
    }
    return count;
  }
}
