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
/** 「最新一页」的页大小（发现新迁入的陈旧运行用）。 */
const FRESH_PAGE_SIZE = 20;
/** 每几轮扫一次「最新一页」。 */
const FRESH_SCAN_EVERY = 3;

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
  private roundRobin = 0;
  private readonly cursors = new Map<string, string>();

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
      const states = tenants.flatMap((tenant) => NON_TERMINAL.map((status) => ({
        key: `${tenant.id}\n${status}`,
        tenantId: tenant.id,
        status,
      })));
      if (states.length === 0) return { checked: 0, fixed: 0 };
      const offset = this.roundRobin % states.length;
      this.roundRobin = (this.roundRobin + 1) % states.length;
      const ordered = [...states.slice(offset), ...states.slice(0, offset)];
      const exhausted = new Set<string>();
      const updatedBefore = new Date(now - this.staleMs).toISOString();
      while (checked < this.maxPerRound && exhausted.size < ordered.length) {
        for (const state of ordered) {
          if (exhausted.has(state.key) || checked >= this.maxPerRound) continue;
          const limit = Math.min(PAGE_SIZE, this.maxPerRound - checked);
          const cursor = this.cursors.get(state.key);
          // 游标是「越旧越深」的：游标建立之后**新建**的、或状态迁移过来的运行
          // （created_at 更新）永远排在游标之前 —— 纯游标扫描会永久漏掉它们。
          // 所以每轮先扫**最新一页**（无游标，发现新迁入的陈旧运行），
          // 再按游标继续往下扫老的。
          // 「最新一页」不必每轮都扫：它是**兜底发现**新迁入运行用的，
          // 每轮都扫会给库加一倍查询量。每 FRESH_SCAN_EVERY 轮扫一次即可
          // （默认 30 秒一轮 ⇒ 90 秒内能发现新运行）。
          const fresh = this.roundRobin % FRESH_SCAN_EVERY === 0
            ? await this.store.listWorkflowRuns({
                tenantId: state.tenantId,
                status: state.status,
                updatedBefore,
                limit: Math.min(FRESH_PAGE_SIZE, Math.max(1, Math.floor(limit / 2))),
              })
            : [];
          const runs = fresh.length > 0 ? fresh : await this.store.listWorkflowRuns({
            tenantId: state.tenantId,
            status: state.status,
            updatedBefore,
            limit,
            cursor,
          });
          for (const run of runs) {
            checked += 1;
            try {
              if (await this.reconcileRun(run)) fixed += 1;
            } catch (error) {
              log.warn('工作流对账收口失败，将在下轮重试', { runId: run.id, error: String(error) });
            }
          }
          const last = runs.at(-1);
          if (!cursor && fresh.length > 0) {
            // 这一轮走的是「最新一页」：**不推进**游标，下轮继续按游标往老处扫。
            continue;
          }
          if (runs.length < limit || !last) {
            exhausted.add(state.key);
            this.cursors.delete(state.key);
          } else {
            this.cursors.set(state.key, formatWorkflowCursor(last.createdAt, last.id));
          }
        }
      }
      if (checked >= this.maxPerRound) {
        log.warn('工作流对账本轮达到上限，游标已保留到下轮继续', {
          checked, maxPerRound: this.maxPerRound,
        });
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
