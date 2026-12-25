import { randomUUID } from 'node:crypto';
import { Client, Connection, ScheduleOverlapPolicy } from '@temporalio/client';
import { config, createLogger, type Identity, type WorkflowRunRecord, type WorkflowTriggerRecord } from '@eap/platform-core';
import { WorkflowService, type WorkflowServiceOptions } from './service.js';

const log = createLogger('agent:temporal-workflow');

export interface TemporalWorkflowServiceOptions extends WorkflowServiceOptions {
  client?: Client;
}

export class TemporalWorkflowService extends WorkflowService {
  private client?: Client;
  private connection?: Connection;

  constructor(options: TemporalWorkflowServiceOptions) {
    super(options);
    this.client = options.client;
  }

  override async initialize(): Promise<void> {
    if (!this.client) {
      this.connection = await Connection.connect({
        address: config.temporal.address,
        apiKey: config.temporal.apiKey || undefined,
        tls: config.temporal.apiKey ? true : undefined,
        connectTimeout: config.temporal.connectTimeoutMs,
      });
      this.client = new Client({
        connection: this.connection,
        namespace: config.temporal.namespace,
      });
    }
    // Temporal 不回放 V1 的“遗留 running 全部中断”启动巡检。
    // 仅按仍在运行的投影重建计数；Temporal 自己负责在途执行与崩溃重放。
    await this.rebuildConcurrency();
  }

  async syncTrigger(record: WorkflowTriggerRecord): Promise<void> {
    if (!this.client) throw new Error('Temporal 尚未初始化');
    const scheduleId = record.temporalScheduleId ?? `eap-trigger-${record.id}`;
    if (!record.enabled || record.kind !== 'schedule') {
      await this.client.schedule.getHandle(scheduleId).delete().catch(() => undefined);
      return;
    }
    await this.client.schedule.getHandle(scheduleId).delete().catch(() => undefined);
    await this.client.schedule.create({
      scheduleId,
      spec: {
        cronExpressions: [String(record.config.cron ?? '')],
        timezone: String(record.config.timezone ?? 'UTC'),
      },
      action: {
        type: 'startWorkflow',
        workflowType: 'eapTriggeredRun',
        workflowId: `eap-trigger-${record.id}`,
        taskQueue: config.temporal.taskQueue,
        args: [{ tenantId: record.tenantId, triggerId: record.id, eventId: 'scheduled' }],
      },
      policies: { overlap: ScheduleOverlapPolicy.SKIP },
    });
  }

  async removeTrigger(record: WorkflowTriggerRecord): Promise<void> {
    if (!this.client) return;
    const scheduleId = record.temporalScheduleId ?? `eap-trigger-${record.id}`;
    await this.client.schedule.getHandle(scheduleId).delete().catch(() => undefined);
  }

  async startTrigger(
    record: WorkflowTriggerRecord,
    input: Record<string, unknown> | undefined,
    eventId: string,
  ): Promise<void> {
    if (!this.client) throw new Error('Temporal 尚未初始化');
    // workflow ID **每次尝试都不同**：
    // 去重的职责在**幂等回执**（claimWebhookReceipt），不在 workflow ID。
    // 用确定性 ID 的话，上一次尝试的执行还没关闭时，重试会被 Temporal 拒成
    // `WorkflowExecutionAlreadyStarted` —— 而回执已经在失败路径上被撤回了，
    // 于是这个事件既没跑成、又被挡住（发送方只能一直重试）。
    await this.client.workflow.start('eapTriggeredRun', {
      workflowId: `eap-trigger-${record.id}-${eventId.replace(/[^A-Za-z0-9_-]/g, '')}-${randomUUID().slice(0, 8)}`,
      taskQueue: config.temporal.taskQueue,
      // 不传 input（undefined）时不写这个字段 ⇒ worker 侧回落到 trigger.config.input。
      args: [{ tenantId: record.tenantId, triggerId: record.id, eventId, ...(input === undefined ? {} : { input }) }],
    });
  }

  /**
   * 定时触发器的可观测信息（下次触发 / 最近一次触发）—— 只对 schedule 有效。
   * Temporal 不可达或 schedule 不存在时返回空对象（列表接口不因它失败）。
   */
  async triggerScheduleInfo(record: WorkflowTriggerRecord): Promise<{ nextRunAt?: string; lastTriggeredAt?: string }> {
    if (!this.client || record.kind !== 'schedule') return {};
    try {
      const scheduleId = record.temporalScheduleId ?? `eap-trigger-${record.id}`;
      const description = await this.client.schedule.getHandle(scheduleId).describe();
      const next = description.info?.nextActionTimes?.[0];
      const recent = description.info?.recentActions ?? [];
      const lastAction = recent.length ? recent[recent.length - 1] : undefined;
      const last = lastAction?.takenAt ?? lastAction?.scheduledAt;
      return {
        ...(next ? { nextRunAt: next.toISOString() } : {}),
        ...(last ? { lastTriggeredAt: last.toISOString() } : {}),
      };
    } catch {
      return {};
    }
  }

