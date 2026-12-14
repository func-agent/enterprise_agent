import { Client, Connection, ScheduleOverlapPolicy } from '@temporalio/client';
import { config, createLogger, type Identity, type WorkflowRunRecord, type WorkflowTriggerRecord } from '@eap/platform-core';
import type { WorkflowConcurrencyLease } from '@eap/workflow-core';
import { WorkflowService, type WorkflowServiceOptions } from './service.js';

const log = createLogger('agent:temporal-workflow');

export interface TemporalWorkflowServiceOptions extends WorkflowServiceOptions {
  client?: Client;
}

export class TemporalWorkflowService extends WorkflowService {
  private client?: Client;
  private connection?: Connection;
  private readonly concurrencyTokens = new Map<string, string | undefined>();

  constructor(options: TemporalWorkflowServiceOptions) {
    super(options);
    this.client = options.client;
  }

  override async initialize(): Promise<void> {
    if (this.client) return;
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

  protected override captureLease(lease: WorkflowConcurrencyLease, run: WorkflowRunRecord): void {
    this.concurrencyTokens.set(run.id, lease.token);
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

  async startTrigger(record: WorkflowTriggerRecord, input: Record<string, unknown>, eventId: string): Promise<void> {
    if (!this.client) throw new Error('Temporal 尚未初始化');
    await this.client.workflow.start('eapTriggeredRun', {
      workflowId: `eap-trigger-${record.id}-${eventId.replace(/[^A-Za-z0-9_-]/g, '')}`,
      taskQueue: config.temporal.taskQueue,
      args: [{ tenantId: record.tenantId, triggerId: record.id, eventId, input }],
    });
  }

  protected override drive(run: WorkflowRunRecord, _identity: Identity, _accessToken: string, resuming: boolean): void {
    if (!this.client) throw new Error('Temporal 尚未初始化');
    const handle = this.client.workflow.getHandle(`eap-run-${run.id}`);
    if (resuming) {
      void handle.signal('resumeWorkflow', run.id).catch((error) => {
        log.warn('发送工作流恢复信号失败', { runId: run.id, error: String(error) });
      });
      return;
    }
    const concurrencyToken = this.concurrencyTokens.get(run.id);
    this.concurrencyTokens.delete(run.id);
    void this.client.workflow.start('eapWorkflowRun', {
      workflowId: `eap-run-${run.id}`,
      taskQueue: config.temporal.taskQueue,
      args: [{ tenantId: run.tenantId, runId: run.id, concurrencyToken }],
    }).catch(async (error) => {
      log.error('Temporal 工作流启动失败', { runId: run.id, error: String(error) });
      await this.runtime.failBeforeExecution(
        run.tenantId,
        run.id,
        'temporal_start_failed',
        error instanceof Error ? error.message : String(error),
      ).catch(() => undefined);
    });
  }

  protected override supportsCheckpointRecovery(): boolean {
    return true;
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
