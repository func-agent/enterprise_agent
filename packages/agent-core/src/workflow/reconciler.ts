/**
 * 工作流运行对账：以 Temporal 的执行状态修正数据库中的查询投影。
 *
 * 只扫描陈旧的非终态运行；Temporal 查询失败按仍在运行处理，避免误收口。
 * 收口回调负责释放租约、关闭等待步骤与审批单，失败时保留非终态供下轮重试。
 */
import { createLogger, formatWorkflowCursor } from '@eap/platform-core';
import type { MetadataStore, WorkflowRunRecord, WorkflowRunStatus } from '@eap/platform-core';

const log = createLogger('agent:workflow-reconciler');
const NON_TERMINAL: WorkflowRunStatus[] = ['queued', 'running', 'waiting_approval'];
const PAGE_SIZE = 50;

export interface ReconcilerTemporal {
  state(runId: string): Promise<'alive' | 'closed' | 'missing'>;
}

export interface WorkflowReconcilerOptions {
  store: MetadataStore;
  temporal?: ReconcilerTemporal | undefined;
  settleRun(
    run: WorkflowRunRecord,
    reason: { code: string; message: string },
  ): Promise<void>;
  intervalMs?: number;
  staleMs?: number;
  /** 一轮最多核对多少条（每条都要问一次 Temporal，得给压力封顶）。 */
  maxPerRound?: number;
}

export class WorkflowReconciler {
  private readonly store: MetadataStore;
  private readonly temporal: ReconcilerTemporal | undefined;
  private readonly settleRun: WorkflowReconcilerOptions['settleRun'];
  private readonly intervalMs: number;
  private readonly staleMs: number;
  private readonly maxPerRound: number;
  private timer: NodeJS.Timeout | undefined;
  private running = false;

  constructor(options: WorkflowReconcilerOptions) {
    this.store = options.store;
    this.temporal = options.temporal;
    this.settleRun = options.settleRun;
    this.intervalMs = Math.max(5_000, options.intervalMs ?? 30_000);
    this.staleMs = Math.max(10_000, options.staleMs ?? 60_000);
    this.maxPerRound = Math.max(10, options.maxPerRound ?? 200);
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

  async reconcileOnce(now: number = Date.now()): Promise<{ checked: number; fixed: number }> {
    if (!this.temporal || this.running) return { checked: 0, fixed: 0 };
    this.running = true;
    let checked = 0;
    let fixed = 0;
    try {
      const tenants = await this.store.listTenants();
      for (const tenant of tenants) {
        for (const status of NON_TERMINAL) {
          let cursor: string | undefined;
          do {
            const runs = await this.store.listWorkflowRuns({
              tenantId: tenant.id,
              status,
              limit: PAGE_SIZE,
              cursor,
            });
            for (const run of runs) {
              if (now - Date.parse(run.updatedAt) < this.staleMs) continue;
              if (checked >= this.maxPerRound) {
                // 一轮封顶：每条都要问一次 Temporal，跑太多会把服务端和库压满。
                // 剩下的下一轮继续（已收口的变成终态，不会再被扫到）。
                log.warn('工作流对账本轮达到上限，剩余的下一轮继续', {
                  checked, maxPerRound: this.maxPerRound,
                });
                break;
              }
              checked += 1;
              try {
                if (await this.reconcileRun(run)) fixed += 1;
              } catch (error) {
                // 单条收口失败不能阻断同页其它运行；保留非终态，下轮继续重试。
                log.warn('工作流对账收口失败，将在下轮重试', { runId: run.id, error: String(error) });
              }
            }
            const last = runs.at(-1);
            cursor = runs.length === PAGE_SIZE && last
              ? formatWorkflowCursor(last.createdAt, last.id)
              : undefined;
          } while (cursor && checked < this.maxPerRound);
        }
      }
    } finally {
      this.running = false;
    }
    if (checked > 0) log.info('工作流对账完成', { checked, fixed });
    return { checked, fixed };
  }

  private async reconcileRun(run: WorkflowRunRecord): Promise<boolean> {
    const state = await this.temporal!.state(run.id).catch((error) => {
      log.warn('Temporal 状态查询失败，本轮不收口', { runId: run.id, error: String(error) });
      return 'alive' as const;
    });
    if (state === 'alive') return false;
    const reason = state === 'closed'
      ? {
          code: 'workflow_closed_without_projection',
          message: 'Temporal 工作流已结束，但运行状态没有同步（收尾写库失败或被终止）',
        }
      : {
          code: 'workflow_missing',
          message: 'Temporal 工作流不存在，运行已无人接管',
        };
    await this.settleRun(run, reason);
    log.warn('发现漂移的运行并已收口', {
      runId: run.id,
      tenantId: run.tenantId,
      from: run.status,
      to: 'interrupted',
      errorCode: reason.code,
    });
    return true;
  }
}
