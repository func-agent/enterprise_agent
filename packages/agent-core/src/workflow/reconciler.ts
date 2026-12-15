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
  /** 「最新一页」补扫的轮次计数（与状态轮转分开，避免租户数变化打乱补扫节奏）。 */
  private freshRounds = 0;
  /** 本轮是否补扫「最新一页」。 */
  private scanFresh = false;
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
      // 「最新一页」的补扫节奏**独立**于状态轮转：轮转偏移取模 states.length，
      // 租户数一变节奏就变；补扫是兜底发现，节奏必须稳定。
      this.scanFresh = this.freshRounds % FRESH_SCAN_EVERY === 0;
      this.freshRounds += 1;
      const ordered = [...states.slice(offset), ...states.slice(0, offset)];
      const exhausted = new Set<string>();
      // 整轮去重：同一条运行在一轮里只核对一次。
      // （游标页与「最新一页」会重叠，按轮去重才不会把同一条算两遍。）
      const seenThisRound = new Set<string>();
      const updatedBefore = new Date(now - this.staleMs).toISOString();
      while (checked < this.maxPerRound && exhausted.size < ordered.length) {
        for (const state of ordered) {
          if (exhausted.has(state.key) || checked >= this.maxPerRound) continue;
          const limit = Math.min(PAGE_SIZE, this.maxPerRound - checked);
          const cursor = this.cursors.get(state.key);
          // 游标是「越旧越深」的：游标建立之后**新建**的、或状态迁移过来的运行
          // （created_at 更新）永远排在游标之前 —— 纯游标扫描会永久漏掉它们。
          // 所以除了按游标往老处扫，每 FRESH_SCAN_EVERY 轮还要**额外**扫一次
          // 「最新一页」（无游标，兜底发现新迁入的陈旧运行）。
          // 「最新一页」不必每轮都扫：每轮都扫会给库加一倍查询量
          // （默认 30 秒一轮 ⇒ 90 秒内能发现新运行）。
          //
          // 游标页（往老处扫）与「最新一页」（兜底发现新迁入的陈旧运行）**都要扫**。
          //
          // 原来这里是二选一：用「最新一页」替换游标页。而「最新一页」只有 20 条，
          // 小于 limit（50）⇒ 被后面的 `runs.length < limit` 判成「本页已扫完」
          // ⇒ 游标被清空 ⇒ 第三页及以后的漂移运行**永远扫不到**
          // （运行永远停在 running，租约按 30 天 TTL 占着）。
          const cursorRows = await this.store.listWorkflowRuns({
            tenantId: state.tenantId,
            status: state.status,
            updatedBefore,
            limit,
            cursor,
          });
          const fresh = this.scanFresh
            ? await this.store.listWorkflowRuns({
                tenantId: state.tenantId,
                status: state.status,
                updatedBefore,
                limit: Math.min(FRESH_PAGE_SIZE, Math.max(1, Math.floor(limit / 2))),
              })
            : [];
          const seen = new Set<string>();
          const runs = [...cursorRows, ...fresh].filter((run) => {
            if (seen.has(run.id)) return false;
            seen.add(run.id);
            return true;
          });
          for (const run of runs) {
            if (seenThisRound.has(run.id)) continue;
            seenThisRound.add(run.id);
            // 单轮上限是硬约束：核对量封顶（每条都要问一次 Temporal）。
            if (checked >= this.maxPerRound) break;
            checked += 1;
            try {
              if (await this.reconcileRun(run)) fixed += 1;
            } catch (error) {
              log.warn('工作流对账收口失败，将在下轮重试', { runId: run.id, error: String(error) });
            }
          }
          // 游标的推进只看**游标页**：最新一页是补充，不是替代。
          const last = cursorRows.at(-1);
          if (cursorRows.length < limit || !last) {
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
