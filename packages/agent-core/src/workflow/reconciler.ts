/**
 * 工作流运行的**对账**：把「库里的投影」和「Temporal 里的执行真相」对齐。
 *
 * ## 为什么必须有
 *
 * V2 把执行真相搬到了 Temporal，库里 `workflow_runs.status` 变成**投影**。
 * 投影只在 worker 主动写的时候才更新（`control.finish` / `beginTemporalRun`），
 * 于是有几条路径会让投影**永久停在非终态**：
 *
 *   · worker 的收尾写库失败（DB 抖动）—— Temporal 里工作流已结束，库里还是 running；
 *   · Temporal 侧工作流被 terminate / 被服务端因事件历史超限终止；
 *   · Temporal 集群丢数据、命名空间被清；
 *   · 进程在「已建运行、还没接管」之间挂掉。
 *
 * 后果不是"界面不好看"：
 *
 *   1. **并发租约不释放** —— 租约 TTL 现在是 30 天，用户额度被锁一个月；
 *   2. 审批单永远 pending，审批人批了也没人续跑；
 *   3. 运行列表里一堆"运行中"的僵尸。
 *
 * ## 判定
 *
 * 对每条**陈旧的**非终态运行：问 Temporal 那个工作流还在不在、是什么状态。
 *   · 工作流**不存在** → 运行已经没人管了 → 收口成 `interrupted` 并释放租约；
 *   · 工作流**已结束**（completed/failed/cancelled）→ 同步终态；
 *   · 工作流**还在跑** → 投影正确，不动。
 *
 * 只处理**陈旧**的运行（updatedAt 超过阈值），避免把刚建的运行误判成孤儿。
 */
import { createLogger } from '@eap/platform-core';
import type { MetadataStore, WorkflowRunRecord, WorkflowRunStatus } from '@eap/platform-core';

const log = createLogger('agent:workflow-reconciler');

/** 库里算「非终态」的运行状态。 */
const NON_TERMINAL: WorkflowRunStatus[] = ['queued', 'running', 'waiting_approval'];

export interface ReconcilerTemporal {
  /** 工作流是否还在（不存在 = 已经没人管了）。 */
  isAlive(runId: string): Promise<boolean>;
  /** 工作流是否已经结束（结束但投影没跟上 = 投影漂了）。 */
  isClosed(runId: string): Promise<boolean>;
}

export interface WorkflowReconcilerOptions {
  store: MetadataStore;
  temporal?: ReconcilerTemporal | undefined;
  /** 收口并释放租约。 */
  releaseLease(run: WorkflowRunRecord): Promise<void>;
  /** 多久扫一次。 */
  intervalMs?: number;
  /** 运行多久没更新才纳入对账（避免误判刚建的运行）。 */
  staleMs?: number;
}

export class WorkflowReconciler {
  private readonly store: MetadataStore;
  private readonly temporal: ReconcilerTemporal | undefined;
  private readonly releaseLease: (run: WorkflowRunRecord) => Promise<void>;
  private readonly intervalMs: number;
  private readonly staleMs: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(options: WorkflowReconcilerOptions) {
    this.store = options.store;
    this.temporal = options.temporal;
    this.releaseLease = options.releaseLease;
    this.intervalMs = Math.max(5_000, options.intervalMs ?? 30_000);
    this.staleMs = Math.max(10_000, options.staleMs ?? 60_000);
  }

  start(): void {
    if (this.timer || !this.temporal) return;
    this.timer = setInterval(() => {
      void this.reconcileOnce().catch((error) => {
        log.warn('工作流对账失败', { error: String(error) });
      });
    }, this.intervalMs);
    this.timer.unref?.();
    log.info('工作流对账已启动', { intervalMs: this.intervalMs, staleMs: this.staleMs });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 跑一轮对账。返回核对与收口的条数（测试用）。 */
  async reconcileOnce(now: number = Date.now()): Promise<{ checked: number; fixed: number }> {
    if (!this.temporal || this.running) return { checked: 0, fixed: 0 };
    this.running = true;
    let checked = 0;
    let fixed = 0;
    try {
      const tenants = await this.store.listTenants();
      for (const tenant of tenants) {
        for (const status of NON_TERMINAL) {
          const runs = await this.store.listWorkflowRuns({
            tenantId: tenant.id,
            status,
            limit: 50,
          });
          for (const run of runs) {
            if (now - Date.parse(run.updatedAt) < this.staleMs) continue;
            checked += 1;
            if (await this.reconcileRun(run)) fixed += 1;
          }
        }
      }
    } finally {
      this.running = false;
    }
    if (checked > 0) log.info('工作流对账完成', { checked, fixed });
    return { checked, fixed };
  }

  /** 单条运行：投影漂了就收口。 */
  private async reconcileRun(run: WorkflowRunRecord): Promise<boolean> {
    const alive = await this.temporal!.isAlive(run.id).catch(() => true);
    if (alive) {
      // 工作流还在跑 —— 但它可能已经**结束**了而投影没跟上（收尾写库失败）。
      const closed = await this.temporal!.isClosed(run.id).catch(() => false);
      if (!closed) return false;
    }
    const errorCode = alive ? 'workflow_closed_without_projection' : 'workflow_missing';
    const errorMessage = alive
      ? 'Temporal 工作流已结束，但运行状态没有同步（收尾写库失败或被终止）'
      : 'Temporal 工作流不存在，运行已无人接管';
    const updated = await this.store.transitionWorkflowRun(
      run.tenantId,
      run.id,
      run.status,
      run.lockVersion,
      {
        status: 'interrupted',
        errorCode,
        errorMessage,
        endedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ).catch(() => undefined);
    if (!updated) return false;
    await this.releaseLease(run).catch((error) => {
      log.warn('收口后释放租约失败', { runId: run.id, error: String(error) });
    });
    log.warn('发现漂移的运行并已收口', {
      runId: run.id,
      tenantId: run.tenantId,
      from: run.status,
      to: 'interrupted',
      errorCode,
    });
    return true;
  }
}