  /**
   * 手动「立即触发一次」：走与 webhook / 定时完全相同的 `eapTriggeredRun` 路径
   * （由 worker 以触发器创建者身份快照启动已发布工作流），不绕过身份与权限校验。
   */
  async fireTriggerNow(
    record: WorkflowTriggerRecord,
    input: Record<string, unknown> | undefined,
  ): Promise<string> {
    const eventId = `manual-${randomUUID()}`;
    await this.startTrigger(record, input, eventId);
    return eventId;
  }

  protected override drive(run: WorkflowRunRecord): void {
    if (!this.client) throw new Error('Temporal 尚未初始化');
    const concurrencyToken = run.concurrencyToken;
    void this.client.workflow.start('eapWorkflowRun', {
      workflowId: `eap-run-${run.id}`,
      taskQueue: config.temporal.taskQueue,
      args: [{ tenantId: run.tenantId, runId: run.id, concurrencyToken }],
    }).catch(async (error) => {
      const name = (error as { name?: string })?.name ?? '';
      const constructorName = (error as { constructor?: { name?: string } })?.constructor?.name ?? '';
      if (name.includes('WorkflowExecutionAlreadyStarted') || constructorName.includes('WorkflowExecutionAlreadyStarted')) {
        // 幂等键重试可能遇到首次启动已受理、运行尚未离开 queued 的窗口。
        // 已有 Temporal 执行不是启动失败，不能把仍在运行的业务投影误判成 failed。
        log.info('Temporal 工作流已由首次请求启动，本次幂等启动不再重复执行', { runId: run.id });
        return;
      }
      log.error('Temporal 工作流启动失败', { runId: run.id, error: String(error) });
      await this.runtime.failBeforeExecution(
        run.tenantId,
        run.id,
        'temporal_start_failed',
        error instanceof Error ? error.message : String(error),
      ).catch(() => undefined);
    });
  }

  override async cancel(tenantId: string, runId: string, identity: Identity): Promise<WorkflowRunRecord> {
    const run = await super.cancel(tenantId, runId, identity);
    if (this.client) {
      await this.client.workflow.getHandle(`eap-run-${runId}`).cancel().catch((error) => {
        log.warn('Temporal 取消通知失败，业务运行已按状态机收口', { runId, error: String(error) });
      });
    }
    return run;
  }

  /**
   * 审批已决 → **发 Signal 立刻唤醒**工作流。
   *
   * 不靠这个也能续跑（worker 会轮询审批状态），但那要等一个轮询周期（最长 30 秒）；
   * 审批人点了「批准」之后运行立刻动，是体感差别最大的地方。
   */
  override async notifyApprovalDecided(tenantId: string, runId: string): Promise<boolean> {
    if (!this.client) return false;
    try {
      await this.client.workflow.getHandle(`eap-run-${runId}`).signal('resumeWorkflow', runId);
      return true;
    } catch (error) {
      log.warn('发送审批唤醒信号失败', { runId, error: String(error) });
      return false;
    }
  }

  /**
   * 运行对应的工作流在 Temporal 里的状态（对账用）。
   *
   * 查不动（网络抖动、命名空间不可达）时**按「还活着」处理** ——
   * 宁可漏收口，也不要把正在跑的工作流误判成孤儿杀掉。
   */
  async workflowState(runId: string): Promise<'alive' | 'closed' | 'missing'> {
    if (!this.client) return 'alive';
    try {
      const description = await this.client.workflow.getHandle(`eap-run-${runId}`).describe();
      const name = description.status.name ?? '';
      if (['COMPLETED', 'FAILED', 'CANCELED', 'TERMINATED', 'TIMED_OUT', 'CONTINUED_AS_NEW'].includes(name)) {
        return 'closed';
      }
      return 'alive';
    } catch (error) {
      // SDK 的 WorkflowNotFoundError 不设置 `name`，用构造器名判断
      // （@temporalio/common 不是本包的直接依赖，不引它）。
      const constructorName = (error as { constructor?: { name?: string } })?.constructor?.name ?? '';
      if (constructorName.includes('WorkflowNotFound')) return 'missing';
      const name = (error as { name?: string })?.name ?? '';
      if (name.includes('WorkflowNotFound')) return 'missing';
      return 'alive';
    }
  }

  override async waitForIdle(tenantId: string, runId: string): Promise<void> {
    if (!this.client) throw new Error('Temporal 尚未初始化');
    await this.client.workflow.getHandle(`eap-run-${runId}`).result().catch((error) => {
      log.warn('等待 Temporal 工作流结束', { tenantId, runId, error: String(error) });
    });
  }

  override async close(): Promise<void> {
    await super.close();
    this.connection?.close();
    this.connection = undefined;
    this.client = undefined;
  }
}
